// Session-scoped document resources for app plugins (Marketplace → Apps).
//
// When the user opens a file in a plugin's right-sidebar workspace, the file is
// imported into a per-session working copy under <userData>/document-imports/
// <sessionId>/ (Obsidian vault notes stay in place). The record is persisted
// per session so the agent can read/edit/delete the opened resource via the
// plugin's MCP-style tools, and the sidebar panel can render it.

import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  getSessionResource,
  listSessionResources,
  removeSessionResource,
  saveSessionResource,
  setActiveSessionResource,
  touchSessionResource,
  type AppResourceRecord,
} from "./store.js";
import {
  deleteObsidianNote,
  detectObsidianVaults,
  getAppMcpPlugin,
  listObsidianNotes,
  type DesktopAppStatus,
} from "./desktop-apps-service.js";
import { notifyAppResourcesChanged } from "./app-resources-events.js";

const electronRequire = createRequire(import.meta.url);

export const APP_PLUGIN_FILE_TYPES: Record<string, { extensions: string[]; label: string }> = {
  powerpoint: { extensions: [".pptx", ".ppsx"], label: "PowerPoint presentation" },
  word: { extensions: [".docx"], label: "Word document" },
  excel: { extensions: [".xlsx", ".csv", ".tsv"], label: "Excel workbook" },
  obsidian: { extensions: [".md", ".markdown"], label: "Markdown note" },
  pdf: { extensions: [".pdf"], label: "PDF document" },
  design: { extensions: [".nxdesign.json", ".ndesign"], label: "Design file" },
};

export function isAppPluginApp(appId: string): boolean {
  return Boolean(APP_PLUGIN_FILE_TYPES[appId]);
}

export function appPluginTitle(appId: string): string {
  return getAppMcpPlugin(appId)?.title || appId;
}

export function appPluginExtensions(appId: string): string[] {
  return APP_PLUGIN_FILE_TYPES[appId]?.extensions || [];
}

function appUserDataDir(): string {
  try {
    const mod = electronRequire("electron") as { app?: { getPath?: (name: string) => string } };
    if (mod?.app?.getPath) return mod.app.getPath("userData");
  } catch { /* plain node */ }
  return path.join(process.env.APPDATA || path.join(os.homedir(), ".config"), "nexus");
}

export function documentImportsRoot(): string {
  if (process.env.NEXUS_DOCUMENT_IMPORTS_DIR) return process.env.NEXUS_DOCUMENT_IMPORTS_DIR;
  return path.join(appUserDataDir(), "document-imports");
}

export function sanitizeFileName(name: string): string {
  const cleaned = String(name || "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  return (cleaned || "document").slice(0, 160);
}

function sessionDirName(sessionId: string): string {
  return String(sessionId || "default").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "default";
}

export function isPathInside(root: string, target: string): boolean {
  const cmp = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
  const resolvedRoot = cmp(path.resolve(root));
  const resolvedTarget = cmp(path.resolve(target));
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep);
}

const MIME_BY_EXT: Record<string, string> = {
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppsx": "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
  ".ppt": "application/vnd.ms-powerpoint",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".pdf": "application/pdf",
  ".nxdesign.json": "application/json",
  ".ndesign": "application/json",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
};

export async function listAppResources(sessionId: string, appId?: string): Promise<AppResourceRecord[]> {
  const list = await listSessionResources(sessionId).catch(() => []);
  return appId ? list.filter((record) => record.appId === appId) : list;
}

/** Resolve the resource a tool should operate on: explicit id → active → most recent. */
export async function resolveResourceForTool(
  sessionId: string,
  appId: string,
  resourceId?: string
): Promise<AppResourceRecord | undefined> {
  const list = await listAppResources(sessionId, appId);
  if (!list.length) return undefined;
  if (resourceId) {
    const wanted = String(resourceId).trim();
    const exact = list.find(
      (record) => record.id === wanted || record.name === wanted || record.storedPath === wanted
    );
    if (exact) return exact;
    // Models sometimes pass a session id, folder name, or stale id as
    // resource_id. When an open document exists, operate on the active one
    // instead of claiming nothing is open.
  }
  return list.find((record) => record.active)
    || [...list].sort((a, b) => (b.openedAt || "").localeCompare(a.openedAt || ""))[0];
}

export type OpenResourceOptions = {
  appId: string;
  sessionId: string;
  sourcePath: string;
  workspaceRoot?: string;
  /** Mode the document workspace is open in (home/code/notebook). */
  mode?: string;
  /** When called by the agent, notifies the sidebar to open the panel. */
  fromAgent?: boolean;
};

function matchesAllowedExtension(filePath: string, extensions: string[]): boolean {
  const lower = path.basename(filePath).toLowerCase();
  return extensions.some((ext) => lower.endsWith(ext.toLowerCase()));
}

function splitResourceExtension(fileName: string, extensions: string[]): { base: string; ext: string } {
  const lower = fileName.toLowerCase();
  const matched = [...extensions]
    .sort((a, b) => b.length - a.length)
    .find((ext) => lower.endsWith(ext.toLowerCase()));
  if (matched) {
    return {
      base: fileName.slice(0, fileName.length - matched.length),
      ext: fileName.slice(fileName.length - matched.length),
    };
  }
  const ext = path.extname(fileName);
  return { base: fileName.slice(0, fileName.length - ext.length), ext };
}

export async function openAppResourceFromPath(options: OpenResourceOptions): Promise<AppResourceRecord> {
  const spec = APP_PLUGIN_FILE_TYPES[options.appId];
  if (!spec) throw new Error(`App "${options.appId}" has no sidebar document workspace.`);
  const sessionId = options.sessionId || "default";
  const rawSource = String(options.sourcePath || "").trim();
  if (!rawSource) throw new Error("A file path is required.");
  let source: string;
  if (path.isAbsolute(rawSource)) {
    source = path.resolve(rawSource);
  } else {
    if (!options.workspaceRoot) throw new Error("Relative paths need an open workspace. Pass an absolute path instead.");
    source = path.resolve(options.workspaceRoot, rawSource);
  }
  const stat = await fs.stat(source).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`File not found: ${options.sourcePath}`);
  if (!matchesAllowedExtension(source, spec.extensions)) {
    throw new Error(`Unsupported file for ${spec.label}: ${path.basename(source)}. Supported extensions: ${spec.extensions.join(", ")}`);
  }

  // Reuse an already-open resource for the same source file.
  const existingList = await listAppResources(sessionId, options.appId);
  const existing = existingList.find(
    (record) => record.originalPath && path.resolve(record.originalPath) === source
  );
  if (existing && (await fs.stat(existing.storedPath).catch(() => null))) {
    const mode = options.mode || existing.mode;
    if (mode && mode !== existing.mode) {
      await saveSessionResource(sessionId, { ...existing, mode, active: true });
    } else {
      await setActiveSessionResource(sessionId, options.appId, existing.id);
    }
    notifyAppResourcesChanged({
      sessionId,
      appId: options.appId,
      resourceId: existing.id,
      mode,
      openPanel: true,
      reason: "open",
    });
    return { ...existing, mode, active: true };
  }

  // Obsidian vault notes are edited in place; all other files get a session
  // working copy so the user's original stays untouched.
  let storedPath = source;
  let imported = false;
  if (options.appId === "obsidian") {
    const vaults = await detectObsidianVaults();
    if (!vaults.some((vault) => isPathInside(vault, source))) {
      imported = true;
    }
  } else {
    imported = true;
  }

  if (imported) {
    const sessionDir = path.join(documentImportsRoot(), sessionDirName(sessionId));
    await fs.mkdir(sessionDir, { recursive: true });
    const originalName = sanitizeFileName(path.basename(source));
    let dest = path.join(sessionDir, originalName);
    if (await fs.stat(dest).catch(() => null)) {
      const { base, ext: extName } = splitResourceExtension(originalName, spec.extensions);
      for (let n = 2; n < 1000; n++) {
        const candidate = path.join(sessionDir, `${base}-${n}${extName}`);
        if (!(await fs.stat(candidate).catch(() => null))) {
          dest = candidate;
          break;
        }
      }
    }
    await fs.copyFile(source, dest);
    storedPath = dest;
  }

  const now = new Date().toISOString();
  const record: AppResourceRecord = {
    id: `res_${crypto.randomUUID().slice(0, 8)}`,
    appId: options.appId,
    sessionId,
    name: path.basename(storedPath),
    originalPath: source,
    storedPath,
    imported,
    ...(options.mode ? { mode: options.mode } : {}),
    size: stat.size,
    openedAt: now,
    updatedAt: now,
    active: true,
  };
  await saveSessionResource(sessionId, record);
  notifyAppResourcesChanged({
    sessionId,
    appId: options.appId,
    resourceId: record.id,
    mode: record.mode,
    openPanel: true,
    reason: "open",
  });
  return record;
}

export type AppResourceFile = AppResourceRecord & { base64: string; mime: string; exists: boolean };

export async function readAppResourceFile(sessionId: string, resourceId: string): Promise<AppResourceFile> {
  const record = await getSessionResource(sessionId, resourceId);
  if (!record) throw new Error("Opened document not found for this session.");
  const bytes = await fs.readFile(record.storedPath).catch(() => null);
  if (!bytes) throw new Error(`The opened file is missing on disk: ${record.name}`);
  return {
    ...record,
    size: bytes.length,
    mime: MIME_BY_EXT[path.extname(record.storedPath).toLowerCase()] || "application/octet-stream",
    base64: bytes.toString("base64"),
    exists: true,
  };
}

export async function deleteAppResource(sessionId: string, resourceId: string): Promise<{
  removed: AppResourceRecord;
  resources: AppResourceRecord[];
}> {
  const record = await getSessionResource(sessionId, resourceId);
  if (!record) throw new Error("Opened document not found for this session.");
  const remaining = await removeSessionResource(sessionId, resourceId);
  if (record.imported && isPathInside(documentImportsRoot(), record.storedPath)) {
    await fs.unlink(record.storedPath).catch(() => undefined);
  }
  notifyAppResourcesChanged({
    sessionId,
    appId: record.appId,
    resourceId: record.id,
    mode: record.mode,
    reason: "close",
  });
  return { removed: record, resources: remaining };
}

export async function setActiveAppResource(
  sessionId: string,
  appId: string,
  resourceId: string
): Promise<AppResourceRecord[]> {
  const record = await getSessionResource(sessionId, resourceId);
  if (!record || record.appId !== appId) throw new Error("Opened document not found for this session.");
  const list = await setActiveSessionResource(sessionId, appId, resourceId);
  notifyAppResourcesChanged({
    sessionId,
    appId,
    resourceId,
    mode: record.mode,
    reason: "active",
  });
  return list;
}

/** Persist the edited timestamp and tell the sidebar to reload the preview. */
export async function markAppResourceUpdated(record: AppResourceRecord): Promise<void> {
  await touchSessionResource(record.sessionId, record.id);
  notifyAppResourcesChanged({
    sessionId: record.sessionId,
    appId: record.appId,
    resourceId: record.id,
    mode: record.mode,
    reason: "update",
  });
}

export async function createDesignAppResource(input: {
  sessionId: string;
  workspaceRoot?: string;
  name?: string;
  mode?: string;
  fromAgent?: boolean;
  tokens?: {
    colors?: Record<string, string>;
    fonts?: Record<string, string>;
    radii?: Record<string, number>;
    spacing?: Record<string, number>;
  };
  pageName?: string;
  background?: string;
}): Promise<AppResourceRecord> {
  const { createEmptyDesignDocument, saveDesignDocument } = await import("./design-studio-ops.js");
  const sessionId = String(input.sessionId || "default");
  const rawName = String(input.name || "Untitled Design").trim() || "Untitled Design";
  const baseStem = sanitizeFileName(rawName.replace(/\.nxdesign\.json$|\.ndesign$/i, "")) || "design";
  const fileName = `${baseStem}.nxdesign.json`;
  const targetDir = input.workspaceRoot
    ? path.join(path.resolve(input.workspaceRoot), "designs")
    : path.join(documentImportsRoot(), sessionDirName(sessionId));
  await fs.mkdir(targetDir, { recursive: true });
  let targetPath = path.join(targetDir, fileName);
  try {
    await fs.access(targetPath);
    const stamp = Date.now().toString(36).slice(-4);
    targetPath = path.join(targetDir, `${baseStem}_${stamp}.nxdesign.json`);
  } catch {
    /* path is available */
  }
  const doc = createEmptyDesignDocument(rawName, {
    tokens: input.tokens,
    pageName: input.pageName,
    background: input.background,
  });
  await saveDesignDocument(targetPath, doc);
  return openAppResourceFromPath({
    appId: "design",
    sessionId,
    sourcePath: targetPath,
    workspaceRoot: input.workspaceRoot,
    mode: input.mode,
    fromAgent: input.fromAgent,
  });
}

export async function writeAppResourceText(
  sessionId: string,
  resourceId: string,
  content: string
): Promise<AppResourceRecord> {
  const record = await getSessionResource(sessionId, resourceId);
  if (!record) throw new Error("Document resource not found in this session.");
  const { writeFileAtomic } = await import("./atomic-write.js");
  await fs.mkdir(path.dirname(record.storedPath), { recursive: true });
  await writeFileAtomic(record.storedPath, String(content ?? ""));
  // Mirror edits back to the workspace original when it lives outside the imports directory.
  if (
    record.originalPath &&
    record.originalPath !== record.storedPath &&
    !isPathInside(documentImportsRoot(), record.originalPath)
  ) {
    await fs.mkdir(path.dirname(record.originalPath), { recursive: true }).catch(() => {});
    await writeFileAtomic(record.originalPath, String(content ?? "")).catch(() => {});
  }
  await markAppResourceUpdated(record);
  return (await getSessionResource(sessionId, record.id)) || record;
}

export async function listObsidianVaultNotesForPicker(): Promise<
  Array<{ vault: string; path: string; relativePath: string; title: string }>
> {
  const vaults = await detectObsidianVaults();
  if (!vaults.length) return [];
  const notes = await listObsidianNotes(vaults, { limit: 200 });
  return notes.map((note) => ({
    vault: note.vault,
    path: note.path,
    relativePath: note.relativePath,
    title: note.title,
  }));
}

export async function trashObsidianResourceNote(record: AppResourceRecord): Promise<{
  trashedPath: string;
  relativePath: string;
  vault: string;
}> {
  const vaults = await detectObsidianVaults();
  const result = await deleteObsidianNote(vaults, record.storedPath);
  return { trashedPath: result.trashedPath, relativePath: result.relativePath, vault: result.vault };
}

/** Describe the open sidebar resources for the agent system prompt. */
export function buildOpenResourcesPrompt(resources: AppResourceRecord[], statuses: DesktopAppStatus[] = []): string {
  if (!resources.length) return "";
  const byApp = new Map<string, AppResourceRecord[]>();
  for (const record of resources) {
    if (!byApp.has(record.appId)) byApp.set(record.appId, []);
    byApp.get(record.appId)!.push(record);
  }
  const statusById = new Map(statuses.map((status) => [status.id, status]));
  const lines: string[] = [];
  for (const [appId, records] of byApp) {
    const plugin = getAppMcpPlugin(appId);
    if (!plugin) continue;
    const appName = statusById.get(appId)?.name || appPluginTitle(appId);
    for (const record of records) {
      const activeTag = record.active ? " (active in sidebar)" : "";
      lines.push(
        `- ${appName} / MCP server \`${plugin.id}\`${activeTag}: "${record.name}" — resource_id: ${record.id} — session path: ${record.storedPath} — tools: ${plugin.tools.map((toolName) => `mcp__${plugin.id}__${toolName}`).join(", ")}`
      );
    }
  }
  if (!lines.length) return "";
  return [
    "## Open Documents in the Sidebar (this session)",
    "The user has these documents open in the right-sidebar app panels for this session. When the user says \"this document\", \"the presentation\", \"the slide\", \"the spreadsheet\", or \"the note\", they mean the active open resource below. To read or edit the active document, call the matching app's MCP tool with NO `resource_id` argument (for example call `mcp__presentations__get_view` with `{}`); if you do pass `resource_id`, use only the exact `resource_id` shown below or returned by a previous tool call — NEVER pass the session id, folder name, or file path as `resource_id`. Use the MCP tools listed for the matching app to answer questions and to modify or delete content. Always call the plugin's `get_view` tool before editing so you quote existing text exactly; edits update the file on disk and refresh the sidebar preview.",
    ...lines,
  ].join("\n");
}
