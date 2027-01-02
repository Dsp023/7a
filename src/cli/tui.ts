import { stdin as defaultStdin, stdout as defaultStdout } from "node:process";
import type { GatewayLogEvent } from "../daemon/gateway.js";

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export type AccentTone = "cyan" | "green" | "amber" | "violet" | "red" | "blue" | "zinc";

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
  cyan: [103, 232, 249],
  green: [110, 231, 183],
  amber: [245, 158, 11],
  violet: [196, 181, 253],
  red: [248, 113, 113],
  blue: [147, 197, 253],
  zinc: [113, 113, 122],
};

const TONE_BADGE_BG: Record<AccentTone, readonly [number, number, number]> = {
  cyan: [21, 94, 117],
  green: [20, 83, 45],
  amber: [120, 53, 15],
  violet: [76, 29, 149],
  red: [127, 29, 29],
  blue: [30, 58, 138],
  zinc: [39, 39, 42],
};

export const tui = {
  bold: (s: string) => wrapStyle("1", s),
  dim: (s: string) => wrapStyle("2", s),
  white: (s: string) => wrapRgb([228, 228, 231], s),
  red: (s: string) => wrapRgb(TONE_FG.red, s),
  green: (s: string) => wrapRgb(TONE_FG.green, s),
  yellow: (s: string) => wrapRgb(TONE_FG.amber, s),
  amber: (s: string) => wrapRgb(TONE_FG.amber, s),
  blue: (s: string) => wrapRgb(TONE_FG.blue, s),
  magenta: (s: string) => wrapRgb(TONE_FG.violet, s),
  violet: (s: string) => wrapRgb(TONE_FG.violet, s),
  cyan: (s: string) => wrapRgb(TONE_FG.cyan, s),
  peach: (s: string) => wrapRgb([253, 186, 116], s),
  gray: (s: string) => wrapRgb(TONE_FG.zinc, s),
  hairline: (s: string) => wrapRgb([63, 63, 70], s),
  tone: (tone: AccentTone, s: string) => wrapRgb(TONE_FG[tone], s),
  badge: (label: string, tone: AccentTone = "zinc") =>
    wrapRgb([244, 244, 245], ` ${label} `, TONE_BADGE_BG[tone], true),
  diffAdd: (s: string) => wrapRgb([134, 239, 172], s, [20, 48, 32]),
  diffDel: (s: string) => wrapRgb([252, 165, 165], s, [58, 24, 29]),
  diffHunk: (s: string) => wrapRgb(TONE_FG.violet, s, [39, 32, 62]),
};

export function formatClock(date = new Date()): string {
  return date.toTimeString().slice(0, 8);
}

export function formatElapsedHms(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(totalSec / 3600)).padStart(2, "0");
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
  const s = String(totalSec % 60).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

export interface TopTelemetryOptions {
  version?: string;
  hostLabel: string;
  online: boolean;
  model?: string | undefined;
  sessionLabel?: string;
  elapsedMs?: number;
  cols?: number;
}

/**
 * Renders the sleek single-line top status bar:
 * `7A v0.1.0 | gateway 127.0.0.1 ● | gemini-2.5-flash                       session 00:04:18`
 */
export function renderTopTelemetryBar(opts: TopTelemetryOptions): string {
  const cols = opts.cols ?? Math.max(60, defaultStdout.columns ?? 100);
  const sep = tui.hairline(" | ");
  const dot = opts.online ? tui.green("●") : tui.amber("○");
  const version = opts.version ?? "v0.1.0";

  const leftParts = [
    `${tui.bold(tui.white("7A"))} ${tui.gray(version)}`,
    `${tui.gray("gateway")} ${tui.white(opts.hostLabel)} ${dot}`,
    ...(opts.model ? [tui.white(opts.model.replace(/^[^/]+\//, ""))] : []),
  ];
  const left = leftParts.join(sep);

  const right = `${tui.gray(opts.sessionLabel ?? "session")} ${tui.white(formatElapsedHms(opts.elapsedMs ?? 0))}`;

  const gap = Math.max(2, cols - stripAnsi(left).length - stripAnsi(right).length);
  return `${left}${" ".repeat(gap)}${right}`;
}

export interface BoxRow {
  label: string;
  value: string;
}

/**
 * Renders a crisp sharp-cornered minimalist box (`┌─ Title ─┐`, `│ ... │`, `└─────┘`).
 */
export function renderBox(
  title: string,
  rows: Array<BoxRow | string>,
  footer?: string,
  accent: AccentTone = "zinc"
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

  const border = (s: string) => (accent === "zinc" ? tui.hairline(s) : tui.tone(accent, s));
  const titleColor = (s: string) =>
    accent === "zinc" ? tui.bold(tui.white(s)) : tui.bold(tui.tone(accent, s));

  const topDashCount = Math.max(2, innerWidth - titleVisible.length - 3);
  const top = border("┌─ ") + titleColor(title) + " " + border("─".repeat(topDashCount) + "┐");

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
    body.push(formatRow(tui.gray(footer)));
  }

  const bottom = border(`└${"─".repeat(innerWidth)}┘`);
  return [top, ...body, bottom].join("\n");
}

/**
 * Renders the sharp warm-amber Permission Required box shown in the thread:
 * ┌─ Permission Required ────────────────────────────────────────────────────┐
 * │ ⚠ PermissionService: Allow run_command ...? [y] once  [a] session  [N] deny │
 * └──────────────────────────────────────────────────────────────────────────┘
 */
export function renderPermissionBox(tool: string, args: unknown): string {
  const cols = Math.max(76, Math.min(110, (defaultStdout.columns ?? 100) - 2));
  const innerWidth = cols - 2;
  const rawArgStr =
    typeof args === "object" && args !== null && !Array.isArray(args)
      ? Object.values(args as Record<string, unknown>)
          .filter((v) => typeof v === "string" || typeof v === "number")
          .slice(0, 1)
          .map(String)[0] ?? JSON.stringify(args)
      : JSON.stringify(args);

  const hintsPlain = "[y] once  [a] session  [N] deny";
  const prefixPlain = `⚠ PermissionService: Allow ${tool} '`;
  const suffixPlain = `'? ${hintsPlain}`;
  const compactArg = rawArgStr.replace(/\s+/g, " ").trim();
  const maxArgLen = Math.max(8, innerWidth - 2 - prefixPlain.length - suffixPlain.length);
  const shownArg =
    compactArg.length > maxArgLen ? `${compactArg.slice(0, Math.max(0, maxArgLen - 3))}...` : compactArg;

  const linePlain = `${prefixPlain}${shownArg}${suffixPlain}`;
  const lineStyled = `${tui.amber("⚠")} ${tui.amber(`PermissionService: Allow ${tool}`)} ${tui.peach(`'${shownArg}'`)}? ${tui.white(hintsPlain)}`;
  const pad = Math.max(0, innerWidth - 2 - linePlain.length);

  const title = "Permission Required";
  const topDashes = Math.max(2, innerWidth - title.length - 3);
  const b = (s: string) => tui.amber(s);

  return [
    `${b("┌─ ")}${tui.bold(tui.amber(title))} ${b("─".repeat(topDashes) + "┐")}`,
    `${b("│")} ${lineStyled}${" ".repeat(pad)} ${b("│")}`,
    `${b(`└${"─".repeat(innerWidth)}┘`)}`,
  ].join("\n");
}

/**
 * Renders a user turn in the thread with a thin left accent bar:
 * │ ● USER — just now
 * │ <prompt>
 */
export function renderUserTurn(text: string, timeLabel = "just now"): string {
  const bar = tui.hairline("│");
  const header = `${bar} ${tui.gray("●")} ${tui.bold(tui.white("USER"))} ${tui.gray(`— ${timeLabel}`)}`;
  const body = text
    .split(/\r?\n/)
    .map((line) => `${bar} ${tui.white(line)}`)
    .join("\n");
  return `${header}\n${body}`;
}

/**
 * Renders an assistant header in the thread:
 * │ ◆ 7A — local agent
 */
export function renderAssistantHeader(subtitle = "local agent"): string {
  const bar = tui.hairline("│");
  return `${bar} ${tui.white("◆")} ${tui.bold(tui.white("7A"))} ${tui.gray(`— ${subtitle}`)}`;
}

/**
 * Renders a single indented tool step line inside the 7A turn:
 * │   ✓ read_file src/agent/agent-loop.ts · 14ms
 */
export function renderToolStep(
  status: "completed" | "failed",
  tool: string,
  summary?: string,
  durationMs?: number
): string {
  const bar = tui.hairline("│");
  const icon = status === "completed" ? tui.green("✓") : tui.red("✗");
  const name = status === "completed" ? tui.green(tool) : tui.red(tool);
  const summaryPart = summary ? ` ${tui.white(summary)}` : "";
  const durPart = durationMs !== undefined ? ` ${tui.gray(`· ${durationMs}ms`)}` : "";
  return `${bar}   ${icon} ${name}${summaryPart}${durPart}`;
}

/**
 * Renders a clean left-bordered response block matching the architectural thread layout.
 */
export function renderReplyBlock(
  title: string,
  body: string,
  meta?: string,
  accent: AccentTone = "zinc"
): string {
  const bar = accent === "zinc" ? tui.hairline("│") : tui.tone(accent, "│");
  const metaPart = meta ? ` ${tui.gray(`— ${meta}`)}` : "";
  const header = `${bar} ${tui.white("◆")} ${tui.bold(tui.white(title))}${metaPart}`;
  const lines = body.split(/\r?\n/).map((line) => `${bar} ${line}`);
  return [header, ...lines].join("\n");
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
          return tui.gray(`  ┌─ ${codeLang || "code"}`);
        }
        inCodeBlock = false;
        codeLang = "";
        return tui.gray("  └─");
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
        return tui.bold(tui.white(line.replace(/^#{1,3}\s+/, "")));
      }

      if (/^[-*]\s+/.test(trimmed)) {
        const indent = line.slice(0, line.indexOf(trimmed[0]!));
        const rest = trimmed.slice(2);
        const styledRest = rest
          .replace(/`([^`]+)`/g, (_, code: string) => tui.green(code))
          .replace(/\*\*([^*]+)\*\*/g, (_, boldText: string) => tui.bold(boldText));
        return `${indent}${tui.gray("•")} ${styledRest}`;
      }

      return line
        .replace(/`([^`]+)`/g, (_, code: string) => tui.green(code))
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
    this.stream.write(`\r\x1b[2K${tui.green(frame)} ${tui.dim(this.label)}${elapsedSuffix}`);
  }
}

/**
 * Formats a GatewayServer telemetry event into a clean timestamped daemon log line.
 */
export function formatGatewayLogLine(entry: GatewayLogEvent): string | null {
  const clock = tui.gray(formatClock());

  switch (entry.type) {
    case "client_connected":
      return null;
    case "client_authenticated":
      return `${clock}  ${tui.green("●")} ${tui.white("Client authenticated")}`;
    case "client_rejected":
      return `${clock}  ${tui.red("✗")} ${tui.red(`Client rejected (${entry.reason})`)}`;
    case "client_disconnected":
      return `${clock}  ${tui.gray("○")} ${tui.gray("Client disconnected")}`;
    case "confirmation_requested":
      return `${clock}  ${tui.amber("⚠")} ${tui.amber(`PermissionService: Allow ${entry.tool}?`)} ${tui.gray(`(${entry.sessionId})`)}`;
    case "confirmation_resolved":
      return `${clock}  ${entry.approved ? tui.green("✓ Approved") : tui.red("✗ Denied")} ${tui.gray("confirmation")}`;
    case "stop_requested":
      return `${clock}  ${tui.red("■")} ${tui.red(`KillSwitch triggered (${entry.sessionId ?? "global"})`)}`;
    case "agent_event": {
      const ev = entry.event;
      switch (ev.type) {
        case "turn_started":
          return `${clock}  ${tui.white("◆")} Turn started ${tui.gray(`(${ev.sessionId})`)}`;
        case "llm_request":
        case "assistant_delta":
          return null;
        case "llm_usage":
          return `${clock}    ${tui.gray(`↳ step ${ev.iteration}: ${ev.inputTokens} in / ${ev.outputTokens} out`)}`;
        case "tool_requested":
          return null;
        case "tool_started":
          return `${clock}    ${tui.gray("⋯")} ${tui.white(ev.tool)}${ev.summary ? ` ${tui.gray(ev.summary)}` : ""}`;
        case "tool_completed":
          return `${clock}    ${tui.green("✓")} ${tui.green(ev.tool)}${ev.summary ? ` ${tui.white(ev.summary)}` : ""} ${tui.gray(`· ${ev.durationMs}ms`)}`;
        case "tool_failed":
          return `${clock}    ${tui.red("✗")} ${tui.red(`${ev.tool} (${ev.error})`)} ${tui.gray(`· ${ev.durationMs}ms`)}`;
        case "memory_written":
          return `${clock}    ${tui.gray("↳ memory updated")} ${tui.white(ev.tool)}`;
        case "memory_retrieved":
          return null;
        case "turn_completed":
          return `${clock}  ${tui.green("✓")} ${tui.white("Turn completed")} ${tui.gray(`(${ev.iterations} step${ev.iterations === 1 ? "" : "s"})`)}`;
        case "turn_failed":
          return `${clock}  ${tui.red("✗")} ${tui.red(`Turn failed: ${ev.error}`)}`;
      }
    }
  }
}

export interface InputViewport {
  text: string;
  cursorColOffset: number;
}

/**
 * Computes a horizontally scrolled slice of the input buffer so long prompts fit cleanly.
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

export const SLASH_COMMAND_LIST = [
  "/help",
  "/status",
  "/tools",
  "/history",
  "/session",
  "/select",
  "/clear",
  "/stop",
  "/exit",
] as const;

export function autocompleteSlashCommand(buffer: string): string | null {
  if (!buffer.startsWith("/") || buffer.includes(" ")) return null;
  const matches = SLASH_COMMAND_LIST.filter((cmd) => cmd.startsWith(buffer));
  if (matches.length === 1) {
    return matches[0]!;
  }
  return null;
}

/**
 * Wraps a single (possibly ANSI-styled) terminal line to fit inside `maxCols` visible columns
 * so alternate-screen viewport rendering never overflows or shifts pinned headers/inputs.
 */
export function wrapAnsiLine(line: string, maxCols: number): string[] {
  const limit = Math.max(4, maxCols);
  if (stripAnsi(line).length <= limit) return [line];

  const out: string[] = [];
  let current = "";
  let visibleLen = 0;
  let i = 0;

  while (i < line.length) {
    if (line[i] === "\x1b") {
      const m = /^\x1b\[[0-9;]*m/.exec(line.slice(i));
      if (m) {
        current += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (visibleLen >= limit) {
      out.push(current + (isColorEnabled() ? "\x1b[0m" : ""));
      current = "";
      visibleLen = 0;
    }
    current += line[i]!;
    visibleLen++;
    i++;
  }
  if (current || out.length === 0) {
    out.push(current);
  }
  return out;
}

export interface BottomPromptOptions {
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  onSubmit: (line: string) => void;
  onInterrupt: () => void;
  onClear?: () => void;
  onPalette?: () => void;
  onHelp?: () => void;
  onSettings?: () => void;
  sessionId: string;
  model?: string | undefined;
  wsUrl: string;
}

/**
 * Full-viewport Alternate Screen TUI (`\x1b[?1049h`):
 *  - Rows 1..2:   Pinned Top Bar (`7A | gateway | model ... session HH:MM:SS`)
 *  - Rows 3..H-4: Virtual scrollable thread viewport (Mouse wheel + PgUp/PgDn + Ctrl/Shift+Up/Dn)
 *  - Rows H-3..H: Pinned hairline divider + `> _` input prompt + shortcut bar
 * Mouse wheel scroll is enabled by default (`\x1b[?1000h\x1b[?1006h`); hold Shift+Drag to select
 * text anytime or press `^Y` / `/select` to toggle Select Mode for drag-highlighting without Shift.
 */
export class BottomPromptTui {
  private readonly inStream: NodeJS.ReadStream;
  private readonly outStream: NodeJS.WriteStream;
  private readonly feedLines: string[] = [];
  private scrollOffset = 0;
  private buffer = "";
  private cursorPos = 0;
  private history: string[] = [];
  private historyIdx = -1;
  private mounted = false;
  private mouseScrollEnabled = true;
  private busy = false;
  private busyLabel = "";
  private busyStartedAt = 0;
  private confirmationMode = false;
  private spinnerIdx = 0;
  private spinnerTimer: NodeJS.Timeout | null = null;
  private clockTimer: NodeJS.Timeout | null = null;
  private readonly connectedAt = Date.now();
  private sessionId: string;
  private model: string | undefined;
  private readonly wsUrl: string;

  private readonly onDataBound = (chunk: Buffer | string) => this.handleKeyChunk(chunk);
  private readonly onResizeBound = () => this.renderAll();
  private readonly onProcessExitBound = () => {
    if (this.mounted) {
      this.outStream.write("\x1b[?1000l\x1b[?1006l\x1b[?1049l");
    }
  };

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

  get currentScrollOffset(): number {
    return this.scrollOffset;
  }

  get isMouseScrollEnabled(): boolean {
    return this.mouseScrollEnabled;
  }

  private get dims(): { rows: number; cols: number; feedHeight: number } {
    const rows = Math.max(14, this.outStream.rows ?? 30);
    const cols = Math.max(54, this.outStream.columns ?? 100);
    return { rows, cols, feedHeight: Math.max(4, rows - 6) };
  }

  mount(): void {
    if (this.mounted) return;
    this.mounted = true;
    this.mouseScrollEnabled = true;

    // Enter alternate screen + SGR mouse wheel tracking (`^Y` toggles Select Mode; `Shift+Drag` selects anytime)
    this.outStream.write("\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[2J\x1b[H");
    if (typeof this.inStream.setRawMode === "function") {
      this.inStream.setRawMode(true);
    }
    this.inStream.resume();
    this.inStream.setEncoding("utf-8");
    this.inStream.on("data", this.onDataBound);
    this.outStream.on("resize", this.onResizeBound);
    process.once("exit", this.onProcessExitBound);

    this.clockTimer = setInterval(() => {
      if (this.mounted) {
        this.drawTopBarOnly();
      }
    }, 1_000);
    this.clockTimer.unref();

    this.renderAll();
  }

  unmount(): void {
    if (!this.mounted) return;
    this.mounted = false;

    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    if (this.clockTimer) {
      clearInterval(this.clockTimer);
      this.clockTimer = null;
    }

    this.inStream.off("data", this.onDataBound);
    this.outStream.off("resize", this.onResizeBound);
    process.off("exit", this.onProcessExitBound);
    if (typeof this.inStream.setRawMode === "function") {
      this.inStream.setRawMode(false);
    }
    this.inStream.pause();

    // Disable mouse tracking and exit alternate screen cleanly
    this.outStream.write("\x1b[?1000l\x1b[?1006l\x1b[?1049l");
  }

  /**
   * Toggles between Mouse Wheel Scroll mode and native Drag-to-Select mode.
   * Returns `true` when Select Mode is active (mouse tracking disabled).
   */
  toggleSelectMode(forceSelect?: boolean): boolean {
    const nextSelectMode = forceSelect !== undefined ? forceSelect : this.mouseScrollEnabled;
    this.mouseScrollEnabled = !nextSelectMode;
    if (this.mounted) {
      this.outStream.write(
        this.mouseScrollEnabled ? "\x1b[?1000h\x1b[?1006h" : "\x1b[?1000l\x1b[?1006l"
      );
      this.drawBottomDockOnly();
    }
    return !this.mouseScrollEnabled;
  }

  clearFeed(): void {
    this.feedLines.length = 0;
    this.scrollOffset = 0;
    if (this.mounted) this.renderAll();
  }

  printFeed(text: string): void {
    if (!this.mounted) {
      console.log(text);
      return;
    }
    const prevWrappedCount = this.scrollOffset > 0 ? this.getWrappedLines(this.dims.cols).length : 0;
    const lines = text.split(/\r?\n/);
    this.feedLines.push(...lines);
    if (this.feedLines.length > 4000) {
      this.feedLines.splice(0, this.feedLines.length - 4000);
    }
    if (this.scrollOffset > 0) {
      const nextWrappedCount = this.getWrappedLines(this.dims.cols).length;
      this.scrollOffset = Math.max(0, this.scrollOffset + (nextWrappedCount - prevWrappedCount));
    }
    this.renderAll();
  }

  setStatus(meta: { sessionId?: string; model?: string }): void {
    if (meta.sessionId !== undefined) this.sessionId = meta.sessionId;
    if (meta.model !== undefined) this.model = meta.model;
    if (this.mounted) this.renderAll();
  }

  setBusy(busy: boolean, label = "Thinking..."): void {
    this.busy = busy;
    this.busyLabel = label;

    if (busy) {
      if (!this.busyStartedAt) this.busyStartedAt = Date.now();
      if (!this.spinnerTimer) {
        this.spinnerTimer = setInterval(() => {
          this.spinnerIdx++;
          this.drawBottomDockOnly();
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

    if (this.mounted) this.drawBottomDockOnly();
  }

  setConfirmationMode(active: boolean): void {
    this.confirmationMode = active;
    if (this.mounted) this.drawBottomDockOnly();
  }

  clearInput(): void {
    this.buffer = "";
    this.cursorPos = 0;
    this.historyIdx = -1;
    if (this.mounted) this.drawBottomDockOnly();
  }

  private scrollBy(delta: number): void {
    const { cols, feedHeight } = this.dims;
    const wrapped = this.getWrappedLines(cols);
    const maxScroll = Math.max(0, wrapped.length - feedHeight);
    const next = Math.max(0, Math.min(maxScroll, this.scrollOffset + delta));
    if (next !== this.scrollOffset) {
      this.scrollOffset = next;
      this.renderAll();
    }
  }

  private scrollToEdge(edge: "top" | "bottom"): void {
    const { cols, feedHeight } = this.dims;
    const maxScroll = Math.max(0, this.getWrappedLines(cols).length - feedHeight);
    const next = edge === "top" ? maxScroll : 0;
    if (next !== this.scrollOffset) {
      this.scrollOffset = next;
      this.renderAll();
    }
  }

  private getWrappedLines(cols: number): string[] {
    const out: string[] = [];
    for (const raw of this.feedLines) {
      const parts = wrapAnsiLine(raw, cols - 1);
      out.push(...parts);
    }
    return out;
  }

  private hostOnly(): string {
    return this.wsUrl.replace(/^wss?:\/\//, "").replace(/:\d+$/, "");
  }

  private renderTopBarString(cols: number): string {
    return renderTopTelemetryBar({
      hostLabel: this.hostOnly(),
      online: true,
      model: this.model,
      sessionLabel: this.sessionId,
      elapsedMs: Date.now() - this.connectedAt,
      cols,
    });
  }

  private buildBottomDockSequences(): { seq: string; promptRow: number; cursorCol: number } {
    const { rows, cols } = this.dims;
    const divider = tui.hairline("─".repeat(cols));

    let botDivider: string;
    if (this.confirmationMode) {
      const tag = ` ${tui.amber("⚠ Confirmation required — type y or n + Enter")} `;
      const rest = Math.max(2, cols - stripAnsi(tag).length - 2);
      botDivider = `${tui.amber("──")}${tag}${tui.amber("─".repeat(rest))}`;
    } else if (!this.mouseScrollEnabled) {
      const tag = ` ${tui.amber("SELECT MODE — drag to copy")} ${tui.gray("(^Y or Esc for wheel scroll)")} `;
      const rest = Math.max(2, cols - stripAnsi(tag).length - 2);
      botDivider = `${tui.amber("──")}${tag}${tui.amber("─".repeat(rest))}`;
    } else if (this.busy) {
      const frame = SPINNER_FRAMES[this.spinnerIdx % SPINNER_FRAMES.length]!;
      const elapsedSec = (Date.now() - this.busyStartedAt) / 1000;
      const elapsed = elapsedSec >= 1 ? tui.gray(` (${elapsedSec.toFixed(1)}s)`) : "";
      const tag = ` ${tui.green(frame)} ${tui.dim(this.busyLabel)}${elapsed} `;
      const rest = Math.max(2, cols - stripAnsi(tag).length - 2);
      botDivider = `${tui.hairline("──")}${tag}${tui.hairline("─".repeat(rest))}`;
    } else if (this.scrollOffset > 0) {
      const tag = ` ${tui.amber(`↑ ${this.scrollOffset} lines above`)} ${tui.gray("(Wheel / PgDn to scroll)")} `;
      const rest = Math.max(2, cols - stripAnsi(tag).length - 2);
      botDivider = `${tui.hairline("──")}${tag}${tui.hairline("─".repeat(rest))}`;
    } else {
      botDivider = divider;
    }

    const promptPlain = this.confirmationMode ? "y/N > " : "> ";
    const promptStyled = this.confirmationMode
      ? `${tui.amber("y/N >")} `
      : `${tui.bold(tui.white(">"))} `;
    const maxInputCols = Math.max(10, cols - promptPlain.length - 1);

    let renderedInput: string;
    let cursorCol: number;
    if (this.buffer.length === 0) {
      const hint = this.confirmationMode ? "y to approve, n to deny..." : "_";
      renderedInput = tui.gray(hint);
      cursorCol = promptPlain.length + 1;
    } else {
      const vp = computeInputViewport(this.buffer, this.cursorPos, maxInputCols);
      renderedInput = tui.white(vp.text);
      cursorCol = promptPlain.length + vp.cursorColOffset + 1;
    }

    const sc = (key: string, label: string) => `${tui.white(key)} ${tui.gray(label)}`;
    const shortcuts = [
      sc("^C", this.busy ? "KillSwitch" : "Stop/Exit"),
      sc("^K", "Commands"),
      sc("Tab", "Complete"),
      sc("^G", "Help"),
      sc("PgUp/Dn", "Scroll"),
      sc("^Y", this.mouseScrollEnabled ? "Select" : "Wheel"),
    ].join("   ");

    const rTopDiv = rows - 3;
    const rPrompt = rows - 2;
    const rBotDiv = rows - 1;
    const rFoot = rows;
    const lowerDivider = this.confirmationMode ? tui.amber("─".repeat(cols)) : divider;

    const seq =
      `\x1b[${rTopDiv};1H\x1b[2K${botDivider}` +
      `\x1b[${rPrompt};1H\x1b[2K${promptStyled}${renderedInput}` +
      `\x1b[${rBotDiv};1H\x1b[2K${lowerDivider}` +
      `\x1b[${rFoot};1H\x1b[2K${shortcuts}`;

    return { seq, promptRow: rPrompt, cursorCol };
  }

  private drawTopBarOnly(): void {
    if (!this.mounted) return;
    const { cols, rows } = this.dims;
    const topBar = this.renderTopBarString(cols);
    const { promptRow, cursorCol } = this.buildBottomDockSequences();
    if (promptRow <= rows) {
      this.outStream.write(`\x1b[1;1H\x1b[2K${topBar}\x1b[${promptRow};${cursorCol}H`);
    }
  }

  private drawBottomDockOnly(): void {
    if (!this.mounted) return;
    const { seq, promptRow, cursorCol } = this.buildBottomDockSequences();
    this.outStream.write(`${seq}\x1b[${promptRow};${cursorCol}H`);
  }

  private renderAll(): void {
    if (!this.mounted) return;
    const { cols, feedHeight } = this.dims;
    const topBar = this.renderTopBarString(cols);
    const divider = tui.hairline("─".repeat(cols));

    const wrapped = this.getWrappedLines(cols);
    const maxScroll = Math.max(0, wrapped.length - feedHeight);
    this.scrollOffset = Math.min(this.scrollOffset, maxScroll);

    const endIdx = wrapped.length - this.scrollOffset;
    const startIdx = Math.max(0, endIdx - feedHeight);
    const slice = wrapped.slice(startIdx, endIdx);

    let feedBuf = "";
    for (let i = 0; i < feedHeight; i++) {
      const row = 3 + i;
      const content = slice[i] ?? "";
      feedBuf += `\x1b[${row};1H\x1b[2K${content}`;
    }

    const { seq, promptRow, cursorCol } = this.buildBottomDockSequences();

    this.outStream.write(
      `\x1b[?25l` +
        `\x1b[1;1H\x1b[2K${topBar}` +
        `\x1b[2;1H\x1b[2K${divider}` +
        feedBuf +
        seq +
        `\x1b[${promptRow};${cursorCol}H` +
        `\x1b[?25h`
    );
  }

  private handleKeyChunk(chunk: Buffer | string): void {
    let data = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
    data = data.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "");

    let i = 0;
    while (i < data.length) {
      const ch = data[i]!;

      // SGR Mouse tracking (\x1b[<btn;x;yM or m)
      if (ch === "\x1b" && data.slice(i).startsWith("\x1b[<")) {
        const m = /^\x1b\[<(\d+);\d+;\d+[Mm]/.exec(data.slice(i));
        if (m) {
          const btn = Number(m[1]);
          if ((btn & 64) !== 0) {
            this.scrollBy((btn & 1) === 0 ? 3 : -3);
          }
          i += m[0].length;
          continue;
        }
      }

      if (ch === "\x03") {
        this.options.onInterrupt();
        return;
      }

      if (ch === "\x19") {
        this.toggleSelectMode();
        i++;
        continue;
      }

      if (ch === "\x0b") {
        this.options.onPalette?.();
        return;
      }

      if (ch === "\x07") {
        this.options.onHelp?.();
        return;
      }

      if (ch === "\x13") {
        this.options.onSettings?.();
        return;
      }

      if (ch === "\x0c") {
        this.options.onClear?.();
        i++;
        continue;
      }

      if (ch === "\x15") {
        this.buffer = "";
        this.cursorPos = 0;
        i++;
        continue;
      }

      if (ch === "\t") {
        const completed = autocompleteSlashCommand(this.buffer);
        if (completed) {
          this.buffer = completed;
          this.cursorPos = completed.length;
        }
        i++;
        continue;
      }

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
        this.scrollOffset = 0;
        this.drawBottomDockOnly();
        this.options.onSubmit(line);
        if (ch === "\r" && data[i + 1] === "\n") i++;
        i++;
        continue;
      }

      if (ch === "\x7f" || ch === "\x08") {
        if (this.cursorPos > 0) {
          this.buffer =
            this.buffer.slice(0, this.cursorPos - 1) + this.buffer.slice(this.cursorPos);
          this.cursorPos--;
        }
        i++;
        continue;
      }

      if (ch === "\x1b") {
        const rest = data.slice(i);
        // Bare Escape exits Select Mode back to Mouse Wheel Scroll mode
        if (rest.length === 1) {
          if (!this.mouseScrollEnabled) {
            this.toggleSelectMode(false);
          }
          i++;
          continue;
        }
        // PgUp / PgDn scrolling
        if (rest.startsWith("\x1b[5~")) {
          const { feedHeight } = this.dims;
          this.scrollBy(Math.max(3, Math.floor(feedHeight / 2)));
          i += 4;
          continue;
        }
        if (rest.startsWith("\x1b[6~")) {
          const { feedHeight } = this.dims;
          this.scrollBy(-Math.max(3, Math.floor(feedHeight / 2)));
          i += 4;
          continue;
        }
        // Shift/Alt/Ctrl + Up/Down scrolling & Ctrl+Home/End jump
        const modArrow = /^\x1b\[1;[235678]([AB])/.exec(rest);
        if (modArrow) {
          this.scrollBy(modArrow[1] === "A" ? 3 : -3);
          i += modArrow[0].length;
          continue;
        }
        if (rest.startsWith("\x1b[1;5H")) {
          this.scrollToEdge("top");
          i += 6;
          continue;
        }
        if (rest.startsWith("\x1b[1;5F")) {
          this.scrollToEdge("bottom");
          i += 6;
          continue;
        }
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
        const match = /^\x1b\[[0-9;]*[A-Za-z~]/.exec(rest);
        i += match ? match[0].length : 1;
        continue;
      }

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

      if (ch >= " ") {
        this.buffer =
          this.buffer.slice(0, this.cursorPos) + ch + this.buffer.slice(this.cursorPos);
        this.cursorPos++;
      }
      i++;
    }

    this.drawBottomDockOnly();
  }
}
