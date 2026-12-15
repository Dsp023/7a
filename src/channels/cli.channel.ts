// src/channels/cli.channel.ts
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import WebSocket from "ws";
import { ChannelAdapter } from "./channel.interface.js";
import { ServerFrame } from "../daemon/protocol.js";

export interface CliChannelOptions {
  wsUrl: string;
  authToken: string;
  sessionId?: string;
}

export class CliChannel implements ChannelAdapter {
  public readonly channel = "cli" as const;
  private ws: WebSocket | null = null;
  private rl: readline.Interface | null = null;
  private readonly sessionId: string;
  private pendingConfirmationId: string | null = null;

  constructor(private readonly options: CliChannelOptions) {
    this.sessionId = options.sessionId ?? "s_default";
  }

  private async connectAndAuth(): Promise<WebSocket> {
    const ws = new WebSocket(this.options.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "auth", token: this.options.authToken }));
      });
      ws.once("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf-8")) as ServerFrame;
        if (frame.type === "auth_ok") resolve();
        else reject(new Error(`Authentication failed: ${JSON.stringify(frame)}`));
      });
      ws.once("error", reject);
    });
    return ws;
  }

  /**
   * Runs a single one-shot query: `7a chat -q "What time is it?"`
   */
  async runOneShot(text: string): Promise<string> {
    this.ws = await this.connectAndAuth();

    try {
      return await new Promise<string>((resolve, reject) => {
        this.ws!.on("message", (raw) => {
          const frame = JSON.parse(raw.toString("utf-8")) as ServerFrame;
          if (frame.type === "assistant_final") {
            resolve(frame.text);
          } else if (frame.type === "error") {
            reject(new Error(`[${frame.code}] ${frame.message}`));
          }
        });

        this.ws!.send(
          JSON.stringify({
            type: "message",
            sessionId: this.sessionId,
            text,
          })
        );
      });
    } finally {
      await this.stop();
    }
  }

  async start(): Promise<void> {
    this.ws = await this.connectAndAuth();

    console.log(`\n✅ Connected to 7A Gateway (session: ${this.sessionId})`);
    console.log("Commands: '/help', '/status', '/stop', '/exit'\n");

    this.rl = readline.createInterface({ input, output });

    this.ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString("utf-8")) as ServerFrame;
      if (frame.type === "assistant_final") {
        console.log(`\n7A > ${frame.text}\n`);
      } else if (frame.type === "confirmation_request") {
        this.pendingConfirmationId = frame.confirmationId;
        console.log(
          `\n⚠️ [Confirmation Required — Tool: ${frame.tool}]\nArgs: ${JSON.stringify(frame.args)}\nExpires: ${frame.expiresAt}\nType 'yes' to approve or 'no' to cancel, then press Enter:\n`
        );
      } else if (frame.type === "error") {
        console.error(`\n[7A Error: ${frame.code}] ${frame.message}\n`);
      }
    });

    while (true) {
      const line = (await this.rl.question("You > ")).trim();
      if (!line) continue;

      if (this.pendingConfirmationId) {
        const confirmationId = this.pendingConfirmationId;
        this.pendingConfirmationId = null;
        const approved = line.toLowerCase() === "yes" || line.toLowerCase() === "y";
        this.ws.send(JSON.stringify({ type: "confirm", confirmationId, approved }));
        continue;
      }

      if (line === "/exit" || line === "/quit") break;

      if (line === "/help") {
        console.log(
          "\nSlash Commands:\n  /help    Show commands\n  /status  Show active session\n  /stop    Trigger immediate kill switch\n  /exit    Disconnect CLI\n"
        );
        continue;
      }

      if (line === "/status") {
        console.log(`\nSession: ${this.sessionId} | Gateway: ${this.options.wsUrl}\n`);
        continue;
      }

      if (line === "/stop") {
        this.ws.send(JSON.stringify({ type: "stop", sessionId: this.sessionId }));
        continue;
      }

      this.ws.send(
        JSON.stringify({
          type: "message",
          sessionId: this.sessionId,
          text: line,
        })
      );
    }

    await this.stop();
  }

  async stop(): Promise<void> {
    this.rl?.close();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
  }
}
