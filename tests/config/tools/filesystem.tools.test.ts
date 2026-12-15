import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFilesystemTools } from "../../../src/tools/filesystem/filesystem.tools.js";
import { createShellTool } from "../../../src/tools/computer/shell.tool.js";
import { createCronTool } from "../../../src/tools/builtins/cron.tool.js";
import { CronService } from "../../../src/daemon/cron.js";
import { SkillLockService } from "../../../src/skills/skill-lock.js";
import { SkillLoader } from "../../../src/skills/skill-loader.js";
import { seedStarterSkillsIfEmpty } from "../../../src/skills/starter-skills.js";
import { Tool } from "../../../src/tools/tool.interface.js";

function byName(tools: Tool[], name: string): Tool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`Missing tool ${name}`);
  return found;
}

describe("Local Filesystem Tools & Multi-Root Security Boundaries", () => {
  let tmpBase: string;
  let workspaceDir: string;
  let desktopDir: string;
  let outsideDir: string;
  let tools: Tool[];

  beforeEach(async () => {
    tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "7a-fs-tools-"));
    workspaceDir = path.join(tmpBase, "workspace");
    desktopDir = path.join(tmpBase, "Desktop");
    outsideDir = path.join(tmpBase, "outside");

    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(desktopDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    await fs.writeFile(path.join(desktopDir, "notes.txt"), "Buy milk", "utf-8");
    await fs.writeFile(path.join(desktopDir, ".env"), "SECRET=123", "utf-8");
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "top secret", "utf-8");

    tools = createFilesystemTools([workspaceDir, desktopDir]);
  });

  afterEach(async () => {
    await fs.rm(tmpBase, { recursive: true, force: true });
  });

  it("lists and reads files inside configured Desktop folder while hiding/blocking secrets", async () => {
    const listDir = byName(tools, "list_dir");
    const readFile = byName(tools, "read_file");

    expect(listDir.permission).toBe("LOW");
    expect(readFile.permission).toBe("LOW");

    const listed = (await listDir.execute({ path: desktopDir })) as {
      success: boolean;
      entries: Array<{ name: string; type: string }>;
    };
    expect(listed.success).toBe(true);
    expect(listed.entries.some((e) => e.name === "notes.txt")).toBe(true);

    const readOk = (await readFile.execute({ path: path.join(desktopDir, "notes.txt") })) as {
      success: boolean;
      content: string;
    };
    expect(readOk).toMatchObject({ success: true, content: "Buy milk" });

    // Blocked secret basename inside allowed Desktop
    const readSecret = (await readFile.execute({ path: path.join(desktopDir, ".env") })) as {
      success: boolean;
      error: string;
    };
    expect(readSecret).toEqual({ success: false, error: "PATH_ACCESS_DENIED" });

    // Blocked directory outside allowed roots
    const readOutside = (await readFile.execute({
      path: path.join(outsideDir, "secret.txt"),
    })) as { success: boolean; error: string };
    expect(readOutside).toEqual({ success: false, error: "PATH_ACCESS_DENIED" });
  });

  it("writes, appends, and deletes files inside Desktop with MEDIUM/HIGH permissions", async () => {
    const writeFile = byName(tools, "write_file");
    const readFile = byName(tools, "read_file");
    const deleteFile = byName(tools, "delete_file");

    expect(writeFile.permission).toBe("MEDIUM");
    expect(deleteFile.permission).toBe("HIGH");

    const target = path.join(desktopDir, "sub", "todo.md");
    const writeRes = (await writeFile.execute({ path: target, content: "- Task 1\n" })) as {
      success: boolean;
    };
    expect(writeRes.success).toBe(true);

    const appendRes = (await writeFile.execute({
      path: target,
      content: "- Task 2\n",
      append: true,
    })) as { success: boolean };
    expect(appendRes.success).toBe(true);

    const readBack = (await readFile.execute({ path: target })) as { content: string };
    expect(readBack.content).toBe("- Task 1\n- Task 2\n");

    // Refuses writing outside allowed roots or overwriting credentials
    expect(
      await writeFile.execute({ path: path.join(outsideDir, "pwn.txt"), content: "x" })
    ).toEqual({ success: false, error: "PATH_ACCESS_DENIED" });
    expect(
      await writeFile.execute({ path: path.join(desktopDir, "credentials.json"), content: "{}" })
    ).toEqual({ success: false, error: "PATH_ACCESS_DENIED" });

    // Refuses deleting a directory, allows deleting the target file
    expect(await deleteFile.execute({ path: path.join(desktopDir, "sub") })).toMatchObject({
      success: false,
      error: "IS_DIRECTORY",
    });
    expect(await deleteFile.execute({ path: target })).toMatchObject({ success: true });
  });

  it("supports search_files, edit_file, run_command (HIGH), manage_cron, and starter skills", async () => {
    const searchFiles = byName(tools, "search_files");
    const editFile = byName(tools, "edit_file");
    const readFile = byName(tools, "read_file");

    const searchRes = (await searchFiles.execute({ path: desktopDir, query: "milk" })) as {
      success: boolean;
      matches: Array<{ file: string; line: number; preview: string }>;
    };
    expect(searchRes.success).toBe(true);
    expect(searchRes.matches[0]?.preview).toContain("Buy milk");

    const notesPath = path.join(desktopDir, "notes.txt");
    expect(
      await editFile.execute({ path: notesPath, target: "milk", replacement: "coffee" })
    ).toMatchObject({ success: true, replacements: 1 });
    expect(((await readFile.execute({ path: notesPath })) as { content: string }).content).toBe(
      "Buy coffee"
    );

    const shellTool = createShellTool([workspaceDir, desktopDir], async (_cmd, _args, cwd) => ({
      stdout: `ran in ${cwd}`,
      stderr: "",
      exitCode: 0,
    }));
    expect(shellTool.permission).toBe("HIGH");
    expect(shellTool.returnUntrustedContent).toBe(true);
    expect(await shellTool.execute({ command: "Get-Date", cwd: desktopDir })).toMatchObject({
      success: true,
      exitCode: 0,
    });
    expect(await shellTool.execute({ command: "dir", cwd: outsideDir })).toEqual({
      success: false,
      error: "PATH_ACCESS_DENIED",
    });

    const cron = new CronService(path.join(workspaceDir, "schedules.json"));
    const cronTool = createCronTool(cron);
    expect(
      await cronTool.execute({
        action: "add",
        name: "water",
        schedule: "@every 30m",
        prompt: "Drink water",
      })
    ).toMatchObject({ success: true });
    expect(await cronTool.execute({ action: "list" })).toMatchObject({ success: true, count: 1 });

    const skillsDir = path.join(workspaceDir, "skills");
    const lockPath = path.join(skillsDir, "skills.lock");
    const lock = new SkillLockService(lockPath);
    const seededCount = await seedStarterSkillsIfEmpty(skillsDir, lock);
    expect(seededCount).toBe(4);
    const loader = new SkillLoader(skillsDir, lock);
    const index = await loader.listIndex();
    expect(index.map((s) => s.name)).toEqual(
      expect.arrayContaining(["web-research", "desktop-organizer", "code-assistant", "system-diagnostics"])
    );
  });
});
