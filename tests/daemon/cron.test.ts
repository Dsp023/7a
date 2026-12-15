import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CronService, isScheduleDue } from "../../src/daemon/cron.js";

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
});
