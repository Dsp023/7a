import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "../workspace/memory-file.js";

export interface CronJob {
  id: string;
  name: string;
  schedule: string; // Supports "@every 15m", "@every 1h", or "MM HH * * *"
  prompt: string;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string | undefined;
  lastStatus?: "ok" | "error" | undefined;
  runCount: number;
}

export type CronRunner = (job: CronJob) => Promise<void>;

/**
 * Evaluates simple cron schedules ("@every <N>m|h" or 5-field "m h * * *").
 */
export function isScheduleDue(schedule: string, now: Date, lastRunAt?: string): boolean {
  const trimmed = schedule.trim();
  const lastMs = lastRunAt ? Date.parse(lastRunAt) : 0;

  const everyMatch = /^@every\s+(\d+)\s*(s|m|h)$/i.exec(trimmed);
  if (everyMatch) {
    const amount = Number(everyMatch[1]);
    const unit = everyMatch[2]!.toLowerCase();
    const intervalMs =
      unit === "s" ? amount * 1000 : unit === "m" ? amount * 60_000 : amount * 3_600_000;
    return !lastRunAt || now.getTime() - lastMs >= intervalMs;
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return false;

  const [minPart, hourPart] = parts;
  const matchField = (expr: string, val: number): boolean => {
    if (expr === "*") return true;
    if (expr.startsWith("*/")) {
      const step = Number(expr.slice(2));
      return step > 0 && val % step === 0;
    }
    return Number(expr) === val;
  };

  if (!matchField(minPart!, now.getMinutes()) || !matchField(hourPart!, now.getHours())) {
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

/**
 * Manages prompt-driven scheduled jobs in workspace/schedules.json.
 */
export class CronService {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly schedulesPath: string,
    private readonly runner?: CronRunner
  ) {}

  async list(): Promise<CronJob[]> {
    try {
      const raw = await fs.readFile(this.schedulesPath, "utf-8");
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as CronJob[]) : [];
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      return [];
    }
  }

  async add(input: { name: string; schedule: string; prompt: string }): Promise<CronJob> {
    const jobs = await this.list();
    const job: CronJob = {
      id: `cron_${crypto.randomBytes(3).toString("hex")}`,
      name: input.name.trim(),
      schedule: input.schedule.trim(),
      prompt: input.prompt.trim(),
      enabled: true,
      createdAt: new Date().toISOString(),
      runCount: 0,
    };
    jobs.push(job);
    await fs.mkdir(path.dirname(this.schedulesPath), { recursive: true, mode: 0o700 });
    await atomicWrite(this.schedulesPath, JSON.stringify(jobs, null, 2) + "\n");
    return job;
  }

  async remove(idOrName: string): Promise<boolean> {
    const jobs = await this.list();
    const filtered = jobs.filter((j) => j.id !== idOrName && j.name !== idOrName);
    if (filtered.length === jobs.length) return false;
    await atomicWrite(this.schedulesPath, JSON.stringify(filtered, null, 2) + "\n");
    return true;
  }

  async tick(now = new Date()): Promise<number> {
    if (!this.runner) return 0;
    const jobs = await this.list();
    let executed = 0;
    let mutated = false;

    for (const job of jobs) {
      if (!job.enabled) continue;
      if (!isScheduleDue(job.schedule, now, job.lastRunAt)) continue;

      executed += 1;
      mutated = true;
      job.lastRunAt = now.toISOString();
      job.runCount += 1;
      try {
        await this.runner(job);
        job.lastStatus = "ok";
      } catch {
        job.lastStatus = "error";
      }
    }

    if (mutated) {
      await atomicWrite(this.schedulesPath, JSON.stringify(jobs, null, 2) + "\n");
    }
    return executed;
  }

  start(pollIntervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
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
