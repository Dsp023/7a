import http from "node:http";
import crypto from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { AppError } from "../errors/app-error.js";
import { AgentEvent, AgentLoop } from "../agent/agent-loop.js";
import { LaneQueue } from "../queue/lane-queue.js";
import { KillSwitch } from "../security/kill-switch.js";
import { ConfirmationService } from "../security/confirmation.js";
import { IToolRegistry } from "../tools/tool-registry.js";
import { MemoryStore } from "../workspace/memory-store.interface.js";
import { TranscriptService } from "../workspace/transcript.js";
import { parseClientFrame, ServerFrame } from "./protocol.js";

export interface Gateway {
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

export interface GatewayOptions {
  port: number;
  host?: string;
  authToken: string;
  allowedOrigins?: Set<string>;
  authTimeoutMs?: number;
  maxPayloadBytes?: number;
  rateLimitMaxFrames?: number;
  rateLimitWindowMs?: number;
  requireOrigin?: boolean;
}

export type GatewayLogEvent =
  | { type: "client_connected" }
  | { type: "client_authenticated" }
  | { type: "client_rejected"; reason: string }
  | { type: "client_disconnected" }
  | { type: "confirmation_requested"; sessionId: string; tool: string }
  | { type: "confirmation_resolved"; confirmationId: string; approved: boolean }
  | { type: "stop_requested"; sessionId?: string | undefined }
  | { type: "agent_event"; event: AgentEvent };

export interface GatewayDependencies {
  agent: AgentLoop;
  killSwitch?: KillSwitch;
  confirmation?: ConfirmationService;
  registry?: IToolRegistry;
  transcript?: TranscriptService;
  memoryStore?: MemoryStore;
  queue?: LaneQueue;
  getHealth?: () => Record<string, unknown>;
  onStop?: (sessionId?: string) => void;
  onLog?: (entry: GatewayLogEvent) => void;
}

const DEFAULT_MAX_PAYLOAD_BYTES = 1_048_576;
const DEFAULT_RATE_LIMIT_MAX_FRAMES = 60;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10_000;

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf-8").digest();
}

export class GatewayServer implements Gateway {
  private readonly host: string;
  private readonly authTimeoutMs: number;
  private readonly allowedOrigins: Set<string>;
  private readonly maxPayloadBytes: number;
  private readonly rateLimitMaxFrames: number;
  private readonly rateLimitWindowMs: number;
  private readonly requireOrigin: boolean;
  private readonly sessionSockets = new Map<string, Set<WebSocket>>();
  private readonly startedAtMs = Date.now();

  private activeTurns = 0;
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private unsubscribeAgent: (() => void) | null = null;

  constructor(
    private readonly options: GatewayOptions,
    private readonly deps: GatewayDependencies
  ) {
    this.host = options.host ?? "127.0.0.1";
    this.authTimeoutMs = options.authTimeoutMs ?? 5_000;
    this.allowedOrigins = options.allowedOrigins ?? new Set();
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.rateLimitMaxFrames = options.rateLimitMaxFrames ?? DEFAULT_RATE_LIMIT_MAX_FRAMES;
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
    this.requireOrigin = options.requireOrigin ?? false;

    this.unsubscribeAgent =
      this.deps.agent.addEventListener?.((event) => {
        this.deps.onLog?.({ type: "agent_event", event });
        this.forwardAgentEvent(event);
      }) ?? null;

    this.deps.confirmation?.setEmitter((prompt) => {
      this.deps.onLog?.({
        type: "confirmation_requested",
        sessionId: prompt.sessionId,
        tool: prompt.tool,
      });
      this.broadcastSession(prompt.sessionId, {
        type: "confirmation_request",
        confirmationId: prompt.confirmationId,
        sessionId: prompt.sessionId,
        tool: prompt.tool,
        args: prompt.args,
        expiresAt: prompt.expiresAt,
      });
    });
  }

  private forwardAgentEvent(event: AgentEvent): void {
    if (event.type === "turn_started") {
      this.broadcastSession(event.sessionId, {
        type: "turn_started",
        sessionId: event.sessionId,
        runId: event.runId,
      });
      return;
    }

    if (event.type === "llm_usage") {
      this.broadcastSession(event.sessionId, {
        type: "llm_usage",
        sessionId: event.sessionId,
        runId: event.runId,
        iteration: event.iteration,
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
      });
      return;
    }

    if (event.type === "turn_completed") {
      this.broadcastSession(event.sessionId, {
        type: "turn_completed",
        sessionId: event.sessionId,
        runId: event.runId,
        iterations: event.iterations,
      });
      return;
    }

    if (event.type === "turn_failed") {
      this.broadcastSession(event.sessionId, {
        type: "turn_failed",
        sessionId: event.sessionId,
        runId: event.runId,
        error: event.error,
      });
      return;
    }

    if (
      event.type === "tool_started" ||
      event.type === "tool_completed" ||
      event.type === "tool_failed"
    ) {
      const status =
        event.type === "tool_started"
          ? "started"
          : event.type === "tool_completed"
            ? "completed"
            : "failed";
      this.broadcastSession(event.sessionId, {
        type: "tool_event",
        sessionId: event.sessionId,
        tool: event.tool,
        status,
        ...(event.summary ? { summary: event.summary } : {}),
        ...("durationMs" in event ? { durationMs: event.durationMs } : {}),
      });
    }
  }

  private broadcastSession(sessionId: string, frame: ServerFrame): void {
    const sockets = this.sessionSockets.get(sessionId);
    if (!sockets) return;
    for (const client of sockets) {
      this.sendFrame(client, frame);
    }
  }

  private isSessionOwner(sessionId: string, ws: WebSocket): boolean {
    const sockets = this.sessionSockets.get(sessionId);
    return sockets !== undefined && sockets.has(ws);
  }

  private isSessionClaimedByOthers(sessionId: string, ws: WebSocket): boolean {
    const sockets = this.sessionSockets.get(sessionId);
    return sockets !== undefined && sockets.size > 0 && !sockets.has(ws);
  }

  private verifyToken(candidate: string): boolean {
    const expectedHash = sha256(this.options.authToken.trim());
    const candidateHash = sha256(candidate.trim());
    return crypto.timingSafeEqual(expectedHash, candidateHash);
  }

  private sendFrame(ws: WebSocket, frame: ServerFrame): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame));
    }
  }

  private buildHealthPayload(): Record<string, unknown> {
    return {
      status: "ok",
      uptimeMs: Math.max(0, Date.now() - this.startedAtMs),
      activeTurns: this.activeTurns,
      ...(this.deps.queue ? { queue: this.deps.queue.stats() } : {}),
      ...(this.deps.getHealth ? this.deps.getHealth() : {}),
    };
  }

  async start(): Promise<{ host: string; port: number }> {
    this.server = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(this.buildHealthPayload()));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxPayloadBytes,
    });

    this.server.on("upgrade", (req, socket, head) => {
      const origin = req.headers.origin;
      if (origin === undefined && this.requireOrigin) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      if (origin !== undefined && !this.allowedOrigins.has(origin)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss?.handleUpgrade(req, socket, head, (ws) => {
        this.wss?.emit("connection", ws, req);
      });
    });

    this.wss.on("connection", (ws: WebSocket) => {
      let authenticated = false;
      const frameTimestamps: number[] = [];
      this.deps.onLog?.({ type: "client_connected" });

      const authTimer = setTimeout(() => {
        if (!authenticated) {
          this.deps.onLog?.({ type: "client_rejected", reason: "AUTH_TIMEOUT" });
          this.sendFrame(ws, { type: "auth_error", message: "Authentication timeout." });
          ws.close(4001, "AUTH_TIMEOUT");
        }
      }, this.authTimeoutMs);
      authTimer.unref();

      ws.on("error", (err) => {
        clearTimeout(authTimer);
        this.deps.onLog?.({ type: "client_rejected", reason: err.message });
      });

      ws.on("close", () => {
        clearTimeout(authTimer);
        if (authenticated) {
          this.deps.onLog?.({ type: "client_disconnected" });
        }
        for (const [sid, clients] of this.sessionSockets.entries()) {
          clients.delete(ws);
          if (clients.size === 0) this.sessionSockets.delete(sid);
        }
      });

      ws.on("message", async (rawData) => {
        let frameSessionId: string | undefined;
        try {
          const frame = parseClientFrame(rawData.toString("utf-8"));
          if ("sessionId" in frame && typeof frame.sessionId === "string") {
            frameSessionId = frame.sessionId;
          }

          if (!authenticated) {
            if (frame.type !== "auth" || !this.verifyToken(frame.token)) {
              this.deps.onLog?.({ type: "client_rejected", reason: "INVALID_TOKEN" });
              this.sendFrame(ws, {
                type: "auth_error",
                message: "Invalid or missing auth token.",
              });
              ws.close(4003, "UNAUTHORIZED");
              return;
            }
            authenticated = true;
            clearTimeout(authTimer);
            this.deps.onLog?.({ type: "client_authenticated" });
            this.sendFrame(ws, { type: "auth_ok" });
            return;
          }

          // Sliding-window per-client frame rate limit
          const now = Date.now();
          const cutoff = now - this.rateLimitWindowMs;
          while (frameTimestamps.length > 0 && frameTimestamps[0]! <= cutoff) {
            frameTimestamps.shift();
          }
          if (frameTimestamps.length >= this.rateLimitMaxFrames) {
            this.sendFrame(ws, {
              type: "error",
              code: "RATE_LIMITED",
              message: "Rate limit exceeded. Slow down and retry.",
              ...(frameSessionId ? { sessionId: frameSessionId } : {}),
            });
            return;
          }
          frameTimestamps.push(now);

          if (frame.type === "stop") {
            if (frame.sessionId && this.isSessionClaimedByOthers(frame.sessionId, ws)) {
              this.sendFrame(ws, {
                type: "error",
                code: "FORBIDDEN",
                message: "Not subscribed to target session.",
                sessionId: frame.sessionId,
              });
              return;
            }
            this.deps.onLog?.({ type: "stop_requested", sessionId: frame.sessionId });
            this.deps.killSwitch?.trigger(frame.sessionId);
            this.deps.onStop?.(frame.sessionId);
            return;
          }

          if (frame.type === "confirm") {
            const ownerSessionId = this.deps.confirmation?.getSessionId(frame.confirmationId);
            if (ownerSessionId) {
              if (
                (frame.sessionId && frame.sessionId !== ownerSessionId) ||
                !this.isSessionOwner(ownerSessionId, ws)
              ) {
                this.sendFrame(ws, {
                  type: "error",
                  code: "FORBIDDEN",
                  message: "Confirmation belongs to another session.",
                  sessionId: ownerSessionId,
                });
                return;
              }
            } else if (frame.sessionId && this.isSessionClaimedByOthers(frame.sessionId, ws)) {
              this.sendFrame(ws, {
                type: "error",
                code: "FORBIDDEN",
                message: "Not subscribed to target session.",
                sessionId: frame.sessionId,
              });
              return;
            }

            this.deps.onLog?.({
              type: "confirmation_resolved",
              confirmationId: frame.confirmationId,
              approved: frame.approved,
            });
            this.deps.confirmation?.resolve(
              frame.confirmationId,
              frame.approved,
              ownerSessionId ?? frame.sessionId
            );
            return;
          }

          if (frame.type === "tools_list") {
            const tools = (this.deps.registry?.list() ?? []).map((t) => ({
              name: t.name,
              permission: t.permission,
              description: t.description,
            }));
            this.sendFrame(ws, {
              type: "tools_result",
              ...(frame.requestId ? { requestId: frame.requestId } : {}),
              tools,
            });
            return;
          }

          if (frame.type === "pending_list") {
            if (!this.deps.memoryStore) {
              this.sendFrame(ws, {
                type: "error",
                code: "INTERNAL_ERROR",
                message: "Memory store not configured.",
              });
              return;
            }
            const facts = await this.deps.memoryStore.listPending();
            this.sendFrame(ws, {
              type: "pending_result",
              action: "list",
              ...(frame.requestId ? { requestId: frame.requestId } : {}),
              facts: facts.map((f) => ({
                id: f.id,
                text: f.text,
                category: f.category,
                source: f.source,
                importance: f.importance,
                date: f.date,
              })),
            });
            return;
          }

          if (frame.type === "pending_approve") {
            if (!this.deps.memoryStore) {
              this.sendFrame(ws, {
                type: "error",
                code: "INTERNAL_ERROR",
                message: "Memory store not configured.",
              });
              return;
            }
            const approved = await this.deps.memoryStore.approvePending(frame.id);
            this.sendFrame(ws, {
              type: "pending_result",
              action: "approve",
              ...(frame.requestId ? { requestId: frame.requestId } : {}),
              factId: frame.id,
              ok: approved !== null,
            });
            return;
          }

          if (frame.type === "pending_reject") {
            if (!this.deps.memoryStore) {
              this.sendFrame(ws, {
                type: "error",
                code: "INTERNAL_ERROR",
                message: "Memory store not configured.",
              });
              return;
            }
            const ok = await this.deps.memoryStore.rejectPending(frame.id);
            this.sendFrame(ws, {
              type: "pending_result",
              action: "reject",
              ...(frame.requestId ? { requestId: frame.requestId } : {}),
              factId: frame.id,
              ok,
            });
            return;
          }

          if (frame.type === "history") {
            if (this.isSessionClaimedByOthers(frame.sessionId, ws)) {
              this.sendFrame(ws, {
                type: "error",
                code: "FORBIDDEN",
                message: "History belongs to another session.",
                sessionId: frame.sessionId,
              });
              return;
            }
            const limit = frame.limit ?? 15;
            const rawMsgs = this.deps.transcript
              ? await this.deps.transcript.read(frame.sessionId)
              : [];
            const messages = rawMsgs.slice(-limit).map((m) => ({
              role: m.role,
              content: m.content,
              ...(m.ts ? { ts: m.ts } : {}),
            }));
            this.sendFrame(ws, {
              type: "history_result",
              sessionId: frame.sessionId,
              messages,
            });
            return;
          }

          if (frame.type === "message") {
            let clients = this.sessionSockets.get(frame.sessionId);
            if (!clients) {
              clients = new Set();
              this.sessionSockets.set(frame.sessionId, clients);
            }
            clients.add(ws);

            this.activeTurns += 1;
            let result;
            try {
              result = await this.deps.agent.runTurn(frame.sessionId, frame.text);
            } finally {
              this.activeTurns = Math.max(0, this.activeTurns - 1);
            }

            if (result.success) {
              this.broadcastSession(frame.sessionId, {
                type: "assistant_final",
                sessionId: frame.sessionId,
                runId: result.runId,
                text: result.message ?? "",
              });
            } else {
              this.broadcastSession(frame.sessionId, {
                type: "error",
                code: result.error ?? "AGENT_FAILED",
                message: "Agent could not complete the request.",
                sessionId: frame.sessionId,
                runId: result.runId,
              });
            }
          }
        } catch (err: unknown) {
          const code = err instanceof AppError ? err.code : "INTERNAL_ERROR";
          const message = err instanceof AppError ? err.message : "Unexpected gateway error.";
          this.sendFrame(ws, {
            type: "error",
            code,
            message,
            ...(frameSessionId ? { sessionId: frameSessionId } : {}),
          });
        }
      });
    });

    return new Promise((resolve) => {
      this.server!.listen(this.options.port, this.host, () => {
        const addr = this.server!.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : this.options.port;
        resolve({ host: this.host, port: boundPort });
      });
    });
  }

  async stop(): Promise<void> {
    this.unsubscribeAgent?.();
    this.unsubscribeAgent = null;
    this.deps.confirmation?.cancelAll();
    this.sessionSockets.clear();
    if (this.wss) {
      for (const client of this.wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => {
        this.wss!.close(() => resolve());
      });
    }
    if (this.server) {
      this.server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve());
      });
    }
  }
}