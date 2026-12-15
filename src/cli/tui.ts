import { stdin as defaultStdin, stdout as defaultStdout } from "node:process";
import type { GatewayLogEvent } from "../daemon/gateway.js";

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export type AccentTone = "cyan" | "green" | "amber" | "violet" | "red" | "blue";

export function isColorEnabled(stream: NodeJS.WriteStream = defaultStdout): boolean {
  if (process.env.NO_COLOR !== undefined) return false;
  return Boolean(stream.isTTY);
}

export function isInteractiveTty(stream: NodeJS.WriteStream = defaultStdout): boolean {
  return Boolean(stream.isTTY);
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function wrapRgb(
  fg: readonly [number, number, number],
  text: string,
  bg?: readonly [number, number, number],
  boldText = false
): string {
  if (!isColorEnabled()) return text;
  const parts: string[] = [];
  if (boldText) parts.push("1");
  parts.push(`38;2;${fg[0]};${fg[1]};${fg[2]}`);
  if (bg) parts.push(`48;2;${bg[0]};${bg[1]};${bg[2]}`);
  return `\x1b[${parts.join(";")}m${text}\x1b[0m`;
}

function wrapStyle(code: string, text: string): string {
  return isColorEnabled() ? `\x1b[${code}m${text}\x1b[0m` : text;
}

const TONE_FG: Record<AccentTone, readonly [number, number, number]> = {
  cyan: [56, 189, 248],
  green: [74, 222, 128],
  amber: [251, 191, 36],
  violet: [192, 132, 252],
  red: [248, 113, 113],
  blue: [96, 165, 250],
};

const TONE_BADGE_BG: Record<AccentTone, readonly [number, number, number]> = {
  cyan: [14, 116, 144],
  green: [22, 101, 52],
  amber: [146, 64, 14],
  violet: [91, 33, 182],
  red: [153, 27, 27],
  blue: [30, 64, 175],
};

export const tui = {
  bold: (s: string) => wrapStyle("1", s),
  dim: (s: string) => wrapStyle("2", s),
  red: (s: string) => wrapRgb(TONE_FG.red, s),
  green: (s: string) => wrapRgb(TONE_FG.green, s),
  yellow: (s: string) => wrapRgb(TONE_FG.amber, s),
  amber: (s: string) => wrapRgb(TONE_FG.amber, s),
  blue: (s: string) => wrapRgb(TONE_FG.blue, s),
  magenta: (s: string) => wrapRgb(TONE_FG.violet, s),
  violet: (s: string) => wrapRgb(TONE_FG.violet, s),
  cyan: (s: string) => wrapRgb(TONE_FG.cyan, s),
  peach: (s: string) => wrapRgb([251, 146, 60], s),
  gray: (s: string) => wrapRgb([113, 113, 122], s),
  tone: (tone: AccentTone, s: string) => wrapRgb(TONE_FG[tone], s),
  badge: (label: string, tone: AccentTone = "cyan") =>
    wrapRgb([248, 250, 252], ` ${label} `, TONE_BADGE_BG[tone], true),
  diffAdd: (s: string) => wrapRgb([134, 239, 172], s, [20, 48, 32]),
  diffDel: (s: string) => wrapRgb([252, 165, 165], s, [58, 24, 29]),
  diffHunk: (s: string) => wrapRgb(TONE_FG.violet, s, [39, 32, 62]),
};

export function formatClock(date = new Date()): string {
  return date.toTimeString().slice(0, 8);
}

export interface BoxRow {
  label: string;
  value: string;
}

/**
 * Renders a crisp rounded Unicode box card with multi-color TrueColor accents.
 */
export function renderBox(
  title: string,
  rows: Array<BoxRow | string>,
  footer?: string,
  accent: AccentTone = "cyan"
): string {
  const maxTermWidth = Math.max(60, Math.min(108, (defaultStdout.columns ?? 100) - 2));
  const contentLines: string[] = [];

  for (const row of rows) {
    if (typeof row === "string") {
      contentLines.push(row);
    } else {
      contentLines.push(`${tui.gray(row.label.padEnd(13))} ${row.value}`);
    }
  }

  const allLines = footer ? [...contentLines, tui.dim(footer)] : contentLines;
  const titleVisible = stripAnsi(title);
  let innerWidth = titleVisible.length + 4;
  for (const line of allLines) {
    innerWidth = Math.max(innerWidth, stripAnsi(line).length + 2);
  }
  innerWidth = Math.min(innerWidth, maxTermWidth - 2);

  const border = (s: string) => tui.tone(accent, s);
  const topDashCount = Math.max(2, innerWidth - titleVisible.length - 3);
  const top =
    border("╭─ ") +
    tui.bold(border(title)) +
    " " +
    border("─".repeat(topDashCount) + "╮");

  const formatRow = (line: string): string => {
    const visible = stripAnsi(line);
    const clipped =
      visible.length > innerWidth - 2
        ? visible.slice(0, Math.max(0, innerWidth - 5)) + "..."
        : line;
    const pad = Math.max(0, innerWidth - 2 - stripAnsi(clipped).length);
    return `${border("│")} ${clipped}${" ".repeat(pad)} ${border("│")}`;
  };

  const body = contentLines.map(formatRow);
  if (footer) {
    body.push(border(`├${"─".repeat(innerWidth)}┤`));
    body.push(formatRow(tui.dim(footer)));
  }

  const bottom = border(`╰${"─".repeat(innerWidth)}╯`);
  return [top, ...body, bottom].join("\n");
}

/**
 * Renders a rounded left-bordered response card with color-coded header badge and metadata.
 */
export function renderReplyBlock(
  title: string,
  body: string,
  meta?: string,
  accent: AccentTone = "green"
): string {
  const border = (s: string) => tui.tone(accent, s);
  const metaPart = meta ? ` ${tui.gray("·")} ${tui.gray(meta)}` : "";
  const header = `${border("╭─")} ${tui.badge(title, accent)}${metaPart} ${border("─".repeat(16))}`;
  const lines = body.split(/\r?\n/).map((line) => `${border("│")} ${line}`);
  const footer = border("╰─");
  return [header, ...lines, footer].join("\n");
}

/**
 * Terminal Markdown & diff colorizer: highlights headings, bold text, inline code,
 * fenced code blocks, and + / - / @@ diff lines in TrueColor when TTY is active.
 */
export function formatMarkdownTerminal(text: string): string {
  if (!isColorEnabled()) return text;

  const lines = text.split(/\r?\n/);
  let inCodeBlock = false;
  let codeLang = "";

  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("```")) {
        if (!inCodeBlock) {
          inCodeBlock = true;
          codeLang = trimmed.slice(3).trim().toLowerCase();
          return tui.gray(`┌─ ${codeLang || "code"}`);
        }
        inCodeBlock = false;
        codeLang = "";
        return tui.gray("└─");
      }

      if (inCodeBlock) {
        if (codeLang === "diff" || /^[+-][^+-]/.test(line) || line.startsWith("@@")) {
          if (line.startsWith("+") && !line.startsWith("+++")) return tui.diffAdd(`  ${line} `);
          if (line.startsWith("-") && !line.startsWith("---")) return tui.diffDel(`  ${line} `);
          if (line.startsWith("@@")) return tui.diffHunk(`  ${line} `);
        }
        return tui.cyan(`  ${line}`);
      }

      if (/^#{1,3}\s+/.test(line)) {
        return tui.bold(tui.amber(line.replace(/^#{1,3}\s+/, "")));
      }

      if (/^[-*]\s+/.test(trimmed)) {
        const indent = line.slice(0, line.indexOf(trimmed[0]!));
        const rest = trimmed.slice(2);
        const styledRest = rest
          .replace(/`([^`]+)`/g, (_, code: string) => tui.peach(code))
          .replace(/\*\*([^*]+)\*\*/g, (_, boldText: string) => tui.bold(boldText));
        return `${indent}${tui.violet("•")} ${styledRest}`;
      }

      return line
        .replace(/`([^`]+)`/g, (_, code: string) => tui.peach(code))
        .replace(/\*\*([^*]+)\*\*/g, (_, boldText: string) => tui.bold(boldText));
    })
    .join("\n");
}

/**
 * Calm single-line Braille spinner with elapsed timer and safe pause/resume.
 */
export class Spinner {
  private timer: NodeJS.Timeout | null = null;
  private frameIdx = 0;
  private label = "";
  private active = false;
  private startedAt = 0;

  constructor(private readonly stream: NodeJS.WriteStream = defaultStdout) {}

  get isRunning(): boolean {
    return this.active;
  }

  start(label: string): void {
    this.label = label;
    this.active = true;
    this.frameIdx = 0;
    this.startedAt = Date.now();

    if (!isInteractiveTty(this.stream)) {
      return;
    }

    this.render();
    if (!this.timer) {
      this.timer = setInterval(() => this.render(), 120);
      this.timer.unref();
    }
  }

  update(label: string): void {
    this.label = label;
    if (this.active && isInteractiveTty(this.stream)) {
      this.render();
    }
  }

  pause(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.clearLine();
  }

  resume(label?: string): void {
    if (!this.active) return;
    if (label) this.label = label;
    if (!isInteractiveTty(this.stream)) return;
    this.render();
    if (!this.timer) {
      this.timer = setInterval(() => this.render(), 120);
      this.timer.unref();
    }
  }

  stop(finalLine?: string): void {
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.clearLine();
    if (finalLine) {
      this.stream.write(`${finalLine}\n`);
    }
  }

  private clearLine(): void {
    if (isInteractiveTty(this.stream)) {
      this.stream.write("\r\x1b[2K");
    }
  }

  private render(): void {
    const frame = SPINNER_FRAMES[this.frameIdx % SPINNER_FRAMES.length]!;
    this.frameIdx++;
    const elapsedSec = (Date.now() - this.startedAt) / 1000;
    const elapsedSuffix = elapsedSec >= 1 ? tui.gray(` (${elapsedSec.toFixed(1)}s)`) : "";
    this.stream.write(`\r\x1b[2K${tui.violet(frame)} ${tui.dim(this.label)}${elapsedSuffix}`);
  }
}

/**
 * Formats a GatewayServer telemetry event into a multi-color timestamped daemon log line.
 */
export function formatGatewayLogLine(entry: GatewayLogEvent): string | null {
  const clock = tui.gray(`[${formatClock()}]`);

  switch (entry.type) {
    case "client_connected":
      return null;
    case "client_authenticated":
      return `${clock} ${tui.green("●")} ${tui.green("Client authenticated")}`;
    case "client_rejected":
      return `${clock} ${tui.red("✗")} ${tui.red(`Client rejected (${entry.reason})`)}`;
    case "client_disconnected":
      return `${clock} ${tui.gray("○")} ${tui.gray("Client disconnected")}`;
    case "confirmation_requested":
      return `${clock} ${tui.amber("⚠")} Confirmation requested: ${tui.violet(tui.bold(entry.tool))} ${tui.gray(`(${entry.sessionId})`)}`;
    case "confirmation_resolved":
      return `${clock} ${entry.approved ? tui.green("✓ Approved") : tui.red("✗ Denied")} confirmation`;
    case "stop_requested":
      return `${clock} ${tui.red("■")} ${tui.red(`KillSwitch triggered (${entry.sessionId ?? "global"})`)}`;
    case "agent_event": {
      const ev = entry.event;
      switch (ev.type) {
        case "turn_started":
          return `${clock} ${tui.blue("▶")} Turn started ${tui.cyan(`[${ev.sessionId}]`)}`;
        case "llm_usage":
          return `${clock}   ${tui.amber("↳")} step ${ev.iteration}: ${tui.cyan(String(ev.inputTokens))} in / ${tui.green(String(ev.outputTokens))} out`;
        case "tool_started":
          return `${clock} ${tui.violet("⚙")} Tool running: ${tui.peach(tui.bold(ev.tool))}`;
        case "tool_completed":
          return `${clock} ${tui.green("✓")} ${tui.cyan(ev.tool)} ${tui.gray(`(${ev.durationMs}ms)`)}`;
        case "tool_failed":
          return `${clock} ${tui.red("✗")} ${tui.red(`${ev.tool} failed: ${ev.error}`)} ${tui.gray(`(${ev.durationMs}ms)`)}`;
        case "turn_completed":
          return `${clock} ${tui.green("✓")} ${tui.green("Turn completed")} ${tui.gray(`(${ev.iterations} step${ev.iterations === 1 ? "" : "s"})`)}`;
        case "turn_failed":
          return `${clock} ${tui.red("✗")} ${tui.red(`Turn failed: ${ev.error}`)}`;
      }
    }
  }
}

/**
 * Renders a compact, multi-color TrueColor 7A header banner.
 */
export function renderHeroTitle(subtitle?: string): string {
  const logoLeft = [
    "███████╗",
    "╚════██║",
    "    ██╔╝",
    "    ██║ ",
    "    ╚═╝ ",
  ];
  const logoRight = [
    " █████╗ ",
    "██╔══██╗",
    "███████║",
    "██╔══██║",
    "╚═╝  ╚═╝",
  ];
  const info = [
    `${tui.badge("7A", "cyan")} ${tui.bold("Local-First Autonomous Agent")}`,
    subtitle ? tui.dim(subtitle) : tui.dim("Deterministic security · Persistent memory · Multi-LLM"),
    `${tui.cyan("●")} ${tui.dim("Type")} ${tui.peach("/help")} ${tui.dim("for commands")}  ${tui.gray("·")}  ${tui.peach("Ctrl+C")} ${tui.dim("stop/exit")}`,
    "",
    "",
  ];

  return logoLeft
    .map((left, idx) => {
      const right = logoRight[idx]!;
      const rightMeta = info[idx] ? `   ${info[idx]}` : "";
      return ` ${tui.cyan(left)}${tui.violet(right)}${rightMeta}`;
    })
    .join("\n");
}

export interface InputViewport {
  text: string;
  cursorColOffset: number;
}

/**
 * Computes a horizontally scrolled slice of the input buffer so long prompts fit
 * cleanly inside the pinned bottom input box without overflowing the right border.
 */
export function computeInputViewport(
  buffer: string,
  cursorPos: number,
  maxVisible: number
): InputViewport {
  if (maxVisible <= 4 || buffer.length <= maxVisible) {
    return {
      text: buffer.slice(0, Math.max(0, maxVisible)),
      cursorColOffset: Math.min(cursorPos, maxVisible),
    };
  }

  let start = 0;
  if (cursorPos >= maxVisible) {
    start = cursorPos - maxVisible + 1;
  }
  const end = Math.min(buffer.length, start + maxVisible);
  return {
    text: buffer.slice(start, end),
    cursorColOffset: cursorPos - start,
  };
}

export interface BottomPromptOptions {
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  onSubmit: (line: string) => void;
  onInterrupt: () => void;
  onClear?: () => void;
  sessionId: string;
  model?: string | undefined;
  wsUrl: string;
}

/**
 * Claude-Code-style pinned bottom input dock backed by ANSI scroll regions (1..H-4)
 * so chat output scrolls smoothly above while the rounded input box stays anchored below.
 */
export class BottomPromptTui {
  private readonly inStream: NodeJS.ReadStream;
  private readonly outStream: NodeJS.WriteStream;
  private buffer = "";
  private cursorPos = 0;
  private history: string[] = [];
  private historyIdx = -1;
  private mounted = false;
  private busy = false;
  private busyLabel = "";
  private busyStartedAt = 0;
  private confirmationMode = false;
  private spinnerIdx = 0;
  private spinnerTimer: NodeJS.Timeout | null = null;
  private sessionId: string;
  private model: string | undefined;
  private readonly wsUrl: string;

  private readonly onDataBound = (chunk: Buffer | string) => this.handleKeyChunk(chunk);
  private readonly onResizeBound = () => this.handleResize();

  constructor(private readonly options: BottomPromptOptions) {
    this.inStream = options.input ?? defaultStdin;
    this.outStream = options.output ?? defaultStdout;
    this.sessionId = options.sessionId;
    this.model = options.model;
    this.wsUrl = options.wsUrl;
  }

  get currentBuffer(): string {
    return this.buffer;
  }

  private get dims(): { rows: number; cols: number; feedBottom: number } {
    const rows = Math.max(12, this.outStream.rows ?? 30);
    const cols = Math.max(50, this.outStream.columns ?? 100);
    return { rows, cols, feedBottom: rows - 4 };
  }

  mount(): void {
    if (this.mounted) return;
    this.mounted = true;

    const { feedBottom } = this.dims;
    // Clear viewport cleanly, constrain scroll region to upper feed, enable bracketed paste
    this.outStream.write(`\x1b[2J\x1b[H\x1b[1;${feedBottom}r\x1b[1;1H`);
    if (typeof this.inStream.setRawMode === "function") {
      this.inStream.setRawMode(true);
    }
    this.inStream.resume();
    this.inStream.setEncoding("utf-8");
    this.inStream.on("data", this.onDataBound);
    this.outStream.on("resize", this.onResizeBound);

    this.drawDock();
  }

  unmount(): void {
    if (!this.mounted) return;
    this.mounted = false;

    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }

    this.inStream.off("data", this.onDataBound);
    this.outStream.off("resize", this.onResizeBound);
    if (typeof this.inStream.setRawMode === "function") {
      this.inStream.setRawMode(false);
    }
    this.inStream.pause();

    const { rows } = this.dims;
    // Reset full-screen scroll region and move cursor cleanly to bottom
    this.outStream.write(`\x1b[r\x1b[${rows};1H\r\n`);
  }

  clearFeed(): void {
    if (!this.mounted) return;
    const { feedBottom } = this.dims;
    for (let r = 1; r <= feedBottom; r++) {
      this.outStream.write(`\x1b[${r};1H\x1b[2K`);
    }
    this.outStream.write(`\x1b[1;${feedBottom}r\x1b[1;1H`);
    this.drawDock();
  }

  printFeed(text: string): void {
    if (!this.mounted) {
      console.log(text);
      return;
    }
    const { feedBottom } = this.dims;
    const lines = text.split(/\r?\n/);
    this.outStream.write(`\x1b[${feedBottom};1H`);
    for (const line of lines) {
      this.outStream.write(`\r\n${line}`);
    }
    this.drawDock();
  }

  setStatus(meta: { sessionId?: string; model?: string }): void {
    if (meta.sessionId !== undefined) this.sessionId = meta.sessionId;
    if (meta.model !== undefined) this.model = meta.model;
    if (this.mounted) this.drawDock();
  }

  setBusy(busy: boolean, label = "Thinking..."): void {
    this.busy = busy;
    this.busyLabel = label;

    if (busy) {
      if (!this.busyStartedAt) this.busyStartedAt = Date.now();
      if (!this.spinnerTimer) {
        this.spinnerTimer = setInterval(() => {
          this.spinnerIdx++;
          this.drawDock();
        }, 120);
        this.spinnerTimer.unref();
      }
    } else {
      this.busyStartedAt = 0;
      if (this.spinnerTimer) {
        clearInterval(this.spinnerTimer);
        this.spinnerTimer = null;
      }
    }

    if (this.mounted) this.drawDock();
  }

  setConfirmationMode(active: boolean): void {
    this.confirmationMode = active;
    if (this.mounted) this.drawDock();
  }

  clearInput(): void {
    this.buffer = "";
    this.cursorPos = 0;
    this.historyIdx = -1;
    if (this.mounted) this.drawDock();
  }

  private handleResize(): void {
    if (!this.mounted) return;
    const { feedBottom } = this.dims;
    this.outStream.write(`\x1b[1;${feedBottom}r`);
    this.drawDock();
  }

  private drawDock(): void {
    if (!this.mounted) return;
    const { rows, cols } = this.dims;
    const boxWidth = Math.max(40, cols);
    const innerWidth = boxWidth - 2;

    const accent: AccentTone = this.confirmationMode
      ? "amber"
      : this.busy
        ? "violet"
        : "cyan";
    const border = (s: string) => tui.tone(accent, s);

    // 1. Top border (animated spinner when busy, amber alert when confirming)
    let headerText = "";
    if (this.confirmationMode) {
      headerText = ` ${tui.badge("CONFIRM", "amber")} ${tui.amber("Approve tool? Type yes/no + Enter")} `;
    } else if (this.busy) {
      const frame = SPINNER_FRAMES[this.spinnerIdx % SPINNER_FRAMES.length]!;
      const elapsedSec = (Date.now() - this.busyStartedAt) / 1000;
      const elapsed = elapsedSec >= 1 ? tui.gray(` (${elapsedSec.toFixed(1)}s)`) : "";
      headerText = ` ${tui.violet(frame)} ${tui.dim(this.busyLabel)}${elapsed} `;
    } else {
      headerText = ` ${tui.badge("7A", "blue")} ${tui.dim("Ask anything or run /commands")} `;
    }

    const headerVisibleLen = stripAnsi(headerText).length;
    const topDashes = Math.max(2, innerWidth - headerVisibleLen - 1);
    const topLine = `${border("╭─")}${headerText}${border("─".repeat(topDashes) + "╮")}`;

    // 2. Input row with horizontal viewport & live placeholder
    const prefixPlain = this.confirmationMode ? " ⚠ › " : " › ";
    const prefixStyled = this.confirmationMode
      ? ` ${tui.amber("⚠")} ${tui.amber("›")} `
      : ` ${tui.blue(tui.bold("›"))} `;

    const maxInputCols = Math.max(10, innerWidth - prefixPlain.length - 1);
    let renderedInput: string;
    let cursorCol: number;

    if (this.buffer.length === 0) {
      const placeholder = this.confirmationMode
        ? "Type 'yes' to approve or 'no' to cancel..."
        : "Message 7A... (Enter to send · /help for commands)";
      const clipped = placeholder.slice(0, maxInputCols);
      renderedInput = tui.gray(clipped);
      cursorCol = 1 + prefixPlain.length + 1; // right after "│  › "
    } else {
      const vp = computeInputViewport(this.buffer, this.cursorPos, maxInputCols);
      renderedInput = vp.text;
      cursorCol = 1 + prefixPlain.length + vp.cursorColOffset + 1;
    }

    const visibleInputLen = stripAnsi(renderedInput).length;
    const rightPad = Math.max(0, innerWidth - prefixPlain.length - visibleInputLen);
    const midLine = `${border("│")}${prefixStyled}${renderedInput}${" ".repeat(rightPad)}${border("│")}`;

    // 3. Bottom border
    const botLine = border(`╰${"─".repeat(innerWidth)}╯`);

    // 4. Live status bar on row H
    const statePill = this.confirmationMode
      ? tui.amber("● CONFIRMATION")
      : this.busy
        ? tui.violet("● WORKING")
        : tui.green("● READY");
    const statusParts = [
      `  ${statePill}`,
      tui.amber(this.sessionId),
      ...(this.model ? [tui.violet(this.model)] : []),
      tui.gray(this.wsUrl),
      tui.gray(this.busy ? "Ctrl+C stop" : "↑↓ history · /help"),
    ];
    const statusLine = statusParts.join(tui.gray("  │  "));
    const clippedStatus =
      stripAnsi(statusLine).length > cols ? statusParts.slice(0, 3).join(tui.gray("  │  ")) : statusLine;

    const rTop = rows - 3;
    const rMid = rows - 2;
    const rBot = rows - 1;
    const rStat = rows;

    this.outStream.write(
      `\x1b[${rTop};1H\x1b[2K${topLine}` +
        `\x1b[${rMid};1H\x1b[2K${midLine}` +
        `\x1b[${rBot};1H\x1b[2K${botLine}` +
        `\x1b[${rStat};1H\x1b[2K${clippedStatus}` +
        `\x1b[${rMid};${cursorCol}H`
    );
  }

  private handleKeyChunk(chunk: Buffer | string): void {
    let data = typeof chunk === "string" ? chunk : chunk.toString("utf-8");

    // Strip bracketed paste wrappers if present
    data = data.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "");

    let i = 0;
    while (i < data.length) {
      const ch = data[i]!;

      // Ctrl+C
      if (ch === "\x03") {
        this.options.onInterrupt();
        return;
      }

      // Ctrl+L -> clear feed
      if (ch === "\x0c") {
        this.options.onClear?.();
        i++;
        continue;
      }

      // Ctrl+U -> clear line
      if (ch === "\x15") {
        this.buffer = "";
        this.cursorPos = 0;
        i++;
        continue;
      }

      // Enter
      if (ch === "\r" || ch === "\n") {
        const line = this.buffer;
        if (line.trim() && !this.confirmationMode) {
          if (this.history[this.history.length - 1] !== line.trim()) {
            this.history.push(line.trim());
          }
        }
        this.buffer = "";
        this.cursorPos = 0;
        this.historyIdx = -1;
        this.drawDock();
        this.options.onSubmit(line);
        // Consume paired \r\n
        if (ch === "\r" && data[i + 1] === "\n") i++;
        i++;
        continue;
      }

      // Backspace
      if (ch === "\x7f" || ch === "\x08") {
        if (this.cursorPos > 0) {
          this.buffer =
            this.buffer.slice(0, this.cursorPos - 1) + this.buffer.slice(this.cursorPos);
          this.cursorPos--;
        }
        i++;
        continue;
      }

      // Escape sequences (arrow keys, Home, End, Delete)
      if (ch === "\x1b") {
        const rest = data.slice(i);
        if (rest.startsWith("\x1b[A") || rest.startsWith("\x1bOA")) {
          if (this.history.length > 0) {
            this.historyIdx =
              this.historyIdx === -1
                ? this.history.length - 1
                : Math.max(0, this.historyIdx - 1);
            this.buffer = this.history[this.historyIdx] ?? "";
            this.cursorPos = this.buffer.length;
          }
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[B") || rest.startsWith("\x1bOB")) {
          if (this.historyIdx !== -1) {
            if (this.historyIdx >= this.history.length - 1) {
              this.historyIdx = -1;
              this.buffer = "";
            } else {
              this.historyIdx++;
              this.buffer = this.history[this.historyIdx] ?? "";
            }
            this.cursorPos = this.buffer.length;
          }
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[C") || rest.startsWith("\x1bOC")) {
          this.cursorPos = Math.min(this.buffer.length, this.cursorPos + 1);
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[D") || rest.startsWith("\x1bOD")) {
          this.cursorPos = Math.max(0, this.cursorPos - 1);
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[3~")) {
          if (this.cursorPos < this.buffer.length) {
            this.buffer =
              this.buffer.slice(0, this.cursorPos) + this.buffer.slice(this.cursorPos + 1);
          }
          i += 4;
          continue;
        }
        if (rest.startsWith("\x1b[H") || rest.startsWith("\x1b[1~")) {
          this.cursorPos = 0;
          i += rest.startsWith("\x1b[1~") ? 4 : 3;
          continue;
        }
        if (rest.startsWith("\x1b[F") || rest.startsWith("\x1b[4~")) {
          this.cursorPos = this.buffer.length;
          i += rest.startsWith("\x1b[4~") ? 4 : 3;
          continue;
        }
        // Skip unhandled escape sequences safely
        const match = /^\x1b\[[0-9;]*[A-Za-z~]/.exec(rest);
        i += match ? match[0].length : 1;
        continue;
      }

      // Ctrl+A / Ctrl+E
      if (ch === "\x01") {
        this.cursorPos = 0;
        i++;
        continue;
      }
      if (ch === "\x05") {
        this.cursorPos = this.buffer.length;
        i++;
        continue;
      }

      // Printable text (ignore other control chars)
      if (ch >= " ") {
        this.buffer =
          this.buffer.slice(0, this.cursorPos) + ch + this.buffer.slice(this.cursorPos);
        this.cursorPos++;
      }
      i++;
    }

    this.drawDock();
  }
}

