// Nexus MCP Server (Phase 7) — exposes Nexus memory, session_search, skills,
// and scheduled jobs as a standard Model Context Protocol server over stdio
// so external agents (Claude Code, Cursor, Zed, Hermes) can query Nexus.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { addMemoryFact, capMemoryItems, MAX_HOME_MEMORY_ITEMS } from "../home-memory-service.js";
import { listAllSkills, readSkillContent } from "../skills-service.js";
import { getHomeMemory, listScheduledJobs, mutateHomeMemory } from "../store.js";
import { createStoreSessionSearch } from "../session-search-store.js";

export type NexusMcpDeps = {
  projectRoot?: string;
  getMemory?: () => Promise<string>;
  rememberMemory?: (category: "profile" | "preference" | "context" | "fact" | "lesson", fact: string) => Promise<void>;
  searchSessions?: (query: string, limit: number) => Promise<string>;
  listSkills?: () => Promise<Array<{ name: string; description: string; path: string; source: string }>>;
  readSkill?: (skillPath: string) => Promise<string>;
  listJobs?: () => Promise<Array<{ id: string; name: string; cron: string; enabled: boolean; nextRunAt?: string }>>;
};

export const NEXUS_MCP_TOOL_DEFS = [
  {
    name: "nexus_session_search",
    description: "Full-text search across past Nexus Home chats and Code sessions.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords to search for." },
        limit: { type: "number", description: "Maximum results (default 5)." },
      },
      required: ["query"],
    },
  },
  {
    name: "nexus_memory_read",
    description: "Read Nexus persistent long-term Home memory.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "nexus_memory_remember",
    description: "Save a durable fact or preference to Nexus long-term memory.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", enum: ["profile", "preference", "context", "fact", "lesson"] },
        fact: { type: "string" },
      },
      required: ["category", "fact"],
    },
  },
  {
    name: "nexus_list_skills",
    description: "List available Nexus skills (global, project, and bundled).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "nexus_read_skill",
    description: "Read a skill's SKILL.md content by exact name.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "nexus_list_scheduled_jobs",
    description: "List configured Nexus scheduled cron tasks and reminders.",
    inputSchema: { type: "object", properties: {} },
  },
];

export async function invokeNexusMcpTool(
  name: string,
  args: Record<string, unknown>,
  deps: NexusMcpDeps = {},
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  const root = deps.projectRoot || process.cwd();
  const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
  const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

  try {
    switch (name) {
      case "nexus_session_search": {
        const query = String(args.query || "").trim();
        if (!query) return fail("query is required");
        const rawLimit = args.limit === undefined || args.limit === null || args.limit === "" ? 5 : Number(args.limit);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 20) : 5;
        const searchFn = deps.searchSessions ?? createStoreSessionSearch(root);
        return ok(await searchFn(query, limit));
      }
      case "nexus_memory_read": {
        const mem = await (deps.getMemory ? deps.getMemory() : getHomeMemory());
        return ok(mem || "(memory is empty)");
      }
      case "nexus_memory_remember": {
        const VALID_CATEGORIES = new Set(["profile", "preference", "context", "fact", "lesson"]);
        const rawCat = String(args.category ?? "fact").trim().toLowerCase();
        if (!VALID_CATEGORIES.has(rawCat)) {
          return fail(`Invalid category "${rawCat}". Expected one of: ${[...VALID_CATEGORIES].join(", ")}.`);
        }
        const category = rawCat as "profile" | "preference" | "context" | "fact" | "lesson";
        const fact = String(args.fact || "").trim();
        if (!fact) return fail("fact is required");
        if (deps.rememberMemory) {
          await deps.rememberMemory(category, fact);
        } else {
          await mutateHomeMemory((current) => capMemoryItems(addMemoryFact(current, category, fact), MAX_HOME_MEMORY_ITEMS));
        }
        return ok(`Saved to Nexus memory (${category}): ${fact}`);
      }
      case "nexus_list_skills": {
        const skills = await (deps.listSkills ? deps.listSkills() : listAllSkills(root));
        if (!skills.length) return ok("No skills found.");
        return ok(skills.map((s) => `- ${s.name} (${s.source}): ${s.description}`).join("\n"));
      }
      case "nexus_read_skill": {
        const targetName = String(args.name || "").trim().toLowerCase();
        const skills = await (deps.listSkills ? deps.listSkills() : listAllSkills(root));
        const hit = skills.find((s) => s.name.toLowerCase() === targetName);
        if (!hit) return fail(`Skill "${args.name}" not found.`);
        const content = await (deps.readSkill ? deps.readSkill(hit.path) : readSkillContent(hit.path, root));
        return ok(content);
      }
      case "nexus_list_scheduled_jobs": {
        const jobs = await (deps.listJobs ? deps.listJobs() : listScheduledJobs());
        if (!jobs.length) return ok("No scheduled jobs configured.");
        return ok(
          jobs
            .map((j) => `- [${j.id}] ${j.name} (${j.enabled ? "enabled" : "paused"}, ${j.cron})${j.nextRunAt ? ` next=${j.nextRunAt}` : ""}`)
            .join("\n"),
        );
      }
      default:
        return fail(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

export function createNexusMcpServer(deps: NexusMcpDeps = {}): Server {
  const server = new Server(
    { name: "nexus", version: "0.5.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: NEXUS_MCP_TOOL_DEFS,
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    return invokeNexusMcpTool(
      req.params.name,
      (req.params.arguments || {}) as Record<string, unknown>,
      deps,
    );
  });
  return server;
}

export async function runNexusMcpStdioServer(deps: NexusMcpDeps = {}): Promise<void> {
  const server = createNexusMcpServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
