import { z } from "zod";
import { CronService } from "../../daemon/cron.js";
import { Tool } from "../tool.interface.js";

const manageCronSchema = z.object({
  action: z.enum(["list", "add", "remove"]),
  name: z.string().min(1).optional(),
  schedule: z.string().min(2).optional(),
  prompt: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
});

export function createCronTool(cron: CronService): Tool {
  return {
    name: "manage_cron",
    description:
      "List, schedule (@every 30m or 5-field cron), or remove autonomous recurring background tasks.",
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

      if (!parsed.id) {
        return { success: false, error: "Removing a cron job requires 'id'." };
      }
      const removed = await cron.remove(parsed.id);
      return { success: removed, id: parsed.id };
    },
  };
}
