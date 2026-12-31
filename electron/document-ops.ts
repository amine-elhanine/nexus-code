// Document manipulation primitives for the Marketplace app plugins.
//
// Pure Node (no Electron imports) so the tools and unit tests can load it.
// Handles the local file formats of the document app plugins:
//  - Presentations (.pptx): inspect slides/notes, find/replace text, delete slides
//  - Documents (.docx): inspect paragraphs, find/replace text, append paragraphs
//  - Spreadsheets (.xlsx/.csv/.tsv): inspect sheets, update cells, delete rows

import { promises as fs } from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import ExcelJS from "exceljs";

// ── XML helpers ────────────────────────────────────────────────────────────

function decodeXmlText(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function encodeXmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Find/replace inside an OOXML paragraph chunk. Handles matches inside a single
 * `<x:t>` run and matches split across consecutive runs within the paragraph
 * (replacement lands in the first matched run; remaining matched runs are
 * cleared). Formatting of the first run is preserved.
 */
function replaceTextInParagraphChunk(
  chunk: string,
  prefix: "a" | "w",
  find: string,
  replace: string
): { chunk: string; count: number } {
  if (!find) return { chunk, count: 0 };
  const tagRe = new RegExp(`(<${prefix}:t(?:\\s[^>]*)?>)([\\s\\S]*?)(</${prefix}:t>)`, "g");
  const matches: Array<{ start: number; end: number; open: string; text: string; close: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(chunk))) {
    matches.push({ start: m.index, end: m.index + m[0].length, open: m[1], text: m[2], close: m[3] });
  }
  if (!matches.length) return { chunk, count: 0 };

  const textPieces = matches.map((entry) => decodeXmlText(entry.text));
  const fullText = textPieces.join("");
  const indices: number[] = [];
  let searchFrom = 0;
  while (true) {
    const idx = fullText.indexOf(find, searchFrom);
    if (idx === -1) break;
    indices.push(idx);
    searchFrom = idx + find.length;
  }
  if (!indices.length) return { chunk, count: 0 };

  const pieceStarts: number[] = [];
  let acc = 0;
  for (const piece of textPieces) {
    pieceStarts.push(acc);
    acc += piece.length;
  }
  const occurrences = indices.map((idx) => {
    const endIdx = idx + find.length;
    let sp = 0;
    while (sp < pieceStarts.length - 1 && pieceStarts[sp] + textPieces[sp].length <= idx) sp++;
    let ep = sp;
    while (ep < pieceStarts.length - 1 && pieceStarts[ep] + textPieces[ep].length < endIdx) ep++;
    return { sp, so: idx - pieceStarts[sp], ep, eo: endIdx - pieceStarts[ep] };
  });

  const pieces = [...textPieces];
  for (let k = occurrences.length - 1; k >= 0; k--) {
    const { sp, so, ep, eo } = occurrences[k];
    if (sp === ep) {
      pieces[sp] = pieces[sp].slice(0, so) + replace + pieces[sp].slice(eo);
    } else {
      const prefixPart = pieces[sp].slice(0, so);
      const suffixPart = pieces[ep].slice(eo);
      pieces[sp] = prefixPart + replace;
      for (let j = sp + 1; j < ep; j++) pieces[j] = "";
      pieces[ep] = suffixPart;
    }
  }

  let out = "";
  let cursor = 0;
  matches.forEach((entry, i) => {
    out += chunk.slice(cursor, entry.start);
    out += entry.open + encodeXmlText(pieces[i]) + entry.close;
    cursor = entry.end;
  });
  out += chunk.slice(cursor);
  return { chunk: out, count: occurrences.length };
}

function replaceTextInDocumentXml(
  xml: string,
  prefix: "a" | "w",
  find: string,
  replace: string
): { xml: string; count: number } {
  const paragraphRe = new RegExp(`<${prefix}:p(?:\\s[^>]*)?>[\\s\\S]*?</${prefix}:p>`, "g");
  let out = "";
  let cursor = 0;
  let count = 0;
  let m: RegExpExecArray | null;
  while ((m = paragraphRe.exec(xml))) {
    const paragraph = m[0];
    const res = replaceTextInParagraphChunk(paragraph, prefix, find, replace);
    out += xml.slice(cursor, m.index) + res.chunk;
    cursor = m.index + paragraph.length;
    count += res.count;
    if (m.index === paragraphRe.lastIndex) paragraphRe.lastIndex++;
  }
  out += xml.slice(cursor);
  return { xml: out, count };
}

function extractParagraphTexts(xml: string): string[] {
  const out: string[] = [];
  const pRe = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g;
  let m: RegExpExecArray | null;
  while ((m = pRe.exec(xml))) {
    const runs = [...m[1].matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map((r) => decodeXmlText(r[1]));
    const text = runs.join("").trim();
    if (text) out.push(text);
  }
  return out;
}

async function writeZipFile(filePath: string, zip: JSZip): Promise<void> {
  const buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
  await fs.writeFile(tmp, buffer);
  await fs.rename(tmp, filePath).catch(async () => {
    // Windows occasionally refuses rename over an open file; fall back to a
    // direct write so the operation still lands.
    await fs.writeFile(filePath, buffer);
    await fs.unlink(tmp).catch(() => undefined);
  });
}

// ── PowerPoint (.pptx) ─────────────────────────────────────────────────────

export type PptxSlideInfo = {
  index: number;
  title: string;
  paragraphs: string[];
  notes: string[];
};

export type PptxInspection = {
  slideCount: number;
  widthEmu?: number;
  heightEmu?: number;
  slides: PptxSlideInfo[];
};

function parseRels(xml: string): Array<{ id: string; type?: string; target: string }> {
  const rels: Array<{ id: string; type?: string; target: string }> = [];
  for (const m of xml.matchAll(/<Relationship\b[^>]*\/?>/g)) {
    const tag = m[0];
    const id = tag.match(/\bId="([^"]+)"/)?.[1];
    const target = tag.match(/\bTarget="([^"]+)"/)?.[1];
    const type = tag.match(/\bType="([^"]+)"/)?.[1];
    if (id && target) rels.push({ id, target, type });
  }
  return rels;
}

function resolvePptxTarget(target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  return path.posix.normalize(path.posix.join("ppt", target));
}

async function pptxSlidePaths(zip: JSZip): Promise<string[]> {
  const pres = await zip.file("ppt/presentation.xml")?.async("string");
  const relsXml = await zip.file("ppt/_rels/presentation.xml.rels")?.async("string");
  const paths: string[] = [];
  if (pres && relsXml) {
    const relById = new Map(parseRels(relsXml).map((rel) => [rel.id, rel]));
    for (const m of pres.matchAll(/<p:sldId\b[^>]*>/g)) {
      const rid = m[0].match(/\br:id="([^"]+)"/)?.[1];
      if (!rid) continue;
      const rel = relById.get(rid);
      if (!rel) continue;
      const target = resolvePptxTarget(rel.target);
      if (zip.file(target)) paths.push(target);
    }
  }
  if (!paths.length) {
    const names = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name));
    names.sort((a, b) => parseInt(a.match(/slide(\d+)/i)![1], 10) - parseInt(b.match(/slide(\d+)/i)![1], 10));
    paths.push(...names);
  }
  return paths;
}

export async function inspectPptx(filePath: string): Promise<PptxInspection> {
  const buffer = await fs.readFile(filePath);
  const zip = await JSZip.loadAsync(buffer);
  const presXml = await zip.file("ppt/presentation.xml")?.async("string");
  const sldSz = presXml?.match(/<p:sldSz\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/);
  const slidePaths = await pptxSlidePaths(zip);
  const slides: PptxSlideInfo[] = [];
  for (let i = 0; i < slidePaths.length; i++) {
    const slidePath = slidePaths[i];
    const xml = await zip.file(slidePath)?.async("string") || "";
    const paragraphs = extractParagraphTexts(xml);
    let notes: string[] = [];
    const base = path.posix.basename(slidePath);
    const relsFile = await zip.file(`ppt/slides/_rels/${base}.rels`)?.async("string");
    if (relsFile) {
      const notesRel = parseRels(relsFile).find((rel) => (rel.type || "").toLowerCase().includes("notesslide"));
      if (notesRel) {
        const target = notesRel.target.startsWith("/")
          ? notesRel.target.replace(/^\/+/, "")
          : path.posix.normalize(path.posix.join("ppt/slides", notesRel.target));
        const notesXml = await zip.file(target)?.async("string");
        if (notesXml) notes = extractParagraphTexts(notesXml);
      }
    }
    slides.push({ index: i + 1, title: paragraphs[0] || "", paragraphs, notes });
  }
  return {
    slideCount: slides.length,
    ...(sldSz ? { widthEmu: Number(sldSz[1]), heightEmu: Number(sldSz[2]) } : {}),
    slides,
  };
}

export async function updatePptxText(
  filePath: string,
  options: { find: string; replace?: string; slide?: number }
): Promise<{ replacements: number; slides: number[] }> {
  if (!options.find) throw new Error("Text to find is required.");
  const zip = await JSZip.loadAsync(await fs.readFile(filePath));
  const slidePaths = await pptxSlidePaths(zip);
  if (options.slide !== undefined) {
    if (!Number.isInteger(options.slide) || options.slide < 1 || options.slide > slidePaths.length) {
      throw new Error(`Slide ${options.slide} is out of range (1-${slidePaths.length}).`);
    }
  }
  let replacements = 0;
  const changed: number[] = [];
  for (let i = 0; i < slidePaths.length; i++) {
    if (options.slide !== undefined && i + 1 !== options.slide) continue;
    const slidePath = slidePaths[i];
    const xml = await zip.file(slidePath)?.async("string");
    if (!xml) continue;
    const res = replaceTextInDocumentXml(xml, "a", options.find, options.replace ?? "");
    if (res.count > 0) {
      zip.file(slidePath, res.xml);
      replacements += res.count;
      changed.push(i + 1);
    }
  }
  if (replacements > 0) await writeZipFile(filePath, zip);
  return { replacements, slides: changed };
}

export async function deletePptxSlide(
  filePath: string,
  slideNumber: number
): Promise<{ slideCount: number }> {
  const zip = await JSZip.loadAsync(await fs.readFile(filePath));
  const slidePaths = await pptxSlidePaths(zip);
  if (!Number.isInteger(slideNumber) || slideNumber < 1 || slideNumber > slidePaths.length) {
    throw new Error(`Slide ${slideNumber} is out of range (1-${slidePaths.length}).`);
  }
  if (slidePaths.length <= 1) throw new Error("Cannot delete the only slide in the presentation.");
  const presFile = zip.file("ppt/presentation.xml");
  const relsFile = zip.file("ppt/_rels/presentation.xml.rels");
  if (!presFile || !relsFile) throw new Error("Invalid presentation package: missing presentation.xml.");
  let presXml = await presFile.async("string");
  let relsXml = await relsFile.async("string");
  const sldTags = [...presXml.matchAll(/<p:sldId\b[^>]*(?:\/>|>[\s\S]*?<\/p:sldId>)/g)].map((m) => m[0]);
  const targetTag = sldTags[slideNumber - 1];
  if (!targetTag) throw new Error(`Could not locate slide ${slideNumber} in presentation.xml.`);
  const removedPath = slidePaths[slideNumber - 1];
  let removedRid = targetTag.match(/\br:id="([^"]+)"/)?.[1];
  if (!removedRid) {
    removedRid = parseRels(relsXml).find((rel) => resolvePptxTarget(rel.target) === removedPath)?.id;
  }
  presXml = presXml.replace(targetTag, "");
  if (removedRid) {
    const relRe = new RegExp(`<Relationship\\b[^>]*\\bId="${removedRid}"[^>]*/?>\\s*`);
    relsXml = relsXml.replace(relRe, "");
  }
  zip.file("ppt/presentation.xml", presXml);
  zip.file("ppt/_rels/presentation.xml.rels", relsXml);
  zip.remove(removedPath);
  const relsPath = path.posix.join(path.posix.dirname(removedPath), "_rels", `${path.posix.basename(removedPath)}.rels`);
  zip.remove(relsPath);
  const contentTypes = zip.file("[Content_Types].xml");
  if (contentTypes) {
    const escaped = removedPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const ctRe = new RegExp(`<Override\\b[^>]*PartName="/${escaped}"[^>]*/?>\\s*`);
    zip.file("[Content_Types].xml", (await contentTypes.async("string")).replace(ctRe, ""));
  }
  await writeZipFile(filePath, zip);
  return { slideCount: slidePaths.length - 1 };
}

// ── Word (.docx) ───────────────────────────────────────────────────────────

export type DocxParagraph = { index: number; text: string; style?: string };
export type DocxInspection = { paragraphs: DocxParagraph[]; text: string; wordCount: number };

export async function inspectDocx(filePath: string): Promise<DocxInspection> {
  const zip = await JSZip.loadAsync(await fs.readFile(filePath));
  const xml = await zip.file("word/document.xml")?.async("string");
  if (!xml) throw new Error("Invalid .docx file: word/document.xml is missing.");
  const paragraphs: DocxParagraph[] = [];
  const pRe = /<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
  let m: RegExpExecArray | null;
  while ((m = pRe.exec(xml))) {
    const inner = m[0];
    const style = inner.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/i)?.[1];
    const text = [...inner.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
      .map((r) => decodeXmlText(r[1]))
      .join("")
      .trim();
    if (text) {
      paragraphs.push({ index: paragraphs.length + 1, text, ...(style ? { style } : {}) });
    }
  }
  const fullText = paragraphs.map((p) => p.text).join("\n");
  return {
    paragraphs,
    text: fullText,
    wordCount: fullText.split(/\s+/).filter(Boolean).length,
  };
}

export async function replaceDocxText(
  filePath: string,
  options: { find: string; replace?: string }
): Promise<{ replacements: number }> {
  if (!options.find) throw new Error("Text to find is required.");
  const zip = await JSZip.loadAsync(await fs.readFile(filePath));
  const xml = await zip.file("word/document.xml")?.async("string");
  if (!xml) throw new Error("Invalid .docx file: word/document.xml is missing.");
  const res = replaceTextInDocumentXml(xml, "w", options.find, options.replace ?? "");
  if (res.count > 0) {
    zip.file("word/document.xml", res.xml);
    await writeZipFile(filePath, zip);
  }
  return { replacements: res.count };
}

export async function appendDocxText(
  filePath: string,
  options: { text: string }
): Promise<{ paragraphsAdded: number }> {
  const text = String(options.text ?? "");
  if (!text.trim()) throw new Error("Text to append is required.");
  const zip = await JSZip.loadAsync(await fs.readFile(filePath));
  let xml = await zip.file("word/document.xml")?.async("string");
  if (!xml) throw new Error("Invalid .docx file: word/document.xml is missing.");
  if (!xml.includes("<w:body>") && !/<w:body\s/.test(xml)) throw new Error("Invalid .docx file: missing body.");
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const paragraphsXml = lines.map((rawLine) => {
    const line = rawLine.replace(/\s+$/, "");
    if (!line.trim()) return "<w:p/>";
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      return `<w:p><w:pPr><w:pStyle w:val="Heading${heading[1].length}"/></w:pPr><w:r><w:t xml:space="preserve">${encodeXmlText(heading[2])}</w:t></w:r></w:p>`;
    }
    const bullet = line.match(/^[-*]\s+(.*)$/);
    if (bullet) {
      return `<w:p><w:r><w:t xml:space="preserve">• ${encodeXmlText(bullet[1])}</w:t></w:r></w:p>`;
    }
    return `<w:p><w:r><w:t xml:space="preserve">${encodeXmlText(line)}</w:t></w:r></w:p>`;
  }).join("");
  const sectIdx = xml.lastIndexOf("<w:sectPr");
  if (sectIdx >= 0) {
    xml = xml.slice(0, sectIdx) + paragraphsXml + xml.slice(sectIdx);
  } else {
    xml = xml.replace(/<\/w:body>/, `${paragraphsXml}</w:body>`);
  }
  zip.file("word/document.xml", xml);
  await writeZipFile(filePath, zip);
  return { paragraphsAdded: lines.length };
}

// ── Spreadsheets (.xlsx / .csv / .tsv) ─────────────────────────────────────

export type SpreadsheetSheet = {
  name: string;
  rowCount: number;
  columnCount: number;
  rows: Array<Array<string | number | null>>;
};
export type SpreadsheetInspection = {
  sheets: SpreadsheetSheet[];
  activeSheet?: string;
  sheetNames: string[];
};

function spreadsheetExtension(filePath: string): string {
  return path.extname(filePath).toLowerCase();
}

function parseDelimited(text: string, delimiter: string): string[][] {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          cell += '"';
          i++;
        } else inQuotes = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function serializeDelimited(rows: Array<Array<string | number | null>>, delimiter: string): string {
  return rows
    .map((row) =>
      row
        .map((cell) => {
          const text = cell === null || cell === undefined ? "" : String(cell);
          return /["\n\r]|[,;\t]/.test(text) || text.includes(delimiter)
            ? `"${text.replace(/"/g, '""')}"`
            : text;
        })
        .join(delimiter)
    )
    .join("\n") + "\n";
}

function coerceExcelCell(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.richText)) {
      return (obj.richText as Array<{ text?: string }>).map((part) => part.text || "").join("");
    }
    if ("result" in obj) return coerceExcelCell(obj.result);
    if ("text" in obj) return coerceExcelCell(obj.text);
    if (typeof obj.error === "string") return obj.error;
    if (typeof obj.hyperlink === "string") return obj.hyperlink;
  }
  return String(value);
}

async function readCsvRows(filePath: string): Promise<string[][]> {
  const text = await fs.readFile(filePath, "utf8");
  const delimiter = spreadsheetExtension(filePath) === ".tsv" ? "\t" : ",";
  return parseDelimited(text, delimiter);
}

function parseCellRef(cellRef: string): { row: number; col: number; normalized: string } {
  const m = String(cellRef || "").trim().match(/^([A-Za-z]+)\s*(\d+)$/);
  if (!m) throw new Error(`Invalid cell reference "${cellRef}". Use A1-style coordinates like "B4".`);
  const colLetters = m[1].toUpperCase();
  let col = 0;
  for (const ch of colLetters) col = col * 26 + (ch.charCodeAt(0) - 64);
  const row = parseInt(m[2], 10);
  if (row < 1 || col < 1) throw new Error(`Invalid cell reference "${cellRef}".`);
  return { row, col, normalized: `${colLetters}${row}` };
}

function pickSheet<T extends { name: string }>(sheets: T[], requested?: string, fileLabel = ""): T | null {
  if (!sheets.length) return null;
  if (!requested || !requested.trim()) return sheets[0];
  const wanted = requested.trim().toLowerCase();
  const found = sheets.find((sheet) => sheet.name.toLowerCase() === wanted);
  if (found) return found;
  const names = sheets.map((sheet) => sheet.name).join(", ");
  throw new Error(`Sheet "${requested}" not found${fileLabel ? ` in ${fileLabel}` : ""}. Available sheets: ${names}`);
}

export async function inspectSpreadsheet(
  filePath: string,
  options: { sheet?: string; maxRows?: number; maxColumns?: number } = {}
): Promise<SpreadsheetInspection> {
  const ext = spreadsheetExtension(filePath);
  const maxRows = Math.min(Math.max(options.maxRows ?? 60, 1), 500);
  const maxColumns = Math.min(Math.max(options.maxColumns ?? 30, 1), 100);
  if (ext === ".csv" || ext === ".tsv") {
    const rows = await readCsvRows(filePath);
    const columnCount = Math.max(0, ...rows.map((row) => row.length));
    const preview = rows.slice(0, maxRows).map((row) => row.slice(0, maxColumns));
    const sheet: SpreadsheetSheet = {
      name: "Sheet1",
      rowCount: rows.length,
      columnCount,
      rows: preview,
    };
    return { sheets: [sheet], activeSheet: sheet.name, sheetNames: [sheet.name] };
  }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const worksheets = workbook.worksheets;
  if (!worksheets.length) return { sheets: [], sheetNames: [] };
  const selected = pickSheet(
    worksheets.map((ws, i) => ({ name: ws.name, ws, index: i })),
    options.sheet,
    path.basename(filePath)
  )!;
  const rowCount = selected.ws.rowCount || 0;
  const columnCount = selected.ws.columnCount || 0;
  const rows: Array<Array<string | number | null>> = [];
  const limit = Math.min(rowCount, maxRows);
  for (let r = 1; r <= limit; r++) {
    const row = selected.ws.getRow(r);
    const values = Array.isArray(row.values) ? row.values : [];
    const out: Array<string | number | null> = [];
    for (let c = 1; c <= Math.min(columnCount, maxColumns); c++) {
      out.push(coerceExcelCell(values[c]));
    }
    rows.push(out);
  }
  const sheetNames = worksheets.map((ws) => ws.name);
  const sheet: SpreadsheetSheet = {
    name: selected.name,
    rowCount,
    columnCount,
    rows,
  };
  if (options.sheet && selected.name !== worksheets[0].name) {
    return { sheets: [sheet], activeSheet: sheet.name, sheetNames };
  }
  return { sheets: [sheet], activeSheet: sheet.name, sheetNames };
}

export async function updateXlsxCell(
  filePath: string,
  options: { sheet?: string; cell: string; value: string | number | null }
): Promise<{ sheet: string; cell: string; previous: string | number | null; value: string | number | null }> {
  const ref = parseCellRef(options.cell);
  const ext = spreadsheetExtension(filePath);
  if (ext === ".csv" || ext === ".tsv") {
    const delimiter = ext === ".tsv" ? "\t" : ",";
    const rows = await readCsvRows(filePath);
    while (rows.length < ref.row) rows.push([]);
    const targetRow = rows[ref.row - 1];
    while (targetRow.length < ref.col) targetRow.push("");
    const previous = targetRow[ref.col - 1] ?? "";
    targetRow[ref.col - 1] = options.value === null ? "" : String(options.value);
    await fs.writeFile(filePath, serializeDelimited(rows, delimiter), "utf8");
    return { sheet: "Sheet1", cell: ref.normalized, previous, value: options.value };
  }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const selected = pickSheet(
    workbook.worksheets.map((ws) => ({ name: ws.name, ws })),
    options.sheet,
    path.basename(filePath)
  );
  if (!selected) throw new Error("The workbook has no sheets.");
  const cellObj = selected.ws.getCell(ref.normalized);
  const previous = coerceExcelCell(cellObj.value);
  cellObj.value = options.value === null ? null : options.value;
  const buffer = await workbook.xlsx.writeBuffer();
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
  await fs.writeFile(tmp, Buffer.from(buffer as ArrayBuffer));
  await fs.rename(tmp, filePath).catch(async () => {
    await fs.writeFile(filePath, Buffer.from(buffer as ArrayBuffer));
    await fs.unlink(tmp).catch(() => undefined);
  });
  return { sheet: selected.name, cell: ref.normalized, previous, value: options.value };
}

export async function deleteXlsxRow(
  filePath: string,
  options: { sheet?: string; row: number }
): Promise<{ sheet: string; row: number; rowCount: number }> {
  if (!Number.isInteger(options.row) || options.row < 1) {
    throw new Error(`Row must be a positive integer (got ${options.row}).`);
  }
  const ext = spreadsheetExtension(filePath);
  if (ext === ".csv" || ext === ".tsv") {
    const delimiter = ext === ".tsv" ? "\t" : ",";
    const rows = await readCsvRows(filePath);
    if (options.row > rows.length) throw new Error(`Row ${options.row} is out of range (1-${rows.length}).`);
    rows.splice(options.row - 1, 1);
    await fs.writeFile(filePath, serializeDelimited(rows, delimiter), "utf8");
    return { sheet: "Sheet1", row: options.row, rowCount: rows.length };
  }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const selected = pickSheet(
    workbook.worksheets.map((ws) => ({ name: ws.name, ws })),
    options.sheet,
    path.basename(filePath)
  );
  if (!selected) throw new Error("The workbook has no sheets.");
  const rowCount = selected.ws.rowCount || 0;
  if (options.row > rowCount) throw new Error(`Row ${options.row} is out of range (1-${rowCount}).`);
  selected.ws.spliceRows(options.row, 1);
  const buffer = await workbook.xlsx.writeBuffer();
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
  await fs.writeFile(tmp, Buffer.from(buffer as ArrayBuffer));
  await fs.rename(tmp, filePath).catch(async () => {
    await fs.writeFile(filePath, Buffer.from(buffer as ArrayBuffer));
    await fs.unlink(tmp).catch(() => undefined);
  });
  return { sheet: selected.name, row: options.row, rowCount: Math.max(0, rowCount - 1) };
}
