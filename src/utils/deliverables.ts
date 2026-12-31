export type DeliverableChipItem = {
  filename: string;
  name: string;
  extension: string;
  meta?: string;
  path?: string;
};

/**
 * Rejects prose fragments, bare extensions (e.g. `.docx`), trailing-space stems
 * (e.g. `"as a .docx"`), sentence punctuation, and implausibly long sentences
 * so conversational mentions of file formats are never promoted to deliverable cards.
 */
export function isPlausibleDeliverableFilename(filename: string): boolean {
  if (!filename || filename.length > 140) return false;
  if (/[\r\n<>:"|?*!;,?]/.test(filename)) return false;
  const dotIdx = filename.lastIndexOf(".");
  if (dotIdx <= 0) return false;
  const stem = filename.slice(0, dotIdx);
  if (/^[.\s]/.test(stem) || /\s$/.test(stem)) return false;
  if (stem.split(/\s+/).length > 8) return false;
  return true;
}

function isSafeRelativePath(candidate: string): boolean {
  if (!candidate || candidate.startsWith("/")) return false;
  if (/^[a-zA-Z]:\//.test(candidate)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) return false;
  const segments = candidate.split("/");
  return !segments.some((seg) => seg === "..");
}

export function extractDeliverablesFromText(text: string): DeliverableChipItem[] {
  if (!text) return [];
  const results: DeliverableChipItem[] = [];
  const seen = new Set<string>();
  const extGroup = "(?:pptx|ppsx|xlsx|xls|pdf|docx|doc|png|jpg|jpeg|svg|webp|gif|csv|txt|md|html|tex)";
  const extEndRe = new RegExp("\\." + extGroup + "$", "i");

  const pushCandidate = (rawPath: string, meta?: string) => {
    const normalized = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalized) return;
    const filename = (normalized.split("/").pop() || normalized).trim();
    if (!isPlausibleDeliverableFilename(filename)) return;
    const key = filename.toLowerCase();
    const relPath = normalized.includes("/") && isSafeRelativePath(normalized) ? normalized : undefined;
    if (seen.has(key)) {
      if (relPath) {
        const existing = results.find((item) => item.filename.toLowerCase() === key);
        if (existing && !existing.path) existing.path = relPath;
      }
      return;
    }
    seen.add(key);
    const ext = filename.split(".").pop()?.toLowerCase() || "";
    results.push({
      filename,
      name: filename.replace(/\.[^.]+$/, ""),
      extension: ext,
      ...(meta ? { meta } : {}),
      ...(relPath ? { path: relPath } : {}),
    });
  };

  // 1. Explicit labeled lines with mandatory colon separator (e.g. "**File:** `deck.pptx` (13 slides)",
  // "File: report.docx", "Deliverable created: summary.pdf"). Never matches bare prose nouns without `:`.
  const linePattern = new RegExp(
    "(?:^|\\n)[^\\r\\n]*?\\b(?:File|Deliverable(?:\\s+created)?|Generated(?:\\s+file)?|Document|Presentation|Spreadsheet|Report|Output)(?:\\*\\*)?\\s*:\\s*(?:\\*\\*)?\\s*[`\"'*]*([^\\r\\n`\"'*()<>]+\\." + extGroup + ")\\b[`\"'*]*(?:\\s*\\(([^)]+)\\))?",
    "gi"
  );
  let m: RegExpExecArray | null;
  while ((m = linePattern.exec(text)) !== null) {
    pushCandidate(m[1], m[2]?.trim());
  }

  // 2. Markdown links: [name.pptx](href) — preserve safe relative href path
  const linkPattern = new RegExp("\\[([^\\]]+?\\." + extGroup + ")\\]\\(([^)]+)\\)", "gi");
  while ((m = linkPattern.exec(text)) !== null) {
    const label = m[1].trim();
    const rawHref = m[2].trim().replace(/^<|>$/g, "").split("#")[0].split("?")[0];
    const normHref = rawHref.replace(/\\/g, "/").replace(/^\.\//, "");
    if (normHref && isSafeRelativePath(normHref) && extEndRe.test(normHref)) {
      pushCandidate(normHref);
    } else {
      pushCandidate(label);
    }
  }

  // 3. Inline filenames in backticks: `file.pptx` or `landing_page/index.html`
  const codePattern = new RegExp("`([^`\\r\\n]+\\." + extGroup + ")`", "gi");
  while ((m = codePattern.exec(text)) !== null) {
    pushCandidate(m[1]);
  }

  // 4. Bold filenames: **file.pptx** or **financial_summary.xlsx**
  const boldPattern = new RegExp("\\*\\*([^*\\r\\n]+\\." + extGroup + ")\\*\\*", "gi");
  while ((m = boldPattern.exec(text)) !== null) {
    pushCandidate(m[1]);
  }

  return results;
}

/**
 * Resolves an artifact/deliverable reference (bare filename, relative path, or
 * absolute path inside the active project) to a project-relative workspace path.
 */
export function resolveWorkspaceArtifactPath(
  requestedPath: string,
  files?: ReadonlyArray<{ path: string; kind: "file" | "folder" }>,
  projectRoot?: string
): string {
  let rel = String(requestedPath || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
  if (!rel) return rel;

  if (projectRoot) {
    const normRoot = projectRoot.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (normRoot) {
      const prefix = `${normRoot}/`;
      if (rel.toLowerCase().startsWith(prefix.toLowerCase())) {
        rel = rel.slice(prefix.length);
      }
    }
  }

  if (!files || files.length === 0) return rel;

  const fileEntries = files.filter((f) => f.kind === "file");
  const lowerRel = rel.toLowerCase();

  const exact = fileEntries.find((f) => f.path === rel)
    || fileEntries.find((f) => f.path.toLowerCase() === lowerRel);
  if (exact) return exact.path;

  const matches = fileEntries.filter((f) => {
    const lowerPath = f.path.toLowerCase();
    if (rel.includes("/")) {
      return lowerPath.endsWith(`/${lowerRel}`);
    }
    const base = lowerPath.split("/").pop() || lowerPath;
    return base === lowerRel;
  });

  if (matches.length > 0) {
    matches.sort((a, b) => {
      const depthDiff = a.path.split("/").length - b.path.split("/").length;
      if (depthDiff !== 0) return depthDiff;
      return a.path.length - b.path.length;
    });
    return matches[0].path;
  }

  return rel;
}
