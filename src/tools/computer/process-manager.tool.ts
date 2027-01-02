import { ChildProcess, execFile, spawn } from "node:child_process";
import { z } from "zod";
import { AppError } from "../../errors/app-error.js";
import { redactSecrets } from "../../security/redact.js";
import { Tool } from "../tool.interface.js";
import { normalizeAllowedRoots, resolvePermittedPath } from "../filesystem/path-guard.js";
import { buildSafeSubprocessEnv } from "./shell.tool.js";

const MAX_LOG_LINES = 200;
const DEFAULT_MAX_PROCESSES = 10;

export interface BackgroundProcessManagerOptions {
  maxProcesses?: number | undefined;
  envAllowlist?: string[] | undefined;
}

export interface ManagedProcessInfo {
  id: string;
  command: string;
  cwd: string;
  pid: number | undefined;
  status: "running" | "exited";
  exitCode: number | null;
  startedAt: string;
  logCount: number;
}

interface InternalProcessEntry {
  info: ManagedProcessInfo;
  child: ChildProcess;
  logs: string[];
}

export class BackgroundProcessManager {
  private readonly processes = new Map<string, InternalProcessEntry>();
  private readonly maxProcesses: number;
  private readonly envAllowlist: string[];
  private nextId = 1;

  constructor(options: BackgroundProcessManagerOptions = {}) {
    this.maxProcesses = options.maxProcesses ?? DEFAULT_MAX_PROCESSES;
    this.envAllowlist = options.envAllowlist ?? [];
  }

  start(command: string, cwd: string): ManagedProcessInfo {
    let runningCount = 0;
    for (const entry of this.processes.values()) {
      if (entry.info.status === "running") {
        runningCount += 1;
      }
    }
    if (runningCount >= this.maxProcesses) {
      throw new AppError(
        `Maximum background processes (${this.maxProcesses}) reached.`,
        429,
        "QUEUE_FULL"
      );
    }

    const id = `proc_${this.nextId++}`;
    const shellBin = process.platform === "win32" ? "powershell.exe" : "/bin/sh";
    const shellArgs =
      process.platform === "win32"
        ? ["-NoProfile", "-NonInteractive", "-Command", command]
        : ["-c", command];

    const child = spawn(shellBin, shellArgs, {
      cwd,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      env: buildSafeSubprocessEnv(this.envAllowlist),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const entry: InternalProcessEntry = {
      info: {
        id,
        command,
        cwd,
        pid: child.pid,
        status: "running",
        exitCode: null,
        startedAt: new Date().toISOString(),
        logCount: 0,
      },
      child,
      logs: [],
    };

    const pushLines = (prefix: string, chunk: Buffer) => {
      const raw = chunk.toString("utf-8").split(/\r?\n/);
      for (const line of raw) {
        if (!line) continue;
        entry.logs.push(String(redactSecrets(`${prefix}${line}`)));
        if (entry.logs.length > MAX_LOG_LINES) {
          entry.logs.shift();
        }
        entry.info.logCount = entry.logs.length;
      }
    };

    child.stdout?.on("data", (buf: Buffer) => pushLines("", buf));
    child.stderr?.on("data", (buf: Buffer) => pushLines("[err] ", buf));
    child.once("exit", (code) => {
      entry.info.status = "exited";
      entry.info.exitCode = code;
    });
    child.once("error", (err) => {
      entry.logs.push(String(redactSecrets(`[spawn error] ${err.message}`)));
      entry.info.logCount = entry.logs.length;
      entry.info.status = "exited";
      entry.info.exitCode = 1;
    });

    this.processes.set(id, entry);
    return { ...entry.info };
  }

  list(): ManagedProcessInfo[] {
    return Array.from(this.processes.values()).map((e) => ({ ...e.info }));
  }

  getLogs(id: string, tail = 50): { info: ManagedProcessInfo; lines: string[] } | null {
    const entry = this.processes.get(id);
    if (!entry) return null;
    return {
      info: { ...entry.info },
      lines: entry.logs.slice(-tail),
    };
  }

  async stop(id: string): Promise<boolean> {
    const entry = this.processes.get(id);
    if (!entry) return false;

    if (entry.info.status === "running") {
      const waitForExit = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1500);
        timer.unref();
        entry.child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });

      try {
        if (process.platform === "win32" && entry.info.pid) {
          await new Promise<void>((resolve) => {
            execFile(
              "taskkill",
              ["/PID", String(entry.info.pid), "/T", "/F"],
              { windowsHide: true },
              () => resolve()
            );
          });
        } else if (entry.info.pid) {
          try {
            process.kill(-entry.info.pid, "SIGTERM");
          } catch {
            entry.child.kill("SIGTERM");
          }
        } else {
          entry.child.kill("SIGTERM");
        }
      } catch {
        // Ignore already exited errors
      }
      await waitForExit;
      entry.child.stdout?.destroy();
      entry.child.stderr?.destroy();
      entry.info.status = "exited";
    }
    return true;
  }

  async stopAll(): Promise<void> {
    await Promise.all(Array.from(this.processes.keys()).map((id) => this.stop(id)));
  }
}

const runBgSchema = z.object({
  command: z.string().min(1).max(2_000),
  cwd: z.string().min(1).optional(),
});

const checkProcSchema = z.object({
  id: z.string().min(1).optional(),
  tail: z.number().int().min(1).max(200).default(50),
});

const stopBgSchema = z.object({
  id: z.string().min(1),
});

export function createProcessTools(
  allowedRoots: string | string[],
  manager = new BackgroundProcessManager()
): { tools: Tool[]; manager: BackgroundProcessManager } {
  const roots = normalizeAllowedRoots(allowedRoots);
  const defaultCwd = roots[0] ?? process.cwd();

  const runBackgroundTool: Tool = {
    name: "run_background",
    description:
      "Start a long-running background process (e.g. dev server, watcher) inside a permitted folder and stream its logs. Always asks confirmation first.",
    schema: runBgSchema,
    permission: "HIGH",
    timeoutMs: 5_000,
    idempotent: false,

    async execute(args: unknown) {
      const parsed = runBgSchema.parse(args);
      const rawCwd = parsed.cwd ?? defaultCwd;
      const check = await resolvePermittedPath(rawCwd, roots, {
        allowRootItself: true,
        checkExistingRealpath: true,
      });
      if (!check.ok) return { success: false, error: check.error };

      const proc = manager.start(parsed.command, check.targetPath);
      return { success: true, process: proc };
    },
  };

  const checkProcessesTool: Tool = {
    name: "check_processes",
    description:
      "List background processes started by 7A or inspect recent stdout/stderr logs for a specific process ID.",
    schema: checkProcSchema,
    permission: "LOW",
    timeoutMs: 2_000,
    idempotent: true,
    returnUntrustedContent: true,

    async execute(args: unknown) {
      const parsed = checkProcSchema.parse(args);
      if (!parsed.id) {
        const processes = manager.list();
        return { success: true, count: processes.length, processes };
      }
      const res = manager.getLogs(parsed.id, parsed.tail);
      if (!res) return { success: false, error: "PROCESS_NOT_FOUND", id: parsed.id };
      return { success: true, process: res.info, logs: res.lines };
    },
  };

  const stopBackgroundTool: Tool = {
    name: "stop_background",
    description: "Terminate a running background process started by 7A by its process ID.",
    schema: stopBgSchema,
    permission: "MEDIUM",
    timeoutMs: 3_000,
    idempotent: false,

    async execute(args: unknown) {
      const parsed = stopBgSchema.parse(args);
      const stopped = await manager.stop(parsed.id);
      return stopped
        ? { success: true, id: parsed.id }
        : { success: false, error: "PROCESS_NOT_FOUND", id: parsed.id };
    },
  };

  return {
    tools: [runBackgroundTool, checkProcessesTool, stopBackgroundTool],
    manager,
  };
}
