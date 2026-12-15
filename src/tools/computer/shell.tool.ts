import { execFile } from "node:child_process";
import { z } from "zod";
import { Tool } from "../tool.interface.js";
import { normalizeAllowedRoots, resolvePermittedPath } from "../filesystem/path-guard.js";

const runCommandSchema = z.object({
  command: z.string().min(1).max(2_000),
  cwd: z.string().min(1).optional(),
});

export type ExecCommandFn = (
  cmd: string,
  args: string[],
  cwd: string
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

const defaultExecFn: ExecCommandFn = (cmd, args, cwd) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        timeout: 12_000,
        maxBuffer: 512 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const exitCode =
          err && typeof (err as { code?: unknown }).code === "number"
            ? ((err as { code: number }).code)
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

/**
 * Controlled local shell execution tool. Always requires explicit HIGH-level confirmation
 * before execution and restricts working directory (`cwd`) to permitted local roots.
 */
export function createShellTool(
  allowedRoots: string | string[],
  execFn: ExecCommandFn = defaultExecFn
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

    async execute(args: unknown) {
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

      const result = await execFn(shellBin, shellArgs, check.targetPath);
      return {
        success: result.exitCode === 0,
        exitCode: result.exitCode,
        cwd: check.targetPath,
        stdout: result.stdout.slice(0, 8_000),
        stderr: result.stderr.slice(0, 4_000),
      };
    },
  };
}
