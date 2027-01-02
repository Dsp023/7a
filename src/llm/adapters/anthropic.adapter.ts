import crypto from "node:crypto";
import { AppError } from "../../errors/app-error.js";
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

export interface AnthropicAdapterOptions {
  apiKey: string;
  model?: string | undefined;
  baseUrl?: string | undefined;
  maxTokens?: number | undefined;
  timeoutMs?: number | undefined;
  fetchFn?: typeof fetch | undefined;
  logger?: Logger | undefined;
}

interface AnthropicResponsePayload {
  stop_reason?: string;
  content?: Array<{
    type?: string;
    text?: string;
    id?: string;
    name?: string;
    input?: unknown;
  }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

interface AnthropicStreamEvent {
  type?: string;
  index?: number;
  message?: {
    usage?: {
      input_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
  content_block?: {
    type?: string;
    id?: string;
    name?: string;
    input?: unknown;
  };
  delta?: {
    type?: string;
    text?: string;
    partial_json?: string;
    stop_reason?: string;
  };
  usage?: {
    output_tokens?: number;
  };
}

/**
 * Native Anthropic Claude Messages API (/v1/messages) adapter.
 * Merges consecutive tool results into a single user turn to honor Claude's alternation rules.
 */
export class AnthropicAdapter implements LLMProvider {
  public readonly name = "anthropic";
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly maxTokens: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly logger: Logger;

  constructor(private readonly options: AnthropicAdapterOptions) {
    if (!options.apiKey.trim()) {
      throw new AppError("Anthropic API key is required.", 400, "VALIDATION_ERROR");
    }
    this.model = options.model ?? "claude-3-7-sonnet-latest";
    this.baseUrl = (options.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.maxTokens = options.maxTokens ?? 4096;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchFn = options.fetchFn ?? fetch;
    this.logger = options.logger ?? createNoopLogger();
  }

  private buildPayload(request: LLMRequest, stream: boolean): Record<string, unknown> {
    const systemTexts: string[] = [];
    const messages: Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> = [];

    const pushUserBlocks = (blocks: Array<Record<string, unknown>>) => {
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "user") {
        prev.content.push(...blocks);
      } else {
        messages.push({ role: "user", content: blocks });
      }
    };

    for (const msg of request.messages) {
      if (msg.role === "system") {
        systemTexts.push(msg.content);
        continue;
      }

      if (msg.role === "user") {
        pushUserBlocks([{ type: "text", text: msg.content }]);
        continue;
      }

      if (msg.role === "assistant") {
        const blocks: Array<Record<string, unknown>> = [];
        if (msg.content) {
          blocks.push({ type: "text", text: msg.content });
        }
        if (msg.toolCalls) {
          for (const call of msg.toolCalls) {
            blocks.push({
              type: "tool_use",
              id: call.id,
              name: call.name,
              input: (call.arguments as Record<string, unknown>) ?? {},
            });
          }
        }
        if (blocks.length > 0) {
          messages.push({ role: "assistant", content: blocks });
        }
        continue;
      }

      if (msg.role === "tool") {
        pushUserBlocks([
          {
            type: "tool_result",
            tool_use_id: msg.toolCallId ?? "unknown",
            content: msg.content,
          },
        ]);
      }
    }

    const model = request.model ?? this.model;
    const payload: Record<string, unknown> = {
      model,
      max_tokens: request.maxOutputTokens ?? this.maxTokens,
      messages,
    };

    if (request.temperature !== undefined) {
      payload.temperature = request.temperature;
    }
    if (stream) {
      payload.stream = true;
    }

    if (request.staticSystemPrefix !== undefined && request.staticSystemPrefix.length > 0) {
      const systemBlocks: Array<Record<string, unknown>> = [
        {
          type: "text",
          text: request.staticSystemPrefix,
          cache_control: { type: "ephemeral" },
        },
      ];
      const combinedSystem = systemTexts.join("\n\n");
      const remainder = combinedSystem.startsWith(request.staticSystemPrefix)
        ? combinedSystem.slice(request.staticSystemPrefix.length).trim()
        : combinedSystem.trim();
      if (remainder) {
        systemBlocks.push({ type: "text", text: remainder });
      }
      payload.system = systemBlocks;
    } else if (systemTexts.length > 0) {
      payload.system = [
        {
          type: "text",
          text: systemTexts.join("\n\n"),
          cache_control: { type: "ephemeral" },
        },
      ];
    }

    if (request.tools && request.tools.length > 0) {
      payload.tools = request.tools.map((t: ToolDefinition, idx: number) => ({
        name: t.name,
        description: t.description,
        input_schema: stripSchemaMeta(t.parameters),
        ...(idx === request.tools!.length - 1
          ? { cache_control: { type: "ephemeral" } }
          : {}),
      }));
    }

    return payload;
  }

  private async sendRequest(request: LLMRequest, stream: boolean): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.options.apiKey,
          "anthropic-version": "2023-06-01",
        },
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
      this.logger.error("Anthropic API request failed", {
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
    const model = request.model ?? this.model;
    const res = await this.sendRequest(request, false);
    const data = (await res.json()) as AnthropicResponsePayload;

    const calls: ToolCall[] = [];
    const textChunks: string[] = [];

    for (const block of data.content ?? []) {
      if (block.type === "tool_use" && block.name) {
        calls.push({
          id: block.id ?? `call_${crypto.randomUUID().slice(0, 8)}`,
          name: block.name,
          arguments: block.input ?? {},
        });
      } else if (block.type === "text" && block.text) {
        textChunks.push(block.text);
      }
    }

    return this.buildFinalResponse(
      model,
      startedAt,
      textChunks,
      calls,
      data.usage?.input_tokens ?? 0,
      data.usage?.output_tokens ?? 0,
      data.usage?.cache_read_input_tokens,
      data.stop_reason
    );
  }

  async *generateStream(request: LLMRequest): AsyncIterable<LLMStreamChunk> {
    const startedAt = Date.now();
    const model = request.model ?? this.model;
    const res = await this.sendRequest(request, true);

    if (!res.body) {
      throw new LLMError("Anthropic API stream returned an empty body", {
        kind: "transient",
        provider: this.name,
        status: 502,
      });
    }

    const textChunks: string[] = [];
    const toolBlocks = new Map<
      number,
      { id: string; name: string; input: unknown; jsonParts: string[] }
    >();
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens: number | undefined;
    let finishReason: string | undefined;

    try {
      for await (const sse of readSseEvents(res.body, request.signal)) {
        let ev: AnthropicStreamEvent;
        try {
          ev = JSON.parse(sse.data) as AnthropicStreamEvent;
        } catch {
          throw new LLMError("Anthropic API stream returned malformed JSON", {
            kind: "transient",
            provider: this.name,
            status: 502,
          });
        }

        const eventType = sse.event ?? ev.type;
        if (eventType === "message_start" && ev.message?.usage) {
          if (ev.message.usage.input_tokens !== undefined) {
            inputTokens = ev.message.usage.input_tokens;
          }
          if (ev.message.usage.cache_read_input_tokens !== undefined) {
            cachedInputTokens = ev.message.usage.cache_read_input_tokens;
          }
        } else if (
          eventType === "content_block_start" &&
          ev.content_block?.type === "tool_use" &&
          ev.content_block.name &&
          ev.index !== undefined
        ) {
          toolBlocks.set(ev.index, {
            id: ev.content_block.id ?? `call_${crypto.randomUUID().slice(0, 8)}`,
            name: ev.content_block.name,
            input: ev.content_block.input ?? {},
            jsonParts: [],
          });
        } else if (eventType === "content_block_delta" && ev.delta) {
          if (ev.delta.type === "text_delta" && ev.delta.text) {
            textChunks.push(ev.delta.text);
            yield { type: "delta", text: ev.delta.text };
          } else if (
            ev.delta.type === "input_json_delta" &&
            ev.delta.partial_json !== undefined &&
            ev.index !== undefined
          ) {
            const block = toolBlocks.get(ev.index);
            if (block) {
              block.jsonParts.push(ev.delta.partial_json);
            }
          }
        } else if (eventType === "message_delta") {
          if (ev.delta?.stop_reason !== undefined) {
            finishReason = ev.delta.stop_reason;
          }
          if (ev.usage?.output_tokens !== undefined) {
            outputTokens = ev.usage.output_tokens;
          }
        }
      }
    } catch (err: unknown) {
      throw classifyThrownError(this.name, err, request.signal);
    }

    const calls: ToolCall[] = Array.from(toolBlocks.entries())
      .sort(([a], [b]) => a - b)
      .map(([, block]) => {
        const rawJson = block.jsonParts.join("");
        const parsedArgs =
          rawJson.length > 0
            ? parseToolArgumentsJson(this.name, block.name, rawJson)
            : (block.input ?? {});
        return {
          id: block.id,
          name: block.name,
          arguments: parsedArgs,
        };
      });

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
