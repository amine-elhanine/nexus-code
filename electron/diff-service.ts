import { existsSync, promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import path from "node:path";
import { boundedExecFile } from "./shell-subprocess.js";
import { ensureGitRepo, getHeadCommit, resetNexusCommitsOnly } from "./repo-service.js";
import { writeFileAtomic } from "./atomic-write.js";

function runGitApply(cwd: string, args: string[], patch: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = execFile("git", args, { cwd, maxBuffer: 4_000_000, timeout: 30_000, windowsHide: true }, (error) => {
      if (error) reject(error);
      else resolve();
    });
    child.stdin?.on("error", () => {});
    child.stdin?.write(patch);
    child.stdin?.end();
  });
}

const execFileAsync = boundedExecFile;
export type WorkspaceDiffFile = { path: string; directory: string; name: string; additions: number; deletions: number; status: string; staged?: boolean; patch: string };
export type SplitDiffRow = {
  leftLine?: number;
  leftText?: string;
  leftType: "context" | "deleted" | "empty" | "hunk";
  rightLine?: number;
  rightText?: string;
  rightType: "context" | "added" | "empty" | "hunk";
  hunkHeader?: string;
};
export type GitStatusCode = "U" | "A" | "M" | "D" | "R";
export type WorkspaceGitStatusEntry = { path: string; code: GitStatusCode };

/**
 * Parses `git status --porcelain --untracked-files=all` into per-file
 * decoration codes for the explorer tree. Untracked files report as "U" (VS
 * Code green), staged-new as "A", modified as "M", deleted as "D", renamed
 * as "R" (decorating the NEW path only).
 */
export function parseGitStatusPorcelain(stdout: string): WorkspaceGitStatusEntry[] {
  const entries: WorkspaceGitStatusEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    // Porcelain v1 rows are exactly two status chars, a space, then the path —
    // anything else (blank lines, stray output) is skipped.
    if (!/^[ MADRCU?]{2} /.test(line)) continue;
    const x = line[0];
    const y = line[1];
    const raw = line.slice(3).trim();
    // Renames read "old -> new"; the new path is what the tree shows.
    const parts = raw.split(" -> ");
    const filePath = (parts[parts.length - 1] || raw).replace(/^"|"$/g, "").replace(/\\/g, "/");
    if (!filePath) continue;
    // Prefer the most user-visible change when index and worktree both moved.
    const code: GitStatusCode = x === "?" || y === "?" ? "U"
      : x === "D" || y === "D" ? "D"
      : x === "A" || y === "A" ? "A"
      : x === "R" || y === "R" ? "R"
      : "M";
    entries.push({ path: filePath, code });
  }
  return entries;
}

export async function getWorkspaceGitStatus(projectRoot: string): Promise<WorkspaceGitStatusEntry[]> {
  try {
    const { stdout } = await execFileAsync("git", ["--no-optional-locks", "-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"], { cwd: projectRoot, maxBuffer: 2_000_000 });
    return parseGitStatusPorcelain(stdout);
  } catch {
    return [];
  }
}

function parseNumstat(output: string) {
  return output.split(/\r?\n/).filter(Boolean).map((line) => {
    const [additions, deletions, ...pathParts] = line.split("\t");
    const filePath = pathParts.join("\t");
    return { path: filePath, additions: additions === "-" ? 0 : Number(additions) || 0, deletions: deletions === "-" ? 0 : Number(deletions) || 0 };
  });
}

const IGNORED_PREFIXES = [".nexus/", ".deepagents/", ".git/"];
function isIgnoredPath(p: string): boolean {
  const normalized = p.replace(/\\/g, "/");
  return IGNORED_PREFIXES.some((prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix) || normalized.includes(`/${prefix}`));
}

// Split a unified diff into one patch block per file, keyed by the path on the
// `+++ b/<path>` line. --no-renames is always passed, so a/b paths match.
function splitUnifiedDiff(output: string): Map<string, string> {
  const patches = new Map<string, string>();
  const blocks = output.split(/(?=^diff --git )/m);
  for (const block of blocks) {
    if (!block.startsWith("diff --git")) continue;
    const fileMatch = block.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    if (!fileMatch) continue;
    const filePath = fileMatch[2].replace(/\r$/, "");
    const decoded = filePath.startsWith('"') && filePath.endsWith('"')
      ? JSON.parse(filePath)
      : filePath;
    patches.set(decoded, block);
  }
  return patches;
}

export async function getWorkspaceDiffFiles(projectRoot: string): Promise<WorkspaceDiffFile[]> {
  try {
    let numstat = "";
    let unified = "";
    try {
      [numstat, unified] = await Promise.all([
        execFileAsync("git", ["-c", "core.quotepath=false", "diff", "HEAD", "--no-ext-diff", "--no-renames", "--numstat", "--", "."], { cwd: projectRoot, maxBuffer: 8_000_000 }).then((r) => r.stdout),
        execFileAsync("git", ["-c", "core.quotepath=false", "diff", "HEAD", "--no-ext-diff", "--no-renames", "--unified=3", "--", "."], { cwd: projectRoot, maxBuffer: 16_000_000 }).then((r) => r.stdout),
      ]);
    } catch {
      // No HEAD yet (repo without commits) — fall back to the index-less diff.
      try {
        [numstat, unified] = await Promise.all([
          execFileAsync("git", ["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-renames", "--numstat", "--", "."], { cwd: projectRoot, maxBuffer: 8_000_000 }).then((r) => r.stdout),
          execFileAsync("git", ["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-renames", "--unified=3", "--", "."], { cwd: projectRoot, maxBuffer: 16_000_000 }).then((r) => r.stdout),
        ]);
      } catch {
        numstat = "";
        unified = "";
      }
    }
    const patchesByPath = splitUnifiedDiff(unified);
    const tracked = parseNumstat(numstat).filter((item) => !isIgnoredPath(item.path));
    // Independent try: on non-git folders (e.g. Home) the diffs above
    // already failed — a status throw here must degrade to "no changes",
    // not propagate.
    let statusOutput = "";
    try {
      statusOutput = (await execFileAsync("git", ["-c", "core.quotepath=false", "status", "--porcelain=v1", "--untracked-files=all"], { cwd: projectRoot, maxBuffer: 8_000_000 })).stdout;
    } catch { /* non-git folder or git failure: no status info */ }
    const statusByPath = new Map<string, string>();
    const stagedByPath = new Map<string, boolean>();
    for (const line of statusOutput.split(/\r?\n/).filter(Boolean)) {
      const x = line[0] || " ";
      const code = line.slice(0, 2).trim() || "M";
      let rawPath = line.slice(3);
      if ((x === "R" || x === "C") && rawPath.includes(" -> ")) {
        rawPath = rawPath.split(" -> ").pop() || rawPath;
      }
      const filePath = rawPath.replace(/^"|"$/g, "");
      const normalizedPath = filePath.replace(/\\/g, "/");
      if (!isIgnoredPath(normalizedPath)) {
        statusByPath.set(normalizedPath, code);
        stagedByPath.set(normalizedPath, x !== " " && x !== "?");
      }
    }
    const entries = new Map<string, WorkspaceDiffFile>();
    for (const item of tracked) {
      const normalized = item.path.replace(/\\/g, "/");
      if (isIgnoredPath(normalized)) continue;
      const name = path.posix.basename(normalized); const directory = path.posix.dirname(normalized) === "." ? "" : `${path.posix.dirname(normalized)}/`;
      entries.set(normalized, { ...item, path: normalized, name, directory, status: statusByPath.get(normalized) || "M", staged: stagedByPath.get(normalized) ?? false, patch: "" });
    }
    for (const [filePath, status] of statusByPath) {
      if (entries.has(filePath) || !status.includes("?") && status !== "A") continue;
      const absolute = path.resolve(projectRoot, filePath);
      let additions = 0; let patch = "";
      try {
        const content = await fs.readFile(absolute, "utf8");
        additions = content ? content.split(/\r?\n/).length - (content.endsWith("\n") ? 1 : 0) : 0;
        patch = content.split(/\r?\n/).map((line) => `+${line}`).join("\n");
      } catch { /* Ignore unreadable files. */ }
      const name = path.posix.basename(filePath); const directory = path.posix.dirname(filePath) === "." ? "" : `${path.posix.dirname(filePath)}/`;
      entries.set(filePath, { path: filePath, name, directory, additions, deletions: 0, status, staged: stagedByPath.get(filePath) ?? false, patch });
    }
    for (const file of entries.values()) {
      file.patch = patchesByPath.get(file.path) || file.patch;
    }
    return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
  } catch {
    return [];
  }
}

export async function revertWorkspaceFile(projectRoot: string, relativePath: string): Promise<boolean> {
  const root = path.resolve(projectRoot);
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const target = path.resolve(root, normalized);
  if (!target.startsWith(`${root}${path.sep}`) && target !== root) {
    throw new Error("Target file escapes project root.");
  }
  try {
    const statusOutput = (await execFileAsync("git", ["-c", "core.quotepath=false", "status", "--porcelain=v1", "--", normalized], { cwd: root, maxBuffer: 100_000 })).stdout.trim();
    if (statusOutput.startsWith("??") || statusOutput.startsWith("A ") || statusOutput.startsWith("AM")) {
      if (statusOutput.startsWith("A ") || statusOutput.startsWith("AM")) {
        await execFileAsync("git", ["rm", "--cached", "-f", "--", normalized], { cwd: root, maxBuffer: 100_000 }).catch(() => {});
      }
      await fs.rm(target, { recursive: true, force: true });
      return true;
    }
    try {
      // Preserve the committed blob's bytes on Windows instead of allowing a
      // user's global core.autocrlf setting to rewrite line endings during a
      // discard operation.
      await execFileAsync("git", ["-c", "core.autocrlf=false", "checkout", "HEAD", "--", normalized], { cwd: root, maxBuffer: 100_000 });
      return true;
    } catch {
      await execFileAsync("git", ["-c", "core.autocrlf=false", "restore", normalized], { cwd: root, maxBuffer: 100_000 });
      return true;
    }
  } catch (error: any) {
    // Only delete when we explicitly confirmed via git status that the file
    // is untracked; never rm a tracked file just because git errored.
    const msg = String(error?.message || error || "");
    if (/untracked/i.test(msg)) {
      await fs.rm(target, { force: true });
      return true;
    }
    throw error;
  }
}

// Paths git clean must never delete during "Discard all", even untracked:
// agent telemetry, reinstallable-but-slow dirs, and local-only secrets.
const CLEAN_EXCLUDES = [
  ".nexus",
  ".deepagents",
  "node_modules",
  "dist",
  "dist-electron",
  "release",
  "coverage",
  ".env",
  ".env.*",
];

export async function revertAllWorkspaceChanges(projectRoot: string): Promise<boolean> {
  const root = path.resolve(projectRoot);
  try {
    try { await execFileAsync("git", ["-c", "core.autocrlf=false", "checkout", "HEAD", "--", "."], { cwd: root, maxBuffer: 200_000 }); } catch { /* ignore */ }
    // git clean -fd deletes EVERYTHING untracked — including telemetry dirs,
    // dependency installs, build output and local secrets. Those are never
    // "agent changes": exclude them explicitly. (UI still confirms first.)
    const args = ["clean", "-fd", ...CLEAN_EXCLUDES.flatMap((pattern) => ["-e", pattern])];
    try { await execFileAsync("git", args, { cwd: root, maxBuffer: 200_000 }); } catch { /* ignore */ }
    return true;
  } catch {
    return false;
  }
}

/**
 * Per-hunk discard (opencode-style accept/reject). Reverts a single `@@`
 * hunk of a tracked file by reverse-applying just that hunk, leaving the
 * rest of the file's changes intact. Untracked files have no HEAD hunk to
 * restore — use whole-file revert for those.
 */
export async function revertWorkspaceHunk(projectRoot: string, relativePath: string, hunkHeader: string): Promise<boolean> {
  const root = path.resolve(projectRoot);
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const target = path.resolve(root, normalized);
  if (!target.startsWith(`${root}${path.sep}`) && target !== root) throw new Error("Target file escapes project root.");
  if (!/^@@\s+-?\d+(,\d+)?\s+\+\d+(,\d+)?\s+@@/.test(hunkHeader.trim())) throw new Error("Invalid hunk header.");
  const diffs = await getWorkspaceDiffFiles(root);
  const file = diffs.find((d) => d.path === normalized);
  if (!file || !file.patch) throw new Error("No diff found for file.");
  const lines = file.patch.split(/\r?\n/);
  let headerEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("+++ ")) { headerEnd = i; break; }
  }
  if (headerEnd < 0) throw new Error("Cannot parse file patch header.");
  const fileHeader = lines.slice(0, headerEnd + 1);
  const wanted = hunkHeader.trim();
  const hunks: string[][] = [];
  let current: string[] | null = null;
  for (let i = headerEnd + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("@@ ")) {
      if (current) hunks.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) hunks.push(current);
  const match = hunks.find((h) => h[0].trim() === wanted);
  if (!match) throw new Error("Hunk not found in current diff.");
  const singlePatch = [...fileHeader, ...match].join("\n") + "\n";
  await runGitApply(root, ["apply", "-R", "--unidiff-zero", "--whitespace=nowarn", "-"], singlePatch);
  return true;
}

/**
 * Parse a unified git diff patch into paired side-by-side SplitDiffRow entries
 * suitable for inline or side-by-side renderers.
 */
export function parseSplitGitDiff(patch: string): SplitDiffRow[] {
  if (!patch) return [];
  const rawLines = patch.split(/\r?\n/);
  const rows: SplitDiffRow[] = [];
  let oldLine = 1;
  let newLine = 1;
  let currentHunk = "";
  let dels: Array<{ line: number; text: string }> = [];
  let adds: Array<{ line: number; text: string }> = [];

  const flushRuns = () => {
    const maxLen = Math.max(dels.length, adds.length);
    for (let i = 0; i < maxLen; i++) {
      const d = dels[i];
      const a = adds[i];
      rows.push({
        leftLine: d?.line,
        leftText: d?.text,
        leftType: d ? "deleted" : "empty",
        rightLine: a?.line,
        rightText: a?.text,
        rightType: a ? "added" : "empty",
        hunkHeader: currentHunk,
      });
    }
    dels = [];
    adds = [];
  };

  for (const line of rawLines) {
    if (
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("\\ No newline")
    ) {
      continue;
    }
    if (line.startsWith("@@")) {
      flushRuns();
      const match = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
      }
      currentHunk = line;
      rows.push({
        leftText: line,
        leftType: "hunk",
        rightText: line,
        rightType: "hunk",
        hunkHeader: line,
      });
      continue;
    }
    if (line.startsWith("-")) {
      dels.push({ line: oldLine++, text: line.slice(1) });
      continue;
    }
    if (line.startsWith("+")) {
      adds.push({ line: newLine++, text: line.slice(1) });
      continue;
    }
    flushRuns();
    const ctxText = line.startsWith(" ") ? line.slice(1) : line;
    rows.push({
      leftLine: oldLine++,
      leftText: ctxText,
      leftType: "context",
      rightLine: newLine++,
      rightText: ctxText,
      rightType: "context",
      hunkHeader: currentHunk,
    });
  }
  flushRuns();
  return rows;
}

function normalizeGitRelativePath(projectRoot: string, relativePath: string): string {
  const root = path.resolve(projectRoot);
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (!normalized || path.isAbsolute(normalized) || normalized.includes("\0")) {
    throw new Error("Invalid relative path.");
  }
  const target = path.resolve(root, normalized);
  if (!target.startsWith(`${root}${path.sep}`) && target !== root) {
    throw new Error("Target file escapes project root.");
  }
  if (isIgnoredPath(normalized)) {
    throw new Error("Refusing Git operation on protected internal path.");
  }
  return normalized;
}

export async function stageWorkspaceFile(projectRoot: string, relativePath: string): Promise<boolean> {
  const root = path.resolve(projectRoot);
  const normalized = normalizeGitRelativePath(root, relativePath);
  await execFileAsync("git", ["add", "-A", "--", normalized], { cwd: root, maxBuffer: 200_000 });
  return true;
}

export async function unstageWorkspaceFile(projectRoot: string, relativePath: string): Promise<boolean> {
  const root = path.resolve(projectRoot);
  const normalized = normalizeGitRelativePath(root, relativePath);
  const head = await getHeadCommit(root).catch(() => null);
  if (head) {
    await execFileAsync("git", ["reset", "-q", "HEAD", "--", normalized], { cwd: root, maxBuffer: 200_000 });
  } else {
    await execFileAsync("git", ["rm", "--cached", "-f", "--", normalized], { cwd: root, maxBuffer: 200_000 }).catch(() => {});
  }
  return true;
}

export async function stageAllWorkspaceChanges(projectRoot: string): Promise<boolean> {
  const root = path.resolve(projectRoot);
  await execFileAsync("git", ["add", "-A", "--", ".", ":!.nexus", ":!.deepagents"], { cwd: root, maxBuffer: 500_000 });
  return true;
}

export async function unstageAllWorkspaceChanges(projectRoot: string): Promise<boolean> {
  const root = path.resolve(projectRoot);
  const head = await getHeadCommit(root).catch(() => null);
  if (head) {
    await execFileAsync("git", ["reset", "-q", "HEAD", "--", "."], { cwd: root, maxBuffer: 500_000 });
  } else {
    await execFileAsync("git", ["rm", "--cached", "-rf", "--", "."], { cwd: root, maxBuffer: 500_000 }).catch(() => {});
  }
  return true;
}

export async function stageWorkspaceHunk(projectRoot: string, relativePath: string, hunkHeader: string): Promise<boolean> {
  const root = path.resolve(projectRoot);
  const normalized = normalizeGitRelativePath(root, relativePath);
  if (!/^@@\s+-?\d+(,\d+)?\s+\+\d+(,\d+)?\s+@@/.test(hunkHeader.trim())) {
    throw new Error("Invalid hunk header.");
  }
  let patch = "";
  try {
    patch = (await execFileAsync("git", ["diff", "--no-ext-diff", "--no-renames", "--unified=3", "--", normalized], { cwd: root, maxBuffer: 4_000_000 })).stdout;
  } catch {
    patch = "";
  }
  if (!patch) {
    const diffs = await getWorkspaceDiffFiles(root);
    patch = diffs.find((d) => d.path === normalized)?.patch || "";
  }
  if (!patch) throw new Error("No unstaged hunk patch found for file.");
  const lines = patch.split(/\r?\n/);
  let headerEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("+++ ")) { headerEnd = i; break; }
  }
  if (headerEnd < 0) throw new Error("Cannot parse file patch header.");
  const fileHeader = lines.slice(0, headerEnd + 1);
  const wanted = hunkHeader.trim();
  const hunks: string[][] = [];
  let current: string[] | null = null;
  for (let i = headerEnd + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("@@ ")) {
      if (current) hunks.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) hunks.push(current);
  const match = hunks.find((h) => h[0].trim() === wanted);
  if (!match) throw new Error("Hunk not found in unstaged diff.");
  const singlePatch = [...fileHeader, ...match].join("\n") + "\n";
  await runGitApply(root, ["apply", "--cached", "--unidiff-zero", "--whitespace=nowarn", "-"], singlePatch);
  return true;
}

export async function commitWorkspaceChanges(
  projectRoot: string,
  message: string,
  options?: { stageAllIfEmpty?: boolean; noVerify?: boolean }
): Promise<{ commitHash: string; branch: string; summary: string }> {
  const root = path.resolve(projectRoot);
  const msg = String(message || "").trim();
  if (!msg) throw new Error("Commit message cannot be empty.");

  // Ensure git identity exists locally if global git config omits it
  const nameCheck = await execFileAsync("git", ["config", "--get", "user.name"], { cwd: root, maxBuffer: 50_000 }).catch(() => ({ stdout: "" }));
  if (!nameCheck.stdout.trim()) {
    await execFileAsync("git", ["config", "user.name", "nexus"], { cwd: root, maxBuffer: 50_000 }).catch(() => {});
  }
  const emailCheck = await execFileAsync("git", ["config", "--get", "user.email"], { cwd: root, maxBuffer: 50_000 }).catch(() => ({ stdout: "" }));
  if (!emailCheck.stdout.trim()) {
    await execFileAsync("git", ["config", "user.email", "nexus@local"], { cwd: root, maxBuffer: 50_000 }).catch(() => {});
  }

  const staged = (await execFileAsync("git", ["diff", "--cached", "--name-only"], { cwd: root, maxBuffer: 500_000 }).catch(() => ({ stdout: "" }))).stdout.trim();
  if (!staged) {
    if (options?.stageAllIfEmpty === false) {
      throw new Error("No staged changes to commit.");
    }
    await stageAllWorkspaceChanges(root);
    const recheck = (await execFileAsync("git", ["diff", "--cached", "--name-only"], { cwd: root, maxBuffer: 500_000 }).catch(() => ({ stdout: "" }))).stdout.trim();
    if (!recheck) {
      throw new Error("Working tree is clean — nothing to commit.");
    }
  }

  const commitArgs = options?.noVerify ? ["commit", "--no-verify", "-m", msg] : ["commit", "-m", msg];
  const { stdout } = await execFileAsync("git", commitArgs, { cwd: root, maxBuffer: 1_000_000 });
  const commitHash = (await execFileAsync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, maxBuffer: 50_000 }).catch(() => ({ stdout: "" }))).stdout.trim();
  const branch = (await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, maxBuffer: 50_000 }).catch(() => ({ stdout: "HEAD" }))).stdout.trim() || "HEAD";
  return { commitHash, branch, summary: stdout.trim() };
}

export async function listGitBranches(projectRoot: string): Promise<{ current: string; branches: string[] }> {
  const root = path.resolve(projectRoot);
  try {
    const [curRes, listRes] = await Promise.all([
      execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, maxBuffer: 50_000 }).catch(() => ({ stdout: "" })),
      execFileAsync("git", ["branch", "--format=%(refname:short)"], { cwd: root, maxBuffer: 500_000 }).catch(() => ({ stdout: "" })),
    ]);
    const current = curRes.stdout.trim() || "main";
    const branches = listRes.stdout.split(/\r?\n/).map((b) => b.trim()).filter(Boolean);
    if (current && current !== "HEAD" && !branches.includes(current)) branches.unshift(current);
    return { current, branches };
  } catch {
    return { current: "main", branches: [] };
  }
}

export async function checkoutGitBranch(projectRoot: string, branch: string, createNew = false): Promise<{ branch: string }> {
  const root = path.resolve(projectRoot);
  const name = String(branch || "").trim();
  if (!name || name.startsWith("-") || !/^[a-zA-Z0-9._/-]+$/.test(name)) {
    throw new Error("Invalid branch name.");
  }
  const args = createNew ? ["checkout", "-b", name] : ["checkout", name];
  await execFileAsync("git", args, { cwd: root, maxBuffer: 500_000 });
  return { branch: name };
}

// Checkpoints persist to disk (.nexus/checkpoints/<id>/manifest.json) so an
// "Undo run" survives app restarts. Content is stored as utf8 text — the same
// fidelity the in-memory snapshot had; binary files are not checkpointed.
const MAX_CHECKPOINT_FILES = 2000;
// Size guards: a huge dirty binary would otherwise be fully base64'd into
// memory and one JSON manifest. Oversized files are skipped (restore falls
// back to revert-to-HEAD for them, same as unreadable files) and `truncated`
// is set so callers can tell the snapshot is partial. Per-file cap matches
// the readWorkspaceFileBase64 limit; the total cap bounds the whole manifest.
const MAX_CHECKPOINT_FILE_BYTES = 64 * 1024 * 1024;
const MAX_CHECKPOINT_TOTAL_BYTES = 256 * 1024 * 1024;

// `content` is utf8 text; `binary` (base64 buffer) marks files that must be
// restored byte-exact — reading binaries as utf8 round-trips to mojibake.
// `content: null` with no `binary` means the file did not exist before the run.
type CheckpointFileEntry = { path: string; content: string | null; binary?: string };
// headCommit is the git HEAD at snapshot time (null = unborn/non-git).
// It powers the durable undo layer: restore resets only Nexus-owned commits
// made after this point, never user commits.
type CheckpointManifest = { id: string; projectRoot: string; timestamp: string; truncated: boolean; headCommit: string | null; files: CheckpointFileEntry[] };

function checkpointsDir(projectRoot: string) {
  return path.join(projectRoot, ".nexus", "checkpoints");
}

function checkpointPath(projectRoot: string, checkpointId: string) {
  const safeId = checkpointId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(checkpointsDir(projectRoot), `${safeId}.json`);
}

// Same-process index: checkpoint id -> root it was created in. The manifest
// on disk is the source of truth across restarts (looked up under the caller's
// root, which post-restart is the project root), but within a live process a
// caller may pass a different root (e.g. a worktree path, or a stale caller)
// — the index resolves those without guessing.
const checkpointRootIndex = new Map<string, string>();

export async function createWorkspaceCheckpoint(projectRoot: string, checkpointId: string, opts?: { headCommit?: string | null }): Promise<string> {
  const root = path.resolve(projectRoot);
  const diffs = await getWorkspaceDiffFiles(root);
  const files: CheckpointFileEntry[] = [];
  let truncated = false;
  let totalBytes = 0;
  for (const file of diffs) {
    if (files.length >= MAX_CHECKPOINT_FILES) { truncated = true; break; }
    try {
      const buf = await fs.readFile(path.resolve(root, file.path));
      if (buf.length > MAX_CHECKPOINT_FILE_BYTES || totalBytes + buf.length > MAX_CHECKPOINT_TOTAL_BYTES) {
        truncated = true;
        continue;
      }
      totalBytes += buf.length;
      // git's own binary heuristic: a NUL in the leading bytes means utf8
      // round-tripping would corrupt the file on restore.
      const sniffEnd = Math.min(buf.length, 8192);
      let binary = false;
      for (let i = 0; i < sniffEnd; i++) { if (buf[i] === 0) { binary = true; break; } }
      if (binary) {
        files.push({ path: file.path, content: null, binary: buf.toString("base64") });
      } else {
        files.push({ path: file.path, content: buf.toString("utf8") });
      }
    } catch {
      // Unreadable dirty file: no entry. Restore then falls back to
      // revert-to-HEAD for it instead of deleting it (the old null marker
      // was interpreted as "did not exist" and would have removed it).
    }
  }
  let headCommit: string | null = opts?.headCommit ?? null;
  if (opts?.headCommit === undefined) {
    try {
      headCommit = await getHeadCommit(root);
    } catch {
      headCommit = null;
    }
  }
  const manifest: CheckpointManifest = { id: checkpointId, projectRoot: root, timestamp: new Date().toISOString(), truncated, headCommit, files };
  // Atomic (mkdirs internally): a crash mid-write must not leave a truncated
  // manifest — the checkpoint would be silently unrestorable after a restart.
  await writeFileAtomic(checkpointPath(root, checkpointId), JSON.stringify(manifest));
  checkpointRootIndex.set(checkpointId, root);
  return checkpointId;
}

// Finding the manifest file needs a root to look in. Check the in-process
// index first (covers caller paths that differ from the checkpoint's root),
// then search the caller's root and its worktree siblings (covers restarts).
async function loadCheckpoint(projectRoot: string, checkpointId: string): Promise<CheckpointManifest | null> {
  const roots = new Set<string>();
  const indexed = checkpointRootIndex.get(checkpointId);
  if (indexed) roots.add(indexed);
  const callerRoot = path.resolve(projectRoot);
  roots.add(callerRoot);
  try {
    // A worktree execution root: the checkpoint may live in the main root.
    const mainRootGuess = path.dirname(path.dirname(callerRoot));
    if (existsSync(path.join(mainRootGuess, ".nexus", "worktrees"))) roots.add(mainRootGuess);
    // A main root: checkpoints may have been taken inside one of its worktrees.
    const worktreesDir = path.join(callerRoot, ".nexus", "worktrees");
    if (existsSync(worktreesDir)) {
      for (const entry of await fs.readdir(worktreesDir)) {
        roots.add(path.join(worktreesDir, entry));
      }
    }
  } catch { /* best effort — keep the roots collected so far */ }
  for (const root of roots) {
    try {
      const raw = JSON.parse(await fs.readFile(checkpointPath(root, checkpointId), "utf8")) as Partial<CheckpointManifest>;
      if (raw && raw.id === checkpointId) {
        // Backfill pre-headCommit manifests.
        const manifest: CheckpointManifest = {
          id: raw.id,
          projectRoot: raw.projectRoot || root,
          timestamp: raw.timestamp || new Date(0).toISOString(),
          truncated: Boolean(raw.truncated),
          headCommit: raw.headCommit ?? null,
          files: Array.isArray(raw.files) ? raw.files as CheckpointManifest["files"] : [],
        };
        return manifest;
      }
    } catch { /* try next root */ }
  }
  return null;
}

export async function restoreWorkspaceCheckpoint(projectRoot: string, checkpointId: string): Promise<boolean> {
  const checkpoint = await loadCheckpoint(projectRoot, checkpointId);
  if (!checkpoint) {
    throw new Error(`Unknown checkpoint "${checkpointId}". It may predate checkpoint persistence or belong to another project, so the workspace cannot be safely rolled back.`);
  }
  // The manifest's recorded root is the restore target: the snapshot was
  // taken there, so its relative paths only make sense against it.
  const root = checkpoint.projectRoot;
  const snapshot = new Map(checkpoint.files.map((entry) => [entry.path, entry] as const));
  const currentDiffs = await getWorkspaceDiffFiles(root);
  const unionPaths = new Set([...snapshot.keys(), ...currentDiffs.map((d) => d.path)]);
  // Durable layer FIRST: if Nexus auto-committed on an isolated session branch
  // since the snapshot, roll those commits back BEFORE restoring files —
  // `git reset --hard` checks the preRunHead blob into the worktree for every
  // tracked file and would otherwise overwrite the content restored below.
  // Mixed/user commits are left untouched by resetNexusCommitsOnly.
  try {
    await resetNexusCommitsOnly(root, checkpoint.headCommit ?? null);
  } catch { /* best effort — the file restore below still runs */ }
  const resolvedRoot = path.resolve(root);
  const rootPrefix = process.platform === "win32" ? resolvedRoot.toLowerCase() + path.sep : resolvedRoot + path.sep;
  for (const filePath of unionPaths) {
    if (!filePath || path.isAbsolute(filePath) || filePath.includes("\0")) continue;
    const prior = snapshot.get(filePath);
    const abs = path.resolve(resolvedRoot, filePath);
    const cmpAbs = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (!cmpAbs.startsWith(rootPrefix)) {
      throw new Error(`Refusing to restore checkpoint path outside workspace: ${filePath}`);
    }
    const relFromRoot = path.relative(resolvedRoot, abs).replace(/\\/g, "/");
    if (relFromRoot === ".git" || relFromRoot.startsWith(".git/")) {
      throw new Error(`Refusing to overwrite .git internals during checkpoint restore: ${filePath}`);
    }
    if (prior === undefined) {
      // Clean before the run, changed since — back to HEAD.
      await revertWorkspaceFile(root, filePath);
    } else if (prior.binary !== undefined) {
      // Byte-exact restore for binary snapshots (utf8 round-trip = mojibake).
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await writeFileAtomic(abs, Buffer.from(prior.binary, "base64"));
    } else if (prior.content === null) {
      // Did not exist before the run — remove it (also no-op if already gone).
      await fs.rm(abs, { force: true, recursive: true });
    } else {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await writeFileAtomic(abs, prior.content);
    }
  }
  return true;
}

export async function deleteWorkspaceCheckpoint(projectRoot: string, checkpointId: string): Promise<void> {
  checkpointRootIndex.delete(checkpointId);
  try {
    await fs.rm(checkpointPath(path.resolve(projectRoot), checkpointId), { force: true });
  } catch { /* best effort */ }
}
