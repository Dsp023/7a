import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { redactSecrets } from "../security/redact.js";

export type AuditEvent =
  | "agent_started"
  | "llm_request"
  | "llm_response"
  | "llm_failover"
  | "tool_requested"
  | "tool_completed"
  | "tool_failed"
  | "tool_dry_run"
  | "confirmation_requested"
  | "confirmation_granted"
  | "confirmation_denied_or_blocked"
  | "memory_retrieved"
  | "memory_written"
  | "compaction_flushed"
  | "compaction_failed"
  | "subagent_spawned"
  | "kill_switch_triggered"
  | "agent_completed"
  | "agent_stopping"
  | "telegram_unauthorized"
  | "cron_started"
  | "cron_completed"
  | "cron_failed";

export interface AuditEntry {
  ts?: string;
  event: AuditEvent;
  sessionId?: string;
  runId?: string;
  tool?: string;
  arguments?: unknown;
  result?: string;
  error?: string;
  durationMs?: number;
  metadata?: Record<string, unknown>;
  prevHash?: string;
  hash?: string;
}

export interface AuditLogOptions {
  maxFileBytes?: number | undefined;
  maxRotatedFiles?: number | undefined;
  enableHashChain?: boolean | undefined;
}

export interface AuditReadStats {
  entries: AuditEntry[];
  corruptLines: number;
}

export interface AuditChainVerification {
  valid: boolean;
  checked: number;
  reason?: string | undefined;
}

const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_ROTATED_FILES = 5;
const GENESIS_HASH = "GENESIS";

function sha256Hex(payload: string): string {
  return crypto.createHash("sha256").update(payload).digest("hex");
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

export class AuditLogService {
  private readonly maxFileBytes: number;
  private readonly maxRotatedFiles: number;
  private readonly enableHashChain: boolean;
  private writeChain: Promise<void> = Promise.resolve();
  private lastHash: string | null = null;

  constructor(
    private readonly auditLogPath: string,
    options: AuditLogOptions = {}
  ) {
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxRotatedFiles = options.maxRotatedFiles ?? DEFAULT_MAX_ROTATED_FILES;
    this.enableHashChain = options.enableHashChain ?? true;
  }

  private async readLastHashFromDisk(): Promise<string> {
    let raw: string;
    try {
      raw = await fs.readFile(this.auditLogPath, "utf-8");
    } catch (err: unknown) {
      if (isEnoent(err)) return GENESIS_HASH;
      throw err;
    }

    const lines = raw.split("\n");
    for (let idx = lines.length - 1; idx >= 0; idx--) {
      const line = lines[idx]?.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as Partial<AuditEntry>;
        if (typeof parsed.hash === "string" && parsed.hash.length > 0) {
          return parsed.hash;
        }
      } catch {
        // Skip corrupt trailing line and keep scanning backward
      }
    }
    return GENESIS_HASH;
  }

  private async rotateIfNeeded(): Promise<void> {
    if (this.maxFileBytes <= 0) return;
    let size: number;
    try {
      const stat = await fs.stat(this.auditLogPath);
      size = stat.size;
    } catch (err: unknown) {
      if (isEnoent(err)) return;
      throw err;
    }

    if (size < this.maxFileBytes) return;

    if (this.maxRotatedFiles <= 0) {
      await fs.unlink(this.auditLogPath).catch((err: unknown) => {
        if (!isEnoent(err)) throw err;
      });
      this.lastHash = GENESIS_HASH;
      return;
    }

    const oldest = `${this.auditLogPath}.${this.maxRotatedFiles}`;
    await fs.unlink(oldest).catch((err: unknown) => {
      if (!isEnoent(err)) throw err;
    });

    for (let idx = this.maxRotatedFiles - 1; idx >= 1; idx--) {
      const from = `${this.auditLogPath}.${idx}`;
      const to = `${this.auditLogPath}.${idx + 1}`;
      await fs.rename(from, to).catch((err: unknown) => {
        if (!isEnoent(err)) throw err;
      });
    }

    await fs.rename(this.auditLogPath, `${this.auditLogPath}.1`);
    this.lastHash = GENESIS_HASH;
  }

  async append(entry: AuditEntry): Promise<void> {
    const writeOp = async (): Promise<void> => {
      await fs.mkdir(path.dirname(this.auditLogPath), {
        recursive: true,
        mode: 0o700,
      });
      await this.rotateIfNeeded();

      const { hash: _ignoredHash, prevHash: _ignoredPrevHash, ...rest } = entry;
      const completeEntry: AuditEntry = {
        ts: entry.ts ?? new Date().toISOString(),
        ...rest,
      };
      const safeEntry = redactSecrets(completeEntry) as AuditEntry;

      let recordToWrite: AuditEntry = safeEntry;
      if (this.enableHashChain) {
        if (this.lastHash === null) {
          this.lastHash = await this.readLastHashFromDisk();
        }
        const chainedEntry: AuditEntry = {
          ...safeEntry,
          prevHash: this.lastHash,
        };
        const digest = sha256Hex(JSON.stringify(chainedEntry));
        recordToWrite = {
          ...chainedEntry,
          hash: digest,
        };
        this.lastHash = digest;
      }

      const line = JSON.stringify(recordToWrite) + "\n";
      await fs.appendFile(this.auditLogPath, line, {
        encoding: "utf-8",
        mode: 0o600,
      });
    };

    const resultPromise = this.writeChain.then(writeOp, writeOp);
    this.writeChain = resultPromise.catch(() => undefined);
    await resultPromise;
  }

  async readRecentWithStats(limit = 100): Promise<AuditReadStats> {
    let raw: string;
    try {
      raw = await fs.readFile(this.auditLogPath, "utf-8");
    } catch (err: unknown) {
      if (isEnoent(err)) {
        return { entries: [], corruptLines: 0 };
      }
      throw err;
    }

    const entries: AuditEntry[] = [];
    let corruptLines = 0;

    for (const rawLine of raw.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as AuditEntry;
        entries.push(parsed);
      } catch {
        corruptLines += 1;
      }
    }

    return {
      entries: entries.slice(-limit),
      corruptLines,
    };
  }

  async readRecent(limit = 100): Promise<AuditEntry[]> {
    const stats = await this.readRecentWithStats(limit);
    return stats.entries;
  }

  async verifyChain(): Promise<AuditChainVerification> {
    let raw: string;
    try {
      raw = await fs.readFile(this.auditLogPath, "utf-8");
    } catch (err: unknown) {
      if (isEnoent(err)) {
        return { valid: true, checked: 0 };
      }
      throw err;
    }

    let expectedPrevHash = GENESIS_HASH;
    let checked = 0;

    for (const rawLine of raw.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      checked += 1;

      let parsed: AuditEntry;
      try {
        parsed = JSON.parse(line) as AuditEntry;
      } catch {
        return {
          valid: false,
          checked,
          reason: `Corrupt JSON at entry ${checked}`,
        };
      }

      if (typeof parsed.hash !== "string" || typeof parsed.prevHash !== "string") {
        return {
          valid: false,
          checked,
          reason: `Missing hash chain fields at entry ${checked}`,
        };
      }

      if (parsed.prevHash !== expectedPrevHash) {
        return {
          valid: false,
          checked,
          reason: `prevHash mismatch at entry ${checked}`,
        };
      }

      const { hash, ...entryWithoutHash } = parsed;
      const computed = sha256Hex(JSON.stringify(entryWithoutHash));
      if (computed !== hash) {
        return {
          valid: false,
          checked,
          reason: `Hash mismatch at entry ${checked}`,
        };
      }

      expectedPrevHash = hash;
    }

    return { valid: true, checked };
  }
}