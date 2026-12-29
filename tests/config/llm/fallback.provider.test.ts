import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FallbackLLMProvider } from "../../../src/llm/fallback.provider.js";
import {
  LLMError,
  LLMErrorKind,
  LLMProvider,
  LLMRequest,
  LLMResponse,
  LLMStreamChunk,
} from "../../../src/llm/llm.interface.js";
import { AuditLogService } from "../../../src/workspace/audit-log.js";
import { Logger } from "../../../src/observability/logger.js";

function makeLogger() {
  const calls: Array<{ level: string; msg: string; meta?: unknown }> = [];
  const logger: Logger = {
    debug: (msg, meta) => calls.push({ level: "debug", msg, meta }),
    info: (msg, meta) => calls.push({ level: "info", msg, meta }),
    warn: (msg, meta) => calls.push({ level: "warn", msg, meta }),
    error: (msg, meta) => calls.push({ level: "error", msg, meta }),
  };
  return { logger, calls };
}

function makeStubProvider(
  name: string,
  handler: (req: LLMRequest) => Promise<LLMResponse>,
  streamHandler?: (req: LLMRequest) => AsyncIterable<LLMStreamChunk>
): LLMProvider {
  return {
    name,
    generateResponse: handler,
    ...(streamHandler ? { generateStream: streamHandler } : {}),
  };
}

const sampleReq: LLMRequest = {
  messages: [{ sessionId: "s1", role: "user", content: "hello" }],
};

function okResponse(provider: string, model: string, content = "ok"): LLMResponse {
  return {
    type: "final",
    content,
    usage: { inputTokens: 10, outputTokens: 5 },
    provider,
    model,
  };
}

describe("FallbackLLMProvider circuit breaker & failover", () => {
  let tmpDir: string;
  let auditlog: AuditLogService;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-fallback-"));
    auditlog = new AuditLogService(path.join(tmpDir, "audit.jsonl"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("fails over on rate_limit, transient, and timeout, sets fallbackFrom and emits llm_failover audit event", async () => {
    const retryableKinds: LLMErrorKind[] = ["rate_limit", "transient", "timeout"];

    for (const kind of retryableKinds) {
      const { logger, calls } = makeLogger();
      const primary = makeStubProvider("gemini", async () => {
        throw new LLMError(`boom ${kind}`, { kind, provider: "gemini", status: 503 });
      });
      const secondary = makeStubProvider("anthropic", async () =>
        okResponse("anthropic", "claude-3-7-sonnet-latest", `from-${kind}`)
      );

      const router = new FallbackLLMProvider(
        [
          { ref: "gemini/gemini-2.5-flash", provider: primary },
          { ref: "anthropic/claude-3-7-sonnet-latest", provider: secondary },
        ],
        { logger, auditlog }
      );

      const res = await router.generateResponse(sampleReq);
      expect(res.content).toBe(`from-${kind}`);
      expect(res.provider).toBe("anthropic");
      expect(res.model).toBe("claude-3-7-sonnet-latest");
      expect(res.fallbackFrom).toBe("gemini/gemini-2.5-flash");
      expect(typeof res.latencyMs).toBe("number");
      expect(router.lastUsedRef).toBe("anthropic/claude-3-7-sonnet-latest");
      expect(calls.some((c) => c.level === "warn")).toBe(true);
    }

    const entries = await auditlog.readRecent(20);
    const failovers = entries.filter((e) => e.event === "llm_failover");
    expect(failovers).toHaveLength(3);
    expect(failovers[0]?.metadata).toMatchObject({
      from: "gemini/gemini-2.5-flash",
      to: "anthropic/claude-3-7-sonnet-latest",
      reason: "rate_limit",
    });
  });

  it("never fails over on aborted, bad_request, or context_length", async () => {
    for (const kind of ["aborted", "bad_request", "context_length"] as LLMErrorKind[]) {
      const secondarySpy = vi.fn(async () => okResponse("openai", "gpt-4o"));
      const primary = makeStubProvider("gemini", async () => {
        throw new LLMError(`fatal ${kind}`, { kind, provider: "gemini" });
      });
      const secondary = makeStubProvider("openai", secondarySpy);

      const router = new FallbackLLMProvider([
        { ref: "gemini/gemini-2.5-flash", provider: primary },
        { ref: "openai/gpt-4o", provider: secondary },
      ]);

      await expect(router.generateResponse(sampleReq)).rejects.toSatisfy(
        (err: unknown) => err instanceof LLMError && err.kind === kind
      );
      expect(secondarySpy).not.toHaveBeenCalled();
    }
  });

  it("does not fail over on auth by default and opens circuit with long cooldown", async () => {
    let now = 1_000;
    const secondarySpy = vi.fn(async () => okResponse("openai", "gpt-4o", "secondary"));
    const primary = makeStubProvider("gemini", async () => {
      throw new LLMError("invalid api key", { kind: "auth", provider: "gemini", status: 401 });
    });
    const secondary = makeStubProvider("openai", secondarySpy);

    const router = new FallbackLLMProvider(
      [
        { ref: "gemini/gemini-2.5-flash", provider: primary },
        { ref: "openai/gpt-4o", provider: secondary },
      ],
      {
        nowFn: () => now,
        authCooldownMs: 120_000,
        jitterRatio: 0,
      }
    );

    await expect(router.generateResponse(sampleReq)).rejects.toSatisfy(
      (err: unknown) => err instanceof LLMError && err.kind === "auth"
    );
    expect(secondarySpy).not.toHaveBeenCalled();

    const stateAfterAuth = router.getCircuitStates()[0]!;
    expect(stateAfterAuth.state).toBe("open");
    expect(stateAfterAuth.openUntil).toBe(121_000);

    // Subsequent call skips the open circuit and succeeds on secondary
    const res2 = await router.generateResponse(sampleReq);
    expect(res2.content).toBe("secondary");
    expect(res2.fallbackFrom).toBe("gemini/gemini-2.5-flash");
  });

  it("transitions circuit closed -> open -> half-open -> closed with exponential backoff and jitter", async () => {
    let now = 10_000;
    let shouldFail = true;
    const primarySpy = vi.fn(async () => {
      if (shouldFail) {
        throw new LLMError("503 unavailable", {
          kind: "transient",
          provider: "gemini",
          status: 503,
        });
      }
      return okResponse("gemini", "gemini-2.5-flash", "recovered");
    });

    const router = new FallbackLLMProvider(
      [
        { ref: "gemini/gemini-2.5-flash", provider: makeStubProvider("gemini", primarySpy) },
        { ref: "openai/gpt-4o", provider: makeStubProvider("openai", async () => okResponse("openai", "gpt-4o", "fb")) },
      ],
      {
        failureThreshold: 2,
        baseCooldownMs: 1_000,
        maxCooldownMs: 10_000,
        jitterRatio: 0.2,
        randomFn: () => 0.5, // +10% jitter -> 1.1x
        nowFn: () => now,
      }
    );

    // Failure 1: still closed
    await router.generateResponse(sampleReq);
    expect(router.getCircuitStates()[0]!.state).toBe("closed");
    expect(router.getCircuitStates()[0]!.failures).toBe(1);

    // Failure 2: opens circuit for 1000 * (1 + 0.1) = 1100ms
    await router.generateResponse(sampleReq);
    const open1 = router.getCircuitStates()[0]!;
    expect(open1.state).toBe("open");
    expect(open1.openUntil).toBe(11_100);
    expect(primarySpy).toHaveBeenCalledTimes(2);

    // Before cooldown expires: primary is skipped
    now = 11_000;
    const skippedRes = await router.generateResponse(sampleReq);
    expect(skippedRes.content).toBe("fb");
    expect(primarySpy).toHaveBeenCalledTimes(2);

    // At cooldown expiry: half-open probe fails -> reopens with 2x cooldown (2000 * 1.1 = 2200ms)
    now = 11_100;
    await router.generateResponse(sampleReq);
    expect(primarySpy).toHaveBeenCalledTimes(3);
    const open2 = router.getCircuitStates()[0]!;
    expect(open2.state).toBe("open");
    expect(open2.openUntil).toBe(13_300);

    // Next cooldown expires: half-open probe succeeds -> closed
    now = 13_300;
    shouldFail = false;
    const recovered = await router.generateResponse(sampleReq);
    expect(recovered.content).toBe("recovered");
    expect(recovered.fallbackFrom).toBeUndefined();
    const closedAgain = router.getCircuitStates()[0]!;
    expect(closedAgain.state).toBe("closed");
    expect(closedAgain.failures).toBe(0);
  });

  it("throws transient LLMError when all candidates have open circuits", async () => {
    const now = 5_000;
    const primary = makeStubProvider("gemini", async () => {
      throw new LLMError("down", { kind: "transient", provider: "gemini", status: 503 });
    });

    const router = new FallbackLLMProvider(
      [{ ref: "gemini/gemini-2.5-flash", provider: primary }],
      { failureThreshold: 1, baseCooldownMs: 5_000, jitterRatio: 0, nowFn: () => now }
    );

    await expect(router.generateResponse(sampleReq)).rejects.toBeInstanceOf(LLMError);
    await expect(router.generateResponse(sampleReq)).rejects.toSatisfy(
      (err: unknown) => err instanceof LLMError && err.kind === "transient" && err.status === 503
    );
  });

  it("generateStream fails over before first delta, and propagates errors after yielding a delta", async () => {
    const failingBeforeDelta = makeStubProvider(
      "gemini",
      async () => okResponse("gemini", "g"),
      async function* () {
        throw new LLMError("rate limit", { kind: "rate_limit", provider: "gemini", status: 429 });
      }
    );
    const healthyStream = makeStubProvider(
      "openai",
      async () => okResponse("openai", "gpt-4o"),
      async function* () {
        yield { type: "delta", text: "Hi " };
        yield { type: "delta", text: "there" };
        yield { type: "done", response: okResponse("openai", "gpt-4o", "Hi there") };
      }
    );

    const router1 = new FallbackLLMProvider(
      [
        { ref: "gemini/g", provider: failingBeforeDelta },
        { ref: "openai/gpt-4o", provider: healthyStream },
      ],
      { auditlog }
    );

    const chunks: LLMStreamChunk[] = [];
    for await (const chunk of router1.generateStream(sampleReq)) {
      chunks.push(chunk);
    }
    expect(chunks.map((c) => (c.type === "delta" ? c.text : c.response.fallbackFrom))).toEqual([
      "Hi ",
      "there",
      "gemini/g",
    ]);

    const failingMidStream = makeStubProvider(
      "gemini",
      async () => okResponse("gemini", "g"),
      async function* () {
        yield { type: "delta", text: "partial" };
        throw new LLMError("dropped", { kind: "transient", provider: "gemini", status: 503 });
      }
    );
    const backupSpy = vi.fn(async function* (): AsyncIterable<LLMStreamChunk> {
      yield { type: "delta", text: "should not run" };
    });
    const router2 = new FallbackLLMProvider([
      { ref: "gemini/g", provider: failingMidStream },
      { ref: "openai/gpt-4o", provider: makeStubProvider("openai", async () => okResponse("openai", "gpt-4o"), backupSpy) },
    ]);

    const received: LLMStreamChunk[] = [];
    await expect(
      (async () => {
        for await (const chunk of router2.generateStream(sampleReq)) {
          received.push(chunk);
        }
      })()
    ).rejects.toBeInstanceOf(LLMError);
    expect(received).toHaveLength(1);
    expect(backupSpy).not.toHaveBeenCalled();
  });
});
