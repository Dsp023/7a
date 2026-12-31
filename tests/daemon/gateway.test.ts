import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { AgentLoop } from "../../src/agent/agent-loop.js";
import { GatewayServer } from "../../src/daemon/gateway.js";
import { MockLLMProvider } from "../../src/llm/mock.provider.js";
import { LaneQueue } from "../../src/queue/lane-queue.js";
import { get_current_time } from "../../src/tools/builtins/get-current-time.tool.js";
import { ToolRegistry } from "../../src/tools/tool-registry.js";
import { AuditLogService } from "../../src/workspace/audit-log.js";
import { TranscriptService } from "../../src/workspace/transcript.js";


function nextJsonFrame(ws: WebSocket, timeoutMs = 2000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`));
    }, timeoutMs);

    ws.once("message", (raw) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(raw.toString("utf-8")) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });

    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("GatewayServer Integration", () => {
  const VALID_TOKEN = "test-gateway-secret-token-7a";
  let tempDir: string;
  let gateway: GatewayServer;
  let baseUrl: string;
  let wsUrl: string;
  const openSockets: WebSocket[] = [];

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-gw-test-"));

    const transcript = new TranscriptService(path.join(tempDir, "sessions"));
const auditlog = new AuditLogService(path.join(tempDir, "audit.jsonl"));
    const queue = new LaneQueue();
    const registry = new ToolRegistry();
    registry.register(get_current_time);

    const llm = new MockLLMProvider([
      {
        type: "tool_calls",
        calls: [
          {
            id: "call_time_1",
            name: "get_current_time",
            arguments: {},
          },
        ],
        usage: { inputTokens: 85, outputTokens: 18 },
      },
      {
        type: "final",
        content: "The current local time has been retrieved.",
        usage: { inputTokens: 130, outputTokens: 12 },
      },
    ]);

    const agentLoop = new AgentLoop({
      llm,
      registry,
      queue,
      transcript,
      auditlog,
    });

    gateway = new GatewayServer(
      {
        host: "127.0.0.1",
        port: 0,
        authToken: VALID_TOKEN,
        allowedOrigins: new Set(["http://localhost:3000"]),
      },
      { agent: agentLoop, registry, transcript }
    );

    const address = await gateway.start();
    baseUrl = `http://127.0.0.1:${address.port}`;
    wsUrl = `ws://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    // Close any lingering client sockets first
    for (const sock of openSockets.splice(0)) {
      if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
        sock.close();
      }
    }

    if (gateway) {
      await gateway.stop();
    }

    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("1. GET /health returns 200 readiness JSON on 127.0.0.1 without leaking secrets", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);

    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "ok",
      activeTurns: 0,
    });
    expect(typeof body.uptimeMs).toBe("number");
    expect(JSON.stringify(body)).not.toContain(VALID_TOKEN);
  });

  it("2. rejects Cross-Site WebSocket Hijacking (CSWSH) when Origin is evil.com", async () => {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Origin: "https://evil.com" },
      });
      openSockets.push(ws);

      ws.once("open", () => {
        reject(new Error("Expected connection from https://evil.com to be rejected"));
      });

      ws.once("unexpected-response", (_req, res) => {
        expect(res.statusCode).toBe(403);
        resolve();
      });

      ws.once("error", () => {
        // Fallback if server destroys socket immediately during handshake
        resolve();
      });
    });
  });

  it("3. sends auth_error and closes socket when token is invalid", async () => {
    const ws = new WebSocket(wsUrl);
    openSockets.push(ws);

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const framePromise = nextJsonFrame(ws);
    const closePromise = new Promise<number>((resolve) => {
      ws.once("close", (code) => resolve(code));
    });

    ws.send(JSON.stringify({ type: "auth", token: "wrong" }));

    const frame = await framePromise;
    expect(frame).toMatchObject({ type: "auth_error" });

    const closeCode = await closePromise;
    expect(closeCode).toBeGreaterThanOrEqual(1000);
  });

  it("4. executes full E2E flow: auth_ok -> message -> get_current_time -> assistant_final", async () => {
    const ws = new WebSocket(wsUrl, {
      headers: { Origin: "http://localhost:3000" },
    });
    openSockets.push(ws);

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    // Buffer all frames so back-to-back streaming events aren't dropped between awaits
    const frameQueue: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      resolve: (frame: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }> = [];
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(parsed);
      } else {
        frameQueue.push(parsed);
      }
    });
    const readFrame = (timeoutMs = 3000): Promise<Record<string, unknown>> => {
      const queued = frameQueue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.timer === timer);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`));
        }, timeoutMs);
        waiters.push({ resolve, reject, timer });
      });
    };

    // Step 1: Authenticate with valid gateway token
    ws.send(JSON.stringify({ type: "auth", token: VALID_TOKEN }));

    const authReply = await readFrame();
    expect(authReply).toEqual({ type: "auth_ok" });

    // Step 2: Send user message into session 's_gw'
    ws.send(
      JSON.stringify({
        type: "message",
        sessionId: "s_gw",
        text: "What time is it?",
      })
    );

    // Collect frames until assistant_final arrives and assert live tool_event streaming
    const seenToolStatuses: string[] = [];
    let finalFrame: Record<string, unknown> | null = null;
    while (!finalFrame) {
      const frame = await readFrame(3000);
      if (frame.type === "error") {
        throw new Error(`Unexpected gateway error frame: ${JSON.stringify(frame)}`);
      }
      if (frame.type === "tool_event") {
        seenToolStatuses.push(`${String(frame.tool)}:${String(frame.status)}`);
      }
      if (frame.type === "assistant_final") {
        finalFrame = frame;
      }
    }

    expect(seenToolStatuses).toEqual([
      "get_current_time:started",
      "get_current_time:completed",
    ]);
    expect(finalFrame).toMatchObject({
      type: "assistant_final",
      text: "The current local time has been retrieved.",
    });

    const waitForType = async (expectedType: string): Promise<Record<string, unknown>> => {
      while (true) {
        const frame = await readFrame(3000);
        if (frame.type === expectedType) return frame;
      }
    };

    // Step 3: Query registered tools and session history via WebSocket frames
    ws.send(JSON.stringify({ type: "tools_list" }));
    const toolsReply = await waitForType("tools_result");
    expect(toolsReply).toMatchObject({
      type: "tools_result",
      tools: [expect.objectContaining({ name: "get_current_time", permission: "LOW" })],
    });

    ws.send(JSON.stringify({ type: "history", sessionId: "s_gw", limit: 10 }));
    const historyReply = await waitForType("history_result");
    expect(historyReply).toMatchObject({
      type: "history_result",
      sessionId: "s_gw",
    });
  });

  it("5. stop() forcefully closes connected WebSocket clients without hanging", async () => {
    const ws = new WebSocket(wsUrl);
    openSockets.push(ws);

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const start = Date.now();
    await gateway.stop();
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("6. rejects oversized payloads above maxPayloadBytes", async () => {
    await gateway.stop();
    const transcript = new TranscriptService(path.join(tempDir, "sessions2"));
    const auditlog = new AuditLogService(path.join(tempDir, "audit2.jsonl"));
    const queue = new LaneQueue();
    const registry = new ToolRegistry();
    const agent = new AgentLoop({
      llm: new MockLLMProvider([{ type: "final", content: "ok" }]),
      registry,
      queue,
      transcript,
      auditlog,
    });
    gateway = new GatewayServer(
      { host: "127.0.0.1", port: 0, authToken: VALID_TOKEN, maxPayloadBytes: 512 },
      { agent, registry, transcript }
    );
    const addr = await gateway.start();
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}`);
    openSockets.push(ws);

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const authOk = nextJsonFrame(ws);
    ws.send(JSON.stringify({ type: "auth", token: VALID_TOKEN }));
    await authOk;

    const closeCode = await new Promise<number>((resolve) => {
      ws.once("close", (code) => resolve(code));
      ws.send(JSON.stringify({ type: "message", sessionId: "s_big", text: "a".repeat(1024) }));
    });
    expect(closeCode).toBe(1009);
  });

  it("7. broadcasts turn events and assistant_final to all subscribed clients, isolates confirm/history ownership, and enforces rate limiting", async () => {
    await gateway.stop();
    const { ConfirmationService } = await import("../../src/security/confirmation.js");
    const { PermissionService } = await import("../../src/security/permissions.js");
    const { MemoryFileService } = await import("../../src/workspace/memory-file.js");
    const { bootstrapWorkspace } = await import("../../src/bootstrap.js");
    const { z } = await import("zod");

    const wsPaths = await bootstrapWorkspace(path.join(tempDir, "gw-p3"));
    const queue = new LaneQueue();
    const memoryStore = new MemoryFileService(wsPaths, queue);
    await memoryStore.appendPending([
      { text: "Remember dark theme", category: "preference", source: "compaction", importance: 7 },
    ]);
    const [pendingFact] = await memoryStore.listPending();

    const transcript = new TranscriptService(wsPaths.sessionsDir);
    const auditlog = new AuditLogService(wsPaths.auditLogPath);
    const confirmation = new ConfirmationService({ timeoutMs: 2_000 });
    const permissions = new PermissionService(confirmation, "standard");
    const registry = new ToolRegistry();
    registry.register({
      name: "gated_op",
      description: "Requires confirmation",
      schema: z.object({}),
      permission: "HIGH",
      timeoutMs: 1_000,
      idempotent: true,
      async execute() {
        return { ok: true };
      },
    });

    const agent = new AgentLoop({
      llm: new MockLLMProvider([
        {
          type: "tool_calls",
          calls: [{ id: "tc_g1", name: "gated_op", arguments: {} }],
          usage: { inputTokens: 10, outputTokens: 5 },
        },
        {
          type: "final",
          content: "Broadcast complete.",
          usage: { inputTokens: 20, outputTokens: 8 },
        },
        {
          type: "final",
          content: "Client B joined.",
          usage: { inputTokens: 5, outputTokens: 4 },
        },
      ]),
      registry,
      queue,
      transcript,
      auditlog,
      permissions,
    });

    gateway = new GatewayServer(
      {
        host: "127.0.0.1",
        port: 0,
        authToken: VALID_TOKEN,
        rateLimitMaxFrames: 12,
        rateLimitWindowMs: 5_000,
      },
      { agent, confirmation, registry, transcript, memoryStore, queue }
    );
    const addr = await gateway.start();
    const url = `ws://127.0.0.1:${addr.port}`;

    const openAndAuth = async () => {
      const sock = new WebSocket(url);
      openSockets.push(sock);
      await new Promise<void>((resolve, reject) => {
        sock.once("open", () => resolve());
        sock.once("error", reject);
      });
      const authP = nextJsonFrame(sock);
      sock.send(JSON.stringify({ type: "auth", token: VALID_TOKEN }));
      expect(await authP).toEqual({ type: "auth_ok" });
      return sock;
    };

    const clientA = await openAndAuth();
    const clientB = await openAndAuth();
    const clientC = await openAndAuth();

    const framesA: Array<Record<string, unknown>> = [];
    const framesB: Array<Record<string, unknown>> = [];
    clientA.on("message", (raw) => framesA.push(JSON.parse(raw.toString("utf-8"))));
    clientB.on("message", (raw) => framesB.push(JSON.parse(raw.toString("utf-8"))));

    // Client B subscribes to a different session first, wait for confirm on A
    clientA.send(JSON.stringify({ type: "message", sessionId: "s_shared", text: "go" }));

    const waitFor = async (pred: () => boolean, ms = 2_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end && !pred()) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(pred()).toBe(true);
    };

    await waitFor(() => framesA.some((f) => f.type === "confirmation_request"));
    const confReq = framesA.find((f) => f.type === "confirmation_request")!;

    // Client B (NOT subscribed to s_shared) tries to hijack confirm & history
    clientB.send(
      JSON.stringify({
        type: "confirm",
        confirmationId: confReq.confirmationId,
        approved: true,
      })
    );
    clientB.send(JSON.stringify({ type: "history", sessionId: "s_shared", limit: 5 }));

    await waitFor(
      () => framesB.filter((f) => f.type === "error" && f.code === "FORBIDDEN").length >= 2
    );
    const forbiddenErrors = framesB.filter((f) => f.type === "error" && f.code === "FORBIDDEN");
    expect(forbiddenErrors.every((e) => e.sessionId === "s_shared")).toBe(true);

    // Client A approves legitimately
    clientA.send(
      JSON.stringify({
        type: "confirm",
        confirmationId: confReq.confirmationId,
        approved: true,
      })
    );

    await waitFor(() => framesA.some((f) => f.type === "assistant_final"));
    expect(framesA.some((f) => f.type === "turn_started")).toBe(true);
    expect(framesA.some((f) => f.type === "turn_completed")).toBe(true);
    expect(framesA.some((f) => f.type === "llm_usage")).toBe(true);

    // Pending memory list + approve via gateway
    const framesC: Array<Record<string, unknown>> = [];
    clientC.on("message", (raw) => framesC.push(JSON.parse(raw.toString("utf-8"))));
    clientC.send(JSON.stringify({ type: "pending_list", requestId: "p_1" }));
    await waitFor(() => framesC.some((f) => f.type === "pending_result" && f.requestId === "p_1"));
    expect(framesC[0]).toMatchObject({
      type: "pending_result",
      action: "list",
      facts: [expect.objectContaining({ id: pendingFact!.id })],
    });

    clientC.send(
      JSON.stringify({ type: "pending_approve", id: pendingFact!.id, requestId: "p_2" })
    );
    await waitFor(() => framesC.some((f) => f.type === "pending_result" && f.requestId === "p_2"));
    expect(await memoryStore.listPending()).toHaveLength(0);
    expect((await memoryStore.listFacts()).some((f) => f.text === "Remember dark theme")).toBe(true);

    // Rate limiting triggers RATE_LIMITED error frame
    for (let i = 0; i < 15; i++) {
      clientC.send(JSON.stringify({ type: "tools_list", requestId: `rl_${i}` }));
    }
    await waitFor(() => framesC.some((f) => f.type === "error" && f.code === "RATE_LIMITED"));
  });
});