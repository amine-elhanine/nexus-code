import JSZip from "jszip";

export type RenderedSheet = { name: string; html: string };

function escapeCellHtml(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function rowsToHtmlTable(rows: string[][]): string {
  if (!rows.length) {
    return "<table><tbody><tr><td><em>Empty sheet</em></td></tr></tbody></table>";
  }
  const width = Math.max(1, ...rows.map((r) => r.length));
  const head = rows[0] || [];
  const ths = Array.from({ length: width }, (_, i) => `<th>${escapeCellHtml(head[i] ?? "")}</th>`).join("");
  const trs = rows
    .slice(1)
    .map((row) => `<tr>${Array.from({ length: width }, (_, i) => `<td>${escapeCellHtml(row[i] ?? "")}</td>`).join("")}</tr>`)
    .join("");
  return `<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
}

function parseDelimitedText(text: string, delimiter: string): string[][] {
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
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c !== ""));
}

function colRefToIndex(ref: string): number {
  const letters = ref.replace(/\d+/g, "").toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

function extractXmlText(el: Element): string {
  const tNodes = el.getElementsByTagName("t");
  if (tNodes.length > 0) {
    let joined = "";
    for (let i = 0; i < tNodes.length; i++) joined += tNodes[i].textContent ?? "";
    return joined;
  }
  return el.textContent ?? "";
}

/**
 * Zero-dependency-CVE spreadsheet preview parser (CSV/TSV + OOXML `.xlsx` via JSZip).
 * Returns HTML tables ready to be passed through `sanitizeHtml()`.
 */
export async function renderSpreadsheetToSheets(
  bytes: Uint8Array,
  fileName: string,
): Promise<RenderedSheet[]> {
  const ext = (fileName.split(".").pop() || "").toLowerCase();
  if (ext === "csv" || ext === "tsv") {
    const text = new TextDecoder().decode(bytes);
    const delimiter = ext === "tsv" ? "\t" : ",";
    const rows = parseDelimitedText(text, delimiter);
    return [{ name: fileName, html: rowsToHtmlTable(rows) }];
  }
  if (ext === "xls") {
    throw new Error("Legacy .xls spreadsheets cannot be previewed in-app. Convert to .xlsx or download to open it.");
  }

  const zip = await JSZip.loadAsync(bytes);
  const parser = new DOMParser();

  // Shared strings table
  const sharedStrings: string[] = [];
  const ssFile = zip.file("xl/sharedStrings.xml");
  if (ssFile) {
    const ssDoc = parser.parseFromString(await ssFile.async("string"), "application/xml");
    const siList = ssDoc.getElementsByTagName("si");
    for (let i = 0; i < siList.length; i++) {
      sharedStrings.push(extractXmlText(siList[i]));
    }
  }

  // Workbook sheet names & relationship IDs
  const sheetEntries: Array<{ name: string; target: string }> = [];
  const wbFile = zip.file("xl/workbook.xml");
  const relsFile = zip.file("xl/_rels/workbook.xml.rels");
  const relMap = new Map<string, string>();
  if (relsFile) {
    const relDoc = parser.parseFromString(await relsFile.async("string"), "application/xml");
    const rels = relDoc.getElementsByTagName("Relationship");
    for (let i = 0; i < rels.length; i++) {
      const id = rels[i].getAttribute("Id") || "";
      const target = (rels[i].getAttribute("Target") || "").replace(/^\/+/, "");
      if (id && target) {
        relMap.set(id, target.startsWith("xl/") ? target : `xl/${target}`);
      }
    }
  }
  if (wbFile) {
    const wbDoc = parser.parseFromString(await wbFile.async("string"), "application/xml");
    const sheets = wbDoc.getElementsByTagName("sheet");
    for (let i = 0; i < sheets.length; i++) {
      const name = sheets[i].getAttribute("name") || `Sheet${i + 1}`;
      const rid =
        sheets[i].getAttribute("r:id") ||
        sheets[i].getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id") ||
        "";
      const target = relMap.get(rid) || `xl/worksheets/sheet${i + 1}.xml`;
      sheetEntries.push({ name, target });
    }
  }

  if (!sheetEntries.length) {
    const fallbackFiles = Object.keys(zip.files)
      .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n) && !zip.files[n].dir)
      .sort();
    fallbackFiles.forEach((target, idx) => sheetEntries.push({ name: `Sheet${idx + 1}`, target }));
  }

  const out: RenderedSheet[] = [];
  for (const entry of sheetEntries.slice(0, 20)) {
    const wsFile = zip.file(entry.target);
    if (!wsFile) continue;
    const wsDoc = parser.parseFromString(await wsFile.async("string"), "application/xml");
    const rowNodes = wsDoc.getElementsByTagName("row");
    const rows: string[][] = [];
    for (let r = 0; r < Math.min(rowNodes.length, 500); r++) {
      const rowArr: string[] = [];
      const cells = rowNodes[r].getElementsByTagName("c");
      for (let c = 0; c < cells.length; c++) {
        const cellEl = cells[c];
        const ref = cellEl.getAttribute("r") || "";
        const colIdx = ref ? colRefToIndex(ref) : rowArr.length;
        const type = cellEl.getAttribute("t") || "";
        let value = "";
        if (type === "inlineStr") {
          const isNode = cellEl.getElementsByTagName("is")[0];
          value = isNode ? extractXmlText(isNode) : "";
        } else {
          const vNode = cellEl.getElementsByTagName("v")[0];
          const rawVal = vNode?.textContent ?? "";
          if (type === "s") {
            const idx = Number(rawVal);
            value = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : "";
          } else {
            value = rawVal;
          }
        }
        while (rowArr.length < colIdx) rowArr.push("");
        rowArr[colIdx] = value;
      }
      if (rowArr.some((v) => v !== "")) rows.push(rowArr);
    }
    out.push({ name: entry.name, html: rowsToHtmlTable(rows) });
  }

  if (!out.length) {
    throw new Error(`No readable sheets found in ${fileName}.`);
  }
  return out;
}
