import { z } from "zod";
import { SubAgentManager } from "../../agent/subagent.js";
import { AppError } from "../../errors/app-error.js";
import { Tool, ToolExecutionContext } from "../tool.interface.js";

const spawnSchema = z.object({
  task: z.string().min(1),
  allowedTools: z.array(z.string().min(1)).optional(),
});

export function createSessionsSpawnTool(manager: SubAgentManager): Tool {
  return {
    name: "sessions_spawn",
    description:
      "Delegate a noisy or focused subtask to an isolated child sub-agent (depth 1, shrinking permissions).",
    schema: spawnSchema,
    permission: "MEDIUM",
    timeoutMs: 60_000,
    idempotent: false,

    async execute(args: unknown, context?: ToolExecutionContext) {
      const parsed = spawnSchema.parse(args);
      if (!context) {
        throw new AppError(
          "sessions_spawn requires an active tool execution context.",
          400,
          "VALIDATION_ERROR"
        );
      }

      return manager.spawn({
        parentSessionId: context.sessionId,
        parentDepth: context.depth,
        parentAllowedTools: context.activeAllowedTools,
        parentTainted: context.untrustedContentSeen,
        task: parsed.task,
        requestedTools: parsed.allowedTools,
      });
    },
  };
}
