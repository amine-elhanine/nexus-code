// Desktop application connectors (Marketplace → Apps) IPC routes.
// Detection + connection state live in desktop-apps-service.ts and store.ts;
// this layer handles Electron shell/spawn and persisted toggling.

import { ipcMain, shell } from "electron";
import { spawn } from "node:child_process";
import {
  APP_PLUGIN_MODES,
  buildDesktopOpenCommand,
  detectDesktopAppPath,
  getAppMcpPlugin,
  getDesktopAppDefinition,
  isDesktopAppAlwaysAvailable,
  isDesktopAppId,
  listDesktopAppsStatus,
  normalizeAppModes,
  type OpenCommand,
} from "../desktop-apps-service.js";
import { getAppPluginModes, getConnectedApps, setAppPluginModes, setConnectedApp } from "../store.js";
import type { MainIpcContext } from "./context.js";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function spawnDetached(command: string, args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
      const child = spawn(command, args, {
        detached: true,
        stdio: "ignore",
        ...(cwd ? { cwd } : {}),
        ...(useShell ? { shell: true } : {}),
      });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
}

async function spawnInTerminal(command: string, args: string[], cwd?: string): Promise<void> {
  const workDir = cwd || process.cwd();
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || "cmd.exe";
    // `start` opens a new console window; /D sets its working directory.
    await spawnDetached(comspec, ["/d", "/c", "start", "", "/D", workDir, "cmd.exe", "/k", command, ...args]);
    return;
  }
  const cmdline = `cd ${shellQuote(workDir)} && ${[command, ...args].map(shellQuote).join(" ")}`;
  if (process.platform === "darwin") {
    await spawnDetached("osascript", [
      "-e",
      `tell application "Terminal" to do script ${JSON.stringify(cmdline)}`,
      "-e",
      'tell application "Terminal" to activate',
    ]);
    return;
  }
  const terminal = process.env.TERMINAL || "x-terminal-emulator";
  await spawnDetached(terminal, ["-e", "bash", "-lc", `${cmdline}; exec bash`]);
}

async function runOpenCommand(command: OpenCommand): Promise<void> {
  if (command.kind === "external") {
    await shell.openExternal(command.url);
    return;
  }
  if (command.kind === "system") {
    const error = await shell.openPath(command.path);
    if (error) throw new Error(error);
    return;
  }
  if (command.kind === "terminal") {
    await spawnInTerminal(command.command, command.args, command.cwd);
    return;
  }
  await spawnDetached(command.command, command.args, command.cwd);
}

export function registerDesktopAppsRoutes(ctx?: MainIpcContext): void {
  ipcMain.handle("desktop-apps:list", async (_event, force?: boolean) => {
    const connected = await getConnectedApps();
    const appPluginModes = await getAppPluginModes();
    return listDesktopAppsStatus({ connected, appPluginModes, forceRefresh: Boolean(force) });
  });

  ipcMain.handle("desktop-apps:connect", async (_event, rawId: string) => {
    const id = String(rawId || "");
    if (!isDesktopAppId(id)) throw new Error("Unknown desktop application.");
    const def = getDesktopAppDefinition(id)!;
    const installedPath = await detectDesktopAppPath(def, { forceRefresh: true });
    if (!installedPath && !isDesktopAppAlwaysAvailable(def)) {
      throw new Error(`${def.name} is not installed on this computer. Install it first, then connect.`);
    }
    await setConnectedApp(id, true);
    return listDesktopAppsStatus({ connected: await getConnectedApps(), appPluginModes: await getAppPluginModes() });
  });

  ipcMain.handle("desktop-apps:disconnect", async (_event, rawId: string) => {
    const id = String(rawId || "");
    if (!isDesktopAppId(id)) throw new Error("Unknown desktop application.");
    await setConnectedApp(id, false);
    return listDesktopAppsStatus({ connected: await getConnectedApps(), appPluginModes: await getAppPluginModes() });
  });

  ipcMain.handle("desktop-apps:set-modes", async (_event, rawId: string, rawModes: unknown) => {
    const id = String(rawId || "");
    if (!isDesktopAppId(id)) throw new Error("Unknown desktop application.");
    const def = getDesktopAppDefinition(id)!;
    if (!getAppMcpPlugin(id)) {
      throw new Error(`${def.name} does not support per-mode plugin panels.`);
    }
    const requested = Array.isArray(rawModes)
      ? rawModes.map((mode) => String(mode || "").trim().toLowerCase())
      : [];
    const valid = APP_PLUGIN_MODES.filter((mode) => requested.includes(mode));
    if (!valid.length) throw new Error("Select at least one mode (Home, Code, or Notebook).");
    const appPluginModes = await setAppPluginModes(id, normalizeAppModes(valid));
    return listDesktopAppsStatus({ connected: await getConnectedApps(), appPluginModes });
  });

  ipcMain.handle("desktop-apps:open-install", async (_event, rawId: string) => {
    const id = String(rawId || "");
    if (!isDesktopAppId(id)) throw new Error("Unknown desktop application.");
    const def = getDesktopAppDefinition(id)!;
    await shell.openExternal(def.downloadUrl);
    return true;
  });

  ipcMain.handle("desktop-apps:launch", async (_event, rawId: string) => {
    const id = String(rawId || "");
    if (!isDesktopAppId(id)) throw new Error("Unknown desktop application.");
    const def = getDesktopAppDefinition(id)!;
    const installedPath = await detectDesktopAppPath(def, { forceRefresh: true });
    if (!installedPath && !isDesktopAppAlwaysAvailable(def)) {
      throw new Error(`${def.name} is not installed on this computer.`);
    }
    const projectRoot = ctx?.active().projectRoot || undefined;
    const command = buildDesktopOpenCommand(
      def,
      installedPath || "",
      def.launchInTerminal && projectRoot ? { cwd: projectRoot } : {},
      process.platform
    );
    await runOpenCommand(command);
    return true;
  });
}
