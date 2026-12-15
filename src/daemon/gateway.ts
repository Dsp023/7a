import http from "node:http";
import crypto from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { AppError } from "../errors/app-error.js";
import { AgentLoop } from "../agent/agent-loop.js";
import { KillSwitch } from "../security/kill-switch.js";
import { ConfirmationService } from "../security/confirmation.js";
import { parseClientFrame, ServerFrame } from "./protocol.js";

export interface GatewayOptions {
  port: number;          
  host?: string;          
  authToken: string;
  allowedOrigins?: Set<string>;
  authTimeoutMs?: number; 
}
export interface GatewayDependencies {
  agent: AgentLoop;
  killSwitch?: KillSwitch;
  confirmation?: ConfirmationService;
  onStop?: (sessionId?: string) => void;
}
export class GatewayServer {
  private readonly host: string;
  private readonly authTimeoutMs: number;
  private readonly allowedOrigins: Set<string>;
  private readonly sessionSockets = new Map<string, Set<WebSocket>>();
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  constructor(
      private readonly options: GatewayOptions,
      private readonly deps: GatewayDependencies
    ) {
      this.host = options.host ?? "127.0.0.1";
      this.authTimeoutMs = options.authTimeoutMs ?? 5_000;
      this.allowedOrigins = options.allowedOrigins ?? new Set();

      this.deps.confirmation?.setEmitter((prompt) => {
        const sockets = this.sessionSockets.get(prompt.sessionId);
        if (!sockets) return;
        const frame: ServerFrame = {
          type: "confirmation_request",
          confirmationId: prompt.confirmationId,
          sessionId: prompt.sessionId,
          tool: prompt.tool,
          args: prompt.args,
          expiresAt: prompt.expiresAt,
        };
        for (const client of sockets) {
          this.sendFrame(client, frame);
        }
      });
    }
    private verifyToken(candidate: string): boolean {
        const expectedBuf = Buffer.from(this.options.authToken.trim(), "utf-8");
        const candidateBuf = Buffer.from(candidate.trim(), "utf-8");
        if (expectedBuf.length !== candidateBuf.length) return false;
        return crypto.timingSafeEqual(expectedBuf, candidateBuf);
      }
      private sendFrame(ws: WebSocket, frame: ServerFrame): void {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(frame));
        }
      }
    async start(): Promise<{ host: string; port: number }> {
        this.server = http.createServer((req, res) => {
          if (req.method === "GET" && req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "ok" }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
    this.wss = new WebSocketServer({ noServer: true });
        this.server.on("upgrade", (req, socket, head) => {
          const origin = req.headers.origin;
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

      const authTimer = setTimeout(() => {
        if (!authenticated) {
          this.sendFrame(ws, { type: "auth_error", message: "Authentication timeout." });
          ws.close(4001, "AUTH_TIMEOUT");
        }
      }, this.authTimeoutMs);

      ws.on("close", () => {
        clearTimeout(authTimer);
        for (const [sid, clients] of this.sessionSockets.entries()) {
          clients.delete(ws);
          if (clients.size === 0) this.sessionSockets.delete(sid);
        }
      });

      ws.on("message", async (rawData) => {
        try {
          const frame = parseClientFrame(rawData.toString("utf-8"));

          // Must authenticate first!
          if (!authenticated) {
            if (frame.type !== "auth" || !this.verifyToken(frame.token)) {
              this.sendFrame(ws, { type: "auth_error", message: "Invalid or missing auth token." });
              ws.close(4003, "UNAUTHORIZED");
              return;
            }
            authenticated = true;
            clearTimeout(authTimer);
            this.sendFrame(ws, { type: "auth_ok" });
            return;
          }

          // Authenticated message routing (stop & confirm bypass LaneQueue):
          if (frame.type === "stop") {
            this.deps.killSwitch?.trigger(frame.sessionId);
            this.deps.onStop?.(frame.sessionId);
            return;
          }

          if (frame.type === "confirm") {
            this.deps.confirmation?.resolve(frame.confirmationId, frame.approved);
            return;
          }

          if (frame.type === "message") {
            let clients = this.sessionSockets.get(frame.sessionId);
            if (!clients) {
              clients = new Set();
              this.sessionSockets.set(frame.sessionId, clients);
            }
            clients.add(ws);

            const result = await this.deps.agent.runTurn(frame.sessionId, frame.text);
            if (result.success) {
              this.sendFrame(ws, {
                type: "assistant_final",
                sessionId: frame.sessionId,
                runId: result.runId,
                text: result.message ?? "",
              });
            } else {
              this.sendFrame(ws, {
                type: "error",
                code: result.error ?? "AGENT_FAILED",
                message: "Agent could not complete the request.",
              });
            }
          }
        } catch (err: unknown) {
          const code = err instanceof AppError ? err.code : "INTERNAL_ERROR";
          const message = err instanceof AppError ? err.message : "Unexpected gateway error.";
          this.sendFrame(ws, { type: "error", code, message });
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
    this.deps.confirmation?.cancelAll();
    this.sessionSockets.clear();
    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }
}