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
  renderAssistantHeader,
  renderBox,
  renderPermissionBox,
  renderTopTelemetryBar,
  renderToolStep,
  renderUserTurn,
  Spinner,
  tui,
} from "../cli/tui.js";

export interface CliChannelOptions {
  wsUrl: string;
  authToken: string;
  sessionId?: string;
  model?: string;
}

export interface ConfirmationDecision {
  approved: boolean;
  scope: "once" | "session";
}

export interface QuotaTelemetryInput {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number | undefined;
  requests: number;
  provider?: string | undefined;
}

export function parseConfirmationDecision(raw: string): ConfirmationDecision {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "y" || normalized === "yes") {
    return { approved: true, scope: "once" };
  }
  if (
    normalized === "a" ||
    normalized === "allow" ||
    normalized === "s" ||
    normalized === "session"
  ) {
    return { approved: true, scope: "session" };
  }
  return { approved: false, scope: "once" };
}

export function formatQuotaTelemetry(input: QuotaTelemetryInput): string {
  const totalTokens = input.inputTokens + input.outputTokens;
  const parts: string[] = [`${totalTokens.toLocaleString("en-US")} tok`];
  if (input.cachedInputTokens !== undefined && input.cachedInputTokens > 0) {
    parts.push(`${input.cachedInputTokens.toLocaleString("en-US")} cached`);
  }
  parts.push(`${input.requests.toLocaleString("en-US")} req`);
  if (input.provider) {
    parts.push(input.provider);
  }
  return parts.join(" · ");
}

export class CliChannel implements ChannelAdapter {
  public readonly channel = "cli" as const;
  private ws: WebSocket | null = null;
  private rl: readline.Interface | null = null;
  private dock: BottomPromptTui | null = null;
  private sessionId: string;
  private pendingConfirmationId: string | null = null;
  private waitingForTurn = false;
  private turnHeaderPrinted = false;
  private streamedDeltaText = "";
  private streamedLineBuffer = "";
  private hasStreamedDelta = false;
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private totalCachedInputTokens = 0;
  private totalRequests = 0;
  private lastProvider: string | undefined;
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
      ws.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ECONNREFUSED") {
          reject(
            new Error(
              `Could not connect to 7A Gateway at ${this.options.wsUrl}.\nFirst time? Run \`7a launch\`, then start the daemon in another terminal with \`7a gateway start\`.`
            )
          );
          return;
        }
        reject(err);
      });
    });
    return ws;
  }

  private userPromptText(): string {
    return `${tui.bold(tui.white(">"))} `;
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

  private currentQuotaLine(): string {
    return formatQuotaTelemetry({
      inputTokens: this.totalInputTokens,
      outputTokens: this.totalOutputTokens,
      cachedInputTokens: this.totalCachedInputTokens,
      requests: this.totalRequests,
      provider: this.lastProvider,
    });
  }

  private resetStreamState(): void {
    this.streamedDeltaText = "";
    this.streamedLineBuffer = "";
    this.hasStreamedDelta = false;
  }

  private printHelpCard(): void {
    this.emitFeed(
      [
        "",
        renderBox(
          "7A Commands & Shortcuts",
          [
            `${tui.cyan("/help".padEnd(16))} Show commands (^G)`,
            `${tui.cyan("/status".padEnd(16))} Show session, gateway & quota telemetry (^S)`,
            `${tui.cyan("/sessions".padEnd(16))} List stored sessions on gateway`,
            `${tui.cyan("/skills".padEnd(16))} List workspace skills & pin status`,
            `${tui.cyan("/compact".padEnd(16))} Trigger memory compaction for active session`,
            `${tui.cyan("/tools".padEnd(16))} List registered tools on gateway`,
            `${tui.cyan("/history".padEnd(16))} Show recent messages in session`,
            `${tui.cyan("/session <id>".padEnd(16))} Switch conversation session`,
            `${tui.cyan("/select".padEnd(16))} Toggle mouse select/wheel scroll (^Y)`,
            `${tui.cyan("/clear".padEnd(16))} Clear conversation thread (^L)`,
            `${tui.cyan("/stop".padEnd(16))} Abort active turn via KillSwitch (^C)`,
            `${tui.cyan("/exit".padEnd(16))} Disconnect CLI`,
          ],
          "Scroll: Mouse Wheel · PgUp/PgDn · Ctrl/Shift+Up/Dn · Shift+Drag or ^Y to select"
        ),
        "",
      ].join("\n")
    );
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

      const ensureTurnHeader = () => {
        if (!this.turnHeaderPrinted) {
          this.turnHeaderPrinted = true;
          this.emitFeed(`\n${renderAssistantHeader("local agent")}`);
        }
      };

      const handleSubmittedLine = (rawLine: string) => {
        const line = rawLine.trim();

        if (this.pendingConfirmationId) {
          const confirmationId = this.pendingConfirmationId;
          this.pendingConfirmationId = null;
          const decision = parseConfirmationDecision(line);
          this.ws?.send(
            JSON.stringify({
              type: "confirm",
              confirmationId,
              approved: decision.approved,
              scope: decision.scope,
            })
          );
          this.dock?.setConfirmationMode(false);
          if (!this.dock) this.rl?.setPrompt(this.userPromptText());
          const label = !decision.approved
            ? tui.red("✗ Denied")
            : decision.scope === "session"
              ? tui.green("✓ Allowed for session")
              : tui.green("✓ Approved once");
          this.emitFeed(`${tui.hairline("│")}   ${label}`);
          if (this.waitingForTurn) {
            setBusy(true, decision.approved ? "Executing approved tool..." : "Cancelling action...");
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
          this.printHelpCard();
          if (!this.waitingForTurn && !this.dock) this.showFallbackPrompt();
          return;
        }

        if (line === "/status") {
          this.emitFeed(
            `\n${tui.hairline("│")} ${tui.gray("session:")} ${tui.white(this.sessionId)}  ${tui.hairline("|")}  ${tui.gray("gateway:")} ${tui.white(this.options.wsUrl)}  ${tui.hairline("|")}  ${tui.gray("model:")} ${tui.white(this.options.model ?? "default")}  ${tui.hairline("|")}  ${tui.gray("quota:")} ${tui.white(this.currentQuotaLine())}\n`
          );
          this.ws?.send(JSON.stringify({ type: "status" }));
          return;
        }

        if (line === "/sessions") {
          setBusy(true, "Loading sessions...");
          this.ws?.send(JSON.stringify({ type: "sessions_list" }));
          return;
        }

        if (line === "/skills") {
          setBusy(true, "Loading skills...");
          this.ws?.send(JSON.stringify({ type: "skills_list" }));
          return;
        }

        if (line === "/compact") {
          setBusy(true, "Compacting session...");
          this.ws?.send(JSON.stringify({ type: "compact", sessionId: this.sessionId }));
          return;
        }

        if (line === "/clear") {
          if (this.dock) {
            this.dock.clearFeed();
          } else {
            output.write("\x1b[2J\x1b[H");
            if (!this.waitingForTurn) this.showFallbackPrompt();
          }
          return;
        }

        if (line === "/select") {
          if (this.dock) {
            const selectActive = this.dock.toggleSelectMode();
            this.emitFeed(
              selectActive
                ? `\n${tui.amber("✎ Select Mode ON:")} drag to copy text; press ^Y or Esc to resume wheel scroll.\n`
                : `\n${tui.green("✓")} Mouse wheel scroll restored.\n`
            );
          } else if (!this.waitingForTurn) {
            this.showFallbackPrompt();
          }
          return;
        }

        if (line.startsWith("/session")) {
          const nextId = line.slice("/session".length).trim();
          if (!nextId) {
            this.emitFeed(`\n${tui.amber("Usage: /session <sessionId>")}\n`);
          } else {
            this.sessionId = nextId;
            this.dock?.setStatus({ sessionId: this.sessionId });
            this.emitFeed(`\n${tui.green("✓")} Switched session to ${tui.white(this.sessionId)}\n`);
          }
          if (!this.waitingForTurn && !this.dock) this.showFallbackPrompt();
          return;
        }

        if (line === "/stop") {
          this.ws?.send(JSON.stringify({ type: "stop", sessionId: this.sessionId }));
          if (this.waitingForTurn) {
            setBusy(true, "Stopping turn...");
          } else {
            this.emitFeed(`\n${tui.amber("■ KillSwitch signal sent.")}\n`);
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

        this.emitFeed(`\n${renderUserTurn(line, "just now")}`);
        this.waitingForTurn = true;
        this.turnHeaderPrinted = false;
        this.resetStreamState();
        ensureTurnHeader();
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
          this.emitFeed(tui.gray("\nDisconnected from 7A Gateway."));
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

        if (frame.type === "turn_started") {
          this.resetStreamState();
          return;
        }

        if (frame.type === "assistant_delta") {
          const bar = tui.hairline("│");
          ensureTurnHeader();
          if (!this.hasStreamedDelta) {
            this.hasStreamedDelta = true;
            if (!this.dock) {
              this.spinner.pause();
              output.write(`${bar}\n${bar} `);
            }
          }
          this.streamedDeltaText += frame.text;
          if (this.dock) {
            this.streamedLineBuffer += frame.text;
            const lines = this.streamedLineBuffer.split(/\r?\n/);
            this.streamedLineBuffer = lines.pop() ?? "";
            for (const completedLine of lines) {
              this.dock.printFeed(`${bar} ${completedLine}`);
            }
          } else {
            output.write(frame.text.replace(/\r?\n/g, `\n${bar} `));
          }
          return;
        }

        if (frame.type === "llm_usage") {
          this.totalInputTokens += frame.inputTokens;
          this.totalOutputTokens += frame.outputTokens;
          this.totalCachedInputTokens += frame.cachedInputTokens ?? 0;
          this.totalRequests += 1;
          if (frame.provider) this.lastProvider = frame.provider;
          return;
        }

        if (frame.type === "tool_event") {
          ensureTurnHeader();
          if (frame.status === "started") {
            const detail = frame.summary ? `${frame.tool} ${frame.summary}` : frame.tool;
            setBusy(true, `Running ${detail}...`);
          } else if (frame.status === "completed") {
            if (!this.dock) this.spinner.pause();
            this.emitFeed(renderToolStep("completed", frame.tool, frame.summary, frame.durationMs));
            if (this.dock) this.dock.setBusy(true, "Synthesizing response...");
            else this.spinner.resume("Synthesizing response...");
          } else {
            if (!this.dock) this.spinner.pause();
            this.emitFeed(renderToolStep("failed", frame.tool, frame.summary, frame.durationMs));
            if (this.dock) this.dock.setBusy(true, "Recovering...");
            else this.spinner.resume("Recovering...");
          }
          return;
        }

        if (frame.type === "confirmation_request") {
          this.pendingConfirmationId = frame.confirmationId;
          if (!this.dock) this.spinner.pause();
          this.emitFeed(`\n${renderPermissionBox(frame.tool, frame.args)}`);
          if (this.dock) {
            this.dock.setConfirmationMode(true);
          } else {
            this.rl?.setPrompt(`${tui.amber("y/a/N >")} `);
            this.rl?.prompt(true);
          }
          return;
        }

        if (frame.type === "assistant_final") {
          this.waitingForTurn = false;
          this.pendingConfirmationId = null;
          this.dock?.setConfirmationMode(false);
          setBusy(false);
          ensureTurnHeader();
          const bar = tui.hairline("│");
          if (this.hasStreamedDelta && this.streamedDeltaText === frame.text) {
            if (this.dock) {
              if (this.streamedLineBuffer.length > 0) {
                this.dock.printFeed(`${bar} ${this.streamedLineBuffer}`);
              }
            } else {
              output.write("\n");
            }
          } else {
            if (this.hasStreamedDelta && !this.dock) {
              output.write("\n");
            }
            const formattedBody = formatMarkdownTerminal(frame.text)
              .split(/\r?\n/)
              .map((l) => `${bar} ${l}`)
              .join("\n");
            this.emitFeed(`${bar}\n${formattedBody}`);
          }
          if (this.totalRequests > 0) {
            this.emitFeed(`${bar} ${tui.gray(this.currentQuotaLine())}\n`);
          }
          this.resetStreamState();
          this.turnHeaderPrinted = false;
          if (!this.dock) this.showFallbackPrompt();
          return;
        }

        if (frame.type === "status_result") {
          setBusy(false);
          const s = frame.status;
          const rows = [
            `${tui.gray("Model".padEnd(14))} ${tui.white(String(s.modelName ?? this.options.model ?? "default"))}`,
            `${tui.gray("Permissions".padEnd(14))} ${tui.white(String(s.permissionMode ?? "standard"))}`,
            `${tui.gray("Active Turns".padEnd(14))} ${tui.white(String(s.activeTurns ?? 0))}`,
            `${tui.gray("Session Quota".padEnd(14))} ${tui.white(this.currentQuotaLine())}`,
          ];
          this.emitFeed(["", renderBox("Gateway Status", rows), ""].join("\n"));
          if (!this.dock) this.showFallbackPrompt();
          return;
        }

        if (frame.type === "sessions_result") {
          setBusy(false);
          if (frame.sessions.length === 0) {
            this.emitFeed(tui.gray("\nNo sessions recorded yet.\n"));
          } else {
            const rows = frame.sessions.map(
              (s) =>
                `${tui.white(s.sessionId.padEnd(20))} ${tui.gray(`${s.messageCount} msgs`)}  ${tui.gray(s.updatedAt)}`
            );
            this.emitFeed(["", renderBox(`Sessions (${frame.sessions.length})`, rows), ""].join("\n"));
          }
          if (!this.dock) this.showFallbackPrompt();
          return;
        }

        if (frame.type === "skills_result") {
          setBusy(false);
          if (frame.skills.length === 0) {
            this.emitFeed(tui.gray("\nNo workspace skills found.\n"));
          } else {
            const rows = frame.skills.map((sk) => {
              const badge = sk.approved ? tui.green("pinned") : tui.amber("unpinned");
              return `${tui.white(sk.name.padEnd(18))} ${tui.gray("[")}${badge}${tui.gray("]")} ${tui.gray(sk.description)}`;
            });
            this.emitFeed(["", renderBox(`Skills (${frame.skills.length})`, rows), ""].join("\n"));
          }
          if (!this.dock) this.showFallbackPrompt();
          return;
        }

        if (frame.type === "compact_result") {
          setBusy(false);
          const status = frame.compacted ? tui.green("compacted") : tui.gray("no-op");
          const suffix = frame.summary ? ` — ${frame.summary}` : "";
          this.emitFeed(
            `\n${tui.hairline("│")} ${status} ${tui.white(frame.sessionId)} (${frame.messageCount} msgs)${tui.gray(suffix)}\n`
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
            return `${tui.white(t.name.padEnd(16))} ${tui.gray("[")}${permTone}${tui.gray("]")} ${tui.gray(t.description)}`;
          });
          this.emitFeed(["", renderBox(`Available Tools (${frame.tools.length})`, lines), ""].join("\n"));
          if (!this.dock) this.showFallbackPrompt();
          return;
        }

        if (frame.type === "history_result") {
          setBusy(false);
          if (frame.messages.length === 0) {
            this.emitFeed(tui.gray(`\nNo messages recorded in session '${frame.sessionId}'.\n`));
          } else {
            const rows = frame.messages.map((m) => {
              const badge =
                m.role === "user"
                  ? tui.white("● USER")
                  : m.role === "assistant"
                    ? tui.green("◆ 7A  ")
                    : tui.gray(`· ${m.role.slice(0, 4)}`);
              const preview = m.content.replace(/\s+/g, " ").slice(0, 88);
              return `${badge}  ${tui.gray(preview)}`;
            });
            this.emitFeed(["", renderBox(`Session History (${frame.sessionId})`, rows), ""].join("\n"));
          }
          if (!this.dock) this.showFallbackPrompt();
          return;
        }

        if (frame.type === "error") {
          this.waitingForTurn = false;
          this.pendingConfirmationId = null;
          this.turnHeaderPrinted = false;
          this.resetStreamState();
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
          onClear: () => this.dock?.clearFeed(),
          onPalette: () => this.printHelpCard(),
          onHelp: () => this.printHelpCard(),
          onSettings: () => {
            this.emitFeed(
              `\n${tui.hairline("│")} ${tui.gray("session:")} ${tui.white(this.sessionId)}  ${tui.hairline("|")}  ${tui.gray("gateway:")} ${tui.white(this.options.wsUrl)}  ${tui.hairline("|")}  ${tui.gray("model:")} ${tui.white(this.options.model ?? "default")}  ${tui.hairline("|")}  ${tui.gray("quota:")} ${tui.white(this.currentQuotaLine())}\n`
            );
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
        this.emitFeed(
          tui.gray("  Connected to 7A gateway. Ask anything or press ^K for commands.")
        );
        return;
      }

      // Non-TTY / piped fallback
      const host = this.options.wsUrl.replace(/^wss?:\/\//, "").replace(/:\d+$/, "");
      console.log(
        renderTopTelemetryBar({
          hostLabel: host,
          online: true,
          model: this.options.model,
          sessionLabel: this.sessionId,
        })
      );
      console.log(tui.hairline("─".repeat(80)));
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
