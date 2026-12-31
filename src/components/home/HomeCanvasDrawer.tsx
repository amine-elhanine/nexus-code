import React, { lazy, Suspense, useEffect, useRef, useState, useCallback } from "react";
import {
  X,
  Download,
  FileText,
  Loader2,
  TriangleAlert,
  Eye,
  Pencil,
  GitCompare,
  Send,
  Maximize2,
  Minimize2,
  ExternalLink,
  Copy,
  Check,
  Save,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  Presentation,
  FileSpreadsheet,
  Image as ImageIcon,
  FileCode,
  Sparkles,
} from "lucide-react";
import { RichMarkdown } from "../common/RichMarkdown.js";
import { sanitizeHtml } from "../../utils/sanitizeHtml.js";
import { fixPptxRenderedSlide } from "../../utils/pptx-preview.js";
import { renderSpreadsheetToSheets } from "../../utils/spreadsheetPreview.js";
import { useSandboxedVisualUrl } from "../../hooks/useSandboxedVisualUrl.js";
import { getStoredThemeId, isThemeLight } from "../../state/theme.js";
import type { ArtifactVersionManifest } from "../../types.js";

const MonacoEditor = lazy(async () => {
  await import("../../utils/monaco-setup.js");
  const m = await import("@monaco-editor/react");
  return { default: m.default };
});
const MonacoDiffEditor = lazy(async () => {
  await import("../../utils/monaco-setup.js");
  const m = await import("@monaco-editor/react");
  return { default: m.DiffEditor };
});

type PreviewKind =
  | "markdown"
  | "pdf"
  | "image"
  | "docx"
  | "xlsx"
  | "pptx"
  | "text"
  | "html"
  | "unsupported";

const TEXT_EXTS = new Set([
  "txt", "tex", "csv", "json", "xml", "yaml", "yml", "toml", "log",
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "py", "go", "rs", "java",
  "c", "cpp", "h", "cs", "rb", "php", "swift", "css", "scss", "sql", "sh", "md",
]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"]);
const TEXT_RENDER_CAP = 2 * 1024 * 1024;

function kindFor(filename: string): PreviewKind {
  const ext = filename.split(".").pop()?.toLowerCase() || "";
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "pdf") return "pdf";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (ext === "docx") return "docx";
  if (["xlsx", "xls", "csv"].includes(ext)) return "xlsx";
  if (["pptx", "ppsx"].includes(ext)) return "pptx";
  if (TEXT_EXTS.has(ext) || ext === "tex") return "text";
  return "unsupported";
}

function monacoLanguageFor(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() || "";
  switch (ext) {
    case "ts": case "tsx": return "typescript";
    case "js": case "jsx": case "mjs": case "cjs": return "javascript";
    case "json": return "json";
    case "py": return "python";
    case "html": case "htm": return "html";
    case "css": case "scss": return "css";
    case "md": case "markdown": return "markdown";
    case "sql": return "sql";
    case "yml": case "yaml": return "yaml";
    default: return "plaintext";
  }
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getArtifactFormat(filename: string) {
  const ext = (filename || "").split(".").pop()?.toLowerCase() || "";
  if (ext === "pdf") {
    return { label: "PDF", badgeClass: "badge-pdf", icon: <FileText size={15} style={{ color: "#ef4444" }} />, color: "#ef4444", bg: "rgba(239, 68, 68, 0.15)" };
  }
  if (["pptx", "ppsx", "key"].includes(ext)) {
    return { label: "SLIDES", badgeClass: "badge-slides", icon: <Presentation size={15} style={{ color: "#f59e0b" }} />, color: "#f59e0b", bg: "rgba(245, 158, 11, 0.15)" };
  }
  if (["xlsx", "xls", "csv"].includes(ext)) {
    return { label: "SHEET", badgeClass: "badge-sheet", icon: <FileSpreadsheet size={15} style={{ color: "#10b981" }} />, color: "#10b981", bg: "rgba(16, 185, 129, 0.15)" };
  }
  if (["docx", "doc"].includes(ext)) {
    return { label: "DOCX", badgeClass: "badge-docx", icon: <FileText size={15} style={{ color: "#3b82f6" }} />, color: "#3b82f6", bg: "rgba(59, 130, 246, 0.15)" };
  }
  if (["png", "jpg", "jpeg", "svg", "webp", "gif"].includes(ext)) {
    return { label: "IMAGE", badgeClass: "badge-image", icon: <ImageIcon size={15} style={{ color: "#ec4899" }} />, color: "#ec4899", bg: "rgba(236, 72, 153, 0.15)" };
  }
  return { label: ext ? ext.toUpperCase() : "DOC", badgeClass: "badge-doc", icon: <FileCode size={15} style={{ color: "#8b5cf6" }} />, color: "#8b5cf6", bg: "rgba(139, 92, 246, 0.15)" };
}

function getSmartRefinePills(kind: PreviewKind, filename: string) {
  if (kind === "pptx") {
    return [
      { label: "+2 Slides", prompt: `Please add 2 more substantive, well-structured slides to "${filename}".` },
      { label: "Make concise", prompt: `Please edit "${filename}" to make the bullet points tighter, punchier, and more concise.` },
      { label: "Add visual notes", prompt: `Please add illustrative bullet callouts, takeaways, and visual descriptions to "${filename}".` },
      { label: "Convert to PDF", prompt: `Please generate a matching PDF report from the contents of "${filename}".` },
    ];
  }
  if (kind === "xlsx") {
    return [
      { label: "+Summary row", prompt: `Please add a summary and totals row with formulas to "${filename}".` },
      { label: "Format numbers", prompt: `Please format numbers with clean decimals, percentages, and currencies in "${filename}".` },
      { label: "Add comparison", prompt: `Please add structured benchmark and comparison columns to "${filename}".` },
      { label: "Sort metrics", prompt: `Please sort and highlight the key metrics in "${filename}".` },
    ];
  }
  if (kind === "docx" || kind === "pdf" || kind === "markdown" || kind === "text") {
    return [
      { label: "+Executive summary", prompt: `Please add or strengthen a high-level executive summary at the start of "${filename}".` },
      { label: "Add comparison table", prompt: `Please add a structured Markdown comparison table to "${filename}".` },
      { label: "Expand takeaways", prompt: `Please expand the key takeaways and actionable conclusions in "${filename}".` },
      { label: "Make concise", prompt: `Please polish "${filename}" for readability and make it more concise.` },
    ];
  }
  return [
    { label: "Add detail", prompt: `Please add more depth, detail, and evidence to "${filename}".` },
    { label: "Make concise", prompt: `Please make "${filename}" tighter and more concise.` },
    { label: "Format as table", prompt: `Please reorganize the key data in "${filename}" into a clean table.` },
    { label: "Fix issues", prompt: `Please review and fix any errors or formatting issues in "${filename}".` },
  ];
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function HomeCanvasDrawer({
  filePath,
  sessionId,
  onClose,
  onDownload,
  onRefine,
  width,
  isExpanded = false,
  onToggleExpand,
  onResizeStart,
  refreshToken,
  scope = "home",
}: {
  filePath: string;
  sessionId?: string;
  onClose: () => void;
  onDownload?: (path: string) => void;
  onRefine?: (instruction: string) => void;
  width?: number | string;
  isExpanded?: boolean;
  onToggleExpand?: () => void;
  onResizeStart?: (e: React.PointerEvent) => void;
  refreshToken?: string;
  scope?: "home" | "code";
}) {
  const api = window.nexus;
  const fileName = filePath.split("/").pop() || filePath;
  const kind = kindFor(fileName);
  const formatInfo = getArtifactFormat(fileName);
  const isTextLike = kind === "markdown" || kind === "html" || kind === "text";
  const needsLibContainer = kind === "docx" || kind === "pptx";

  const [tab, setTab] = useState<"preview" | "edit" | "diff">("preview");
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [fileSize, setFileSize] = useState<number>(0);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [savedText, setSavedText] = useState("");
  const [draftText, setDraftText] = useState("");
  const [saving, setSaving] = useState(false);
  const [sheets, setSheets] = useState<Array<{ name: string; html: string }>>([]);
  const [activeSheet, setActiveSheet] = useState(0);
  const [refineInput, setRefineInput] = useState("");
  const [copied, setCopied] = useState(false);
  const [isLight, setIsLight] = useState(() => isThemeLight(getStoredThemeId()));
  const htmlPreviewSource =
    status === "ready" && tab === "preview" && kind === "html" && draftText
      ? draftText
      : undefined;
  const htmlFrameSource = useSandboxedVisualUrl(
    htmlPreviewSource,
    kind === "html" ? { scope, filePath } : undefined
  );

  // Version history + side-by-side Diff state
  const [versionManifest, setVersionManifest] = useState<ArtifactVersionManifest | null>(null);
  const [compareVersion, setCompareVersion] = useState<number | null>(null);
  const [compareText, setCompareText] = useState<string>("");
  const [restoringVersion, setRestoringVersion] = useState(false);

  // Selection floating prompt state (Preview + Edit)
  const [selectedSnippet, setSelectedSnippet] = useState<{ text: string; linesLabel?: string } | null>(null);
  const [selectionPrompt, setSelectionPrompt] = useState("");

  const libRef = useRef<HTMLDivElement>(null);
  const previewWrapRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<{ destroy?: () => void } | null>(null);
  const urlsRef = useRef<string[]>([]);
  const loadGenRef = useRef(0);
  const draftTextRef = useRef(draftText);
  draftTextRef.current = draftText;
  const savedTextRef = useRef(savedText);
  savedTextRef.current = savedText;
  const saveRef = useRef<() => Promise<void>>(async () => {});

  const isDirty = isTextLike && draftText !== savedText;

  useEffect(() => {
    const onThemeChange = (event: Event) => {
      const detail = (event as CustomEvent<{ isLight?: boolean }>).detail;
      setIsLight(typeof detail?.isLight === "boolean" ? detail.isLight : isThemeLight(getStoredThemeId()));
    };
    window.addEventListener("nexus-theme-change", onThemeChange);
    return () => window.removeEventListener("nexus-theme-change", onThemeChange);
  }, []);

  const refreshVersions = useCallback(async (ensureBaseline = false) => {
    try {
      if (ensureBaseline && typeof api?.snapshotArtifactVersion === "function") {
        await api.snapshotArtifactVersion(filePath, scope).catch(() => null);
      }
      if (typeof api?.getArtifactVersions === "function") {
        const manifest = await api.getArtifactVersions(filePath, scope);
        setVersionManifest(manifest || null);
        if (manifest?.versions?.length) {
          const prevIdx = Math.max(0, manifest.versions.length - 2);
          setCompareVersion((curr) => (curr && manifest.versions.some((v) => v.version === curr) ? curr : manifest.versions[prevIdx].version));
        }
      }
    } catch { /* version history is best-effort */ }
  }, [api, filePath, scope]);

  useEffect(() => {
    // Reset per-file viewer state when switching files so edits/tabs/blobs never leak across files.
    loadGenRef.current += 1;
    setTab("preview");
    setError("");
    setSavedText("");
    setDraftText("");
    savedTextRef.current = "";
    draftTextRef.current = "";
    setBlobUrl(null);
    setSheets([]);
    setActiveSheet(0);
    setVersionManifest(null);
    setCompareVersion(null);
    setCompareText("");
    setSelectedSnippet(null);
    setSelectionPrompt("");
  }, [filePath, scope]);

  const loadFileContent = useCallback(async () => {
    const gen = ++loadGenRef.current;
    const isStale = () => gen !== loadGenRef.current;
    const trackUrl = (url: string) => {
      urlsRef.current.push(url);
      return url;
    };
    try {
      setStatus("loading");
      let file: { name: string; path: string; size: number; base64: string } | null = null;
      let directTextContent: string | null = null;
      if (scope === "code") {
        if (typeof api?.readWorkspaceFileBase64 !== "function") {
          throw new Error(`Could not load workspace file: ${filePath}`);
        }
        try {
          file = await api.readWorkspaceFileBase64(filePath);
        } catch (workspaceErr) {
          if (sessionId && !filePath.includes("/") && !filePath.includes("\\") && typeof api?.getArtifact === "function") {
            const art = await api.getArtifact(sessionId, fileName).catch(() => null);
            if (art && typeof art.content === "string") {
              const size = new TextEncoder().encode(art.content).byteLength;
              if (isTextLike) {
                directTextContent = art.content;
                setFileSize(size);
              } else {
                const bytes = new TextEncoder().encode(art.content);
                let binary = "";
                for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
                file = { name: art.filename || fileName, path: filePath, size, base64: btoa(binary) };
              }
            } else {
              throw workspaceErr;
            }
          } else {
            throw workspaceErr;
          }
        }
      } else {
        try {
          file = await api.readHomeFile(filePath);
        } catch {
          if (typeof api?.readWorkspaceFileBase64 === "function") {
            file = await api.readWorkspaceFileBase64(filePath);
          } else {
            throw new Error(`Could not load ${filePath}`);
          }
        }
      }
      if (isStale()) return;

      if (directTextContent !== null) {
        if (new TextEncoder().encode(directTextContent).byteLength > TEXT_RENDER_CAP) {
          throw new Error("File is too large to display. Download it instead.");
        }
        setSavedText(directTextContent);
        if (draftTextRef.current === savedTextRef.current || !draftTextRef.current) {
          setDraftText(directTextContent);
        }
      } else if (file) {
        setFileSize(file.size || 0);
        const bytes = base64ToBytes(file.base64);

        if (kind === "markdown" || kind === "text" || kind === "html") {
          if (file.size > TEXT_RENDER_CAP) {
            throw new Error("File is too large to display. Download it instead.");
          }
          const decoded = new TextDecoder().decode(bytes);
          setSavedText(decoded);
          if (draftTextRef.current === savedTextRef.current || !draftTextRef.current) {
            setDraftText(decoded);
          }
        } else if (kind === "pdf") {
          const blob = new Blob([bytes.buffer as ArrayBuffer], { type: "application/pdf" });
          setBlobUrl(trackUrl(URL.createObjectURL(blob)));
        } else if (kind === "image") {
          const blob = new Blob([bytes.buffer as ArrayBuffer], {
            type: fileName.toLowerCase().endsWith(".svg") ? "image/svg+xml" : undefined,
          });
          setBlobUrl(trackUrl(URL.createObjectURL(blob)));
        } else if (kind === "docx") {
          const { renderAsync } = await import("docx-preview");
          if (isStale() || !libRef.current) return;
          libRef.current.innerHTML = "";
          await renderAsync(bytes.buffer as ArrayBuffer, libRef.current);
        } else if (kind === "xlsx") {
          const rendered = await renderSpreadsheetToSheets(bytes, fileName);
          if (isStale()) return;
          setSheets(rendered);
          setActiveSheet(0);
        } else if (kind === "pptx") {
          const { PptxViewer, RECOMMENDED_ZIP_LIMITS } = await import("@aiden0z/pptx-renderer");
          if (isStale() || !libRef.current) return;
          libRef.current.innerHTML = "";
          const viewer = await PptxViewer.open(bytes.buffer as ArrayBuffer, libRef.current, {
            zipLimits: RECOMMENDED_ZIP_LIMITS,
            listOptions: { windowed: true },
            onSlideRendered: (_idx, slideEl) => fixPptxRenderedSlide(slideEl),
          });
          viewerRef.current = viewer as { destroy?: () => void };
        }
      }
      if (!isStale()) {
        setStatus("ready");
        void refreshVersions(true);
      }
    } catch (err) {
      if (!isStale()) {
        setError(err instanceof Error ? err.message : String(err));
        setStatus("error");
      }
    }
  }, [api, filePath, fileName, kind, isTextLike, scope, sessionId, refreshVersions]);

  useEffect(() => {
    void loadFileContent();
    return () => {
      loadGenRef.current += 1;
      try {
        viewerRef.current?.destroy?.();
      } catch { /* ignore teardown errors */ }
      viewerRef.current = null;
      for (const url of urlsRef.current) URL.revokeObjectURL(url);
      urlsRef.current = [];
    };
  }, [loadFileContent, refreshToken]);

  useEffect(() => {
    if (!isTextLike || compareVersion == null || typeof api?.readArtifactVersion !== "function") return;
    let active = true;
    void api.readArtifactVersion(filePath, compareVersion, scope).then((snap) => {
      if (!active) return;
      if (snap?.text !== undefined) {
        setCompareText(snap.text);
      } else if (snap?.base64) {
        try {
          setCompareText(new TextDecoder().decode(base64ToBytes(snap.base64)));
        } catch {
          setCompareText("");
        }
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [api, filePath, compareVersion, scope, isTextLike]);

  const handleSaveCoEdit = useCallback(async () => {
    if (!isTextLike || saving) return;
    const content = draftTextRef.current;
    if (content === savedTextRef.current) return;
    setSaving(true);
    try {
      if (scope === "code" && typeof api?.writeFile === "function") {
        await api.writeFile(filePath, content);
        await api.snapshotArtifactVersion?.(filePath, "code").catch(() => null);
      } else if (typeof api?.writeHomeFile === "function") {
        await api.writeHomeFile(filePath, content, sessionId);
      }
      setSavedText(content);
      setFileSize(new TextEncoder().encode(content).byteLength);
      await refreshVersions(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [api, filePath, isTextLike, refreshVersions, saving, scope, sessionId]);

  saveRef.current = handleSaveCoEdit;

  const handleRestoreVersion = async (versionNum: number) => {
    if (typeof api?.restoreArtifactVersion !== "function" || restoringVersion) return;
    setRestoringVersion(true);
    try {
      const ok = await api.restoreArtifactVersion(filePath, versionNum, scope);
      if (ok) {
        setDraftText("");
        setSavedText("");
        await loadFileContent();
      }
    } finally {
      setRestoringVersion(false);
    }
  };

  const handleSendRefine = (promptOverride?: string) => {
    const q = (promptOverride || refineInput).trim();
    if (!q) return;
    onRefine?.(`Please edit and update the file "${fileName}":\n${q}`);
    setRefineInput("");
  };

  const handleSendSelectionRefine = (instruction: string) => {
    if (!selectedSnippet?.text) return;
    const cleanInst = instruction.trim();
    if (!cleanInst) return;
    const snippet = selectedSnippet.text.slice(0, 4000);
    onRefine?.(
      `Please update ONLY the following selected passage in "${fileName}"${selectedSnippet.linesLabel ? ` (${selectedSnippet.linesLabel})` : ""} while keeping the rest of the file intact:\n\`\`\`\n${snippet}\n\`\`\`\nInstruction: ${cleanInst}`
    );
    setSelectionPrompt("");
    setSelectedSnippet(null);
  };

  const handlePreviewSelection = () => {
    const sel = window.getSelection();
    const txt = sel?.toString().trim() || "";
    if (txt.length >= 3 && previewWrapRef.current && sel?.anchorNode && previewWrapRef.current.contains(sel.anchorNode)) {
      setSelectedSnippet({ text: txt, linesLabel: "selected passage" });
    } else if (!txt) {
      setSelectedSnippet(null);
    }
  };

  const handleDownload = () => {
    if (onDownload) {
      onDownload(filePath);
      return;
    }
    if (scope === "code" && typeof api?.downloadWorkspaceFile === "function") {
      api.downloadWorkspaceFile(filePath).catch(() => {});
    } else if (typeof api?.downloadHomeFile === "function") {
      api.downloadHomeFile(filePath).catch(() => {});
    }
  };

  const handleOpenExternal = async () => {
    try {
      const typed = api as unknown as {
        openHomeFile?: (p: string) => Promise<boolean>;
        openWorkspaceFile?: (p: string) => Promise<boolean>;
        openWorkspaceFileExternal?: (p: string) => Promise<boolean>;
        openHomeFolder?: () => Promise<void>;
      };
      if (scope === "code") {
        if (typeof typed?.openWorkspaceFile === "function") {
          await typed.openWorkspaceFile(filePath);
        } else if (typeof typed?.openWorkspaceFileExternal === "function") {
          await typed.openWorkspaceFileExternal(filePath);
        } else {
          handleDownload();
        }
      } else if (typeof typed?.openHomeFile === "function") {
        await typed.openHomeFile(filePath);
      } else if (typeof typed?.openHomeFolder === "function") {
        await typed.openHomeFolder();
      }
    } catch {
      handleDownload();
    }
  };

  const handleCopyText = async () => {
    if (!draftText) return;
    try {
      await navigator.clipboard.writeText(draftText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch { /* best effort */ }
  };

  const versions = versionManifest?.versions || [];
  const hasDiffOption = isTextLike && (versions.length >= 2 || isDirty);
  const compareIdx = compareVersion != null ? Math.max(0, versions.findIndex((v) => v.version === compareVersion)) : 0;
  const refinePills = getSmartRefinePills(kind, fileName);

  return (
    <aside
      className="home-canvas-drawer"
      style={{
        width: width ?? "100%",
        display: "flex",
        flexDirection: "column",
        height: "100%",
        background: "var(--bg-surface, #0b1118)",
        position: "relative",
        zIndex: 10,
        overflow: "hidden",
      }}
    >
      {onResizeStart && (
        <div
          className="context-resize"
          onPointerDown={onResizeStart}
          title="Drag to resize Canvas"
          style={{ position: "absolute", left: -4, top: 0, bottom: 0, width: 8, cursor: "col-resize", zIndex: 12 }}
        />
      )}

      {/* Canvas Clean Header */}
      <div className="canvas-header-bar">
        <div className="canvas-header-left">
          <div className="canvas-format-icon" style={{ backgroundColor: formatInfo.bg }}>
            {formatInfo.icon}
          </div>
          <div className="canvas-title-wrap">
            <span className="canvas-file-name" title={filePath}>
              {fileName}{isDirty ? " ●" : ""}
            </span>
            <div className="canvas-meta-row">
              <span className={`canvas-format-pill ${formatInfo.badgeClass}`}>{formatInfo.label}</span>
              {fileSize > 0 && <span className="canvas-file-size">{formatBytes(fileSize)}</span>}
              {versionManifest && versionManifest.currentVersion > 0 && (
                <span className="canvas-version-badge" title={`${versions.length} saved snapshot(s)`}>
                  v{versionManifest.currentVersion}
                </span>
              )}
              {kind === "xlsx" && sheets.length > 0 && (
                <span className="canvas-meta-extra">{sheets.length} sheet{sheets.length > 1 ? "s" : ""}</span>
              )}
            </div>
          </div>
        </div>

        <div className="canvas-header-actions">
          {isTextLike && (
            <div className="canvas-segmented-tabs">
              <button
                type="button"
                className={`canvas-seg-btn ${tab === "preview" ? "active" : ""}`}
                onClick={() => setTab("preview")}
                title="Formatted preview with selection refine"
              >
                <Eye size={11} />
                <span>Preview</span>
              </button>
              <button
                type="button"
                className={`canvas-seg-btn ${tab === "edit" ? "active" : ""}`}
                onClick={() => setTab("edit")}
                title="Co-edit source directly in Monaco"
              >
                <Pencil size={11} />
                <span>Edit</span>
              </button>
              {hasDiffOption && (
                <button
                  type="button"
                  className={`canvas-seg-btn ${tab === "diff" ? "active" : ""}`}
                  onClick={() => setTab("diff")}
                  title="Visual side-by-side Version Diff"
                >
                  <GitCompare size={11} />
                  <span>Diff</span>
                </button>
              )}
            </div>
          )}

          {isTextLike && isDirty && (
            <button
              type="button"
              className="canvas-action-btn highlight-download"
              onClick={() => void handleSaveCoEdit()}
              disabled={saving}
              title="Save Canvas edits (Ctrl+S)"
            >
              {saving ? <Loader2 size={12} className="spin" /> : <Save size={12} />}
            </button>
          )}

          {isTextLike && draftText && (
            <button type="button" className="canvas-action-btn" onClick={() => void handleCopyText()} title="Copy content to clipboard">
              {copied ? <Check size={12} style={{ color: "#34d399" }} /> : <Copy size={12} />}
            </button>
          )}

          <button type="button" className="canvas-action-btn" onClick={() => void handleOpenExternal()} title="Open in default desktop app">
            <ExternalLink size={13} />
          </button>

          <button type="button" className="canvas-action-btn highlight-download" onClick={handleDownload} title="Download file">
            <Download size={13} />
          </button>

          {onToggleExpand && (
            <button type="button" className="canvas-action-btn" onClick={onToggleExpand} title={isExpanded ? "Collapse width" : "Expand width"}>
              {isExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
          )}

          <button type="button" className="canvas-action-btn canvas-close-btn" onClick={onClose} title="Close Canvas">
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Binary file Version Restore bar when multiple snapshots exist */}
      {!isTextLike && versions.length > 1 && (
        <div className="canvas-version-bar">
          <span>History ({versions.length} versions)</span>
          <div className="canvas-version-controls">
            <button
              type="button"
              className="canvas-ver-btn"
              disabled={compareIdx <= 0}
              onClick={() => setCompareVersion(versions[Math.max(0, compareIdx - 1)].version)}
            >
              <ChevronLeft size={12} />
            </button>
            <input
              type="range"
              min={0}
              max={versions.length - 1}
              value={compareIdx}
              onChange={(e) => setCompareVersion(versions[Number(e.target.value)]?.version ?? null)}
              className="canvas-version-slider"
            />
            <button
              type="button"
              className="canvas-ver-btn"
              disabled={compareIdx >= versions.length - 1}
              onClick={() => setCompareVersion(versions[Math.min(versions.length - 1, compareIdx + 1)].version)}
            >
              <ChevronRight size={12} />
            </button>
            {compareVersion != null && compareVersion !== versionManifest?.currentVersion && (
              <button
                type="button"
                className="canvas-ver-restore-btn"
                disabled={restoringVersion}
                onClick={() => void handleRestoreVersion(compareVersion)}
              >
                <RotateCcw size={11} /> Restore v{compareVersion}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Spreadsheet Multiple Sheets Switcher */}
      {kind === "xlsx" && sheets.length > 1 && (
        <div className="file-preview-tabs">
          {sheets.map((sheet, idx) => (
            <button key={sheet.name} type="button" className={idx === activeSheet ? "active" : ""} onClick={() => setActiveSheet(idx)}>
              <FileSpreadsheet size={11} style={{ marginRight: 4 }} />
              {sheet.name}
            </button>
          ))}
        </div>
      )}

      {/* Canvas Main Body */}
      <div className="canvas-body-container" style={{ position: "relative" }}>
        {needsLibContainer && status !== "error" && <div ref={libRef} className="file-preview-lib" />}
        {status === "loading" && (
          <div className="canvas-state-center">
            <Loader2 size={18} className="spin" style={{ color: "#38bdf8" }} />
            <span>Loading {fileName}…</span>
          </div>
        )}
        {status === "error" && (
          <div className="canvas-state-center error">
            <TriangleAlert size={22} />
            <span className="error-title">Failed to load artifact</span>
            <span className="error-desc">{error}</span>
            <button type="button" className="canvas-retry-btn" onClick={() => void loadFileContent()}>Retry</button>
          </div>
        )}

        {/* Inline Floating Selection Prompt (Preview & Edit) */}
        {onRefine && status === "ready" && selectedSnippet && (tab === "preview" || tab === "edit") && (
          <div className="canvas-selection-popover">
            <div className="canvas-selection-head">
              <Sparkles size={12} />
              <span>Edit {selectedSnippet.linesLabel || "selection"}</span>
              <button type="button" className="canvas-sel-close" onClick={() => setSelectedSnippet(null)} title="Dismiss selection prompt">
                <X size={11} />
              </button>
            </div>
            <div className="canvas-selection-quick">
              {["Shorten", "Polish tone", "Expand detail", "Add citations"].map((act) => (
                <button key={act} type="button" onClick={() => handleSendSelectionRefine(act)}>
                  {act}
                </button>
              ))}
            </div>
            <div className="canvas-selection-input-row">
              <input
                type="text"
                value={selectionPrompt}
                onChange={(e) => setSelectionPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && selectionPrompt.trim()) {
                    e.preventDefault();
                    handleSendSelectionRefine(selectionPrompt);
                  }
                }}
                placeholder="Ask Nexus to edit this selection…"
              />
              <button type="button" disabled={!selectionPrompt.trim()} onClick={() => handleSendSelectionRefine(selectionPrompt)}>
                <Send size={11} />
              </button>
            </div>
          </div>
        )}

        {status === "ready" && tab === "edit" && isTextLike && (
          <div className="canvas-monaco-wrap" style={{ width: "100%", height: "100%", minHeight: 300 }}>
            <Suspense fallback={<div className="canvas-state-center"><Loader2 size={16} className="spin" /> Loading editor…</div>}>
              <MonacoEditor
                height="100%"
                path={`canvas:${filePath}`}
                language={monacoLanguageFor(fileName)}
                value={draftText}
                theme={isLight ? "vs" : "vs-dark"}
                onChange={(val) => setDraftText(val ?? "")}
                onMount={(editor, monaco) => {
                  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
                    void saveRef.current();
                  });
                  editor.onDidChangeCursorSelection(() => {
                    const sel = editor.getSelection();
                    const model = editor.getModel();
                    if (!sel || !model || sel.isEmpty()) {
                      setSelectedSnippet(null);
                      return;
                    }
                    const selected = model.getValueInRange(sel);
                    if (selected.trim().length >= 3) {
                      const linesLabel = sel.startLineNumber === sel.endLineNumber
                        ? `line ${sel.startLineNumber}`
                        : `lines ${sel.startLineNumber}-${sel.endLineNumber}`;
                      setSelectedSnippet({ text: selected, linesLabel });
                    } else {
                      setSelectedSnippet(null);
                    }
                  });
                }}
                options={{
                  fontSize: 13,
                  lineHeight: 21,
                  wordWrap: "on",
                  minimap: { enabled: false },
                  scrollBeyondLastLine: false,
                  automaticLayout: true,
                  padding: { top: 12, bottom: 12 },
                }}
              />
            </Suspense>
          </div>
        )}

        {status === "ready" && tab === "diff" && isTextLike && (
          <div className="canvas-diff-wrap" style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%" }}>
            {versions.length > 0 && (
              <div className="canvas-version-bar">
                <span>
                  Comparing <strong>v{compareVersion ?? versions[0].version}</strong> → <strong>{isDirty ? "Unsaved edits" : `v${versionManifest?.currentVersion ?? versions[versions.length - 1].version}`}</strong>
                </span>
                <div className="canvas-version-controls">
                  {versions.length > 1 && (
                    <>
                      <button
                        type="button"
                        className="canvas-ver-btn"
                        disabled={compareIdx <= 0}
                        onClick={() => setCompareVersion(versions[Math.max(0, compareIdx - 1)].version)}
                      >
                        <ChevronLeft size={12} />
                      </button>
                      <input
                        type="range"
                        min={0}
                        max={versions.length - 1}
                        value={compareIdx}
                        onChange={(e) => setCompareVersion(versions[Number(e.target.value)]?.version ?? null)}
                        className="canvas-version-slider"
                      />
                      <button
                        type="button"
                        className="canvas-ver-btn"
                        disabled={compareIdx >= versions.length - 1}
                        onClick={() => setCompareVersion(versions[Math.min(versions.length - 1, compareIdx + 1)].version)}
                      >
                        <ChevronRight size={12} />
                      </button>
                    </>
                  )}
                  {compareVersion != null && compareVersion !== versionManifest?.currentVersion && (
                    <button
                      type="button"
                      className="canvas-ver-restore-btn"
                      disabled={restoringVersion}
                      onClick={() => void handleRestoreVersion(compareVersion)}
                    >
                      <RotateCcw size={11} /> Restore v{compareVersion}
                    </button>
                  )}
                </div>
              </div>
            )}
            <div style={{ flex: 1, minHeight: 280 }}>
              <Suspense fallback={<div className="canvas-state-center"><Loader2 size={16} className="spin" /> Loading diff…</div>}>
                <MonacoDiffEditor
                  height="100%"
                  original={compareText}
                  modified={draftText}
                  language={monacoLanguageFor(fileName)}
                  theme={isLight ? "vs" : "vs-dark"}
                  options={{
                    readOnly: true,
                    renderSideBySide: true,
                    wordWrap: "on",
                    automaticLayout: true,
                    scrollBeyondLastLine: false,
                  }}
                />
              </Suspense>
            </div>
          </div>
        )}

        {status === "ready" && tab === "preview" && (
          <div
            ref={previewWrapRef}
            onMouseUp={handlePreviewSelection}
            onKeyUp={handlePreviewSelection}
            style={
              kind === "html"
                ? { display: "flex", flexDirection: "column", width: "100%", height: "100%", minHeight: 0 }
                : { width: "100%", height: "100%" }
            }
          >
            {kind === "markdown" && <RichMarkdown source={draftText} className="md file-preview-md" />}
            {kind === "html" && (htmlFrameSource.src || htmlFrameSource.srcDoc) && (
              <iframe
                src={htmlFrameSource.src}
                srcDoc={htmlFrameSource.srcDoc}
                title={fileName}
                sandbox="allow-scripts"
                className="canvas-preview-frame"
              />
            )}
            {kind === "text" && <pre className="canvas-text-pre">{draftText}</pre>}
            {kind === "pdf" && blobUrl && <iframe src={blobUrl} title={fileName} className="canvas-preview-frame pdf" />}
            {kind === "image" && blobUrl && (
              <div className="canvas-image-wrap">
                <img src={blobUrl} alt={fileName} className="canvas-preview-img" />
              </div>
            )}
            {kind === "xlsx" && sheets[activeSheet] && (
              <div className="file-preview-sheet" dangerouslySetInnerHTML={{ __html: sanitizeHtml(sheets[activeSheet].html) }} />
            )}
            {kind === "unsupported" && (
              <div className="canvas-state-center">
                <FileText size={32} style={{ color: "var(--faint, #6b788a)" }} />
                <span>This file type is best viewed in its native application.</span>
                <button type="button" className="canvas-download-cta" onClick={() => void handleOpenExternal()}>
                  <ExternalLink size={13} /> Open with default app
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Docked "Ask Nexus to Refine" Bar */}
      {onRefine && (
      <div className="canvas-refine-bar">
        <div className="canvas-refine-chips">
          {refinePills.map((pill) => (
            <button
              key={pill.label}
              type="button"
              className="canvas-refine-chip"
              onClick={() => handleSendRefine(pill.prompt)}
              title={pill.prompt}
            >
              <span>{pill.label}</span>
            </button>
          ))}
        </div>
        <div className="canvas-refine-input-row">
          <input
            type="text"
            className="canvas-refine-input"
            value={refineInput}
            onChange={(e) => setRefineInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSendRefine();
              }
            }}
            placeholder="Ask Nexus to edit or refine this file…"
          />
          <button
            type="button"
            className="canvas-refine-submit"
            onClick={() => handleSendRefine()}
            disabled={!refineInput.trim()}
            title="Send edit request to agent"
          >
            <Send size={12} />
          </button>
        </div>
      </div>
      )}
    </aside>
  );
}
