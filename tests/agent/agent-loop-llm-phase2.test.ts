import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import { CompactionService } from "../../src/agent/compaction.js";
import { ContextBuilder } from "../../src/agent/context-builder.js";
import { LLMError, LLMProvider, LLMRequest } from "../../src/llm/llm.interface.js";
import { LaneQueue } from "../../src/queue/lane-queue.js";
import { KillSwitch } from "../../src/security/kill-switch.js";
import { ToolRegistry } from "../../src/tools/tool-registry.js";
import { AuditLogService } from "../../src/workspace/audit-log.js";
import { QuotaService } from "../../src/workspace/budget.js";
import { MemoryFileService } from "../../src/workspace/memory-file.js";
import { SqliteIndexService } from "../../src/workspace/sqlite-index.js";
import { TranscriptService } from "../../src/workspace/transcript.js";

describe("AgentLoop Phase 2 LLM integration", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-agent-p2-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("propagates signal + staticSystemPrefix and records actual served provider/model/fallbackFrom/cachedInputTokens", async () => {
    const receivedRequests: LLMRequest[] = [];
    const llm: LLMProvider = {
      name: "gemini",
      async generateResponse(req) {
        receivedRequests.push(req);
        return {
          type: "final",
          content: "served by fallback",
          usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60 },
          provider: "anthropic",
          model: "claude-3-7-sonnet-latest",
          fallbackFrom: "gemini/gemini-2.5-flash",
          latencyMs: 42,
          finishReason: "end_turn",
          cachedInputTokens: 60,
        };
      },
    };

    const memoryFile = new MemoryFileService(tmpDir);
    await memoryFile.saveSoul("Helpful agent soul");
    const sqliteIndex = new SqliteIndexService(path.join(tmpDir, "index.sqlite"));
    const contextBuilder = new ContextBuilder(memoryFile, sqliteIndex);
    const transcript = new TranscriptService(path.join(tmpDir, "sessions"));
    const auditlog = new AuditLogService(path.join(tmpDir, "audit.jsonl"));
    const quota = new QuotaService(path.join(tmpDir, "usage.jsonl"), {
      dailyMaxTokens: null,
      dailyMaxRequests: null,
      perTurnMaxTokens: null,
      perTurnMaxSteps: null,
    });
    const killSwitch = new KillSwitch();

    const loop = new AgentLoop({
      llm,
      registry: new ToolRegistry(),
      queue: new LaneQueue(),
      contextBuilder,
      transcript,
      auditlog,
      quota,
      killSwitch,
      modelName: "gemini-2.5-flash",
    });

    const result = await loop.runTurn("s1", "hello");
    expect(result.success).toBe(true);
    expect(receivedRequests[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(receivedRequests[0]?.staticSystemPrefix).toContain("Helpful agent soul");

    const snapshot = quota.getSnapshot();
    expect(snapshot.byProvider["anthropic"]).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 60,
      requests: 1,
    });
    expect(snapshot.byProvider["gemini"]).toBeUndefined();

    const entries = await auditlog.readRecent(20);
    const llmResp = entries.find((e) => e.event === "llm_response");
    expect(llmResp?.metadata).toMatchObject({
      provider: "anthropic",
      model: "claude-3-7-sonnet-latest",
      fallbackFrom: "gemini/gemini-2.5-flash",
      latencyMs: 42,
      finishReason: "end_turn",
      cachedInputTokens: 60,
    });
  });

  it("triggers forced compaction once and retries on context_length LLMError", async () => {
    let calls = 0;
    const llm: LLMProvider = {
      name: "openai",
      async generateResponse() {
        calls += 1;
        if (calls === 1) {
          throw new LLMError("context window exceeded", {
            kind: "context_length",
            provider: "openai",
            status: 400,
          });
        }
        return {
          type: "final",
          content: "recovered after compaction",
          usage: { inputTokens: 30, outputTokens: 10 },
          provider: "openai",
          model: "gpt-4o",
        };
      },
    };

    const transcript = new TranscriptService(path.join(tmpDir, "sessions"));
    const auditlog = new AuditLogService(path.join(tmpDir, "audit.jsonl"));
    const memoryFile = new MemoryFileService(tmpDir);
    const compaction = new CompactionService({
      llm: {
        name: "openai",
        async generateResponse() {
          return {
            type: "final",
            content: JSON.stringify({ facts: [], summary: "compact summary" }),
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        },
      },
      memoryFile,
      transcript,
      auditlog,
      contextLimitTokens: 8_000,
    });
    const maybeFlushSpy = vi.spyOn(compaction, "maybeFlush");

    const loop = new AgentLoop({
      llm,
      registry: new ToolRegistry(),
      queue: new LaneQueue(),
      transcript,
      auditlog,
      compaction,
    });

    const result = await loop.runTurn("s2", "very long turn");
    expect(result.success).toBe(true);
    expect(result.message).toBe("recovered after compaction");
    expect(calls).toBe(2);
    expect(maybeFlushSpy).toHaveBeenCalledWith(
      "s2",
      expect.any(Array),
      expect.objectContaining({ force: true })
    );
  });
});
