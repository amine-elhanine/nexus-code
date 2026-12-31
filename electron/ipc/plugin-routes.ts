// Plugin Marketplace + managed plugin (tools & MCP) IPC routes.
// Bundles are installed globally into userData/plugins so skills, rules,
// subagents, commands, tools, and MCP servers are available across modes.
// Payloads are validated here; the renderer is never trusted for permissions
// or plaintext secrets.

import { ipcMain, dialog, app } from "electron";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  deletePersistedPluginState,
  getPersistedPluginState,
  getPersistedPluginStates,
  getPluginRegistryConfig,
  isMaskedSecret,
  maskPluginSecrets,
  savePersistedPluginState,
  savePluginRegistryConfig,
  type McpServerConfig,
} from "../store.js";
import { discoverPlugins, globalPluginsDir, installMarketplacePlugin, listMarketplace, publishLocalPlugin, removeMarketplacePlugin, uninstallPluginAnywhere } from "../plugins-service.js";
import { validatePluginManifest } from "../plugin-manifest.js";
import { resolvePluginMcpServer } from "../plugin-mcp.js";
import { listCapabilities, registerCapability, unregisterCapability } from "../capability-registry.js";
import { getGrantedPermissions } from "../plugin-permissions.js";
import { discoverExecutablePlugin, enablePlugin, disablePlugin, listManagedPlugins, disposePlugin, syncInstalledManagedPlugins } from "../plugin-lifecycle.js";
import { invalidateMcpCache } from "../mcp-service.js";
import { readPluginUiHtml, validateUiRequest } from "../plugin-ui.js";
import { executePluginTool } from "../tool-executor.js";
import type { MainIpcContext } from "./context.js";

function validateSecretsMap(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Secrets must be a plain object mapping secret keys to values.");
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 32) {
    throw new Error("Too many secret keys provided.");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const key = k.trim();
    if (!key || key.length > 120 || !/^[A-Za-z0-9_]+$/.test(key)) {
      throw new Error(`Invalid secret key "${k}".`);
    }
    if (typeof v !== "string") {
      throw new Error(`Secret "${key}" must be a string.`);
    }
    if (v.length > 16_384) {
      throw new Error(`Secret "${key}" exceeds maximum length.`);
    }
    out[key] = v;
  }
  return out;
}

import { sanitizePluginRegistrySave } from "../security-sanitizers.js";

export { sanitizePluginRegistrySave };

export function registerPluginRoutes(ctx: MainIpcContext): void {
  let lastPickedDevRoot: string | null = null;
  ipcMain.handle("plugins:marketplace:list", () => listMarketplace(ctx.active().projectRoot || undefined));
  ipcMain.handle("plugins:installed:list", () => discoverPlugins(ctx.active().projectRoot || undefined));
  ipcMain.handle("plugins:registry:get", () => getPluginRegistryConfig());
  ipcMain.handle("plugins:registry:save", async (_event, config) => {
    const existing = await getPluginRegistryConfig();
    const sanitized = sanitizePluginRegistrySave(existing, config, lastPickedDevRoot);
    return savePluginRegistryConfig(sanitized);
  });
  ipcMain.handle("plugins:developer:pick-and-publish", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    if (result.canceled || !result.filePaths[0]) return null;
    return publishLocalPlugin(result.filePaths[0]);
  });
  // Dev root folder: every subfolder with a manifest.json is listed
  // automatically (no per-plugin pick). Returns the folder or null.
  ipcMain.handle("plugins:devroot:pick", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    if (result.canceled || !result.filePaths[0]) return null;
    lastPickedDevRoot = result.filePaths[0];
    return result.filePaths[0];
  });
  ipcMain.handle("plugins:developer:remove", async (_event, id: string) => {
    await removeMarketplacePlugin(id);
    await disposePlugin(String(id)).catch(() => undefined);
    await deletePersistedPluginState(String(id)).catch(() => undefined);
    // Removing a dev entry must not orphan its installed bundle
    await uninstallPluginAnywhere(id, ctx.active().projectRoot || undefined).catch(() => undefined);
    ctx.window()?.webContents.send("skills:changed");
  });
  // Marketplace bundles install globally (userData/plugins) so their skills,
  // rules, subagents, commands, tools, and MCP servers are available across modes.
  ipcMain.handle("plugins:install", async (_event, entry) => {
    // Only allow local-filesystem bundle installs when the source matches a
    // user-configured developer catalog entry or devRoot — never from an
    // untrusted remote registry listing.
    const source = String(entry?.source || "").trim();
    let allowLocalSource = false;
    if (source && !/^https:\/\//i.test(source)) {
      const cfg = await getPluginRegistryConfig();
      const resolvedSrc = path.resolve(source);
      const cmp = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
      const inDevCatalog = (cfg.developerCatalog || []).some((item) => item.source && cmp(path.resolve(item.source)) === cmp(resolvedSrc));
      const inDevRoot = Boolean(cfg.devRoot && cmp(resolvedSrc).startsWith(cmp(path.resolve(cfg.devRoot)) + path.sep));
      allowLocalSource = inDevCatalog || inDevRoot;
    }
    const projectRoot = ctx.active().projectRoot || undefined;
    const res = await installMarketplacePlugin(globalPluginsDir(), entry, { isTargetDir: true, allowLocalSource });
    await syncInstalledManagedPlugins(projectRoot).catch(() => undefined);
    ctx.window()?.webContents.send("skills:changed");
    return res;
  });
  ipcMain.handle("plugins:uninstall", async (_event, id: string) => {
    // Deterministic cleanup: dispose executable/MCP state BEFORE deleting files
    // so tools/MCP servers/listeners cannot survive uninstall.
    await disposePlugin(String(id)).catch(() => undefined);
    await deletePersistedPluginState(String(id)).catch(() => undefined);
    await uninstallPluginAnywhere(id, ctx.active().projectRoot || undefined);
    ctx.window()?.webContents.send("skills:changed");
  });
  // Managed plugin platform (tools & MCP): validation, lifecycle, capability & secret metadata.
  ipcMain.handle("plugins:validate-manifest", async (_event, raw: unknown) => validatePluginManifest(raw));
  ipcMain.handle("plugins:executable:status", async () => {
    const projectRoot = ctx.active().projectRoot || undefined;
    const managedList = await syncInstalledManagedPlugins(projectRoot);
    const persistedMap = await getPersistedPluginStates().catch(() => ({} as Record<string, { secrets?: Record<string, string> }>));
    return managedList.map((p) => {
      const persisted = persistedMap[p.id];
      return {
        id: p.id,
        dir: p.dir,
        status: p.status,
        error: p.error,
        capabilities: p.capabilities,
        grantedPermissions: getGrantedPermissions(p.id),
        mcpServers: p.mcpServers?.map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description,
          transport: s.transport,
          command: s.command,
          url: s.url,
        })),
        requiredSecrets: p.requiredSecrets,
        configuredSecrets: maskPluginSecrets(persisted?.secrets),
        manifest: p.manifest ? {
          id: p.manifest.id,
          name: p.manifest.name,
          version: p.manifest.version,
          apiVersion: p.manifest.apiVersion,
          description: p.manifest.description,
          capabilities: p.manifest.capabilities,
          modes: p.manifest.modes,
          modesImplicit: p.manifest.modesImplicit,
          permissions: p.manifest.permissions,
          ui: p.manifest.ui,
          mcp: p.manifest.mcp?.map((s) => ({
            id: s.id,
            name: s.name,
            description: s.description,
            transport: s.transport,
          })),
        } : undefined,
      };
    });
  });
  ipcMain.handle("plugins:enable", async (_event, id: string, approvedPermissions: unknown, secrets?: unknown) => {
    const pluginId = String(id || "").trim();
    if (!pluginId || !/^[a-z0-9][a-z0-9._-]{0,120}$/i.test(pluginId) || pluginId.includes("..")) {
      throw new Error("Invalid plugin id.");
    }
    const incomingSecrets = validateSecretsMap(secrets);
    const requestedApproved = Array.isArray(approvedPermissions) ? approvedPermissions.filter((p): p is string => typeof p === "string") : [];
    const projectRoot = ctx.active().projectRoot || undefined;
    await syncInstalledManagedPlugins(projectRoot);
    let record = listManagedPlugins().find((p) => p.id === pluginId.toLowerCase());
    if (!record) {
      const dir = path.join(globalPluginsDir(), pluginId);
      record = await discoverExecutablePlugin(dir);
    }
    if (!record.manifest) throw new Error(record.error || "Plugin manifest invalid.");
    // Never grant permissions that are not declared in the on-disk manifest.
    const declaredPerms = new Set<string>(record.manifest.permissions || []);
    const approved = requestedApproved.filter((p) => declaredPerms.has(p));

    const existingPersisted = await getPersistedPluginState(record.id).catch(() => undefined);
    const mergedSecrets: Record<string, string> = { ...(existingPersisted?.secrets || {}) };
    for (const [k, v] of Object.entries(incomingSecrets)) {
      if (isMaskedSecret(v)) continue;
      if (v === "") delete mergedSecrets[k];
      else mergedSecrets[k] = v;
    }

    const result = await enablePlugin({
      id: pluginId,
      appVersion: app.getVersion(),
      approvedPermissions: approved as never,
      secrets: mergedSecrets,
      projectRoot,
    });
    if (!result.ok) throw new Error(result.error);

    await savePersistedPluginState(result.plugin.id, {
      enabled: true,
      approvedPermissions: approved,
      secrets: Object.keys(mergedSecrets).length ? mergedSecrets : undefined,
      approvedAt: new Date().toISOString(),
    });
    ctx.window()?.webContents.send("skills:changed");
    return { id: result.plugin.id, status: result.plugin.status, capabilities: result.plugin.capabilities };
  });
  ipcMain.handle("plugins:disable", async (_event, id: string) => {
    const pluginId = String(id || "").trim();
    if (!pluginId || !/^[a-z0-9][a-z0-9._-]{0,120}$/i.test(pluginId) || pluginId.includes("..")) {
      throw new Error("Invalid plugin id.");
    }
    const res = await disablePlugin(pluginId);
    await savePersistedPluginState(pluginId, { enabled: false }).catch(() => undefined);
    ctx.window()?.webContents.send("skills:changed");
    return res;
  });
  ipcMain.handle("plugins:secrets:save", async (_event, id: string, secrets: unknown) => {
    const pluginId = String(id || "").trim();
    if (!pluginId || !/^[a-z0-9][a-z0-9._-]{0,120}$/i.test(pluginId) || pluginId.includes("..")) {
      throw new Error("Invalid plugin id.");
    }
    const incomingSecrets = validateSecretsMap(secrets);
    const projectRoot = ctx.active().projectRoot || undefined;
    await syncInstalledManagedPlugins(projectRoot);
    const record = listManagedPlugins().find((p) => p.id === pluginId.toLowerCase());
    if (!record) throw new Error(`Plugin "${pluginId}" is not found.`);

    const existingPersisted = await getPersistedPluginState(record.id).catch(() => undefined);
    const previewSecrets: Record<string, string> = { ...(existingPersisted?.secrets || {}) };
    for (const [k, v] of Object.entries(incomingSecrets)) {
      if (isMaskedSecret(v)) continue;
      if (v === "") delete previewSecrets[k];
      else previewSecrets[k] = v;
    }

    // Pre-validate MCP config resolution if the plugin is enabled before persisting.
    const nextMcpConfigs =
      record.status === "enabled" && record.mcpServers?.length
        ? record.mcpServers.map((server) => resolvePluginMcpServer(record.id, record.dir, server, previewSecrets))
        : null;

    const saved = await savePersistedPluginState(record.id, { secrets: incomingSecrets });

    if (nextMcpConfigs && record.mcpServers) {
      for (let i = 0; i < record.mcpServers.length; i++) {
        const server = record.mcpServers[i];
        const cfg = nextMcpConfigs[i];
        const capId = `${record.id}:mcp-${server.id}`;
        unregisterCapability(capId);
        const reg = registerCapability({
          owner: record.id,
          name: `mcp-${server.id}`,
          kind: "mcp",
          description: server.description || server.name || `MCP server: ${server.id}`,
          modes: (record.manifest?.modes ?? []) as never,
          permissions: ["mcp.connect"],
          data: cfg,
        });
        if (!reg.ok) throw new Error(reg.error.message);
      }
      record.capabilities = listCapabilities({ owner: record.id }).map((c) => c.id);
      await invalidateMcpCache().catch(() => undefined);
    }

    ctx.window()?.webContents.send("skills:changed");
    return { ok: true, configuredSecrets: maskPluginSecrets(saved.secrets) };
  });
  ipcMain.handle("plugins:mcp:list", async () => {
    return listCapabilities({ kind: "mcp" }).map((c) => {
      const cfg = c.data as McpServerConfig | undefined;
      return {
        id: c.id,
        pluginId: c.owner,
        name: cfg?.name || c.name,
        description: c.description,
        transport: cfg?.transport || "stdio",
        target: cfg?.transport === "stdio"
          ? [cfg?.command, ...(cfg?.args || [])].filter(Boolean).join(" ")
          : (cfg?.url || ""),
        modes: c.modes,
      };
    });
  });
  // Plugin UI bridge: serve a DECLARED ui[].entry file as text (the renderer
  // mounts it in a sandboxed iframe), and execute a plugin tool through the
  // gated boundary. Both validate every field; the renderer is never trusted
  // for paths, permissions, or modes.
  ipcMain.handle("plugins:read-ui", async (_event, input: unknown) => {
    const validated = validateUiRequest(input);
    if (!validated.ok) throw new Error(validated.error);
    const { pluginId, entry } = validated.request;
    await syncInstalledManagedPlugins(ctx.active().projectRoot || undefined);
    let record = listManagedPlugins().find((p) => p.id === pluginId);
    if (!record) {
      const dir = path.join(globalPluginsDir(), pluginId);
      if (!existsSync(dir)) throw new Error(`Plugin "${pluginId}" is not installed.`);
      record = await discoverExecutablePlugin(dir);
    }
    if (!record.manifest) throw new Error(record.error || "Plugin manifest invalid.");
    return readPluginUiHtml(record.dir, record.manifest, entry);
  });
  ipcMain.handle("plugins:call-tool", async (_event, input: unknown) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Tool call must be an object.");
    const { pluginId, tool, args, mode } = input as { pluginId?: unknown; tool?: unknown; args?: unknown; mode?: unknown };
    if (typeof pluginId !== "string" || !/^[a-z0-9][a-z0-9._-]*$/i.test(pluginId.trim())) throw new Error("Invalid plugin id.");
    if (typeof tool !== "string" || !/^[a-z0-9][a-z0-9._-]*$/i.test(tool.trim()) || tool.trim().length > 64) {
      throw new Error("Invalid tool name.");
    }
    const validModes = ["home", "code", "notebook"];
    if (typeof mode !== "string" || !validModes.includes(mode)) throw new Error("Invalid mode.");
    if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
      throw new Error("Tool args must be an object.");
    }
    const id = pluginId.trim().toLowerCase();
    const grants = getGrantedPermissions(id);
    // No approval channel on this path: tools that require per-call approval
    // are denied by default inside executePluginTool (no silent execution).
    const result = await executePluginTool(
      id,
      tool.trim(),
      args ?? {},
      { pluginId: id, mode: mode as "home" | "code" | "notebook" },
      { granted: grants }
    );
    return result;
  });
  ipcMain.handle("capabilities:list", async (_event, filter: unknown) => {
    const f = (filter && typeof filter === "object" ? filter : {}) as { kind?: string; mode?: string };
    const allowedKinds = ["tool", "command", "mcp", "ui", "service"];
    const kind = typeof f.kind === "string" && allowedKinds.includes(f.kind) ? f.kind as never : undefined;
    const allowedModes = ["home", "code", "notebook"];
    const mode = typeof f.mode === "string" && allowedModes.includes(f.mode) ? f.mode as never : undefined;
    // Strip handler payloads & MCP credentials — metadata only.
    return listCapabilities({ kind, mode }).map((c) => ({
      id: c.id,
      kind: c.kind,
      owner: c.owner,
      name: c.name,
      description: c.description,
      modes: c.modes,
      permissions: c.permissions,
      registeredAt: c.registeredAt,
    }));
  });
}
