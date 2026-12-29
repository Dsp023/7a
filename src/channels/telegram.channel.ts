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
  fetchFn?: typeof fetch;
  onLog?: (message: string) => void;
  auditlog?: AuditLogService;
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

/**
 * Long-polling Telegram Bot Channel connecting to the 7A local WebSocket gateway.
 * Strictly enforces numeric Telegram user ID allowlists and supports interactive
 * inline keyboard Approve/Deny buttons for MEDIUM/HIGH tool confirmations from your phone.
 */
export class TelegramChannel implements ChannelAdapter {
  public readonly channel = "telegram" as const;
  private readonly fetchFn: typeof fetch;
  private readonly allowedUsers: Set<number>;
  private readonly pollTimeoutSec: number;
  private readonly chatToSession = new Map<number, string>();
  private readonly sessionToChat = new Map<string, number>();
  private readonly toolsRequestChats: number[] = [];
  private lastActiveChatId: number | null = null;

  private ws: WebSocket | null = null;
  private running = false;
  private offset = 0;
  private pollAbort: AbortController | null = null;
  private pollLoopPromise: Promise<void> | null = null;
  private botUsername = "";

  constructor(private readonly options: TelegramChannelOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.allowedUsers = new Set(options.allowedUserIds);
    this.pollTimeoutSec = options.pollTimeoutSec ?? 25;
  }

  get username(): string {
    return this.botUsername;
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

  private async callTelegramApi<T = unknown>(
    method: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    const url = `https://api.telegram.org/bot${this.options.botToken}/${method}`;
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal: signal ?? AbortSignal.timeout((this.pollTimeoutSec + 10) * 1000),
    });

    if (!res.ok) {
      throw new Error(`Telegram API ${method} failed with HTTP ${res.status}`);
    }

    const json = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!json.ok) {
      throw new Error(`Telegram API ${method} rejected: ${json.description ?? "unknown error"}`);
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

  private async connectGateway(): Promise<WebSocket> {
    const ws = new WebSocket(this.options.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "auth", token: this.options.authToken }));
      });
      ws.once("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf-8")) as ServerFrame;
        if (frame.type === "auth_ok") resolve();
        else reject(new Error(`Telegram gateway auth failed: ${JSON.stringify(frame)}`));
      });
      ws.once("error", reject);
    });

    ws.on("message", (raw) => {
      void this.handleServerFrame(JSON.parse(raw.toString("utf-8")) as ServerFrame).catch((err) => {
        this.options.onLog?.(
          `Telegram send error: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    });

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
      const chatId = this.toolsRequestChats.shift() ?? this.lastActiveChatId;
      if (!chatId) return;
      const lines = frame.tools.map((t) => `• ${t.name} [${t.permission}] — ${t.description}`);
      await this.sendMessage(chatId, `Available 7A Tools (${frame.tools.length}):\n\n${lines.join("\n")}`);
      return;
    }

    if (frame.type === "error") {
      if (this.lastActiveChatId !== null) {
        await this.sendMessage(this.lastActiveChatId, `❌ [${frame.code}] ${frame.message}`);
      }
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

        this.ws?.send(JSON.stringify({ type: "confirm", confirmationId, approved }));
        this.options.onLog?.(
          `Telegram user ${userId} ${approved ? "approved" : "denied"} confirmation`
        );

        await this.callTelegramApi("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: approved ? "✅ Approved" : "❌ Denied",
        }).catch(() => undefined);

        if (cq.message) {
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

    this.lastActiveChatId = chatId;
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
          "/status  — Active session & connection status",
          "/tools   — List all registered 7A tools",
          "/new     — Start a fresh conversation session",
          "/stop    — Abort current running turn (KillSwitch)",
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
      this.toolsRequestChats.push(chatId);
      this.ws?.send(JSON.stringify({ type: "tools_list" }));
      return;
    }

    if (text === "/stop") {
      this.ws?.send(JSON.stringify({ type: "stop", sessionId }));
      await this.sendMessage(chatId, "■ KillSwitch triggered for current turn.");
      return;
    }

    await this.callTelegramApi("sendChatAction", { chat_id: chatId, action: "typing" }).catch(
      () => undefined
    );
    this.options.onLog?.(`Telegram message from ${userId} (length=${text.length})`);
    this.ws?.send(JSON.stringify({ type: "message", sessionId, text }));
  }

  async start(): Promise<void> {
    this.ws = await this.connectGateway();
    const me = await this.callTelegramApi<{ id: number; username?: string }>("getMe");
    this.botUsername = me.username ?? "7a_bot";

    await this.callTelegramApi("setMyCommands", {
      commands: [
        { command: "help", description: "Show 7A remote commands" },
        { command: "status", description: "Check gateway & session status" },
        { command: "tools", description: "List active 7A tools" },
        { command: "new", description: "Start a fresh conversation" },
        { command: "stop", description: "Abort active turn (KillSwitch)" },
      ],
    }).catch(() => undefined);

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
        const stripped = this.options.botToken
          ? rawErr.split(this.options.botToken).join("[REDACTED]")
          : rawErr;
        this.options.onLog?.(`Telegram poll warning: ${String(redactSecrets(stripped))}`);
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.pollAbort?.abort();
    if (this.pollLoopPromise) {
      await this.pollLoopPromise.catch(() => undefined);
      this.pollLoopPromise = null;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
    this.ws = null;
  }
}
