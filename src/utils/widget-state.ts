/**
 * Lightweight bounded persistence for interactive Intelligent UI widget &
 * visual sandbox state across thread switches and app reloads.
 */

const STORAGE_KEY = "nexus:intelligent-ui-state:v1";
const MAX_ENTRIES = 200;

type StoredEntry = {
  updatedAt: number;
  data: unknown;
};

type StateStoreMap = Record<string, StoredEntry>;

function readStore(): StateStoreMap {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as StateStoreMap)
      : {};
  } catch {
    return {};
  }
}

function writeStore(store: StateStoreMap): void {
  if (typeof localStorage === "undefined") return;
  try {
    const keys = Object.keys(store);
    if (keys.length > MAX_ENTRIES) {
      keys.sort((a, b) => (store[a]?.updatedAt ?? 0) - (store[b]?.updatedAt ?? 0));
      for (const oldKey of keys.slice(0, keys.length - MAX_ENTRIES)) {
        delete store[oldKey];
      }
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Quota / private mode — fail silently without interrupting interaction.
  }
}

export function loadWidgetState<T = Record<string, unknown>>(key?: string): T | null {
  if (!key) return null;
  const store = readStore();
  const entry = store[key];
  if (!entry || entry.data === undefined) return null;
  return entry.data as T;
}

export function saveWidgetState(key: string | undefined, data: unknown): void {
  if (!key) return;
  const store = readStore();
  store[key] = { updatedAt: Date.now(), data };
  writeStore(store);
}

export function clearWidgetState(key?: string): void {
  if (!key) return;
  const store = readStore();
  if (!(key in store)) return;
  delete store[key];
  writeStore(store);
}
