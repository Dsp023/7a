// src/llm/adapters/gemini.adapter.ts
import crypto from "node:crypto";
import { AppError } from "../../errors/app-error.js";
import { createNoopLogger, Logger } from "../../observability/logger.js";
import { ToolCall } from "../../workspace/transcript.js";
import {
  classifyHttpError,
  classifyThrownError,
  combineAbortSignals,
  parseRetryAfterMs,
  readSseEvents,
  sleepWithSignal,
} from "../http-helpers.js";
import {
  LLMError,
  LLMProvider,
  LLMRequest,
  LLMResponse,
  LLMStreamChunk,
  TokenUsage,
  ToolDefinition,
} from "../llm.interface.js";

export interface GeminiAdapterOptions {
  apiKey: string;
  model?: string | undefined;
  timeoutMs?: number | undefined;
  maxRetries?: number | undefined;
  retryBaseDelayMs?: number | undefined;
  fetchFn?: typeof fetch | undefined;
  logger?: Logger | undefined;
}

const TRANSIENT_STATUS_CODES = new Set([429, 503, 504]);

const UNSUPPORTED_GEMINI_SCHEMA_KEYS = new Set(["$schema", "additionalProperties"]);

// Strip only JSON Schema keywords that Gemini's functionDeclarations reject.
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

interface GeminiResponsePart {
  text?: string;
  functionCall?: { name: string; args?: unknown };
  thoughtSignature?: string;
  thought_signature?: string;
}

interface GeminiResponsePayload {
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: GeminiResponsePart[];
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
  };
}

export class GeminiAdapter implements LLMProvider {
  public readonly name = "gemini";
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly logger: Logger;

  constructor(private readonly options: GeminiAdapterOptions) {
    if (!options.apiKey.trim()) {
      throw new AppError("Gemini API key is required.", 400, "VALIDATION_ERROR");
    }
    this.model = options.model ?? "gemini-2.5-flash";
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchFn = options.fetchFn ?? fetch;
    this.logger = options.logger ?? createNoopLogger();
  }

  private resolveModel(request: LLMRequest): string {
    const rawModel = (request.model ?? this.model).trim().replace(/^["']|["']$/g, "");
    return rawModel.replace(/^models\//, "");
  }

  private buildPayload(request: LLMRequest): Record<string, unknown> {
    const systemTexts: string[] = [];
    const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
    const callIdToName = new Map<string, string>();

    // Pre-pass so functionResponse.name resolves even if ordering is unusual.
    for (const msg of request.messages) {
      if (msg.role === "assistant" && msg.toolCalls) {
        for (const call of msg.toolCalls) {
          callIdToName.set(call.id, call.name);
        }
      }
    }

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

    const generationConfig: Record<string, unknown> = {};
    if (request.maxOutputTokens !== undefined) {
      generationConfig.maxOutputTokens = request.maxOutputTokens;
    }
    if (request.temperature !== undefined) {
      generationConfig.temperature = request.temperature;
    }
    if (Object.keys(generationConfig).length > 0) {
      payload.generationConfig = generationConfig;
    }

    return payload;
  }

  private async fetchWithRetry(
    url: string,
    payloadJson: string,
    callerSignal?: AbortSignal | undefined
  ): Promise<Response> {
    const maxRetries = this.options.maxRetries ?? 2;
    const baseDelayMs = this.options.retryBaseDelayMs ?? 600;

    let res: Response | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        res = await this.fetchFn(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": this.options.apiKey,
          },
          body: payloadJson,
          signal: combineAbortSignals(callerSignal, this.timeoutMs),
        });
      } catch (err: unknown) {
        const classified = classifyThrownError(this.name, err, callerSignal);
        if (classified.retryable && attempt < maxRetries) {
          const delayMs = baseDelayMs * (attempt + 1);
          this.logger.warn("Transient Gemini transport failure; retrying", {
            kind: classified.kind,
            attempt: attempt + 1,
            maxRetries,
            delayMs,
          });
          await sleepWithSignal(delayMs, callerSignal);
          continue;
        }
        throw classified;
      }

      if (res.ok) return res;

      const retryAfterHeader = res.headers.get("retry-after");
      if (TRANSIENT_STATUS_CODES.has(res.status) && attempt < maxRetries) {
        const delayMs = parseRetryAfterMs(retryAfterHeader) ?? baseDelayMs * (attempt + 1);
        this.logger.warn("Transient Gemini HTTP response; retrying", {
          status: res.status,
          attempt: attempt + 1,
          maxRetries,
          delayMs,
        });
        await sleepWithSignal(delayMs, callerSignal);
        continue;
      }

      const errBody = await res.text().catch(() => "");
      const classified = classifyHttpError(this.name, res.status, errBody, retryAfterHeader);
      this.logger.error("Gemini API request failed", {
        status: res.status,
        kind: classified.kind,
      });
      throw classified;
    }

    throw new LLMError("Gemini API request failed without response", {
      kind: "transient",
      provider: this.name,
      status: 502,
    });
  }

  private buildFinalResponse(
    model: string,
    startedAt: number,
    textChunks: string[],
    calls: ToolCall[],
    inputTokens: number,
    outputTokens: number,
    cachedInputTokens: number | undefined,
    finishReason: string | undefined
  ): LLMResponse {
    const usage: TokenUsage = {
      inputTokens,
      outputTokens,
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    };
    const meta = {
      provider: this.name,
      model,
      latencyMs: Date.now() - startedAt,
      ...(finishReason !== undefined ? { finishReason } : {}),
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    };

    if (calls.length > 0) {
      return {
        type: "tool_calls",
        content: textChunks.join(""),
        calls,
        usage,
        ...meta,
      };
    }

    return {
      type: "final",
      content: textChunks.join(""),
      usage,
      ...meta,
    };
  }

  async generateResponse(request: LLMRequest): Promise<LLMResponse> {
    const startedAt = Date.now();
    const model = this.resolveModel(request);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent`;

    const payloadJson = JSON.stringify(this.buildPayload(request));
    const res = await this.fetchWithRetry(url, payloadJson, request.signal);
    const data = (await res.json()) as GeminiResponsePayload;

    const parts = data.candidates?.[0]?.content?.parts ?? [];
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

    return this.buildFinalResponse(
      model,
      startedAt,
      textChunks,
      calls,
      data.usageMetadata?.promptTokenCount ?? 0,
      data.usageMetadata?.candidatesTokenCount ?? 0,
      data.usageMetadata?.cachedContentTokenCount,
      data.candidates?.[0]?.finishReason
    );
  }

  async *generateStream(request: LLMRequest): AsyncIterable<LLMStreamChunk> {
    const startedAt = Date.now();
    const model = this.resolveModel(request);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:streamGenerateContent?alt=sse`;

    const payloadJson = JSON.stringify(this.buildPayload(request));
    const res = await this.fetchWithRetry(url, payloadJson, request.signal);

    if (!res.body) {
      throw new LLMError("Gemini API stream returned an empty body", {
        kind: "transient",
        provider: this.name,
        status: 502,
      });
    }

    const calls: ToolCall[] = [];
    const textChunks: string[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens: number | undefined;
    let finishReason: string | undefined;

    try {
      for await (const event of readSseEvents(res.body, request.signal)) {
        let chunk: GeminiResponsePayload;
        try {
          chunk = JSON.parse(event.data) as GeminiResponsePayload;
        } catch {
          throw new LLMError("Gemini API stream returned malformed JSON", {
            kind: "transient",
            provider: this.name,
            status: 502,
          });
        }

        const candidate = chunk.candidates?.[0];
        if (candidate?.finishReason !== undefined) {
          finishReason = candidate.finishReason;
        }
        if (chunk.usageMetadata) {
          if (chunk.usageMetadata.promptTokenCount !== undefined) {
            inputTokens = chunk.usageMetadata.promptTokenCount;
          }
          if (chunk.usageMetadata.candidatesTokenCount !== undefined) {
            outputTokens = chunk.usageMetadata.candidatesTokenCount;
          }
          if (chunk.usageMetadata.cachedContentTokenCount !== undefined) {
            cachedInputTokens = chunk.usageMetadata.cachedContentTokenCount;
          }
        }

        for (const part of candidate?.content?.parts ?? []) {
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
            yield { type: "delta", text: part.text };
          }
        }
      }
    } catch (err: unknown) {
      throw classifyThrownError(this.name, err, request.signal);
    }

    yield {
      type: "done",
      response: this.buildFinalResponse(
        model,
        startedAt,
        textChunks,
        calls,
        inputTokens,
        outputTokens,
        cachedInputTokens,
        finishReason
      ),
    };
  }
}