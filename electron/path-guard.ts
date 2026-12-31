// Shared containment-checked path resolution for agent file tools.
//
// Single source of truth for the safePath guard previously duplicated (with
// drift) between code-tools.ts and edit-tools.ts: strips the project-root
// prefix, refuses lexical escapes, refuses paths that traverse an in-repo
// symlink pointing outside the root (resolving the deepest existing ancestor
// for not-yet-existing files), and — for write-capable tools — refuses the
// legacy .deepagents state directory (Nexus state lives only in .nexus/).

import { promises as fs } from "node:fs";
import path from "node:path";
import { stripProjectRoot } from "./path-utils.js";
import { LEGACY_STATE_REJECTION } from "./state-guard.js";

export function isPathInsideRoot(candidate: string, root: string): boolean {
  const isWin = process.platform === "win32";
  const cmp = (p: string) => (isWin ? p.toLowerCase() : p);
  const candCmp = cmp(path.resolve(candidate));
  const rootCmp = cmp(path.resolve(root));
  if (candCmp === rootCmp) return true;
  const rootPrefix = rootCmp.endsWith(path.sep) ? rootCmp : `${rootCmp}${path.sep}`;
  return candCmp.startsWith(rootPrefix);
}

export async function safePath(
  projectRoot: string,
  requested: string,
  options: { forWrite?: boolean } = {},
): Promise<string> {
  if (typeof requested !== "string" || requested.includes("\0")) {
    throw new Error("Invalid file path.");
  }
  const root = await fs.realpath(path.resolve(projectRoot));
  const isWin = process.platform === "win32";
  const cmp = (p: string) => (isWin ? p.toLowerCase() : p);
  const rootCmp = cmp(root);
  const stripped = stripProjectRoot(requested, projectRoot);
  const candidate = path.resolve(root, stripped || ".");
  if (!isPathInsideRoot(candidate, root)) {
    throw new Error("Path escapes the selected project root.");
  }
  if (options.forWrite) {
    const relToRoot = path.relative(root, candidate).replace(/\\/g, "/").toLowerCase();
    if (relToRoot === ".deepagents" || relToRoot.startsWith(".deepagents/")) {
      throw new Error(LEGACY_STATE_REJECTION);
    }
  }
  // Resolve the existing target, or the nearest existing parent for a new
  // file. This prevents a lexical-safe path (or dangling symlink) from
  // traversing an in-repo symlink that points outside the selected project.
  let probe = candidate;
  while (cmp(probe) !== rootCmp) {
    try {
      const realProbe = await fs.realpath(probe);
      if (!isPathInsideRoot(realProbe, root)) {
        throw new Error("Path follows a symlink outside the selected project root.");
      }
      break;
    } catch (error: unknown) {
      if ((error as { code?: string })?.code !== "ENOENT") throw error;
      try {
        const lstat = await fs.lstat(probe);
        if (lstat.isSymbolicLink()) {
          const linkTarget = await fs.readlink(probe);
          const resolvedLink = path.resolve(path.dirname(probe), linkTarget);
          if (!isPathInsideRoot(resolvedLink, root)) {
            throw new Error("Path follows a dangling symlink outside the selected project root.");
          }
        }
      } catch (lstatError: unknown) {
        if ((lstatError as { code?: string })?.code !== "ENOENT") throw lstatError;
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return candidate;
}
