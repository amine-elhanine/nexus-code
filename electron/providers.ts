
/**
 * Calculates the auto-compaction threshold for a model's context window:
 * a flat 85% of the window. The 15% completion headroom is what the trigger
 * leaves for the in-flight call; a rare overflow past that is recovered by
 * the context-window-error path (compact + relaunch), so max output tokens
 * are not additionally reserved here. `maxOutput` is kept in the signature
 * for call-site compatibility but no longer moves the threshold.
 */
export function computeCompactionThreshold(contextWindow: number, _maxOutput?: number): number {
  const ctx = Math.max(4096, contextWindow || 128_000);
  return Math.floor(ctx * 0.85);
}

import { createChatClient, defaultEndpointForProvider, resolveModelEndpoint } from "./agentcore/llm/factory.js";
import type { ChatClient } from "./agentcore/llm/types.js";
import type { ChatEndpointKind, ProviderConfig } from "./store.js";

export type { ChatEndpointKind };
export { defaultEndpointForProvider, resolveModelEndpoint };

/**
 * The Zen gateway identifies official clients by HTTP headers; the header set
 * and base-URL routing live in agentcore/llm/factory.ts now.
 */

export type ProviderDefinition = {
  id: string;
  label: string;
  packageName: string;
  envKey: string;
  defaultBaseUrl?: string;
  /** Seed models offered when a connection is created — users can add/remove any. */
  models: string[];
  modelEfforts?: Record<string, string[]>;
};

// Preconfigured provider catalog. Every entry except `custom` (and resource-
// specific `azure`) carries a defaultBaseUrl so "select provider → paste key →
// connect" works without typing an endpoint. `models` are curated defaults;
// each connection stays fully editable (add/rename/remove any model) and can
// pull the full catalog from the endpoint via GET /models.
export const PROVIDERS: ProviderDefinition[] = [
  {
    id: "openai",
    label: "OpenAI",
    packageName: "builtin",
    envKey: "OPENAI_API_KEY",
    defaultBaseUrl: "https://api.openai.com/v1",
    models: ["gpt-5.5", "gpt-5.5-mini", "gpt-4.1", "gpt-4.1-mini", "o3", "o4-mini"],
    modelEfforts: {
      "gpt-5.5": ["none", "low", "medium", "high"],
      "gpt-5.5-mini": ["none", "low", "medium", "high"],
      "o3": ["low", "medium", "high"],
      "o4-mini": ["low", "medium", "high"],
    },
  },
  {
    id: "anthropic",
    label: "Claude (Anthropic)",
    packageName: "builtin",
    envKey: "ANTHROPIC_API_KEY",
    defaultBaseUrl: "https://api.anthropic.com",
    models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
    modelEfforts: {
      "claude-opus-4-6": ["low", "medium", "high", "max"],
      "claude-sonnet-4-6": ["low", "medium", "high", "max"],
    },
  },
  {
    id: "google",
    label: "Google Gemini",
    packageName: "builtin",
    envKey: "GOOGLE_API_KEY",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    models: ["gemini-3.7-pro", "gemini-3.7-flash", "gemini-2.5-flash"],
    modelEfforts: {
      "gemini-3.7-pro": ["none", "low", "medium", "high"],
      "gemini-3.7-flash": ["none", "low", "medium", "high"],
      "gemini-2.5-flash": ["none", "low", "medium", "high"],
    },
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    packageName: "builtin",
    envKey: "OPENROUTER_API_KEY",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    models: ["anthropic/claude-sonnet-4.6", "openai/gpt-5.5", "google/gemini-3.7-pro"],
    modelEfforts: {
      "openai/gpt-5.5": ["none", "low", "medium", "high"],
      "google/gemini-3.7-pro": ["none", "low", "medium", "high"],
      "anthropic/claude-sonnet-4.6": ["low", "medium", "high", "max"],
    },
  },
  {
    // Aggregator gateway: model IDs vary by account/catalog, so no seed models —
    // the connection page's "Fetch models from endpoint" fills the list.
    id: "tokenrouter",
    label: "TokenRouter",
    packageName: "builtin",
    envKey: "TOKENROUTER_API_KEY",
    defaultBaseUrl: "https://api.tokenrouter.com/v1",
    models: [],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    packageName: "builtin",
    envKey: "DEEPSEEK_API_KEY",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    models: ["deepseek-chat", "deepseek-reasoner", "deepseek-v4-pro", "deepseek-v4-flash"],
    modelEfforts: {
      "deepseek-reasoner": ["low", "medium", "high"],
      "deepseek-v4-pro": ["low", "medium", "high"],
    },
  },
  {
    id: "zai",
    label: "Z.AI (GLM)",
    packageName: "builtin",
    envKey: "ZAI_API_KEY",
    defaultBaseUrl: "https://api.z.ai/api/paas/v4",
    models: ["glm-5.4", "glm-5.3", "glm-5.2", "glm-4.7-flash"],
  },
  {
    id: "moonshot",
    label: "Moonshot (Kimi)",
    packageName: "builtin",
    envKey: "MOONSHOT_API_KEY",
    defaultBaseUrl: "https://api.moonshot.ai/v1",
    models: ["kimi-k3", "kimi-k2.6", "kimi-k2.5"],
  },
  {
    id: "nvidia",
    label: "NVIDIA NIM",
    packageName: "builtin",
    envKey: "NVIDIA_API_KEY",
    defaultBaseUrl: "https://integrate.api.nvidia.com/v1",
    models: [
      "nvidia/nemotron-3-ultra-550b-a55b",
      "nvidia/nemotron-3.5-super-vl",
      "deepseek-ai/deepseek-v4-pro",
      "qwen/qwen3-next-80b-a3b-instruct",
      "openai/gpt-oss-120b",
    ],
  },
  {
    id: "mimo",
    label: "Xiaomi MiMo",
    packageName: "builtin",
    envKey: "MIMO_API_KEY",
    defaultBaseUrl: "https://api.xiaomimimo.com/v1",
    models: ["mimo-v2-pro", "mimo-v2-flash"],
  },
  {
    id: "minimax",
    label: "MiniMax",
    packageName: "builtin",
    envKey: "MINIMAX_API_KEY",
    defaultBaseUrl: "https://api.minimax.io/v1",
    models: ["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash", "MiniMax-M3", "DeepSeek-Flash"],
  },
  {
    id: "qwen",
    label: "Qwen (DashScope)",
    packageName: "builtin",
    envKey: "DASHSCOPE_API_KEY",
    defaultBaseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    models: ["qwen4-max", "qwen3.7-plus", "qwen3.8-flash"],
  },
  {
    id: "mistral",
    label: "Mistral",
    packageName: "builtin",
    envKey: "MISTRAL_API_KEY",
    defaultBaseUrl: "https://api.mistral.ai/v1",
    models: ["mistral-large-latest", "codestral-latest", "mistral-small-latest"],
  },
  { id: "groq", label: "Groq", packageName: "builtin", envKey: "GROQ_API_KEY", defaultBaseUrl: "https://api.groq.com/openai/v1", models: ["openai/gpt-oss-120b", "llama-4-scout-17b-16e-instruct", "qwen/qwen3-32b"] },
  { id: "xai", label: "xAI", packageName: "builtin", envKey: "XAI_API_KEY", defaultBaseUrl: "https://api.x.ai/v1", models: ["grok-4", "grok-4-fast", "grok-3-mini"] },
  {
    id: "opencode-zen",
    label: "OpenCode Zen",
    packageName: "builtin",
    envKey: "OPENCODE_API_KEY",
    defaultBaseUrl: "https://opencode.ai/zen/v1",
    models: ["kimi-k2.6", "kimi-k2.5", "deepseek-v4-pro", "deepseek-v4-flash", "glm-5.2", "qwen3.7-max", "claude-opus-4-6", "claude-sonnet-4-6", "gpt-5.5"],
    modelEfforts: {
      "gpt-5.5": ["none", "low", "medium", "high"],
      "deepseek-v4-pro": ["low", "medium", "high"],
      "claude-opus-4-6": ["low", "medium", "high", "max"],
      "claude-sonnet-4-6": ["low", "medium", "high", "max"],
    },
  },
  { id: "together", label: "Together AI", packageName: "builtin", envKey: "TOGETHER_AI_API_KEY", defaultBaseUrl: "https://api.together.xyz/v1", models: ["Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8", "meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8"] },
  { id: "fireworks", label: "Fireworks", packageName: "builtin", envKey: "FIREWORKS_API_KEY", defaultBaseUrl: "https://api.fireworks.ai/inference/v1", models: ["accounts/fireworks/models/glm-5p2", "accounts/fireworks/models/qwen3-coder"] },
  { id: "cerebras", label: "Cerebras", packageName: "builtin", envKey: "CEREBRAS_API_KEY", defaultBaseUrl: "https://api.cerebras.ai/v1", models: ["gpt-oss-120b", "qwen-3-32b", "llama-3.3-70b"] },
  { id: "ollama", label: "Ollama", packageName: "builtin", envKey: "", defaultBaseUrl: "http://127.0.0.1:11434", models: ["qwen3-coder", "devstral", "llama3.3"] },
  {
    id: "azure",
    label: "Azure OpenAI",
    packageName: "builtin",
    envKey: "AZURE_OPENAI_API_KEY",
    models: ["gpt-5.5", "gpt-4.1", "o3"],
    modelEfforts: {
      "gpt-5.5": ["none", "low", "medium", "high"],
      "o3": ["low", "medium", "high"],
    },
  },
  { id: "custom", label: "Custom (OpenAI-compatible)", packageName: "builtin", envKey: "CUSTOM_API_KEY", models: [] },
];

/** Default models + seeded metadata a new connection receives from its catalog entry. */
export function getProviderSeed(def: ProviderDefinition): {
  models: string[];
  modelEfforts: Record<string, string[]>;
  modelContextWindows: Record<string, number>;
  modelMaxOutputs: Record<string, number>;
} {
  const models = Array.from(new Set((def.models || []).map((m) => m.trim()).filter(Boolean)));
  const modelEfforts: Record<string, string[]> = {};
  const modelContextWindows: Record<string, number> = {};
  const modelMaxOutputs: Record<string, number> = {};
  for (const model of models) {
    const efforts = def.modelEfforts?.[model];
    if (efforts?.length) modelEfforts[model] = [...efforts];
    const ctx = resolveModelContextWindow(def.id, model, undefined, def);
    if (ctx) modelContextWindows[model] = ctx;
    const maxOut = resolveModelMaxOutput(def.id, model, undefined, def);
    if (maxOut) modelMaxOutputs[model] = maxOut;
  }
  return { models, modelEfforts, modelContextWindows, modelMaxOutputs };
}

export function getProviderDefinition(providerId: string) { return PROVIDERS.find((provider) => provider.id === providerId) ?? PROVIDERS[0]; }

export type ModelChatOptions = {
  reasoningEffort?: string;
};

export const KNOWN_MODEL_EFFORTS: Record<string, string[]> = {
  // OpenAI reasoning models
  "o1": ["low", "medium", "high"],
  "o1-mini": ["low", "medium", "high"],
  "o1-preview": ["low", "medium", "high"],
  "o3": ["low", "medium", "high"],
  "o3-mini": ["low", "medium", "high"],
  "o4-mini": ["low", "medium", "high"],
  "gpt-5.5": ["none", "low", "medium", "high"],
  "gpt-5.5-mini": ["none", "low", "medium", "high"],
  "gpt-5": ["none", "low", "medium", "high"],
  "gpt-5-mini": ["none", "low", "medium", "high"],

  // Anthropic extended thinking models
  "claude-opus-4-6": ["low", "medium", "high", "max"],
  "claude-sonnet-4-6": ["low", "medium", "high", "max"],
  "claude-3-7-sonnet": ["low", "medium", "high", "max"],
  "claude-3.7-sonnet": ["low", "medium", "high", "max"],
  "claude-3-7-sonnet-latest": ["low", "medium", "high", "max"],

  // Google Gemini thinking models
  "gemini-3.7-pro": ["none", "low", "medium", "high"],
  "gemini-3.7-flash": ["none", "low", "medium", "high"],
  "gemini-2.5-flash": ["none", "low", "medium", "high"],
  "gemini-2.0-flash-thinking-exp": ["none", "low", "medium", "high"],
  "gemini-2.0-flash-thinking": ["none", "low", "medium", "high"],

  // DeepSeek reasoning models
  "deepseek-reasoner": ["low", "medium", "high"],
  "deepseek-r1": ["low", "medium", "high"],
  "deepseek-v4-pro": ["low", "medium", "high"],
};

export function resolveModelEfforts(
  providerId: string,
  modelName: string,
  providerConfig?: ProviderConfig,
  providerDef?: ProviderDefinition
): string[] {
  if (!modelName) return [];
  const normalized = modelName.trim().toLowerCase();
  const basename = normalized.includes("/") ? normalized.split("/").pop()! : normalized;

  if (providerConfig?.modelEfforts) {
    if (providerConfig.modelEfforts[modelName] !== undefined) {
      return [...providerConfig.modelEfforts[modelName]!];
    }
    if (providerConfig.modelEfforts[basename] !== undefined) {
      return [...providerConfig.modelEfforts[basename]!];
    }
  }

  if (providerDef?.modelEfforts) {
    if (providerDef.modelEfforts[modelName] !== undefined) {
      return [...providerDef.modelEfforts[modelName]!];
    }
    if (providerDef.modelEfforts[basename] !== undefined) {
      return [...providerDef.modelEfforts[basename]!];
    }
  }

  if (KNOWN_MODEL_EFFORTS[normalized]) return [...KNOWN_MODEL_EFFORTS[normalized]];
  if (KNOWN_MODEL_EFFORTS[basename]) return [...KNOWN_MODEL_EFFORTS[basename]];

  if (/^o[134](-|$)/.test(basename)) return ["low", "medium", "high"];
  if (basename.startsWith("gpt-5")) return ["none", "low", "medium", "high"];
  if (basename.includes("reasoner") || basename.includes("-r1")) return ["low", "medium", "high"];
  if (basename.includes("thinking")) return ["none", "low", "medium", "high"];
  if (/claude-(3[-.]7|opus-4|sonnet-4)/.test(basename)) return ["low", "medium", "high", "max"];
  // Reasoning-capable families served behind OpenAI-compatible endpoints
  // (GLM 4.5+, Kimi K2/K3, MiniMax M2+, Qwen 3.5+/4, DeepSeek V4, Nemotron,
  // MiMo v2) all accept the standard effort ladder when the catalog/endpoint
  // does not publish an explicit list.
  if (/^(?:glm-(?:4\.[567]|5(?:[.-]|$))|kimi-k[23](?:[.-]|$)|minimax-m[234](?:[.-]|$)|qwen(?:3\.[5-9]|4)(?:[.-]|$)|deepseek-v4(?:[.-]|$)|nemotron(?:[.-]|$)|mimo-v2(?:\.[0-9]+)?(?:[.-]|$))/.test(basename)) {
    return ["none", "low", "medium", "high"];
  }

  return [];
}

export function formatEffortLabel(effort: string): string {
  switch (effort.toLowerCase()) {
    case "none": return "None (Disabled)";
    case "minimal": return "Minimal";
    case "low": return "Low";
    case "medium": return "Medium";
    case "high": return "High";
    case "xhigh": return "Extra High";
    case "max": return "Max";
    default: return effort.charAt(0).toUpperCase() + effort.slice(1);
  }
}

export async function createChatModel(config: ProviderConfig, modelName: string, options?: ModelChatOptions): Promise<ChatClient> {
  const known = PROVIDERS.find((provider) => provider.id === config.provider);
  const envKey = known?.envKey || "";
  const key = config.apiKey || (envKey ? process.env[envKey] : "") || "";
  const withKey: ProviderConfig = { ...config, apiKey: key };
  return createChatClient(withKey, modelName, { reasoningEffort: options?.reasoningEffort });
}

export type RemoteModelsResult = {
  models: string[];
  modelEfforts: Record<string, string[]>;
  modelContextWindows?: Record<string, number>;
  modelMaxOutputs?: Record<string, number>;
  defaultEfforts?: Record<string, string>;
};

// Query an OpenAI-compatible endpoint's model list (GET /models). Tries the base
// URL as given, then falls back to appending /v1 for hosts configured without it.
export async function fetchRemoteModels(baseUrl: string, apiKey?: string): Promise<RemoteModelsResult> {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) throw new Error("Enter a valid http(s) base URL first.");
  const headers: Record<string, string> = {};
  if (apiKey && apiKey !== "********") headers.Authorization = `Bearer ${apiKey}`;
  const candidates = base.endsWith("/v1") ? [base] : [base, `${base}/v1`];
  let lastError: Error | null = null;
  for (const candidate of candidates) {
    try {
      const response = await fetch(`${candidate}/models`, { headers, signal: AbortSignal.timeout(8000) });
      if (!response.ok) { lastError = new Error(`Model list request failed: ${response.status} ${response.statusText}`); continue; }
      const payload: any = await response.json();
      const raw = Array.isArray(payload) ? payload : payload?.data ?? payload?.models ?? [];
      const models: string[] = [];
      const modelEfforts: Record<string, string[]> = {};
      const modelContextWindows: Record<string, number> = {};
      const modelMaxOutputs: Record<string, number> = {};
      const defaultEfforts: Record<string, string> = {};

      for (const entry of raw) {
        const id = typeof entry === "string" ? entry : entry?.id ?? entry?.name;
        if (typeof id === "string" && Boolean(id)) {
          models.push(id);
          const derivedEfforts = deriveEffortsFromEntry(entry);
          if (derivedEfforts.length) {
            modelEfforts[id] = derivedEfforts;
          }
          if (entry?.reasoning?.default_effort && typeof entry.reasoning.default_effort === "string") {
            defaultEfforts[id] = entry.reasoning.default_effort;
          }
          const rawCtx = entry?.context_length ?? entry?.context_window ?? entry?.max_context_length ?? entry?.top_provider?.context_length;
          if (typeof rawCtx === "number" && rawCtx > 0) {
            modelContextWindows[id] = rawCtx;
          }
          const rawMaxOut = entry?.top_provider?.max_completion_tokens ?? entry?.max_completion_tokens ?? entry?.max_tokens;
          if (typeof rawMaxOut === "number" && rawMaxOut > 0) {
            modelMaxOutputs[id] = rawMaxOut;
          }
        }
      }
      if (models.length) return { models, modelEfforts, modelContextWindows, modelMaxOutputs, defaultEfforts };
      lastError = new Error("The endpoint returned no models. Add model names manually.");
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastError || new Error("Unable to reach the endpoint.");
}


export type PublicCatalogModel = {
  id: string;
  name?: string;
  context_length?: number;
  top_provider?: { context_length?: number; max_completion_tokens?: number; is_moderated?: boolean };
  architecture?: { modality?: string; tokenizer?: string; instruct_type?: string };
  reasoning?: {
    supported_efforts?: string[];
    default_effort?: string;
    mandatory?: boolean;
    default_enabled?: boolean;
  };
  supported_parameters?: string[];
};

/** Strips routing/local variant suffixes that do not change the underlying model. */
export function stripModelVariant(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/:(?:free|batch|tee|online|nitro|extended|thinking|beta|alpha)$/i, "")
    .replace(/-(?:free|cloud)$/i, "");
}

/**
 * Derives the reasoning-effort ladder from a model catalog / /models entry.
 * Prefers an explicit `reasoning.supported_efforts` list; when a model only
 * advertises reasoning capability (reasoning object or reasoning-related
 * supported_parameters) without a ladder, exposes the standard effort ladder
 * (minus "none" when reasoning is mandatory).
 */
export function deriveEffortsFromEntry(entry: any): string[] {
  if (!entry || typeof entry !== "object") return [];
  const rawEfforts = Array.isArray(entry?.reasoning?.supported_efforts)
    ? entry.reasoning.supported_efforts
    : Array.isArray(entry?.supported_efforts)
    ? entry.supported_efforts
    : Array.isArray(entry?.reasoning_efforts)
    ? entry.reasoning_efforts
    : undefined;
  if (rawEfforts) {
    const filtered = rawEfforts.filter((e: unknown): e is string => typeof e === "string" && e.trim().length > 0);
    if (filtered.length) return filtered;
  }
  const params: unknown[] = Array.isArray(entry?.supported_parameters) ? entry.supported_parameters : [];
  const hasParam = (name: string) => params.some((p) => typeof p === "string" && p.toLowerCase() === name);
  const reasoning = entry?.reasoning && typeof entry.reasoning === "object" ? (entry.reasoning as Record<string, unknown>) : undefined;
  const capable = Boolean(reasoning) || hasParam("reasoning") || hasParam("reasoning_effort") || hasParam("include_reasoning");
  if (!capable) return [];
  const ladder = ["low", "medium", "high"];
  return reasoning?.mandatory === true ? ladder : ["none", ...ladder];
}

/** Case-/variant-insensitive lookup into a model-name keyed metadata map. */
export function lookupModelRecord<T>(record: Record<string, T> | undefined, modelName: string): T | undefined {
  if (!record || !modelName) return undefined;
  const normalized = modelName.trim().toLowerCase();
  const stripped = stripModelVariant(normalized);
  const base = normalized.split("/").pop() || normalized;
  const strippedBase = stripped.split("/").pop() || stripped;
  const queries = new Set([normalized, stripped, base, strippedBase]);
  const entries = Object.entries(record);
  // Exact (case-insensitive) on full id or basename.
  for (const [key, value] of entries) {
    if (queries.has(key.trim().toLowerCase())) return value;
  }
  // Org-prefixed keys: match on the basename segment.
  for (const [key, value] of entries) {
    const keyBase = key.trim().toLowerCase().split("/").pop() || "";
    if (keyBase && queries.has(keyBase)) return value;
  }
  return undefined;
}

/**
 * Finds the catalog entry for a model name. Tolerates routing/local suffixes
 * (`:free`, `:batch`, `-free`, `-cloud`), org prefixes and dated/size-suffixed
 * local IDs, preferring exact matches over fuzzy prefix matches.
 */
export function findCatalogMatch(catalog: PublicCatalogModel[], modelName: string): PublicCatalogModel | undefined {
  if (!Array.isArray(catalog) || !modelName) return undefined;
  const normalized = modelName.trim().toLowerCase();
  if (!normalized) return undefined;
  const stripped = stripModelVariant(normalized);
  const queries = Array.from(
    new Set([
      normalized,
      stripped,
      normalized.split("/").pop() || normalized,
      stripped.split("/").pop() || stripped,
    ])
  ).filter(Boolean);
  // "~" rows are OpenRouter aliases — only used as a last resort.
  const pool = catalog.filter((m) => m && typeof m.id === "string" && m.id && !m.id.startsWith("~"));
  const entries = pool.map((model) => {
    const id = model.id.toLowerCase();
    return { model, id, base: id.split("/").pop() || id };
  });

  // 1) exact catalog id
  for (const q of queries) {
    const hit = entries.find((e) => e.id === q);
    if (hit) return hit.model;
  }
  // 2) org-prefixed id ending with /<name>
  for (const q of queries) {
    if (q.includes("/")) continue;
    const hits = entries.filter((e) => e.id.endsWith(`/${q}`));
    if (hits.length) {
      hits.sort((a, b) => a.id.length - b.id.length);
      return hits[0].model;
    }
  }
  // 3) same-org match for "org/model" inputs
  if (normalized.includes("/")) {
    const org = normalized.split("/")[0];
    const hits = entries.filter((e) => e.id.startsWith(`${org}/`) && queries.includes(e.base));
    if (hits.length) return hits[0].model;
  }
  // 4) exact basename
  for (const q of queries) {
    const qBase = q.split("/").pop() || q;
    const hit = entries.find((e) => e.base === qBase);
    if (hit) return hit.model;
  }
  // 5) separator-insensitive equality (claude-sonnet-4-6 vs claude-sonnet-4.6)
  const clean = (value: string) => value.replace(/[-_.:]/g, "");
  for (const q of queries) {
    const qBaseClean = clean(q.split("/").pop() || q);
    if (qBaseClean.length < 4) continue;
    const hit = entries.find((e) => clean(e.base) === qBaseClean || clean(e.id) === clean(q));
    if (hit) return hit.model;
  }
  // 6) prefix containment in EITHER direction (handles dated/size-suffixed
  //    local IDs like "nemotron-3.5-super-vl-120b-a12b" → "nemotron-3.5-super-vl").
  let best: { model: PublicCatalogModel; score: number } | undefined;
  const inputOrg = normalized.includes("/") ? normalized.split("/")[0] : "";
  for (const q of queries) {
    const qBaseClean = clean(q.split("/").pop() || q);
    if (qBaseClean.length < 5) continue;
    for (const e of entries) {
      const eClean = clean(e.base);
      if (eClean.length < 5) continue;
      let overlap = 0;
      if (eClean.startsWith(qBaseClean)) overlap = qBaseClean.length;
      else if (qBaseClean.startsWith(eClean)) overlap = eClean.length;
      if (!overlap) continue;
      const longer = Math.max(qBaseClean.length, eClean.length);
      if (overlap / longer < 0.6) continue;
      const sameOrg = inputOrg && e.id.startsWith(`${inputOrg}/`) ? 10 : 0;
      const score = overlap * 10 + (overlap / longer) * 100 + sameOrg;
      if (!best || score > best.score) best = { model: e.model, score };
    }
  }
  if (best) return best.model;

  // 7) alias rows ("~org/model") as a last resort.
  for (const alias of catalog) {
    if (!alias || typeof alias.id !== "string" || !alias.id.startsWith("~")) continue;
    const aliasId = alias.id.slice(1).toLowerCase();
    const aliasBase = aliasId.split("/").pop() || aliasId;
    if (queries.includes(aliasId) || queries.includes(aliasBase)) return alias;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Short-lived /models cache: discovering metadata for a batch of models (or
// the background fill on providers:list) must not hit the provider endpoint
// once per model. Errors are cached briefly too so a dead endpoint does not
// stall every model in a large import.
const remoteModelsCache = new Map<string, { timestamp: number; result?: RemoteModelsResult; error?: Error }>();
const REMOTE_MODELS_CACHE_TTL_MS = 60_000;
const REMOTE_MODELS_ERROR_TTL_MS = 15_000;

function remoteModelsCacheKey(baseUrl: string, apiKey?: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  let digest = "";
  if (apiKey && apiKey !== "********") {
    let hash = 0;
    for (let i = 0; i < apiKey.length; i++) hash = (Math.imul(hash, 31) + apiKey.charCodeAt(i)) | 0;
    digest = `${apiKey.length}:${hash}`;
  }
  return `${base}|${digest}`;
}

async function fetchRemoteModelsCached(baseUrl: string, apiKey?: string): Promise<RemoteModelsResult> {
  const key = remoteModelsCacheKey(baseUrl, apiKey);
  const now = Date.now();
  const cached = remoteModelsCache.get(key);
  if (cached) {
    if (cached.result && now - cached.timestamp < REMOTE_MODELS_CACHE_TTL_MS) return cached.result;
    if (cached.error && now - cached.timestamp < REMOTE_MODELS_ERROR_TTL_MS) throw cached.error;
  }
  try {
    const result = await fetchRemoteModels(baseUrl, apiKey);
    if (remoteModelsCache.size > 64) remoteModelsCache.clear();
    remoteModelsCache.set(key, { timestamp: now, result });
    return result;
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    if (remoteModelsCache.size > 64) remoteModelsCache.clear();
    remoteModelsCache.set(key, { timestamp: now, error: err });
    throw err;
  }
}

export function clearRemoteModelsCache(): void {
  remoteModelsCache.clear();
}

let publicCatalogCache: { timestamp: number; data: PublicCatalogModel[] } | null = null;

export async function fetchPublicCatalogModels(): Promise<PublicCatalogModel[]> {
  if (publicCatalogCache && (Date.now() - publicCatalogCache.timestamp < 10 * 60 * 1000)) {
    return publicCatalogCache.data;
  }
  try {
    const response = await fetch("https://openrouter.ai/api/v1/models", {
      headers: { "User-Agent": "nexus/0.4.5" },
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) return publicCatalogCache ? publicCatalogCache.data : [];
    const payload: any = await response.json();
    const data = Array.isArray(payload?.data) ? payload.data : [];
    publicCatalogCache = { timestamp: Date.now(), data };
    return data;
  } catch {
    return publicCatalogCache ? publicCatalogCache.data : [];
  }
}

/**
 * Automatically discovers supported reasoning efforts for a model by:
 * 1. Querying the provider's remote endpoint (if baseUrl or OpenRouter configured).
 * 2. Querying the public models catalog for remote model reasoning metadata.
 * 3. Falling back to known provider definitions and model patterns.
 */
export type EffortDiscoverySource = "remote" | "catalog" | "fallback";

export async function discoverModelEfforts(
  config: ProviderConfig,
  modelName: string
): Promise<{ efforts: string[]; source: EffortDiscoverySource }> {
  if (!modelName) return { efforts: [], source: "fallback" };

  // 1. If provider has a custom endpoint / baseUrl or is OpenRouter, query that endpoint first
  if (config.baseUrl || config.provider === "openrouter") {
    try {
      const endpoint = config.baseUrl || "https://openrouter.ai/api/v1";
      const remote = await fetchRemoteModelsCached(endpoint, config.apiKey);
      const hit = lookupModelRecord(remote.modelEfforts, modelName);
      if (hit?.length) return { efforts: hit, source: "remote" };
    } catch {
      // Fall through to public catalog / known models
    }
  }

  // 2. Query public catalog. A catalog hit is authoritative even when the
  //    model exposes no reasoning at all (an empty ladder means "standard").
  try {
    const catalog = await fetchPublicCatalogModels();
    const match = findCatalogMatch(catalog, modelName);
    if (match) {
      return { efforts: deriveEffortsFromEntry(match), source: "catalog" };
    }
  } catch {
    // Fall through
  }

  // 3. Fallback to known provider definitions and patterns
  try {
    const def = getProviderDefinition(config.provider);
    return { efforts: resolveModelEfforts(config.provider, modelName, config, def), source: "fallback" };
  } catch {
    return { efforts: resolveModelEfforts(config.provider, modelName, config), source: "fallback" };
  }
}

/** Convenience wrapper returning just the effort ladder. */
export async function autoDiscoverModelEfforts(
  config: ProviderConfig,
  modelName: string
): Promise<string[]> {
  return (await discoverModelEfforts(config, modelName)).efforts;
}


export const KNOWN_MODEL_CONTEXT_WINDOWS: Record<string, number> = {
  // Google Gemini
  "gemini-2.5-pro": 2_097_152,
  "gemini-2.0-pro": 2_097_152,
  "gemini-1.5-pro": 2_097_152,
  "gemini-1.5-pro-latest": 2_097_152,
  "gemini-3.7-pro": 1_048_576,
  "gemini-3.7-flash": 1_048_576,
  "gemini-2.5-flash": 1_048_576,
  "gemini-2.0-flash": 1_048_576,
  "gemini-2.0-flash-thinking": 1_048_576,
  "gemini-2.0-flash-thinking-exp": 1_048_576,
  "gemini-1.5-flash": 1_048_576,

  // Anthropic Claude
  "claude-3-7-sonnet": 200_000,
  "claude-3.7-sonnet": 200_000,
  "claude-3-7-sonnet-latest": 200_000,
  "claude-3-5-sonnet": 200_000,
  "claude-3.5-sonnet": 200_000,
  "claude-3-5-sonnet-latest": 200_000,
  "claude-3-5-haiku": 200_000,
  "claude-3.5-haiku": 200_000,
  "claude-3-opus": 200_000,
  "claude-opus-4-6": 200_000,
  "claude-sonnet-4-6": 200_000,

  // OpenAI
  "o3": 200_000,
  "o3-mini": 200_000,
  "o3-pro": 200_000,
  "o4-mini": 200_000,
  "o1": 200_000,
  "o1-mini": 200_000,
  "o1-preview": 200_000,
  "gpt-5": 256_000,
  "gpt-5-mini": 256_000,
  "gpt-5.5": 256_000,
  "gpt-5.5-mini": 256_000,
  "gpt-4o": 128_000,
  "gpt-4o-mini": 128_000,
  "gpt-4.1": 128_000,
  "gpt-4-turbo": 128_000,
  "gpt-4-turbo-preview": 128_000,
  "gpt-4": 8_192,
  "gpt-4-32k": 32_768,
  "gpt-3.5-turbo": 16_385,

  // DeepSeek
  "deepseek-reasoner": 131_072,
  "deepseek-chat": 131_072,
  "deepseek-r1": 131_072,
  "deepseek-v3": 131_072,
  "deepseek-v4-pro": 1_048_576,
  "deepseek-v4-flash": 1_048_576,
  "deepseek-v4.1-flash": 1_048_576,
  "deepseek-v4.1-flash-free": 1_048_576,
  "deepseek-flash": 131_072,

  // Meta LLaMA
  "llama-3.3-70b-instruct": 131_072,
  "llama-3.1-405b-instruct": 131_072,
  "llama-3.1-70b-instruct": 131_072,
  "llama-3.1-8b-instruct": 131_072,
  "llama-3-70b-instruct": 8_192,
  "llama-3-8b-instruct": 8_192,

  // Mistral
  "mistral-large-latest": 128_000,
  "mistral-small-latest": 128_000,
  "codestral-latest": 256_000,
  "mistral-medium-3-5": 128_000,

  // Qwen
  "qwen-2.5-72b-instruct": 131_072,
  "qwen-2.5-coder-32b-instruct": 131_072,
  "qwen3.5:4b": 32_768,
  "qwen3.8-max-prime": 1_000_000,
  "qwen4-max": 1_000_000,
  "qwen3.7-plus": 1_000_000,
  "qwen3.7-flash": 1_000_000,
  "qwen3.7-max": 1_000_000,
  "qwen3.8-flash": 1_000_000,
  "qwen3-next-80b-a3b-instruct": 262_144,
  "qwen-3-32b": 131_072,

  // NVIDIA
  "nemotron-3-ultra-550b-a55b": 262_144,
  "nemotron-3.5-super-vl": 1_048_576,
  "nemotron-3.5-super-vl-120b-a12b": 1_048_576,
  "nemotron-3.5-lightning": 262_144,
  "gpt-oss-120b": 131_072,

  // Zai / GLM
  "glm-4.7-flash": 131_072,
  "glm-4.5": 131_072,
  "glm-4.5-air": 131_072,
  "glm-4.6": 202_752,
  "glm-4.7": 202_752,
  "glm-5": 204_800,
  "glm-5.1": 204_800,
  "glm-5.2": 1_048_576,
  "glm-5.3": 1_048_576,
  "glm-5.3-flash": 1_048_576,
  "glm-5.3-flashx": 1_048_576,
  "glm-5.4": 1_048_576,

  // Moonshot / Kimi
  "kimi-k2.5": 262_144,
  "kimi-k2.6": 262_144,
  "kimi-k3": 1_048_576,
  "kimi-k3.1-pro": 1_048_576,

  // MiniMax
  "minimax-m4": 1_048_576,
  "minimax-m4-highspeed": 1_048_576,
  "minimax-m3.1-flash": 1_048_576,
  "minimax-m3": 1_048_576,
  "minimax-m2.7": 196_608,
  "minimax-m2.5": 65_536,

  // Xiaomi MiMo
  "mimo-v2-pro": 131_072,
  "mimo-v2-flash": 131_072,
  "mimo-v2.6-pro": 1_048_576,
  "mimo-v2.6-flash": 1_048_576,
};

export const KNOWN_MODEL_MAX_OUTPUTS: Record<string, number> = {
  "claude-opus-4-6": 64_000,
  "claude-sonnet-4-6": 64_000,
  "claude-haiku-4-5": 16_384,
  "claude-3-7-sonnet": 64_000,
  "claude-3.7-sonnet": 64_000,
  "claude-3-5-sonnet": 8_192,
  "claude-3.5-sonnet": 8_192,
  "claude-3-5-haiku": 8_192,
  "gpt-5.5": 65_536,
  "gpt-5.5-mini": 65_536,
  "gpt-5": 65_536,
  "gpt-5-mini": 65_536,
  "gpt-4.1": 32_768,
  "gpt-4.1-mini": 32_768,
  "o3": 100_000,
  "o3-mini": 100_000,
  "o4-mini": 100_000,
  "o1": 100_000,
  "o1-mini": 65_536,
  "gpt-4o": 16_384,
  "gpt-4o-mini": 16_384,
  "deepseek-reasoner": 32_768,
  "deepseek-r1": 32_768,
  "deepseek-v4-pro": 393_216,
  "deepseek-v4-flash": 393_216,
  "deepseek-v4.1-flash": 943_718,
  "deepseek-v4.1-flash-free": 943_718,
  "gemini-3.7-pro": 65_536,
  "gemini-3.7-flash": 65_536,
  "gemini-2.5-pro": 65_536,
  "gemini-2.5-flash": 65_536,
  "gemini-2.0-flash": 8_192,
  "mistral-large-latest": 32_768,
  "kimi-k2.5": 235_929,
  "kimi-k2.6": 235_929,
  "kimi-k3": 943_718,
  "glm-4.7-flash": 117_964,
  "glm-5": 128_000,
  "glm-5.1": 65_535,
  "glm-5.2": 943_718,
  "glm-5.3": 943_718,
  "glm-5.3-flash": 943_718,
  "glm-5.4": 943_718,
  "grok-4": 32_768,
  "minimax-m4": 524_288,
  "minimax-m4-highspeed": 524_288,
  "minimax-m3.1-flash": 524_288,
  "minimax-m3": 512_000,
  "qwen4-max": 131_072,
  "qwen3.7-plus": 131_072,
  "qwen3.8-flash": 65_536,
  "qwen3-next-80b-a3b-instruct": 32_768,
  "gpt-oss-120b": 32_768,
  "nemotron-3-ultra-550b-a55b": 235_929,
  "nemotron-3.5-super-vl": 943_718,
  "mimo-v2-pro": 32_768,
  "mimo-v2-flash": 16_384,
};

export function resolveModelContextWindow(
  providerId: string,
  modelName: string,
  providerConfig?: ProviderConfig,
  providerDef?: any
): number {
  if (!modelName) return 128_000;
  const normalized = modelName.trim().toLowerCase();
  const basename = normalized.includes("/") ? normalized.split("/").pop()! : normalized;

  if (providerConfig?.modelContextWindows) {
    if (providerConfig.modelContextWindows[modelName]) return providerConfig.modelContextWindows[modelName]!;
    if (providerConfig.modelContextWindows[basename]) return providerConfig.modelContextWindows[basename]!;
  }

  if (providerDef && providerDef.modelContextWindows) {
    const map = providerDef.modelContextWindows;
    if (map[modelName]) return map[modelName];
    if (map[basename]) return map[basename];
  }

  if (KNOWN_MODEL_CONTEXT_WINDOWS[normalized]) return KNOWN_MODEL_CONTEXT_WINDOWS[normalized];
  if (KNOWN_MODEL_CONTEXT_WINDOWS[basename]) return KNOWN_MODEL_CONTEXT_WINDOWS[basename];

  if (basename.includes("2m") || basename.includes("2000k")) return 2_097_152;
  if (basename.includes("1m") || basename.includes("1000k") || basename.includes("1048k")) return 1_048_576;
  if (basename.includes("512k")) return 524_288;
  if (basename.includes("256k") || basename.includes("262k")) return 262_144;
  if (basename.includes("200k")) return 200_000;
  if (basename.includes("128k") || basename.includes("131k")) return 131_072;
  if (basename.includes("64k") || basename.includes("65k")) return 65_536;
  if (basename.includes("32k")) return 32_768;
  if (basename.includes("16k")) return 16_384;
  if (basename.includes("8k")) return 8_192;

  if (basename.startsWith("gemini-")) return 1_048_576;
  if (basename.startsWith("claude-")) return 200_000;
  if (/^o[134](-|$)/.test(basename)) return 200_000;

  return 128_000;
}

export function resolveModelMaxOutput(
  providerId: string,
  modelName: string,
  providerConfig?: ProviderConfig,
  definition?: ProviderDefinition
): number | undefined {
  if (!modelName) return undefined;
  const normalized = modelName.trim().toLowerCase();
  const basename = normalized.includes("/") ? normalized.split("/").pop()! : normalized;
  if (providerConfig?.modelMaxOutputs) {
    if (providerConfig.modelMaxOutputs[modelName]) return providerConfig.modelMaxOutputs[modelName];
    if (providerConfig.modelMaxOutputs[basename]) return providerConfig.modelMaxOutputs[basename];
  }
  const known = KNOWN_MODEL_MAX_OUTPUTS[normalized] || KNOWN_MODEL_MAX_OUTPUTS[basename];
  if (known) return known;

  if (/^claude-(?:opus-4|sonnet-4|3[-.]7)/.test(basename)) return 64_000;
  if (/^claude-haiku-4/.test(basename)) return 16_384;
  if (/^gpt-5/.test(basename)) return 65_536;
  if (/^gpt-4\.1/.test(basename)) return 32_768;
  if (/^(?:o1|o3|o4-mini)(?:-|$)/.test(basename)) return 100_000;
  if (/^gemini-(?:2\.5|3)/.test(basename)) return 65_536;
  if (/^(?:mistral-large|deepseek-(?:v4|r1|reasoner)|qwen3|kimi-k[23]|glm-(?:4\.7|5)|nemotron|grok-4|llama-4)/.test(basename)) {
    return 32_768;
  }
  return undefined;
}

export function formatContextWindow(tokens: number): string {
  if (!tokens || tokens <= 0) return "";
  if (tokens >= 1_048_576 && Math.abs(tokens - Math.round(tokens / 1_048_576) * 1_048_576) < 1000) {
    return `${Math.round(tokens / 1_048_576)}M`;
  }
  if (tokens >= 1_000_000) {
    const m = (tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1);
    return `${m.replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1000) {
    if (tokens % 1000 === 0) {
      return `${Math.round(tokens / 1000)}k`;
    }
    if (tokens % 1024 === 0) {
      return `${Math.round(tokens / 1024)}k`;
    }
    const k = Math.round(tokens / 1000);
    return `${k}k`;
  }
  return `${tokens}`;
}

export function formatTokenCount(tokens: number): string {
  if (!tokens || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (tokens >= 10_000) {
    return `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return tokens.toLocaleString();
}

export async function autoDiscoverModelContextWindow(
  config: ProviderConfig,
  modelName: string
): Promise<{ contextWindow: number; maxOutput?: number; tokenizer?: string; modality?: string; source: "remote" | "catalog" | "fallback" }> {
  if (!modelName) return { contextWindow: 128_000, source: "fallback" };

  // 1. Endpoint / baseUrl query (cached; tolerant of case and variant suffixes)
  if (config.baseUrl || config.provider === "openrouter") {
    try {
      const endpoint = config.baseUrl || "https://openrouter.ai/api/v1";
      const remote = await fetchRemoteModelsCached(endpoint, config.apiKey);
      const ctx = lookupModelRecord(remote.modelContextWindows, modelName);
      const maxOut = lookupModelRecord(remote.modelMaxOutputs, modelName);
      if (ctx) {
        return { contextWindow: ctx, maxOutput: maxOut, source: "remote" };
      }
    } catch {
      // Fall through
    }
  }

  // 2. Public catalog
  try {
    const catalog = await fetchPublicCatalogModels();
    const match = findCatalogMatch(catalog, modelName);
    if (match) {
      const ctx = match.context_length || match.top_provider?.context_length;
      const maxOut = match.top_provider?.max_completion_tokens;
      if (ctx) {
        return {
          contextWindow: ctx,
          maxOutput: maxOut,
          tokenizer: match.architecture?.tokenizer,
          modality: match.architecture?.modality,
          source: "catalog",
        };
      }
    }
  } catch {
    // Fall through
  }

  // 3. Fallback
  const fallback = resolveModelContextWindow(config.provider, modelName, config);
  const maxOutput = resolveModelMaxOutput(config.provider, modelName, config);
  return { contextWindow: fallback, maxOutput, source: "fallback" };
}
