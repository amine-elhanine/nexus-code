/**
 * Pure per-session artifact aggregator for Home mode's right sidebar.
 * Combines disk-tracked `listHomeSessionFiles` entries with message/event
 * artifacts so generated files appear mid-run and stay synced per session.
 */

export type ArtifactCategory = "presentation" | "document" | "spreadsheet" | "image" | "code" | "file";

export interface SessionArtifactEntry {
  path: string;
  name: string;
  ext: string;
  category: ArtifactCategory;
  size?: number;
  modified?: string;
  source: "disk" | "event";
}

export type SessionFileInput = {
  path: string;
  name: string;
  size?: number;
  modified?: string;
};

export type ArtifactEventLike = {
  path?: string;
  filename?: string;
  name?: string;
  updatedAt?: string;
  createdAt?: string;
};

export type ArtifactHolderInput = {
  artifact?: ArtifactEventLike;
  createdAt?: string;
};

const PRES_EXTS = new Set(["pptx", "ppt", "odp"]);
const DOC_EXTS = new Set(["docx", "doc", "pdf", "md", "txt", "rtf", "odt", "tex"]);
const SHEET_EXTS = new Set(["xlsx", "xls", "csv", "ods"]);
const IMG_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"]);
const CODE_EXTS = new Set(["html", "htm", "js", "jsx", "ts", "tsx", "py", "json", "css", "sql", "sh"]);

export function classifyArtifactCategory(filename: string): ArtifactCategory {
  const clean = (filename || "").trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  const ext = dot >= 0 ? clean.slice(dot + 1) : "";
  if (PRES_EXTS.has(ext)) return "presentation";
  if (DOC_EXTS.has(ext)) return "document";
  if (SHEET_EXTS.has(ext)) return "spreadsheet";
  if (IMG_EXTS.has(ext)) return "image";
  if (CODE_EXTS.has(ext)) return "code";
  return "file";
}

function normalizeArtifactPath(raw: string): string {
  return (raw || "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
}

function extractExt(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

function parseTimestamp(value?: string): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

export function collectSessionArtifacts(params: {
  sessionFiles?: SessionFileInput[];
  messages?: ArtifactHolderInput[];
  liveEvents?: ArtifactHolderInput[];
}): SessionArtifactEntry[] {
  const byKey = new Map<string, SessionArtifactEntry>();

  const upsert = (entry: SessionArtifactEntry) => {
    const key = entry.path.toLowerCase();
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, entry);
      return;
    }
    const existingTs = parseTimestamp(existing.modified);
    const incomingTs = parseTimestamp(entry.modified);
    byKey.set(key, {
      path: existing.source === "disk" ? existing.path : entry.path,
      name: existing.source === "disk" ? existing.name : entry.name,
      ext: existing.ext || entry.ext,
      category: existing.category !== "file" ? existing.category : entry.category,
      size: existing.size ?? entry.size,
      modified: incomingTs > existingTs ? entry.modified : existing.modified || entry.modified,
      source: existing.source === "disk" || entry.source === "disk" ? "disk" : "event",
    });
  };

  for (const file of params.sessionFiles || []) {
    const normPath = normalizeArtifactPath(file.path || file.name);
    if (!normPath || normPath === ".nexus" || normPath.startsWith(".nexus/") || normPath.includes("/.nexus/")) continue;
    const baseName = file.name?.trim() || normPath.split("/").pop() || normPath;
    upsert({
      path: normPath,
      name: baseName,
      ext: extractExt(baseName),
      category: classifyArtifactCategory(baseName),
      size: typeof file.size === "number" && Number.isFinite(file.size) ? file.size : undefined,
      modified: file.modified,
      source: "disk",
    });
  }

  for (const holder of [...(params.messages || []), ...(params.liveEvents || [])]) {
    const art = holder?.artifact;
    if (!art) continue;
    const normPath = normalizeArtifactPath(art.path || art.filename || art.name || "");
    if (!normPath || normPath === ".nexus" || normPath.startsWith(".nexus/") || normPath.includes("/.nexus/")) continue;
    const baseName = normPath.split("/").pop() || art.filename || art.name || normPath;
    const ts = art.updatedAt || art.createdAt || holder.createdAt;
    upsert({
      path: normPath,
      name: baseName,
      ext: extractExt(baseName),
      category: classifyArtifactCategory(baseName),
      modified: ts,
      source: "event",
    });
  }

  return Array.from(byKey.values()).sort((a, b) => {
    const dt = parseTimestamp(b.modified) - parseTimestamp(a.modified);
    if (dt !== 0) return dt;
    return a.name.localeCompare(b.name);
  });
}
