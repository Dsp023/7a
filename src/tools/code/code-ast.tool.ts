import fs from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { z } from "zod";
import { Tool } from "../tool.interface.js";
import { normalizeAllowedRoots, resolvePermittedPath } from "../filesystem/path-guard.js";

const findSymbolsSchema = z.object({
  path: z.string().min(1).optional(),
  query: z.string().min(1).optional(),
  maxSymbols: z.number().int().min(1).max(200).default(60),
});

export interface ExtractedSymbol {
  file: string;
  line: number;
  kind: "class" | "interface" | "type" | "enum" | "function" | "method" | "const";
  name: string;
  exported: boolean;
}

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", ".next", ".cache", "__pycache__"]);

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

export function extractAstSymbols(
  sourceText: string,
  fileLabel: string
): ExtractedSymbol[] {
  const sf = ts.createSourceFile(
    fileLabel,
    sourceText,
    ts.ScriptTarget.Latest,
    true
  );
  const symbols: ExtractedSymbol[] = [];

  const lineOf = (node: ts.Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      symbols.push({
        file: fileLabel,
        line: lineOf(node),
        kind: "function",
        name: node.name.text,
        exported: hasExportModifier(node),
      });
    } else if (ts.isClassDeclaration(node) && node.name) {
      const className = node.name.text;
      symbols.push({
        file: fileLabel,
        line: lineOf(node),
        kind: "class",
        name: className,
        exported: hasExportModifier(node),
      });
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
          symbols.push({
            file: fileLabel,
            line: lineOf(member),
            kind: "method",
            name: `${className}.${member.name.text}`,
            exported: false,
          });
        }
      }
      return;
    } else if (ts.isInterfaceDeclaration(node)) {
      symbols.push({
        file: fileLabel,
        line: lineOf(node),
        kind: "interface",
        name: node.name.text,
        exported: hasExportModifier(node),
      });
    } else if (ts.isTypeAliasDeclaration(node)) {
      symbols.push({
        file: fileLabel,
        line: lineOf(node),
        kind: "type",
        name: node.name.text,
        exported: hasExportModifier(node),
      });
    } else if (ts.isEnumDeclaration(node)) {
      symbols.push({
        file: fileLabel,
        line: lineOf(node),
        kind: "enum",
        name: node.name.text,
        exported: hasExportModifier(node),
      });
    } else if (ts.isVariableStatement(node)) {
      const exported = hasExportModifier(node);
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && (exported || (decl.initializer && ts.isArrowFunction(decl.initializer)))) {
          symbols.push({
            file: fileLabel,
            line: lineOf(decl),
            kind: decl.initializer && ts.isArrowFunction(decl.initializer) ? "function" : "const",
            name: decl.name.text,
            exported,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return symbols;
}

/**
 * TypeScript / JavaScript AST symbol indexer for tracing classes, functions,
 * methods, interfaces, types, and exported declarations across permitted codebases.
 */
export function createCodeAstTool(allowedRoots: string | string[]): Tool {
  const roots = normalizeAllowedRoots(allowedRoots);

  return {
    name: "find_symbols",
    description:
      "Parse TypeScript/JavaScript ASTs in a file or folder to locate classes, functions, methods, interfaces, types, and exported symbols.",
    schema: findSymbolsSchema,
    permission: "LOW",
    timeoutMs: 8_000,
    idempotent: true,
    returnUntrustedContent: true,

    async execute(args: unknown) {
      const parsed = findSymbolsSchema.parse(args);
      const rawTarget = parsed.path ?? roots[0] ?? ".";
      const check = await resolvePermittedPath(rawTarget, roots, {
        allowRootItself: true,
        checkExistingRealpath: true,
      });
      if (!check.ok) {
        return { success: false, error: check.error };
      }

      const stat = await fs.stat(check.targetPath).catch(() => null);
      if (!stat) {
        return { success: false, error: "PATH_NOT_FOUND", path: check.targetPath };
      }

      const files: string[] = [];
      if (stat.isFile()) {
        files.push(check.targetPath);
      } else {
        const queue: string[] = [check.targetPath];
        while (queue.length > 0 && files.length < 400) {
          const dir = queue.shift()!;
          const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
          for (const entry of entries) {
            if (files.length >= 400) break;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              if (!IGNORED_DIRS.has(entry.name)) queue.push(full);
            } else if (CODE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
              files.push(full);
            }
          }
        }
      }

      const q = parsed.query?.toLowerCase();
      const collected: ExtractedSymbol[] = [];

      for (const file of files) {
        if (collected.length >= parsed.maxSymbols) break;
        const raw = await fs.readFile(file, "utf-8").catch(() => "");
        if (!raw) continue;
        const syms = extractAstSymbols(raw, file);
        for (const sym of syms) {
          if (q && !sym.name.toLowerCase().includes(q)) continue;
          collected.push(sym);
          if (collected.length >= parsed.maxSymbols) break;
        }
      }

      return {
        success: true,
        target: check.targetPath,
        scannedFiles: files.length,
        count: collected.length,
        symbols: collected,
      };
    },
  };
}
