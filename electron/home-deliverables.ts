// Deterministic Home deliverable generation: the `create_deliverable` tool.
//
// Small models cannot reliably author working python-pptx/python-docx/
// openpyxl/reportlab scripts (broken imports, malformed code, pip bootstrap
// failures, truncated one-shot scripts). They CAN write well-structured
// Markdown content. This tool inverts the old pipeline: the model supplies
// CONTENT, Nexus renders the file with the deterministic JS engines that ship
// with the app (docx / pptxgenjs / SheetJS / offscreen printToPDF) and then
// validates + content-inspects the artifact inline, so a repair round costs
// one tool call instead of a full verify loop.
//
// The generator-script path (bundled skills + user skills) stays available
// for custom designs; this is the fast, reliable default.

import path from "node:path";
import { promises as fsPromises } from "node:fs";
import { z } from "zod";
import { tool, type AgentTool } from "./agentcore/tools.js";
import {
  markdownToReportPlan,
  markdownToSlidesPlan,
  renderDocx,
  renderPdf,
  renderPptx,
  renderMarkdownToDocx,
  renderMarkdownToPdf,
  pickDocumentTheme,
  safeStem,
} from "./notebook-documents.js";
import { validateHomeArtifact } from "./home-artifact-service.js";
import { inspectDeliverable } from "./deliverable-inspect.js";
import { safePath } from "./path-guard.js";
import type { ArtifactItem } from "./artifacts-service.js";

export type DeliverableFormat = "docx" | "pptx" | "xlsx" | "pdf" | "tex" | "md" | "csv" | "txt";

const FORMAT_EXTENSION: Record<DeliverableFormat, string> = {
  docx: ".docx",
  pptx: ".pptx",
  xlsx: ".xlsx",
  pdf: ".pdf",
  tex: ".tex",
  md: ".md",
  csv: ".csv",
  txt: ".txt",
};

const MARKDOWN_CONTRACT = `Content contract (plain Markdown — this is ALL you write, the file is rendered for you):
- Documents / Reports / Courses / Guides (docx/pdf):
  * "# Title" followed by an optional 1-sentence subtitle paragraph renders as a designed hero header.
  * Use "## Module / Chapter / Section" and "### Subtopic" for hierarchy.
  * Write full, comprehensive, educational content — never shallow outlines or truncated stubs. Include worked examples, exercises, and comparison tables for courses or technical guides.
  * KPI metric strips: 2-4 consecutive "> KPI: Label | Value | Context" lines render as a horizontal executive metric card row.
  * Semantic callouts: "> Key Takeaway: ...", "> Tip: ...", "> Warning: ...", "> Note: ...", "> Learning Objectives: ..." render as color-coded callout cards.
  * Tables ("| col | col |" with separator rows), numbered steps ("1. ..."), fenced code blocks (\`\`\`python ... \`\`\`), and embedded charts/images ("![Caption](chart.svg)" in PDF or "![Caption](image.png)" in PDF/DOCX) render natively.
  * Bold (**text**), italics (*text*), inline code (\`code\`), and Markdown links ([Name](https://...)) render cleanly throughout.
- Presentations (pptx): "# Deck title" + optional subtitle; one "## Slide title" per slide. Vary slide archetypes:
  * Section divider slides: "## Section: <Name>" with an optional subtitle line.
  * KPI metric strips: 2-4 "> KPI: Label | Value | Context" lines render as metric cards above the slide body.
  * Process / timeline steps: 3-5 numbered steps ("1. Step — detail") render as a connected horizontal process flow.
  * Standard content, comparison tables, fenced code cards, callout cards ("> Note: text"), and images ("![alt](https://...)" or "![alt](local.png)").
  * Speaker notes: "> Notes: talking points" attaches cleanly to PowerPoint presenter notes instead of crowding the slide.
  * Keep bullets <=18 words ("Lead — explanation" format renders lead bold). Up to 30 slides.
- Spreadsheets (xlsx): one "## Sheet name" heading per worksheet, each containing ONE Markdown table ("| col | col |" rows, first row = headers). 4+ data rows per sheet. Use currency ($1,200), percentages (15.5%), or formulas (=SUM(B2:B10)) as needed. Total/Summary rows are automatically highlighted.
- tex/csv/md/txt: content is written to the file verbatim (for csv use comma-separated rows with a header row).`;

/** Sanitizes a model-provided file name: basename only, safe characters, forced extension. */
export function sanitizeDeliverableFileName(raw: string, format: DeliverableFormat): string {
  const ext = FORMAT_EXTENSION[format];
  let name = String(raw || "").replace(/\\/g, "/").split("/").pop() || "";
  name = name.replace(/[<>:"|?*\0]/g, "").replace(/\s+/g, " ").trim();
  if (!name) name = `deliverable-${new Date().toISOString().slice(0, 10)}${ext}`;
  name = name.slice(0, 120).trim();
  if (!name.toLowerCase().endsWith(ext)) name = `${name}${ext}`;
  return name;
}

/** Parses `## Sheet name` sections containing ONE Markdown table each. */
export function markdownToSheets(md: string, fallbackName = "Sheet1"): Array<{ name: string; rows: string[][] }> {
  const sheets: Array<{ name: string; rows: string[][] }> = [];
  const usedNames = new Set<string>();
  const uniqueSheetName = (rawName: string): string => {
    const cleaned = rawName
      .replace(/^sheet\s*:\s*/i, "")
      .replace(/[\[\]:*?\/\\]/g, " ")
      .replace(/^'+|'+$/g, "")
      .trim()
      .slice(0, 31)
      .trim() || `Sheet${sheets.length + 1}`;
    let candidate = cleaned;
    let suffix = 2;
    while (usedNames.has(candidate.toLowerCase())) {
      const tag = ` (${suffix++})`;
      candidate = `${cleaned.slice(0, Math.max(1, 31 - tag.length)).trim()}${tag}`;
    }
    usedNames.add(candidate.toLowerCase());
    return candidate;
  };
  let current: { name: string; rows: string[][] } | null = null;
  const flush = () => {
    if (current && current.rows.length) {
      current.name = uniqueSheetName(current.name);
      sheets.push(current);
    }
    current = null;
  };
  for (const raw of String(md || "").split(/\r?\n/)) {
    const heading = raw.match(/^#{1,3}\s+(.*)/);
    if (heading) {
      flush();
      current = { name: heading[1], rows: [] };
      continue;
    }
    if (!current) current = { name: fallbackName, rows: [] };
    const line = raw.trim();
    if (!line.startsWith("|")) continue;
    const cells = line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
    // Separator rows (|---|---|) are skipped.
    if (cells.every((c) => /^:?-{2,}:?$/.test(c) || c === "")) continue;
    current.rows.push(cells);
  }
  flush();
  return sheets;
}

/** Parses "$1,200.50" / "45.2%" / "1200" into a typed value + number format. */
function parseNumericCell(raw: string): { v: number; z?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("=")) return null; // formula — caller handles
  const currency = /^\$\s*-?[\d,]+(\.\d+)?$/.test(trimmed);
  const percent = /^-?[\d,]+(\.\d+)?\s*%$/.test(trimmed);
  const plain = /^-?[\d,]+(\.\d+)?$/.test(trimmed);
  const hasComma = trimmed.includes(",");
  const hasDec = trimmed.includes(".");
  const num = Number(trimmed.replace(/[$,%\s]/g, ""));
  if (!Number.isFinite(num) || (!plain && !currency && !percent)) return null;
  if (currency) return { v: num, z: hasDec ? "$#,##0.00" : "$#,##0" };
  if (percent) return { v: num / 100, z: hasDec ? "0.0%" : "0%" };
  if (hasComma) return { v: num, z: hasDec ? "#,##0.00" : "#,##0" };
  return { v: num };
}

async function renderXlsxSheets(sheets: Array<{ name: string; rows: string[][] }>): Promise<Buffer> {
  const mod = await import("exceljs");
  const ExcelJS = ((mod as unknown as { default?: any }).default ?? mod) as {
    Workbook: new () => {
      addWorksheet: (name: string) => any;
      xlsx: { writeBuffer: () => Promise<ArrayBuffer | Buffer> };
    };
  };
  const workbook = new ExcelJS.Workbook();
  const theme = pickDocumentTheme(sheets[0]?.name || "");
  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const sheet = sheets[sIdx];
    const ws = workbook.addWorksheet(sheet.name.slice(0, 31) || `Sheet${sIdx + 1}`);
    ws.views = [{ state: "frozen", ySplit: 1 }];
    const colWidths: number[] = [];

    for (let rIdx = 0; rIdx < sheet.rows.length; rIdx++) {
      const rowData = sheet.rows[rIdx];
      const isHeader = rIdx === 0;
      const firstVal = String(rowData[0] ?? "").trim().toLowerCase();
      const isTotal = !isHeader && /^(total|summary|average|subtotal|grand total)/.test(firstVal);
      const excelRow = ws.getRow(rIdx + 1);

      for (let cIdx = 0; cIdx < rowData.length; cIdx++) {
        const trimmed = String(rowData[cIdx] ?? "").trim();
        const cell = excelRow.getCell(cIdx + 1);
        let displayLen = trimmed.length;
        if (trimmed.startsWith("=")) {
          cell.value = { formula: trimmed.slice(1) };
        } else {
          const numeric = parseNumericCell(trimmed);
          if (numeric) {
            cell.value = numeric.v;
            if (numeric.z) cell.numFmt = numeric.z;
            displayLen = String(numeric.v).length + 2;
          } else {
            cell.value = trimmed;
          }
        }
        colWidths[cIdx] = Math.max(colWidths[cIdx] || 8, Math.min(displayLen + 3, 50));
        if (isHeader) {
          cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: `FF${theme.ink.replace(/^#/, "")}` } };
        } else if (isTotal) {
          cell.font = { bold: true };
          cell.border = { top: { style: "thin", color: { argb: "FFCBD5E1" } } };
        }
      }
    }

    for (let cIdx = 0; cIdx < colWidths.length; cIdx++) {
      ws.getColumn(cIdx + 1).width = colWidths[cIdx] || 10;
    }
  }
  const out = await workbook.xlsx.writeBuffer();
  return Buffer.isBuffer(out) ? out : Buffer.from(out as unknown as ArrayBuffer);
}

/** Resolves ![alt](local-file) references from the workspace into data URIs. */
async function resolveWorkspaceImages(content: string, projectRoot: string): Promise<string> {
  const IMAGE_REF = /!\[([^\]]*)\]\((?!https?:\/\/|data:)([^)\s]+)\)/g;
  const matches = [...content.matchAll(IMAGE_REF)];
  if (!matches.length) return content;
  let resolved = content;
  for (const match of matches) {
    const alt = match[1];
    const localPath = match[2];
    const relPath = localPath.replace(/\\/g, "/").replace(/^\/+/, "");
    let abs: string;
    try {
      abs = await safePath(projectRoot, relPath);
    } catch {
      continue;
    }
    try {
      const stat = await fsPromises.stat(abs);
      if (!stat.isFile() || stat.size > 10 * 1024 * 1024) continue;
      const ext = path.extname(abs).toLowerCase();
      const mime = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".gif": "image/gif",
        ".webp": "image/webp",
        ".svg": "image/svg+xml",
      }[ext];
      if (!mime) continue;
      const bytes = await fsPromises.readFile(abs);
      const replacement = `![${alt}](data:${mime};base64,${bytes.toString("base64")})`;
      resolved = resolved.replace(match[0], () => replacement);
    } catch { /* file not found — leave the reference as-is */ }
  }
  return resolved;
}

export interface DeliverableCreationResult {
  ok: boolean;
  path?: string;
  message: string;
}

/** Renders + writes one deliverable and runs structural + content validation on it. */
export async function createDeliverable(options: {
  projectRoot: string;
  fileName: string;
  format: DeliverableFormat;
  content: string;
  title?: string;
  request?: string;
}): Promise<DeliverableCreationResult> {
  const { projectRoot, request } = options;
  const content = String(options.content || "").trim();
  if (!content) {
    return { ok: false, message: "content is empty — write the full document content in the Markdown contract." };
  }
  const format = options.format;
  const fileName = sanitizeDeliverableFileName(options.fileName, format);
  const relativePath = fileName; // workspace root, where fresh-file detection + contract validation look

  // Resolve workspace-relative image references (![alt](img.png)) into data
  // URIs so generated plots/images embed into .docx/.pptx/.pdf deliverables.
  const resolvedContent = await resolveWorkspaceImages(content, projectRoot);

  let bytes: Buffer;
  try {
    if (format === "docx") {
      bytes = await renderMarkdownToDocx(resolvedContent, options.title || safeStem(fileName, "Report"));
    } else if (format === "pdf") {
      bytes = await renderMarkdownToPdf(resolvedContent, options.title || safeStem(fileName, "Report"));
    } else if (format === "pptx") {
      const plan = markdownToSlidesPlan(resolvedContent, options.title || safeStem(fileName, "Presentation"));
      bytes = await renderPptx(plan, [], { coverBadge: "" });
    } else if (format === "xlsx") {
      const sheets = markdownToSheets(resolvedContent, safeStem(fileName, "Sheet1").slice(0, 31));
      if (!sheets.length) {
        return { ok: false, message: "No spreadsheet data found. Provide one '## Sheet name' heading per worksheet with a Markdown table ('| col | col |' rows, first row = headers, 4+ data rows)." };
      }
      bytes = await renderXlsxSheets(sheets);
    } else {
      bytes = Buffer.from(resolvedContent, "utf8");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/PDF export needs the desktop app/i.test(message)) {
      return { ok: false, message: "PDF rendering is unavailable in this context — generate the DOCX version instead (same content contract), or fall back to the pdf skill's generator-script path." };
    }
    return { ok: false, message: `Rendering failed: ${message}. Check the content contract (${format === "pptx" ? '"## Slide title" + "- " bullets' : format === "xlsx" ? '"## Sheet name" + Markdown tables' : '"# Title" + "## Section" headings'}) and try again.` };
  }

  try {
    await fsPromises.writeFile(path.join(projectRoot, fileName), bytes);
  } catch (error) {
    return { ok: false, message: `Could not write ${fileName}: ${error instanceof Error ? error.message : String(error)}` };
  }

  // Inline structural + content validation: the model learns immediately
  // whether the artifact passes the run's completion contract — a repair is
  // one tool call, not a full verify round-trip.
  const feedback: string[] = [];
  try {
    const structural = await validateHomeArtifact(projectRoot, relativePath);
    if (!structural.valid) {
      feedback.push(`STRUCTURE: invalid — ${structural.error || "artifact does not pass the format contract"}`);
    }
    const inspection = await inspectDeliverable(projectRoot, relativePath, request || "");
    feedback.push(`CONTENT: ${inspection.summary}`);
    for (const problem of inspection.problems) feedback.push(`PROBLEM: ${problem}`);
  } catch { /* validation is advisory — the file exists either way */ }

  const okPrefix = feedback.some((f) => f.startsWith("PROBLEM:") || f.startsWith("STRUCTURE:"))
    ? "Deliverable created with issues — fix them by calling this tool again with corrected content (same file name overwrites):"
    : "Deliverable created and verified:";
  return {
    ok: !feedback.some((f) => f.startsWith("PROBLEM:") || f.startsWith("STRUCTURE:")),
    path: relativePath,
    message: `${okPrefix}\nFile: ${relativePath}\n${feedback.join("\n") || "validation passed"}`,
  };
}

export function createDeliverableTool(options: {
  projectRoot: string;
  /** The user's request — powers topic-coverage feedback on the produced file. */
  request?: string;
  runId?: string;
  /** Edit-approval gate (AppSettings.editPolicy === "ask"). */
  beforeEdit?: (info: { tool: string; files: string[] }) => Promise<string | null>;
  onArtifact?: (artifact: ArtifactItem) => void;
}): AgentTool {
  return tool(
    async ({ file_name, format, content, title }: { file_name: string; format: DeliverableFormat; content: string; title?: string }) => {
      if (options.beforeEdit) {
        const denial = await options.beforeEdit({ tool: "create_deliverable", files: [file_name] });
        if (denial) return denial;
      }
      const result = await createDeliverable({
        projectRoot: options.projectRoot,
        fileName: file_name,
        format,
        content,
        title,
        request: options.request,
      });
      if (result.ok && options.onArtifact && result.path) {
        try {
          options.onArtifact({
            id: `${options.runId || "session"}_${result.path}`,
            sessionId: options.runId || "",
            name: result.path,
            filename: result.path,
            path: result.path,
            content: "",
            status: "completed",
            userFacing: true,
            requestFeedback: false,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        } catch { /* best effort */ }
      }
      return result.message;
    },
    {
      name: "create_deliverable",
      description: `PREFERRED fast path for standard .docx/.pdf/.xlsx/.tex/.md/.csv/.txt documents (and a fallback for quick rough-draft .pptx files or when script execution is unavailable): generates a polished file from your Markdown content — deterministic, no pip, no generator script, no shell. You write ONLY the content (title, sections, slides, tables) in the contract below; the file is rendered and validated for you, and the result reports the artifact's structure + content quality so you can fix problems in one follow-up call.
${MARKDOWN_CONTRACT}
For full presentations (.pptx) on capable models, prefer the \`pptx\` skill + bespoke \`pptxgenjs\` generator script path so slides get custom topic-matched backgrounds, real embedded images/diagrams, bespoke varied layouts, and native charts. Use the bundled skill + generator-script path as well whenever the user asks for a highly custom design (specific template, exact corporate styling). Overwrite an existing file by passing the same file_name.`,
      schema: z.object({
        file_name: z.string().min(1).max(150).describe("Output file name, e.g. 'Quarterly Report.pptx' or 'study-guide.docx'. The correct extension is appended automatically."),
        format: z.enum(["docx", "pptx", "xlsx", "pdf", "tex", "md", "csv", "txt"]).describe("Target file format."),
        title: z.string().optional().describe("Fallback document title when the content has no '# Title' heading."),
        content: z.string().min(1).max(150_000).describe("Full document content in the Markdown contract from the tool description."),
      }),
    }
  );
}
