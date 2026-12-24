// Tool RPC (Phase 5 — Hermes parity): invoke a builtin Nexus tool directly
// from the CLI/scripts/CI without an LLM turn:
//
//   nexus-agent tool read_file --project . --args '{"file_path":"/package.json"}' --json
//   nexus-agent --list-tools --project . --json
//
// The registry reuses the exact same tool implementations the agent loop binds
// (filesystem tools over the run-scoped workspace backend, `execute`, the
// shared memory tools, and `session_search`), so scripts exercise real
// behavior — permission policy and approval rules still apply to execute.

import path from "node:path";
import { getAgentBackend } from "./agentcore/backend.js";
import { createFilesystemTools } from "./agentcore/builtin-file-tools.js";
import type { AgentTool } from "./agentcore/tools.js";
import { endCommandRun } from "./command-service.js";
import {
  addMemoryFact,
  capMemoryItems,
  createHomeMemoryTool,
  MAX_HOME_MEMORY_ITEMS,
  removeMemoryFactWithCount,
  replaceMemoryFactWithCount,
} from "./home-memory-service.js";
import { createSessionSearchTool } from "./session-search.js";
import { createStoreSessionSearch } from "./session-search-store.js";
import { getHomeMemory, getProject, listProjects, mutateHomeMemory, updateProjectFacts } from "./store.js";

const MAX_PROJECT_MEMORY_ITEMS = 50;

export interface ToolRpcDescriptor {
  name: string;
  description: string;
}

export interface ToolRpcResult {
  ok: boolean;
  tool: string;
  result?: string;
  error?: string;
}

export async function createToolRpcRegistry(options: {
  projectRoot: string;
  runId?: string;
  fullAccess?: boolean;
}): Promise<{ tools: AgentTool[]; dispose: () => void }> {
  const root = path.resolve(options.projectRoot);
  const runId = options.runId || `tool-rpc-${Date.now().toString(36)}`;
  const projectRecord = {
    id: `tool-rpc-${runId}`,
    name: path.basename(root),
    root,
    createdAt: "",
    updatedAt: "",
    memory: "",
    sessions: [],
  };
  const { backend } = await getAgentBackend(projectRecord, {
    runId,
    readOnly: false,
    fullAccess: options.fullAccess === true,
  });
  const tools: AgentTool[] = [...createFilesystemTools(backend, { includeExecute: true })];

  tools.push(
    createHomeMemoryTool({
      name: "manage_memory",
      maxItems: MAX_HOME_MEMORY_ITEMS,
      onRead: async () => await getHomeMemory().catch(() => ""),
      onRemember: async (category, fact) => {
        await mutateHomeMemory((current) => capMemoryItems(addMemoryFact(current, category, fact), MAX_HOME_MEMORY_ITEMS));
      },
      onForget: async (query) => {
        let removed = 0;
        await mutateHomeMemory((current) => {
          const res = removeMemoryFactWithCount(current, query);
          removed = res.removed;
          return res.memory;
        });
        return removed;
      },
      onReplace: async (query, replacement, category) => {
        let replaced = 0;
        await mutateHomeMemory((current) => {
          const res = replaceMemoryFactWithCount(current, query, replacement, category);
          replaced = res.replaced;
          return res.replaced ? capMemoryItems(res.memory, MAX_HOME_MEMORY_ITEMS) : res.memory;
        });
        return replaced;
      },
    })
  );

  const storedProjects = await listProjects().catch(() => []);
  const project = storedProjects.find((entry) => path.resolve(entry.root) === root) || null;
  if (project) {
    tools.push(
      createHomeMemoryTool({
        name: "project_memory",
        description:
          "Manage durable project memory for THIS repository (build/test commands, conventions, gotchas, decisions). action='remember' saves a fact; action='replace' updates existing wording; action='forget' removes exact wording; action='search'/'list' reads memory.",
        maxItems: MAX_PROJECT_MEMORY_ITEMS,
        onRead: async () => (await getProject(project.id).catch(() => null))?.facts || "",
        onRemember: async (category, fact) => {
          await updateProjectFacts(project.id, (current) =>
            capMemoryItems(addMemoryFact(current, category, fact), MAX_PROJECT_MEMORY_ITEMS)
          );
        },
        onForget: async (query) => {
          let removed = 0;
          await updateProjectFacts(project.id, (current) => {
            const res = removeMemoryFactWithCount(current, query);
            removed = res.removed;
            return res.memory;
          });
          return removed;
        },
        onReplace: async (query, replacement, category) => {
          let replaced = 0;
          await updateProjectFacts(project.id, (current) => {
            const res = replaceMemoryFactWithCount(current, query, replacement, category);
            replaced = res.replaced;
            return res.replaced ? capMemoryItems(res.memory, MAX_PROJECT_MEMORY_ITEMS) : res.memory;
          });
          return replaced;
        },
      })
    );
  }

  tools.push(
    createSessionSearchTool({
      search: createStoreSessionSearch(root),
    })
  );

  return {
    tools,
    dispose: () => {
      try {
        endCommandRun(runId);
      } catch { /* best-effort cleanup */ }
    },
  };
}

export async function listToolRpcTools(
  projectRoot: string,
  options: { fullAccess?: boolean } = {}
): Promise<ToolRpcDescriptor[]> {
  const registry = await createToolRpcRegistry({ projectRoot, runId: "tool-rpc-list", fullAccess: options.fullAccess });
  try {
    return registry.tools.map((t) => ({ name: t.name, description: t.description }));
  } finally {
    registry.dispose();
  }
}

/**
 * Executes one tool by name with JSON arguments. Always resolves to a
 * structured result (never throws) so the CLI can print stable JSON.
 */
export async function invokeToolRpc(options: {
  projectRoot: string;
  tool: string;
  args?: Record<string, unknown>;
  runId?: string;
  fullAccess?: boolean;
}): Promise<ToolRpcResult> {
  const name = String(options.tool || "").trim();
  if (!name || !/^[a-z0-9_]+$/i.test(name)) {
    return { ok: false, tool: name, error: "A valid tool name is required." };
  }
  let registry: Awaited<ReturnType<typeof createToolRpcRegistry>> | null = null;
  try {
    registry = await createToolRpcRegistry({
      projectRoot: options.projectRoot,
      runId: options.runId,
      fullAccess: options.fullAccess,
    });
    const tool = registry.tools.find((candidate) => candidate.name === name);
    if (!tool) {
      return {
        ok: false,
        tool: name,
        error: `Unknown tool "${name}". Available: ${registry.tools.map((candidate) => candidate.name).join(", ")}`,
      };
    }
    const args = options.args && typeof options.args === "object" && !Array.isArray(options.args) ? options.args : {};
    const result = await tool.execute(args, { runId: options.runId });
    const text = typeof result === "string" ? result : JSON.stringify(result);
    if (text.startsWith("[Invalid tool arguments]")) {
      return { ok: false, tool: name, error: text, result: text };
    }
    return { ok: true, tool: name, result: text };
  } catch (error) {
    return { ok: false, tool: name, error: error instanceof Error ? error.message : String(error) };
  } finally {
    try {
      registry?.dispose();
    } catch { /* best-effort cleanup */ }
  }
}
