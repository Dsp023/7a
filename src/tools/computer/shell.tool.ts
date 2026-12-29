import { execFile } from "node:child_process";
import { z } from "zod";
import { Tool } from "../tool.interface.js";
import { normalizeAllowedRoots, resolvePermittedPath } from "../filesystem/path-guard.js";

const runCommandSchema = z.object({
  command: z.string().min(1).max(2_000),
  cwd: z.string().min(1).optional(),
});

const BASELINE_SAFE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "PATHEXT",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "PWD",
] as const;

const MAX_STDOUT_CHARS = 8_000;
const MAX_STDERR_CHARS = 4_000;
const ANSI_ESCAPE_REGEX = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_CHARS_REGEX = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function buildSafeSubprocessEnv(
  allowlist: string[] = [],
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const safeEnv: NodeJS.ProcessEnv = {};
  for (const key of BASELINE_SAFE_ENV_KEYS) {
    const val = sourceEnv[key];
    if (val !== undefined) {
      safeEnv[key] = val;
    }
  }
  for (const key of allowlist) {
    const val = sourceEnv[key];
    if (val !== undefined) {
      safeEnv[key] = val;
    }
  }
  return safeEnv;
}

function sanitizeOutput(text: string): string {
  return text.replace(ANSI_ESCAPE_REGEX, "").replace(CONTROL_CHARS_REGEX, "");
}

export interface ExecCommandOptions {
  env?: NodeJS.ProcessEnv | undefined;
  signal?: AbortSignal | undefined;
}

export type ExecCommandFn = (
  cmd: string,
  args: string[],
  cwd: string,
  options?: ExecCommandOptions
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

const defaultExecFn: ExecCommandFn = (cmd, args, cwd, options) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        timeout: 12_000,
        maxBuffer: 512 * 1024,
        windowsHide: true,
        ...(options?.env ? { env: options.env } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      },
      (err, stdout, stderr) => {
        const exitCode =
          err && typeof (err as { code?: unknown }).code === "number"
            ? (err as { code: number }).code
            : err
              ? 1
              : 0;
        resolve({
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          exitCode,
        });
      }
    );
  });

export interface ShellToolOptions {
  envAllowlist?: string[] | undefined;
}

/**
 * Controlled local shell execution tool. Always requires explicit HIGH-level confirmation
 * before execution and restricts working directory (`cwd`) to permitted local roots.
 */
export function createShellTool(
  allowedRoots: string | string[],
  execFn: ExecCommandFn = defaultExecFn,
  options: ShellToolOptions = {}
): Tool {
  const roots = normalizeAllowedRoots(allowedRoots);
  const defaultCwd = roots[0] ?? process.cwd();

  return {
    name: "run_command",
    description:
      "Run a local PowerShell/terminal command inside a permitted directory (git, node, python, disk/process checks). Always asks user confirmation first.",
    schema: runCommandSchema,
    permission: "HIGH",
    timeoutMs: 15_000,
    idempotent: false,
    returnUntrustedContent: true,

    async execute(args: unknown, context) {
      const parsed = runCommandSchema.parse(args);
      const rawCwd = parsed.cwd ?? defaultCwd;
      const check = await resolvePermittedPath(rawCwd, roots, {
        allowRootItself: true,
        checkExistingRealpath: true,
      });

      if (!check.ok) {
        return { success: false, error: check.error };
      }

      const shellBin = process.platform === "win32" ? "powershell.exe" : "/bin/sh";
      const shellArgs =
        process.platform === "win32"
          ? ["-NoProfile", "-NonInteractive", "-Command", parsed.command]
          : ["-c", parsed.command];

      const execOptions: ExecCommandOptions = {
        env: buildSafeSubprocessEnv(options.envAllowlist),
        ...(context?.signal ? { signal: context.signal } : {}),
      };

      const result = await execFn(shellBin, shellArgs, check.targetPath, execOptions);
      const cleanStdout = sanitizeOutput(result.stdout);
      const cleanStderr = sanitizeOutput(result.stderr);
      const originalBytes =
        Buffer.byteLength(cleanStdout, "utf-8") + Buffer.byteLength(cleanStderr, "utf-8");
      const truncated =
        cleanStdout.length > MAX_STDOUT_CHARS || cleanStderr.length > MAX_STDERR_CHARS;

      return {
        success: result.exitCode === 0,
        exitCode: result.exitCode,
        cwd: check.targetPath,
        stdout: cleanStdout.slice(0, MAX_STDOUT_CHARS),
        stderr: cleanStderr.slice(0, MAX_STDERR_CHARS),
        truncated,
        originalBytes,
      };
    },
  };
}
