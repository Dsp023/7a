import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { Tool } from "../tool.interface.js";
import { createReadFileTool } from "./read-file.tool.js";
import { normalizeAllowedRoots, resolvePermittedPath } from "./path-guard.js";

const listDirSchema = z.object({
  path: z.string().min(1).optional(),
  maxEntries: z.number().int().min(1).max(200).default(100),
});

const writeFileSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  append: z.boolean().default(false),
  createDirs: z.boolean().default(true),
});

const deleteFileSchema = z.object({
  path: z.string().min(1),
});

export function createListDirTool(allowedRoots: string | string[]): Tool {
  const roots = normalizeAllowedRoots(allowedRoots);

  return {
    name: "list_dir",
    description:
      "List files and folders inside a permitted local directory (workspace, Desktop, Documents, Downloads; supports ~ shortcuts like ~/Desktop).",
    schema: listDirSchema,
    permission: "LOW",
    timeoutMs: 3_000,
    idempotent: true,
    returnUntrustedContent: true,

    async execute(args: unknown) {
      const parsed = listDirSchema.parse(args);
      const rawTarget = parsed.path ?? roots[0] ?? ".";
      const check = await resolvePermittedPath(rawTarget, roots, {
        allowRootItself: true,
        checkExistingRealpath: true,
      });

      if (!check.ok) {
        return { success: false, error: check.error };
      }

      let dirents: import("node:fs").Dirent[];
      try {
        dirents = await fs.readdir(check.targetPath, { withFileTypes: true });
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return { success: false, error: "DIR_NOT_FOUND", path: check.targetPath };
        }
        throw err;
      }

      const entries: Array<{ name: string; type: "dir" | "file"; sizeBytes?: number }> = [];
      for (const entry of dirents.slice(0, parsed.maxEntries)) {
        if (entry.isDirectory()) {
          entries.push({ name: entry.name, type: "dir" });
        } else {
          const stat = await fs
            .stat(path.join(check.targetPath, entry.name))
            .catch(() => null);
          entries.push({
            name: entry.name,
            type: "file",
            ...(stat ? { sizeBytes: stat.size } : {}),
          });
        }
      }

      entries.sort((a, b) => {
        if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      return {
        success: true,
        path: check.targetPath,
        totalEntries: dirents.length,
        truncated: dirents.length > parsed.maxEntries,
        entries,
      };
    },
  };
}

export function createWriteFileTool(allowedRoots: string | string[]): Tool {
  return {
    name: "write_file",
    description:
      "Create, overwrite, or append to a UTF-8 text file inside permitted local directories (workspace, Desktop, Documents, Downloads).",
    schema: writeFileSchema,
    permission: "MEDIUM",
    timeoutMs: 5_000,
    idempotent: false,

    async execute(args: unknown) {
      const parsed = writeFileSchema.parse(args);
      const check = await resolvePermittedPath(parsed.path, allowedRoots, {
        allowRootItself: false,
      });

      if (!check.ok) {
        return { success: false, error: check.error };
      }

      if (parsed.createDirs) {
        await fs.mkdir(path.dirname(check.targetPath), { recursive: true });
      }

      if (parsed.append) {
        await fs.appendFile(check.targetPath, parsed.content, "utf-8");
      } else {
        await fs.writeFile(check.targetPath, parsed.content, "utf-8");
      }

      return {
        success: true,
        path: check.targetPath,
        bytesWritten: Buffer.byteLength(parsed.content, "utf-8"),
        mode: parsed.append ? "append" : "write",
      };
    },
  };
}

export function createDeleteFileTool(allowedRoots: string | string[]): Tool {
  return {
    name: "delete_file",
    description:
      "Delete a single file (not directories) inside permitted local directories. Always requires confirmation.",
    schema: deleteFileSchema,
    permission: "HIGH",
    timeoutMs: 3_000,
    idempotent: false,

    async execute(args: unknown) {
      const parsed = deleteFileSchema.parse(args);
      const check = await resolvePermittedPath(parsed.path, allowedRoots, {
        allowRootItself: false,
        checkExistingRealpath: true,
      });

      if (!check.ok) {
        return { success: false, error: check.error };
      }

      const stat = await fs.stat(check.targetPath).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      });
      if (!stat) {
        return { success: false, error: "FILE_NOT_FOUND", path: check.targetPath };
      }
      if (stat.isDirectory()) {
        return { success: false, error: "IS_DIRECTORY", path: check.targetPath };
      }

      await fs.unlink(check.targetPath);
      return {
        success: true,
        deletedPath: check.targetPath,
      };
    },
  };
}

const searchFilesSchema = z.object({
  path: z.string().min(1).optional(),
  query: z.string().min(1).optional(),
  nameContains: z.string().min(1).optional(),
  maxResults: z.number().int().min(1).max(100).default(25),
});

const editFileSchema = z.object({
  path: z.string().min(1),
  target: z.string().min(1),
  replacement: z.string(),
  replaceAll: z.boolean().default(false),
});

const IGNORED_SEARCH_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  ".next",
  ".cache",
  "__pycache__",
]);

export function createSearchFilesTool(allowedRoots: string | string[]): Tool {
  const roots = normalizeAllowedRoots(allowedRoots);

  return {
    name: "search_files",
    description:
      "Recursively search file names and/or text contents inside permitted directories (workspace, Desktop, Documents, Downloads).",
    schema: searchFilesSchema,
    permission: "LOW",
    timeoutMs: 6_000,
    idempotent: true,
    returnUntrustedContent: true,

    async execute(args: unknown) {
      const parsed = searchFilesSchema.parse(args);
      if (!parsed.query && !parsed.nameContains) {
        return { success: false, error: "Provide at least 'query' or 'nameContains'." };
      }

      const rawRoot = parsed.path ?? roots[0] ?? ".";
      const check = await resolvePermittedPath(rawRoot, roots, {
        allowRootItself: true,
        checkExistingRealpath: true,
      });
      if (!check.ok) {
        return { success: false, error: check.error };
      }

      const matches: Array<{ file: string; line?: number; preview?: string }> = [];
      const needle = parsed.query?.toLowerCase();
      const nameNeedle = parsed.nameContains?.toLowerCase();
      const queue: string[] = [check.targetPath];
      let visitedFiles = 0;

      while (queue.length > 0 && matches.length < parsed.maxResults && visitedFiles < 1500) {
        const dir = queue.shift()!;
        const dirents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const entry of dirents) {
          if (matches.length >= parsed.maxResults || visitedFiles >= 1500) break;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!IGNORED_SEARCH_DIRS.has(entry.name)) {
              queue.push(full);
            }
            continue;
          }

          visitedFiles++;
          if (nameNeedle && !entry.name.toLowerCase().includes(nameNeedle)) {
            continue;
          }

          const fileCheck = await resolvePermittedPath(full, roots, {
            allowRootItself: false,
            checkExistingRealpath: true,
          });
          if (!fileCheck.ok) continue;

          if (!needle) {
            matches.push({ file: full });
            continue;
          }

          const stat = await fs.stat(full).catch(() => null);
          if (!stat || stat.size > 512_000) continue;

          const text = await fs.readFile(full, "utf-8").catch(() => "");
          if (!text || text.includes("\u0000")) continue;

          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length && matches.length < parsed.maxResults; i++) {
            if (lines[i]!.toLowerCase().includes(needle)) {
              matches.push({
                file: full,
                line: i + 1,
                preview: lines[i]!.trim().slice(0, 160),
              });
            }
          }
        }
      }

      return {
        success: true,
        root: check.targetPath,
        count: matches.length,
        matches,
      };
    },
  };
}

export function createEditFileTool(allowedRoots: string | string[]): Tool {
  return {
    name: "edit_file",
    description:
      "Make a targeted search-and-replace edit in an existing UTF-8 file inside permitted directories.",
    schema: editFileSchema,
    permission: "MEDIUM",
    timeoutMs: 5_000,
    idempotent: false,

    async execute(args: unknown) {
      const parsed = editFileSchema.parse(args);
      const check = await resolvePermittedPath(parsed.path, allowedRoots, {
        allowRootItself: false,
        checkExistingRealpath: true,
      });
      if (!check.ok) {
        return { success: false, error: check.error };
      }

      let raw: string;
      try {
        raw = await fs.readFile(check.targetPath, "utf-8");
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return { success: false, error: "FILE_NOT_FOUND", path: check.targetPath };
        }
        throw err;
      }

      const occurrences = raw.split(parsed.target).length - 1;
      if (occurrences === 0) {
        return { success: false, error: "TARGET_NOT_FOUND", path: check.targetPath };
      }
      if (!parsed.replaceAll && occurrences > 1) {
        return {
          success: false,
          error: "AMBIGUOUS_TARGET",
          occurrences,
          message: "Multiple matches found; pass more context or set replaceAll=true.",
        };
      }

      const updated = parsed.replaceAll
        ? raw.split(parsed.target).join(parsed.replacement)
        : raw.replace(parsed.target, parsed.replacement);

      await fs.writeFile(check.targetPath, updated, "utf-8");
      return {
        success: true,
        path: check.targetPath,
        replacements: parsed.replaceAll ? occurrences : 1,
      };
    },
  };
}

export function createFilesystemTools(allowedRoots: string | string[]): Tool[] {
  return [
    createListDirTool(allowedRoots),
    createSearchFilesTool(allowedRoots),
    createReadFileTool(allowedRoots),
    createWriteFileTool(allowedRoots),
    createEditFileTool(allowedRoots),
    createDeleteFileTool(allowedRoots),
  ];
}
