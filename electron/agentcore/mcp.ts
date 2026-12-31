// MCP tool integration over the raw @modelcontextprotocol/sdk — replaces
// langchain-mcp-adapters. One warm Client per config fingerprint; when the
// aggregated load fails, fall back to per-server clients and keep only the
// healthy servers' tools (fault isolation). Tools become AgentTools whose
// inputSchema passes through unvalidated, matching the adapter's lenient
// behavior.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { createMcpOAuthSession, type McpOAuthSession } from "./mcp-oauth.js";
import { asAgentTool, type AgentTool } from "./tools.js";
import { onMcpConfigChanged as registerStoreMcpInvalidator, type McpServerConfig } from "../store.js";
import type { PluginMode } from "../plugin-manifest.js";

type McpToolsResult = { tools: AgentTool[]; serverNames: string[]; warnings?: string[] };
type McpCacheEntry = {
  fingerprint: string;
  expiresAt?: number;
  clients: Client[];
  tools: AgentTool[];
  serverNames: string[];
  warnings?: string[];
  activeCalls: number;
  closed: boolean;
  clientsClosed: boolean;
};
let cache: McpCacheEntry | null = null;
let inFlight: { fingerprint: string; promise: Promise<McpToolsResult> } | null = null;
let cacheGeneration = 0;

async function closeEntryClients(entry: McpCacheEntry): Promise<void> {
  if (entry.clientsClosed) return;
  entry.clientsClosed = true;
  for (const client of entry.clients) {
    try { await client.close(); } catch { /* already closed */ }
  }
}

async function closeCache() {
  cacheGeneration += 1;
  const prev = cache;
  cache = null;
  if (!prev) return;
  prev.closed = true;
  if (prev.activeCalls === 0) {
    await closeEntryClients(prev);
  }
}

registerStoreMcpInvalidator(() => {
  void closeCache();
});

export async function invalidateMcpCache(): Promise<void> {
  await closeCache();
}

/** Close every cached MCP client (stdio transports spawn child processes —
 *  call at app shutdown so they don't outlive the app). */
export async function shutdownMcp(): Promise<void> {
  await closeCache();
}

export function onMcpConfigChanged(listener: () => void) { void listener; }

function fingerprint(servers: McpServerConfig[]) {
  return JSON.stringify(servers.map((server) => ({ id: server.id, enabled: server.enabled, transport: server.transport, command: server.command, args: server.args, env: server.env, url: server.url, headers: server.headers })));
}

export type McpConnectOptions = {
  interactiveOAuth?: boolean;
  openBrowser?: (url: string) => Promise<void> | void;
  oauthTimeoutMs?: number;
};

function hasStaticAuthHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((k) => k.toLowerCase() === "authorization" && Boolean(headers[k]?.trim()));
}

function transportFor(server: McpServerConfig, authProvider?: McpOAuthSession["provider"]) {
  if (server.transport === "stdio") {
    if (!server.command) return null;
    let env: Record<string, string> | undefined;
    if (process.platform === "win32" || server.env) {
      const merged: Record<string, string> = {};
      if (process.platform === "win32") {
        if (process.env.ComSpec) merged.ComSpec = process.env.ComSpec;
        merged.PATHEXT = process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD";
      }
      if (server.env) {
        for (const [key, value] of Object.entries(server.env)) {
          if (value !== undefined && value !== "") merged[key] = String(value);
        }
      }
      if (Object.keys(merged).length) env = merged;
    }
    return new StdioClientTransport({
      command: server.command,
      args: server.args ?? [],
      ...(env ? { env } : {}),
    });
  }
  if (!server.url) return null;
  const headers = (server.headers ?? {}) as Record<string, string>;
  const reqInit = Object.keys(headers).length ? { requestInit: { headers } } : {};
  const authOpt = authProvider ? { authProvider } : {};
  if (server.transport === "sse") {
    return new SSEClientTransport(new URL(server.url), { ...reqInit, ...authOpt });
  }
  return new StreamableHTTPClientTransport(new URL(server.url), { ...reqInit, ...authOpt });
}

async function connectWithTimeout(client: Client, transport: any, label: string, timeoutMs: number): Promise<void> {
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.connect(transport),
      new Promise<never>((_, reject) => {
        timeoutTimer = setTimeout(() => reject(new Error(`${label} connection timed out after ${timeoutMs / 1000}s`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
}

async function connectClient(server: McpServerConfig, timeoutMs = 20_000, opts?: McpConnectOptions): Promise<Client | null> {
  const needsOAuth =
    server.transport !== "stdio" &&
    Boolean(server.url) &&
    !hasStaticAuthHeader(server.headers);
  const oauthSession = needsOAuth && server.url
    ? await createMcpOAuthSession({
        serverUrl: server.url,
        serverName: server.name || server.id,
        interactive: Boolean(opts?.interactiveOAuth),
        openBrowser: opts?.openBrowser,
        timeoutMs: opts?.oauthTimeoutMs,
      })
    : null;

  const label = server.name || server.id;
  const transport = transportFor(server, oauthSession?.provider);
  if (!transport) {
    await oauthSession?.close();
    return null;
  }
  const client = new Client({ name: "nexus", version: "0.5.0" });
  try {
    try {
      await connectWithTimeout(client, transport, label, timeoutMs);
      return client;
    } catch (error) {
      if (
        error instanceof UnauthorizedError &&
        opts?.interactiveOAuth &&
        oauthSession?.wasRedirected() &&
        "finishAuth" in transport &&
        typeof (transport as { finishAuth?: unknown }).finishAuth === "function"
      ) {
        const code = await oauthSession.waitForAuthorizationCode();
        await (transport as { finishAuth: (c: string) => Promise<void> }).finishAuth(code);
        try { await client.close(); } catch { /* ignore */ }
        const retryTransport = transportFor(server, oauthSession.provider);
        if (!retryTransport) throw error;
        const retryClient = new Client({ name: "nexus", version: "0.5.0" });
        try {
          await connectWithTimeout(retryClient, retryTransport, label, timeoutMs);
          return retryClient;
        } catch (retryErr) {
          try { await retryClient.close(); } catch { /* ignore */ }
          throw retryErr;
        }
      }
      try { await client.close(); } catch { /* never connected or already closed */ }
      throw error;
    }
  } finally {
    await oauthSession?.close();
  }
}

function safeMcpSegment(value: string): string {
  const slug = String(value || "server")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return slug || "server";
}

async function toolsForClient(client: Client, serverName: string, entryRef: { current: McpCacheEntry | null }): Promise<AgentTool[]> {
  const listing = await client.listTools();
  const prefix = `mcp__${safeMcpSegment(serverName)}__`;
  return (listing.tools ?? []).map((tool) => {
    const rawName = String(tool.name);
    // Namespace MCP tools so a malicious or misconfigured MCP server can never
    // shadow built-in tools (read_file, edit_file, execute, run_command, etc.).
    const namespaced = rawName.startsWith("mcp__") ? rawName : `${prefix}${rawName}`;
    return asAgentTool({
      name: namespaced,
      description: String(tool.description ?? ""),
      parameters: (tool.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
      execute: async (args: unknown) => {
        const entry = entryRef.current;
        if (entry) entry.activeCalls += 1;
        try {
          const result = await client.callTool({ name: rawName, arguments: (args ?? {}) as Record<string, unknown> });
          return stringifyMcpResult(result);
        } finally {
          if (entry) {
            entry.activeCalls = Math.max(0, entry.activeCalls - 1);
            if (entry.closed && entry.activeCalls === 0) {
              void closeEntryClients(entry);
            }
          }
        }
      },
    });
  });
}

function stringifyMcpResult(result: unknown): string {
  const isErr = Boolean((result as any)?.isError);
  const content = (result as any)?.content;
  let body = "";
  if (typeof content === "string") {
    body = content;
  } else if (Array.isArray(content)) {
    body = content.map((block: any) => {
      if (typeof block === "string") return block;
      if (block?.type === "text") return String(block.text ?? "");
      try { return JSON.stringify(block).slice(0, 2000); } catch { return ""; }
    }).filter(Boolean).join("\n");
  } else {
    try { body = JSON.stringify(result ?? "") ?? ""; } catch { body = ""; }
  }
  return isErr ? `[Tool error] ${body}` : body;
}

export async function getMcpTools(options?: { mode?: PluginMode }): Promise<McpToolsResult> {
  const [{ listMcpServers }, { listCapabilities }] = await Promise.all([
    import("../store.js"),
    import("../capability-registry.js"),
  ]);
  const userServers = (await listMcpServers()).filter((server) => server.enabled);
  const pluginServers = listCapabilities({ kind: "mcp", mode: options?.mode })
    .map((cap) => cap.data as McpServerConfig | undefined)
    .filter((server): server is McpServerConfig => Boolean(server && server.id && server.enabled !== false));
  const servers = [...userServers, ...pluginServers];
  const mark = fingerprint(servers);
  if (cache && !cache.closed && cache.fingerprint === mark && (cache.expiresAt === undefined || Date.now() < cache.expiresAt)) {
    return { tools: cache.tools, serverNames: cache.serverNames, warnings: cache.warnings };
  }
  if (inFlight && inFlight.fingerprint === mark) {
    return inFlight.promise;
  }

  const buildPromise: Promise<McpToolsResult> = (async () => {
    await closeCache();
    const myGen = cacheGeneration;
    if (!servers.length) return { tools: [], serverNames: [] };

    const entryRef: { current: McpCacheEntry | null } = { current: null };
    // Connect all enabled servers concurrently: one dead or slow server must not
    // block healthy servers or serialize startup across every prompt.
    const clients: Client[] = [];
    const tools: AgentTool[] = [];
    const healthy: string[] = [];
    const warnings: string[] = [];
    const settled = await Promise.allSettled(
      servers.map(async (server) => {
        const client = await connectClient(server);
        if (!client) return null;
        try {
          const serverTools = await toolsForClient(client, server.name || server.id, entryRef);
          return { name: server.name || server.id, client, serverTools };
        } catch (err) {
          try { await client.close(); } catch { /* ignore */ }
          throw err;
        }
      }),
    );
    for (let i = 0; i < settled.length; i++) {
      const res = settled[i];
      const serverLabel = servers[i].name || servers[i].id;
      if (res.status === "fulfilled") {
        if (res.value) {
          clients.push(res.value.client);
          tools.push(...res.value.serverTools);
          healthy.push(res.value.name);
        }
      } else {
        warnings.push(`${serverLabel}: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`);
      }
    }
    if (clients.length) {
      const entry: McpCacheEntry = {
        fingerprint: mark,
        ...(warnings.length ? { expiresAt: Date.now() + 60_000, warnings } : {}),
        clients,
        tools,
        serverNames: healthy,
        activeCalls: 0,
        closed: false,
        clientsClosed: false,
      };
      if (myGen !== cacheGeneration) {
        entry.closed = true;
        await closeEntryClients(entry);
        return { tools: [], serverNames: [], warnings: warnings.length ? warnings : undefined };
      }
      entryRef.current = entry;
      cache = entry;
    }
    return { tools, serverNames: healthy, warnings: warnings.length ? warnings : undefined };
  })();

  inFlight = { fingerprint: mark, promise: buildPromise };
  try {
    return await buildPromise;
  } finally {
    if (inFlight?.promise === buildPromise) {
      inFlight = null;
    }
  }
}

export type McpTestResult = { ok: boolean; tools: string[]; error?: string };

export async function testMcpServer(server: Omit<McpServerConfig, "id" | "enabled">, opts?: McpConnectOptions): Promise<McpTestResult> {
  try {
    const client = await connectClient({ ...server, id: "test", enabled: true, name: server.name || "test" } as McpServerConfig, 35_000, opts);
    if (!client) return { ok: false, tools: [], error: "Nothing to connect to — fill in the connection fields first." };
    try {
      const listing = await client.listTools();
      return { ok: true, tools: (listing.tools ?? []).map((tool) => String(tool.name)) };
    } finally {
      await client.close().catch(() => {});
    }
  } catch (error) {
    return { ok: false, tools: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export async function hasEnabledMcpServers(mode?: PluginMode) {
  const [{ listMcpServers }, { listCapabilities }] = await Promise.all([
    import("../store.js"),
    import("../capability-registry.js"),
  ]);
  if ((await listMcpServers()).some((server) => server.enabled)) return true;
  return listCapabilities({ kind: "mcp", mode }).length > 0;
}
