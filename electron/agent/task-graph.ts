// Durable milestone task graph for long-horizon autonomous runs.
// Persisted under <projectRoot>/.nexus/goals/<sessionId>.json so progress
// survives restarts, crashes, and 75% context renewals.

import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../atomic-write.js";
import { tool } from "../agentcore/tools.js";

export type MilestoneStatus = "pending" | "in_progress" | "blocked" | "verified" | "done";

export type TaskMilestone = {
  id: string;
  title: string;
  status: MilestoneStatus;
  dependsOn?: string[];
  files?: string[];
  verifyCriteria?: string;
  notes?: string;
};

export type TaskGraph = {
  sessionId: string;
  goal: string;
  createdAt: string;
  updatedAt: string;
  milestones: TaskMilestone[];
};

function safeGoalFile(projectRoot: string, sessionId: string): string {
  const safeId = String(sessionId || "default")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/\.\.+/g, "_")
    .slice(0, 120) || "default";
  return path.join(path.resolve(projectRoot), ".nexus", "goals", `${safeId}.json`);
}

export async function loadTaskGraph(projectRoot: string, sessionId: string): Promise<TaskGraph | null> {
  try {
    const raw = await fs.readFile(safeGoalFile(projectRoot, sessionId), "utf8");
    const parsed = JSON.parse(raw) as TaskGraph;
    if (!parsed || !Array.isArray(parsed.milestones)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function saveTaskGraph(projectRoot: string, graph: TaskGraph): Promise<TaskGraph> {
  const target = safeGoalFile(projectRoot, graph.sessionId);
  const next: TaskGraph = {
    ...graph,
    updatedAt: new Date().toISOString(),
  };
  await fs.mkdir(path.dirname(target), { recursive: true });
  await writeFileAtomic(target, JSON.stringify(next, null, 2));
  return next;
}

export function formatTaskGraphSummary(graph: TaskGraph | null | undefined): string {
  if (!graph || !graph.milestones.length) return "";
  const lines = [`Goal: ${graph.goal}`];
  for (const m of graph.milestones) {
    const deps = m.dependsOn?.length ? ` (after: ${m.dependsOn.join(", ")})` : "";
    const criteria = m.verifyCriteria ? ` | verify: ${m.verifyCriteria}` : "";
    const note = m.notes ? ` — ${m.notes}` : "";
    lines.push(`- [${m.status}] ${m.id}: ${m.title}${deps}${criteria}${note}`);
  }
  return lines.join("\n");
}

export function createTaskGraphTools(projectRoot: string, sessionId: string) {
  const planMilestonesTool = tool(
    async ({
      goal,
      milestones,
    }: {
      goal: string;
      milestones: Array<{
        id: string;
        title: string;
        status?: MilestoneStatus;
        dependsOn?: string[];
        files?: string[];
        verifyCriteria?: string;
      }>;
    }) => {
      const now = new Date().toISOString();
      const existing = await loadTaskGraph(projectRoot, sessionId);
      const graph: TaskGraph = {
        sessionId,
        goal: goal.trim().slice(0, 500),
        createdAt: existing?.createdAt || now,
        updatedAt: now,
        milestones: milestones.slice(0, 30).map((m) => ({
          id: m.id.trim().slice(0, 60),
          title: m.title.trim().slice(0, 240),
          status: m.status || "pending",
          ...(m.dependsOn?.length ? { dependsOn: m.dependsOn } : {}),
          ...(m.files?.length ? { files: m.files } : {}),
          ...(m.verifyCriteria ? { verifyCriteria: m.verifyCriteria.slice(0, 240) } : {}),
        })),
      };
      await saveTaskGraph(projectRoot, graph);
      return `Saved ${graph.milestones.length} durable milestone(s) for goal "${graph.goal}".\n${formatTaskGraphSummary(graph)}`;
    },
    {
      name: "plan_goal_milestones",
      description:
        "Persist a durable multi-milestone task graph to .nexus/goals/ for long-horizon tasks so progress and dependencies survive restarts and context renewals.",
      schema: z.object({
        goal: z.string().min(1),
        milestones: z.array(
          z.object({
            id: z.string().min(1),
            title: z.string().min(1),
            status: z.enum(["pending", "in_progress", "blocked", "verified", "done"]).optional(),
            dependsOn: z.array(z.string()).optional(),
            files: z.array(z.string()).optional(),
            verifyCriteria: z.string().optional(),
          }),
        ).min(1),
      }),
    },
  );

  const updateMilestoneTool = tool(
    async ({
      id,
      status,
      notes,
    }: {
      id: string;
      status: MilestoneStatus;
      notes?: string;
    }) => {
      const graph = await loadTaskGraph(projectRoot, sessionId);
      if (!graph) return "No task graph exists yet for this session. Call plan_goal_milestones first.";
      const target = graph.milestones.find((m) => m.id === id);
      if (!target) return `Milestone "${id}" not found.`;
      target.status = status;
      if (notes !== undefined) target.notes = notes.slice(0, 300);
      await saveTaskGraph(projectRoot, graph);
      return `Updated milestone "${id}" -> ${status}.\n${formatTaskGraphSummary(graph)}`;
    },
    {
      name: "update_milestone_status",
      description: "Update the status and optional note of a milestone in the durable goal task graph.",
      schema: z.object({
        id: z.string().min(1),
        status: z.enum(["pending", "in_progress", "blocked", "verified", "done"]),
        notes: z.string().optional(),
      }),
    },
  );

  return [planMilestonesTool, updateMilestoneTool];
}
