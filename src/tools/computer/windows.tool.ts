import { execFile, spawn } from "node:child_process";
import { z } from "zod";
import { Tool } from "../tool.interface.js";

const APP_TARGETS: Record<string, { cmd: string; args: string[] }> = {
  chrome: { cmd: "cmd.exe", args: ["/c", "start", "", "chrome"] },
  code: { cmd: "cmd.exe", args: ["/c", "start", "", "code"] },
  notepad: { cmd: "notepad.exe", args: [] },
};

const openAppSchema = z.object({
  app: z.enum(["chrome", "code", "notepad"]),
});

const openUrlSchema = z.object({
  url: z.string().url(),
});

export interface WindowsToolDeps {
  launchApp?: (cmd: string, args: string[]) => Promise<void>;
  launchUrl?: (safeUrl: string) => Promise<void>;
}

const defaultLaunchApp = (cmd: string, args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsHide: true,
    });
    child.once("error", reject);
    child.unref();
    resolve();
  });

const defaultLaunchUrl = (safeUrl: string): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(
      "rundll32.exe",
      ["url.dll,FileProtocolHandler", safeUrl],
      { windowsHide: true },
      (err) => (err ? reject(err) : resolve())
    );
  });

export function createWindowsTools(deps: WindowsToolDeps = {}): Tool[] {
  const launchApp = deps.launchApp ?? defaultLaunchApp;
  const launchUrl = deps.launchUrl ?? defaultLaunchUrl;

  const openAppTool: Tool = {
    name: "open_app",
    description: "Open an approved desktop application on Windows (chrome, code, notepad).",
    schema: openAppSchema,
    permission: "LOW",
    timeoutMs: 5_000,
    idempotent: true,

    async execute(args: unknown) {
      const parsed = openAppSchema.parse(args);
      const target = APP_TARGETS[parsed.app];
      if (!target) {
        return { success: false, error: "APP_NOT_ALLOWED" };
      }
      await launchApp(target.cmd, target.args);
      return { success: true, app: parsed.app };
    },
  };

  const openUrlTool: Tool = {
    name: "open_url",
    description: "Open an http or https URL in the default Windows browser.",
    schema: openUrlSchema,
    permission: "LOW",
    timeoutMs: 5_000,
    idempotent: true,

    async execute(args: unknown) {
      const parsed = openUrlSchema.parse(args);
      const urlObj = new URL(parsed.url);
      if (urlObj.protocol !== "http:" && urlObj.protocol !== "https:") {
        return { success: false, error: "PROTOCOL_NOT_ALLOWED" };
      }
      await launchUrl(urlObj.toString());
      return { success: true, url: urlObj.toString() };
    },
  };

  return [openAppTool, openUrlTool];
}