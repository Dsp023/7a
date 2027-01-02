import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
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
import {
  parseClientFrame,
  PendingFactSummary,
  ServerFrame,
  SessionIdSchema,
  SessionSummary,
  SkillSummary,
} from "./protocol.js";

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
  staticUiDir?: string;
}

export interface MemorySnapshot {
  memoryMd: string;
  soulMd: string;
  userMd: string;
  pending: PendingFactSummary[];
}

export interface CompactResult {
  compacted: boolean;
  messageCount: number;
  summary?: string;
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
  sessionsLister?: () => Promise<SessionSummary[]>;
  skillsProvider?: () => Promise<SkillSummary[]>;
  memoryReader?: () => Promise<MemorySnapshot>;
  planProvider?: (sessionId: string) => Promise<unknown>;
  cronProvider?: () => Promise<unknown[]>;
  quotaProvider?: () => { snapshot: unknown; limits: unknown };
  compactor?: (sessionId: string) => Promise<CompactResult>;
  modelName?: string;
  permissionMode?: string;
  onSessionGrant?: (sessionId: string, toolName: string) => void;
  getHealth?: () => Record<string, unknown>;
  onStop?: (sessionId?: string) => void;
  onLog?: (entry: GatewayLogEvent) => void;
}

const DEFAULT_MAX_PAYLOAD_BYTES = 1_048_576;
const DEFAULT_RATE_LIMIT_MAX_FRAMES = 60;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10_000;

const STATIC_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const UI_SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:* ws://[::1]:* http://127.0.0.1:* http://localhost:* http://[::1]:*; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
};

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf-8").digest();
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function isLoopbackAddress(addr: string | undefined): boolean {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]" ||
      parsed.hostname === "::1"
    );
  } catch {
    return false;
  }
}

function isValidHostHeader(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined) return true;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function extractHttpToken(req: http.IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    return token.length > 0 ? token : undefined;
  }
  const altHeader = req.headers["x-7a-token"];
  if (typeof altHeader === "string") {
    const token = altHeader.trim();
    return token.length > 0 ? token : undefined;
  }
  return undefined;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

export class GatewayServer implements Gateway {
  private readonly host: string;
  private readonly authTimeoutMs: number;
  private readonly allowedOrigins: Set<string>;
  private readonly maxPayloadBytes: number;
  private readonly rateLimitMaxFrames: number;
  private readonly rateLimitWindowMs: number;
  private readonly requireOrigin: boolean;
  private readonly staticUiDir: string | undefined;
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
    this.staticUiDir = options.staticUiDir ? path.resolve(options.staticUiDir) : undefined;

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

    if (event.type === "assistant_delta") {
      this.broadcastSession(event.sessionId, {
        type: "assistant_delta",
        sessionId: event.sessionId,
        runId: event.runId,
        text: event.text,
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
        ...(event.provider !== undefined ? { provider: event.provider } : {}),
        ...(event.cachedInputTokens !== undefined
          ? { cachedInputTokens: event.cachedInputTokens }
          : {}),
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

  private buildStatusPayload(): Record<string, unknown> {
    const quota = this.deps.quotaProvider?.();
    return {
      status: "ok",
      uptimeMs: Math.max(0, Date.now() - this.startedAtMs),
      activeTurns: this.activeTurns,
      ...(this.deps.modelName !== undefined ? { modelName: this.deps.modelName } : {}),
      ...(this.deps.permissionMode !== undefined
        ? { permissionMode: this.deps.permissionMode }
        : {}),
      ...(this.deps.queue ? { queue: this.deps.queue.stats() } : {}),
      ...(quota !== undefined ? { quota } : {}),
      ...(this.deps.getHealth ? { health: this.deps.getHealth() } : {}),
    };
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const rawUrl = req.url ?? "/";
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, `http://${this.host}`);
    } catch {
      sendJson(res, 400, { error: "BAD_REQUEST" });
      return;
    }

    const pathname = parsedUrl.pathname;

    if (req.method === "GET" && pathname === "/health") {
      sendJson(res, 200, this.buildHealthPayload());
      return;
    }

    if (pathname.startsWith("/api/")) {
      if (!isLoopbackAddress(req.socket.remoteAddress) || !isValidHostHeader(req.headers.host)) {
        sendJson(res, 403, { error: "FORBIDDEN" });
        return;
      }
      const origin = req.headers.origin;
      if (
        origin !== undefined &&
        !this.allowedOrigins.has(origin) &&
        !isLoopbackOrigin(origin)
      ) {
        sendJson(res, 403, { error: "FORBIDDEN" });
        return;
      }
      const token = extractHttpToken(req);
      if (!token || !this.verifyToken(token)) {
        sendJson(res, 401, { error: "UNAUTHORIZED" });
        return;
      }
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "METHOD_NOT_ALLOWED" });
        return;
      }

      if (pathname === "/api/status") {
        sendJson(res, 200, this.buildStatusPayload());
        return;
      }
      if (pathname === "/api/sessions") {
        const sessions = (await this.deps.sessionsLister?.()) ?? [];
        sendJson(res, 200, { sessions });
        return;
      }
      if (pathname === "/api/skills") {
        const skills = (await this.deps.skillsProvider?.()) ?? [];
        sendJson(res, 200, { skills });
        return;
      }
      if (pathname === "/api/memory") {
        const memory = (await this.deps.memoryReader?.()) ?? {
          memoryMd: "",
          soulMd: "",
          userMd: "",
          pending: [],
        };
        sendJson(res, 200, memory);
        return;
      }
      if (pathname === "/api/plan") {
        const sidParam = parsedUrl.searchParams.get("sessionId") ?? "s_default";
        const parsedSid = SessionIdSchema.safeParse(sidParam);
        if (!parsedSid.success) {
          sendJson(res, 400, { error: "INVALID_SESSION_ID" });
          return;
        }
        const plan = (await this.deps.planProvider?.(parsedSid.data)) ?? null;
        sendJson(res, 200, { sessionId: parsedSid.data, plan });
        return;
      }
      if (pathname === "/api/cron") {
        const jobs = (await this.deps.cronProvider?.()) ?? [];
        sendJson(res, 200, { jobs });
        return;
      }

      sendJson(res, 404, { error: "NOT_FOUND" });
      return;
    }

    if (req.method === "GET" && this.staticUiDir && isLoopbackHost(this.host)) {
      if (!isLoopbackAddress(req.socket.remoteAddress) || !isValidHostHeader(req.headers.host)) {
        res.writeHead(403, UI_SECURITY_HEADERS);
        res.end("Forbidden");
        return;
      }

      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(rawUrl.split("?")[0] ?? "/");
      } catch {
        res.writeHead(400, UI_SECURITY_HEADERS);
        res.end("Bad Request");
        return;
      }

      if (decodedPath.includes("\0") || decodedPath.includes("\\") || decodedPath.includes("..")) {
        res.writeHead(403, UI_SECURITY_HEADERS);
        res.end("Forbidden");
        return;
      }

      const relPath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
      const resolved = path.resolve(this.staticUiDir, relPath);
      if (resolved !== this.staticUiDir && !resolved.startsWith(this.staticUiDir + path.sep)) {
        res.writeHead(403, UI_SECURITY_HEADERS);
        res.end("Forbidden");
        return;
      }

      const ext = path.extname(resolved).toLowerCase();
      const contentType = STATIC_MIME_TYPES[ext];
      if (!contentType) {
        res.writeHead(404, UI_SECURITY_HEADERS);
        res.end("Not Found");
        return;
      }

      try {
        const [realUiRoot, realTarget] = await Promise.all([
          fs.realpath(this.staticUiDir),
          fs.realpath(resolved),
        ]);
        if (realTarget !== realUiRoot && !realTarget.startsWith(realUiRoot + path.sep)) {
          res.writeHead(403, UI_SECURITY_HEADERS);
          res.end("Forbidden");
          return;
        }
        const data = await fs.readFile(realTarget);
        res.writeHead(200, {
          ...UI_SECURITY_HEADERS,
          "Content-Type": contentType,
        });
        res.end(data);
      } catch {
        res.writeHead(404, UI_SECURITY_HEADERS);
        res.end("Not Found");
      }
      return;
    }

    res.writeHead(404);
    res.end();
  }

  async start(): Promise<{ host: string; port: number }> {
    this.server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: "INTERNAL_ERROR" });
        } else {
          res.end();
        }
      });
    });

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxPayloadBytes,
    });

    this.server.on("upgrade", (req, socket, head) => {
      if (
        isLoopbackHost(this.host) &&
        (!isLoopbackAddress(req.socket.remoteAddress) || !isValidHostHeader(req.headers.host))
      ) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      const origin = req.headers.origin;
      if (origin === undefined && this.requireOrigin) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      const allowLoopbackUi =
        this.staticUiDir !== undefined && isLoopbackHost(this.host) && origin !== undefined && isLoopbackOrigin(origin);
      if (origin !== undefined && !this.allowedOrigins.has(origin) && !allowLoopbackUi) {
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
            const toolName = this.deps.confirmation?.getToolName(frame.confirmationId);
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

            const targetSessionId = ownerSessionId ?? frame.sessionId;
            if (frame.approved && frame.scope === "session" && toolName && targetSessionId) {
              this.deps.onSessionGrant?.(targetSessionId, toolName);
            }

            this.deps.onLog?.({
              type: "confirmation_resolved",
              confirmationId: frame.confirmationId,
              approved: frame.approved,
            });
            this.deps.confirmation?.resolve(
              frame.confirmationId,
              frame.approved,
              targetSessionId
            );
            return;
          }

          if (frame.type === "status") {
            this.sendFrame(ws, {
              type: "status_result",
              ...(frame.requestId ? { requestId: frame.requestId } : {}),
              status: this.buildStatusPayload(),
            });
            return;
          }

          if (frame.type === "sessions_list") {
            const sessions = (await this.deps.sessionsLister?.()) ?? [];
            this.sendFrame(ws, {
              type: "sessions_result",
              ...(frame.requestId ? { requestId: frame.requestId } : {}),
              sessions,
            });
            return;
          }

          if (frame.type === "skills_list") {
            const skills = (await this.deps.skillsProvider?.()) ?? [];
            this.sendFrame(ws, {
              type: "skills_result",
              ...(frame.requestId ? { requestId: frame.requestId } : {}),
              skills,
            });
            return;
          }

          if (frame.type === "compact") {
            if (this.isSessionClaimedByOthers(frame.sessionId, ws)) {
              this.sendFrame(ws, {
                type: "error",
                code: "FORBIDDEN",
                message: "Not subscribed to target session.",
                sessionId: frame.sessionId,
              });
              return;
            }
            const result = this.deps.compactor
              ? await this.deps.compactor(frame.sessionId)
              : { compacted: false, messageCount: 0 };
            this.sendFrame(ws, {
              type: "compact_result",
              ...(frame.requestId ? { requestId: frame.requestId } : {}),
              sessionId: frame.sessionId,
              compacted: result.compacted,
              messageCount: result.messageCount,
              ...(result.summary !== undefined ? { summary: result.summary } : {}),
            });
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