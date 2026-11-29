import { describe, expect, it } from "vitest";
import { parseClientFrame } from "../../src/daemon/protocol.js";
import { AppError } from "../../src/errors/app-error.js";

describe("parseClientFrame", () => {
  it("parses valid auth, message, and stop frames", () => {
    const message = parseClientFrame(JSON.stringify({ type: "message", sessionId: "s_01", text: "Hi" }));
    const stop = parseClientFrame(JSON.stringify({ type: "stop" }));
    const auth = parseClientFrame(JSON.stringify({ type: "auth", token: "secret-123" }));
    expect(auth).toEqual({ type: "auth", token: "secret-123" });
    expect(message).toEqual({ type: "message", sessionId: "s_01", text: "Hi" });
    expect(stop).toEqual({ type: "stop" });
    // TODO: Test a valid "message" frame ({ type: "message", sessionId: "s_01", text: "Hi" })
    // TODO: Test a valid "stop" frame ({ type: "stop" } or with sessionId)
  });

  it("throws VALIDATION_ERROR AppError on malformed JSON", () => {
    expect(() => parseClientFrame("{bad json")).toThrow(AppError);

    try {
      parseClientFrame("{bad json");
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe("VALIDATION_ERROR");
      expect((err as AppError).statusCode).toBe(400);
    }
  });

  it("throws VALIDATION_ERROR AppError on unknown frame type or empty text", () => {
    expect(() => parseClientFrame('{"type":"hack"}')).toThrow(AppError);
    expect(()=> parseClientFrame('{"type": "message", "sessionId": "s_01", text: "" }')).toThrow(AppError);
    // TODO: Assert that empty text in a message frame:
    // JSON.stringify({ type: "message", sessionId: "s_01", text: "" })
    // also throws AppError with code "VALIDATION_ERROR"
  });
});