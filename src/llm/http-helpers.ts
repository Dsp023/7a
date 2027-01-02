import { AppError } from "../errors/app-error.js";
import { LLMError, LLMErrorKind } from "./llm.interface.js";

const CONTEXT_LENGTH_PATTERN =
  /context[_ ]?length|token limit|too many tokens|maximum context|exceeds the maximum|prompt is too long|input token count|context window/i;

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export function combineAbortSignals(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) {
    return timeoutSignal;
  }
  return AbortSignal.any([callerSignal, timeoutSignal]);
}

export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs: number = Date.now()
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.max(0, Math.round(seconds * 1000));
  }

  const targetMs = Date.parse(trimmed);
  if (Number.isNaN(targetMs)) return undefined;
  return Math.max(0, targetMs - nowMs);
}

export function classifyHttpError(
  provider: string,
  status: number,
  errBody: string,
  retryAfterHeader: string | null
): LLMError {
  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
    return new LLMError(`${provider} API rate limited (HTTP 429)`, {
      kind: "rate_limit",
      provider,
      status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }

  if (status === 401 || status === 403) {
    return new LLMError(`${provider} API authentication failed (HTTP ${status})`, {
      kind: "auth",
      provider,
      status,
    });
  }

  if (status === 413 || (status === 400 && CONTEXT_LENGTH_PATTERN.test(errBody))) {
    return new LLMError(`${provider} API context length exceeded (HTTP ${status})`, {
      kind: "context_length",
      provider,
      status,
    });
  }

  if (status >= 500) {
    return new LLMError(`${provider} API request failed with status ${status}`, {
      kind: "transient",
      provider,
      status,
    });
  }

  return new LLMError(`${provider} API request rejected with status ${status}`, {
    kind: "bad_request",
    provider,
    status,
  });
}

export function classifyThrownError(
  provider: string,
  err: unknown,
  callerSignal?: AbortSignal | undefined
): LLMError {
  if (err instanceof LLMError) {
    return err;
  }

  if (callerSignal?.aborted) {
    return new LLMError(`${provider} API request aborted by caller`, {
      kind: "aborted",
      provider,
    });
  }

  if (err instanceof Error) {
    if (err.name === "TimeoutError") {
      return new LLMError(`${provider} API request timed out`, {
        kind: "timeout",
        provider,
      });
    }
    if (err.name === "AbortError") {
      return new LLMError(`${provider} API request timed out`, {
        kind: "timeout",
        provider,
      });
    }
  }

  if (err instanceof AppError) {
    let kind: LLMErrorKind = "bad_request";
    if (err.statusCode === 429) {
      kind = "rate_limit";
    } else if (err.statusCode === 401 || err.statusCode === 403) {
      kind = "auth";
    } else if (err.statusCode === 408 || err.statusCode === 504) {
      kind = "timeout";
    } else if (err.statusCode >= 500) {
      kind = "transient";
    }
    return new LLMError(err.message, {
      kind,
      provider,
      status: err.statusCode,
    });
  }

  const errCode =
    err && typeof err === "object"
      ? ((err as { code?: unknown; cause?: { code?: unknown } }).code ??
        (err as { cause?: { code?: unknown } }).cause?.code)
      : undefined;
  if (
    err instanceof TypeError ||
    (typeof errCode === "string" && NETWORK_ERROR_CODES.has(errCode))
  ) {
    return new LLMError(`${provider} API network error`, {
      kind: "transient",
      provider,
    });
  }

  const message = err instanceof Error ? err.message : String(err);
  if (CONTEXT_LENGTH_PATTERN.test(message)) {
    return new LLMError(`${provider} API context length exceeded`, {
      kind: "context_length",
      provider,
    });
  }

  return new LLMError(`${provider} API request failed`, {
    kind: "bad_request",
    provider,
  });
}

export function stripSchemaMeta(schema: unknown): unknown {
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

export function parseToolArgumentsJson(
  provider: string,
  toolName: string,
  rawArgs: string | undefined
): unknown {
  if (rawArgs === undefined || rawArgs.trim() === "") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArgs);
  } catch {
    throw new LLMError(
      `${provider} returned malformed JSON arguments for tool '${toolName}'`,
      { kind: "bad_request", provider }
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LLMError(
      `${provider} returned non-object JSON arguments for tool '${toolName}'`,
      { kind: "bad_request", provider }
    );
  }
  return parsed;
}

export async function sleepWithSignal(
  ms: number,
  signal?: AbortSignal | undefined
): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new LLMError("Request aborted during retry wait", { kind: "aborted" });
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new LLMError("Request aborted during retry wait", { kind: "aborted" }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface SseEvent {
  event?: string | undefined;
  data: string;
}

function flushSseBlock(block: string): SseEvent | "done" | null {
  let eventName: string | undefined;
  const dataLines: string[] = [];

  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    const rawValue = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;

    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) return null;
  const data = dataLines.join("\n");
  if (data === "[DONE]") return "done";
  return eventName !== undefined ? { event: eventName, data } : { data };
}

export async function* readSseEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal | undefined
): AsyncGenerator<SseEvent, void, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      if (signal?.aborted) {
        throw new LLMError("SSE stream aborted by caller", { kind: "aborted" });
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

      let sepIdx = buffer.indexOf("\n\n");
      while (sepIdx !== -1) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        const parsed = flushSseBlock(block);
        if (parsed === "done") return;
        if (parsed) yield parsed;
        sepIdx = buffer.indexOf("\n\n");
      }
    }

    buffer += decoder.decode().replace(/\r\n/g, "\n");
    const trailing = buffer.trim();
    if (trailing) {
      const parsed = flushSseBlock(trailing);
      if (parsed && parsed !== "done") {
        yield parsed;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
