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
    expect(() =>
      parseClientFrame(JSON.stringify({ type: "message", sessionId: "s_01", text: "" }))
    ).toThrow(AppError);
  });

  it("enforces strict sessionId allowlist and max message text length", () => {
    for (const badId of ["cron:abc", "../escape", "has space", "a".repeat(65), "semi;colon"]) {
      expect(() =>
        parseClientFrame(JSON.stringify({ type: "message", sessionId: badId, text: "hi" }))
      ).toThrow(AppError);
      expect(() =>
        parseClientFrame(JSON.stringify({ type: "history", sessionId: badId }))
      ).toThrow(AppError);
      expect(() =>
        parseClientFrame(JSON.stringify({ type: "stop", sessionId: badId }))
      ).toThrow(AppError);
    }

    expect(() =>
      parseClientFrame(
        JSON.stringify({ type: "message", sessionId: "s_valid-01", text: "x".repeat(32_769) })
      )
    ).toThrow(AppError);
    expect(
      parseClientFrame(
        JSON.stringify({ type: "message", sessionId: "cron_abc123", text: "ok" })
      )
    ).toEqual({ type: "message", sessionId: "cron_abc123", text: "ok" });
  });

  it("parses tools_list requestId and pending memory review frames", () => {
    expect(parseClientFrame(JSON.stringify({ type: "tools_list", requestId: "req_1" }))).toEqual({
      type: "tools_list",
      requestId: "req_1",
    });
    expect(
      parseClientFrame(JSON.stringify({ type: "pending_list", requestId: "req_2" }))
    ).toEqual({ type: "pending_list", requestId: "req_2" });
    expect(
      parseClientFrame(
        JSON.stringify({ type: "pending_approve", id: "m_1234", requestId: "req_3" })
      )
    ).toEqual({ type: "pending_approve", id: "m_1234", requestId: "req_3" });
    expect(
      parseClientFrame(JSON.stringify({ type: "pending_reject", id: "m_1234" }))
    ).toEqual({ type: "pending_reject", id: "m_1234" });
  });
});