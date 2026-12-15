import { describe, expect, it } from "vitest";
import {
  computeInputViewport,
  formatGatewayLogLine,
  renderBox,
  renderHeroTitle,
  renderReplyBlock,
  stripAnsi,
} from "../../src/cli/tui.js";

describe("7A Terminal UI Helpers", () => {
  it("renderBox renders aligned rounded Unicode box cards with footer divider", () => {
    const box = renderBox(
      "7A Gateway Daemon",
      [
        { label: "Status", value: "● ONLINE  ws://127.0.0.1:7171" },
        { label: "Primary LLM", value: "gemini/gemini-2.5-flash" },
      ],
      "Press Ctrl+C to stop"
    );

    const plain = stripAnsi(box);
    const lines = plain.split("\n");
    expect(lines[0]?.startsWith("╭─ 7A Gateway Daemon")).toBe(true);
    expect(lines.some((l) => l.startsWith("├──"))).toBe(true);
    expect(lines[lines.length - 1]?.startsWith("╰──")).toBe(true);
    expect(plain).toContain("ws://127.0.0.1:7171");
    expect(plain).toContain("Press Ctrl+C to stop");
    // All box lines share the same outer width
    const widths = new Set(lines.map((l) => l.length));
    expect(widths.size).toBe(1);
  });

  it("renderReplyBlock frames multi-line answers cleanly without right-edge clipping", () => {
    const block = stripAnsi(renderReplyBlock("7A", "Line 1\nLine 2", "gemini/gemini-2.5-flash"));
    expect(block).toContain("╭─");
    expect(block).toContain("7A");
    expect(block).toContain("gemini/gemini-2.5-flash");
    expect(block).toContain("│ Line 1");
    expect(block).toContain("│ Line 2");
    expect(block).toContain("╰─");
  });

  it("supports different card accent themes and diff helpers cleanly", () => {
    const amberCard = stripAnsi(renderBox("Confirm", ["Check"], undefined, "amber"));
    expect(amberCard).toContain("╭─ Confirm");
    expect(amberCard).toContain("│ Check");
  });

  it("renders hero banner and slices long bottom input viewports cleanly", () => {
    const hero = stripAnsi(renderHeroTitle("Gateway Console"));
    expect(hero).toContain("Local-First Autonomous Agent");
    expect(hero).toContain("Gateway Console");

    const vp = computeInputViewport("0123456789abcdefghij", 19, 10);
    expect(vp.text.length).toBe(10);
    expect(vp.cursorColOffset).toBe(9);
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
    ).toContain("get_system_info (4ms)");
  });
});
