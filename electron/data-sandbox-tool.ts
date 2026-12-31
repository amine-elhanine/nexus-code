// Zero-config Data Sandbox for Home & Code data analysis:
// - Uses `uv` or verified Python 3 when available on the host.
// - Always provides a built-in Node.js Data & SVG Chart engine (running via
//   ELECTRON_RUN_AS_NODE=1 so zero host Python installation is required) with
//   CSV/JSON/XLSX loaders, statistical aggregations, linear regression, and
//   publication-quality SVG chart generation (`saveSvgChart`).

import crypto from "node:crypto";
import { promises as fs, existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { z } from "zod";
import { tool, type AgentTool } from "./agentcore/tools.js";
import { scrubSecretEnv } from "./child-env.js";
import { boundedExecFile, type BoundedExecOptions } from "./shell-subprocess.js";
import { safePath } from "./project-tools.js";
import { getBlockedStatePathReason } from "./state-guard.js";
import { snapshotArtifactVersion } from "./home-artifact-service.js";
import { planCommandSandbox, sandboxArgvPrefix, sandboxEnvAdditions } from "./os-sandbox.js";
import { getAppSettings } from "./store.js";
import type { ArtifactItem } from "./artifacts-service.js";

const EXEC_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_CHARS = 12_000;
const EXPORTABLE_EXTS = new Set([".png", ".svg", ".jpg", ".jpeg", ".csv", ".tsv", ".xlsx", ".json", ".html", ".md", ".txt", ".pdf"]);

async function execSandbox(
  file: string,
  args: string[],
  options: BoundedExecOptions
): Promise<{ stdout: string; stderr: string; code: number | null; timedOut?: boolean }> {
  try {
    const res = await boundedExecFile(file, args, options);
    return { stdout: res.stdout, stderr: res.stderr, code: 0 };
  } catch (err: any) {
    const timedOut = Boolean(err?.killed);
    const rawCode = err?.code;
    const code = typeof rawCode === "number" ? rawCode : null;
    return {
      stdout: String(err?.stdout ?? ""),
      stderr: String(err?.stderr ?? (err?.message || "")),
      code,
      timedOut,
    };
  }
}

export type PythonRuntimeInfo =
  | { kind: "uv"; bin: string }
  | { kind: "python"; bin: string; prefixArgs: string[] }
  | { kind: "none" };

let cachedPythonRuntime: PythonRuntimeInfo | null = null;

/** Probes for `uv` or a genuine Python 3 binary (defeating the Windows Store stub). */
export async function detectPythonRuntime(forceRefresh = false): Promise<PythonRuntimeInfo> {
  if (cachedPythonRuntime && !forceRefresh) return cachedPythonRuntime;

  const uvRes = await execSandbox("uv", ["--version"], {
    timeout: 4000,
    maxBuffer: 64_000,
    env: scrubSecretEnv(),
  });
  if (uvRes.code === 0 && /^uv\s+/i.test(uvRes.stdout.trim())) {
    cachedPythonRuntime = { kind: "uv", bin: "uv" };
    return cachedPythonRuntime;
  }

  const candidates: Array<{ bin: string; prefixArgs: string[] }> = process.platform === "win32"
    ? [{ bin: "py", prefixArgs: ["-3"] }, { bin: "python", prefixArgs: [] }, { bin: "python3", prefixArgs: [] }]
    : [{ bin: "python3", prefixArgs: [] }, { bin: "python", prefixArgs: [] }];

  for (const c of candidates) {
    const res = await execSandbox(c.bin, [...c.prefixArgs, "-c", "import sys; print(sys.version_info[0])"], {
      timeout: 4000,
      maxBuffer: 64_000,
      env: scrubSecretEnv(),
    });
    if (res.code === 0 && res.stdout.trim().startsWith("3")) {
      cachedPythonRuntime = { kind: "python", bin: c.bin, prefixArgs: c.prefixArgs };
      return cachedPythonRuntime;
    }
  }

  cachedPythonRuntime = { kind: "none" };
  return cachedPythonRuntime;
}

/** Parses CSV/TSV text into objects keyed by header names with automatic numeric coercion. */
export function parseSimpleCsv(raw: string): Array<Record<string, string | number>> {
  const lines = String(raw || "").split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const delim = lines[0].includes("\t") && !lines[0].includes(",") ? "\t" : ",";

  const splitRow = (line: string): string[] => {
    const cells: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "\"") {
        if (inQuotes && line[i + 1] === "\"") {
          cur += "\"";
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === delim && !inQuotes) {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  };

  const headers = splitRow(lines[0]).map((h, i) => h || `col_${i + 1}`);
  const out: Array<Record<string, string | number>> = [];
  for (let i = 1; i < lines.length; i++) {
    const row = splitRow(lines[i]);
    const rec: Record<string, string | number> = {};
    for (let c = 0; c < headers.length; c++) {
      const rawVal = row[c] ?? "";
      if (rawVal !== "" && /^-?\d+(?:\.\d+)?$/.test(rawVal)) {
        const n = Number(rawVal);
        rec[headers[c]] = Number.isFinite(n) ? n : rawVal;
      } else {
        rec[headers[c]] = rawVal;
      }
    }
    out.push(rec);
  }
  return out;
}

const CHART_PALETTE = ["#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#06b6d4"];

function escXml(s: string): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface ChartDatasetSpec {
  label?: string;
  data: number[];
  color?: string;
}

export interface SvgChartSpec {
  type?: "bar" | "line" | "scatter" | "pie";
  title?: string;
  labels: string[];
  datasets: ChartDatasetSpec[];
  xLabel?: string;
  yLabel?: string;
  width?: number;
  height?: number;
}

/** Zero-config deterministic SVG chart generator for data-analysis reports. */
export function renderSvgChart(spec: SvgChartSpec): string {
  const width = Math.max(480, Math.min(spec.width ?? 760, 1400));
  const height = Math.max(320, Math.min(spec.height ?? 440, 900));
  const pad = { top: 56, right: 32, bottom: 64, left: 72 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const labels = Array.isArray(spec.labels) ? spec.labels.map(String) : [];
  const datasets = (Array.isArray(spec.datasets) ? spec.datasets : []).map((d, idx) => ({
    label: d.label || `Series ${idx + 1}`,
    data: Array.isArray(d.data) ? d.data.map((n) => (Number.isFinite(Number(n)) ? Number(n) : 0)) : [],
    color: d.color || CHART_PALETTE[idx % CHART_PALETTE.length],
  }));

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="background:#0b1118;color:#e2e8f0;font-family:system-ui,-apple-system,sans-serif">`,
  ];
  if (spec.title) {
    parts.push(`<text x="${width / 2}" y="28" text-anchor="middle" fill="#f8fafc" font-size="16" font-weight="600">${escXml(spec.title)}</text>`);
  }

  if (spec.type === "pie" && datasets[0]) {
    const vals = datasets[0].data.map((v) => Math.max(0, v));
    const total = vals.reduce((a, b) => a + b, 0) || 1;
    const cx = pad.left + plotW * 0.36;
    const cy = pad.top + plotH * 0.5;
    const r = Math.min(plotW * 0.32, plotH * 0.44);
    let angle = -Math.PI / 2;
    vals.forEach((v, i) => {
      const slice = (v / total) * Math.PI * 2;
      const x1 = cx + r * Math.cos(angle);
      const y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(angle + slice);
      const y2 = cy + r * Math.sin(angle + slice);
      const large = slice > Math.PI ? 1 : 0;
      const color = CHART_PALETTE[i % CHART_PALETTE.length];
      parts.push(`<path d="M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z" fill="${color}" stroke="#0b1118" stroke-width="2" />`);
      const ly = pad.top + 24 + i * 24;
      const lx = pad.left + plotW * 0.72;
      parts.push(`<rect x="${lx}" y="${ly - 10}" width="12" height="12" rx="2" fill="${color}" />`);
      parts.push(`<text x="${lx + 18}" y="${ly}" fill="#cbd5e1" font-size="12">${escXml(labels[i] || `Item ${i + 1}`)} (${((v / total) * 100).toFixed(1)}%)</text>`);
      angle += slice;
    });
    parts.push("</svg>");
    return parts.join("\n");
  }

  const allVals = datasets.flatMap((d) => d.data);
  const rawMax = Math.max(0, ...allVals);
  const rawMin = Math.min(0, ...allVals);
  const span = rawMax - rawMin || 1;
  const maxY = rawMax + span * 0.08;
  const minY = rawMin < 0 ? rawMin - span * 0.08 : 0;
  const yScale = (val: number) => pad.top + plotH - ((val - minY) / (maxY - minY || 1)) * plotH;

  // Grid lines & Y ticks
  for (let t = 0; t <= 5; t++) {
    const val = minY + ((maxY - minY) * t) / 5;
    const y = yScale(val);
    parts.push(`<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${pad.left + plotW}" y2="${y.toFixed(1)}" stroke="#1e293b" stroke-width="1" />`);
    const labelText = Math.abs(val) >= 1000 ? val.toFixed(0) : Number.isInteger(val) ? String(val) : val.toFixed(2);
    parts.push(`<text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#94a3b8" font-size="11">${escXml(labelText)}</text>`);
  }

  // Axes
  parts.push(`<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + plotH}" stroke="#475569" stroke-width="1.5" />`);
  parts.push(`<line x1="${pad.left}" y1="${yScale(0).toFixed(1)}" x2="${pad.left + plotW}" y2="${yScale(0).toFixed(1)}" stroke="#475569" stroke-width="1.5" />`);

  const nCols = Math.max(1, labels.length, ...datasets.map((d) => d.data.length));
  const groupW = plotW / nCols;
  const chartType = spec.type || "bar";

  if (chartType === "bar") {
    const barGap = 4;
    const barW = Math.max(6, (groupW * 0.72) / Math.max(1, datasets.length) - barGap);
    datasets.forEach((ds, dIdx) => {
      ds.data.forEach((val, i) => {
        const x = pad.left + i * groupW + groupW * 0.14 + dIdx * (barW + barGap);
        const yZero = yScale(0);
        const yVal = yScale(val);
        const yTop = Math.min(yZero, yVal);
        const barH = Math.max(1, Math.abs(yZero - yVal));
        parts.push(`<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="${ds.color}" />`);
      });
    });
  } else {
    datasets.forEach((ds) => {
      const pts = ds.data.map((val, i) => ({
        x: pad.left + i * groupW + groupW * 0.5,
        y: yScale(val),
      }));
      if (chartType === "line" && pts.length > 1) {
        const dAttr = pts.map((p, idx) => `${idx === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
        parts.push(`<path d="${dAttr}" fill="none" stroke="${ds.color}" stroke-width="2.5" />`);
      }
      pts.forEach((p) => {
        parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="${ds.color}" stroke="#0b1118" stroke-width="1.5" />`);
      });
    });
  }

  for (let i = 0; i < nCols; i++) {
    const lbl = labels[i] ?? String(i + 1);
    const x = pad.left + i * groupW + groupW * 0.5;
    parts.push(`<text x="${x.toFixed(1)}" y="${pad.top + plotH + 18}" text-anchor="middle" fill="#cbd5e1" font-size="11">${escXml(lbl.slice(0, 16))}</text>`);
  }

  if (spec.xLabel) {
    parts.push(`<text x="${pad.left + plotW / 2}" y="${height - 14}" text-anchor="middle" fill="#94a3b8" font-size="12">${escXml(spec.xLabel)}</text>`);
  }
  if (spec.yLabel) {
    parts.push(`<text x="18" y="${pad.top + plotH / 2}" text-anchor="middle" fill="#94a3b8" font-size="12" transform="rotate(-90 18 ${pad.top + plotH / 2})">${escXml(spec.yLabel)}</text>`);
  }

  if (datasets.length > 1) {
    datasets.forEach((ds, idx) => {
      const lx = pad.left + idx * 120;
      parts.push(`<rect x="${lx}" y="38" width="10" height="10" rx="2" fill="${ds.color}" />`);
      parts.push(`<text x="${lx + 15}" y="47" fill="#cbd5e1" font-size="11">${escXml(ds.label)}</text>`);
    });
  }

  parts.push("</svg>");
  return parts.join("\n");
}

function buildNodePreludeSource(projectRoot: string, outputDir: string, distExcelJsUrl: string): string {
  return `
import fs from "node:fs";
import path from "node:path";

export const WORKSPACE_DIR = ${JSON.stringify(projectRoot)};
export const OUTPUT_DIR = ${JSON.stringify(outputDir)};

function safeReadWorkspaceFile(relPath) {
  const clean = String(relPath || "").replace(/\\\\/g, "/").replace(/^\\/+/, "");
  const resolved = path.resolve(WORKSPACE_DIR, clean);
  if (resolved !== WORKSPACE_DIR && !resolved.startsWith(WORKSPACE_DIR + path.sep)) {
    throw new Error("Path escapes workspace: " + relPath);
  }
  return resolved;
}

export function loadJson(relPath) {
  return JSON.parse(fs.readFileSync(safeReadWorkspaceFile(relPath), "utf8"));
}

export function loadCsv(relPath) {
  const raw = fs.readFileSync(safeReadWorkspaceFile(relPath), "utf8");
  const lines = raw.split(/\\r?\\n/).filter((l) => l.trim().length > 0);
  if (!lines.length) return [];
  const delim = lines[0].includes("\\t") && !lines[0].includes(",") ? "\\t" : ",";
  const splitRow = (line) => {
    const out = []; let cur = ""; let q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') { if (q && line[i+1] === '"') { cur += '"'; i++; } else q = !q; }
      else if (c === delim && !q) { out.push(cur.trim()); cur = ""; }
      else cur += c;
    }
    out.push(cur.trim());
    return out;
  };
  const headers = splitRow(lines[0]).map((h, i) => h || "col_" + (i + 1));
  return lines.slice(1).map((line) => {
    const vals = splitRow(line);
    const obj = {};
    headers.forEach((h, i) => {
      const v = vals[i] ?? "";
      obj[h] = (v !== "" && /^-?\\d+(?:\\.\\d+)?$/.test(v)) ? Number(v) : v;
    });
    return obj;
  });
}

export async function loadXlsx(relPath) {
  const ExcelJS = (await import(${JSON.stringify(distExcelJsUrl)})).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(safeReadWorkspaceFile(relPath));
  const out = {};
  wb.eachSheet((ws) => {
    const rows = [];
    ws.eachRow((row) => {
      rows.push(row.values.slice(1).map((v) => (v && typeof v === "object" && "result" in v ? v.result : v)));
    });
    out[ws.name] = rows;
  });
  return out;
}

export const sum = (arr) => arr.reduce((a, b) => a + Number(b || 0), 0);
export const mean = (arr) => (arr.length ? sum(arr) / arr.length : 0);
export const min = (arr) => (arr.length ? Math.min(...arr.map(Number)) : 0);
export const max = (arr) => (arr.length ? Math.max(...arr.map(Number)) : 0);
export function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr.map(Number)].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function stdev(arr) {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  return Math.sqrt(arr.reduce((acc, v) => acc + Math.pow(Number(v) - m, 2), 0) / (arr.length - 1));
}
export function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr.map(Number)].sort((a, b) => a - b);
  const idx = (Math.max(0, Math.min(100, p)) / 100) * (s.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
}
export function groupBy(rows, keyFn) {
  const out = {};
  for (const r of rows) {
    const k = typeof keyFn === "function" ? String(keyFn(r)) : String(r[keyFn]);
    (out[k] = out[k] || []).push(r);
  }
  return out;
}
export function linearRegression(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return { slope: 0, intercept: ys[0] || 0, r2: 0 };
  const mx = mean(xs.slice(0, n)); const my = mean(ys.slice(0, n));
  let num = 0; let den = 0; let sst = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += Math.pow(xs[i] - mx, 2);
    sst += Math.pow(ys[i] - my, 2);
  }
  const slope = den ? num / den : 0;
  const intercept = my - slope * mx;
  let sse = 0;
  for (let i = 0; i < n; i++) sse += Math.pow(ys[i] - (slope * xs[i] + intercept), 2);
  const r2 = sst ? Math.max(0, 1 - sse / sst) : 1;
  return { slope, intercept, r2 };
}
export function formatTable(rows) {
  if (!rows.length) return "(empty table)";
  const keys = Object.keys(rows[0]);
  const lines = ["| " + keys.join(" | ") + " |", "| " + keys.map(() => "---").join(" | ") + " |"];
  for (const r of rows) lines.push("| " + keys.map((k) => String(r[k] ?? "")).join(" | ") + " |");
  return lines.join("\\n");
}
export function saveOutputText(filename, content) {
  const name = path.basename(String(filename || "output.txt")).replace(/[^a-zA-Z0-9._-]/g, "-");
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const target = path.join(OUTPUT_DIR, name);
  fs.writeFileSync(target, String(content), "utf8");
  return name;
}
export function saveSvgChart(spec) {
  const render = ${renderSvgChart.toString()};
  const escXml = ${escXml.toString()};
  const CHART_PALETTE = ${JSON.stringify(CHART_PALETTE)};
  const svg = render(spec);
  let name = path.basename(String(spec?.filename || "chart.svg")).replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!name.toLowerCase().endsWith(".svg")) name += ".svg";
  saveOutputText(name, svg);
  return name;
}
`;
}

export function createDataSandboxTool(options: {
  projectRoot: string;
  beforeEdit?: (info: { tool: string; files: string[] }) => Promise<string | null>;
  beforeExec?: (info: { tool: string; command: string; cwd: string }) => Promise<string | null>;
  onArtifact?: (artifact: ArtifactItem) => void;
}): AgentTool {
  return tool(
    async ({
      language = "auto",
      code,
      packages,
    }: {
      language?: "auto" | "python" | "javascript";
      code: string;
      description?: string;
      packages?: string[];
    }) => {
      const root = path.resolve(options.projectRoot);
      const runDir = path.join(root, ".nexus", "data-sandbox", `run-${crypto.randomUUID().slice(0, 8)}`);
      const outDir = path.join(runDir, "outputs");
      await fs.mkdir(outDir, { recursive: true });

      try {
        let mode: "python" | "javascript";
        const runtime = await detectPythonRuntime();
        if (language === "javascript") {
          mode = "javascript";
        } else if (language === "python") {
          if (runtime.kind === "none") {
            return "No Python 3 interpreter or `uv` runtime is installed on this machine. Re-run `run_data_analysis` with `language: \"javascript\"` using the built-in helpers: `loadCsv(relPath)`, `loadJson(relPath)`, `loadXlsx(relPath)`, `sum`, `mean`, `median`, `stdev`, `percentile`, `groupBy`, `linearRegression`, `formatTable`, `saveOutputText(filename, text)`, and `saveSvgChart({ filename, type, title, labels, datasets, xLabel, yLabel })`.";
          }
          mode = "python";
        } else {
          // auto: use Python only if Python exists AND code looks Pythonic (or doesn't use JS prelude syntax)
          const looksPython = /^\s*(?:import\s+\w|from\s+\w+\s+import|def\s+\w|async\s+def\s+\w)/m.test(code);
          const looksJs = !looksPython && /\b(?:const|let|loadCsv|loadXlsx|saveSvgChart|console\.log)\b/.test(code);
          mode = !looksJs && runtime.kind !== "none" ? "python" : "javascript";
        }

        if (options.beforeExec) {
          const preview = mode === "python" && packages?.length
            ? `python (${packages.join(", ")}) data analysis`
            : `${mode} data analysis`;
          const denial = await options.beforeExec({ tool: "run_data_analysis", command: preview, cwd: root });
          if (denial) return denial;
        }

        const appSettings = await getAppSettings().catch(() => null);
        const sandboxPlan = planCommandSandbox({
          projectRoot: root,
          mode: (appSettings?.commandSandbox as any) || "off",
        });
        if (sandboxPlan.kind === "windows-env" || sandboxPlan.kind === "macos-exec" || sandboxPlan.kind === "linux-bwrap") {
          await fs.mkdir(path.join(root, ".nexus", "tmp"), { recursive: true }).catch(() => {});
        }
        const runInSandbox = async (bin: string, args: string[], execOpts: BoundedExecOptions) => {
          const prefix = sandboxArgvPrefix(sandboxPlan);
          const mergedEnv = { ...execOpts.env, ...sandboxEnvAdditions(sandboxPlan) };
          if (prefix.length > 0) {
            return await execSandbox(prefix[0], [...prefix.slice(1), bin, ...args], { ...execOpts, env: mergedEnv });
          }
          return await execSandbox(bin, args, { ...execOpts, env: mergedEnv });
        };

        let execResult: { stdout: string; stderr: string; code: number | null; timedOut?: boolean };

        if (mode === "javascript") {
          let excelEntry = path.join(process.cwd(), "node_modules", "exceljs", "excel.js");
          try {
            const req = createRequire(import.meta.url);
            excelEntry = req.resolve("exceljs");
          } catch { /* fallback to cwd path */ }
          const preludePath = path.join(runDir, "nexus-data-prelude.mjs");
          const scriptPath = path.join(runDir, "analysis.mjs");
          await fs.writeFile(
            preludePath,
            buildNodePreludeSource(root, outDir, existsSync(excelEntry) ? `file:///${excelEntry.replace(/\\/g, "/")}` : "exceljs"),
            "utf8"
          );
          const wrapped = `import {
  WORKSPACE_DIR, OUTPUT_DIR, loadJson, loadCsv, loadXlsx,
  sum, mean, median, stdev, percentile, groupBy, linearRegression,
  formatTable, saveOutputText, saveSvgChart
} from "./nexus-data-prelude.mjs";\n\n${code}\n`;
          await fs.writeFile(scriptPath, wrapped, "utf8");
          execResult = await runInSandbox(process.execPath, [scriptPath], {
            cwd: runDir,
            timeout: EXEC_TIMEOUT_MS,
            maxBuffer: 1_000_000,
            env: { ...scrubSecretEnv(), ELECTRON_RUN_AS_NODE: "1" },
          });
        } else {
          const scriptPath = path.join(runDir, "analysis.py");
          const headerDeps = packages?.length && runtime.kind === "uv"
            ? `# /// script\n# dependencies = ${JSON.stringify(packages)}\n# ///\n`
            : "";
          const pyCode = `${headerDeps}import os\nos.environ.setdefault("MPLBACKEND", "Agg")\n${code}\n`;
          await fs.writeFile(scriptPath, pyCode, "utf8");
          const pyEnv = { ...scrubSecretEnv(), MPLBACKEND: "Agg", NEXUS_WORKSPACE: root, NEXUS_OUTPUT_DIR: outDir, NEXUS_OUT_DIR: outDir };
          if (runtime.kind === "uv") {
            const args = ["run", "--quiet", ...(packages?.length ? packages.flatMap((pkg) => ["--with", pkg]) : []), scriptPath];
            execResult = await runInSandbox(runtime.bin, args, { cwd: root, timeout: EXEC_TIMEOUT_MS, maxBuffer: 1_000_000, env: pyEnv });
          } else if (runtime.kind === "python") {
            execResult = await runInSandbox(runtime.bin, [...runtime.prefixArgs, scriptPath], {
              cwd: root,
              timeout: EXEC_TIMEOUT_MS,
              maxBuffer: 1_000_000,
              env: pyEnv,
            });
          } else {
            throw new Error("Python runtime unavailable");
          }
        }

        // Copy generated output files back into workspace safely
        const copiedFiles: string[] = [];
        const entries = await fs.readdir(outDir, { withFileTypes: true }).catch(() => []);
        const candidateNames = entries
          .filter((e) => e.isFile() && EXPORTABLE_EXTS.has(path.extname(e.name).toLowerCase()))
          .map((e) => e.name);

        if (candidateNames.length && options.beforeEdit) {
          const gate = await options.beforeEdit({ tool: "run_data_analysis", files: candidateNames });
          if (gate) return gate;
        }

        for (const name of candidateNames) {
          if (getBlockedStatePathReason(name, root)) continue;
          let dest: string | null = null;
          try {
            dest = safePath(root, name);
          } catch {
            dest = null;
          }
          if (!dest) continue;
          await fs.copyFile(path.join(outDir, name), dest);
          copiedFiles.push(name);
          await snapshotArtifactVersion(root, name).catch(() => null);
          if (options.onArtifact) {
            options.onArtifact({
              id: name,
              sessionId: "",
              name,
              filename: name,
              path: name,
              content: "",
              status: "completed",
              userFacing: true,
              requestFeedback: false,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            });
          }
        }

        const outText = [
          `[Data Sandbox (${mode}) exit=${execResult.code ?? "null"}${execResult.timedOut ? " TIMED OUT" : ""}]`,
          execResult.stdout.trim() ? `Stdout:\n${execResult.stdout.trim().slice(0, MAX_OUTPUT_CHARS)}` : "",
          execResult.stderr.trim() ? `Stderr:\n${execResult.stderr.trim().slice(0, 4000)}` : "",
          copiedFiles.length ? `Saved outputs to workspace: ${copiedFiles.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        return outText;
      } finally {
        await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    {
      name: "run_data_analysis",
      description:
        "Execute Python (via uv/Python 3 when installed) or zero-config JavaScript data analysis, statistics, CSV/JSON/XLSX parsing, and SVG chart rendering in an isolated sandbox. In JavaScript mode, helpers `loadCsv(relPath)`, `loadJson(relPath)`, `loadXlsx(relPath)`, `sum`, `mean`, `median`, `stdev`, `percentile`, `groupBy`, `linearRegression`, `formatTable`, `saveOutputText(filename, text)`, and `saveSvgChart({ filename, type, title, labels, datasets, xLabel, yLabel })` are pre-imported.",
      schema: z.object({
        language: z.enum(["auto", "python", "javascript"]).optional().describe("Execution engine: 'auto' (default), 'javascript' (always available zero-config), or 'python'"),
        code: z.string().min(1).max(100_000).describe("Analysis script code to execute"),
        description: z.string().optional().describe("Short description of the analysis step"),
        packages: z.array(z.string()).max(10).optional().describe("Optional PyPI packages when running with uv"),
      }),
    }
  );
}
