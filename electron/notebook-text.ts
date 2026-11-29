import { createHash } from "node:crypto";

// Pure deterministic core for Notebook Mode: stable IDs, markdown cleaning,
// structure extraction, chunking, upload validation, routing heuristics and
// the groundedness gate. No I/O, no Electron, no network — plain-node testable.

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

// RFC 4122 uuid v5 (SHA-1 namespace + name). Implemented locally so the
// backend needs no extra dependency for stable deterministic chunk IDs.
const UUID_URL_NAMESPACE = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";
function uuidToBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ""), "hex");
}
export function uuid5(name: string, namespace = UUID_URL_NAMESPACE): string {
  const hash = createHash("sha1").update(Buffer.concat([uuidToBytes(namespace), Buffer.from(name, "utf8")])).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant RFC4122
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Stable deterministic chunk ID: uuid5(session+file+section+index+content-hash). */
export function stableChunkId(sessionId: string, fileId: string, sectionId: string, index: number, contentHash: string): string {
  return uuid5([sessionId, fileId, sectionId, String(index), contentHash].join("|"));
}

// ---- Upload validation (API edge) ----

export const NOTEBOOK_ALLOWED_EXTENSIONS = new Set(["txt", "md", "markdown", "csv", "tsv", "html", "htm", "pdf", "docx", "pptx", "xlsx", "log", "tex", "json", "png", "jpg", "jpeg", "webp"]);
export const NOTEBOOK_MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

export function validateUpload(filename: string, byteLength: number): { ok: boolean; error?: string } {
  const ext = (filename.split(".").pop() || "").toLowerCase();
  if (!NOTEBOOK_ALLOWED_EXTENSIONS.has(ext)) {
    return { ok: false, error: `Unsupported file type .${ext || "?"}. Supported: ${[...NOTEBOOK_ALLOWED_EXTENSIONS].sort().join(", ")}.` };
  }
  if (byteLength > NOTEBOOK_MAX_UPLOAD_BYTES) {
    return { ok: false, error: `File is too large (${Math.round(byteLength / 1024 / 1024)} MB). Limit is 15 MB.` };
  }
  if (byteLength === 0) return { ok: false, error: "File is empty." };
  return { ok: true };
}

// ---- Markdown cleaning (conservative boilerplate removal) ----

export const NOTEBOOK_STOPWORDS = new Set(
  "the,a,an,and,or,of,to,in,on,for,with,as,at,by,from,is,are,was,were,be,been,being,it,its,this,that,these,those,you,your,he,she,they,them,his,her,their,our,we,us,i,me,my,not,no,yes,if,then,else,when,where,which,who,whom,what,how,why,can,could,should,would,will,do,does,did,have,has,had,all,any,each,more,most,other,some,such,than,too,very,into,over,after,before,between,through,during,about,against,per,via,also,within,without".split(",")
);

export function notebookTokens(text: string): string[] {
  // Unicode-aware tokenization is important for education content: Arabic,
  // French accents, Greek, Cyrillic, and mixed-language course notes must be
  // searchable just like English documents.
  return (text.toLocaleLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_\-]{2,}/gu) || []).filter((t) => !NOTEBOOK_STOPWORDS.has(t));
}

// ---- Light suffix folding (single source of truth) ----
//
// Previously two near-identical stemmers drifted apart (notebook-embeddings
// singularToken vs skills-service singularToken — different length guards,
// verb folding, casing). foldToken expresses both via explicit options so the
// rules can never silently diverge again.

export type FoldTokenOptions = {
  /** Lowercase before folding (notebook tokenizer folds case-insensitively; the skills scorer did not). */
  lowercase?: boolean;
  /** Minimum token length to fold at all (skills returned tokens < 5 untouched). */
  minStemLength?: number;
  /** Also fold -ing/-ed verb forms (notebook embedding tokenizer only). */
  stemVerbs?: boolean;
  /** Leave Latin "-us" words alone ("virus", "status") — notebook behavior. */
  usGuard?: boolean;
  /** "-es" suffix groups folded by dropping 2 chars. Notebook folds double-s/x/ch/sh;
   *  the skills scorer additionally folds single-s ("buses"→"bus") and "zes". */
  esRe?: RegExp;
};

// Notebook embedding tokenizer: ss/sh/ch/x + es.
const DEFAULT_ES_RE = /(?:ss|sh|ch|x)es$/;
// Skills scorer: s/x/z/ch/sh + es.
export const SKILLS_ES_RE = /(?:s|x|z|ch|sh)es$/;

export function foldToken(token: string, opts: FoldTokenOptions = {}): string {
  let t = opts.lowercase ? token.toLowerCase() : token;
  if (t.length < (opts.minStemLength ?? 0)) return t;
  const esRe = opts.esRe ?? DEFAULT_ES_RE;
  if (t.length > 4 && t.endsWith("ies")) return `${t.slice(0, -3)}y`;
  if (t.length > 4 && esRe.test(t)) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss") && !(opts.usGuard && t.endsWith("us"))) return t.slice(0, -1);
  if (opts.stemVerbs) {
    if (t.length > 5 && t.endsWith("ing")) return t.slice(0, -3);
    if (t.length > 4 && t.endsWith("ed")) return t.slice(0, -2);
  }
  return t;
}

export function meaningfulQueryTerms(query: string): string[] {
  const terms = new Set(notebookTokens(query));
  return [...terms].filter((t) => t.length >= 4);
}

// Split markdown into protected vs cleanable lines: fenced code blocks,
// indented code, tables and math blocks are never touched.
function maskProtectedBlocks(lines: string[]): boolean[] {
  const masked = new Array<boolean>(lines.length).fill(false);
  let inFence = false;
  let inMath = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      masked[i] = true;
      inFence = !inFence;
      continue;
    }
    if (/^\$\$/.test(trimmed)) {
      masked[i] = true;
      // Single-line $$...$$ stays masked; multi-line toggles.
      if (trimmed.length > 2 && trimmed.endsWith("$$")) continue;
      inMath = !inMath;
      continue;
    }
    if (inFence || inMath) {
      masked[i] = true;
      continue;
    }
    if (/^( {4}|\t)\S/.test(line)) {
      masked[i] = true; // indented code
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) || /^\s*\|?[\s:|-]+\|[\s:|.-]*$/.test(line)) {
      masked[i] = true; // tables incl. delimiter rows
      continue;
    }
  }
  return masked;
}

function isBoilerplateLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  if (/^(page\s+\d+(\s*(of|\/)\s*\d+)?|\d+\s*\/\s*\d+|p\.\s*\d+)$/i.test(t)) return true; // page counters
  if (/^slide\s+\d+(\s*(of|\/)\s*\d+)?$/i.test(t)) return true;
  if (/^[.\-–—_*\s]{8,}$/.test(t)) return true; // dot leaders / rule noise
  if (/^©|copyright|all rights reserved|confidential|internal use only/i.test(t) && t.length < 120) return true;
  if (/^(header|footer|logo|nav|menu|sidebar|advertisement)$/i.test(t)) return true;
  return false;
}

/**
 * Remove parser/slide boilerplate. Conservative: headings, tables, code
 * blocks and math are masked and never touched; repeated short lines
 * (running headers/footers appearing 3+ times) are dropped entirely.
 */
export function cleanMarkdown(markdown: string): { cleaned: string; removedLines: number } {
  const lines = (markdown || "").replace(/\r\n/g, "\n").split("\n");
  const masked = maskProtectedBlocks(lines);
  const counts = new Map<string, number>();
  lines.forEach((line, i) => {
    if (masked[i] || /^\s*#{1,6}\s/.test(line)) return;
    const key = line.trim().toLowerCase();
    if (key.length >= 4 && key.length < 100) counts.set(key, (counts.get(key) || 0) + 1);
  });
  const repeated = new Set([...counts.entries()].filter(([, n]) => n >= 3).map(([k]) => k));
  const out: string[] = [];
  let removed = 0;
  lines.forEach((line, i) => {
    if (masked[i] || /^\s*#{1,6}\s/.test(line)) {
      out.push(line);
      return;
    }
    const key = line.trim().toLowerCase();
    if (isBoilerplateLine(line) || (key.length >= 4 && key.length < 100 && repeated.has(key))) {
      removed++;
      return;
    }
    out.push(line);
  });
  // Collapse 3+ blank lines to two.
  const collapsed = out.join("\n").replace(/\n{4,}/g, "\n\n\n").trim();
  return { cleaned: collapsed, removedLines: removed };
}

// ---- Structure extraction (deterministic, no LLM) ----

export type LibrarySectionInput = {
  heading: string;
  level: number;
  headingPath: string[];
  text: string;
};

function stripHeadingMarkers(line: string): { level: number; text: string } | null {
  const md = line.match(/^(#{1,6})\s+(.*)$/);
  if (md) return { level: md[1].length, text: md[2].trim() };
  // Multi-level decimal headings like "1.2 Methods" or "2.1.3 Setup" are section headers;
  // single-level "1. item" / "2. item" are almost always ordered list items, not headings.
  const numbered = line.match(/^(\d+(?:\.\d+)+)[.)]\s+(.{3,120})$/);
  if (numbered) {
    const depth = numbered[1].split(".").length;
    return { level: Math.min(1 + depth, 6), text: numbered[2].trim() };
  }
  const chapter = line.match(/^(chapter|section|part|slide)\s+(\d+[.\d]*)\s*[:\-–.]?\s*(.{0,120})$/i);
  if (chapter) return { level: 1, text: line.trim() };
  // Plain inferred heading: short standalone line, Title Case or ALL CAPS.
  const t = line.trim();
  if (t.length >= 3 && t.length <= 100 && !/[.!?;:]$/.test(t) && !/^\W/.test(t)) {
    if (/^[A-Z0-9][A-Z0-9\s\-–:,&'()]{2,}$/.test(t) && /[A-Z]/.test(t)) return { level: 2, text: t };
    if (/^([A-Z][a-z0-9]+)(\s+[A-Z][a-z0-9]+){0,7}$/.test(t)) return { level: 2, text: t };
  }
  return null;
}

/** Walk markdown lines into a section hierarchy with full heading paths. */
export function extractStructure(markdown: string, fallbackTitle: string): LibrarySectionInput[] {
  const lines = (markdown || "").split("\n");
  const sections: LibrarySectionInput[] = [];
  let current: { heading: string; level: number; headingPath: string[]; text: string[] } | null = null;
  const stack: { heading: string; level: number }[] = [];
  let inFence = false;
  const flush = () => {
    if (current) {
      sections.push({ heading: current.heading, level: current.level, headingPath: [...current.headingPath], text: current.text.join("\n").trim() });
      current = null;
    }
  };
  for (const raw of lines) {
    const line = raw;
    if (/^(`{3,}|~{3,})/.test(line.trim())) {
      inFence = !inFence;
      if (!current) {
        current = { heading: fallbackTitle, level: 1, headingPath: [fallbackTitle], text: [] };
        stack.length = 0;
      }
      current.text.push(line);
      continue;
    }
    if (!inFence) {
      const h = stripHeadingMarkers(line);
      if (h) {
        flush();
        while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
        stack.push({ heading: h.text, level: h.level });
        current = { heading: h.text, level: h.level, headingPath: stack.map((s) => s.heading), text: [] };
        continue;
      }
    }
    if (!current) {
      current = { heading: fallbackTitle, level: 1, headingPath: [fallbackTitle], text: [] };
      stack.length = 0;
      stack.push({ heading: fallbackTitle, level: 1 });
    }
    current.text.push(line);
  }
  flush();
  // Merge leading empty sections into the next one so boilerplate-only heads vanish.
  const merged = sections.filter((s, i) => s.text.trim().length > 0 || i === sections.length - 1);
  if (!merged.length) {
    return [{ heading: fallbackTitle, level: 1, headingPath: [fallbackTitle], text: markdown.trim() }];
  }
  return merged.map((s) => ({ ...s, text: s.text.trim() }));
}

export function oneSentenceSummary(text: string, cap = 220): string {
  const plain = text.replace(/[#>*`|\-[\]()]/g, " ").replace(/\s+/g, " ").trim();
  const match = plain.match(/^(.{20,400}?[.!?])(\s|$)/);
  const sentence = (match ? match[1] : plain.slice(0, cap)).trim();
  return sentence.length > cap ? `${sentence.slice(0, cap)}…` : sentence;
}

export function keyTerms(text: string, cap = 8): string[] {
  const freq = new Map<string, number>();
  for (const tok of notebookTokens(text)) {
    if (tok.length >= 5) freq.set(tok, (freq.get(tok) || 0) + 1);
  }
  return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, cap).map(([t]) => t);
}

// ---- Chunking (never splits tables / code / math mid-block) ----

export type ChunkInput = {
  sectionId: string;
  headingPath: string[];
  ordinalInSection: number;
  text: string;
  tokenCount: number;
  structured: boolean; // whole-block chunk (table/code/equation)
};

function splitSentences(paragraph: string): string[] {
  // Protect common abbreviations before splitting.
  const protected_ = paragraph.replace(/\b(e\.g|i\.e|vs|etc|Mr|Mrs|Ms|Dr|Fig|Eq|Sec|Ch)\./gi, (m) => m.replace(/\./g, "\u0001"));
  const parts = protected_.split(/(?<=[.!?…])\s+(?=[A-Z0-9"'“\(\[])/);
  return parts.map((p) => p.replace(/\u0001/g, ".").trim()).filter(Boolean);
}

/** Split section text into block units; structured blocks stay atomic. */
function sectionBlocks(text: string): Array<{ text: string; structured: boolean }> {
  const lines = text.split("\n");
  const blocks: Array<{ text: string; structured: boolean }> = [];
  let current: string[] = [];
  let currentIsTable: boolean | null = null;
  let inFence = false;
  let fenceBuf: string[] = [];
  const flushPara = () => {
    const t = current.join("\n").trim();
    if (t) {
      // Further split oversized prose by blank-line paragraphs.
      for (const para of t.split(/\n{2,}/)) {
        const p = para.trim();
        if (p) blocks.push({ text: p, structured: false });
      }
    }
    current = [];
    currentIsTable = null;
  };
  const pushLine = (line: string, isTable: boolean) => {
    // Never let prose and table rows share a paragraph block.
    if (current.length && currentIsTable !== null && currentIsTable !== isTable) flushPara();
    currentIsTable = isTable;
    current.push(line);
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      if (!inFence) {
        flushPara();
        inFence = true;
        fenceBuf = [line];
      } else {
        fenceBuf.push(line);
        blocks.push({ text: fenceBuf.join("\n"), structured: true });
        fenceBuf = [];
        inFence = false;
      }
      continue;
    }
    if (inFence) {
      fenceBuf.push(line);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) || /^\s*\|?[\s:|-]+\|[\s:|.-]*$/.test(line)) {
      // Table row: accumulates in `current`, regrouped into one atomic
      // block below.
      pushLine(line, true);
      continue;
    }
    if (/^\$\$/.test(trimmed)) {
      flushPara();
      blocks.push({ text: line, structured: true });
      continue;
    }
    pushLine(line, false);
  }
  if (inFence && fenceBuf.length) blocks.push({ text: fenceBuf.join("\n"), structured: true });
  flushPara();
  // Regroup: pure table-row paragraphs merge into single atomic blocks so a
  // table is never split mid-block.
  const isTableRow = (t: string) => /^\s*\|.*\|\s*$/.test(t) || /^\s*\|?[\s:|-]+\|[\s:|.-]*$/.test(t);
  const regrouped: Array<{ text: string; structured: boolean }> = [];
  let tableBuf: string[] = [];
  const flushTable = () => {
    if (tableBuf.length) {
      regrouped.push({ text: tableBuf.join("\n"), structured: true });
      tableBuf = [];
    }
  };
  for (const b of blocks) {
    if (!b.structured && b.text.split("\n").every((l) => isTableRow(l))) {
      tableBuf.push(b.text);
    } else {
      flushTable();
      regrouped.push(b);
    }
  }
  flushTable();
  return regrouped;
}

export function chunkSections(
  sections: Array<{ sectionId: string; headingPath: string[]; text: string }>,
  options?: { maxTokens?: number; overlapSentences?: number }
): ChunkInput[] {
  const maxTokens = options?.maxTokens || 400;
  const overlap = options?.overlapSentences ?? 1;
  const out: ChunkInput[] = [];
  for (const section of sections) {
    let ordinal = 0;
    let carry: string[] = [];
    const push = (text: string, structured: boolean) => {
      const t = text.trim();
      if (!t) return;
      out.push({ sectionId: section.sectionId, headingPath: section.headingPath, ordinalInSection: ordinal++, text: t, tokenCount: estimateTokens(t), structured });
    };
    for (const block of sectionBlocks(section.text)) {
      if (block.structured) {
        // Atomic: an oversized table/code block becomes its own chunk.
        if (carry.length) {
          push(carry.join(" "), false);
          carry = [];
        }
        push(block.text, true);
        continue;
      }
      for (const sentence of splitSentences(block.text)) {
        const trial = [...carry, sentence].join(" ");
        if (estimateTokens(trial) > maxTokens && carry.length) {
          push(carry.join(" "), false);
          carry = carry.slice(-overlap);
        }
        carry.push(sentence);
        if (estimateTokens(carry.join(" ")) > maxTokens * 1.5) {
          push(carry.join(" "), false);
          carry = [];
        }
      }
    }
    if (carry.length) push(carry.join(" "), false);
  }
  return out;
}

// ---- Chat routing (cheap-first, deterministic heuristics) ----

export type RouteAction = "conversational_reply" | "retrieve" | "outside_files";

const CONVERSATIONAL_PATTERN = /^(hi|hii+|hello|hey|yo|thanks|thank you|thx|bye|goodbye|ok|okay|got it|great|perfect|nice|cool)[!.?…\s]*$/i;
const OFF_TOPIC_HINTS = /\b(weather|forecast|rain|recipe|cook|cooking|football|soccer|basketball|match score|lottery|horoscope|stock price|bitcoin price|birthday|joke|movie|netflix|flight|hotel)\b/i;
const SESSION_WIDE_PATTERN = /\b(summariz(e|ing|ation)?\b.{0,30}\b(all|everything|every|entire|whole|files|documents|corpus)\b|\bwhat\b.{0,30}\b(these|those|the|my)\b.{0,20}\b(files|documents|docs)\b.{0,20}\b(about|cover|contain)\b|\bwhat\s+(?:is|are|['’]s)\s+(?:this|it|these|those|the\s+(?:files?|documents?|docs?))(?:\s+\w+){0,3}\s+about\b|\boverview\b.{0,20}\b(of\b.{0,20})?(these|those|the|my|all)\b|\blist\b.{0,20}\b(all|every)\b.{0,20}\b(headings|sections|topics|files|documents)\b)/i;

export function isSessionWideAsk(text: string): boolean {
  return SESSION_WIDE_PATTERN.test((text || "").trim());
}

const POLITENESS_PATTERN = /\b(please|can you|could you|would you|tell me|show me|i want to know|i'd like to know)\b/gi;

/** Compact rewritten search query: strip politeness + punctuation. */
export function rewriteQuery(text: string): string {
  return (text || "")
    .replace(POLITENESS_PATTERN, " ")
    .replace(/[?!.…]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function routeMessageHeuristic(text: string, sessionTermSet: Set<string>): { action: RouteAction; query: string } {
  const trimmed = (text || "").trim();
  if (!trimmed) return { action: "conversational_reply", query: "" };
  if (trimmed.length < 40 && CONVERSATIONAL_PATTERN.test(trimmed)) {
    return { action: "conversational_reply", query: trimmed };
  }
  const query = rewriteQuery(trimmed);
  if (OFF_TOPIC_HINTS.test(trimmed)) {
    // Off-topic only when nothing in the session echoes the terms.
    const terms = meaningfulQueryTerms(trimmed);
    const overlaps = terms.some((t) => sessionTermSet.has(t));
    if (!overlaps) return { action: "outside_files", query };
  }
  return { action: "retrieve", query: query || trimmed };
}

// ---- Groundedness gate ----

export function gateDecision(query: string, bestSemantic: number, retrievedTexts: string[], bestLexical = 0): { refused: boolean; reason?: string } {
  const terms = meaningfulQueryTerms(query);
  const haystack = retrievedTexts.join("\n").toLowerCase();
  const literalHits = terms.filter((t) => haystack.includes(t)).length;
  // Semantic vectors can be unavailable or from a different embedding space
  // than the current Settings selection. A strong lexical hit is still valid
  // evidence and must not be rejected by the hallucination guard.
  if (bestSemantic < 0.08 && bestLexical < 0.2 && literalHits === 0) {
    return { refused: true, reason: "no semantic or lexical evidence matched the question" };
  }
  return { refused: false };
}

// ---- Citation coverage (structural, no extra model call) ----

export type CitationCoverageEvaluation = {
  citationCoverage: number;
  verdict: "grounded" | "partial" | "ungrounded";
  issues: string[];
};

function coverageSentences(answer: string): string[] {
  // Code blocks, tables and headings are not prose claims; drop them before
  // splitting so formatting noise doesn't dilute the coverage ratio. A final
  // bibliography is also excluded: references there do not support a claim
  // unless the claim itself carries the marker.
  const lines = (answer || "").split(/\r?\n/);
  const bibliographyStart = lines.findIndex((line) => /^\s*(?:#{1,6}\s*)?(?:sources|references|citations)(?:\s*[:：—–-]|\s+\[S\d+\]|\s*$)/i.test(line));
  const claimText = (bibliographyStart < 0 ? lines : lines.slice(0, bibliographyStart)).join("\n");
  const prose = claimText
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*\|.*\|\s*$/gm, " ")
    .replace(/^\s*#{1,6}\s.*$/gm, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!prose) return [];
  const protected_ = prose.replace(/\b(e\.g|i\.e|vs|etc|Mr|Mrs|Ms|Dr|Fig|Eq|Sec|Ch)\./gi, (m) => m.replace(/\./g, "\u0001"));
  return protected_
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.replace(/\u0001/g, ".").trim())
    .filter(Boolean);
}

/**
 * Structural check of how well an answer's claims are tied to its citations:
 * every [Sn] marker must resolve to a registered passage, and coverage is the
 * share of prose sentences carrying at least one marker. This measures
 * citation discipline — it cannot verify that a claim is true, only that it
 * is anchored.
 */
export function evaluateCitationCoverage(answer: string, registeredCount: number): CitationCoverageEvaluation {
  const issues: string[] = [];
  const sentences = coverageSentences(answer);
  const markerRe = /\[S(\d+)\]/g;
  const citedMarkers = new Set<number>();
  let unresolved = 0;
  let match: RegExpExecArray | null;
  while ((match = markerRe.exec(answer || ""))) {
    const n = Number(match[1]);
    if (n < 1 || n > registeredCount) {
      unresolved++;
    }
  }
  if (unresolved > 0) issues.push(`${unresolved} citation marker${unresolved === 1 ? "" : "s"} point past the retrieved passages`);
  const citedSentences = sentences.filter((sentence) => {
    const sentenceMarkers = sentence.matchAll(/\[S(\d+)\]/g);
    let hasResolvedMarker = false;
    for (const marker of sentenceMarkers) {
      const n = Number(marker[1]);
      if (n >= 1 && n <= registeredCount) {
        citedMarkers.add(n);
        hasResolvedMarker = true;
      }
    }
    return hasResolvedMarker;
  }).length;
  const coverage = sentences.length ? citedSentences / sentences.length : citedMarkers.size > 0 ? 1 : 0;
  if (!citedMarkers.size) issues.push("answer contains no [Sn] citation markers attached to prose claims that resolve to retrieved passages");
  else if (coverage < 0.6) issues.push(`only ${Math.round(coverage * 100)}% of sentences carry a citation marker`);
  let verdict: CitationCoverageEvaluation["verdict"];
  if (coverage >= 0.6 && !unresolved && citedMarkers.size) verdict = "grounded";
  else if (citedMarkers.size && (coverage >= 0.2 || citedMarkers.size >= 2)) verdict = "partial";
  else verdict = "ungrounded";
  return { citationCoverage: Math.round(coverage * 100) / 100, verdict, issues };
}

// ---- Page anchoring (Phase 4: page-anchored citations) ----
// Parsers that know page boundaries (PDF text pages, LlamaParse pages, PPTX
// slides) embed a zero-width marker token at each boundary. Ingestion splits
// the marker-free text out for chunking (so chunk IDs stay identical to
// pre-anchor behavior) and records a page map; each chunk stores the page its
// text starts on, and citations carry it so "page 7" survives all the way to
// the UI chip. NUL-delimited tokens never surface in user-visible text.

export const PAGE_MARK_RE = /\u0000P(\d+)\u0000/g;

export function pageMark(page: number): string {
  return `\u0000P${page}\u0000`;
}

export function stripPageMarks(text: string): string {
  return (text || "").replace(PAGE_MARK_RE, "");
}

export type PageMap = Array<{ start: number; page: number }>;

/**
 * Split markdown containing page marks into the mark-free text (identical to
 * the input when no marks exist — chunk content hashes therefore stay
 * stable) plus a page map of start offsets INTO THAT TEXT.
 */
export function extractPageMap(markdWithMarks: string): { text: string; pageMap: PageMap } {
  const pageMap: PageMap = [{ start: 0, page: 1 }];
  let out = "";
  let last = 0;
  PAGE_MARK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PAGE_MARK_RE.exec(markdWithMarks))) {
    out += markdWithMarks.slice(last, m.index);
    pageMap.push({ start: out.length, page: Number(m[1]) });
    last = m.index + m[0].length;
  }
  out += markdWithMarks.slice(last);
  return { text: out, pageMap };
}

/** Page whose segment contains `index` (binary search over the page map). */
export function pageAt(pageMap: PageMap, index: number): number | undefined {
  if (!pageMap.length || index < 0) return undefined;
  let lo = 0;
  let hi = pageMap.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pageMap[mid].start <= index) lo = mid;
    else hi = mid - 1;
  }
  return pageMap[lo].page;
}

// ---- Citations (shared by the chat pipeline and the generators) ----

export type NotebookCitationLike = {
  index: number;
  sourceId: string;
  sourceName: string;
  chunkId: string;
  heading: string;
  excerpt: string;
  snippet: string;
  score: number;
  verified?: boolean;
  /** 1-based source page/slide when the parser knows page boundaries. */
  page?: number;
};

/** Ranked passages → numbered citation list. Retrieval citations are always
 *  `verified: true` (they came from the index, not a positional fallback). */
export function toCitations(results: Array<{ sourceId: string; sourceName: string; chunkId: string; headingPath: string[]; text: string; final: number; page?: number }>): NotebookCitationLike[] {
  return results.map((r, i) => ({
    index: i + 1,
    sourceId: r.sourceId,
    sourceName: r.sourceName,
    chunkId: r.chunkId,
    heading: r.headingPath.join(" › ") || r.sourceName,
    excerpt: r.text.slice(0, 400),
    snippet: r.text.replace(/\s+/g, " ").trim().slice(0, 200),
    score: Number(r.final.toFixed(4)),
    verified: true,
    ...(typeof r.page === "number" ? { page: r.page } : {}),
  }));
}

/** Short unique ID for generated artifacts (quiz ids, card ids, notes…).
 *  Time+random is enough here: IDs are only correlated within one session,
 *  and stable content-addressed IDs (uuid5 above) cover everything else. */
export { uid } from "./uid.js";

/** [Sn] markers the model echoed back, deduped and capped like the UI shows them. */
export function parseCitationRefs(text: string): number[] {
  const out: number[] = [];
  const re = /\[S(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text || ""))) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out.slice(0, 4);
}

export function citationByIndex(citations: NotebookCitationLike[], index: number): NotebookCitationLike | undefined {
  return citations.find((c) => c.index === index);
}

/**
 * Wires a generated item (question, card, node) to its sources: markers the
 * model actually echoed are verified citations; when it echoed none, the
 * positional fallback keeps every item traceable — an unverified guess the
 * UI renders dimmed.
 */
export function attachCitations(text: string, citations: NotebookCitationLike[], fallbackPosition: number): NotebookCitationLike[] {
  const linked = parseCitationRefs(text)
    .map((n) => citationByIndex(citations, n))
    .filter((c): c is NotebookCitationLike => Boolean(c));
  const fallbackCite = citations[fallbackPosition % Math.max(1, citations.length)];
  const linkedCitations = linked.map((c) => ({ ...c, verified: true }));
  const fallbackCitations = fallbackCite ? [{ ...fallbackCite, verified: false }] : [];
  return (linkedCitations.length ? linkedCitations : fallbackCitations).slice(0, 2);
}


/**
 * Like composeContextBlock but also returns which input chunk indices were
 * kept. [Sn] markers are numbered contiguously over KEPT chunks only, so the
 * markers the model sees line up with the final citation list — previously a
 * deduped-dropped or over-budget chunk left a gap and every later marker
 * pointed one passage off.
 */
export function composeContextBlockIndexed(
  chunks: Array<{ headingPath: string[]; text: string; summary?: string }>,
  maxChars = 12000
): { block: string; keptIndices: number[] } {
  const seen = new Set<string>();
  const parts: string[] = [];
  const keptIndices: number[] = [];
  let used = 0;
  chunks.forEach((chunk, i) => {
    const key = sha256Hex(chunk.text).slice(0, 16);
    if (seen.has(key)) return;
    seen.add(key);
    const head = `[S${keptIndices.length + 1}] ${(chunk.headingPath || []).join(" › ") || "Document"}`;
    const summary = chunk.summary ? `\nSection summary: ${chunk.summary}` : "";
    const block = `${head}\n${chunk.text.slice(0, 1800)}${summary}`;
    if (used + block.length > maxChars && parts.length > 0) return;
    parts.push(block);
    keptIndices.push(i);
    used += block.length;
  });
  return { block: parts.join("\n\n"), keptIndices };
}

export function composeContextBlock(
  chunks: Array<{ headingPath: string[]; text: string; summary?: string }>,
  maxChars = 12000
): string {
  return composeContextBlockIndexed(chunks, maxChars).block;
}
