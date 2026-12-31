// Migration importer (Phase 5 — Hermes parity): scans Claude Code, Cursor,
// Codex CLI, and OpenClaw configurations for reusable assets and imports the
// selected ones into Nexus.
//
// Security model:
// - The renderer only ever sends a source name + item ids (never paths).
// - `applyMigration` re-scans the filesystem in the main process and resolves
//   ids against that fresh scan, so a compromised renderer cannot point an
//   import at arbitrary files.
// - Provider keys are opt-in twice: the item is unselected by default AND the
//   caller must pass importKeys=true. Key VALUES are never included in scan
//   results sent to the renderer (only env-var names).
// - Existing destinations are never overwritten (skipped with a reason).

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { importSkill, type SkillInfo } from "./skills-service.js";
import {
  createProviderConnection,
  listMcpServers,
  listProviders,
  mutateHomeMemory,
  upsertMcpServer,
} from "./store.js";
import { addMemoryFact, capMemoryItems, MAX_HOME_MEMORY_ITEMS } from "./home-memory-service.js";
import { PROVIDERS, getProviderSeed } from "./providers.js";

export type MigrationSource = "claude" | "cursor" | "codex" | "openclaw";
export const MIGRATION_SOURCES: MigrationSource[] = ["claude", "cursor", "codex", "openclaw"];
export const MIGRATION_SOURCE_LABELS: Record<MigrationSource, string> = {
  claude: "Claude Code",
  cursor: "Cursor",
  codex: "Codex CLI",
  openclaw: "OpenClaw",
};

export type MigrationItemKind = "rules" | "instructions" | "skills" | "commands" | "mcp" | "memory" | "provider-keys";

export interface MigrationItem {
  id: string;
  source: MigrationSource;
  kind: MigrationItemKind;
  label: string;
  detail?: string;
  selectedByDefault: boolean;
  requiresProject?: boolean;
}

export interface MigrationSourceScan {
  source: MigrationSource;
  label: string;
  detected: boolean;
  items: MigrationItem[];
}

export interface MigrationScanResult {
  homeDir: string;
  projectRoot: string;
  sources: MigrationSourceScan[];
}

export interface MigrationApplyResult {
  source: MigrationSource;
  imported: Array<{ id: string; label: string; destination: string }>;
  skipped: Array<{ id: string; label: string; reason: string }>;
  memoryAdded: number;
  mcpAdded: number;
  keysAdded: number;
}

type McpCandidate = {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
};

type ProviderKeyEntry = { envVar: string; value: string; provider: string; baseUrl?: string };

type InternalItem = MigrationItem & {
  scope: "project" | "global";
  payload:
    | { type: "file"; filePath: string; content: string; target: "rules" | "instructions" | "commands"; fileName?: string }
    | { type: "skill"; dirPath: string }
    | { type: "mcp"; server: McpCandidate }
    | { type: "memory"; lines: string[] }
    | { type: "keys"; entries: ProviderKeyEntry[] };
};

type ScanContext = { projectRoot: string; homeDir: string };

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function readText(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function readJson(filePath: string): Promise<any | null> {
  const text = await readText(filePath);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function listFiles(dir: string, filter: (name: string) => boolean): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && filter(entry.name))
      .map((entry) => path.join(dir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

async function listDirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

function slugify(value: string): string {
  const slug = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "item";
}

function normalizeStringMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string" && value.trim()) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Parses `{ mcpServers: {...} }` (or a raw server map) into normalized candidates. */
function parseMcpServerMap(raw: unknown): McpCandidate[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const map = raw as Record<string, any>;
  const source = map.mcpServers && typeof map.mcpServers === "object" ? map.mcpServers : map;
  const out: McpCandidate[] = [];
  for (const [name, value] of Object.entries(source)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const cfg = value as Record<string, any>;
    const url = typeof cfg.url === "string" ? cfg.url.trim() : typeof cfg.serverUrl === "string" ? cfg.serverUrl.trim() : "";
    const command = typeof cfg.command === "string" ? cfg.command.trim() : "";
    if (!url && !command) continue;
    if (url) {
      const declared = String(cfg.type || cfg.transport || "").toLowerCase();
      out.push({
        name: String(name).slice(0, 80),
        transport: declared === "sse" ? "sse" : "http",
        url,
        headers: normalizeStringMap(cfg.headers),
      });
    } else {
      out.push({
        name: String(name).slice(0, 80),
        transport: "stdio",
        command,
        args: Array.isArray(cfg.args) ? cfg.args.map((arg: unknown) => String(arg)) : [],
        env: normalizeStringMap(cfg.env),
      });
    }
  }
  return out;
}

function unquoteToml(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  return value;
}

/** Minimal TOML reader for Codex `[mcp_servers.<name>]` tables. */
function parseCodexMcpServersToml(text: string): McpCandidate[] {
  const servers: Record<string, Record<string, any>> = {};
  let current: Record<string, any> | null = null;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const section = line.match(/^\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\]$/);
    if (section) {
      const name = section[1] || section[2] || section[3];
      servers[name] = {};
      current = servers[name];
      continue;
    }
    if (line.startsWith("[")) {
      current = null;
      continue;
    }
    if (!current) continue;
    const pair = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!pair) continue;
    const key = pair[1];
    const rawValue = pair[2].trim();
    if (rawValue.startsWith("[")) {
      try {
        current[key] = JSON.parse(rawValue);
      } catch {
        current[key] = [...rawValue.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => (m[1] !== undefined ? unquoteToml(`"${m[1]}"`) : m[2]));
      }
    } else if (rawValue.startsWith("{")) {
      const map: Record<string, string> = {};
      for (const m of rawValue.matchAll(/([A-Za-z0-9_.-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'(?:[^']*)')/g)) {
        map[m[1]] = unquoteToml(m[2]);
      }
      current[key] = map;
    } else {
      current[key] = unquoteToml(rawValue);
    }
  }
  return parseMcpServerMap(servers);
}

/** Extracts `[model_providers.<name>]` api_key/base_url blocks from a TOML config. */
function parseCodexProviderKeysToml(text: string): ProviderKeyEntry[] {
  const entries: ProviderKeyEntry[] = [];
  let current: { name: string; values: Record<string, string> } | null = null;
  const flushCurrent = () => {
    if (current?.values.api_key) {
      const lower = current.name.toLowerCase();
      const provider = lower.includes("anthropic") || lower.includes("claude") ? "anthropic" : lower.includes("gemini") || lower.includes("google") ? "google" : "openai";
      entries.push({ envVar: `model_providers.${current.name}.api_key`, value: current.values.api_key, provider, baseUrl: current.values.base_url });
    }
    current = null;
  };
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const section = line.match(/^\[model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\]$/);
    if (section) {
      flushCurrent();
      current = { name: section[1] || section[2] || section[3], values: {} };
      continue;
    }
    if (line.startsWith("[")) {
      flushCurrent();
      continue;
    }
    if (!current) continue;
    const pair = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!pair) continue;
    if (pair[1] === "api_key" || pair[1] === "base_url") current.values[pair[1]] = unquoteToml(pair[2]);
  }
  if (current?.values.api_key) {
    const lower = current.name.toLowerCase();
    const provider = lower.includes("anthropic") || lower.includes("claude") ? "anthropic" : lower.includes("gemini") || lower.includes("google") ? "google" : "openai";
    entries.push({ envVar: `model_providers.${current.name}.api_key`, value: current.values.api_key, provider, baseUrl: current.values.base_url });
  }
  return entries.filter((entry) => entry.value.trim().length >= 8);
}

const KEY_PROVIDER_MAP: Array<{ pattern: RegExp; provider: string; baseEnv?: string }> = [
  { pattern: /^ANTHROPIC_API_KEY$/i, provider: "anthropic", baseEnv: "ANTHROPIC_BASE_URL" },
  { pattern: /^OPENAI_API_KEY$/i, provider: "openai", baseEnv: "OPENAI_BASE_URL" },
  { pattern: /^(GEMINI_API_KEY|GOOGLE_API_KEY)$/i, provider: "google" },
  { pattern: /^OPENROUTER_API_KEY$/i, provider: "openrouter" },
  { pattern: /^GROQ_API_KEY$/i, provider: "groq" },
  { pattern: /^XAI_API_KEY$/i, provider: "xai" },
  { pattern: /^DEEPSEEK_API_KEY$/i, provider: "deepseek" },
  { pattern: /^MISTRAL_API_KEY$/i, provider: "mistral" },
];

function providerKeysFromEnvMap(env: Record<string, unknown>): ProviderKeyEntry[] {
  const entries: ProviderKeyEntry[] = [];
  for (const [envVar, rawValue] of Object.entries(env)) {
    if (typeof rawValue !== "string" || rawValue.trim().length < 8) continue;
    const match = KEY_PROVIDER_MAP.find((entry) => entry.pattern.test(envVar));
    if (!match) continue;
    const baseUrlRaw = match.baseEnv ? env[match.baseEnv] : undefined;
    const baseUrl = typeof baseUrlRaw === "string" && baseUrlRaw.trim() ? baseUrlRaw.trim() : undefined;
    entries.push({ envVar, value: rawValue.trim(), provider: match.provider, baseUrl });
  }
  return entries;
}

function memoryLinesFromMarkdown(text: string): string[] {
  const lines: string[] = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const cleaned = line.replace(/^[-*•]\s+/, "").trim();
    if (cleaned.length >= 8 && cleaned.length <= 200 && !/^https?:\/\//.test(cleaned)) lines.push(cleaned);
  }
  return [...new Set(lines)].slice(0, 20);
}

function describeMcp(server: McpCandidate): string {
  return server.transport === "stdio" ? `stdio: ${server.command} ${(server.args || []).join(" ")}`.trim() : `${server.transport}: ${server.url}`;
}

// ── Source scanners ─────────────────────────────────────────────────────────

async function scanClaude(ctx: ScanContext): Promise<InternalItem[]> {
  const items: InternalItem[] = [];
  const claudeHome = path.join(ctx.homeDir, ".claude");
  const projectClaude = ctx.projectRoot ? path.join(ctx.projectRoot, ".claude") : "";
  const push = (item: InternalItem) => {
    if (!items.some((existing) => existing.id === item.id)) items.push(item);
  };

  // Instructions — global + project CLAUDE.md
  const globalClaudeMd = await readText(path.join(claudeHome, "CLAUDE.md"));
  if (globalClaudeMd?.trim()) {
    push({
      id: "claude:instructions:global-claude-md",
      source: "claude",
      kind: "instructions",
      label: "Global CLAUDE.md instructions",
      detail: "~/.claude/CLAUDE.md → ~/.nexus/AGENTS.md",
      selectedByDefault: true,
      scope: "global",
      payload: { type: "file", filePath: path.join(claudeHome, "CLAUDE.md"), content: globalClaudeMd.trim().slice(0, 30_000), target: "instructions" },
    });
  }
  const projectClaudeMd = ctx.projectRoot ? await readText(path.join(ctx.projectRoot, "CLAUDE.md")) : null;
  if (projectClaudeMd?.trim()) {
    push({
      id: "claude:instructions:project-claude-md",
      source: "claude",
      kind: "instructions",
      label: "Project CLAUDE.md instructions",
      detail: "CLAUDE.md → .nexus/rules/imported-claude-instructions.md",
      selectedByDefault: true,
      scope: "project",
      payload: { type: "file", filePath: path.join(ctx.projectRoot, "CLAUDE.md"), content: projectClaudeMd.trim().slice(0, 30_000), target: "rules" },
    });
  }

  // Skills — global + project
  for (const [dir, scope] of [
    [path.join(claudeHome, "skills"), "global"] as const,
    [path.join(projectClaude, "skills"), "project"] as const,
  ]) {
    for (const skillDir of await listDirs(dir)) {
      if (!(await exists(path.join(skillDir, "SKILL.md")))) continue;
      const name = path.basename(skillDir);
      push({
        id: `claude:skills:${scope}-${slugify(name)}`,
        source: "claude",
        kind: "skills",
        label: `Skill: ${name}`,
        detail: `${scope === "global" ? "~/.claude/skills" : ".claude/skills"}/${name} → ${scope} skills library`,
        selectedByDefault: true,
        scope,
        payload: { type: "skill", dirPath: skillDir },
      });
    }
  }

  // Commands — global + project markdown files
  for (const [dir, scope] of [
    [path.join(claudeHome, "commands"), "global"] as const,
    [path.join(projectClaude, "commands"), "project"] as const,
  ]) {
    for (const file of await listFiles(dir, (name) => /\.(md|txt)$/i.test(name))) {
      const base = path.basename(file);
      const cmdName = base.replace(/\.(md|txt)$/i, "");
      push({
        id: `claude:commands:${scope}-${slugify(cmdName)}`,
        source: "claude",
        kind: "commands",
        label: `Command: /${cmdName}`,
        detail: `${scope === "global" ? "~/.claude/commands" : ".claude/commands"}/${base} → .nexus/commands/${base}`,
        selectedByDefault: scope === "project" || Boolean(ctx.projectRoot),
        requiresProject: true,
        scope: "project",
        payload: { type: "file", filePath: file, content: "", target: "commands", fileName: base },
      });
    }
  }

  // MCP servers — .mcp.json, ~/.claude.json (top-level + project entry), .claude/settings.json
  const mcpSources: Array<{ label: string; servers: McpCandidate[] }> = [];
  const projectMcp = ctx.projectRoot ? await readJson(path.join(ctx.projectRoot, ".mcp.json")) : null;
  if (projectMcp) mcpSources.push({ label: ".mcp.json", servers: parseMcpServerMap(projectMcp) });
  const claudeJson = await readJson(path.join(ctx.homeDir, ".claude.json"));
  if (claudeJson && typeof claudeJson === "object") {
    const top = parseMcpServerMap(claudeJson.mcpServers);
    if (top.length) mcpSources.push({ label: "~/.claude.json", servers: top });
    const projects = (claudeJson as Record<string, any>).projects;
    if (ctx.projectRoot && projects && typeof projects === "object") {
      const entry = projects[ctx.projectRoot] || projects[ctx.projectRoot.replace(/\\/g, "/")];
      if (entry) {
        const scoped = parseMcpServerMap(entry.mcpServers);
        if (scoped.length) mcpSources.push({ label: "~/.claude.json (project)", servers: scoped });
      }
    }
  }
  const claudeSettings = projectClaude ? await readJson(path.join(projectClaude, "settings.json")) : null;
  if (claudeSettings) mcpSources.push({ label: ".claude/settings.json", servers: parseMcpServerMap(claudeSettings.mcpServers) });
  for (const source of mcpSources) {
    for (const server of source.servers) {
      push({
        id: `claude:mcp:${slugify(server.name)}`,
        source: "claude",
        kind: "mcp",
        label: `MCP server: ${server.name}`,
        detail: `${describeMcp(server)} (${source.label})`,
        selectedByDefault: true,
        scope: "global",
        payload: { type: "mcp", server },
      });
    }
  }

  // Memory notes
  for (const [file, scope] of [
    [path.join(claudeHome, "MEMORY.md"), "global"] as const,
    [path.join(projectClaude, "MEMORY.md"), "project"] as const,
  ]) {
    const raw = await readText(file);
    const lines = raw ? memoryLinesFromMarkdown(raw) : [];
    if (lines.length) {
      push({
        id: `claude:memory:${scope}`,
        source: "claude",
        kind: "memory",
        label: `Claude memory notes (${lines.length})`,
        detail: `${scope === "global" ? "~/.claude/MEMORY.md" : ".claude/MEMORY.md"} → Home memory (facts)`,
        selectedByDefault: true,
        scope: "global",
        payload: { type: "memory", lines },
      });
    }
  }

  // Provider keys (opt-in, values hidden in scan output)
  const globalSettings = await readJson(path.join(claudeHome, "settings.json"));
  const env = globalSettings && typeof globalSettings.env === "object" && globalSettings.env ? globalSettings.env : null;
  const keys = env ? providerKeysFromEnvMap(env as Record<string, unknown>) : [];
  if (keys.length) {
    push({
      id: "claude:provider-keys",
      source: "claude",
      kind: "provider-keys",
      label: `Provider keys (${keys.length}) — opt-in`,
      detail: `${keys.map((entry) => entry.envVar).join(", ")} (values hidden; imported only if you opt in)`,
      selectedByDefault: false,
      scope: "global",
      payload: { type: "keys", entries: keys },
    });
  }
  return items;
}

async function scanCursor(ctx: ScanContext): Promise<InternalItem[]> {
  const items: InternalItem[] = [];
  const cursorHome = path.join(ctx.homeDir, ".cursor");
  const projectCursor = ctx.projectRoot ? path.join(ctx.projectRoot, ".cursor") : "";
  const push = (item: InternalItem) => {
    if (!items.some((existing) => existing.id === item.id)) items.push(item);
  };

  const cursorRules = ctx.projectRoot ? await readText(path.join(ctx.projectRoot, ".cursorrules")) : null;
  if (cursorRules?.trim()) {
    push({
      id: "cursor:rules:cursorrules",
      source: "cursor",
      kind: "rules",
      label: "Project .cursorrules",
      detail: ".cursorrules → .nexus/rules/imported-cursor-cursorrules.md",
      selectedByDefault: true,
      scope: "project",
      payload: { type: "file", filePath: path.join(ctx.projectRoot, ".cursorrules"), content: cursorRules.trim().slice(0, 30_000), target: "rules" },
    });
  }
  for (const [dir, scope] of [
    ...(projectCursor ? ([[path.join(projectCursor, "rules"), "project"]] as const) : []),
    [path.join(cursorHome, "rules"), "global"] as const,
  ]) {
    for (const file of await listFiles(dir, (name) => /\.(mdc|md)$/i.test(name))) {
      const base = path.basename(file);
      const content = await readText(file);
      if (!content?.trim()) continue;
      const slug = slugify(base.replace(/\.(mdc|md)$/i, ""));
      push({
        id: `cursor:rules:${scope}-${slug}`,
        source: "cursor",
        kind: "rules",
        label: `Rule: ${base}`,
        detail: `${scope === "project" ? ".cursor/rules" : "~/.cursor/rules"}/${base} → ${scope === "project" ? ".nexus/rules/" : "~/.nexus/AGENTS.md"}`,
        selectedByDefault: true,
        scope,
        payload: { type: "file", filePath: file, content: content.trim().slice(0, 30_000), target: "rules" },
      });
    }
  }
  const mcpSources: Array<{ label: string; servers: McpCandidate[] }> = [];
  const projectMcp = await readJson(path.join(projectCursor, "mcp.json"));
  if (projectMcp) mcpSources.push({ label: ".cursor/mcp.json", servers: parseMcpServerMap(projectMcp) });
  const globalMcp = await readJson(path.join(cursorHome, "mcp.json"));
  if (globalMcp) mcpSources.push({ label: "~/.cursor/mcp.json", servers: parseMcpServerMap(globalMcp) });
  for (const source of mcpSources) {
    for (const server of source.servers) {
      push({
        id: `cursor:mcp:${slugify(server.name)}`,
        source: "cursor",
        kind: "mcp",
        label: `MCP server: ${server.name}`,
        detail: `${describeMcp(server)} (${source.label})`,
        selectedByDefault: true,
        scope: "global",
        payload: { type: "mcp", server },
      });
    }
  }
  return items;
}

async function scanCodex(ctx: ScanContext): Promise<InternalItem[]> {
  const items: InternalItem[] = [];
  const codexHome = path.join(ctx.homeDir, ".codex");
  const push = (item: InternalItem) => {
    if (!items.some((existing) => existing.id === item.id)) items.push(item);
  };

  const globalAgents = await readText(path.join(codexHome, "AGENTS.md"));
  if (globalAgents?.trim()) {
    push({
      id: "codex:instructions:global-agents-md",
      source: "codex",
      kind: "instructions",
      label: "Global AGENTS.md instructions",
      detail: "~/.codex/AGENTS.md → ~/.nexus/AGENTS.md",
      selectedByDefault: true,
      scope: "global",
      payload: { type: "file", filePath: path.join(codexHome, "AGENTS.md"), content: globalAgents.trim().slice(0, 30_000), target: "instructions" },
    });
  }

  for (const file of await listFiles(path.join(codexHome, "prompts"), (name) => /\.(md|txt)$/i.test(name))) {
    const base = path.basename(file);
    const cmdName = base.replace(/\.(md|txt)$/i, "");
    push({
      id: `codex:commands:${slugify(cmdName)}`,
      source: "codex",
      kind: "commands",
      label: `Prompt: ${cmdName}`,
      detail: `~/.codex/prompts/${base} → .nexus/commands/${base}`,
      selectedByDefault: Boolean(ctx.projectRoot),
      requiresProject: true,
      scope: "project",
      payload: { type: "file", filePath: file, content: "", target: "commands", fileName: base },
    });
  }

  const configToml = await readText(path.join(codexHome, "config.toml"));
  if (configToml) {
    for (const server of parseCodexMcpServersToml(configToml)) {
      push({
        id: `codex:mcp:${slugify(server.name)}`,
        source: "codex",
        kind: "mcp",
        label: `MCP server: ${server.name}`,
        detail: `${describeMcp(server)} (~/.codex/config.toml)`,
        selectedByDefault: true,
        scope: "global",
        payload: { type: "mcp", server },
      });
    }
    const keys = parseCodexProviderKeysToml(configToml);
    if (keys.length) {
      push({
        id: "codex:provider-keys",
        source: "codex",
        kind: "provider-keys",
        label: `Provider keys (${keys.length}) — opt-in`,
        detail: `${keys.map((entry) => entry.envVar).join(", ")} (values hidden; imported only if you opt in)`,
        selectedByDefault: false,
        scope: "global",
        payload: { type: "keys", entries: keys },
      });
    }
  }

  const memory = await readText(path.join(codexHome, "memory.md"));
  const lines = memory ? memoryLinesFromMarkdown(memory) : [];
  if (lines.length) {
    push({
      id: "codex:memory:global",
      source: "codex",
      kind: "memory",
      label: `Codex memory notes (${lines.length})`,
      detail: "~/.codex/memory.md → Home memory (facts)",
      selectedByDefault: true,
      scope: "global",
      payload: { type: "memory", lines },
    });
  }
  return items;
}

async function scanOpenClaw(ctx: ScanContext): Promise<InternalItem[]> {
  const items: InternalItem[] = [];
  const openclawHome = path.join(ctx.homeDir, ".openclaw");
  const projectOpenclaw = ctx.projectRoot ? path.join(ctx.projectRoot, ".openclaw") : "";
  const push = (item: InternalItem) => {
    if (!items.some((existing) => existing.id === item.id)) items.push(item);
  };

  // Config files (tolerant: several common names/locations)
  const configCandidates = [
    { file: path.join(openclawHome, "openclaw.json"), scope: "global" as const, label: "~/.openclaw/openclaw.json" },
    { file: path.join(openclawHome, "config.json"), scope: "global" as const, label: "~/.openclaw/config.json" },
    { file: path.join(openclawHome, "settings.json"), scope: "global" as const, label: "~/.openclaw/settings.json" },
    ...(ctx.projectRoot ? [
      { file: path.join(ctx.projectRoot, ".openclaw.json"), scope: "project" as const, label: ".openclaw.json" },
      { file: path.join(projectOpenclaw, "config.json"), scope: "project" as const, label: ".openclaw/config.json" },
    ] : []),
  ];
  const keyEntries: ProviderKeyEntry[] = [];
  for (const candidate of configCandidates) {
    const config = await readJson(candidate.file);
    if (!config || typeof config !== "object") continue;
    const servers = parseMcpServerMap((config as Record<string, any>).mcpServers);
    for (const server of servers) {
      push({
        id: `openclaw:mcp:${slugify(server.name)}`,
        source: "openclaw",
        kind: "mcp",
        label: `MCP server: ${server.name}`,
        detail: `${describeMcp(server)} (${candidate.label})`,
        selectedByDefault: true,
        scope: "global",
        payload: { type: "mcp", server },
      });
    }
    const cfg = config as Record<string, any>;
    const instructionText =
      (typeof cfg.instructions === "string" && cfg.instructions) ||
      (typeof cfg.systemPrompt === "string" && cfg.systemPrompt) ||
      (typeof cfg.rules === "string" && cfg.rules) ||
      "";
    if (instructionText.trim()) {
      push({
        id: `openclaw:instructions:${candidate.scope}-config`,
        source: "openclaw",
        kind: "instructions",
        label: `OpenClaw instructions (${candidate.label})`,
        detail: `${candidate.label} → ${candidate.scope === "project" ? ".nexus/rules/" : "~/.nexus/AGENTS.md"}`,
        selectedByDefault: true,
        scope: candidate.scope,
        payload: { type: "file", filePath: candidate.file, content: instructionText.trim().slice(0, 30_000), target: candidate.scope === "project" ? "rules" : "instructions" },
      });
    }
    // apiKeys: { OPENAI_API_KEY: "..." } or { openai: "..." } or providers: { openai: { apiKey } }
    const envMap: Record<string, unknown> = {};
    if (cfg.env && typeof cfg.env === "object") Object.assign(envMap, cfg.env);
    if (cfg.apiKeys && typeof cfg.apiKeys === "object") Object.assign(envMap, cfg.apiKeys);
    if (cfg.providers && typeof cfg.providers === "object") {
      for (const [providerName, providerCfg] of Object.entries(cfg.providers as Record<string, any>)) {
        const key = typeof providerCfg === "string" ? providerCfg : providerCfg?.apiKey || providerCfg?.api_key;
        if (typeof key === "string") envMap[`${String(providerName).toUpperCase()}_API_KEY`] = key;
        if (typeof providerCfg?.baseUrl === "string") envMap[`${String(providerName).toUpperCase()}_BASE_URL`] = providerCfg.baseUrl;
      }
    }
    keyEntries.push(...providerKeysFromEnvMap(envMap));
  }
  const uniqueKeys = [...new Map(keyEntries.map((entry) => [entry.envVar, entry])).values()];
  if (uniqueKeys.length) {
    push({
      id: "openclaw:provider-keys",
      source: "openclaw",
      kind: "provider-keys",
      label: `Provider keys (${uniqueKeys.length}) — opt-in`,
      detail: `${uniqueKeys.map((entry) => entry.envVar).join(", ")} (values hidden; imported only if you opt in)`,
      selectedByDefault: false,
      scope: "global",
      payload: { type: "keys", entries: uniqueKeys },
    });
  }

  // Rules / instruction files
  for (const [dir, scope] of [
    [path.join(projectOpenclaw, "rules"), "project"] as const,
    [path.join(openclawHome, "rules"), "global"] as const,
  ]) {
    for (const file of await listFiles(dir, (name) => /\.(md|txt)$/i.test(name))) {
      const base = path.basename(file);
      const content = await readText(file);
      if (!content?.trim()) continue;
      push({
        id: `openclaw:rules:${scope}-${slugify(base.replace(/\.(md|txt)$/i, ""))}`,
        source: "openclaw",
        kind: "rules",
        label: `Rule: ${base}`,
        detail: `${scope === "project" ? ".openclaw/rules" : "~/.openclaw/rules"}/${base} → ${scope === "project" ? ".nexus/rules/" : "~/.nexus/AGENTS.md"}`,
        selectedByDefault: true,
        scope,
        payload: { type: "file", filePath: file, content: content.trim().slice(0, 30_000), target: "rules" },
      });
    }
  }
  const instructionFiles: Array<{ file: string; label: string; scope: "project" | "global" }> = [
    { file: path.join(openclawHome, "AGENTS.md"), label: "~/.openclaw/AGENTS.md", scope: "global" },
    { file: path.join(openclawHome, "SOUL.md"), label: "~/.openclaw/SOUL.md", scope: "global" },
    { file: path.join(openclawHome, "instructions.md"), label: "~/.openclaw/instructions.md", scope: "global" },
    { file: path.join(projectOpenclaw, "AGENTS.md"), label: ".openclaw/AGENTS.md", scope: "project" },
    { file: path.join(projectOpenclaw, "instructions.md"), label: ".openclaw/instructions.md", scope: "project" },
  ];
  for (const candidate of instructionFiles) {
    const content = await readText(candidate.file);
    if (!content?.trim()) continue;
    const base = path.basename(candidate.file).replace(/\.md$/i, "");
    push({
      id: `openclaw:instructions:${candidate.scope}-${slugify(base)}`,
      source: "openclaw",
      kind: "instructions",
      label: `Instructions: ${candidate.label}`,
      detail: `${candidate.label} → ${candidate.scope === "project" ? ".nexus/rules/" : "~/.nexus/AGENTS.md"}`,
      selectedByDefault: true,
      scope: candidate.scope,
      payload: { type: "file", filePath: candidate.file, content: content.trim().slice(0, 30_000), target: candidate.scope === "project" ? "rules" : "instructions" },
    });
  }

  // Skills + commands
  for (const [dir, scope] of [
    [path.join(openclawHome, "skills"), "global"] as const,
    [path.join(projectOpenclaw, "skills"), "project"] as const,
  ]) {
    for (const skillDir of await listDirs(dir)) {
      if (!(await exists(path.join(skillDir, "SKILL.md")))) continue;
      const name = path.basename(skillDir);
      push({
        id: `openclaw:skills:${scope}-${slugify(name)}`,
        source: "openclaw",
        kind: "skills",
        label: `Skill: ${name}`,
        detail: `${scope === "global" ? "~/.openclaw" : ".openclaw"}/skills/${name} → ${scope} skills library`,
        selectedByDefault: true,
        scope,
        payload: { type: "skill", dirPath: skillDir },
      });
    }
  }
  for (const [dir, scope] of [
    [path.join(openclawHome, "commands"), "global"] as const,
    [path.join(projectOpenclaw, "commands"), "project"] as const,
  ]) {
    for (const file of await listFiles(dir, (name) => /\.(md|txt)$/i.test(name))) {
      const base = path.basename(file);
      const cmdName = base.replace(/\.(md|txt)$/i, "");
      push({
        id: `openclaw:commands:${scope}-${slugify(cmdName)}`,
        source: "openclaw",
        kind: "commands",
        label: `Command: /${cmdName}`,
        detail: `${scope === "global" ? "~/.openclaw" : ".openclaw"}/commands/${base} → .nexus/commands/${base}`,
        selectedByDefault: scope === "project" || Boolean(ctx.projectRoot),
        requiresProject: true,
        scope: "project",
        payload: { type: "file", filePath: file, content: "", target: "commands", fileName: base },
      });
    }
  }

  // Memory notes
  for (const [file, label] of [
    [path.join(openclawHome, "memory.md"), "~/.openclaw/memory.md"],
    [path.join(openclawHome, "MEMORY.md"), "~/.openclaw/MEMORY.md"],
    [path.join(projectOpenclaw, "memory.md"), ".openclaw/memory.md"],
  ] as const) {
    const raw = await readText(file);
    const lines = raw ? memoryLinesFromMarkdown(raw) : [];
    if (lines.length) {
      push({
        id: `openclaw:memory:${slugify(label)}`,
        source: "openclaw",
        kind: "memory",
        label: `OpenClaw memory notes (${lines.length})`,
        detail: `${label} → Home memory (facts)`,
        selectedByDefault: true,
        scope: "global",
        payload: { type: "memory", lines },
      });
    }
  }
  return items;
}

async function scanSourceItems(source: MigrationSource, ctx: ScanContext): Promise<InternalItem[]> {
  if (source === "claude") return scanClaude(ctx);
  if (source === "cursor") return scanCursor(ctx);
  if (source === "codex") return scanCodex(ctx);
  if (source === "openclaw") return scanOpenClaw(ctx);
  return [];
}

function toPublicItem(item: InternalItem): MigrationItem {
  return {
    id: item.id,
    source: item.source,
    kind: item.kind,
    label: item.label,
    ...(item.detail ? { detail: item.detail } : {}),
    selectedByDefault: item.selectedByDefault,
    ...(item.requiresProject ? { requiresProject: true } : {}),
  };
}

/** Scans the requested sources and returns a renderer-safe inventory (no paths/values). */
export async function scanMigration(options: {
  projectRoot?: string | null;
  homeDir?: string;
  sources?: MigrationSource[];
}): Promise<MigrationScanResult> {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : "";
  const ctx: ScanContext = { projectRoot, homeDir };
  const sources = (options.sources || MIGRATION_SOURCES).filter((source): source is MigrationSource =>
    MIGRATION_SOURCES.includes(source)
  );
  const scans: MigrationSourceScan[] = [];
  for (const source of sources) {
    let items: MigrationItem[] = [];
    try {
      items = (await scanSourceItems(source, ctx)).map(toPublicItem);
    } catch {
      items = [];
    }
    scans.push({
      source,
      label: MIGRATION_SOURCE_LABELS[source],
      detected: items.length > 0,
      items,
    });
  }
  return { homeDir, projectRoot, sources: scans };
}

function appendImportedMarker(existing: string, marker: string): boolean {
  return existing.includes(marker);
}

async function appendGlobalInstructions(homeDir: string, marker: string, content: string): Promise<"created" | "appended" | "skipped"> {
  const target = path.join(homeDir, ".nexus", "AGENTS.md");
  const existing = await readText(target);
  if (existing && appendImportedMarker(existing, marker)) return "skipped";
  await fs.mkdir(path.dirname(target), { recursive: true });
  const block = `${marker}\n${content.trim()}\n`;
  if (!existing?.trim()) {
    await fs.writeFile(target, block, "utf8");
    return "created";
  }
  await fs.writeFile(target, `${existing.trimEnd()}\n\n${block}`, "utf8");
  return "appended";
}

async function writeProjectFile(destination: string, content: string, marker: string): Promise<"created" | "skipped"> {
  if (await exists(destination)) return "skipped";
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, `${marker}\n${content.trim()}\n`, "utf8");
  return "created";
}

/**
 * Imports the selected items from a source. Re-scans the source in-process and
 * resolves ids against that scan; the renderer never supplies paths.
 */
export async function applyMigration(options: {
  projectRoot?: string | null;
  homeDir?: string;
  source: MigrationSource;
  itemIds?: string[];
  importKeys?: boolean;
}): Promise<MigrationApplyResult> {
  const source = options.source;
  if (!MIGRATION_SOURCES.includes(source)) throw new Error(`Unknown migration source "${String(source)}".`);
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : "";
  const ctx: ScanContext = { projectRoot, homeDir };
  const items = await scanSourceItems(source, ctx);
  const wantedIds = Array.isArray(options.itemIds) && options.itemIds.length
    ? new Set(options.itemIds.map((id) => String(id)))
    : null;
  const importKeys = options.importKeys === true;

  const result: MigrationApplyResult = {
    source,
    imported: [],
    skipped: [],
    memoryAdded: 0,
    mcpAdded: 0,
    keysAdded: 0,
  };
  const skip = (item: InternalItem, reason: string) => result.skipped.push({ id: item.id, label: item.label, reason });

  for (const item of items) {
    const explicit = wantedIds ? wantedIds.has(item.id) : false;
    if (wantedIds && !explicit) continue;
    // Provider-keys items stay unselected by default in the UI, but are always
    // evaluated so an opt-in `importKeys: true` can import them and a
    // non-opt-in run records an honest "opt-in" skip reason.
    if (!wantedIds && !item.selectedByDefault && item.kind !== "provider-keys") continue;

    try {
      if (item.payload.type === "keys") {
        if (!importKeys) {
          skip(item, "provider keys are opt-in — enable the keys option to import them");
          continue;
        }
        const existingProviders = await listProviders().catch(() => []);
        for (const entry of item.payload.entries) {
          if (existingProviders.some((provider) => provider.provider === entry.provider && provider.apiKey)) {
            skip(item, `a ${entry.provider} provider with a key already exists`);
            continue;
          }
          const def = PROVIDERS.find((provider) => provider.id === entry.provider);
          const seed = def ? getProviderSeed(def) : null;
          await createProviderConnection({
            provider: def?.id || "custom",
            label: def?.label || `Imported (${entry.envVar})`,
            apiKey: entry.value,
            baseUrl: entry.baseUrl || def?.defaultBaseUrl,
            ...(seed ? { models: seed.models, modelEfforts: seed.modelEfforts, modelContextWindows: seed.modelContextWindows, modelMaxOutputs: seed.modelMaxOutputs } : {}),
          });
          result.keysAdded++;
          result.imported.push({ id: item.id, label: item.label, destination: `${def?.label || "Custom"} provider (${entry.envVar})` });
        }
        continue;
      }

      if (item.payload.type === "mcp") {
        const server = item.payload.server;
        const existing = await listMcpServers().catch(() => []);
        if (existing.some((entry) => entry.name.toLowerCase() === server.name.toLowerCase())) {
          skip(item, `MCP server "${server.name}" already exists`);
          continue;
        }
        await upsertMcpServer({
          name: server.name,
          enabled: true,
          transport: server.transport,
          command: server.command,
          args: server.args,
          env: server.env,
          url: server.url,
          headers: server.headers,
        });
        result.mcpAdded++;
        result.imported.push({ id: item.id, label: item.label, destination: `MCP server "${server.name}"` });
        continue;
      }

      if (item.payload.type === "memory") {
        const lines = item.payload.lines;
        let added = 0;
        await mutateHomeMemory((current) => {
          let next = current;
          for (const line of lines) {
            const before = next;
            next = capMemoryItems(addMemoryFact(next, "fact", line.slice(0, 200)), MAX_HOME_MEMORY_ITEMS);
            if (next !== before) added++;
          }
          return next;
        }).catch(() => {
          added = 0;
        });
        result.memoryAdded += added;
        if (added > 0) result.imported.push({ id: item.id, label: item.label, destination: `Home memory (${added} fact${added === 1 ? "" : "s"})` });
        else skip(item, "all memory lines already present");
        continue;
      }

      if (item.payload.type === "skill") {
        if (item.scope === "project" && !projectRoot) {
          skip(item, "requires an open project workspace");
          continue;
        }
        let imported: SkillInfo | null = null;
        try {
          imported = await importSkill(projectRoot, item.payload.dirPath, item.scope);
        } catch (error) {
          // Code-only project-scope contract: fall back to the global library.
          if (item.scope === "project" && error instanceof Error && /Code-mode-only/.test(error.message)) {
            imported = await importSkill(projectRoot, item.payload.dirPath, "global");
          } else {
            throw error;
          }
        }
        result.imported.push({ id: item.id, label: item.label, destination: `skill "${imported.name}" (${imported.source})` });
        continue;
      }

      // File item: rules / instructions / commands
      const payload = item.payload;
      const content = payload.content || (await readText(payload.filePath)) || "";
      if (!content.trim()) {
        skip(item, "source file is empty or unreadable");
        continue;
      }
      const marker = `<!-- Imported from ${MIGRATION_SOURCE_LABELS[source]}: ${item.label} -->`;
      if (payload.target === "commands") {
        if (!projectRoot) {
          skip(item, "commands can only be imported into an open project workspace");
          continue;
        }
        const fileName = payload.fileName || path.basename(payload.filePath);
        const destination = path.join(projectRoot, ".nexus", "commands", fileName);
        if (await exists(destination)) {
          skip(item, `.nexus/commands/${fileName} already exists`);
          continue;
        }
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, content.trimEnd() + "\n", "utf8");
        result.imported.push({ id: item.id, label: item.label, destination: `.nexus/commands/${fileName}` });
        continue;
      }
      if (item.scope === "global") {
        const outcome = await appendGlobalInstructions(homeDir, marker, content);
        if (outcome === "skipped") {
          skip(item, "already imported into ~/.nexus/AGENTS.md");
        } else {
          result.imported.push({ id: item.id, label: item.label, destination: `~/.nexus/AGENTS.md (${outcome})` });
        }
        continue;
      }
      if (!projectRoot) {
        skip(item, "requires an open project workspace");
        continue;
      }
      const baseName = path.basename(payload.filePath);
      const ext = path.extname(baseName);
      const stem = ext ? baseName.slice(0, -ext.length) : baseName;
      const slug = slugify(stem || payload.fileName || item.id);
      const destination = path.join(projectRoot, ".nexus", "rules", `imported-${source}-${slug}.md`);
      const outcome = await writeProjectFile(destination, content, marker);
      if (outcome === "skipped") {
        skip(item, `.nexus/rules/imported-${source}-${slug}.md already exists`);
      } else {
        result.imported.push({ id: item.id, label: item.label, destination: `.nexus/rules/imported-${source}-${slug}.md` });
      }
    } catch (error) {
      skip(item, error instanceof Error ? error.message : String(error));
    }
  }
  return result;
}
