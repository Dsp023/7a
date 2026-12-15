import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { Tool } from "../tool.interface.js";

const readFileSchema = z.object({
  path: z.string().min(1),
  maxChars: z.number().int().min(1).max(20_000).default(8_000),
});

const BLOCKED_BASENAMES = new Set(["gateway.token", ".env", "credentials.json", "7a.json"]);

export function createReadFileTool(allowedRoot: string): Tool {
  const resolvedRoot = path.resolve(allowedRoot);

  return {
    name: "read_file",
    description: "Read a UTF-8 text file strictly inside the permitted workspace directory.",
    schema: readFileSchema,
    permission: "LOW",
    timeoutMs: 3_000,
    idempotent: true,
    returnUntrustedContent: true,

    async execute(args: unknown) {
      const parsed = readFileSchema.parse(args);
      const targetPath = path.resolve(resolvedRoot, parsed.path);

      // Path traversal boundary check
      const isInsideRoot =
        targetPath === resolvedRoot ||
        targetPath.startsWith(resolvedRoot + path.sep);

      const base = path.basename(targetPath).toLowerCase();
      if (!isInsideRoot || BLOCKED_BASENAMES.has(base) || base.startsWith(".env.")) {
        return { success: false, error: "PATH_ACCESS_DENIED" };
      }

      const content = await fs.readFile(targetPath, "utf-8");
      return {
        success: true,
        path: parsed.path,
        content: content.slice(0, parsed.maxChars),
      };
    },
  };
}