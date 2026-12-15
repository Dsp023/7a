import fs from "node:fs/promises";
import { AuditEntry } from "./audit-log.js";
import { UsageEntry } from "./budget.js";
import { renderBox, tui } from "../cli/tui.js";

export interface ActivityStats {
  dateLabel: string;
  agentTurns: number;
  toolCompleted: number;
  toolFailed: number;
  skillsLoaded: number;
  compactions: number;
  subagentsSpawned: number;
  totalTokens: number;
  estimatedCostInr: number;
}

async function readJsonLines<T>(filePath: string): Promise<T[]> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }

  const items: T[] = [];
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      items.push(JSON.parse(line) as T);
    } catch {
      // Skip malformed trailing line
    }
  }
  return items;
}

/**
 * Aggregates local observability metrics from audit.jsonl and usage.jsonl.
 */
export class StatsService {
  constructor(
    private readonly auditLogPath: string,
    private readonly usageLogPath: string
  ) {}

  async compute(datePrefix = new Date().toISOString().slice(0, 10)): Promise<ActivityStats> {
    const [audits, usages] = await Promise.all([
      readJsonLines<AuditEntry>(this.auditLogPath),
      readJsonLines<UsageEntry>(this.usageLogPath),
    ]);

    const matchesDate = (ts?: string): boolean =>
      datePrefix === "all" || Boolean(ts?.startsWith(datePrefix));

    let agentTurns = 0;
    let toolCompleted = 0;
    let toolFailed = 0;
    let skillsLoaded = 0;
    let compactions = 0;
    let subagentsSpawned = 0;

    for (const entry of audits) {
      if (!matchesDate(entry.ts)) continue;
      if (entry.event === "agent_started") agentTurns += 1;
      else if (entry.event === "tool_completed") {
        toolCompleted += 1;
        if (entry.tool === "load_skill") skillsLoaded += 1;
      } else if (entry.event === "tool_failed") {
        toolFailed += 1;
      } else if (entry.event === "compaction_flushed") {
        compactions += 1;
      } else if (entry.event === "subagent_spawned") {
        subagentsSpawned += 1;
      }
    }

    let totalTokens = 0;
    let estimatedCostInr = 0;
    for (const u of usages) {
      if (!matchesDate(u.ts)) continue;
      totalTokens += (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
      estimatedCostInr += u.costInr ?? 0;
    }

    return {
      dateLabel: datePrefix === "all" ? "All-Time" : datePrefix,
      agentTurns,
      toolCompleted,
      toolFailed,
      skillsLoaded,
      compactions,
      subagentsSpawned,
      totalTokens,
      estimatedCostInr: Number(estimatedCostInr.toFixed(4)),
    };
  }

  formatReport(stats: ActivityStats): string {
    const totalTools = stats.toolCompleted + stats.toolFailed;
    return renderBox(`7A Activity (${stats.dateLabel})`, [
      `Agent turns:       ${tui.white(String(stats.agentTurns))}`,
      `Tool calls:        ${tui.white(`${totalTools} (${stats.toolCompleted} ok, ${stats.toolFailed} failed)`)}`,
      `Skills loaded:     ${tui.white(String(stats.skillsLoaded))}`,
      `Compactions:       ${tui.white(String(stats.compactions))}`,
      `Sub-agents:        ${tui.white(String(stats.subagentsSpawned))}`,
      `LLM tokens:        ${tui.white(stats.totalTokens.toLocaleString())}`,
      `Estimated cost:    ${tui.green(`₹${stats.estimatedCostInr.toFixed(2)}`)}`,
    ]);
  }
}
