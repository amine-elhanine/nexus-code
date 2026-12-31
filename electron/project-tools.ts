import { boundedExecFile } from "./shell-subprocess.js";
import { promises as fs } from "node:fs";
import { realpathSync } from "node:fs";
import path from "node:path";
import { isPathInsideRoot } from "./path-guard.js";
import { getBlockedStatePathReason } from "./state-guard.js";

const execFileAsync = boundedExecFile;

const IGNORED = new Set([
  ".git",
  ".nexus",
  ".deepagents",
  "node_modules",
  "dist",
  "dist-electron",
  ".next",
  ".turbo",
  "coverage",
  ".DS_Store",
]);

export function safePath(projectRoot: string, requested: string) {
  const root = path.resolve(projectRoot);
  const candidate = path.resolve(root, requested || ".");
  if (!isPathInsideRoot(candidate, root)) {
    throw new Error("Path escapes the selected project root.");
  }
  // Symlink containment: a link inside the workspace must not point the read
  // outside of it. Lexical checks cannot see junctions/symlinks, so the real
  // locations are compared. For not-yet-existing write targets, the deepest
  // existing ancestor is resolved and must still be inside the (real) root.
  // ENOENT/EXDEV style fs hiccups degrade quietly to the lexical check.
  let escapesViaSymlink = false;
  try {
    const realRoot = realpathSync(root);
    let probe = candidate;
    let realProbe: string;
    try {
      realProbe = realpathSync(probe);
    } catch {
      // Missing target: walk up to the nearest existing ancestor.
      while (true) {
        const parent = path.dirname(probe);
        if (parent === probe) { realProbe = realpathSync(parent); break; }
        try { realProbe = realpathSync(parent); break; } catch { probe = parent; }
      }
    }
    if (!isPathInsideRoot(realProbe, realRoot)) {
      escapesViaSymlink = true;
    }
  } catch {
    /* containment probe failed (fs quirk) — lexical check already passed */
  }
  if (escapesViaSymlink) {
    throw new Error("Path escapes the selected project root via symlink redirection.");
  }
  return candidate;
}

async function walk(root: string, current = root, depth = 0): Promise<string[]> {
  if (depth > 6) return [];
  const entries = await fs.readdir(current, { withFileTypes: true });
  // Explorer order (VS Code style): folders first, then files, each group
  // sorted by name. Applied at every level since walk recurses per folder.
  entries.sort((a, b) => {
    const aDir = a.isDirectory() ? 0 : 1;
    const bDir = b.isDirectory() ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
  const output: string[] = [];
  for (const entry of entries) {
    if (IGNORED.has(entry.name)) continue;
    const absolute = path.join(current, entry.name);
    const relative = path.relative(root, absolute) || ".";
    output.push(entry.isDirectory() ? `${relative}/` : relative);
    if (entry.isDirectory()) output.push(...(await walk(root, absolute, depth + 1)));
  }
  return output;
}

export async function listWorkspaceFiles(projectRoot: string) {
  return (await walk(projectRoot)).slice(0, 800);
}

export async function readWorkspaceFile(projectRoot: string, file: string) {
  const target = safePath(projectRoot, file);
  const buffer = await fs.readFile(target);
  // Binary files (Office/ZIP/media/fonts/...) decode to mojibake as UTF-8 —
  // and saving that text back through writeWorkspaceFile would corrupt the
  // file permanently. Refuse at the read boundary; the editor UI routes
  // these to the file previewer instead. NUL-byte sniff is the same
  // heuristic git uses (first 8 KB).
  const sniffEnd = Math.min(buffer.length, 8192);
  if (buffer.subarray(0, sniffEnd).includes(0)) {
    throw new Error(`Binary file: ${file} cannot be shown in the code editor.`);
  }
  const content = buffer.toString("utf8");
  return { file, content, lines: content.split(/\r?\n/).length };
}

/** Preview reads above this size are refused — base64 over IPC stops being fun well before it. */
const MAX_PREVIEW_FILE_BYTES = 64 * 1024 * 1024;

export async function readWorkspaceFileBase64(projectRoot: string, file: string) {
  const target = safePath(projectRoot, file);
  const stat = await fs.stat(target);
  if (!stat.isFile()) throw new Error(`Not a file: ${file}`);
  if (stat.size > MAX_PREVIEW_FILE_BYTES) {
    throw new Error(`File is too large to preview (${Math.round(stat.size / (1024 * 1024))} MB).`);
  }
  const buffer = await fs.readFile(target);
  return { name: path.basename(target), path: file, size: stat.size, base64: buffer.toString("base64") };
}

export async function writeWorkspaceFile(projectRoot: string, file: string, content: string) {
  const blocked = getBlockedStatePathReason(file, projectRoot);
  if (blocked) throw new Error(blocked);
  const target = safePath(projectRoot, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content, "utf8");
  return { file, content, lines: content.split(/\r?\n/).length };
}

export async function getWorkspaceGit(projectRoot: string) {
  try {
    const [{ stdout: branch }, { stdout: status }] = await Promise.all([
      execFileAsync("git", ["branch", "--show-current"], { cwd: projectRoot, maxBuffer: 200000 }),
      execFileAsync("git", ["--no-optional-locks", "status", "--porcelain=v1", "--branch"], { cwd: projectRoot, maxBuffer: 200000 }),
    ]);
    const lines = status.trim().split(/\r?\n/).filter(Boolean);
    return { isRepository: true, branch: branch.trim() || "HEAD", status: lines.slice(1), aheadBehind: lines[0] || "" };
  } catch {
    return { isRepository: false, branch: "No Git repository", status: [], aheadBehind: "" };
  }
}
