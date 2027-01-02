import { z } from "zod";
import { Tool } from "../tool.interface.js";
import type { MemoryFact } from "../../workspace/memory-file.js";
import type { MemoryIndex, MemoryStore } from "../../workspace/memory-store.interface.js";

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

type SyncOp =
  | { kind: "upsert"; fact: MemoryFact; source: string }
  | { kind: "delete"; ref: string; source: string };

/**
 * Serialized reconciliation queue for SQLite index mutations that fail transiently.
 */
export class MemorySyncQueue {
  private readonly pending: SyncOp[] = [];
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly index: MemoryIndex) {}

  enqueueUpsert(fact: MemoryFact, source = "MEMORY.md"): void {
    this.pending.push({ kind: "upsert", fact, source });
  }

  enqueueDelete(ref: string, source = "MEMORY.md"): void {
    this.pending.push({ kind: "delete", ref, source });
  }

  get size(): number {
    return this.pending.length;
  }

  async drain(): Promise<void> {
    const run = async (): Promise<void> => {
      while (this.pending.length > 0) {
        const op = this.pending[0]!;
        if (op.kind === "upsert") {
          this.index.upsertFact(op.fact, op.source);
        } else {
          this.index.deleteByRef(op.ref, op.source);
        }
        this.pending.shift();
      }
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    await next;
  }
}

const defaultQueuesByIndex = new WeakMap<MemoryIndex, MemorySyncQueue>();

function getDefaultSyncQueue(index: MemoryIndex): MemorySyncQueue {
  let queue = defaultQueuesByIndex.get(index);
  if (!queue) {
    queue = new MemorySyncQueue(index);
    defaultQueuesByIndex.set(index, queue);
  }
  return queue;
}

export function createMemoryTools(
  memoryFile: MemoryStore,
  sqliteIndex: MemoryIndex,
  syncQueue?: MemorySyncQueue
): Tool[] {
  const queue = syncQueue ?? getDefaultSyncQueue(sqliteIndex);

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
      let indexPending = false;
      try {
        await queue.drain();
        sqliteIndex.upsertFact(fact, "MEMORY.md");
      } catch {
        queue.enqueueUpsert(fact, "MEMORY.md");
        indexPending = true;
      }
      return indexPending ? { success: true, fact, indexPending: true } : { success: true, fact };
    },
  };

  const searchMemoryTool: Tool = {
    name: "search_memory",
    description: "Search persistent memories using hybrid FTS5 BM25 keyword and vector ranking.",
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
        let indexPending = false;
        try {
          await queue.drain();
          sqliteIndex.deleteByRef(parsed.id, "MEMORY.md");
        } catch {
          queue.enqueueDelete(parsed.id, "MEMORY.md");
          indexPending = true;
        }
        return indexPending
          ? { success: deleted, id: parsed.id, indexPending: true }
          : { success: deleted, id: parsed.id };
      }
      return { success: deleted, id: parsed.id };
    },
  };

  return [rememberTool, searchMemoryTool, forgetMemoryTool];
}