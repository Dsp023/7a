import fs from "node:fs/promises";
import { AuditEntry } from "./audit-log.js";
import { ProviderDayUsage, UsageEntry, utcDay } from "./budget.js";
import { renderBox, tui } from "../cli/tui.js";

export interface ActivityStats {
  dateLabel: string;
  agentTurns: number;
  toolCompleted: number;
  toolFailed: number;
  skillsLoaded: number;
  compactions: number;
  subagentsSpawned: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedInputTokens: number;
  totalTokens: number;
  totalRequests: number;
  byProvider: Record<string, ProviderDayUsage>;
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

  async compute(datePrefix = utcDay()): Promise<ActivityStats> {
    const [audits, usages] = await Promise.all([
      readJsonLines<AuditEntry>(this.auditLogPath),
      readJsonLines<Partial<UsageEntry>>(this.usageLogPath),
    ]);

    const matchesDate = (ts?: string, day?: string): boolean =>
      datePrefix === "all" ||
      day === datePrefix ||
      Boolean(ts?.startsWith(datePrefix));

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

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedInputTokens = 0;
    let totalTokens = 0;
    let totalRequests = 0;
    const byProvider: Record<string, ProviderDayUsage> = {};

    for (const u of usages) {
      if (!matchesDate(u.ts, u.day)) continue;
      const input = u.inputTokens ?? 0;
      const output = u.outputTokens ?? 0;
      const cached = u.cachedInputTokens ?? 0;
      const total = input + output;
      const provider = u.provider ?? "unknown";

      totalInputTokens += input;
      totalOutputTokens += output;
      totalCachedInputTokens += cached;
      totalTokens += total;
      totalRequests += 1;

      const prev = byProvider[provider] ?? {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        totalTokens: 0,
        requests: 0,
      };
      byProvider[provider] = {
        inputTokens: prev.inputTokens + input,
        outputTokens: prev.outputTokens + output,
        cachedInputTokens: prev.cachedInputTokens + cached,
        totalTokens: prev.totalTokens + total,
        requests: prev.requests + 1,
      };
    }

    return {
      dateLabel: datePrefix === "all" ? "All-Time" : datePrefix,
      agentTurns,
      toolCompleted,
      toolFailed,
      skillsLoaded,
      compactions,
      subagentsSpawned,
      totalInputTokens,
      totalOutputTokens,
      totalCachedInputTokens,
      totalTokens,
      totalRequests,
      byProvider,
    };
  }

  formatReport(stats: ActivityStats): string {
    const totalTools = stats.toolCompleted + stats.toolFailed;
    const providerLines = Object.entries(stats.byProvider).map(
      ([provider, usage]) =>
        `  ${provider}: ${tui.white(`${usage.totalTokens.toLocaleString()} tokens (${usage.requests} req)`)}`
    );
    return renderBox(`7A Activity (${stats.dateLabel})`, [
      `Agent turns:       ${tui.white(String(stats.agentTurns))}`,
      `Tool calls:        ${tui.white(`${totalTools} (${stats.toolCompleted} ok, ${stats.toolFailed} failed)`)}`,
      `Skills loaded:     ${tui.white(String(stats.skillsLoaded))}`,
      `Compactions:       ${tui.white(String(stats.compactions))}`,
      `Sub-agents:        ${tui.white(String(stats.subagentsSpawned))}`,
      `LLM requests:      ${tui.white(String(stats.totalRequests))}`,
      `LLM tokens:        ${tui.white(`${stats.totalTokens.toLocaleString()} (in ${stats.totalInputTokens.toLocaleString()}, out ${stats.totalOutputTokens.toLocaleString()}, cached ${stats.totalCachedInputTokens.toLocaleString()})`)}`,
      ...providerLines,
    ]);
  }
}
