import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLogService } from "../../../src/workspace/audit-log.js";
import { QuotaService } from "../../../src/workspace/budget.js";
import { SqliteIndexService } from "../../../src/workspace/sqlite-index.js";
import { StatsService } from "../../../src/workspace/stats.js";

describe("Hybrid Vector/RRF Search & StatsService", () => {
  let tmpDir: string;
  let index: SqliteIndexService;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-hybrid-stats-"));
    index = new SqliteIndexService(":memory:");
  });

  afterEach(async () => {
    index.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("searchHybrid finds semantic matches with zero keyword overlap and fuses FTS5 + Vector via RRF", () => {
    index.upsertFact(
      {
        id: "m_ts",
        category: "preference",
        date: "2026-12-15",
        text: "User prefers TypeScript",
        source: "explicit",
        importance: 9,
      },
      "MEMORY.md",
      [0.95, 0.1, 0.0] // "programming language" vector axis
    );

    index.upsertFact(
      {
        id: "m_city",
        category: "profile",
        date: "2026-12-15",
        text: "User lives in Hyderabad",
        source: "explicit",
        importance: 6,
      },
      "MEMORY.md",
      [0.0, 0.1, 0.95] // "location" vector axis
    );

    // Query has zero exact keyword overlap ("coding language"), but vector matches m_ts
    const results = index.searchHybrid("coding language", [0.92, 0.15, 0.0], 5);
    expect(results).toHaveLength(2);
    expect(results[0]?.ref).toBe("m_ts");
    expect(results[0]?.score).toBeGreaterThan(results[1]!.score);
  });

  it("StatsService aggregates turns, tool outcomes, skills, compactions, and raw token/request metrics", async () => {
    const auditPath = path.join(tmpDir, "audit.jsonl");
    const usagePath = path.join(tmpDir, "usage.jsonl");

    const audit = new AuditLogService(auditPath);
    const quota = new QuotaService(usagePath);
    const today = new Date().toISOString().slice(0, 10);

    await audit.append({ event: "agent_started", sessionId: "s1" });
    await audit.append({ event: "tool_completed", tool: "get_current_time" });
    await audit.append({ event: "tool_completed", tool: "load_skill" });
    await audit.append({ event: "tool_failed", tool: "read_file", error: "ENOENT" });
    await audit.append({ event: "compaction_flushed", sessionId: "s1" });
    await audit.append({ event: "subagent_spawned", sessionId: "s1" });

    await quota.record({
      sessionId: "s1",
      runId: "r1",
      provider: "gemini",
      model: "gemini-2.5-flash",
      usage: { inputTokens: 1_000, outputTokens: 500, cachedInputTokens: 200 },
    });

    const statsService = new StatsService(auditPath, usagePath);
    const stats = await statsService.compute(today);

    expect(stats.agentTurns).toBe(1);
    expect(stats.toolCompleted).toBe(2);
    expect(stats.toolFailed).toBe(1);
    expect(stats.skillsLoaded).toBe(1);
    expect(stats.compactions).toBe(1);
    expect(stats.subagentsSpawned).toBe(1);
    expect(stats.totalInputTokens).toBe(1_000);
    expect(stats.totalOutputTokens).toBe(500);
    expect(stats.totalCachedInputTokens).toBe(200);
    expect(stats.totalTokens).toBe(1_500);
    expect(stats.totalRequests).toBe(1);
    expect(stats.byProvider.gemini).toEqual({
      inputTokens: 1_000,
      outputTokens: 500,
      cachedInputTokens: 200,
      totalTokens: 1_500,
      requests: 1,
    });
    expect("estimatedCostInr" in stats).toBe(false);

    const report = statsService.formatReport(stats);
    expect(report).toContain("Agent turns:       1");
    expect(report).toContain("Tool calls:        3 (2 ok, 1 failed)");
    expect(report).not.toMatch(/INR|₹|cost/i);
  });
});
