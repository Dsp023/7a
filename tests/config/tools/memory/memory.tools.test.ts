import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { bootstrapWorkspace, WorkspacePaths } from "../../../../src/bootstrap.js";
import { LaneQueue } from "../../../../src/queue/lane-queue.js";
import { ToolRegistry } from "../../../../src/tools/tool-registry.js";
import { createMemoryTools } from "../../../../src/tools/memory/memory.tools.js";
import { MemoryFact, MemoryFileService } from "../../../../src/workspace/memory-file.js";
import {
  IndexedSearchResult,
  SqliteIndexService,
} from "../../../../src/workspace/sqlite-index.js";
describe("Memory Tools Integration Lifecycle", () => {
  let tmpDir: string;
  let paths: WorkspacePaths;
  let memoryFile: MemoryFileService;
  let sqliteIndex: SqliteIndexService;
  let registry: ToolRegistry;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-mem-tools-"));
    paths = await bootstrapWorkspace(tmpDir);
    memoryFile = new MemoryFileService(paths, new LaneQueue());
    sqliteIndex = new SqliteIndexService(paths.sqliteIndexPath);
    registry = new ToolRegistry();
    for (const tool of createMemoryTools(memoryFile, sqliteIndex)) {
      registry.register(tool);
    }
  });

  afterEach(async () => {
    try {
      sqliteIndex.close();
    } catch {
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("remembers, searches, survives index.sqlite deletion via rebuild, and forgets", async () => {
    const remember = registry.get("remember")!;
    const searchMemory = registry.get("search_memory")!;
    const forgetMemory = registry.get("forget_memory")!;

    const rememberRes = (await remember.execute({
      text: "User prefers TypeScript",
      category: "preference",
      importance: 9,
    })) as { success: boolean; fact: MemoryFact };
    expect(rememberRes.success).toBe(true);

    const memoryContent = await fs.readFile(paths.memoryPath, "utf-8");
    expect(memoryContent).toContain("User prefers TypeScript");

    const searchRes = (await searchMemory.execute({
      query: "TypeScript",
    })) as { success: boolean; results: IndexedSearchResult[] };

    expect(searchRes.success).toBe(true);
    expect(searchRes.results[0]?.ref).toBe(rememberRes.fact.id);

    sqliteIndex.close();
    await fs.rm(paths.sqliteIndexPath, { force: true });

    sqliteIndex = new SqliteIndexService(paths.sqliteIndexPath);
    sqliteIndex.rebuildFromFacts(await memoryFile.listFacts());

    const rebuiltSearch = createMemoryTools(memoryFile, sqliteIndex).find(
      (t) => t.name === "search_memory"
    )!;
    const rebuiltForget = createMemoryTools(memoryFile, sqliteIndex).find(
      (t) => t.name === "forget_memory"
    )!;

    const rebuiltSearchRes = (await rebuiltSearch.execute({
      query: "TypeScript",
    })) as { success: boolean; results: IndexedSearchResult[] };
    expect(rebuiltSearchRes.success).toBe(true);
    expect(rebuiltSearchRes.results[0]?.ref).toBe(rememberRes.fact.id);

    const forgetRes = (await rebuiltForget.execute({
      id: rememberRes.fact.id,
    })) as { success: boolean; id: string };
    expect(forgetRes.success).toBe(true);

    expect(await memoryFile.listFacts()).toHaveLength(0);

    const postForgetSearchRes = (await rebuiltSearch.execute({
      query: "TypeScript",
    })) as { success: boolean; results: IndexedSearchResult[] };
    expect(postForgetSearchRes.success).toBe(true);
    expect(postForgetSearchRes.results).toEqual([]);
  });

  it("queues and retries failed SQLite index writes via serialized reconciliation queue", async () => {
    let failNextUpsert = true;
    const origUpsert = sqliteIndex.upsertFact.bind(sqliteIndex);
    sqliteIndex.upsertFact = ((fact, source, embedding, opts) => {
      if (failNextUpsert) {
        failNextUpsert = false;
        throw new Error("SQLITE_BUSY");
      }
      return origUpsert(fact, source, embedding, opts);
    }) as typeof sqliteIndex.upsertFact;

    const remember = createMemoryTools(memoryFile, sqliteIndex).find(
      (t) => t.name === "remember"
    )!;
    const search = createMemoryTools(memoryFile, sqliteIndex).find(
      (t) => t.name === "search_memory"
    )!;

    const first = (await remember.execute({
      text: "User works on distributed systems",
      category: "work",
      importance: 8,
    })) as { success: boolean; indexPending?: boolean; fact: MemoryFact };
    expect(first.success).toBe(true);
    expect(first.indexPending).toBe(true);
    expect(await memoryFile.listFacts()).toHaveLength(1);

    // Subsequent write drains the queued retry automatically
    await remember.execute({
      text: "User uses Vitest",
      category: "testing",
      importance: 7,
    });

    const found = (await search.execute({ query: "distributed" })) as {
      success: boolean;
      results: IndexedSearchResult[];
    };
    expect(found.results[0]?.ref).toBe(first.fact.id);
  });
});
