import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildSafeSubprocessEnv,
  createShellTool,
} from "../../../src/tools/computer/shell.tool.js";
import {
  BackgroundProcessManager,
  createProcessTools,
} from "../../../src/tools/computer/process-manager.tool.js";
import { AppError } from "../../../src/errors/app-error.js";

describe("Subprocess Security (shell.tool & process-manager.tool)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-subproc-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("buildSafeSubprocessEnv strips secret env vars and preserves only baseline + explicit allowlist", () => {
    const env = buildSafeSubprocessEnv(["CUSTOM_FLAG"], {
      PATH: "/usr/bin:/bin",
      HOME: "/home/tester",
      GEMINI_API_KEY: "AIzaSecret123",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      TELEGRAM_BOT_TOKEN: "123456:secret",
      DATABASE_URL: "postgres://u:p@host/db",
      CUSTOM_FLAG: "enabled",
      UNRELATED_SECRET: "hidden",
    });

    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.HOME).toBe("/home/tester");
    expect(env.CUSTOM_FLAG).toBe("enabled");
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.UNRELATED_SECRET).toBeUndefined();
  });

  it("shell.tool strips ANSI/control chars, reports truncation metadata, and forwards AbortSignal", async () => {
    let seenSignal: AbortSignal | undefined;
    const shell = createShellTool(
      tmpDir,
      async (_cmd, _args, _cwd, opts) => {
        seenSignal = opts?.signal;
        return {
          stdout: `\u001b[32mhello\u001b[0m\u0007 ${"x".repeat(9_000)}`,
          stderr: "",
          exitCode: 0,
        };
      },
      { envAllowlist: ["CUSTOM_OK"] }
    );

    const controller = new AbortController();
    const res = (await shell.execute(
      { command: "echo hi" },
      { sessionId: "s1", runId: "r1", depth: 0, signal: controller.signal }
    )) as {
      success: boolean;
      stdout: string;
      truncated: boolean;
      originalBytes: number;
    };

    expect(res.success).toBe(true);
    expect(seenSignal).toBe(controller.signal);
    expect(res.stdout).toContain("hello");
    expect(res.stdout).not.toContain("\u001b[32m");
    expect(res.stdout).not.toContain("\u0007");
    expect(res.truncated).toBe(true);
    expect(res.originalBytes).toBeGreaterThan(8_000);
  });

  it("BackgroundProcessManager redacts logs, enforces maxProcesses, and stops cleanly", async () => {
    const manager = new BackgroundProcessManager({ maxProcesses: 1 });
    const { tools } = createProcessTools(tmpDir, manager);
    const runBg = tools.find((t) => t.name === "run_background")!;

    try {
      const scriptPath = require('node:path').join(tmpDir, 'bg-worker.mjs');
      require('node:fs').writeFileSync(scriptPath, "console.log('key=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz'); setInterval(() =, 1000);\n", 'utf8');
      const cmd = process.platform === 'win32' ? `& '${process.execPath}' '${scriptPath}'` : `"${process.execPath}" "${scriptPath}"`;
      const started = (await runBg.execute({
        command: cmd,
        cwd: tmpDir,
      })) as { success: boolean; process: { id: string } };
      expect(started.success).toBe(true);

      let logView = manager.getLogs(started.process.id, 10);
      const deadline = Date.now() + 10_000;
      while (!logView?.lines.join("\n").includes("key=[REDACTED]") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
        logView = manager.getLogs(started.process.id, 10);
      }
      expect(logView?.lines.join("\n")).toContain("key=[REDACTED]");
      expect(logView?.lines.join("\n")).not.toContain("AIzaSy");

      expect(() => manager.start(cmd, tmpDir)).toThrowError(AppError);

      expect(await manager.stop(started.process.id)).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });

  it("shell tool schema remains compatible with Zod parsing", () => {
    const shell = createShellTool(tmpDir);
    expect(shell.schema).toBeInstanceOf(z.ZodType);
  });
});
