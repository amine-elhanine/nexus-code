/**
 * Pure helpers for sandboxed HTML/CSS/JS interactive visual blocks (` ```visual `,
 * ` ```html-visual `, ` ```interactive `). Builds a self-contained HTML document
 * with a strict Content-Security-Policy, Nexus theme variables, adaptive
 * layout guards, and a token-scoped ResizeObserver/MutationObserver bridge.
 */

export const VISUAL_HTML_KINDS = new Set(["visual", "html-visual", "interactive"]);

export const VISUAL_MIN_HEIGHT = 120;
export const VISUAL_MAX_HEIGHT = 1600;
export const VISUAL_DEFAULT_HEIGHT = 360;

export function isVisualHtmlFence(kind: string): boolean {
  return VISUAL_HTML_KINDS.has(kind.trim().toLowerCase());
}

/** True when a plain ```html block is actually a full standalone interactive app (HTML + script + canvas/SVG/listeners). */
export function isStandaloneInteractiveHtml(source: string): boolean {
  const raw = (source || "").trim();
  return (
    raw.length >= 400 &&
    /(?:<!doctype\s+html|<html[\s>])/i.test(raw) &&
    /<script[\s>]/i.test(raw) &&
    /(?:<canvas\b|<svg\b|requestAnimationFrame|addEventListener)/i.test(raw)
  );
}

export function isCanvasOr3dVisual(source: string): boolean {
  return /<canvas\b|webgl|getContext\s*\(/i.test(source || "");
}

export function clampVisualHeight(raw: unknown, fallback = VISUAL_DEFAULT_HEIGHT): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(VISUAL_MIN_HEIGHT, Math.min(VISUAL_MAX_HEIGHT, Math.round(n)));
}

export function extractVisualTitle(source: string): string {
  const titleMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]?.trim()) {
    return titleMatch[1].replace(/\s+/g, " ").trim().slice(0, 80);
  }
  const commentMatch = source.match(/<!--\s*(?:title\s*:\s*)?([^-\n][^\n]*?)\s*-->/i);
  if (commentMatch?.[1]?.trim()) {
    const cleaned = commentMatch[1].replace(/\s+/g, " ").trim();
    if (cleaned.length > 0 && cleaned.length <= 80) return cleaned;
  }
  const headingMatch = source.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/i);
  if (headingMatch?.[1]) {
    const text = headingMatch[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (text) return text.slice(0, 80);
  }
  return "Interactive visual";
}

export interface BuildVisualSrcDocOptions {
  token: string;
  isLight?: boolean;
  initialState?: unknown;
  fullscreen?: boolean;
}

const STRICT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none';";

function buildThemeStyle(isLight: boolean): string {
  const palette = isLight
    ? {
        scheme: "light",
        bg: "#f8fafc",
        panel: "#ffffff",
        surface: "#f1f5f9",
        text: "#0f172a",
        muted: "#475569",
        border: "#cbd5e1",
        accent: "#059669",
        accentSoft: "rgba(5, 150, 105, 0.12)",
      }
    : {
        scheme: "dark",
        bg: "#0b1017",
        panel: "#111824",
        surface: "#16202e",
        text: "#e2e8f0",
        muted: "#94a3b8",
        border: "#263447",
        accent: "#34d399",
        accentSoft: "rgba(52, 211, 153, 0.14)",
      };

  return `<style id="nexus-visual-theme">
:root {
  color-scheme: ${palette.scheme};
  --nexus-bg: ${palette.bg};
  --nexus-panel: ${palette.panel};
  --nexus-surface: ${palette.surface};
  --nexus-text: ${palette.text};
  --nexus-muted: ${palette.muted};
  --nexus-border: ${palette.border};
  --nexus-accent: ${palette.accent};
  --nexus-accent-soft: ${palette.accentSoft};
  --nexus-font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
  --nexus-font-mono: "DM Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --bg: var(--nexus-bg);
  --panel: var(--nexus-panel);
  --surface: var(--nexus-surface);
  --text: var(--nexus-text);
  --muted: var(--nexus-muted);
  --border: var(--nexus-border);
  --accent: var(--nexus-accent);
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--nexus-bg);
  color: var(--nexus-text);
  font-family: var(--nexus-font-sans);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
:where(body) { padding: 14px; overflow-x: hidden; }
button, input, select { font-family: inherit; }
</style>`;
}

function buildLayoutGuardStyle(fullscreen?: boolean): string {
  if (fullscreen) {
    return `<style id="nexus-visual-layout-guard">
html, body {
  width: 100%;
  min-height: 100%;
}
:where(svg, canvas, img, video) { max-width: 100%; }
</style>`;
  }
  return `<style id="nexus-visual-layout-guard">
html, body {
  height: auto !important;
  min-height: 0 !important;
  max-height: none !important;
  width: 100% !important;
  max-width: 100% !important;
  overflow-x: auto !important;
  overflow-y: visible !important;
}
body {
  justify-content: flex-start !important;
  align-content: flex-start !important;
}
:where(svg, canvas, img, video) { max-width: 100%; }
</style>`;
}

function serializeInitialState(initialState: unknown): string {
  if (initialState === undefined || initialState === null) return "null";
  try {
    const json = JSON.stringify(initialState);
    if (!json || json.length > 16_384) return "null";
    return json.replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
  } catch {
    return "null";
  }
}

function buildBridgeScript(token: string, initialState?: unknown): string {
  const safeToken = JSON.stringify(token);
  const serializedState = serializeInitialState(initialState);
  return `<script id="nexus-visual-bridge">
(function () {
  var TOKEN = ${safeToken};
  var INITIAL_STATE = ${serializedState};
  var lastHeight = 0;
  var rafScheduled = false;

  function measureContentHeight() {
    var doc = document.documentElement;
    var body = document.body;
    if (!doc || !body) return 0;
    var cs = window.getComputedStyle ? window.getComputedStyle(body) : null;
    var padBottom = cs ? (parseFloat(cs.paddingBottom) || 0) : 0;
    var maxBottom = 0;
    var children = body.children;
    for (var i = 0; i < children.length; i++) {
      var el = children[i];
      if (!el || el.tagName === "SCRIPT" || el.tagName === "STYLE") continue;
      var ecs = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (ecs && ecs.display === "none") continue;
      var r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (r && r.bottom > maxBottom) maxBottom = r.bottom;
    }
    var bodyRect = body.getBoundingClientRect ? body.getBoundingClientRect().height : 0;
    var childSpan = maxBottom > 0 ? Math.ceil(maxBottom + padBottom) : 0;
    var offsetH = body.offsetHeight || 0;
    var best = Math.max(childSpan, offsetH);
    if (best <= 0) best = Math.max(body.scrollHeight || 0, bodyRect || 0);
    var firstCanvas = document.querySelector("canvas");
    var canvasRect = firstCanvas && firstCanvas.getBoundingClientRect ? firstCanvas.getBoundingClientRect() : null;
    if (firstCanvas && (!canvasRect || canvasRect.height < 40) && best < 200) best = 420;
    return best > 0 ? best + 4 : 0;
  }

  function measure() {
    rafScheduled = false;
    var h = measureContentHeight();
    if (h > 0 && Math.abs(h - lastHeight) >= 2) {
      lastHeight = h;
      try {
        window.parent.postMessage({ type: "nexus-visual-height", token: TOKEN, height: h }, "*");
      } catch (_) {}
    }
  }

  function scheduleMeasure() {
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(measure);
  }

  try {
    Object.defineProperty(window, "nexusVisual", {
      value: Object.freeze({
        ask: function (prompt) {
          var text = typeof prompt === "string" ? prompt.trim().slice(0, 600) : "";
          if (!text) return;
          try { window.parent.postMessage({ type: "nexus-visual-ask", token: TOKEN, prompt: text }, "*"); } catch (_) {}
        },
        saveState: function (state) {
          try {
            var encoded = JSON.stringify(state);
            if (!encoded || encoded.length > 16384) return;
            window.parent.postMessage({ type: "nexus-visual-state", token: TOKEN, state: JSON.parse(encoded) }, "*");
          } catch (_) {}
        },
        getState: function () {
          if (INITIAL_STATE === null || INITIAL_STATE === undefined) return null;
          try { return JSON.parse(JSON.stringify(INITIAL_STATE)); } catch (_) { return null; }
        },
        resize: function () {
          scheduleMeasure();
        }
      }),
      writable: false,
      configurable: false
    });
  } catch (_) {}

  window.addEventListener("error", function (ev) {
    try {
      window.parent.postMessage({
        type: "nexus-visual-error",
        token: TOKEN,
        message: ev && ev.message ? String(ev.message) : "Script error"
      }, "*");
    } catch (_) {}
  });
  window.addEventListener("unhandledrejection", function (ev) {
    try {
      var reason = ev && ev.reason ? (ev.reason.message || String(ev.reason)) : "Unhandled promise rejection";
      window.parent.postMessage({
        type: "nexus-visual-error",
        token: TOKEN,
        message: reason
      }, "*");
    } catch (_) {}
  });

  if (typeof ResizeObserver !== "undefined") {
    var ro = new ResizeObserver(function () { scheduleMeasure(); });
    if (document.documentElement) ro.observe(document.documentElement);
    if (document.body) ro.observe(document.body);
  }
  if (typeof MutationObserver !== "undefined" && document.body) {
    var mo = new MutationObserver(function () { scheduleMeasure(); });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
  }
  window.addEventListener("resize", scheduleMeasure);
  document.addEventListener("click", scheduleMeasure, true);
  document.addEventListener("input", scheduleMeasure, true);
  document.addEventListener("change", scheduleMeasure, true);
  window.addEventListener("load", function () {
    scheduleMeasure();
    setTimeout(measure, 60);
    setTimeout(measure, 250);
    setTimeout(measure, 700);
  });
  if (document.readyState === "complete" || document.readyState === "interactive") {
    scheduleMeasure();
    setTimeout(measure, 60);
    setTimeout(measure, 250);
  } else {
    document.addEventListener("DOMContentLoaded", function () {
      scheduleMeasure();
      setTimeout(measure, 60);
    });
  }
})();
</script>`;
}

/**
 * Strip any author-supplied CSP meta tags so the parent's strict sandbox CSP
 * cannot be overridden or weakened.
 */
function stripAuthorCsp(html: string): string {
  return html.replace(/<meta[^>]+http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, "");
}

/**
 * Strip HTML comments outside <script>/<style> blocks so crafted `<!-- <head> -->`
 * comments cannot trap injected CSP tags without corrupting JS string literals.
 */
function stripHtmlCommentsOutsideCodeBlocks(html: string): string {
  return html.replace(
    /(<(?:script|style)(?:\s[^>]*)?>[\s\S]*?<\/(?:script|style)>)|<!--[\s\S]*?-->/gi,
    (match, codeBlock) => (codeBlock ? codeBlock : "")
  );
}

export function buildVisualSrcDoc(source: string, opts: BuildVisualSrcDocOptions): string {
  const cspMeta = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${STRICT_CSP}">`;
  const themeStyle = buildThemeStyle(Boolean(opts.isLight));
  const layoutGuardStyle = buildLayoutGuardStyle(opts.fullscreen);
  const bridge = buildBridgeScript(opts.token, opts.initialState);
  const headInject = `${cspMeta}\n${themeStyle}`;

  // Mask <script> and <style> blocks before running tag/comment regexes so JS/CSS
  // strings containing `<head>`, `</head>`, `</body>`, `</html>`, or CSP text are
  // never corrupted or matched as HTML structure.
  const codeBlocks: string[] = [];
  const maskedRaw = (source || "").replace(
    /<(?:script|style)(?:\s[^>]*)?>[\s\S]*?<\/(?:script|style)>/gi,
    (block) => {
      const idx = codeBlocks.push(block) - 1;
      return `__NEXUS_CODE_BLOCK_${idx}__`;
    }
  );
  const restoreCodeBlocks = (html: string) =>
    html.replace(/__NEXUS_CODE_BLOCK_(\d+)__/g, (_match, rawIdx) => {
      const idx = Number(rawIdx);
      return codeBlocks[idx] ?? "";
    });

  const cleaned = stripAuthorCsp(maskedRaw);

  const hasHtmlShell = /<html[\s>]/i.test(cleaned) || /<!doctype\s+html/i.test(cleaned);
  if (!hasHtmlShell) {
    return restoreCodeBlocks(`<!doctype html>
<html>
<head>
${headInject}
${layoutGuardStyle}
</head>
<body>
${cleaned}
${bridge}
</body>
</html>`);
  }

  // Strip HTML comments before injecting CSP so a crafted `<!-- <head> -->`
  // comment cannot trap the CSP <meta> tag while masked script/style blocks stay untouched.
  let doc = stripHtmlCommentsOutsideCodeBlocks(cleaned);
  if (/<head(?:\s[^>]*)?>/i.test(doc)) {
    doc = doc.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}\n${headInject}`);
  } else if (/<html(?:\s[^>]*)?>/i.test(doc)) {
    doc = doc.replace(/<html(?:\s[^>]*)?>/i, (m) => `${m}\n<head>\n${headInject}\n</head>`);
  } else {
    doc = `<head>\n${headInject}\n</head>\n${doc}`;
  }

  // Inject layout guard at the end of <head> (after author <style> blocks) so
  // viewport-height traps like min-height: 100vh / justify-content: center are neutralized.
  if (/<\/head>/i.test(doc)) {
    doc = doc.replace(/<\/head>/i, `${layoutGuardStyle}\n</head>`);
  } else {
    doc = `${layoutGuardStyle}\n${doc}`;
  }

  if (/<\/body>/i.test(doc)) {
    doc = doc.replace(/<\/body>/i, `${bridge}\n</body>`);
  } else if (/<\/html>/i.test(doc)) {
    doc = doc.replace(/<\/html>/i, `${bridge}\n</html>`);
  } else {
    doc = `${doc}\n${bridge}`;
  }
  return restoreCodeBlocks(doc);
}
