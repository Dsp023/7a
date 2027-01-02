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

  it("canonicalizes nested object keys so reordered args match", () => {
    const detector = new RepeatDetector(3);

    expect(detector.record("search", { b: 2, a: { y: 1, x: 0 } })).toBe(false);
    expect(detector.record("search", { a: { x: 0, y: 1 }, b: 2 })).toBe(false);
    expect(detector.record("search", { b: 2, a: { x: 0, y: 1 } })).toBe(true);
  });

  it("emits a warning nudge before hard-abort on consecutive repeats and A->B->A->B oscillation", () => {
    const consecutive = new RepeatDetector(3);
    expect(consecutive.inspect("read_file", { path: "a.ts" }).action).toBe("ok");
    expect(consecutive.inspect("read_file", { path: "a.ts" }).action).toBe("warn");
    expect(consecutive.inspect("read_file", { path: "a.ts" }).action).toBe("abort");

    const oscillating = new RepeatDetector(3);
    expect(oscillating.inspect("tool_a", { id: 1 }).action).toBe("ok");
    expect(oscillating.inspect("tool_b", { id: 2 }).action).toBe("ok");
    expect(oscillating.inspect("tool_a", { id: 1 }).action).toBe("ok");
    const oscWarn = oscillating.inspect("tool_b", { id: 2 });
    expect(oscWarn.action).toBe("warn");
    expect(oscWarn.reason).toBe("oscillation");
    const oscAbort = oscillating.inspect("tool_a", { id: 1 });
    expect(oscAbort.action).toBe("abort");
    expect(oscAbort.reason).toBe("oscillation");
  });
});