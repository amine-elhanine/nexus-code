import crypto from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { safePath } from "./project-tools.js";

export const VISUAL_SANDBOX_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none';";

export const VISUAL_PREVIEW_CSP =
  "default-src 'none'; style-src nexus-visual: 'unsafe-inline'; script-src nexus-visual: 'unsafe-inline'; img-src nexus-visual: data: blob:; font-src nexus-visual: data:; media-src nexus-visual: data: blob:; connect-src nexus-visual:; base-uri nexus-visual:; form-action 'none';";

export const VISUAL_SANDBOX_MAX_DOCS = 250;
export const VISUAL_SANDBOX_MAX_BYTES = 512_000;
export const VISUAL_PREVIEW_MAX_MOUNTS = 64;
export const VISUAL_PREVIEW_MAX_HTML_BYTES = 2 * 1024 * 1024;
export const VISUAL_PREVIEW_MAX_ASSET_BYTES = 16 * 1024 * 1024;

type VisualPreviewMount = {
  rootDir: string;
  entryRelPath: string;
  html?: string;
};

const visualDocuments = new Map<string, string>();
const visualPreviews = new Map<string, VisualPreviewMount>();
const UUID_DOC_RE = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.html$/i;
const UUID_PREVIEW_RE = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(.+)$/i;
const SENSITIVE_PREVIEW_DIRS = new Set([".git", ".nexus", ".deepagents"]);

function mimeForPreviewPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "application/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    case ".ttf":
      return "font/ttf";
    case ".otf":
      return "font/otf";
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".xml":
      return "application/xml; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

export function registerVisualDocument(html: string): { id: string; url: string } {
  const source = typeof html === "string" ? html : "";
  if (!source || source.length > VISUAL_SANDBOX_MAX_BYTES) {
    throw new Error("Visual HTML document exceeds allowed bounds.");
  }
  const id = crypto.randomUUID();
  // Bounded LRU/FIFO cache so long sessions never accumulate unbounded HTML blobs.
  while (visualDocuments.size >= VISUAL_SANDBOX_MAX_DOCS) {
    const oldest = visualDocuments.keys().next().value;
    if (!oldest) break;
    visualDocuments.delete(oldest);
  }
  visualDocuments.set(id, source);
  return { id, url: `nexus-visual://sandbox/${id}.html` };
}

export function registerVisualPreview(input: {
  rootDir: string;
  entryRelPath: string;
  html?: string;
}): { id: string; url: string } {
  const rootDir = path.resolve(input.rootDir);
  const entryRelPath = String(input.entryRelPath || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
  if (!entryRelPath) {
    throw new Error("Preview entry path is required.");
  }
  safePath(rootDir, entryRelPath);

  if (input.html !== undefined) {
    if (
      typeof input.html !== "string" ||
      Buffer.byteLength(input.html, "utf8") > VISUAL_PREVIEW_MAX_HTML_BYTES
    ) {
      throw new Error("Preview HTML document exceeds allowed bounds.");
    }
  }

  const id = crypto.randomUUID();
  while (visualPreviews.size >= VISUAL_PREVIEW_MAX_MOUNTS) {
    const oldest = visualPreviews.keys().next().value;
    if (!oldest) break;
    visualPreviews.delete(oldest);
  }
  visualPreviews.set(id, { rootDir, entryRelPath, html: input.html });

  const encodedRel = entryRelPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return { id, url: `nexus-visual://preview/${id}/${encodedRel}` };
}

export function unregisterVisualDocument(id: string): boolean {
  if (typeof id !== "string") return false;
  const key = id.trim();
  const removedDoc = visualDocuments.delete(key);
  const removedPreview = visualPreviews.delete(key);
  return removedDoc || removedPreview;
}

export function resolveVisualDocument(requestUrl: string): string | null {
  try {
    if (!requestUrl || /\.\.|%2e%2e/i.test(requestUrl)) return null;
    const parsed = new URL(requestUrl);
    if (parsed.protocol !== "nexus-visual:" || parsed.hostname !== "sandbox") return null;
    const match = UUID_DOC_RE.exec(parsed.pathname);
    if (!match) return null;
    return visualDocuments.get(match[1]) ?? null;
  } catch {
    return null;
  }
}

function notFoundResponse(): Response {
  return new Response("Not found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function handleVisualPreviewRequest(parsed: URL, rawUrl: string): Response {
  if (/\.\.|%2e%2e/i.test(rawUrl)) return notFoundResponse();
  const match = UUID_PREVIEW_RE.exec(parsed.pathname);
  if (!match) return notFoundResponse();

  const [, id, rawRel] = match;
  const mount = visualPreviews.get(id);
  if (!mount) return notFoundResponse();

  const rawSegments = rawRel.split("/");
  const decodedSegments: string[] = [];
  for (const seg of rawSegments) {
    if (!seg) return notFoundResponse();
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return notFoundResponse();
    }
    if (!decoded || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
      return notFoundResponse();
    }
    decodedSegments.push(decoded);
  }

  const requestedRel = decodedSegments.join("/");
  let resolved: string;
  try {
    resolved = safePath(mount.rootDir, requestedRel);
  } catch {
    return notFoundResponse();
  }

  const isEntry = requestedRel.toLowerCase() === mount.entryRelPath.toLowerCase();
  if (!isEntry && SENSITIVE_PREVIEW_DIRS.has(decodedSegments[0])) {
    return notFoundResponse();
  }

  if (isEntry && typeof mount.html === "string") {
    return new Response(mount.html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": VISUAL_PREVIEW_CSP,
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  try {
    const stat = statSync(resolved);
    if (!stat.isFile() || stat.size > VISUAL_PREVIEW_MAX_ASSET_BYTES) {
      return notFoundResponse();
    }
    const content = readFileSync(resolved);
    const mime = mimeForPreviewPath(resolved);
    const isHtml = mime.startsWith("text/html");
    return new Response(new Uint8Array(content), {
      status: 200,
      headers: {
        "Content-Type": mime,
        ...(isHtml ? { "Content-Security-Policy": VISUAL_PREVIEW_CSP } : {}),
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return notFoundResponse();
  }
}

export function handleVisualProtocolRequest(request: Request): Response {
  try {
    const parsed = new URL(request.url);
    if (parsed.protocol === "nexus-visual:" && parsed.hostname === "preview") {
      return handleVisualPreviewRequest(parsed, request.url);
    }
  } catch {
    return notFoundResponse();
  }

  const html = resolveVisualDocument(request.url);
  if (html === null) return notFoundResponse();
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": VISUAL_SANDBOX_CSP,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
