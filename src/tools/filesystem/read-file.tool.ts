import fs from "node:fs/promises";
import { z } from "zod";
import { Tool } from "../tool.interface.js";
import { resolvePermittedPath } from "./path-guard.js";

const readFileSchema = z.object({
  path: z.string().min(1),
  maxChars: z.number().int().min(1).max(20_000).default(8_000),
});

export function createReadFileTool(allowedRoots: string | string[]): Tool {
  return {
    name: "read_file",
    description:
      "Read a UTF-8 text file inside permitted local directories (workspace, Desktop, Documents, Downloads; supports ~ shortcuts like ~/Desktop/note.txt).",
    schema: readFileSchema,
    permission: "LOW",
    timeoutMs: 3_000,
    idempotent: true,
    returnUntrustedContent: true,

    async execute(args: unknown) {
      const parsed = readFileSchema.parse(args);
      const check = await resolvePermittedPath(parsed.path, allowedRoots, {
        allowRootItself: false,
        checkExistingRealpath: true,
      });

      if (!check.ok) {
        return { success: false, error: check.error };
      }

      const content = await fs.readFile(check.targetPath, "utf-8");
      return {
        success: true,
        path: parsed.path,
        content: content.slice(0, parsed.maxChars),
      };
    },
  };
}
