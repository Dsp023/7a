import { z } from "zod";
import { redactSecrets } from "../security/redact.js";

export interface ToolResultEnvelope {
  ok: boolean;
  data?: unknown;
  error?: string | undefined;
  code?: string | undefined;
  retryable?: boolean | undefined;
  truncated: boolean;
  originalBytes?: number | undefined;
}

export interface FormattedZodIssue {
  path: string;
  message: string;
}

const DEFAULT_MAX_BYTES = 16_384;

// Matches ANSI CSI/OSC escape sequences
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
// Strips C0 control characters (except \t and \n) and DEL
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

export function sanitizeText(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, "").replace(CONTROL_CHAR_RE, "");
}

function sanitizeValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return sanitizeText(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    out[key] = sanitizeValue(val, seen);
  }
  return out;
}

function sliceUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf-8");
  if (buf.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  // Avoid splitting a multi-byte UTF-8 continuation sequence (10xxxxxx)
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf-8");
}

function applyByteCap(
  value: unknown,
  maxBytes: number
): { value: unknown; truncated: boolean; originalBytes?: number } {
  const asText = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  const originalBytes = Buffer.byteLength(asText, "utf-8");
  if (originalBytes <= maxBytes) {
    return { value, truncated: false };
  }
  const markerReserve = 64;
  const keepBytes = Math.max(16, maxBytes - markerReserve);
  const sliced = sliceUtf8(asText, keepBytes);
  const keptBytes = Buffer.byteLength(sliced, "utf-8");
  return {
    value: `${sliced}\n...[TRUNCATED: showing ${keptBytes} of ${originalBytes} bytes]`,
    truncated: true,
    originalBytes,
  };
}

export function normalizeToolResult(
  raw: unknown,
  options?: { maxBytes?: number }
): ToolResultEnvelope {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  const redacted = redactSecrets(raw);
  const cleaned = sanitizeValue(redacted);

  if (
    cleaned !== null &&
    typeof cleaned === "object" &&
    !Array.isArray(cleaned)
  ) {
    const rec = cleaned as Record<string, unknown>;
    const explicitFail = rec.success === false || rec.ok === false;
    const error = typeof rec.error === "string" ? rec.error : undefined;
    const code = typeof rec.code === "string" ? rec.code : undefined;
    const retryable =
      typeof rec.retryable === "boolean" ? rec.retryable : undefined;

    if (explicitFail) {
      return {
        ok: false,
        ...(error !== undefined ? { error } : {}),
        ...(code !== undefined ? { code } : {}),
        ...(retryable !== undefined ? { retryable } : {}),
        truncated: false,
      };
    }

    const capped = applyByteCap(cleaned, maxBytes);
    return {
      ok: true,
      data: capped.value,
      ...(code !== undefined ? { code } : {}),
      ...(retryable !== undefined ? { retryable } : {}),
      truncated: capped.truncated,
      ...(capped.originalBytes !== undefined
        ? { originalBytes: capped.originalBytes }
        : {}),
    };
  }

  const capped = applyByteCap(cleaned, maxBytes);
  return {
    ok: true,
    data: capped.value,
    truncated: capped.truncated,
    ...(capped.originalBytes !== undefined
      ? { originalBytes: capped.originalBytes }
      : {}),
  };
}

export function formatZodIssues(error: z.ZodError): FormattedZodIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.join(".") || "(root)",
    message: issue.message,
  }));
}
