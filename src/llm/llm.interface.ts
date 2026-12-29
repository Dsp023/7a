import { AppError, ErrorCode } from "../errors/app-error.js";
import { TranscriptMessage, ToolCall } from "../workspace/transcript.js";

export type LLMErrorKind =
  | "rate_limit"
  | "transient"
  | "timeout"
  | "context_length"
  | "auth"
  | "bad_request"
  | "aborted";

export function isRetryableLLMErrorKind(kind: LLMErrorKind): boolean {
  return kind === "rate_limit" || kind === "transient" || kind === "timeout";
}

function defaultStatusForKind(kind: LLMErrorKind): number {
  switch (kind) {
    case "rate_limit":
      return 429;
    case "transient":
      return 502;
    case "timeout":
      return 504;
    case "auth":
      return 401;
    case "aborted":
      return 499;
    case "context_length":
    case "bad_request":
      return 400;
  }
}

function defaultCodeForKind(kind: LLMErrorKind): ErrorCode {
  switch (kind) {
    case "auth":
      return "UNAUTHORIZED";
    case "timeout":
      return "TOOL_TIMEOUT";
    case "aborted":
      return "ACTION_CANCELLED";
    case "context_length":
    case "bad_request":
      return "VALIDATION_ERROR";
    case "rate_limit":
    case "transient":
      return "INTERNAL_ERROR";
  }
}

export interface LLMErrorOptions {
  kind: LLMErrorKind;
  provider?: string | undefined;
  status?: number | undefined;
  retryAfterMs?: number | undefined;
  retryable?: boolean | undefined;
  statusCode?: number | undefined;
  code?: ErrorCode | undefined;
}

export class LLMError extends AppError {
  public readonly kind: LLMErrorKind;
  public readonly provider?: string | undefined;
  public readonly status?: number | undefined;
  public readonly retryAfterMs?: number | undefined;
  public readonly retryable: boolean;

  constructor(message: string, options: LLMErrorOptions) {
    super(
      message,
      options.statusCode ?? defaultStatusForKind(options.kind),
      options.code ?? defaultCodeForKind(options.kind)
    );
    this.name = "LLMError";
    this.kind = options.kind;
    this.provider = options.provider;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.retryable = options.retryable ?? isRetryableLLMErrorKind(options.kind);
  }
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number | undefined;
}

export interface LLMResponseMeta {
  provider?: string | undefined;
  model?: string | undefined;
  latencyMs?: number | undefined;
  finishReason?: string | undefined;
  cachedInputTokens?: number | undefined;
  fallbackFrom?: string | undefined;
}

export type LLMResponse =
  | ({
      type: "final";
      content: string;
      usage: TokenUsage;
    } & LLMResponseMeta)
  | ({
      type: "tool_calls";
      content?: string;
      calls: ToolCall[];
      usage: TokenUsage;
    } & LLMResponseMeta);

export type LLMStreamChunk =
  | { type: "delta"; text: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "done"; response: LLMResponse };

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: unknown;
}

export interface LLMRequest {
  messages: TranscriptMessage[];
  tools?: ToolDefinition[] | undefined;
  model?: string | undefined;
  temperature?: number | undefined;
  signal?: AbortSignal | undefined;
  maxOutputTokens?: number | undefined;
  purpose?: string | undefined;
  staticSystemPrefix?: string | undefined;
}

export interface LLMProvider {
  readonly name: string;
  generateResponse(request: LLMRequest): Promise<LLMResponse>;
  generateStream?(request: LLMRequest): AsyncIterable<LLMStreamChunk>;
  embed?(text: string): Promise<number[]>;
}