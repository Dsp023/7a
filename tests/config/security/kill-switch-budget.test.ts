import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KillSwitch } from "../../../src/security/kill-switch.js";
import { BudgetService } from "../../../src/workspace/budget.js";

describe("KillSwitch & BudgetService", () => {
  let tmpDir: string;
  let usagePath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-budget-test-"));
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

  it("BudgetService records usage.jsonl even when cap is null, then enforces cap when set", async () => {
    const unlimited = new BudgetService(usagePath, null);
    await unlimited.record({
      sessionId: "s_01",
      runId: "r_01",
      provider: "gemini",
      model: "gemini-2.5-flash",
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    });

    expect(unlimited.currentMonthSpendInr).toBe(25);
    expect(unlimited.isBudgetExceeded()).toBe(false);

    const capped = new BudgetService(usagePath, 30);
    await capped.loadCurrentMonthSpend();
    expect(capped.currentMonthSpendInr).toBe(25);
    expect(capped.isBudgetExceeded()).toBe(false);

    await capped.record({
      sessionId: "s_01",
      runId: "r_02",
      provider: "gemini",
      model: "gemini-2.5-flash",
      usage: { inputTokens: 0, outputTokens: 100_000 },
    });

    expect(capped.currentMonthSpendInr).toBe(35);
    expect(capped.isBudgetExceeded()).toBe(true);
  });
});
