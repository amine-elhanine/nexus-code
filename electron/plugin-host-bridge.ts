// Host-side capability bridge for out-of-process executable plugins.
//
// Runner calls (`storage.*`, `network.fetch`, `workspace.readFile`,
// `workspace.listFiles`, `config.get`) arrive over NDJSON-RPC and execute here
// in the trusted main process ONLY after enforcing `requirePermission()`,
// SSRF guards (`safePublicFetch`), workspace containment (`safePath`), and
// secret-dotfile blocking. Plugins never receive raw credentials.

import { existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import electronPkg from "electron";
import { requirePermission } from "./plugin-permissions.js";
import { safePublicFetch } from "./net-guard.js";
import { safePath } from "./path-guard.js";
import type { PluginHostBridge } from "./plugin-process-host.js";

const app = (electronPkg as any)?.app || (electronPkg as any)?.default?.app;

const MAX_STORAGE_BYTES = 1024 * 1024; // 1MB per plugin
const MAX_FETCH_BYTES = 1024 * 1024; // 1MB response cap
const MAX_WORKSPACE_READ_BYTES = 256 * 1024; // 256KB file read cap
const MAX_WORKSPACE_LIST_ENTRIES = 500;
const BLOCKED_STORAGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_APP_SETTINGS_KEYS = new Set(["theme", "commandSandbox", "searchBackend"]);

let activeWorkspaceRootProvider: (() => string | undefined) | null = null;

/** Wire the active workspace root resolver from main.ts so workspace.readFile works dynamically. */
export function setActiveWorkspaceRootProvider(provider: (() => string | undefined) | null): void {
  activeWorkspaceRootProvider = provider;
}

export function pluginStorageDir(): string {
  if (process.env.NEXUS_PLUGIN_STORAGE_DIR) {
    return path.resolve(process.env.NEXUS_PLUGIN_STORAGE_DIR);
  }
  if (app?.getPath) return path.join(app.getPath("userData"), "plugin-storage");
  const home = process.env.HOME || process.env.USERPROFILE || process.cwd();
  return path.join(home, ".nexus", "plugin-storage");
}

function storageFilePath(pluginId: string): string {
  const safe = pluginId.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  if (!safe || safe.includes("..")) {
    throw new Error(`Invalid plugin id for storage: "${pluginId}"`);
  }
  return path.join(pluginStorageDir(), `${safe}.json`);
}

const storageLocks = new Map<string, Promise<unknown>>();

function withStorageLock<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
  const key = pluginId.toLowerCase();
  const prev = storageLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => undefined, () => undefined).finally(() => {
    if (storageLocks.get(key) === tail) storageLocks.delete(key);
  });
  storageLocks.set(key, tail);
  return next;
}

async function readStorageObject(filePath: string): Promise<Record<string, unknown>> {
  try {
    const text = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.assign(Object.create(null), parsed) as Record<string, unknown>;
    }
  } catch { /* missing or unreadable initializes empty */ }
  return Object.create(null) as Record<string, unknown>;
}

async function writeStorageObject(filePath: string, data: Record<string, unknown>): Promise<void> {
  const serialized = JSON.stringify(data, null, 2);
  if (Buffer.byteLength(serialized, "utf8") > MAX_STORAGE_BYTES) {
    throw new Error(`Plugin storage exceeds ${MAX_STORAGE_BYTES} bytes limit.`);
  }
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}-${Date.now().toString(36)}`);
  try {
    await fs.writeFile(tmp, serialized, "utf8");
    try {
      await fs.rename(tmp, filePath);
    } catch (error: unknown) {
      const code = error && typeof error === "object" && "code" in error ? (error as { code?: string }).code : "";
      if (code !== "EPERM" && code !== "EXDEV") throw error;
      await fs.cp(tmp, filePath, { force: true });
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
}

function validateStorageKey(rawKey: unknown): string {
  const key = typeof rawKey === "string" ? rawKey : "";
  if (!key || key.length > 200 || BLOCKED_STORAGE_KEYS.has(key)) {
    throw new Error("Invalid plugin storage key.");
  }
  return key;
}

export function isBlockedSecretWorkspacePath(relPosix: string): boolean {
  const normalized = relPosix.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  const base = segments[segments.length - 1] || "";
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (base === ".npmrc" || base === ".netrc" || base === ".pypirc") return true;
  if (base === "id_rsa" || base === "id_dsa" || base === "id_ed25519" || base === "id_ecdsa") return true;
  if (normalized === ".git/config" || normalized.endsWith("/.git/config")) return true;
  if (segments.includes(".nexus") && base.includes("state")) return true;
  return false;
}

async function readResponseTextBounded(response: Response, maxBytes: number): Promise<string> {
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength >= maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export function createPluginHostBridge(
  pluginId: string,
  options: { projectRoot?: string } = {},
): PluginHostBridge {
  const storagePath = storageFilePath(pluginId);

  return async (op: string, params: Record<string, unknown>): Promise<unknown> => {
    switch (op) {
      case "storage.get": {
        const key = validateStorageKey(params.key);
        return withStorageLock(pluginId, async () => {
          const data = await readStorageObject(storagePath);
          return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : undefined;
        });
      }
      case "storage.set": {
        requirePermission(pluginId, "storage.write");
        const key = validateStorageKey(params.key);
        return withStorageLock(pluginId, async () => {
          const data = await readStorageObject(storagePath);
          data[key] = params.value;
          await writeStorageObject(storagePath, data);
          return true;
        });
      }
      case "storage.delete": {
        requirePermission(pluginId, "storage.write");
        const key = validateStorageKey(params.key);
        return withStorageLock(pluginId, async () => {
          const data = await readStorageObject(storagePath);
          const existed = Object.prototype.hasOwnProperty.call(data, key);
          if (existed) {
            delete data[key];
            await writeStorageObject(storagePath, data);
          }
          return existed;
        });
      }
      case "storage.list": {
        return withStorageLock(pluginId, async () => {
          const data = await readStorageObject(storagePath);
          return Object.keys(data);
        });
      }
      case "network.fetch": {
        requirePermission(pluginId, "network.fetch");
        const url = typeof params.url === "string" ? params.url.trim() : "";
        if (!url) throw new Error("network.fetch requires a URL.");
        const method = typeof params.method === "string" ? params.method.trim().toUpperCase() : "GET";
        if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD)$/.test(method)) {
          throw new Error(`Unsupported HTTP method "${method}".`);
        }
        const headers: Record<string, string> | undefined =
          params.headers && typeof params.headers === "object" && !Array.isArray(params.headers)
            ? Object.fromEntries(
                Object.entries(params.headers as Record<string, unknown>)
                  .filter(([, v]) => typeof v === "string" || typeof v === "number")
                  .map(([k, v]) => [k, String(v)])
              )
            : undefined;
        const body = typeof params.body === "string" ? params.body : undefined;
        const rawTimeout = typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) ? params.timeoutMs : 15_000;
        const timeoutMs = Math.min(Math.max(rawTimeout, 500), 30_000);
        const response = await safePublicFetch(url, { method, headers, body, timeoutMs });
        const respHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          respHeaders[key] = value;
        });
        const text = await readResponseTextBounded(response, MAX_FETCH_BYTES);
        return {
          ok: response.ok,
          status: response.status,
          statusText: response.statusText,
          headers: respHeaders,
          text,
        };
      }
      case "workspace.readFile": {
        requirePermission(pluginId, "workspace.read");
        const root = options.projectRoot || activeWorkspaceRootProvider?.();
        if (!root || !existsSync(root)) {
          throw new Error("No active workspace directory is available.");
        }
        const relPath = typeof params.path === "string" ? params.path : "";
        if (!relPath.trim()) throw new Error("workspace.readFile requires a file path.");
        const target = await safePath(root, relPath);
        const realRoot = await fs.realpath(path.resolve(root));
        const relPosix = path.relative(realRoot, target).replace(/\\/g, "/");
        if (isBlockedSecretWorkspacePath(relPosix)) {
          throw new Error("Refusing to read sensitive workspace file.");
        }
        const stat = await fs.stat(target);
        if (!stat.isFile()) throw new Error("Requested workspace target is not a file.");
        if (stat.size > MAX_WORKSPACE_READ_BYTES) {
          throw new Error(`File exceeds ${MAX_WORKSPACE_READ_BYTES} bytes plugin read limit.`);
        }
        return fs.readFile(target, "utf8");
      }
      case "workspace.listFiles": {
        requirePermission(pluginId, "workspace.read");
        const root = options.projectRoot || activeWorkspaceRootProvider?.();
        if (!root || !existsSync(root)) {
          throw new Error("No active workspace directory is available.");
        }
        const relDir = typeof params.dir === "string" && params.dir.trim() ? params.dir.trim() : ".";
        const startDir = await safePath(root, relDir);
        const realRoot = await fs.realpath(path.resolve(root));
        const cmp = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
        const realRootCmp = cmp(realRoot);

        const files: string[] = [];
        const queue: string[] = [startDir];
        while (queue.length > 0 && files.length < MAX_WORKSPACE_LIST_ENTRIES) {
          const dir = queue.shift()!;
          const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
          for (const entry of entries) {
            if (files.length >= MAX_WORKSPACE_LIST_ENTRIES) break;
            if (entry.name === ".git" || entry.name === "node_modules") continue;
            const full = path.join(dir, entry.name);
            const relPosix = path.relative(realRoot, full).replace(/\\/g, "/");
            if (isBlockedSecretWorkspacePath(relPosix)) continue;
            if (entry.isSymbolicLink()) {
              const realTarget = await fs.realpath(full).catch(() => null);
              if (!realTarget) continue;
              const targetCmp = cmp(realTarget);
              if (targetCmp !== realRootCmp && !targetCmp.startsWith(realRootCmp + path.sep)) continue;
            }
            if (entry.isDirectory()) {
              queue.push(full);
            } else if (entry.isFile()) {
              files.push(relPosix);
            }
          }
        }
        return files.sort();
      }
      case "config.get": {
        requirePermission(pluginId, "config.read");
        const key = typeof params.key === "string" ? params.key.trim() : "";
        if (!key) return undefined;
        if (key === "platform") return process.platform;
        if (key === "arch") return process.arch;
        if (SAFE_APP_SETTINGS_KEYS.has(key)) {
          const { getAppSettings } = await import("./store.js");
          const settings = await getAppSettings().catch(() => undefined);
          const value = settings ? (settings as Record<string, unknown>)[key] : undefined;
          return value !== undefined ? String(value) : undefined;
        }
        return undefined;
      }
      default:
        throw new Error(`Unknown plugin host operation "${op}".`);
    }
  };
}
