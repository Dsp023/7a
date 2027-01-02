import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  formatZodIssues,
  normalizeToolResult,
} from "../../../src/tools/tool-result.js";

describe("ToolResultEnvelope & normalizeToolResult", () => {
  it("strips ANSI and control characters while preserving newlines and tabs", () => {
    const raw = { ok: true, output: "\u001b[32mhello\u001b[0m\tworld\n\u0007bell" };
    const env = normalizeToolResult(raw);

    expect(env.ok).toBe(true);
    expect(env.data).toEqual({ ok: true, output: "hello\tworld\nbell" });
    expect(env.truncated).toBe(false);
  });

  it("caps oversized output by UTF-8 bytes and attaches truncation marker", () => {
    const big = "é".repeat(500); // 1000 UTF-8 bytes
    const env = normalizeToolResult(big, { maxBytes: 200 });

    expect(env.ok).toBe(true);
    expect(env.truncated).toBe(true);
    expect(env.originalBytes).toBe(1000);
    expect(typeof env.data).toBe("string");
    expect(String(env.data)).toContain("TRUNCATED");
  });

  it("redacts embedded secrets and preserves error metadata fields", () => {
    const raw = {
      success: false,
      error: "Failed with token sk-1234567890abcdefghijklmnop",
      code: "TOOL_TIMEOUT",
      retryable: true,
    };
    const env = normalizeToolResult(raw);

    expect(env.ok).toBe(false);
    expect(env.code).toBe("TOOL_TIMEOUT");
    expect(env.retryable).toBe(true);
    expect(env.error).toContain("[REDACTED]");
    expect(env.error).not.toContain("sk-1234567890abcdefghijklmnop");
  });

  it("formats Zod validation issues concisely", () => {
    const schema = z.object({
      path: z.string().min(1),
      limit: z.number().int().positive(),
    });
    const parsed = schema.safeParse({ path: "", limit: -3 });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const issues = formatZodIssues(parsed.error);
      expect(issues.length).toBeGreaterThanOrEqual(2);
      expect(issues.map((i) => i.path)).toContain("path");
      expect(issues.map((i) => i.path)).toContain("limit");
    }
  });
});
