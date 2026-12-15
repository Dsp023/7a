import crypto from "node:crypto";
import { AppError } from "../../errors/app-error.js";
import {
  LLMProvider,
  LLMRequest,
  LLMResponse,
  ToolDefinition,
} from "../llm.interface.js";
import { ToolCall } from "../../workspace/transcript.js";

export interface OpenAICompatibleOptions {
  providerName: string; // e.g. "openai" | "openrouter" | "groq" | "ollama"
  baseUrl: string;
  model: string;
  apiKey?: string | undefined;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  extraHeaders?: Record<string, string> | undefined;
}

function stripSchemaMeta(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(stripSchemaMeta);
  if (schema && typeof schema === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema)) {
      if (k === "$schema") continue;
      out[k] = stripSchemaMeta(v);
    }
    return out;
  }
  return schema;
}

/**
 * Unified OpenAI Chat Completions adapter supporting OpenAI (GPT),
 * OpenRouter, Groq, and local Ollama servers.
 */
export class OpenAICompatibleAdapter implements LLMProvider {
  public readonly name: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.name = options.providerName;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private buildPayload(request: LLMRequest): Record<string, unknown> {
    const messages = request.messages.map((msg) => {
      if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
        return {
          role: "assistant",
          content: msg.content || null,
          tool_calls: msg.toolCalls.map((c) => ({
            id: c.id,
            type: "function",
            function: {
              name: c.name,
              arguments: JSON.stringify(c.arguments ?? {}),
            },
          })),
        };
      }

      if (msg.role === "tool") {
        return {
          role: "tool",
          tool_call_id: msg.toolCallId ?? "unknown",
          content: msg.content,
        };
      }

      return {
        role: msg.role,
        content: msg.content,
      };
    });

    const payload: Record<string, unknown> = {
      model: request.model ?? this.options.model,
      messages,
    };

    if (request.temperature !== undefined) {
      payload.temperature = request.temperature;
    }

    if (request.tools && request.tools.length > 0) {
      payload.tools = request.tools.map((t: ToolDefinition) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: stripSchemaMeta(t.parameters),
        },
      }));
    }

    return payload;
  }

  async generateResponse(request: LLMRequest): Promise<LLMResponse> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.options.extraHeaders,
    };
    if (this.options.apiKey) {
      headers.Authorization = `Bearer ${this.options.apiKey}`;
    }

    const res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(this.buildPayload(request)),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.error(`[${this.name}] HTTP ${res.status}:`, errBody.slice(0, 400));
      throw new AppError(
        `${this.name} API request failed with status ${res.status}`,
        res.status >= 500 ? 502 : 400,
        "INTERNAL_ERROR"
      );
    }

    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
      };
    };

    const msg = data.choices?.[0]?.message;
    const usage = {
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
    };

    const rawCalls = msg?.tool_calls ?? [];
    if (rawCalls.length > 0) {
      const calls: ToolCall[] = rawCalls.map((tc) => {
        let parsedArgs: unknown = {};
        if (tc.function?.arguments) {
          try {
            parsedArgs = JSON.parse(tc.function.arguments);
          } catch {
            parsedArgs = {};
          }
        }
        return {
          id: tc.id ?? `call_${crypto.randomUUID().slice(0, 8)}`,
          name: tc.function?.name ?? "unknown_tool",
          arguments: parsedArgs,
        };
      });

      return {
        type: "tool_calls",
        content: msg?.content ?? "",
        calls,
        usage,
      };
    }

    return {
      type: "final",
      content: msg?.content ?? "",
      usage,
    };
  }
}
