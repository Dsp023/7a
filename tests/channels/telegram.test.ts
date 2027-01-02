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

  it("correlates tools_list by requestId, routes errors by sessionId, binds confirmations to chatId, and supports /pending", async () => {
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

    const receivedFromTg: Array<Record<string, unknown>> = [];
    const { WebSocketServer } = await import("ws");
    const mockWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => mockWss.once("listening", resolve));
    const port = (mockWss.address() as { port: number }).port;
    let serverWs: import("ws").WebSocket | null = null;

    mockWss.on("connection", (ws) => {
      serverWs = ws;
      ws.on("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
        receivedFromTg.push(frame);
        if (frame.type === "auth") {
          ws.send(JSON.stringify({ type: "auth_ok" }));
        } else if (frame.type === "pending_list") {
          ws.send(
            JSON.stringify({
              type: "pending_result",
              action: "list",
              requestId: frame.requestId,
              facts: [
                {
                  id: "m_pend1",
                  category: "pref",
                  date: "2026-12-31",
                  text: "User prefers dark mode",
                  source: "compaction",
                  importance: 6,
                },
              ],
            })
          );
        } else if (frame.type === "pending_approve") {
          ws.send(
            JSON.stringify({
              type: "pending_result",
              action: "approve",
              requestId: frame.requestId,
              factId: frame.id,
              ok: true,
            })
          );
        }
      });
    });

    const tg = new TelegramChannel({
      botToken: BOT_TOKEN,
      wsUrl: `ws://127.0.0.1:${port}`,
      authToken: AUTH_TOKEN,
      allowedUserIds: [111, 222],
      fetchFn: mockFetch,
    });

    await tg.start();
    try {
      // Two different chats invoke /tools out of order
      await tg.processUpdate({
        update_id: 10,
        message: { message_id: 1, from: { id: 111 }, chat: { id: 111, type: "private" }, text: "/tools" },
      });
      await tg.processUpdate({
        update_id: 11,
        message: { message_id: 2, from: { id: 222 }, chat: { id: 222, type: "private" }, text: "/tools" },
      });

      const deadline = Date.now() + 1000;
      while (receivedFromTg.filter((f) => f.type === "tools_list").length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const reqs = receivedFromTg.filter((f) => f.type === "tools_list");
      expect(reqs).toHaveLength(2);
      expect(typeof reqs[0]!.requestId).toBe("string");
      expect(reqs[0]!.requestId).not.toBe(reqs[1]!.requestId);

      // Respond to chat 222 FIRST, chat 111 SECOND
      serverWs!.send(
        JSON.stringify({
          type: "tools_result",
          requestId: reqs[1]!.requestId,
          tools: [{ name: "tool_for_222", permission: "LOW", description: "d2" }],
        })
      );
      serverWs!.send(
        JSON.stringify({
          type: "tools_result",
          requestId: reqs[0]!.requestId,
          tools: [{ name: "tool_for_111", permission: "LOW", description: "d1" }],
        })
      );

      // Error frame with sessionId routes to chat 111 (NOT lastActiveChatId 222!)
      serverWs!.send(
        JSON.stringify({
          type: "error",
          code: "RATE_LIMITED",
          message: "slow down",
          sessionId: "tg_111",
        })
      );

      // Emit confirmation_request bound to tg_111, then try approving from chat 222 (must be blocked)
      serverWs!.send(
        JSON.stringify({
          type: "confirmation_request",
          confirmationId: "conf_bind1",
          sessionId: "tg_111",
          tool: "run_shell",
          args: { cmd: "ls" },
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        })
      );

      await new Promise((r) => setTimeout(r, 50));

      expect(
        sentCalls.some(
          (c) => c.method === "sendMessage" && c.body.chat_id === 222 && String(c.body.text).includes("tool_for_222")
        )
      ).toBe(true);
      expect(
        sentCalls.some(
          (c) => c.method === "sendMessage" && c.body.chat_id === 111 && String(c.body.text).includes("tool_for_111")
        )
      ).toBe(true);
      expect(
        sentCalls.some(
          (c) => c.method === "sendMessage" && c.body.chat_id === 111 && String(c.body.text).includes("RATE_LIMITED")
        )
      ).toBe(true);
      expect(
        sentCalls.some(
          (c) => c.method === "sendMessage" && c.body.chat_id === 222 && String(c.body.text).includes("RATE_LIMITED")
        )
      ).toBe(false);

      // Cross-chat callback attempt from chat 222 must NOT emit WS confirm
      await tg.processUpdate({
        update_id: 12,
        callback_query: {
          id: "cq_hijack",
          from: { id: 222 },
          message: { message_id: 3, chat: { id: 222, type: "private" } },
          data: "confirm:yes:conf_bind1",
        },
      });
      expect(receivedFromTg.filter((f) => f.type === "confirm")).toHaveLength(0);

      // /pending list and /pending approve
      await tg.processUpdate({
        update_id: 13,
        message: { message_id: 4, from: { id: 111 }, chat: { id: 111, type: "private" }, text: "/pending" },
      });
      await tg.processUpdate({
        update_id: 14,
        message: {
          message_id: 5,
          from: { id: 111 },
          chat: { id: 111, type: "private" },
          text: "/pending approve m_pend1",
        },
      });
      await new Promise((r) => setTimeout(r, 50));

      expect(
        sentCalls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body.chat_id === 111 &&
            String(c.body.text).includes("User prefers dark mode")
        )
      ).toBe(true);
      expect(
        sentCalls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body.chat_id === 111 &&
            String(c.body.text).includes("m_pend1") &&
            String(c.body.text).toLowerCase().includes("approved")
        )
      ).toBe(true);
    } finally {
      await tg.stop();
      await new Promise<void>((resolve) => mockWss.close(() => resolve()));
    }
  });

  it("sanitizes botToken from callTelegramApi errors and auto-reconnects after WS drop", async () => {
    const logs: string[] = [];
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const method = String(url).split("/").pop() ?? "";
      if (method === "getMe") {
        throw new Error(`fetch failed for https://api.telegram.org/bot${BOT_TOKEN}/getMe`);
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

    const { WebSocketServer } = await import("ws");
    const mockWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => mockWss.once("listening", resolve));
    const port = (mockWss.address() as { port: number }).port;
    let connections = 0;

    mockWss.on("connection", (ws) => {
      connections += 1;
      ws.on("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
        if (frame.type === "auth") {
          ws.send(JSON.stringify({ type: "auth_ok" }));
          if (connections === 1) {
            setTimeout(() => ws.close(1012, "restart"), 20);
          }
        }
      });
    });

    const tgFail = new TelegramChannel({
      botToken: BOT_TOKEN,
      wsUrl: `ws://127.0.0.1:${port}`,
      authToken: AUTH_TOKEN,
      allowedUserIds: [111],
      fetchFn: mockFetch,
      onLog: (m) => logs.push(m),
    });

    await expect(tgFail.start()).rejects.not.toThrow(BOT_TOKEN);
    await tgFail.stop();

    // Verify auto-reconnect when WS closes unexpectedly
    connections = 0;
    const mockFetchOk = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const method = String(url).split("/").pop() ?? "";
      if (method === "getMe") {
        return new Response(JSON.stringify({ ok: true, result: { id: 1, username: "rc_bot" } }));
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

    const tgReconnect = new TelegramChannel({
      botToken: BOT_TOKEN,
      wsUrl: `ws://127.0.0.1:${port}`,
      authToken: AUTH_TOKEN,
      allowedUserIds: [111],
      fetchFn: mockFetchOk,
      reconnectBaseMs: 20,
      reconnectMaxMs: 60,
    });

    await tgReconnect.start();
    try {
      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline && connections < 2) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(connections).toBeGreaterThanOrEqual(2);
    } finally {
      await tgReconnect.stop();
      await new Promise<void>((resolve) => mockWss.close(() => resolve()));
    }
  });
});
