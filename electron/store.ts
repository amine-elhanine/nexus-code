import { existsSync, promises as fs } from "node:fs";
import { writeFileAtomic } from "./atomic-write.js";
import crypto from "node:crypto";
import path from "node:path";
import { createRequire } from "node:module";
import { uid } from "./uid.js";
import type { ScheduledJobRecord } from "./scheduled-jobs-types.js";
import type { ChannelConfig, GatewayBindings } from "./channel-types.js";
import type { ExecutionBackendConfig } from "./execution-backends.js";
import { resolveActiveProfileDir } from "./profiles-service.js";

// Lazy Electron access (plain-node safe for unit tests): under node,
// require("electron") resolves to the binary path string, so all property
// access falls back gracefully. Under Electron this returns the full API.
const electronRequire = createRequire(import.meta.url);
type ElectronShim = {
  app?: { getPath: (name: string) => string };
  safeStorage?: { isEncryptionAvailable?: () => boolean; encryptString: (value: string) => Buffer; decryptString: (buffer: Buffer) => string };
};
function electronMod(): ElectronShim {
  if (electronShimForTesting) return electronShimForTesting;
  try {
    const mod = electronRequire("electron") as unknown;
    if (mod && typeof mod === "object") return mod as ElectronShim;
    return {};
  } catch {
    return {};
  }
}
let electronShimForTesting: ElectronShim | null = null;
/** Unit-test hook: inject a fake electron module (e.g. a working safeStorage). */
export function setElectronShimForTesting(shim: ElectronShim | null) {
  electronShimForTesting = shim;
}

import type { SubagentItem } from "./subagent-service.js";

export type ProviderConfig = { id: string; label: string; provider: string; apiKey: string; baseUrl?: string; models: string[]; supervisorModels?: string[]; modelEndpoints?: Partial<Record<string, ChatEndpointKind>>; modelEfforts?: Partial<Record<string, string[]>>; modelContextWindows?: Partial<Record<string, number>>; modelMaxOutputs?: Partial<Record<string, number>>; /** Disabled connections stay configured but disappear from the session model pickers. */ enabled?: boolean; /** Set when the stored key could not be read on this machine (ciphertext undecryptable or OS credential store missing). Never persisted. */ keyNeedsReentry?: boolean; /** Why the stored key could not be read: "cross-machine" (encrypted on another machine/profile) or "vault-unavailable" (no OS credential store here). Never persisted. */ keyNeedsReentryReason?: "cross-machine" | "vault-unavailable" };
// Wire protocol a model speaks. Providers default to chat completions,
// except Anthropic-native which defaults to messages. A per-model entry
// overrides the default — e.g. gateways like OpenCode Zen serve different
// models on /chat/completions, /responses and /messages behind one key.
export type ChatEndpointKind = "chat" | "responses" | "messages";
// Standalone embedding endpoints for Notebook RAG, independent of chat
// providers: each has its own base URL, API key and embedding model list.
export type EmbeddingEndpointKind = "openai" | "ollama" | "gemini" | "cohere";
export type EmbeddingProviderConfig = { id: string; name: string; kind: EmbeddingEndpointKind; baseUrl?: string; apiKey: string; models: string[] };
export type McpTransport = "stdio" | "http" | "sse";
export type McpServerConfig = { id: string; name: string; enabled: boolean; transport: McpTransport; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> };
export type SkillsConfig = { enabled: boolean };
export type HooksConfig = { enabled: boolean };
export type RulesConfig = { enabled: boolean };
export type SearchBackend = "auto" | "tavily" | "brave" | "exa" | "searxng" | "ddg";
export type HomeLayoutVisuals = "auto" | "rich" | "simple";
export type SupervisorTrigger = "adaptive" | "always";

export type AppSettings = {
  browserHeadless?: boolean;
  /** Opt-in edit approval for Code runs: "ask" gates every file mutation behind the approval UI. */
  editPolicy?: "auto" | "ask";
  /** Home Intelligent UI layout preference: "auto" (adaptive), "rich" (interactive UI first), or "simple" (plain prose). */
  homeLayoutVisuals?: HomeLayoutVisuals;
  /** Supervisor (Orchestrator) mode settings for pairing a stronger planner/reviewer with a faster worker model. */
  supervisorEnabled?: boolean;
  supervisorProviderId?: string;
  supervisorModel?: string;
  supervisorEffort?: string;
  supervisorTrigger?: SupervisorTrigger;
  /** Web search backend for the web_search tool. "auto" = first configured API key, else DDG. */
  searchBackend?: SearchBackend;
  /** OS-level command sandbox for agent shell runs. "auto" = macOS sandbox-exec / Linux bwrap when available; Windows degrades to env scoping. */
  commandSandbox?: "off" | "auto" | "strict";
  /** Where agent shell commands execute: local shell (default), a per-run Docker container, or SSH. */
  executionBackend?: ExecutionBackendConfig;
  searchSearxngBaseUrl?: string;
  /** safeStorage-sealed API keys (ENCRYPTED_PREFIX values). */
  searchApiKeys?: Partial<Record<"tavily" | "brave" | "exa", string>>;
  notebookRerankEnabled?: boolean;
  notebookRerankProviderId?: string;
  notebookRerankModel?: string;
  notebookVisionEnabled?: boolean;
  notebookVisionProviderId?: string;
  notebookVisionModel?: string;
  theme?: string;
  /** Keep the app (and its scheduled tasks) running in the system tray after the window closes. */
  runInBackground?: boolean;
  /** Optional Chrome DevTools Protocol URL (e.g. http://127.0.0.1:9222) for attaching to user's Chrome/Edge. */
  browserCdpUrl?: string;
  /** OpenAI-compatible HTTP API server (default loopback 127.0.0.1:8787). */
  apiServerEnabled?: boolean;
  apiServerPort?: number;
  /** Approval mode: "manual" (default) or "smart" (fast LLM risk triage on ambiguous commands). */
  approvalMode?: "manual" | "smart";
  /** Active model selected in the Nexus UI — used as the default for gateway/scheduled runs without overrides. */
  defaultProviderId?: string;
  defaultModel?: string;
  defaultEffort?: string;
  /** Voice dictation (STT) and Voice Mode (TTS) settings. */
  voiceSttProviderId?: string;
  voiceSttModel?: string;
  voiceTtsProviderId?: string;
  voiceTtsModel?: string;
  voiceTtsVoice?: string;
  voiceLanguage?: string;
  voiceAutoSend?: boolean;
  /** Pluggable long-term memory provider (built-in local, Honcho, or Mem0). */
  memoryProvider?: {
    kind: "builtin" | "honcho" | "mem0";
    baseUrl?: string;
    apiKey?: string;
    workspaceId?: string;
    userId?: string;
  };
};
export type PluginRegistryEntry = {
  id: string;
  name: string;
  description?: string;
  version?: string;
  author?: string;
  /** HTTPS URL to a .zip bundle, or a local folder for the developer catalog. */
  source: string;
  capabilities?: string[];
  icon?: string;
  /** Agent modes that may use this plugin ([] / omitted = all modes). */
  modes?: string[];
};
export type PluginRegistryConfig = {
  registryUrl?: string;
  developerCatalog?: PluginRegistryEntry[];
  /** Optional local folder: every subfolder with a manifest.json is listed
   * automatically without per-plugin registration. */
  devRoot?: string;
};
/** The official catalog lives alongside Nexus source so maintainers can ship
 * plugin bundles and their registry in one GitHub repository. */
export const DEFAULT_PLUGIN_REGISTRY_URL = "https://raw.githubusercontent.com/amine-elhanine/nexus-code/main/registry.json";
export type PersistedPluginState = {
  enabled: boolean;
  approvedPermissions: string[];
  secrets?: Record<string, string>;
  approvedAt?: string;
};
export type NotebookParserConfig = {
  provider: "local" | "llamaparse";
  enabled: boolean;
  apiKey: string;
  baseUrl: string;
  tier: "fast" | "cost_effective" | "agentic" | "agentic_plus";
  version: string;
  timeoutSeconds: number;
};
export type ProjectRecord = { id: string; name: string; root: string; createdAt: string; updatedAt: string; memory: string; /** Agent-recorded durable facts (home-memory markdown format). Optional so pre-facts snapshots load cleanly. */ facts?: string; sessions: SessionRecord[] };
export type AgentUsage = { inputTokens: number; outputTokens: number; totalTokens: number; estimatedCost: number | null; /** Prompt-cache totals for the run (provider-reported when available). */ cacheReadTokens?: number; cacheCreationTokens?: number };
export type ChatAttachment = { url: string; name: string; mimeType: string; size: number };
export type SessionBranchVariant = { id: string; createdAt: string; messages: SessionRecord["messages"] };
export type SessionBranchGroup = { allVariants: SessionBranchVariant[]; activeIdx: number };
/** Surface that created a session — desktop is the implicit default for
 *  pre-existing records. Scheduled/CLI/gateway runs are tagged so the UI and
 *  analytics can tell unattended work apart. */
export type SessionOrigin = "desktop" | "cli" | "gateway" | "scheduler";
export type SessionRecord = { id: string; title: string; createdAt: string; updatedAt: string; memory: string; checkpointId?: string; checkpointIds?: string[]; usage?: AgentUsage; branches?: Record<string, SessionBranchGroup>; origin?: SessionOrigin; messages: Array<{ role: "user" | "assistant" | "event"; text: string; images?: string[]; attachments?: ChatAttachment[]; kind?: "status" | "tool" | "token" | "assistant" | "plan" | "error" | "usage" | "context" | "subagent" | "artifact" | "thinking" | "stream-reset"; createdAt: string; plan?: Array<{ content: string; status: "pending" | "in_progress" | "completed" }>; usage?: AgentUsage; context?: { usedTokens: number; contextWindow: number; compactionThreshold: number; estimated: boolean; providerId?: string; model?: string }; subagent?: SubagentItem; artifact?: unknown; detail?: string; userFeedback?: "up" | "down" }>; model?: { providerId: string; model: string; effort?: string } };
export type ConnectedAppRecord = { connected: boolean; connectedAt?: string };
/** A file/resource opened inside an app plugin's right-sidebar workspace, scoped to a session. */
export type AppResourceRecord = {
  id: string;
  appId: string;
  sessionId: string;
  name: string;
  originalPath: string;
  storedPath: string;
  imported: boolean;
  /** Mode the resource was opened from (home/code/notebook). */
  mode?: string;
  active?: boolean;
  size?: number;
  openedAt: string;
  updatedAt: string;
};
type PersistedState = { stateVersion?: number; projects: ProjectRecord[]; providers: ProviderConfig[]; embeddingProviders?: EmbeddingProviderConfig[]; mcpServers?: McpServerConfig[]; skills?: SkillsConfig; hooks?: HooksConfig; trustedHookHashes?: Record<string, string>; rules?: RulesConfig; appSettings?: AppSettings; pluginRegistry?: PluginRegistryConfig; pluginStates?: Record<string, PersistedPluginState>; connectedApps?: Record<string, ConnectedAppRecord>; appPluginModes?: Record<string, string[]>; sessionResources?: Record<string, AppResourceRecord[]>; notebookParser?: NotebookParserConfig; homeSessions?: SessionRecord[]; homeMemory?: string; scheduledJobs?: ScheduledJobRecord[]; channels?: ChannelConfig[]; gatewayBindings?: GatewayBindings };

let cache: PersistedState | null = null;

export function appBaseUserData(): string {
  const app = electronMod().app;
  return app?.getPath ? app.getPath("userData") : path.join(process.env.APPDATA || process.cwd(), "nexus");
}

export function activeProfileDir(): string {
  return resolveActiveProfileDir(appBaseUserData());
}

export function resetStoreCache(): void {
  cache = null;
  messageCache.clear();
  branchCache.clear();
  failedCiphertext.clear();
}

function statePath() {
  return path.join(activeProfileDir(), "nexus-state.json");
}

function candidateStatePaths(): string[] {
  const target = statePath();
  const baseDir = path.resolve(appBaseUserData());
  const profileDir = path.resolve(activeProfileDir());
  if (profileDir !== baseDir) {
    return [target];
  }
  const parent = path.dirname(baseDir);
  const legacy = path.join(parent, "nexus", "nexus-state.json");
  return path.resolve(legacy) === path.resolve(target) ? [target] : [target, legacy];
}

// API keys are encrypted at rest with the OS credential store (DPAPI on Windows,
// Keychain on macOS, libsecret/kwallet on Linux) and only ever decrypted in memory.
// Values without the prefix are legacy plaintext keys, transparently re-encrypted
// the next time anything is persisted.
// If the OS credential store is unavailable (broken/missing keyring, some Linux
// setups), secret persistence is REFUSED: the key stays usable in memory for
// the session but is written as empty, and the record is flagged keyNeedsReentry
// so the UI can ask for it again. Plaintext never lands on disk by default.
const ENCRYPTED_PREFIX = "safeStorage:v1:";
// Values that could not be decrypted on this machine keep their original
// ciphertext on disk (keyed by track id) instead of being overwritten with ""
// by the next persist — the key stays recoverable on the machine that
// encrypted it, and the entry is replaced as soon as the user re-enters one.
const failedCiphertext = new Map<string, string>();
/** Drop preserved ciphertexts (called when the user re-enters a secret). */
function clearFailedSecrets(prefix: string) {
  for (const key of [...failedCiphertext.keys()]) {
    if (key.startsWith(prefix)) failedCiphertext.delete(key);
  }
}
export const SECRET_MASK = "********";
/**
 * True when a secret coming from the renderer is the display mask rather than
 * a real value — i.e. "keep whatever is stored". The mask check is deliberately
 * loose: the UI round-trips the exact SECRET_MASK, but a stray keystroke in the
 * pre-filled password field ("********x", "*******") must never be stored as
 * if it were a freshly entered key, silently destroying the real one.
 */
export function isMaskedSecret(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("***");
}
export function encryptSecret(value: string) {
  if (!value || value.startsWith(ENCRYPTED_PREFIX)) return value;
  try {
    const ss = electronMod().safeStorage;
    if (ss?.isEncryptionAvailable?.()) return ENCRYPTED_PREFIX + ss.encryptString(value).toString("base64");
  } catch { /* fall through to refusal */ }
  // No OS credential store: refuse plaintext persistence (never silently).
  if (!plainSecretRefusalWarned) {
    plainSecretRefusalWarned = true;
    console.warn("[nexus] OS credential store unavailable — API keys are not saved to disk on this machine. They work for the current session only; re-enter them next launch.");
  }
  return "";
}
let plainSecretRefusalWarned = false;
export function decryptSecret(value: string, trackKey?: string) {
  if (!value) { lastDecryptFailed = false; lastDecryptReason = undefined; return ""; }
  if (!value.startsWith(ENCRYPTED_PREFIX)) { lastDecryptFailed = false; lastDecryptReason = undefined; return value; }
  const ss = electronMod().safeStorage;
  if (!ss?.isEncryptionAvailable?.()) {
    // Vault unavailable on this machine: the ciphertext is unreadable here but
    // must not be destroyed (it stays valid on the machine that encrypted it).
    if (trackKey) failedCiphertext.set(trackKey, value);
    lastDecryptFailed = true;
    lastDecryptReason = "vault-unavailable";
    console.warn("[nexus] OS credential store unavailable — encrypted API keys cannot be read on this machine. Re-enter the key in the relevant settings.");
    return "";
  }
  lastDecryptFailed = false;
  lastDecryptReason = undefined;
  try {
    return ss.decryptString(Buffer.from(value.slice(ENCRYPTED_PREFIX.length), "base64"));
  } catch {
    // Encrypted on a different machine/domain/user profile — the key is
    // unrecoverable here. Log loudly instead of failing silently so the user
    // knows to re-enter the key, and keep the ciphertext so a persist on this
    // machine cannot destroy it.
    if (trackKey) failedCiphertext.set(trackKey, value);
    lastDecryptFailed = true;
    lastDecryptReason = "cross-machine";
    console.warn("[nexus] An API key could not be decrypted on this machine (it was encrypted elsewhere). Re-enter it in the relevant settings.");
  }
  return "";
}
// Set by the most recent decryptSecret call: lets callers mark the record the
// failed key belonged to (single-threaded, read immediately after the call).
let lastDecryptFailed = false;
type KeyReentryReason = "cross-machine" | "vault-unavailable";
let lastDecryptReason: KeyReentryReason | undefined;

export function calculateSessionUsage(messages: SessionRecord["messages"]): AgentUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let costKnown = true;
  let estimatedCost = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  for (const message of messages || []) {
    // Assistant turns carry per-turn usage. Failed/cancelled runs persist
    // their burned tokens on the terminal error event (see main.ts failure
    // paths) so totals reflect real provider spend, not just successes.
    const countable =
      message.usage &&
      (message.role === "assistant" || (message.role === "event" && (message as { kind?: string }).kind === "error"));
    if (countable && message.usage) {
      inputTokens += message.usage.inputTokens || 0;
      outputTokens += message.usage.outputTokens || 0;
      totalTokens += message.usage.totalTokens || 0;
      if (message.usage.estimatedCost == null) costKnown = false;
      else estimatedCost += message.usage.estimatedCost;
      if (message.usage.cacheReadTokens) cacheReadTokens += message.usage.cacheReadTokens;
      if (message.usage.cacheCreationTokens) cacheCreationTokens += message.usage.cacheCreationTokens;
    }
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCost: costKnown ? Number(estimatedCost.toFixed(4)) : null,
    ...(cacheReadTokens > 0 || cacheCreationTokens > 0 ? { cacheReadTokens, cacheCreationTokens } : {}),
  };
}

// ---------------------------------------------------------------------------
// Session transcript split (stateVersion 2)
//
// Session MESSAGES live in per-session files under <userData>/sessions/, so
// appending one message no longer re-serializes the whole nexus-state.json.
// The state file keeps a lightweight index row per session (messages: []);
// this module holds the transcripts, lazily loaded into messageCache and
// hydrated back onto records at every API boundary. The returned arrays are
// SHARED with the cache: appending mutates the same array the next file
// write serializes, so there is exactly one source of truth.
const STATE_VERSION = 2;
const messageCache = new Map<string, SessionRecord["messages"]>();
const branchCache = new Map<string, Record<string, SessionBranchGroup>>();

function assertSafeStoreId(id: string, label: string): string {
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,199}$/i.test(id) || id.includes("..")) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(String(id).slice(0, 80))}`);
  }
  return id;
}

function messageFileKey(projectId: string | null, sessionId: string): string {
  return projectId ? `${projectId}/${sessionId}` : `home/${sessionId}`;
}

function messageFilePath(projectId: string | null, sessionId: string): string {
  const safeProject = projectId ? assertSafeStoreId(projectId, "project id") : "home";
  const safeSession = assertSafeStoreId(sessionId, "session id");
  const userData = path.dirname(statePath());
  return path.join(userData, "sessions", safeProject, `${safeSession}.json`);
}

async function readMessageFile(projectId: string | null, sessionId: string): Promise<SessionRecord["messages"]> {
  const key = messageFileKey(projectId, sessionId);
  const cached = messageCache.get(key);
  if (cached) return cached;
  const target = messageFilePath(projectId, sessionId);
  let raw: string;
  try {
    raw = await fs.readFile(target, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      // Genuinely missing file (new session): an empty transcript is correct.
      const empty: SessionRecord["messages"] = [];
      messageCache.set(key, empty);
      branchCache.set(key, {});
      return empty;
    }
    // Unreadable for any other reason (EBUSY from an AV lock, EACCES, ...):
    // propagate instead of returning an empty array. The next
    // appendSessionMessages would write that empty array back to disk and
    // destroy the transcript on what is usually a transient error.
    throw error;
  }
  let parsed: { messages?: SessionRecord["messages"]; branches?: Record<string, SessionBranchGroup> };
  try {
    parsed = JSON.parse(raw) as { messages?: SessionRecord["messages"]; branches?: Record<string, SessionBranchGroup> };
  } catch {
    // Corrupt transcript: preserve the bytes for recovery and fail loudly.
    // Silently starting empty would let the next append clobber the file.
    try {
      await fs.rename(target, `${target}.corrupt-${Date.now().toString(36)}`);
    } catch { /* best effort — the corrupt file stays in place */ }
    throw new Error(`Session transcript for ${sessionId} is corrupt (failed to parse). The file was preserved with a .corrupt- suffix for recovery.`);
  }
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const branches = parsed.branches && typeof parsed.branches === "object" ? parsed.branches : {};
  messageCache.set(key, messages);
  branchCache.set(key, branches);
  return messages;
}

const messageWriteLocks = new Map<string, Promise<void>>();

async function writeMessageFile(
  projectId: string | null,
  sessionId: string,
  messages: SessionRecord["messages"],
  branches?: Record<string, SessionBranchGroup>
): Promise<void> {
  const key = messageFileKey(projectId, sessionId);
  messageCache.set(key, messages);
  const resolvedBranches = branches !== undefined ? branches : (branchCache.get(key) ?? {});
  branchCache.set(key, resolvedBranches);
  const prev = messageWriteLocks.get(key) ?? Promise.resolve();
  const next = prev.then(async () => {
    const target = messageFilePath(projectId, sessionId);
    const payload = Object.keys(resolvedBranches).length > 0
      ? { version: 1, messages, branches: resolvedBranches }
      : { version: 1, messages };
    await writeFileAtomic(target, JSON.stringify(payload));
  });
  const settled = next.catch(() => {}).finally(() => {
    if (messageWriteLocks.get(key) === settled) {
      messageWriteLocks.delete(key);
    }
  });
  messageWriteLocks.set(key, settled);
  await next;
}

async function hydrateSession(projectId: string | null, session: SessionRecord): Promise<SessionRecord> {
  try {
    const fromFile = await readMessageFile(projectId, session.id);
    // Always consult the per-session transcript file (the state-file index
    // row keeps a stale/empty `messages` array — that was the stale-session
    // bug), but never clobber a LONGER in-memory transcript with a shorter
    // file copy: direct record mutations keep the in-memory copy
    // authoritative until the next append persists it.
    const inMemory = session.messages;
    session.messages = (inMemory?.length || 0) > (fromFile?.length || 0) ? inMemory : fromFile;
    const cachedBranches = branchCache.get(messageFileKey(projectId, session.id));
    if (cachedBranches && Object.keys(cachedBranches).length > 0) {
      session.branches = cachedBranches;
    }
    session.usage = calculateSessionUsage(session.messages);
  } catch (error) {
    // Corrupt/unreadable transcript: keep the session list usable instead of
    // failing every project listing. No data is lost — readMessageFile renames
    // corrupt files aside before throwing, and nothing writes an empty
    // transcript back over an unreadable one (appends re-read first).
    console.warn(`[nexus] transcript for session ${session.id} unavailable:`, error instanceof Error ? error.message : error);
    session.messages = session.messages?.length ? session.messages : [];
    session.usage = calculateSessionUsage(session.messages);
  }
  return session;
}

async function hydrateSessions(projectId: string | null, sessions: SessionRecord[]): Promise<void> {
  await Promise.all(sessions.map((session) => hydrateSession(projectId, session)));
}

async function deleteMessageFile(projectId: string | null, sessionId: string): Promise<void> {
  const key = messageFileKey(projectId, sessionId);
  messageCache.delete(key);
  branchCache.delete(key);
  try { await fs.unlink(messageFilePath(projectId, sessionId)); } catch { /* already gone */ }
}

export function sortSessionsInPlace(sessions: SessionRecord[]): SessionRecord[] {
  return sessions.sort((a, b) => {
    const tA = new Date(a.updatedAt || a.createdAt || 0).getTime();
    const tB = new Date(b.updatedAt || b.createdAt || 0).getTime();
    return tB - tA;
  });
}

let loadPromise: Promise<PersistedState> | null = null;

async function ensureLoaded(): Promise<PersistedState> {
  if (cache) return cache;
  if (loadPromise) return loadPromise;
  loadPromise = doEnsureLoaded();
  try {
    return await loadPromise;
  } finally {
    loadPromise = null;
  }
}

async function doEnsureLoaded(): Promise<PersistedState> {
  if (cache) return cache;

  const candidates = candidateStatePaths();
  let foundState: PersistedState | null = null;

  for (const target of candidates) {
    try {
      const raw = await fs.readFile(target, "utf8");
      const parsed = JSON.parse(raw) as PersistedState;
      if (parsed && (Array.isArray(parsed.projects) || Array.isArray(parsed.providers))) {
        foundState = parsed;
        break;
      }
    } catch {
      // try next
    }
  }

  if (foundState) {
    cache = foundState;
    cache.projects = cache.projects || [];
    cache.providers = cache.providers || [];
    cache.embeddingProviders = cache.embeddingProviders || [];
    cache.homeSessions = cache.homeSessions || [];
    cache.scheduledJobs = cache.scheduledJobs || [];
    cache.channels = cache.channels || [];
    cache.gatewayBindings = cache.gatewayBindings && typeof cache.gatewayBindings === "object" ? cache.gatewayBindings : {};
    cache.connectedApps = cache.connectedApps && typeof cache.connectedApps === "object" ? cache.connectedApps : {};
    // Remove legacy external Figma plugin connector / MCP server (replaced by built-in Design Studio).
    if ("figma" in cache.connectedApps) {
      delete cache.connectedApps.figma;
    }
    if (Array.isArray(cache.mcpServers)) {
      cache.mcpServers = cache.mcpServers.filter((server) => server?.id !== "app-mcp-figma");
    }
    cache.appPluginModes = cache.appPluginModes && typeof cache.appPluginModes === "object" ? cache.appPluginModes : {};
    cache.sessionResources = cache.sessionResources && typeof cache.sessionResources === "object" ? cache.sessionResources : {};
    cache.channels.forEach((channel) => {
      channel.allowedChatIds = Array.isArray(channel.allowedChatIds) ? channel.allowedChatIds.map(String) : [];
      if (channel.token) channel.token = decryptSecret(channel.token, `channel:${channel.id}:token`);
      if (channel.appToken) channel.appToken = decryptSecret(channel.appToken, `channel:${channel.id}:appToken`);
    });
    if (cache.appSettings?.memoryProvider?.apiKey) {
      cache.appSettings.memoryProvider.apiKey = decryptSecret(
        cache.appSettings.memoryProvider.apiKey,
        "app:memoryProvider:apiKey",
      );
    }
    cache.providers.forEach((provider) => {
      delete provider.keyNeedsReentry;
      provider.keyNeedsReentryReason = undefined;
      provider.apiKey = decryptSecret(provider.apiKey, `provider:${provider.id}`);
      if (lastDecryptFailed) {
        provider.keyNeedsReentry = true;
        provider.keyNeedsReentryReason = lastDecryptReason;
      }
    });
    cache.embeddingProviders.forEach((provider) => {
      provider.apiKey = decryptSecret(provider.apiKey, `emb:${provider.id}`);
    });
    if (cache.notebookParser) cache.notebookParser.apiKey = decryptSecret(cache.notebookParser.apiKey, "parser");
    // MCP credentials (env vars, auth headers) are encrypted at rest too —
    // headers routinely carry `Authorization: Bearer …`.
    (cache.mcpServers || []).forEach((server) => {
      if (server.env) {
        for (const [key, value] of Object.entries(server.env)) {
          server.env[key] = decryptSecret(value, `mcp:${server.id}:env:${key}`);
        }
      }
      if (server.headers) {
        for (const [key, value] of Object.entries(server.headers)) {
          server.headers[key] = decryptSecret(value, `mcp:${server.id}:headers:${key}`);
        }
      }
    });
    if (cache.pluginStates && typeof cache.pluginStates === "object") {
      for (const [pluginId, pState] of Object.entries(cache.pluginStates)) {
        if (pState?.secrets) {
          for (const [key, value] of Object.entries(pState.secrets)) {
            pState.secrets[key] = decryptSecret(value, `plugin:${pluginId}:secret:${key}`);
          }
        }
      }
    }
    cache.projects.forEach((project) => {
      project.sessions = project.sessions || [];
      sortSessionsInPlace(project.sessions);
      project.sessions.forEach((session) => {
        session.usage = calculateSessionUsage(session.messages);
      });
    });

    // Migrate any legacy pseudo-project "home" to isolated homeSessions
    const legacyHomeIdx = cache.projects.findIndex((project) => project.id === "home");
    if (legacyHomeIdx !== -1) {
      const legacyHome = cache.projects[legacyHomeIdx];
      if (legacyHome.sessions?.length) {
        const existingIds = new Set(cache.homeSessions.map((s) => s.id));
        for (const session of legacyHome.sessions) {
          if (!existingIds.has(session.id)) {
            cache.homeSessions.push(session);
          }
        }
      }
      cache.projects.splice(legacyHomeIdx, 1);
    }
    sortSessionsInPlace(cache.homeSessions);
    cache.homeSessions.forEach((session) => {
      session.usage = calculateSessionUsage(session.messages);
    });
  } else {
    cache = {
      projects: [],
      providers: [],
      embeddingProviders: [],
      homeSessions: [],
    };
  }

  // One-time transcript split: move embedded messages into per-session files.
  // The pre-split state file is preserved as a backup; on any failure the
  // state stays unversioned and the migration retries next launch. Index rows
  // (messages: []) keep working for callers even if it never completes.
  if (cache.stateVersion !== STATE_VERSION) {
    try {
      // The backup must never serialize the in-memory cache directly: at this
      // point every secret in it has already been decrypted to plaintext.
      // Re-encrypt through the same pass doPersist uses, keeping transcripts
      // embedded (the backup exists to recover the pre-split state).
      await fs.writeFile(`${statePath()}.pre-split`, JSON.stringify(buildEncryptedSnapshot(false), null, 2), { encoding: "utf8", mode: 0o600 }).catch(() => undefined);
      for (const project of cache.projects) {
        for (const session of project.sessions) {
          if (session.messages.length) {
            await writeMessageFile(project.id, session.id, session.messages);
            session.messages = [];
          }
        }
      }
      for (const session of cache.homeSessions ?? []) {
        if (session.messages.length) {
          await writeMessageFile(null, session.id, session.messages);
          session.messages = [];
        }
      }
      cache.stateVersion = STATE_VERSION;
      await persist();
    } catch { /* unversioned state retries next launch; index rows still work */ }
  } else {
    // The migration completed on an earlier launch: any leftover .pre-split
    // backup is stale (and pre-fix backups hold secrets in PLAINTEXT), so
    // rotate it away rather than leaving ciphertext-bypassing material on disk.
    try { await fs.unlink(`${statePath()}.pre-split`); } catch { /* nothing to rotate */ }
  }

  return cache;
}

// Encrypted at-rest view of the cache. `stripMessages` mirrors the state-file
// contract (stateVersion 2 keeps transcripts in per-session files), while the
// pre-migration backup keeps them embedded.
function buildEncryptedSnapshot(stripMessages: boolean): PersistedState {
  if (!cache) throw new Error("store not loaded");
  const keepOrEncrypt = (value: string, trackKey: string) => failedCiphertext.get(trackKey) ?? encryptSecret(value);
  const stripSessions = (sessions: SessionRecord[]) => sessions.map((session) => ({
    ...session,
    messages: stripMessages ? [] : session.messages,
    ...(stripMessages ? { branches: undefined } : {}),
  }));
  return {
    ...cache,
    projects: (cache.projects || []).map((project) => ({ ...project, sessions: stripSessions(project.sessions || []) })),
    homeSessions: stripSessions(cache.homeSessions || []),
    providers: (cache.providers || []).map((provider) => ({ ...provider, apiKey: keepOrEncrypt(provider.apiKey, `provider:${provider.id}`), keyNeedsReentry: undefined, keyNeedsReentryReason: undefined })),
    embeddingProviders: (cache.embeddingProviders || []).map((provider) => ({ ...provider, apiKey: keepOrEncrypt(provider.apiKey, `emb:${provider.id}`) })),
    channels: (cache.channels || []).map((channel) => {
      const tokenVal = keepOrEncrypt(channel.token || "", `channel:${channel.id}:token`);
      const appTokenVal = keepOrEncrypt(channel.appToken || "", `channel:${channel.id}:appToken`);
      return {
        ...channel,
        token: tokenVal,
        ...(appTokenVal ? { appToken: appTokenVal } : {}),
      };
    }),
    appSettings: cache.appSettings
      ? {
          ...cache.appSettings,
          ...(cache.appSettings.memoryProvider
            ? (() => {
                const memKey = keepOrEncrypt(cache.appSettings!.memoryProvider!.apiKey || "", "app:memoryProvider:apiKey");
                return {
                  memoryProvider: {
                    ...cache.appSettings!.memoryProvider!,
                    ...(memKey ? { apiKey: memKey } : {}),
                  },
                };
              })()
            : {}),
        }
      : undefined,
    notebookParser: cache.notebookParser ? { ...cache.notebookParser, apiKey: keepOrEncrypt(cache.notebookParser.apiKey, "parser") } : undefined,
    mcpServers: (cache.mcpServers || []).map((server) => ({
      ...server,
      env: server.env
        ? Object.fromEntries(Object.entries(server.env).map(([key, value]) => [key, keepOrEncrypt(value, `mcp:${server.id}:env:${key}`)]))
        : undefined,
      headers: server.headers
        ? Object.fromEntries(Object.entries(server.headers).map(([key, value]) => [key, keepOrEncrypt(value, `mcp:${server.id}:headers:${key}`)]))
        : undefined,
    })),
    pluginStates: cache.pluginStates
      ? Object.fromEntries(
          Object.entries(cache.pluginStates).map(([pluginId, pState]) => [
            pluginId,
            {
              ...pState,
              secrets: pState.secrets
                ? Object.fromEntries(
                    Object.entries(pState.secrets).map(([key, value]) => [
                      key,
                      keepOrEncrypt(value, `plugin:${pluginId}:secret:${key}`),
                    ])
                  )
                : undefined,
            },
          ])
        )
      : undefined,
  };
}

async function persist() {
  if (!cache) return;
  // Serialize writes: two concurrent mutations snapshot at different times,
  // and without a mutex the older snapshot could land last and lose data.
  const run = persistQueue.then(() => doPersist());
  persistQueue = run.then(() => undefined, () => undefined);
  await run;
}
let persistQueue: Promise<void> = Promise.resolve();

async function doPersist() {
  if (!cache) return;
  const target = statePath();
  await fs.mkdir(path.dirname(target), { recursive: true });
  cache.projects.forEach((p) => {
    if (p.sessions) sortSessionsInPlace(p.sessions);
  });
  if (cache.homeSessions) {
    sortSessionsInPlace(cache.homeSessions);
  }
  // Transcripts live in per-session files (stateVersion 2) — the state file
  // only ever carries empty index rows, however the in-memory cache looks.
  const snapshot = buildEncryptedSnapshot(true);
  // Never overwrite the live state file in place. A process termination or
  // power loss during writeFile could otherwise leave valid-looking but
  // truncated JSON and discard every project/session on the next launch.
  await writeFileAtomic(target, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
}

export async function listProjects() {
  const state = await ensureLoaded();
  for (const project of state.projects) {
    await hydrateSessions(project.id, project.sessions);
  }
  return state.projects;
}

/**
 * Lightweight startup project listing that keeps session metadata (messageCount,
 * titles, timestamps) without eagerly reading every session's message history from disk.
 */
export async function listProjectsSummary() {
  const state = await ensureLoaded();
  return state.projects;
}
export async function getProject(projectId: string) {
  const project = (await ensureLoaded()).projects.find((project) => project.id === projectId) ?? null;
  if (project?.sessions) {
    sortSessionsInPlace(project.sessions);
    await hydrateSessions(project.id, project.sessions);
  }
  return project;
}
export async function upsertProject(input: { id?: string; name: string; root: string }) {
  const state = await ensureLoaded();
  const existing = input.id ? state.projects.find((project) => project.id === input.id) : state.projects.find((project) => path.resolve(project.root) === path.resolve(input.root));
  if (existing) {
    existing.name = input.name;
    existing.root = input.root;
    existing.updatedAt = new Date().toISOString();
    await persist();
    return existing;
  }
  const project: ProjectRecord = { id: uid("project"), name: input.name, root: input.root, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), memory: "", facts: "", sessions: [] };
  state.projects.unshift(project);
  await persist();
  return project;
}
export async function updateProjectMemory(projectId: string, memory: string) { const project = await getProject(projectId); if (!project) throw new Error("Project not found"); project.memory = memory; project.updatedAt = new Date().toISOString(); await persist(); return project; }

let projectMemoryQueue: Promise<unknown> = Promise.resolve();
export function mutateProjectMemory(projectId: string, mutate: (current: string) => string): Promise<ProjectRecord> {
  const run = projectMemoryQueue.then(async () => {
    const state = await ensureLoaded();
    const project = state.projects.find((p) => p.id === projectId);
    if (!project) throw new Error("Project not found");
    const next = mutate(project.memory ?? "");
    project.memory = next;
    project.updatedAt = new Date().toISOString();
    await persist();
    return project;
  });
  projectMemoryQueue = run.then(() => undefined, () => undefined);
  return run;
}

// Agent-recorded project facts (project_memory tool). Same shape as the
// Home-memory mutation queue: runs can execute in parallel within one
// project, so every write re-reads the CURRENT facts inside a serialized
// queue — a run-start snapshot wholesale-replaced here would erase facts a
// parallel task just saved.
let projectFactsQueue: Promise<unknown> = Promise.resolve();
export function updateProjectFacts(projectId: string, mutate: (current: string) => string): Promise<ProjectRecord> {
  const run = projectFactsQueue.then(async () => {
    const state = await ensureLoaded();
    const project = state.projects.find((p) => p.id === projectId);
    if (!project) throw new Error("Project not found");
    const current = project.facts ?? "";
    const next = mutate(current);
    if (next !== current) {
      project.facts = next;
      project.updatedAt = new Date().toISOString();
      await persist();
    }
    return project;
  });
  projectFactsQueue = run.then(() => undefined, () => undefined);
  return run;
}

// The Home area is a built-in project with a FIXED id so the renderer can
// tell home sessions apart from coding sessions. Created on demand pointing
// at the Home folder; never duplicated.
export async function ensureHomeProject(homeId: string, name: string, root: string) {
  const state = await ensureLoaded();
  const existing = state.projects.find((project) => project.id === homeId);
  if (existing) {
    existing.root = root;
    existing.updatedAt = new Date().toISOString();
    if (existing.sessions) sortSessionsInPlace(existing.sessions);
    await persist();
    return existing;
  }
  const project: ProjectRecord = { id: homeId, name, root, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), memory: "", facts: "", sessions: [] };
  state.projects.unshift(project);
  await persist();
  return project;
}
export async function listSessions(projectId: string) {
  const project = await getProject(projectId);
  if (!project) return [];
  sortSessionsInPlace(project.sessions);
  project.sessions.forEach((session) => {
    session.usage = calculateSessionUsage(session.messages);
  });
  return project.sessions;
}
export async function getSession(projectId: string, sessionId: string) {
  const session = (await getProject(projectId))?.sessions.find((s) => s.id === sessionId) ?? null;
  if (session) {
    session.usage = calculateSessionUsage(session.messages);
  }
  return session;
}
export async function createSession(projectId: string, title = "New coding task", origin?: SessionOrigin) {
  const project = await getProject(projectId);
  if (!project) throw new Error("Project not found");
  const session: SessionRecord = { id: uid("session"), title, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), memory: "", messages: [], ...(origin ? { origin } : {}) };
  project.sessions.unshift(session);
  sortSessionsInPlace(project.sessions);
  project.updatedAt = new Date().toISOString();
  await persist();
  return session;
}
export async function updateSession(projectId: string, sessionId: string, patch: Partial<Pick<SessionRecord, "title" | "memory" | "model" | "messages" | "usage" | "checkpointId" | "checkpointIds">>) {
  const project = await getProject(projectId);
  if (!project) throw new Error("Project not found");
  const session = project.sessions.find((s) => s.id === sessionId);
  if (!session) throw new Error("Session not found");
  Object.assign(session, patch, { updatedAt: new Date().toISOString() });
  if (patch.messages || !session.usage) {
    session.usage = calculateSessionUsage(session.messages);
  }
  sortSessionsInPlace(project.sessions);
  project.updatedAt = new Date().toISOString();
  await Promise.all([persist(), patch.messages ? writeMessageFile(projectId, sessionId, session.messages) : Promise.resolve()]);
  return session;
}
export async function appendSessionMessage(projectId: string, sessionId: string, message: SessionRecord["messages"][number]) {
  return appendSessionMessages(projectId, sessionId, [message]);
}
export async function appendSessionMessages(projectId: string, sessionId: string, messages: SessionRecord["messages"]): Promise<SessionRecord> {
  const project = await getProject(projectId);
  if (!project) throw new Error("Project not found");
  const session = project.sessions.find((s) => s.id === sessionId);
  if (!session) throw new Error("Session not found");
  session.messages.push(...messages);
  session.usage = calculateSessionUsage(session.messages);
  session.updatedAt = new Date().toISOString();
  sortSessionsInPlace(project.sessions);
  project.updatedAt = new Date().toISOString();
  await Promise.all([persist(), writeMessageFile(projectId, sessionId, session.messages)]);
  return session;
}

// ---------------------------------------------------------------------------
// Dedicated Home Mode Session Storage (Isolated from Code projects)
// ---------------------------------------------------------------------------
export async function listHomeSessions(): Promise<SessionRecord[]> {
  const state = await ensureLoaded();
  state.homeSessions = state.homeSessions || [];
  sortSessionsInPlace(state.homeSessions);
  state.homeSessions.forEach((session) => {
    session.usage = calculateSessionUsage(session.messages);
  });
  await hydrateSessions(null, state.homeSessions);
  return state.homeSessions;
}

export async function getHomeSession(sessionId: string): Promise<SessionRecord | null> {
  const state = await ensureLoaded();
  const session = (state.homeSessions || []).find((s) => s.id === sessionId) ?? null;
  if (session) {
    await hydrateSession(null, session);
  }
  return session;
}

export async function createHomeSession(title = "New chat"): Promise<SessionRecord> {
  const state = await ensureLoaded();
  state.homeSessions = state.homeSessions || [];
  const session: SessionRecord = {
    id: uid("homesess"),
    title,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    memory: "",
    messages: [],
  };
  state.homeSessions.unshift(session);
  sortSessionsInPlace(state.homeSessions);
  await persist();
  return session;
}

export async function updateHomeSession(
  sessionId: string,
  patch: Partial<Pick<SessionRecord, "title" | "memory" | "model" | "messages" | "usage" | "checkpointId" | "checkpointIds">>
): Promise<SessionRecord> {
  const state = await ensureLoaded();
  state.homeSessions = state.homeSessions || [];
  const session = state.homeSessions.find((s) => s.id === sessionId);
  if (!session) throw new Error("Home session not found");
  Object.assign(session, patch, { updatedAt: new Date().toISOString() });
  if (patch.messages || !session.usage) {
    session.usage = calculateSessionUsage(session.messages);
  }
  sortSessionsInPlace(state.homeSessions);
  await Promise.all([persist(), patch.messages ? writeMessageFile(null, sessionId, session.messages) : Promise.resolve()]);
  return session;
}

export async function appendHomeSessionMessages(
  sessionId: string,
  messages: SessionRecord["messages"]
): Promise<SessionRecord> {
  const state = await ensureLoaded();
  state.homeSessions = state.homeSessions || [];
  const session = state.homeSessions.find((s) => s.id === sessionId);
  if (!session) throw new Error("Home session not found");
  // Hydrate per-session transcript before pushing so cold-loaded Home
  // sessions never wipe prior messages with an empty index array.
  await hydrateSession(null, session);
  session.messages.push(...messages);
  session.usage = calculateSessionUsage(session.messages);
  session.updatedAt = new Date().toISOString();
  sortSessionsInPlace(state.homeSessions);
  await Promise.all([persist(), writeMessageFile(null, sessionId, session.messages)]);
  return session;
}

export async function deleteHomeSession(sessionId: string): Promise<boolean> {
  assertSafeStoreId(sessionId, "home session id");
  const state = await ensureLoaded();
  state.homeSessions = (state.homeSessions || []).filter((s) => s.id !== sessionId);
  await Promise.all([persist(), deleteMessageFile(null, sessionId)]);
  return true;
}

function archiveTruncatedBranch(
  projectId: string | null,
  session: SessionRecord,
  fromIndex: number
): void {
  const displaced = session.messages.slice(fromIndex);
  if (displaced.length === 0) return;
  const k = String(fromIndex);
  const nextBranches: Record<string, SessionBranchGroup> = { ...(session.branches || {}) };
  const existing = nextBranches[k];
  const now = new Date().toISOString();
  const cloneTail = displaced.map((m) => ({ ...m }));
  if (existing && Array.isArray(existing.allVariants) && existing.allVariants.length > 0) {
    const slots = existing.allVariants.map((v) => ({ ...v, messages: v.messages.map((m) => ({ ...m })) }));
    if (existing.activeIdx >= 0 && existing.activeIdx < slots.length) {
      slots[existing.activeIdx] = { ...slots[existing.activeIdx], messages: cloneTail };
    } else {
      slots.push({ id: uid("branch"), createdAt: now, messages: cloneTail });
    }
    while (slots.length > 20) slots.shift();
    nextBranches[k] = { allVariants: slots, activeIdx: slots.length };
  } else {
    nextBranches[k] = {
      allVariants: [{ id: uid("branch"), createdAt: now, messages: cloneTail }],
      activeIdx: 1,
    };
  }
  session.branches = nextBranches;
  branchCache.set(messageFileKey(projectId, session.id), nextBranches);
}

/** Truncate a code session's messages from a given index (Edit & Resubmit / Regenerate), archiving prior branch. */
export async function truncateSessionFromMessage(projectId: string, sessionId: string, fromIndex: number): Promise<SessionRecord> {
  const project = await getProject(projectId);
  if (!project) throw new Error("Project not found");
  const session = await getSession(projectId, sessionId);
  if (!session) throw new Error("Session not found");
  if (fromIndex >= 0 && fromIndex < session.messages.length) {
    archiveTruncatedBranch(projectId, session, fromIndex);
    session.messages = session.messages.slice(0, fromIndex);
    session.usage = calculateSessionUsage(session.messages);
    session.updatedAt = new Date().toISOString();
    project.updatedAt = session.updatedAt;
    sortSessionsInPlace(project.sessions);
    await Promise.all([persist(), writeMessageFile(projectId, sessionId, session.messages, session.branches)]);
  }
  return session;
}

/** Truncate a home session's messages from a given index (Edit & Resubmit / Regenerate), archiving prior branch. */
export async function truncateHomeSessionFromMessage(sessionId: string, fromIndex: number): Promise<SessionRecord> {
  const state = await ensureLoaded();
  const session = await getHomeSession(sessionId);
  if (!session) throw new Error("Home session not found");
  if (fromIndex >= 0 && fromIndex < session.messages.length) {
    archiveTruncatedBranch(null, session, fromIndex);
    session.messages = session.messages.slice(0, fromIndex);
    session.usage = calculateSessionUsage(session.messages);
    session.updatedAt = new Date().toISOString();
    if (state.homeSessions) sortSessionsInPlace(state.homeSessions);
    await Promise.all([persist(), writeMessageFile(null, sessionId, session.messages, session.branches)]);
  }
  return session;
}

/** Switch an archived/active conversation branch variant at `forkIndex` without losing alternative histories. */
export async function switchSessionBranch(
  projectId: string | null,
  sessionId: string,
  forkIndex: number,
  targetIndex: number
): Promise<SessionRecord> {
  const state = await ensureLoaded();
  const session = projectId ? await getSession(projectId, sessionId) : await getHomeSession(sessionId);
  if (!session) throw new Error("Session not found");
  const k = String(forkIndex);
  const group = session.branches?.[k];
  if (!group || !Array.isArray(group.allVariants) || group.allVariants.length === 0) {
    return session;
  }
  const now = new Date().toISOString();
  const slots = group.allVariants.map((v) => ({ ...v, messages: v.messages.map((m) => ({ ...m })) }));
  const liveTail = session.messages.slice(forkIndex).map((m) => ({ ...m }));
  if (liveTail.length > 0) {
    if (group.activeIdx >= 0 && group.activeIdx < slots.length) {
      slots[group.activeIdx] = { ...slots[group.activeIdx], messages: liveTail };
    } else {
      slots.push({ id: uid("branch"), createdAt: now, messages: liveTail });
    }
  }
  const clampedIdx = Math.max(0, Math.min(targetIndex, slots.length - 1));
  const chosenTail = slots[clampedIdx]?.messages.map((m) => ({ ...m })) || [];
  session.messages = [...session.messages.slice(0, forkIndex), ...chosenTail];
  session.branches = {
    ...(session.branches || {}),
    [k]: { allVariants: slots, activeIdx: clampedIdx },
  };
  session.usage = calculateSessionUsage(session.messages);
  session.updatedAt = now;
  if (projectId) {
    const project = await getProject(projectId);
    if (project) {
      project.updatedAt = now;
      sortSessionsInPlace(project.sessions);
    }
  } else if (state.homeSessions) {
    sortSessionsInPlace(state.homeSessions);
  }
  await Promise.all([persist(), writeMessageFile(projectId, sessionId, session.messages, session.branches)]);
  return session;
}

/** Persist thumbs-up / thumbs-down feedback directly onto a transcript message. */
export async function setSessionMessageFeedback(
  projectId: string | null,
  sessionId: string,
  messageIndex: number,
  feedback: "up" | "down" | null
): Promise<SessionRecord> {
  await ensureLoaded();
  const session = projectId ? await getSession(projectId, sessionId) : await getHomeSession(sessionId);
  if (!session) throw new Error("Session not found");
  if (messageIndex >= 0 && messageIndex < session.messages.length) {
    const msg = session.messages[messageIndex];
    if (msg) {
      msg.userFeedback = feedback ?? undefined;
      await writeMessageFile(projectId, sessionId, session.messages, session.branches);
    }
  }
  return session;
}

/** Fork a session into a new branch from a given message index. */
export async function forkSessionAtMessage(projectId: string, sessionId: string, messageIndex: number, newTitle?: string): Promise<SessionRecord> {
  const source = await getSession(projectId, sessionId);
  if (!source) throw new Error("Session not found");
  const branchMessages = source.messages.slice(0, Math.max(0, messageIndex + 1)).map((m) => ({ ...m }));
  const newSession = await createSession(projectId, newTitle || `${source.title} (branch)`);
  newSession.messages = branchMessages;
  newSession.memory = source.memory || "";
  newSession.usage = calculateSessionUsage(newSession.messages);
  newSession.model = source.model ? { ...source.model } : undefined;
  await Promise.all([persist(), writeMessageFile(projectId, newSession.id, newSession.messages)]);
  return newSession;
}

/** Fork a home session into a new branch from a given message index. */
export async function forkHomeSessionAtMessage(sessionId: string, messageIndex: number, newTitle?: string): Promise<SessionRecord> {
  const source = await getHomeSession(sessionId);
  if (!source) throw new Error("Home session not found");
  const branchMessages = source.messages.slice(0, Math.max(0, messageIndex + 1)).map((m) => ({ ...m }));
  const newSession = await createHomeSession(newTitle || `${source.title} (branch)`);
  newSession.messages = branchMessages;
  newSession.memory = source.memory || "";
  newSession.usage = calculateSessionUsage(newSession.messages);
  newSession.model = source.model ? { ...source.model } : undefined;
  await Promise.all([persist(), writeMessageFile(null, newSession.id, newSession.messages)]);
  return newSession;
}
// Shared Home memory: ChatGPT-style long-term memory across all Home chats.
// Session memory stays per-chat; this is the cross-chat layer injected as
// "Project memory" into the Home system prompt.
export async function getHomeMemory(): Promise<string> {
  const state = await ensureLoaded();
  return state.homeMemory || "";
}
export async function updateHomeMemory(memory: string): Promise<string> {
  const state = await ensureLoaded();
  state.homeMemory = memory;
  await persist();
  return state.homeMemory;
}
// Home memory is shared by every Home chat, and chats can run in parallel.
// Every mutation therefore goes through one serialized queue AND re-reads the
// current memory inside it — a run-start snapshot wholesale-replaced here
// would silently erase the facts a parallel chat just saved. The callback
// returns the full new memory, which is persisted before the queue moves on;
// without the save below, tool-driven "remember"/"forget" and deliverable
// recording only mutated a throwaway string.
let homeMemoryQueue: Promise<unknown> = Promise.resolve();
export function mutateHomeMemory(mutate: (current: string) => string): Promise<string> {
  const run = homeMemoryQueue.then(async () => {
    const current = await getHomeMemory();
    const next = mutate(current);
    if (next !== current) await updateHomeMemory(next);
    return next;
  });
  homeMemoryQueue = run.then(() => undefined, () => undefined);
  return run;
}
export async function listProviders() { return (await ensureLoaded()).providers; }
export async function upsertProvider(input: Omit<ProviderConfig, "id"> & { id?: string }) {
  const state = await ensureLoaded();
  const existing = input.id ? state.providers.find((provider) => provider.id === input.id) : undefined;
  let id: string;
  if (existing) {
    Object.assign(existing, input);
    id = existing.id;
  } else {
    const created = { ...input, id: uid("provider") };
    state.providers.push(created);
    id = created.id;
  }
  if (input.apiKey && input.apiKey !== SECRET_MASK) clearFailedSecrets(`provider:${id}`);
  await persist();
  return state.providers;
}
export async function removeProvider(providerId: string) {
  const state = await ensureLoaded();
  state.providers = state.providers.filter((provider) => provider.id !== providerId);
  for (const project of state.projects) {
    for (const session of project.sessions) {
      if (session.model?.providerId === providerId) delete session.model;
    }
  }
  for (const session of state.homeSessions || []) {
    if (session.model?.providerId === providerId) delete session.model;
  }
  await persist();
  return state.providers;
}

// Granular connection CRUD. The old whole-record provider:save round-trip
// made every edit a potential key-loss point (the renderer never holds the
// real key — only a mask), so the UI now edits each aspect through its own
// function and the API key is simply not part of most payloads.
function requireProvider(state: PersistedState, providerId: string) {
  const provider = state.providers.find((p) => p.id === providerId);
  if (!provider) throw new Error("Provider not found.");
  return provider;
}

export async function createProviderConnection(input: {
  provider: string;
  label: string;
  apiKey: string;
  baseUrl?: string;
  /** Seed models + metadata from the preconfigured provider catalog. Optional — a bare connection starts with no models. */
  models?: string[];
  modelEfforts?: Record<string, string[]>;
  modelContextWindows?: Record<string, number>;
  modelMaxOutputs?: Record<string, number>;
}): Promise<ProviderConfig> {
  const state = await ensureLoaded();
  const models = Array.from(new Set((input.models || []).map((m) => m.trim()).filter(Boolean)));
  const nonEmpty = <T extends Record<string, unknown>>(map?: T): T | undefined => (map && Object.keys(map).length ? map : undefined);
  const provider: ProviderConfig = {
    id: uid("provider"),
    provider: input.provider,
    label: input.label.trim() || "Provider",
    apiKey: (input.apiKey || "").trim(),
    baseUrl: input.baseUrl?.trim() || undefined,
    models,
    supervisorModels: [],
    modelEndpoints: {},
    ...(nonEmpty(input.modelEfforts) ? { modelEfforts: input.modelEfforts } : {}),
    ...(nonEmpty(input.modelContextWindows) ? { modelContextWindows: input.modelContextWindows } : {}),
    ...(nonEmpty(input.modelMaxOutputs) ? { modelMaxOutputs: input.modelMaxOutputs } : {}),
    enabled: true,
  };
  state.providers.push(provider);
  if (provider.apiKey) clearFailedSecrets(`provider:${provider.id}`);
  await persist();
  return provider;
}

export async function updateProviderConnection(providerId: string, patch: { label?: string; baseUrl?: string }): Promise<ProviderConfig> {
  const state = await ensureLoaded();
  const provider = requireProvider(state, providerId);
  // Deliberately no apiKey and no models here: renaming/re-pointing a
  // connection can never touch credentials or the model list.
  if (patch.label !== undefined) provider.label = patch.label.trim() || provider.label;
  if (patch.baseUrl !== undefined) provider.baseUrl = patch.baseUrl.trim() || undefined;
  await persist();
  return provider;
}

export async function updateProviderKey(providerId: string, apiKey: string): Promise<ProviderConfig> {
  const state = await ensureLoaded();
  const provider = requireProvider(state, providerId);
  const key = (apiKey || "").trim();
  if (!key) throw new Error("API key cannot be empty.");
  provider.apiKey = key;
  clearFailedSecrets(`provider:${providerId}`);
  delete provider.keyNeedsReentry;
  provider.keyNeedsReentryReason = undefined;
  await persist();
  return provider;
}

export async function setProviderEnabled(providerId: string, enabled: boolean): Promise<ProviderConfig> {
  const state = await ensureLoaded();
  const provider = requireProvider(state, providerId);
  provider.enabled = enabled;
  await persist();
  return provider;
}

export async function addProviderModels(
  providerId: string,
  models: string[],
  efforts?: Record<string, string[]>,
  contextWindows?: Record<string, number>,
  maxOutputs?: Record<string, number>,
  asSupervisor?: boolean
): Promise<ProviderConfig> {
  const state = await ensureLoaded();
  const provider = requireProvider(state, providerId);
  const cleaned = (models || []).map((m) => m.trim()).filter(Boolean);
  if (!cleaned.length && (!efforts || !Object.keys(efforts).length)) throw new Error("No model names given.");
  if (cleaned.length) {
    provider.models = Array.from(new Set([...(provider.models || []), ...cleaned]));
    if (asSupervisor === true) {
      provider.supervisorModels = Array.from(new Set([...(provider.supervisorModels || []), ...cleaned]));
    }
  }
  if (efforts && Object.keys(efforts).length) {
    provider.modelEfforts = { ...(provider.modelEfforts || {}), ...efforts };
  }
  if (contextWindows && Object.keys(contextWindows).length) {
    provider.modelContextWindows = { ...(provider.modelContextWindows || {}), ...contextWindows };
  }
  if (maxOutputs && Object.keys(maxOutputs).length) {
    provider.modelMaxOutputs = { ...(provider.modelMaxOutputs || {}), ...maxOutputs };
  }
  await persist();
  return provider;
}

export async function updateProviderModel(
  providerId: string,
  model: string,
  patch: {
    newName?: string;
    endpoint?: "" | ChatEndpointKind;
    efforts?: string[];
    contextWindow?: number;
    maxOutput?: number;
    supervisor?: boolean;
  }
): Promise<ProviderConfig> {
  const state = await ensureLoaded();
  const provider = requireProvider(state, providerId);
  const oldName = model.trim();
  const list = provider.models || [];
  if (!list.includes(oldName)) throw new Error(`Model "${oldName}" not found.`);
  const endpoints = { ...(provider.modelEndpoints || {}) };
  const efforts = { ...(provider.modelEfforts || {}) };
  const contextWindows = { ...(provider.modelContextWindows || {}) };
  const maxOutputs = { ...(provider.modelMaxOutputs || {}) };
  let supervisorModels = [...(provider.supervisorModels || [])];
  const newName = patch.newName?.trim();
  if (newName && newName !== oldName) {
    if (newName && list.includes(newName)) throw new Error(`Model "${newName}" already exists.`);
    provider.models = list.map((m) => (m === oldName ? newName : m));
    supervisorModels = supervisorModels.map((m) => (m === oldName ? newName : m));
    // Carry a per-model path override, efforts and context across renames.
    if (endpoints[oldName]) {
      endpoints[newName] = endpoints[oldName];
      delete endpoints[oldName];
    }
    if (efforts[oldName]) {
      efforts[newName] = efforts[oldName];
      delete efforts[oldName];
    }
    if (contextWindows[oldName]) {
      contextWindows[newName] = contextWindows[oldName];
      delete contextWindows[oldName];
    }
    if (maxOutputs[oldName]) {
      maxOutputs[newName] = maxOutputs[oldName];
      delete maxOutputs[oldName];
    }
  }
  const target = newName || oldName;
  if (patch.endpoint !== undefined) {
    if (patch.endpoint) endpoints[target] = patch.endpoint;
    else delete endpoints[target];
  }
  if (patch.efforts !== undefined) {
    if (patch.efforts && patch.efforts.length) efforts[target] = patch.efforts;
    else delete efforts[target];
  }
  if (patch.contextWindow !== undefined) {
    if (patch.contextWindow > 0) contextWindows[target] = patch.contextWindow;
    else delete contextWindows[target];
  }
  if (patch.maxOutput !== undefined) {
    if (patch.maxOutput > 0) maxOutputs[target] = patch.maxOutput;
    else delete maxOutputs[target];
  }
  if (patch.supervisor === true) {
    supervisorModels = Array.from(new Set([...supervisorModels, target]));
  } else if (patch.supervisor === false) {
    supervisorModels = supervisorModels.filter((m) => m !== target);
  }
  provider.modelEndpoints = endpoints;
  provider.modelEfforts = efforts;
  provider.modelContextWindows = contextWindows;
  provider.modelMaxOutputs = maxOutputs;
  if (provider.supervisorModels !== undefined || patch.supervisor !== undefined) {
    provider.supervisorModels = Array.from(new Set(supervisorModels));
  }
  await persist();
  return provider;
}

export async function removeProviderModel(providerId: string, model: string): Promise<ProviderConfig> {
  const state = await ensureLoaded();
  const provider = requireProvider(state, providerId);
  const name = model.trim();
  provider.models = (provider.models || []).filter((m) => m !== name);
  if (provider.supervisorModels) {
    provider.supervisorModels = provider.supervisorModels.filter((m) => m !== name);
  }
  if (provider.modelEndpoints) {
    const endpoints = { ...provider.modelEndpoints };
    delete endpoints[name];
    provider.modelEndpoints = endpoints;
  }
  if (provider.modelEfforts) {
    const efforts = { ...provider.modelEfforts };
    delete efforts[name];
    provider.modelEfforts = efforts;
  }
  if (provider.modelContextWindows) {
    const contextWindows = { ...provider.modelContextWindows };
    delete contextWindows[name];
    provider.modelContextWindows = contextWindows;
  }
  if (provider.modelMaxOutputs) {
    const maxOutputs = { ...provider.modelMaxOutputs };
    delete maxOutputs[name];
    provider.modelMaxOutputs = maxOutputs;
  }
  await persist();
  return provider;
}

const EMBEDDING_KINDS: EmbeddingEndpointKind[] = ["openai", "ollama", "gemini", "cohere"];

export async function listEmbeddingProviders() { return (await ensureLoaded()).embeddingProviders ?? []; }
export async function upsertEmbeddingProvider(input: Omit<EmbeddingProviderConfig, "id"> & { id?: string }) {
  const state = await ensureLoaded();
  const kind: EmbeddingEndpointKind = EMBEDDING_KINDS.includes(input.kind) ? input.kind : "openai";
  const name = input.name.trim() || "Embedding endpoint";
  if (!name) throw new Error("Embedding providers need a name.");
  const models = Array.from(new Set((input.models || []).map((m) => m.trim()).filter(Boolean)));
  const existing = input.id ? (state.embeddingProviders ?? []).find((p) => p.id === input.id) : undefined;
  if (existing) {
    existing.name = name;
    existing.kind = kind;
    existing.baseUrl = input.baseUrl?.trim() || undefined;
    if (!isMaskedSecret(input.apiKey)) {
      existing.apiKey = input.apiKey || "";
      clearFailedSecrets(`emb:${existing.id}`);
    }
    existing.models = models;
  } else {
    state.embeddingProviders = state.embeddingProviders ?? [];
    state.embeddingProviders.push({ id: uid("embprovider"), name, kind, baseUrl: input.baseUrl?.trim() || undefined, apiKey: input.apiKey || "", models });
  }
  await persist();
  return state.embeddingProviders ?? [];
}
export async function removeEmbeddingProvider(providerId: string) {
  const state = await ensureLoaded();
  state.embeddingProviders = (state.embeddingProviders ?? []).filter((provider) => provider.id !== providerId);
  clearFailedSecrets(`emb:${providerId}`);
  await persist();
  return state.embeddingProviders ?? [];
}
export async function deleteSession(projectId: string, sessionId: string) {
  const project = await getProject(projectId);
  if (!project) throw new Error("Project not found");
  project.sessions = project.sessions.filter((session) => session.id !== sessionId);
  project.updatedAt = new Date().toISOString();
  await Promise.all([persist(), deleteMessageFile(projectId, sessionId)]);
  return project;
}
export async function deleteProject(projectId: string) {
  assertSafeStoreId(projectId, "project id");
  const state = await ensureLoaded();
  const proj = state.projects.find((p) => p.id === projectId);
  if (proj) {
    for (const session of proj.sessions) {
      try {
        await deleteMessageFile(projectId, session.id);
      } catch (err) {
        console.warn(`[store] failed to delete session file ${session.id}:`, err);
      }
    }
  }
  const userData = path.dirname(statePath());
  const sessionsRoot = path.resolve(userData, "sessions");
  const projectSessionsDir = path.resolve(sessionsRoot, projectId);
  if (projectSessionsDir.startsWith(sessionsRoot + path.sep)) {
    try {
      await fs.rm(projectSessionsDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  state.projects = state.projects.filter((project) => project.id !== projectId);
  await persist();
  return state.projects;
}

export async function listMcpServers() { return (await ensureLoaded()).mcpServers ?? []; }
export function maskMcpServers(servers: McpServerConfig[]): McpServerConfig[] {
  return servers.map((server) => ({
    ...server,
    env: server.env ? Object.fromEntries(Object.entries(server.env).map(([key, value]) => [key, value ? SECRET_MASK : ""])) : undefined,
    headers: server.headers ? Object.fromEntries(Object.entries(server.headers).map(([key, value]) => [key, value ? SECRET_MASK : ""])) : undefined,
  }));
}
/** Renderer-facing view: env/header secrets are masked like provider keys. */
export async function listMcpServersMasked() {
  return maskMcpServers((await ensureLoaded()).mcpServers ?? []);
}
export async function upsertMcpServer(input: Omit<McpServerConfig, "id"> & { id?: string }) {
  const state = await ensureLoaded();
  const existing = input.id ? (state.mcpServers ?? []).find((server) => server.id === input.id) : undefined;
  // The settings UI round-trips masked values; a mask means "keep what is
  // stored" for that env var / header, exactly like provider API keys.
  const resolveMasked = (value: string, oldValue?: string) => (value === SECRET_MASK && oldValue !== undefined ? oldValue : value);
  const config: McpServerConfig = {
    id: input.id || uid("mcp"),
    name: input.name.trim() || "MCP server",
    enabled: input.enabled !== false,
    transport: input.transport === "http" || input.transport === "sse" ? input.transport : "stdio",
    command: input.transport === "stdio" ? input.command?.trim() || "" : undefined,
    args: input.transport === "stdio" ? (input.args ?? []).map((arg) => arg.trim()).filter(Boolean) : undefined,
    env: input.transport === "stdio"
      ? Object.fromEntries(Object.entries(input.env ?? {}).filter(([key, value]) => key.trim() && value.trim()).map(([key, value]) => [key.trim(), resolveMasked(value.trim(), existing?.env?.[key.trim()])]))
      : undefined,
    url: input.transport !== "stdio" ? input.url?.trim() || "" : undefined,
    headers: input.transport !== "stdio"
      ? Object.fromEntries(Object.entries(input.headers ?? {}).filter(([key, value]) => key.trim() && value.trim()).map(([key, value]) => [key.trim(), resolveMasked(value.trim(), existing?.headers?.[key.trim()])]))
      : undefined,
  };
  if (config.transport === "stdio" && !config.command) throw new Error("Stdio MCP servers need a command to launch.");
  if (config.transport !== "stdio" && !/^https?:\/\//i.test(config.url || "")) throw new Error("Remote MCP servers need a valid http(s) URL.");
  state.mcpServers = (state.mcpServers ?? []).filter((server) => server.id !== config.id);
  state.mcpServers.push(config);
  clearFailedSecrets(`mcp:${config.id}:`);
  await persist();
  invalidateMcpClientCache();
  return state.mcpServers;
}
export async function removeMcpServer(serverId: string) {
  const state = await ensureLoaded();
  state.mcpServers = (state.mcpServers ?? []).filter((server) => server.id !== serverId);
  await persist();
  invalidateMcpClientCache();
  return state.mcpServers;
}
export async function getSkillsConfig(): Promise<SkillsConfig> { return { enabled: (await ensureLoaded()).skills?.enabled !== false }; }
export async function saveSkillsConfig(input: SkillsConfig) { const state = await ensureLoaded(); state.skills = { enabled: input.enabled !== false }; await persist(); return state.skills; }
export async function getHooksConfig(): Promise<HooksConfig> { return { enabled: (await ensureLoaded()).hooks?.enabled !== false }; }
export async function saveHooksConfig(input: HooksConfig) { const state = await ensureLoaded(); state.hooks = { enabled: input.enabled !== false }; await persist(); return state.hooks; }
export async function getTrustedHookHash(projectRoot: string): Promise<string | undefined> {
  const key = path.resolve(projectRoot);
  return (await ensureLoaded()).trustedHookHashes?.[key];
}
export async function setTrustedHookHash(projectRoot: string, hash: string): Promise<void> {
  const state = await ensureLoaded();
  const key = path.resolve(projectRoot);
  state.trustedHookHashes = { ...(state.trustedHookHashes || {}), [key]: hash };
  await persist();
}
export async function getTrustedWorkspaceHash(key: string): Promise<string | undefined> {
  return (await ensureLoaded()).trustedHookHashes?.[key];
}
export function getTrustedWorkspaceHashSync(key: string): string | undefined {
  return cache?.trustedHookHashes?.[key];
}
export async function setTrustedWorkspaceHash(key: string, hash: string): Promise<void> {
  const state = await ensureLoaded();
  state.trustedHookHashes = { ...(state.trustedHookHashes || {}), [key]: hash };
  await persist();
}
export async function getRulesConfig(): Promise<RulesConfig> { return { enabled: (await ensureLoaded()).rules?.enabled !== false }; }
export async function saveRulesConfig(input: RulesConfig) { const state = await ensureLoaded(); state.rules = { enabled: input.enabled !== false }; await persist(); return state.rules; }
export async function getAppSettings(): Promise<AppSettings> { return { ...(await ensureLoaded()).appSettings }; }

export type SearchConfig = {
  backend: SearchBackend;
  tavilyKey?: string;
  braveKey?: string;
  exaKey?: string;
  searxngBaseUrl?: string;
};

/** Resolved search configuration: sealed keys are decrypted for use and
 *  re-sealed on save. Missing/undecryptable keys come back undefined. */
export async function getSearchConfig(): Promise<SearchConfig> {
  const app = await getAppSettings();
  const unseal = (value?: string) => {
    if (!value) return undefined;
    try {
      const out = decryptSecret(value);
      return out || undefined;
    } catch {
      return undefined;
    }
  };
  return {
    backend: app.searchBackend || "auto",
    tavilyKey: unseal(app.searchApiKeys?.tavily),
    braveKey: unseal(app.searchApiKeys?.brave),
    exaKey: unseal(app.searchApiKeys?.exa),
    searxngBaseUrl: app.searchSearxngBaseUrl?.trim() || undefined,
  };
}

export async function saveSearchConfig(input: { backend?: SearchBackend; tavilyKey?: string | null; braveKey?: string | null; exaKey?: string | null; searxngBaseUrl?: string | null }): Promise<AppSettings> {
  const state = await ensureLoaded();
  const app: AppSettings = { ...(state.appSettings || {}) };
  if (input.backend) app.searchBackend = input.backend;
  if (input.searxngBaseUrl !== undefined) app.searchSearxngBaseUrl = input.searxngBaseUrl?.trim() || undefined;
  const keys: Partial<Record<"tavily" | "brave" | "exa", string>> = { ...(app.searchApiKeys || {}) };
  const apply = (slot: "tavily" | "brave" | "exa", value?: string | null) => {
    if (value === undefined) return;
    if (value === null || value === "") delete keys[slot];
    else if (!isMaskedSecret(value)) keys[slot] = encryptSecret(value);
  };
  apply("tavily", input.tavilyKey);
  apply("brave", input.braveKey);
  apply("exa", input.exaKey);
  app.searchApiKeys = Object.keys(keys).length ? keys : undefined;
  state.appSettings = app;
  await persist();
  return { ...app };
}
export async function saveAppSettings(input: AppSettings) {
  const state = await ensureLoaded();
  const prev = state.appSettings || {};
  const next: AppSettings = { ...prev, ...input };
  if (input.memoryProvider) {
    const incomingKey = input.memoryProvider.apiKey;
    if (typeof incomingKey === "string" && incomingKey.length > 0 && !isMaskedSecret(incomingKey)) {
      clearFailedSecrets("app:memoryProvider:apiKey");
    }
    next.memoryProvider = {
      ...input.memoryProvider,
      apiKey: incomingKey === undefined || isMaskedSecret(incomingKey)
        ? prev.memoryProvider?.apiKey
        : incomingKey,
    };
  }
  state.appSettings = next;
  await persist();
  return state.appSettings;
}

// ── Scheduled (cron) jobs ──────────────────────────────────────────────────
// Persisted in the same encrypted-at-rest state file as projects/providers
// (no secrets live on these records; prompts/workspace roots only).
export async function listScheduledJobs(): Promise<ScheduledJobRecord[]> {
  const state = await ensureLoaded();
  state.scheduledJobs = state.scheduledJobs || [];
  return structuredClone(state.scheduledJobs);
}
export async function saveScheduledJobs(jobs: ScheduledJobRecord[]): Promise<void> {
  const state = await ensureLoaded();
  state.scheduledJobs = Array.isArray(jobs) ? structuredClone(jobs) : [];
  await persist();
}

// ── Omnichannel gateway channels + chat bindings ────────────────────────────
// Bot tokens are encrypted at rest with the same safeStorage path as provider
// keys; a masked round-trip ("********") keeps the stored token (defensive —
// route handlers already preserve it before calling saveChannels).
export async function listChannels(): Promise<ChannelConfig[]> {
  const state = await ensureLoaded();
  state.channels = state.channels || [];
  return structuredClone(state.channels);
}
export async function saveChannels(channels: ChannelConfig[]): Promise<void> {
  const state = await ensureLoaded();
  const prevList = state.channels || [];
  const existing = new Map(prevList.map((channel) => [channel.id, channel]));
  const incomingList = Array.isArray(channels) ? structuredClone(channels) : [];
  const incomingIds = new Set(incomingList.map((channel) => channel.id));
  for (const prev of prevList) {
    if (!incomingIds.has(prev.id)) {
      clearFailedSecrets(`channel:${prev.id}:`);
    }
  }
  state.channels = incomingList.map((channel) => {
    const prev = existing.get(channel.id);
    const next = { ...channel };
    if (typeof next.token === "string" && isMaskedSecret(next.token)) {
      next.token = prev?.token ?? "";
    } else if (typeof next.token === "string" && next.token.length > 0) {
      clearFailedSecrets(`channel:${channel.id}:token`);
    }
    if (typeof next.appToken === "string" && isMaskedSecret(next.appToken)) {
      next.appToken = prev?.appToken ?? "";
    } else if (typeof next.appToken === "string" && next.appToken.length > 0) {
      clearFailedSecrets(`channel:${channel.id}:appToken`);
    }
    return next;
  });
  await persist();
}
export async function getGatewayBindings(): Promise<GatewayBindings> {
  const state = await ensureLoaded();
  state.gatewayBindings = state.gatewayBindings && typeof state.gatewayBindings === "object" ? state.gatewayBindings : {};
  return structuredClone(state.gatewayBindings);
}
export async function saveGatewayBindings(bindings: GatewayBindings): Promise<void> {
  const state = await ensureLoaded();
  state.gatewayBindings = bindings && typeof bindings === "object" ? structuredClone(bindings) : {};
  await persist();
}
// ── Session-scoped app plugin resources (open documents in the sidebar) ─────
export async function listSessionResources(sessionId: string): Promise<AppResourceRecord[]> {
  const state = await ensureLoaded();
  return structuredClone((state.sessionResources || {})[sessionId] || []);
}
export async function getSessionResource(sessionId: string, resourceId: string): Promise<AppResourceRecord | undefined> {
  const list = await listSessionResources(sessionId);
  return list.find((record) => record.id === resourceId);
}
export async function saveSessionResource(sessionId: string, record: AppResourceRecord): Promise<AppResourceRecord[]> {
  const state = await ensureLoaded();
  const buckets = { ...(state.sessionResources || {}) };
  const list = [...(buckets[sessionId] || [])];
  const next = list.map((entry) =>
    entry.appId === record.appId && entry.id !== record.id ? { ...entry, active: false } : entry
  );
  const stored: AppResourceRecord = { ...record, sessionId, active: true };
  const idx = next.findIndex((entry) => entry.id === record.id);
  if (idx >= 0) next[idx] = stored;
  else next.push(stored);
  buckets[sessionId] = next;
  state.sessionResources = buckets;
  await persist();
  return structuredClone(next);
}
export async function setActiveSessionResource(sessionId: string, appId: string, resourceId: string): Promise<AppResourceRecord[]> {
  const state = await ensureLoaded();
  const buckets = { ...(state.sessionResources || {}) };
  const list = (buckets[sessionId] || []).map((entry) =>
    entry.appId === appId ? { ...entry, active: entry.id === resourceId } : entry
  );
  buckets[sessionId] = list;
  state.sessionResources = buckets;
  await persist();
  return structuredClone(list);
}
export async function removeSessionResource(sessionId: string, resourceId: string): Promise<AppResourceRecord[]> {
  const state = await ensureLoaded();
  const buckets = { ...(state.sessionResources || {}) };
  const list = (buckets[sessionId] || []).filter((entry) => entry.id !== resourceId);
  buckets[sessionId] = list;
  state.sessionResources = buckets;
  await persist();
  return structuredClone(list);
}
export async function touchSessionResource(sessionId: string, resourceId: string): Promise<void> {
  const state = await ensureLoaded();
  const buckets = state.sessionResources || {};
  const list = buckets[sessionId];
  if (!list) return;
  buckets[sessionId] = list.map((entry) =>
    entry.id === resourceId ? { ...entry, updatedAt: new Date().toISOString() } : entry
  );
  await persist();
}

// ── Desktop app connectors (Marketplace → Apps) ─────────────────────────────
export async function getConnectedApps(): Promise<Record<string, ConnectedAppRecord>> {
  const state = await ensureLoaded();
  return structuredClone(state.connectedApps || {});
}
export async function setConnectedApp(id: string, connected: boolean): Promise<Record<string, ConnectedAppRecord>> {
  const state = await ensureLoaded();
  const next: Record<string, ConnectedAppRecord> = { ...(state.connectedApps || {}) };
  if (connected) next[id] = { connected: true, connectedAt: new Date().toISOString() };
  else if (id === "design") next[id] = { connected: false };
  else delete next[id];
  state.connectedApps = next;
  await persist();
  return structuredClone(next);
}
export async function getAppPluginModes(): Promise<Record<string, string[]>> {
  const state = await ensureLoaded();
  const out: Record<string, string[]> = {};
  for (const [id, modes] of Object.entries(state.appPluginModes || {})) {
    if (Array.isArray(modes)) out[id] = modes.map((mode) => String(mode));
  }
  return out;
}
export async function setAppPluginModes(id: string, modes: string[]): Promise<Record<string, string[]>> {
  const state = await ensureLoaded();
  const next = { ...(state.appPluginModes || {}) };
  next[id] = Array.isArray(modes) ? modes.map((mode) => String(mode)) : [];
  state.appPluginModes = next;
  await persist();
  return getAppPluginModes();
}

export async function getPluginRegistryConfig(): Promise<PluginRegistryConfig> {
  const value = (await ensureLoaded()).pluginRegistry;
  return {
    registryUrl: value?.registryUrl || DEFAULT_PLUGIN_REGISTRY_URL,
    developerCatalog: [...(value?.developerCatalog || [])],
    ...(typeof value?.devRoot === "string" && value.devRoot.trim() ? { devRoot: value.devRoot.trim() } : {}),
  };
}
export async function savePluginRegistryConfig(input: PluginRegistryConfig): Promise<PluginRegistryConfig> {
  const state = await ensureLoaded();
  state.pluginRegistry = {
    registryUrl: typeof input.registryUrl === "string" && input.registryUrl.trim() ? input.registryUrl.trim() : DEFAULT_PLUGIN_REGISTRY_URL,
    developerCatalog: Array.isArray(input.developerCatalog) ? input.developerCatalog : [],
    ...(typeof input.devRoot === "string" && input.devRoot.trim() ? { devRoot: input.devRoot.trim() } : {}),
  };
  await persist();
  return state.pluginRegistry;
}
export function maskPluginSecrets(secrets?: Record<string, string>): Record<string, string> {
  if (!secrets) return {};
  return Object.fromEntries(
    Object.entries(secrets).map(([key, value]) => [key, value ? SECRET_MASK : ""])
  );
}
export async function getPersistedPluginStates(): Promise<Record<string, PersistedPluginState>> {
  const state = await ensureLoaded();
  const out: Record<string, PersistedPluginState> = {};
  for (const [id, entry] of Object.entries(state.pluginStates || {})) {
    if (!entry) continue;
    out[id] = {
      enabled: entry.enabled === true,
      approvedPermissions: [...(entry.approvedPermissions || [])],
      ...(entry.secrets ? { secrets: { ...entry.secrets } } : {}),
      ...(entry.approvedAt ? { approvedAt: entry.approvedAt } : {}),
    };
  }
  return out;
}
export async function getPersistedPluginState(pluginId: string): Promise<PersistedPluginState | undefined> {
  const cleanId = assertSafeStoreId(pluginId.trim().toLowerCase(), "plugin id");
  const state = await ensureLoaded();
  const entry = state.pluginStates?.[cleanId];
  if (!entry) return undefined;
  return {
    enabled: entry.enabled === true,
    approvedPermissions: [...(entry.approvedPermissions || [])],
    ...(entry.secrets ? { secrets: { ...entry.secrets } } : {}),
    ...(entry.approvedAt ? { approvedAt: entry.approvedAt } : {}),
  };
}
export async function savePersistedPluginState(
  pluginId: string,
  patch: Partial<PersistedPluginState>,
): Promise<PersistedPluginState> {
  const cleanId = assertSafeStoreId(pluginId.trim().toLowerCase(), "plugin id");
  const state = await ensureLoaded();
  state.pluginStates = state.pluginStates || {};
  const existing = state.pluginStates[cleanId];
  let mergedSecrets: Record<string, string> | undefined = existing?.secrets ? { ...existing.secrets } : undefined;
  if (patch.secrets !== undefined) {
    const nextSecrets: Record<string, string> = { ...(existing?.secrets || {}) };
    for (const [rawKey, rawVal] of Object.entries(patch.secrets)) {
      const key = rawKey.trim();
      if (!key) continue;
      const val = typeof rawVal === "string" ? rawVal : String(rawVal ?? "");
      if (isMaskedSecret(val)) {
        if (existing?.secrets?.[key] !== undefined) nextSecrets[key] = existing.secrets[key];
      } else if (val === "") {
        delete nextSecrets[key];
      } else {
        nextSecrets[key] = val;
      }
    }
    mergedSecrets = Object.keys(nextSecrets).length > 0 ? nextSecrets : undefined;
    clearFailedSecrets(`plugin:${cleanId}:`);
  }
  const next: PersistedPluginState = {
    enabled: patch.enabled !== undefined ? patch.enabled === true : (existing?.enabled ?? false),
    approvedPermissions: patch.approvedPermissions !== undefined
      ? [...patch.approvedPermissions]
      : [...(existing?.approvedPermissions || [])],
    ...(mergedSecrets ? { secrets: mergedSecrets } : {}),
    ...(patch.approvedAt !== undefined
      ? { approvedAt: patch.approvedAt }
      : existing?.approvedAt
        ? { approvedAt: existing.approvedAt }
        : {}),
  };
  state.pluginStates[cleanId] = next;
  await persist();
  return {
    enabled: next.enabled,
    approvedPermissions: [...next.approvedPermissions],
    ...(next.secrets ? { secrets: { ...next.secrets } } : {}),
    ...(next.approvedAt ? { approvedAt: next.approvedAt } : {}),
  };
}
export async function deletePersistedPluginState(pluginId: string): Promise<void> {
  const cleanId = assertSafeStoreId(pluginId.trim().toLowerCase(), "plugin id");
  const state = await ensureLoaded();
  if (state.pluginStates && cleanId in state.pluginStates) {
    delete state.pluginStates[cleanId];
    clearFailedSecrets(`plugin:${cleanId}:`);
    await persist();
  }
}
export async function getNotebookParserConfig(): Promise<NotebookParserConfig> {
  const configured = (await ensureLoaded()).notebookParser;
  return {
    provider: configured?.provider === "llamaparse" ? "llamaparse" : "local",
    enabled: configured?.enabled === true,
    apiKey: configured?.apiKey || "",
    baseUrl: configured?.baseUrl || "https://api.cloud.llamaindex.ai",
    tier: configured?.tier || "cost_effective",
    version: configured?.version || "latest",
    timeoutSeconds: Math.max(30, configured?.timeoutSeconds || 600),
  };
}
export async function saveNotebookParserConfig(input: Partial<NotebookParserConfig>) {
  const state = await ensureLoaded();
  const current = await getNotebookParserConfig();
  state.notebookParser = {
    ...current,
    ...input,
    provider: input.provider === "llamaparse" ? "llamaparse" : input.provider === "local" ? "local" : current.provider,
    tier: input.tier || current.tier,
    baseUrl: (input.baseUrl || current.baseUrl).trim().replace(/\/+$/, ""),
    version: (input.version || current.version).trim() || "latest",
    timeoutSeconds: Math.max(30, Math.min(3600, Number(input.timeoutSeconds || current.timeoutSeconds) || 600)),
    apiKey: input.apiKey ?? current.apiKey,
  };
  if (state.notebookParser.apiKey && state.notebookParser.apiKey !== SECRET_MASK) clearFailedSecrets("parser");
  await persist();
  return state.notebookParser;
}

// Declared here so store mutations can drop the cached MCP client when server
// config changes; the implementation lives in mcp-service.ts to avoid a cycle.
let mcpCacheInvalidator: (() => void) | null = null;
export function onMcpConfigChanged(invalidate: () => void) { mcpCacheInvalidator = invalidate; }
function invalidateMcpClientCache() { mcpCacheInvalidator?.(); }
