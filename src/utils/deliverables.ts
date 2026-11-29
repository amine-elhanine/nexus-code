export type DeliverableChipItem = {
  filename: string;
  name: string;
  extension: string;
  meta?: string;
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

export function extractDeliverablesFromText(text: string): DeliverableChipItem[] {
  if (!text) return [];
  const results: DeliverableChipItem[] = [];
  const seen = new Set<string>();
  const extGroup = "(?:pptx|ppsx|xlsx|xls|pdf|docx|doc|png|jpg|jpeg|svg|webp|gif|csv|txt|md|html|tex)";

  const pushCandidate = (rawPath: string, meta?: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    const filename = (trimmed.replace(/\\/g, "/").split("/").pop() || trimmed).trim();
    if (!isPlausibleDeliverableFilename(filename)) return;
    const key = filename.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const ext = filename.split(".").pop()?.toLowerCase() || "";
    results.push({
      filename,
      name: filename.replace(/\.[^.]+$/, ""),
      extension: ext,
      ...(meta ? { meta } : {}),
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

  // 2. Markdown links: [name.pptx](...)
  const linkPattern = new RegExp("\\[([^\\]]+?\\." + extGroup + ")\\]\\([^)]+\\)", "gi");
  while ((m = linkPattern.exec(text)) !== null) {
    pushCandidate(m[1]);
  }

  // 3. Inline filenames in backticks: `file.pptx` or `file.docx`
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
