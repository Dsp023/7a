import crypto from "node:crypto";
import { AppError } from "../../errors/app-error.js";
import {
  LLMProvider,
  LLMRequest,
  LLMResponse,
  ToolDefinition,
} from "../llm.interface.js";
import { ToolCall } from "../../workspace/transcript.js";

export interface AnthropicAdapterOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  maxTokens?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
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

  constructor(private readonly options: AnthropicAdapterOptions) {
    if (!options.apiKey.trim()) {
      throw new AppError("Anthropic API key is required.", 400, "VALIDATION_ERROR");
    }
    this.model = options.model ?? "claude-3-7-sonnet-latest";
    this.baseUrl = (options.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.maxTokens = options.maxTokens ?? 4096;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private buildPayload(request: LLMRequest): Record<string, unknown> {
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

    const payload: Record<string, unknown> = {
      model: request.model ?? this.model,
      max_tokens: this.maxTokens,
      messages,
    };

    if (systemTexts.length > 0) {
      payload.system = systemTexts.join("\n\n");
    }

    if (request.tools && request.tools.length > 0) {
      payload.tools = request.tools.map((t: ToolDefinition) => ({
        name: t.name,
        description: t.description,
        input_schema: stripSchemaMeta(t.parameters),
      }));
    }

    return payload;
  }

  async generateResponse(request: LLMRequest): Promise<LLMResponse> {
    const res = await this.fetchFn(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.options.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(this.buildPayload(request)),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.error(`[anthropic] HTTP ${res.status}:`, errBody.slice(0, 400));
      throw new AppError(
        `Anthropic API request failed with status ${res.status}`,
        res.status >= 500 ? 502 : 400,
        "INTERNAL_ERROR"
      );
    }

    const data = (await res.json()) as {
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
      };
    };

    const usage = {
      inputTokens: data.usage?.input_tokens ?? 0,
      outputTokens: data.usage?.output_tokens ?? 0,
    };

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
