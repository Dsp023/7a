import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import { ContextBuilder } from "../../src/agent/context-builder.js";
import { bootstrapWorkspace, WorkspacePaths } from "../../src/bootstrap.js";
import { MockLLMProvider } from "../../src/llm/mock.provider.js";
import { LaneQueue } from "../../src/queue/lane-queue.js";
import { ToolRegistry } from "../../src/tools/tool-registry.js";
import { AuditLogService } from "../../src/workspace/audit-log.js";
import { MemoryFileService } from "../../src/workspace/memory-file.js";
import { SqliteIndexService } from "../../src/workspace/sqlite-index.js";
import { TranscriptService } from "../../src/workspace/transcript.js";

describe("ContextBuilder & Milestone 3 (Hybrid Memory Recall)", () => {
  let tmpDir: string;
  let paths: WorkspacePaths;
  let sqliteIndex: SqliteIndexService;
  let memoryFile: MemoryFileService;
  let queue: LaneQueue;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-ctx-test-"));
    paths = await bootstrapWorkspace(tmpDir);
    queue = new LaneQueue();
    memoryFile = new MemoryFileService(paths, queue);
    sqliteIndex = new SqliteIndexService(paths.sqliteIndexPath);
  });

  afterEach(async () => {
    sqliteIndex.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("injects SOUL.md and top relevant FTS5 memories into system prompt without saving it to JSONL", async () => {
    // 1. Seed durable fact from a prior session
    const fact = await memoryFile.addFact({
      text: "User prefers TypeScript",
      category: "preference",
      importance: 9,
    });
    sqliteIndex.upsertFact(fact, "MEMORY.md");

    // 2. Wire AgentLoop with ContextBuilder
    const llm = new MockLLMProvider([
      {
        type: "final",
        content: "You prefer TypeScript.",
        usage: { inputTokens: 60, outputTokens: 10 },
      },
    ]);
    const agent = new AgentLoop({
      llm,
      registry: new ToolRegistry(),
      queue,
      transcript: new TranscriptService(paths.sessionsDir),
      auditlog: new AuditLogService(paths.auditLogPath),
      contextBuilder: new ContextBuilder(memoryFile, sqliteIndex),
    });

    // 3. Run turn
    const result = await agent.runTurn("s_mem", "Which language do I prefer?");
    expect(result.success).toBe(true);

    // 4. Verify LLM saw the dynamic system prompt with the recalled memory
    const sentMessages = llm.requests[0]?.messages ?? [];
    expect(sentMessages[0]?.role).toBe("system");
    expect(sentMessages[0]?.content).toContain("User prefers TypeScript");
    expect(sentMessages[0]?.content).toContain("[SOUL]");

    // 5. Verify dynamic system prompt was NOT saved into sessions/s_mem.jsonl
    const savedHistory = await new TranscriptService(paths.sessionsDir).read("s_mem");
    expect(savedHistory.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("formats recalled memories with [source | date | trust] tags, reflects activeAllowedTools, and bounds memory size", async () => {
    for (let i = 0; i < 6; i++) {
      const fact = await memoryFile.addFact({
        text: `TypeScript fact ${i}: ${"x".repeat(300)}`,
        category: "preference",
        importance: 8,
      });
      sqliteIndex.upsertFact(fact, "MEMORY.md");
    }

    const retrieved: number[] = [];
    const builder = new ContextBuilder(memoryFile, sqliteIndex);
    const msgs = await builder.buildMessages("s_ctx", "TypeScript", [], {
      allowedTools: new Set(["read_file", "get_current_time"]),
      maxMemoryChars: 800,
      onMemoryRetrieved: (items) => retrieved.push(items.length),
    });

    const systemContent = msgs[0]?.content ?? "";
    expect(systemContent).toContain("[ACTIVE TOOLS]");
    expect(systemContent).toContain("read_file");
    expect(systemContent).toContain("get_current_time");
    expect(systemContent).not.toContain("delete_file");
    expect(systemContent).toMatch(/\[MEMORY\.md \| [^|\]]+ \| trusted\]/);
    expect(retrieved[0]).toBeGreaterThan(0);

    const parts = await builder.buildPromptParts("s_ctx", "TypeScript", {
      allowedTools: new Set(["read_file"]),
      maxMemoryChars: 800,
    });
    expect(parts.staticPrefix).toContain("[SOUL]");
    expect(parts.dynamicSuffix).toContain("[RELEVANT MEMORIES]");
    expect(parts.dynamicSuffix.length).toBeLessThan(1500);
  });
});