// Shared target resolution for headless runs (scheduled jobs, gateway chats):
// pick the workspace + provider/model, including the env-key fallback used by
// plain-Node daemons where OS-encrypted stored keys are unavailable.

import path from "node:path";
import type { ProjectRecord, ProviderConfig } from "./store.js";

export type RunProviderSelection = { provider: ProviderConfig; model: string; effort?: string };

function isLocalLoopbackUrl(raw?: string): boolean {
  const value = String(raw || "").trim();
  if (!value) return false;
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0" || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

/** True when a provider is enabled and either has an API key or is a keyless local endpoint (Ollama / loopback URL). */
export function isProviderUsable(provider: ProviderConfig): boolean {
  if (!provider || provider.enabled === false) return false;
  if (String(provider.apiKey || "").trim()) return true;
  if (provider.provider === "ollama") return true;
  return isLocalLoopbackUrl(provider.baseUrl);
}

/**
 * Resolve provider + model (+ optional effort) for a headless/gateway run.
 * Precedence:
 * 1. Explicit override (`options.providerId` / `options.model`). Throws if explicit providerId is missing/disabled/unkeyed.
 * 2. Active Nexus UI selection (`defaultProviderId` / `defaultModel` / `defaultEffort`).
 * 3. Bound session's saved model (`sessionModel`).
 * 4. First usable provider + first model, or env-key fallback (NEXUS_API_KEY / OPENAI_API_KEY).
 */
export function selectRunProvider(
  providers: ProviderConfig[],
  options: {
    providerId?: string;
    model?: string;
    defaultProviderId?: string;
    defaultModel?: string;
    defaultEffort?: string;
    sessionModel?: { providerId?: string; model?: string; effort?: string };
    label: string;
  },
): RunProviderSelection {
  const label = options.label;
  const usable = (providers || []).filter(isProviderUsable);
  const pickValidModel = (p: ProviderConfig, candidate?: string): string => {
    const trimmed = String(candidate || "").trim();
    if (!trimmed) return "";
    if (!p.models?.length || p.models.includes(trimmed)) return trimmed;
    return "";
  };

  let provider: ProviderConfig | undefined;
  let chosenModel = "";
  let chosenEffort: string | undefined;

  if (options.providerId) {
    provider = usable.find((entry) => entry.id === options.providerId);
    if (!provider) {
      throw new Error(
        `${label}: provider "${options.providerId}" is missing, disabled, or has no API key. Update the task or reconnect the provider.`,
      );
    }
    chosenModel = String(options.model || "").trim()
      || (options.defaultProviderId === provider.id ? pickValidModel(provider, options.defaultModel) : "")
      || (provider.models?.[0] || "").trim();
    if (!options.model && options.defaultProviderId === provider.id && options.defaultEffort) {
      chosenEffort = options.defaultEffort.trim() || undefined;
    }
  } else {
    // 2. Active Nexus selection
    if (options.defaultProviderId) {
      const defProv = usable.find((entry) => entry.id === options.defaultProviderId);
      if (defProv) {
        provider = defProv;
        chosenModel = String(options.model || "").trim()
          || pickValidModel(defProv, options.defaultModel)
          || (defProv.models?.[0] || "").trim();
        chosenEffort = options.defaultEffort?.trim() || undefined;
      }
    }
    // 3. Bound session's saved model
    if (!provider && options.sessionModel?.providerId) {
      const sessProv = usable.find((entry) => entry.id === options.sessionModel?.providerId);
      if (sessProv) {
        provider = sessProv;
        chosenModel = String(options.model || "").trim()
          || pickValidModel(sessProv, options.sessionModel.model)
          || (sessProv.models?.[0] || "").trim();
        chosenEffort = options.sessionModel.effort?.trim() || undefined;
      }
    }
    // 4. First usable provider or env fallback
    if (!provider) {
      provider = usable[0];
      if (!provider) {
        const envKey = String(process.env.NEXUS_API_KEY || process.env.OPENAI_API_KEY || "").trim();
        if (envKey) {
          const envModel = String(process.env.NEXUS_MODEL || "").trim();
          provider = {
            id: "headless",
            label: "Environment",
            provider: process.env.NEXUS_PROVIDER_KIND || "openai",
            apiKey: envKey,
            ...(process.env.NEXUS_BASE_URL ? { baseUrl: process.env.NEXUS_BASE_URL } : {}),
            models: envModel ? [envModel] : ["gpt-4.1-mini"],
          };
        }
      }
      if (!provider) {
        throw new Error(
          `${label}: no configured provider with an API key. Connect a provider in Settings, then try again.`,
        );
      }
      chosenModel = String(options.model || "").trim() || (provider.models?.[0] || "").trim();
    }
  }

  const model = chosenModel.trim();
  if (!model) {
    throw new Error(`${label}: provider "${provider.label || provider.id}" has no models configured.`);
  }
  return { provider, model, ...(chosenEffort ? { effort: chosenEffort } : {}) };
}

/** Find a project by id, then by matching root path. Returns null when not found. */
export function findRunProject(
  projects: ProjectRecord[],
  options: { projectId?: string; projectRoot?: string },
): ProjectRecord | null {
  if (options.projectId) {
    const byId = (projects || []).find((project) => project.id === options.projectId);
    if (byId) return byId;
  }
  const root = options.projectRoot ? path.resolve(options.projectRoot) : "";
  if (root) {
    const byRoot = (projects || []).find((project) => path.resolve(project.root).toLowerCase() === root.toLowerCase());
    if (byRoot) return byRoot;
  }
  return null;
}
