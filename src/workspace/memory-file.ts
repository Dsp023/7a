
import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { LaneQueue } from "../queue/lane-queue.js";
import { redactSecrets } from "../security/redact.js";
import { WorkspacePaths } from "../bootstrap.js";
import type { MemoryStore } from "./memory-store.interface.js";

export type MemorySource = "explicit" | "compaction" | "manual";

export interface MemoryFact {
  id: string;
  category: string;
  date: string;
  text: string;
  source: MemorySource;
  importance: number;
}

export interface AddFactInput {
  text: string;
  category?: string;
  source?: MemorySource;
  importance?: number;
}

const MEMORY_HEADER =
  "# Memory\n<!-- 7a:memory v1. Edited by 7A and by you. One fact per line. -->\n";
const PENDING_HEADER =
  "# Pending Memory\n<!-- Quarantined candidate facts waiting for user approval. -->\n";

// 1. Atomic write: temp file -> write -> fsync -> close -> rename
export async function atomicWrite(filePath: string, data: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const fh = await fs.open(tmp, "w", 0o600);
  try {
    await fh.writeFile(data, "utf-8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, filePath);
}

// Regex matching: - [m_abc123] 2026-12-02 · Fact text. (source: explicit, importance: 8)
const STRUCTURED_FACT_RE =
  /^-\s+\[([a-zA-Z0-9_-]+)\]\s+(\d{4}-\d{2}-\d{2})\s+·\s+(.+?)\s+\(source:\s*(explicit|compaction|manual),\s*importance:\s*(\d+)\)\s*$/;

export function parseMemoryMarkdown(markdown: string): MemoryFact[] {
  const facts: MemoryFact[] = [];
  let currentCategory = "general";
  const today = new Date().toISOString().slice(0, 10);

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("# ") || line.startsWith("<!--")) continue;

    if (line.startsWith("## ")) {
      currentCategory = line.slice(3).trim().toLowerCase() || "general";
      continue;
    }

    if (line.startsWith("- ")) {
      const match = STRUCTURED_FACT_RE.exec(line);
      if (match) {
        facts.push({
          id: match[1]!,
          category: currentCategory,
          date: match[2]!,
          text: match[3]!.trim(),
          source: match[4] as MemorySource,
          importance: Number(match[5]),
        });
      } else {
        // Tolerate hand-edited plain bullet lines!
        const plainText = line.slice(2).trim();
        if (plainText) {
          facts.push({
            id: `m_${crypto.randomBytes(4).toString("hex")}`,
            category: currentCategory,
            date: today,
            text: plainText,
            source: "manual",
            importance: 5,
          });
        }
      }
    }
  }
  return facts;
}

export function serializeMemoryMarkdown(facts: MemoryFact[], header = MEMORY_HEADER): string {
  const byCategory = new Map<string, MemoryFact[]>();
  for (const fact of facts) {
    const cat = fact.category.trim().toLowerCase() || "general";
    const list = byCategory.get(cat) ?? [];
    list.push(fact);
    byCategory.set(cat, list);
  }

  const sections: string[] = [header.trimEnd()];
  for (const [category, items] of byCategory.entries()) {
    sections.push("", `## ${category}`);
    for (const f of items) {
      sections.push(
        `- [${f.id}] ${f.date} · ${f.text} (source: ${f.source}, importance: ${f.importance})`
      );
    }
  }
  return sections.join("\n") + "\n";
}

export class MemoryFileService implements MemoryStore {
  private static readonly MEMORY_LANE = "workspace:memory";

  constructor(
    private readonly paths: Pick<
      WorkspacePaths,
      "memoryPath" | "pendingMemoryPath" | "soulPath" | "userPath"
    >,
    private readonly queue: LaneQueue
  ) {}

  private async readOptional(filePath: string): Promise<string> {
    try {
      return await fs.readFile(filePath, "utf-8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw err;
    }
  }

  async loadSoul(maxChars = 4000): Promise<string> {
    const content = await this.readOptional(this.paths.soulPath);
    return content.slice(0, maxChars);
  }

  async loadUser(maxChars = 4000): Promise<string> {
    const content = await this.readOptional(this.paths.userPath);
    return content.slice(0, maxChars);
  }

  async listFacts(): Promise<MemoryFact[]> {
    const raw = await this.readOptional(this.paths.memoryPath);
    return parseMemoryMarkdown(raw);
  }

  async listPending(): Promise<MemoryFact[]> {
    const raw = await this.readOptional(this.paths.pendingMemoryPath);
    return parseMemoryMarkdown(raw);
  }

    // TODO 1: Implement addFact(input: AddFactInput): Promise<MemoryFact>
  async addFact(input: AddFactInput): Promise<MemoryFact> {
    return this.queue.enqueue(MemoryFileService.MEMORY_LANE, async () => {
      const facts = await this.listFacts();
      const safeText = String(redactSecrets(input.text)).trim();

      const newFact: MemoryFact = {
        id: `m_${crypto.randomBytes(4).toString("hex")}`,
        category: (input.category ?? "general").trim().toLowerCase() || "general",
        date: new Date().toISOString().slice(0, 10),
        text: safeText,
        source: input.source ?? "explicit",
        importance: Math.min(10, Math.max(1, input.importance ?? 5)),
      };

      facts.push(newFact);
      const md = serializeMemoryMarkdown(facts, MEMORY_HEADER);
      await atomicWrite(this.paths.memoryPath, md);

      return newFact;
    });
  }

  // TODO 2: Implement appendPending(inputs: AddFactInput[]): Promise<MemoryFact[]>
  async appendPending(inputs: AddFactInput[]): Promise<MemoryFact[]> {
    return this.queue.enqueue(MemoryFileService.MEMORY_LANE, async () => {
      const pending = await this.listPending();
      const today = new Date().toISOString().slice(0, 10);
      const added: MemoryFact[] = [];

      for (const input of inputs) {
        const safeText = String(redactSecrets(input.text)).trim();
        const fact: MemoryFact = {
          id: `m_${crypto.randomBytes(4).toString("hex")}`,
          category: (input.category ?? "general").trim().toLowerCase() || "general",
          date: today,
          text: safeText,
          source: input.source ?? "compaction",
          importance: Math.min(10, Math.max(1, input.importance ?? 5)),
        };
        pending.push(fact);
        added.push(fact);
      }

      if (added.length > 0) {
        const md = serializeMemoryMarkdown(pending, PENDING_HEADER);
        await atomicWrite(this.paths.pendingMemoryPath, md);
      }

      return added;
    });
  }

  // TODO 3: Implement forgetFact(id: string): Promise<boolean>
  async forgetFact(id: string): Promise<boolean> {
    return this.queue.enqueue(MemoryFileService.MEMORY_LANE, async () => {
      const facts = await this.listFacts();
      const remaining = facts.filter((fact) => fact.id !== id);

      if (remaining.length === facts.length) {
        return false;
      }

      const md = serializeMemoryMarkdown(remaining, MEMORY_HEADER);
      await atomicWrite(this.paths.memoryPath, md);
      return true;
    });
  }

  async approvePending(id: string): Promise<MemoryFact | null> {
    return this.queue.enqueue(MemoryFileService.MEMORY_LANE, async () => {
      const pending = await this.listPending();
      const target = pending.find((fact) => fact.id === id);
      if (!target) {
        return null;
      }

      const remainingPending = pending.filter((fact) => fact.id !== id);
      const facts = await this.listFacts();
      const approvedFact: MemoryFact = { ...target, source: "manual" };
      facts.push(approvedFact);

      await atomicWrite(this.paths.memoryPath, serializeMemoryMarkdown(facts, MEMORY_HEADER));
      await atomicWrite(
        this.paths.pendingMemoryPath,
        serializeMemoryMarkdown(remainingPending, PENDING_HEADER)
      );
      return approvedFact;
    });
  }

  async rejectPending(id: string): Promise<boolean> {
    return this.queue.enqueue(MemoryFileService.MEMORY_LANE, async () => {
      const pending = await this.listPending();
      const remaining = pending.filter((fact) => fact.id !== id);
      if (remaining.length === pending.length) {
        return false;
      }

      await atomicWrite(
        this.paths.pendingMemoryPath,
        serializeMemoryMarkdown(remaining, PENDING_HEADER)
      );
      return true;
    });
  }
}