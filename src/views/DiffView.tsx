import React, { useState, useMemo } from "react";
import {
  RefreshCw,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  GitBranch,
  GitCommitHorizontal,
  Undo2,
  RotateCcw,
  Maximize2,
  Plus,
  Minus,
  Check,
  Columns2,
  AlignJustify,
} from "lucide-react";
import type { WorkspaceDiffFile, SplitDiffRow } from "../types.js";
import { fileIcon } from "../utils/format.js";

export interface GitDiffParsedLine {
  type: "context" | "added" | "deleted" | "hunk";
  lineNum?: number;
  sign: string;
  text: string;
}

export function parseUnifiedGitDiff(patch: string): GitDiffParsedLine[] {
  if (!patch) return [];
  const rawLines = patch.split(/\r?\n/);
  const parsed: GitDiffParsedLine[] = [];

  let curOldLine = 1;
  let curNewLine = 1;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];

    // Skip git metadata header lines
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
      const match = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (match) {
        curOldLine = Number(match[1]);
        curNewLine = Number(match[2]);
      }
      parsed.push({
        type: "hunk",
        sign: " ",
        text: line,
      });
      continue;
    }

    if (line.startsWith("+")) {
      parsed.push({
        type: "added",
        lineNum: curNewLine++,
        sign: "+",
        text: line.slice(1),
      });
    } else if (line.startsWith("-")) {
      parsed.push({
        type: "deleted",
        lineNum: curOldLine++,
        sign: "-",
        text: line.slice(1),
      });
    } else {
      const content = line.startsWith(" ") ? line.slice(1) : line;
      parsed.push({
        type: "context",
        lineNum: curNewLine++,
        sign: " ",
        text: content,
      });
      curOldLine++;
    }
  }

  return parsed;
}

/** Parse a unified diff patch into paired side-by-side SplitDiffRow entries. */
export function parseDiffPatch(patch: string): SplitDiffRow[] {
  if (!patch) return [];
  const rawLines = patch.split(/\r?\n/);
  const rows: SplitDiffRow[] = [];
  let oldLine = 1;
  let newLine = 1;
  let dels: Array<{ number: number; text: string }> = [];
  let adds: Array<{ number: number; text: string }> = [];

  const flushRuns = () => {
    const maxLen = Math.max(dels.length, adds.length);
    for (let i = 0; i < maxLen; i++) {
      const d = dels[i];
      const a = adds[i];
      if (d && a) {
        rows.push({ kind: "change", old: d, new: a });
      } else if (d) {
        rows.push({ kind: "deleted", old: d });
      } else if (a) {
        rows.push({ kind: "added", new: a });
      }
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
      rows.push({ kind: "hunk", text: line });
      continue;
    }
    if (line.startsWith("-")) {
      dels.push({ number: oldLine++, text: line.slice(1) });
      continue;
    }
    if (line.startsWith("+")) {
      adds.push({ number: newLine++, text: line.slice(1) });
      continue;
    }
    flushRuns();
    const content = line.startsWith(" ") ? line.slice(1) : line;
    rows.push({
      kind: "context",
      old: { number: oldLine++, text: content },
      new: { number: newLine++, text: content },
    });
  }
  flushRuns();
  return rows;
}

export function DiffPatch({
  patch,
  filePath,
  viewMode = "inline",
  onStageHunk,
  onRevertHunk,
}: {
  patch: string;
  filePath?: string;
  viewMode?: "inline" | "split";
  onStageHunk?: (filePath: string, hunkHeader: string) => void;
  onRevertHunk?: (filePath: string, hunkHeader: string) => void;
}) {
  if (viewMode === "split") {
    const splitRows = parseDiffPatch(patch);
    if (!splitRows.length) {
      return <div className="git-diff-no-patch">No patch available for this file.</div>;
    }
    return (
      <div className="git-diff-code-panel git-diff-split-panel">
        {splitRows.map((row, idx) =>
          row.kind === "hunk" ? (
            <div key={idx} className="git-diff-code-line hunk">
              <span className="git-diff-line-num">…</span>
              <code className="git-diff-line-text">{row.text || " "}</code>
              {filePath && (onStageHunk || onRevertHunk) && row.text && (
                <div className="review-hunk-actions">
                  {onStageHunk && (
                    <button
                      type="button"
                      className="git-diff-action-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onStageHunk(filePath, row.text!);
                      }}
                      title="Stage this hunk"
                    >
                      <Plus size={11} />
                      <span>Stage hunk</span>
                    </button>
                  )}
                  {onRevertHunk && (
                    <button
                      type="button"
                      className="git-diff-action-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRevertHunk(filePath, row.text!);
                      }}
                      title="Revert this hunk"
                    >
                      <RotateCcw size={11} />
                      <span>Revert hunk</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div key={idx} className="git-diff-split-row">
              <div className={`git-diff-split-cell ${row.old ? (row.kind === "deleted" || row.kind === "change" ? "deleted" : "context") : "empty"}`}>
                <span className="git-diff-line-num">{row.old?.number ?? ""}</span>
                <code className="git-diff-line-text">{row.old?.text ?? " "}</code>
              </div>
              <div className={`git-diff-split-cell ${row.new ? (row.kind === "added" || row.kind === "change" ? "added" : "context") : "empty"}`}>
                <span className="git-diff-line-num">{row.new?.number ?? ""}</span>
                <code className="git-diff-line-text">{row.new?.text ?? " "}</code>
              </div>
            </div>
          )
        )}
      </div>
    );
  }

  const lines = parseUnifiedGitDiff(patch);
  if (!lines.length) {
    return <div className="git-diff-no-patch">No patch available for this file.</div>;
  }
  return (
    <div className="git-diff-code-panel">
      {lines.map((line, idx) => (
        <div key={idx} className={`git-diff-code-line ${line.type}`}>
          <span className="git-diff-line-num">
            {line.type === "hunk" ? "…" : (line.lineNum ?? "")}
          </span>
          <code className="git-diff-line-text">{line.text || " "}</code>
          {line.type === "hunk" && filePath && (onStageHunk || onRevertHunk) && (
            <div className="review-hunk-actions">
              {onStageHunk && (
                <button
                  type="button"
                  className="git-diff-action-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onStageHunk(filePath, line.text);
                  }}
                  title="Stage this hunk"
                >
                  <Plus size={11} />
                  <span>Stage hunk</span>
                </button>
              )}
              {onRevertHunk && (
                <button
                  type="button"
                  className="git-diff-action-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRevertHunk(filePath, line.text);
                  }}
                  title="Revert this hunk"
                >
                  <RotateCcw size={11} />
                  <span>Revert hunk</span>
                </button>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export function DiffView({
  diff,
  checkpointId,
  undoing,
  onUndoRun,
  onRefresh,
  onRevertFile,
  onRevertAll,
  onInspectFile,
  onRevertHunk,
  onStageFile,
  onUnstageFile,
  onStageAll,
  onUnstageAll,
  onStageHunk,
  onCommit,
  branches,
  currentBranch,
  onCheckoutBranch,
}: {
  diff: WorkspaceDiffFile[];
  checkpointId?: string;
  undoing?: boolean;
  onUndoRun?: (checkpointId: string) => void;
  onRefresh: () => void;
  onRevertFile?: (path: string) => void;
  onRevertAll?: () => void;
  onInspectFile?: (file: WorkspaceDiffFile) => void;
  onRevertHunk?: (path: string, hunkHeader: string) => void;
  onStageFile?: (path: string) => void;
  onUnstageFile?: (path: string) => void;
  onStageAll?: () => void;
  onUnstageAll?: () => void;
  onStageHunk?: (path: string, hunkHeader: string) => void;
  onCommit?: (message: string) => Promise<{ commitHash: string; branch: string; summary: string } | void>;
  branches?: string[];
  currentBranch?: string;
  onCheckoutBranch?: (branch: string, createNew?: boolean) => Promise<void>;
}) {
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(new Set());
  const [scope, setScope] = useState<string>("all");
  const [viewMode, setViewMode] = useState<"inline" | "split">("inline");
  const [commitMessage, setCommitMessage] = useState("");
  const [committing, setCommitting] = useState(false);
  const [gitFeedback, setGitFeedback] = useState<string | null>(null);
  const [creatingBranch, setCreatingBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");

  const toggleFile = (filePath: string) => {
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) {
        next.delete(filePath);
      } else {
        next.add(filePath);
      }
      return next;
    });
  };

  const toggleAll = () => {
    if (expandedFiles.size > 0) {
      setExpandedFiles(new Set());
    } else {
      setExpandedFiles(new Set(diff.map((f) => f.path)));
    }
  };

  const stagedCount = useMemo(() => diff.filter((f) => Boolean(f.staged)).length, [diff]);
  const unstagedCount = diff.length - stagedCount;

  const filteredDiff = useMemo(() => {
    if (scope === "staged") {
      return diff.filter((f) => Boolean(f.staged));
    }
    if (scope === "unstaged") {
      return diff.filter((f) => !f.staged);
    }
    return diff;
  }, [diff, scope]);

  const diffTotals = useMemo(
    () =>
      filteredDiff.reduce(
        (acc, file) => ({
          add: acc.add + (file.additions || 0),
          del: acc.del + (file.deletions || 0),
        }),
        { add: 0, del: 0 }
      ),
    [filteredDiff]
  );

  const handleCommitSubmit = async () => {
    const msg = commitMessage.trim();
    if (!msg || !onCommit || committing) return;
    setCommitting(true);
    setGitFeedback(null);
    try {
      const res = await onCommit(msg);
      setCommitMessage("");
      if (res && typeof res === "object" && "commitHash" in res) {
        setGitFeedback(`Committed ${res.commitHash} on ${res.branch}`);
      } else {
        setGitFeedback("Changes committed.");
      }
    } catch (err) {
      setGitFeedback(err instanceof Error ? err.message : "Commit failed.");
    } finally {
      setCommitting(false);
    }
  };

  const handleCreateBranch = async () => {
    const name = newBranchName.trim();
    if (!name || !onCheckoutBranch) return;
    setGitFeedback(null);
    try {
      await onCheckoutBranch(name, true);
      setNewBranchName("");
      setCreatingBranch(false);
      setGitFeedback(`Switched to new branch ${name}`);
    } catch (err) {
      setGitFeedback(err instanceof Error ? err.message : "Branch switch failed.");
    }
  };

  return (
    <div className="git-diff-view" role="region" aria-label="Git Diff Review">
      {/* Row 1: Branch + summary stats + view mode + refresh */}
      <div className="review-header-bar">
        <div className="review-header-left">
          {onCheckoutBranch && (
            <div className="review-branch-control">
              <GitBranch size={12} style={{ color: "var(--text-tertiary)", flexShrink: 0 }} />
              <select
                className="git-diff-scope-select review-branch-select"
                aria-label="Current Git branch"
                value={currentBranch || branches?.[0] || "main"}
                onChange={(e) => {
                  const target = e.target.value;
                  if (target === "__new__") {
                    setCreatingBranch(true);
                  } else {
                    void onCheckoutBranch(target, false).catch((err) => {
                      setGitFeedback(err instanceof Error ? err.message : "Checkout failed.");
                    });
                  }
                }}
              >
                {(branches?.length ? branches : [currentBranch || "main"]).map((b) => (
                  <option key={b} value={b}>{b}</option>
                ))}
                <option value="__new__">+ New branch…</option>
              </select>
            </div>
          )}

          <div className="review-summary-pill" title={`${filteredDiff.length} changed file(s)`}>
            <span>
              {filteredDiff.length} {filteredDiff.length === 1 ? "file" : "files"}
            </span>
            <span className="git-diff-stat-add">+{diffTotals.add}</span>
            <span className="git-diff-stat-del">−{diffTotals.del}</span>
          </div>
        </div>

        <div className="review-header-right">
          <div className="git-diff-view-toggle" role="group" aria-label="Diff layout">
            <button
              type="button"
              className={`git-diff-action-btn ${viewMode === "inline" ? "active" : ""}`}
              onClick={() => setViewMode("inline")}
              title="Unified diff view"
            >
              <AlignJustify size={11} />
              <span>Unified</span>
            </button>
            <button
              type="button"
              className={`git-diff-action-btn ${viewMode === "split" ? "active" : ""}`}
              onClick={() => setViewMode("split")}
              title="Side-by-side split diff view"
            >
              <Columns2 size={11} />
              <span>Split</span>
            </button>
          </div>

          <button
            type="button"
            className="review-file-icon-btn"
            onClick={onRefresh}
            title="Refresh Git Diff"
            aria-label="Refresh Git Diff"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {/* Row 2: Scope filter pills + responsive bulk actions */}
      <div className="review-actions-bar">
        <div className="review-scope-pills" role="tablist" aria-label="Diff scope">
          <button
            type="button"
            role="tab"
            aria-selected={scope === "all"}
            className={`review-scope-pill ${scope === "all" ? "active" : ""}`}
            onClick={() => setScope("all")}
          >
            All ({diff.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === "unstaged"}
            className={`review-scope-pill ${scope === "unstaged" ? "active" : ""}`}
            onClick={() => setScope("unstaged")}
          >
            Unstaged ({unstagedCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === "staged"}
            className={`review-scope-pill ${scope === "staged" ? "active" : ""}`}
            onClick={() => setScope("staged")}
          >
            Staged ({stagedCount})
          </button>
        </div>

        <div className="review-bulk-actions">
          {filteredDiff.length > 0 && (
            <button
              type="button"
              className="review-pill-btn"
              onClick={toggleAll}
              title={expandedFiles.size > 0 ? "Collapse all files" : "Expand all files"}
            >
              {expandedFiles.size > 0 ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
              <span>{expandedFiles.size > 0 ? "Collapse all" : "Expand all"}</span>
            </button>
          )}

          {unstagedCount > 0 && onStageAll && (
            <button
              type="button"
              className="review-pill-btn"
              onClick={onStageAll}
              title="Stage all changes"
            >
              <Plus size={11} />
              <span>Stage all</span>
            </button>
          )}

          {stagedCount > 0 && onUnstageAll && (
            <button
              type="button"
              className="review-pill-btn"
              onClick={onUnstageAll}
              title="Unstage all changes"
            >
              <Minus size={11} />
              <span>Unstage all</span>
            </button>
          )}

          {checkpointId && onUndoRun && (
            <button
              type="button"
              className="review-pill-btn accent"
              disabled={undoing}
              onClick={() => onUndoRun(checkpointId)}
              title="Rollback last agent run checkpoint"
            >
              <Undo2 size={11} />
              <span>{undoing ? "Undoing…" : "Undo run"}</span>
            </button>
          )}

          {diff.length > 0 && onRevertAll && (
            <button
              type="button"
              className="review-pill-btn danger"
              onClick={onRevertAll}
              title="Discard all uncommitted changes"
            >
              <RotateCcw size={11} />
              <span>Discard all</span>
            </button>
          )}
        </div>
      </div>

      {creatingBranch && (
        <div className="git-branch-create-bar">
          <input
            className="input"
            style={{ flex: 1, minWidth: 0 }}
            placeholder="feature/my-branch"
            value={newBranchName}
            onChange={(e) => setNewBranchName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleCreateBranch();
              else if (e.key === "Escape") setCreatingBranch(false);
            }}
            autoFocus
          />
          <button type="button" className="review-pill-btn accent" onClick={() => void handleCreateBranch()}>
            <Check size={11} /> Create
          </button>
          <button type="button" className="review-pill-btn" onClick={() => setCreatingBranch(false)}>
            Cancel
          </button>
        </div>
      )}

      {onCommit && diff.length > 0 && (
        <div className="git-commit-bar">
          <input
            className="input git-commit-input"
            placeholder={stagedCount > 0 ? `Commit ${stagedCount} staged file(s)…` : "Commit message (stages all if none staged)…"}
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleCommitSubmit();
              }
            }}
          />
          <button
            type="button"
            className="btn-primary git-commit-btn"
            style={{ flexShrink: 0 }}
            disabled={!commitMessage.trim() || committing}
            onClick={() => void handleCommitSubmit()}
            title="Commit staged changes (or all changes if none staged)"
          >
            <GitCommitHorizontal size={13} />
            <span>{committing ? "Committing…" : stagedCount > 0 ? "Commit staged" : "Commit"}</span>
          </button>
        </div>
      )}

      {gitFeedback && (
        <div className="git-feedback-banner">
          <span>{gitFeedback}</span>
          <button type="button" onClick={() => setGitFeedback(null)}>×</button>
        </div>
      )}

      {/* Changed Files List */}
      <div className="git-diff-file-list">
        {filteredDiff.map((file) => {
          const isExpanded = expandedFiles.has(file.path);
          const fileName = file.name || (file.path ? file.path.split("/").pop() || file.path : "file");
          const dirDisplay = file.directory
            ? file.directory.endsWith("/")
              ? file.directory
              : `${file.directory}/`
            : file.path && file.path.includes("/")
            ? file.path.slice(0, file.path.lastIndexOf("/") + 1)
            : "";

          return (
            <div
              key={file.path}
              className={`git-diff-file-item ${isExpanded ? "expanded" : ""}`}
            >
              {/* File Row Header */}
              <div
                className="git-diff-file-row"
                onClick={() => toggleFile(file.path)}
                title={`${file.path} (+${file.additions} -${file.deletions})`}
              >
                <div className="git-diff-file-left">
                  <span className="git-diff-chevron">
                    {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </span>
                  <span className="git-diff-file-icon">{fileIcon(fileName)}</span>
                  <div className="review-file-meta">
                    <div className="review-file-title-row">
                      <span className="git-diff-file-name">{fileName}</span>
                      {file.staged && <span className="git-staged-pill">Staged</span>}
                    </div>
                    {dirDisplay && <span className="git-diff-file-dir">{dirDisplay}</span>}
                  </div>
                </div>
                <div className="git-diff-file-right">
                  <div className="review-file-actions">
                    {file.staged && onUnstageFile ? (
                      <button
                        type="button"
                        className="review-file-icon-btn"
                        onClick={(e) => { e.stopPropagation(); onUnstageFile(file.path); }}
                        title={`Unstage ${file.path}`}
                        aria-label={`Unstage ${file.path}`}
                      >
                        <Minus size={11} />
                      </button>
                    ) : onStageFile ? (
                      <button
                        type="button"
                        className="review-file-icon-btn"
                        onClick={(e) => { e.stopPropagation(); onStageFile(file.path); }}
                        title={`Stage ${file.path}`}
                        aria-label={`Stage ${file.path}`}
                      >
                        <Plus size={11} />
                      </button>
                    ) : null}
                    {onInspectFile && (
                      <button
                        type="button"
                        className="review-file-icon-btn"
                        onClick={(e) => { e.stopPropagation(); onInspectFile(file); }}
                        title="Open side-by-side Monaco diff"
                        aria-label={`Inspect ${file.path}`}
                      >
                        <Maximize2 size={11} />
                      </button>
                    )}
                    {onRevertFile && (
                      <button
                        type="button"
                        className="review-file-icon-btn danger"
                        onClick={(e) => { e.stopPropagation(); onRevertFile(file.path); }}
                        title={`Discard changes to ${file.path}`}
                        aria-label={`Discard ${file.path}`}
                      >
                        <RotateCcw size={11} />
                      </button>
                    )}
                  </div>
                  <div className="review-file-stats">
                    <span className="git-diff-stat-add">+{file.additions}</span>
                    <span className="git-diff-stat-del">−{file.deletions}</span>
                  </div>
                </div>
              </div>

              {isExpanded && (
                <DiffPatch
                  patch={file.patch}
                  filePath={file.path}
                  viewMode={viewMode}
                  onStageHunk={onStageHunk}
                  onRevertHunk={onRevertHunk}
                />
              )}
            </div>
          );
        })}

        {!filteredDiff.length && (
          <div className="git-diff-empty">
            <GitBranch size={18} style={{ color: "var(--text-tertiary)" }} />
            <span>
              {diff.length === 0
                ? "The working tree is clean."
                : scope === "staged"
                ? "No staged files."
                : "No unstaged files."}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

export default DiffView;
