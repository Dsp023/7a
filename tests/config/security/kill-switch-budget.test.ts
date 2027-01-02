import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KillSwitch } from "../../../src/security/kill-switch.js";
import { QuotaService } from "../../../src/workspace/budget.js";

describe("KillSwitch & QuotaService", () => {
  let tmpDir: string;
  let usagePath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-quota-test-"));
    usagePath = path.join(tmpDir, "usage.jsonl");
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("KillSwitch triggers per-session or globally and clears cleanly", () => {
    const ks = new KillSwitch();
    expect(ks.isActive("s_01")).toBe(false);

    ks.trigger("s_01");
    expect(ks.isActive("s_01")).toBe(true);
    expect(ks.isActive("s_02")).toBe(false);

    ks.clear("s_01");
    expect(ks.isActive("s_01")).toBe(false);

    ks.trigger();
    expect(ks.isActive("s_01")).toBe(true);
    expect(ks.isActive("s_02")).toBe(true);

    ks.clear();
    expect(ks.isActive("s_01")).toBe(false);
  });

  it("KillSwitch aborts active AbortController on trigger and clears one-shot stop on endTurn", () => {
    const ks = new KillSwitch();
    const childCtrl = ks.startTurn("s_child");
    const parentCtrl = ks.startTurn("s_parent");
    ks.registerParent("s_child", "s_parent");

    expect(ks.getSignal("s_child")).toBe(childCtrl.signal);
    expect(childCtrl.signal.aborted).toBe(false);

    ks.trigger("s_parent");
    expect(parentCtrl.signal.aborted).toBe(true);
    expect(childCtrl.signal.aborted).toBe(true);

    // endTurn clears one-shot session stop so subsequent turns proceed normally
    ks.endTurn("s_parent");
    ks.endTurn("s_child");
    expect(ks.isActive("s_parent")).toBe(false);
    expect(ks.isActive("s_child")).toBe(false);

    // Pre-triggered global stop is NOT cleared by endTurn
    ks.trigger();
    const globalCtrl = ks.startTurn("s_global");
    expect(globalCtrl.signal.aborted).toBe(true);
    ks.endTurn("s_global");
    expect(ks.isActive("s_global")).toBe(true);
  });

  it("QuotaService tracks raw tokens and requests per provider/day with zero currency fields", async () => {
    const unlimited = new QuotaService(usagePath);
    const entry = await unlimited.record({
      sessionId: "s_01",
      runId: "r_01",
      provider: "gemini",
      model: "gemini-2.5-flash",
      usage: { inputTokens: 1_000, outputTokens: 250, cachedInputTokens: 400 },
      day: "2026-12-28",
    });

    expect(entry.day).toBe("2026-12-28");
    expect(entry.cachedInputTokens).toBe(400);
    expect("costInr" in entry).toBe(false);

    await unlimited.record({
      sessionId: "s_01",
      runId: "r_02",
      provider: "anthropic",
      model: "claude-3-7-sonnet-latest",
      usage: { inputTokens: 500, outputTokens: 100 },
      day: "2026-12-28",
    });

    const capped = new QuotaService(usagePath, {
      dailyMaxTokens: 2_000,
      dailyMaxRequests: 3,
      perTurnMaxTokens: 1_500,
      perTurnMaxSteps: 4,
    });
    const snap = await capped.loadToday("2026-12-28");

    expect(snap.totalInputTokens).toBe(1_500);
    expect(snap.totalOutputTokens).toBe(350);
    expect(snap.totalCachedInputTokens).toBe(400);
    expect(snap.totalTokens).toBe(1_850);
    expect(snap.totalRequests).toBe(2);
    expect(snap.byProvider.gemini?.totalTokens).toBe(1_250);
    expect(snap.byProvider.anthropic?.requests).toBe(1);
    expect(capped.isDailyExceeded("2026-12-28")).toBe(false);

    await capped.record({
      sessionId: "s_01",
      runId: "r_03",
      provider: "gemini",
      model: "gemini-2.5-flash",
      usage: { inputTokens: 200, outputTokens: 0 },
      day: "2026-12-28",
    });
    expect(capped.isDailyExceeded("2026-12-28")).toBe(true);

    // UTC day rollover resets active day bucket
    expect(capped.isDailyExceeded("2026-12-29")).toBe(false);
    expect(capped.getSnapshot("2026-12-29").totalTokens).toBe(0);

    // Per-turn circuit breakers
    expect(capped.isTurnExceeded({ turnTokens: 1_500, steps: 2 })).toEqual({
      exceeded: true,
      reason: "TURN_TOKEN_LIMIT_EXCEEDED",
    });
    expect(capped.isTurnExceeded({ turnTokens: 100, steps: 5 })).toEqual({
      exceeded: true,
      reason: "TURN_STEP_LIMIT_EXCEEDED",
    });
    expect(capped.isTurnExceeded({ turnTokens: 100, steps: 2 })).toEqual({
      exceeded: false,
    });
  });

  it("QuotaService serializes concurrent record() calls without losing entries", async () => {
    const quota = new QuotaService(usagePath);
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        quota.record({
          sessionId: "s_conc",
          runId: `r_${idx}`,
          provider: "gemini",
          model: "gemini-2.5-flash",
          usage: { inputTokens: 10, outputTokens: 5 },
          day: "2026-12-29",
        })
      )
    );

    const reloaded = new QuotaService(usagePath);
    const snap = await reloaded.loadToday("2026-12-29");
    expect(snap.totalRequests).toBe(12);
    expect(snap.totalTokens).toBe(180);
  });

  it("QuotaService persists purpose/fallbackFrom and aggregates UTC monthly usage with zero currency fields", async () => {
    const quota = new QuotaService(usagePath);
    expect(quota.utcMonth(new Date("2026-12-31T23:59:59Z"))).toBe("2026-12");

    const entry1 = await quota.record({
      sessionId: "s_m1",
      runId: "r_m1",
      provider: "gemini",
      model: "gemini-2.5-flash",
      purpose: "chat",
      usage: { inputTokens: 300, outputTokens: 100, cachedInputTokens: 50 },
      day: "2026-12-01",
    });
    const entry2 = await quota.record({
      sessionId: "s_m1",
      runId: "r_m2",
      provider: "anthropic",
      model: "claude-3-7-sonnet-latest",
      purpose: "fallback",
      fallbackFrom: "gemini/gemini-2.5-flash",
      usage: { inputTokens: 200, outputTokens: 50 },
      day: "2026-12-31",
    });
    await quota.record({
      sessionId: "s_m1",
      runId: "r_prev",
      provider: "gemini",
      model: "gemini-2.5-flash",
      purpose: "chat",
      usage: { inputTokens: 999, outputTokens: 999 },
      day: "2026-11-30",
    });

    expect(entry1.purpose).toBe("chat");
    expect(entry2.purpose).toBe("fallback");
    expect(entry2.fallbackFrom).toBe("gemini/gemini-2.5-flash");
    expect("costInr" in entry1).toBe(false);
    expect("costInr" in entry2).toBe(false);

    const reloaded = new QuotaService(usagePath);
    const monthSnap = await reloaded.loadMonth("2026-12");
    expect(monthSnap.month).toBe("2026-12");
    expect(monthSnap.totalInputTokens).toBe(500);
    expect(monthSnap.totalOutputTokens).toBe(150);
    expect(monthSnap.totalCachedInputTokens).toBe(50);
    expect(monthSnap.totalTokens).toBe(650);
    expect(monthSnap.totalRequests).toBe(2);
    expect(monthSnap.byProvider.gemini?.totalTokens).toBe(400);
    expect(monthSnap.byProvider.anthropic?.totalTokens).toBe(250);
    expect(JSON.stringify(monthSnap)).not.toMatch(/inr|₹|cost/i);
  });
});
