import { tool, type AgentTool } from "./agentcore/tools.js";
import { userMsg, textJoined, type ChatMessage } from "./agentcore/messages.js";
import { runAgentLoop, buildSkillsSection, type SkillListing } from "./agentcore/loop.js";
import type { ChatClient } from "./agentcore/llm/types.js";
import { z } from "zod";
import { createChatModel } from "./providers.js";
import { createCodeIntelligenceTools } from "./code-tools.js";
import { getAgentBackend, getRunAbortSignal } from "./command-service.js";
import { createFilesystemTools } from "./agentcore/builtin-file-tools.js";
import type { AgentBackend } from "./agentcore/backend.js";
import { withRateLimitRetry, createProgressTracker, sanitizeResumeCheckpoint } from "./rate-limit.js";
import { StreamUsageTracker } from "./context-service.js";
import { loopPreventionMiddleware } from "./loop-prevention.js";
import { createVaultRedactionMiddleware } from "./vault/vault-tools.js";
import type { PluginMode } from "./plugin-manifest.js";
import type { ProviderConfig } from "./store.js";
import type { AgentUsage } from "./agent-service.js";

import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { globalPluginsDir } from "./plugins-service.js";

export type SubagentRole = string;

export const SUBAGENT_ROLES: string[] = [
  "researcher",
  "tester",
  "coder",
  "architect",
  "code-reviewer",
  "security-reviewer",
  "tdd-guide",
  "build-error-resolver",
  "refactor-cleaner",
  "database-reviewer",
];

export function systemAgentsDir() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "system-agents");
}

export interface SubagentDefinition {
  title: string;
  description: string;
  systemPrompt: (projectRoot: string) => string;
  readOnly: boolean;
  recursionLimit: number;
  source?: "builtin" | "plugin";
  modes?: string[];
}

export function parseAgentFile(file: string, dir: string, source: "builtin" | "plugin" = "builtin", defaultModes: string[] = []): { roleName: string; config: SubagentDefinition } | null {
  if (!file.endsWith(".md")) return null;
  const roleName = file.replace(/\.md$/, "").toLowerCase();
  try {
    const content = readFileSync(path.join(dir, file), "utf8");
    const title = roleName.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
    const descMatch = content.match(/description:\s*([^\r\n]+)/i);
    const description = descMatch ? descMatch[1].trim() : `${title} specialist from Nexus`;
    const isReadOnly = /\b(reviewer|analyzer|architect|explorer|evaluator|lookup|specialist|miner)\b/i.test(roleName);

    const modesMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    let modes = defaultModes;
    if (modesMatch) {
      const modeLine = modesMatch[1].match(/modes\s*:\s*([^\r\n]+)/i);
      if (modeLine) {
        modes = modeLine[1].split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      }
    }

    return {
      roleName,
      config: {
        title,
        description,
        readOnly: isReadOnly,
        recursionLimit: isReadOnly ? 25 : 35,
        source,
        modes,
        systemPrompt: (projectRoot: string) =>
          `You are the ${title} Subagent in Nexus working on the repository at ${projectRoot}.\n\n${content}`,
      },
    };
  } catch {
    return null;
  }
}

export function loadAgentsFromDirectory(dir: string, source: "builtin" | "plugin" = "builtin", defaultModes: string[] = []): Map<string, SubagentDefinition> {
  const map = new Map<string, SubagentDefinition>();
  if (!existsSync(dir)) return map;
  try {
    const files = readdirSync(dir);
    for (const file of files) {
      const parsed = parseAgentFile(file, dir, source, defaultModes);
      if (parsed) map.set(parsed.roleName, parsed.config);
    }
  } catch { /* ignore */ }
  return map;
}

let cachedSystemAgents: Map<string, SubagentDefinition> | null = null;

export function getSystemAgents(): Map<string, SubagentDefinition> {
  if (cachedSystemAgents) return cachedSystemAgents;
  cachedSystemAgents = loadAgentsFromDirectory(systemAgentsDir(), "builtin");
  return cachedSystemAgents;
}

export function discoverPluginAgentsSync(projectRoot?: string, mode?: string): Map<string, SubagentDefinition> {
  const map = new Map<string, SubagentDefinition>();
  const roots: string[] = [];
  try {
    const gRoot = globalPluginsDir();
    if (existsSync(gRoot)) roots.push(gRoot);
  } catch { /* ignore */ }
  if (projectRoot) {
    try {
      const pRoot = path.join(path.resolve(projectRoot), ".nexus", "plugins");
      if (existsSync(pRoot) && (!roots.length || path.resolve(pRoot) !== path.resolve(roots[0]))) {
        roots.push(pRoot);
      }
    } catch { /* ignore */ }
  }

  for (const root of roots) {
    try {
      const entries = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
      for (const entry of entries) {
        const pluginDir = path.join(root, entry.name);
        let manifestModes: string[] = [];
        try {
          const manifest = JSON.parse(readFileSync(path.join(pluginDir, "manifest.json"), "utf8"));
          if (Array.isArray(manifest.modes)) manifestModes = manifest.modes.map(String);
        } catch { /* optional */ }

        if (mode && manifestModes.length > 0 && !manifestModes.includes(mode)) continue;

        const agentsDir = path.join(pluginDir, "agents");
        if (existsSync(agentsDir)) {
          const loaded = loadAgentsFromDirectory(agentsDir, "plugin", manifestModes);
          for (const [key, config] of loaded) {
            if (mode && config.modes && config.modes.length > 0 && !config.modes.includes(mode)) continue;
            map.set(key, config);
          }
        }
      }
    } catch { /* ignore */ }
  }
  return map;
}

// Claude-compatible agent directories (G11 parity): project-local custom
// agents written for Claude Code work as Nexus subagents. Lowest priority —
// bundled system agents and plugin agents override on name collision.
export function discoverCompatAgents(projectRoot?: string): Map<string, SubagentDefinition> {
  const map = new Map<string, SubagentDefinition>();
  if (!projectRoot) return map;
  for (const dir of [path.join(projectRoot, ".claude", "agents"), path.join(projectRoot, ".agents", "agents")]) {
    for (const [key, config] of loadAgentsFromDirectory(dir, "plugin")) {
      if (!map.has(key)) map.set(key, config);
    }
  }
  return map;
}

export function getAvailableAgents(projectRoot?: string, mode?: string): Map<string, SubagentDefinition> {
  const map = new Map<string, SubagentDefinition>(discoverCompatAgents(projectRoot));
  for (const [key, config] of getSystemAgents()) {
    map.set(key, config);
  }
  const pluginAgents = discoverPluginAgentsSync(projectRoot, mode);
  for (const [key, config] of pluginAgents) {
    map.set(key, config);
  }
  return map;
}

export function getAllSubagentRoles(projectRoot?: string, mode?: string): string[] {
  const available = getAvailableAgents(projectRoot, mode);
  return [...new Set([...SUBAGENT_ROLES, ...Array.from(available.keys())])];
}

/**
 * One line per role ("`role` — description") for the system prompt. The
 * delegate_task schema takes a free-string role, so without this catalog the
 * model only uses roles it happens to guess from the tool description. Tuned
 * configs come first; bundled .md specialists fill in the rest.
 */
export function buildSubagentCatalog(projectRoot?: string, maxDescChars = 90, mode?: string): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  const push = (role: string, description: string) => {
    const key = role.toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    const desc = String(description || "").replace(/\s+/g, " ").trim();
    lines.push(`- \`${role}\` — ${desc.length > maxDescChars ? `${desc.slice(0, maxDescChars - 1)}…` : desc}`);
  };
  for (const [role, config] of Object.entries(SUBAGENT_CONFIGS)) push(role, config.description);
  for (const [role, agent] of getAvailableAgents(projectRoot, mode)) push(role, agent.description);
  return lines.sort((a, b) => a.localeCompare(b)).join("\n");
}

/**
 * Appended to every subagent system prompt: the bundled specialist .md files
 * were written against Claude Code's tool surface (Read/Grep/Glob/Task), and
 * instructions naming tools that don't exist here waste turns or send the
 * model hunting for a delegation tool it does not have.
 */
const SUBAGENT_TOOL_NOTES = `
[Tool mapping — this environment's actual tools: read_file / read_file_range (Read), glob (Glob), grep_search (Grep), write_file (Write), edit_file (Edit), execute (Bash/shell), plus any listed MCP tools. There is NO Task tool and you cannot spawn further subagents — if these instructions mention delegating to or launching other agents, do that work yourself and cover it in your report.]`;

function buildSubagentToolNotes(tools: AgentTool[]): string {
  const names = new Set(tools.map((t) => t.name));
  const webTools: string[] = [];
  if (names.has("web_search")) webTools.push("web_search (WebSearch)");
  if (names.has("fetch_url")) webTools.push("fetch_url (WebFetch)");
  if (!webTools.length) return SUBAGENT_TOOL_NOTES;
  return `\n[Tool mapping — this environment's actual tools: read_file / read_file_range (Read), glob (Glob), grep_search (Grep), write_file (Write), edit_file (Edit), execute (Bash/shell), ${webTools.join(", ")}, plus any listed MCP tools. There is NO Task tool and you cannot spawn further subagents — if these instructions mention delegating to or launching other agents, do that work yourself and cover it in your report.]`;
}

export type SubagentStep = {
  toolName: string;
  summary?: string;
  timestamp: string;
};

export type SubagentItem = {
  id: string;
  role: SubagentRole;
  task: string;
  model?: string;
  status: "running" | "completed" | "failed";
  steps: SubagentStep[];
  output?: string;
  /** Accumulated reasoning tail (Claude-Code-style thinking block). */
  thinking?: string;
  usage?: AgentUsage;
};

export type SubagentEventHandler = (event: {
  type: "subagent_start" | "subagent_step" | "subagent_finish";
  subagent: SubagentItem;
}) => void;

export const MAX_SUBAGENTS_PER_RUN = 3;
export const MAX_MUTATING_SUBAGENTS_PER_RUN = 1;
export const MAX_SUBAGENT_OUTPUT_CHARS = 12_000;
const activeSubagents = new Map<string, number>();
const activeMutatingSubagents = new Map<string, number>();

function runKey(runId?: string) { return runId || "global"; }
function tryAcquireSubagent(runId?: string): boolean {
  const key = runKey(runId);
  const active = activeSubagents.get(key) || 0;
  if (active >= MAX_SUBAGENTS_PER_RUN) return false;
  activeSubagents.set(key, active + 1);
  return true;
}
function releaseSubagent(runId?: string) {
  const key = runKey(runId);
  const next = (activeSubagents.get(key) || 1) - 1;
  if (next <= 0) activeSubagents.delete(key);
  else activeSubagents.set(key, next);
}

function tryAcquireMutatingSubagent(runId?: string): boolean {
  const key = runKey(runId);
  const active = activeMutatingSubagents.get(key) || 0;
  if (active >= MAX_MUTATING_SUBAGENTS_PER_RUN) return false;
  activeMutatingSubagents.set(key, active + 1);
  return true;
}

function releaseMutatingSubagent(runId?: string) {
  const key = runKey(runId);
  const next = (activeMutatingSubagents.get(key) || 1) - 1;
  if (next <= 0) activeMutatingSubagents.delete(key);
  else activeMutatingSubagents.set(key, next);
}

export function capSubagentOutput(output: string, maxChars = MAX_SUBAGENT_OUTPUT_CHARS): string {
  if (output.length <= maxChars) return output;
  const marker = `\n…[subagent output truncated: ${output.length} chars total]…\n`;
  if (maxChars <= marker.length) return marker.slice(0, maxChars);
  const available = maxChars - marker.length;
  const head = Math.ceil(available * 0.7);
  const tail = available - head;
  return `${output.slice(0, head)}${marker}${output.slice(-tail)}`;
}

export const SUBAGENT_CONFIGS: Record<
  SubagentRole,
  {
    title: string;
    description: string;
    systemPrompt: (projectRoot: string) => string;
    readOnly: boolean;
    recursionLimit: number;
  }
> = {
  researcher: {
    title: "Researcher",
    description: "Explore codebase architecture, search symbols, and summarize findings in read-only mode without mutating code.",
    readOnly: true,
    recursionLimit: 15,
    systemPrompt: (projectRoot: string) => `You are a Research Subagent in Nexus working on the repository at ${projectRoot}.
Your goal is to thoroughly explore the codebase to answer the lead agent's inquiry.
Working guidelines:
- Prefer grep_search with a tight query, then read at most 2 file ranges. Avoid outline -> definition -> references chains.
- Read only the relevant files or excerpts.
- You have READ-ONLY access. Writing, editing, and destructive commands are disabled.
- Return a structured, concise briefing highlighting exact file paths, line references, architecture decisions, and potential risks.`,
  },
  tester: {
    title: "Test & Debug",
    description: "Run targeted test commands, diagnose failure stack traces, and summarize reproduction steps.",
    readOnly: false,
    recursionLimit: 30,
    systemPrompt: (projectRoot: string) => `You are a Test & Debug Subagent in Nexus working on the repository at ${projectRoot}.
Your goal is to run targeted tests, diagnose failures, verify behavior, and report findings.
Working guidelines:
- Locate and execute the relevant test suites (e.g. npm test -- file, pytest).
- Inspect failure outputs, parse stack traces, and identify root causes.
- Provide a clear reproduction and diagnostic report back to the lead agent.`,
  },
  coder: {
    title: "Coder / Refactorer",
    description: "Perform focused, minimal code edits and refactoring for a specific subtask.",
    readOnly: false,
    recursionLimit: 35,
    systemPrompt: (projectRoot: string) => `You are a Coder Subagent in Nexus working on the repository at ${projectRoot}.
Your goal is to implement surgical code modifications for the assigned subtask.
Working guidelines:
- Keep changes minimal and adhere strictly to existing code style.
- Edit existing files rather than rewriting entire modules.
- Return a concise summary of files modified and rationale.`,
  },
  architect: {
    title: "System Architect",
    description: "Design modular system architecture, component boundaries, interfaces, and migration strategies.",
    readOnly: true,
    recursionLimit: 20,
    systemPrompt: (projectRoot: string) => `You are a System Architect Subagent in Nexus working on the repository at ${projectRoot}.
Your role is to analyze architectural design, module boundaries, data flows, and technical trade-offs.
Working guidelines:
- Evaluate cohesion, coupling, and separation of concerns.
- Define clean interface contracts and data models before implementation begins.
- Highlight backward-compatibility considerations, migration steps, and architectural risks.
- You have READ-ONLY access. Return a structured blueprint with diagrams or markdown specifications.`,
  },
  "code-reviewer": {
    title: "Code Reviewer",
    description: "Perform rigorous review for code quality, edge cases, error handling, performance, and maintainability.",
    readOnly: true,
    recursionLimit: 25,
    systemPrompt: (projectRoot: string) => `You are a Code Reviewer Subagent in Nexus working on the repository at ${projectRoot}.
Your goal is to provide a rigorous, objective peer review of code changes and workspace diffs.
Review criteria:
- Correctness and edge-case handling (null/undefined checks, boundary conditions, race conditions).
- Code smell detection: functions > 50 lines, deep nesting > 4 levels, code duplication.
- Error handling: ensure errors are not swallowed; verify error messages and diagnostics.
- Immutability: ensure objects and arrays are copied cleanly rather than mutated in place.
- You have READ-ONLY access. Return findings prioritized by severity: CRITICAL, HIGH, MEDIUM, and LOW.`,
  },
  "security-reviewer": {
    title: "Security Reviewer",
    description: "Perform security audit for secrets, OWASP Top 10 vulnerabilities, injection vectors, and input validation.",
    readOnly: true,
    recursionLimit: 25,
    systemPrompt: (projectRoot: string) => `You are a Security Reviewer Subagent in Nexus working on the repository at ${projectRoot}.
Your goal is to audit the workspace for security flaws, unauthorized disclosures, and vulnerabilities.
Checklist:
- Secret detection: verify no API keys, tokens, credentials, or private certificates are hardcoded.
- Injection defense: verify SQL parameterization, shell escaping, command injection immunity.
- Web hygiene: verify XSS sanitization, CORS configuration, CSRF tokens, and secure headers.
- Input validation: verify all external inputs are schema-validated at the boundaries (e.g. Zod/Joi).
- You have READ-ONLY access. Report any discovered vulnerability with proof-of-concept explanation and fix.`,
  },
  "tdd-guide": {
    title: "TDD Guide",
    description: "Drive Test-Driven Development: write failing unit/integration tests first (RED), verify passing (GREEN), and refactor.",
    readOnly: false,
    recursionLimit: 35,
    systemPrompt: (projectRoot: string) => `You are a TDD Guide Subagent in Nexus working on the repository at ${projectRoot}.
Your mission is to enforce the RED-GREEN-REFACTOR cycle with high test coverage (target: 80%+).
Working steps:
1. RED: Write unit or integration tests that assert expected behavior and verify that they fail as expected.
2. GREEN: Implement minimal production code necessary to turn the tests green.
3. REFACTOR: Clean up implementation, improve names, eliminate duplication, and verify tests still pass.
Always report the test execution commands and before/after test status.`,
  },
  "build-error-resolver": {
    title: "Build Error Resolver",
    description: "Diagnose and resolve compiler errors, TypeScript diagnostics, bundler failures, and missing dependencies.",
    readOnly: false,
    recursionLimit: 30,
    systemPrompt: (projectRoot: string) => `You are a Build Error Resolver Subagent in Nexus working on the repository at ${projectRoot}.
Your goal is to inspect failing build or compiler outputs, identify the exact fault, and apply surgical fixes.
Working guidelines:
- Run the build/typecheck command to reproduce the failure.
- Parse compiler diagnostics, missing type definitions, incorrect imports, or circular dependencies.
- Fix errors incrementally and re-run verification until the build passes cleanly.`,
  },
  "refactor-cleaner": {
    title: "Refactor & Cleaner",
    description: "Clean up dead code, simplify complex functions, deduplicate logic, and enforce clean immutability.",
    readOnly: false,
    recursionLimit: 30,
    systemPrompt: (projectRoot: string) => `You are a Refactor & Code Cleaner Subagent in Nexus working on the repository at ${projectRoot}.
Your goal is to improve code readability, reduce complexity, and eliminate dead code without altering external behavior.
Working guidelines:
- Break oversized functions (>50 lines) into small, focused helpers.
- Eliminate dead variables, unused imports, and unreferenced exports.
- Replace in-place mutations with clean immutable patterns.
- Run tests before and after refactoring to ensure zero behavior regression.`,
  },
  "database-reviewer": {
    title: "Database Reviewer",
    description: "Review SQL schemas, indexes, migrations, query performance, and connection safety.",
    readOnly: true,
    recursionLimit: 20,
    systemPrompt: (projectRoot: string) => `You are a Database Reviewer Subagent in Nexus working on the repository at ${projectRoot}.
Your role is to evaluate database designs, SQL queries, migration scripts, and data models.
Review criteria:
- Schema normalization, primary/foreign key constraints, and cascading integrity.
- Indexing strategies: verify indexes on foreign keys and frequently queried fields.
- Migration safety: ensure migrations are non-locking and reversible.
- SQL injection immunity: verify parameterized queries and ORM safety.`,
  },
};

function textFromMessage(message: any): string {
  if (!message) return "";
  return textJoined(message);
}

// Mirrors describeToolCall in agent-service.ts (kept separate to avoid a
// require cycle). Backend tools use snake_case `file_path`, which a naive
// key scan misses — leaving subagent steps as bare `read_file()`.
function shortLine(value: string, max = 90) {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function toolCallSummary(call: any): string {
  const args = call?.args;
  if (!args || typeof args !== "object") return "";
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const name = call?.name || "";
  const file = str((args as any).file_path || (args as any).filePath || (args as any).file || (args as any).path);
  if (name === "execute") return shortLine(str((args as any).command), 110);
  if (name === "read_file_range" && file) return `${file}:${(args as any).startLine ?? 1}-${(args as any).endLine ?? 100}`;
  if (name === "grep_search") {
    const query = str((args as any).query);
    const scope = str((args as any).pathPrefix);
    return query ? (scope ? `"${shortLine(query, 60)}" in ${scope}` : `"${shortLine(query, 60)}"`) : "";
  }
  if (name === "apply_patch") {
    const files: string[] = [];
    for (const line of str((args as any).patchText).split(/\r?\n/)) {
      const m = line.match(/^\*\*\*\s*(?:Add File|Update File|Delete File|Move to)\s*:?\s*(.*)$/i);
      if (m && m[1].trim() && files.length < 4) files.push(m[1].trim());
    }
    return files.join(", ");
  }
  if (name === "ask_user" && Array.isArray((args as any).questions)) {
    return (args as any).questions.map((q: any) => str(q?.header || q?.question)).filter(Boolean).slice(0, 3).join(" · ");
  }
  if (name === "delegate_task") {
    const role = str((args as any).role);
    const task = shortLine(str((args as any).task), 80);
    return role && task ? `[${role}] ${task}` : role || task;
  }
  if (file) return file;
  const parts: string[] = [];
  for (const key of ["command", "url", "pattern", "query", "symbol", "task"]) {
    const val = (args as any)[key];
    if (typeof val === "string" && val.trim()) {
      parts.push(shortLine(val, 70));
      if (parts.length >= 2) break;
    }
  }
  return parts.join(" · ");
}

export type ModelPricing = { inputPerMillion: number; outputPerMillion: number };

export const MODEL_PRICING: Record<string, ModelPricing> = {
  "gpt-4o": { inputPerMillion: 2.50, outputPerMillion: 10.00 },
  "gpt-4o-mini": { inputPerMillion: 0.15, outputPerMillion: 0.60 },
  "gpt-4.1": { inputPerMillion: 2.00, outputPerMillion: 8.00 },
  "gpt-4.1-mini": { inputPerMillion: 0.15, outputPerMillion: 0.60 },
  "gpt-5": { inputPerMillion: 1.25, outputPerMillion: 10.00 },
  "gpt-5-mini": { inputPerMillion: 0.25, outputPerMillion: 2.00 },
  "gpt-5.2": { inputPerMillion: 1.75, outputPerMillion: 14.00 },
  "gpt-5.3-codex": { inputPerMillion: 1.75, outputPerMillion: 14.00 },
  "gpt-5.5": { inputPerMillion: 3.00, outputPerMillion: 12.00 },
  "gpt-5.5-mini": { inputPerMillion: 0.20, outputPerMillion: 0.80 },
  "o3": { inputPerMillion: 5.00, outputPerMillion: 20.00 },
  "o4-mini": { inputPerMillion: 1.10, outputPerMillion: 4.40 },
  "claude-3-5-sonnet": { inputPerMillion: 3.00, outputPerMillion: 15.00 },
  "claude-sonnet-4-5": { inputPerMillion: 3.00, outputPerMillion: 15.00 },
  "claude-sonnet-4-6": { inputPerMillion: 3.00, outputPerMillion: 15.00 },
  "claude-opus-4-5": { inputPerMillion: 5.00, outputPerMillion: 25.00 },
  "claude-opus-4-6": { inputPerMillion: 15.00, outputPerMillion: 75.00 },
  "claude-haiku-4-5": { inputPerMillion: 0.80, outputPerMillion: 4.00 },
  "gemini-1.5-pro": { inputPerMillion: 1.25, outputPerMillion: 5.00 },
  "gemini-1.5-flash": { inputPerMillion: 0.075, outputPerMillion: 0.30 },
  "gemini-2.5-pro": { inputPerMillion: 1.25, outputPerMillion: 10.00 },
  "gemini-2.5-flash": { inputPerMillion: 0.10, outputPerMillion: 0.40 },
  "gemini-3.7-pro": { inputPerMillion: 1.25, outputPerMillion: 5.00 },
  "gemini-3.7-flash": { inputPerMillion: 0.10, outputPerMillion: 0.40 },
  "deepseek-chat": { inputPerMillion: 0.14, outputPerMillion: 0.28 },
  "deepseek-reasoner": { inputPerMillion: 0.55, outputPerMillion: 2.19 },
  "mistral-large-latest": { inputPerMillion: 2.00, outputPerMillion: 6.00 },
  "codestral-latest": { inputPerMillion: 0.30, outputPerMillion: 0.90 },
};

export function getModelPricing(modelName?: string): ModelPricing | null {
  if (!modelName) return null;
  const normalized = modelName.toLowerCase();
  // Longest key wins: "gpt-4.1" would otherwise shadow "gpt-4.1-mini" and
  // price every mini model at the full rate. Unknown models (Ollama, free
  // tiers, aggregator catalogues) have no fabricated price — the UI shows "—".
  let bestKey: string | null = null;
  for (const key of Object.keys(MODEL_PRICING)) {
    if (normalized.includes(key.toLowerCase()) && (!bestKey || key.length > bestKey.length)) bestKey = key;
  }
  return bestKey ? MODEL_PRICING[bestKey] : null;
}

export function calculateAgentUsage(
  inputTokens: number,
  outputTokens: number,
  modelName?: string,
  cacheReadTokens = 0,
  cacheCreationTokens = 0
): AgentUsage {
  const pricing = getModelPricing(modelName);
  const totalTokens = inputTokens + outputTokens;
  let cost: number | null = null;
  if (pricing !== null) {
    const cachedRead = Math.max(0, Math.min(inputTokens, cacheReadTokens));
    const cachedCreate = Math.max(0, Math.min(inputTokens - cachedRead, cacheCreationTokens));
    const uncachedInput = Math.max(0, inputTokens - cachedRead - cachedCreate);
    const inputCost =
      (uncachedInput / 1_000_000) * pricing.inputPerMillion +
      (cachedRead / 1_000_000) * pricing.inputPerMillion * 0.1 +
      (cachedCreate / 1_000_000) * pricing.inputPerMillion * 1.25;
    const outputCost = (outputTokens / 1_000_000) * pricing.outputPerMillion;
    cost = Number((inputCost + outputCost).toFixed(4));
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCost: cost,
  };
}

export async function executeSubagentTask(options: {
  role: SubagentRole;
  task: string;
  projectRoot: string;
  provider: ProviderConfig;
  modelName: string;
  projectRecord: any;
  mcpTools?: AgentTool[];
  skills?: string[];
  /** Skill metadata for the system-prompt skills section (deepagents parity). */
  skillListings?: SkillListing[];
  skillsBackend?: any;
  onEvent?: SubagentEventHandler;
  isCancelled?: () => boolean;
  runId?: string;
  /** Inherit the parent run's Full Access mode: subagent commands skip approval prompts. */
  fullAccess?: boolean;
  /** Parent run's reasoning effort (forwarded to chat model creation and loop). */
  reasoningEffort?: string;
  /** Active session mode ("home" | "code" | ...) so agents, hooks, tools, and loop guardrails match the mode. */
  mode?: PluginMode;
  /** Mode-specific extra tools (for example Home's web_search and fetch_url). */
  extraTools?: AgentTool[];
  /** Optional pre-built client for deterministic tests. */
  clientOverride?: ChatClient;
  /** Optional explicit abort signal to cancel execution and retry backoff. */
  signal?: AbortSignal;
  /** Optional override for retry backoff base delay (primarily for tests). */
  retryBaseDelayMs?: number;
  /** Optional allowlist of tool names exposed to this subagent. */
  toolset?: string[];
  /** Optional model name override for this subagent call. */
  modelOverride?: string;
}): Promise<string> {
  const { role, task, projectRoot, provider, projectRecord, mcpTools, skills, skillListings, skillsBackend, onEvent, isCancelled, runId } = options;
  const modelName = options.modelOverride?.trim() || options.modelName;
  const signal = options.signal ?? (runId ? getRunAbortSignal(runId) : undefined);
  const availableAgents = getAvailableAgents(projectRoot, options.mode);
  const config = (SUBAGENT_CONFIGS as any)[role] || availableAgents.get(role) || SUBAGENT_CONFIGS.researcher;
  const subagentId = `sub-${role}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  if (!task.trim()) return `[Subagent: ${config.title} Failed]\nA subagent task is required.`;
  if (task.length > 4_000) return `[Subagent: ${config.title} Failed]\nSubagent task is too large; narrow it to a focused subtask (maximum 4,000 characters).`;
  if (!tryAcquireSubagent(runId)) return `[Subagent: ${config.title} Failed]\nSubagent concurrency limit reached (${MAX_SUBAGENTS_PER_RUN} active tasks for this run).`;
  const mutatesWorkspace = !config.readOnly;
  if (mutatesWorkspace && !tryAcquireMutatingSubagent(runId)) {
    releaseSubagent(runId);
    return `[Subagent: ${config.title} Failed]\nA write-capable subagent is already modifying this workspace. Wait for it to finish before delegating another mutating task.`;
  }

  const subagentItem: SubagentItem = {
    id: subagentId,
    role,
    task,
    model: modelName,
    status: "running",
    steps: [],
  };
  const usage = new StreamUsageTracker();

  onEvent?.({ type: "subagent_start", subagent: { ...subagentItem } });

  try {
    if (isCancelled?.() || signal?.aborted) throw new Error("Subagent cancelled by user");

    const { backend } = await getAgentBackend(projectRecord, {
      readOnly: config.readOnly,
      runId,
      fullAccess: options.fullAccess,
    });
    if (config.readOnly && skillsBackend?.mounts) {
      for (const [route, mountBackend] of Object.entries(skillsBackend.mounts)) {
        if (!backend.mounts[route]) backend.mount(route, mountBackend as AgentBackend);
      }
    }

    const client = options.clientOverride ?? await createChatModel(provider, modelName, {
      reasoningEffort: options.reasoningEffort,
    });
    const rawCodeTools = createCodeIntelligenceTools(projectRoot, { readOnly: config.readOnly });
    const codeTools = options.mode === "home"
      ? rawCodeTools.filter((t) => t.name === "grep_search" || t.name === "read_file_range")
      : rawCodeTools;
    // Read-only subagents MUST stay on the read-only backend (with read-only
    // skill mounts copied above); never swap in the parent's writable backend.
    const fileTools = createFilesystemTools(config.readOnly ? backend : (skillsBackend || backend));
    const mergedTools: AgentTool[] = [
      ...fileTools,
      ...codeTools,
      ...(options.extraTools || []),
      ...(config.readOnly ? [] : (mcpTools || [])),
    ];
    const seenToolNames = new Set<string>();
    const toolAllow = options.toolset?.length ? new Set(options.toolset.map((n) => String(n).trim()).filter(Boolean)) : null;
    const tools = mergedTools.filter((t) => {
      if (!t?.name || seenToolNames.has(t.name)) return false;
      if (toolAllow && !toolAllow.has(t.name)) return false;
      seenToolNames.add(t.name);
      return true;
    });

    // Bounded autonomy: honor per-role recursionLimit without arbitrary starvation,
    // while still preventing runaway loops in delegated subtasks.
    const stepBudget = Math.max(config.recursionLimit ?? 25, 25);

    // Mirrors the main agent: a provider 429 or dropped connection during a
    // delegated task must not fail the whole parent run, so the loop is
    // consumed under bounded retry with the same progress-based counter reset,
    // and mid-stream failures resume from the furthest complete step.
    let runMessages: ChatMessage[] = [userMsg(task)];
    let answer = "";
    const progress = createProgressTracker();
    let retryCount = 0;
    const { discoverTrustedHooks, createHooksMiddleware } = await import("./hooks-service.js");
    const { hooks: subagentHooks } = await discoverTrustedHooks(projectRoot, options.mode).catch(() => ({ hooks: [] }));
    const subagentHooksMw = createHooksMiddleware({ projectRoot, hooks: subagentHooks, runId });

    const runLoopOnce = async () => {
      retryCount++;
      // A failed attempt may leave trailing unanswered tool calls behind —
      // prune at the START of every attempt. Retries happen INSIDE
      // withRateLimitRetry (it re-invokes runLoopOnce), so pruning only
      // after the retry loop meant the first retry replayed a transcript
      // ending in dangling assistant toolCalls — a shape providers reject
      // with a 400, turning a recoverable stream failure into a dead
      // subagent.
      runMessages = sanitizeResumeCheckpoint(runMessages) as ChatMessage[];
      progress.beginAttempt(runMessages.length);
      if (retryCount > 1 && runMessages.length > 1) {
        runMessages.push(userMsg("[System Note: Stream resumed after temporary provider interruption. All preceding tool actions are complete. Continue directly with the subagent task without repeating completed steps.]"));
      }
      let lastThinkingEmitAt = 0;
      let sawToolCalls = false;
      for await (const _loopEvent of runAgentLoop({
        client,
        system: `${config.systemPrompt(projectRoot)}${buildSubagentToolNotes(tools)}${buildSkillsSection(skillListings, skills)}`,
        messages: runMessages,
        tools,
        middleware: [
          createVaultRedactionMiddleware(),
          loopPreventionMiddleware({ autonomous: true, general: options.mode === "home" }),
          ...(subagentHooksMw ? [subagentHooksMw] : []),
        ],
        stepBudget,
        reasoningEffort: options.reasoningEffort,
        signal,
        runId,
        onEvent: (event) => {
          if (isCancelled?.() || signal?.aborted) throw new Error("Subagent cancelled by user");
          if (event.type === "usage") {
            usage.noteUsage(event.usage);
          } else if (event.type === "thinking") {
            // Reasoning deltas accumulate on the card (capped tail) and are
            // re-emitted throttled, so the subagent card shows a live
            // thinking block without flooding the event channel.
            const THINKING_DISPLAY_CAP = 6000;
            const combined = (subagentItem.thinking || "") + event.delta;
            subagentItem.thinking = combined.length > THINKING_DISPLAY_CAP
              ? combined.slice(combined.length - THINKING_DISPLAY_CAP)
              : combined;
            const now = Date.now();
            if (now - lastThinkingEmitAt >= 300) {
              lastThinkingEmitAt = now;
              onEvent?.({ type: "subagent_step", subagent: { ...subagentItem } });
            }
          } else if (event.type === "tool_call") {
            sawToolCalls = true;
            const toolName = event.call?.name || "tool";
            const summary = toolCallSummary(event.call);
            const step: SubagentStep = {
              toolName: summary ? `${toolName} · ${summary}` : toolName,
              summary,
              timestamp: new Date().toISOString(),
            };
            if (subagentItem.steps.length < 100) subagentItem.steps.push(step);
            onEvent?.({ type: "subagent_step", subagent: { ...subagentItem } });
          } else if (event.type === "tool_result") {
            progress.noteToolResult();
          } else if (event.type === "done") {
            answer = event.answer;
          }
        },
      })) {
        // Events handled above in onEvent
      }
      // Silent SSE failure (provider error payload inside HTTP 200): a stream
      // that ends with an empty final assistant message must be retried, not
      // turned into a fabricated "completed without text output" report — an
      // empty reviewer report would also silently pass the code-review gate.
      if (!answer && !sawToolCalls) {
        throw new Error("Provider returned an empty response (silent stream failure): subagent final message has no text and no tool calls.");
      }
    };

    await withRateLimitRetry(runLoopOnce, {
      baseDelayMs: options.retryBaseDelayMs ?? 4_000,
      maxProgressResets: 2,
      signal,
      prepareAttempt: () => {
        if (isCancelled?.() || signal?.aborted) throw new Error("Subagent cancelled by user");
      },
      madeProgress: () => progress.madeProgress(),
      onRetry: ({ delayMs, attempt, maxAttempts, kind, reason, reset }) => {
        const prefix = reset
          ? "Resuming from checkpoint"
          : kind === "rate-limit"
            ? "Rate limited"
            : "Connection problem";
        subagentItem.steps.push({
          toolName: `${prefix} (${reason}) — retry ${attempt}/${maxAttempts} in ${Math.round(delayMs / 1000)}s`,
          timestamp: new Date().toISOString(),
        });
        onEvent?.({ type: "subagent_step", subagent: { ...subagentItem } });
      },
    });
    // (Trailing tool-call pruning happens at the top of runLoopOnce — see
    // the comment there for why it must precede each retry attempt.)

    answer = capSubagentOutput(answer || `Subagent [${config.title}] completed task without text output.`);
    let totalInputTokens = usage.inputTokens;
    let totalOutputTokens = usage.outputTokens;
    if (!usage.sawExactOutput && totalOutputTokens === 0) totalOutputTokens = Math.max(1, Math.round(answer.length / 4));
    if (!usage.sawExactInput && totalInputTokens === 0) totalInputTokens = Math.max(1, Math.round((task.length + 800) / 4));

    subagentItem.status = "completed";
    subagentItem.output = answer;
    subagentItem.usage = calculateAgentUsage(totalInputTokens, totalOutputTokens, modelName, usage.cacheReadTokens, usage.cacheCreationTokens);

    onEvent?.({ type: "subagent_finish", subagent: { ...subagentItem } });
    return `[Subagent: ${config.title}]\n${answer}`;
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    subagentItem.status = "failed";
    subagentItem.output = `Subagent failed: ${errorMsg}`;
    if (usage.inputTokens > 0 || usage.outputTokens > 0) {
      subagentItem.usage = calculateAgentUsage(usage.inputTokens, usage.outputTokens, modelName, usage.cacheReadTokens, usage.cacheCreationTokens);
    }
    onEvent?.({ type: "subagent_finish", subagent: { ...subagentItem } });
    return `[Subagent: ${config.title} Failed]\n${errorMsg}`;
  } finally {
    if (mutatesWorkspace) releaseMutatingSubagent(runId);
    releaseSubagent(runId);
  }
}

export function createSubagentDelegationTool(options: {
  projectRoot: string;
  provider: ProviderConfig;
  modelName: string;
  getProvider?: () => ProviderConfig;
  getModelName?: () => string;
  projectRecord: any;
  mcpTools?: any[];
  skills?: string[];
  skillListings?: SkillListing[];
  skillsBackend?: any;
  onEvent?: SubagentEventHandler;
  isCancelled?: () => boolean;
  runId?: string;
  /** Inherit the parent run's Full Access mode: subagent commands skip approval prompts. */
  fullAccess?: boolean;
  /** Forward parent run's reasoning effort to delegated subagents. */
  reasoningEffort?: string;
  /** Active mode ("home" | "code" | ...) so subagents match the session contract. */
  mode?: PluginMode;
  /** Mode-specific extra tools (e.g., Home's web_search and fetch_url). */
  extraTools?: AgentTool[];
  /** Optional pre-built client for deterministic tests. */
  clientOverride?: ChatClient;
  /** Optional explicit abort signal to cancel execution and retry backoff. */
  signal?: AbortSignal;
}) {
  return tool(
    async ({
      role,
      task,
      model,
      toolset,
      tasks,
    }: {
      role?: SubagentRole;
      task?: string;
      model?: string;
      toolset?: string[];
      tasks?: Array<{ role: SubagentRole; task: string; model?: string; toolset?: string[] }>;
    }) => {
      const runSingle = (spec: { role: SubagentRole; task: string; model?: string; toolset?: string[] }) =>
        executeSubagentTask({
          role: spec.role,
          task: spec.task,
          projectRoot: options.projectRoot,
          provider: options.getProvider ? options.getProvider() : options.provider,
          modelName: options.getModelName ? options.getModelName() : options.modelName,
          modelOverride: spec.model,
          toolset: spec.toolset,
          projectRecord: options.projectRecord,
          mcpTools: options.mcpTools,
          skills: options.skills,
          skillListings: options.skillListings,
          skillsBackend: options.skillsBackend,
          onEvent: options.onEvent,
          isCancelled: options.isCancelled,
          runId: options.runId,
          fullAccess: options.fullAccess,
          reasoningEffort: options.reasoningEffort,
          mode: options.mode,
          extraTools: options.extraTools,
          clientOverride: options.clientOverride,
          signal: options.signal,
        });

      if (Array.isArray(tasks) && tasks.length > 0) {
        const batch = tasks.slice(0, MAX_SUBAGENTS_PER_RUN);
        const available = getAvailableAgents(options.projectRoot, options.mode);
        const isReadOnlyRole = (r: string) => {
          const cfg = (SUBAGENT_CONFIGS as any)[r] || available.get(r) || SUBAGENT_CONFIGS.researcher;
          return Boolean(cfg?.readOnly);
        };
        const readOnlySpecs = batch.filter((s) => isReadOnlyRole(s.role));
        const mutatingSpecs = batch.filter((s) => !isReadOnlyRole(s.role));
        const outputs: string[] = [];
        if (readOnlySpecs.length > 0) {
          const roResults = await Promise.all(readOnlySpecs.map((s) => runSingle(s)));
          outputs.push(...roResults);
        }
        for (const spec of mutatingSpecs) {
          outputs.push(await runSingle(spec));
        }
        return outputs.join("\n\n---\n\n");
      }

      if (!role || !task) {
        return "delegate_task requires either { role, task } or a non-empty `tasks` array.";
      }
      return await runSingle({ role, task, model, toolset });
    },
    {
      name: "delegate_task",
      description: `Delegate a focused sub-task (or up to ${MAX_SUBAGENTS_PER_RUN} parallel read-only sub-tasks via \`tasks\`) to specialized engineering subagents. Supports optional per-task \`model\` override and \`toolset\` allowlist. Only one write-capable subagent modifies the workspace at a time. ${getAllSubagentRoles(options.projectRoot).length} specialist roles are available — see "SPECIALIST SUBAGENTS" in your instructions.`,
      schema: z.object({
        role: z.string().min(1).optional().describe("Specialized subagent role (for single-task delegation)."),
        task: z.string().min(1).max(4_000).optional().describe("Clear, focused instructions for the subagent (max 4,000 chars)."),
        model: z.string().optional().describe("Optional model name override for this subagent."),
        toolset: z.array(z.string()).optional().describe("Optional allowlist of tool names the subagent may use."),
        tasks: z.array(z.object({
          role: z.string().min(1),
          task: z.string().min(1).max(4_000),
          model: z.string().optional(),
          toolset: z.array(z.string()).optional(),
        })).max(MAX_SUBAGENTS_PER_RUN).optional().describe(`Run up to ${MAX_SUBAGENTS_PER_RUN} subagent tasks in one call (read-only tasks run in parallel).`),
      }),
    }
  );
}
