// Agent tools for connected desktop applications (Marketplace → Apps).
//
// The user connects desktop apps (Word, Excel, PowerPoint, Obsidian, VS Code,
// Claude Code, Figma, LibreOffice, Blender, …) in Marketplace → Apps so the
// AGENT can use them to do tasks. This module exposes:
//   - list_desktop_apps : see which apps are connected and how the agent uses each
//   - automate_app      : use a connected app headlessly for a task (CLI agent
//                         prompts, LibreOffice convert, Inkscape export/actions,
//                         Blender/FreeCAD scripts, VS Code open/diff, web apps
//                         in the built-in Browser)
//   - open_in_app       : hand a file/folder to a connected app (or launch it)
// Document app plugins additionally expose their MCP-style tool servers
// (mcp__presentations__*, mcp__documents__*, mcp__spreadsheets__*, mcp__notes__*)
// from app-plugins-mcp.ts.

import { spawn } from "node:child_process";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { z } from "zod";
import { tool, type AgentTool } from "./agentcore/tools.js";
import { getAppPluginModes, getConnectedApps, listMcpServers } from "./store.js";
import { getAppExternalMcpSpec } from "./app-mcp-presets.js";
import {
  appAllowsMode,
  buildDesktopOpenCommand,
  DESKTOP_APPS,
  detectObsidianVaults,
  findAppIdForFile,
  getDesktopAppDefinition,
  isDesktopAppAlwaysAvailable,
  listDesktopAppsStatus,
  resolveDesktopAppId,
  type DesktopAppStatus,
} from "./desktop-apps-service.js";
import { requestCommandApproval, type ApprovalDecision } from "./approval-service.js";
import { agentBrowserService } from "./browser-service.js";
import { scrubSecretEnv } from "./child-env.js";
import { capModelOutput } from "./command-service.js";
import { spawnCollect, type SpawnImpl } from "./execution-backends.js";
import {
  APP_MCP_SERVERS,
  buildAppAutomationCommand,
  defaultWebAppUrl,
  describeAppAutomationLine,
  getAppAutomationInfo,
} from "./desktop-app-automation.js";

// Lazy Electron access: this module is imported transitively by unit-tested
// modules under plain Node, where a top-level `import { shell } from "electron"`
// fails (the electron package resolves to its binary path string there).
const electronRequire = createRequire(import.meta.url);
function openExternalUrl(url: string): Promise<void> {
  try {
    const electron = electronRequire("electron") as { shell?: { openExternal: (target: string) => Promise<void> } };
    if (electron?.shell?.openExternal) return electron.shell.openExternal(url);
  } catch { /* fall through to the error below */ }
  return Promise.reject(new Error("Opening external applications is only available in the desktop app."));
}

function openSystemPath(targetPath: string): Promise<void> {
  try {
    const electron = electronRequire("electron") as { shell?: { openPath: (target: string) => Promise<string> } };
    if (electron?.shell?.openPath) {
      return electron.shell.openPath(targetPath).then((error) => {
        if (error) throw new Error(error);
      });
    }
  } catch { /* fall through to the error below */ }
  return Promise.reject(new Error("Opening files with the system handler is only available in the desktop app."));
}

const WIN_CMD_METACHARS = /[\r\n&|<>^%!]/;

/**
 * Resolve Windows npm `.cmd`/`.bat` shims directly to `node <script.js>` so
 * untrusted/multi-line arguments (prompts, paths) spawn with `shell: false`
 * instead of passing through `cmd.exe` command parsing.
 */
export function resolveWindowsCmdShim(
  commandPath: string,
  opts?: {
    platform?: NodeJS.Platform;
    readFileSyncImpl?: (p: string) => string;
    existsSyncImpl?: (p: string) => boolean;
  }
): { command: string; prefixArgs: string[]; isCmdShim: boolean } {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(commandPath)) {
    return { command: commandPath, prefixArgs: [], isCmdShim: false };
  }
  const readFn = opts?.readFileSyncImpl ?? ((p: string) => readFileSync(p, "utf8"));
  const existsFn = opts?.existsSyncImpl ?? existsSync;
  try {
    const content = readFn(commandPath);
    const dir = path.win32.dirname(commandPath);
    const dp0Match = content.match(/["']?%(?:~)?dp0%[\\/]([^"'\r\n]+?\.(?:m?c?js))["']?/i);
    const nmMatch = dp0Match || content.match(/["']?(node_modules[\\/][^"'\r\n]+?\.(?:m?c?js))["']?/i);
    if (nmMatch?.[1]) {
      const rel = nmMatch[1].replace(/\//g, "\\");
      const candidate = path.win32.resolve(dir, rel);
      if (existsFn(candidate)) {
        return { command: "node", prefixArgs: [candidate], isCmdShim: false };
      }
    }
  } catch { /* fall back to cmd shim check below */ }
  return { command: commandPath, prefixArgs: [], isCmdShim: true };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function spawnDetached(command: string, args: string[], cwd?: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
      const child = spawn(command, args, {
        detached: true,
        stdio: "ignore",
        ...(cwd ? { cwd } : {}),
        ...(useShell ? { shell: true } : {}),
      });
      child.once("error", (error) => resolve(error.message || String(error)));
      child.once("spawn", () => {
        child.unref();
        resolve(null);
      });
    } catch (error: any) {
      resolve(error?.message || String(error));
    }
  });
}

async function spawnInTerminal(command: string, args: string[], cwd?: string): Promise<string | null> {
  const workDir = cwd || process.cwd();
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || "cmd.exe";
    return spawnDetached(comspec, ["/d", "/c", "start", "", "/D", workDir, "cmd.exe", "/k", command, ...args]);
  }
  const cmdline = `cd ${shellQuote(workDir)} && ${[command, ...args].map(shellQuote).join(" ")}`;
  if (process.platform === "darwin") {
    return spawnDetached("osascript", [
      "-e",
      `tell application "Terminal" to do script ${JSON.stringify(cmdline)}`,
      "-e",
      'tell application "Terminal" to activate',
    ]);
  }
  const terminal = process.env.TERMINAL || "x-terminal-emulator";
  return spawnDetached(terminal, ["-e", "bash", "-lc", `${cmdline}; exec bash`]);
}

async function getStatuses(): Promise<DesktopAppStatus[]> {
  const connected = await getConnectedApps();
  const appPluginModes = await getAppPluginModes().catch(() => ({} as Record<string, string[]>));
  const mcpServers = await listMcpServers().catch(() => []);
  return listDesktopAppsStatus({ connected, appPluginModes, mcpServers });
}

function appUsableInMode(app: DesktopAppStatus, mode?: string): boolean {
  if (!mode || !app.mcpServer) return true;
  return appAllowsMode(app.modes, mode);
}

function describeAppLine(app: DesktopAppStatus): string {
  const bits: string[] = [];
  if (app.extensions.length) bits.push(`opens ${app.extensions.join(", ")}`);
  if (app.vaults?.length) bits.push(`vaults: ${app.vaults.map((vault) => path.basename(vault)).join(", ")}`);
  if (app.mcpServer) bits.push(`MCP server ${app.mcpServer.id}`);
  if (app.externalMcp) {
    bits.push(
      `MCP server ${app.externalMcp.serverName} (${app.externalMcp.enabled && app.externalMcp.configured ? "ready" : "setup needed"})`
    );
  }
  if (app.modes?.length) bits.push(`modes: ${app.modes.join("/")}`);
  return `${app.name} (id: ${app.id})${bits.length ? ` — ${bits.join(" · ")}` : ""}`;
}

export function createDesktopAppsTools(options: {
  projectRoot: string;
  readOnly?: boolean;
  mode?: string;
  beforeEdit?: (info: { tool: string; files: string[] }) => Promise<string | null>;
  /** Current run/session id (approval correlation + browser scope). */
  runId?: string;
  /** Full-access runs skip the per-automation approval prompt. */
  fullAccess?: boolean;
  // Test seams (defaults: real detection / approval / spawn / browser).
  resolveStatuses?: () => Promise<DesktopAppStatus[]>;
  requestApproval?: (input: { runId?: string; approvalKey: string; command: string; cwd: string; reason: string }) => Promise<ApprovalDecision>;
  spawnImpl?: SpawnImpl;
  visitUrl?: (url: string, meta: { sessionId?: string; scope?: "home" | "code"; openInBrowser?: boolean }) => Promise<string>;
}): AgentTool[] {
  const statusesProvider = options.resolveStatuses ?? getStatuses;
  const listTool = tool(
    async () => {
      let statuses: DesktopAppStatus[];
      try {
        statuses = await statusesProvider();
      } catch (error: any) {
        return `Could not check desktop apps: ${error?.message || String(error)}`;
      }
      const connected = statuses.filter((app) => app.connected && appUsableInMode(app, options.mode));
      const otherMode = statuses.filter((app) => app.connected && !appUsableInMode(app, options.mode));
      const installed = statuses.filter((app) => app.installed && !app.connected);
      const missing = statuses.filter((app) => !app.installed);
      const lines: string[] = [];
      if (connected.length) {
        lines.push(`Connected desktop apps (usable by YOU in ${options.mode || "this"} mode):`);
        lines.push(
          ...connected.map((app) => {
            const automation = describeAppAutomationLine(app.id, app.externalMcp);
            return `- ${describeAppLine(app)}${automation ? ` — ${automation}` : ""}`;
          })
        );
      } else {
        lines.push("No desktop apps are connected for this mode yet. Ask the user to open Marketplace → Apps and connect one (or enable this mode for the plugin).");
      }
      if (otherMode.length) {
        lines.push("", `Connected in other modes only: ${otherMode.map((app) => `${app.name} (${(app.modes || []).join("/")})`).join(", ")}`);
      }
      if (installed.length) {
        lines.push("", `Installed but not connected: ${installed.map((app) => app.name).join(", ")}`);
      }
      if (missing.length) {
        lines.push(`Not installed: ${missing.map((app) => app.name).join(", ")}`);
      }
      lines.push(
        "",
        "Connected apps are YOUR tools — use them directly to complete tasks instead of asking the user to open or work in an app.",
        "• CLI-automatable apps (Claude Code, Codex, Gemini, OpenCode, Aider, Copilot, Pi, LibreOffice, Inkscape, Blender, FreeCAD, GIMP, VS Code) → `automate_app` runs them headlessly for the task and returns the result.",
        "• Built-in app plugins (Design Studio, Presentations, Documents, Spreadsheets, Notes, PDF) → their MCP tools (`mcp__design__*`, `mcp__presentations__*`, `mcp__documents__*`, `mcp__spreadsheets__*`, `mcp__notes__*`, `mcp__pdf__*`): call `<server>__create_document` or `<server>__open_document` yourself to open or create a file in the session workspace, then read/edit/export/delete it.",
        "• External MCP apps (Notion, GitHub, Slack, Discord, Postman, Docker, Zotero, Blender) → call their real `mcp__<server>__*` tools directly (do NOT drive MCP-backed apps via the built-in Browser).",
        "• Browser-only web apps (LinkedIn) → `automate_app({ app: \"linkedin\", action: \"browse\" })` opens them inside Nexus's built-in Browser drawer for browser_inspect/browser_act.",
        "• `open_in_app` only hands a file/folder to a connected app for the user to view — not for doing the task yourself."
      );
      return lines.join("\n");
    },
    {
      name: "list_desktop_apps",
      description: "List connected desktop apps (Design Studio, Word, Excel, PowerPoint, Obsidian, PDF, VS Code, LibreOffice, Blender, Claude Code, …) and how the agent can use each one.",
      schema: z.object({}),
    }
  );

  const openTool = tool(
    async ({ app, path: rawPath, url }: { app?: string; path?: string; url?: string }) => {
      if (options.readOnly) {
        return "Plan mode is read-only — opening desktop apps is disabled until execution.";
      }
      let statuses: DesktopAppStatus[];
      try {
        statuses = await statusesProvider();
      } catch (error: any) {
        return `Could not check desktop apps: ${error?.message || String(error)}`;
      }
      const connected = statuses.filter((status) => status.connected && appUsableInMode(status, options.mode));

      if (url) {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          return `Invalid URL: ${url}`;
        }
        if (!/^https?:$/i.test(parsed.protocol)) return "Only http(s) URLs can be opened.";
        await openExternalUrl(parsed.toString());
        return `Opened ${parsed.toString()} in the default browser.`;
      }

      if (!connected.length) {
        return "No desktop apps are connected. Ask the user to connect one in Marketplace → Apps (for example Microsoft PowerPoint or Obsidian).";
      }

      let appId: string | null = null;
      let resolvedTarget: string | undefined;
      let targetIsDirectory = false;
      if (rawPath) {
        resolvedTarget = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(options.projectRoot, rawPath);
        const stat = await fs.stat(resolvedTarget).catch(() => null);
        if (!stat) return `Path not found: ${rawPath}`;
        targetIsDirectory = stat.isDirectory();
      }

      if (app) {
        appId = resolveDesktopAppId(app);
        if (!appId) {
          return `Unknown desktop app "${app}". Supported apps: ${DESKTOP_APPS.map((entry) => entry.id).join(", ")}.`;
        }
        const status = statuses.find((entry) => entry.id === appId)!;
        if (!status.installed) {
          return `${status.name} is not installed on this computer. Ask the user to install it from Marketplace → Apps.`;
        }
        if (status.connected && !appUsableInMode(status, options.mode)) {
          return `${status.name} is enabled for ${(status.modes || []).join(", ")} mode(s) only — not ${options.mode || "this"} mode. Ask the user to change its modes in Marketplace → Apps or switch modes.`;
        }
        if (!status.connected) {
          return `${status.name} is installed but not connected. Ask the user to connect it in Marketplace → Apps.`;
        }
      } else if (resolvedTarget) {
        appId = findAppIdForFile(statuses.filter((status) => appUsableInMode(status, options.mode)), resolvedTarget);
        if (!appId) {
          return `No connected desktop app handles ${path.extname(resolvedTarget) || "that file"}. Connected apps: ${connected.map(describeAppLine).join("; ")}.`;
        }
      } else {
        return `Specify an app id (${connected.map((status) => status.id).join(", ")}) and a path to open, or just an app id to launch it.`;
      }

      const def = getDesktopAppDefinition(appId)!;
      const status = statuses.find((entry) => entry.id === appId)!;
      if (resolvedTarget && !status.opensFiles) {
        return `${status.name} cannot open local files — call open_in_app({ app: "${status.id}" }) without a path to launch it.`;
      }
      if (resolvedTarget && status.id === "obsidian") {
        const vaults = status.vaults?.length ? status.vaults : await detectObsidianVaults();
        const insideVault = vaults.some((vault) => {
          const root = path.resolve(vault);
          return resolvedTarget === root || resolvedTarget!.startsWith(root + path.sep);
        });
        if (vaults.length && !insideVault) {
          return `That file is not inside an Obsidian vault (vaults: ${vaults.join(", ")}). Move it into a vault or open it with another app.`;
        }
      }
      if (!status.installedPath && !isDesktopAppAlwaysAvailable(def)) {
        return `${status.name} installation path could not be resolved. Ask the user to reconnect it in Marketplace → Apps.`;
      }

      let terminalCwd: string | undefined;
      if (def.launchInTerminal) {
        if (resolvedTarget) {
          terminalCwd = targetIsDirectory ? resolvedTarget : path.dirname(resolvedTarget);
        } else {
          terminalCwd = options.projectRoot;
        }
      }
      const command = buildDesktopOpenCommand(
        def,
        status.installedPath || "",
        def.launchInTerminal ? { cwd: terminalCwd } : { path: resolvedTarget },
        process.platform
      );
      if (command.kind === "external") {
        await openExternalUrl(command.url);
      } else if (command.kind === "system") {
        try {
          await openSystemPath(command.path);
        } catch (error: any) {
          return `Could not open ${command.path}: ${error?.message || String(error)}`;
        }
      } else if (command.kind === "terminal") {
        const spawnError = await spawnInTerminal(command.command, command.args, command.cwd);
        if (spawnError) return `Could not launch ${status.name}: ${spawnError}`;
      } else {
        const spawnError = await spawnDetached(command.command, command.args, command.cwd);
        if (spawnError) return `Could not launch ${status.name}: ${spawnError}`;
      }
      if (def.launchInTerminal) {
        return `Launched ${status.name}${terminalCwd ? ` in a terminal at ${terminalCwd}` : ""}.`;
      }
      return resolvedTarget
        ? `Opened ${resolvedTarget} in ${status.name}.`
        : `Launched ${status.name}.`;
    },
    {
      name: "open_in_app",
      description:
        "Hand a file or folder to a connected desktop app for the USER to view/use (does not do the task for you — use automate_app or the MCP tools to do work yourself). Pass app id/name and path; app can be inferred from the file extension. Pass url to open a link in the default browser.",
      schema: z.object({
        app: z.string().optional().describe("App id or name: word, excel, powerpoint, obsidian, pdf, linkedin, freecad, blender, claude, codex, pi, dsh, gemini, opencode, aider, copilot, vscode, zotero, libreoffice"),
        path: z.string().optional().describe("File or folder path to open (relative to the workspace or absolute)"),
        url: z.string().optional().describe("http(s) URL to open in the default browser"),
      }),
    }
  );

  const automateTool = tool(
    async (input: {
      app: string;
      action: string;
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
      url?: string;
    }) => {
      if (options.readOnly) {
        return "Plan mode is read-only — app automation is disabled until execution.";
      }
      let statuses: DesktopAppStatus[];
      try {
        statuses = await statusesProvider();
      } catch (error: any) {
        return `Could not check desktop apps: ${error?.message || String(error)}`;
      }
      const appId = resolveDesktopAppId(input.app);
      if (!appId) {
        return `Unknown desktop app "${input.app}". Supported apps: ${DESKTOP_APPS.map((entry) => entry.id).join(", ")}.`;
      }
      const status = statuses.find((entry) => entry.id === appId);
      if (!status) return `Unknown desktop app "${input.app}".`;
      if (!status.installed) {
        return `${status.name} is not installed on this computer. Ask the user to install it from Marketplace → Apps.`;
      }
      if (!status.connected) {
        return `${status.name} is installed but not connected. Ask the user to connect it in Marketplace → Apps.`;
      }
      if (!appUsableInMode(status, options.mode)) {
        return `${status.name} is enabled for ${(status.modes || []).join(", ")} mode(s) only — not ${options.mode || "this"} mode. Ask the user to change its modes in Marketplace → Apps or switch modes.`;
      }
      const info = getAppAutomationInfo(appId);
      if (!info) return `${status.name} does not support agent automation.`;

      if (info.kind === "mcp") {
        const serverId = APP_MCP_SERVERS[appId];
        return `${status.name} is driven by its MCP tools (${describeAppAutomationLine(appId)}). Call mcp__${serverId}__open_document with a path yourself, then get_view/update/append/delete.`;
      }
      if (info.kind === "external-mcp") {
        const spec = getAppExternalMcpSpec(appId);
        if (status.externalMcp?.enabled && status.externalMcp?.configured) {
          return `${status.name} uses its MCP server (mcp__${status.externalMcp.serverName}__*) rather than browser or CLI automation. Call the mcp__${status.externalMcp.serverName}__* tools directly. If those tools are not loaded in this turn, tell the user to check the server (${status.externalMcp.setupHint}) or test it in Marketplace → Apps → ${status.name} → Configure MCP.`;
        }
        return `${status.name} uses an MCP server that is not configured yet. Ask the user to open Marketplace → Apps → ${status.name} → Configure MCP and follow: ${status.externalMcp?.setupHint || spec?.presets[0]?.setupHint || "add credentials and save."}`;
      }
      if (info.kind === "viewer") {
        return `${status.name} has no headless task API — the agent can only hand it a file with open_in_app.`;
      }
      if (info.kind === "web") {
        const action = String(input.action || "").trim().toLowerCase();
        if (action !== "browse" && action !== "open") {
          return `Unsupported action "${input.action}" for ${status.name}. Available actions: browse.`;
        }
        const rawUrl = String(input.url || "").trim() || defaultWebAppUrl(appId);
        if (!rawUrl) return `No URL is configured for ${status.name}. Pass url to open a specific page.`;
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          return `Invalid URL: ${rawUrl}`;
        }
        if (!/^https?:$/i.test(parsed.protocol)) return "Only http(s) URLs can be opened.";
        const scope = options.mode === "home" ? "home" : "code";
        const visit =
          options.visitUrl ??
          ((url: string, meta: { sessionId?: string; scope?: "home" | "code"; openInBrowser?: boolean }) =>
            agentBrowserService.visit(url, meta));
        try {
          await visit(parsed.toString(), { sessionId: options.runId, scope, openInBrowser: true });
        } catch (error: any) {
          return `Could not open ${status.name} in the built-in Browser: ${error?.message || String(error)}`;
        }
        return `Opened ${status.name} inside Nexus's built-in Browser drawer (${parsed.toString()}, ${scope} scope). Work in it with browser_inspect / browser_act — the user can watch in the Browser tab.`;
      }

      const built = buildAppAutomationCommand({
        appId,
        action: input.action,
        projectRoot: options.projectRoot,
        platform: process.platform,
        installedPath: status.installedPath,
        prompt: input.prompt,
        path: input.path,
        format: input.format,
        output: input.output,
        type: input.type,
        script: input.script,
        args: input.args,
        actions: input.actions,
        left: input.left,
        right: input.right,
      });
      if (!built.ok) return built.error;

      if (!options.fullAccess) {
        const ask =
          options.requestApproval ??
          ((req: { runId?: string; approvalKey: string; command: string; cwd: string; reason: string }) =>
            requestCommandApproval(req));
        let decision: ApprovalDecision = "deny";
        try {
          decision = await ask({
            runId: options.runId,
            approvalKey: `automate-app:${appId}:${input.action}`,
            command: built.display,
            cwd: built.cwd,
            reason: `The agent wants to use the connected app "${status.name}" (${input.action}) to complete a task.`,
          });
        } catch {
          decision = "deny";
        }
        if (decision === "deny") {
          return `Denied: the user did not approve running ${status.name} (${input.action}). Do not retry the same call; explain what you wanted to do instead.`;
        }
      }

      const resolvedCmd = resolveWindowsCmdShim(built.command);
      if (resolvedCmd.isCmdShim && built.args.some((arg) => WIN_CMD_METACHARS.test(arg))) {
        return `Refused to run ${status.name} via Windows .cmd wrapper because arguments contain shell metacharacters that cannot be passed safely without a resolved Node entrypoint.`;
      }
      const spawnImpl = options.spawnImpl ?? spawnCollect;
      const res = await spawnImpl(resolvedCmd.command, [...resolvedCmd.prefixArgs, ...built.args], {
        cwd: built.cwd || options.projectRoot,
        env: scrubSecretEnv(),
        timeoutMs: 300_000,
        maxBuffer: 8_000_000,
        shell: resolvedCmd.isCmdShim,
      });
      const combined = [res.stdout, res.stderr].filter(Boolean).join("\n");
      if (res.exitCode === 127 && /ENOENT|not found|failed to start/i.test(combined)) {
        return `Could not start ${status.name}: ${combined.trim() || "executable not found"}`;
      }
      const output = capModelOutput(combined).output;
      if (res.exitCode === 0) {
        return `${status.name} · ${input.action} completed.\n${output || "(no output)"}`;
      }
      return `${status.name} · ${input.action} failed (exit ${res.exitCode}).\n${output || "(no output)"}`;
    },
    {
      name: "automate_app",
      description:
        "Use a connected desktop app YOURSELF to complete a task — no manual clicking. Actions by app: CLI coding agents (claude, codex, gemini, opencode, aider, copilot, pi) → action 'prompt' with prompt; LibreOffice → action 'convert' (path, format, optional output dir); Inkscape → action 'export' (path, type, optional output) or 'actions' (path, actions); Blender/FreeCAD → action 'script' (script, optional path/args); GIMP → action 'batch' (script); VS Code → 'open' (path) or 'diff' (left, right); browser-only web apps (linkedin) → 'browse' (optional url). MCP-backed apps (design, notion, github-desktop, slack, discord, postman, docker, zotero) use their mcp__<server>__* tools directly. Requires user approval unless Full Access; plan mode is read-only.",
      schema: z.object({
        app: z.string().describe("Connected app id or name (e.g. claude, codex, libreoffice, inkscape, blender, freecad, gimp, vscode, linkedin)"),
        action: z.string().describe("Automation action: prompt, convert, export, actions, script, batch, open, diff, browse"),
        prompt: z.string().optional().describe("Task prompt for CLI coding agents (claude/codex/gemini/opencode/aider/copilot/pi)"),
        path: z.string().optional().describe("Input file path (workspace-relative or absolute)"),
        format: z.string().optional().describe("Target format for LibreOffice convert (pdf, docx, xlsx, pptx, odt, html, txt, …)"),
        output: z.string().optional().describe("Output file path (Inkscape) or output directory (LibreOffice)"),
        type: z.string().optional().describe("Export type for Inkscape (png, pdf, svg, eps, …)"),
        script: z.string().optional().describe("Python script path for Blender/FreeCAD"),
        args: z.array(z.string()).optional().describe("Extra arguments passed to the script/CLI"),
        actions: z.string().optional().describe("Inkscape --actions string (e.g. 'select-all:all;object-to-path')"),
        left: z.string().optional().describe("Left file for VS Code diff"),
        right: z.string().optional().describe("Right file for VS Code diff"),
        url: z.string().optional().describe("Specific http(s) URL for web apps (defaults to the app's home URL)"),
      }),
    }
  );

  return [listTool, openTool, automateTool];
}
