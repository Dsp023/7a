import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import { bootstrapWorkspace, WorkspacePaths } from "../../src/bootstrap.js";
import { chunkTelegramText, TelegramChannel } from "../../src/channels/telegram.channel.js";
import { createCliContext, runTelegramCliCommand } from "../../src/cli/commands.js";
import { GatewayServer } from "../../src/daemon/gateway.js";
import { MockLLMProvider } from "../../src/llm/mock.provider.js";
import { LaneQueue } from "../../src/queue/lane-queue.js";
import { ConfirmationService } from "../../src/security/confirmation.js";
import { PermissionService } from "../../src/security/permissions.js";
import { redactSecrets } from "../../src/security/redact.js";
import { ToolRegistry } from "../../src/tools/tool-registry.js";
import { AuditLogService } from "../../src/workspace/audit-log.js";
import { TranscriptService } from "../../src/workspace/transcript.js";

describe("TelegramChannel (Remote Phone Control)", () => {
  let tmpDir: string;
  let paths: WorkspacePaths;
  let gateway: GatewayServer;
  let wsUrl: string;
  const AUTH_TOKEN = "tg_test_token_1234567890abcdef";
  const BOT_TOKEN = "123456789:AAFfakeTelegramBotTokenForUnitTests00";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-tg-test-"));
    paths = await bootstrapWorkspace(tmpDir);
  });

  afterEach(async () => {
    await gateway?.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("chunks long messages cleanly and redacts Telegram bot tokens", () => {
    const longText = "line1 ".repeat(800);
    const chunks = chunkTelegramText(longText, 100);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 100)).toBe(true);

    const scrubbed = redactSecrets(`Failed calling https://api.telegram.org/bot${BOT_TOKEN}/getMe`);
    expect(scrubbed).not.toContain(BOT_TOKEN);
    expect(scrubbed).toContain("[REDACTED]");
  });

  it("enforces Telegram allowlist, forwards messages, and resolves HIGH confirmations via inline tap", async () => {
    const transcript = new TranscriptService(paths.sessionsDir);
    const auditlog = new AuditLogService(paths.auditLogPath);
    const queue = new LaneQueue();
    const confirmation = new ConfirmationService({ timeoutMs: 2_000 });
    const permissions = new PermissionService(confirmation, "standard");
    const registry = new ToolRegistry();

    registry.register({
      name: "remote_ping",
      description: "Test HIGH confirmation from phone",
      schema: z.object({ target: z.string() }),
      permission: "HIGH",
      timeoutMs: 1_000,
      idempotent: true,
      async execute(args: unknown) {
        return { success: true, pinged: (args as { target: string }).target };
      },
    });

    const llm = new MockLLMProvider([
      {
        type: "tool_calls",
        calls: [{ id: "tc1", name: "remote_ping", arguments: { target: "pc" } }],
        usage: { inputTokens: 20, outputTokens: 10 },
      },
      {
        type: "final",
        content: "Remote ping approved and completed on your PC!",
        usage: { inputTokens: 30, outputTokens: 12 },
      },
    ]);

    const agent = new AgentLoop({
      llm,
      registry,
      queue,
      transcript,
      auditlog,
      permissions,
    });

    gateway = new GatewayServer(
      { host: "127.0.0.1", port: 0, authToken: AUTH_TOKEN },
      { agent, confirmation, registry, transcript }
    );
    const addr = await gateway.start();
    wsUrl = `ws://${addr.host}:${addr.port}`;

    const sentCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const method = String(url).split("/").pop() ?? "";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      sentCalls.push({ method, body });

      if (method === "getMe") {
        return new Response(JSON.stringify({ ok: true, result: { id: 1, username: "test_7a_bot" } }));
      }
      if (method === "getUpdates") {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return new Response(JSON.stringify({ ok: true, result: true }));
    });

    const tg = new TelegramChannel({
      botToken: BOT_TOKEN,
      wsUrl,
      authToken: AUTH_TOKEN,
      allowedUserIds: [555111],
      fetchFn: mockFetch,
      auditlog,
    });

    await tg.start();
    expect(tg.username).toBe("test_7a_bot");

    try {
      // 1. Unauthorized Telegram user must be blocked and logged
      await tg.processUpdate({
        update_id: 1,
        message: {
          message_id: 10,
          from: { id: 999999, username: "stranger" },
          chat: { id: 999999, type: "private" },
          text: "delete everything",
        },
      });
      expect(
        sentCalls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body.chat_id === 999999 &&
            String(c.body.text).includes("Unauthorized")
        )
      ).toBe(true);

      // 2. Authorized owner sends message -> triggers HIGH confirmation keyboard -> taps Approve -> final reply
      await tg.processUpdate({
        update_id: 2,
        message: {
          message_id: 11,
          from: { id: 555111, username: "owner" },
          chat: { id: 555111, type: "private" },
          text: "ping my pc",
        },
      });

      // Wait for confirmation_request message containing inline_keyboard
      let confirmData = "";
      const confirmDeadline = Date.now() + 2_000;
      while (Date.now() < confirmDeadline && !confirmData) {
        const confirmMsg = sentCalls.find(
          (c) =>
            c.method === "sendMessage" &&
            c.body.chat_id === 555111 &&
            String(c.body.text).includes("Confirmation Required")
        );
        if (confirmMsg) {
          const kb = (
            confirmMsg.body.reply_markup as {
              inline_keyboard: Array<Array<{ callback_data: string }>>;
            }
          ).inline_keyboard;
          confirmData = kb[0]![0]!.callback_data;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(confirmData).toContain("confirm:yes:");

      // Owner taps ✅ Approve on phone
      await tg.processUpdate({
        update_id: 3,
        callback_query: {
          id: "cq_1",
          from: { id: 555111, username: "owner" },
          message: {
            message_id: 12,
            chat: { id: 555111, type: "private" },
          },
          data: confirmData,
        },
      });

      // Wait for final assistant message on Telegram
      let finalSent = false;
      const finalDeadline = Date.now() + 2_000;
      while (Date.now() < finalDeadline && !finalSent) {
        finalSent = sentCalls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body.chat_id === 555111 &&
            String(c.body.text).includes("Remote ping approved and completed")
        );
        if (!finalSent) await new Promise((r) => setTimeout(r, 25));
      }
      expect(finalSent).toBe(true);
    } finally {
      await tg.stop();
    }
  });

  it("manages Telegram allowlist and vaulted token via CLI commands", async () => {
    const ctx = createCliContext(paths);
    await ctx.credentials.setTelegramToken(BOT_TOKEN);
    expect(await ctx.credentials.getTelegramToken()).toBe(BOT_TOKEN);

    const allowOut = await runTelegramCliCommand(ctx, ["allow", "777888"]);
    expect(allowOut).toContain("Authorized Telegram User ID 777888");

    const statusOut = await runTelegramCliCommand(ctx, ["status"]);
    expect(statusOut).toContain("777888");
    expect(statusOut).not.toContain(BOT_TOKEN);

    const revokeOut = await runTelegramCliCommand(ctx, ["revoke", "777888"]);
    expect(revokeOut).toContain("Revoked Telegram User ID 777888");
  });
});
