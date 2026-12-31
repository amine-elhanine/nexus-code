// Legacy agent settings + app settings + notebook parser config routes.

import { ipcMain } from "electron";
import {
  getAppSettings, getSearchConfig, saveSearchConfig, getNotebookParserConfig, isMaskedSecret, saveAppSettings, saveNotebookParserConfig,
} from "../store.js";
import type { AgentSettings } from "../agent-types.js";
import { assertPayload, AgentSettingsSaveSchema, AppSettingsSaveSchema, NotebookParserSaveSchema, SandboxConfigSaveSchema, ExecutionBackendSaveSchema, SearchConfigSaveSchema } from "./schemas.js";
import { normalizeExecutionBackendConfig, validateExecutionBackendConfig } from "../execution-backends.js";
import { sanitizeAppSettingsForRenderer } from "../security-sanitizers.js";
import type { MainIpcContext } from "./context.js";

export { sanitizeAppSettingsForRenderer };

export function registerSettingsRoutes(
  ctx: MainIpcContext,
  options: { onAppSettingsSaved?: (settings: Awaited<ReturnType<typeof getAppSettings>>) => void | Promise<void> } = {},
): void {
  ipcMain.handle("settings:get", () => {
    const settings = ctx.settings.get();
    return { ...settings, apiKey: settings.apiKey ? "********" : "" };
  });
  ipcMain.handle("settings:save", (_event, next: AgentSettings) => {
    assertPayload(AgentSettingsSaveSchema, next, "settings:save");
    const { apiKey, ...rest } = next;
    const settings = ctx.settings.get();
    // A masked round-trip means "keep the stored key" — deleting it here used
    // to wipe the key on any unrelated settings change.
    ctx.settings.set({ ...settings, ...rest, ...(isMaskedSecret(apiKey) ? {} : { apiKey }) });
    const saved = ctx.settings.get();
    return { ...saved, apiKey: saved.apiKey ? "********" : "" };
  });
  ipcMain.handle("app-settings:get", async () => {
    return sanitizeAppSettingsForRenderer(await getAppSettings());
  });
  // Search backend config: keys return MASKED (never the plaintext), saves
  // skip masked values so a re-save of untouched fields keeps the sealed key.
  ipcMain.handle("search-config:get", async () => {
    const config = await getSearchConfig();
    return {
      backend: config.backend,
      searxngBaseUrl: config.searxngBaseUrl,
      hasTavilyKey: Boolean(config.tavilyKey),
      hasBraveKey: Boolean(config.braveKey),
      hasExaKey: Boolean(config.exaKey),
    };
  });
  ipcMain.handle("search-config:save", async (_event, input: { backend?: string; tavilyKey?: string | null; braveKey?: string | null; exaKey?: string | null; searxngBaseUrl?: string | null }) => {
    assertPayload(SearchConfigSaveSchema, input, "search-config:save");
    const BACKENDS = new Set(["auto", "tavily", "brave", "exa", "searxng", "ddg"]);
    const backend = BACKENDS.has(String(input.backend)) ? (input.backend as any) : undefined;
    const unmask = (value?: string | null) => (isMaskedSecret(value as string) ? undefined : value);
    await saveSearchConfig({
      backend,
      tavilyKey: unmask(input.tavilyKey),
      braveKey: unmask(input.braveKey),
      exaKey: unmask(input.exaKey),
      searxngBaseUrl: input.searxngBaseUrl,
    });
    const saved = await getSearchConfig();
    return {
      backend: saved.backend,
      searxngBaseUrl: saved.searxngBaseUrl,
      hasTavilyKey: Boolean(saved.tavilyKey),
      hasBraveKey: Boolean(saved.braveKey),
      hasExaKey: Boolean(saved.exaKey),
    };
  });
  ipcMain.handle("app-settings:save", async (_event, input: Parameters<typeof saveAppSettings>[0]) => {
    assertPayload(AppSettingsSaveSchema, input, "app-settings:save");
    let nextInput = input;
    if (input && typeof input === "object" && input.executionBackend !== undefined) {
      const normalizedExec = normalizeExecutionBackendConfig(input.executionBackend);
      const validation = validateExecutionBackendConfig(normalizedExec);
      if (!validation.ok) {
        throw new Error(validation.error || "Invalid execution backend configuration.");
      }
      nextInput = { ...input, executionBackend: normalizedExec };
    }
    const saved = await saveAppSettings(nextInput);
    if (options.onAppSettingsSaved) {
      await Promise.resolve(options.onAppSettingsSaved(saved)).catch(() => undefined);
    }
    return sanitizeAppSettingsForRenderer(saved);
  });
  ipcMain.handle("sandbox-config:get", async () => {
    const appSettings = await getAppSettings();
    const raw = appSettings.commandSandbox;
    const commandSandbox = raw === "strict" ? "strict" : raw === "auto" ? "auto" : "off";
    return { commandSandbox, platform: process.platform };
  });
  ipcMain.handle("sandbox-config:save", async (_event, input: { commandSandbox: "off" | "auto" | "strict" }) => {
    assertPayload(SandboxConfigSaveSchema, input, "sandbox-config:save");
    return sanitizeAppSettingsForRenderer(await saveAppSettings({ commandSandbox: input.commandSandbox }));
  });
  ipcMain.handle("execution-backend:get", async () => {
    const appSettings = await getAppSettings();
    return { executionBackend: normalizeExecutionBackendConfig(appSettings.executionBackend), platform: process.platform };
  });
  ipcMain.handle("execution-backend:save", async (_event, input: Parameters<typeof normalizeExecutionBackendConfig>[0]) => {
    assertPayload(ExecutionBackendSaveSchema, input, "execution-backend:save");
    const config = normalizeExecutionBackendConfig(input);
    const validation = validateExecutionBackendConfig(config);
    if (!validation.ok) throw new Error(validation.error || "Invalid execution backend configuration.");
    await saveAppSettings({ executionBackend: config });
    return { executionBackend: config };
  });
  ipcMain.handle("notebook:parser:get", async () => {
    const config = await getNotebookParserConfig();
    return { ...config, apiKey: config.apiKey ? "********" : "" };
  });
  ipcMain.handle("notebook:parser:save", async (_event, input: Parameters<typeof saveNotebookParserConfig>[0]) => {
    assertPayload(NotebookParserSaveSchema, input, "notebook:parser:save");
    const existing = await getNotebookParserConfig();
    const config = await saveNotebookParserConfig({ ...input, apiKey: isMaskedSecret(input.apiKey) ? existing.apiKey : input.apiKey });
    return { ...config, apiKey: config.apiKey ? "********" : "" };
  });
}
