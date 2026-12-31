// Pure, Electron-free security sanitizers shared by IPC routes and unit tests.
import path from "node:path";

/** Strip raw search API key blobs and mask memoryProvider.apiKey before crossing IPC to the renderer. */
export function sanitizeAppSettingsForRenderer<T extends Record<string, any>>(settings: T): Omit<T, "searchApiKeys"> {
  const { searchApiKeys: _omit, memoryProvider, ...safe } = settings || ({} as T);
  return {
    ...safe,
    ...(memoryProvider
      ? { memoryProvider: { ...memoryProvider, apiKey: memoryProvider.apiKey ? "********" : "" } }
      : {}),
  } as Omit<T, "searchApiKeys">;
}

export type PluginRegistryLike = {
  registryUrl?: string;
  devRoot?: string;
  developerCatalog?: Array<{ id: string; name: string; source: string; [key: string]: unknown }>;
};

/**
 * Renderer calls to `plugins:registry:save` may update the HTTPS registry URL
 * or clear `devRoot`, but can never inject arbitrary local paths into
 * `developerCatalog` or set an unpicked `devRoot`.
 */
export function sanitizePluginRegistrySave<T extends PluginRegistryLike>(
  existing: T,
  incoming: unknown,
  lastPickedDevRoot: string | null,
  platform: NodeJS.Platform = process.platform
): PluginRegistryLike {
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
    throw new Error("Plugin registry configuration must be an object.");
  }
  const raw = incoming as { registryUrl?: unknown; devRoot?: unknown };
  const registryUrl = typeof raw.registryUrl === "string" ? raw.registryUrl.trim() : existing.registryUrl;
  if (registryUrl) {
    if (registryUrl.length > 2048) {
      throw new Error("Registry URL is too long.");
    }
    let parsed: URL;
    try {
      parsed = new URL(registryUrl);
    } catch {
      throw new Error("Registry URL must be a valid https:// URL.");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("Registry URL must use https://.");
    }
  }
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  let devRoot: string | undefined;
  const incomingDevRoot = typeof raw.devRoot === "string" ? raw.devRoot.trim() : "";
  if (incomingDevRoot) {
    const normIncoming = norm(incomingDevRoot);
    const matchesExisting = Boolean(existing.devRoot && norm(existing.devRoot) === normIncoming);
    const matchesPicked = Boolean(lastPickedDevRoot && norm(lastPickedDevRoot) === normIncoming);
    if (!matchesExisting && !matchesPicked) {
      throw new Error("Developer plugin root must be selected via the native folder picker.");
    }
    devRoot = incomingDevRoot;
  }
  return {
    ...(registryUrl ? { registryUrl } : {}),
    ...(devRoot ? { devRoot } : {}),
    developerCatalog: Array.isArray(existing.developerCatalog) ? existing.developerCatalog : [],
  };
}

/**
 * Only permit reusing stored managed MCP credentials (via SECRET_MASK) when
 * the requested URL origin matches the existing server's origin or a known
 * preset URL origin for that app. Prevents testing against an attacker URL
 * from exfiltrating saved tokens/headers.
 */
export function canReuseManagedMcpSecrets(input: {
  requestedUrl?: string;
  existingUrl?: string;
  presetUrls?: Array<string | undefined>;
}): boolean {
  const rawRequested = String(input.requestedUrl || "").trim();
  if (!rawRequested) return true;
  let requestedOrigin: string;
  try {
    requestedOrigin = new URL(rawRequested).origin;
  } catch {
    return false;
  }
  const allowedOrigins = new Set<string>();
  for (const candidate of [input.existingUrl, ...(input.presetUrls || [])]) {
    const trimmed = String(candidate || "").trim();
    if (!trimmed) continue;
    try {
      allowedOrigins.add(new URL(trimmed).origin);
    } catch { /* ignore invalid candidate */ }
  }
  return allowedOrigins.has(requestedOrigin);
}
