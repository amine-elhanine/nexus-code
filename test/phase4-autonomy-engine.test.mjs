// Phase 4: True Long-Horizon Autonomous Execution Engine regression suite.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { AutonomyBudget, defaultAutonomyBudgetOptions } from "../dist-electron/agent/autonomy-budget.js";
import { createTaskGraphTools, formatTaskGraphSummary, loadTaskGraph, saveTaskGraph } from "../dist-electron/agent/task-graph.js";
import { DiagnosticRepairMemory } from "../dist-electron/agent/repair-memory.js";
import { runAgentLoop } from "../dist-electron/agentcore/loop.js";
import { defineTool } from "../dist-electron/agentcore/tools.js";
import { z } from "zod";

test("Phase 4: AutonomyBudget enforces step cap, soft/hard USD cost caps, no-progress breaker, and extend()", () => {
  const defaults = defaultAutonomyBudgetOptions("auto");
  assert.equal(defaults.maxSteps, 180);
  assert.equal(defaults.softCostUsd, 2.0);
  assert.equal(defaults.hardCostUsd, 5.0);

  const budget = new AutonomyBudget({ maxSteps: 5, softCostUsd: 1.0, hardCostUsd: 3.0, maxNoProgressTurns: 3 });
  budget.recordStep({ toolName: "read_file", argsHash: "a", madeProgress: true, costUsd: 0.5 });
  assert.equal(budget.check().status, "ok");

  // Crossing soft cost emits soft_warn once
  budget.updateCost(1.5);
  const soft = budget.check();
  assert.equal(soft.status, "soft_warn");
  assert.equal(budget.check().status, "ok");

  // Crossing hard cost triggers pause
  budget.updateCost(3.2);
  const hard = budget.check();
  assert.equal(hard.status, "pause");
  assert.match(hard.reason, /cost cap reached/i);

  // Extending raises limits and resets no-progress
  budget.extend({ extraSteps: 10, extraCostUsd: 5.0 });
  assert.equal(budget.check().status, "ok");

  // No-progress circuit breaker on identical/unproductive steps (3rd repeat => pause)
  const stuck = new AutonomyBudget({ maxSteps: 50, maxNoProgressTurns: 3 });
  stuck.recordStep({ toolName: "grep", argsHash: "same", madeProgress: true });
  stuck.recordStep({ toolName: "grep", argsHash: "same", madeProgress: true });
  stuck.recordStep({ toolName: "grep", argsHash: "same", madeProgress: true });
  stuck.recordStep({ toolName: "grep", argsHash: "same", madeProgress: true });
  assert.equal(stuck.check().status, "pause");
  assert.match(stuck.check().reason, /No-progress circuit breaker/i);
});

test("Phase 4: TaskGraph persists milestones safely and exposes plan/update tools", async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-p4-graph-"));
  try {
    const tools = createTaskGraphTools(repo, "sess/../../evil");
    const planTool = tools.find((t) => t.name === "plan_goal_milestones");
    const updateTool = tools.find((t) => t.name === "update_milestone_status");
    assert.ok(planTool && updateTool);

    const out1 = await planTool.execute({
      goal: "Refactor auth",
      milestones: [
        { id: "m1", title: "Audit middleware", verifyCriteria: "npm run check" },
        { id: "m2", title: "Add tests", dependsOn: ["m1"] },
      ],
    });
    assert.match(out1, /Saved 2 durable milestone/);

    const out2 = await updateTool.execute({ id: "m1", status: "verified", notes: "all checks green" });
    assert.match(out2, /"m1" -> verified/);

    const loaded = await loadTaskGraph(repo, "sess/../../evil");
    assert.ok(loaded);
    assert.equal(loaded.milestones[0].status, "verified");
    assert.equal(loaded.milestones[1].dependsOn[0], "m1");

    // Ensure sanitized filename stayed inside .nexus/goals
    const goalFiles = await fs.readdir(path.join(repo, ".nexus", "goals"));
    assert.equal(goalFiles.length, 1);

    const summary = formatTaskGraphSummary(loaded);
    assert.match(summary, /\[verified\] m1: Audit middleware/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true }).catch(() => {});
  }
});

test("Phase 4: runAgentLoop executes consecutive read-only tools concurrently while preserving order", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const order = [];

  const readTool = defineTool({
    name: "read_file",
    description: "read",
    schema: z.object({ id: z.string() }),
    execute: async ({ id }) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, id === "1" ? 40 : 10));
      inFlight--;
      order.push(`exec:${id}`);
      return `content-${id}`;
    },
  });

  const writeTool = defineTool({
    name: "write_file",
    description: "write",
    schema: z.object({ id: z.string() }),
    execute: async ({ id }) => {
      order.push(`write:${id}`);
      return `wrote-${id}`;
    },
  });

  let turn = 0;
  const client = {
    providerId: "mock",
    label: "Mock",
    model: "mock-model",
    async *stream() {
      turn++;
      if (turn === 1) {
        yield {
          type: "done",
          text: "",
          stopReason: "tool",
          toolCalls: [
            { id: "c1", name: "read_file", args: { id: "1" } },
            { id: "c2", name: "read_file", args: { id: "2" } },
            { id: "c3", name: "write_file", args: { id: "3" } },
          ],
        };
      } else {
        yield { type: "done", text: "done", toolCalls: [], stopReason: "stop" };
      }
    },
    async complete() {
      return { text: "done", toolCalls: [], stopReason: "stop" };
    },
  };

  let res;
  for await (const _ev of runAgentLoop({
    client,
    messages: [{ role: "user", content: "read two files and write one" }],
    tools: [readTool, writeTool],
    onEvent: (ev) => {
      if (ev.type === "done") res = ev;
    },
  })) {
    // events arrive via onEvent
  }

  assert.equal(res?.answer, "done");
  assert.ok(maxInFlight >= 2, `Expected concurrent read_file execution, maxInFlight=${maxInFlight}`);
  // Execution finishes "2" (10ms) before "1" (40ms), yet write happens AFTER batch AND tool messages stay c1 -> c2 -> c3!
  assert.equal(order[0], "exec:2");
  assert.equal(order[1], "exec:1");
  assert.equal(order[2], "write:3");
  const toolMsgs = res.messages.filter((m) => m.role === "tool");
  assert.deepEqual(toolMsgs.map((m) => m.toolCallId), ["c1", "c2", "c3"]);
  assert.deepEqual(toolMsgs.map((m) => m.content), ["content-1", "content-2", "wrote-3"]);
});

test("Phase 4: DiagnosticRepairMemory normalizes paths/lines and triggers pivot directive on 2x repeat", () => {
  const mem = new DiagnosticRepairMemory();
  const r1 = mem.recordFailure("C:\\repo\\src\\app.ts:12:5 - error TS2322: Type 'string' is not assignable to type 'number'.");
  assert.equal(r1.attempts, 1);
  assert.equal(r1.pivotDirective, null);

  const r2 = mem.recordFailure("/tmp/other/app.ts:98:14 - error TS2322: Type 'string' is not assignable to type 'number'.");
  assert.equal(r2.signature, r1.signature);
  assert.equal(r2.attempts, 2);
  assert.ok(r2.pivotDirective);
  assert.match(r2.pivotDirective, /Do NOT repeat the same patch/i);
});
