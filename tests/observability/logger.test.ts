import { describe, expect, it } from "vitest";
import { createNoopLogger, createRedactedLogger } from "../../src/observability/logger.js";

describe("Redacted Logger", () => {
  it("emits structured JSON lines with secrets redacted from message and meta", () => {
    const lines: string[] = [];
    const logger = createRedactedLogger({
      minLevel: "debug",
      write: (line) => lines.push(line),
    });

    logger.info("Connected with AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz", {
      apiKey: "sk-proj-1234567890abcdefghij",
      provider: "gemini",
      botUrl: "https://api.telegram.org/bot123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef/getUpdates",
    });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.level).toBe("info");
    expect(typeof parsed.ts).toBe("string");
    expect(parsed.msg).toBe("Connected with [REDACTED]");
    expect(parsed.meta).toEqual({
      apiKey: "[REDACTED]",
      provider: "gemini",
      botUrl: "https://api.telegram.org/bot[REDACTED]/getUpdates",
    });
    expect(lines[0]).not.toContain("AIzaSy");
    expect(lines[0]).not.toContain("sk-proj-");
    expect(lines[0]).not.toContain("123456789:ABCD");
  });

  it("filters messages below minLevel and supports noop logger", () => {
    const lines: string[] = [];
    const logger = createRedactedLogger({
      minLevel: "warn",
      write: (line) => lines.push(line),
    });

    logger.debug("debug hidden");
    logger.info("info hidden");
    logger.warn("warn shown");
    logger.error("error shown");

    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).level).toBe("warn");
    expect(JSON.parse(lines[1]!).level).toBe("error");

    const noop = createNoopLogger();
    expect(() => noop.error("ignored")).not.toThrow();
  });
});
