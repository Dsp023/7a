const REDACT = "[REDACTED]";

const SENSITIVE_KEY_REGEX =
  /^(password|passwd|secret|token|api[-_]?key|access[-_]?token|gateway[-_]?token|authorization|cookie|private[-_]?key|client[-_]?secret|x[-_]api[-_]key|bot[-_]?token|auth[-_]?token|refresh[-_]?token|dsn|(anthropic|gemini|openai|groq|openrouter)[-_]?api[-_]?key)$/i;

interface SecretPattern {
  readonly regex: RegExp;
  readonly replacement: string;
}

const SECRET_VALUE_PATTERNS: readonly SecretPattern[] = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: REDACT,
  },
  { regex: /AIza[0-9A-Za-z\-_]{20,}/g, replacement: REDACT },
  { regex: /sk-[A-Za-z0-9\-_]{16,}/g, replacement: REDACT },
  { regex: /gh[pousr]_[A-Za-z0-9]{20,}/g, replacement: REDACT },
  { regex: /AKIA[0-9A-Z]{16}/g, replacement: REDACT },
  { regex: /xox[baprs]-[A-Za-z0-9-]+/g, replacement: REDACT },
  { regex: /ya29\.[0-9A-Za-z\-_]+/g, replacement: REDACT },
  { regex: /(?<![0-9])\d{8,12}:[A-Za-z0-9_-]{30,}/g, replacement: REDACT },
  { regex: /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, replacement: `Bearer ${REDACT}` },
  { regex: /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, replacement: REDACT },
  { regex: /([a-z][a-z0-9+.-]*:\/\/[^:/\s]+:)[^@\s]+(@)/gi, replacement: `$1${REDACT}$2` },
];

function redactString(input: string): string {
  let result = input;
  for (const { regex, replacement } of SECRET_VALUE_PATTERNS) {
    regex.lastIndex = 0;
    result = result.replace(regex, replacement);
  }
  return result;
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    return redactString(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen));
  }
  const output: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_REGEX.test(key)) {
      output[key] = REDACT;
    } else {
      output[key] = redactValue(val, seen);
    }
  }
  return output;
}

export function redactSecrets(value: unknown): unknown {
  return redactValue(value, new WeakSet<object>());
}
