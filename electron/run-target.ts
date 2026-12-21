// Shared target resolution for headless runs (scheduled jobs, gateway chats):
// pick the workspace + provider/model, including the env-key fallback used by
// plain-Node daemons where OS-encrypted stored keys are unavailable.

import path from "node:path";
import type { ProjectRecord, ProviderConfig } from "./store.js";

export type RunProviderSelection = { provider: ProviderConfig; model: string };

/**
 * Resolve provider + model for a headless run.
 * - Explicit providerId must match a usable (enabled, keyed) provider.
 * - Otherwise the first usable provider wins.
 * - With no usable provider, NEXUS_API_KEY / OPENAI_API_KEY provides a
 *   synthetic provider (NEXUS_PROVIDER_KIND / NEXUS_BASE_URL / NEXUS_MODEL).
 */
export function selectRunProvider(
  providers: ProviderConfig[],
  options: { providerId?: string; model?: string; label: string },
): RunProviderSelection {
  const label = options.label;
  const usable = (providers || []).filter((provider) => provider.enabled !== false && String(provider.apiKey || "").trim());
  let provider: ProviderConfig | undefined;
  if (options.providerId) {
    provider = usable.find((entry) => entry.id === options.providerId);
    if (!provider) {
      throw new Error(
        `${label}: provider "${options.providerId}" is missing, disabled, or has no API key. Update the task or reconnect the provider.`,
      );
    }
  } else {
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
  }
  const model = (options.model || provider.models?.[0] || "").trim();
  if (!model) {
    throw new Error(`${label}: provider "${provider.label || provider.id}" has no models configured.`);
  }
  return { provider, model };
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
