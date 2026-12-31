import { promises as fs } from "node:fs";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { tool } from "./agentcore/tools.js";
import { z } from "zod";
import { stripProjectRoot } from "./path-utils.js";
import { safePath as sharedSafePath } from "./path-guard.js";
import { getBlockedStatePathReason } from "./state-guard.js";
import { collectPostEditDiagnostics } from "./lsp-service.js";

// Containment/symlink guard shared with code-tools (path-guard.ts); the
// write-capable tools here additionally refuse the legacy .deepagents dir.
const safePath = (projectRoot: string, requested: string) => sharedSafePath(projectRoot, requested, { forWrite: true });

type PatchOp =
  | { kind: "add"; file: string; body: string }
  | { kind: "update"; file: string; body: string; expectedHash?: string }
  | { kind: "delete"; file: string }
  | { kind: "move"; from: string; to: string };

/**
 * Opencode-style apply_patch: one atomic multi-file edit instead of N
 * sequential edit_file calls. Marker format (paths relative to root):
 *   *** Add File: src/new.ts
 *   <body>
 *   *** Update File: src/existing.ts
 *   <body>
 *   *** Move to: src/renamed.ts  (follows an Update/Add block as source)
 *   *** Delete File: src/obsolete.ts
 */
// "*** Update File: a.ts (sha256: <hash>)" — split the optional integrity
// suffix off the header target.
function splitShaSuffix(raw: string): { file: string; hash?: string } {
  const hashMatch = raw.match(/^(.*?)\s*\(sha256:\s*([a-f0-9]{64})\)\s*$/i);
  return hashMatch
    ? { file: (hashMatch[1] || "").trim(), hash: hashMatch[2].toLowerCase() }
    : { file: raw.trim() };
}

export function parsePatchText(patchText: string): PatchOp[] {
  const ops: PatchOp[] = [];
  const lines = patchText.split(/\r?\n/);
  let current: { header: string; file: string; body: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    const { file, hash } = splitShaSuffix(current.file);
    if (!file) {
      current = null;
      return;
    }
    if (current.header.startsWith("add")) ops.push({ kind: "add", file, body: current.body.join("\n") });
    else ops.push({ kind: "update", file, body: current.body.join("\n"), ...(hash ? { expectedHash: hash } : {}) });
    current = null;
  };
  for (const line of lines) {
    const m = line.match(/^\*\*\*\s*(Add File|Update File|Delete File|Move to)\s*:?\s*(.*)$/i);
    if (m) {
      const kind = m[1].toLowerCase();
      const target = (m[2] || "").trim();
      if (kind.startsWith("delete")) {
        flush();
        if (target) ops.push({ kind: "delete", file: target });
      } else if (kind.startsWith("move")) {
        // Move applies to the pending block: apply its body (if any) to the
        // ORIGINAL path first, then rename. Dropping the body would silently
        // lose the block's edits; the `from` must also carry no sha256 suffix.
        if (current && target) {
          const { file, hash } = splitShaSuffix(current.file);
          const body = current.body.join("\n");
          if (file && body.trim()) {
            if (current.header.startsWith("add")) ops.push({ kind: "add", file, body });
            else ops.push({ kind: "update", file, body, ...(hash ? { expectedHash: hash } : {}) });
          }
          if (file) ops.push({ kind: "move", from: file, to: target });
          current = null;
        } else if (target) {
          flush();
        }
      } else {
        flush();
        current = { header: kind, file: target, body: [] };
      }
    } else if (current) {
      current.body.push(line);
    }
  }
  flush();
  return ops;
}

const ATTACH_IMPORT_EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "text/x-tex": "tex",
  "text/markdown": "md",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/json": "json",
  "text/yaml": "yaml",
};

function parseAttachedFile(source: string): { mime: string; data: Buffer; suggestedName: string } | null {
  // importableAttachments entries are `data:<mime>;base64,<payload>[#<name>]`.
  const hashIdx = source.lastIndexOf("#");
  const suggestedName = hashIdx > 0 ? decodeURIComponent(source.slice(hashIdx + 1)) : "attachment";
  const dataUrl = hashIdx > 0 ? source.slice(0, hashIdx) : source;
  const match = dataUrl.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([\s\S]+)$/);
  if (!match) return null;
  const mime = (match[1] || "application/octet-stream").toLowerCase();
  const data = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  return { mime, data, suggestedName };
}

// Typographic → ASCII normalization for FUZZY MATCHING ONLY (never applied to
// output). Weak models copy smart quotes, em-dashes and non-breaking spaces
// out of rendered content; the file usually contains the plain ASCII forms.
const TYPOGRAPHIC_MAP: Array<[RegExp, string]> = [
  [/[\u2018\u2019\u201A\u201B\u2032]/g, "'"],
  [/[\u201C\u201D\u201E\u201F\u2033]/g, '"'],
  [/[\u2013\u2014\u2212]/g, "-"],
  [/[\u00A0\u2007\u202F]/g, " "],
  [/\u2026/g, "..."],
];

function normalizeTypographic(text: string): string {
  let out = text;
  for (const [pattern, replacement] of TYPOGRAPHIC_MAP) out = out.replace(pattern, replacement);
  return out;
}

const indentOf = (line: string): string => (line.match(/^[ \t]*/) || [""])[0];

/**
 * Splice a fuzzy-matched region while PRESERVING the file's indentation:
 * when the search block was matched with stripped leading whitespace, the
 * replacement's first line inherits the matched file line's indent. Without
 * this, fuzzy tiers silently de-indent edited code (a pre-existing bug the
 * G5 tests caught).
 */
function spliceFuzzy(resultLines: string[], matchIdx: number, searchLines: string[], replace: string): string[] {
  const replaceLines = replace.split("\n");
  const firstNonEmptyOffset = Math.max(0, searchLines.findIndex((l) => l.trim().length > 0));
  const fileIndent = indentOf(resultLines[matchIdx + firstNonEmptyOffset] ?? resultLines[matchIdx] ?? "");
  const searchIndent = indentOf(searchLines[firstNonEmptyOffset] ?? searchLines[0] ?? "");
  if (searchIndent !== fileIndent) {
    const deltaAdd = fileIndent.startsWith(searchIndent) ? fileIndent.slice(searchIndent.length) : null;
    const deltaRemove = searchIndent.startsWith(fileIndent) ? searchIndent.length - fileIndent.length : 0;
    for (let k = 0; k < replaceLines.length; k++) {
      const line = replaceLines[k];
      if (!line.trim()) continue;
      if (searchIndent && line.startsWith(searchIndent)) {
        replaceLines[k] = fileIndent + line.slice(searchIndent.length);
      } else if (deltaAdd !== null && !searchIndent) {
        replaceLines[k] = deltaAdd + line;
      } else if (deltaRemove > 0 && indentOf(line).length >= deltaRemove) {
        replaceLines[k] = line.slice(deltaRemove);
      } else if (k === 0) {
        replaceLines[k] = fileIndent + line.trimStart();
      }
    }
  }
  resultLines.splice(matchIdx, searchLines.length, replaceLines.join("\n"));
  return resultLines;
}

export function applySearchReplaceBlocks(original: string, updateBody: string): string | null {
  const blockRegex = /<<<<<<< SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>>/g;
  const matches = [...updateBody.matchAll(blockRegex)];
  if (matches.length === 0) return null;

  const hadCrlf = original.includes("\r\n");
  let result = original.replace(/\r\n/g, "\n");
  for (const match of matches) {
    const search = match[1].replace(/\r\n/g, "\n");
    const replace = match[2].replace(/\r\n/g, "\n");

    // 1. Exact match (reject ambiguous multi-matches instead of mutating the first)
    if (search.length > 0 && result.includes(search)) {
      const occurrences = result.split(search).length - 1;
      if (occurrences > 1) {
        throw new Error(`Ambiguous SEARCH block matched ${occurrences} locations in target file. Include more surrounding context in SEARCH to uniquely identify the target.`);
      }
      result = result.replace(search, () => replace);
      continue;
    }

    const resultLines = result.split("\n");
    const searchLines = search.split("\n");

    const findUniqueLineMatch = (
      haystackLines: string[],
      needleLines: string[],
      lineMatch: (a: string, b: string) => boolean
    ): number => {
      const found: number[] = [];
      for (let i = 0; i <= haystackLines.length - needleLines.length; i++) {
        let matched = true;
        for (let j = 0; j < needleLines.length; j++) {
          if (!lineMatch(haystackLines[i + j], needleLines[j])) {
            matched = false;
            break;
          }
        }
        if (matched) found.push(i);
      }
      if (found.length > 1) {
        throw new Error(`Ambiguous SEARCH block matched ${found.length} locations (lines ${found.map((idx) => idx + 1).join(", ")}). Include more surrounding context in SEARCH to uniquely identify the target.`);
      }
      return found.length === 1 ? found[0] : -1;
    };

    // 2. Trailing whitespace & line-ending normalized match
    const cleanSearchLines = searchLines.map((l) => l.trimEnd());
    let matchIdx = findUniqueLineMatch(resultLines, cleanSearchLines, (a, b) => a.trimEnd() === b);

    if (matchIdx !== -1) {
      result = spliceFuzzy(resultLines, matchIdx, searchLines, replace).join("\n");
      continue;
    }

    // 3. Trimmed line matching (indentation-tolerant)
    const trimmedSearchLines = searchLines.map((l) => l.trim());
    matchIdx = findUniqueLineMatch(resultLines, trimmedSearchLines, (a, b) => a.trim() === b);

    if (matchIdx !== -1) {
      result = spliceFuzzy(resultLines, matchIdx, searchLines, replace).join("\n");
      continue;
    }

    // 4. Typographic normalization: match on quote/dash/space-normalized
    // lines, splice the ORIGINAL lines (replacement is used verbatim).
    const normResultLines = resultLines.map(normalizeTypographic);
    const normSearchLines = searchLines.map(normalizeTypographic);
    matchIdx = findUniqueLineMatch(normResultLines, normSearchLines, (a, b) => a.trim() === b.trim());

    if (matchIdx !== -1) {
      result = spliceFuzzy(resultLines, matchIdx, searchLines, replace).join("\n");
      continue;
    }

    // All tiers missed. Miss hints (OpenCode parity): tell the model whether
    // the edit is already applied and where the closest region is, so a
    // failed edit costs one informed retry instead of blind re-reads.
    const hints: string[] = [];
    const normResult = normalizeTypographic(result);
    const normReplace = normalizeTypographic(replace);
    if (replace.trim() && (result.includes(replace) || normResult.includes(normReplace))) {
      hints.push("The replacement text is ALREADY PRESENT in the file — this edit may have been applied already. Re-read the region before retrying, or move on.");
    }
    if (searchLines.length > 0) {
      let bestIdx = -1;
      let bestScore = -1;
      for (let i = 0; i <= Math.max(0, resultLines.length - searchLines.length); i++) {
        let score = 0;
        for (let j = 0; j < searchLines.length; j++) {
          if (resultLines[i + j]?.trim() === searchLines[j]?.trim()) score++;
        }
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0 && bestScore > 0) {
        const near = resultLines.slice(bestIdx, bestIdx + searchLines.length).map((l) => l.slice(0, 120));
        hints.push(`Closest match near line ${bestIdx + 1} (${bestScore} of ${searchLines.length} lines matched):\n${near.join("\n")}`);
      }
    }
    const hintBlock = hints.length ? `\n\nHints:\n- ${hints.join("\n- ")}` : "";
    throw new Error(`Search block not found in target file:\n${search.slice(0, 200)}${hintBlock}`);
  }

  const out = result.replace(/\s+$/, "") + "\n";
  return hadCrlf ? out.replace(/\n/g, "\r\n") : out;
}

export function applyUnifiedDiffHunks(original: string, updateBody: string): string | null {
  updateBody = String(updateBody ?? "").replace(/\r\n/g, "\n");
  if (!/^@@ -\d+/m.test(updateBody)) return null;

  const hunkRegex = /@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@[^\n]*\n([\s\S]*?)(?=(?:\n@@ -|\n\*\*\*|$))/g;
  const hunks = [...updateBody.matchAll(hunkRegex)];
  if (hunks.length === 0) return null;

  const hadCrlf = original.includes("\r\n");
  const lines = original.replace(/\r\n/g, "\n").split("\n");

  for (const hunk of hunks) {
    const origStart = Math.max(0, parseInt(hunk[1], 10) - 1);
    const hunkBody = hunk[5];
    const hunkLines = hunkBody.split("\n");

    const expectedOldLines: string[] = [];
    const newLines: string[] = [];

    for (const hl of hunkLines) {
      if (hl.startsWith("+")) {
        newLines.push(hl.slice(1));
      } else if (hl.startsWith("-")) {
        expectedOldLines.push(hl.slice(1));
      } else if (hl.startsWith(" ")) {
        expectedOldLines.push(hl.slice(1));
        newLines.push(hl.slice(1));
      } else if (hl === "") {
        expectedOldLines.push("");
        newLines.push("");
      }
    }

    if (expectedOldLines.length === 0 && newLines.length === 0) continue;

    // Zero-context pure-insert hunks (`@@ -N,0 ...`, what `diff -U0` and many
    // model-authored hunks produce) insert AFTER old line N — 0-based index N.
    // The generic path would vacuously "match" at N-1 and insert one line early.
    if (expectedOldLines.length === 0) {
      const insertAt = Math.min(Math.max(0, parseInt(hunk[1], 10)), lines.length);
      lines.splice(insertAt, 0, ...newLines);
      continue;
    }

    let matchIdx = -1;
    const searchRange = 50;
    const minStart = Math.max(0, origStart - searchRange);
    const maxStart = Math.min(lines.length - expectedOldLines.length, origStart + searchRange);

    const tryMatchAt = (start: number) => {
      for (let j = 0; j < expectedOldLines.length; j++) {
        if (lines[start + j].trimEnd() !== expectedOldLines[j].trimEnd()) {
          return false;
        }
      }
      return true;
    };

    for (let i = origStart; i <= maxStart; i++) {
      if (tryMatchAt(i)) { matchIdx = i; break; }
    }
    if (matchIdx === -1) {
      for (let i = origStart - 1; i >= minStart; i--) {
        if (tryMatchAt(i)) { matchIdx = i; break; }
      }
    }
    if (matchIdx === -1) {
      for (let i = 0; i <= lines.length - expectedOldLines.length; i++) {
        if (tryMatchAt(i)) { matchIdx = i; break; }
      }
    }

    if (matchIdx === -1) {
      throw new Error(`Unified diff hunk could not be located around line ${origStart + 1}`);
    }

    lines.splice(matchIdx, expectedOldLines.length, ...newLines);
  }

  const out = lines.join("\n").replace(/\s+$/, "") + "\n";
  return hadCrlf ? out.replace(/\n/g, "\r\n") : out;
}

// A body carrying patch markers that failed structured parsing is a malformed
// patch, not plain replacement content. (A bare `=======` setext underline is
// deliberately NOT enough — only <>>>>>>>-style markers or diff headers count.)
const PATCH_SHAPED_BODY = /<<<<<<<|>>>>>>>|\*{3}\s*(?:Add File|Update File|Delete File|Move to)|^@@\s*-\d+/im;

export function applyUpdatedFileContent(original: string, updateBody: string): string {
  const fromSearchReplace = applySearchReplaceBlocks(original, updateBody);
  if (fromSearchReplace !== null) return fromSearchReplace;

  const fromUnifiedDiff = applyUnifiedDiffHunks(original, updateBody);
  if (fromUnifiedDiff !== null) return fromUnifiedDiff;

  // Whole-file replacement is only valid for plain content. Writing a
  // patch-shaped body verbatim would clobber the file with raw marker text.
  if (PATCH_SHAPED_BODY.test(updateBody)) {
    throw new Error("Update body contains patch markers but could not be parsed as SEARCH/REPLACE blocks or a unified diff (check for a missing ======= or >>>>>>> line). Rewrite the patch with exact markers instead of raw content.");
  }

  const hadCrlf = original.includes("\r\n");
  const out = updateBody.replace(/\r\n/g, "\n").replace(/\s+$/, "") + "\n";
  return hadCrlf ? out.replace(/\n/g, "\r\n") : out;
}

// Writes from delegated workers share one workspace. Serialize patch
// transactions per project so snapshots, validation, and rollback cannot
// interleave with another writer.
const projectWriteTails = new Map<string, Promise<void>>();
async function acquireProjectWriteLock(projectRoot: string): Promise<() => void> {
  const key = path.resolve(projectRoot);
  const previous = projectWriteTails.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  projectWriteTails.set(key, current);
  await previous;
  return () => {
    release();
    if (projectWriteTails.get(key) === current) projectWriteTails.delete(key);
  };
}

export function createEditTools(projectRoot: string, options: { attachedImages?: string[]; attachedFiles?: string[]; beforeEdit?: (info: { tool: string; files: string[] }) => Promise<string | null> } = {}) {
  const applyPatchTool = tool(
    async ({ patchText }: { patchText: string }) => {
      // Approval gate BEFORE the write lock and any filesystem side effect, so
      // a pending approval never blocks parallel tool calls.
      const previewOps = parsePatchText(patchText || "");
      if (previewOps.length && options.beforeEdit) {
        const denial = await options.beforeEdit({
          tool: "apply_patch",
          files: previewOps.map((op) =>
            op.kind === "move"
              ? `${stripProjectRoot(op.from, projectRoot)} -> ${stripProjectRoot(op.to, projectRoot)}`
              : stripProjectRoot(op.file, projectRoot)
          ),
        });
        if (denial) return denial;
      }
      const releaseWrite = await acquireProjectWriteLock(projectRoot);
      type Snapshot = { path: string; existed: boolean; content?: Buffer; mode?: number };
      const snapshots = new Map<string, Snapshot>();
      const snapshot = async (target: string) => {
        if (snapshots.has(target)) return;
        try {
          const stat = await fs.stat(target);
          if (!stat.isFile()) throw new Error(`Target is not a regular file: ${target}`);
          snapshots.set(target, { path: target, existed: true, content: await fs.readFile(target), mode: stat.mode });
        } catch (error: any) {
          if (error?.code === "ENOENT") snapshots.set(target, { path: target, existed: false });
          else throw error;
        }
      };
      const restore = async (entry: Snapshot) => {
        if (entry.existed) {
          await fs.mkdir(path.dirname(entry.path), { recursive: true });
          await fs.writeFile(entry.path, entry.content!);
          if (entry.mode != null) await fs.chmod(entry.path, entry.mode);
        } else {
          await fs.rm(entry.path, { force: true });
        }
      };
      try {
        const ops = parsePatchText(patchText || "");
        if (!ops.length) return "No patch operations found. Use markers like '*** Update File: src/a.ts' followed by the new content.";
        // Validate every path and take all backups before changing anything.
        // This makes a multi-file patch recoverable if a later operation fails.
        const resolvedOps = await Promise.all(ops.map(async (op) => {
          if (op.kind === "move") {
            const cleanFrom = stripProjectRoot(op.from, projectRoot);
            const cleanTo = stripProjectRoot(op.to, projectRoot);
            const blockedFrom = getBlockedStatePathReason(cleanFrom, projectRoot);
            const blockedTo = getBlockedStatePathReason(cleanTo, projectRoot);
            if (blockedFrom) throw new Error(blockedFrom);
            if (blockedTo) throw new Error(blockedTo);
            return { ...op, from: cleanFrom, to: cleanTo, fromPath: await safePath(projectRoot, op.from), toPath: await safePath(projectRoot, op.to) };
          }
          const cleanFile = stripProjectRoot(op.file, projectRoot);
          const blocked = getBlockedStatePathReason(cleanFile, projectRoot);
          if (blocked && !(op.kind === "delete" && blocked.includes("`.deepagents/`"))) {
            throw new Error(blocked);
          }
          return { ...op, file: cleanFile, targetPath: await safePath(projectRoot, op.file) };
        }));
        const virtualExists = new Map<string, boolean>();
        const virtualModified = new Set<string>();
        const checkExists = (p: string): boolean => {
          const hit = virtualExists.get(p);
          return hit !== undefined ? hit : Boolean(snapshots.get(p)?.existed);
        };
        for (const op of resolvedOps) {
          if (op.kind === "move") {
            await snapshot(op.fromPath);
            await snapshot(op.toPath);
            if (!checkExists(op.fromPath)) throw new Error(`Cannot move missing file: ${op.from}`);
            if (checkExists(op.toPath)) throw new Error(`Move target already exists: ${op.to}`);
            virtualExists.set(op.fromPath, false);
            virtualExists.set(op.toPath, true);
            virtualModified.add(op.fromPath);
            virtualModified.add(op.toPath);
          } else {
            await snapshot(op.targetPath);
            if (op.kind === "add") {
              if (checkExists(op.targetPath)) throw new Error(`Cannot add over existing file: ${op.file}`);
              virtualExists.set(op.targetPath, true);
              virtualModified.add(op.targetPath);
            } else if (op.kind === "update") {
              if (!checkExists(op.targetPath)) throw new Error(`Cannot update missing file: ${op.file}`);
              if (op.expectedHash) {
                const snapContent = snapshots.get(op.targetPath)?.content;
                if (virtualModified.has(op.targetPath) || !snapContent) {
                  throw new Error(`Stale update rejected for ${op.file}: file was created or modified earlier in the patch`);
                }
                const actualHash = crypto.createHash("sha256").update(snapContent).digest("hex");
                if (actualHash !== op.expectedHash) throw new Error(`Stale update rejected for ${op.file}: expected sha256 ${op.expectedHash}, found ${actualHash}`);
              }
              virtualModified.add(op.targetPath);
            } else if (op.kind === "delete") {
              virtualExists.set(op.targetPath, false);
              virtualModified.add(op.targetPath);
            }
          }
        }
        const applied: string[] = [];
        const updatedBuffers = new Map<string, string>();
        for (const op of resolvedOps) {
          if (op.kind === "delete") {
            await fs.rm(op.targetPath, { force: true });
            updatedBuffers.delete(op.targetPath);
            applied.push(`deleted ${op.file}`);
          } else if (op.kind === "move") {
            await fs.mkdir(path.dirname(op.toPath), { recursive: true });
            await fs.rename(op.fromPath, op.toPath);
            const movedContent = updatedBuffers.get(op.fromPath) ?? snapshots.get(op.fromPath)?.content?.toString("utf8");
            updatedBuffers.delete(op.fromPath);
            if (movedContent !== undefined) updatedBuffers.set(op.toPath, movedContent);
            applied.push(`moved ${op.from} -> ${op.to}`);
          } else if (op.kind === "add") {
            await fs.mkdir(path.dirname(op.targetPath), { recursive: true });
            const addedContent = op.body.replace(/\s+$/, "") + "\n";
            await fs.writeFile(op.targetPath, addedContent, "utf8");
            updatedBuffers.set(op.targetPath, addedContent);
            applied.push(`added ${op.file}`);
          } else {
            await fs.mkdir(path.dirname(op.targetPath), { recursive: true });
            const existing = updatedBuffers.get(op.targetPath)
              ?? (snapshots.get(op.targetPath)?.content?.toString("utf8") ?? "");
            const finalContent = applyUpdatedFileContent(existing, op.body);
            updatedBuffers.set(op.targetPath, finalContent);
            await fs.writeFile(op.targetPath, finalContent, "utf8");
            applied.push(`updated ${op.file}`);
          }
        }
        const diagPaths = resolvedOps
          .filter((op) => op.kind !== "delete")
          .map((op) => op.kind === "move" ? op.toPath : op.targetPath);
        const diagReport = await collectPostEditDiagnostics(projectRoot, diagPaths).catch(() => null);
        let returnMsg = `Applied ${applied.length} patch operation(s):\n${applied.map((a) => `- ${a}`).join("\n")}`;
        if (diagReport) returnMsg += diagReport;
        return returnMsg;
      } catch (error) {
        // Restore in reverse order so moves and dependent edits unwind safely.
        for (const entry of [...snapshots.values()].reverse()) {
          try { await restore(entry); } catch { /* preserve the original error */ }
        }
        return `apply_patch failed: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        releaseWrite();
      }
    },
    {
      name: "apply_patch",
      description:
        "Apply an atomic multi-file patch in one step (preferred over N sequential edits). Use markers '*** Add File: <path>', '*** Update File: <path> (sha256: <hash>)', '*** Delete File: <path>', '*** Move to: <new-path>'. Under '*** Update File', you may provide the full new file body OR surgical hunks using '<<<<<<< SEARCH ... ======= ... >>>>>>>' or unified diff hunks '@@ -line,count +line,count @@'. The optional hash rejects stale updates.",
      schema: z.object({
        patchText: z.string().describe("Patch text with *** markers, search/replace blocks or file bodies, paths relative to repo root"),
      }),
    }
  );
  const tools: any[] = [applyPatchTool];
  if (options.attachedImages?.length) {
    const importAttachmentTool = tool(
      async ({ index, targetPath }: { index: number; targetPath: string }) => {
        const source = options.attachedImages?.[index];
        if (!source) return `Attachment import failed: no attached image at index ${index}.`;
        const match = source.match(/^data:image\/([a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
        if (!match) return "Attachment import failed: the selected attachment is not an available image file.";
        const destination = await safePath(projectRoot, targetPath);
        try {
          const data = Buffer.from(match[2], "base64");
          if (!data.length || data.length > 20 * 1024 * 1024) return "Attachment import failed: image is empty or larger than 20 MB.";
          const ext = match[1].toLowerCase().replace("jpeg", "jpg");
          if (!/^[a-z0-9]+$/.test(ext)) return "Attachment import failed: unsupported image type.";
          const finalPath = path.basename(destination).includes(".") ? destination : `${destination}.${ext}`;
          try { await fs.access(finalPath); return `Attachment import refused: ${path.relative(path.resolve(projectRoot), finalPath).replace(/\\/g, "/")} already exists.`; } catch { /* new file */ }
          const relDest = path.relative(path.resolve(projectRoot), finalPath).replace(/\\/g, "/");
          const blocked = getBlockedStatePathReason(relDest, projectRoot);
          if (blocked) return blocked;
          if (options.beforeEdit) {
            const denial = await options.beforeEdit({ tool: "import_attached_image", files: [relDest] });
            if (denial) return denial;
          }
          await fs.mkdir(path.dirname(finalPath), { recursive: true });
          await fs.writeFile(finalPath, data, { flag: "wx" });
          return `Imported attached image ${index} to ${relDest}.`;
        } catch (error) {
          return `Attachment import failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      },
      {
        name: "import_attached_image",
        description: "Import one user-attached image into the project only when the requested deliverable needs the actual asset. Attachments are numbered from 0; choose a project-relative target path such as public/assets/hero.png. Do not import reference-only images.",
        schema: z.object({
          index: z.number().int().min(0).describe("Zero-based attached image index"),
          targetPath: z.string().min(1).max(240).describe("Project-relative destination path"),
        }),
      }
    );
    tools.push(importAttachmentTool);
  }
  if (options.attachedFiles?.length) {
    const importAnyTool = tool(
      async ({ index, targetPath }: { index: number; targetPath: string }) => {
        const source = options.attachedFiles?.[index];
        if (!source) return `Attachment import failed: no attachment at index ${index}.`;
        const parsed = parseAttachedFile(source);
        if (!parsed) return "Attachment import failed: the selected attachment is not available.";
        if (!parsed.data.length || parsed.data.length > 20 * 1024 * 1024) return "Attachment import failed: file is empty or larger than 20 MB.";
        const destination = await safePath(projectRoot, targetPath);
        try {
          let finalPath = destination;
          if (!path.basename(destination).includes(".")) {
            const fromName = (parsed.suggestedName.split(".").pop() || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
            const fromMime = ATTACH_IMPORT_EXT_BY_MIME[parsed.mime];
            const ext = /^[a-z0-9]{1,10}$/.test(fromName) ? fromName : fromMime || "bin";
            finalPath = `${destination}.${ext}`;
          }
          try { await fs.access(finalPath); return `Attachment import refused: ${path.relative(path.resolve(projectRoot), finalPath).replace(/\\/g, "/")} already exists.`; } catch { /* new file */ }
          const relDest = path.relative(path.resolve(projectRoot), finalPath).replace(/\\/g, "/");
          const blocked = getBlockedStatePathReason(relDest, projectRoot);
          if (blocked) return blocked;
          if (options.beforeEdit) {
            const denial = await options.beforeEdit({ tool: "import_attachment", files: [relDest] });
            if (denial) return denial;
          }
          await fs.mkdir(path.dirname(finalPath), { recursive: true });
          await fs.writeFile(finalPath, parsed.data, { flag: "wx" });
          return `Imported attachment ${index} (${parsed.suggestedName}) to ${relDest}.`;
        } catch (error) {
          return `Attachment import failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      },
      {
        name: "import_attachment",
        description: "Import one user-attached file (image, PDF, Word, Excel, PowerPoint, TeX, text, …) into the project only when the requested deliverable needs the actual file. Attachments are numbered from 0; choose a project-relative target path such as docs/source.pdf or public/assets/hero.png. Do not import reference-only files.",
        schema: z.object({
          index: z.number().int().min(0).describe("Zero-based attachment index"),
          targetPath: z.string().min(1).max(240).describe("Project-relative destination path"),
        }),
      }
    );
    // Avoid double-registering when attachedFiles aliases attachedImages.
    if (!options.attachedImages?.length || options.attachedFiles !== options.attachedImages) {
      tools.push(importAnyTool);
    }
  }
  return tools;
}

/**
 * Opencode-style question tool (v2: blocking with timeout). The agent pauses
 * until the user answers in the UI; on timeout / no UI it falls back to
 * best-guess so runs never stall forever.
 */
export function createQuestionTool(onAsk?: (questions: Array<{ header: string; question: string; options: string[] }>) => Promise<string | null | void> | void, options: { maxCalls?: number; timeoutMs?: number } = {}) {
  const maxCalls = options.maxCalls ?? 1;
  const timeoutMs = options.timeoutMs ?? 120000;
  let calls = 0;
  const askTool = tool(
    async ({ questions }: { questions: Array<{ header: string; question: string; options?: string[] }> }) => {
      try {
        calls++;
        if (calls > maxCalls) {
          return "You already asked the user; do not ask again. Proceed with your best guess and finish the task.";
        }
        const normalized = (questions || [])
          .filter((q) => q && q.question)
          .slice(0, 4)
          .map((q) => ({ header: q.header || "Question", question: q.question, options: (q.options || []).slice(0, 6) }));
        if (!normalized.length) return "No questions provided.";
        let answer: string | null | void = null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const pending = onAsk?.(normalized);
          answer = pending instanceof Promise
            ? await Promise.race([
                pending,
                new Promise<null>((resolve) => {
                  timer = setTimeout(() => resolve(null), timeoutMs);
                  timer.unref?.();
                }),
              ])
            : pending;
        } catch {
          answer = null;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (typeof answer === "string" && answer.trim()) {
          return `User answered:\n${answer.trim().slice(0, 2000)}\nProceed with these answers.`;
        }
        return `Recorded ${normalized.length} clarifying question(s) for the user. Proceed with your best guess for now; the user will correct you if needed. Do not block waiting for an answer.`;
      } catch (error) {
        return `ask_user failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    {
      name: "ask_user",
      description:
        "Ask the user clarifying questions when genuinely ambiguous (use sparingly — at most once per task, max 4 questions). Waits for the user's answer; if none arrives, proceed with best guess.",
      schema: z.object({
        questions: z
          .array(
            z.object({
              header: z.string().describe("Short label, e.g. 'Scope'"),
              question: z.string().describe("Full question text"),
              options: z.array(z.string()).optional().describe("Suggested answer options"),
            })
          )
          .describe("Questions for the user"),
      }),
    }
  );
  return askTool;
}

const VIEW_IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const MAX_VIEW_IMAGE_BYTES = 5 * 1024 * 1024;
const VIEW_IMAGE_DOWNSCALE_THRESHOLD_BYTES = 250_000;
const electronRequire = createRequire(import.meta.url);

function downscaleImageIfLarge(data: Buffer, mimeType: string): { data: Buffer; mimeType: string } {
  if (data.length <= VIEW_IMAGE_DOWNSCALE_THRESHOLD_BYTES || mimeType === "image/gif") {
    return { data, mimeType };
  }
  try {
    const electronMod = electronRequire("electron") as {
      nativeImage?: {
        createFromBuffer?: (buf: Buffer) => {
          isEmpty: () => boolean;
          getSize: () => { width: number; height: number };
          resize: (opts: { width: number; quality?: "good" | "better" | "best" }) => any;
          toJPEG: (quality: number) => Buffer;
        };
      };
    };
    const nativeImage = electronMod?.nativeImage;
    if (!nativeImage?.createFromBuffer) return { data, mimeType };
    let img = nativeImage.createFromBuffer(data);
    if (!img || img.isEmpty()) return { data, mimeType };
    const size = img.getSize();
    if (size && size.width > 1280) {
      img = img.resize({ width: 1280, quality: "good" });
    }
    const jpg = img.toJPEG(82);
    if (Buffer.isBuffer(jpg) && jpg.length > 0 && jpg.length < data.length) {
      return { data: jpg, mimeType: "image/jpeg" };
    }
  } catch { /* non-Electron runtime or unsupported image format — keep raw buffer */ }
  return { data, mimeType };
}

/**
 * Lets vision-capable agents inspect workspace PNG/JPG/WebP/GIF images
 * (screenshots from browser_act, generated charts, rendered contact-sheet grids)
 * by loading them into the next multimodal user turn while keeping tool outputs string-only.
 */
export function createViewImageTool(
  projectRoot: string,
  onImageLoaded?: (img: { path: string; dataUrl: string; mimeType: string; bytes: number }) => void
) {
  return tool(
    async ({ file_path, file_paths }: { file_path?: string; file_paths?: string[] }) => {
      try {
        const requested = [...(file_paths || []), ...(file_path ? [file_path] : [])]
          .map((p) => String(p || "").trim())
          .filter(Boolean);
        const uniquePaths = [...new Set(requested)].slice(0, 4);
        if (!uniquePaths.length) return "file_path or file_paths is required.";
        const realRoot = await fs.realpath(projectRoot).catch(() => path.resolve(projectRoot));
        const notes: string[] = [];
        const single = uniquePaths.length === 1;
        for (const clean of uniquePaths) {
          try {
            const abs = await safePath(projectRoot, clean);
            const rel = path.relative(realRoot, abs).replace(/\\/g, "/");
            if (/^(?:\.nexus\/browser\/)?vault-shot-/i.test(rel) || rel.toLowerCase().startsWith(".nexus/browser/vault-shot-")) {
              const msg = `view_image refused: ${rel} was captured on a Vault-protected page and is visible to the user only so saved credentials cannot leak into visual model context. Use browser_act snapshot or text (which are automatically redacted) instead.`;
              if (single) return msg;
              notes.push(msg);
              continue;
            }
            const ext = path.extname(abs).toLowerCase();
            const mimeType = VIEW_IMAGE_MIME[ext];
            if (!mimeType) {
              const msg = `Unsupported image extension "${ext}". Supported formats: ${Object.keys(VIEW_IMAGE_MIME).join(", ")}.`;
              if (single) return msg;
              notes.push(`${clean}: ${msg}`);
              continue;
            }
            const stat = await fs.stat(abs);
            if (!stat.isFile()) {
              const msg = `Not a regular file: ${rel}`;
              if (single) return msg;
              notes.push(msg);
              continue;
            }
            if (stat.size <= 0) {
              const msg = `Image file is empty: ${rel}`;
              if (single) return msg;
              notes.push(msg);
              continue;
            }
            if (stat.size > MAX_VIEW_IMAGE_BYTES) {
              const msg = `Image too large to inspect inline (${(stat.size / (1024 * 1024)).toFixed(1)} MB > 5 MB): ${rel}`;
              if (single) return msg;
              notes.push(msg);
              continue;
            }
            const rawData = await fs.readFile(abs);
            const prepared = downscaleImageIfLarge(rawData, mimeType);
            const dataUrl = `data:${prepared.mimeType};base64,${prepared.data.toString("base64")}`;
            onImageLoaded?.({ path: rel, dataUrl, mimeType: prepared.mimeType, bytes: prepared.data.length });
            notes.push(`Loaded image ${rel} (${(prepared.data.length / 1024).toFixed(0)} KB, ${prepared.mimeType}) into your visual context.`);
          } catch (innerErr) {
            const msg = `view_image failed: ${innerErr instanceof Error ? innerErr.message : String(innerErr)}`;
            if (single) return msg;
            notes.push(`${clean}: ${msg}`);
          }
        }
        return `${notes.join("\n")} Inspect carefully in the attached image turn.`;
      } catch (error) {
        return `view_image failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    {
      name: "view_image",
      description:
        "Inspect 1 to 4 workspace image files visually in a single turn (use `file_paths` to batch up to 4 images such as contact-sheet slide grids, or `file_path` for one image). Supports PNG/JPG/WebP/GIF and automatically downscales large images so turns stay fast.",
      schema: z.object({
        file_path: z.string().min(1).optional().describe("Workspace-relative path to one image file (e.g. '.nexus/browser/shot.png' or 'chart.png')."),
        file_paths: z.array(z.string().min(1)).max(4).optional().describe("Up to 4 workspace-relative image paths to inspect together in one turn (e.g. ['.nexus/previews/deck-grid-1.jpg'])."),
      }),
    }
  );
}
