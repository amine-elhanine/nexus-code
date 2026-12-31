// Provider + MCP IPC routes. The renderer never holds real API keys — every
// read path returns masked keys, and write paths treat masked round-trips
// as "keep the stored key".

import { ipcMain } from "electron";
import { autoDiscoverModelContextWindow, autoDiscoverModelEfforts, discoverModelEfforts, fetchRemoteModels, getProviderSeed, resolveModelContextWindow, resolveModelEfforts, resolveModelMaxOutput, PROVIDERS } from "../providers.js";
import {
  createProviderConnection, isMaskedSecret, listMcpServers, listMcpServersMasked, listProviders, maskMcpServers, removeMcpServer,
  removeProvider, removeProviderModel, SECRET_MASK, setProviderEnabled, updateProviderConnection, updateProviderKey,
  upsertMcpServer, addProviderModels, updateProviderModel,
  type ChatEndpointKind, type McpServerConfig, type ProviderConfig,
} from "../store.js";
import { invalidateMcpCache, testMcpServer } from "../mcp-service.js";
import { classifyCommand } from "../permissions.js";
import { requestCommandApproval } from "../approval-service.js";
import {
  assertPayload, ProviderCreateSchema, ProviderUpdateMetaSchema, ProviderUpdateKeySchema, ProviderSetEnabledSchema,
  ProviderModelsAddSchema, ProviderModelsUpdateSchema, ProviderModelDetectSchema, ProviderModelsRemoveSchema,
  ProviderRemoveSchema, ProviderFetchModelsSchema, McpSaveSchema, McpTestSchema, McpRemoveSchema,
} from "./schemas.js";
import type { MainIpcContext } from "./context.js";

const maskProviders = (list: ProviderConfig[]) => list.map((provider) => ({ ...provider, apiKey: provider.apiKey ? "********" : "" }));
const discoveredMetadataKeys = new Set<string>();

export function registerProviderRoutes(_ctx: MainIpcContext): void {
  ipcMain.handle("providers:definitions", () => PROVIDERS);
  ipcMain.handle("providers:list", async () => {
    const list = await listProviders();
    // Non-blocking background fill for models missing metadata entries,
    // deduplicated per providerId:model so repeated UI polls never spawn
    // discovery storms. Only MISSING fields are filled — stored metadata is
    // never overwritten, and the generic 128k fallback is not persisted as if
    // it had been detected (the UI resolver already falls back to it).
    for (const p of list) {
      if (!p.models || !p.models.length) continue;
      const missing = p.models.filter((m) => {
        const needsEfforts = p.modelEfforts?.[m] === undefined;
        const needsCtx = p.modelContextWindows?.[m] === undefined;
        if (!needsEfforts && !needsCtx) return false;
        const key = `${p.id}::${m}`;
        if (discoveredMetadataKeys.has(key)) return false;
        discoveredMetadataKeys.add(key);
        return true;
      });
      if (missing.length > 0) {
        setTimeout(async () => {
          for (const m of missing) {
            try {
              const patch: { efforts?: string[]; contextWindow?: number; maxOutput?: number } = {};
              if (p.modelEfforts?.[m] === undefined) {
                const discovered = await discoverModelEfforts(p, m);
                if (discovered.efforts.length || discovered.source !== "fallback") {
                  patch.efforts = discovered.efforts;
                }
              }
              if (p.modelContextWindows?.[m] === undefined) {
                const ctx = await autoDiscoverModelContextWindow(p, m);
                const confident = ctx.source !== "fallback" || ctx.contextWindow !== 128_000;
                if (confident && ctx.contextWindow) patch.contextWindow = ctx.contextWindow;
                if (confident && ctx.maxOutput && p.modelMaxOutputs?.[m] === undefined) patch.maxOutput = ctx.maxOutput;
              }
              if (Object.keys(patch).length > 0) {
                await updateProviderModel(p.id, m, patch);
              }
            } catch {
              // Best-effort metadata discovery failure during background fill; keep key marked for this session
            }
          }
        }, 100);
      }
    }
    return maskProviders(list);
  });
  // Granular provider CRUD: the renderer never sends (or holds) the real key
  // except through provider:updateKey, and model edits cannot touch it.
  // A preconfigured provider is seeded from the catalog (default base URL,
  // curated models + known metadata) so pick-provider → paste-key → connect
  // yields a usable connection; the user can still add/remove any model.
  ipcMain.handle("provider:create", async (_event, input: { provider: string; label: string; apiKey: string; baseUrl?: string; models?: string[] }) => {
    assertPayload(ProviderCreateSchema, input, "provider:create");
    const def = PROVIDERS.find((d) => d.id === input.provider);
    const seed = def && input.provider !== "custom" ? getProviderSeed(def) : null;
    const created = await createProviderConnection({
      provider: input.provider,
      label: input.label || def?.label || "Provider",
      apiKey: input.apiKey,
      baseUrl: input.baseUrl?.trim() || def?.defaultBaseUrl,
      models: input.models !== undefined ? input.models : seed?.models ?? [],
      modelEfforts: seed?.modelEfforts,
      modelContextWindows: seed?.modelContextWindows,
      modelMaxOutputs: seed?.modelMaxOutputs,
    });
    return maskProviders([created])[0];
  });
  ipcMain.handle("provider:updateMeta", async (_event, providerId: string, patch: { label?: string; baseUrl?: string }) => {
    assertPayload(ProviderUpdateMetaSchema, patch, "provider:updateMeta");
    return maskProviders([await updateProviderConnection(providerId, patch)])[0];
  });
  ipcMain.handle("provider:updateKey", async (_event, providerId: string, apiKey: string) => {
    assertPayload(ProviderUpdateKeySchema, [providerId, apiKey], "provider:updateKey");
    return maskProviders([await updateProviderKey(providerId, apiKey)])[0];
  });
  ipcMain.handle("provider:setEnabled", async (_event, providerId: string, enabled: boolean) => {
    assertPayload(ProviderSetEnabledSchema, [providerId, enabled], "provider:setEnabled");
    return maskProviders([await setProviderEnabled(providerId, enabled)])[0];
  });
  ipcMain.handle("provider:models:add", async (_event, providerId: string, models: string[], efforts?: Record<string, string[]>, asSupervisor?: boolean) => {
    assertPayload(ProviderModelsAddSchema, [providerId, models, efforts, asSupervisor], "provider:models:add");
    const rawProviders = await listProviders();
    const stored = rawProviders.find((p) => p.id === providerId);
    const resolvedEfforts: Record<string, string[]> = { ...(efforts || {}) };
    const resolvedContexts: Record<string, number> = {};
    const resolvedMaxOutputs: Record<string, number> = {};
    if (stored) {
      for (const m of models) {
        if (!resolvedEfforts[m]) {
          try {
            const discovered = await discoverModelEfforts(stored, m);
            if (discovered.efforts.length || discovered.source !== "fallback") {
              resolvedEfforts[m] = discovered.efforts;
            }
          } catch {
            const fallback = resolveModelEfforts(stored.provider, m, stored);
            if (fallback.length) resolvedEfforts[m] = fallback;
          }
        }
        try {
          const ctx = await autoDiscoverModelContextWindow(stored, m);
          // Never bake the generic 128k fallback into the stored model: leave
          // it unset so a later catalog/endpoint refresh can still fill it.
          const confident = ctx.source !== "fallback" || ctx.contextWindow !== 128_000;
          if (confident && ctx?.contextWindow) resolvedContexts[m] = ctx.contextWindow;
          if (confident && ctx?.maxOutput) resolvedMaxOutputs[m] = ctx.maxOutput;
        } catch {
          const fallbackCtx = resolveModelContextWindow(stored.provider, m, stored);
          if (fallbackCtx && fallbackCtx !== 128_000) resolvedContexts[m] = fallbackCtx;
        }
      }
    }
    return maskProviders([await addProviderModels(providerId, models, resolvedEfforts, resolvedContexts, resolvedMaxOutputs, asSupervisor)])[0];
  });
  ipcMain.handle("provider:models:update", async (_event, providerId: string, model: string, patch: { newName?: string; endpoint?: "" | ChatEndpointKind; efforts?: string[]; supervisor?: boolean }) => {
    assertPayload(ProviderModelsUpdateSchema, [providerId, model, patch], "provider:models:update");
    if (patch.newName && !patch.efforts) {
      const rawProviders = await listProviders();
      const stored = rawProviders.find((p) => p.id === providerId);
      if (stored) {
        try {
          const detected = await autoDiscoverModelEfforts(stored, patch.newName);
          if (detected && detected.length) {
            patch.efforts = detected;
          }
        } catch {
          const fallback = resolveModelEfforts(stored.provider, patch.newName, stored);
          if (fallback.length) patch.efforts = fallback;
        }
      }
    }
    return maskProviders([await updateProviderModel(providerId, model, patch)])[0];
  });
  ipcMain.handle("provider:model:detect-context", async (_event, providerId: string, model: string) => {
    assertPayload(ProviderModelDetectSchema, [providerId, model], "provider:model:detect");
    const rawProviders = await listProviders();
    const stored = rawProviders.find((p) => p.id === providerId);
    if (!stored) return { contextWindow: 128_000, source: "fallback" };
    try {
      const detected = await autoDiscoverModelContextWindow(stored, model);
      const confident = detected.source !== "fallback" || detected.contextWindow !== 128_000;
      // Only persist a real detection — never bake the generic 128k fallback
      // into the stored model (it would out-rank every later catalog/endpoint
      // refresh, and the UI resolver already falls back to 128k on its own).
      if (confident) {
        await updateProviderModel(providerId, model, {
          contextWindow: detected.contextWindow,
          maxOutput: detected.maxOutput,
        });
      }
      return detected;
    } catch {
      const fallback = resolveModelContextWindow(stored.provider, model, stored);
      const maxOutput = resolveModelMaxOutput(stored.provider, model, stored);
      return { contextWindow: fallback, maxOutput, source: "fallback" };
    }
  });
  ipcMain.handle("provider:model:detect-efforts", async (_event, providerId: string, model: string) => {
    assertPayload(ProviderModelDetectSchema, [providerId, model], "provider:model:detect");
    const rawProviders = await listProviders();
    const stored = rawProviders.find((p) => p.id === providerId);
    if (!stored) return [];
    try {
      const discovered = await discoverModelEfforts(stored, model);
      const hasStored = stored.modelEfforts?.[model] !== undefined;
      if (discovered.efforts.length || discovered.source !== "fallback" || !hasStored) {
        await updateProviderModel(providerId, model, { efforts: discovered.efforts });
      }
      return discovered.efforts;
    } catch {
      const fallback = resolveModelEfforts(stored.provider, model, stored);
      if (fallback.length) {
        await updateProviderModel(providerId, model, { efforts: fallback });
      }
      return fallback;
    }
  });
  ipcMain.handle("provider:models:remove", async (_event, providerId: string, model: string) => {
    assertPayload(ProviderModelsRemoveSchema, [providerId, model], "provider:models:remove");
    return maskProviders([await removeProviderModel(providerId, model)])[0];
  });
  ipcMain.handle("provider:remove", async (_event, providerId: string) => {
    assertPayload(ProviderRemoveSchema, [providerId], "provider:remove");
    return maskProviders(await removeProvider(providerId));
  });
  // Model discovery: when the renderer has no key (it never does — only a
  // mask), the server resolves the STORED key for the given provider, ONLY
  // when the requested baseUrl matches the stored provider's origin so a
  // compromised renderer cannot exfiltrate stored keys to an arbitrary host.
  ipcMain.handle("providers:fetch-models", async (_event, input: { providerId?: string; baseUrl?: string; apiKey?: string }) => {
    assertPayload(ProviderFetchModelsSchema, input, "providers:fetch-models");
    let apiKey = (input?.apiKey || "").trim();
    let targetBaseUrl = (input?.baseUrl || "").trim();
    if ((!apiKey || isMaskedSecret(apiKey)) && input?.providerId) {
      const stored = (await listProviders()).find((provider) => provider.id === input.providerId);
      if (stored?.apiKey) {
        const providerDef = PROVIDERS.find((def) => def.id === stored.provider);
        const builtinDefaultBases: Record<string, string> = {
          openai: "https://api.openai.com",
          anthropic: "https://api.anthropic.com",
          google: "https://generativelanguage.googleapis.com",
          gemini: "https://generativelanguage.googleapis.com",
        };
        const expectedBase = (stored.baseUrl || providerDef?.defaultBaseUrl || builtinDefaultBases[stored.provider] || "").trim();
        if (!targetBaseUrl) {
          targetBaseUrl = expectedBase;
        } else if (expectedBase) {
          let requestedOrigin = "";
          let expectedOrigin = "";
          try {
            requestedOrigin = new URL(targetBaseUrl).origin;
            expectedOrigin = new URL(expectedBase).origin;
          } catch {
            throw new Error("Invalid base URL for model discovery.");
          }
          if (requestedOrigin !== expectedOrigin) {
            throw new Error("Refusing to send stored API key to a different base URL origin.");
          }
        } else {
          throw new Error("Refusing to send stored API key to an unverified base URL.");
        }
        apiKey = stored.apiKey;
      }
    }
    return fetchRemoteModels(targetBaseUrl, apiKey);
  });

  ipcMain.handle("mcp:list", async () => listMcpServersMasked());
  ipcMain.handle("mcp:save", async (_event, input: Omit<McpServerConfig, "id"> & { id?: string }) => {
    assertPayload(McpSaveSchema, input, "mcp:save");
    return maskMcpServers(await upsertMcpServer(input));
  });
  ipcMain.handle("mcp:remove", async (_event, serverId: string) => {
    assertPayload(McpRemoveSchema, [serverId], "mcp:remove");
    return maskMcpServers(await removeMcpServer(serverId));
  });
  ipcMain.handle("mcp:test", async (_event, input: Omit<McpServerConfig, "id" | "enabled"> & { id?: string }) => {
    assertPayload(McpTestSchema, input, "mcp:test");
    const hasMasked = (map?: Record<string, string>) =>
      Object.values(map ?? {}).some((v) => typeof v === "string" && (v === SECRET_MASK || v.includes(SECRET_MASK)));
    let resolvedInput: Omit<McpServerConfig, "id" | "enabled"> = input;
    if (hasMasked(input.headers) || hasMasked(input.env)) {
      const existing = input.id ? (await listMcpServers()).find((s) => s.id === input.id) : undefined;
      if (!existing) {
        throw new Error("Re-enter masked MCP secrets before testing an unsaved server.");
      }
      if (input.transport !== "stdio") {
        let sameOrigin = false;
        try {
          sameOrigin = existing.transport !== "stdio"
            && Boolean(input.url?.trim())
            && Boolean(existing.url?.trim())
            && new URL(input.url!).origin === new URL(existing.url!).origin;
        } catch {
          sameOrigin = false;
        }
        if (!sameOrigin) {
          throw new Error("Masked MCP header secrets cannot be reused after changing the server URL origin. Re-enter the headers.");
        }
      } else {
        const normArgs = (args?: string[]) => (args ?? []).map((a) => a.trim()).filter(Boolean);
        const inputArgs = normArgs(input.args);
        const existingArgs = normArgs(existing.args);
        const sameCommand = existing.transport === "stdio"
          && (input.command?.trim() || "") === (existing.command?.trim() || "")
          && inputArgs.length === existingArgs.length
          && inputArgs.every((a, i) => a === existingArgs[i]);
        if (!sameCommand) {
          throw new Error("Masked MCP environment secrets cannot be reused after changing the command or arguments. Re-enter the environment variables.");
        }
      }
      const resolveMap = (incoming?: Record<string, string>, stored?: Record<string, string>) => {
        if (!incoming) return incoming;
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(incoming)) {
          if (typeof v === "string" && (v === SECRET_MASK || v.includes(SECRET_MASK))) {
            if (stored?.[k] === undefined) {
              throw new Error(`Masked MCP secret "${k}" has no saved value. Re-enter it before testing.`);
            }
            out[k] = stored[k];
          } else {
            out[k] = v;
          }
        }
        return out;
      };
      resolvedInput = {
        ...input,
        headers: input.transport !== "stdio" ? resolveMap(input.headers, existing.headers) : input.headers,
        env: input.transport === "stdio" ? resolveMap(input.env, existing.env) : input.env,
      };
    }
    if (resolvedInput.transport === "stdio" && resolvedInput.command) {
      const cmd = [resolvedInput.command, ...(resolvedInput.args || [])].join(" ").trim();
      if (classifyCommand(cmd) === "deny") {
        throw new Error("Blocked by safety policy: MCP stdio command is not permitted.");
      }
      const decision = await requestCommandApproval({
        approvalKey: `mcp-test:${cmd}`,
        command: cmd,
        cwd: process.cwd(),
        reason: "Testing a stdio MCP server executes a local command.",
      });
      if (decision === "deny") {
        throw new Error("MCP server test cancelled: command execution not approved.");
      }
    }
    const result = await testMcpServer(resolvedInput, { interactiveOAuth: true });
    if (result.ok) await invalidateMcpCache();
    return result;
  });
}
