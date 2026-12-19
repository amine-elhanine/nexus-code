import React, { useEffect, useMemo, useRef, useState } from "react";
import { Code2, Download, Eye, Maximize2, RotateCcw, Sparkles, Wrench } from "lucide-react";
import {
  VISUAL_DEFAULT_HEIGHT,
  buildVisualSrcDoc,
  clampVisualHeight,
  extractVisualTitle,
  isCanvasOr3dVisual,
} from "../../utils/html-visual.js";
import { useSandboxedVisualUrl } from "../../hooks/useSandboxedVisualUrl.js";
import { clearWidgetState, loadWidgetState, saveWidgetState } from "../../utils/widget-state.js";
import { openVisualFullscreen } from "../common/VisualFullscreen.js";

function readIsLightTheme(): boolean {
  return typeof document !== "undefined" && document.documentElement.classList.contains("theme-light");
}

function makeVisualToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Sandboxed HTML/CSS/JS interactive visual block (` ```visual `,
 * ` ```html-visual `, ` ```interactive `). Renders inside an opaque-origin
 * `sandbox="allow-scripts"` iframe with strict CSP, auto-resizes to content,
 * and supports source inspection, reset, and fullscreen expansion.
 */
export function HtmlVisualBlock({
  source,
  fullscreen = false,
  persistKey,
}: {
  source: string;
  fullscreen?: boolean;
  persistKey?: string;
}) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const token = useMemo(() => makeVisualToken(), []);
  const title = useMemo(() => extractVisualTitle(source), [source]);

  const [isLight, setIsLight] = useState<boolean>(readIsLightTheme);
  const [height, setHeight] = useState<number>(() => (isCanvasOr3dVisual(source) ? 540 : VISUAL_DEFAULT_HEIGHT));
  const [showSource, setShowSource] = useState<boolean>(false);
  const [reloadNonce, setReloadNonce] = useState<number>(0);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [initialState, setInitialState] = useState<unknown>(() => loadWidgetState(persistKey));

  useEffect(() => {
    setInitialState(loadWidgetState(persistKey));
  }, [persistKey]);

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      setIsLight(readIsLightTheme());
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setRuntimeError(null);
  }, [source, reloadNonce]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const data = event.data as {
        type?: string;
        token?: string;
        height?: unknown;
        message?: unknown;
        prompt?: unknown;
        state?: unknown;
      } | null;
      if (!data || data.token !== token) return;
      if (data.type === "nexus-visual-height") {
        setHeight(clampVisualHeight(data.height));
      } else if (data.type === "nexus-visual-error" && typeof data.message === "string") {
        setRuntimeError(data.message);
      } else if (data.type === "nexus-visual-ask" && typeof data.prompt === "string" && data.prompt.trim()) {
        window.dispatchEvent(new CustomEvent("nexus:widget-ask", { detail: data.prompt.trim().slice(0, 600) }));
      } else if (data.type === "nexus-visual-state" && persistKey) {
        try {
          const encoded = JSON.stringify(data.state);
          if (encoded && encoded.length <= 16_384) saveWidgetState(persistKey, data.state);
        } catch {
          // Ignore non-serializable sandbox payloads.
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [token, persistKey]);

  const srcDoc = useMemo(
    () => buildVisualSrcDoc(source, { token, isLight, initialState, fullscreen }),
    [source, token, isLight, initialState, fullscreen]
  );
  const frameSource = useSandboxedVisualUrl(showSource ? undefined : srcDoc);

  const handleDownloadHtml = () => {
    try {
      const hasShell = /<!doctype\s+html|<html[\s>]/i.test(source);
      const htmlContent = hasShell
        ? source
        : `<!doctype html>\n<html>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${title.replace(/[<>&]/g, "")}</title>\n</head>\n<body>\n${source}\n</body>\n</html>`;
      const blob = new Blob([htmlContent], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const slug = (title || "interactive-visual").replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "interactive-visual";
      a.download = `${slug}.html`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      // Best-effort download
    }
  };

  const handleFixRuntimeError = () => {
    if (!runtimeError) return;
    const prompt = `Fix this JavaScript runtime error in the "${title}" interactive visual and re-output the complete fixed \`\`\`visual block:\n\n${runtimeError}`.slice(0, 600);
    window.dispatchEvent(new CustomEvent("nexus:widget-ask", { detail: prompt }));
  };

  return (
    <div
      className={`html-visual-block${fullscreen ? " is-fullscreen" : ""}`}
      role="group"
      aria-label={title}
    >
      <div className="html-visual-head">
        <Sparkles size={13} aria-hidden="true" />
        <span className="html-visual-title" title={title}>{title}</span>
        {runtimeError ? (
          <span className="html-visual-error-pill" title={runtimeError}>
            JS error
          </span>
        ) : (
          <span className="html-visual-badge">INTERACTIVE VISUAL</span>
        )}
        <div className="html-visual-actions">
          <button
            type="button"
            className="html-visual-icon-btn"
            onClick={handleDownloadHtml}
            title="Download standalone HTML"
            aria-label="Download HTML"
          >
            <Download size={12} />
          </button>
          <button
            type="button"
            className="html-visual-icon-btn"
            onClick={() => setShowSource((v) => !v)}
            title={showSource ? "Show visual preview" : "View HTML/CSS/JS source"}
            aria-label={showSource ? "Show visual preview" : "View source"}
          >
            {showSource ? <Eye size={12} /> : <Code2 size={12} />}
          </button>
          <button
            type="button"
            className="html-visual-icon-btn"
            onClick={() => {
              clearWidgetState(persistKey);
              setInitialState(null);
              setReloadNonce((n) => n + 1);
            }}
            title="Reset visual"
            aria-label="Reset visual"
          >
            <RotateCcw size={12} />
          </button>
          {!fullscreen ? (
            <button
              type="button"
              className="html-visual-icon-btn"
              onClick={() => openVisualFullscreen({ kind: "html", source, title })}
              title="Open fullscreen"
              aria-label="Open fullscreen"
            >
              <Maximize2 size={12} />
            </button>
          ) : null}
        </div>
      </div>

      {runtimeError && !showSource ? (
        <div className="html-visual-error-bar" role="alert">
          <span className="html-visual-error-text" title={runtimeError}>
            {runtimeError}
          </span>
          <button
            type="button"
            className="html-visual-fix-btn"
            onClick={handleFixRuntimeError}
            title="Ask Nexus to fix this runtime error"
          >
            <Wrench size={11} />
            <span>Fix error</span>
          </button>
        </div>
      ) : null}

      {showSource ? (
        <pre className="html-visual-source">
          <code>{source}</code>
        </pre>
      ) : (frameSource.src || frameSource.srcDoc) ? (
        <iframe
          ref={frameRef}
          key={`${reloadNonce}-${isLight ? "light" : "dark"}-${frameSource.src || "inline"}`}
          className="html-visual-frame"
          sandbox="allow-scripts"
          src={frameSource.src}
          srcDoc={frameSource.srcDoc}
          title={title}
          style={fullscreen ? undefined : { height }}
        />
      ) : (
        <div className="html-visual-frame" style={fullscreen ? undefined : { height }} />
      )}
    </div>
  );
}
