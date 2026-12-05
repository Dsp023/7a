import { z }from "zod";
import { Tool } from "../tool.interface.js";
import { MemoryFileService } from "../../workspace/memory-file.js";
import { SqliteIndexService } from "../../workspace/sqlite-index.js";

const rememberSchema = z.object({
  text: z.string().min(1),
  category: z.string().min(1).default("general"),
  importance: z.number().int().min(1).max(10).default(5),
});

const searchMemorySchema = z.object({
  query: z.string().min(1),
  limit: z.number().int().min(1).max(20).default(5),
});

const forgetMemorySchema = z.object({
  id: z.string().min(1),
});

export function createMemoryTools(
  memoryFile: MemoryFileService,
  sqliteIndex: SqliteIndexService
): Tool[] {
  const rememberTool: Tool = {
    name: "remember",
    description: "Store a durable long-term fact in MEMORY.md and update the search index.",
    schema: rememberSchema,
    permission: "LOW",
    timeoutMs: 5_000,
    idempotent: false,
    writesMemory: true,

    async execute(args: unknown) {
      const parsed = rememberSchema.parse(args);
      const fact = await memoryFile.addFact(parsed);
      sqliteIndex.upsertFact(fact, "MEMORY.md");
      return { success: true, fact };
    },
  };

  const searchMemoryTool: Tool = {
    name: "search_memory",
    description: "Search persistent memories using FTS5 BM25 keyword ranking.",
    schema: searchMemorySchema,
    permission: "LOW",
    timeoutMs: 3_000,
    idempotent: true,

    async execute(args: unknown) {
      const parsed = searchMemorySchema.parse(args);
      const results = sqliteIndex.search(parsed.query, parsed.limit);
      return { success: true, results };
    },
  };

  const forgetMemoryTool: Tool = {
    name: "forget_memory",
    description: "Remove a memory fact by its ID from MEMORY.md and the search index.",
    schema: forgetMemorySchema,
    permission: "MEDIUM",
    timeoutMs: 5_000,
    idempotent: true,
    writesMemory: true,

    async execute(args: unknown) {
      const parsed = forgetMemorySchema.parse(args);
      const deleted = await memoryFile.forgetFact(parsed.id);
      if (deleted) {
        sqliteIndex.deleteByRef(parsed.id, "MEMORY.md");
      }
      return { success: deleted, id: parsed.id };
    },
  };

  return [rememberTool, searchMemoryTool, forgetMemoryTool];
}