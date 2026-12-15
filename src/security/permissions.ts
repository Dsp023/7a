import { AppError } from "../errors/app-error.js";
import { Tool } from "../tools/tool.interface.js";
import { ConfirmationService } from "./confirmation.js";

export type PermissionMode = "standard" | "trusted";

export interface PermissionContext {
  sessionId: string;
  untrustedContentSeen: boolean;
}

/**
 * Deterministic application-level permission gate and untrusted-content
 * memory-write guard. The LLM never decides whether an action is safe.
 */
export class PermissionService {
  private readonly mode: PermissionMode;

  constructor(
    private readonly confirmation?: ConfirmationService,
    mode: PermissionMode = "standard"
  ) {
    this.mode = mode;
  }

  async check(
    tool: Tool,
    args: unknown,
    ctx: PermissionContext
  ): Promise<void> {
    if (tool.permission === "BLOCKED") {
      throw new AppError(
        `Tool '${tool.name}' is blocked by security policy.`,
        403,
        "PERMISSION_DENIED"
      );
    }

    const requiresMemoryGuard = Boolean(
      tool.writesMemory && ctx.untrustedContentSeen
    );
    const requiresLevelConfirmation =
      tool.permission === "HIGH" ||
      (tool.permission === "MEDIUM" && this.mode !== "trusted");

    if (!requiresMemoryGuard && !requiresLevelConfirmation) {
      return;
    }

    if (!this.confirmation) {
      throw new AppError(
        `Action '${tool.name}' requires confirmation but no confirmation channel is active.`,
        403,
        "ACTION_CANCELLED"
      );
    }

    const approved = await this.confirmation.request(ctx.sessionId, tool, args);
    if (!approved) {
      throw new AppError(
        `Action '${tool.name}' was cancelled or timed out.`,
        403,
        "ACTION_CANCELLED"
      );
    }
  }
}
