import WebSocket from "ws";
import { ChannelAdapter } from "./channel.interface.js";
import { ServerFrame } from "../daemon/protocol.js";
import { AuditLogService } from "../workspace/audit-log.js";
import { redactSecrets } from "../security/redact.js";

export interface TelegramUser {
  id: number;
  username?: string;
  first_name?: string;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number; type: string };
  text?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramChannelOptions {
  botToken: string;
  wsUrl: string;
  authToken: string;
  allowedUserIds: number[];
  pollTimeoutSec?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  pingIntervalMs?: number;
  authTimeoutMs?: number;
  fetchFn?: typeof fetch;
  onLog?: (message: string) => void;
  auditlog?: AuditLogService;
}

export function sanitizeBotToken(text: string, botToken: string): string {
  let cleaned = text;
  if (botToken) {
    cleaned = cleaned.split(`/bot${botToken}`).join("/bot[REDACTED]");
    cleaned = cleaned.split(botToken).join("[REDACTED]");
  }
  return String(redactSecrets(cleaned));
}

export function chunkTelegramText(text: string, maxLen = 4000): string[] {
  const trimmed = text.trim();
  if (!trimmed) return ["(empty response)"];
  if (trimmed.length <= maxLen) return [trimmed];

  const chunks: string[] = [];
  let cursor = trimmed;

  while (cursor.length > maxLen) {
    let splitAt = cursor.lastIndexOf("\n", maxLen);
    if (splitAt < maxLen * 0.4) {
      splitAt = cursor.lastIndexOf(" ", maxLen);
    }
    if (splitAt < maxLen * 0.4) {
      splitAt = maxLen;
    }
    chunks.push(cursor.slice(0, splitAt).trimEnd());
    cursor = cursor.slice(splitAt).trimStart();
  }

  if (cursor.length > 0) {
    chunks.push(cursor);
  }
  return chunks;
}

const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_PING_INTERVAL_MS = 30_000;
const DEFAULT_AUTH_TIMEOUT_MS = 5_000;

/**
 * Long-polling Telegram Bot Channel connecting to the 7A local WebSocket gateway.
 * Strictly enforces numeric Telegram user ID allowlists, binds confirmations to their
 * originating chat/session, sanitizes bot tokens from errors, correlates requests by ID,
 * and automatically reconnects to the gateway on unexpected disconnects.
 */
export class TelegramChannel implements ChannelAdapter {
  public readonly channel = "telegram" as const;
  private readonly fetchFn: typeof fetch;
  private readonly allowedUsers: Set<number>;
  private readonly pollTimeoutSec: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly pingIntervalMs: number;
  private readonly authTimeoutMs: number;

  private readonly chatToSession = new Map<number, string>();
  private readonly sessionToChat = new Map<string, number>();
  private readonly pendingToolsRequests = new Map<string, number>();
  private readonly pendingMemoryRequests = new Map<string, number>();
  private readonly confirmationBindings = new Map<string, { chatId: number; sessionId: string }>();

  private requestSeq = 0;
  private ws: WebSocket | null = null;
  private running = false;
  private stopping = false;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private offset = 0;
  private pollAbort: AbortController | null = null;
  private pollLoopPromise: Promise<void> | null = null;
  private botUsername = "";

  constructor(private readonly options: TelegramChannelOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.allowedUsers = new Set(options.allowedUserIds);
    this.pollTimeoutSec = options.pollTimeoutSec ?? 25;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  }

  get username(): string {
    return this.botUsername;
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  private sanitize(text: string): string {
    return sanitizeBotToken(text, this.options.botToken);
  }

  private sessionForChat(chatId: number): string {
    let sid = this.chatToSession.get(chatId);
    if (!sid) {
      sid = `tg_${chatId}`;
      this.chatToSession.set(chatId, sid);
      this.sessionToChat.set(sid, chatId);
    }
    return sid;
  }

  private sendGatewayFrame(frame: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.options.onLog?.("Telegram gateway socket not open; frame dropped.");
      return false;
    }
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  private async callTelegramApi<T = unknown>(
    method: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    const url = `https://api.telegram.org/bot${this.options.botToken}/${method}`;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
        signal: signal ?? AbortSignal.timeout((this.pollTimeoutSec + 10) * 1000),
      });
    } catch (err: unknown) {
      if (err instanceof Error && err.name === "AbortError") {
        throw err;
      }
      const raw = err instanceof Error ? err.message : String(err);
      throw new Error(`Telegram API ${method} network error: ${this.sanitize(raw)}`);
    }

    if (!res.ok) {
      throw new Error(`Telegram API ${method} failed with HTTP ${res.status}`);
    }

    const json = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!json.ok) {
      throw new Error(
        `Telegram API ${method} rejected: ${this.sanitize(json.description ?? "unknown error")}`
      );
    }
    return json.result as T;
  }

  private async sendMessage(
    chatId: number,
    text: string,
    extra?: Record<string, unknown>
  ): Promise<void> {
    const chunks = chunkTelegramText(text);
    for (let i = 0; i < chunks.length; i++) {
      const payload: Record<string, unknown> = {
        chat_id: chatId,
        text: chunks[i]!,
        ...(i === chunks.length - 1 ? extra : {}),
      };
      await this.callTelegramApi("sendMessage", payload);
    }
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.running || this.stopping || this.reconnectTimer) {
      return;
    }
    const exp = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * Math.pow(2, this.reconnectAttempts)
    );
    const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(exp * 0.25)));
    const delayMs = Math.min(this.reconnectMaxMs, exp + jitter);
    this.reconnectAttempts += 1;

    this.options.onLog?.(`Telegram gateway disconnected; reconnecting in ${delayMs}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.running || this.stopping) return;
      void this.connectGateway()
        .then((nextWs) => {
          if (!this.running || this.stopping) {
            nextWs.close();
            return;
          }
          this.ws = nextWs;
          this.reconnectAttempts = 0;
          this.options.onLog?.("Telegram gateway reconnected.");
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.options.onLog?.(`Telegram gateway reconnect failed: ${this.sanitize(msg)}`);
          this.scheduleReconnect();
        });
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private async connectGateway(): Promise<WebSocket> {
    const ws = new WebSocket(this.options.wsUrl);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(authTimer);
        ws.removeListener("open", onOpen);
        ws.removeListener("message", onAuthMessage);
        ws.removeListener("error", onError);
        ws.removeListener("close", onEarlyClose);
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      const authTimer = setTimeout(() => {
        ws.terminate();
        done(new Error("Telegram gateway auth timeout."));
      }, this.authTimeoutMs);
      authTimer.unref();

      const onOpen = (): void => {
        ws.send(JSON.stringify({ type: "auth", token: this.options.authToken }));
      };

      const onAuthMessage = (raw: WebSocket.RawData): void => {
        try {
          const frame = JSON.parse(raw.toString("utf-8")) as ServerFrame;
          if (frame.type === "auth_ok") {
            done();
          } else {
            done(new Error(`Telegram gateway auth failed: ${frame.type}`));
          }
        } catch {
          done(new Error("Telegram gateway sent invalid auth response."));
        }
      };

      const onError = (err: Error): void => {
        done(new Error(this.sanitize(err.message)));
      };

      const onEarlyClose = (): void => {
        done(new Error("Telegram gateway closed before auth completed."));
      };

      ws.once("open", onOpen);
      ws.once("message", onAuthMessage);
      ws.once("error", onError);
      ws.once("close", onEarlyClose);
    });

    ws.on("message", (raw) => {
      let parsed: ServerFrame;
      try {
        parsed = JSON.parse(raw.toString("utf-8")) as ServerFrame;
      } catch {
        this.options.onLog?.("Telegram received invalid JSON frame from gateway.");
        return;
      }
      void this.handleServerFrame(parsed).catch((err: unknown) => {
        this.options.onLog?.(
          `Telegram send error: ${this.sanitize(err instanceof Error ? err.message : String(err))}`
        );
      });
    });

    ws.on("error", (err) => {
      this.options.onLog?.(`Telegram gateway socket error: ${this.sanitize(err.message)}`);
    });

    ws.on("close", () => {
      if (this.ws === ws) {
        this.ws = null;
      }
      this.clearPingTimer();
      this.scheduleReconnect();
    });

    this.clearPingTimer();
    this.pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }, this.pingIntervalMs);
    this.pingTimer.unref();

    return ws;
  }

  private async handleServerFrame(frame: ServerFrame): Promise<void> {
    if (frame.type === "tool_event") {
      const chatId = this.sessionToChat.get(frame.sessionId);
      if (chatId && frame.status === "started") {
        await this.callTelegramApi("sendChatAction", { chat_id: chatId, action: "typing" }).catch(
          () => undefined
        );
      }
      return;
    }

    if (frame.type === "confirmation_request") {
      const chatId = this.sessionToChat.get(frame.sessionId);
      if (!chatId) return;
      this.confirmationBindings.set(frame.confirmationId, {
        chatId,
        sessionId: frame.sessionId,
      });
      const safeArgs = JSON.stringify(redactSecrets(frame.args)).slice(0, 600);
      await this.sendMessage(
        chatId,
        `⚠️ Confirmation Required\nTool: ${frame.tool}\nArgs: ${safeArgs}\nExpires: ${frame.expiresAt}`,
        {
          reply_markup: {
            inline_keyboard: [
              [
                { text: "✅ Approve", callback_data: `confirm:yes:${frame.confirmationId}` },
                { text: "❌ Deny", callback_data: `confirm:no:${frame.confirmationId}` },
              ],
            ],
          },
        }
      );
      return;
    }

    if (frame.type === "assistant_final") {
      const chatId = this.sessionToChat.get(frame.sessionId);
      if (!chatId) return;
      await this.sendMessage(chatId, frame.text);
      return;
    }

    if (frame.type === "tools_result") {
      if (!frame.requestId) return;
      const chatId = this.pendingToolsRequests.get(frame.requestId);
      this.pendingToolsRequests.delete(frame.requestId);
      if (!chatId) return;
      const lines = frame.tools.map((t) => `• ${t.name} [${t.permission}] — ${t.description}`);
      await this.sendMessage(
        chatId,
        `Available 7A Tools (${frame.tools.length}):\n\n${lines.join("\n")}`
      );
      return;
    }

    if (frame.type === "pending_result") {
      if (!frame.requestId) return;
      const chatId = this.pendingMemoryRequests.get(frame.requestId);
      this.pendingMemoryRequests.delete(frame.requestId);
      if (!chatId) return;

      if (frame.action === "list") {
        const facts = frame.facts ?? [];
        if (facts.length === 0) {
          await this.sendMessage(chatId, "No pending memory facts awaiting review.");
          return;
        }
        const lines = facts.map(
          (f) => `• ${f.id} [${f.category}, imp=${f.importance}] ${f.text}`
        );
        await this.sendMessage(
          chatId,
          `Pending Memory Facts (${facts.length}):\n\n${lines.join("\n")}\n\nUse /pending approve <id> or /pending reject <id>`
        );
        return;
      }

      if (frame.action === "approve") {
        await this.sendMessage(
          chatId,
          frame.ok
            ? `✅ Pending fact '${frame.factId ?? ""}' approved.`
            : `⚠️ Pending fact '${frame.factId ?? ""}' not found.`
        );
        return;
      }

      await this.sendMessage(
        chatId,
        frame.ok
          ? `🗑️ Pending fact '${frame.factId ?? ""}' rejected.`
          : `⚠️ Pending fact '${frame.factId ?? ""}' not found.`
      );
      return;
    }

    if (frame.type === "error") {
      const chatId = frame.sessionId ? this.sessionToChat.get(frame.sessionId) : undefined;
      if (chatId === undefined) {
        this.options.onLog?.(
          `Telegram unmapped error [${frame.code}]: ${this.sanitize(frame.message)}`
        );
        return;
      }
      await this.sendMessage(chatId, `❌ [${frame.code}] ${frame.message}`);
    }
  }

  /**
   * Processes a single Telegram Update (exposed publicly for deterministic unit testing).
   */
  async processUpdate(update: TelegramUpdate): Promise<void> {
    if (update.callback_query) {
      const cq = update.callback_query;
      const userId = cq.from.id;

      if (!this.allowedUsers.has(userId)) {
        await this.options.auditlog?.append({
          event: "telegram_unauthorized",
          metadata: { userId, kind: "callback_query" },
        });
        await this.callTelegramApi("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "⛔ Unauthorized user.",
          show_alert: true,
        }).catch(() => undefined);
        return;
      }

      const data = cq.data ?? "";
      if (data.startsWith("confirm:yes:") || data.startsWith("confirm:no:")) {
        const approved = data.startsWith("confirm:yes:");
        const confirmationId = data.slice(approved ? "confirm:yes:".length : "confirm:no:".length);

        const binding = this.confirmationBindings.get(confirmationId);
        if (!binding || !cq.message || cq.message.chat.id !== binding.chatId) {
          this.options.onLog?.(
            `Blocked mismatched or unknown confirmation callback from user ${userId}`
          );
          await this.callTelegramApi("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "⛔ Confirmation expired or belongs to another chat.",
            show_alert: true,
          }).catch(() => undefined);
          return;
        }

        this.confirmationBindings.delete(confirmationId);
        this.sendGatewayFrame({
          type: "confirm",
          confirmationId,
          approved,
          sessionId: binding.sessionId,
        });
        this.options.onLog?.(
          `Telegram user ${userId} ${approved ? "approved" : "denied"} confirmation`
        );

        await this.callTelegramApi("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: approved ? "✅ Approved" : "❌ Denied",
        }).catch(() => undefined);

        await this.callTelegramApi("editMessageReplyMarkup", {
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          reply_markup: { inline_keyboard: [] },
        }).catch(() => undefined);
        await this.sendMessage(
          cq.message.chat.id,
          approved ? "✅ Action approved — running now..." : "❌ Action denied."
        );
      }
      return;
    }

    const msg = update.message;
    if (!msg || !msg.text || !msg.from) return;

    const userId = msg.from.id;
    const chatId = msg.chat.id;
    const text = msg.text.trim();
    if (!text) return;

    if (!this.allowedUsers.has(userId)) {
      await this.options.auditlog?.append({
        event: "telegram_unauthorized",
        sessionId: `tg_${chatId}`,
        metadata: { userId, username: msg.from.username ?? "" },
      });
      this.options.onLog?.(`Blocked unauthorized Telegram user ID ${userId}`);
      await this.sendMessage(
        chatId,
        `⛔ Unauthorized.\nYour Telegram User ID is: ${userId}\n\nTo allow this phone on your host PC, run:\n7a telegram allow ${userId}`
      );
      return;
    }

    const sessionId = this.sessionForChat(chatId);

    if (text === "/start" || text === "/help") {
      await this.sendMessage(
        chatId,
        [
          "🤖 7A Remote Terminal (Phone Control)",
          "",
          "Send any task directly (web search, Desktop files, system RAM, shell commands, cron reminders).",
          "",
          "Commands:",
          "/status   — Active session & connection status",
          "/tools    — List all registered 7A tools",
          "/pending  — Review, approve, or reject pending memory facts",
          "/new      — Start a fresh conversation session",
          "/stop     — Abort current running turn (KillSwitch)",
        ].join("\n")
      );
      return;
    }

    if (text === "/status") {
      await this.sendMessage(
        chatId,
        `● Connected to 7A Gateway\nSession: ${sessionId}\nUser ID: ${userId}`
      );
      return;
    }

    if (text === "/new") {
      const nextSession = `tg_${chatId}_${Date.now()}`;
      this.chatToSession.set(chatId, nextSession);
      this.sessionToChat.set(nextSession, chatId);
      await this.sendMessage(chatId, `🆕 Started new session: ${nextSession}`);
      return;
    }

    if (text === "/tools") {
      const requestId = `tg_tools_${++this.requestSeq}`;
      this.pendingToolsRequests.set(requestId, chatId);
      this.sendGatewayFrame({ type: "tools_list", requestId });
      return;
    }

    if (text === "/pending" || text.startsWith("/pending ")) {
      const parts = text.split(/\s+/);
      const sub = parts[1];
      const factId = parts[2];

      if (!sub || sub === "list") {
        const requestId = `tg_pending_${++this.requestSeq}`;
        this.pendingMemoryRequests.set(requestId, chatId);
        this.sendGatewayFrame({ type: "pending_list", requestId });
        return;
      }

      if ((sub === "approve" || sub === "reject") && factId) {
        const requestId = `tg_pending_${++this.requestSeq}`;
        this.pendingMemoryRequests.set(requestId, chatId);
        this.sendGatewayFrame({
          type: sub === "approve" ? "pending_approve" : "pending_reject",
          id: factId,
          requestId,
        });
        return;
      }

      await this.sendMessage(
        chatId,
        "Usage: /pending | /pending approve <id> | /pending reject <id>"
      );
      return;
    }

    if (text === "/stop") {
      this.sendGatewayFrame({ type: "stop", sessionId });
      await this.sendMessage(chatId, "■ KillSwitch triggered for current turn.");
      return;
    }

    await this.callTelegramApi("sendChatAction", { chat_id: chatId, action: "typing" }).catch(
      () => undefined
    );
    this.options.onLog?.(`Telegram message from ${userId} (length=${text.length})`);
    this.sendGatewayFrame({ type: "message", sessionId, text });
  }

  async start(): Promise<void> {
    this.stopping = false;
    this.reconnectAttempts = 0;
    const socket = await this.connectGateway();
    this.ws = socket;

    try {
      const me = await this.callTelegramApi<{ id: number; username?: string }>("getMe");
      this.botUsername = me.username ?? "7a_bot";

      await this.callTelegramApi("setMyCommands", {
        commands: [
          { command: "help", description: "Show 7A remote commands" },
          { command: "status", description: "Check gateway & session status" },
          { command: "tools", description: "List active 7A tools" },
          { command: "pending", description: "Review pending memory facts" },
          { command: "new", description: "Start a fresh conversation" },
          { command: "stop", description: "Abort active turn (KillSwitch)" },
        ],
      }).catch(() => undefined);
    } catch (err: unknown) {
      this.clearPingTimer();
      this.clearReconnectTimer();
      if (this.ws) {
        this.ws.close();
        this.ws = null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(this.sanitize(msg));
    }

    this.running = true;
    this.options.onLog?.(
      `Telegram @${this.botUsername} connected (${this.allowedUsers.size} allowed user${this.allowedUsers.size === 1 ? "" : "s"})`
    );

    this.pollLoopPromise = this.runPollingLoop();
  }

  private async runPollingLoop(): Promise<void> {
    while (this.running) {
      this.pollAbort = new AbortController();
      try {
        const updates = await this.callTelegramApi<TelegramUpdate[]>(
          "getUpdates",
          {
            offset: this.offset,
            timeout: this.pollTimeoutSec,
            allowed_updates: ["message", "callback_query"],
          },
          this.pollAbort.signal
        );

        for (const upd of updates) {
          this.offset = Math.max(this.offset, upd.update_id + 1);
          await this.processUpdate(upd);
        }
      } catch (err: unknown) {
        if (!this.running || (err instanceof Error && err.name === "AbortError")) {
          break;
        }
        const rawErr = err instanceof Error ? err.message : String(err);
        this.options.onLog?.(`Telegram poll warning: ${this.sanitize(rawErr)}`);
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.running = false;
    this.clearReconnectTimer();
    this.clearPingTimer();
    this.pollAbort?.abort();
    if (this.pollLoopPromise) {
      await this.pollLoopPromise.catch(() => undefined);
      this.pollLoopPromise = null;
    }
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close();
      }
      this.ws = null;
    }
  }
}
