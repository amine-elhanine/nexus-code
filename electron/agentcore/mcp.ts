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
import { asAgentTool, type AgentTool } from "./tools.js";
import { onMcpConfigChanged as registerStoreMcpInvalidator, type McpServerConfig } from "../store.js";
import type { PluginMode } from "../plugin-manifest.js";

type IsolatedServer = { name: string; client: Client; tools: AgentTool[] };
type McpCache = { fingerprint: string; expiresAt?: number; clients: Client[]; tools: AgentTool[]; serverNames: string[]; warnings?: string[] } | null;
let cache: McpCache = null;

async function closeCache() {
  if (!cache) return;
  for (const client of cache.clients) {
    try { await client.close(); } catch { /* already closed */ }
  }
  cache = null;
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

function transportFor(server: McpServerConfig) {
  if (server.transport === "stdio") {
    if (!server.command) return null;
    return new StdioClientTransport({
      command: server.command,
      args: server.args ?? [],
      ...(server.env ? { env: { ...server.env } as Record<string, string> } : {}),
    });
  }
  if (!server.url) return null;
  const headers = (server.headers ?? {}) as Record<string, string>;
  if (server.transport === "sse") {
    return new SSEClientTransport(new URL(server.url), { ...(Object.keys(headers).length ? { requestInit: { headers } } : {}) });
  }
  return new StreamableHTTPClientTransport(new URL(server.url), { ...(Object.keys(headers).length ? { requestInit: { headers } } : {}) });
}

async function connectClient(server: McpServerConfig): Promise<Client | null> {
  const transport = transportFor(server);
  if (!transport) return null;
  const client = new Client({ name: "nexus", version: "0.5.0" });
  const timeoutMs = 20_000;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.connect(transport),
      new Promise<never>((_, reject) => {
        timeoutTimer = setTimeout(() => reject(new Error(`${server.name || server.id} connection timed out after ${timeoutMs / 1000}s`)), timeoutMs);
      }),
    ]);
  } catch (error) {
    // The losing side of the race must not leak: on timeout the connect
    // attempt keeps running with its spawned transport (stdio servers are
    // child processes) unless the client is closed. Without this, every
    // timed-out stdio server left one orphan process behind.
    try { await client.close(); } catch { /* never connected or already closed */ }
    if (timeoutTimer) clearTimeout(timeoutTimer);
    throw error;
  }
  if (timeoutTimer) clearTimeout(timeoutTimer);
  return client;
}

function safeMcpSegment(value: string): string {
  const slug = String(value || "server")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return slug || "server";
}

async function toolsForClient(client: Client, serverName: string): Promise<AgentTool[]> {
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
        const result = await client.callTool({ name: rawName, arguments: (args ?? {}) as Record<string, unknown> });
        return stringifyMcpResult(result);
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

export async function getMcpTools(options?: { mode?: PluginMode }): Promise<{ tools: AgentTool[]; serverNames: string[]; warnings?: string[] }> {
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
  if (cache && cache.fingerprint === mark && (cache.expiresAt === undefined || Date.now() < cache.expiresAt)) {
    return { tools: cache.tools, serverNames: cache.serverNames, warnings: cache.warnings };
  }
  await closeCache();
  if (!servers.length) return { tools: [], serverNames: [] };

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
        const serverTools = await toolsForClient(client, server.name || server.id);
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
    // Cache healthy tools briefly (60s) when a subset of servers failed so we
    // don't tear down and re-spawn healthy stdio servers on every prompt turn.
    cache = {
      fingerprint: mark,
      ...(warnings.length ? { expiresAt: Date.now() + 60_000, warnings } : {}),
      clients,
      tools,
      serverNames: healthy,
    };
  }
  return { tools, serverNames: healthy, warnings: warnings.length ? warnings : undefined };
}

export type McpTestResult = { ok: boolean; tools: string[]; error?: string };

export async function testMcpServer(server: Omit<McpServerConfig, "id" | "enabled">): Promise<McpTestResult> {
  try {
    const client = await connectClient({ ...server, id: "test", enabled: true, name: server.name || "test" } as McpServerConfig);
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
