import crypto from "node:crypto";
import { createNoopLogger, Logger } from "../../observability/logger.js";
import { ToolCall } from "../../workspace/transcript.js";
import {
  classifyHttpError,
  classifyThrownError,
  combineAbortSignals,
  parseToolArgumentsJson,
  readSseEvents,
  stripSchemaMeta,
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

export interface OpenAICompatibleOptions {
  providerName: string; // e.g. "openai" | "openrouter" | "groq" | "ollama"
  baseUrl: string;
  model: string;
  apiKey?: string | undefined;
  timeoutMs?: number | undefined;
  fetchFn?: typeof fetch | undefined;
  extraHeaders?: Record<string, string> | undefined;
  logger?: Logger | undefined;
}

interface OpenAIUsagePayload {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

interface OpenAIResponsePayload {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: OpenAIUsagePayload;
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
  private readonly logger: Logger;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.name = options.providerName;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchFn = options.fetchFn ?? fetch;
    this.logger = options.logger ?? createNoopLogger();
  }

  private buildPayload(request: LLMRequest, stream: boolean): Record<string, unknown> {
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

    if (request.maxOutputTokens !== undefined) {
      payload.max_tokens = request.maxOutputTokens;
    }
    if (request.temperature !== undefined) {
      payload.temperature = request.temperature;
    }
    if (stream) {
      payload.stream = true;
      payload.stream_options = { include_usage: true };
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

  private async sendRequest(request: LLMRequest, stream: boolean): Promise<Response> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.options.extraHeaders,
    };
    if (this.options.apiKey) {
      headers.Authorization = `Bearer ${this.options.apiKey}`;
    }

    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(this.buildPayload(request, stream)),
        signal: combineAbortSignals(request.signal, this.timeoutMs),
      });
    } catch (err: unknown) {
      throw classifyThrownError(this.name, err, request.signal);
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      const classified = classifyHttpError(
        this.name,
        res.status,
        errBody,
        res.headers.get("retry-after")
      );
      this.logger.error(`${this.name} API request failed`, {
        status: res.status,
        kind: classified.kind,
      });
      throw classified;
    }

    return res;
  }

  private buildFinalResponse(
    model: string,
    startedAt: number,
    content: string,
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
        content,
        calls,
        usage,
        ...meta,
      };
    }

    return {
      type: "final",
      content,
      usage,
      ...meta,
    };
  }

  async generateResponse(request: LLMRequest): Promise<LLMResponse> {
    const startedAt = Date.now();
    const model = request.model ?? this.options.model;
    const res = await this.sendRequest(request, false);
    const data = (await res.json()) as OpenAIResponsePayload;

    const choice = data.choices?.[0];
    const msg = choice?.message;
    const rawCalls = msg?.tool_calls ?? [];
    const calls: ToolCall[] = rawCalls.map((tc) => {
      const toolName = tc.function?.name ?? "unknown_tool";
      const parsedArgs = parseToolArgumentsJson(this.name, toolName, tc.function?.arguments);
      return {
        id: tc.id ?? `call_${crypto.randomUUID().slice(0, 8)}`,
        name: toolName,
        arguments: parsedArgs,
      };
    });

    return this.buildFinalResponse(
      model,
      startedAt,
      msg?.content ?? "",
      calls,
      data.usage?.prompt_tokens ?? 0,
      data.usage?.completion_tokens ?? 0,
      data.usage?.prompt_tokens_details?.cached_tokens,
      choice?.finish_reason ?? undefined
    );
  }

  async *generateStream(request: LLMRequest): AsyncIterable<LLMStreamChunk> {
    const startedAt = Date.now();
    const model = request.model ?? this.options.model;
    const res = await this.sendRequest(request, true);

    if (!res.body) {
      throw new LLMError(`${this.name} API stream returned an empty body`, {
        kind: "transient",
        provider: this.name,
        status: 502,
      });
    }

    const textChunks: string[] = [];
    const toolAccum = new Map<number, { id?: string; name?: string; argParts: string[] }>();
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens: number | undefined;
    let finishReason: string | undefined;

    try {
      for await (const sse of readSseEvents(res.body, request.signal)) {
        let chunk: OpenAIResponsePayload;
        try {
          chunk = JSON.parse(sse.data) as OpenAIResponsePayload;
        } catch {
          throw new LLMError(`${this.name} API stream returned malformed JSON`, {
            kind: "transient",
            provider: this.name,
            status: 502,
          });
        }

        if (chunk.usage) {
          if (chunk.usage.prompt_tokens !== undefined) {
            inputTokens = chunk.usage.prompt_tokens;
          }
          if (chunk.usage.completion_tokens !== undefined) {
            outputTokens = chunk.usage.completion_tokens;
          }
          if (chunk.usage.prompt_tokens_details?.cached_tokens !== undefined) {
            cachedInputTokens = chunk.usage.prompt_tokens_details.cached_tokens;
          }
        }

        const choice = chunk.choices?.[0];
        if (!choice) continue;

        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
        }

        const delta = choice.delta;
        if (delta?.content) {
          textChunks.push(delta.content);
          yield { type: "delta", text: delta.content };
        }

        for (const tc of delta?.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          let entry = toolAccum.get(idx);
          if (!entry) {
            entry = { argParts: [] };
            toolAccum.set(idx, entry);
          }
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name = tc.function.name;
          if (tc.function?.arguments !== undefined) {
            entry.argParts.push(tc.function.arguments);
          }
        }
      }
    } catch (err: unknown) {
      throw classifyThrownError(this.name, err, request.signal);
    }

    const calls: ToolCall[] = Array.from(toolAccum.entries())
      .sort(([a], [b]) => a - b)
      .map(([, entry]) => {
        const toolName = entry.name ?? "unknown_tool";
        const parsedArgs = parseToolArgumentsJson(this.name, toolName, entry.argParts.join(""));
        return {
          id: entry.id ?? `call_${crypto.randomUUID().slice(0, 8)}`,
          name: toolName,
          arguments: parsedArgs,
        };
      });

    yield {
      type: "done",
      response: this.buildFinalResponse(
        model,
        startedAt,
        textChunks.join(""),
        calls,
        inputTokens,
        outputTokens,
        cachedInputTokens,
        finishReason
      ),
    };
  }
}
