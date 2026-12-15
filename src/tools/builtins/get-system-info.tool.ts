import os from "node:os";
import { z } from "zod";
import { Tool } from "../tool.interface.js";

const getSystemInfoSchema = z.object({});

/**
 * Read-only local OS, CPU, and RAM usage inspector using Node's built-in os module
 * (zero shell invocation, LOW permission).
 */
export const get_system_info: Tool = {
  name: "get_system_info",
  description:
    "Check current host RAM usage (total, used, free, percent), CPU cores/model, OS platform, and uptime.",
  schema: getSystemInfoSchema,
  permission: "LOW",
  timeoutMs: 2_000,
  idempotent: true,

  async execute() {
    const totalBytes = os.totalmem();
    const freeBytes = os.freemem();
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const bytesPerGb = 1024 * 1024 * 1024;
    const cpus = os.cpus();

    return {
      success: true,
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      cpuCount: cpus.length,
      cpuModel: cpus[0]?.model ?? "unknown",
      uptimeSeconds: Math.round(os.uptime()),
      memory: {
        totalGb: Number((totalBytes / bytesPerGb).toFixed(2)),
        usedGb: Number((usedBytes / bytesPerGb).toFixed(2)),
        freeGb: Number((freeBytes / bytesPerGb).toFixed(2)),
        usedPercent:
          totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0,
      },
    };
  },
};
