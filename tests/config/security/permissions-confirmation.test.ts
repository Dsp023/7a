import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AppError } from "../../../src/errors/app-error.js";
import { ConfirmationService } from "../../../src/security/confirmation.js";
import { PermissionService } from "../../../src/security/permissions.js";
import { PermissionLevel, Tool } from "../../../src/tools/tool.interface.js";

function makeTool(
  name: string,
  permission: PermissionLevel,
  writesMemory = false
): Tool {
  return {
    name,
    description: `${name} test tool`,
    schema: z.object({}),
    permission,
    timeoutMs: 1000,
    idempotent: true,
    writesMemory,
    async execute() {
      return { ok: true };
    },
  };
}

describe("ConfirmationService & PermissionService", () => {
  it("always rejects BLOCKED tools with 403 PERMISSION_DENIED", async () => {
    const perms = new PermissionService();
    const blocked = makeTool("raw_shell", "BLOCKED");

    await expect(
      perms.check(blocked, {}, { sessionId: "s_01", untrustedContentSeen: false })
    ).rejects.toMatchObject({
      name: "AppError",
      statusCode: 403,
      code: "PERMISSION_DENIED",
    });
  });

  it("allows LOW tools automatically when context is clean, but guards writesMemory when tainted", async () => {
    const prompts: string[] = [];
    const confirmation = new ConfirmationService({
      timeoutMs: 500,
      onPrompt: (p) => {
        prompts.push(p.confirmationId);
        queueMicrotask(() => confirmation.resolve(p.confirmationId, false));
      },
    });

    const perms = new PermissionService(confirmation, "trusted");
    const rememberTool = makeTool("remember", "LOW", true);

    // Clean run -> automatic approval
    await expect(
      perms.check(rememberTool, { text: "TS" }, { sessionId: "s_01", untrustedContentSeen: false })
    ).resolves.toBeUndefined();
    expect(prompts).toHaveLength(0);

    // Tainted run (untrustedContentSeen = true) -> memory-write guard triggers & user denies
    await expect(
      perms.check(rememberTool, { text: "Poison" }, { sessionId: "s_01", untrustedContentSeen: true })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof AppError && err.code === "ACTION_CANCELLED"
    );
    expect(prompts).toHaveLength(1);
  });

  it("resolves deferred confirmations with secret redaction and expires after timeoutMs", async () => {
    const emittedArgs: unknown[] = [];
    const confirmation = new ConfirmationService({
      timeoutMs: 40,
      onPrompt: (prompt) => {
        emittedArgs.push(prompt.args);
        if ((prompt.args as { action?: string }).action === "approve") {
          confirmation.resolve(prompt.confirmationId, true);
        }
      },
    });

    const perms = new PermissionService(confirmation, "standard");
    const highTool = makeTool("delete_file", "HIGH");

    // 1. Approved + secret redacted in emitted confirmation args
    await expect(
      perms.check(
        highTool,
        { action: "approve", apiKey: "AIzaSecret123456789012345" },
        { sessionId: "s_01", untrustedContentSeen: false }
      )
    ).resolves.toBeUndefined();
    expect(emittedArgs[0]).toEqual({ action: "approve", apiKey: "[REDACTED]" });

    // 2. Unanswered prompt expires after 40ms -> ACTION_CANCELLED
    await expect(
      perms.check(highTool, { action: "hang" }, { sessionId: "s_01", untrustedContentSeen: false })
    ).rejects.toMatchObject({ code: "ACTION_CANCELLED" });
    expect(confirmation.pendingCount).toBe(0);
  });

  it("resolves false if no emitter is registered and cleans up on cancelAll", async () => {
    const confirmation = new ConfirmationService({ timeoutMs: 5_000 });
    const tool = makeTool("edit_soul", "HIGH");

    expect(await confirmation.request("s_01", tool, {})).toBe(false);

    const onPrompt = vi.fn();
    confirmation.setEmitter(onPrompt);
    const pendingPromise = confirmation.request("s_01", tool, {});
    expect(confirmation.pendingCount).toBe(1);

    confirmation.cancelAll();
    expect(await pendingPromise).toBe(false);
    expect(confirmation.pendingCount).toBe(0);
  });
});
