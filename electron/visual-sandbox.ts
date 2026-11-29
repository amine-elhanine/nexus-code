import crypto from "node:crypto";

export const VISUAL_SANDBOX_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none';";

export const VISUAL_SANDBOX_MAX_DOCS = 250;
export const VISUAL_SANDBOX_MAX_BYTES = 512_000;

const visualDocuments = new Map<string, string>();
const UUID_DOC_RE = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.html$/i;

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

export function unregisterVisualDocument(id: string): boolean {
  if (typeof id !== "string") return false;
  return visualDocuments.delete(id.trim());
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

export function handleVisualProtocolRequest(request: Request): Response {
  const html = resolveVisualDocument(request.url);
  if (html === null) {
    return new Response("Not found", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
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
