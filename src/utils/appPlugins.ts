// Renderer-side metadata for the document app plugins (Marketplace → Apps).
// Mirrors the backend APP_MCP_PLUGINS catalog so the sidebar tabs can be
// rendered before the marketplace catalog has loaded.

export type AppPluginMeta = {
  appId: string;
  title: string;
  mcpServer: string;
  extensions: string[];
  fileLabel: string;
};

export const APP_PLUGIN_MODE_ORDER = ["home", "code", "notebook"] as const;
export type AppPluginMode = (typeof APP_PLUGIN_MODE_ORDER)[number];

export function appModeLabel(mode: string): string {
  switch (mode) {
    case "home":
      return "Home";
    case "code":
      return "Code";
    case "notebook":
      return "Notebook";
    default:
      return mode;
  }
}

/** Canonical, validated mode list (falls back to all modes when empty/invalid). */
export function normalizeAppModeList(input?: string[] | null): AppPluginMode[] {
  const wanted = new Set((input || []).map((mode) => String(mode || "").trim().toLowerCase()));
  const ordered = APP_PLUGIN_MODE_ORDER.filter((mode) => wanted.has(mode));
  return ordered.length ? ordered : [...APP_PLUGIN_MODE_ORDER];
}

export const APP_PLUGIN_META: Record<string, AppPluginMeta> = {
  powerpoint: {
    appId: "powerpoint",
    title: "Presentations",
    mcpServer: "presentations",
    extensions: [".pptx", ".ppt", ".ppsx"],
    fileLabel: "presentation",
  },
  word: {
    appId: "word",
    title: "Documents",
    mcpServer: "documents",
    extensions: [".docx", ".doc"],
    fileLabel: "document",
  },
  excel: {
    appId: "excel",
    title: "Spreadsheets",
    mcpServer: "spreadsheets",
    extensions: [".xlsx", ".xls", ".csv", ".tsv"],
    fileLabel: "spreadsheet",
  },
  obsidian: {
    appId: "obsidian",
    title: "Notes",
    mcpServer: "notes",
    extensions: [".md", ".markdown"],
    fileLabel: "note",
  },
  pdf: {
    appId: "pdf",
    title: "PDF",
    mcpServer: "pdf",
    extensions: [".pdf"],
    fileLabel: "PDF",
  },
  design: {
    appId: "design",
    title: "Design Studio",
    mcpServer: "design",
    extensions: [".nxdesign.json", ".ndesign"],
    fileLabel: "design",
  },
};

export function getAppPluginMeta(appId?: string | null): AppPluginMeta | null {
  if (!appId) return null;
  return APP_PLUGIN_META[appId] || null;
}
