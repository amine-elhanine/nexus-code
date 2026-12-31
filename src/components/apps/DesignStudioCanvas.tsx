import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Circle,
  Copy,
  Download,
  Eye,
  EyeOff,
  Frame,
  Hand,
  Image as ImageIcon,
  Layers,
  Lock,
  Maximize2,
  Minimize2,
  Minus,
  MousePointer2,
  Palette,
  Plus,
  Redo2,
  SlidersHorizontal,
  Square,
  Trash2,
  Type,
  Undo2,
  Unlock,
} from "lucide-react";

type DesignNodeType = "frame" | "rect" | "ellipse" | "text" | "line" | "path" | "image" | "group";
type DesignFill = string | { type: "linear"; angle?: number; stops: Array<{ offset: number; color: string }> };
type DesignShadow = { x?: number; y?: number; blur?: number; spread?: number; color: string };
type DesignCornerRadius = number | [number, number, number, number];

type DesignNode = {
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
  text?: string;
  fontSize?: number;
  fontFamily?: string;
  fontWeight?: string | number;
  lineHeight?: number;
  letterSpacing?: number;
  textAlign?: "left" | "center" | "right";
  color?: string;
  x2?: number;
  y2?: number;
  d?: string;
  src?: string;
  objectFit?: "cover" | "contain" | "fill";
  children?: DesignNode[];
};

type DesignPage = {
  id: string;
  name: string;
  background: string;
  children: DesignNode[];
};

type DesignTokens = {
  colors: Record<string, string>;
  fonts: Record<string, string>;
  radii: Record<string, number>;
  spacing: Record<string, number>;
};

type DesignDocument = {
  version: 1;
  name: string;
  updatedAt: string;
  tokens: DesignTokens;
  pages: DesignPage[];
};

type ToolMode = "select" | "hand" | "frame" | "rect" | "ellipse" | "line" | "text";

type DragState =
  | { kind: "pan"; startX: number; startY: number; origPanX: number; origPanY: number }
  | { kind: "move"; nodeId: string; startX: number; startY: number; origX: number; origY: number }
  | {
      kind: "resize";
      nodeId: string;
      handle: string;
      startX: number;
      startY: number;
      origX: number;
      origY: number;
      origW: number;
      origH: number;
    }
  | {
      kind: "draw";
      tool: Exclude<ToolMode, "select" | "hand">;
      parentId?: string;
      offsetX: number;
      offsetY: number;
      startX: number;
      startY: number;
      currX: number;
      currY: number;
    };

function makeId(prefix = "node"): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-2)}`;
}

function resolveColor(value: string | null | undefined, tokens?: DesignTokens): string {
  if (!value) return "";
  const trimmed = String(value).trim();
  const colors = tokens?.colors || {};
  if (trimmed.startsWith("$") && colors[trimmed.slice(1)]) return colors[trimmed.slice(1)];
  const varMatch = /^var\(\s*--([a-zA-Z0-9_-]+)\s*(?:,\s*([^)]+))?\)$/.exec(trimmed);
  if (varMatch) return colors[varMatch[1]] || varMatch[2]?.trim() || trimmed;
  const braceMatch = /^\{colors\.([a-zA-Z0-9_-]+)\}$/.exec(trimmed);
  if (braceMatch && colors[braceMatch[1]]) return colors[braceMatch[1]];
  return trimmed;
}

function resolveFont(value: string | undefined, tokens?: DesignTokens): string {
  const fonts = tokens?.fonts || {};
  if (!value) return fonts.sans || "Inter, system-ui, -apple-system, 'Segoe UI', sans-serif";
  const trimmed = value.trim();
  if (trimmed.startsWith("$") && fonts[trimmed.slice(1)]) return fonts[trimmed.slice(1)];
  const braceMatch = /^\{fonts\.([a-zA-Z0-9_-]+)\}$/.exec(trimmed);
  if (braceMatch && fonts[braceMatch[1]]) return fonts[braceMatch[1]];
  return trimmed;
}

function asHexOrFallback(color: string | null | undefined, fallback = "#6366F1"): string {
  const v = (color || "").trim();
  if (/^#[0-9a-f]{6}$/i.test(v)) return v;
  if (/^#[0-9a-f]{3}$/i.test(v)) {
    return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
  }
  return fallback;
}

function parseDoc(raw: string, fallbackName: string): DesignDocument {
  try {
    const parsed = JSON.parse(raw) as Partial<DesignDocument>;
    const tokens: DesignTokens = {
      colors: { ...(parsed.tokens?.colors || {}) },
      fonts: { ...(parsed.tokens?.fonts || {}) },
      radii: { ...(parsed.tokens?.radii || {}) },
      spacing: { ...(parsed.tokens?.spacing || {}) },
    };
    const pages = Array.isArray(parsed.pages) && parsed.pages.length
      ? parsed.pages.map((p, idx) => ({
          id: p.id || makeId("page"),
          name: p.name || `Page ${idx + 1}`,
          background: p.background || "#11151E",
          children: Array.isArray(p.children) ? p.children : [],
        }))
      : [{ id: makeId("page"), name: "Page 1", background: "#11151E", children: [] }];
    return {
      version: 1,
      name: parsed.name || fallbackName,
      updatedAt: parsed.updatedAt || new Date().toISOString(),
      tokens,
      pages,
    };
  } catch {
    return {
      version: 1,
      name: fallbackName,
      updatedAt: new Date().toISOString(),
      tokens: { colors: {}, fonts: {}, radii: {}, spacing: {} },
      pages: [{ id: makeId("page"), name: "Page 1", background: "#11151E", children: [] }],
    };
  }
}

function findNode(
  nodes: DesignNode[],
  id: string,
  absOffsetX = 0,
  absOffsetY = 0
): { node: DesignNode; list: DesignNode[]; index: number; parent: DesignNode | null; absX: number; absY: number } | null {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const ax = absOffsetX + n.x;
    const ay = absOffsetY + n.y;
    if (n.id === id) return { node: n, list: nodes, index: i, parent: null, absX: ax, absY: ay };
    if (n.children?.length) {
      const inner = findNode(n.children, id, ax, ay);
      if (inner) {
        return inner.parent ? inner : { ...inner, parent: n };
      }
    }
  }
  return null;
}

function cloneNodeWithNewIds(node: DesignNode): DesignNode {
  return {
    ...node,
    id: makeId(node.type),
    children: node.children ? node.children.map(cloneNodeWithNewIds) : undefined,
  };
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
  const maxChars = Math.max(4, Math.floor(maxWidth / Math.max(4, fontSize * 0.54)));
  const out: string[] = [];
  for (const raw of rawLines) {
    if (!raw.length || raw.length <= maxChars) {
      out.push(raw);
      continue;
    }
    let current = "";
    for (const word of raw.split(/\s+/)) {
      if (!current) current = word;
      else if (`${current} ${word}`.length <= maxChars) current = `${current} ${word}`;
      else {
        out.push(current);
        current = word;
      }
    }
    if (current) out.push(current);
  }
  return out;
}

function escXml(value: string): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function compileNodeSvgString(
  node: DesignNode,
  tokens: DesignTokens,
  defs: string[],
  counter: { n: number },
  ox = 0,
  oy = 0
): string {
  if (node.visible === false) return "";
  const x = node.x + ox;
  const y = node.y + oy;
  const w = Math.max(0, node.width);
  const h = Math.max(0, node.height);
  let fillAttr = "none";
  if (node.fill) {
    if (typeof node.fill === "string") fillAttr = escXml(resolveColor(node.fill, tokens));
    else if (node.fill.type === "linear" && node.fill.stops.length >= 2) {
      const gid = `dsg_${++counter.n}`;
      const rad = (((node.fill.angle ?? 135) - 90) * Math.PI) / 180;
      const x1 = (50 - Math.cos(rad) * 50).toFixed(1);
      const y1 = (50 - Math.sin(rad) * 50).toFixed(1);
      const x2 = (50 + Math.cos(rad) * 50).toFixed(1);
      const y2 = (50 + Math.sin(rad) * 50).toFixed(1);
      defs.push(
        `<linearGradient id="${gid}" x1="${x1}%" y1="${y1}%" x2="${x2}%" y2="${y2}%">${node.fill.stops
          .map((s) => `<stop offset="${(s.offset * 100).toFixed(1)}%" stop-color="${escXml(resolveColor(s.color, tokens))}" />`)
          .join("")}</linearGradient>`
      );
      fillAttr = `url(#${gid})`;
    }
  }
  let filterAttr = "";
  if (node.shadow?.color) {
    const fid = `dsf_${++counter.n}`;
    defs.push(
      `<filter id="${fid}" x="-40%" y="-40%" width="180%" height="180%"><feDropShadow dx="${node.shadow.x ?? 0}" dy="${node.shadow.y ?? 8}" stdDeviation="${((node.shadow.blur ?? 16) / 2).toFixed(1)}" flood-color="${escXml(resolveColor(node.shadow.color, tokens))}" flood-opacity="1" /></filter>`
    );
    filterAttr = ` filter="url(#${fid})"`;
  }
  const strokeColor = node.stroke ? escXml(resolveColor(node.stroke, tokens)) : "";
  const strokeAttr = strokeColor
    ? ` stroke="${strokeColor}" stroke-width="${node.strokeWidth ?? 1}"${node.strokeDasharray ? ` stroke-dasharray="${escXml(node.strokeDasharray)}"` : ""}`
    : "";
  const opacityAttr = node.opacity !== undefined && node.opacity < 1 ? ` opacity="${node.opacity}"` : "";
  const cx = x + w / 2;
  const cy = y + h / 2;
  const transformAttr = node.rotation ? ` transform="rotate(${node.rotation} ${cx} ${cy})"` : "";
  const shapeTag = () => {
    if (Array.isArray(node.radius)) return `<path d="${roundedRectPath(x, y, w, h, node.radius)}"`;
    const r = typeof node.radius === "number" && node.radius > 0 ? Math.min(node.radius, w / 2, h / 2) : 0;
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}"${r > 0 ? ` rx="${r}" ry="${r}"` : ""}`;
  };
  if (node.type === "rect") return `<g${opacityAttr}${transformAttr}${filterAttr}>${shapeTag()} fill="${fillAttr}"${strokeAttr} /></g>`;
  if (node.type === "ellipse") return `<g${opacityAttr}${transformAttr}${filterAttr}><ellipse cx="${cx}" cy="${cy}" rx="${w / 2}" ry="${h / 2}" fill="${fillAttr}"${strokeAttr} /></g>`;
  if (node.type === "line") {
    const ls = strokeColor || "#94A3B8";
    return `<g${opacityAttr}${transformAttr}><line x1="${x}" y1="${y}" x2="${x + (node.x2 ?? w)}" y2="${y + (node.y2 ?? h)}" stroke="${ls}" stroke-width="${node.strokeWidth ?? 2}" stroke-linecap="round" /></g>`;
  }
  if (node.type === "path") return `<g${opacityAttr}${transformAttr}${filterAttr}><path d="${escXml(node.d || "")}" transform="translate(${x} ${y})" fill="${fillAttr}"${strokeAttr} /></g>`;
  if (node.type === "image") return `<g${opacityAttr}${transformAttr}${filterAttr}><image href="${escXml(node.src || "")}" x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice" /></g>`;
  if (node.type === "text") {
    const fs = node.fontSize ?? 16;
    const lh = fs * (node.lineHeight ?? 1.35);
    const align = node.textAlign || "left";
    const anchor = align === "center" ? "middle" : align === "right" ? "end" : "start";
    const tx = align === "center" ? x + w / 2 : align === "right" ? x + w : x;
    const lines = wrapTextLines(node.text || "", w, fs);
    const color = escXml(resolveColor(node.color || (typeof node.fill === "string" ? node.fill : "#F8FAFC"), tokens));
    return `<g${opacityAttr}${transformAttr}><text x="${tx}" y="${y + fs}" fill="${color}" font-family="${escXml(resolveFont(node.fontFamily, tokens))}" font-size="${fs}" font-weight="${node.fontWeight ?? 400}" text-anchor="${anchor}">${lines
      .map((l, i) => `<tspan x="${tx}" dy="${i === 0 ? 0 : lh}">${escXml(l || " ")}</tspan>`)
      .join("")}</text></g>`;
  }
  if (node.type === "group") {
    return `<g${opacityAttr}${transformAttr}${filterAttr}>${(node.children || []).map((c) => compileNodeSvgString(c, tokens, defs, counter, x, y)).join("")}</g>`;
  }
  let clipAttr = "";
  if (node.clipContent !== false) {
    const cid = `dsc_${++counter.n}`;
    defs.push(`<clipPath id="${cid}">${shapeTag()} /></clipPath>`);
    clipAttr = ` clip-path="url(#${cid})"`;
  }
  const children = (node.children || []).map((c) => compileNodeSvgString(c, tokens, defs, counter, x, y)).join("");
  return `<g${opacityAttr}${transformAttr}${filterAttr}>${node.fill ? `${shapeTag()} fill="${fillAttr}" />` : ""}<g${clipAttr}>${children}</g>${strokeColor ? `${shapeTag()} fill="none"${strokeAttr} />` : ""}</g>`;
}

function exportTargetSvg(doc: DesignDocument, page: DesignPage, selectedNode: DesignNode | null): { svg: string; width: number; height: number; fileStem: string } {
  const defs: string[] = [];
  const counter = { n: 0 };
  if (selectedNode && selectedNode.type === "frame") {
    const w = Math.max(1, selectedNode.width || 390);
    const h = Math.max(1, selectedNode.height || 844);
    const body = compileNodeSvgString({ ...selectedNode, x: 0, y: 0 }, doc.tokens, defs, counter);
    return {
      svg: `<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${defs.length ? `<defs>${defs.join("")}</defs>` : ""}${body}</svg>`,
      width: w,
      height: h,
      fileStem: selectedNode.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "frame",
    };
  }
  const visible = page.children.filter((n) => n.visible !== false);
  if (!visible.length) {
    return {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600"><rect width="800" height="600" fill="${escXml(resolveColor(page.background, doc.tokens) || "#11151E")}" /></svg>`,
      width: 800,
      height: 600,
      fileStem: doc.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "design",
    };
  }
  const pad = 64;
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const n of visible) {
    minX = Math.min(minX, n.x); minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + Math.max(0, n.width)); maxY = Math.max(maxY, n.y + Math.max(0, n.height));
  }
  const w = Math.max(1, maxX - minX + pad * 2);
  const h = Math.max(1, maxY - minY + pad * 2);
  const body = visible.map((n) => compileNodeSvgString(n, doc.tokens, defs, counter, pad - minX, pad - minY)).join("");
  return {
    svg: `<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${defs.length ? `<defs>${defs.join("")}</defs>` : ""}<rect width="${w}" height="${h}" fill="${escXml(resolveColor(page.background, doc.tokens) || "#11151E")}" />${body}</svg>`,
    width: w,
    height: h,
    fileStem: doc.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") || "design",
  };
}

function LayerIcon({ type }: { type: DesignNodeType }) {
  switch (type) {
    case "frame": return <Frame size={12} />;
    case "ellipse": return <Circle size={12} />;
    case "text": return <Type size={12} />;
    case "line": return <Minus size={12} />;
    case "image": return <ImageIcon size={12} />;
    case "group": return <Layers size={12} />;
    default: return <Square size={12} />;
  }
}

export function DesignStudioCanvas({
  resourceId,
  sessionId,
  fileName,
  initialJson,
  onReloadKey,
}: {
  resourceId: string;
  sessionId: string;
  fileName: string;
  initialJson: string;
  onReloadKey: number;
}) {
  const api = window.nexus;
  const fallbackName = fileName.replace(/\.nxdesign\.json$|\.ndesign$/i, "");
  const [doc, setDoc] = useState<DesignDocument>(() => parseDoc(initialJson, fallbackName));
  const [activePageId, setActivePageId] = useState<string>(() => parseDoc(initialJson, fallbackName).pages[0]?.id || "");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tool, setTool] = useState<ToolMode>("select");
  const [zoom, setZoom] = useState(0.55);
  const [pan, setPan] = useState({ x: 40, y: 40 });
  const [showLayers, setShowLayers] = useState(false);
  const [showInspector, setShowInspector] = useState(false);
  const [leftTab, setLeftTab] = useState<"layers" | "tokens">("layers");
  const [fullscreen, setFullscreen] = useState(false);
  const [saveState, setSaveState] = useState<"saved" | "saving" | "dirty">("saved");
  const [copiedSvg, setCopiedSvg] = useState(false);
  const [editingText, setEditingText] = useState<{ id: string; absX: number; absY: number; width: number; height: number; value: string; fontSize: number; color: string; align: "left" | "center" | "right" } | null>(null);
  const [history, setHistory] = useState<DesignDocument[]>([]);
  const [future, setFuture] = useState<DesignDocument[]>([]);
  const [spaceDown, setSpaceDown] = useState(false);
  const [dragPreview, setDragPreview] = useState<DragState | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSavedJsonRef = useRef<string>(initialJson);
  const lastReloadKeyRef = useRef<number>(onReloadKey);
  const docRef = useRef<DesignDocument>(doc);
  docRef.current = doc;

  // Sync external updates (e.g., when the agent calls mcp__design__add_frame / batch_nodes).
  useEffect(() => {
    if (lastReloadKeyRef.current === onReloadKey && initialJson === lastSavedJsonRef.current) return;
    lastReloadKeyRef.current = onReloadKey;
    if (initialJson && initialJson !== lastSavedJsonRef.current) {
      const next = parseDoc(initialJson, fallbackName);
      lastSavedJsonRef.current = initialJson;
      setDoc(next);
      setActivePageId((prev) => (next.pages.some((p) => p.id === prev) ? prev : next.pages[0]?.id || ""));
      setSaveState("saved");
    }
  }, [initialJson, onReloadKey, fallbackName]);

  // Open side panels automatically when entering fullscreen.
  useEffect(() => {
    if (fullscreen) {
      setShowLayers(true);
      setShowInspector(true);
    }
  }, [fullscreen]);

  const activePage = useMemo(
    () => doc.pages.find((p) => p.id === activePageId) || doc.pages[0],
    [doc.pages, activePageId]
  );

  const selectedLoc = useMemo(
    () => (selectedId && activePage ? findNode(activePage.children, selectedId) : null),
    [activePage, selectedId]
  );
  const selectedNode = selectedLoc?.node ?? null;

  const scheduleSave = useCallback(
    (nextDoc: DesignDocument) => {
      setSaveState("dirty");
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        const serialized = JSON.stringify(nextDoc, null, 2);
        if (serialized === lastSavedJsonRef.current) {
          setSaveState("saved");
          return;
        }
        setSaveState("saving");
        lastSavedJsonRef.current = serialized;
        void api
          .writeAppResource(sessionId, resourceId, serialized)
          .then(() => setSaveState("saved"))
          .catch(() => setSaveState("dirty"));
      }, 260);
    },
    [api, sessionId, resourceId]
  );

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  const commitDoc = useCallback(
    (updater: (draft: DesignDocument) => void, recordHistory = true) => {
      const prev = docRef.current;
      const next = structuredClone(prev);
      updater(next);
      next.updatedAt = new Date().toISOString();
      if (recordHistory) {
        setHistory((h) => [...h.slice(-39), prev]);
        setFuture([]);
      }
      setDoc(next);
      scheduleSave(next);
    },
    [scheduleSave]
  );

  const fitToView = useCallback(() => {
    const el = stageRef.current;
    if (!el || !activePage) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const items = activePage.children.filter((n) => n.visible !== false);
    if (!items.length) {
      setZoom(0.75);
      setPan({ x: 40, y: 40 });
      return;
    }
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const n of items) {
      minX = Math.min(minX, n.x); minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + Math.max(0, n.width)); maxY = Math.max(maxY, n.y + Math.max(0, n.height));
    }
    const bw = Math.max(100, maxX - minX + 120);
    const bh = Math.max(100, maxY - minY + 140);
    const nextZoom = Math.max(0.12, Math.min(1.5, Math.min(rect.width / bw, rect.height / bh)));
    setZoom(Number(nextZoom.toFixed(3)));
    setPan({
      x: (rect.width - (maxX - minX) * nextZoom) / 2 - minX * nextZoom,
      y: (rect.height - (maxY - minY) * nextZoom) / 2 - minY * nextZoom + 12,
    });
  }, [activePage]);

  // Auto-fit once when document opens or page switches or fullscreen toggles.
  useEffect(() => {
    const t = setTimeout(() => fitToView(), 40);
    return () => clearTimeout(t);
  }, [activePage?.id, fullscreen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Ctrl+Wheel zoom listener (passive: false).
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const rect = el.getBoundingClientRect();
        const mx = event.clientX - rect.left;
        const my = event.clientY - rect.top;
        const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
        setZoom((prevZoom) => {
          const nextZoom = Math.max(0.1, Math.min(4, prevZoom * factor));
          const ratio = nextZoom / prevZoom;
          setPan((p) => ({ x: mx - (mx - p.x) * ratio, y: my - (my - p.y) * ratio }));
          return Number(nextZoom.toFixed(3));
        });
      } else {
        setPan((p) => ({ x: p.x - event.deltaX, y: p.y - event.deltaY }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [fullscreen]);

  const undo = useCallback(() => {
    if (!history.length) return;
    const prev = history[history.length - 1];
    setHistory((h) => h.slice(0, -1));
    setFuture((f) => [docRef.current, ...f.slice(0, 39)]);
    setDoc(prev);
    scheduleSave(prev);
  }, [history, scheduleSave]);

  const redo = useCallback(() => {
    if (!future.length) return;
    const next = future[0];
    setFuture((f) => f.slice(1));
    setHistory((h) => [...h.slice(-39), docRef.current]);
    setDoc(next);
    scheduleSave(next);
  }, [future, scheduleSave]);

  const deleteSelected = useCallback(() => {
    if (!selectedId || !activePage) return;
    commitDoc((draft) => {
      const page = draft.pages.find((p) => p.id === activePage.id);
      if (!page) return;
      const loc = findNode(page.children, selectedId);
      if (loc) loc.list.splice(loc.index, 1);
    });
    setSelectedId(null);
  }, [selectedId, activePage, commitDoc]);

  const duplicateSelected = useCallback(() => {
    if (!selectedId || !activePage) return;
    let newId: string | null = null;
    commitDoc((draft) => {
      const page = draft.pages.find((p) => p.id === activePage.id);
      if (!page) return;
      const loc = findNode(page.children, selectedId);
      if (!loc) return;
      const copy = cloneNodeWithNewIds(loc.node);
      copy.name = `${loc.node.name} Copy`;
      copy.x += loc.node.type === "frame" ? loc.node.width + 60 : 20;
      copy.y += loc.node.type === "frame" ? 0 : 20;
      loc.list.splice(loc.index + 1, 0, copy);
      newId = copy.id;
    });
    if (newId) setSelectedId(newId);
  }, [selectedId, activePage, commitDoc]);

  const reorderSelected = useCallback(
    (delta: number) => {
      if (!selectedId || !activePage) return;
      commitDoc((draft) => {
        const page = draft.pages.find((p) => p.id === activePage.id);
        if (!page) return;
        const loc = findNode(page.children, selectedId);
        if (!loc) return;
        const target = Math.max(0, Math.min(loc.list.length - 1, loc.index + delta));
        if (target === loc.index) return;
        const [item] = loc.list.splice(loc.index, 1);
        loc.list.splice(target, 0, item);
      });
    },
    [selectedId, activePage, commitDoc]
  );

  // Keyboard shortcuts (tools, undo/redo, delete, nudge, space pan).
  useEffect(() => {
    const isInput = (el: EventTarget | null) =>
      el instanceof HTMLElement && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
    const onKeyDown = (event: KeyboardEvent) => {
      if (!fullscreen && !stageRef.current?.contains(document.activeElement)) return;
      if (isInput(event.target)) return;
      if (event.code === "Space") {
        event.preventDefault();
        setSpaceDown(true);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
        event.preventDefault();
        redo();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "d" && selectedId) {
        event.preventDefault();
        duplicateSelected();
        return;
      }
      if (event.key === "Escape") {
        if (editingText) setEditingText(null);
        else if (tool !== "select") setTool("select");
        else if (fullscreen) setFullscreen(false);
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        if (selectedId) {
          event.preventDefault();
          deleteSelected();
        }
        return;
      }
      if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key) && selectedId && activePage) {
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
        const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
        commitDoc((draft) => {
          const page = draft.pages.find((p) => p.id === activePage.id);
          const loc = page ? findNode(page.children, selectedId) : null;
          if (loc && !loc.node.locked) {
            loc.node.x += dx;
            loc.node.y += dy;
          }
        });
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "v") setTool("select");
      else if (key === "h") setTool("hand");
      else if (key === "f") setTool("frame");
      else if (key === "r") setTool("rect");
      else if (key === "o") setTool("ellipse");
      else if (key === "l") setTool("line");
      else if (key === "t") setTool("text");
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") setSpaceDown(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [fullscreen, tool, selectedId, activePage, editingText, undo, redo, deleteSelected, duplicateSelected, commitDoc]);

  const clientToCanvas = (clientX: number, clientY: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: (clientX - rect.left - pan.x) / zoom,
      y: (clientY - rect.top - pan.y) / zoom,
    };
  };

  const handleStagePointerDown = (event: React.PointerEvent) => {
    stageRef.current?.focus();
    if (editingText) setEditingText(null);
    if (event.button === 1 || tool === "hand" || spaceDown) {
      event.preventDefault();
      dragRef.current = { kind: "pan", startX: event.clientX, startY: event.clientY, origPanX: pan.x, origPanY: pan.y };
      (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
      return;
    }
    if (tool !== "select") {
      const pt = clientToCanvas(event.clientX, event.clientY);
      const drawState: DragState = {
        kind: "draw",
        tool,
        offsetX: 0,
        offsetY: 0,
        startX: Math.round(pt.x),
        startY: Math.round(pt.y),
        currX: Math.round(pt.x),
        currY: Math.round(pt.y),
      };
      dragRef.current = drawState;
      setDragPreview(drawState);
      (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
      return;
    }
    setSelectedId(null);
  };

  const handleNodePointerDown = (event: React.PointerEvent, node: DesignNode) => {
    event.stopPropagation();
    stageRef.current?.focus();
    if (tool === "hand" || spaceDown) {
      dragRef.current = { kind: "pan", startX: event.clientX, startY: event.clientY, origPanX: pan.x, origPanY: pan.y };
      stageRef.current?.setPointerCapture?.(event.pointerId);
      return;
    }
    if (tool !== "select") {
      const pt = clientToCanvas(event.clientX, event.clientY);
      const drawState: DragState = {
        kind: "draw",
        tool,
        offsetX: 0,
        offsetY: 0,
        startX: Math.round(pt.x),
        startY: Math.round(pt.y),
        currX: Math.round(pt.x),
        currY: Math.round(pt.y),
      };
      dragRef.current = drawState;
      setDragPreview(drawState);
      stageRef.current?.setPointerCapture?.(event.pointerId);
      return;
    }
    setSelectedId(node.id);
    if (node.locked) return;
    dragRef.current = {
      kind: "move",
      nodeId: node.id,
      startX: event.clientX,
      startY: event.clientY,
      origX: node.x,
      origY: node.y,
    };
    stageRef.current?.setPointerCapture?.(event.pointerId);
  };

  const handleResizePointerDown = (event: React.PointerEvent, node: DesignNode, handle: string) => {
    event.stopPropagation();
    if (node.locked) return;
    dragRef.current = {
      kind: "resize",
      nodeId: node.id,
      handle,
      startX: event.clientX,
      startY: event.clientY,
      origX: node.x,
      origY: node.y,
      origW: node.width,
      origH: node.height,
    };
    stageRef.current?.setPointerCapture?.(event.pointerId);
  };

  const handleStagePointerMove = (event: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || !activePage) return;
    if (drag.kind === "pan") {
      setPan({ x: drag.origPanX + (event.clientX - drag.startX), y: drag.origPanY + (event.clientY - drag.startY) });
      return;
    }
    if (drag.kind === "draw") {
      const pt = clientToCanvas(event.clientX, event.clientY);
      const next = { ...drag, currX: Math.round(pt.x), currY: Math.round(pt.y) };
      dragRef.current = next;
      setDragPreview(next);
      return;
    }
    const dx = Math.round((event.clientX - drag.startX) / zoom);
    const dy = Math.round((event.clientY - drag.startY) / zoom);
    if (drag.kind === "move") {
      commitDoc((draft) => {
        const page = draft.pages.find((p) => p.id === activePage.id);
        const loc = page ? findNode(page.children, drag.nodeId) : null;
        if (loc) {
          loc.node.x = drag.origX + dx;
          loc.node.y = drag.origY + dy;
        }
      }, false);
      return;
    }
    if (drag.kind === "resize") {
      commitDoc((draft) => {
        const page = draft.pages.find((p) => p.id === activePage.id);
        const loc = page ? findNode(page.children, drag.nodeId) : null;
        if (!loc) return;
        let { origX: x, origY: y, origW: w, origH: h } = drag;
        if (drag.handle.includes("e")) w = Math.max(8, origWOr(w, dx));
        if (drag.handle.includes("s")) h = Math.max(8, origWOr(h, dy));
        if (drag.handle.includes("w")) {
          const nw = Math.max(8, w - dx);
          x += w - nw;
          w = nw;
        }
        if (drag.handle.includes("n")) {
          const nh = Math.max(8, h - dy);
          y += h - nh;
          h = nh;
        }
        loc.node.x = x;
        loc.node.y = y;
        loc.node.width = w;
        loc.node.height = h;
      }, false);
    }
  };

  const origWOr = (orig: number, delta: number) => orig + delta;

  const handleStagePointerUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    setDragPreview(null);
    if (!drag || !activePage) return;
    if (drag.kind === "draw") {
      const x = Math.min(drag.startX, drag.currX);
      const y = Math.min(drag.startY, drag.currY);
      const w = Math.abs(drag.currX - drag.startX);
      const h = Math.abs(drag.currY - drag.startY);
      const newId = makeId(drag.tool);
      const node: DesignNode =
        drag.tool === "frame"
          ? { id: newId, type: "frame", name: `Frame ${activePage.children.filter((c) => c.type === "frame").length + 1}`, x, y, width: w < 20 ? 390 : w, height: h < 20 ? 844 : h, fill: "#FFFFFF", clipContent: true, shadow: { x: 0, y: 12, blur: 32, color: "rgba(0,0,0,0.28)" }, children: [] }
          : drag.tool === "ellipse"
            ? { id: newId, type: "ellipse", name: "Ellipse", x, y, width: w < 10 ? 120 : w, height: h < 10 ? 120 : h, fill: "#6366F1" }
            : drag.tool === "line"
              ? { id: newId, type: "line", name: "Line", x: drag.startX, y: drag.startY, width: w < 8 ? 140 : drag.currX - drag.startX, height: w < 8 ? 0 : drag.currY - drag.startY, x2: w < 8 ? 140 : drag.currX - drag.startX, y2: w < 8 ? 0 : drag.currY - drag.startY, stroke: "#94A3B8", strokeWidth: 2 }
              : drag.tool === "text"
                ? { id: newId, type: "text", name: "Text", x, y, width: w < 20 ? 220 : w, height: h < 16 ? 32 : h, text: "Heading text", fontSize: 20, fontWeight: 600, color: "#F8FAFC" }
                : { id: newId, type: "rect", name: "Rectangle", x, y, width: w < 10 ? 180 : w, height: h < 10 ? 100 : h, fill: "#6366F1", radius: 12 };
      commitDoc((draft) => {
        const page = draft.pages.find((p) => p.id === activePage.id);
        page?.children.push(node);
      });
      setSelectedId(newId);
      setTool("select");
    }
  };

  const quickAddFrame = (preset: "mobile" | "desktop" | "tablet") => {
    if (!activePage) return;
    const size = preset === "desktop" ? { w: 1440, h: 900, label: "Desktop" } : preset === "tablet" ? { w: 834, h: 1194, label: "Tablet" } : { w: 390, h: 844, label: "Mobile" };
    const newId = makeId("frame");
    commitDoc((draft) => {
      const page = draft.pages.find((p) => p.id === activePage.id);
      if (!page) return;
      const frames = page.children.filter((c) => c.type === "frame");
      const maxRight = frames.reduce((m, f) => Math.max(m, f.x + f.width), 0);
      page.children.push({
        id: newId,
        type: "frame",
        name: `${size.label} ${frames.length + 1}`,
        x: frames.length ? maxRight + 80 : 80,
        y: 80,
        width: size.w,
        height: size.h,
        fill: "#FFFFFF",
        clipContent: true,
        shadow: { x: 0, y: 12, blur: 32, color: "rgba(0,0,0,0.28)" },
        children: [],
      });
    });
    setSelectedId(newId);
  };

  const updateSelected = (patch: Partial<DesignNode>) => {
    if (!selectedId || !activePage) return;
    commitDoc((draft) => {
      const page = draft.pages.find((p) => p.id === activePage.id);
      const loc = page ? findNode(page.children, selectedId) : null;
      if (loc) Object.assign(loc.node, patch);
    });
  };

  const handleCopySvg = async () => {
    if (!activePage) return;
    const { svg } = exportTargetSvg(doc, activePage, selectedNode);
    try {
      await navigator.clipboard.writeText(svg);
      setCopiedSvg(true);
      setTimeout(() => setCopiedSvg(false), 1600);
    } catch { /* ignore */ }
  };

  const handleDownloadSvg = () => {
    if (!activePage) return;
    const { svg, fileStem } = exportTargetSvg(doc, activePage, selectedNode);
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${fileStem}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadPng = () => {
    if (!activePage) return;
    const { svg, width, height, fileStem } = exportTargetSvg(doc, activePage, selectedNode);
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
    const img = new Image();
    img.onload = () => {
      const scale = 2;
      const canvas = document.createElement("canvas");
      canvas.width = Math.min(8192, Math.max(1, Math.round(width * scale)));
      canvas.height = Math.min(8192, Math.max(1, Math.round(height * scale)));
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const a = document.createElement("a");
        a.href = canvas.toDataURL("image/png");
        a.download = `${fileStem}.png`;
        a.click();
      }
      URL.revokeObjectURL(url);
    };
    img.onerror = () => URL.revokeObjectURL(url);
    img.src = url;
  };

  const addPage = () => {
    const newPageId = makeId("page");
    commitDoc((draft) => {
      draft.pages.push({
        id: newPageId,
        name: `Page ${draft.pages.length + 1}`,
        background: "#11151E",
        children: [],
      });
    });
    setActivePageId(newPageId);
    setSelectedId(null);
  };

  // Render SVG scene recursively (with defs collector for gradients, shadows & clipPaths).
  const scene = useMemo(() => {
    if (!activePage) return { defs: [] as React.ReactNode[], elements: [] as React.ReactNode[] };
    const defs: React.ReactNode[] = [];
    const elements: React.ReactNode[] = [];
    let counter = 0;

    const renderNode = (node: DesignNode, ox: number, oy: number): React.ReactNode => {
      if (node.visible === false) return null;
      const x = node.x + ox;
      const y = node.y + oy;
      const w = Math.max(0, node.width);
      const h = Math.max(0, node.height);

      let fillAttr = "none";
      if (node.fill) {
        if (typeof node.fill === "string") fillAttr = resolveColor(node.fill, doc.tokens);
        else if (node.fill.type === "linear" && node.fill.stops.length >= 2) {
          const gid = `cv_g_${++counter}`;
          const rad = (((node.fill.angle ?? 135) - 90) * Math.PI) / 180;
          defs.push(
            <linearGradient
              key={gid}
              id={gid}
              x1={`${(50 - Math.cos(rad) * 50).toFixed(1)}%`}
              y1={`${(50 - Math.sin(rad) * 50).toFixed(1)}%`}
              x2={`${(50 + Math.cos(rad) * 50).toFixed(1)}%`}
              y2={`${(50 + Math.sin(rad) * 50).toFixed(1)}%`}
            >
              {node.fill.stops.map((s, idx) => (
                <stop key={idx} offset={`${(s.offset * 100).toFixed(1)}%`} stopColor={resolveColor(s.color, doc.tokens)} />
              ))}
            </linearGradient>
          );
          fillAttr = `url(#${gid})`;
        }
      }

      let filterAttr: string | undefined;
      if (node.shadow?.color) {
        const fid = `cv_f_${++counter}`;
        defs.push(
          <filter key={fid} id={fid} x="-40%" y="-40%" width="180%" height="180%">
            <feDropShadow dx={node.shadow.x ?? 0} dy={node.shadow.y ?? 8} stdDeviation={(node.shadow.blur ?? 16) / 2} floodColor={resolveColor(node.shadow.color, doc.tokens)} floodOpacity="1" />
          </filter>
        );
        filterAttr = `url(#${fid})`;
      }

      const strokeColor = node.stroke ? resolveColor(node.stroke, doc.tokens) : undefined;
      const strokeWidth = strokeColor ? (node.strokeWidth ?? 1) : 0;
      const opacity = node.opacity ?? 1;
      const transform = node.rotation ? `rotate(${node.rotation} ${x + w / 2} ${y + h / 2})` : undefined;
      const pointerHandlers = {
        onPointerDown: (e: React.PointerEvent) => handleNodePointerDown(e, node),
        style: { cursor: node.locked ? "default" : tool === "select" ? "move" : "crosshair" },
      };

      const renderRectEl = (props: Record<string, unknown> = {}) => {
        if (Array.isArray(node.radius)) {
          return <path d={roundedRectPath(x, y, w, h, node.radius)} {...props} />;
        }
        const r = typeof node.radius === "number" && node.radius > 0 ? Math.min(node.radius, w / 2, h / 2) : 0;
        return <rect x={x} y={y} width={w} height={h} rx={r} ry={r} {...props} />;
      };

      if (node.type === "rect") {
        return (
          <g key={node.id} opacity={opacity} transform={transform} filter={filterAttr} {...pointerHandlers}>
            {renderRectEl({ fill: fillAttr, stroke: strokeColor, strokeWidth, strokeDasharray: node.strokeDasharray })}
          </g>
        );
      }
      if (node.type === "ellipse") {
        return (
          <g key={node.id} opacity={opacity} transform={transform} filter={filterAttr} {...pointerHandlers}>
            <ellipse cx={x + w / 2} cy={y + h / 2} rx={w / 2} ry={h / 2} fill={fillAttr} stroke={strokeColor} strokeWidth={strokeWidth} strokeDasharray={node.strokeDasharray} />
          </g>
        );
      }
      if (node.type === "line") {
        return (
          <g key={node.id} opacity={opacity} transform={transform} {...pointerHandlers}>
            <line x1={x} y1={y} x2={x + (node.x2 ?? w)} y2={y + (node.y2 ?? h)} stroke="transparent" strokeWidth={12} />
            <line x1={x} y1={y} x2={x + (node.x2 ?? w)} y2={y + (node.y2 ?? h)} stroke={strokeColor || "#94A3B8"} strokeWidth={node.strokeWidth ?? 2} strokeLinecap="round" strokeDasharray={node.strokeDasharray} />
          </g>
        );
      }
      if (node.type === "path") {
        return (
          <g key={node.id} opacity={opacity} transform={transform} filter={filterAttr} {...pointerHandlers}>
            <path d={node.d || ""} transform={`translate(${x} ${y})`} fill={fillAttr} stroke={strokeColor} strokeWidth={strokeWidth} strokeDasharray={node.strokeDasharray} />
          </g>
        );
      }
      if (node.type === "image") {
        return (
          <g key={node.id} opacity={opacity} transform={transform} filter={filterAttr} {...pointerHandlers}>
            <image href={node.src || ""} x={x} y={y} width={w} height={h} preserveAspectRatio={node.objectFit === "contain" ? "xMidYMid meet" : node.objectFit === "fill" ? "none" : "xMidYMid slice"} />
          </g>
        );
      }
      if (node.type === "text") {
        const fs = node.fontSize ?? 16;
        const lh = fs * (node.lineHeight ?? 1.35);
        const align = node.textAlign || "left";
        const anchor = align === "center" ? "middle" : align === "right" ? "end" : "start";
        const tx = align === "center" ? x + w / 2 : align === "right" ? x + w : x;
        const lines = wrapTextLines(node.text || "", w, fs);
        const color = resolveColor(node.color || (typeof node.fill === "string" ? node.fill : "#F8FAFC"), doc.tokens);
        return (
          <g
            key={node.id}
            opacity={opacity}
            transform={transform}
            {...pointerHandlers}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (node.locked) return;
              setEditingText({
                id: node.id,
                absX: x,
                absY: y,
                width: Math.max(80, w),
                height: Math.max(32, h),
                value: node.text || "",
                fontSize: fs,
                color,
                align,
              });
            }}
          >
            <rect x={x} y={y} width={Math.max(20, w)} height={Math.max(fs * 1.4, h)} fill="transparent" />
            <text x={tx} y={y + fs} fill={color} fontFamily={resolveFont(node.fontFamily, doc.tokens)} fontSize={fs} fontWeight={node.fontWeight ?? 400} textAnchor={anchor} letterSpacing={node.letterSpacing}>
              {lines.map((line, idx) => (
                <tspan key={idx} x={tx} dy={idx === 0 ? 0 : lh}>
                  {line || " "}
                </tspan>
              ))}
            </text>
          </g>
        );
      }
      if (node.type === "group") {
        return (
          <g key={node.id} opacity={opacity} transform={transform} filter={filterAttr} {...pointerHandlers}>
            {(node.children || []).map((child) => renderNode(child, x, y))}
          </g>
        );
      }

      // frame
      let clipId: string | undefined;
      if (node.clipContent !== false) {
        clipId = `cv_c_${++counter}`;
        defs.push(<clipPath key={clipId} id={clipId}>{renderRectEl()}</clipPath>);
      }
      return (
        <g key={node.id} opacity={opacity} transform={transform}>
          <text
            x={x}
            y={y - Math.max(8, 10 / zoom)}
            fill={selectedId === node.id ? "#818CF8" : "#94A3B8"}
            fontSize={Math.max(10, Math.min(20, 12 / zoom))}
            fontFamily="Inter, system-ui, sans-serif"
            fontWeight={selectedId === node.id ? 600 : 500}
            style={{ cursor: "pointer", userSelect: "none" }}
            onPointerDown={(e) => handleNodePointerDown(e, node)}
          >
            {node.name}
          </text>
          <g filter={filterAttr} {...pointerHandlers}>
            {node.fill && renderRectEl({ fill: fillAttr })}
          </g>
          <g clipPath={clipId ? `url(#${clipId})` : undefined}>
            {(node.children || []).map((child) => renderNode(child, x, y))}
          </g>
          {strokeColor && (
            <g pointerEvents="none">
              {renderRectEl({ fill: "none", stroke: strokeColor, strokeWidth, strokeDasharray: node.strokeDasharray })}
            </g>
          )}
        </g>
      );
    };

    for (const child of activePage.children) {
      elements.push(renderNode(child, 0, 0));
    }
    return { defs, elements };
  }, [activePage, doc.tokens, selectedId, tool, zoom]); // eslint-disable-line react-hooks/exhaustive-deps

  const renderLayerTree = (nodes: DesignNode[], depth = 0): React.ReactNode =>
    nodes.map((node) => {
      const isSelected = selectedId === node.id;
      return (
        <React.Fragment key={node.id}>
          <div
            className={`ds-layer-row${isSelected ? " selected" : ""}${node.visible === false ? " hidden-node" : ""}`}
            style={{ paddingLeft: 8 + depth * 12 }}
            onClick={() => setSelectedId(node.id)}
          >
            <span className="ds-layer-icon"><LayerIcon type={node.type} /></span>
            <span className="ds-layer-name" title={node.name}>{node.name}</span>
            <button
              type="button"
              className="ds-layer-action"
              onClick={(e) => {
                e.stopPropagation();
                commitDoc((draft) => {
                  const p = draft.pages.find((pg) => pg.id === activePage?.id);
                  const loc = p ? findNode(p.children, node.id) : null;
                  if (loc) loc.node.visible = loc.node.visible === false;
                });
              }}
              title={node.visible === false ? "Show layer" : "Hide layer"}
            >
              {node.visible === false ? <EyeOff size={11} /> : <Eye size={11} />}
            </button>
            <button
              type="button"
              className="ds-layer-action"
              onClick={(e) => {
                e.stopPropagation();
                commitDoc((draft) => {
                  const p = draft.pages.find((pg) => pg.id === activePage?.id);
                  const loc = p ? findNode(p.children, node.id) : null;
                  if (loc) loc.node.locked = !loc.node.locked;
                });
              }}
              title={node.locked ? "Unlock layer" : "Lock layer"}
            >
              {node.locked ? <Lock size={11} /> : <Unlock size={11} />}
            </button>
          </div>
          {node.children?.length ? renderLayerTree(node.children, depth + 1) : null}
        </React.Fragment>
      );
    });

  const handleSize = 7 / zoom;
  const selHandles = selectedLoc
    ? [
        { k: "nw", x: selectedLoc.absX, y: selectedLoc.absY, cursor: "nwse-resize" },
        { k: "n", x: selectedLoc.absX + selectedLoc.node.width / 2, y: selectedLoc.absY, cursor: "ns-resize" },
        { k: "ne", x: selectedLoc.absX + selectedLoc.node.width, y: selectedLoc.absY, cursor: "nesw-resize" },
        { k: "e", x: selectedLoc.absX + selectedLoc.node.width, y: selectedLoc.absY + selectedLoc.node.height / 2, cursor: "ew-resize" },
        { k: "se", x: selectedLoc.absX + selectedLoc.node.width, y: selectedLoc.absY + selectedLoc.node.height, cursor: "nwse-resize" },
        { k: "s", x: selectedLoc.absX + selectedLoc.node.width / 2, y: selectedLoc.absY + selectedLoc.node.height, cursor: "ns-resize" },
        { k: "sw", x: selectedLoc.absX, y: selectedLoc.absY + selectedLoc.node.height, cursor: "nesw-resize" },
        { k: "w", x: selectedLoc.absX, y: selectedLoc.absY + selectedLoc.node.height / 2, cursor: "ew-resize" },
      ]
    : [];

  const studio = (
    <div className={`ds-root${fullscreen ? " ds-fullscreen" : ""}`}>
      {/* Top Toolbar */}
      <div className="ds-topbar">
        <div className="ds-topbar-left">
          <button type="button" className={`ds-icon-btn${showLayers ? " active" : ""}`} onClick={() => setShowLayers((v) => !v)} title="Toggle layers & tokens">
            <Layers size={13} />
          </button>
          <div className="ds-pages">
            {doc.pages.map((page) => (
              <button
                key={page.id}
                type="button"
                className={`ds-page-tab${page.id === activePage?.id ? " active" : ""}`}
                onClick={() => { setActivePageId(page.id); setSelectedId(null); }}
              >
                {page.name}
              </button>
            ))}
            <button type="button" className="ds-icon-btn" onClick={addPage} title="Add page">
              <Plus size={12} />
            </button>
          </div>
        </div>

        <div className="ds-topbar-right">
          <button type="button" className="ds-icon-btn" onClick={undo} disabled={!history.length} title="Undo (Ctrl+Z)">
            <Undo2 size={12} />
          </button>
          <button type="button" className="ds-icon-btn" onClick={redo} disabled={!future.length} title="Redo (Ctrl+Y)">
            <Redo2 size={12} />
          </button>
          <div className="ds-zoom-group">
            <button type="button" className="ds-icon-btn" onClick={() => setZoom((z) => Math.max(0.1, Number((z / 1.2).toFixed(3))))} title="Zoom out">
              <Minus size={11} />
            </button>
            <button type="button" className="ds-zoom-label" onClick={fitToView} title="Fit all frames">
              {Math.round(zoom * 100)}%
            </button>
            <button type="button" className="ds-icon-btn" onClick={() => setZoom((z) => Math.min(4, Number((z * 1.2).toFixed(3))))} title="Zoom in">
              <Plus size={11} />
            </button>
          </div>
          <button type="button" className="ds-pill-btn" onClick={() => void handleCopySvg()} title={selectedNode?.type === "frame" ? "Copy selected frame SVG (pasteable in Figma!)" : "Copy page SVG"}>
            {copiedSvg ? <Check size={11} /> : <Copy size={11} />}
            <span>{copiedSvg ? "Copied" : "SVG"}</span>
          </button>
          <button type="button" className="ds-icon-btn" onClick={handleDownloadSvg} title="Export SVG file">
            <Download size={12} />
          </button>
          <button type="button" className="ds-pill-btn" onClick={handleDownloadPng} title="Export PNG (@2x)">
            PNG
          </button>
          <button type="button" className={`ds-icon-btn${showInspector ? " active" : ""}`} onClick={() => setShowInspector((v) => !v)} title="Toggle inspector">
            <SlidersHorizontal size={13} />
          </button>
          <button type="button" className="ds-icon-btn" onClick={() => setFullscreen((v) => !v)} title={fullscreen ? "Exit fullscreen" : "Open fullscreen studio"}>
            {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
          <span className={`ds-save-dot ${saveState}`} title={saveState === "saved" ? "All changes saved" : "Saving…"} />
        </div>
      </div>

      {/* Main Workspace */}
      <div className="ds-workspace">
        {showLayers && (
          <aside className="ds-left-panel">
            <div className="ds-side-tabs">
              <button type="button" className={leftTab === "layers" ? "active" : ""} onClick={() => setLeftTab("layers")}>
                <Layers size={11} /> Layers
              </button>
              <button type="button" className={leftTab === "tokens" ? "active" : ""} onClick={() => setLeftTab("tokens")}>
                <Palette size={11} /> Tokens
              </button>
            </div>
            <div className="ds-side-body">
              {leftTab === "layers" ? (
                activePage?.children.length ? (
                  renderLayerTree(activePage.children)
                ) : (
                  <div className="ds-empty-side">No layers yet. Ask the agent to design screens or add a frame below.</div>
                )
              ) : (
                <div className="ds-token-list">
                  {Object.entries(doc.tokens.colors).map(([key, val]) => (
                    <div key={key} className="ds-token-row">
                      <span className="ds-token-swatch" style={{ background: val }} />
                      <span className="ds-token-name">${key}</span>
                      <code className="ds-token-val">{val}</code>
                    </div>
                  ))}
                  {!Object.keys(doc.tokens.colors).length && (
                    <div className="ds-empty-side">No color tokens defined yet.</div>
                  )}
                </div>
              )}
            </div>
          </aside>
        )}

        {/* Center Infinite Canvas */}
        <div
          ref={stageRef}
          tabIndex={0}
          className={`ds-stage${tool === "hand" || spaceDown ? " panning" : tool !== "select" ? " drawing" : ""}`}
          style={{ backgroundColor: activePage?.background || "#11151E" }}
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={handleStagePointerUp}
        >
          <svg className="ds-svg-canvas" width="100%" height="100%">
            <defs>
              <pattern id="ds-dot-grid" width={24 * zoom} height={24 * zoom} patternUnits="userSpaceOnUse" x={pan.x % (24 * zoom)} y={pan.y % (24 * zoom)}>
                <circle cx={1} cy={1} r={Math.max(0.6, Math.min(1.4, zoom))} fill="rgba(148,163,184,0.22)" />
              </pattern>
              {scene.defs}
            </defs>
            <rect width="100%" height="100%" fill="url(#ds-dot-grid)" />
            <g transform={`translate(${pan.x} ${pan.y}) scale(${zoom})`}>
              {scene.elements}

              {/* Selection Outline & 8 Resize Handles */}
              {selectedLoc && (
                <g>
                  <rect
                    x={selectedLoc.absX}
                    y={selectedLoc.absY}
                    width={Math.max(0, selectedLoc.node.width)}
                    height={Math.max(0, selectedLoc.node.height)}
                    fill="none"
                    stroke="#6366F1"
                    strokeWidth={1.5 / zoom}
                    pointerEvents="none"
                  />
                  {!selectedLoc.node.locked &&
                    selHandles.map((h) => (
                      <rect
                        key={h.k}
                        x={h.x - handleSize / 2}
                        y={h.y - handleSize / 2}
                        width={handleSize}
                        height={handleSize}
                        fill="#FFFFFF"
                        stroke="#6366F1"
                        strokeWidth={1.2 / zoom}
                        style={{ cursor: h.cursor }}
                        onPointerDown={(e) => handleResizePointerDown(e, selectedLoc.node, h.k)}
                      />
                    ))}
                </g>
              )}

              {/* Live Draw Preview */}
              {dragPreview?.kind === "draw" && (
                <rect
                  x={Math.min(dragPreview.startX, dragPreview.currX)}
                  y={Math.min(dragPreview.startY, dragPreview.currY)}
                  width={Math.max(1, Math.abs(dragPreview.currX - dragPreview.startX))}
                  height={Math.max(1, Math.abs(dragPreview.currY - dragPreview.startY))}
                  fill="rgba(99,102,241,0.14)"
                  stroke="#818CF8"
                  strokeWidth={1.5 / zoom}
                  strokeDasharray={`${4 / zoom} ${3 / zoom}`}
                  pointerEvents="none"
                />
              )}
            </g>
          </svg>

          {/* Inline Text Editor */}
          {editingText && (
            <textarea
              className="ds-inline-text-editor"
              autoFocus
              style={{
                left: pan.x + editingText.absX * zoom,
                top: pan.y + editingText.absY * zoom,
                width: Math.max(100, editingText.width * zoom),
                minHeight: Math.max(28, editingText.height * zoom),
                fontSize: Math.max(10, editingText.fontSize * zoom),
                color: editingText.color,
                textAlign: editingText.align,
              }}
              value={editingText.value}
              onChange={(e) => setEditingText({ ...editingText, value: e.target.value })}
              onBlur={() => {
                const { id, value } = editingText;
                setEditingText(null);
                commitDoc((draft) => {
                  const p = draft.pages.find((pg) => pg.id === activePage?.id);
                  const loc = p ? findNode(p.children, id) : null;
                  if (loc) loc.node.text = value;
                });
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") setEditingText(null);
              }}
            />
          )}

          {/* Empty Canvas Helper */}
          {!activePage?.children.length && (
            <div className="ds-empty-canvas">
              <Frame size={24} />
              <strong>Design Studio is ready</strong>
              <span>Ask Nexus to create screens (it uses <code>mcp__design__*</code>) or add a frame:</span>
              <div className="ds-empty-btns">
                <button type="button" onClick={() => quickAddFrame("mobile")}>+ Mobile (390×844)</button>
                <button type="button" onClick={() => quickAddFrame("tablet")}>+ Tablet (834×1194)</button>
                <button type="button" onClick={() => quickAddFrame("desktop")}>+ Desktop (1440×900)</button>
              </div>
            </div>
          )}

          {/* Floating Bottom Tool Dock */}
          <div className="ds-dock" onPointerDown={(e) => e.stopPropagation()}>
            {([
              { id: "select", icon: <MousePointer2 size={14} />, label: "Select (V)" },
              { id: "hand", icon: <Hand size={14} />, label: "Hand / Pan (H)" },
              { id: "frame", icon: <Frame size={14} />, label: "Frame (F)" },
              { id: "rect", icon: <Square size={14} />, label: "Rectangle (R)" },
              { id: "ellipse", icon: <Circle size={14} />, label: "Ellipse (O)" },
              { id: "line", icon: <Minus size={14} />, label: "Line (L)" },
              { id: "text", icon: <Type size={14} />, label: "Text (T)" },
            ] as const).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`ds-dock-btn${tool === item.id ? " active" : ""}`}
                onClick={() => setTool(item.id)}
                title={item.label}
              >
                {item.icon}
              </button>
            ))}
            <span className="ds-dock-sep" />
            <button type="button" className="ds-dock-quick" onClick={() => quickAddFrame("mobile")} title="Insert Mobile Frame (390×844)">
              Mobile
            </button>
            <button type="button" className="ds-dock-quick" onClick={() => quickAddFrame("desktop")} title="Insert Desktop Frame (1440×900)">
              Desktop
            </button>
          </div>
        </div>

        {/* Right Properties Inspector */}
        {showInspector && (
          <aside className="ds-right-panel">
            <div className="ds-insp-head">
              <strong>{selectedNode ? selectedNode.name : activePage?.name || "Inspector"}</strong>
              {selectedNode && (
                <div className="ds-insp-actions">
                  <button type="button" className="ds-icon-btn" onClick={() => reorderSelected(1)} title="Bring forward"><ArrowUp size={11} /></button>
                  <button type="button" className="ds-icon-btn" onClick={() => reorderSelected(-1)} title="Send backward"><ArrowDown size={11} /></button>
                  <button type="button" className="ds-icon-btn" onClick={duplicateSelected} title="Duplicate (Ctrl+D)"><Copy size={11} /></button>
                  <button type="button" className="ds-icon-btn danger" onClick={deleteSelected} title="Delete (Del)"><Trash2 size={11} /></button>
                </div>
              )}
            </div>

            {!selectedNode ? (
              <div className="ds-insp-body">
                <label className="ds-field">
                  <span>Page background</span>
                  <div className="ds-color-row">
                    <input
                      type="color"
                      value={asHexOrFallback(resolveColor(activePage?.background, doc.tokens), "#11151E")}
                      onChange={(e) =>
                        commitDoc((draft) => {
                          const p = draft.pages.find((pg) => pg.id === activePage?.id);
                          if (p) p.background = e.target.value;
                        })
                      }
                    />
                    <input
                      type="text"
                      value={activePage?.background || "#11151E"}
                      onChange={(e) =>
                        commitDoc((draft) => {
                          const p = draft.pages.find((pg) => pg.id === activePage?.id);
                          if (p) p.background = e.target.value;
                        })
                      }
                    />
                  </div>
                </label>
                <div className="ds-insp-hint">Select any frame or layer to inspect and edit its properties.</div>
              </div>
            ) : (
              <div className="ds-insp-body">
                <label className="ds-field">
                  <span>Name</span>
                  <input type="text" value={selectedNode.name} onChange={(e) => updateSelected({ name: e.target.value })} />
                </label>

                <div className="ds-grid-2">
                  <label className="ds-field"><span>X</span><input type="number" value={Math.round(selectedNode.x)} onChange={(e) => updateSelected({ x: Number(e.target.value) || 0 })} /></label>
                  <label className="ds-field"><span>Y</span><input type="number" value={Math.round(selectedNode.y)} onChange={(e) => updateSelected({ y: Number(e.target.value) || 0 })} /></label>
                  <label className="ds-field"><span>W</span><input type="number" value={Math.round(selectedNode.width)} onChange={(e) => updateSelected({ width: Math.max(0, Number(e.target.value) || 0) })} /></label>
                  <label className="ds-field"><span>H</span><input type="number" value={Math.round(selectedNode.height)} onChange={(e) => updateSelected({ height: Math.max(0, Number(e.target.value) || 0) })} /></label>
                  <label className="ds-field"><span>Radius</span><input type="number" value={Array.isArray(selectedNode.radius) ? selectedNode.radius[0] : (selectedNode.radius ?? 0)} onChange={(e) => updateSelected({ radius: Math.max(0, Number(e.target.value) || 0) })} /></label>
                  <label className="ds-field"><span>Opacity</span><input type="number" min={0} max={1} step={0.05} value={selectedNode.opacity ?? 1} onChange={(e) => updateSelected({ opacity: Math.max(0, Math.min(1, Number(e.target.value))) })} /></label>
                </div>

                {selectedNode.type !== "line" && selectedNode.type !== "text" && (
                  <label className="ds-field">
                    <span>Fill</span>
                    <div className="ds-color-row">
                      <input
                        type="color"
                        value={asHexOrFallback(typeof selectedNode.fill === "string" ? resolveColor(selectedNode.fill, doc.tokens) : "#6366F1")}
                        onChange={(e) => updateSelected({ fill: e.target.value })}
                      />
                      <input
                        type="text"
                        placeholder="none or #hex / $token"
                        value={typeof selectedNode.fill === "string" ? selectedNode.fill : selectedNode.fill?.type === "linear" ? "linear-gradient" : ""}
                        onChange={(e) => updateSelected({ fill: e.target.value || null })}
                      />
                    </div>
                  </label>
                )}

                <label className="ds-field">
                  <span>Stroke</span>
                  <div className="ds-color-row">
                    <input
                      type="color"
                      value={asHexOrFallback(resolveColor(selectedNode.stroke, doc.tokens), "#94A3B8")}
                      onChange={(e) => updateSelected({ stroke: e.target.value, strokeWidth: selectedNode.strokeWidth || 1 })}
                    />
                    <input
                      type="text"
                      placeholder="none"
                      value={selectedNode.stroke || ""}
                      onChange={(e) => updateSelected({ stroke: e.target.value || null })}
                    />
                    <input
                      type="number"
                      className="ds-num-sm"
                      min={0}
                      value={selectedNode.strokeWidth ?? 0}
                      onChange={(e) => updateSelected({ strokeWidth: Math.max(0, Number(e.target.value) || 0) })}
                    />
                  </div>
                </label>

                {selectedNode.type === "text" && (
                  <>
                    <label className="ds-field">
                      <span>Text</span>
                      <textarea rows={3} value={selectedNode.text || ""} onChange={(e) => updateSelected({ text: e.target.value })} />
                    </label>
                    <label className="ds-field">
                      <span>Color</span>
                      <div className="ds-color-row">
                        <input
                          type="color"
                          value={asHexOrFallback(resolveColor(selectedNode.color, doc.tokens), "#F8FAFC")}
                          onChange={(e) => updateSelected({ color: e.target.value })}
                        />
                        <input type="text" value={selectedNode.color || "#F8FAFC"} onChange={(e) => updateSelected({ color: e.target.value })} />
                      </div>
                    </label>
                    <div className="ds-grid-2">
                      <label className="ds-field"><span>Size</span><input type="number" min={6} value={selectedNode.fontSize ?? 16} onChange={(e) => updateSelected({ fontSize: Math.max(6, Number(e.target.value) || 16) })} /></label>
                      <label className="ds-field">
                        <span>Weight</span>
                        <select value={String(selectedNode.fontWeight ?? 400)} onChange={(e) => updateSelected({ fontWeight: Number(e.target.value) })}>
                          <option value="400">Regular</option>
                          <option value="500">Medium</option>
                          <option value="600">Semibold</option>
                          <option value="700">Bold</option>
                          <option value="800">Extrabold</option>
                        </select>
                      </label>
                    </div>
                  </>
                )}

                <label className="ds-field ds-checkbox-row">
                  <input
                    type="checkbox"
                    checked={Boolean(selectedNode.shadow)}
                    onChange={(e) =>
                      updateSelected({
                        shadow: e.target.checked ? { x: 0, y: 10, blur: 24, color: "rgba(0,0,0,0.3)" } : null,
                      })
                    }
                  />
                  <span>Drop shadow</span>
                </label>
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  );

  return fullscreen ? createPortal(studio, document.body) : studio;
}
