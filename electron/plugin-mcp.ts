// Plugin-bundled MCP server loader, placeholder validator, and secret resolver.
//
// Supports inline `manifest.mcp[]` declarations as well as `mcp.json` or
// `.mcp.json` files inside a plugin directory (both standard `{ mcpServers }`
// maps and `{ servers }` arrays). Keeps imports strictly acyclic so
// plugins-service, plugin-lifecycle, and validate-plugin can all use it.

import { existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  pluginMcpServerSchema,
  type PluginMcpSecretSpec,
  type PluginMcpServerSpec,
  type ValidatedPluginManifest,
} from "./plugin-manifest.js";
import type { McpServerConfig } from "./store.js";

const PLACEHOLDER_REGEX = /\$\{([A-Za-z0-9_]+)\}/g;

function checkPluginDirContainment(raw: string, pluginRoot: string): string {
  if (!raw.includes("${PLUGIN_DIR}")) return raw;
  const root = path.resolve(pluginRoot);
  const cmp = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const rootCmp = cmp(root);

  const pattern = /\$\{PLUGIN_DIR\}([^\s"']*)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    const suffix = (match[1] || "").replace(/\\/g, "/");
    if (suffix.split("/").includes("..")) {
      throw new Error(`MCP server path "${raw}" contains disallowed ".." traversal relative to \${PLUGIN_DIR}.`);
    }
    const trimmedSuffix = suffix.replace(/^\/+/, "");
    const candidate = path.resolve(root, trimmedSuffix || ".");
    const candCmp = cmp(candidate);
    if (candCmp !== rootCmp && !candCmp.startsWith(rootCmp + path.sep)) {
      throw new Error(`MCP server path "${raw}" escapes the plugin directory.`);
    }
  }
  return raw.split("${PLUGIN_DIR}").join(root);
}

function validateServerContainment(server: PluginMcpServerSpec, pluginDir: string): void {
  if (server.command) checkPluginDirContainment(server.command, pluginDir);
  for (const arg of server.args ?? []) checkPluginDirContainment(arg, pluginDir);
  for (const val of Object.values(server.env ?? {})) checkPluginDirContainment(val, pluginDir);
  if (server.url) checkPluginDirContainment(server.url, pluginDir);
  for (const val of Object.values(server.headers ?? {})) checkPluginDirContainment(val, pluginDir);
}

/**
 * Extracts `${VAR_NAME}` secret placeholders from args, env values, url, and
 * headers (excluding `${PLUGIN_DIR}`), and merges them with explicit
 * `server.requiredSecrets` declarations.
 */
export function extractSecretPlaceholders(server: PluginMcpServerSpec): PluginMcpSecretSpec[] {
  const byKey = new Map<string, PluginMcpSecretSpec>();
  for (const spec of server.requiredSecrets ?? []) {
    byKey.set(spec.key, { ...spec });
  }
  const scan = (text?: string) => {
    if (!text) return;
    PLACEHOLDER_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PLACEHOLDER_REGEX.exec(text)) !== null) {
      const key = m[1];
      if (!key || key === "PLUGIN_DIR") continue;
      if (!byKey.has(key)) byKey.set(key, { key });
    }
  };
  for (const arg of server.args ?? []) scan(arg);
  for (const val of Object.values(server.env ?? {})) scan(val);
  scan(server.url);
  for (const val of Object.values(server.headers ?? {})) scan(val);
  return [...byKey.values()];
}

function normalizeRawMcpEntry(idHint: string, raw: Record<string, unknown>): Record<string, unknown> {
  const rawTransport = typeof raw.transport === "string"
    ? raw.transport
    : typeof raw.type === "string"
      ? raw.type
      : undefined;
  const inferredTransport =
    rawTransport === "stdio" || rawTransport === "http" || rawTransport === "sse"
      ? rawTransport
      : typeof raw.command === "string" && raw.command.trim()
        ? "stdio"
        : "http";
  return {
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : idHint,
    ...(typeof raw.name === "string" ? { name: raw.name } : {}),
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    transport: inferredTransport,
    ...(raw.command !== undefined ? { command: raw.command } : {}),
    ...(raw.args !== undefined ? { args: raw.args } : {}),
    ...(raw.env !== undefined ? { env: raw.env } : {}),
    ...(raw.url !== undefined ? { url: raw.url } : {}),
    ...(raw.headers !== undefined ? { headers: raw.headers } : {}),
    ...(raw.requiredSecrets !== undefined ? { requiredSecrets: raw.requiredSecrets } : {}),
  };
}

function parseMcpFilePayload(raw: unknown, fileName: string): PluginMcpServerSpec[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${fileName} must be a JSON object.`);
  }
  const obj = raw as { mcpServers?: unknown; servers?: unknown };
  const candidates: Array<{ label: string; entry: Record<string, unknown> }> = [];

  if (obj.mcpServers && typeof obj.mcpServers === "object" && !Array.isArray(obj.mcpServers)) {
    for (const [key, val] of Object.entries(obj.mcpServers as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        throw new Error(`${fileName}: mcpServers.${key} must be an object.`);
      }
      candidates.push({ label: `mcpServers.${key}`, entry: normalizeRawMcpEntry(key, val as Record<string, unknown>) });
    }
  } else if (Array.isArray(obj.servers)) {
    obj.servers.forEach((val, idx) => {
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        throw new Error(`${fileName}: servers[${idx}] must be an object.`);
      }
      const id = typeof (val as { id?: unknown }).id === "string" ? (val as { id: string }).id : "";
      candidates.push({ label: `servers[${idx}]`, entry: normalizeRawMcpEntry(id, val as Record<string, unknown>) });
    });
  } else {
    throw new Error(`${fileName} must contain an "mcpServers" object or "servers" array.`);
  }

  return candidates.map(({ label, entry }) => {
    const parsed = pluginMcpServerSchema.safeParse(entry);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "server"}: ${i.message}`).join("; ");
      throw new Error(`${fileName} (${label}): ${msg}`);
    }
    return parsed.data;
  });
}

export async function loadPluginMcpSpecs(
  pluginDir: string,
  manifest?: Partial<ValidatedPluginManifest>,
): Promise<{ servers: PluginMcpServerSpec[]; requiredSecrets: PluginMcpSecretSpec[]; error?: string }> {
  try {
    const resolvedDir = path.resolve(pluginDir);
    const collected: PluginMcpServerSpec[] = [];

    for (const inline of manifest?.mcp ?? []) {
      const parsed = pluginMcpServerSchema.safeParse(inline);
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "server"}: ${i.message}`).join("; ");
        return { servers: [], requiredSecrets: [], error: `manifest.mcp: ${msg}` };
      }
      collected.push(parsed.data);
    }

    for (const fileName of ["mcp.json", ".mcp.json"]) {
      const filePath = path.join(resolvedDir, fileName);
      if (!existsSync(filePath)) continue;
      const text = await fs.readFile(filePath, "utf8");
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch (error) {
        return {
          servers: [],
          requiredSecrets: [],
          error: `${fileName} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      const parsedServers = parseMcpFilePayload(raw, fileName);
      collected.push(...parsedServers);
    }

    const seenIds = new Set<string>();
    const secretMap = new Map<string, PluginMcpSecretSpec>();
    for (const server of collected) {
      const key = server.id.toLowerCase();
      if (seenIds.has(key)) {
        return { servers: [], requiredSecrets: [], error: `Duplicate plugin MCP server id "${server.id}".` };
      }
      seenIds.add(key);
      validateServerContainment(server, resolvedDir);
      for (const secret of extractSecretPlaceholders(server)) {
        const prev = secretMap.get(secret.key);
        if (!prev) {
          secretMap.set(secret.key, secret);
        } else {
          secretMap.set(secret.key, {
            key: secret.key,
            label: prev.label || secret.label,
            description: prev.description || secret.description,
            optional: prev.optional === false || secret.optional === false ? false : (prev.optional ?? secret.optional),
          });
        }
      }
    }

    return {
      servers: collected,
      requiredSecrets: [...secretMap.values()],
    };
  } catch (error) {
    return {
      servers: [],
      requiredSecrets: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function substitutePlaceholders(
  raw: string,
  pluginRoot: string,
  secrets: Record<string, string>,
): string {
  const withDir = checkPluginDirContainment(raw, pluginRoot);
  return withDir.replace(PLACEHOLDER_REGEX, (full, key: string) => {
    if (key === "PLUGIN_DIR") return full;
    return secrets[key] ?? "";
  });
}

/**
 * Resolves placeholders (`${PLUGIN_DIR}`, `${SECRET}`) into a concrete
 * `McpServerConfig` ready for `agentcore/mcp.ts`. Fails closed if any
 * non-optional required secret is missing.
 */
export function resolvePluginMcpServer(
  pluginId: string,
  pluginDir: string,
  server: PluginMcpServerSpec,
  secrets: Record<string, string> = {},
): McpServerConfig {
  const resolvedRoot = path.resolve(pluginDir);
  const reqs = extractSecretPlaceholders(server);
  const missing = reqs
    .filter((s) => !s.optional && !(typeof secrets[s.key] === "string" && secrets[s.key].trim().length > 0))
    .map((s) => s.key);
  if (missing.length > 0) {
    throw new Error(`Plugin "${pluginId}" MCP server "${server.id}" is missing required secret(s): ${missing.join(", ")}.`);
  }

  const sub = (value: string) => substitutePlaceholders(value, resolvedRoot, secrets);

  return {
    id: `plugin:${pluginId}:${server.id}`,
    name: `${pluginId}:${server.name || server.id}`,
    enabled: true,
    transport: server.transport,
    ...(server.transport === "stdio"
      ? {
          command: server.command ? sub(server.command) : undefined,
          args: (server.args ?? []).map(sub),
          env: server.env
            ? Object.fromEntries(Object.entries(server.env).map(([k, v]) => [k, sub(v)]))
            : undefined,
        }
      : {
          url: server.url ? sub(server.url) : undefined,
          headers: server.headers
            ? Object.fromEntries(Object.entries(server.headers).map(([k, v]) => [k, sub(v)]))
            : undefined,
        }),
  };
}
