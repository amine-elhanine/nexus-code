// Pure external MCP server presets and helpers for desktop app plugins
// (Figma, Notion, GitHub, Slack, Discord, Postman, Docker, Zotero, Blender).
//
// No Electron or store imports so unit tests, IPC routes, desktop-apps-service,
// desktop-app-automation, and agent-service can all share it safely.

export type McpTransport = "stdio" | "http" | "sse";

export type McpServerLike = {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
};

export type AppMcpField = {
  key: string;
  target: "env" | "header";
  label: string;
  placeholder?: string;
  help?: string;
  secret?: boolean;
  required?: boolean;
  prefix?: string;
};

export type AppMcpPresetOption = {
  id: string;
  label: string;
  description: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  defaultEnv?: Record<string, string>;
  defaultHeaders?: Record<string, string>;
  requiresAuth: boolean;
  fields: AppMcpField[];
  setupHint: string;
  docsUrl?: string;
};

export type AppExternalMcpSpec = {
  appId: string;
  serverId: string;
  serverName: string;
  matchNames: string[];
  promptKeywords: string[];
  defaultPresetId: string;
  availableWithoutDesktopApp: boolean;
  presets: AppMcpPresetOption[];
};

export type DesktopAppExternalMcpStatus = {
  serverId: string;
  serverName: string;
  presetId: string;
  presetLabel: string;
  transport: McpTransport;
  target: string;
  configured: boolean;
  enabled: boolean;
  requiresAuth: boolean;
  setupHint: string;
  docsUrl?: string;
  matchedCustomServer?: boolean;
};

export const DEFAULT_SECRET_MASK = "********";

export const APP_EXTERNAL_MCP_SPECS: Record<string, AppExternalMcpSpec> = {
  notion: {
    appId: "notion",
    serverId: "app-mcp-notion",
    serverName: "notion",
    matchNames: ["notion", "notion-mcp", "notionhq"],
    promptKeywords: ["notion", "notion.so", "notion.site"],
    defaultPresetId: "stdio-token",
    availableWithoutDesktopApp: true,
    presets: [
      {
        id: "stdio-token",
        label: "Official Notion MCP (Integration Token)",
        description: "Run @notionhq/notion-mcp-server locally over stdio using a Notion integration token.",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@notionhq/notion-mcp-server"],
        requiresAuth: true,
        fields: [
          {
            key: "NOTION_TOKEN",
            target: "env",
            label: "Notion Integration Token",
            placeholder: "ntn_...",
            help: "Create an internal integration at notion.so/profile/integrations and share target pages with it.",
            secret: true,
            required: true,
          },
        ],
        setupHint: "Add your NOTION_TOKEN (ntn_...) and share the Notion pages/databases with that integration.",
        docsUrl: "https://github.com/makenotion/notion-mcp-server",
      },
      {
        id: "remote-official",
        label: "Notion Remote MCP (HTTP)",
        description: "Connect to Notion's hosted remote MCP endpoint with a Bearer token.",
        transport: "http",
        url: "https://mcp.notion.com/mcp",
        requiresAuth: true,
        fields: [
          {
            key: "Authorization",
            target: "header",
            label: "Notion Bearer Token",
            placeholder: "ntn_...",
            help: "Sent as Authorization: Bearer <token> to https://mcp.notion.com/mcp.",
            secret: true,
            required: true,
            prefix: "Bearer ",
          },
        ],
        setupHint: "Enter your Notion token to connect to https://mcp.notion.com/mcp.",
        docsUrl: "https://github.com/makenotion/notion-mcp-server",
      },
    ],
  },
  "github-desktop": {
    appId: "github-desktop",
    serverId: "app-mcp-github",
    serverName: "github",
    matchNames: ["github", "github-mcp", "github-desktop"],
    promptKeywords: ["github", "repository", "repositories", "pull request", "issue", "gist"],
    defaultPresetId: "remote-official",
    availableWithoutDesktopApp: true,
    presets: [
      {
        id: "remote-official",
        label: "GitHub Official Remote MCP (HTTP)",
        description: "Connect to GitHub's hosted MCP server with a Personal Access Token.",
        transport: "http",
        url: "https://api.githubcopilot.com/mcp/",
        requiresAuth: true,
        fields: [
          {
            key: "Authorization",
            target: "header",
            label: "GitHub Personal Access Token",
            placeholder: "ghp_... or github_pat_...",
            help: "Use a fine-grained or classic token with repo/issues/pull_requests access.",
            secret: true,
            required: true,
            prefix: "Bearer ",
          },
        ],
        setupHint: "Add a GitHub Personal Access Token (ghp_... or github_pat_...) to enable GitHub MCP tools.",
        docsUrl: "https://github.com/github/github-mcp-server",
      },
      {
        id: "stdio-token",
        label: "GitHub MCP Server (npx stdio)",
        description: "Run @modelcontextprotocol/server-github locally over stdio.",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        requiresAuth: true,
        fields: [
          {
            key: "GITHUB_PERSONAL_ACCESS_TOKEN",
            target: "env",
            label: "GitHub Personal Access Token",
            placeholder: "ghp_... or github_pat_...",
            help: "Passed as GITHUB_PERSONAL_ACCESS_TOKEN (requires Node.js / npx).",
            secret: true,
            required: true,
          },
        ],
        setupHint: "Enter your GITHUB_PERSONAL_ACCESS_TOKEN to run the local GitHub MCP server.",
        docsUrl: "https://github.com/github/github-mcp-server",
      },
    ],
  },
  slack: {
    appId: "slack",
    serverId: "app-mcp-slack",
    serverName: "slack",
    matchNames: ["slack", "slack-mcp"],
    promptKeywords: ["slack", "slack channel", "slack message"],
    defaultPresetId: "stdio-token",
    availableWithoutDesktopApp: true,
    presets: [
      {
        id: "stdio-token",
        label: "Slack MCP Server (Bot Token)",
        description: "Run @modelcontextprotocol/server-slack locally over stdio.",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-slack"],
        requiresAuth: true,
        fields: [
          {
            key: "SLACK_BOT_TOKEN",
            target: "env",
            label: "Slack Bot Token",
            placeholder: "xoxb-...",
            help: "Bot User OAuth Token from your Slack app's OAuth & Permissions page.",
            secret: true,
            required: true,
          },
          {
            key: "SLACK_TEAM_ID",
            target: "env",
            label: "Slack Team ID",
            placeholder: "T01234567",
            help: "Workspace Team ID (starts with T).",
            secret: false,
            required: true,
          },
        ],
        setupHint: "Enter your Slack Bot Token (xoxb-...) and Workspace Team ID (T...).",
        docsUrl: "https://github.com/modelcontextprotocol/servers-archived/tree/main/src/slack",
      },
    ],
  },
  discord: {
    appId: "discord",
    serverId: "app-mcp-discord",
    serverName: "discord",
    matchNames: ["discord", "discord-mcp", "mcp-discord"],
    promptKeywords: ["discord", "discord server", "discord channel"],
    defaultPresetId: "stdio-token",
    availableWithoutDesktopApp: true,
    presets: [
      {
        id: "stdio-token",
        label: "Discord MCP Server (Bot Token)",
        description: "Run mcp-discord locally over stdio using a Discord bot token.",
        transport: "stdio",
        command: "npx",
        args: ["-y", "mcp-discord"],
        requiresAuth: true,
        fields: [
          {
            key: "DISCORD_TOKEN",
            target: "env",
            label: "Discord Bot Token",
            placeholder: "Bot token...",
            help: "Create a bot in the Discord Developer Portal and invite it to your server.",
            secret: true,
            required: true,
          },
        ],
        setupHint: "Enter your DISCORD_TOKEN from the Discord Developer Portal to enable Discord MCP tools.",
      },
    ],
  },
  postman: {
    appId: "postman",
    serverId: "app-mcp-postman",
    serverName: "postman",
    matchNames: ["postman", "postman-mcp"],
    promptKeywords: ["postman", "api collection", "postman collection"],
    defaultPresetId: "remote-official",
    availableWithoutDesktopApp: true,
    presets: [
      {
        id: "remote-official",
        label: "Postman Official Remote MCP (Full)",
        description: "Full Postman MCP toolset for workspaces, collections, environments, and mocks.",
        transport: "http",
        url: "https://mcp.postman.com/mcp",
        requiresAuth: true,
        fields: [
          {
            key: "Authorization",
            target: "header",
            label: "Postman API Key",
            placeholder: "PMAK-...",
            help: "Generate a key in Postman → Account Settings → API Keys.",
            secret: true,
            required: true,
            prefix: "Bearer ",
          },
        ],
        setupHint: "Enter your Postman API Key (PMAK-...) to connect to https://mcp.postman.com/mcp.",
        docsUrl: "https://learning.postman.com/docs/developer/postman-api/postman-mcp-server/overview/",
      },
      {
        id: "remote-minimal",
        label: "Postman Official Remote MCP (Minimal)",
        description: "Lighter toolset covering core Postman collections and requests.",
        transport: "http",
        url: "https://mcp.postman.com/minimal",
        requiresAuth: true,
        fields: [
          {
            key: "Authorization",
            target: "header",
            label: "Postman API Key",
            placeholder: "PMAK-...",
            help: "Generate a key in Postman → Account Settings → API Keys.",
            secret: true,
            required: true,
            prefix: "Bearer ",
          },
        ],
        setupHint: "Enter your Postman API Key (PMAK-...) to connect to https://mcp.postman.com/minimal.",
        docsUrl: "https://learning.postman.com/docs/developer/postman-api/postman-mcp-server/overview/",
      },
    ],
  },
  docker: {
    appId: "docker",
    serverId: "app-mcp-docker",
    serverName: "docker",
    matchNames: ["docker", "docker-mcp", "docker-desktop"],
    promptKeywords: ["docker", "container", "containers", "docker compose", "dockerfile", "docker image"],
    defaultPresetId: "docker-mcp-gateway",
    availableWithoutDesktopApp: false,
    presets: [
      {
        id: "docker-mcp-gateway",
        label: "Docker Desktop MCP Toolkit Gateway (no key)",
        description: "Use Docker Desktop's built-in MCP Toolkit gateway over stdio.",
        transport: "stdio",
        command: "docker",
        args: ["mcp", "gateway", "run"],
        requiresAuth: false,
        fields: [],
        setupHint: "Ensure Docker Desktop is running with the MCP Toolkit enabled (`docker mcp gateway run`).",
        docsUrl: "https://docs.docker.com/ai/mcp-catalog-and-toolkit/",
      },
      {
        id: "stdio-uvx",
        label: "Docker MCP Server (uvx)",
        description: "Run docker-mcp via uvx for managing containers, images, and logs.",
        transport: "stdio",
        command: "uvx",
        args: ["docker-mcp"],
        requiresAuth: false,
        fields: [],
        setupHint: "Requires Docker running locally and `uvx` (from uv) on PATH.",
      },
    ],
  },
  zotero: {
    appId: "zotero",
    serverId: "app-mcp-zotero",
    serverName: "zotero",
    matchNames: ["zotero", "zotero-mcp"],
    promptKeywords: ["zotero", "citation", "bibliography", "reference library"],
    defaultPresetId: "local-uvx",
    availableWithoutDesktopApp: false,
    presets: [
      {
        id: "local-uvx",
        label: "Zotero MCP (Local Desktop API, no key)",
        description: "Read your local Zotero desktop library over stdio using ZOTERO_LOCAL=true.",
        transport: "stdio",
        command: "uvx",
        args: ["zotero-mcp"],
        defaultEnv: { ZOTERO_LOCAL: "true" },
        requiresAuth: false,
        fields: [],
        setupHint: "Open Zotero → Settings → Advanced → Enable 'Allow other applications on this computer to communicate with Zotero'. Requires `uvx`.",
      },
      {
        id: "web-api",
        label: "Zotero MCP (Web API Key)",
        description: "Connect to Zotero's Web API using your API key and library ID.",
        transport: "stdio",
        command: "uvx",
        args: ["zotero-mcp"],
        requiresAuth: true,
        fields: [
          {
            key: "ZOTERO_API_KEY",
            target: "env",
            label: "Zotero API Key",
            placeholder: "API key...",
            help: "Create a key at zotero.org/settings/keys.",
            secret: true,
            required: true,
          },
          {
            key: "ZOTERO_LIBRARY_ID",
            target: "env",
            label: "Zotero Library ID",
            placeholder: "1234567",
            help: "Your numeric Zotero user ID (shown on zotero.org/settings/keys).",
            secret: false,
            required: true,
          },
        ],
        setupHint: "Enter your ZOTERO_API_KEY and ZOTERO_LIBRARY_ID. Requires `uvx` on PATH.",
      },
    ],
  },
  blender: {
    appId: "blender",
    serverId: "app-mcp-blender",
    serverName: "blender",
    matchNames: ["blender", "blender-mcp"],
    promptKeywords: ["blender", ".blend", "3d scene", "3d model"],
    defaultPresetId: "stdio-uvx",
    availableWithoutDesktopApp: false,
    presets: [
      {
        id: "stdio-uvx",
        label: "Blender MCP (Live Scene Control)",
        description: "Control an open Blender session interactively via the blender-mcp addon.",
        transport: "stdio",
        command: "uvx",
        args: ["blender-mcp"],
        requiresAuth: false,
        fields: [],
        setupHint: "Install the Blender MCP addon in Blender and start its local socket server. Requires `uvx` on PATH.",
      },
    ],
  },
};

export function getAppExternalMcpSpec(appId: string): AppExternalMcpSpec | undefined {
  const key = String(appId || "").trim().toLowerCase();
  return APP_EXTERNAL_MCP_SPECS[key];
}

export function getAppExternalMcpPreset(appId: string, presetId?: string): AppMcpPresetOption | undefined {
  const spec = getAppExternalMcpSpec(appId);
  if (!spec) return undefined;
  if (presetId) {
    const found = spec.presets.find((preset) => preset.id === presetId);
    if (found) return found;
  }
  return spec.presets.find((preset) => preset.id === spec.defaultPresetId) || spec.presets[0];
}

function normalizeUrl(url?: string): string {
  return String(url || "").trim().replace(/\/+$/, "").toLowerCase();
}

function normalizeName(name?: string): string {
  return String(name || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function serverMatchesSpecName(server: McpServerLike, spec: AppExternalMcpSpec): boolean {
  const normName = normalizeName(server.name);
  const normId = normalizeName(server.id);
  const candidates = spec.matchNames.map((entry) => normalizeName(entry));
  if (candidates.includes(normName) || candidates.includes(normId)) return true;
  // Allow names like "figma-prod" or "my-notion-mcp" without false matches on short strings.
  return candidates.some((candidate) => candidate.length >= 4 && (normName === candidate || normName.startsWith(`${candidate}-`) || normName.endsWith(`-${candidate}`)));
}

export function inferPresetIdForServer(appId: string, server?: McpServerLike): string {
  const spec = getAppExternalMcpSpec(appId);
  if (!spec) return "";
  if (!server) return spec.defaultPresetId;

  // Match HTTP/SSE presets by URL + transport.
  if (server.transport !== "stdio") {
    const serverUrl = normalizeUrl(server.url);
    const byUrl = spec.presets.find(
      (preset) => preset.transport === server.transport && preset.url && normalizeUrl(preset.url) === serverUrl
    );
    if (byUrl) return byUrl.id;
    const byTransport = spec.presets.find((preset) => preset.transport === server.transport);
    if (byTransport) return byTransport.id;
  } else {
    const serverCmd = String(server.command || "").trim().toLowerCase();
    const serverArgs = (server.args || []).map((a) => String(a).trim().toLowerCase()).join(" ");
    const candidates = spec.presets.filter((preset) => preset.transport === "stdio");
    // Score matches by command, args, and field env keys.
    let best: { id: string; score: number } | null = null;
    for (const preset of candidates) {
      let score = 0;
      const presetCmd = String(preset.command || "").trim().toLowerCase();
      const presetArgs = (preset.args || []).map((a) => String(a).trim().toLowerCase()).join(" ");
      if (presetCmd && presetCmd === serverCmd) score += 2;
      if (presetArgs && presetArgs === serverArgs) score += 4;
      else if (presetArgs && serverArgs.includes(presetArgs)) score += 2;
      const envKeys = Object.keys(server.env || {});
      for (const field of preset.fields) {
        if (field.target === "env" && envKeys.includes(field.key)) score += 3;
      }
      if (preset.defaultEnv) {
        for (const [key, value] of Object.entries(preset.defaultEnv)) {
          if (server.env?.[key] === value) score += 2;
        }
      }
      if (!best || score > best.score) best = { id: preset.id, score };
    }
    if (best && best.score > 0) return best.id;
  }

  return spec.defaultPresetId;
}

export function findMatchingMcpServer(
  appId: string,
  servers: McpServerLike[]
): { server: McpServerLike; matchedCustom: boolean } | null {
  const spec = getAppExternalMcpSpec(appId);
  if (!spec || !Array.isArray(servers) || !servers.length) return null;

  const managed = servers.find((server) => server.id === spec.serverId);
  if (managed) return { server: managed, matchedCustom: false };

  const customEnabled = servers.find((server) => server.enabled && serverMatchesSpecName(server, spec));
  if (customEnabled) return { server: customEnabled, matchedCustom: true };

  return null;
}

export function isMcpServerConfiguredForApp(appId: string, server?: McpServerLike): boolean {
  if (!server) return false;
  if (server.transport === "stdio") {
    if (!String(server.command || "").trim()) return false;
  } else {
    if (!/^https?:\/\//i.test(String(server.url || "").trim())) return false;
  }
  const presetId = inferPresetIdForServer(appId, server);
  const preset = getAppExternalMcpPreset(appId, presetId);
  if (!preset) return true;
  for (const field of preset.fields) {
    if (!field.required) continue;
    const rawValue = field.target === "header" ? server.headers?.[field.key] : server.env?.[field.key];
    if (!String(rawValue || "").trim()) return false;
  }
  return true;
}

function applyFieldPrefix(value: string, prefix?: string): string {
  const trimmed = value.trim();
  if (!trimmed || !prefix) return trimmed;
  const escaped = prefix.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = trimmed.replace(new RegExp(`^${escaped}\\s+`, "i"), "").trim();
  return stripped ? `${prefix}${stripped}` : "";
}

export function buildMcpServerFromPreset(input: {
  appId: string;
  presetId?: string;
  fieldValues?: Record<string, string>;
  overrides?: {
    transport?: McpTransport;
    command?: string;
    args?: string[];
    url?: string;
    env?: Record<string, string>;
    headers?: Record<string, string>;
  };
  existing?: McpServerLike;
  enabled?: boolean;
  secretMask?: string;
}): McpServerLike {
  const spec = getAppExternalMcpSpec(input.appId);
  if (!spec) throw new Error(`No MCP preset is defined for "${input.appId}".`);
  const preset = getAppExternalMcpPreset(input.appId, input.presetId) || spec.presets[0];
  const mask = input.secretMask ?? DEFAULT_SECRET_MASK;
  const transport: McpTransport = input.overrides?.transport ?? preset.transport;
  const existing = input.existing;
  const fieldValues = input.fieldValues || {};

  if (transport === "stdio") {
    const env: Record<string, string> = { ...(preset.defaultEnv || {}) };
    if (input.overrides?.env) {
      for (const [key, value] of Object.entries(input.overrides.env)) {
        const k = key.trim();
        const v = String(value ?? "").trim();
        if (!k || !v) continue;
        env[k] = v === mask && existing?.env?.[k] !== undefined ? existing.env[k] : v;
      }
    }
    for (const field of preset.fields) {
      if (field.target !== "env") continue;
      const provided = fieldValues[field.key];
      const existingVal = existing?.env?.[field.key];
      if (provided !== undefined) {
        const trimmed = provided.trim();
        if (!trimmed || trimmed === mask) {
          if (existingVal) env[field.key] = existingVal;
        } else {
          env[field.key] = applyFieldPrefix(trimmed, field.prefix);
        }
      } else if (existingVal) {
        env[field.key] = existingVal;
      }
    }
    const command = String(input.overrides?.command ?? preset.command ?? "").trim();
    const args = (input.overrides?.args ?? preset.args ?? []).map((arg) => String(arg).trim()).filter(Boolean);
    return {
      id: spec.serverId,
      name: spec.serverName,
      enabled: input.enabled ?? true,
      transport: "stdio",
      command,
      args,
      ...(Object.keys(env).length ? { env } : {}),
    };
  }

  const headers: Record<string, string> = { ...(preset.defaultHeaders || {}) };
  if (input.overrides?.headers) {
    for (const [key, value] of Object.entries(input.overrides.headers)) {
      const k = key.trim();
      const v = String(value ?? "").trim();
      if (!k || !v) continue;
      headers[k] = v === mask && existing?.headers?.[k] !== undefined ? existing.headers[k] : v;
    }
  }
  for (const field of preset.fields) {
    if (field.target !== "header") continue;
    const provided = fieldValues[field.key];
    const existingVal = existing?.headers?.[field.key];
    if (provided !== undefined) {
      const trimmed = provided.trim();
      if (!trimmed || trimmed === mask) {
        if (existingVal) headers[field.key] = existingVal;
      } else {
        headers[field.key] = applyFieldPrefix(trimmed, field.prefix);
      }
    } else if (existingVal) {
      headers[field.key] = existingVal;
    }
  }
  const url = String(input.overrides?.url ?? preset.url ?? "").trim();
  return {
    id: spec.serverId,
    name: spec.serverName,
    enabled: input.enabled ?? true,
    transport,
    url,
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}

export function resolveExternalMcpStatus(
  appId: string,
  servers: McpServerLike[]
): DesktopAppExternalMcpStatus | undefined {
  const spec = getAppExternalMcpSpec(appId);
  if (!spec) return undefined;

  const match = findMatchingMcpServer(appId, servers);
  const server = match?.server;
  const presetId = inferPresetIdForServer(appId, server);
  const preset = getAppExternalMcpPreset(appId, presetId) || spec.presets[0];
  const configured = match ? (match.matchedCustom ? true : isMcpServerConfiguredForApp(appId, server)) : false;
  const transport = server?.transport ?? preset.transport;
  const target =
    transport === "stdio"
      ? [server?.command ?? preset.command ?? "", ...(server?.args ?? preset.args ?? [])].filter(Boolean).join(" ")
      : String(server?.url ?? preset.url ?? "");

  return {
    serverId: server?.id ?? spec.serverId,
    serverName: server?.name ?? spec.serverName,
    presetId: preset.id,
    presetLabel: preset.label,
    transport,
    target,
    configured,
    enabled: Boolean(server?.enabled),
    requiresAuth: preset.requiresAuth,
    setupHint: preset.setupHint,
    ...(preset.docsUrl ? { docsUrl: preset.docsUrl } : {}),
    ...(match?.matchedCustom ? { matchedCustomServer: true } : {}),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesKeyword(lowerText: string, keyword: string): boolean {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return false;
  if (/[^a-z0-9]/.test(kw)) {
    return lowerText.includes(kw);
  }
  return new RegExp(`\\b${escapeRegExp(kw)}\\b`, "i").test(lowerText);
}

/**
 * True when the user prompt mentions any enabled MCP server by name or via
 * the prompt keywords of a matching app MCP spec (e.g. "figma", "design token",
 * "notion", "discord", "docker container", "postman collection").
 */
export function promptMatchesEnabledMcp(text: string, enabledServers: McpServerLike[]): boolean {
  if (!text || !enabledServers.length) return false;
  const lower = text.toLowerCase();
  const active = enabledServers.filter((server) => server.enabled);
  if (!active.length) return false;

  for (const server of active) {
    const rawName = String(server.name || "").trim().toLowerCase();
    if (rawName.length >= 3 && matchesKeyword(lower, rawName)) return true;
    const parts = rawName.split(/[^a-z0-9]+/).filter((part) => part.length >= 4 && part !== "server" && part !== "mcp" && part !== "app");
    if (parts.some((part) => matchesKeyword(lower, part))) return true;
  }

  for (const spec of Object.values(APP_EXTERNAL_MCP_SPECS)) {
    const matched = active.some((server) => server.id === spec.serverId || serverMatchesSpecName(server, spec));
    if (!matched) continue;
    if (spec.promptKeywords.some((keyword) => matchesKeyword(lower, keyword))) return true;
  }

  return false;
}
