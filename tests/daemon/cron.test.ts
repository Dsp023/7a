import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CronService, isScheduleDue, validateSchedule } from "../../src/daemon/cron.js";
import { AppError } from "../../src/errors/app-error.js";
import { LaneQueue } from "../../src/queue/lane-queue.js";
import { KillSwitch } from "../../src/security/kill-switch.js";
import { AuditLogService } from "../../src/workspace/audit-log.js";

describe("CronService (Scheduled Agent Prompts)", () => {
  let tmpDir: string;
  let schedulesPath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-cron-test-"));
    schedulesPath = path.join(tmpDir, "schedules.json");
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("evaluates @every and 5-field cron expressions accurately without double-firing", () => {
    const now = new Date("2026-12-15T09:00:00.000Z");
    expect(isScheduleDue("@every 15m", now)).toBe(true);

    const fiveMinsAgo = new Date(now.getTime() - 5 * 60_000).toISOString();
    expect(isScheduleDue("@every 15m", now, fiveMinsAgo)).toBe(false);

    const twentyMinsAgo = new Date(now.getTime() - 20 * 60_000).toISOString();
    expect(isScheduleDue("@every 15m", now, twentyMinsAgo)).toBe(true);

    const localNineAm = new Date(2026, 11, 15, 9, 0, 0);
    expect(isScheduleDue("0 9 * * *", localNineAm)).toBe(true);
    expect(isScheduleDue("0 9 * * *", localNineAm, localNineAm.toISOString())).toBe(false);
  });

  it("supports full 5-field cron expressions (DOM, month, DOW, ranges, lists, steps, DOW 7=0)", () => {
    // 2026-12-20 is a Sunday (getDay() === 0)
    const sundayDec20 = new Date(2026, 11, 20, 10, 15, 0);
    expect(isScheduleDue("*/15 9-11 20 12 7", sundayDec20)).toBe(true);
    expect(isScheduleDue("0,15,30 10 1-20 11,12 0", sundayDec20)).toBe(true);
    expect(isScheduleDue("15 10 19 12 0", sundayDec20)).toBe(false); // wrong DOM
    expect(isScheduleDue("15 10 20 11 0", sundayDec20)).toBe(false); // wrong month
    expect(isScheduleDue("15 10 20 12 1-5", sundayDec20)).toBe(false); // weekday only
    expect(isScheduleDue("1-20/2 10 20 12 0", sundayDec20)).toBe(true); // 1,3,...,15,...
    expect(isScheduleDue("1-20/2 10 20 12 0", new Date(2026, 11, 20, 10, 16, 0))).toBe(false);
  });

  it("validates schedules strictly and rejects @every 0m or intervals under minimum", () => {
    expect(() => validateSchedule("@every 0m")).toThrow(AppError);
    expect(() => validateSchedule("@every 30s")).toThrow(AppError);
    expect(() => validateSchedule("99 0 * * *")).toThrow(AppError);
    expect(() => validateSchedule("not a schedule")).toThrow(AppError);
    expect(() => validateSchedule("@every 30s", { minIntervalMs: 10_000 })).not.toThrow();
    expect(() => validateSchedule("0 9 * * 1-5")).not.toThrow();
  });

  it("adds, runs due jobs on tick(), tracks runCount, and removes jobs", async () => {
    const ranPrompts: string[] = [];
    const cron = new CronService(schedulesPath, async (job) => {
      ranPrompts.push(job.prompt);
    });

    const job = await cron.add({
      name: "briefing",
      schedule: "@every 10m",
      prompt: "Prepare daily task list",
    });

    const ran = await cron.tick(new Date());
    expect(ran).toBe(1);
    expect(ranPrompts).toEqual(["Prepare daily task list"]);

    const listed = await cron.list();
    expect(listed[0]?.runCount).toBe(1);
    expect(listed[0]?.lastStatus).toBe("ok");

    expect(await cron.remove(job.id)).toBe(true);
    expect(await cron.list()).toHaveLength(0);
  });

  it("fails closed on corrupt schedules.json instead of wiping existing data", async () => {
    await fs.writeFile(schedulesPath, "{corrupt json", "utf-8");
    const cron = new CronService(schedulesPath);

    await expect(cron.list()).rejects.toMatchObject({
      name: "AppError",
      code: "INTERNAL_ERROR",
    });
    await expect(
      cron.add({ name: "new", schedule: "@every 10m", prompt: "do not wipe" })
    ).rejects.toMatchObject({ name: "AppError" });

    const stillRaw = await fs.readFile(schedulesPath, "utf-8");
    expect(stillRaw).toBe("{corrupt json");
  });

  it("enforces maxJobs and maxPromptLength caps and serializes concurrent add()", async () => {
    const queue = new LaneQueue();
    const cron = new CronService(schedulesPath, undefined, {
      queue,
      maxJobs: 3,
      maxPromptLength: 40,
    });

    await expect(
      cron.add({ name: "too-long", schedule: "@every 10m", prompt: "x".repeat(41) })
    ).rejects.toMatchObject({ name: "AppError", code: "VALIDATION_ERROR" });

    await Promise.all([
      cron.add({ name: "j1", schedule: "@every 10m", prompt: "p1" }),
      cron.add({ name: "j2", schedule: "@every 10m", prompt: "p2" }),
      cron.add({ name: "j3", schedule: "@every 10m", prompt: "p3" }),
    ]);

    expect(await cron.list()).toHaveLength(3);
    await expect(
      cron.add({ name: "j4", schedule: "@every 10m", prompt: "p4" })
    ).rejects.toMatchObject({ name: "AppError", code: "VALIDATION_ERROR" });
  });

  it("prevents overlapping executions via per-job mutex and respects KillSwitch", async () => {
    let releaseJob!: () => void;
    let executions = 0;
    const killSwitch = new KillSwitch();

    const cron = new CronService(
      schedulesPath,
      async () => {
        executions += 1;
        await new Promise<void>((resolve) => {
          releaseJob = resolve;
        });
      },
      { killSwitch, minIntervalMs: 0 }
    );

    const job = await cron.add({ name: "slow", schedule: "@every 1m", prompt: "work" });

    const tick1 = cron.tick(new Date("2026-12-15T09:00:00.000Z"));
    // Wait until runner has started
    while (executions === 0) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const tick2 = await cron.tick(new Date("2026-12-15T09:05:00.000Z"));
    expect(tick2).toBe(0);
    expect(executions).toBe(1);

    releaseJob();
    expect(await tick1).toBe(1);

    // KillSwitch blocks subsequent executions
    killSwitch.trigger(job.id);
    const tick3 = await cron.tick(new Date("2026-12-15T09:10:00.000Z"));
    expect(tick3).toBe(0);
    expect(executions).toBe(1);
    const listed = await cron.list();
    expect(listed[0]?.lastStatus).toBe("skipped");
  });

  it("enforces jobTimeoutMs, persists redacted lastError and bounded history, and logs audit events", async () => {
    const auditPath = path.join(tmpDir, "audit.jsonl");
    const auditlog = new AuditLogService(auditPath);
    const secret = "sk-ant-api03-secretvalue1234567890abcdef";
    let mode: "timeout" | "fail" | "ok" = "timeout";

    const cron = new CronService(
      schedulesPath,
      async () => {
        if (mode === "timeout") {
          await new Promise((r) => setTimeout(r, 200));
        } else if (mode === "fail") {
          throw new Error(`boom with ${secret}`);
        }
      },
      { auditlog, jobTimeoutMs: 30, maxHistory: 2 }
    );

    const job = await cron.add({ name: "flaky", schedule: "@every 10m", prompt: "run" });

    await cron.tick(new Date("2026-12-15T09:00:00.000Z"));
    let [entry] = await cron.list();
    expect(entry?.lastStatus).toBe("timeout");
    expect(entry?.lastError).toBeTruthy();

    mode = "fail";
    await cron.tick(new Date("2026-12-15T09:20:00.000Z"));
    [entry] = await cron.list();
    expect(entry?.lastStatus).toBe("error");
    expect(entry?.lastError).not.toContain(secret);

    mode = "ok";
    await cron.tick(new Date("2026-12-15T09:40:00.000Z"));
    const hist = await cron.history(job.id);
    expect(hist).toHaveLength(2);
    expect(hist?.map((h) => h.status)).toEqual(["error", "ok"]);

    const auditEntries = await auditlog.readRecent(20);
    expect(auditEntries.some((e) => e.event === "cron_started")).toBe(true);
    expect(auditEntries.some((e) => e.event === "cron_failed")).toBe(true);
    expect(auditEntries.some((e) => e.event === "cron_completed")).toBe(true);
  });

  it("supports pause(), resume(), runNow(), and history()", async () => {
    const runs: string[] = [];
    const cron = new CronService(schedulesPath, async (job) => {
      runs.push(job.name);
    });

    const job = await cron.add({ name: "daily", schedule: "0 9 * * *", prompt: "hi" });
    expect(await cron.pause(job.id)).toBe(true);
    expect((await cron.list())[0]?.enabled).toBe(false);
    expect(await cron.tick(new Date(2026, 11, 15, 9, 0, 0))).toBe(0);

    expect(await cron.runNow(job.id)).toBe(true);
    expect(runs).toEqual(["daily"]);

    expect(await cron.resume(job.id)).toBe(true);
    expect((await cron.list())[0]?.enabled).toBe(true);
    expect(await cron.history("daily")).toHaveLength(1);
    expect(await cron.pause("nonexistent")).toBe(false);
  });
});
