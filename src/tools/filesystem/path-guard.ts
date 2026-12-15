import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const BLOCKED_BASENAMES = new Set([
  "gateway.token",
  ".env",
  "credentials.json",
  "7a.json",
  "skills.lock",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
]);

const BLOCKED_EXTENSIONS = new Set([".pem", ".key", ".pfx", ".p12"]);

export function expandHomePath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(target: string, root: string, allowRootItself: boolean): boolean {
  const normTarget = normalizeForCompare(target);
  const normRoot = normalizeForCompare(root);
  if (normTarget === normRoot) return allowRootItself;
  const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normTarget.startsWith(rootWithSep);
}

function getBlockedSystemRoots(): string[] {
  const roots = [
    path.join(os.homedir(), ".ssh"),
    path.join(os.homedir(), ".gnupg"),
    path.join(os.homedir(), ".aws"),
  ];
  if (process.platform === "win32") {
    const winDir = process.env.SystemRoot ?? "C:\\Windows";
    roots.push(winDir, "C:\\Program Files", "C:\\Program Files (x86)");
  } else {
    roots.push("/etc", "/usr", "/bin", "/sbin", "/var", "/System");
  }
  return roots;
}

function isSecretOrBlockedTarget(targetPath: string): boolean {
  const base = path.basename(targetPath).toLowerCase();
  const ext = path.extname(base);
  if (BLOCKED_BASENAMES.has(base) || base.startsWith(".env.") || BLOCKED_EXTENSIONS.has(ext)) {
    return true;
  }
  return getBlockedSystemRoots().some((sysRoot) => isInsideRoot(targetPath, sysRoot, true));
}

async function resolveNearestExistingRealpath(targetPath: string): Promise<string | null> {
  let cursor = path.resolve(targetPath);
  while (true) {
    try {
      return await fs.realpath(cursor);
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return null;
      cursor = parent;
    }
  }
}

export function normalizeAllowedRoots(allowedRoots: string | string[]): string[] {
  const list = Array.isArray(allowedRoots) ? allowedRoots : [allowedRoots];
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const item of list) {
    if (!item.trim()) continue;
    const abs = path.resolve(expandHomePath(item));
    const key = normalizeForCompare(abs);
    if (!seen.has(key)) {
      seen.add(key);
      resolved.push(abs);
    }
  }
  return resolved;
}

export type PathCheckResult =
  | { ok: true; targetPath: string; matchedRoot: string }
  | { ok: false; error: "PATH_ACCESS_DENIED" };

/**
 * Validates that a target path (and its canonical realpath, guarding against symlinks)
 * resides strictly within one of the configured allowedRoots and is not a secret or OS file.
 */
export async function resolvePermittedPath(
  rawPath: string,
  allowedRoots: string | string[],
  options: { allowRootItself?: boolean; checkExistingRealpath?: boolean } = {}
): Promise<PathCheckResult> {
  const roots = normalizeAllowedRoots(allowedRoots);
  if (roots.length === 0) return { ok: false, error: "PATH_ACCESS_DENIED" };

  const allowRootItself = options.allowRootItself ?? true;
  const expanded = expandHomePath(rawPath);
  const baseRoot = roots[0]!;
  const targetPath = path.resolve(baseRoot, expanded);

  if (isSecretOrBlockedTarget(targetPath)) {
    return { ok: false, error: "PATH_ACCESS_DENIED" };
  }

  const matchedRoot = roots.find((root) => isInsideRoot(targetPath, root, allowRootItself));
  if (!matchedRoot) {
    return { ok: false, error: "PATH_ACCESS_DENIED" };
  }

  const realTarget = options.checkExistingRealpath
    ? await fs.realpath(targetPath).catch(() => null)
    : await resolveNearestExistingRealpath(targetPath);

  if (realTarget) {
    const realRoot = await fs.realpath(matchedRoot).catch(() => matchedRoot);
    if (
      isSecretOrBlockedTarget(realTarget) ||
      !isInsideRoot(realTarget, realRoot, true)
    ) {
      return { ok: false, error: "PATH_ACCESS_DENIED" };
    }
  }

  return { ok: true, targetPath, matchedRoot };
}
