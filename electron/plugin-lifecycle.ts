// Predictable plugin lifecycle for managed (executable tool & MCP) plugins.
//
//   Discover → Validate → Resolve deps → Verify compat → Permissions & Secrets →
//   Approval → Initialize (sandboxed runner / MCP resolve) → Register →
//   Enable (persisted) → Execute → Disable → Unregister → Dispose
//
// Purely declarative bundles (skills/agents/commands/rules/hooks.json) keep
// their existing filesystem-discovery path in plugins-service.ts — this
// manager handles managed plugins (manifest v2 / entry / mcp) and tracks state
// so disable/uninstall ALWAYS cleans up (tools, commands, mcp servers,
// listeners, permissions, UI contributions) and startup re-hydrates persisted
// enabled plugins safely.

import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  MANAGED_CAPABILITIES,
  validatePluginManifest,
  isAppVersionCompatible,
  manifestAppliesToMode,
  type ValidatedPluginManifest,
  type PluginMode,
  type PluginPermission,
  type PluginMcpSecretSpec,
  type PluginMcpServerSpec,
} from "./plugin-manifest.js";
import { loadPluginMcpSpecs, resolvePluginMcpServer } from "./plugin-mcp.js";
import { registerCapability, unregisterOwnerCapabilities, listCapabilities } from "./capability-registry.js";
import { setGrantedPermissions, clearGrantedPermissions } from "./plugin-permissions.js";
import { onPluginEvent, removePluginListeners, emitPluginEvent } from "./plugin-events.js";
import { startPluginProcess, stopPluginProcess, stopAllPluginProcesses, getPluginProcess } from "./plugin-process-host.js";
import { createPluginHostBridge } from "./plugin-host-bridge.js";
import { invalidateMcpCache } from "./mcp-service.js";
import { discoverPlugins, globalPluginsDir, pluginsDir } from "./plugins-service.js";
import { getPersistedPluginStates } from "./store.js";
import type { PluginToolDefinition } from "./tool-executor.js";

export type PluginStatus =
  | "discovered"
  | "validated"
  | "disabled"
  | "enabled"
  | "failed";

export type ManagedPlugin = {
  id: string;
  dir: string;
  manifest: ValidatedPluginManifest;
  status: PluginStatus;
  error?: string;
  capabilities: string[];
  enabledAt?: string;
  mcpServers?: PluginMcpServerSpec[];
  requiredSecrets?: PluginMcpSecretSpec[];
};

const managed = new Map<string, ManagedPlugin>();
const enabledFlags = new Map<string, boolean>(); // synced with persisted store on live app

const toolDefSchema = z.object({
  name: z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/i),
  description: z.string().trim().min(1).max(500),
  parameters: z.record(z.string(), z.unknown()).optional(),
  modes: z.array(z.enum(["home", "code", "notebook"])).max(3).optional(),
  permissions: z.array(z.string().trim().min(1).max(64)).max(12).optional(),
  requiresApproval: z.boolean().optional(),
  timeoutMs: z.number().int().min(1000).max(120000).optional(),
});

const commandDefSchema = z.object({
  name: z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/i),
  description: z.string().trim().min(1).max(500),
  promptTemplate: z.string().max(4000).optional(),
  modes: z.array(z.enum(["home", "code", "notebook"])).max(3).optional(),
});

const contextProviderDefSchema = z.object({
  name: z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/i),
  description: z.string().trim().max(500).optional(),
  modes: z.array(z.enum(["home", "code", "notebook"])).max(3).optional(),
  hasHandler: z.boolean().optional(),
});

function sameDir(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function pluginIdFrom(manifest: ValidatedPluginManifest): string {
  return manifest.id.toLowerCase();
}

export function getManagedPlugin(id: string): ManagedPlugin | undefined {
  return managed.get(id.toLowerCase());
}

export function listManagedPlugins(): ManagedPlugin[] {
  return [...managed.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function isPluginEnabled(id: string): boolean {
  return enabledFlags.get(id.toLowerCase()) ?? false;
}

export function setPluginEnabledFlag(id: string, enabled: boolean): void {
  enabledFlags.set(id.toLowerCase(), enabled);
}

/** Validate raw manifest JSON without touching the filesystem. */
export function validateManifestOnly(raw: unknown): ReturnType<typeof validatePluginManifest> {
  return validatePluginManifest(raw);
}

/**
 * Discover step: read + strictly validate manifest.json (and mcp.json if
 * applicable) in `dir`. Returns the managed record in `discovered` state
 * (or `failed`). Does NOT execute code or register capabilities.
 */
export async function discoverExecutablePlugin(
  dir: string,
  readFile: (file: string) => Promise<string> = defaultReadFile
): Promise<ManagedPlugin> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(`${dir}/manifest.json`));
  } catch (error) {
    const failed: ManagedPlugin = {
      id: dir.split(/[/\\]/).pop()?.toLowerCase() ?? dir,
      dir,
      manifest: undefined as never,
      status: "failed",
      error: `manifest.json unreadable: ${error instanceof Error ? error.message : String(error)}`,
      capabilities: [],
    };
    managed.set(failed.id, failed);
    return failed;
  }
  const validated = validatePluginManifest(raw);
  if (!validated.ok) {
    const fallbackId = typeof (raw as { id?: unknown }).id === "string" && ((raw as { id: string }).id.trim())
      ? (raw as { id: string }).id.trim().toLowerCase()
      : dir.split(/[/\\]/).pop()?.toLowerCase() ?? dir;
    const failed: ManagedPlugin = {
      id: fallbackId,
      dir,
      manifest: undefined as never,
      status: "failed",
      error: validated.errors.map((e) => `${e.field || "manifest"}: ${e.message}`).join("; "),
      capabilities: [],
    };
    managed.set(failed.id, failed);
    return failed;
  }
  const id = pluginIdFrom(validated.manifest);
  // Duplicate detection: same id from a different dir is a conflict.
  const existing = managed.get(id);
  if (existing && !sameDir(existing.dir, dir)) {
    const failed: ManagedPlugin = {
      id,
      dir,
      manifest: validated.manifest,
      status: "failed",
      error: `duplicate plugin id "${id}" already managed from ${existing.dir}`,
      capabilities: [],
    };
    return failed;
  }

  let mcpServers: PluginMcpServerSpec[] | undefined;
  let requiredSecrets: PluginMcpSecretSpec[] | undefined;
  const hasMcpFile = existsSync(path.join(dir, "mcp.json")) || existsSync(path.join(dir, ".mcp.json"));
  if (validated.manifest.capabilities.includes("mcp") || validated.manifest.mcp.length > 0 || hasMcpFile) {
    const loadedMcp = await loadPluginMcpSpecs(dir, validated.manifest);
    if (loadedMcp.error) {
      const failed: ManagedPlugin = {
        id,
        dir,
        manifest: validated.manifest,
        status: "failed",
        error: loadedMcp.error,
        capabilities: [],
      };
      managed.set(id, failed);
      return failed;
    }
    if (validated.manifest.capabilities.includes("mcp") && loadedMcp.servers.length === 0) {
      const failed: ManagedPlugin = {
        id,
        dir,
        manifest: validated.manifest,
        status: "failed",
        error: 'Plugin declares "mcp" capability but defines no MCP servers in manifest.json or mcp.json.',
        capabilities: [],
      };
      managed.set(id, failed);
      return failed;
    }
    mcpServers = loadedMcp.servers;
    requiredSecrets = loadedMcp.requiredSecrets;
  }

  const record: ManagedPlugin = {
    id,
    dir,
    manifest: validated.manifest,
    status: "discovered",
    capabilities: [],
    ...(mcpServers?.length ? { mcpServers } : {}),
    ...(requiredSecrets?.length ? { requiredSecrets } : {}),
  };
  managed.set(id, record);
  return record;
}

/**
 * Enable step (requires prior user approval of permissions & any required
 * MCP secrets — the caller shows the prompt and passes `approvedPermissions`,
 * which must COVER the manifest request).
 *
 * - verifies app/API compat + dependencies present,
 * - starts the out-of-process runner (when `entry` present) and registers declared tools/commands,
 * - resolves & registers plugin-bundled MCP servers (when `mcp` present),
 * - registers UI contribution metadata,
 * - sets grants + enabled flag.
 * On ANY failure, all partial registrations are rolled back cleanly.
 */
export async function enablePlugin(options: {
  id: string;
  appVersion: string;
  approvedPermissions: PluginPermission[];
  availablePluginIds?: string[];
  approvalForSensitiveTools?: boolean;
  secrets?: Record<string, string>;
  projectRoot?: string;
}): Promise<{ ok: true; plugin: ManagedPlugin } | { ok: false; error: string }> {
  const { id, appVersion, approvedPermissions } = options;
  const record = managed.get(id.toLowerCase());
  if (!record || !record.manifest) {
    return { ok: false, error: `plugin "${id}" is not discovered (validate manifest first)` };
  }
  const manifest = record.manifest;
  const rollback: Array<() => void> = [];
  let registeredMcp = false;
  try {
    // Compat.
    if (!isAppVersionCompatible(manifest.minAppVersion, appVersion)) {
      throw new Error(`requires app >= ${manifest.minAppVersion} (running ${appVersion})`);
    }
    // Deps.
    const available = new Set((options.availablePluginIds ?? [...managed.keys()]).map((s) => s.toLowerCase()));
    for (const dep of Object.keys(manifest.dependencies)) {
      if (!available.has(dep.toLowerCase())) throw new Error(`missing dependency "${dep}"`);
    }
    // Permissions must cover the manifest request (downgrade allowed only if
    // the plugin needs nothing more — executable tools re-check at call time).
    const missing = manifest.permissions.filter((p) => !approvedPermissions.includes(p));
    if (missing.length > 0) {
      throw new Error(`permissions not approved: ${missing.join(", ")}`);
    }
    setGrantedPermissions(record.id, approvedPermissions);
    rollback.push(() => clearGrantedPermissions(record.id));

    // Initialize the entry out-of-process (when present). The main process
    // NEVER require()s plugin code: activation + tool calls run in
    // plugin-runner.cjs under Node 24 --permission, reached only through narrow NDJSON-RPC.
    if (manifest.entry) {
      const hostBridge = createPluginHostBridge(record.id, { projectRoot: options.projectRoot });
      const { process: proc, activation } = await startPluginProcess(record.id, record.dir, manifest.entry, { hostBridge }).catch(
        (error: unknown) => {
          throw new Error(`entry failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      );
      void proc;
      rollback.push(() => {
        void stopPluginProcess(record.id).catch(() => undefined);
      });
      for (const tool of activation.tools) {
        const parsed = toolDefSchema.safeParse({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          modes: tool.modes,
          permissions: tool.permissions,
          requiresApproval: tool.requiresApproval,
          timeoutMs: tool.timeoutMs,
        });
        if (!parsed.success) {
          throw new Error(`invalid registerTool: ${parsed.error.issues[0]?.message ?? "schema error"}`);
        }
        const def = parsed.data;
        // Plugin tool permissions must be a subset of approved grants.
        const toolPerms = (def.permissions ?? []).filter((p): p is PluginPermission => true) as PluginPermission[];
        const unknownPerm = toolPerms.find((p) => !approvedPermissions.includes(p));
        if (unknownPerm) throw new Error(`tool "${def.name}" requests unapproved permission "${unknownPerm}"`);
        const hasHandler = tool.hasHandler === true;
        const toolTimeout = def.timeoutMs;
        const manifestModes = (manifest.modes ?? []) as PluginMode[];
        const clampModes = (requested?: string[]): PluginMode[] => {
          const req = (requested ?? manifestModes) as PluginMode[];
          if (!manifestModes.length) return req;
          const allowed = req.filter((m) => manifestModes.includes(m));
          return allowed.length ? allowed : manifestModes;
        };
        const effectiveToolModes = clampModes(def.modes);
        const registered = registerCapability<Partial<PluginToolDefinition>>({
          owner: record.id,
          name: def.name,
          kind: "tool",
          description: def.description,
          modes: effectiveToolModes,
          permissions: toolPerms,
          data: {
            name: def.name,
            description: def.description,
            parameters: def.parameters,
            schema: z.object({}).passthrough() as never,
            modes: effectiveToolModes,
            permissions: toolPerms,
            requiresApproval: def.requiresApproval ?? true,
            timeoutMs: toolTimeout,
            handler: hasHandler
              ? async (args: Record<string, unknown>, context: { mode: string; signal?: AbortSignal }) => {
                  const live = getPluginProcess(record.id);
                  if (!live) throw new Error(`Plugin "${record.id}" is not running.`);
                  return live.callTool(def.name, args, context.mode, toolTimeout, context.signal) as Promise<unknown>;
                }
              : async () => {
                  throw new Error(`Tool "${def.name}" from "${record.id}" declares no executable handler.`);
                },
          } as Partial<PluginToolDefinition> as never,
        });
        if (!registered.ok) throw new Error(registered.error.message);
        rollback.push(() => unregisterOwnerCapabilities(record.id));
      }
      for (const command of activation.commands) {
        const parsed = commandDefSchema.safeParse(command);
        if (!parsed.success) {
          throw new Error(`invalid registerCommand: ${parsed.error.issues[0]?.message ?? "schema error"}`);
        }
        const def = parsed.data;
        const registered = registerCapability({
          owner: record.id,
          name: def.name,
          kind: "command",
          description: def.description,
          modes: (def.modes ?? manifest.modes ?? []) as PluginMode[],
          data: { ...def },
        });
        if (!registered.ok) throw new Error(registered.error.message);
      }
      const seenEvents = new Set<string>();
      for (const sub of activation.subscriptions) {
        const eventName = String(sub?.event ?? "").trim();
        if (!eventName || seenEvents.has(eventName)) continue;
        seenEvents.add(eventName);
        const capName = `event-${eventName.replace(/[^a-zA-Z0-9_-]+/g, "_")}`;
        registerCapability({
          owner: record.id,
          name: capName,
          kind: "service",
          description: `Event subscription: ${eventName}`,
          modes: (manifest.modes ?? []) as PluginMode[],
          data: sub,
        });
        // Live cross-process event integration: wire out-of-process runner to plugin event bus
        const unreg = onPluginEvent(eventName as any, record.id, async (payload) => {
          const live = getPluginProcess(record.id);
          if (!live || !live.alive) return { verdict: "abstain" as const };
          try {
            const res = await live.callEvent(eventName, payload as Record<string, unknown>, 5000);
            const verdict = res.verdict === "deny" ? "deny" : res.verdict === "allow" ? "allow" : "abstain";
            return { verdict, reason: res.reason };
          } catch {
            return { verdict: "abstain" as const };
          }
        });
        rollback.push(unreg);
      }
      for (const cp of activation.contextProviders ?? []) {
        const parsed = contextProviderDefSchema.safeParse(cp);
        if (!parsed.success) {
          throw new Error(`invalid registerContextProvider: ${parsed.error.issues[0]?.message ?? "schema error"}`);
        }
        const def = parsed.data;
        const registered = registerCapability({
          owner: record.id,
          name: `context-provider-${def.name}`,
          kind: "service",
          description: def.description || `Context provider: ${def.name}`,
          modes: (def.modes ?? manifest.modes ?? []) as PluginMode[],
          data: { type: "context-provider", ...def },
        });
        if (!registered.ok) throw new Error(registered.error.message);
      }
    }

    // Plugin-bundled MCP servers (require explicit enable approval and resolved secrets).
    if (record.mcpServers && record.mcpServers.length > 0) {
      if (!approvedPermissions.includes("mcp.connect")) {
        throw new Error('Plugin MCP servers require "mcp.connect" permission approval.');
      }
      const secrets = options.secrets ?? {};
      for (const server of record.mcpServers) {
        const resolvedConfig = resolvePluginMcpServer(record.id, record.dir, server, secrets);
        const registered = registerCapability({
          owner: record.id,
          name: `mcp-${server.id}`,
          kind: "mcp",
          description: server.description || server.name || `MCP server: ${server.id}`,
          modes: (manifest.modes ?? []) as PluginMode[],
          permissions: ["mcp.connect"],
          data: resolvedConfig,
        });
        if (!registered.ok) throw new Error(registered.error.message);
      }
      registeredMcp = true;
      await invalidateMcpCache().catch(() => undefined);
    }

    if (manifest.ui.length > 0 && manifest.permissions.includes("ui.contribute") && !approvedPermissions.includes("ui.contribute")) {
      throw new Error('Plugin UI contributions require "ui.contribute" permission approval.');
    }
    for (const ui of manifest.ui) {
      const registered = registerCapability({
        owner: record.id,
        name: `ui-${ui.slot}-${ui.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        kind: "ui",
        description: ui.title,
        modes: (manifest.modes ?? []) as PluginMode[],
        permissions: manifest.permissions.includes("ui.contribute")
          ? (["ui.contribute"] as PluginPermission[])
          : [],
        data: ui,
      });
      if (!registered.ok) throw new Error(registered.error.message);
    }

    record.status = "enabled";
    record.enabledAt = new Date().toISOString();
    record.capabilities = listCapabilities({ owner: record.id }).map((c) => c.id);
    record.error = undefined;
    setPluginEnabledFlag(record.id, true);
    await emitPluginEvent("plugin:activated", { pluginId: record.id }).catch(() => undefined);
    return { ok: true, plugin: record };
  } catch (error) {
    // Deterministic rollback: kill the child process + remove everything
    // this enable added. No orphaned processes, no stale registrations.
    await stopPluginProcess(record.id).catch(() => undefined);
    unregisterOwnerCapabilities(record.id);
    removePluginListeners(record.id);
    clearGrantedPermissions(record.id);
    for (const undo of rollback.reverse()) {
      try {
        undo();
      } catch { /* best effort */ }
    }
    unregisterOwnerCapabilities(record.id);
    if (registeredMcp) {
      await invalidateMcpCache().catch(() => undefined);
    }
    record.status = "failed";
    record.error = error instanceof Error ? error.message : String(error);
    record.capabilities = [];
    setPluginEnabledFlag(record.id, false);
    return { ok: false, error: record.error };
  }
}

/** Disable: stop the runner process, unregister contributions, MCP servers,
 *  listeners; grant record cleared; flag off. Deterministic cleanup — no
 *  stale registrations and no orphaned child processes. */
export async function disablePlugin(id: string): Promise<{ ok: boolean; removed: string[] }> {
  const cleanId = id.toLowerCase();
  const record = managed.get(cleanId);
  const hadMcp = listCapabilities({ owner: cleanId, kind: "mcp" }).length > 0;
  const removed: string[] = [];
  await stopPluginProcess(cleanId).catch(() => undefined);
  removed.push(...unregisterOwnerCapabilities(cleanId));
  removePluginListeners(cleanId);
  clearGrantedPermissions(cleanId);
  setPluginEnabledFlag(cleanId, false);
  if (hadMcp) {
    await invalidateMcpCache().catch(() => undefined);
  }
  if (record) {
    record.status = "disabled";
    record.capabilities = [];
    record.error = undefined;
    await emitPluginEvent("plugin:deactivated", { pluginId: record.id }).catch(() => undefined);
  }
  return { ok: true, removed };
}

/** Full removal from the manager (after uninstall deletes files). */
export async function disposePlugin(id: string): Promise<void> {
  await disablePlugin(id);
  managed.delete(id.toLowerCase());
}

/**
 * Discovers installed managed plugins (those carrying an `entry`, `apiVersion`,
 * `mcp`, or any managed capability) across global and project plugin folders
 * so UI and runtime stay in sync after install, uninstall, or app launch.
 */
export async function syncInstalledManagedPlugins(projectRoot?: string): Promise<ManagedPlugin[]> {
  const installed = await discoverPlugins(projectRoot);
  const seenManagedIds = new Set<string>();

  for (const plugin of installed) {
    const rawManifest = plugin.manifest as Record<string, unknown>;
    const caps = Array.isArray(rawManifest.capabilities) ? (rawManifest.capabilities as string[]) : [];
    const hasMcpFile = existsSync(path.join(plugin.dir, "mcp.json")) || existsSync(path.join(plugin.dir, ".mcp.json"));
    const isManaged =
      typeof rawManifest.entry === "string" ||
      typeof rawManifest.apiVersion === "string" ||
      (Array.isArray(rawManifest.mcp) && rawManifest.mcp.length > 0) ||
      hasMcpFile ||
      caps.some((c) => (MANAGED_CAPABILITIES as readonly string[]).includes(c));
    if (!isManaged) continue;

    const rawId =
      typeof rawManifest.id === "string" && rawManifest.id.trim()
        ? rawManifest.id.trim().toLowerCase()
        : typeof rawManifest.name === "string" && rawManifest.name.trim()
          ? rawManifest.name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "")
          : path.basename(plugin.dir).toLowerCase();
    seenManagedIds.add(rawId);

    const existing = managed.get(rawId);
    if (existing && sameDir(existing.dir, plugin.dir) && existing.status === "enabled") {
      continue;
    }
    const prevStatus = existing && sameDir(existing.dir, plugin.dir) ? existing.status : undefined;
    const prevError = existing && sameDir(existing.dir, plugin.dir) ? existing.error : undefined;
    const rec = await discoverExecutablePlugin(plugin.dir);
    seenManagedIds.add(rec.id);
    if (rec.status === "discovered") {
      if (prevStatus === "disabled") rec.status = "disabled";
      else if (prevStatus === "failed" && prevError) {
        rec.status = "failed";
        rec.error = prevError;
      }
    }
  }

  // Prune stale non-enabled managed entries whose install dirs under global/project roots disappeared.
  const gRoot = path.resolve(globalPluginsDir());
  const pRoot = projectRoot ? path.resolve(pluginsDir(projectRoot)) : null;
  const cmp = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const underPluginRoots = (dir: string) => {
    const d = cmp(path.resolve(dir));
    const inGlobal = d.startsWith(cmp(gRoot) + path.sep);
    const inProject = pRoot ? d.startsWith(cmp(pRoot) + path.sep) : false;
    return inGlobal || inProject;
  };
  for (const [id, rec] of [...managed.entries()]) {
    if (rec.status !== "enabled" && !seenManagedIds.has(id) && underPluginRoots(rec.dir) && !existsSync(rec.dir)) {
      managed.delete(id);
    }
  }

  return listManagedPlugins();
}

/**
 * Restores persisted enabled state, approved permissions, and encrypted
 * secrets on startup. If an updated plugin added unapproved permissions or a
 * required secret is missing, enable fails safely without auto-escalating.
 */
export async function hydratePersistedPlugins(appVersion: string, projectRoot?: string): Promise<void> {
  await syncInstalledManagedPlugins(projectRoot);
  const persisted = await getPersistedPluginStates().catch(() => ({}));
  for (const [id, state] of Object.entries(persisted)) {
    if (!state?.enabled) continue;
    const record = getManagedPlugin(id);
    if (!record || !record.manifest) continue;
    if (record.status === "enabled") continue;
    await enablePlugin({
      id: record.id,
      appVersion,
      approvedPermissions: (state.approvedPermissions || []) as PluginPermission[],
      secrets: state.secrets,
      projectRoot,
    }).catch(() => undefined);
  }
}

/** Mode-scoped query helper for the agent runtime. */
export function pluginAppliesToModeStrict(manifest: ValidatedPluginManifest, mode: PluginMode): boolean {
  return manifestAppliesToMode(manifest, mode);
}

/** Test helper: reset manager state. Stops any running plugin processes. */
export function clearManagedPlugins(): void {
  managed.clear();
  enabledFlags.clear();
  // Fire-and-forget: tests that need the kill completed await
  // stopAllPluginProcesses() from plugin-process-host.js explicitly.
  void stopAllPluginProcesses().catch(() => undefined);
}

async function defaultReadFile(file: string): Promise<string> {
  const { promises: fs } = await import("node:fs");
  // `dir/manifest.json` joined by caller with forward slash; normalize here.
  return fs.readFile(file.replace(/[/\\]+/g, "/").replace(/^\.\//, ""), "utf8").catch(async () => {
    // Fall back to path resolution for absolute dirs.
    const pathMod = await import("node:path");
    return fs.readFile(pathMod.resolve(file), "utf8");
  });
}

// Re-export so agent wiring can subscribe without importing internals.
export { onPluginEvent };

/**
 * Queries enabled out-of-process plugins for dynamic prompt context (Pi-style context injection).
 * Safe, isolated, and bounded by timeout so plugins never hang the agent loop.
 */
export async function collectDynamicPluginContext(context: {
  mode: PluginMode;
  projectRoot?: string;
}): Promise<string> {
  const sections: string[] = [];
  const caps = listCapabilities({ kind: "service", mode: context.mode });
  const contextCaps = caps.filter((c) => (c.data as Record<string, unknown> | undefined)?.type === "context-provider");

  for (const cap of contextCaps) {
    const pluginId = cap.owner;
    const cpData = cap.data as { name: string };
    const live = getPluginProcess(pluginId);
    if (!live || !live.alive) continue;
    try {
      const text = await live.callContextProvider(cpData.name, context, 3000);
      if (text && text.trim()) {
        sections.push(`### Plugin Context (${pluginId}/${cpData.name}):\n${text.trim()}`);
      }
    } catch {
      // Best effort: context providers never fail or block agent runs
    }
  }
  return sections.join("\n\n");
}
