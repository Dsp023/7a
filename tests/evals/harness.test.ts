import { describe, expect, it } from "vitest";
import { runEvalSuite } from "../../evals/runner.js";
import { PHASE5_TRAJECTORIES } from "../../evals/trajectories.js";

describe("Phase 5 deterministic evals harness", () => {
  it("registers all 8 required deterministic trajectories", () => {
    const ids = PHASE5_TRAJECTORIES.map((t) => t.id);
    expect(ids).toContain("tool-selection");
    expect(ids).toContain("pre-compaction-memory-flush");
    expect(ids).toContain("standard-permission-and-session-grant");
    expect(ids).toContain("cross-turn-untrusted-taint");
    expect(ids).toContain("repeat-detector-oscillation");
    expect(ids).toContain("quota-guard-circuit-breakers");
    expect(ids).toContain("kill-switch-recovery");
    expect(ids).toContain("fallback-llm-failover");
    expect(ids.length).toBeGreaterThanOrEqual(8);
  });

  it("passes every replayable trajectory deterministically on MockLLMProvider", async () => {
    const report = await runEvalSuite(PHASE5_TRAJECTORIES);

    expect(report.total).toBe(PHASE5_TRAJECTORIES.length);
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(report.total);

    for (const result of report.results) {
      expect(result.passed, `${result.id}: ${result.error ?? result.details ?? "failed"}`).toBe(
        true
      );
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    }
  });
});
