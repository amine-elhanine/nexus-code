// Pure-Node Markdown -> Telegram HTML formatter, plain-text fallback stripper,
// and fence-aware chunk splitter. Zero Electron imports, zero dependencies.

const SENTINEL_START = "\uE000TG";
const SENTINEL_END = "\uE001";

export type TelegramTextFormat = "markdown" | "html" | "plain";

export function escapeTelegramHtml(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeTelegramAttr(text: string): string {
  return escapeTelegramHtml(text).replace(/"/g, "&quot;");
}

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function sanitizeCodeLang(lang: string): string {
  const cleaned = String(lang || "").trim().replace(/[^a-zA-Z0-9_+-]/g, "");
  return cleaned;
}

function isSafeHttpOrMailUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  return /^(?:https?:\/\/|mailto:)/i.test(trimmed);
}

function isSafeHttpUrl(rawUrl: string): boolean {
  return /^https?:\/\//i.test(rawUrl.trim());
}

/**
 * Telegram counts UTF-16 code units of the parsed message text (HTML tags
 * excluded, HTML entities decoded to single characters).
 */
export function telegramRenderedLength(html: string): number {
  const stripped = String(html ?? "").replace(/<[^>]+>/g, "");
  return decodeBasicHtmlEntities(stripped).length;
}

function formatInlineEscaped(escaped: string, addPlaceholder: (html: string) => string): string {
  let out = escaped;

  // Images: ![alt](url)
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_match, rawAlt: string, rawUrl: string) => {
    const url = decodeBasicHtmlEntities(rawUrl).trim();
    const alt = rawAlt.trim();
    if (isSafeHttpUrl(url)) {
      const label = alt || "Image";
      return addPlaceholder(`<a href="${escapeTelegramAttr(url)}">🖼 ${label}</a>`);
    }
    return alt ? addPlaceholder(`📎 ${alt}`) : "";
  });

  // Links: [label](url)
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_match, rawLabel: string, rawUrl: string) => {
    const url = decodeBasicHtmlEntities(rawUrl).trim();
    const formattedLabel = formatEmphasisEscaped(rawLabel);
    if (isSafeHttpOrMailUrl(url)) {
      return addPlaceholder(`<a href="${escapeTelegramAttr(url)}">${formattedLabel}</a>`);
    }
    return addPlaceholder(`<b>${formattedLabel}</b>`);
  });

  return formatEmphasisEscaped(out);
}

function formatEmphasisEscaped(escaped: string): string {
  let out = escaped;

  // Bold + italic: ***text***
  out = out.replace(/\*\*\*([^*\n]+?)\*\*\*/g, "<b><i>$1</i></b>");

  // Bold: **text** or __text__ (word-boundary guarded so foo__bar is untouched)
  out = out.replace(/\*\*([^\n]+?)\*\*/g, "<b>$1</b>");
  out = out.replace(/(?<![A-Za-z0-9_])__([^_\n]+?)__(?![A-Za-z0-9_])/g, "<b>$1</b>");

  // Strikethrough: ~~text~~
  out = out.replace(/~~([^\n]+?)~~/g, "<s>$1</s>");

  // Italic: *text* (no leading/trailing whitespace right inside the stars)
  out = out.replace(/(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)/g, "<i>$1</i>");

  // Italic: _text_ (word-boundary guarded so snake_case_name is never mangled)
  out = out.replace(/(?<![A-Za-z0-9_])_(?!\s)([^_\n]+?)(?<!\s)_(?![A-Za-z0-9_])/g, "<i>$1</i>");

  return out;
}

function parseTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  if (!/^\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/.test(trimmed)) return false;
  return true;
}

function isLikelyTableRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  if (trimmed.startsWith("```") || trimmed.startsWith(">")) return false;
  return parseTableRow(trimmed).length >= 2;
}

function stripInlineForWidth(text: string): string {
  return text
    .replace(/\*\*\*([^*\n]+?)\*\*\*/g, "$1")
    .replace(/\*\*([^\n]+?)\*\*/g, "$1")
    .replace(/(?<![A-Za-z0-9_])__([^_\n]+?)__(?![A-Za-z0-9_])/g, "$1")
    .replace(/~~([^\n]+?)~~/g, "$1")
    .replace(/(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)/g, "$1")
    .replace(/(?<![A-Za-z0-9_])_(?!\s)([^_\n]+?)(?<!\s)_(?![A-Za-z0-9_])/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1")
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, "$1")
    .trim();
}

function renderTableBlock(
  headerCells: string[],
  bodyRows: string[][],
  restoreInlineCode: (s: string) => string,
  addPlaceholder: (html: string) => string,
): string {
  const colCount = Math.max(headerCells.length, ...bodyRows.map((r) => r.length));
  const plainHeaders = Array.from({ length: colCount }, (_, i) =>
    stripInlineForWidth(restoreInlineCode(headerCells[i] ?? "")),
  );
  const plainBody = bodyRows.map((row) =>
    Array.from({ length: colCount }, (_, i) => stripInlineForWidth(restoreInlineCode(row[i] ?? ""))),
  );

  const widths = Array.from({ length: colCount }, (_, i) =>
    Math.max(plainHeaders[i].length, ...plainBody.map((r) => r[i].length), 1),
  );
  const totalWidth = widths.reduce((sum, w) => sum + w, 0) + Math.max(0, colCount - 1) * 3;

  if (totalWidth <= 56) {
    const padRow = (cells: string[]) => cells.map((cell, i) => cell.padEnd(widths[i], " ")).join(" │ ");
    const sep = widths.map((w) => "─".repeat(w)).join("─┼─");
    const lines = [padRow(plainHeaders), sep, ...plainBody.map(padRow)];
    return addPlaceholder(`<pre>${escapeTelegramHtml(lines.join("\n"))}</pre>`);
  }

  // Wide tables render cleanly as readable bulleted lines on mobile screens.
  return bodyRows
    .map((row) => {
      const pairs = Array.from({ length: colCount }, (_, i) => {
        const key = plainHeaders[i];
        const rawVal = row[i] ?? "";
        const val = formatInlineEscaped(escapeTelegramHtml(rawVal), addPlaceholder);
        if (!val.trim()) return "";
        return key ? `<b>${escapeTelegramHtml(key)}:</b> ${val}` : val;
      }).filter(Boolean);
      return `• ${pairs.join(" | ")}`;
    })
    .join("\n");
}

function restorePlaceholders(text: string, placeholders: string[]): string {
  let out = text;
  // Restore repeatedly (bounded) because placeholders may reference earlier placeholders (e.g. code inside link/table).
  const re = new RegExp(`${SENTINEL_START}(\\d+)${SENTINEL_END}`, "g");
  for (let pass = 0; pass < 4; pass++) {
    if (!out.includes(SENTINEL_START)) break;
    const next = out.replace(re, (_m, idxStr: string) => placeholders[Number(idxStr)] ?? "");
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Convert standard Markdown into clean Telegram Bot API HTML.
 */
export function markdownToTelegramHtml(markdown: string): string {
  const input = String(markdown ?? "").replace(/\r\n/g, "\n");
  if (!input) return "";

  const placeholders: string[] = [];
  const rawCodeSpans: string[] = [];
  const addPlaceholder = (html: string): string => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `${SENTINEL_START}${idx}${SENTINEL_END}`;
  };

  // 1. Extract fenced code blocks first so inner content stays verbatim.
  let text = input.replace(/```([a-zA-Z0-9_+#.-]*)[ \t]*\n([\s\S]*?)```/g, (_match, rawLang: string, code: string) => {
    const body = code.replace(/\n$/, "");
    const lang = sanitizeCodeLang(rawLang);
    const escaped = escapeTelegramHtml(body);
    if (lang) {
      return addPlaceholder(`<pre><code class="language-${escapeTelegramAttr(lang)}">${escaped}</code></pre>`);
    }
    return addPlaceholder(`<pre>${escaped}</pre>`);
  });

  // Also handle unclosed trailing fence cleanly (defensive).
  text = text.replace(/```([a-zA-Z0-9_+#.-]*)[ \t]*\n([\s\S]*)$/, (_match, rawLang: string, code: string) => {
    const lang = sanitizeCodeLang(rawLang);
    const escaped = escapeTelegramHtml(code.replace(/\n$/, ""));
    if (lang) {
      return addPlaceholder(`<pre><code class="language-${escapeTelegramAttr(lang)}">${escaped}</code></pre>`);
    }
    return addPlaceholder(`<pre>${escaped}</pre>`);
  });

  // 2. Extract inline code spans.
  const codeSpanRe = /`([^`\n]+)`/g;
  text = text.replace(codeSpanRe, (_match, code: string) => {
    const idx = placeholders.length;
    rawCodeSpans[idx] = code;
    placeholders.push(`<code>${escapeTelegramHtml(code)}</code>`);
    return `${SENTINEL_START}${idx}${SENTINEL_END}`;
  });

  const restoreRawCodeForWidth = (s: string): string => {
    const re = new RegExp(`${SENTINEL_START}(\\d+)${SENTINEL_END}`, "g");
    return s.replace(re, (_m, idxStr: string) => {
      const idx = Number(idxStr);
      return rawCodeSpans[idx] ?? "";
    });
  };

  // 3. Process blocks line-by-line.
  const lines = text.split("\n");
  const outLines: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Pipe table block (header + separator + 0+ body rows)
    if (isLikelyTableRow(line) && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headerCells = parseTableRow(line);
      const bodyRows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() !== "" && isLikelyTableRow(lines[i])) {
        bodyRows.push(parseTableRow(lines[i]));
        i++;
      }
      outLines.push(renderTableBlock(headerCells, bodyRows, restoreRawCodeForWidth, addPlaceholder));
      continue;
    }

    // Consecutive blockquote lines merged into one <blockquote>
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        const inner = lines[i].replace(/^\s*>\s?/, "");
        quoteLines.push(formatInlineEscaped(escapeTelegramHtml(inner), addPlaceholder));
        i++;
      }
      outLines.push(`<blockquote>${quoteLines.join("\n")}</blockquote>`);
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      outLines.push("──────────");
      i++;
      continue;
    }

    // ATX heading (# ... ######)
    const headingMatch = /^\s*#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (headingMatch) {
      outLines.push(`<b>${formatInlineEscaped(escapeTelegramHtml(headingMatch[1]), addPlaceholder)}</b>`);
      i++;
      continue;
    }

    // Unordered list item (-, *, +)
    const listMatch = /^(\s*)[-*+]\s+(.+)$/.exec(line);
    if (listMatch) {
      const indent = listMatch[1];
      outLines.push(`${indent}• ${formatInlineEscaped(escapeTelegramHtml(listMatch[2]), addPlaceholder)}`);
      i++;
      continue;
    }

    // Regular line
    outLines.push(formatInlineEscaped(escapeTelegramHtml(line), addPlaceholder));
    i++;
  }

  let result = restorePlaceholders(outLines.join("\n"), placeholders);
  result = result.replace(/\n{3,}/g, "\n\n");
  return result.trim();
}

/**
 * Strip Markdown syntax to clean, human-readable plain text (used as a
 * fallback when Telegram rejects HTML entities or for plain-text targets).
 */
export function stripMarkdownToPlain(markdown: string): string {
  let out = String(markdown ?? "").replace(/\r\n/g, "\n");
  if (!out) return "";

  // Remove HTML tags if caller passed HTML
  out = out.replace(/<br\s*\/?>/gi, "\n");
  out = out.replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, "\n");

  // Unwrap fenced code blocks (keep inner code, drop fence markers)
  out = out.replace(/```[a-zA-Z0-9_+#.-]*[ \t]*\n([\s\S]*?)```/g, (_m, code: string) => code.replace(/\n$/, ""));
  out = out.replace(/```[a-zA-Z0-9_+#.-]*[ \t]*\n/g, "");
  out = out.replace(/```/g, "");

  // Inline code: remove backticks
  out = out.replace(/`([^`\n]+)`/g, "$1");

  // Images
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt: string) => alt.trim());

  // Links
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label: string, url: string) => {
    const cleanUrl = url.trim();
    return isSafeHttpOrMailUrl(cleanUrl) && cleanUrl !== label.trim()
      ? `${label} (${cleanUrl})`
      : label;
  });

  // Process lines for block markers
  const lines = out.split("\n").map((line) => {
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) return "──────────";
    if (isTableSeparatorLine(line)) return null;
    const h = /^\s*#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (h) return h[1];
    const bq = /^\s*>\s?(.*)$/.exec(line);
    if (bq) return `│ ${bq[1]}`;
    const li = /^(\s*)[-*+]\s+(.+)$/.exec(line);
    if (li) return `${li[1]}• ${li[2]}`;
    return line;
  }).filter((line): line is string => line !== null);

  out = lines.join("\n");

  // Emphasis & strikethrough
  out = out.replace(/\*\*\*([^*\n]+?)\*\*\*/g, "$1");
  out = out.replace(/\*\*([^\n]+?)\*\*/g, "$1");
  out = out.replace(/(?<![A-Za-z0-9_])__([^_\n]+?)__(?![A-Za-z0-9_])/g, "$1");
  out = out.replace(/~~([^\n]+?)~~/g, "$1");
  out = out.replace(/(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)/g, "$1");
  out = out.replace(/(?<![A-Za-z0-9_])_(?!\s)([^_\n]+?)(?<!\s)_(?![A-Za-z0-9_])/g, "$1");

  return out.replace(/\n{3,}/g, "\n\n").trim();
}

function trackFenceState(text: string, initialLang: string | null): string | null {
  let openLang = initialLang;
  const lines = text.split("\n");
  for (const line of lines) {
    const m = /^```([a-zA-Z0-9_+#.-]*)[ \t]*$/.exec(line.trim());
    if (!m) continue;
    if (openLang === null) {
      openLang = m[1] || "";
    } else if (m[1] === "") {
      openLang = null;
    } else {
      // Unexpected language marker while open — treat as close+open toggle safely
      openLang = null;
    }
  }
  return openLang;
}

/**
 * Split long Markdown text BEFORE converting to Telegram HTML so no HTML tag
 * is ever broken and every chunk fits safely under Telegram's 4096-char limit.
 * Open fenced code blocks are automatically closed at chunk ends and reopened
 * at the start of the next chunk.
 */
export function splitTelegramMarkdown(markdown: string, maxPlainChars = 3500): string[] {
  const input = String(markdown ?? "").replace(/\r\n/g, "\n");
  if (!input) return [""];

  const safeMax = Math.max(100, maxPlainChars);
  const initialHtml = markdownToTelegramHtml(input);
  if (input.length <= safeMax && telegramRenderedLength(initialHtml) <= 4000) {
    return [input];
  }

  const rawChunks: string[] = [];
  let remaining = input;
  let openFenceLang: string | null = null;

  while (remaining.length > 0) {
    const reopenPrefix = openFenceLang !== null ? `\`\`\`${openFenceLang}\n` : "";
    const budget = Math.max(50, safeMax - reopenPrefix.length - 8); // reserve room for closing \n```

    const candidateFull = reopenPrefix + remaining;
    if (remaining.length <= budget && telegramRenderedLength(markdownToTelegramHtml(candidateFull)) <= 4000) {
      rawChunks.push(candidateFull);
      break;
    }

    const slice = remaining.slice(0, budget);
    let cut = slice.lastIndexOf("\n\n");
    if (cut < Math.floor(budget * 0.4)) {
      cut = slice.lastIndexOf("\n");
    }
    if (cut < Math.floor(budget * 0.4)) {
      cut = slice.lastIndexOf(" ");
    }
    if (cut <= 0) {
      cut = Math.min(budget, remaining.length);
    }

    const piece = remaining.slice(0, cut);
    const nextOpenLang = trackFenceState(piece, openFenceLang);
    const closingSuffix = nextOpenLang !== null ? "\n```" : "";
    rawChunks.push(reopenPrefix + piece + closingSuffix);

    openFenceLang = nextOpenLang;
    remaining = remaining.slice(cut);
    if (remaining.startsWith("\n\n")) remaining = remaining.slice(2);
    else if (remaining.startsWith("\n")) remaining = remaining.slice(1);
    else if (openFenceLang === null) remaining = remaining.replace(/^ /, "");
  }

  // Post-check: ensure every single chunk stays safely under 4000 rendered chars.
  const finalChunks: string[] = [];
  for (const chunk of rawChunks) {
    if (telegramRenderedLength(markdownToTelegramHtml(chunk)) <= 4000 || chunk.length <= 200) {
      finalChunks.push(chunk);
    } else {
      const sub = splitTelegramMarkdown(chunk, Math.max(100, Math.floor(safeMax / 2)));
      finalChunks.push(...sub);
    }
  }

  return finalChunks.length ? finalChunks : [""];
}

/**
 * Format an attachment caption for Telegram (1024 parsed-character cap).
 */
export function formatTelegramCaption(
  caption: string,
  format: TelegramTextFormat = "plain",
): { caption: string; parseMode?: "HTML"; plainFallback: string } {
  const raw = String(caption ?? "");
  const MAX_CAPTION = 1024;
  if (!raw.trim()) return { caption: "", plainFallback: "" };

  const truncatePlain = (s: string) => (s.length <= MAX_CAPTION ? s : `${s.slice(0, MAX_CAPTION - 1)}…`);

  if (format === "plain") {
    const plain = truncatePlain(raw);
    return { caption: plain, plainFallback: plain };
  }

  const plainFallback = truncatePlain(stripMarkdownToPlain(raw));
  const html = format === "html" ? raw : markdownToTelegramHtml(raw);
  if (telegramRenderedLength(html) <= MAX_CAPTION) {
    return { caption: html, parseMode: "HTML", plainFallback };
  }

  // Truncate safely on markdown text before HTML conversion so tags remain balanced.
  const shortened = `${raw.slice(0, Math.max(100, MAX_CAPTION - 80))}…`;
  const shortenedHtml = format === "html" ? plainFallback : markdownToTelegramHtml(shortened);
  if (telegramRenderedLength(shortenedHtml) <= MAX_CAPTION) {
    return { caption: shortenedHtml, parseMode: "HTML", plainFallback };
  }
  return { caption: plainFallback, plainFallback };
}
