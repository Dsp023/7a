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

  it("1. GET /health returns 200 { status: 'ok' } on 127.0.0.1", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body).toEqual({ status: "ok" });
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

    // Step 1: Authenticate with valid gateway token
    const authReplyPromise = nextJsonFrame(ws);
    ws.send(JSON.stringify({ type: "auth", token: VALID_TOKEN }));

    const authReply = await authReplyPromise;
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
      const frame = await nextJsonFrame(ws, 3000);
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

    // Step 3: Query registered tools and session history via WebSocket frames
    const toolsReplyPromise = nextJsonFrame(ws);
    ws.send(JSON.stringify({ type: "tools_list" }));
    const toolsReply = await toolsReplyPromise;
    expect(toolsReply).toMatchObject({
      type: "tools_result",
      tools: [expect.objectContaining({ name: "get_current_time", permission: "LOW" })],
    });

    const historyReplyPromise = nextJsonFrame(ws);
    ws.send(JSON.stringify({ type: "history", sessionId: "s_gw", limit: 10 }));
    const historyReply = await historyReplyPromise;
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
});