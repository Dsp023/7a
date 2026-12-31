import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readFileNoFollow,
  resolvePermittedPath,
  writeFileNoFollow,
} from "../../../src/tools/filesystem/path-guard.js";

describe("PathGuard Phase 4 Hardening", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "7a-path-guard-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("blocks Windows reserved device names with or without extensions", async () => {
    for (const candidate of ["CON", "prn", "AUX.txt", "nul.md", "COM1", "com9.log", "LPT1", "lpt9.json"]) {
      const res = await resolvePermittedPath(path.join(tmpDir, candidate), [tmpDir]);
      expect(res, `expected ${candidate} to be blocked`).toEqual({
        ok: false,
        error: "PATH_ACCESS_DENIED",
      });
    }
  });

  it("blocks trailing dots/spaces in path segments and NTFS ADS colons", async () => {
    const trailingCases = [
      path.join(tmpDir, "notes.txt."),
      path.join(tmpDir, "notes.txt "),
      path.join(tmpDir, "dir. ", "ok.txt"),
      path.join(tmpDir, "secret.txt:stream"),
      path.join(tmpDir, "sub", "data::$DATA"),
    ];
    for (const candidate of trailingCases) {
      const res = await resolvePermittedPath(candidate, [tmpDir]);
      expect(res, `expected ${candidate} to be blocked`).toEqual({
        ok: false,
        error: "PATH_ACCESS_DENIED",
      });
    }
  });

  it("blocks expanded secret and database basenames/extensions", async () => {
    const secretFiles = [
      ".npmrc",
      ".pypirc",
      ".netrc",
      ".git-credentials",
      "memory.sqlite",
      "memory.sqlite-wal",
      "memory.sqlite-shm",
      "AuthKey.p8",
      "signing.jks",
      "release.keystore",
    ];
    for (const name of secretFiles) {
      const res = await resolvePermittedPath(path.join(tmpDir, name), [tmpDir]);
      expect(res, `expected ${name} to be blocked`).toEqual({
        ok: false,
        error: "PATH_ACCESS_DENIED",
      });
    }
  });

  it("enforces POSIX O_NOFOLLOW in readFileNoFollow and writeFileNoFollow", async () => {
    if (process.platform === "win32") return;

    const realFile = path.join(tmpDir, "real.txt");
    const linkFile = path.join(tmpDir, "link.txt");
    await fs.writeFile(realFile, "safe content", "utf-8");
    await fs.symlink(realFile, linkFile);

    expect(await readFileNoFollow(realFile)).toBe("safe content");
    await expect(readFileNoFollow(linkFile)).rejects.toThrow();

    await writeFileNoFollow(realFile, "updated content");
    expect(await fs.readFile(realFile, "utf-8")).toBe("updated content");
    await expect(writeFileNoFollow(linkFile, "overwrite")).rejects.toThrow();
    expect(await fs.readFile(realFile, "utf-8")).toBe("updated content");
  });
});
