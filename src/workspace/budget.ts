import fs from "node:fs/promises";
import path from "node:path";
import { TokenUsage } from "../llm/llm.interface.js";

export interface UsageEntry {
  ts: string;
  sessionId: string;
  runId: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costInr: number;
}

const PRICE_PER_MILLION_INR: Record<string, { input: number; output: number }> = {
  "gemini-2.5-flash": { input: 25, output: 100 },
  "gemini-2.5-pro": { input: 110, output: 440 },
  "claude-3-7-sonnet-latest": { input: 255, output: 1275 },
  "claude-3-5-haiku-latest": { input: 68, output: 340 },
  "gpt-4o": { input: 215, output: 860 },
  "gpt-4o-mini": { input: 13, output: 52 },
  mock: { input: 0, output: 0 },
};

/**
 * Estimates INR cost from token counts using a conservative local price table.
 */
export function estimateCostInr(
  provider: string,
  model: string,
  usage: TokenUsage
): number {
  if (provider === "mock" || provider === "ollama") return 0;
  const rates = PRICE_PER_MILLION_INR[model] ?? { input: 30, output: 120 };
  const cost =
    (usage.inputTokens / 1_000_000) * rates.input +
    (usage.outputTokens / 1_000_000) * rates.output;
  return Number(cost.toFixed(6));
}

/**
 * Records per-call LLM token usage and estimated INR spend to usage.jsonl
 * and enforces an optional monthly INR budget cap.
 */
export class BudgetService {
  private monthSpendInr = 0;

  constructor(
    private readonly usageLogPath: string,
    private readonly monthlyBudgetInr: number | null = null
  ) {}

  get currentMonthSpendInr(): number {
    return this.monthSpendInr;
  }

  async loadCurrentMonthSpend(): Promise<number> {
    let raw: string;
    try {
      raw = await fs.readFile(this.usageLogPath, "utf-8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.monthSpendInr = 0;
        return 0;
      }
      throw err;
    }

    const currentMonthPrefix = new Date().toISOString().slice(0, 7);
    let total = 0;

    for (const rawLine of raw.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const entry = JSON.parse(line) as UsageEntry;
        if (
          entry.ts?.startsWith(currentMonthPrefix) &&
          typeof entry.costInr === "number"
        ) {
          total += entry.costInr;
        }
      } catch {
        // Ignore truncated trailing line if a crash interrupted a write
      }
    }

    this.monthSpendInr = Number(total.toFixed(6));
    return this.monthSpendInr;
  }

  async record(params: {
    sessionId: string;
    runId: string;
    provider: string;
    model: string;
    usage: TokenUsage;
  }): Promise<UsageEntry> {
    await fs.mkdir(path.dirname(this.usageLogPath), {
      recursive: true,
      mode: 0o700,
    });

    const costInr = estimateCostInr(params.provider, params.model, params.usage);
    this.monthSpendInr = Number((this.monthSpendInr + costInr).toFixed(6));

    const entry: UsageEntry = {
      ts: new Date().toISOString(),
      sessionId: params.sessionId,
      runId: params.runId,
      provider: params.provider,
      model: params.model,
      inputTokens: params.usage.inputTokens,
      outputTokens: params.usage.outputTokens,
      costInr,
    };

    await fs.appendFile(this.usageLogPath, JSON.stringify(entry) + "\n", {
      encoding: "utf-8",
      mode: 0o600,
    });

    return entry;
  }

  isBudgetExceeded(): boolean {
    if (this.monthlyBudgetInr === null) return false;
    return this.monthSpendInr >= this.monthlyBudgetInr;
  }
}
