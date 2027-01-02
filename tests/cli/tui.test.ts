import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  BottomPromptTui,
  autocompleteSlashCommand,
  computeInputViewport,
  formatGatewayLogLine,
  renderAssistantHeader,
  renderBox,
  renderPermissionBox,
  renderReplyBlock,
  renderToolStep,
  renderTopTelemetryBar,
  renderUserTurn,
  stripAnsi,
  wrapAnsiLine,
} from "../../src/cli/tui.js";

describe("7A Minimal Architectural Terminal UI", () => {
  it("renderBox renders sharp hairline box cards with footer divider", () => {
    const box = renderBox(
      "7A Daemon — local gateway",
      [
        { label: "Gateway", value: "● online  ws://127.0.0.1:7171" },
        { label: "Model", value: "gemini/gemini-2.5-flash" },
      ],
      "^C Shutdown   7a chat"
    );

    const plain = stripAnsi(box);
    const lines = plain.split("\n");
    expect(lines[0]?.startsWith("┌─ 7A Daemon — local gateway")).toBe(true);
    expect(lines.some((l) => l.startsWith("├──"))).toBe(true);
    expect(lines[lines.length - 1]?.startsWith("└──")).toBe(true);
    expect(plain).toContain("ws://127.0.0.1:7171");
    expect(plain).toContain("^C Shutdown");
    const widths = new Set(lines.map((l) => l.length));
    expect(widths.size).toBe(1);
  });

  it("renders top telemetry bar, thread turns, tool steps, and permission prompt box", () => {
    const top = stripAnsi(
      renderTopTelemetryBar({
        hostLabel: "127.0.0.1",
        online: true,
        model: "gemini/gemini-2.5-flash",
        sessionLabel: "session",
        elapsedMs: 258_000,
        cols: 100,
      })
    );
    expect(top).toContain("7A v0.1.0");
    expect(top).toContain("gateway 127.0.0.1 ●");
    expect(top).toContain("gemini-2.5-flash");
    expect(top).toContain("session 00:04:18");
    expect(top).not.toContain("CPU");
    expect(top).not.toContain("RAM");
    expect(top).not.toContain("budget");

    const wrapped = wrapAnsiLine("abcdefghij1234567890", 10);
    expect(wrapped).toEqual(["abcdefghij", "1234567890"]);

    const userTurn = stripAnsi(renderUserTurn("Check agent-loop.ts"));
    expect(userTurn).toContain("│ ● USER — just now");
    expect(userTurn).toContain("│ Check agent-loop.ts");

    expect(stripAnsi(renderAssistantHeader())).toBe("│ ◆ 7A — local agent");
    expect(stripAnsi(renderToolStep("completed", "read_file", "src/index.ts", 14))).toBe(
      "│   ✓ read_file src/index.ts · 14ms"
    );

    const permBox = stripAnsi(renderPermissionBox("run_command", { command: "npm test" }));
    expect(permBox).toContain("┌─ Permission Required");
    expect(permBox).toContain(
      "⚠ PermissionService: Allow run_command 'npm test'? [y] once  [a] session  [N] deny"
    );
    expect(permBox).toContain("└──");
  });

  it("renderReplyBlock, viewport slicing, and Tab slash autocomplete work cleanly", () => {
    const block = stripAnsi(renderReplyBlock("7A", "Line 1\nLine 2", "local agent"));
    expect(block).toContain("│ ◆ 7A — local agent");
    expect(block).toContain("│ Line 1");
    expect(block).toContain("│ Line 2");

    const vp = computeInputViewport("0123456789abcdefghij", 19, 10);
    expect(vp.text.length).toBe(10);
    expect(vp.cursorColOffset).toBe(9);

    expect(autocompleteSlashCommand("/to")).toBe("/tools");
    expect(autocompleteSlashCommand("/hi")).toBe("/history");
    expect(autocompleteSlashCommand("/s")).toBeNull();
  });

  it("formatGatewayLogLine formats live agent and gateway events cleanly", () => {
    expect(formatGatewayLogLine({ type: "client_connected" })).toBeNull();
    expect(stripAnsi(formatGatewayLogLine({ type: "client_authenticated" }) ?? "")).toContain(
      "Client authenticated"
    );
    expect(
      stripAnsi(
        formatGatewayLogLine({
          type: "agent_event",
          event: {
            type: "tool_completed",
            sessionId: "s_default",
            runId: "r_1",
            tool: "get_system_info",
            durationMs: 4,
          },
        }) ?? ""
      )
    ).toContain("get_system_info · 4ms");
  });

  it("BottomPromptTui supports mouse wheel, keyboard scroll, and ^Y Select Mode toggle", () => {
    const input = new PassThrough() as unknown as NodeJS.ReadStream & { setRawMode?: (v: boolean) => void };
    input.setRawMode = () => {};
    const outputChunks: string[] = [];
    const output = new PassThrough() as unknown as NodeJS.WriteStream & { rows: number; columns: number };
    output.rows = 16;
    output.columns = 80;
    output.on("data", (d: Buffer | string) => outputChunks.push(d.toString()));

    const tuiDock = new BottomPromptTui({
      input,
      output,
      sessionId: "s_test",
      model: "gemini/gemini-2.5-flash",
      wsUrl: "ws://127.0.0.1:7171",
      onSubmit: () => {},
      onInterrupt: () => {},
    });

    tuiDock.mount();
    expect(outputChunks.join("")).toContain("\x1b[?1049h\x1b[?1000h\x1b[?1006h");

    // Feed 30 lines so viewport (feedHeight = 10) has 20 scrollable lines
    tuiDock.printFeed(Array.from({ length: 30 }, (_, idx) => `Line ${idx + 1}`).join("\n"));
    expect(tuiDock.currentScrollOffset).toBe(0);

    // SGR mouse wheel up (\x1b[<64;10;10M) scrolls up 3 lines
    input.emit("data", "\x1b[<64;10;10M");
    expect(tuiDock.currentScrollOffset).toBe(3);

    // Shift+Up scrolls up 3 more, PgDn scrolls back down
    input.emit("data", "\x1b[1;2A");
    expect(tuiDock.currentScrollOffset).toBe(6);
    input.emit("data", "\x1b[6~");
    expect(tuiDock.currentScrollOffset).toBe(1);

    // Ctrl+Home / Ctrl+End jump to top & bottom
    input.emit("data", "\x1b[1;5H");
    expect(tuiDock.currentScrollOffset).toBe(20);
    input.emit("data", "\x1b[1;5F");
    expect(tuiDock.currentScrollOffset).toBe(0);

    // ^Y toggles Select Mode (disables mouse capture), Esc restores mouse wheel
    outputChunks.length = 0;
    input.emit("data", "\x19");
    expect(tuiDock.isMouseScrollEnabled).toBe(false);
    expect(outputChunks.join("")).toContain("\x1b[?1000l\x1b[?1006l");
    expect(stripAnsi(outputChunks.join(""))).toContain("SELECT MODE");

    outputChunks.length = 0;
    input.emit("data", "\x1b");
    expect(tuiDock.isMouseScrollEnabled).toBe(true);
    expect(outputChunks.join("")).toContain("\x1b[?1000h\x1b[?1006h");

    outputChunks.length = 0;
    tuiDock.unmount();
    expect(outputChunks.join("")).toContain("\x1b[?1000l\x1b[?1006l\x1b[?1049l");
  });
});
