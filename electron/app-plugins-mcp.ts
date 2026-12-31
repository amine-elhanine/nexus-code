// MCP-style tool servers for document app plugins (Marketplace → Apps).
//
// Each connected document app exposes an in-process MCP server:
//   presentations (PowerPoint) · documents (Word) · spreadsheets (Excel) · notes (Obsidian)
// Tools operate on the session-scoped resources opened in the right sidebar
// (imported working copies or Obsidian vault notes) and mutate the real files
// on disk, notifying the UI to refresh its preview. Typecheck + unit-testable
// without Electron (no top-level electron import).

import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { tool, type AgentTool } from "./agentcore/tools.js";
import {
  appendDocxText,
  deletePptxSlide,
  deleteXlsxRow,
  inspectDocx,
  inspectPptx,
  inspectSpreadsheet,
  replaceDocxText,
  updatePptxText,
  updateXlsxCell,
} from "./document-ops.js";
import {
  deleteObsidianNote,
  detectObsidianVaults,
  listObsidianNotes,
  resolveVault,
  searchObsidianNotes,
  writeObsidianNote,
} from "./desktop-apps-service.js";
import {
  createDesignAppResource,
  deleteAppResource,
  markAppResourceUpdated,
  openAppResourceFromPath,
  resolveResourceForTool,
  trashObsidianResourceNote,
  writeAppResourceText,
} from "./app-resources-service.js";
import {
  addFrame,
  applyNodeOperations,
  findNodeById,
  loadDesignDocument,
  renderFrameToSvg,
  renderPageToSvg,
  resolvePage,
  summarizeDesignDocument,
  upsertPage,
  type DesignNodeOperation,
  type FramePresetKey,
} from "./design-studio-ops.js";
import { listSessionResources, type AppResourceRecord } from "./store.js";

const MAX_VIEW_CHARS = 12_000;

function capText(text: string, max = MAX_VIEW_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars — narrow the view (slide / sheet / offset) to inspect the rest]`;
}

function spreadsheetColLetter(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function noDocumentMessage(label: string, serverId: string): string {
  return `No ${label} is open in this session's sidebar. Ask the user to open one from Marketplace → Apps → the app's Open workspace, or call mcp__${serverId}__open_document with a file path.`;
}

type ParsedPdfPage = { page: number; text: string };
type ParsedPdf = { pages: ParsedPdfPage[]; totalPages: number; text: string };

/** Extract per-page text from a PDF using pdf-parse (pure Node, no Electron). */
async function readPdfPages(storedPath: string): Promise<ParsedPdf> {
  const data = await fs.readFile(storedPath);
  type PdfPage = {
    text?: string;
    items?: Array<{ text?: string }>;
  };
  type PdfParser = {
    getText: () => Promise<{ pages?: PdfPage[]; text?: string }>;
    destroy?: () => Promise<void>;
  };
  const mod = await import("pdf-parse");
  const PDFParse = (mod as unknown as { PDFParse: new (opts: { data: Buffer }) => PdfParser }).PDFParse;
  const parser = new PDFParse({ data });
  try {
    const result = await parser.getText();
    const rawPages = Array.isArray(result.pages) ? result.pages : [];
    let pages: ParsedPdfPage[] = rawPages.map((page, index) => {
      const rawText =
        (typeof page?.text === "string" && page.text) ||
        (page?.items || []).map((item) => item?.text || "").join(" ").trim() ||
        "";
      return { page: index + 1, text: rawText.replace(/\r\n/g, "\n").trim() };
    });
    if (!pages.length && result.text) {
      pages = [{ page: 1, text: String(result.text).replace(/\r\n/g, "\n").trim() }];
    }
    if (!pages.length) {
      const approxPages = Math.max(1, (data.toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length);
      pages = Array.from({ length: approxPages }, (_, index) => ({ page: index + 1, text: "" }));
    }
    return {
      pages,
      totalPages: pages.length,
      text: pages.map((page) => page.text).join("\n\n"),
    };
  } finally {
    await parser.destroy?.().catch(() => {});
  }
}

type ToolOptions = {
  projectRoot: string;
  sessionId?: string;
  mode?: string;
  readOnly?: boolean;
  beforeEdit?: (info: { tool: string; files: string[] }) => Promise<string | null>;
  connectedAppIds: string[];
};

const RESOURCE_ID_SCHEMA = z
  .string()
  .optional()
  .describe(
    "Optional exact resource_id from the sidebar prompt or a previous tool result. Omit it to operate on the active open document; never pass a session id, folder name, or file path as resource_id."
  );

export function createAppPluginMcpTools(options: ToolOptions): AgentTool[] {
  const sessionId = options.sessionId || "default";
  const connected = new Set(options.connectedAppIds);
  const tools: AgentTool[] = [];

  async function gateWrite(toolName: string, files: string[]): Promise<string | null> {
    if (options.readOnly) {
      return "Plan mode is read-only — opening or editing app documents is disabled until execution.";
    }
    if (options.beforeEdit) {
      const denial = await options.beforeEdit({ tool: toolName, files });
      if (denial) return denial;
    }
    return null;
  }

  async function openFromPath(appId: string, sourcePath: string, serverId: string): Promise<string> {
    const denial = await gateWrite(`mcp__${serverId}__open_document`, [sourcePath]);
    if (denial) return denial;
    try {
      const record = await openAppResourceFromPath({
        appId,
        sessionId,
        sourcePath,
        workspaceRoot: options.projectRoot,
        mode: options.mode,
        fromAgent: true,
      });
      let details = "";
      try {
        if (appId === "powerpoint") {
          const info = await inspectPptx(record.storedPath);
          details = ` — ${info.slideCount} slide${info.slideCount === 1 ? "" : "s"}`;
        } else if (appId === "word") {
          const info = await inspectDocx(record.storedPath);
          details = ` — ${info.paragraphs.length} paragraph${info.paragraphs.length === 1 ? "" : "s"}`;
        } else if (appId === "excel") {
          const info = await inspectSpreadsheet(record.storedPath, { maxRows: 1 });
          details = ` — sheet${info.sheetNames.length === 1 ? "" : "s"}: ${info.sheetNames.join(", ")}`;
        } else if (appId === "pdf") {
          const info = await readPdfPages(record.storedPath);
          details = ` — ${info.totalPages} page${info.totalPages === 1 ? "" : "s"}`;
        } else if (appId === "design") {
          const doc = await loadDesignDocument(record.storedPath);
          const frameCount = doc.pages.reduce((sum, p) => sum + p.children.filter((c) => c.type === "frame").length, 0);
          details = ` — ${doc.pages.length} page${doc.pages.length === 1 ? "" : "s"}, ${frameCount} frame${frameCount === 1 ? "" : "s"}`;
        }
      } catch { /* summary is best-effort */ }
      return `Opened "${record.name}"${details} in the sidebar workspace (resource_id: ${record.id}). MCP server: ${serverId}. Use ${appId === "design" ? "mcp__design__get_document" : `mcp__${serverId}__get_view`} to inspect it.`;
    } catch (error: any) {
      return `Could not open document: ${error?.message || String(error)}`;
    }
  }

  async function closeDocument(appId: string, serverId: string, resourceId?: string): Promise<string> {
    const record = await resolveResourceForTool(sessionId, appId, resourceId);
    if (!record) return noDocumentMessage(appId, serverId);
    const denial = await gateWrite(`mcp__${serverId}__delete_document`, [record.storedPath]);
    if (denial) return denial;
    try {
      await deleteAppResource(sessionId, record.id);
      return record.imported
        ? `Closed and removed "${record.name}" from this session (the imported working copy was deleted; the original file is untouched).`
        : `Closed "${record.name}" from this session (the file itself was left in place).`;
    } catch (error: any) {
      return `Could not close document: ${error?.message || String(error)}`;
    }
  }

  // ── Presentations (PowerPoint) ────────────────────────────────────────────
  if (connected.has("powerpoint")) {
    tools.push(
      tool(
        async ({ path: filePath }: { path: string }) => openFromPath("powerpoint", filePath, "presentations"),
        {
          name: "mcp__presentations__open_document",
          description: "Open a .pptx/.ppt file (workspace-relative or absolute) in the Presentations sidebar workspace for this session.",
          schema: z.object({
            path: z.string().describe("Path to the presentation file (workspace-relative or absolute)"),
          }),
        }
      ),
      tool(
        async ({ resource_id, slide }: { resource_id?: string; slide?: number }) => {
          const record = await resolveResourceForTool(sessionId, "powerpoint", resource_id);
          if (!record) return noDocumentMessage("presentation", "presentations");
          try {
            const info = await inspectPptx(record.storedPath);
            if (slide !== undefined) {
              if (!Number.isInteger(slide) || slide < 1 || slide > info.slideCount) {
                return `Slide ${slide} is out of range (this presentation has ${info.slideCount} slides).`;
              }
              const target = info.slides[slide - 1];
              return `Presentations — "${record.name}" · slide ${slide}/${info.slideCount} (resource_id: ${record.id})\nPath: ${record.storedPath}\nTitle: ${target.title || "(untitled)"}\n\n${target.paragraphs.join("\n")}${target.notes.length ? `\n\nSpeaker notes:\n${target.notes.join("\n")}` : ""}`;
            }
            const lines: string[] = [
              `Presentations document: "${record.name}" (resource_id: ${record.id}) — ${info.slideCount} slide${info.slideCount === 1 ? "" : "s"}${record.active ? " · open in sidebar" : ""}`,
              `Path: ${record.storedPath}`,
              "",
            ];
            let truncatedAt = -1;
            for (const s of info.slides) {
              const block = [`Slide ${s.index}: ${s.title || "(untitled)"}`];
              for (const paragraph of s.paragraphs.slice(1)) block.push(`  ${paragraph}`);
              if (s.notes.length) block.push(`  Notes: ${s.notes.join(" | ")}`);
              block.push("");
              const chunk = block.join("\n");
              if (lines.join("\n").length + chunk.length > MAX_VIEW_CHARS) {
                truncatedAt = s.index;
                break;
              }
              lines.push(chunk);
            }
            if (truncatedAt !== -1) {
              lines.push(
                `…[remaining slides ${truncatedAt}-${info.slideCount} omitted for length — call mcp__presentations__get_view with { slide: N } to read a specific slide]`
              );
            }
            return lines.join("\n").trim();
          } catch (error: any) {
            return `Could not read presentation: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__presentations__get_view",
          description: "Get the opened presentation's slide overview (titles, text, speaker notes) or one specific slide (1-based) for questions and QA.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            slide: z.number().int().min(1).optional().describe("Optional 1-based slide number to read in full"),
          }),
        }
      ),
      tool(
        async ({ resource_id, find, replace, slide }: { resource_id?: string; find: string; replace?: string; slide?: number }) => {
          const record = await resolveResourceForTool(sessionId, "powerpoint", resource_id);
          if (!record) return noDocumentMessage("presentation", "presentations");
          const denial = await gateWrite("mcp__presentations__update_text", [record.storedPath]);
          if (denial) return denial;
          try {
            const result = await updatePptxText(record.storedPath, { find, replace: replace ?? "", slide });
            if (result.replacements === 0) {
              return `No occurrences of "${find}" were found${slide ? ` on slide ${slide}` : ""}. Call mcp__presentations__get_view first to copy the exact existing text.`;
            }
            await markAppResourceUpdated(record);
            return `Updated "${record.name}": replaced ${result.replacements} occurrence${result.replacements === 1 ? "" : "s"} of "${find}" with "${replace ?? ""}" on slide${result.slides.length === 1 ? "" : "s"} ${result.slides.join(", ")}. The sidebar preview has refreshed.`;
          } catch (error: any) {
            return `Could not update presentation text: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__presentations__update_text",
          description: "Find and replace text in the opened presentation (all slides or one 1-based slide). Pass replace as empty string to delete the text. Quote existing text from get_view exactly.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            slide: z.number().int().min(1).optional().describe("Optional 1-based slide number to limit the replacement"),
            find: z.string().min(1).describe("Exact existing text to find"),
            replace: z.string().optional().describe("Replacement text (defaults to empty = delete)"),
          }),
        }
      ),
      tool(
        async ({ resource_id, slide }: { resource_id?: string; slide: number }) => {
          const record = await resolveResourceForTool(sessionId, "powerpoint", resource_id);
          if (!record) return noDocumentMessage("presentation", "presentations");
          const denial = await gateWrite("mcp__presentations__delete_slide", [record.storedPath]);
          if (denial) return denial;
          try {
            const result = await deletePptxSlide(record.storedPath, slide);
            await markAppResourceUpdated(record);
            return `Deleted slide ${slide} from "${record.name}". The presentation now has ${result.slideCount} slide${result.slideCount === 1 ? "" : "s"}; the sidebar preview has refreshed.`;
          } catch (error: any) {
            return `Could not delete slide: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__presentations__delete_slide",
          description: "Delete a slide (1-based slide number) from the opened presentation.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            slide: z.number().int().min(1).describe("1-based slide number to delete"),
          }),
        }
      ),
      tool(
        async ({ resource_id }: { resource_id?: string }) => closeDocument("powerpoint", "presentations", resource_id),
        {
          name: "mcp__presentations__delete_document",
          description: "Close the opened presentation and remove it (and its imported working copy) from this session.",
          schema: z.object({ resource_id: RESOURCE_ID_SCHEMA }),
        }
      )
    );
  }

  // ── Documents (Word) ──────────────────────────────────────────────────────
  if (connected.has("word")) {
    tools.push(
      tool(
        async ({ path: filePath }: { path: string }) => openFromPath("word", filePath, "documents"),
        {
          name: "mcp__documents__open_document",
          description: "Open a .docx file (workspace-relative or absolute) in the Documents sidebar workspace for this session.",
          schema: z.object({ path: z.string().describe("Path to the .docx file") }),
        }
      ),
      tool(
        async ({ resource_id, offset, limit }: { resource_id?: string; offset?: number; limit?: number }) => {
          const record = await resolveResourceForTool(sessionId, "word", resource_id);
          if (!record) return noDocumentMessage("document", "documents");
          try {
            const info = await inspectDocx(record.storedPath);
            const start = Math.max(1, offset ?? 1);
            const count = Math.max(1, Math.min(limit ?? 250, 500));
            const slice = info.paragraphs.slice(start - 1, start - 1 + count);
            const header = `Documents document: "${record.name}" (resource_id: ${record.id}) — ${info.paragraphs.length} paragraph${info.paragraphs.length === 1 ? "" : "s"}, ${info.wordCount} words${record.active ? " · open in sidebar" : ""}\nPath: ${record.storedPath}\n`;
            const body = slice
              .map((p) => `[${p.index}]${p.style ? ` (${p.style})` : ""} ${p.text}`)
              .join("\n");
            return capText(`${header}\n${body}${start + slice.length <= info.paragraphs.length ? `\n…[more paragraphs ${start + slice.length}-${info.paragraphs.length} — call get_view with offset to continue]` : ""}`, 14_000);
          } catch (error: any) {
            return `Could not read document: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__documents__get_view",
          description: "Read the opened Word document's paragraphs (with numbering/styles) to answer questions or locate text to edit.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            offset: z.number().int().min(1).optional().describe("1-based paragraph to start from"),
            limit: z.number().int().min(1).max(500).optional().describe("Maximum paragraphs to return"),
          }),
        }
      ),
      tool(
        async ({ resource_id, find, replace }: { resource_id?: string; find: string; replace?: string }) => {
          const record = await resolveResourceForTool(sessionId, "word", resource_id);
          if (!record) return noDocumentMessage("document", "documents");
          const denial = await gateWrite("mcp__documents__update_text", [record.storedPath]);
          if (denial) return denial;
          try {
            const result = await replaceDocxText(record.storedPath, { find, replace: replace ?? "" });
            if (result.replacements === 0) {
              return `No occurrences of "${find}" were found in "${record.name}". Call mcp__documents__get_view first to copy the exact existing text.`;
            }
            await markAppResourceUpdated(record);
            return `Updated "${record.name}": replaced ${result.replacements} occurrence${result.replacements === 1 ? "" : "s"} of "${find}" with "${replace ?? ""}". The sidebar preview has refreshed.`;
          } catch (error: any) {
            return `Could not update document text: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__documents__update_text",
          description: "Find and replace text in the opened Word document. Pass replace as empty string to delete the text. Quote existing text from get_view exactly.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            find: z.string().min(1).describe("Exact existing text to find"),
            replace: z.string().optional().describe("Replacement text (defaults to empty = delete)"),
          }),
        }
      ),
      tool(
        async ({ resource_id, text }: { resource_id?: string; text: string }) => {
          const record = await resolveResourceForTool(sessionId, "word", resource_id);
          if (!record) return noDocumentMessage("document", "documents");
          const denial = await gateWrite("mcp__documents__append_text", [record.storedPath]);
          if (denial) return denial;
          try {
            const result = await appendDocxText(record.storedPath, { text });
            await markAppResourceUpdated(record);
            return `Appended ${result.paragraphsAdded} paragraph${result.paragraphsAdded === 1 ? "" : "s"} to the end of "${record.name}". Lines starting with #, ## or ### become headings. The sidebar preview has refreshed.`;
          } catch (error: any) {
            return `Could not append to document: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__documents__append_text",
          description: "Append paragraphs to the end of the opened Word document. Each newline starts a paragraph; '# ', '## ', '### ' create headings; '- ' creates a bullet.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            text: z.string().min(1).describe("Text to append"),
          }),
        }
      ),
      tool(
        async ({ resource_id }: { resource_id?: string }) => closeDocument("word", "documents", resource_id),
        {
          name: "mcp__documents__delete_document",
          description: "Close the opened document and remove it (and its imported working copy) from this session.",
          schema: z.object({ resource_id: RESOURCE_ID_SCHEMA }),
        }
      )
    );
  }

  // ── Spreadsheets (Excel) ──────────────────────────────────────────────────
  if (connected.has("excel")) {
    tools.push(
      tool(
        async ({ path: filePath }: { path: string }) => openFromPath("excel", filePath, "spreadsheets"),
        {
          name: "mcp__spreadsheets__open_document",
          description: "Open a .xlsx/.xls/.csv/.tsv file (workspace-relative or absolute) in the Spreadsheets sidebar workspace for this session.",
          schema: z.object({ path: z.string().describe("Path to the spreadsheet file") }),
        }
      ),
      tool(
        async ({ resource_id, sheet, max_rows }: { resource_id?: string; sheet?: string; max_rows?: number }) => {
          const record = await resolveResourceForTool(sessionId, "excel", resource_id);
          if (!record) return noDocumentMessage("spreadsheet", "spreadsheets");
          try {
            const info = await inspectSpreadsheet(record.storedPath, {
              sheet,
              maxRows: max_rows ?? 50,
              maxColumns: 30,
            });
            if (!info.sheets.length) return `"${record.name}" has no visible sheets.`;
            const active = info.sheets[0];
            const header = `Spreadsheets workbook: "${record.name}" (resource_id: ${record.id}) — sheets: ${info.sheetNames.join(", ")}${record.active ? " · open in sidebar" : ""}\nPath: ${record.storedPath}\nShowing sheet "${active.name}" (${active.rowCount} rows × ${active.columnCount} columns)`;
            const colHeader = ["Row", ...Array.from({ length: Math.max(1, active.rows[0]?.length || active.columnCount) }, (_, i) => spreadsheetColLetter(i))].join("\t");
            const body = active.rows.map((row, i) => `${i + 1}\t${row.map((cell) => (cell === null || cell === undefined ? "" : String(cell))).join("\t")}`).join("\n");
            const more = active.rowCount > active.rows.length ? `\n…[showing first ${active.rows.length} of ${active.rowCount} rows — pass max_rows up to 200]` : "";
            return capText(`${header}\n\n${colHeader}\n${body}${more}`, 14_000);
          } catch (error: any) {
            return `Could not read spreadsheet: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__spreadsheets__get_view",
          description: "Read the opened spreadsheet: sheet names and rows (with A1 column letters and row numbers) to answer questions or locate cells to change.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            sheet: z.string().optional().describe("Sheet name (defaults to the first sheet)"),
            max_rows: z.number().int().min(1).max(200).optional().describe("Rows to return (default 50, max 200)"),
          }),
        }
      ),
      tool(
        async ({ resource_id, sheet, cell, value }: { resource_id?: string; sheet?: string; cell: string; value: string | number }) => {
          const record = await resolveResourceForTool(sessionId, "excel", resource_id);
          if (!record) return noDocumentMessage("spreadsheet", "spreadsheets");
          const denial = await gateWrite("mcp__spreadsheets__update_cell", [record.storedPath]);
          if (denial) return denial;
          try {
            const result = await updateXlsxCell(record.storedPath, { sheet, cell, value });
            await markAppResourceUpdated(record);
            return `Updated ${result.sheet}!${result.cell}: "${result.previous ?? ""}" → "${result.value ?? ""}" in "${record.name}". The sidebar preview has refreshed.`;
          } catch (error: any) {
            return `Could not update cell: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__spreadsheets__update_cell",
          description: "Set a cell value in the opened spreadsheet, e.g. { cell: \"B4\", value: \"Approved\" } or { sheet: \"Summary\", cell: \"C2\", value: 42 }.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            sheet: z.string().optional().describe("Sheet name (defaults to the first sheet)"),
            cell: z.string().describe("A1-style cell reference, e.g. B4"),
            value: z.union([z.string(), z.number()]).describe("New cell value"),
          }),
        }
      ),
      tool(
        async ({ resource_id, sheet, row }: { resource_id?: string; sheet?: string; row: number }) => {
          const record = await resolveResourceForTool(sessionId, "excel", resource_id);
          if (!record) return noDocumentMessage("spreadsheet", "spreadsheets");
          const denial = await gateWrite("mcp__spreadsheets__delete_row", [record.storedPath]);
          if (denial) return denial;
          try {
            const result = await deleteXlsxRow(record.storedPath, { sheet, row });
            await markAppResourceUpdated(record);
            return `Deleted row ${result.row} from sheet "${result.sheet}" in "${record.name}". The sheet now has ${result.rowCount} row${result.rowCount === 1 ? "" : "s"}; the sidebar preview has refreshed.`;
          } catch (error: any) {
            return `Could not delete row: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__spreadsheets__delete_row",
          description: "Delete a row (1-based row number) from a sheet in the opened spreadsheet.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            sheet: z.string().optional(),
            row: z.number().int().min(1).describe("1-based row number to delete"),
          }),
        }
      ),
      tool(
        async ({ resource_id }: { resource_id?: string }) => closeDocument("excel", "spreadsheets", resource_id),
        {
          name: "mcp__spreadsheets__delete_document",
          description: "Close the opened workbook and remove it (and its imported working copy) from this session.",
          schema: z.object({ resource_id: RESOURCE_ID_SCHEMA }),
        }
      )
    );
  }

  // ── Notes (Obsidian) ──────────────────────────────────────────────────────
  if (connected.has("obsidian")) {
    async function resolveVaultNotePath(args: { path?: string; title?: string; vault?: string }): Promise<string> {
      const vaults = await detectObsidianVaults();
      if (!vaults.length) throw new Error("No Obsidian vaults were found. Ask the user to open Obsidian once (or create a vault).");
      const selectedVault = resolveVault(vaults, args.vault);
      if (args.vault && !selectedVault) throw new Error(`Vault not found: ${args.vault}. Available vaults: ${vaults.join(", ")}`);
      if (args.path) {
        const raw = args.path.trim();
        if (path.isAbsolute(raw)) {
          const candidate = path.resolve(path.extname(raw) ? raw : `${raw}.md`);
          const ext = path.extname(candidate).toLowerCase();
          if (ext !== ".md" && ext !== ".markdown") {
            throw new Error(`Obsidian note path must be a .md or .markdown file: ${args.path}`);
          }
          const allowedRoots = [...vaults, ...(options.projectRoot ? [options.projectRoot] : [])].map((r) => path.resolve(r));
          const isWin = process.platform === "win32";
          const candCmp = isWin ? candidate.toLowerCase() : candidate;
          const inside = allowedRoots.some((r) => {
            const rootCmp = isWin ? r.toLowerCase() : r;
            return candCmp.startsWith(`${rootCmp}${path.sep}`);
          });
          if (!inside) {
            throw new Error(`Note path is outside Obsidian vaults and workspace: ${args.path}`);
          }
          if (await fs.stat(candidate).catch(() => null)) return candidate;
          throw new Error(`Note not found: ${args.path}`);
        }
        for (const root of selectedVault ? [selectedVault] : vaults) {
          const rel = path.extname(raw) ? raw : `${raw}.md`;
          const candidate = path.resolve(root, rel);
          const resolvedRoot = path.resolve(root);
          if (candidate === resolvedRoot || candidate.startsWith(resolvedRoot + path.sep)) {
            if (await fs.stat(candidate).catch(() => null)) return candidate;
          }
        }
        const workspaceCandidate = path.resolve(options.projectRoot, raw);
        if (await fs.stat(workspaceCandidate).catch(() => null)) return workspaceCandidate;
        throw new Error(`Note not found in Obsidian vaults: ${args.path}`);
      }
      if (args.title) {
        const wanted = args.title.trim().toLowerCase();
        const notes = await listObsidianNotes(vaults, { vault: args.vault, limit: 500 });
        const exact = notes.find((note) => note.title.toLowerCase() === wanted);
        const partial = exact || notes.find((note) => note.title.toLowerCase().includes(wanted));
        if (!partial) throw new Error(`No Obsidian note titled "${args.title}". Use mcp__notes__search to find it.`);
        return partial.path;
      }
      const active = await resolveResourceForTool(sessionId, "obsidian");
      if (active) return active.storedPath;
      throw new Error("Specify a note path or title (use mcp__notes__search to find notes).");
    }

    async function recordForNotePath(notePath: string): Promise<AppResourceRecord | undefined> {
      const resources = await listSessionResources(sessionId).catch(() => []);
      const target = path.resolve(notePath);
      return resources.find((record) => record.appId === "obsidian" && path.resolve(record.storedPath) === target);
    }

    tools.push(
      tool(
        async () => {
          const vaults = await detectObsidianVaults();
          if (!vaults.length) return "No Obsidian vaults were found. Ask the user to open Obsidian once (or create a vault).";
          return `Obsidian vaults:\n${vaults.map((vault) => `- ${path.basename(vault)} — ${vault}`).join("\n")}`;
        },
        {
          name: "mcp__notes__list_vaults",
          description: "List the Obsidian vaults detected on this computer.",
          schema: z.object({}),
        }
      ),
      tool(
        async ({ path: notePath, title, vault }: { path?: string; title?: string; vault?: string }) => {
          try {
            const resolved = await resolveVaultNotePath({ path: notePath, title, vault });
            return await openFromPath("obsidian", resolved, "notes");
          } catch (error: any) {
            return `Could not open note: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__notes__open_document",
          description: "Open an Obsidian vault note (by vault-relative path, absolute path, or title) in the Notes sidebar workspace for this session.",
          schema: z.object({
            path: z.string().optional().describe("Vault-relative or absolute path to the .md note"),
            title: z.string().optional().describe("Note title to open (used when path is omitted)"),
            vault: z.string().optional().describe("Vault name or path (defaults to the first vault)"),
          }),
        }
      ),
      tool(
        async ({ resource_id, path: notePath, title, vault }: { resource_id?: string; path?: string; title?: string; vault?: string }) => {
          try {
            if (!resource_id && !notePath && !title) {
              const record = await resolveResourceForTool(sessionId, "obsidian");
              if (!record) return noDocumentMessage("note", "notes");
              const content = await fs.readFile(record.storedPath, "utf8");
              return capText(`Notes: "${record.name}" (resource_id: ${record.id})${record.active ? " · open in sidebar" : ""}\nPath: ${record.storedPath}\n\n${content}`, 16_000);
            }
            if (resource_id) {
              const record = await resolveResourceForTool(sessionId, "obsidian", resource_id);
              if (!record || record.appId !== "obsidian") return noDocumentMessage("note", "notes");
              const content = await fs.readFile(record.storedPath, "utf8");
              return capText(`Notes: "${record.name}" (resource_id: ${record.id})\nPath: ${record.storedPath}\n\n${content}`, 16_000);
            }
            const resolved = await resolveVaultNotePath({ path: notePath, title, vault });
            const content = await fs.readFile(resolved, "utf8");
            return capText(`Notes: "${path.basename(resolved)}"\nPath: ${resolved}\n\n${content}`, 16_000);
          } catch (error: any) {
            return `Could not read note: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__notes__get_view",
          description: "Read the opened Obsidian note (or a note by path/title) to answer questions or quote text before editing.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            path: z.string().optional(),
            title: z.string().optional(),
            vault: z.string().optional(),
          }),
        }
      ),
      tool(
        async ({ query, vault, limit }: { query: string; vault?: string; limit?: number }) => {
          try {
            const vaults = await detectObsidianVaults();
            if (!vaults.length) return "No Obsidian vaults were found. Ask the user to open Obsidian once (or create a vault).";
            const hits = await searchObsidianNotes(vaults, query, { vault, limit: limit ?? 15 });
            if (!hits.length) return `No Obsidian notes matched "${query}".`;
            return `Obsidian notes matching "${query}":\n${hits
              .map((hit, index) => `${index + 1}. ${hit.relativePath} (vault: ${path.basename(hit.vault)})${hit.snippet ? `\n   ${hit.snippet}` : ""}`)
              .join("\n")}`;
          } catch (error: any) {
            return `Could not search notes: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__notes__search",
          description: "Search the user's Obsidian vaults for notes by title/path/content and return matching snippets.",
          schema: z.object({
            query: z.string().min(1),
            vault: z.string().optional(),
            limit: z.number().int().min(1).max(50).optional(),
          }),
        }
      ),
      tool(
        async ({
          resource_id,
          path: notePath,
          title,
          vault,
          content,
          mode,
        }: {
          resource_id?: string;
          path?: string;
          title?: string;
          vault?: string;
          content: string;
          mode?: "overwrite" | "append";
        }) => {
          const denial = await gateWrite("mcp__notes__write", [notePath || title || resource_id || "obsidian-note"]);
          if (denial) return denial;
          try {
            if (resource_id || (!notePath && !title)) {
              const record = await resolveResourceForTool(sessionId, "obsidian", resource_id);
              if (!record || record.appId !== "obsidian") return noDocumentMessage("note", "notes");
              const writeMode = mode || "overwrite";
              if (writeMode === "append") {
                const existing = await fs.readFile(record.storedPath, "utf8");
                await fs.writeFile(record.storedPath, `${existing}${existing.endsWith("\n") ? "" : "\n"}${content}`, "utf8");
              } else {
                await fs.writeFile(record.storedPath, content, "utf8");
              }
              await markAppResourceUpdated(record);
              return `${writeMode === "append" ? "Appended to" : "Updated"} Obsidian note "${record.name}". The sidebar preview has refreshed.`;
            }
            const vaults = await detectObsidianVaults();
            const result = await writeObsidianNote(vaults, {
              vault,
              path: notePath,
              title,
              content,
              mode: mode || "overwrite",
            });
            const record = await recordForNotePath(result.path);
            if (record) await markAppResourceUpdated(record);
            return `Obsidian note ${result.action}: ${result.relativePath} (vault: ${path.basename(result.vault)}).`;
          } catch (error: any) {
            return `Could not write note: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__notes__write",
          description: "Write or append markdown content to the opened Obsidian note (or create/update a vault note by path or title). Use mode 'append' to add to the end.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            path: z.string().optional().describe("Vault-relative note path (creates it if missing)"),
            title: z.string().optional().describe("Title for a new note when path is omitted"),
            vault: z.string().optional(),
            content: z.string().min(1),
            mode: z.enum(["overwrite", "append"]).optional(),
          }),
        }
      ),
      tool(
        async ({ resource_id, path: notePath, title, vault }: { resource_id?: string; path?: string; title?: string; vault?: string }) => {
          const denial = await gateWrite("mcp__notes__delete_note", [notePath || title || resource_id || "obsidian-note"]);
          if (denial) return denial;
          try {
            if (resource_id || (!notePath && !title)) {
              const record = await resolveResourceForTool(sessionId, "obsidian", resource_id);
              if (!record || record.appId !== "obsidian") return noDocumentMessage("note", "notes");
              if (!record.imported) {
                const trashed = await trashObsidianResourceNote(record);
                await deleteAppResource(sessionId, record.id);
                return `Moved note "${record.name}" to the Obsidian vault trash (${trashed.trashedPath}) and closed it from the session.`;
              }
              await deleteAppResource(sessionId, record.id);
              return `Closed and removed imported note copy "${record.name}" from the session (the original file is untouched).`;
            }
            const resolved = await resolveVaultNotePath({ path: notePath, title, vault });
            const vaults = await detectObsidianVaults();
            const result = await deleteObsidianNote(vaults, resolved);
            const record = await recordForNotePath(resolved);
            if (record) await deleteAppResource(sessionId, record.id);
            return `Moved Obsidian note ${result.relativePath} to the vault trash (${result.trashedPath}).`;
          } catch (error: any) {
            return `Could not delete note: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__notes__delete_note",
          description: "Move the opened Obsidian note (or a vault note by path/title) to the vault's .trash folder (reversible delete).",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            path: z.string().optional(),
            title: z.string().optional(),
            vault: z.string().optional(),
          }),
        }
      )
    );
  }

  // ── PDFs (PDF) ───────────────────────────────────────────────────────────
  if (connected.has("pdf")) {
    tools.push(
      tool(
        async ({ path: filePath }: { path: string }) => openFromPath("pdf", filePath, "pdf"),
        {
          name: "mcp__pdf__open_document",
          description: "Open a .pdf file (workspace-relative or absolute) in the PDF sidebar workspace for this session.",
          schema: z.object({
            path: z.string().describe("Path to the PDF file (workspace-relative or absolute)"),
          }),
        }
      ),
      tool(
        async ({ resource_id, page }: { resource_id?: string; page?: number }) => {
          const record = await resolveResourceForTool(sessionId, "pdf", resource_id);
          if (!record) return noDocumentMessage("PDF", "pdf");
          try {
            const info = await readPdfPages(record.storedPath);
            const header = `PDF document: "${record.name}" (resource_id: ${record.id}) — ${info.totalPages} page${info.totalPages === 1 ? "" : "s"}, ${info.text.trim().split(/\s+/).filter(Boolean).length} words${record.active ? " — open in sidebar" : ""}\nPath: ${record.storedPath}`;
            if (page !== undefined) {
              if (!Number.isInteger(page) || page < 1 || page > info.totalPages) {
                return `Page ${page} is out of range (this PDF has ${info.totalPages} page${info.totalPages === 1 ? "" : "s"}).`;
              }
              const target = info.pages[page - 1];
              return capText(`${header}\n\n— Page ${page}/${info.totalPages} —\n${target.text || "(no extractable text on this page — it may be a scanned image)"}`, 14_000);
            }
            const lines: string[] = [header, ""];
            let omittedFrom = -1;
            for (const entry of info.pages) {
              const chunk = `— Page ${entry.page}/${info.totalPages} —\n${entry.text || "(no extractable text — scanned image?)"}\n`;
              if (lines.join("\n").length + chunk.length > MAX_VIEW_CHARS) {
                omittedFrom = entry.page;
                break;
              }
              lines.push(chunk);
            }
            if (omittedFrom !== -1) {
              lines.push(
                `…[remaining pages ${omittedFrom}-${info.totalPages} omitted for length — call mcp__pdf__get_view with { page: N } to read a specific page]`
              );
            }
            return capText(lines.join("\n").trim(), 14_000);
          } catch (error: any) {
            return `Could not read PDF: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__pdf__get_view",
          description: "Read the opened PDF's extracted text for all pages, or one specific 1-based page, to answer questions or quote content.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            page: z.number().int().min(1).optional().describe("Optional 1-based page number to read in full"),
          }),
        }
      ),
      tool(
        async ({ resource_id, query, limit }: { resource_id?: string; query: string; limit?: number }) => {
          const record = await resolveResourceForTool(sessionId, "pdf", resource_id);
          if (!record) return noDocumentMessage("PDF", "pdf");
          try {
            const info = await readPdfPages(record.storedPath);
            const needle = String(query || "").trim();
            if (!needle) return "Provide a non-empty query to search the PDF.";
            const maxHits = Math.max(1, Math.min(limit ?? 20, 50));
            const matches: Array<{ page: number; snippet: string }> = [];
            let totalMatches = 0;
            for (const entry of info.pages) {
              const haystack = entry.text.toLowerCase();
              const target = needle.toLowerCase();
              let from = 0;
              while (from <= haystack.length) {
                const index = haystack.indexOf(target, from);
                if (index === -1) break;
                totalMatches++;
                if (matches.length < maxHits) {
                  const start = Math.max(0, index - 90);
                  const end = Math.min(entry.text.length, index + needle.length + 90);
                  const snippet = `${start > 0 ? "…" : ""}${entry.text.slice(start, end).replace(/\s+/g, " ").trim()}${end < entry.text.length ? "…" : ""}`;
                  matches.push({ page: entry.page, snippet });
                }
                from = index + Math.max(1, needle.length);
              }
            }
            if (!matches.length) return `No occurrences of "${needle}" were found in "${record.name}".`;
            return `PDF "${record.name}": ${totalMatches} match${totalMatches === 1 ? "" : "es"} for "${needle}" (showing ${matches.length}):\n\n${matches
              .map((match, index) => `${index + 1}. Page ${match.page}: ${match.snippet}`)
              .join("\n")}`;
          } catch (error: any) {
            return `Could not search PDF: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__pdf__search",
          description: "Search the opened PDF for a text query and return matching snippets with page numbers.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            query: z.string().min(1).describe("Text to search for (case-insensitive)"),
            limit: z.number().int().min(1).max(50).optional().describe("Maximum matches to return (default 20)"),
          }),
        }
      ),
      tool(
        async ({ resource_id }: { resource_id?: string }) => closeDocument("pdf", "pdf", resource_id),
        {
          name: "mcp__pdf__delete_document",
          description: "Close the opened PDF and remove it (and its imported working copy) from this session.",
          schema: z.object({ resource_id: RESOURCE_ID_SCHEMA }),
        }
      )
    );
  }

  if (connected.has("design")) {
    const saveSynced = async (record: AppResourceRecord, doc: import("./design-studio-ops.js").DesignDocument) => {
      doc.updatedAt = new Date().toISOString();
      await writeAppResourceText(sessionId, record.id, JSON.stringify(doc, null, 2));
    };

    const resolveOrHint = async (
      resourceId?: string
    ): Promise<{ error: string } | { record: AppResourceRecord }> => {
      const record = await resolveResourceForTool(sessionId, "design", resourceId);
      if (!record) {
        return { error: "No design file is open in Design Studio. Call mcp__design__create_document({ name: \"...\" }) first (or mcp__design__open_document with a .nxdesign.json path)." };
      }
      return { record };
    };

    tools.push(
      tool(
        async ({
          name,
          page_name,
          background,
          tokens,
        }: {
          name: string;
          page_name?: string;
          background?: string;
          tokens?: {
            colors?: Record<string, string>;
            fonts?: Record<string, string>;
            radii?: Record<string, number>;
            spacing?: Record<string, number>;
          };
        }) => {
          const denial = await gateWrite("mcp__design__create_document", [name]);
          if (denial) return denial;
          try {
            const record = await createDesignAppResource({
              sessionId,
              workspaceRoot: options.projectRoot,
              name,
              pageName: page_name,
              background,
              tokens,
              mode: options.mode,
              fromAgent: true,
            });
            return JSON.stringify({
              ok: true,
              resource_id: record.id,
              name: record.name,
              path: record.originalPath || record.storedPath,
              hint: "Design Studio opened in the sidebar! Now call mcp__design__add_frame (with nested children trees to draw full screens in one call each) or mcp__design__batch_nodes.",
            });
          } catch (error: any) {
            return `Could not create design document: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__design__create_document",
          description: "Create a new built-in Design Studio vector/UI file (.nxdesign.json), open it live in the sidebar studio, and optionally seed design tokens (colors, fonts, radii, spacing). No external app or API key needed.",
          schema: z.object({
            name: z.string().min(1).describe("Design project name, e.g. 'Mobile Banking App'"),
            page_name: z.string().optional().describe("Initial page name (default: 'Page 1')"),
            background: z.string().optional().describe("Canvas background color (default: '#11151E')"),
            tokens: z.object({
              colors: z.record(z.string(), z.string()).optional(),
              fonts: z.record(z.string(), z.string()).optional(),
              radii: z.record(z.string(), z.number()).optional(),
              spacing: z.record(z.string(), z.number()).optional(),
            }).optional().describe("Optional design token overrides (referenced as $tokenName or var(--tokenName))"),
          }),
        }
      ),
      tool(
        async ({ path: filePath }: { path: string }) => openFromPath("design", filePath, "design"),
        {
          name: "mcp__design__open_document",
          description: "Open an existing .nxdesign.json or .ndesign file in the built-in Design Studio sidebar.",
          schema: z.object({
            path: z.string().min(1).describe("Workspace-relative or absolute path to a .nxdesign.json or .ndesign file"),
          }),
        }
      ),
      tool(
        async ({
          resource_id,
          page_id,
          frame_id,
          include_children,
        }: {
          resource_id?: string;
          page_id?: string;
          frame_id?: string;
          include_children?: boolean;
        }) => {
          const resolved = await resolveOrHint(resource_id);
          if ("error" in resolved) return resolved.error;
          try {
            const doc = await loadDesignDocument(resolved.record.storedPath);
            const summary = summarizeDesignDocument(doc, {
              pageId: page_id,
              frameId: frame_id,
              includeChildren: Boolean(include_children),
            });
            return capText(JSON.stringify(summary, null, 2), 20_000);
          } catch (error: any) {
            return `Could not read design document: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__design__get_document",
          description: "Inspect the open Design Studio document: pages, frames, design tokens, and optionally full node subtrees.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            page_id: z.string().optional().describe("Filter to a specific page ID or name"),
            frame_id: z.string().optional().describe("Inspect a single frame/node subtree in full detail"),
            include_children: z.boolean().optional().describe("Include full nested children JSON for every frame"),
          }),
        }
      ),
      tool(
        async ({
          resource_id,
          colors,
          fonts,
          radii,
          spacing,
        }: {
          resource_id?: string;
          colors?: Record<string, string>;
          fonts?: Record<string, string>;
          radii?: Record<string, number>;
          spacing?: Record<string, number>;
        }) => {
          const resolved = await resolveOrHint(resource_id);
          if ("error" in resolved) return resolved.error;
          const denial = await gateWrite("mcp__design__set_tokens", [resolved.record.storedPath]);
          if (denial) return denial;
          try {
            const doc = await loadDesignDocument(resolved.record.storedPath);
            if (colors) doc.tokens.colors = { ...doc.tokens.colors, ...colors };
            if (fonts) doc.tokens.fonts = { ...doc.tokens.fonts, ...fonts };
            if (radii) doc.tokens.radii = { ...doc.tokens.radii, ...radii };
            if (spacing) doc.tokens.spacing = { ...doc.tokens.spacing, ...spacing };
            await saveSynced(resolved.record, doc);
            return JSON.stringify({ ok: true, tokens: doc.tokens });
          } catch (error: any) {
            return `Could not update tokens: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__design__set_tokens",
          description: "Merge or update design system tokens (colors, fonts, radii, spacing). Nodes can reference colors as '$primary', '$surface', 'var(--accent)', etc.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            colors: z.record(z.string(), z.string()).optional(),
            fonts: z.record(z.string(), z.string()).optional(),
            radii: z.record(z.string(), z.number()).optional(),
            spacing: z.record(z.string(), z.number()).optional(),
          }),
        }
      ),
      tool(
        async ({
          resource_id,
          page_id,
          name,
          background,
        }: {
          resource_id?: string;
          page_id?: string;
          name: string;
          background?: string;
        }) => {
          const resolved = await resolveOrHint(resource_id);
          if ("error" in resolved) return resolved.error;
          const denial = await gateWrite("mcp__design__upsert_page", [resolved.record.storedPath]);
          if (denial) return denial;
          try {
            const doc = await loadDesignDocument(resolved.record.storedPath);
            const page = upsertPage(doc, { pageId: page_id, name, background });
            await saveSynced(resolved.record, doc);
            return JSON.stringify({ ok: true, pageId: page.id, name: page.name, background: page.background });
          } catch (error: any) {
            return `Could not upsert page: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__design__upsert_page",
          description: "Create a new page or rename/update an existing page background in the open Design Studio document.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            page_id: z.string().optional(),
            name: z.string().min(1),
            background: z.string().optional(),
          }),
        }
      ),
      tool(
        async ({
          resource_id,
          page_id,
          name,
          preset,
          x,
          y,
          width,
          height,
          fill,
          stroke,
          strokeWidth,
          radius,
          clipContent,
          shadow,
          children,
        }: {
          resource_id?: string;
          page_id?: string;
          name: string;
          preset?: FramePresetKey;
          x?: number;
          y?: number;
          width?: number;
          height?: number;
          fill?: any;
          stroke?: string | null;
          strokeWidth?: number;
          radius?: number | [number, number, number, number];
          clipContent?: boolean;
          shadow?: any;
          children?: Array<Record<string, unknown>>;
        }) => {
          const resolved = await resolveOrHint(resource_id);
          if ("error" in resolved) return resolved.error;
          const denial = await gateWrite("mcp__design__add_frame", [resolved.record.storedPath]);
          if (denial) return denial;
          try {
            const doc = await loadDesignDocument(resolved.record.storedPath);
            const { page, frame } = addFrame(doc, {
              pageId: page_id,
              name,
              preset,
              x,
              y,
              width,
              height,
              fill,
              stroke,
              strokeWidth,
              radius,
              clipContent,
              shadow,
              children,
            });
            await saveSynced(resolved.record, doc);
            return JSON.stringify({
              ok: true,
              pageId: page.id,
              frameId: frame.id,
              name: frame.name,
              x: frame.x,
              y: frame.y,
              width: frame.width,
              height: frame.height,
              childCount: frame.children?.length ?? 0,
            });
          } catch (error: any) {
            return `Could not add frame: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__design__add_frame",
          description: "Add a screen/artboard frame (mobile 390×844, android 412×915, tablet 834×1194, desktop 1440×900, laptop 1280×800, square 1080×1080, slide 1920×1080, or custom width/height). Automatically places frames side-by-side when x/y are omitted. Pass nested `children` (frame/rect/ellipse/text/line/path/image/group) to draw an entire screen in a single call! Fills accept hex, token ('$primary'), or linear gradient ({ type: 'linear', angle: 135, stops: [{ offset: 0, color: '#6366F1' }, { offset: 1, color: '#8B5CF6' }] }).",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            page_id: z.string().optional(),
            name: z.string().min(1).describe("Screen name, e.g. 'Onboarding 1 — Welcome'"),
            preset: z.enum(["mobile", "android", "tablet", "desktop", "laptop", "square", "slide"]).optional(),
            x: z.number().optional(),
            y: z.number().optional(),
            width: z.number().positive().optional(),
            height: z.number().positive().optional(),
            fill: z.any().optional().describe("Hex color, token ('$bg', '$surface'), null, or { type: 'linear', angle, stops }"),
            stroke: z.string().nullable().optional(),
            strokeWidth: z.number().optional(),
            radius: z.union([z.number(), z.tuple([z.number(), z.number(), z.number(), z.number()])]).optional(),
            clipContent: z.boolean().optional(),
            shadow: z.any().nullable().optional(),
            children: z.array(z.record(z.string(), z.any())).optional().describe("Nested child nodes (type: 'rect'|'ellipse'|'text'|'line'|'path'|'image'|'group'|'frame')"),
          }),
        }
      ),
      tool(
        async ({
          resource_id,
          page_id,
          operations,
        }: {
          resource_id?: string;
          page_id?: string;
          operations: Array<{
            op: "add" | "update" | "delete" | "duplicate" | "reorder";
            parentId?: string;
            nodeId?: string;
            node?: Record<string, unknown>;
            patch?: Record<string, unknown>;
            index?: number;
            offsetX?: number;
            offsetY?: number;
          }>;
        }) => {
          const resolved = await resolveOrHint(resource_id);
          if ("error" in resolved) return resolved.error;
          const denial = await gateWrite("mcp__design__batch_nodes", [resolved.record.storedPath]);
          if (denial) return denial;
          try {
            const doc = await loadDesignDocument(resolved.record.storedPath);
            const res = applyNodeOperations(doc, page_id, operations as DesignNodeOperation[]);
            await saveSynced(resolved.record, doc);
            return JSON.stringify({ ok: res.errors.length === 0, ...res });
          } catch (error: any) {
            return `Could not apply node operations: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__design__batch_nodes",
          description: "Apply multiple design operations atomically in one turn: add, update, delete, duplicate, or reorder nodes across any frame or group.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            page_id: z.string().optional(),
            operations: z.array(z.object({
              op: z.enum(["add", "update", "delete", "duplicate", "reorder"]),
              parentId: z.string().optional(),
              nodeId: z.string().optional(),
              node: z.record(z.string(), z.any()).optional(),
              patch: z.record(z.string(), z.any()).optional(),
              index: z.number().optional(),
              offsetX: z.number().optional(),
              offsetY: z.number().optional(),
            })).min(1),
          }),
        }
      ),
      tool(
        async ({
          resource_id,
          node_id,
          patch,
        }: {
          resource_id?: string;
          node_id: string;
          patch: Record<string, unknown>;
        }) => {
          const resolved = await resolveOrHint(resource_id);
          if ("error" in resolved) return resolved.error;
          const denial = await gateWrite("mcp__design__update_node", [resolved.record.storedPath]);
          if (denial) return denial;
          try {
            const doc = await loadDesignDocument(resolved.record.storedPath);
            const res = applyNodeOperations(doc, undefined, [{ op: "update", nodeId: node_id, patch }]);
            if (res.errors.length) return `Update failed: ${res.errors.join("; ")}`;
            await saveSynced(resolved.record, doc);
            return JSON.stringify({ ok: true, nodeId: node_id });
          } catch (error: any) {
            return `Could not update node: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__design__update_node",
          description: "Update properties (x, y, width, height, fill, stroke, radius, text, fontSize, fontWeight, color, opacity, shadow, visible, locked, rotation, d, etc.) of a single node by ID.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            node_id: z.string().min(1),
            patch: z.record(z.string(), z.any()),
          }),
        }
      ),
      tool(
        async ({ resource_id, node_id }: { resource_id?: string; node_id: string }) => {
          const resolved = await resolveOrHint(resource_id);
          if ("error" in resolved) return resolved.error;
          const denial = await gateWrite("mcp__design__delete_node", [resolved.record.storedPath]);
          if (denial) return denial;
          try {
            const doc = await loadDesignDocument(resolved.record.storedPath);
            const res = applyNodeOperations(doc, undefined, [{ op: "delete", nodeId: node_id }]);
            if (res.errors.length) return `Delete failed: ${res.errors.join("; ")}`;
            await saveSynced(resolved.record, doc);
            return JSON.stringify({ ok: true, deletedNodeId: node_id });
          } catch (error: any) {
            return `Could not delete node: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__design__delete_node",
          description: "Delete a frame or node from the open Design Studio document by ID.",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            node_id: z.string().min(1),
          }),
        }
      ),
      tool(
        async ({
          resource_id,
          frame_id,
          page_id,
          output_path,
        }: {
          resource_id?: string;
          frame_id?: string;
          page_id?: string;
          output_path?: string;
        }) => {
          const resolved = await resolveOrHint(resource_id);
          if ("error" in resolved) return resolved.error;
          try {
            const doc = await loadDesignDocument(resolved.record.storedPath);
            let svg = "";
            let label = "";
            if (frame_id) {
              const loc = findNodeById(doc, frame_id);
              if (!loc) return `Frame "${frame_id}" not found.`;
              svg = renderFrameToSvg(doc, loc.node);
              label = loc.node.name;
            } else {
              const page = resolvePage(doc, page_id);
              svg = renderPageToSvg(doc, page);
              label = page.name;
            }
            if (output_path) {
              const denial = await gateWrite("mcp__design__export_svg", [output_path]);
              if (denial) return denial;
              const { safePath } = await import("./path-guard.js");
              const abs = await safePath(options.projectRoot, output_path);
              await fs.mkdir(path.dirname(abs), { recursive: true });
              await fs.writeFile(abs, svg, "utf8");
              return JSON.stringify({ ok: true, label, path: abs, bytes: Buffer.byteLength(svg, "utf8") });
            }
            return capText(svg, 24_000);
          } catch (error: any) {
            return `Could not export SVG: ${error?.message || String(error)}`;
          }
        },
        {
          name: "mcp__design__export_svg",
          description: "Compile a single frame or an entire Design Studio page into clean standalone SVG (pasteable into Figma/Illustrator or saved straight to disk).",
          schema: z.object({
            resource_id: RESOURCE_ID_SCHEMA,
            frame_id: z.string().optional().describe("Export a single frame by ID (omit to export the whole page)"),
            page_id: z.string().optional(),
            output_path: z.string().optional().describe("Optional workspace-relative path to write the .svg file"),
          }),
        }
      ),
      tool(
        async ({ resource_id }: { resource_id?: string }) => closeDocument("design", "design", resource_id),
        {
          name: "mcp__design__delete_document",
          description: "Close the opened Design Studio file and remove it from this session.",
          schema: z.object({ resource_id: RESOURCE_ID_SCHEMA }),
        }
      )
    );
  }

  return tools;
}
