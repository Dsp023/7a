// src/llm/adapters/gemini.adapter.ts
import crypto from "node:crypto";
import { AppError } from "../../errors/app-error.js";
import {
  LLMProvider,
  LLMRequest,
  LLMResponse,
  ToolDefinition,
} from "../llm.interface.js";
import { ToolCall, TranscriptMessage } from "../../workspace/transcript.js";

export interface GeminiAdapterOptions {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchFn?: typeof fetch;
}

const TRANSIENT_STATUS_CODES = new Set([429, 503, 504]);

const UNSUPPORTED_GEMINI_SCHEMA_KEYS = new Set([
  "$schema",
  "additionalProperties",
  "default",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "pattern",
  "format",
]);

// Strip JSON Schema keywords that Gemini's functionDeclarations reject
function sanitizeGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(sanitizeGeminiSchema);
  }
  if (schema && typeof schema === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(schema)) {
      if (UNSUPPORTED_GEMINI_SCHEMA_KEYS.has(key)) continue;
      if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
        const props: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(val)) {
          props[propName] = sanitizeGeminiSchema(propSchema);
        }
        out.properties = props;
        continue;
      }
      out[key] = sanitizeGeminiSchema(val);
    }
    return out;
  }
  return schema;
}

export class GeminiAdapter implements LLMProvider {
  public readonly name = "gemini";
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: GeminiAdapterOptions) {
    if (!options.apiKey.trim()) {
      throw new AppError("Gemini API key is required.", 400, "VALIDATION_ERROR");
    }
    this.model = options.model ?? "gemini-2.5-flash";
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private buildPayload(request: LLMRequest): Record<string, unknown> {
    const systemTexts: string[] = [];
    const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
    const callIdToName = new Map<string, string>();

    for (const msg of request.messages) {
      if (msg.role === "system") {
        systemTexts.push(msg.content);
        continue;
      }

      if (msg.role === "user") {
        contents.push({ role: "user", parts: [{ text: msg.content }] });
        continue;
      }

      if (msg.role === "assistant") {
        const parts: Array<Record<string, unknown>> = [];
        if (msg.content) parts.push({ text: msg.content });
        if (msg.toolCalls) {
          for (const call of msg.toolCalls) {
            callIdToName.set(call.id, call.name);
            const part: Record<string, unknown> = {
              functionCall: {
                name: call.name,
                args: (call.arguments as Record<string, unknown>) ?? {},
              },
            };
            if (call.thoughtSignature) {
              part.thoughtSignature = call.thoughtSignature;
            }
            parts.push(part);
          }
        }
        if (parts.length > 0) contents.push({ role: "model", parts });
        continue;
      }

      if (msg.role === "tool") {
        const fnName = (msg.toolCallId && callIdToName.get(msg.toolCallId)) || "unknown_tool";
        let parsedResponse: unknown;
        try {
          parsedResponse = JSON.parse(msg.content);
        } catch {
          parsedResponse = { output: msg.content };
        }
        contents.push({
          role: "user",
          parts: [
            {
              functionResponse: {
                name: fnName,
                response: parsedResponse,
              },
            },
          ],
        });
      }
    }

    const payload: Record<string, unknown> = { contents };

    if (systemTexts.length > 0) {
      payload.systemInstruction = {
        parts: [{ text: systemTexts.join("\n\n") }],
      };
    }

    if (request.tools && request.tools.length > 0) {
      payload.tools = [
        {
          functionDeclarations: request.tools.map((t: ToolDefinition) => ({
            name: t.name,
            description: t.description,
            parameters: sanitizeGeminiSchema(t.parameters),
          })),
        },
      ];
    }

    return payload;
  }

  async generateResponse(request: LLMRequest): Promise<LLMResponse> {
    const rawModel = (request.model ?? this.model).trim().replace(/^["']|["']$/g, "");
    const model = rawModel.replace(/^models\//, "");
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent`;

    const payloadJson = JSON.stringify(this.buildPayload(request));
    const maxRetries = this.options.maxRetries ?? 2;
    const baseDelayMs = this.options.retryBaseDelayMs ?? 600;

    let res: Response | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      res = await this.fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.options.apiKey,
        },
        body: payloadJson,
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.ok) break;

      if (TRANSIENT_STATUS_CODES.has(res.status) && attempt < maxRetries) {
        const delayMs = baseDelayMs * (attempt + 1);
        console.warn(
          `[GeminiAdapter] Transient HTTP ${res.status}; retrying in ${delayMs}ms (${attempt + 1}/${maxRetries})...`
        );
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }

      const errBody = await res.text().catch(() => "");
      console.error(`[GeminiAdapter] HTTP ${res.status}:`, errBody.slice(0, 500));
      throw new AppError(
        `Gemini API request failed with status ${res.status}`,
        res.status >= 500 ? 502 : 400,
        "INTERNAL_ERROR"
      );
    }

    if (!res) {
      throw new AppError("Gemini API request failed without response.", 502, "INTERNAL_ERROR");
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: unknown };
            thoughtSignature?: string;
            thought_signature?: string;
          }>;
        };
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
      };
    };

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const usage = {
      inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
    };

    const calls: ToolCall[] = [];
    const textChunks: string[] = [];

    for (const part of parts) {
      if (part.functionCall) {
        const sig = part.thoughtSignature ?? part.thought_signature;
        calls.push({
          id: `call_${crypto.randomUUID().slice(0, 8)}`,
          name: part.functionCall.name,
          arguments: part.functionCall.args ?? {},
          ...(sig ? { thoughtSignature: sig } : {}),
        });
      } else if (part.text) {
        textChunks.push(part.text);
      }
    }

    if (calls.length > 0) {
      return {
        type: "tool_calls",
        content: textChunks.join(""),
        calls,
        usage,
      };
    }

    return {
      type: "final",
      content: textChunks.join(""),
      usage,
    };
  }
}