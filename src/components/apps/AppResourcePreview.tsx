import React, { useEffect, useRef, useState } from "react";
import { FileText, Loader2, TriangleAlert } from "lucide-react";
import { safeMarkdown } from "../../markdown.js";
import { sanitizeHtml } from "../../utils/sanitizeHtml.js";
import { fixPptxRenderedSlide } from "../../utils/pptx-preview.js";
import { renderSpreadsheetToSheets } from "../../utils/spreadsheetPreview.js";
import { DesignStudioCanvas } from "./DesignStudioCanvas.js";

type PreviewKind = "design" | "markdown" | "pdf" | "image" | "docx" | "xlsx" | "pptx" | "text" | "unsupported";

const TEXT_EXTS = new Set(["txt", "json", "xml", "yaml", "yml", "toml", "log"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"]);

function extensionOf(fileName: string): string {
  const idx = fileName.lastIndexOf(".");
  return idx >= 0 ? fileName.slice(idx + 1).toLowerCase() : "";
}

function kindFor(fileName: string): PreviewKind {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".nxdesign.json") || lower.endsWith(".ndesign")) return "design";
  const ext = extensionOf(fileName);
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "pdf") return "pdf";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (ext === "docx") return "docx";
  if (["xlsx", "xls", "csv", "tsv"].includes(ext)) return "xlsx";
  if (["pptx", "ppsx", "ppt"].includes(ext)) return "pptx";
  if (TEXT_EXTS.has(ext)) return "text";
  return "unsupported";
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Sidebar preview for an app plugin's opened session resource. Renders the
 * same document kinds as Home's file previewer (pptx slides, docx pages,
 * spreadsheet sheets, markdown notes, PDFs, images) and reloads whenever the
 * resource is updated by the user or by an agent MCP tool.
 */
export function AppResourcePreview({
  resourceId,
  sessionId,
  fileName,
  reloadKey,
  onSlideChange,
}: {
  resourceId: string;
  sessionId: string;
  fileName: string;
  reloadKey: number;
  onSlideChange?: (slide: number, total: number) => void;
}) {
  const api = window.nexus;
  const kind = kindFor(fileName);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [text, setText] = useState("");
  const [sheets, setSheets] = useState<Array<{ name: string; html: string }>>([]);
  const [activeSheet, setActiveSheet] = useState(0);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const libRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<{ destroy?: () => void; slideCount?: number; currentSlideIndex?: number } | null>(null);
  const onSlideChangeRef = useRef(onSlideChange);
  useEffect(() => {
    onSlideChangeRef.current = onSlideChange;
  }, [onSlideChange]);

  useEffect(() => {
    let cancelled = false;
    const urls: string[] = [];
    try {
      viewerRef.current?.destroy?.();
    } catch { /* ignore */ }
    viewerRef.current = null;
    if (libRef.current) libRef.current.innerHTML = "";

    const load = async () => {
      setStatus("loading");
      setError("");
      setText("");
      setSheets([]);
      setBlobUrl(null);
      try {
        const file = await api.readAppResource(sessionId, resourceId);
        if (cancelled) return;
        const bytes = base64ToBytes(file.base64);
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        if (kind === "design" || kind === "markdown" || kind === "text") {
          setText(new TextDecoder().decode(bytes));
        } else if (kind === "pdf") {
          const url = URL.createObjectURL(new Blob([buffer], { type: "application/pdf" }));
          urls.push(url);
          setBlobUrl(url);
        } else if (kind === "image") {
          const url = URL.createObjectURL(
            new Blob([buffer], { type: fileName.toLowerCase().endsWith(".svg") ? "image/svg+xml" : undefined }),
          );
          urls.push(url);
          setBlobUrl(url);
        } else if (kind === "docx") {
          const { renderAsync } = await import("docx-preview");
          if (cancelled || !libRef.current) return;
          libRef.current.innerHTML = "";
          await renderAsync(buffer, libRef.current);
        } else if (kind === "xlsx") {
          const rendered = await renderSpreadsheetToSheets(bytes, fileName);
          if (cancelled) return;
          setSheets(rendered);
          setActiveSheet(0);
        } else if (kind === "pptx") {
          const { PptxViewer, RECOMMENDED_ZIP_LIMITS } = await import("@aiden0z/pptx-renderer");
          if (cancelled || !libRef.current) return;
          libRef.current.innerHTML = "";
          try {
            const viewer = await PptxViewer.open(buffer, libRef.current, {
              zipLimits: RECOMMENDED_ZIP_LIMITS,
              listOptions: { windowed: true },
              onSlideRendered: (_idx, slideEl) => fixPptxRenderedSlide(slideEl),
              onSlideChange: (index) => {
                const current = viewerRef.current;
                if (current) onSlideChangeRef.current?.(index + 1, current.slideCount || 0);
              },
            });
            viewerRef.current = viewer as unknown as { destroy?: () => void; slideCount?: number; currentSlideIndex?: number };
            onSlideChangeRef.current?.(viewer.currentSlideIndex + 1, viewer.slideCount);
          } catch {
            throw new Error("This presentation can't be previewed in-app (legacy .ppt?). Convert it to .pptx.");
          }
        }
        if (!cancelled) setStatus("ready");
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setStatus("error");
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
      try {
        viewerRef.current?.destroy?.();
      } catch { /* ignore */ }
      viewerRef.current = null;
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [api, resourceId, sessionId, fileName, kind, reloadKey]);

  const needsLibContainer = (kind === "docx" || kind === "pptx") && status !== "error";

  return (
    <div className="app-resource-preview">
      {needsLibContainer && <div ref={libRef} className="file-preview-lib app-panel-lib" />}
      {status === "loading" && (
        <div className="file-preview-center">
          <Loader2 size={18} className="spin" />
          <span>Loading preview…</span>
        </div>
      )}
      {status === "error" && (
        <div className="file-preview-center">
          <TriangleAlert size={18} />
          <span>{error}</span>
        </div>
      )}
      {status === "ready" && kind === "design" && (
        <DesignStudioCanvas
          resourceId={resourceId}
          sessionId={sessionId}
          fileName={fileName}
          initialJson={text}
          onReloadKey={reloadKey}
        />
      )}
      {status === "ready" && kind === "markdown" && (
        <div className="md file-preview-md" dangerouslySetInnerHTML={{ __html: safeMarkdown(text) }} />
      )}
      {status === "ready" && kind === "text" && <pre className="file-preview-text">{text}</pre>}
      {status === "ready" && kind === "pdf" && blobUrl && (
        <iframe src={blobUrl} title={fileName} className="file-preview-frame" />
      )}
      {status === "ready" && kind === "image" && blobUrl && (
        <div className="file-preview-center">
          <img src={blobUrl} alt={fileName} className="file-preview-image" />
        </div>
      )}
      {status === "ready" && kind === "xlsx" && (
        <>
          {sheets.length > 1 && (
            <div className="file-preview-tabs">
              {sheets.map((sheet, idx) => (
                <button
                  key={sheet.name}
                  type="button"
                  className={idx === activeSheet ? "active" : ""}
                  onClick={() => setActiveSheet(idx)}
                >
                  {sheet.name}
                </button>
              ))}
            </div>
          )}
          <div
            className="file-preview-sheet"
            dangerouslySetInnerHTML={{ __html: sanitizeHtml(sheets[activeSheet]?.html || "") }}
          />
        </>
      )}
      {status === "ready" && kind === "unsupported" && (
        <div className="file-preview-center">
          <FileText size={18} />
          <span>No in-app preview for this file type.</span>
        </div>
      )}
    </div>
  );
}
