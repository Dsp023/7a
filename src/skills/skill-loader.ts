import fs from "node:fs/promises";
import path from "node:path";
import { AppError } from "../errors/app-error.js";
import { SkillLockService } from "./skill-lock.js";

export interface SkillSummary {
  name: string;
  description: string;
}

export interface LoadedSkill extends SkillSummary {
  allowedTools?: string[];
  body: string;
}

const VALID_SKILL_NAME_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * Parses a SKILL.md document with optional YAML-style frontmatter:
 * ---
 * name: summarize-folder
 * description: Summarize markdown notes
 * allowedTools: [read_file, remember]
 * ---
 * Markdown instructions...
 */
export function parseSkillMarkdown(raw: string, fallbackName: string): LoadedSkill {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return {
      name: fallbackName,
      description: "Custom declarative skill",
      body: normalized.trim(),
    };
  }

  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx === -1) {
    return {
      name: fallbackName,
      description: "Custom declarative skill",
      body: normalized.trim(),
    };
  }

  const frontmatter = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 5).trim();

  let name = fallbackName;
  let description = "Custom declarative skill";
  let allowedTools: string[] | undefined;

  for (const rawLine of frontmatter.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;

    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1).trim();

    if (key === "name" && val) {
      name = val.replace(/^["']|["']$/g, "");
    } else if (key === "description" && val) {
      description = val.replace(/^["']|["']$/g, "");
    } else if (key === "allowedTools") {
      const cleaned = val.replace(/^\[|\]$/g, "");
      allowedTools = cleaned
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    }
  }

  return allowedTools ? { name, description, allowedTools, body } : { name, description, body };
}

/**
 * Demand-paged loader for declarative workspace/skills/<name>/SKILL.md files.
 * Enforces SHA-256 hash pinning before exposing or loading any skill.
 */
export class SkillLoader {
  constructor(
    private readonly skillsDir: string,
    private readonly lockService: SkillLockService
  ) {}

  private resolveSkillFile(skillName: string): string {
    const clean = path.basename(skillName);
    if (clean !== skillName || !VALID_SKILL_NAME_RE.test(clean)) {
      throw new AppError(`Invalid skill name '${skillName}'.`, 400, "VALIDATION_ERROR");
    }
    return path.join(this.skillsDir, clean, "SKILL.md");
  }

  async listIndex(): Promise<SkillSummary[]> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(this.skillsDir, { withFileTypes: true });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }

    const summaries: SkillSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(this.skillsDir, entry.name, "SKILL.md");
      try {
        const raw = await fs.readFile(skillFile, "utf-8");
        const verified = await this.lockService.verify(entry.name, raw);
        if (!verified) continue;

        const parsed = parseSkillMarkdown(raw, entry.name);
        summaries.push({ name: entry.name, description: parsed.description });
      } catch {
        // Ignore missing or unreadable SKILL.md directories
      }
    }
    return summaries;
  }

  async loadSkill(skillName: string): Promise<LoadedSkill> {
    const filePath = this.resolveSkillFile(skillName);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf-8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new AppError(`Skill '${skillName}' was not found.`, 404, "TOOL_NOT_FOUND");
      }
      throw err;
    }

    const verified = await this.lockService.verify(skillName, raw);
    if (!verified) {
      throw new AppError(
        `Skill '${skillName}' failed SHA-256 verification against skills.lock.`,
        403,
        "PERMISSION_DENIED"
      );
    }

    return parseSkillMarkdown(raw, skillName);
  }
}
