// Desktop application connectors (Marketplace → Apps).
//
// Pure, dependency-light module (fs / path / child_process only, no electron
// import) so unit tests can import it from plain Node. The IPC layer
// (ipc/desktop-apps-routes.ts) and the agent tool (desktop-apps-tool.ts) wrap
// this with Electron's shell/spawn handling and persisted connection state.
//
// Capabilities:
//  - Detect whether supported desktop apps are installed (Windows paths +
//    App Paths registry, macOS app bundles, Linux PATH lookup).
//  - Detect Obsidian vaults from Obsidian's own obsidian.json.
//  - Build the command to open a file/folder/URL in an app.
//  - Search/read/write markdown notes inside connected Obsidian vaults.

import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPathInsideRoot } from "./path-guard.js";
import { describeAppAutomationLine } from "./desktop-app-automation.js";
import {
  getAppExternalMcpSpec,
  resolveExternalMcpStatus,
  type DesktopAppExternalMcpStatus,
  type McpServerLike,
} from "./app-mcp-presets.js";

export type DesktopPlatform = "win32" | "darwin" | "linux";

export type DesktopAppConnection = { connected: boolean; connectedAt?: string };
export type ConnectedDesktopApps = Record<string, DesktopAppConnection>;

export const APP_PLUGIN_MODES = ["home", "code", "notebook"] as const;
export type AppPluginMode = (typeof APP_PLUGIN_MODES)[number];

/** In-process MCP-style server exposed by a document app plugin. */
export type AppMcpPluginInfo = {
  id: string;
  title: string;
  description: string;
  tools: string[];
  /** Modes this plugin is available in unless the user overrides them. */
  defaultModes: AppPluginMode[];
};

/** Canonical, validated mode list (order: home, code, notebook). Empty → defaults. */
export function normalizeAppModes(input: unknown, fallback: AppPluginMode[] = [...APP_PLUGIN_MODES]): AppPluginMode[] {
  if (!Array.isArray(input)) return [...fallback];
  const wanted = new Set(input.map((value) => String(value || "").trim().toLowerCase()));
  const ordered = APP_PLUGIN_MODES.filter((mode) => wanted.has(mode));
  return ordered.length ? ordered : [...fallback];
}

/** True when an app plugin configured with `modes` is available in `mode`. */
export function appAllowsMode(modes: string[] | undefined, mode: string): boolean {
  if (!modes || modes.length === 0) return true;
  return modes.includes(mode);
}

/**
 * App plugins with an MCP-style tool server. Clicking Open on one of these in
 * Marketplace → Apps opens its document workspace in the right sidebar and
 * exposes mcp__<id>__* tools to the agent for the opened session resources.
 */
export const APP_MCP_PLUGINS: Record<string, AppMcpPluginInfo> = {
  powerpoint: {
    id: "presentations",
    title: "Presentations",
    description: "Inspect slides and notes, edit text, and delete slides in the opened presentation.",
    tools: ["open_document", "get_view", "update_text", "delete_slide", "delete_document"],
    defaultModes: [...APP_PLUGIN_MODES],
  },
  word: {
    id: "documents",
    title: "Documents",
    description: "Read the opened document, replace or append text, and answer questions about its content.",
    tools: ["open_document", "get_view", "update_text", "append_text", "delete_document"],
    defaultModes: [...APP_PLUGIN_MODES],
  },
  excel: {
    id: "spreadsheets",
    title: "Spreadsheets",
    description: "Inspect sheets and cell ranges, update cells, and delete rows in the opened workbook.",
    tools: ["open_document", "get_view", "update_cell", "delete_row", "delete_document"],
    defaultModes: [...APP_PLUGIN_MODES],
  },
  obsidian: {
    id: "notes",
    title: "Notes",
    description: "Open and work with Obsidian vault notes: read, search, write, append, and delete notes.",
    tools: ["open_document", "get_view", "search", "write", "delete_note", "list_vaults"],
    defaultModes: [...APP_PLUGIN_MODES],
  },
  pdf: {
    id: "pdf",
    title: "PDF",
    description: "Open PDFs in the sidebar workspace, extract page text, search content, and inspect page counts.",
    tools: ["open_document", "get_view", "search", "delete_document"],
    defaultModes: [...APP_PLUGIN_MODES],
  },
  design: {
    id: "design",
    title: "Design Studio",
    description: "Built-in Figma-style vector & UI design studio — create multi-screen designs, frames, shapes, typography, icons, and design tokens, edit interactively, and export crisp SVG/PNG.",
    tools: ["create_document", "open_document", "get_document", "set_tokens", "upsert_page", "add_frame", "batch_nodes", "update_node", "delete_node", "export_svg", "delete_document"],
    defaultModes: [...APP_PLUGIN_MODES],
  },
};

export function getAppMcpPlugin(appId: string): AppMcpPluginInfo | undefined {
  return APP_MCP_PLUGINS[appId];
}

export type DesktopAppCategory =
  | "Office"
  | "AI Agents"
  | "Notes & Knowledge"
  | "Developer"
  | "Design & Engineering"
  | "PDF & Documents"
  | "Web & Social"
  | "Communication";

export type DesktopAppDefinition = {
  id: string;
  name: string;
  vendor: string;
  description: string;
  category: DesktopAppCategory;
  /** File extensions this app opens when connected (lowercase, with dot). */
  extensions: string[];
  downloadUrl: string;
  /** Whether the app accepts a file/folder path (or URI) as a launch argument. */
  opensFiles: boolean;
  wingetId?: string;
  brewCask?: string;
  /** Explicit install command (npm / pip / uv CLIs) overriding winget/brew. */
  installCommand?: string;
  /** Candidate absolute paths per platform. Env vars (%LOCALAPPDATA%) and ~ are expanded. */
  paths: Partial<Record<DesktopPlatform, string[]>>;
  /** Executable names looked up on PATH. */
  commands?: Partial<Record<DesktopPlatform, string[]>>;
  /** Windows "App Paths" registry exe names (HKLM / HKCU). */
  appPaths?: string[];
  /** Obsidian-style markdown vaults (notes live in vault folders). */
  obsidianVaults?: boolean;
  /** Web app / PWA: available without a local install and launched in the browser. */
  webApp?: boolean;
  /** Browser URL used when launching a web app (or as a fallback). */
  launchUrl?: string;
  /** Built-in connector that works without an external app being installed. */
  builtin?: boolean;
  /** Connected by default until the user explicitly toggles it off. */
  defaultConnected?: boolean;
  /** Open files with the OS default handler when no app path is detected. */
  openWithSystemDefault?: boolean;
  /** Launch CLI tools (AI agents) in a new terminal at the project folder. */
  launchInTerminal?: boolean;
  /** Extra fixed flags for CLI launches. */
  launchArgs?: string[];
};

export type DesktopAppStatus = {
  id: string;
  name: string;
  vendor: string;
  description: string;
  category: string;
  extensions: string[];
  installed: boolean;
  installedPath?: string;
  connected: boolean;
  connectedAt?: string;
  downloadUrl: string;
  installCommand?: string;
  opensFiles: boolean;
  vaults?: string[];
  mcpServer?: AppMcpPluginInfo;
  externalMcp?: DesktopAppExternalMcpStatus;
  modes?: AppPluginMode[];
};

const OFFICE_PATHS_WIN = [
  "%ProgramFiles%/Microsoft Office/root/Office16/%EXE%",
  "%ProgramFiles(x86)%/Microsoft Office/root/Office16/%EXE%",
  "%ProgramFiles%/Microsoft Office/Office16/%EXE%",
  "%ProgramFiles(x86)%/Microsoft Office/Office16/%EXE%",
  "%ProgramFiles%/Microsoft Office/root/Office15/%EXE%",
  "%ProgramFiles(x86)%/Microsoft Office/root/Office15/%EXE%",
];

function officePaths(exe: string): string[] {
  return OFFICE_PATHS_WIN.map((candidate) => candidate.replace("%EXE%", exe));
}

export const DESKTOP_APPS: DesktopAppDefinition[] = [
  {
    id: "word",
    name: "Microsoft Word",
    vendor: "Microsoft",
    description: "Create, edit, and review .docx documents in Word.",
    category: "Office",
    extensions: [".docx", ".doc", ".rtf"],
    downloadUrl: "https://www.microsoft.com/microsoft-365/word",
    opensFiles: true,
    paths: {
      win32: officePaths("WINWORD.EXE"),
      darwin: ["/Applications/Microsoft Word.app", "~/Applications/Microsoft Word.app"],
    },
    appPaths: ["WINWORD.EXE"],
  },
  {
    id: "excel",
    name: "Microsoft Excel",
    vendor: "Microsoft",
    description: "Open, edit, and analyze .xlsx workbooks and CSV data in Excel.",
    category: "Office",
    extensions: [".xlsx", ".xls", ".csv"],
    downloadUrl: "https://www.microsoft.com/microsoft-365/excel",
    opensFiles: true,
    paths: {
      win32: officePaths("EXCEL.EXE"),
      darwin: ["/Applications/Microsoft Excel.app", "~/Applications/Microsoft Excel.app"],
    },
    appPaths: ["EXCEL.EXE"],
  },
  {
    id: "powerpoint",
    name: "Microsoft PowerPoint",
    vendor: "Microsoft",
    description: "Create and present .pptx slide decks in PowerPoint.",
    category: "Office",
    extensions: [".pptx", ".ppt", ".ppsx"],
    downloadUrl: "https://www.microsoft.com/microsoft-365/powerpoint",
    opensFiles: true,
    paths: {
      win32: officePaths("POWERPNT.EXE"),
      darwin: ["/Applications/Microsoft PowerPoint.app", "~/Applications/Microsoft PowerPoint.app"],
    },
    appPaths: ["POWERPNT.EXE"],
  },
  {
    id: "obsidian",
    name: "Obsidian",
    vendor: "Obsidian",
    description: "Open Markdown notes in your Obsidian vaults; the agent can search, read, and write vault notes.",
    category: "Notes & Knowledge",
    extensions: [".md", ".markdown"],
    downloadUrl: "https://obsidian.md/download",
    opensFiles: true,
    wingetId: "Obsidian.Obsidian",
    brewCask: "obsidian",
    paths: {
      win32: [
        "%LOCALAPPDATA%/Obsidian/Obsidian.exe",
        "%LOCALAPPDATA%/Programs/Obsidian/Obsidian.exe",
        "%ProgramFiles%/Obsidian/Obsidian.exe",
      ],
      darwin: ["/Applications/Obsidian.app", "~/Applications/Obsidian.app"],
      linux: ["/opt/Obsidian/obsidian", "/usr/bin/obsidian", "/snap/bin/obsidian"],
    },
    commands: { linux: ["obsidian"] },
    appPaths: ["Obsidian.exe"],
    obsidianVaults: true,
  },
  {
    id: "notion",
    name: "Notion",
    vendor: "Notion Labs",
    description: "Connect Notion via its official MCP server to search, read, create, and update pages and databases.",
    category: "Notes & Knowledge",
    extensions: [],
    downloadUrl: "https://www.notion.com/desktop",
    launchUrl: "https://www.notion.so/",
    opensFiles: false,
    wingetId: "Notion.Notion",
    brewCask: "notion",
    paths: {
      win32: [
        "%LOCALAPPDATA%/Programs/Notion/Notion.exe",
        "%LOCALAPPDATA%/Notion/Notion.exe",
        "%ProgramFiles%/Notion/Notion.exe",
      ],
      darwin: ["/Applications/Notion.app", "~/Applications/Notion.app"],
    },
    appPaths: ["Notion.exe"],
  },
  {
    id: "vscode",
    name: "Visual Studio Code",
    vendor: "Microsoft",
    description: "Open project folders, workspaces, and source files in VS Code.",
    category: "Developer",
    extensions: [".code-workspace"],
    downloadUrl: "https://code.visualstudio.com/download",
    opensFiles: true,
    wingetId: "Microsoft.VisualStudioCode",
    brewCask: "visual-studio-code",
    paths: {
      win32: [
        "%LOCALAPPDATA%/Programs/Microsoft VS Code/Code.exe",
        "%ProgramFiles%/Microsoft VS Code/Code.exe",
      ],
      darwin: ["/Applications/Visual Studio Code.app", "~/Applications/Visual Studio Code.app"],
      linux: ["/usr/share/code/code", "/usr/bin/code", "/snap/bin/code"],
    },
    commands: { linux: ["code"] },
    appPaths: ["Code.exe"],
  },
  {
    id: "zotero",
    name: "Zotero",
    vendor: "Zotero",
    description: "Connect Zotero via its MCP server to search reference libraries, papers, annotations, and citations.",
    category: "Notes & Knowledge",
    extensions: [".ris", ".bib"],
    downloadUrl: "https://www.zotero.org/download/",
    opensFiles: true,
    wingetId: "Zotero.Zotero",
    brewCask: "zotero",
    paths: {
      win32: ["%ProgramFiles%/Zotero/zotero.exe", "%ProgramFiles(x86)%/Zotero/zotero.exe"],
      darwin: ["/Applications/Zotero.app", "~/Applications/Zotero.app"],
      linux: ["/usr/bin/zotero", "/opt/zotero/zotero", "/snap/bin/zotero"],
    },
    commands: { linux: ["zotero"] },
    appPaths: ["zotero.exe"],
  },
  {
    id: "libreoffice",
    name: "LibreOffice",
    vendor: "The Document Foundation",
    description: "Open and edit OpenDocument files (.odt, .ods, .odp) with LibreOffice.",
    category: "Office",
    extensions: [".odt", ".ods", ".odp", ".fodt", ".fods", ".fodp"],
    downloadUrl: "https://www.libreoffice.org/download/download-libreoffice/",
    opensFiles: true,
    wingetId: "TheDocumentFoundation.LibreOffice",
    brewCask: "libreoffice",
    paths: {
      win32: [
        "%ProgramFiles%/LibreOffice/program/soffice.exe",
        "%ProgramFiles(x86)%/LibreOffice/program/soffice.exe",
      ],
      darwin: ["/Applications/LibreOffice.app", "~/Applications/LibreOffice.app"],
      linux: ["/usr/bin/libreoffice", "/usr/lib/libreoffice/program/soffice", "/snap/bin/libreoffice"],
    },
    commands: { linux: ["libreoffice", "soffice"] },
    appPaths: ["soffice.exe"],
  },
  {
    id: "pdf",
    name: "PDF",
    vendor: "Adobe / Open source",
    description:
      "Open PDFs in a sidebar workspace and let the agent extract page text, search content, and burn through long documents; opens externally in Acrobat, Sumatra, or your system PDF viewer.",
    category: "PDF & Documents",
    extensions: [".pdf"],
    downloadUrl: "https://get.adobe.com/reader/",
    opensFiles: true,
    builtin: true,
    openWithSystemDefault: true,
    wingetId: "Adobe.Acrobat.Reader.64-bit",
    brewCask: "adobe-acrobat-reader",
    paths: {
      win32: [
        "%ProgramFiles%/Adobe/Acrobat DC/Acrobat/Acrobat.exe",
        "%ProgramFiles(x86)%/Adobe/Acrobat DC/Acrobat/Acrobat.exe",
        "%ProgramFiles%/Adobe/Acrobat DC/Acrobat/AcroRd32.exe",
        "%ProgramFiles(x86)%/Adobe/Acrobat DC/Acrobat/AcroRd32.exe",
        "%ProgramFiles%/Adobe/Reader 11.0/Reader/AcroRd32.exe",
        "%ProgramFiles(x86)%/Adobe/Reader 11.0/Reader/AcroRd32.exe",
        "%ProgramFiles%/SumatraPDF/SumatraPDF.exe",
        "%LOCALAPPDATA%/SumatraPDF/SumatraPDF.exe",
        "%ProgramFiles%/Foxit PDF Reader/FoxitPDFReader.exe",
        "%ProgramFiles%/Foxit Software/Foxit PDF Reader/FoxitPDFReader.exe",
      ],
      darwin: [
        "/Applications/Adobe Acrobat DC/Adobe Acrobat.app",
        "/Applications/Adobe Acrobat Reader DC.app",
        "/Applications/SumatraPDF.app",
        "/Applications/Foxit PDF Reader.app",
      ],
      linux: ["/usr/bin/acroread", "/usr/bin/okular", "/usr/bin/evince", "/usr/bin/xpdf"],
    },
    commands: {
      win32: ["Acrobat.exe", "AcroRd32.exe", "SumatraPDF.exe", "FoxitPDFReader.exe"],
      darwin: ["open"],
      linux: ["okular", "evince", "xpdf"],
    },
    appPaths: ["Acrobat.exe", "AcroRd32.exe", "SumatraPDF.exe", "FoxitPDFReader.exe"],
  },
  {
    id: "linkedin",
    name: "LinkedIn",
    vendor: "LinkedIn",
    description:
      "Open LinkedIn in your browser or installed app to research people and companies, search jobs, and draft posts or outreach with the agent.",
    category: "Web & Social",
    extensions: [],
    downloadUrl: "https://www.linkedin.com/",
    launchUrl: "https://www.linkedin.com/feed/",
    opensFiles: false,
    webApp: true,
    paths: {
      win32: [
        "%LOCALAPPDATA%/LinkedIn/LinkedIn.exe",
        "%LOCALAPPDATA%/Programs/LinkedIn/LinkedIn.exe",
        "%ProgramFiles%/LinkedIn/LinkedIn.exe",
      ],
      darwin: ["/Applications/LinkedIn.app", "~/Applications/LinkedIn.app"],
      linux: ["/usr/bin/linkedin", "/snap/bin/linkedin"],
    },
    commands: { linux: ["linkedin"] },
    appPaths: ["LinkedIn.exe"],
  },
  {
    id: "freecad",
    name: "FreeCAD",
    vendor: "FreeCAD",
    description: "Open and edit 3D CAD models and engineering files (.FCStd, STEP, STL, DXF, IFC) in FreeCAD.",
    category: "Design & Engineering",
    extensions: [".fcstd", ".step", ".stp", ".iges", ".igs", ".stl", ".obj", ".dxf", ".dwg", ".ifc"],
    downloadUrl: "https://www.freecad.org/downloads.php",
    opensFiles: true,
    wingetId: "FreeCAD.FreeCAD",
    brewCask: "freecad",
    paths: {
      win32: [
        "%ProgramFiles%/FreeCAD 1.1/bin/FreeCAD.exe",
        "%ProgramFiles%/FreeCAD 1.0/bin/FreeCAD.exe",
        "%ProgramFiles%/FreeCAD 0.21/bin/FreeCAD.exe",
        "%ProgramFiles%/FreeCAD 0.20/bin/FreeCAD.exe",
        "%ProgramFiles%/FreeCAD/bin/FreeCAD.exe",
        "%LOCALAPPDATA%/Programs/FreeCAD/bin/FreeCAD.exe",
      ],
      darwin: ["/Applications/FreeCAD.app", "~/Applications/FreeCAD.app"],
      linux: [
        "/usr/bin/freecad",
        "/usr/bin/FreeCAD",
        "/usr/local/bin/freecad",
        "/snap/bin/freecad",
        "/var/lib/flatpak/exports/bin/org.freecad.FreeCAD",
      ],
    },
    commands: {
      win32: ["FreeCAD.exe", "freecad"],
      darwin: ["freecad"],
      linux: ["freecad", "FreeCAD", "FreeCADCmd"],
    },
    appPaths: ["FreeCAD.exe"],
  },
  {
    id: "blender",
    name: "Blender",
    vendor: "Blender Foundation",
    description: "Open 3D scenes and assets (.blend, FBX, OBJ, STL, glTF) in Blender.",
    category: "Design & Engineering",
    extensions: [".blend", ".fbx", ".obj", ".stl", ".glb", ".gltf", ".ply"],
    downloadUrl: "https://www.blender.org/download/",
    opensFiles: true,
    wingetId: "BlenderFoundation.Blender",
    brewCask: "blender",
    paths: {
      win32: [
        "%ProgramFiles%/Blender Foundation/Blender 4.5/blender.exe",
        "%ProgramFiles%/Blender Foundation/Blender 4.4/blender.exe",
        "%ProgramFiles%/Blender Foundation/Blender 4.3/blender.exe",
        "%ProgramFiles%/Blender Foundation/Blender 4.2/blender.exe",
        "%ProgramFiles%/Blender Foundation/Blender 4.1/blender.exe",
        "%ProgramFiles%/Blender Foundation/Blender 4.0/blender.exe",
        "%ProgramFiles%/Blender Foundation/Blender 3.6/blender.exe",
        "%ProgramFiles%/Blender Foundation/Blender/blender.exe",
      ],
      darwin: ["/Applications/Blender.app", "~/Applications/Blender.app"],
      linux: ["/usr/bin/blender", "/snap/bin/blender", "/var/lib/flatpak/exports/bin/org.blender.Blender"],
    },
    commands: {
      win32: ["blender.exe"],
      darwin: ["blender"],
      linux: ["blender"],
    },
    appPaths: ["blender.exe"],
  },
  {
    id: "gimp",
    name: "GIMP",
    vendor: "GIMP",
    description: "Open and edit raster images, layered artwork, and Photoshop files in GIMP.",
    category: "Design & Engineering",
    extensions: [".xcf", ".psd", ".ora", ".tif", ".tiff"],
    downloadUrl: "https://www.gimp.org/downloads/",
    opensFiles: true,
    wingetId: "GIMP.GIMP",
    brewCask: "gimp",
    paths: {
      win32: [
        "%ProgramFiles%/GIMP 3/bin/gimp-3.0.exe",
        "%ProgramFiles%/GIMP 2/bin/gimp-2.10.exe",
        "%LOCALAPPDATA%/Programs/GIMP 3/bin/gimp-3.0.exe",
      ],
      darwin: ["/Applications/GIMP.app", "~/Applications/GIMP.app"],
      linux: ["/usr/bin/gimp", "/snap/bin/gimp"],
    },
    commands: {
      win32: ["gimp-3.0.exe", "gimp-2.10.exe"],
      darwin: ["gimp"],
      linux: ["gimp"],
    },
    appPaths: ["gimp-3.0.exe", "gimp-2.10.exe"],
  },
  {
    id: "inkscape",
    name: "Inkscape",
    vendor: "Inkscape",
    description: "Open and edit vector graphics (.svg, .eps, .ai) in Inkscape.",
    category: "Design & Engineering",
    extensions: [".svg", ".svgz", ".eps", ".ai"],
    downloadUrl: "https://inkscape.org/release/",
    opensFiles: true,
    wingetId: "Inkscape.Inkscape",
    brewCask: "inkscape",
    paths: {
      win32: [
        "%ProgramFiles%/Inkscape/bin/inkscape.exe",
        "%LOCALAPPDATA%/Programs/Inkscape/bin/inkscape.exe",
      ],
      darwin: ["/Applications/Inkscape.app", "~/Applications/Inkscape.app"],
      linux: ["/usr/bin/inkscape", "/snap/bin/inkscape"],
    },
    commands: {
      win32: ["inkscape.exe"],
      darwin: ["inkscape"],
      linux: ["inkscape"],
    },
    appPaths: ["inkscape.exe"],
  },
  {
    id: "design",
    name: "Design Studio",
    vendor: "Nexus Built-In",
    description: "Built-in Figma-style vector & UI design studio. Create multi-screen mockups, wireframes, frames, typography, shapes, gradients, shadows, and design tokens directly in Nexus — no external app, key, or rate limit.",
    category: "Design & Engineering",
    extensions: [".nxdesign.json", ".ndesign"],
    downloadUrl: "",
    opensFiles: true,
    builtin: true,
    defaultConnected: true,
    paths: {},
  },
  {
    id: "slack",
    name: "Slack",
    vendor: "Salesforce",
    description: "Connect Slack via its MCP server to read channels, search messages, and post updates.",
    category: "Communication",
    extensions: [],
    downloadUrl: "https://slack.com/downloads/",
    launchUrl: "https://app.slack.com/client",
    opensFiles: false,
    wingetId: "SlackTechnologies.Slack",
    brewCask: "slack",
    paths: {
      win32: ["%LOCALAPPDATA%/slack/slack.exe", "%LOCALAPPDATA%/Programs/Slack/Slack.exe"],
      darwin: ["/Applications/Slack.app", "~/Applications/Slack.app"],
      linux: ["/usr/bin/slack", "/snap/bin/slack"],
    },
    commands: { linux: ["slack"] },
    appPaths: ["slack.exe"],
  },
  {
    id: "discord",
    name: "Discord",
    vendor: "Discord",
    description: "Connect Discord via its MCP server to read channels, manage servers, and send messages.",
    category: "Communication",
    extensions: [],
    downloadUrl: "https://discord.com/download",
    launchUrl: "https://discord.com/app",
    opensFiles: false,
    wingetId: "Discord.Discord",
    brewCask: "discord",
    paths: {
      win32: ["%LOCALAPPDATA%/Discord/Update.exe", "%LOCALAPPDATA%/Discord/Discord.exe"],
      darwin: ["/Applications/Discord.app", "~/Applications/Discord.app"],
      linux: ["/usr/bin/discord", "/snap/bin/discord"],
    },
    appPaths: ["Discord.exe"],
  },
  {
    id: "github-desktop",
    name: "GitHub Desktop",
    vendor: "GitHub",
    description: "Connect GitHub via its official MCP server to inspect repos, issues, PRs, and workflows — or open repos in GitHub Desktop.",
    category: "Developer",
    extensions: [],
    downloadUrl: "https://desktop.github.com/download/",
    launchUrl: "https://github.com/",
    opensFiles: true,
    wingetId: "GitHub.GitHubDesktop",
    brewCask: "github",
    paths: {
      win32: [
        "%LOCALAPPDATA%/GitHubDesktop/GitHubDesktop.exe",
        "%LOCALAPPDATA%/Programs/GitHub Desktop/GitHub Desktop.exe",
      ],
      darwin: ["/Applications/GitHub Desktop.app", "~/Applications/GitHub Desktop.app"],
      linux: ["/usr/bin/github-desktop", "/snap/bin/github-desktop"],
    },
    appPaths: ["GitHubDesktop.exe"],
  },
  {
    id: "docker",
    name: "Docker Desktop",
    vendor: "Docker",
    description: "Connect Docker Desktop via its MCP Toolkit gateway to inspect and manage containers, images, and local services.",
    category: "Developer",
    extensions: [],
    downloadUrl: "https://www.docker.com/products/docker-desktop/",
    opensFiles: false,
    wingetId: "Docker.DockerDesktop",
    brewCask: "docker",
    paths: {
      win32: ["%ProgramFiles%/Docker/Docker/Docker Desktop.exe"],
      darwin: ["/Applications/Docker.app", "~/Applications/Docker.app"],
      linux: ["/usr/bin/docker-desktop", "/usr/bin/docker"],
    },
    commands: { linux: ["docker-desktop", "docker"] },
    appPaths: ["Docker Desktop.exe"],
  },
  {
    id: "postman",
    name: "Postman",
    vendor: "Postman",
    description: "Connect Postman via its official MCP server to inspect workspaces, collections, and API environments.",
    category: "Developer",
    extensions: [".postman_collection.json"],
    downloadUrl: "https://www.postman.com/downloads/",
    launchUrl: "https://web.postman.co/",
    opensFiles: true,
    wingetId: "Postman.Postman",
    brewCask: "postman",
    paths: {
      win32: [
        "%LOCALAPPDATA%/Postman/Postman.exe",
        "%LOCALAPPDATA%/Programs/Postman/Postman.exe",
      ],
      darwin: ["/Applications/Postman.app", "~/Applications/Postman.app"],
      linux: ["/usr/bin/postman", "/snap/bin/postman"],
    },
    appPaths: ["Postman.exe"],
  },
  {
    id: "claude",
    name: "Claude Code",
    vendor: "Anthropic",
    description: "Launch the Claude Code CLI in a terminal at your project folder to hand off coding tasks to Claude.",
    category: "AI Agents",
    extensions: [],
    downloadUrl: "https://docs.anthropic.com/en/docs/claude-code/setup",
    opensFiles: true,
    launchInTerminal: true,
    installCommand: "npm install -g @anthropic-ai/claude-code",
    paths: {
      win32: [
        "%USERPROFILE%/.local/bin/claude.exe",
        "%APPDATA%/npm/claude.cmd",
        "%LOCALAPPDATA%/Programs/claude-code/claude.exe",
      ],
      darwin: ["~/.local/bin/claude", "/usr/local/bin/claude", "/opt/homebrew/bin/claude"],
      linux: ["~/.local/bin/claude", "/usr/local/bin/claude", "~/.npm-global/bin/claude"],
    },
    commands: {
      win32: ["claude", "claude.cmd"],
      darwin: ["claude"],
      linux: ["claude"],
    },
  },
  {
    id: "codex",
    name: "OpenAI Codex",
    vendor: "OpenAI",
    description: "Launch the Codex CLI in a terminal at your project folder to hand off coding tasks to Codex.",
    category: "AI Agents",
    extensions: [],
    downloadUrl: "https://github.com/openai/codex",
    opensFiles: true,
    launchInTerminal: true,
    installCommand: "npm install -g @openai/codex",
    paths: {
      win32: ["%APPDATA%/npm/codex.cmd", "%USERPROFILE%/.local/bin/codex.exe", "%LOCALAPPDATA%/Programs/codex/codex.exe"],
      darwin: ["/usr/local/bin/codex", "/opt/homebrew/bin/codex", "~/.local/bin/codex"],
      linux: ["/usr/local/bin/codex", "~/.local/bin/codex", "~/.npm-global/bin/codex"],
    },
    commands: {
      win32: ["codex", "codex.cmd"],
      darwin: ["codex"],
      linux: ["codex"],
    },
  },
  {
    id: "pi",
    name: "Pi Coding Agent",
    vendor: "Earendil Works",
    description: "Launch the Pi coding agent CLI in a terminal at your project folder.",
    category: "AI Agents",
    extensions: [],
    downloadUrl: "https://www.npmjs.com/package/@earendil-works/pi-coding-agent",
    opensFiles: true,
    launchInTerminal: true,
    installCommand: "npm install -g @earendil-works/pi-coding-agent",
    paths: {
      win32: ["%APPDATA%/npm/pi.cmd", "%USERPROFILE%/.local/bin/pi.exe"],
      darwin: ["/usr/local/bin/pi", "/opt/homebrew/bin/pi", "~/.local/bin/pi"],
      linux: ["/usr/local/bin/pi", "~/.local/bin/pi", "~/.npm-global/bin/pi"],
    },
    commands: {
      win32: ["pi", "pi.cmd"],
      darwin: ["pi"],
      linux: ["pi"],
    },
  },
  {
    id: "dsh",
    name: "DSH Agent",
    vendor: "DSH",
    description: "Launch the DSH agent CLI in a terminal at your project folder.",
    category: "AI Agents",
    extensions: [],
    downloadUrl: "https://www.npmjs.com/search?q=dsh",
    opensFiles: true,
    launchInTerminal: true,
    paths: {
      win32: ["%APPDATA%/npm/dsh.cmd", "%USERPROFILE%/.local/bin/dsh.exe", "%LOCALAPPDATA%/Programs/dsh/dsh.exe"],
      darwin: ["/usr/local/bin/dsh", "/opt/homebrew/bin/dsh", "~/.local/bin/dsh"],
      linux: ["/usr/local/bin/dsh", "~/.local/bin/dsh", "~/.npm-global/bin/dsh"],
    },
    commands: {
      win32: ["dsh", "dsh.cmd"],
      darwin: ["dsh"],
      linux: ["dsh"],
    },
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    vendor: "Google",
    description: "Launch the Gemini CLI in a terminal at your project folder to hand off tasks to Gemini.",
    category: "AI Agents",
    extensions: [],
    downloadUrl: "https://github.com/google-gemini/gemini-cli",
    opensFiles: true,
    launchInTerminal: true,
    installCommand: "npm install -g @google/gemini-cli",
    paths: {
      win32: ["%APPDATA%/npm/gemini.cmd", "%USERPROFILE%/.local/bin/gemini.exe"],
      darwin: ["/usr/local/bin/gemini", "/opt/homebrew/bin/gemini", "~/.local/bin/gemini"],
      linux: ["/usr/local/bin/gemini", "~/.local/bin/gemini", "~/.npm-global/bin/gemini"],
    },
    commands: {
      win32: ["gemini", "gemini.cmd"],
      darwin: ["gemini"],
      linux: ["gemini"],
    },
  },
  {
    id: "opencode",
    name: "OpenCode",
    vendor: "OpenCode",
    description: "Launch the OpenCode CLI agent in a terminal at your project folder.",
    category: "AI Agents",
    extensions: [],
    downloadUrl: "https://opencode.ai/",
    opensFiles: true,
    launchInTerminal: true,
    installCommand: "npm install -g opencode-ai",
    paths: {
      win32: [
        "%LOCALAPPDATA%/Programs/@opencode-aidesktop/opencode-cli.exe",
        "%APPDATA%/npm/opencode.cmd",
        "%USERPROFILE%/.local/bin/opencode.exe",
      ],
      darwin: ["/usr/local/bin/opencode", "/opt/homebrew/bin/opencode", "~/.local/bin/opencode"],
      linux: ["/usr/local/bin/opencode", "~/.local/bin/opencode", "~/.opencode/bin/opencode"],
    },
    commands: {
      win32: ["opencode", "opencode.cmd"],
      darwin: ["opencode"],
      linux: ["opencode"],
    },
  },
  {
    id: "aider",
    name: "Aider",
    vendor: "Aider",
    description: "Launch Aider in a terminal at your project folder for AI pair programming.",
    category: "AI Agents",
    extensions: [],
    downloadUrl: "https://aider.chat/",
    opensFiles: true,
    launchInTerminal: true,
    installCommand: "python -m pip install aider-install && aider-install",
    paths: {
      win32: ["%USERPROFILE%/.local/bin/aider.exe", "%APPDATA%/npm/aider.cmd"],
      darwin: ["/opt/homebrew/bin/aider", "/usr/local/bin/aider", "~/.local/bin/aider"],
      linux: ["/usr/local/bin/aider", "~/.local/bin/aider"],
    },
    commands: {
      win32: ["aider", "aider.exe"],
      darwin: ["aider"],
      linux: ["aider"],
    },
  },
  {
    id: "copilot",
    name: "GitHub Copilot CLI",
    vendor: "GitHub",
    description: "Launch the GitHub Copilot CLI agent in a terminal at your project folder.",
    category: "AI Agents",
    extensions: [],
    downloadUrl: "https://github.com/features/copilot/cli",
    opensFiles: true,
    launchInTerminal: true,
    installCommand: "npm install -g @github/copilot",
    paths: {
      win32: ["%APPDATA%/npm/copilot.cmd", "%USERPROFILE%/.local/bin/copilot.exe"],
      darwin: ["/usr/local/bin/copilot", "/opt/homebrew/bin/copilot", "~/.local/bin/copilot"],
      linux: ["/usr/local/bin/copilot", "~/.local/bin/copilot", "~/.npm-global/bin/copilot"],
    },
    commands: {
      win32: ["copilot", "copilot.cmd"],
      darwin: ["copilot"],
      linux: ["copilot"],
    },
  },
];

const APP_ALIASES: Record<string, string> = {
  word: "word",
  winword: "word",
  "ms word": "word",
  "microsoft word": "word",
  docx: "word",
  excel: "excel",
  "ms excel": "excel",
  "microsoft excel": "excel",
  xlsx: "excel",
  powerpoint: "powerpoint",
  "power point": "powerpoint",
  ppt: "powerpoint",
  pptx: "powerpoint",
  "ms powerpoint": "powerpoint",
  "microsoft powerpoint": "powerpoint",
  obsidian: "obsidian",
  notion: "notion",
  vscode: "vscode",
  "vs code": "vscode",
  "visual studio code": "vscode",
  code: "vscode",
  zotero: "zotero",
  libreoffice: "libreoffice",
  "libre office": "libreoffice",
  soffice: "libreoffice",
  pdf: "pdf",
  "pdf reader": "pdf",
  "adobe acrobat": "pdf",
  acrobat: "pdf",
  "adobe reader": "pdf",
  sumatrapdf: "pdf",
  linkedin: "linkedin",
  "linked in": "linkedin",
  freecad: "freecad",
  "free cad": "freecad",
  fcstd: "freecad",
  blender: "blender",
  gimp: "gimp",
  inkscape: "inkscape",
  design: "design",
  "design-studio": "design",
  "design studio": "design",
  "ui-design": "design",
  "canvas-design": "design",
  slack: "slack",
  discord: "discord",
  "github desktop": "github-desktop",
  githubdesktop: "github-desktop",
  docker: "docker",
  "docker desktop": "docker",
  postman: "postman",
  claude: "claude",
  "claude code": "claude",
  "claude-code": "claude",
  anthropic: "claude",
  codex: "codex",
  "openai codex": "codex",
  "codex cli": "codex",
  pi: "pi",
  "pi agent": "pi",
  "pi coding agent": "pi",
  "pi-mono": "pi",
  dsh: "dsh",
  "dsh agent": "dsh",
  gemini: "gemini",
  "gemini cli": "gemini",
  "google gemini": "gemini",
  opencode: "opencode",
  "open code": "opencode",
  aider: "aider",
  copilot: "copilot",
  "github copilot": "copilot",
  "copilot cli": "copilot",
};

export function getDesktopAppDefinition(id: string): DesktopAppDefinition | undefined {
  return DESKTOP_APPS.find((app) => app.id === id);
}

export function isDesktopAppId(id: unknown): id is string {
  return typeof id === "string" && DESKTOP_APPS.some((app) => app.id === id);
}

/** Resolve a user/model-supplied app name or id ("powerpoint", "PPT", "Word") to a catalog id. */
export function resolveDesktopAppId(input: string | undefined): string | null {
  if (!input) return null;
  const key = input.trim().toLowerCase();
  if (!key) return null;
  if (isDesktopAppId(key)) return key;
  if (APP_ALIASES[key]) return APP_ALIASES[key];
  const byName = DESKTOP_APPS.find((app) => app.name.toLowerCase() === key);
  return byName?.id || null;
}

export function getPlatform(platform?: string): DesktopPlatform {
  if (platform === "win32" || platform === "darwin" || platform === "linux") return platform;
  if (process.platform === "win32" || process.platform === "darwin" || process.platform === "linux") {
    return process.platform;
  }
  return "linux";
}

/** Expand %VAR% (Windows) and leading ~ in a candidate path. Returns null when an env var is missing. */
export function expandCandidatePath(
  raw: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform
): string | null {
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  let out = raw;
  const home = env.USERPROFILE || env.HOME || os.homedir();
  if (out.startsWith("~/") || out.startsWith("~\\")) {
    out = p.join(home, out.slice(2));
  }
  let missing = false;
  out = out.replace(/%([^%]+)%/g, (_match, name: string) => {
    const direct = env[name] ?? env[name.toUpperCase()];
    const actualKey = direct !== undefined ? null : Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    const value = direct ?? (actualKey ? env[actualKey] : undefined);
    if (!value) {
      missing = true;
      return "";
    }
    return value;
  });
  if (missing) return null;
  if (win) return p.normalize(out.replace(/\//g, "\\"));
  return p.normalize(out);
}

function resolveCommandOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: DesktopPlatform,
  exists: (candidate: string) => boolean
): string | null {
  const p = platform === "win32" ? path.win32 : path.posix;
  const pathVar = env.PATH || env.Path || "";
  const sep = platform === "win32" ? ";" : ":";
  const dirs = pathVar.split(sep).map((dir) => dir.trim()).filter(Boolean);
  const exts =
    platform === "win32"
      ? (env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").map((ext) => ext.trim()).filter(Boolean)
      : [""];
  const lowerCommand = command.toLowerCase();
  for (const dir of dirs) {
    for (const rawExt of exts) {
      const ext = platform === "win32" ? rawExt.toLowerCase() : rawExt;
      const file = lowerCommand.endsWith(ext) ? command : `${command}${ext}`;
      const candidate = p.join(dir, file);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

function queryWindowsAppPathDefault(key: string): Promise<string | null> {
  return new Promise((resolve) => {
    const regExe = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, "System32", "reg.exe")
      : "reg";
    execFile(regExe, ["query", key, "/ve"], { timeout: 1500, windowsHide: true }, (error, stdout) => {
      if (error) {
        resolve(null);
        return;
      }
      const output = String(stdout || "");
      const match = output.match(/REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m);
      if (!match) {
        resolve(null);
        return;
      }
      const value = match[1].trim().replace(/^"|"$/g, "");
      resolve(value || null);
    });
  });
}

let registryCache = new Map<string, string | null>();
let detectionCache = new Map<string, { path: string | null; at: number }>();
const DETECTION_TTL_MS = 10_000;

export function clearDesktopAppDetectionCache(): void {
  detectionCache.clear();
  registryCache.clear();
}

export type DetectOptions = {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (candidate: string) => boolean;
  /** Custom registry reader (tests); defaults to `reg query` on Windows. */
  readRegistry?: (key: string) => Promise<string | null>;
  forceRefresh?: boolean;
};

async function readWindowsAppPaths(
  def: DesktopAppDefinition,
  env: NodeJS.ProcessEnv,
  readRegistry: (key: string) => Promise<string | null>,
  exists: (candidate: string) => boolean
): Promise<string | null> {
  const names = def.appPaths || [];
  if (!names.length) return null;
  const hives = [
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths",
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
  ];
  for (const name of names) {
    for (const hive of hives) {
      const key = `${hive}\\${name}`;
      let cached: string | null | undefined = registryCache.get(key);
      if (cached === undefined) {
        cached = await readRegistry(key).catch(() => null);
        registryCache.set(key, cached);
      }
      if (!cached) continue;
      const expanded = expandCandidatePath(cached.trim().replace(/^"|"$/g, ""), env, "win32");
      if (expanded && exists(expanded)) return expanded;
    }
  }
  return null;
}

export async function detectDesktopAppPath(
  def: DesktopAppDefinition,
  options: DetectOptions = {}
): Promise<string | null> {
  const platform = getPlatform(options.platform);
  const env = options.env || process.env;
  const exists = options.exists || existsSync;
  const usesDefaults = !options.platform && !options.env && !options.exists && !options.readRegistry;
  if (usesDefaults && !options.forceRefresh) {
    const cached = detectionCache.get(def.id);
    if (cached && Date.now() - cached.at < DETECTION_TTL_MS) return cached.path;
  }

  let found: string | null = null;

  // 1. Candidate absolute paths.
  for (const candidate of def.paths[platform] || []) {
    const expanded = expandCandidatePath(candidate, env, platform);
    if (expanded && exists(expanded)) {
      found = expanded;
      break;
    }
  }

  // 2. Executable names on PATH.
  if (!found) {
    for (const command of def.commands?.[platform] || []) {
      const resolved = resolveCommandOnPath(command, env, platform, exists);
      if (resolved) {
        found = resolved;
        break;
      }
    }
  }

  // 3. Windows App Paths registry.
  if (!found && platform === "win32" && def.appPaths?.length) {
    const readRegistry = options.readRegistry || queryWindowsAppPathDefault;
    if (options.forceRefresh) {
      for (const name of def.appPaths) {
        for (const hive of [
          "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
          "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths",
          "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
        ]) {
          registryCache.delete(`${hive}\\${name}`);
        }
      }
    }
    found = await readWindowsAppPaths(def, env, readRegistry, exists);
  }

  if (usesDefaults) {
    detectionCache.set(def.id, { path: found, at: Date.now() });
  }
  return found;
}

export function appInstallCommand(def: DesktopAppDefinition, platform: string = process.platform): string | undefined {
  if (def.installCommand) return def.installCommand;
  if (platform === "win32" && def.wingetId) return `winget install --id ${def.wingetId} -e`;
  if (platform === "darwin" && def.brewCask) return `brew install --cask ${def.brewCask}`;
  return undefined;
}

/** True when the connector works without a detected local installation (web apps / built-ins / remote MCP apps). */
export function isDesktopAppAlwaysAvailable(def: DesktopAppDefinition): boolean {
  return Boolean(def.webApp || def.builtin || getAppExternalMcpSpec(def.id)?.availableWithoutDesktopApp);
}

/** Path to Obsidian's own app config file that lists registered vaults. */
export function obsidianConfigFile(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "win32") {
    const appData = env.APPDATA || path.win32.join(env.USERPROFILE || os.homedir(), "AppData", "Roaming");
    return path.win32.join(appData, "obsidian", "obsidian.json");
  }
  const posix = path.posix;
  if (platform === "darwin") {
    return posix.join(env.HOME || os.homedir(), "Library", "Application Support", "obsidian", "obsidian.json");
  }
  const configHome = env.XDG_CONFIG_HOME || posix.join(env.HOME || os.homedir(), ".config");
  return posix.join(configHome, "obsidian", "obsidian.json");
}

export async function detectObsidianVaults(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env
): Promise<string[]> {
  try {
    const raw = await fs.readFile(obsidianConfigFile(platform, env), "utf8");
    const parsed = JSON.parse(raw) as { vaults?: Record<string, { path?: string; ts?: number; open?: boolean }> };
    const entries = Object.values(parsed.vaults || {})
      .filter((entry): entry is { path: string; ts?: number; open?: boolean } =>
        Boolean(entry && typeof entry.path === "string" && entry.path.trim())
      )
      .sort((a, b) => Number(Boolean(b.open)) - Number(Boolean(a.open)) || (b.ts || 0) - (a.ts || 0));
    const vaults: string[] = [];
    const p = platform === "win32" ? path.win32 : path.posix;
    for (const entry of entries) {
      const dir = p.normalize(entry.path);
      const isDir = await fs.stat(dir).then((stat) => stat.isDirectory()).catch(() => false);
      if (isDir && !vaults.includes(dir)) vaults.push(dir);
    }
    return vaults;
  } catch {
    return [];
  }
}

export type ListDesktopAppsOptions = {
  connected?: ConnectedDesktopApps;
  /** User-configured mode overrides per app id (from the store). */
  appPluginModes?: Record<string, string[]>;
  /** Configured MCP servers used to resolve external MCP plugin status. */
  mcpServers?: McpServerLike[];
  platform?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (candidate: string) => boolean;
  readRegistry?: (key: string) => Promise<string | null>;
  forceRefresh?: boolean;
};

export async function listDesktopAppsStatus(options: ListDesktopAppsOptions = {}): Promise<DesktopAppStatus[]> {
  const platform = getPlatform(options.platform);
  const env = options.env || process.env;
  const connected = options.connected || {};
  const mcpServers = options.mcpServers || [];
  const vaults = await detectObsidianVaults(platform, env);
  return Promise.all(
    DESKTOP_APPS.map(async (def): Promise<DesktopAppStatus> => {
      const installedPath = await detectDesktopAppPath(def, {
        platform,
        env,
        exists: options.exists,
        readRegistry: options.readRegistry,
        forceRefresh: options.forceRefresh,
      });
      const installed = Boolean(installedPath) || isDesktopAppAlwaysAvailable(def);
      const conn = connected[def.id];
      const installCommand = appInstallCommand(def, platform);
      const externalMcp = resolveExternalMcpStatus(def.id, mcpServers);
      return {
        id: def.id,
        name: def.name,
        vendor: def.vendor,
        description: def.description,
        category: def.category,
        extensions: [...def.extensions],
        installed,
        ...(installedPath ? { installedPath } : {}),
        connected: (conn ? Boolean(conn.connected) : Boolean(def.defaultConnected)) && installed,
        ...(conn?.connectedAt ? { connectedAt: conn.connectedAt } : {}),
        downloadUrl: def.downloadUrl,
        ...(installCommand ? { installCommand } : {}),
        opensFiles: def.opensFiles,
        ...(def.obsidianVaults ? { vaults } : {}),
        ...(APP_MCP_PLUGINS[def.id]
          ? {
              mcpServer: APP_MCP_PLUGINS[def.id],
              modes: normalizeAppModes(options.appPluginModes?.[def.id], APP_MCP_PLUGINS[def.id].defaultModes),
            }
          : {}),
        ...(externalMcp ? { externalMcp } : {}),
      };
    })
  );
}

export type OpenTarget = { path?: string; url?: string; cwd?: string };
export type OpenCommand =
  | { kind: "spawn"; command: string; args: string[]; cwd?: string }
  | { kind: "terminal"; command: string; args: string[]; cwd?: string }
  | { kind: "external"; url: string }
  | { kind: "system"; path: string };

/** Build how to open a file/folder/URL in a desktop app. */
export function buildDesktopOpenCommand(
  def: DesktopAppDefinition,
  installedPath: string,
  target: OpenTarget = {},
  platform: string = process.platform
): OpenCommand {
  if (target.url) return { kind: "external", url: target.url };
  const targetPath = target.path ? path.resolve(target.path) : undefined;

  if (def.launchInTerminal) {
    const cwd = target.cwd || targetPath;
    return {
      kind: "terminal",
      command: installedPath,
      args: def.launchArgs ? [...def.launchArgs] : [],
      ...(cwd ? { cwd } : {}),
    };
  }

  if (!installedPath) {
    if (def.launchUrl) return { kind: "external", url: def.launchUrl };
    if (targetPath && def.openWithSystemDefault) return { kind: "system", path: targetPath };
    if (def.builtin) return { kind: "external", url: def.downloadUrl };
  }

  if (def.id === "obsidian") {
    if (targetPath) {
      return { kind: "external", url: `obsidian://open?path=${encodeURIComponent(targetPath)}` };
    }
    return { kind: "spawn", command: installedPath, args: [] };
  }
  if (platform === "darwin") {
    return {
      kind: "spawn",
      command: "open",
      args: ["-a", installedPath, ...(targetPath ? [targetPath] : [])],
    };
  }
  return { kind: "spawn", command: installedPath, args: targetPath ? [targetPath] : [] };
}

export function findAppIdForFile(
  statuses: Pick<DesktopAppStatus, "id" | "installed" | "connected" | "extensions" | "opensFiles">[],
  filePath: string
): string | null {
  const ext = path.extname(filePath).toLowerCase();
  if (!ext) return null;
  const match = statuses.find(
    (status) => status.installed && status.connected && status.opensFiles && status.extensions.includes(ext)
  );
  return match?.id || null;
}

// ── Obsidian vault note helpers ───────────────────────────────────────────

const OBSIDIAN_SKIP_DIRS = new Set([".obsidian", ".trash", ".git", "node_modules", ".DS_Store"]);
const MAX_NOTE_CHARS = 120_000;

async function walkMarkdownFiles(root: string, limit = 4000): Promise<string[]> {
  const files: string[] = [];
  const stack = [root];
  while (stack.length && files.length < limit) {
    const dir = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= limit) break;
      if (entry.name.startsWith(".") && OBSIDIAN_SKIP_DIRS.has(entry.name)) continue;
      if (OBSIDIAN_SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) {
        files.push(full);
      }
    }
  }
  return files;
}

export function resolveVault(vaults: string[], requested?: string): string | null {
  if (!vaults.length) return null;
  const requestedTrim = (requested || "").trim();
  if (!requestedTrim) return vaults[0];
  const wanted = path.normalize(requestedTrim).toLowerCase();
  const exact = vaults.find((vault) => path.normalize(vault).toLowerCase() === wanted);
  if (exact) return exact;
  const byName = vaults.find((vault) => path.basename(vault).toLowerCase() === requestedTrim.toLowerCase());
  return byName || null;
}

export type ObsidianNoteInfo = {
  vault: string;
  path: string;
  relativePath: string;
  title: string;
  mtimeMs: number;
};

export async function listObsidianNotes(
  vaults: string[],
  options: { vault?: string; limit?: number } = {}
): Promise<ObsidianNoteInfo[]> {
  const limit = Math.min(Math.max(options.limit ?? 80, 1), 500);
  const selected = resolveVault(vaults, options.vault);
  const roots = selected ? [selected] : vaults;
  const out: ObsidianNoteInfo[] = [];
  for (const root of roots) {
    const files = await walkMarkdownFiles(root);
    for (const file of files) {
      if (out.length >= limit) break;
      const stat = await fs.stat(file).catch(() => null);
      out.push({
        vault: root,
        path: file,
        relativePath: path.relative(root, file).replace(/\\/g, "/"),
        title: path.basename(file).replace(/\.(md|markdown)$/i, ""),
        mtimeMs: stat?.mtimeMs || 0,
      });
    }
    if (out.length >= limit) break;
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

export type ObsidianSearchHit = ObsidianNoteInfo & { snippet: string; score: number };

function buildSnippet(text: string, query: string): string {
  const lower = text.toLowerCase();
  const index = lower.indexOf(query.toLowerCase());
  if (index === -1) return text.trim().split(/\r?\n/).find((line) => line.trim())?.trim().slice(0, 180) || "";
  const start = Math.max(0, index - 70);
  const end = Math.min(text.length, index + query.length + 130);
  const snippet = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${snippet}${end < text.length ? "…" : ""}`;
}

export async function searchObsidianNotes(
  vaults: string[],
  query: string,
  options: { vault?: string; limit?: number } = {}
): Promise<ObsidianSearchHit[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const selected = resolveVault(vaults, options.vault);
  const roots = selected ? [selected] : vaults;
  const hits: ObsidianSearchHit[] = [];
  for (const root of roots) {
    const files = await walkMarkdownFiles(root);
    for (const file of files) {
      const stat = await fs.stat(file).catch(() => null);
      const title = path.basename(file).replace(/\.(md|markdown)$/i, "");
      const relativePath = path.relative(root, file).replace(/\\/g, "/");
      let content = "";
      try {
        content = await fs.readFile(file, "utf8");
      } catch {
        continue;
      }
      const titleHit = title.toLowerCase().includes(q) || relativePath.toLowerCase().includes(q);
      const contentHit = content.toLowerCase().includes(q);
      if (!titleHit && !contentHit) continue;
      const occurrences = contentHit ? Math.min(6, content.toLowerCase().split(q).length - 1) : 0;
      hits.push({
        vault: root,
        path: file,
        relativePath,
        title,
        mtimeMs: stat?.mtimeMs || 0,
        snippet: contentHit ? buildSnippet(content, q) : "",
        score: (titleHit ? 4 : 0) + occurrences,
      });
    }
  }
  return hits.sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs).slice(0, limit);
}

function resolveNotePathInVault(vaultRoot: string, notePath: string): string | null {
  const root = path.resolve(vaultRoot);
  const candidate = path.isAbsolute(notePath) ? path.resolve(notePath) : path.resolve(root, notePath);
  if (!isPathInsideRoot(candidate, root)) return null;
  if (!path.extname(candidate)) return `${candidate}.md`;
  return candidate;
}

function vaultForPath(vaults: string[], notePath: string): string | null {
  const candidate = path.resolve(notePath);
  for (const vault of vaults) {
    const root = path.resolve(vault);
    if (isPathInsideRoot(candidate, root)) return vault;
  }
  return null;
}

export async function readObsidianNote(
  vaults: string[],
  notePath: string,
  options: { vault?: string } = {}
): Promise<{ vault: string; path: string; relativePath: string; content: string; truncated: boolean } | null> {
  const requested = notePath.trim();
  if (!requested) return null;
  let resolved: string | null = null;
  let vault: string | null = null;
  if (path.isAbsolute(requested)) {
    vault = vaultForPath(vaults, requested);
    if (!vault) return null;
    resolved = resolveNotePathInVault(vault, requested);
  } else {
    vault = resolveVault(vaults, options.vault);
    if (!vault) return null;
    resolved = resolveNotePathInVault(vault, requested);
  }
  if (!resolved || !vault) return null;
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) return null;
    const raw = await fs.readFile(resolved, "utf8");
    const truncated = raw.length > MAX_NOTE_CHARS;
    return {
      vault,
      path: resolved,
      relativePath: path.relative(vault, resolved).replace(/\\/g, "/"),
      content: truncated ? raw.slice(0, MAX_NOTE_CHARS) : raw,
      truncated,
    };
  } catch {
    return null;
  }
}

function sanitizeNoteTitle(title: string): string {
  return (title || "Untitled note")
    .replace(/[\\/:*?"<>|#^[\]]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90) || "Untitled note";
}

export async function writeObsidianNote(
  vaults: string[],
  input: { vault?: string; path?: string; title?: string; content: string; mode?: "overwrite" | "append" }
): Promise<{ vault: string; path: string; relativePath: string; action: "created" | "updated" | "appended" }> {
  const vault = resolveVault(vaults, input.vault);
  if (!vault) throw new Error("No Obsidian vault is available.");
  const rawTarget = (input.path || "").trim() || `${sanitizeNoteTitle(input.title || "Untitled note")}.md`;
  let target: string | null;
  if (path.isAbsolute(rawTarget)) {
    const owner = vaultForPath(vaults, rawTarget);
    if (!owner) throw new Error("Note path is outside the connected Obsidian vault.");
    target = resolveNotePathInVault(owner, rawTarget);
  } else {
    target = resolveNotePathInVault(vault, rawTarget);
  }
  if (!target) throw new Error("Note path must stay inside the Obsidian vault.");
  await fs.mkdir(path.dirname(target), { recursive: true });
  const exists = await fs.stat(target).then((stat) => stat.isFile()).catch(() => false);
  const mode = input.mode || "overwrite";
  if (mode === "append" && exists) {
    const existing = await fs.readFile(target, "utf8");
    await fs.writeFile(target, `${existing}${existing.endsWith("\n") ? "" : "\n"}${input.content}`, "utf8");
  } else {
    await fs.writeFile(target, input.content, "utf8");
  }
  return {
    vault,
    path: target,
    relativePath: path.relative(vault, target).replace(/\\/g, "/"),
    action: mode === "append" ? "appended" : exists ? "updated" : "created",
  };
}

/** Move a note to the vault's `.trash/` folder (reversible delete). */
export async function deleteObsidianNote(
  vaults: string[],
  notePath: string,
  options: { vault?: string } = {}
): Promise<{ vault: string; path: string; relativePath: string; trashedPath: string }> {
  const note = await readObsidianNote(vaults, notePath, options);
  if (!note) throw new Error(`Note not found in the selected vault: ${notePath}`);
  const trashDir = path.join(note.vault, ".trash");
  await fs.mkdir(trashDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const trashedPath = path.join(trashDir, `${path.basename(note.path, path.extname(note.path))}-${stamp}${path.extname(note.path) || ".md"}`);
  await fs.rename(note.path, trashedPath);
  return {
    vault: note.vault,
    path: note.path,
    relativePath: note.relativePath,
    trashedPath,
  };
}

/** Compact connected-app summary for the agent system prompt. */
export function buildConnectedAppsPrompt(
  statuses: DesktopAppStatus[],
  runtime?: {
    activeMcpServers?: string[];
    activeMcpToolsByServer?: Record<string, string[]>;
    mcpWarnings?: string[];
  }
): string {
  const connected = statuses.filter((status) => status.connected);
  if (!connected.length) return "";
  const lines: string[] = [];
  for (const app of connected) {
    const parts: string[] = [];
    const automation = describeAppAutomationLine(app.id, app.externalMcp);
    if (automation) parts.push(automation);
    if (app.opensFiles && app.extensions.length) parts.push(`handles ${app.extensions.join(", ")}`);
    if (app.vaults?.length) parts.push(`vaults: ${app.vaults.join("; ")}`);
    if (app.mcpServer) {
      const server = app.mcpServer;
      parts.push(`MCP tools: ${server.tools.map((toolName) => `mcp__${server.id}__${toolName}`).join(", ")}`);
      if (app.modes?.length) parts.push(`modes: ${app.modes.join(", ")}`);
    }
    if (app.externalMcp) {
      const extName = app.externalMcp.serverName;
      const liveTools =
        runtime?.activeMcpToolsByServer?.[extName] ||
        runtime?.activeMcpToolsByServer?.[extName.toLowerCase()];
      if (liveTools?.length) {
        const shown = liveTools.slice(0, 12).join(", ");
        const extra = liveTools.length > 12 ? ` (+${liveTools.length - 12} more)` : "";
        parts.push(`live MCP tools (${app.externalMcp.presetLabel}): ${shown}${extra}`);
      } else if (app.externalMcp.enabled && app.externalMcp.configured) {
        const warning = (runtime?.mcpWarnings || []).find((entry) =>
          entry.toLowerCase().startsWith(`${extName.toLowerCase()}:`) ||
          entry.toLowerCase().includes(app.externalMcp!.serverId.toLowerCase())
        );
        if (warning) {
          parts.push(
            `MCP server (${app.externalMcp.presetLabel}: ${app.externalMcp.target}) is unreachable (${warning}) — tell the user clearly and do NOT fall back to browser login (${app.externalMcp.setupHint})`
          );
        } else {
          parts.push(
            `MCP server (${app.externalMcp.presetLabel}: ${app.externalMcp.target}) has no live tools in this run — do NOT log into ${app.name} in the browser; ask the user to verify/test it in Marketplace → Apps → Configure MCP (${app.externalMcp.setupHint})`
          );
        }
      }
    }
    lines.push(`- ${app.name} (id: ${app.id})${parts.length ? ` — ${parts.join(" · ")}` : ""}`);
  }
  return [
    "## Connected Desktop Apps — YOUR tools (use them directly)",
    "The user connected these apps in Marketplace → Apps so YOU can use them to complete tasks. Never tell the user to click Open or operate an app manually — use the app's tools yourself:",
    "• Built-in apps are MCP servers: Design Studio (`mcp__design__*`) is our built-in Figma-style UI/vector design tool — use `mcp__design__create_document` then `mcp__design__add_frame` (passing nested `children` trees to build complete screens in 1 call each!) / `mcp__design__batch_nodes` / `mcp__design__export_svg` whenever the user asks to design UI screens, wireframes, mockups, or prototypes. Document apps: Presentations (`mcp__presentations__*`) for PowerPoint, Documents (`mcp__documents__*`) for Word, Spreadsheets (`mcp__spreadsheets__*`) for Excel, Notes (`mcp__notes__*`) for Obsidian, PDF (`mcp__pdf__*`) for PDFs. Call `<server>__open_document` yourself with a file path (create the file first with `create_deliverable` or file tools when needed), then use `get_view` / `update_text` / `append_text` / `update_cell` / `delete_slide` / `delete_row` / `delete_document` — the agent opens files itself, no manual sidebar step is required.",
    "• External MCP apps (Notion, GitHub, Slack, Discord, Postman, Docker, Zotero, Blender): call their real `mcp__<server>__*` tools directly — NEVER try to click around in the built-in Browser for MCP-backed apps. If an MCP server says it needs setup or is unreachable, tell the user clearly to configure or start it in Marketplace → Apps → Configure MCP.",
    "• CLI-automatable apps and coding-agent CLIs run headlessly with `automate_app`: `{app:'claude'|'codex'|'gemini'|'opencode'|'aider'|'copilot'|'pi', action:'prompt', prompt:'…'}` runs the CLI on a task and returns its output; LibreOffice `{action:'convert', path, format}`; Inkscape `{action:'export'|'actions', …}`; Blender/FreeCAD `{action:'script', script, args?}`; GIMP `{action:'batch', script}`; VS Code `{action:'open'|'diff', …}`.",
    "• Browser-only web apps (LinkedIn) open inside Nexus's built-in Browser with `automate_app({app, action:'browse'})` — then use `browser_inspect` / `browser_act` to work with the page.",
    "• `open_in_app` is only a hand-off for the user to view a file — do not use it instead of doing the task yourself.",
    ...lines,
  ].join("\n");
}
