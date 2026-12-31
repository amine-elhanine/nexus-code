import React, { useCallback, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Folder,
  FolderOpen,
  PanelLeftClose,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { fileIcon } from "../../utils/format.js";
import type { FileEntry } from "../../types.js";

const TELEMETRY_DIRS = new Set([".nexus", ".deepagents"]);
const TREE_WIDTH_STORAGE_KEY = "nexus_code_files_tree_width";
const DEFAULT_TREE_WIDTH = 215;
const MIN_TREE_WIDTH = 150;
const MAX_TREE_WIDTH = 380;

export interface CodeFilesPanelProps {
  projectName?: string;
  files: FileEntry[];
  visibleFiles: FileEntry[];
  expandedFolders: Set<string>;
  activeFile: string;
  gitStatus: Record<string, string>;
  onToggleFolder: (folder: string) => void;
  onCollapseAll: () => void;
  onOpenFile: (filePath: string) => void;
  onRefresh: () => void;
  editorNode: React.ReactNode;
  hasOpenFile?: boolean;
  treeCollapsed: boolean;
  onToggleTreeCollapsed: () => void;
}

export const CodeFilesPanel: React.FC<CodeFilesPanelProps> = ({
  projectName,
  files,
  visibleFiles,
  expandedFolders,
  activeFile,
  gitStatus,
  onToggleFolder,
  onCollapseAll,
  onOpenFile,
  onRefresh,
  editorNode,
  treeCollapsed,
  onToggleTreeCollapsed,
}) => {
  const [query, setQuery] = useState("");
  const [treeWidth, setTreeWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem(TREE_WIDTH_STORAGE_KEY);
      if (saved) {
        const parsed = parseInt(saved, 10);
        if (!isNaN(parsed) && parsed >= MIN_TREE_WIDTH && parsed <= MAX_TREE_WIDTH) {
          return parsed;
        }
      }
    } catch {
      // ignore
    }
    return DEFAULT_TREE_WIDTH;
  });
  const [isResizing, setIsResizing] = useState(false);

  const handleResizerPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setIsResizing(true);
      document.body.classList.add("sidebar-resizing-active");

      const startX = e.clientX;
      const startWidth = treeWidth;

      const handlePointerMove = (moveEvent: PointerEvent) => {
        const delta = moveEvent.clientX - startX;
        const nextWidth = Math.max(MIN_TREE_WIDTH, Math.min(MAX_TREE_WIDTH, startWidth + delta));
        setTreeWidth(nextWidth);
      };

      const handlePointerUp = (upEvent: PointerEvent) => {
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", handlePointerUp);
        document.body.classList.remove("sidebar-resizing-active");
        setIsResizing(false);
        const delta = upEvent.clientX - startX;
        const finalWidth = Math.max(MIN_TREE_WIDTH, Math.min(MAX_TREE_WIDTH, startWidth + delta));
        try {
          localStorage.setItem(TREE_WIDTH_STORAGE_KEY, String(finalWidth));
        } catch {
          // ignore
        }
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", handlePointerUp);
    },
    [treeWidth]
  );

  const trimmedQuery = query.trim().toLowerCase();

  const fileCount = useMemo(
    () =>
      files.filter(
        (entry) =>
          entry.kind === "file" && !TELEMETRY_DIRS.has(entry.path.split("/")[0])
      ).length,
    [files]
  );

  const dirtyAncestorFolders = useMemo(() => {
    const set = new Set<string>();
    for (const filePath of Object.keys(gitStatus)) {
      const normalized = filePath.replace(/\\/g, "/");
      const parts = normalized.split("/");
      for (let i = 1; i < parts.length; i++) {
        set.add(parts.slice(0, i).join("/"));
      }
    }
    return set;
  }, [gitStatus]);

  const filteredFiles = useMemo(() => {
    if (!trimmedQuery) return [];
    return files.filter(
      (entry) =>
        entry.kind === "file" &&
        !TELEMETRY_DIRS.has(entry.path.split("/")[0]) &&
        entry.path.toLowerCase().includes(trimmedQuery)
    );
  }, [files, trimmedQuery]);

  return (
    <div
      className={`code-files-split ${isResizing ? "resizing" : ""}`}
      role="region"
      aria-label="Workspace Files and Editor"
    >
      {!treeCollapsed && (
        <>
          <div
            className="code-files-tree-pane"
            style={{ width: treeWidth, minWidth: MIN_TREE_WIDTH, maxWidth: "55%" }}
          >
            <div className="code-files-header">
              <div className="code-files-title-wrap">
                <FolderOpen size={14} className="code-files-title-icon" />
                <div style={{ minWidth: 0 }}>
                  <div className="code-files-title-row">
                    <span className="code-files-title">Files</span>
                    <span className="code-files-count">{fileCount}</span>
                    <span
                      className="code-files-live-dot"
                      title="Auto-updating on file changes"
                      aria-label="Auto-updating on file changes"
                    />
                  </div>
                  {projectName && (
                    <div className="code-files-subtitle" title={projectName}>
                      {projectName}
                    </div>
                  )}
                </div>
              </div>

              <div className="code-files-header-actions">
                {expandedFolders.size > 0 && !trimmedQuery && (
                  <button
                    type="button"
                    className="code-files-icon-btn"
                    onClick={onCollapseAll}
                    title="Collapse all folders"
                    aria-label="Collapse all folders"
                  >
                    <ChevronsDownUp size={13} />
                  </button>
                )}
                <button
                  type="button"
                  className="code-files-icon-btn"
                  onClick={onRefresh}
                  title="Refresh files"
                  aria-label="Refresh files"
                >
                  <RefreshCw size={12} />
                </button>
                <button
                  type="button"
                  className="code-files-icon-btn"
                  onClick={onToggleTreeCollapsed}
                  title="Hide file tree"
                  aria-label="Hide file tree"
                >
                  <PanelLeftClose size={13} />
                </button>
              </div>
            </div>

            <div className="code-files-search">
              <Search size={12} />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter files…"
                aria-label="Filter workspace files"
              />
              {query && (
                <button
                  type="button"
                  className="code-files-search-clear"
                  onClick={() => setQuery("")}
                  title="Clear filter"
                  aria-label="Clear filter"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <div className="code-files-tree">
              {!projectName ? (
                <div className="code-files-empty">
                  <FolderOpen size={22} style={{ opacity: 0.45 }} />
                  <strong>No active project</strong>
                  <span>Open a project folder to browse and track its files here.</span>
                </div>
              ) : trimmedQuery ? (
                filteredFiles.length === 0 ? (
                  <div className="code-files-empty">
                    <Search size={20} style={{ opacity: 0.45 }} />
                    <strong>No matching files</strong>
                    <span>Try a different filename or path filter.</span>
                  </div>
                ) : (
                  filteredFiles.map((entry) => {
                    const slash = entry.path.lastIndexOf("/");
                    const name = slash >= 0 ? entry.path.slice(slash + 1) : entry.path;
                    const parent = slash >= 0 ? entry.path.slice(0, slash) : "";
                    const isSelected = activeFile === entry.path;
                    const statusCode = gitStatus[entry.path];
                    return (
                      <button
                        key={entry.path}
                        type="button"
                        className={`tree-row code-files-flat-row ${isSelected ? "active" : ""}`}
                        onClick={() => onOpenFile(entry.path)}
                        title={entry.path}
                      >
                        <span className="ficon">{fileIcon(name)}</span>
                        <span className="code-files-flat-meta">
                          <span className="fname">{name}</span>
                          {parent && <span className="code-files-flat-dir">{parent}</span>}
                        </span>
                        {statusCode && (
                          <span
                            className={`tree-git-badge git-${statusCode.trim().charAt(0).toLowerCase()}`}
                            title={`Git status: ${statusCode}`}
                          >
                            {statusCode}
                          </span>
                        )}
                      </button>
                    );
                  })
                )
              ) : visibleFiles.length === 0 ? (
                <div className="code-files-empty">
                  <FolderOpen size={22} style={{ opacity: 0.45 }} />
                  <strong>No files found</strong>
                  <span>New files created in this workspace will appear automatically.</span>
                </div>
              ) : (
                visibleFiles.map((entry) => {
                  const isFolder = entry.kind === "folder";
                  const isOpen = expandedFolders.has(entry.path);
                  const isSelected = activeFile === entry.path;
                  const parts = entry.path.split("/");
                  const name = parts[parts.length - 1] || entry.path;
                  const depth = Math.max(0, parts.length - 1);
                  const statusCode = !isFolder ? gitStatus[entry.path] : undefined;
                  const folderDirty = isFolder && !isOpen && dirtyAncestorFolders.has(entry.path);

                  return (
                    <button
                      key={entry.path}
                      type="button"
                      className={`tree-row ${isSelected ? "active" : ""}`}
                      style={{ paddingLeft: `${8 + depth * 12}px` }}
                      onClick={() => {
                        if (isFolder) {
                          onToggleFolder(entry.path);
                        } else {
                          onOpenFile(entry.path);
                        }
                      }}
                      title={entry.path}
                    >
                      <span className="twist">
                        {isFolder ? (isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />) : null}
                      </span>
                      <span className="ficon">
                        {isFolder ? (isOpen ? <FolderOpen size={13} /> : <Folder size={13} />) : fileIcon(name)}
                      </span>
                      <span className="fname">{name}</span>
                      {folderDirty && (
                        <span
                          className="tree-folder-dirty-dot"
                          title="Contains modified or untracked files"
                        />
                      )}
                      {statusCode && (
                        <span
                          className={`tree-git-badge git-${statusCode.trim().charAt(0).toLowerCase()}`}
                          title={`Git status: ${statusCode}`}
                        >
                          {statusCode}
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div
            className="code-files-split-resizer"
            onPointerDown={handleResizerPointerDown}
            title="Drag to resize file tree"
          />
        </>
      )}

      <div className="code-files-editor-pane">{editorNode}</div>
    </div>
  );
};
