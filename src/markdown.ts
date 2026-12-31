// Minimal, dependency-free markdown renderer for chat messages.
// Escape-first: every character with HTML meaning is escaped before any
// transformation, so model output can never inject markup into the Electron
// renderer. Only http(s) links become anchors; javascript:, data:, etc. stay literal text.
import katex from "katex";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function escapeHtml(text: string) { return text.replace(/[&<>"']/g, (char) => ESCAPES[char]); }

function mathHtml(expression: string, displayMode: boolean): string {
  try {
    return katex.renderToString(expression.trim(), {
      displayMode,
      throwOnError: false,
      // The notebook transcript is rendered inside a sanitized HTML surface.
      // Use KaTeX's visual HTML layer directly; the combined MathML output can
      // be exposed as flattened text by Electron's selection/accessibility
      // handling, making fractions and roots appear as `1N` and `sqrt(...)`.
      output: "html",
      strict: "ignore",
    });
  } catch {
    // Keep malformed model output visible instead of making the whole answer
    // disappear when a formula is incomplete.
    return `<code>${escapeHtml(expression)}</code>`;
  }
}

/**
 * Single-$ spans are ambiguous with currency ("$852B … $122B"), so a span
 * from one line only becomes math when it cannot plausibly be money or prose:
 * it must not start with a digit (money), contain markdown emphasis leaked in
 * from the surrounding text, or contain long English words between the
 * dollars. LaTeX commands (\\alpha…) are unambiguous math anywhere.
 */
function looksLikeInlineMath(expression: string): boolean {
  const value = expression.trim();
  if (!value || value.length > 140) return false;
  if (/^\d/.test(value)) return false;
  if (/\*\*|__/.test(value)) return false;
  if (/\\[a-zA-Z]+/.test(value)) return true;
  // Math never contains 4+ letter English words; prose does ("post-money", "March", "capital").
  if (/\b[a-zA-Z]{4,}\b/.test(value)) return false;
  return /[0-9+\-*/=^_\\<>]/.test(value) || /^[a-zA-Z]$/.test(value);
}

function looksLikeMath(expression: string): boolean {
  const value = expression.trim();
  if (!value) return false;

  // Single programming identifiers (snake_case, camelCase, filenames, cli flags) remain code
  if (/^[a-zA-Z0-9_.-]+$/.test(value)) return false;

  const mathFuncPattern = /\b(?:ReLU|softmax|sigmoid|argmax|argmin|RMSE|MSE)\b/;

  // Standard programming function calls (e.g. `create_agent(...)`, `print(x)`) unless calling a known math function
  if (/^[a-zA-Z0-9_.-]+\s*\([^)]*\)$/.test(value) && !mathFuncPattern.test(value)) return false;

  // Typical programming statements, imports, assignments, or operators remain code
  if (/\b(import|from|export|def|return|const|let|var|function|class|npm|pip|git|npx|cd|cargo|python)\b/.test(value)) return false;
  if (/(=>|->|===|!==|&&|\|\||::)/.test(value)) return false;

  // Unmistakable LaTeX control sequences: \frac, \sum, \sigma, \alpha, \sqrt, \times, etc.
  if (/\\(?:frac|sqrt|sum|prod|int|partial|nabla|alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|upsilon|phi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Phi|Psi|Omega|approx|times|cdot|le|ge|neq|forall|exists|infty|in|notin|subset|subseteq|cup|cap|mathbf|mathit|text|mathrm|left|right|begin|end|dots|quad)\b/.test(value)) {
    return true;
  }

  // Math subscripts/superscripts with braces: x_{i}, e^{-x}, W_{ij}
  if (/([a-zA-Z0-9]|\))[_\^]\{[^}]+\}/.test(value)) {
    return true;
  }

  // Math activation/loss functions with operators: ReLU(W x + b), softmax(z_i)
  const hasMathOp = /[=+\-*/\^]/.test(value);
  if (mathFuncPattern.test(value) && hasMathOp) return true;

  // Explicit exponent or math operations without snake_case identifiers
  if (hasMathOp && /\^/.test(value) && !/[a-zA-Z0-9_]+_[a-zA-Z0-9_]+/.test(value)) return true;

  return false;
}

function protectMath(source: string): { source: string; math: Array<{ expression: string; display: boolean }> } {
  const math: Array<{ expression: string; display: boolean }> = [];
  // Temporarily protect fenced code so dollar signs inside code are never
  // interpreted as mathematics.
  const fences: string[] = [];
  let protectedSource = source.replace(/```[\s\S]*?```/g, (block) => {
    const token = `\u0000F${fences.length}\u0000`;
    fences.push(block);
    return token;
  });
  const add = (expression: string, display: boolean) => {
    const token = `\u0000M${math.length}\u0000`;
    math.push({ expression, display });
    return token;
  };
  protectedSource = protectedSource
    .replace(/\$\$([\s\S]*?)\$\$/g, (_m, expression: string) => add(expression, true))
    .replace(/\\\[([\s\S]*?)\\\]/g, (_m, expression: string) => add(expression, true))
    .replace(/\\\(([^\n]*?)\\\)/g, (_m, expression: string) => add(expression, false));
  // Inline single-$ spans need a money/prose guard (see looksLikeInlineMath):
  // "$852B post-money (March 2026, $122B" is currency, not a formula. When a
  // span is rejected, resume scanning at its CLOSING dollar so real math later
  // on the same line ("costs $120B for $a + b$") is still picked up.
  {
    const singleDollar = /(?<!\$)\$([^$\n]+?)\$(?!\$)/g;
    let kept = "";
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = singleDollar.exec(protectedSource))) {
      if (looksLikeInlineMath(match[1])) {
        kept += protectedSource.slice(cursor, match.index) + add(match[1], false);
        cursor = match.index + match[0].length;
      } else {
        kept += protectedSource.slice(cursor, match.index + 1);
        cursor = match.index + 1;
        singleDollar.lastIndex = match.index + 1;
      }
    }
    protectedSource = kept + protectedSource.slice(cursor);
  }
  protectedSource = protectedSource.replace(/\u0000F(\d+)\u0000/g, (_m, index: string) => fences[Number(index)] || "");
  return { source: protectedSource, math };
}

function unescapeHtmlForMath(escaped: string): string {
  return escaped
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function inline(escaped: string) {
  const codeSpans: string[] = [];
  let text = escaped.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    const rawCode = unescapeHtmlForMath(code);
    codeSpans.push(looksLikeMath(rawCode) ? mathHtml(rawCode, false) : `<code>${code}</code>`);
    return `\u0000C${codeSpans.length - 1}\u0000`;
  });
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(^|[\s(>])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  text = text.replace(/(^|[\s(>])_([^_\n]+)_/g, "$1<em>$2</em>");
  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_match, alt: string, src: string) => {
    const cleanSrc = src.trim();
    if (cleanSrc.includes("\u0000")) return "";
    const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(cleanSrc);
    const allowedScheme =
      /^https?:\/\//i.test(cleanSrc) ||
      /^nexus-attachment:\/\//i.test(cleanSrc) ||
      /^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(cleanSrc) ||
      (!hasScheme && !cleanSrc.startsWith("//"));
    // Reject file://, javascript:, data:text/html, data:image/svg+xml, protocol-relative URLs, etc.
    if (!allowedScheme) return "";
    return `<img src="${cleanSrc}" alt="${alt}" class="md-image" loading="lazy" />`;
  });
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)\u0000]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  text = text.replace(/\[([^\]]+)\]\((#[A-Za-z0-9_.-]+)\)/g, '<a href="$2" class="md-anchor-link">$1</a>');
  // Expand code/math placeholders ONLY outside HTML tags so placeholder tokens
  // inside attributes (e.g. alt="...") can never break out into raw markup.
  text = text.replace(/(<[^>]*>)|\u0000C(\d+)\u0000/g, (_full, tag: string | undefined, index: string | undefined) => {
    if (tag !== undefined) return tag.replace(/\u0000C(\d+)\u0000/g, "");
    return codeSpans[Number(index)] ?? "";
  });
  return text;
}

function renderTableRow(line: string, head = false) {
  const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => inline(cell.trim()));
  const tag = head ? "th" : "td";
  return cells.map((cell) => `<${tag}>${cell}</${tag}>`).join("");
}

function isTableSeparator(line: string) {
  return /^\s*\|?\s*:?-{2,}[-: |]*\|?\s*$/.test(line) && line.includes("|") || /^\s*[-:|]+\s*$/.test(line) && line.includes("-");
}

function renderList(lines: string[], ordered: boolean, start: number): { html: string; next: number } {
  const items: string[] = [];
  let index = start;
  const pattern = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
  while (index < lines.length) {
    const match = lines[index].match(pattern);
    if (!match) break;
    let content = inline(match[1].replace(/^\[x\]\s*/i, "✓ ").replace(/^\[ \]\s*/, "○ "));
    // Continuation lines indented under the item belong to it.
    while (index + 1 < lines.length && /^\s{2,}\S/.test(lines[index + 1]) && !pattern.test(lines[index + 1])) {
      content += `<br>${inline(lines[index + 1].trim())}`;
      index++;
    }
    items.push(`<li>${content}</li>`);
    index++;
  }
  return { html: ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`, next: index };
}

/**
 * Never-throw variant for preview surfaces (file previews, artifact viewer):
 * renderMarkdown itself is guarded internally, but a failure here must never
 * unmount the React tree — a blank window is worse than raw text.
 */
export function safeMarkdown(source: string): string {
  try {
    return renderMarkdown(source ?? "");
  } catch {
    return `<pre class="md-raw-fallback">${escapeHtml(String(source ?? ""))}</pre>`;
  }
}

export function renderMarkdown(source: string): string {
  const protectedMath = protectMath(source ?? "");
  const lines = escapeHtml(protectedMath.source).split(/\r?\n/);
  const html: string[] = [];
  let index = 0;
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length) { html.push(`<p>${paragraph.map(inline).join("<br>")}</p>`); paragraph = []; }
  };

  while (index < lines.length) {
    const line = lines[index];
    const fence = line.match(/^\s*```(\w*)\s*$/);
    if (fence) {
      flushParagraph();
      const code: string[] = [];
      index++;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) { code.push(lines[index]); index++; }
      index++;
      html.push(`<pre><code${fence[1] ? ` class="language-${fence[1]}"` : ""}>${code.join("\n")}</code></pre>`);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      const level = Math.min(heading[1].length, 4);
      html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      index++;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushParagraph();
      html.push("<hr>");
      index++;
      continue;
    }
    if (/^\s*&gt;\s?/.test(line)) {
      flushParagraph();
      const quote: string[] = [];
      while (index < lines.length && /^\s*&gt;\s?/.test(lines[index])) { quote.push(lines[index].replace(/^\s*&gt;\s?/, "")); index++; }
      html.push(`<blockquote>${quote.map(inline).join("<br>")}</blockquote>`);
      continue;
    }
    if (line.includes("|") && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
      flushParagraph();
      const head = renderTableRow(line, true);
      index += 2;
      const body: string[] = [];
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) { body.push(`<tr>${renderTableRow(lines[index])}</tr>`); index++; }
      html.push(`<div class="md-table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body.join("")}</tbody></table></div>`);
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      flushParagraph();
      const list = renderList(lines, false, index);
      html.push(list.html);
      index = list.next;
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      flushParagraph();
      const list = renderList(lines, true, index);
      html.push(list.html);
      index = list.next;
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      index++;
      continue;
    }
    paragraph.push(line);
    index++;
  }
  flushParagraph();
  // Expand math placeholders ONLY in text segments outside HTML tags so a
  // math placeholder inside an href="..." or src="..." attribute can never
  // inject unescaped KaTeX markup into an attribute context.
  const rendered = html.join("\n");
  return rendered.replace(/(<[^>]*>)|\u0000M(\d+)\u0000/g, (full, tag: string | undefined, idx: string | undefined) => {
    if (tag !== undefined) return tag.replace(/\u0000M(\d+)\u0000/g, "");
    const item = protectedMath.math[Number(idx)];
    return item ? mathHtml(item.expression, item.display) : "";
  });
}
