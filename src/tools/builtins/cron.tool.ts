import { z } from "zod";
import { CronService } from "../../daemon/cron.js";
import { Tool } from "../tool.interface.js";

const manageCronSchema = z.object({
  action: z.enum(["list", "add", "remove", "pause", "resume", "run-now", "history"]),
  name: z.string().min(1).optional(),
  schedule: z.string().min(2).optional(),
  prompt: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
});

export function createCronTool(cron: CronService): Tool {
  return {
    name: "manage_cron",
    description:
      "List, schedule (@every 30m or 5-field cron), pause, resume, run-now, inspect history, or remove autonomous recurring background tasks.",
    schema: manageCronSchema,
    permission: "MEDIUM",
    timeoutMs: 3_000,
    idempotent: false,

    async execute(args: unknown) {
      const parsed = manageCronSchema.parse(args);

      if (parsed.action === "list") {
        const jobs = await cron.list();
        return { success: true, count: jobs.length, jobs };
      }

      if (parsed.action === "add") {
        if (!parsed.name || !parsed.schedule || !parsed.prompt) {
          return {
            success: false,
            error: "Creating a cron job requires 'name', 'schedule', and 'prompt'.",
          };
        }
        const job = await cron.add({
          name: parsed.name,
          schedule: parsed.schedule,
          prompt: parsed.prompt,
        });
        return { success: true, job };
      }

      const target = parsed.id ?? parsed.name;
      if (!target) {
        return { success: false, error: `Action '${parsed.action}' requires 'id' or 'name'.` };
      }

      if (parsed.action === "pause") {
        const ok = await cron.pause(target);
        return { success: ok, id: target, enabled: false };
      }

      if (parsed.action === "resume") {
        const ok = await cron.resume(target);
        return { success: ok, id: target, enabled: true };
      }

      if (parsed.action === "run-now") {
        const ok = await cron.runNow(target);
        return { success: ok, id: target };
      }

      if (parsed.action === "history") {
        const history = await cron.history(target);
        if (history === null) {
          return { success: false, error: `Cron job '${target}' not found.` };
        }
        return { success: true, id: target, history };
      }

      const removed = await cron.remove(target);
      return { success: removed, id: target };
    },
  };
}
