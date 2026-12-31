// Pure Node vector & UI design document engine for Nexus Design Studio
// (built-in Figma-style design studio — MCP server: mcp__design__*).
//
// Zero Electron imports so it is fully unit-testable in plain Node and can be
// compiled into clean, standalone, Figma-pasteable SVG from anywhere.

import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write.js";

export type DesignNodeType =
  | "frame"
  | "rect"
  | "ellipse"
  | "text"
  | "line"
  | "path"
  | "image"
  | "group";

export type DesignGradientStop = {
  offset: number;
  color: string;
};

export type DesignLinearGradient = {
  type: "linear";
  angle?: number;
  stops: DesignGradientStop[];
};

export type DesignFill = string | DesignLinearGradient;

export type DesignShadow = {
  x?: number;
  y?: number;
  blur?: number;
  spread?: number;
  color: string;
};

export type DesignCornerRadius = number | [number, number, number, number];

export type DesignNode = {
  id: string;
  type: DesignNodeType;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  opacity?: number;
  visible?: boolean;
  locked?: boolean;
  clipContent?: boolean;
  fill?: DesignFill | null;
  stroke?: string | null;
  strokeWidth?: number;
  strokeDasharray?: string;
  radius?: DesignCornerRadius;
  shadow?: DesignShadow | null;
  // Text properties
  text?: string;
  fontSize?: number;
  fontFamily?: string;
  fontWeight?: string | number;
  lineHeight?: number;
  letterSpacing?: number;
  textAlign?: "left" | "center" | "right";
  color?: string;
  // Line endpoints (relative to node x/y)
  x2?: number;
  y2?: number;
  // Vector path
  d?: string;
  // Image source (data URI or https URL)
  src?: string;
  objectFit?: "cover" | "contain" | "fill";
  // Hierarchy
  children?: DesignNode[];
};

export type DesignPage = {
  id: string;
  name: string;
  background: string;
  children: DesignNode[];
};

export type DesignTokens = {
  colors: Record<string, string>;
  fonts: Record<string, string>;
  radii: Record<string, number>;
  spacing: Record<string, number>;
};

export type DesignDocument = {
  version: 1;
  name: string;
  updatedAt: string;
  tokens: DesignTokens;
  pages: DesignPage[];
};

export type FramePresetKey =
  | "mobile"
  | "android"
  | "tablet"
  | "desktop"
  | "laptop"
  | "square"
  | "slide";

export const FRAME_PRESETS: Record<FramePresetKey, { width: number; height: number; label: string }> = {
  mobile: { width: 390, height: 844, label: "iPhone 15 / Mobile (390×844)" },
  android: { width: 412, height: 915, label: "Android / Pixel (412×915)" },
  tablet: { width: 834, height: 1194, label: "iPad / Tablet (834×1194)" },
  desktop: { width: 1440, height: 900, label: "Desktop (1440×900)" },
  laptop: { width: 1280, height: 800, label: "Laptop (1280×800)" },
  square: { width: 1080, height: 1080, label: "Social Square (1080×1080)" },
  slide: { width: 1920, height: 1080, label: "Presentation Slide (1920×1080)" },
};

export const DEFAULT_DESIGN_TOKENS: DesignTokens = {
  colors: {
    bg: "#0B0F17",
    surface: "#121826",
    surfaceAlt: "#1B2436",
    border: "#2A364F",
    text: "#F8FAFC",
    muted: "#94A3B8",
    primary: "#6366F1",
    accent: "#10B981",
    danger: "#EF4444",
    warning: "#F59E0B",
  },
  fonts: {
    sans: "Inter, system-ui, -apple-system, 'Segoe UI', sans-serif",
    mono: "'JetBrains Mono', ui-monospace, monospace",
  },
  radii: {
    sm: 6,
    md: 12,
    lg: 18,
    pill: 999,
  },
  spacing: {
    xs: 4,
    sm: 8,
    md: 16,
    lg: 24,
    xl: 32,
  },
};

const VALID_NODE_TYPES = new Set<DesignNodeType>([
  "frame",
  "rect",
  "ellipse",
  "text",
  "line",
  "path",
  "image",
  "group",
]);

function makeId(prefix = "node"): string {
  return `${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

function asFiniteNumber(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeCornerRadius(radius: unknown): DesignCornerRadius | undefined {
  if (radius === undefined || radius === null) return undefined;
  if (Array.isArray(radius) && radius.length === 4) {
    return [
      Math.max(0, asFiniteNumber(radius[0], 0)),
      Math.max(0, asFiniteNumber(radius[1], 0)),
      Math.max(0, asFiniteNumber(radius[2], 0)),
      Math.max(0, asFiniteNumber(radius[3], 0)),
    ];
  }
  const n = asFiniteNumber(radius, 0);
  return n > 0 ? n : 0;
}

function normalizeFill(fill: unknown): DesignFill | null | undefined {
  if (fill === undefined) return undefined;
  if (fill === null || fill === "") return null;
  if (typeof fill === "string") return fill.trim();
  if (typeof fill === "object" && (fill as DesignLinearGradient).type === "linear") {
    const rawStops = Array.isArray((fill as DesignLinearGradient).stops)
      ? (fill as DesignLinearGradient).stops
      : [];
    const stops = rawStops
      .filter((s) => s && typeof s.color === "string" && s.color.trim())
      .map((s) => ({
        offset: Math.max(0, Math.min(1, asFiniteNumber(s.offset, 0))),
        color: s.color.trim(),
      }));
    if (stops.length >= 2) {
      return {
        type: "linear",
        angle: asFiniteNumber((fill as DesignLinearGradient).angle, 135),
        stops,
      };
    }
    return stops[0]?.color ?? null;
  }
  return undefined;
}

function normalizeShadow(shadow: unknown): DesignShadow | null | undefined {
  if (shadow === undefined) return undefined;
  if (shadow === null) return null;
  if (typeof shadow === "object" && typeof (shadow as DesignShadow).color === "string") {
    const s = shadow as DesignShadow;
    return {
      x: asFiniteNumber(s.x, 0),
      y: asFiniteNumber(s.y, 8),
      blur: Math.max(0, asFiniteNumber(s.blur, 20)),
      spread: asFiniteNumber(s.spread, 0),
      color: s.color.trim() || "rgba(0,0,0,0.35)",
    };
  }
  return undefined;
}

export function normalizeDesignNode(raw: unknown): DesignNode {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawType = String(obj.type || "rect").toLowerCase() as DesignNodeType;
  const type: DesignNodeType = VALID_NODE_TYPES.has(rawType) ? rawType : "rect";
  const defaultW = type === "frame" ? 390 : type === "text" ? 200 : type === "line" ? 120 : type === "group" ? 100 : 120;
  const defaultH = type === "frame" ? 844 : type === "text" ? 32 : type === "line" ? 0 : type === "group" ? 100 : 80;
  const node: DesignNode = {
    id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : makeId(type),
    type,
    name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : type[0].toUpperCase() + type.slice(1),
    x: asFiniteNumber(obj.x, 0),
    y: asFiniteNumber(obj.y, 0),
    width: type === "line" ? asFiniteNumber(obj.width, defaultW) : Math.max(0, asFiniteNumber(obj.width, defaultW)),
    height: type === "line" ? asFiniteNumber(obj.height, defaultH) : Math.max(0, asFiniteNumber(obj.height, defaultH)),
  };
  if (obj.rotation !== undefined) node.rotation = asFiniteNumber(obj.rotation, 0);
  if (obj.opacity !== undefined) node.opacity = Math.max(0, Math.min(1, asFiniteNumber(obj.opacity, 1)));
  if (obj.visible !== undefined) node.visible = Boolean(obj.visible);
  if (obj.locked !== undefined) node.locked = Boolean(obj.locked);
  if (obj.clipContent !== undefined) node.clipContent = Boolean(obj.clipContent);
  const fill = normalizeFill(obj.fill);
  if (fill !== undefined) node.fill = fill;
  if (obj.stroke === null || obj.stroke === "") node.stroke = null;
  else if (typeof obj.stroke === "string") node.stroke = obj.stroke.trim();
  if (obj.strokeWidth !== undefined) node.strokeWidth = Math.max(0, asFiniteNumber(obj.strokeWidth, 1));
  if (typeof obj.strokeDasharray === "string") node.strokeDasharray = obj.strokeDasharray.trim();
  const radius = normalizeCornerRadius(obj.radius);
  if (radius !== undefined) node.radius = radius;
  const shadow = normalizeShadow(obj.shadow);
  if (shadow !== undefined) node.shadow = shadow;
  if (type === "text") {
    node.text = typeof obj.text === "string" ? obj.text : "Text";
    node.fontSize = Math.max(1, asFiniteNumber(obj.fontSize, 16));
    if (typeof obj.fontFamily === "string" && obj.fontFamily.trim()) node.fontFamily = obj.fontFamily.trim();
    if (obj.fontWeight !== undefined) node.fontWeight = obj.fontWeight as string | number;
    if (obj.lineHeight !== undefined) node.lineHeight = Math.max(0.5, asFiniteNumber(obj.lineHeight, 1.35));
    if (obj.letterSpacing !== undefined) node.letterSpacing = asFiniteNumber(obj.letterSpacing, 0);
    if (obj.textAlign === "left" || obj.textAlign === "center" || obj.textAlign === "right") {
      node.textAlign = obj.textAlign;
    }
    if (typeof obj.color === "string" && obj.color.trim()) node.color = obj.color.trim();
  }
  if (type === "line") {
    node.x2 = asFiniteNumber(obj.x2, node.width);
    node.y2 = asFiniteNumber(obj.y2, node.height);
  }
  if (type === "path" && typeof obj.d === "string") {
    node.d = obj.d;
  }
  if (type === "image") {
    if (typeof obj.src === "string") node.src = obj.src;
    if (obj.objectFit === "cover" || obj.objectFit === "contain" || obj.objectFit === "fill") {
      node.objectFit = obj.objectFit;
    }
  }
  if (Array.isArray(obj.children)) {
    node.children = obj.children.map((child) => normalizeDesignNode(child));
  } else if (type === "frame" || type === "group") {
    node.children = [];
  }
  return node;
}

export function createEmptyDesignDocument(
  name: string,
  options?: { tokens?: Partial<DesignTokens>; pageName?: string; background?: string }
): DesignDocument {
  const tokens: DesignTokens = {
    colors: { ...DEFAULT_DESIGN_TOKENS.colors, ...(options?.tokens?.colors || {}) },
    fonts: { ...DEFAULT_DESIGN_TOKENS.fonts, ...(options?.tokens?.fonts || {}) },
    radii: { ...DEFAULT_DESIGN_TOKENS.radii, ...(options?.tokens?.radii || {}) },
    spacing: { ...DEFAULT_DESIGN_TOKENS.spacing, ...(options?.tokens?.spacing || {}) },
  };
  return {
    version: 1,
    name: String(name || "Untitled Design").trim() || "Untitled Design",
    updatedAt: new Date().toISOString(),
    tokens,
    pages: [
      {
        id: makeId("page"),
        name: options?.pageName?.trim() || "Page 1",
        background: options?.background?.trim() || "#11151E",
        children: [],
      },
    ],
  };
}

export function normalizeDesignDocument(raw: unknown, fallbackName = "Untitled Design"): DesignDocument {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawTokens = obj.tokens && typeof obj.tokens === "object" ? (obj.tokens as Partial<DesignTokens>) : {};
  const tokens: DesignTokens = {
    colors: { ...DEFAULT_DESIGN_TOKENS.colors, ...(rawTokens.colors || {}) },
    fonts: { ...DEFAULT_DESIGN_TOKENS.fonts, ...(rawTokens.fonts || {}) },
    radii: { ...DEFAULT_DESIGN_TOKENS.radii, ...(rawTokens.radii || {}) },
    spacing: { ...DEFAULT_DESIGN_TOKENS.spacing, ...(rawTokens.spacing || {}) },
  };
  const rawPages = Array.isArray(obj.pages) ? obj.pages : [];
  const pages: DesignPage[] = rawPages.length
    ? rawPages.map((p, idx) => {
        const po = p && typeof p === "object" ? (p as Record<string, unknown>) : {};
        return {
          id: typeof po.id === "string" && po.id.trim() ? po.id.trim() : makeId("page"),
          name: typeof po.name === "string" && po.name.trim() ? po.name.trim() : `Page ${idx + 1}`,
          background: typeof po.background === "string" && po.background.trim() ? po.background.trim() : "#11151E",
          children: Array.isArray(po.children) ? po.children.map((c) => normalizeDesignNode(c)) : [],
        };
      })
    : createEmptyDesignDocument(fallbackName, { tokens }).pages;

  return {
    version: 1,
    name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : fallbackName,
    updatedAt: typeof obj.updatedAt === "string" && obj.updatedAt ? obj.updatedAt : new Date().toISOString(),
    tokens,
    pages,
  };
}

export async function loadDesignDocument(filePath: string): Promise<DesignDocument> {
  const rawText = await fs.readFile(filePath, "utf8");
  const parsed = JSON.parse(rawText);
  return normalizeDesignDocument(parsed, path.basename(filePath).replace(/\.nxdesign\.json$|\.ndesign$/i, ""));
}

export async function saveDesignDocument(filePath: string, doc: DesignDocument): Promise<DesignDocument> {
  doc.updatedAt = new Date().toISOString();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await writeFileAtomic(filePath, JSON.stringify(doc, null, 2));
  return doc;
}

export function resolveTokenColor(value: string | null | undefined, tokens?: DesignTokens): string {
  if (!value) return "";
  const trimmed = String(value).trim();
  if (!trimmed) return "";
  const colors = tokens?.colors || {};
  if (trimmed.startsWith("$")) {
    const key = trimmed.slice(1);
    if (colors[key]) return colors[key];
  }
  const varMatch = /^var\(\s*--([a-zA-Z0-9_-]+)\s*(?:,\s*([^)]+))?\)$/.exec(trimmed);
  if (varMatch) {
    return colors[varMatch[1]] || varMatch[2]?.trim() || trimmed;
  }
  const braceMatch = /^\{colors\.([a-zA-Z0-9_-]+)\}$/.exec(trimmed);
  if (braceMatch && colors[braceMatch[1]]) {
    return colors[braceMatch[1]];
  }
  return trimmed;
}

export function resolveTokenFont(value: string | undefined, tokens?: DesignTokens): string {
  const fonts = tokens?.fonts || {};
  if (!value) return fonts.sans || DEFAULT_DESIGN_TOKENS.fonts.sans;
  const trimmed = value.trim();
  if (trimmed.startsWith("$") && fonts[trimmed.slice(1)]) return fonts[trimmed.slice(1)];
  const braceMatch = /^\{fonts\.([a-zA-Z0-9_-]+)\}$/.exec(trimmed);
  if (braceMatch && fonts[braceMatch[1]]) return fonts[braceMatch[1]];
  return trimmed;
}

export type NodeLocation = {
  page: DesignPage;
  parentList: DesignNode[];
  parentNode: DesignNode | null;
  index: number;
  node: DesignNode;
};

export function findNodeById(doc: DesignDocument, nodeId: string): NodeLocation | null {
  const walk = (page: DesignPage, list: DesignNode[], parentNode: DesignNode | null): NodeLocation | null => {
    for (let i = 0; i < list.length; i++) {
      const node = list[i];
      if (node.id === nodeId) {
        return { page, parentList: list, parentNode, index: i, node };
      }
      if (node.children?.length) {
        const found = walk(page, node.children, node);
        if (found) return found;
      }
    }
    return null;
  };
  for (const page of doc.pages) {
    const found = walk(page, page.children, null);
    if (found) return found;
  }
  return null;
}

export function resolvePage(doc: DesignDocument, pageIdOrName?: string): DesignPage {
  if (!doc.pages.length) {
    doc.pages.push({ id: makeId("page"), name: "Page 1", background: "#11151E", children: [] });
  }
  if (!pageIdOrName) return doc.pages[0];
  const lower = pageIdOrName.trim().toLowerCase();
  return (
    doc.pages.find((p) => p.id === pageIdOrName || p.name.toLowerCase() === lower) ||
    doc.pages[0]
  );
}

export function upsertPage(
  doc: DesignDocument,
  input: { pageId?: string; name: string; background?: string }
): DesignPage {
  if (input.pageId) {
    const existing = doc.pages.find((p) => p.id === input.pageId);
    if (existing) {
      if (input.name.trim()) existing.name = input.name.trim();
      if (input.background?.trim()) existing.background = input.background.trim();
      return existing;
    }
  }
  const byName = doc.pages.find((p) => p.name.toLowerCase() === input.name.trim().toLowerCase());
  if (byName) {
    if (input.background?.trim()) byName.background = input.background.trim();
    return byName;
  }
  const created: DesignPage = {
    id: makeId("page"),
    name: input.name.trim() || `Page ${doc.pages.length + 1}`,
    background: input.background?.trim() || "#11151E",
    children: [],
  };
  doc.pages.push(created);
  return created;
}

export function addFrame(
  doc: DesignDocument,
  input: {
    pageId?: string;
    name?: string;
    preset?: FramePresetKey;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    fill?: DesignFill | null;
    stroke?: string | null;
    strokeWidth?: number;
    radius?: DesignCornerRadius;
    clipContent?: boolean;
    shadow?: DesignShadow | null;
    children?: unknown[];
  }
): { page: DesignPage; frame: DesignNode } {
  const page = resolvePage(doc, input.pageId);
  const presetSpec = input.preset ? FRAME_PRESETS[input.preset] : undefined;
  const width = Math.max(1, asFiniteNumber(input.width, presetSpec?.width ?? 390));
  const height = Math.max(1, asFiniteNumber(input.height, presetSpec?.height ?? 844));

  let x = input.x;
  let y = input.y;
  if (x === undefined || y === undefined) {
    const existingFrames = page.children.filter((c) => c.type === "frame");
    const maxRight = existingFrames.reduce((max, f) => Math.max(max, f.x + f.width), 0);
    if (x === undefined) x = existingFrames.length ? maxRight + 80 : 80;
    if (y === undefined) y = 80;
  }

  const frame = normalizeDesignNode({
    id: makeId("frame"),
    type: "frame",
    name: input.name?.trim() || `Screen ${page.children.filter((c) => c.type === "frame").length + 1}`,
    x,
    y,
    width,
    height,
    fill: input.fill !== undefined ? input.fill : "#FFFFFF",
    stroke: input.stroke,
    strokeWidth: input.strokeWidth,
    radius: input.radius !== undefined ? input.radius : 0,
    clipContent: input.clipContent !== undefined ? input.clipContent : true,
    shadow: input.shadow !== undefined ? input.shadow : { x: 0, y: 12, blur: 32, color: "rgba(0,0,0,0.28)" },
    children: Array.isArray(input.children) ? input.children : [],
  });
  page.children.push(frame);
  return { page, frame };
}

function cloneNodeWithNewIds(node: DesignNode): DesignNode {
  return {
    ...node,
    id: makeId(node.type),
    children: node.children ? node.children.map((c) => cloneNodeWithNewIds(c)) : undefined,
  };
}

export type DesignNodeOperation =
  | { op: "add"; parentId?: string; node: Record<string, unknown>; index?: number }
  | { op: "update"; nodeId: string; patch: Record<string, unknown> }
  | { op: "delete"; nodeId: string }
  | { op: "duplicate"; nodeId: string; offsetX?: number; offsetY?: number }
  | { op: "reorder"; nodeId: string; index: number };

export function applyNodeOperations(
  doc: DesignDocument,
  pageId: string | undefined,
  operations: DesignNodeOperation[]
): { applied: number; createdIds: string[]; errors: string[] } {
  const page = resolvePage(doc, pageId);
  let applied = 0;
  const createdIds: string[] = [];
  const errors: string[] = [];

  for (let i = 0; i < operations.length; i++) {
    const operation = operations[i];
    try {
      if (operation.op === "add") {
        const node = normalizeDesignNode(operation.node);
        let targetList = page.children;
        if (operation.parentId) {
          const parentLoc = findNodeById(doc, operation.parentId);
          if (!parentLoc) {
            errors.push(`op[${i}]: parentId "${operation.parentId}" not found.`);
            continue;
          }
          if (!parentLoc.node.children) parentLoc.node.children = [];
          targetList = parentLoc.node.children;
        }
        if (typeof operation.index === "number" && operation.index >= 0 && operation.index <= targetList.length) {
          targetList.splice(operation.index, 0, node);
        } else {
          targetList.push(node);
        }
        createdIds.push(node.id);
        applied++;
      } else if (operation.op === "update") {
        const loc = findNodeById(doc, operation.nodeId);
        if (!loc) {
          errors.push(`op[${i}]: nodeId "${operation.nodeId}" not found.`);
          continue;
        }
        const merged = normalizeDesignNode({
          ...loc.node,
          ...operation.patch,
          id: loc.node.id,
          type: loc.node.type,
          children: operation.patch.children !== undefined ? operation.patch.children : loc.node.children,
        });
        loc.parentList[loc.index] = merged;
        applied++;
      } else if (operation.op === "delete") {
        const loc = findNodeById(doc, operation.nodeId);
        if (!loc) {
          errors.push(`op[${i}]: nodeId "${operation.nodeId}" not found.`);
          continue;
        }
        loc.parentList.splice(loc.index, 1);
        applied++;
      } else if (operation.op === "duplicate") {
        const loc = findNodeById(doc, operation.nodeId);
        if (!loc) {
          errors.push(`op[${i}]: nodeId "${operation.nodeId}" not found.`);
          continue;
        }
        const copy = cloneNodeWithNewIds(loc.node);
        copy.name = `${loc.node.name} Copy`;
        copy.x += asFiniteNumber(operation.offsetX, loc.node.type === "frame" ? loc.node.width + 60 : 20);
        copy.y += asFiniteNumber(operation.offsetY, loc.node.type === "frame" ? 0 : 20);
        loc.parentList.splice(loc.index + 1, 0, copy);
        createdIds.push(copy.id);
        applied++;
      } else if (operation.op === "reorder") {
        const loc = findNodeById(doc, operation.nodeId);
        if (!loc) {
          errors.push(`op[${i}]: nodeId "${operation.nodeId}" not found.`);
          continue;
        }
        const [item] = loc.parentList.splice(loc.index, 1);
        const targetIndex = Math.max(0, Math.min(loc.parentList.length, Math.round(operation.index)));
        loc.parentList.splice(targetIndex, 0, item);
        applied++;
      }
    } catch (err) {
      errors.push(`op[${i}]: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { applied, createdIds, errors };
}

function countNodes(nodes: DesignNode[]): number {
  let total = 0;
  for (const n of nodes) {
    total += 1 + (n.children ? countNodes(n.children) : 0);
  }
  return total;
}

export function summarizeDesignDocument(
  doc: DesignDocument,
  options?: { pageId?: string; frameId?: string; includeChildren?: boolean }
): Record<string, unknown> {
  if (options?.frameId) {
    const loc = findNodeById(doc, options.frameId);
    if (!loc) throw new Error(`Frame/node "${options.frameId}" not found.`);
    return {
      documentName: doc.name,
      pageId: loc.page.id,
      pageName: loc.page.name,
      tokens: doc.tokens,
      node: loc.node,
    };
  }
  const pages = options?.pageId ? [resolvePage(doc, options.pageId)] : doc.pages;
  return {
    version: doc.version,
    name: doc.name,
    updatedAt: doc.updatedAt,
    tokens: doc.tokens,
    pageCount: doc.pages.length,
    pages: pages.map((page) => ({
      id: page.id,
      name: page.name,
      background: page.background,
      nodeCount: countNodes(page.children),
      frames: page.children.map((node) => ({
        id: node.id,
        type: node.type,
        name: node.name,
        x: node.x,
        y: node.y,
        width: node.width,
        height: node.height,
        childCount: node.children ? countNodes(node.children) : 0,
        ...(options?.includeChildren ? { children: node.children || [] } : {}),
      })),
    })),
  };
}

// ── SVG Compiler (clean, standalone, Figma-pasteable SVG) ────────────────────

function escXml(value: string): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function roundedRectPath(x: number, y: number, w: number, h: number, radii: [number, number, number, number]): string {
  const maxR = Math.min(w, h) / 2;
  const [tl, tr, br, bl] = radii.map((r) => Math.max(0, Math.min(maxR, r)));
  return [
    `M ${x + tl} ${y}`,
    `H ${x + w - tr}`,
    tr ? `A ${tr} ${tr} 0 0 1 ${x + w} ${y + tr}` : "",
    `V ${y + h - br}`,
    br ? `A ${br} ${br} 0 0 1 ${x + w - br} ${y + h}` : "",
    `H ${x + bl}`,
    bl ? `A ${bl} ${bl} 0 0 1 ${x} ${y + h - bl}` : "",
    `V ${y + tl}`,
    tl ? `A ${tl} ${tl} 0 0 1 ${x + tl} ${y}` : "",
    "Z",
  ]
    .filter(Boolean)
    .join(" ");
}

function wrapTextLines(text: string, maxWidth: number, fontSize: number): string[] {
  const rawLines = String(text ?? "").split(/\r?\n/);
  if (!maxWidth || maxWidth <= 0) return rawLines;
  const avgCharWidth = Math.max(4, fontSize * 0.54);
  const maxChars = Math.max(4, Math.floor(maxWidth / avgCharWidth));
  const out: string[] = [];
  for (const raw of rawLines) {
    if (!raw.length || raw.length <= maxChars) {
      out.push(raw);
      continue;
    }
    const words = raw.split(/\s+/);
    let current = "";
    for (const word of words) {
      if (!current) {
        current = word;
      } else if (`${current} ${word}`.length <= maxChars) {
        current = `${current} ${word}`;
      } else {
        out.push(current);
        current = word;
      }
    }
    if (current) out.push(current);
  }
  return out;
}

function compileNodeSvg(
  node: DesignNode,
  tokens: DesignTokens,
  defs: string[],
  idCounter: { n: number },
  offsetX = 0,
  offsetY = 0
): string {
  if (node.visible === false) return "";
  const x = node.x + offsetX;
  const y = node.y + offsetY;
  const w = Math.max(0, node.width);
  const h = Math.max(0, node.height);

  let fillAttr = "none";
  if (node.fill) {
    if (typeof node.fill === "string") {
      fillAttr = escXml(resolveTokenColor(node.fill, tokens));
    } else if (node.fill.type === "linear" && node.fill.stops.length >= 2) {
      const gradId = `nx_grad_${++idCounter.n}`;
      const angleRad = (((node.fill.angle ?? 135) - 90) * Math.PI) / 180;
      const x1 = (50 - Math.cos(angleRad) * 50).toFixed(1);
      const y1 = (50 - Math.sin(angleRad) * 50).toFixed(1);
      const x2 = (50 + Math.cos(angleRad) * 50).toFixed(1);
      const y2 = (50 + Math.sin(angleRad) * 50).toFixed(1);
      const stopsXml = node.fill.stops
        .map((s) => `<stop offset="${(s.offset * 100).toFixed(1)}%" stop-color="${escXml(resolveTokenColor(s.color, tokens))}" />`)
        .join("");
      defs.push(`<linearGradient id="${gradId}" x1="${x1}%" y1="${y1}%" x2="${x2}%" y2="${y2}%">${stopsXml}</linearGradient>`);
      fillAttr = `url(#${gradId})`;
    }
  }

  let filterAttr = "";
  if (node.shadow && node.shadow.color) {
    const filterId = `nx_shadow_${++idCounter.n}`;
    const stdDev = ((node.shadow.blur ?? 16) / 2).toFixed(1);
    const sx = node.shadow.x ?? 0;
    const sy = node.shadow.y ?? 8;
    const sc = escXml(resolveTokenColor(node.shadow.color, tokens));
    defs.push(
      `<filter id="${filterId}" x="-40%" y="-40%" width="180%" height="180%">` +
      `<feDropShadow dx="${sx}" dy="${sy}" stdDeviation="${stdDev}" flood-color="${sc}" flood-opacity="1" />` +
      `</filter>`
    );
    filterAttr = ` filter="url(#${filterId})"`;
  }

  const strokeColor = node.stroke ? escXml(resolveTokenColor(node.stroke, tokens)) : "";
  const strokeWidth = strokeColor ? (node.strokeWidth ?? 1) : 0;
  const strokeAttr = strokeColor
    ? ` stroke="${strokeColor}" stroke-width="${strokeWidth}"${node.strokeDasharray ? ` stroke-dasharray="${escXml(node.strokeDasharray)}"` : ""}`
    : "";
  const opacityAttr = node.opacity !== undefined && node.opacity < 1 ? ` opacity="${node.opacity}"` : "";
  const cx = x + w / 2;
  const cy = y + h / 2;
  const transformAttr = node.rotation ? ` transform="rotate(${node.rotation} ${cx} ${cy})"` : "";

  const shapeForRect = (rx: number, ry: number, rw: number, rh: number) => {
    if (Array.isArray(node.radius)) {
      return `<path d="${roundedRectPath(rx, ry, rw, rh, node.radius)}"`;
    }
    const r = typeof node.radius === "number" && node.radius > 0 ? Math.min(node.radius, rw / 2, rh / 2) : 0;
    return `<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}"${r > 0 ? ` rx="${r}" ry="${r}"` : ""}`;
  };

  if (node.type === "rect") {
    return `<g${opacityAttr}${transformAttr}${filterAttr}>${shapeForRect(x, y, w, h)} fill="${fillAttr}"${strokeAttr} /></g>`;
  }

  if (node.type === "ellipse") {
    return `<g${opacityAttr}${transformAttr}${filterAttr}><ellipse cx="${cx}" cy="${cy}" rx="${w / 2}" ry="${h / 2}" fill="${fillAttr}"${strokeAttr} /></g>`;
  }

  if (node.type === "line") {
    const x2 = x + (node.x2 ?? w);
    const y2 = y + (node.y2 ?? h);
    const lineStroke = strokeColor || escXml(resolveTokenColor(typeof node.fill === "string" ? node.fill : "#94A3B8", tokens));
    const lw = node.strokeWidth ?? 2;
    return `<g${opacityAttr}${transformAttr}><line x1="${x}" y1="${y}" x2="${x2}" y2="${y2}" stroke="${lineStroke}" stroke-width="${lw}"${node.strokeDasharray ? ` stroke-dasharray="${escXml(node.strokeDasharray)}"` : ""} stroke-linecap="round" /></g>`;
  }

  if (node.type === "path") {
    return `<g${opacityAttr}${transformAttr}${filterAttr}><path d="${escXml(node.d || "")}" transform="translate(${x} ${y})" fill="${fillAttr}"${strokeAttr} /></g>`;
  }

  if (node.type === "image") {
    const preserve = node.objectFit === "contain" ? "xMidYMid meet" : node.objectFit === "fill" ? "none" : "xMidYMid slice";
    const clipAttr = node.radius
      ? (() => {
          const cid = `nx_clip_${++idCounter.n}`;
          defs.push(`<clipPath id="${cid}">${shapeForRect(x, y, w, h)} /></clipPath>`);
          return ` clip-path="url(#${cid})"`;
        })()
      : "";
    return `<g${opacityAttr}${transformAttr}${filterAttr}${clipAttr}><image href="${escXml(node.src || "")}" x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="${preserve}" /></g>`;
  }

  if (node.type === "text") {
    const fontSize = node.fontSize ?? 16;
    const lineHeight = fontSize * (node.lineHeight ?? 1.35);
    const fontFamily = escXml(resolveTokenFont(node.fontFamily, tokens));
    const fontWeight = node.fontWeight ?? 400;
    const color = escXml(resolveTokenColor(node.color || (typeof node.fill === "string" ? node.fill : "#F8FAFC"), tokens));
    const align = node.textAlign || "left";
    const anchor = align === "center" ? "middle" : align === "right" ? "end" : "start";
    const textX = align === "center" ? x + w / 2 : align === "right" ? x + w : x;
    const lines = wrapTextLines(node.text || "", w, fontSize);
    const tspans = lines
      .map((line, idx) => `<tspan x="${textX}" dy="${idx === 0 ? 0 : lineHeight}">${escXml(line || " ")}</tspan>`)
      .join("");
    const lsAttr = node.letterSpacing ? ` letter-spacing="${node.letterSpacing}"` : "";
    return `<g${opacityAttr}${transformAttr}><text x="${textX}" y="${y + fontSize}" fill="${color}" font-family="${fontFamily}" font-size="${fontSize}" font-weight="${fontWeight}" text-anchor="${anchor}"${lsAttr}>${tspans}</text></g>`;
  }

  if (node.type === "group") {
    const inner = (node.children || [])
      .map((child) => compileNodeSvg(child, tokens, defs, idCounter, x, y))
      .join("");
    return `<g${opacityAttr}${transformAttr}${filterAttr}>${inner}</g>`;
  }

  // frame
  let clipAttr = "";
  if (node.clipContent !== false) {
    const clipId = `nx_clip_${++idCounter.n}`;
    defs.push(`<clipPath id="${clipId}">${shapeForRect(x, y, w, h)} /></clipPath>`);
    clipAttr = ` clip-path="url(#${clipId})"`;
  }
  const bgRect = node.fill ? `${shapeForRect(x, y, w, h)} fill="${fillAttr}" />` : "";
  const borderRect = strokeColor ? `${shapeForRect(x, y, w, h)} fill="none"${strokeAttr} />` : "";
  const childrenSvg = (node.children || [])
    .map((child) => compileNodeSvg(child, tokens, defs, idCounter, x, y))
    .join("");
  return `<g${opacityAttr}${transformAttr}${filterAttr}>${bgRect}<g${clipAttr}>${childrenSvg}</g>${borderRect}</g>`;
}

export function renderFrameToSvg(doc: DesignDocument, frame: DesignNode): string {
  const defs: string[] = [];
  const idCounter = { n: 0 };
  const shifted: DesignNode = { ...frame, x: 0, y: 0 };
  const body = compileNodeSvg(shifted, doc.tokens, defs, idCounter, 0, 0);
  const w = Math.max(1, frame.width || 390);
  const h = Math.max(1, frame.height || 844);
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
${defs.length ? `<defs>${defs.join("")}</defs>` : ""}
${body}
</svg>`;
}

export function renderPageToSvg(doc: DesignDocument, page: DesignPage): string {
  const visible = page.children.filter((n) => n.visible !== false);
  if (!visible.length) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600">
<rect x="0" y="0" width="800" height="600" fill="${escXml(resolveTokenColor(page.background, doc.tokens) || "#11151E")}" />
</svg>`;
  }
  const pad = 64;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of visible) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + Math.max(0, n.width));
    maxY = Math.max(maxY, n.y + Math.max(0, n.height));
  }
  const w = Math.max(1, maxX - minX + pad * 2);
  const h = Math.max(1, maxY - minY + pad * 2);
  const defs: string[] = [];
  const idCounter = { n: 0 };
  const body = visible
    .map((node) => compileNodeSvg(node, doc.tokens, defs, idCounter, pad - minX, pad - minY))
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
${defs.length ? `<defs>${defs.join("")}</defs>` : ""}
<rect x="0" y="0" width="${w}" height="${h}" fill="${escXml(resolveTokenColor(page.background, doc.tokens) || "#11151E")}" />
${body}
</svg>`;
}
