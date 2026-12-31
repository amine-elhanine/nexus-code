// Workspace filesystem watcher — pushes debounced change notifications to the
// renderer so Code mode's Files panel stays in sync with disk edits (from the
// agent, terminal, git, or external editors) without polling.

import { existsSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";

export interface WorkspaceChangedPayload {
  root: string;
  reason: "fs" | "root-changed";
  paths: string[];
  timestamp: number;
}

export const IGNORED_WATCH_DIRS = new Set([
  "node_modules",
  ".nexus",
  ".deepagents",
  "dist",
  "dist-electron",
  ".next",
  ".turbo",
  "coverage",
  ".DS_Store",
]);

const MAX_PENDING_PATHS = 50;

export function shouldIgnoreWatchPath(relPath: string): boolean {
  const normalized = String(relPath || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
  if (!normalized) return false;

  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return false;

  for (const part of parts) {
    if (IGNORED_WATCH_DIRS.has(part)) return true;
  }

  if (parts[0] === ".git") {
    return !(
      normalized === ".git/HEAD" ||
      normalized === ".git/index" ||
      normalized.startsWith(".git/refs/")
    );
  }

  return false;
}

function normalizeRootKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export class WorkspaceWatcher {
  private readonly onChange: (payload: WorkspaceChangedPayload) => void;
  private readonly debounceMs: number;
  private watcher: FSWatcher | null = null;
  private currentRoot: string | null = null;
  private currentRootKey: string | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPaths = new Set<string>();

  constructor(
    onChange: (payload: WorkspaceChangedPayload) => void,
    options?: { debounceMs?: number },
  ) {
    this.onChange = onChange;
    this.debounceMs = options?.debounceMs ?? 250;
  }

  watch(root: string | null): void {
    const resolved = root ? path.resolve(root) : null;
    const nextKey = resolved ? normalizeRootKey(resolved) : null;
    if (nextKey && nextKey === this.currentRootKey && this.watcher) {
      return;
    }

    this.stop();

    if (!resolved || !existsSync(resolved)) {
      return;
    }

    const listener = (_eventType: string, filename: string | Buffer | null) => {
      const raw = filename == null ? "" : Buffer.isBuffer(filename) ? filename.toString("utf8") : String(filename);
      const rel = raw.replace(/\\/g, "/").replace(/^\.\//, "");
      if (rel && shouldIgnoreWatchPath(rel)) return;

      if (rel && this.pendingPaths.size < MAX_PENDING_PATHS) {
        this.pendingPaths.add(rel);
      }

      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
      }
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        if (!this.currentRoot) {
          this.pendingPaths.clear();
          return;
        }
        const paths = [...this.pendingPaths];
        this.pendingPaths.clear();
        this.onChange({
          root: this.currentRoot,
          reason: "fs",
          paths,
          timestamp: Date.now(),
        });
      }, this.debounceMs);
    };

    let watcher: FSWatcher;
    try {
      watcher = watch(resolved, { recursive: true, persistent: false }, listener);
    } catch {
      try {
        watcher = watch(resolved, { persistent: false }, listener);
      } catch {
        return;
      }
    }

    watcher.on("error", () => {
      try {
        watcher.close();
      } catch {
        /* ignore */
      }
      if (this.watcher === watcher) {
        this.watcher = null;
        this.currentRoot = null;
        this.currentRootKey = null;
      }
    });
    watcher.unref?.();

    this.watcher = watcher;
    this.currentRoot = resolved;
    this.currentRootKey = nextKey;
  }

  getWatchedRoot(): string | null {
    return this.currentRoot;
  }

  stop(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        /* ignore */
      }
      this.watcher = null;
    }
    this.pendingPaths.clear();
    this.currentRoot = null;
    this.currentRootKey = null;
  }
}
