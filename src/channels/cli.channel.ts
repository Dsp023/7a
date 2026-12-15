// src/channels/cli.channel.ts
import readline from "node:readline";
import { stdin as input, stdout as output } from "node:process";
import WebSocket from "ws";
import { ChannelAdapter } from "./channel.interface.js";
import { ServerFrame } from "../daemon/protocol.js";
import {
  BottomPromptTui,
  formatMarkdownTerminal,
  isInteractiveTty,
  renderBox,
  renderHeroTitle,
  renderReplyBlock,
  Spinner,
  tui,
} from "../cli/tui.js";

export interface CliChannelOptions {
  wsUrl: string;
  authToken: string;
  sessionId?: string;
  model?: string;
}

export class CliChannel implements ChannelAdapter {
  public readonly channel = "cli" as const;
  private ws: WebSocket | null = null;
  private rl: readline.Interface | null = null;
  private dock: BottomPromptTui | null = null;
  private sessionId: string;
  private pendingConfirmationId: string | null = null;
  private waitingForTurn = false;
  private readonly spinner = new Spinner(output);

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

  private buildBannerText(): string {
    const rows = [
      { label: "Status", value: `${tui.badge("CONNECTED", "green")}  ${tui.cyan(this.options.wsUrl)}` },
      { label: "Session", value: tui.amber(this.sessionId) },
      ...(this.options.model
        ? [{ label: "Model", value: tui.violet(tui.bold(this.options.model)) }]
        : []),
    ];
    return [
      "",
      renderHeroTitle("Interactive Terminal · Pinned Input Dock"),
      "",
      renderBox(
        "7A Interactive Chat",
        rows,
        "Commands: /help · /status · /tools · /history · /session <id> · /clear · /stop · /exit",
        "cyan"
      ),
      "",
    ].join("\n");
  }

  private userPromptText(): string {
    return `${tui.badge("YOU", "blue")} ${tui.blue("›")} `;
  }

  private emitFeed(text: string): void {
    if (this.dock) {
      this.dock.printFeed(text);
    } else {
      console.log(text);
    }
  }

  private showFallbackPrompt(): void {
    if (!this.rl) return;
    this.rl.setPrompt(this.userPromptText());
    this.rl.prompt(true);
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
    const usePinnedDock = isInteractiveTty(output) && Boolean(input.isTTY);

    await new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        this.spinner.stop();
        this.dock?.unmount();
        this.dock = null;
        resolve();
      };

      const setBusy = (busy: boolean, label = "Thinking...") => {
        if (this.dock) {
          this.dock.setBusy(busy, label);
        } else if (busy) {
          if (this.spinner.isRunning) this.spinner.update(label);
          else this.spinner.start(label);
        } else {
          this.spinner.stop();
        }
      };

      const handleSubmittedLine = (rawLine: string) => {
        const line = rawLine.trim();

        if (this.pendingConfirmationId) {
          const confirmationId = this.pendingConfirmationId;
          this.pendingConfirmationId = null;
          const approved = line.toLowerCase() === "yes" || line.toLowerCase() === "y";
          this.ws?.send(JSON.stringify({ type: "confirm", confirmationId, approved }));
          this.dock?.setConfirmationMode(false);
          if (!this.dock) this.rl?.setPrompt(this.userPromptText());
          this.emitFeed(
            `  ${approved ? tui.green("✓ Approved") : tui.red("✗ Denied")} ${tui.gray("confirmation")}`
          );
          if (this.waitingForTurn) {
            setBusy(true, approved ? "Executing approved tool..." : "Cancelling action...");
          }
          return;
        }

        if (!line) {
          if (!this.waitingForTurn && !this.dock) this.showFallbackPrompt();
          return;
        }

        if (line === "/exit" || line === "/quit") {
          void this.stop().then(finish);
          return;
        }

        if (line === "/help") {
          this.emitFeed(
            [
              "",
              renderBox(
                "Slash Commands",
                [
                  `${tui.cyan("/help".padEnd(16))} Show this command reference`,
                  `${tui.cyan("/status".padEnd(16))} Show active session and gateway status`,
                  `${tui.cyan("/tools".padEnd(16))} List tools registered on the gateway`,
                  `${tui.cyan("/history".padEnd(16))} Show recent messages in this session`,
                  `${tui.cyan("/session <id>".padEnd(16))} Switch conversation session`,
                  `${tui.cyan("/clear".padEnd(16))} Clear chat feed (or Ctrl+L)`,
                  `${tui.cyan("/stop".padEnd(16))} Abort active agent turn (or Ctrl+C)`,
                  `${tui.cyan("/exit".padEnd(16))} Disconnect from 7A chat`,
                ],
                undefined,
                "blue"
              ),
              "",
            ].join("\n")
          );
          if (!this.waitingForTurn && !this.dock) this.showFallbackPrompt();
          return;
        }

        if (line === "/status") {
          this.emitFeed(
            `\n${tui.bold("Session:")} ${tui.amber(this.sessionId)}  ${tui.gray("│")}  ${tui.bold("Gateway:")} ${tui.cyan(this.options.wsUrl)}  ${tui.gray("│")}  ${tui.bold("State:")} ${this.waitingForTurn ? tui.violet("working") : tui.green("ready")}\n`
          );
          if (!this.waitingForTurn && !this.dock) this.showFallbackPrompt();
          return;
        }

        if (line === "/clear") {
          if (this.dock) {
            this.dock.clearFeed();
            this.dock.printFeed(this.buildBannerText());
          } else {
            output.write("\x1b[2J\x1b[H");
            console.log(this.buildBannerText());
            if (!this.waitingForTurn) this.showFallbackPrompt();
          }
          return;
        }

        if (line.startsWith("/session")) {
          const nextId = line.slice("/session".length).trim();
          if (!nextId) {
            this.emitFeed(tui.amber("\nUsage: /session <sessionId>\n"));
          } else {
            this.sessionId = nextId;
            this.dock?.setStatus({ sessionId: this.sessionId });
            this.emitFeed(tui.green(`\n✓ Switched session to '${this.sessionId}'.\n`));
          }
          if (!this.waitingForTurn && !this.dock) this.showFallbackPrompt();
          return;
        }

        if (line === "/stop") {
          this.ws?.send(JSON.stringify({ type: "stop", sessionId: this.sessionId }));
          if (this.waitingForTurn) {
            setBusy(true, "Stopping turn...");
          } else {
            this.emitFeed(tui.amber("\n■ KillSwitch signal sent.\n"));
            if (!this.dock) this.showFallbackPrompt();
          }
          return;
        }

        if (line === "/tools") {
          setBusy(true, "Loading tools...");
          this.ws?.send(JSON.stringify({ type: "tools_list" }));
          return;
        }

        if (line === "/history") {
          setBusy(true, "Loading session history...");
          this.ws?.send(JSON.stringify({ type: "history", sessionId: this.sessionId, limit: 15 }));
          return;
        }

        if (this.dock) {
          this.dock.printFeed(`\n${tui.badge("YOU", "blue")}  ${line}`);
        }
        this.waitingForTurn = true;
        setBusy(true, "Thinking...");
        this.ws?.send(
          JSON.stringify({
            type: "message",
            sessionId: this.sessionId,
            text: line,
          })
        );
      };

      this.ws!.on("close", () => {
        setBusy(false);
        if (!finished) {
          this.emitFeed(tui.dim("\nDisconnected from 7A Gateway."));
          void this.stop().then(finish);
        }
      });

      this.ws!.on("error", (err) => {
        setBusy(false);
        this.emitFeed(tui.red(`\n[Gateway Error] ${err.message}`));
      });

      this.ws!.on("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf-8")) as ServerFrame;

        if (frame.type === "queued") {
          setBusy(true, `Queued (position ${frame.position})...`);
          return;
        }

        if (frame.type === "tool_event") {
          if (frame.status === "started") {
            setBusy(true, `Running ${frame.tool}...`);
          } else if (frame.status === "completed") {
            if (!this.dock) this.spinner.pause();
            this.emitFeed(`  ${tui.green("✓")} ${tui.peach(frame.tool)} ${tui.gray("done")}`);
            if (this.dock) this.dock.setBusy(true, "Synthesizing response...");
            else this.spinner.resume("Synthesizing response...");
          } else {
            if (!this.dock) this.spinner.pause();
            this.emitFeed(`  ${tui.red("✗")} ${tui.red(`${frame.tool} failed`)}`);
            if (this.dock) this.dock.setBusy(true, "Recovering...");
            else this.spinner.resume("Recovering...");
          }
          return;
        }

        if (frame.type === "confirmation_request") {
          this.pendingConfirmationId = frame.confirmationId;
          if (!this.dock) this.spinner.pause();
          this.emitFeed(
            [
              "",
              renderBox(
                "Confirmation Required",
                [
                  {
                    label: "Tool",
                    value: `${tui.badge("CONFIRM", "amber")}  ${tui.violet(tui.bold(frame.tool))}`,
                  },
                  { label: "Args", value: tui.cyan(JSON.stringify(frame.args)) },
                  { label: "Expires", value: tui.dim(frame.expiresAt) },
                ],
                "Type 'yes' (y) to approve or 'no' (n) to cancel",
                "amber"
              ),
              "",
            ].join("\n")
          );
          if (this.dock) {
            this.dock.setConfirmationMode(true);
          } else {
            this.rl?.setPrompt(`${tui.badge("APPROVE?", "amber")} ${tui.amber("[y/N] ›")} `);
            this.rl?.prompt(true);
          }
          return;
        }

        if (frame.type === "assistant_final") {
          this.waitingForTurn = false;
          this.pendingConfirmationId = null;
          this.dock?.setConfirmationMode(false);
          setBusy(false);
          this.emitFeed(
            [
              "",
              renderReplyBlock("7A", formatMarkdownTerminal(frame.text), this.options.model, "green"),
              "",
            ].join("\n")
          );
          if (!this.dock) this.showFallbackPrompt();
          return;
        }

        if (frame.type === "tools_result") {
          setBusy(false);
          const lines = frame.tools.map((t) => {
            const permTone =
              t.permission === "HIGH" || t.permission === "BLOCKED"
                ? tui.red(t.permission.padEnd(6))
                : t.permission === "MEDIUM"
                  ? tui.amber(t.permission.padEnd(6))
                  : tui.green(t.permission.padEnd(6));
            return `${tui.cyan(t.name.padEnd(16))} [${permTone}] ${tui.dim(t.description)}`;
          });
          this.emitFeed(["", renderBox("Available Tools", lines, undefined, "violet"), ""].join("\n"));
          if (!this.dock) this.showFallbackPrompt();
          return;
        }

        if (frame.type === "history_result") {
          setBusy(false);
          if (frame.messages.length === 0) {
            this.emitFeed(tui.dim(`\nNo messages recorded in session '${frame.sessionId}'.\n`));
          } else {
            const rows = frame.messages.map((m) => {
              const badge =
                m.role === "user"
                  ? tui.badge("YOU", "blue")
                  : m.role === "assistant"
                    ? tui.badge("7A ", "green")
                    : tui.gray(m.role.slice(0, 3));
              const preview = m.content.replace(/\s+/g, " ").slice(0, 96);
              return `${badge}  ${preview}`;
            });
            this.emitFeed(
              ["", renderBox(`Recent History (${frame.sessionId})`, rows, undefined, "blue"), ""].join("\n")
            );
          }
          if (!this.dock) this.showFallbackPrompt();
          return;
        }

        if (frame.type === "error") {
          this.waitingForTurn = false;
          this.pendingConfirmationId = null;
          this.dock?.setConfirmationMode(false);
          setBusy(false);
          this.emitFeed(`\n${tui.red(`✗ [${frame.code}]`)} ${frame.message}\n`);
          if (!this.dock) this.showFallbackPrompt();
        }
      });

      if (usePinnedDock) {
        this.dock = new BottomPromptTui({
          input,
          output,
          sessionId: this.sessionId,
          model: this.options.model,
          wsUrl: this.options.wsUrl,
          onSubmit: handleSubmittedLine,
          onClear: () => {
            this.dock?.clearFeed();
            this.dock?.printFeed(this.buildBannerText());
          },
          onInterrupt: () => {
            if (this.waitingForTurn && this.ws?.readyState === WebSocket.OPEN) {
              this.ws.send(JSON.stringify({ type: "stop", sessionId: this.sessionId }));
              this.dock?.setBusy(true, "Stopping turn...");
              return;
            }
            if (this.dock && this.dock.currentBuffer.length > 0) {
              this.dock.clearInput();
              return;
            }
            void this.stop().then(finish);
          },
        });
        this.dock.mount();
        this.dock.printFeed(this.buildBannerText());
        return;
      }

      // Non-TTY / piped fallback
      console.log(this.buildBannerText());
      this.rl = readline.createInterface({ input, output });
      this.rl.on("SIGINT", () => {
        if (this.waitingForTurn && this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: "stop", sessionId: this.sessionId }));
          this.spinner.update("Stopping turn...");
          return;
        }
        console.log();
        this.rl?.close();
      });
      this.rl.on("close", () => {
        void this.stop().then(finish);
      });
      this.rl.on("line", handleSubmittedLine);
      this.showFallbackPrompt();
    });
  }

  async stop(): Promise<void> {
    this.spinner.stop();
    this.dock?.unmount();
    this.dock = null;
    this.rl?.close();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
  }
}
