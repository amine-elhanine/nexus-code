/**
 * Pure incremental markdown-fence helpers for progressive Intelligent UI
 * streaming. Never imports React or DOM so Node unit tests verify every
 * streaming edge case directly.
 */

export const STREAMING_UI_KINDS = new Set([
  "widget",
  "visual",
  "html-visual",
  "interactive",
  "bar",
  "hbar",
  "line",
  "area",
  "pie",
  "donut",
  "scatter",
  "radar",
  "mermaid",
]);

export interface OpenUiFence {
  kind: string;
  body: string;
}

export interface SplitStreamingFenceResult {
  closedPrefix: string;
  openFence: OpenUiFence | null;
}

const OPEN_FENCE_RE = /^[ ]{0,3}```([\w-]*)\s*$/;
const CLOSE_FENCE_RE = /^[ ]{0,3}```\s*$/;

/**
 * Splits a partially streamed markdown message into its closed prefix and an
 * optional trailing unclosed UI/diagram/widget fence. Regular code fences (ts,
 * python, json, etc.) and already closed blocks stay untouched in `closedPrefix`.
 */
export function splitTrailingUnclosedFence(source: string): SplitStreamingFenceResult {
  if (!source || !source.includes("```")) {
    return { closedPrefix: source || "", openFence: null };
  }

  let offset = 0;
  let inFence = false;
  let fenceStart = -1;
  let fenceKind = "";
  let bodyStart = -1;

  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const lineNoCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const lineEnd = offset + rawLine.length;

    if (!inFence) {
      const m = lineNoCr.match(OPEN_FENCE_RE);
      if (m) {
        inFence = true;
        fenceStart = offset;
        fenceKind = (m[1] || "").trim().toLowerCase();
        bodyStart = i < lines.length - 1 ? lineEnd + 1 : lineEnd;
      }
    } else if (CLOSE_FENCE_RE.test(lineNoCr)) {
      inFence = false;
      fenceStart = -1;
      fenceKind = "";
      bodyStart = -1;
    }

    offset = lineEnd + 1;
  }

  if (inFence && fenceStart >= 0 && STREAMING_UI_KINDS.has(fenceKind)) {
    return {
      closedPrefix: source.slice(0, fenceStart),
      openFence: {
        kind: fenceKind,
        body: bodyStart >= 0 && bodyStart <= source.length ? source.slice(bodyStart) : "",
      },
    };
  }

  return { closedPrefix: source, openFence: null };
}

/**
 * Drops a partially streamed trailing line (one without a terminating `\n`)
 * so line-oriented DSLs like `widget` only evaluate complete lines while tokens arrive.
 */
export function stripIncompleteTrailingLine(body: string): string {
  if (!body) return "";
  if (body.endsWith("\n")) return body;
  const lastNewline = body.lastIndexOf("\n");
  return lastNewline === -1 ? "" : body.slice(0, lastNewline + 1);
}
