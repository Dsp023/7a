import { describe, expect, it } from "vitest";
import {
  formatQuotaTelemetry,
  parseConfirmationDecision,
} from "../../src/channels/cli.channel.js";
import { renderPermissionBox } from "../../src/cli/tui.js";

describe("Phase 5 TUI helpers and thin-client controls", () => {
  it("parses Approve / Deny / Session Allow responses deterministically", () => {
    expect(parseConfirmationDecision("y")).toEqual({ approved: true, scope: "once" });
    expect(parseConfirmationDecision("yes")).toEqual({ approved: true, scope: "once" });
    expect(parseConfirmationDecision("a")).toEqual({ approved: true, scope: "session" });
    expect(parseConfirmationDecision("allow")).toEqual({ approved: true, scope: "session" });
    expect(parseConfirmationDecision("s")).toEqual({ approved: true, scope: "session" });
    expect(parseConfirmationDecision("session")).toEqual({ approved: true, scope: "session" });
    expect(parseConfirmationDecision("n")).toEqual({ approved: false, scope: "once" });
    expect(parseConfirmationDecision("")).toEqual({ approved: false, scope: "once" });
  });

  it("renders inline Approve / Deny / Session Allow hints in permission box", () => {
    const box = renderPermissionBox("run_command", { command: "ls -la" });
    expect(box).toContain("run_command");
    expect(box).toContain("[y] once");
    expect(box).toContain("[a] session");
    expect(box).toContain("[N] deny");
  });

  it("formats live QuotaGuard token and provider readout without currency fields", () => {
    const summary = formatQuotaTelemetry({
      inputTokens: 1200,
      outputTokens: 350,
      cachedInputTokens: 400,
      requests: 3,
      provider: "anthropic",
    });
    expect(summary).toContain("1,550 tok");
    expect(summary).toContain("400 cached");
    expect(summary).toContain("3 req");
    expect(summary).toContain("anthropic");
    expect(summary).not.toMatch(/\$|INR|USD|cost|price/i);
  });
});
