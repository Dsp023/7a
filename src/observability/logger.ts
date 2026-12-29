import { redactSecrets } from "../security/redact.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(msg: string, meta?: unknown): void;
  info(msg: string, meta?: unknown): void;
  warn(msg: string, meta?: unknown): void;
  error(msg: string, meta?: unknown): void;
}

export interface RedactedLoggerOptions {
  minLevel?: LogLevel | undefined;
  write?: ((line: string) => void) | undefined;
}

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

function defaultWrite(line: string): void {
  process.stderr.write(`${line}\n`);
}

export function createRedactedLogger(options: RedactedLoggerOptions = {}): Logger {
  const minRank = LEVEL_ORDER[options.minLevel ?? "info"];
  const write = options.write ?? defaultWrite;

  const log = (level: LogLevel, msg: string, meta?: unknown): void => {
    if (LEVEL_ORDER[level] < minRank) return;
    const record: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      msg: String(redactSecrets(msg)),
    };
    if (meta !== undefined) {
      record.meta = redactSecrets(meta);
    }
    write(JSON.stringify(record));
  };

  return {
    debug: (msg, meta) => log("debug", msg, meta),
    info: (msg, meta) => log("info", msg, meta),
    warn: (msg, meta) => log("warn", msg, meta),
    error: (msg, meta) => log("error", msg, meta),
  };
}

export function createNoopLogger(): Logger {
  const noop = (): void => undefined;
  return {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
  };
}
