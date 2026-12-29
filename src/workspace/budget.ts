import fs from "node:fs/promises";
import path from "node:path";
import { TokenUsage } from "../llm/llm.interface.js";

export interface QuotaLimits {
  dailyMaxTokens: number | null;
  dailyMaxRequests: number | null;
  perTurnMaxTokens: number | null;
  perTurnMaxSteps: number | null;
}

export interface UsageEntry {
  ts: string;
  day: string;
  sessionId: string;
  runId: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number | undefined;
}

export interface ProviderDayUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  requests: number;
}

export interface QuotaSnapshot {
  day: string;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedInputTokens: number;
  totalTokens: number;
  totalRequests: number;
  byProvider: Record<string, ProviderDayUsage>;
}

export interface QuotaRecordInput {
  sessionId: string;
  runId: string;
  provider: string;
  model: string;
  usage: TokenUsage;
  day?: string | undefined;
}

export type TurnQuotaReason =
  | "TURN_TOKEN_LIMIT_EXCEEDED"
  | "TURN_STEP_LIMIT_EXCEEDED";

export interface TurnQuotaResult {
  exceeded: boolean;
  reason?: TurnQuotaReason | undefined;
}

export interface QuotaGuard {
  loadToday(day?: string): Promise<QuotaSnapshot>;
  record(params: QuotaRecordInput): Promise<UsageEntry>;
  getSnapshot(day?: string): QuotaSnapshot;
  isDailyExceeded(day?: string): boolean;
  isTurnExceeded(params: { turnTokens: number; steps: number }): TurnQuotaResult;
}

export function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function emptySnapshot(day: string): QuotaSnapshot {
  return {
    day,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCachedInputTokens: 0,
    totalTokens: 0,
    totalRequests: 0,
    byProvider: {},
  };
}

function cloneSnapshot(snapshot: QuotaSnapshot): QuotaSnapshot {
  const byProvider: Record<string, ProviderDayUsage> = {};
  for (const [provider, usage] of Object.entries(snapshot.byProvider)) {
    byProvider[provider] = { ...usage };
  }
  return {
    ...snapshot,
    byProvider,
  };
}

function applyEntryToSnapshot(snapshot: QuotaSnapshot, entry: UsageEntry): void {
  const input = Math.max(0, entry.inputTokens ?? 0);
  const output = Math.max(0, entry.outputTokens ?? 0);
  const cached = Math.max(0, entry.cachedInputTokens ?? 0);
  const total = input + output;

  snapshot.totalInputTokens += input;
  snapshot.totalOutputTokens += output;
  snapshot.totalCachedInputTokens += cached;
  snapshot.totalTokens += total;
  snapshot.totalRequests += 1;

  const existing = snapshot.byProvider[entry.provider] ?? {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0,
    requests: 0,
  };
  snapshot.byProvider[entry.provider] = {
    inputTokens: existing.inputTokens + input,
    outputTokens: existing.outputTokens + output,
    cachedInputTokens: existing.cachedInputTokens + cached,
    totalTokens: existing.totalTokens + total,
    requests: existing.requests + 1,
  };
}

/**
 * Pure Token & Turn Quota Guard. Tracks raw input/output/cached tokens and request
 * counts per provider and UTC day with zero hardcoded currency pricing.
 */
export class QuotaService implements QuotaGuard {
  private readonly limits: QuotaLimits;
  private readonly byDay = new Map<string, QuotaSnapshot>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly usageLogPath: string,
    limits: Partial<QuotaLimits> = {}
  ) {
    this.limits = {
      dailyMaxTokens: limits.dailyMaxTokens ?? null,
      dailyMaxRequests: limits.dailyMaxRequests ?? null,
      perTurnMaxTokens: limits.perTurnMaxTokens ?? null,
      perTurnMaxSteps: limits.perTurnMaxSteps ?? null,
    };
  }

  private getOrCreateBucket(day: string): QuotaSnapshot {
    let bucket = this.byDay.get(day);
    if (!bucket) {
      bucket = emptySnapshot(day);
      this.byDay.set(day, bucket);
    }
    return bucket;
  }

  async loadToday(day = utcDay()): Promise<QuotaSnapshot> {
    const bucket = emptySnapshot(day);
    let raw: string;
    try {
      raw = await fs.readFile(this.usageLogPath, "utf-8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.byDay.set(day, bucket);
        return cloneSnapshot(bucket);
      }
      throw err;
    }

    for (const rawLine of raw.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const entry = JSON.parse(line) as Partial<UsageEntry>;
        const matchesDay =
          entry.day === day ||
          (typeof entry.ts === "string" && entry.ts.startsWith(day));
        if (!matchesDay) continue;
        applyEntryToSnapshot(bucket, {
          ts: typeof entry.ts === "string" ? entry.ts : `${day}T00:00:00.000Z`,
          day: typeof entry.day === "string" ? entry.day : day,
          sessionId: typeof entry.sessionId === "string" ? entry.sessionId : "",
          runId: typeof entry.runId === "string" ? entry.runId : "",
          provider: typeof entry.provider === "string" ? entry.provider : "unknown",
          model: typeof entry.model === "string" ? entry.model : "unknown",
          inputTokens: typeof entry.inputTokens === "number" ? entry.inputTokens : 0,
          outputTokens: typeof entry.outputTokens === "number" ? entry.outputTokens : 0,
          ...(typeof entry.cachedInputTokens === "number"
            ? { cachedInputTokens: entry.cachedInputTokens }
            : {}),
        });
      } catch {
        // Ignore malformed trailing line
      }
    }

    this.byDay.set(day, bucket);
    return cloneSnapshot(bucket);
  }

  async record(params: QuotaRecordInput): Promise<UsageEntry> {
    const now = new Date();
    const day = params.day ?? utcDay(now);
    const entry: UsageEntry = {
      ts: now.toISOString(),
      day,
      sessionId: params.sessionId,
      runId: params.runId,
      provider: params.provider,
      model: params.model,
      inputTokens: params.usage.inputTokens,
      outputTokens: params.usage.outputTokens,
      ...(params.usage.cachedInputTokens !== undefined
        ? { cachedInputTokens: params.usage.cachedInputTokens }
        : {}),
    };

    const writeOp = async (): Promise<void> => {
      await fs.mkdir(path.dirname(this.usageLogPath), { recursive: true, mode: 0o700 });
      await fs.appendFile(this.usageLogPath, JSON.stringify(entry) + "\n", {
        encoding: "utf-8",
        mode: 0o600,
      });
      const bucket = this.getOrCreateBucket(day);
      applyEntryToSnapshot(bucket, entry);
    };

    const resultPromise = this.writeChain.then(writeOp, writeOp);
    this.writeChain = resultPromise.catch(() => undefined);
    await resultPromise;
    return entry;
  }

  getSnapshot(day = utcDay()): QuotaSnapshot {
    const bucket = this.byDay.get(day);
    return cloneSnapshot(bucket ?? emptySnapshot(day));
  }

  isDailyExceeded(day = utcDay()): boolean {
    const bucket = this.byDay.get(day);
    if (!bucket) return false;
    if (
      this.limits.dailyMaxTokens !== null &&
      bucket.totalTokens >= this.limits.dailyMaxTokens
    ) {
      return true;
    }
    if (
      this.limits.dailyMaxRequests !== null &&
      bucket.totalRequests >= this.limits.dailyMaxRequests
    ) {
      return true;
    }
    return false;
  }

  isTurnExceeded(params: { turnTokens: number; steps: number }): TurnQuotaResult {
    if (
      this.limits.perTurnMaxTokens !== null &&
      params.turnTokens >= this.limits.perTurnMaxTokens
    ) {
      return { exceeded: true, reason: "TURN_TOKEN_LIMIT_EXCEEDED" };
    }
    if (
      this.limits.perTurnMaxSteps !== null &&
      params.steps > this.limits.perTurnMaxSteps
    ) {
      return { exceeded: true, reason: "TURN_STEP_LIMIT_EXCEEDED" };
    }
    return { exceeded: false };
  }
}
