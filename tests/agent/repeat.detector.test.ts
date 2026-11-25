import { describe, expect, it } from "vitest";
import { RepeatDetector } from "../../src/agent/repeat-detector.js";

describe("RepeatDetector", () => {
  it("triggers only on the 3rd identical consecutive tool call", () => {
    const detector = new RepeatDetector(3);

    expect(detector.record("open_app", { app: "chrome" })).toBe(false);
    expect(detector.record("open_app", { app: "chrome" })).toBe(false);
    expect(detector.record("open_app", { app: "chrome" })).toBe(true);
  });

  it("resets the streak when tool name or arguments change", () => {
    const detector = new RepeatDetector(3);

    expect(detector.record("open_app", { app: "chrome" })).toBe(false);
    expect(detector.record("open_app", { app: "chrome" })).toBe(false);
    expect(detector.record("open_app", { app: "code" })).toBe(false);
    expect(detector.record("open_app", { app: "code" })).toBe(false);
  });
});