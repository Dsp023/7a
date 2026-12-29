export type RepeatAction = "ok" | "warn" | "abort";
export type RepeatReason = "consecutive" | "oscillation";

export interface RepeatInspection {
  action: RepeatAction;
  reason?: RepeatReason | undefined;
  count: number;
}

function stableStringify(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);

  if (Array.isArray(value)) {
    const items = value.map((item) => stableStringify(item, seen));
    return `[${items.join(",")}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs = keys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key], seen)}`);
  return `{${pairs.join(",")}}`;
}

export class RepeatDetector {
  private lastSignature: string | null = null;
  private count = 0;
  private readonly history: string[] = [];
  private readonly maxHistory: number;

  constructor(private readonly threshold = 3) {
    this.maxHistory = Math.max(12, threshold * 4);
  }

  inspect(toolName: string, args: unknown): RepeatInspection {
    const signature = `${toolName}:${stableStringify(args ?? {})}`;

    if (signature === this.lastSignature) {
      this.count += 1;
    } else {
      this.lastSignature = signature;
      this.count = 1;
    }

    this.history.push(signature);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }

    if (this.count >= this.threshold) {
      return { action: "abort", reason: "consecutive", count: this.count };
    }

    const warnAt = Math.max(2, this.threshold - 1);
    if (this.count === warnAt) {
      return { action: "warn", reason: "consecutive", count: this.count };
    }

    // Detect A -> B -> A -> B (warn) and A -> B -> A -> B -> A (abort) oscillation
    const len = this.history.length;
    if (len >= 5) {
      const s0 = this.history[len - 5];
      const s1 = this.history[len - 4];
      const s2 = this.history[len - 3];
      const s3 = this.history[len - 2];
      const s4 = this.history[len - 1];
      if (s0 !== s1 && s0 === s2 && s2 === s4 && s1 === s3) {
        return { action: "abort", reason: "oscillation", count: 5 };
      }
    }
    if (len >= 4) {
      const s0 = this.history[len - 4];
      const s1 = this.history[len - 3];
      const s2 = this.history[len - 2];
      const s3 = this.history[len - 1];
      if (s0 !== s1 && s0 === s2 && s1 === s3) {
        return { action: "warn", reason: "oscillation", count: 4 };
      }
    }

    return { action: "ok", count: this.count };
  }

  record(toolName: string, args: unknown): boolean {
    return this.inspect(toolName, args).action === "abort";
  }

  reset(): void {
    this.lastSignature = null;
    this.count = 0;
    this.history.length = 0;
  }
}