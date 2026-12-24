// Agent-first desktop app automation (Marketplace → Apps).
//
// Connected desktop apps are meant to be used BY THE AGENT to do tasks — not
// opened by the user to work in manually. This pure module is the single
// source of truth for HOW the agent drives each connected app:
//   - mcp    : document apps driven through their MCP tools (mcp__<server>__*)
//   - cli    : CLI-automatable apps / coding-agent CLIs run headlessly
//   - script : apps driven by running a batch script (Blender, FreeCAD)
//   - web    : web apps opened inside Nexus's built-in Browser drawer
//   - viewer : no headless task API — only hand-off via open_in_app
//
// No Electron/store imports here so unit tests, the agent tool, and the
// connected-apps prompt builder can all share it.

export type AppAutomationKind = "mcp" | "cli" | "script" | "web" | "viewer";

export interface AppAutomationActionInfo {
  action: string;
  description: string;
}

export interface AppAutomationInfo {
  kind: AppAutomationKind;
  /** One-line description of how the AGENT uses this app. */
  summary: string;
  actions: AppAutomationActionInfo[];
  /** Example tool call shown to the model. */
  usage: string;
}

/** MCP document servers mounted for these apps (mirrors APP_MCP_PLUGINS). */
export const APP_MCP_SERVERS: Record<string, string> = {
  word: "documents",
  excel: "spreadsheets",
  powerpoint: "presentations",
  obsidian: "notes",
  pdf: "pdf",
};

/** CLI coding-agent CLIs: non-interactive one-shot invocation for a prompt. */
const CLI_AGENT_RECIPES: Record<string, { bin: string; argv: (prompt: string) => string[]; label: string }> = {
  claude: { bin: "claude", argv: (prompt) => ["-p", prompt], label: "Claude Code" },
  codex: { bin: "codex", argv: (prompt) => ["exec", prompt], label: "OpenAI Codex" },
  gemini: { bin: "gemini", argv: (prompt) => ["-p", prompt], label: "Gemini CLI" },
  opencode: { bin: "opencode", argv: (prompt) => ["run", prompt], label: "OpenCode" },
  aider: { bin: "aider", argv: (prompt) => ["--yes", "--no-auto-commits", "--message", prompt], label: "Aider" },
  copilot: { bin: "copilot", argv: (prompt) => ["-p", prompt], label: "GitHub Copilot CLI" },
  pi: { bin: "pi", argv: (prompt) => ["-p", prompt], label: "Pi Coding Agent" },
};

/** Web apps the agent can open inside the built-in Browser drawer. */
export const APP_WEB_URLS: Record<string, string> = {
  figma: "https://www.figma.com/files/",
  linkedin: "https://www.linkedin.com/feed/",
};

function quoteDisplayArg(arg: string): string {
  const value = String(arg ?? "");
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

export function formatCommandDisplay(command: string, args: string[]): string {
  return [command, ...args].map((part) => quoteDisplayArg(part)).join(" ");
}

/** Returns how the agent uses this connected app, or null when unknown. */
export function getAppAutomationInfo(appId: string): AppAutomationInfo | null {
  const id = String(appId || "").trim().toLowerCase();
  if (!id) return null;

  const mcpServer = APP_MCP_SERVERS[id];
  if (mcpServer) {
    return {
      kind: "mcp",
      summary: `MCP document tools \`mcp__${mcpServer}__*\` — the agent opens/reads/edits documents itself`,
      actions: [],
      usage: `mcp__${mcpServer}__open_document({ path }) then get_view/update/append/delete`,
    };
  }

  const cliAgent = CLI_AGENT_RECIPES[id];
  if (cliAgent) {
    return {
      kind: "cli",
      summary: "headless coding-agent CLI — run a task prompt and read its result",
      actions: [{ action: "prompt", description: "Run the ${label} CLI headlessly (non-interactive) on a task prompt in the workspace" }],
      usage: `automate_app({ app: "${id}", action: "prompt", prompt: "…" })`,
    };
  }

  if (id === "libreoffice") {
    return {
      kind: "cli",
      summary: "headless document conversion (soffice --headless)",
      actions: [{ action: "convert", description: "Convert a document to another format (pdf, docx, xlsx, pptx, odt, ods, odp, html, txt)" }],
      usage: `automate_app({ app: "libreoffice", action: "convert", path: "report.odt", format: "pdf" })`,
    };
  }
  if (id === "inkscape") {
    return {
      kind: "cli",
      summary: "headless SVG rendering/export and action scripts",
      actions: [
        { action: "export", description: "Export an SVG to png/pdf/svg/eps (optional output path, type)" },
        { action: "actions", description: "Run Inkscape --actions on an SVG (e.g. select-all:all;object-to-path), optionally exporting" },
      ],
      usage: `automate_app({ app: "inkscape", action: "export", path: "logo.svg", type: "png", output: "logo.png" })`,
    };
  }
  if (id === "blender") {
    return {
      kind: "script",
      summary: "background Blender scripting (blender --background --python)",
      actions: [{ action: "script", description: "Run a Python script in Blender headlessly (optional .blend path and script args)" }],
      usage: `automate_app({ app: "blender", action: "script", script: "scripts/render.py", args: [] })`,
    };
  }
  if (id === "freecad") {
    return {
      kind: "script",
      summary: "headless FreeCAD scripting (FreeCADCmd)",
      actions: [{ action: "script", description: "Run a Python script with FreeCADCmd (optional args)" }],
      usage: `automate_app({ app: "freecad", action: "script", script: "scripts/model.py" })`,
    };
  }
  if (id === "vscode") {
    return {
      kind: "cli",
      summary: "VS Code CLI (open files/diffs for the user; edits themselves use the normal file tools)",
      actions: [
        { action: "open", description: "Open a file or folder in VS Code" },
        { action: "diff", description: "Open a side-by-side diff of two files in VS Code" },
      ],
      usage: `automate_app({ app: "vscode", action: "open", path: "src/App.tsx" })`,
    };
  }

  const webUrl = APP_WEB_URLS[id];
  if (webUrl) {
    return {
      kind: "web",
      summary: `web app — open inside Nexus's built-in Browser drawer and drive it with browser tools`,
      actions: [{ action: "browse", description: "Open the app in the built-in Browser drawer (optional url) for browser_inspect/browser_act" }],
      usage: `automate_app({ app: "${id}", action: "browse" })`,
    };
  }

  return {
    kind: "viewer",
    summary: "no headless task API — the agent can hand files to it with open_in_app, but cannot drive it",
    actions: [],
    usage: `open_in_app({ app: "${id}", path })`,
  };
}

/** One-line, prompt-friendly description of how the agent uses an app. */
export function describeAppAutomationLine(appId: string): string {
  const info = getAppAutomationInfo(appId);
  if (!info) return "";
  if (info.kind === "mcp") {
    const server = APP_MCP_SERVERS[String(appId).toLowerCase()];
    return `agent uses it directly via MCP tools (mcp__${server}__*): open/read/edit documents itself with mcp__${server}__open_document — no manual sidebar step needed`;
  }
  if (info.kind === "viewer") return "agent can open files in it via open_in_app (no headless task API)";
  if (info.kind === "web") return `agent opens it inside the built-in Browser via ${info.usage} then drives it with browser_inspect/browser_act`;
  return `agent uses it itself via ${info.usage}`;
}

export function getAppAutomationKind(appId: string): AppAutomationKind {
  return getAppAutomationInfo(appId)?.kind || "viewer";
}

export function defaultWebAppUrl(appId: string): string {
  return APP_WEB_URLS[String(appId || "").toLowerCase()] || "";
}

export interface AppAutomationBuildInput {
  appId: string;
  action: string;
  projectRoot: string;
  platform?: NodeJS.Platform;
  installedPath?: string;
  prompt?: string;
  path?: string;
  format?: string;
  output?: string;
  type?: string;
  script?: string;
  args?: string[];
  actions?: string;
  left?: string;
  right?: string;
}

export type AppAutomationBuildResult =
  | { ok: true; command: string; args: string[]; cwd: string; display: string }
  | { ok: false; error: string };

function resolveInWorkspace(projectRoot: string, value: string): string {
  const target = String(value || "").trim();
  if (!target) return "";
  return /^([A-Za-z]:[\\/]|[\\/])/.test(target) ? target : `${String(projectRoot || "").replace(/[\\/]+$/, "")}/${target.replace(/\\/g, "/")}`;
}

function availableActions(appId: string): string {
  const info = getAppAutomationInfo(appId);
  const actions = info?.actions?.map((entry) => entry.action) || [];
  return actions.length ? actions.join(", ") : "(none)";
}

function resolveExecutable(appId: string, installedPath: string | undefined, platform: NodeJS.Platform): string {
  const installed = String(installedPath || "").trim();
  if (appId === "vscode") {
    if (installed && platform === "darwin" && /\.app$/i.test(installed)) return `${installed}/Contents/Resources/app/bin/code`;
    return installed || "code";
  }
  if (appId === "libreoffice") return installed || (platform === "win32" ? "soffice.exe" : "soffice");
  if (appId === "inkscape") return installed || (platform === "win32" ? "inkscape.exe" : "inkscape");
  if (appId === "blender") return installed || (platform === "win32" ? "blender.exe" : "blender");
  if (appId === "freecad") {
    if (platform === "win32") {
      if (installed && /FreeCAD\.exe$/i.test(installed)) return installed.replace(/FreeCAD\.exe$/i, "FreeCADCmd.exe");
      return installed || "FreeCADCmd.exe";
    }
    if (platform === "darwin") {
      if (installed && /\.app$/i.test(installed)) return `${installed}/Contents/MacOS/FreeCADCmd`;
      return installed || "freecadcmd";
    }
    return installed || "freecadcmd";
  }
  const cliAgent = CLI_AGENT_RECIPES[appId];
  if (cliAgent) return installed || cliAgent.bin;
  return installed || appId;
}

/**
 * Builds the argv (never a shell string) for running a connected app headlessly
 * on a task. Callers spawn `command` with `args` directly and gate it through
 * the approval service — no shell interpolation of model-supplied text.
 */
export function buildAppAutomationCommand(input: AppAutomationBuildInput): AppAutomationBuildResult {
  const appId = String(input.appId || "").trim().toLowerCase();
  const action = String(input.action || "").trim().toLowerCase();
  const platform = input.platform || process.platform;
  const projectRoot = String(input.projectRoot || "").trim();

  const cliAgent = CLI_AGENT_RECIPES[appId];
  if (cliAgent) {
    if (action !== "prompt") {
      return { ok: false, error: `Unsupported action "${input.action}" for ${cliAgent.label}. Available actions: prompt.` };
    }
    const prompt = String(input.prompt || "").trim();
    if (!prompt) return { ok: false, error: `Action "prompt" needs a non-empty prompt describing the task for ${cliAgent.label}.` };
    if (prompt.length > 20_000) return { ok: false, error: "The prompt is too long (max 20000 characters)." };
    const command = resolveExecutable(appId, input.installedPath, platform);
    const args = cliAgent.argv(prompt);
    return { ok: true, command, args, cwd: projectRoot, display: formatCommandDisplay(command, args) };
  }

  if (appId === "libreoffice") {
    if (action !== "convert") {
      return { ok: false, error: `Unsupported action "${input.action}" for LibreOffice. Available actions: ${availableActions(appId)}.` };
    }
    const inputPath = resolveInWorkspace(projectRoot, input.path || "");
    if (!inputPath) return { ok: false, error: 'Action "convert" needs a path to the document to convert.' };
    const format = String(input.format || "").trim().toLowerCase();
    if (!/^[a-z0-9]{2,12}$/.test(format)) return { ok: false, error: 'Action "convert" needs a valid target format (e.g. pdf, docx, xlsx, pptx, odt, html, txt).' };
    const outDir = input.output ? resolveInWorkspace(projectRoot, input.output) : inputPath.replace(/[\\/][^\\/]+$/, "");
    const command = resolveExecutable(appId, input.installedPath, platform);
    const args = ["--headless", "--convert-to", format, "--outdir", outDir || projectRoot, inputPath];
    return { ok: true, command, args, cwd: projectRoot, display: formatCommandDisplay(command, args) };
  }

  if (appId === "inkscape") {
    const inputPath = resolveInWorkspace(projectRoot, input.path || "");
    if (!inputPath) return { ok: false, error: `Action "${input.action}" needs a path to the SVG file.` };
    const command = resolveExecutable(appId, input.installedPath, platform);
    const outputPath = input.output ? resolveInWorkspace(projectRoot, input.output) : "";
    if (action === "export") {
      const type = String(input.type || "png").trim().toLowerCase();
      if (!/^[a-z0-9]{2,8}$/.test(type)) return { ok: false, error: "Export type must be a short format name (png, pdf, svg, eps, …)." };
      const args = [inputPath, `--export-type=${type}`, ...(outputPath ? [`--export-filename=${outputPath}`] : [])];
      return { ok: true, command, args, cwd: projectRoot, display: formatCommandDisplay(command, args) };
    }
    if (action === "actions") {
      const actions = String(input.actions || "").trim();
      if (!actions) return { ok: false, error: 'Action "actions" needs an Inkscape --actions string (e.g. "select-all:all;object-to-path").' };
      const type = input.type ? `--export-type=${String(input.type).trim().toLowerCase()}` : "";
      const args = [inputPath, `--actions=${actions}`, ...(type ? [type] : []), ...(outputPath ? [`--export-filename=${outputPath}`] : [])];
      return { ok: true, command, args, cwd: projectRoot, display: formatCommandDisplay(command, args) };
    }
    return { ok: false, error: `Unsupported action "${input.action}" for Inkscape. Available actions: ${availableActions(appId)}.` };
  }

  if (appId === "blender" || appId === "freecad") {
    if (action !== "script") {
      return { ok: false, error: `Unsupported action "${input.action}" for ${appId}. Available actions: script.` };
    }
    const scriptPath = resolveInWorkspace(projectRoot, input.script || input.path || "");
    if (!scriptPath) return { ok: false, error: 'Action "script" needs a script path (Python).' };
    const extra = Array.isArray(input.args) ? input.args.map((entry) => String(entry)) : [];
    const command = resolveExecutable(appId, input.installedPath, platform);
    let args: string[];
    if (appId === "blender") {
      const blendPath = input.script && input.path ? resolveInWorkspace(projectRoot, input.path) : "";
      args = ["--background", ...(blendPath ? [blendPath] : []), "--python", scriptPath, ...(extra.length ? ["--", ...extra] : [])];
    } else {
      args = [scriptPath, ...extra];
    }
    return { ok: true, command, args, cwd: projectRoot, display: formatCommandDisplay(command, args) };
  }

  if (appId === "vscode") {
    const command = resolveExecutable(appId, input.installedPath, platform);
    if (action === "open") {
      const targetPath = resolveInWorkspace(projectRoot, input.path || "");
      if (!targetPath) return { ok: false, error: 'Action "open" needs a path (file or folder).' };
      const args = [targetPath];
      return { ok: true, command, args, cwd: projectRoot, display: formatCommandDisplay(command, args) };
    }
    if (action === "diff") {
      const left = resolveInWorkspace(projectRoot, input.left || "");
      const right = resolveInWorkspace(projectRoot, input.right || "");
      if (!left || !right) return { ok: false, error: 'Action "diff" needs left and right file paths.' };
      const args = ["--diff", left, right];
      return { ok: true, command, args, cwd: projectRoot, display: formatCommandDisplay(command, args) };
    }
    return { ok: false, error: `Unsupported action "${input.action}" for VS Code. Available actions: ${availableActions(appId)}.` };
  }

  const info = getAppAutomationInfo(appId);
  if (!info) return { ok: false, error: `No automation recipe for app "${input.appId}".` };
  if (info.kind === "web") return { ok: false, error: `${input.appId} is a web app — open it in the built-in Browser with action "browse" instead.` };
  return { ok: false, error: `${input.appId} does not support headless automation (${info.summary}).` };
}
