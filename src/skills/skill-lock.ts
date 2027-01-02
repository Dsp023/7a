import crypto from "node:crypto";
import fs from "node:fs/promises";
import { AppError } from "../errors/app-error.js";
import { atomicWrite } from "../workspace/memory-file.js";

export type SkillsLockMap = Record<string, string>;

export function computeSha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf-8").digest("hex");
}

/**
 * Verifies declarative SKILL.md files against SHA-256 hashes pinned in skills.lock.
 */
export class SkillLockService {
  constructor(private readonly skillsLockPath: string) {}

  async readLock(): Promise<SkillsLockMap> {
    try {
      return await this.readLockStrict();
    } catch {
      return {};
    }
  }

  private async readLockStrict(): Promise<SkillsLockMap> {
    let raw: string;
    try {
      raw = await fs.readFile(this.skillsLockPath, "utf-8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return {};
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new AppError(
        "skills.lock is corrupt or unreadable; refusing to overwrite.",
        500,
        "INTERNAL_ERROR"
      );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AppError(
        "skills.lock is corrupt or unreadable; refusing to overwrite.",
        500,
        "INTERNAL_ERROR"
      );
    }
    return parsed as SkillsLockMap;
  }

  async verify(skillName: string, content: string): Promise<boolean> {
    const lock = await this.readLock();
    const expected = lock[skillName];
    if (!expected) return false;

    const actual = computeSha256(content);
    const expectedBuf = Buffer.from(expected.trim().toLowerCase(), "utf-8");
    const actualBuf = Buffer.from(actual, "utf-8");
    if (expectedBuf.length !== actualBuf.length) return false;

    return crypto.timingSafeEqual(expectedBuf, actualBuf);
  }

  async approve(skillName: string, content: string): Promise<string> {
    const lock = await this.readLockStrict();
    const hash = computeSha256(content);
    lock[skillName] = hash;
    await atomicWrite(this.skillsLockPath, JSON.stringify(lock, null, 2) + "\n");
    return hash;
  }
}
