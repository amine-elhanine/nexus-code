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
import {
  buildMcpServerFromPreset,
  findMatchingMcpServer,
  getAppExternalMcpPreset,
  getAppExternalMcpSpec,
  inferPresetIdForServer,
  isMcpServerConfiguredForApp,
  type AppExternalMcpSpec,
  type McpServerLike,
} from "../app-mcp-presets.js";
import { requestCommandApproval } from "../approval-service.js";
import { classifyCommand } from "../permissions.js";
import { canReuseManagedMcpSecrets } from "../security-sanitizers.js";
import { invalidateMcpCache, testMcpServer } from "../mcp-service.js";
import {
  getAppPluginModes,
  getConnectedApps,
  listMcpServers,
  SECRET_MASK,
  setAppPluginModes,
  setConnectedApp,
  upsertMcpServer,
} from "../store.js";
import type { MainIpcContext } from "./context.js";
import { assertPayload, DesktopAppMcpConfigPayloadSchema } from "./schemas.js";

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

async function currentDesktopAppsStatus(forceRefresh = false) {
  const [connected, appPluginModes, mcpServers] = await Promise.all([
    getConnectedApps(),
    getAppPluginModes(),
    listMcpServers(),
  ]);
  return listDesktopAppsStatus({ connected, appPluginModes, mcpServers, forceRefresh });
}

function maskAppMcpServer(appId: string, spec: AppExternalMcpSpec, server?: McpServerLike): {
  masked: McpServerLike | null;
  storedFields: Record<string, boolean>;
} {
  if (!server) return { masked: null, storedFields: {} };
  const secretKeys = new Set<string>();
  for (const preset of spec.presets) {
    for (const field of preset.fields) {
      if (field.secret !== false) secretKeys.add(field.key);
    }
  }
  const storedFields: Record<string, boolean> = {};
  const maskRecord = (record?: Record<string, string>) => {
    if (!record) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(record)) {
      if (!value) continue;
      storedFields[key] = true;
      // Only expose plain values for explicitly non-secret fields (e.g. SLACK_TEAM_ID, ZOTERO_LOCAL).
      const isNonSecret = spec.presets.some((preset) =>
        preset.fields.some((field) => field.key === key && field.secret === false) ||
        preset.defaultEnv?.[key] !== undefined
      );
      out[key] = secretKeys.has(key) || !isNonSecret ? SECRET_MASK : value;
    }
    return Object.keys(out).length ? out : undefined;
  };
  return {
    masked: {
      ...server,
      env: maskRecord(server.env),
      headers: maskRecord(server.headers),
    },
    storedFields,
  };
}

export function registerDesktopAppsRoutes(ctx?: MainIpcContext): void {
  ipcMain.handle("desktop-apps:list", async (_event, force?: boolean) => {
    return currentDesktopAppsStatus(Boolean(force));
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
    const spec = getAppExternalMcpSpec(id);
    if (spec) {
      const servers = await listMcpServers();
      const existingManaged = servers.find((server) => server.id === spec.serverId);
      if (existingManaged) {
        if (isMcpServerConfiguredForApp(id, existingManaged) && !existingManaged.enabled) {
          await upsertMcpServer({ ...existingManaged, enabled: true });
        }
      } else if (!findMatchingMcpServer(id, servers)) {
        const defaultPreset = getAppExternalMcpPreset(id);
        if (defaultPreset && !defaultPreset.requiresAuth) {
          const built = buildMcpServerFromPreset({
            appId: id,
            presetId: defaultPreset.id,
            enabled: true,
            secretMask: SECRET_MASK,
          });
          await upsertMcpServer(built);
        }
      }
    }
    return currentDesktopAppsStatus();
  });

  ipcMain.handle("desktop-apps:disconnect", async (_event, rawId: string) => {
    const id = String(rawId || "");
    if (!isDesktopAppId(id)) throw new Error("Unknown desktop application.");
    await setConnectedApp(id, false);
    const spec = getAppExternalMcpSpec(id);
    if (spec) {
      const servers = await listMcpServers();
      const existingManaged = servers.find((server) => server.id === spec.serverId);
      if (existingManaged && existingManaged.enabled) {
        // Preserve encrypted credentials when disconnecting so reconnecting restores them.
        await upsertMcpServer({ ...existingManaged, enabled: false });
      }
    }
    return currentDesktopAppsStatus();
  });

  ipcMain.handle("desktop-apps:get-mcp-config", async (_event, rawAppId: string) => {
    const appId = String(rawAppId || "").trim().toLowerCase();
    const spec = getAppExternalMcpSpec(appId);
    if (!spec) throw new Error("This application does not have an external MCP server configuration.");
    const servers = await listMcpServers();
    const existingManaged = servers.find((server) => server.id === spec.serverId);
    const presetId = inferPresetIdForServer(appId, existingManaged);
    const configured = isMcpServerConfiguredForApp(appId, existingManaged);
    const { masked, storedFields } = maskAppMcpServer(appId, spec, existingManaged);
    return {
      appId,
      spec,
      presetId,
      configured,
      enabled: Boolean(existingManaged?.enabled),
      server: masked,
      storedFields,
    };
  });

  ipcMain.handle("desktop-apps:save-mcp-config", async (_event, rawPayload: unknown) => {
    assertPayload(DesktopAppMcpConfigPayloadSchema, rawPayload, "desktop-apps:save-mcp-config");
    const payload = rawPayload as {
      appId: string;
      presetId?: string;
      fieldValues?: Record<string, string>;
      transport?: "stdio" | "http" | "sse";
      command?: string;
      args?: string[];
      url?: string;
      env?: Record<string, string>;
      headers?: Record<string, string>;
      enabled?: boolean;
    };
    const appId = payload.appId.trim().toLowerCase();
    const spec = getAppExternalMcpSpec(appId);
    if (!spec) throw new Error("This application does not have an external MCP server configuration.");
    const servers = await listMcpServers();
    const existingManaged = servers.find((server) => server.id === spec.serverId);
    const hasOverrides =
      payload.transport !== undefined ||
      payload.command !== undefined ||
      payload.args !== undefined ||
      payload.url !== undefined ||
      payload.env !== undefined ||
      payload.headers !== undefined;
    const built = buildMcpServerFromPreset({
      appId,
      presetId: payload.presetId,
      fieldValues: payload.fieldValues,
      ...(hasOverrides
        ? {
            overrides: {
              transport: payload.transport,
              command: payload.command,
              args: payload.args,
              url: payload.url,
              env: payload.env,
              headers: payload.headers,
            },
          }
        : {}),
      existing: existingManaged,
      enabled: payload.enabled !== false,
      secretMask: SECRET_MASK,
    });
    await upsertMcpServer(built);
    if (payload.enabled !== false) {
      await setConnectedApp(appId, true);
    }
    return currentDesktopAppsStatus();
  });

  ipcMain.handle("desktop-apps:test-mcp-config", async (_event, rawPayload: unknown) => {
    assertPayload(DesktopAppMcpConfigPayloadSchema, rawPayload, "desktop-apps:test-mcp-config");
    const payload = rawPayload as {
      appId: string;
      presetId?: string;
      fieldValues?: Record<string, string>;
      transport?: "stdio" | "http" | "sse";
      command?: string;
      args?: string[];
      url?: string;
      env?: Record<string, string>;
      headers?: Record<string, string>;
    };
    const appId = payload.appId.trim().toLowerCase();
    const spec = getAppExternalMcpSpec(appId);
    if (!spec) throw new Error("This application does not have an external MCP server configuration.");
    const servers = await listMcpServers();
    const existingManaged = servers.find((server) => server.id === spec.serverId);
    const hasOverrides =
      payload.transport !== undefined ||
      payload.command !== undefined ||
      payload.args !== undefined ||
      payload.url !== undefined ||
      payload.env !== undefined ||
      payload.headers !== undefined;
    const allowSecretReuse = canReuseManagedMcpSecrets({
      requestedUrl: payload.url,
      existingUrl: existingManaged?.url,
      presetUrls: spec.presets.map((p) => p.url),
    });
    if (!allowSecretReuse) {
      const hasMaskedValue = (obj?: Record<string, string>) =>
        Boolean(obj && Object.values(obj).some((v) => String(v ?? "").includes(SECRET_MASK)));
      if (hasMaskedValue(payload.fieldValues) || hasMaskedValue(payload.headers) || hasMaskedValue(payload.env)) {
        throw new Error("MCP server URL origin changed — enter fresh credentials instead of reusing stored secrets.");
      }
    }
    const built = buildMcpServerFromPreset({
      appId,
      presetId: payload.presetId,
      fieldValues: payload.fieldValues,
      ...(hasOverrides
        ? {
            overrides: {
              transport: payload.transport,
              command: payload.command,
              args: payload.args,
              url: payload.url,
              env: payload.env,
              headers: payload.headers,
            },
          }
        : {}),
      existing: allowSecretReuse ? existingManaged : undefined,
      enabled: true,
      secretMask: SECRET_MASK,
    });
    if (built.transport === "stdio" && built.command) {
      const cmd = [built.command, ...(built.args || [])].join(" ").trim();
      if (classifyCommand(cmd) === "deny") {
        throw new Error("Blocked by safety policy: MCP stdio command is not permitted.");
      }
      const decision = await requestCommandApproval({
        approvalKey: `mcp-test:${cmd}`,
        command: cmd,
        cwd: process.cwd(),
        reason: `Testing the ${spec.serverName} MCP server executes a local command.`,
      });
      if (decision === "deny") {
        throw new Error("MCP server test cancelled: command execution not approved.");
      }
    }
    const result = await testMcpServer(built, { interactiveOAuth: true });
    if (result.ok) await invalidateMcpCache();
    return result;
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
    await setAppPluginModes(id, normalizeAppModes(valid));
    return currentDesktopAppsStatus();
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
