// App plugin sidebar workspaces IPC routes (Marketplace → Apps).
// Lists/opens/reads/deletes session-scoped document resources; picks files via
// the native dialog and opens a saved resource in its external desktop app.

import { ipcMain, dialog, shell } from "electron";
import { spawn } from "node:child_process";
import {
  APP_PLUGIN_FILE_TYPES,
  appPluginTitle,
  createDesignAppResource,
  deleteAppResource,
  isAppPluginApp,
  listAppResources,
  listObsidianVaultNotesForPicker,
  openAppResourceFromPath,
  readAppResourceFile,
  setActiveAppResource,
  writeAppResourceText,
} from "../app-resources-service.js";
import { buildDesktopOpenCommand, detectDesktopAppPath, getDesktopAppDefinition } from "../desktop-apps-service.js";
import type { MainIpcContext } from "./context.js";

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

export function registerAppPluginsRoutes(ctx: MainIpcContext): void {
  ipcMain.handle("app-resources:list", async (_event, sessionId: string) =>
    listAppResources(String(sessionId || "default"))
  );

  ipcMain.handle("app-resources:pick", async (_event, rawAppId: string, rawSessionId: string, rawMode?: string) => {
    const appId = String(rawAppId || "");
    const spec = APP_PLUGIN_FILE_TYPES[appId];
    if (!spec) throw new Error("Unknown app plugin.");
    const options = {
      title: `Open ${appPluginTitle(appId)} file`,
      properties: ["openFile" as const],
      filters: [{ name: spec.label, extensions: spec.extensions.map((ext) => ext.replace(/^\./, "")) }],
    };
    const win = ctx.window();
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    return openAppResourceFromPath({
      appId,
      sessionId: String(rawSessionId || "default"),
      sourcePath: result.filePaths[0],
      mode: typeof rawMode === "string" && rawMode ? rawMode : undefined,
    });
  });

  ipcMain.handle(
    "app-resources:open",
    async (_event, input: { appId?: string; sessionId?: string; path?: string; mode?: string }) => {
      const appId = String(input?.appId || "");
      const sessionId = String(input?.sessionId || "default");
      const rawPath = String(input?.path || "").trim();
      if (!isAppPluginApp(appId)) throw new Error("Unknown app plugin.");
      return openAppResourceFromPath({
        appId,
        sessionId,
        sourcePath: rawPath,
        workspaceRoot: ctx.active().projectRoot || undefined,
        mode: typeof input?.mode === "string" && input.mode ? input.mode : undefined,
      });
    }
  );

  ipcMain.handle(
    "app-resources:set-active",
    async (_event, sessionId: string, appId: string, resourceId: string) =>
      setActiveAppResource(String(sessionId || "default"), String(appId || ""), String(resourceId || ""))
  );

  ipcMain.handle("app-resources:read", async (_event, sessionId: string, resourceId: string) =>
    readAppResourceFile(String(sessionId || "default"), String(resourceId || ""))
  );

  ipcMain.handle(
    "app-resources:create-design",
    async (_event, sessionId: string, name?: string, mode?: string) =>
      createDesignAppResource({
        sessionId: String(sessionId || "default"),
        workspaceRoot: ctx.active().projectRoot || undefined,
        name: typeof name === "string" && name.trim() ? name.trim() : undefined,
        mode: typeof mode === "string" && mode ? mode : undefined,
      })
  );

  ipcMain.handle(
    "app-resources:write",
    async (_event, sessionId: string, resourceId: string, content: string) =>
      writeAppResourceText(String(sessionId || "default"), String(resourceId || ""), String(content ?? ""))
  );

  ipcMain.handle("app-resources:delete", async (_event, sessionId: string, resourceId: string) =>
    deleteAppResource(String(sessionId || "default"), String(resourceId || ""))
  );

  ipcMain.handle("app-resources:open-external", async (_event, sessionId: string, resourceId: string) => {
    const file = await readAppResourceFile(String(sessionId || "default"), String(resourceId || ""));
    const def = getDesktopAppDefinition(file.appId);
    if (!def) throw new Error("Unknown app plugin.");
    const installedPath = await detectDesktopAppPath(def, { forceRefresh: true });
    if (!installedPath && !def.builtin && !def.openWithSystemDefault) {
      throw new Error(`${def.name} is not installed on this computer.`);
    }
    const command = buildDesktopOpenCommand(def, installedPath || "", { path: file.storedPath }, process.platform);
    if (command.kind === "external") {
      await shell.openExternal(command.url);
    } else if (command.kind === "system") {
      const error = await shell.openPath(command.path);
      if (error) throw new Error(error);
    } else if (command.kind === "terminal") {
      throw new Error("Opening documents in a terminal is not supported.");
    } else {
      await spawnDetached(command.command, command.args, command.cwd);
    }
    return true;
  });

  ipcMain.handle("app-resources:vault-notes", async () => listObsidianVaultNotesForPicker());
}
