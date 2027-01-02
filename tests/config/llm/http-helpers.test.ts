import { describe, expect, it } from "vitest";
import {
  classifyHttpError,
  classifyThrownError,
  combineAbortSignals,
  parseRetryAfterMs,
  readSseEvents,
} from "../../../src/llm/http-helpers.js";
import { LLMError } from "../../../src/llm/llm.interface.js";
import { AppError } from "../../../src/errors/app-error.js";

function makeSseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe("LLM HTTP & SSE helpers", () => {
  describe("parseRetryAfterMs", () => {
    it("parses numeric delta-seconds", () => {
      expect(parseRetryAfterMs("2")).toBe(2000);
      expect(parseRetryAfterMs("1.5")).toBe(1500);
      expect(parseRetryAfterMs("0")).toBe(0);
    });

    it("parses HTTP-date relative to nowMs", () => {
      const now = Date.UTC(2026, 0, 1, 0, 0, 0);
      const future = new Date(now + 5000).toUTCString();
      const past = new Date(now - 5000).toUTCString();
      expect(parseRetryAfterMs(future, now)).toBe(5000);
      expect(parseRetryAfterMs(past, now)).toBe(0);
    });

    it("returns undefined for missing or invalid values", () => {
      expect(parseRetryAfterMs(null)).toBeUndefined();
      expect(parseRetryAfterMs("")).toBeUndefined();
      expect(parseRetryAfterMs("not-a-date")).toBeUndefined();
    });
  });

  describe("combineAbortSignals", () => {
    it("aborts when caller signal aborts", () => {
      const controller = new AbortController();
      const combined = combineAbortSignals(controller.signal, 10_000);
      expect(combined.aborted).toBe(false);
      controller.abort(new Error("user cancelled"));
      expect(combined.aborted).toBe(true);
    });

    it("returns a timeout signal when caller signal is omitted", () => {
      const combined = combineAbortSignals(undefined, 10_000);
      expect(combined.aborted).toBe(false);
    });
  });

  describe("classifyHttpError", () => {
    it("classifies 429 as retryable rate_limit and preserves Retry-After", () => {
      const err = classifyHttpError("openai", 429, "rate limited secret-tok", "3");
      expect(err).toBeInstanceOf(LLMError);
      expect(err).toBeInstanceOf(AppError);
      expect(err.kind).toBe("rate_limit");
      expect(err.retryable).toBe(true);
      expect(err.status).toBe(429);
      expect(err.retryAfterMs).toBe(3000);
      expect(err.provider).toBe("openai");
      expect(err.message).not.toContain("secret-tok");
    });

    it("classifies 401 and 403 as non-retryable auth", () => {
      const e401 = classifyHttpError("anthropic", 401, "bad key sk-secret", null);
      expect(e401.kind).toBe("auth");
      expect(e401.retryable).toBe(false);
      expect(e401.status).toBe(401);
      expect(e401.message).not.toContain("sk-secret");

      const e403 = classifyHttpError("gemini", 403, "forbidden", null);
      expect(e403.kind).toBe("auth");
      expect(e403.retryable).toBe(false);
      expect(e403.status).toBe(403);
    });

    it("classifies context overflow responses as context_length", () => {
      const err = classifyHttpError(
        "openai",
        400,
        JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens" } }),
        null
      );
      expect(err.kind).toBe("context_length");
      expect(err.retryable).toBe(false);

      const err413 = classifyHttpError("anthropic", 413, "prompt is too long", null);
      expect(err413.kind).toBe("context_length");
      expect(err413.retryable).toBe(false);
    });

    it("classifies generic 400 as non-retryable bad_request", () => {
      const err = classifyHttpError("gemini", 400, "invalid argument", null);
      expect(err.kind).toBe("bad_request");
      expect(err.retryable).toBe(false);
      expect(err.status).toBe(400);
    });

    it("classifies 500/502/503/504/529 as retryable transient", () => {
      for (const status of [500, 502, 503, 504, 529]) {
        const err = classifyHttpError("anthropic", status, "overloaded", null);
        expect(err.kind).toBe("transient");
        expect(err.retryable).toBe(true);
        expect(err.status).toBe(status);
      }
    });
  });

  describe("classifyThrownError", () => {
    it("returns existing LLMError unchanged", () => {
      const orig = new LLMError("rate limited", { kind: "rate_limit", provider: "gemini", status: 429 });
      expect(classifyThrownError("other", orig)).toBe(orig);
    });

    it("classifies caller abort as aborted", () => {
      const controller = new AbortController();
      controller.abort();
      const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
      const err = classifyThrownError("openai", abortErr, controller.signal);
      expect(err.kind).toBe("aborted");
      expect(err.retryable).toBe(false);
    });

    it("classifies TimeoutError as retryable timeout", () => {
      const timeoutErr = Object.assign(new Error("timed out"), { name: "TimeoutError" });
      const err = classifyThrownError("gemini", timeoutErr);
      expect(err.kind).toBe("timeout");
      expect(err.retryable).toBe(true);
    });

    it("classifies network TypeError as retryable transient", () => {
      const err = classifyThrownError("openai", new TypeError("fetch failed"));
      expect(err.kind).toBe("transient");
      expect(err.retryable).toBe(true);
    });

    it("classifies AppError 5xx as transient and 401 as auth", () => {
      const e500 = classifyThrownError("mock", new AppError("boom", 500, "INTERNAL_ERROR"));
      expect(e500.kind).toBe("transient");
      expect(e500.retryable).toBe(true);

      const e401 = classifyThrownError("mock", new AppError("nope", 401, "UNAUTHORIZED"));
      expect(e401.kind).toBe("auth");
      expect(e401.retryable).toBe(false);
    });
  });

  describe("readSseEvents", () => {
    it("parses events split across arbitrary chunks with CRLF and multiline data", async () => {
      const stream = makeSseStream([
        "event: content_block_delta\r\nda",
        'ta: {"a":1}\r\n',
        'data: line2\r\n\r\ndata: {"done":true}\n\n',
        "data: [DONE]\n\n",
      ]);

      const events: Array<{ event?: string | undefined; data: string }> = [];
      for await (const ev of readSseEvents(stream)) {
        events.push(ev);
      }

      expect(events).toEqual([
        { event: "content_block_delta", data: '{"a":1}\nline2' },
        { data: '{"done":true}' },
      ]);
    });
  });
});
