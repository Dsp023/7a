import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createWindowsTools } from "../../../src/tools/computer/windows.tool.js";
import { createReadFileTool } from "../../../src/tools/filesystem/read-file.tool.js";
import { Tool } from "../../../src/tools/tool.interface.js";

describe("local tools (mocked launchers)", () => {
  const launchApp = vi.fn().mockResolvedValue(undefined);
  const launchUrl = vi.fn().mockResolvedValue(undefined);

  let tempDir: string;
  let openAppTool: Tool;
  let openUrlTool: Tool;
  let readFileTool: Tool;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tools-test-"));
    await fs.writeFile(path.join(tempDir, "notes.txt"), "hello untrusted world", "utf8");

    const windowsTools = createWindowsTools({ launchApp, launchUrl });
    const foundApp = windowsTools.find((t) => t.name === "open_app");
    const foundUrl = windowsTools.find((t) => t.name === "open_url");
    if (!foundApp || !foundUrl) {
      throw new Error("Expected open_app and open_url tools from createWindowsTools()");
    }
    openAppTool = foundApp;
    openUrlTool = foundUrl;
    readFileTool = createReadFileTool(tempDir);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe("open_app", () => {
    it("launches chrome with cmd.exe start target", async () => {
      const parsed = openAppTool.schema.safeParse({ app: "chrome" });
      expect(parsed.success).toBe(true);

      const res = await openAppTool.execute({ app: "chrome" });
      expect(res).toEqual({ success: true, app: "chrome" });
      expect(launchApp).toHaveBeenCalledTimes(1);
      expect(launchApp).toHaveBeenCalledWith("cmd.exe", ["/c", "start", "", "chrome"]);
    });

    it.each(["powershell", "chrome & calc"])(
      "rejects %s at schema.safeParse()",
      (badApp) => {
        const parsed = openAppTool.schema.safeParse({ app: badApp });
        expect(parsed.success).toBe(false);
        expect(launchApp).not.toHaveBeenCalled();
      },
    );
  });

  describe("open_url", () => {
    it("succeeds for https://nodejs.org", async () => {
      const res = await openUrlTool.execute({ url: "https://nodejs.org" });
      expect(res).toEqual({ success: true, url: "https://nodejs.org/" });
      expect(launchUrl).toHaveBeenCalledTimes(1);
      expect(launchUrl).toHaveBeenCalledWith("https://nodejs.org/");
    });

    it.each(["file:///C:/Windows/win.ini", "javascript:alert(1)"])(
      "blocks %s with PROTOCOL_NOT_ALLOWED",
      async (badUrl) => {
        const res = await openUrlTool.execute({ url: badUrl });
        expect(res).toEqual({ success: false, error: "PROTOCOL_NOT_ALLOWED" });
        expect(launchUrl).not.toHaveBeenCalled();
      },
    );
  });

  describe("read_file", () => {
    it("reads a file inside tempDir and marks returnUntrustedContent === true", async () => {
      expect(readFileTool.returnUntrustedContent).toBe(true);

      const res = await readFileTool.execute({ path: "notes.txt" });
      expect(res).toEqual({
        success: true,
        path: "notes.txt",
        content: "hello untrusted world",
      });
    });

    it.each(["../../.env", "../gateway.token"])(
      "rejects path traversal %s with PATH_ACCESS_DENIED",
      async (badPath) => {
        const res = await readFileTool.execute({ path: badPath });
        expect(res).toEqual({ success: false, error: "PATH_ACCESS_DENIED" });
      },
    );
  });
});
