import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { AppError } from "../errors/app-error.js";
import { Logger } from "../observability/logger.js";
import { LaneQueue } from "../queue/lane-queue.js";
import { KillSwitch } from "../security/kill-switch.js";
import { redactSecrets } from "../security/redact.js";
import { AuditLogService } from "../workspace/audit-log.js";
import { atomicWrite } from "../workspace/memory-file.js";

export type CronJobStatus = "ok" | "error" | "skipped" | "timeout";

export interface CronRunRecord {
  ts: string;
  status: CronJobStatus;
  durationMs: number;
  error?: string | undefined;
}

export interface CronJob {
  id: string;
  name: string;
  schedule: string; // Supports "@every 15m", "@every 1h", or 5-field cron "min hour dom month dow"
  prompt: string;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string | undefined;
  lastStatus?: CronJobStatus | undefined;
  lastError?: string | undefined;
  history?: CronRunRecord[] | undefined;
  runCount: number;
}

export type CronRunner = (job: CronJob) => Promise<void>;

export interface CronServiceOptions {
  queue?: LaneQueue;
  killSwitch?: KillSwitch;
  auditlog?: AuditLogService;
  logger?: Logger;
  jobTimeoutMs?: number;
  maxJobs?: number;
  maxPromptLength?: number;
  minIntervalMs?: number;
  maxHistory?: number;
}

export interface ScheduleValidationOptions {
  minIntervalMs?: number;
}

const DEFAULT_JOB_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_JOBS = 50;
const DEFAULT_MAX_PROMPT_LENGTH = 4_000;
const DEFAULT_MIN_INTERVAL_MS = 60_000;
const DEFAULT_MAX_HISTORY = 20;
const MAX_ERROR_LENGTH = 500;
const CRON_STORE_LANE = "cron_store";

const CRON_FIELD_BOUNDS: ReadonlyArray<{ name: string; min: number; max: number }> = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 7 },
];

function parseStrictInt(token: string): number | null {
  if (!/^\d+$/.test(token)) return null;
  const num = Number(token);
  return Number.isSafeInteger(num) ? num : null;
}

function parseCronFieldMatcher(
  expr: string,
  min: number,
  max: number,
  normalizeDow: boolean
): ((value: number) => boolean) | null {
  const parts = expr.split(",");
  if (parts.length === 0) return null;

  const predicates: Array<(value: number) => boolean> = [];

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) return null;

    const slashParts = trimmed.split("/");
    if (slashParts.length > 2) return null;

    const rangeToken = slashParts[0]!;
    let step = 1;
    if (slashParts.length === 2) {
      const parsedStep = parseStrictInt(slashParts[1]!);
      if (parsedStep === null || parsedStep <= 0) return null;
      step = parsedStep;
    }

    if (rangeToken === "*") {
      predicates.push((value) => value % step === 0);
      continue;
    }

    const dashParts = rangeToken.split("-");
    if (dashParts.length === 1) {
      const exact = parseStrictInt(dashParts[0]!);
      if (exact === null || exact < min || exact > max) return null;
      if (slashParts.length === 2) {
        predicates.push((value) => {
          const check = normalizeDow && exact === 7 ? 0 : exact;
          return value >= check && value <= (normalizeDow ? 6 : max) && (value - check) % step === 0;
        });
      } else {
        const normalized = normalizeDow && exact === 7 ? 0 : exact;
        predicates.push((value) => value === normalized);
      }
      continue;
    }

    if (dashParts.length === 2) {
      const start = parseStrictInt(dashParts[0]!);
      const end = parseStrictInt(dashParts[1]!);
      if (start === null || end === null || start < min || end > max || start > end) {
        return null;
      }
      predicates.push((value) => {
        if (normalizeDow) {
          for (let v = start; v <= end; v += step) {
            if ((v === 7 ? 0 : v) === value) return true;
          }
          return false;
        }
        return value >= start && value <= end && (value - start) % step === 0;
      });
      continue;
    }

    return null;
  }

  return (value: number) => predicates.some((fn) => fn(value));
}

function parseEveryIntervalMs(trimmed: string): number | null {
  const everyMatch = /^@every\s+(\d+)\s*(s|m|h)$/i.exec(trimmed);
  if (!everyMatch) return null;
  const amount = Number(everyMatch[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  const unit = everyMatch[2]!.toLowerCase();
  return unit === "s" ? amount * 1000 : unit === "m" ? amount * 60_000 : amount * 3_600_000;
}

/**
 * Validates "@every <N>(s|m|h)" or standard 5-field cron expressions.
 * Throws AppError(VALIDATION_ERROR) on malformed or too-frequent schedules.
 */
export function validateSchedule(
  schedule: string,
  options: ScheduleValidationOptions = {}
): void {
  const trimmed = schedule.trim();
  if (!trimmed) {
    throw new AppError("Schedule cannot be empty.", 400, "VALIDATION_ERROR");
  }

  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  if (trimmed.startsWith("@")) {
    const intervalMs = parseEveryIntervalMs(trimmed);
    if (intervalMs === null) {
      throw new AppError(
        `Invalid @every schedule '${trimmed}'. Use e.g. '@every 10m' or '@every 1h'.`,
        400,
        "VALIDATION_ERROR"
      );
    }
    if (intervalMs < minIntervalMs) {
      throw new AppError(
        `Schedule interval ${intervalMs}ms is below minimum allowed ${minIntervalMs}ms.`,
        400,
        "VALIDATION_ERROR"
      );
    }
    return;
  }

  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new AppError(
      `Invalid cron schedule '${trimmed}'. Expected '@every <N>(s|m|h)' or 5-field cron.`,
      400,
      "VALIDATION_ERROR"
    );
  }

  for (let i = 0; i < 5; i++) {
    const bound = CRON_FIELD_BOUNDS[i]!;
    const matcher = parseCronFieldMatcher(fields[i]!, bound.min, bound.max, i === 4);
    if (!matcher) {
      throw new AppError(
        `Invalid cron ${bound.name} field '${fields[i]}' in '${trimmed}'.`,
        400,
        "VALIDATION_ERROR"
      );
    }
  }
}

/**
 * Evaluates "@every <N>s|m|h" and full 5-field cron expressions (min hour dom month dow).
 * DOW accepts 0 and 7 as Sunday. Returns false for invalid schedules.
 */
export function isScheduleDue(schedule: string, now: Date, lastRunAt?: string): boolean {
  const trimmed = schedule.trim();
  const lastMs = lastRunAt ? Date.parse(lastRunAt) : 0;

  if (trimmed.startsWith("@")) {
    const intervalMs = parseEveryIntervalMs(trimmed);
    if (intervalMs === null) return false;
    return !lastRunAt || now.getTime() - lastMs >= intervalMs;
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return false;

  const matchers: Array<(val: number) => boolean> = [];
  for (let i = 0; i < 5; i++) {
    const bound = CRON_FIELD_BOUNDS[i]!;
    const matcher = parseCronFieldMatcher(parts[i]!, bound.min, bound.max, i === 4);
    if (!matcher) return false;
    matchers.push(matcher);
  }

  if (
    !matchers[0]!(now.getMinutes()) ||
    !matchers[1]!(now.getHours()) ||
    !matchers[2]!(now.getDate()) ||
    !matchers[3]!(now.getMonth() + 1) ||
    !matchers[4]!(now.getDay())
  ) {
    return false;
  }

  // Prevent running more than once inside the same calendar minute
  if (lastRunAt) {
    const lastDate = new Date(lastMs);
    if (
      lastDate.getFullYear() === now.getFullYear() &&
      lastDate.getMonth() === now.getMonth() &&
      lastDate.getDate() === now.getDate() &&
      lastDate.getHours() === now.getHours() &&
      lastDate.getMinutes() === now.getMinutes()
    ) {
      return false;
    }
  }

  return true;
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted = String(redactSecrets(raw));
  return redacted.length > MAX_ERROR_LENGTH
    ? `${redacted.slice(0, MAX_ERROR_LENGTH - 3)}...`
    : redacted;
}

/**
 * Manages prompt-driven scheduled jobs in workspace/schedules.json.
 */
export class CronService {
  private readonly queue: LaneQueue;
  private readonly killSwitch?: KillSwitch | undefined;
  private readonly auditlog?: AuditLogService | undefined;
  private readonly logger?: Logger | undefined;
  private readonly jobTimeoutMs: number;
  private readonly maxJobs: number;
  private readonly maxPromptLength: number;
  private readonly minIntervalMs: number;
  private readonly maxHistory: number;
  private readonly inFlight = new Set<string>();

  private timer: NodeJS.Timeout | null = null;
  private lastKnownJobCount = 0;
  private lastKnownEnabledCount = 0;

  constructor(
    private readonly schedulesPath: string,
    private readonly runner?: CronRunner,
    options: CronServiceOptions = {}
  ) {
    this.queue = options.queue ?? new LaneQueue({ maxQueueDepth: 64 });
    this.killSwitch = options.killSwitch;
    this.auditlog = options.auditlog;
    this.logger = options.logger;
    this.jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    this.maxJobs = options.maxJobs ?? DEFAULT_MAX_JOBS;
    this.maxPromptLength = options.maxPromptLength ?? DEFAULT_MAX_PROMPT_LENGTH;
    this.minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    this.maxHistory = options.maxHistory ?? DEFAULT_MAX_HISTORY;
  }

  private async readJobsUnlocked(): Promise<CronJob[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.schedulesPath, "utf-8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.lastKnownJobCount = 0;
        this.lastKnownEnabledCount = 0;
        return [];
      }
      throw new AppError(
        `Failed to read schedules file: ${sanitizeErrorMessage(err)}`,
        500,
        "INTERNAL_ERROR"
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AppError("schedules.json is corrupted (invalid JSON).", 500, "INTERNAL_ERROR");
    }

    if (!Array.isArray(parsed)) {
      throw new AppError("schedules.json is corrupted (expected an array).", 500, "INTERNAL_ERROR");
    }

    const jobs = parsed as CronJob[];
    this.lastKnownJobCount = jobs.length;
    this.lastKnownEnabledCount = jobs.filter((j) => j.enabled).length;
    return jobs;
  }

  private async writeJobsUnlocked(jobs: CronJob[]): Promise<void> {
    await fs.mkdir(path.dirname(this.schedulesPath), { recursive: true, mode: 0o700 });
    await atomicWrite(this.schedulesPath, JSON.stringify(jobs, null, 2) + "\n");
    this.lastKnownJobCount = jobs.length;
    this.lastKnownEnabledCount = jobs.filter((j) => j.enabled).length;
  }

  private withStoreLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.queue.enqueue(CRON_STORE_LANE, fn, { priority: "background" });
  }

  private matches(job: CronJob, idOrName: string): boolean {
    return job.id === idOrName || job.name === idOrName;
  }

  private appendHistory(job: CronJob, record: CronRunRecord): CronRunRecord[] {
    const existing = Array.isArray(job.history) ? job.history : [];
    const next = [...existing, record];
    return next.length > this.maxHistory ? next.slice(-this.maxHistory) : next;
  }

  async list(): Promise<CronJob[]> {
    return this.withStoreLock(() => this.readJobsUnlocked());
  }

  async add(input: { name: string; schedule: string; prompt: string }): Promise<CronJob> {
    const name = input.name.trim();
    const schedule = input.schedule.trim();
    const prompt = input.prompt.trim();

    if (!name) {
      throw new AppError("Cron job name cannot be empty.", 400, "VALIDATION_ERROR");
    }
    if (!prompt) {
      throw new AppError("Cron job prompt cannot be empty.", 400, "VALIDATION_ERROR");
    }
    if (prompt.length > this.maxPromptLength) {
      throw new AppError(
        `Cron job prompt exceeds max length (${this.maxPromptLength}).`,
        400,
        "VALIDATION_ERROR"
      );
    }
    validateSchedule(schedule, { minIntervalMs: this.minIntervalMs });

    return this.withStoreLock(async () => {
      const jobs = await this.readJobsUnlocked();
      if (jobs.length >= this.maxJobs) {
        throw new AppError(
          `Maximum number of cron jobs reached (${this.maxJobs}).`,
          400,
          "VALIDATION_ERROR"
        );
      }

      const job: CronJob = {
        id: `cron_${crypto.randomBytes(3).toString("hex")}`,
        name,
        schedule,
        prompt,
        enabled: true,
        createdAt: new Date().toISOString(),
        runCount: 0,
      };
      jobs.push(job);
      await this.writeJobsUnlocked(jobs);
      return job;
    });
  }

  async remove(idOrName: string): Promise<boolean> {
    return this.withStoreLock(async () => {
      const jobs = await this.readJobsUnlocked();
      const filtered = jobs.filter((j) => !this.matches(j, idOrName));
      if (filtered.length === jobs.length) return false;
      await this.writeJobsUnlocked(filtered);
      return true;
    });
  }

  async pause(idOrName: string): Promise<boolean> {
    return this.setEnabled(idOrName, false);
  }

  async resume(idOrName: string): Promise<boolean> {
    return this.setEnabled(idOrName, true);
  }

  private async setEnabled(idOrName: string, enabled: boolean): Promise<boolean> {
    return this.withStoreLock(async () => {
      const jobs = await this.readJobsUnlocked();
      const target = jobs.find((j) => this.matches(j, idOrName));
      if (!target) return false;
      target.enabled = enabled;
      await this.writeJobsUnlocked(jobs);
      return true;
    });
  }

  async history(idOrName: string): Promise<CronRunRecord[] | null> {
    const jobs = await this.list();
    const target = jobs.find((j) => this.matches(j, idOrName));
    if (!target) return null;
    return target.history ? [...target.history] : [];
  }

  getStatus(): { runningCount: number; jobCount: number; enabledCount: number } {
    return {
      runningCount: this.inFlight.size,
      jobCount: this.lastKnownJobCount,
      enabledCount: this.lastKnownEnabledCount,
    };
  }

  private async recordRun(
    jobId: string,
    nowIso: string,
    status: CronJobStatus,
    durationMs: number,
    incrementRunCount: boolean,
    error?: string
  ): Promise<void> {
    await this.withStoreLock(async () => {
      const jobs = await this.readJobsUnlocked();
      const target = jobs.find((j) => j.id === jobId);
      if (!target) return;

      target.lastRunAt = nowIso;
      target.lastStatus = status;
      if (incrementRunCount) {
        target.runCount += 1;
      }
      if (error !== undefined) {
        target.lastError = error;
      } else if (status === "ok") {
        delete target.lastError;
      }

      const entry: CronRunRecord = {
        ts: nowIso,
        status,
        durationMs,
        ...(error !== undefined ? { error } : {}),
      };
      target.history = this.appendHistory(target, entry);
      await this.writeJobsUnlocked(jobs);
    });
  }

  private async executeJob(job: CronJob, now: Date): Promise<boolean> {
    if (!this.runner) return false;
    if (this.inFlight.has(job.id)) {
      this.logger?.info?.("cron_skipped_overlap", { jobId: job.id, name: job.name });
      return false;
    }

    const nowIso = now.toISOString();
    if (this.killSwitch?.isActive(job.id)) {
      await this.recordRun(job.id, nowIso, "skipped", 0, false, "Skipped due to active KillSwitch");
      this.logger?.warn?.("cron_skipped_killswitch", { jobId: job.id, name: job.name });
      return false;
    }

    this.inFlight.add(job.id);
    const startedAt = Date.now();
    await this.auditlog?.append({
      event: "cron_started",
      sessionId: job.id,
      metadata: { name: job.name, schedule: job.schedule },
    });

    let timeoutHandle: NodeJS.Timeout | null = null;
    try {
      const runPromise = Promise.resolve().then(() => this.runner!(job));
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new AppError(`Cron job '${job.name}' timed out after ${this.jobTimeoutMs}ms.`, 504, "TIMEOUT"));
        }, this.jobTimeoutMs);
        timeoutHandle.unref();
      });

      await Promise.race([runPromise, timeoutPromise]);
      const durationMs = Date.now() - startedAt;
      await this.recordRun(job.id, nowIso, "ok", durationMs, true);
      await this.auditlog?.append({
        event: "cron_completed",
        sessionId: job.id,
        metadata: { name: job.name, durationMs },
      });
      return true;
    } catch (err: unknown) {
      const durationMs = Date.now() - startedAt;
      const status: CronJobStatus = err instanceof AppError && err.code === "TIMEOUT" ? "timeout" : "error";
      const safeErr = sanitizeErrorMessage(err);
      await this.recordRun(job.id, nowIso, status, durationMs, true, safeErr);
      await this.auditlog?.append({
        event: "cron_failed",
        sessionId: job.id,
        error: safeErr,
        metadata: { name: job.name, status, durationMs },
      });
      this.logger?.warn?.("cron_failed", { jobId: job.id, status, error: safeErr });
      return true;
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      this.inFlight.delete(job.id);
    }
  }

  async runNow(idOrName: string, now = new Date()): Promise<boolean> {
    if (!this.runner) return false;
    const jobs = await this.list();
    const target = jobs.find((j) => this.matches(j, idOrName));
    if (!target) return false;
    return this.executeJob(target, now);
  }

  async tick(now = new Date()): Promise<number> {
    if (!this.runner) return 0;
    const jobs = await this.list();
    let executed = 0;

    for (const job of jobs) {
      if (!job.enabled) continue;
      if (!isScheduleDue(job.schedule, now, job.lastRunAt)) continue;
      const ran = await this.executeJob(job, now);
      if (ran) executed += 1;
    }

    return executed;
  }

  start(pollIntervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((err: unknown) => {
        this.logger?.error?.("cron_tick_error", { error: sanitizeErrorMessage(err) });
      });
    }, pollIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
