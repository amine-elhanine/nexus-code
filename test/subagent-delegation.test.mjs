import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mkdirScratch } from "./helpers/scratch.mjs";

const {
  createSubagentDelegationTool,
  executeSubagentTask,
} = await import("../dist-electron/subagent-service.js");

const provider = { id: "p1", label: "Test", provider: "openai", apiKey: "sk-test", models: ["gpt-test"] };

test("delegate_task executes subagent loop end-to-end with tool calls and answer without false retries", async () => {
  const root = await mkdirScratch("nexus-subagent-e2e-");
  try {
    const events = [];
    let streamCalls = 0;
    let searchExecuted = 0;
    const seenEfforts = [];

    const mockWebSearch = {
      name: "web_search",
      description: "Search the web",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      execute: async ({ query }) => {
        searchExecuted++;
        return `Search results for: ${query}`;
      },
    };

    const clientOverride = {
      providerId: "test",
      label: "Test",
      model: "gpt-test",
      async *stream(req) {
        streamCalls++;
        seenEfforts.push(req.reasoningEffort);
        if (streamCalls === 1) {
          yield {
            type: "done",
            text: "",
            toolCalls: [{ id: "call_1", name: "web_search", args: { query: "Morocco AI briefing" } }],
            stopReason: "tool",
            usage: { inputTokens: 50, outputTokens: 20 },
          };
          return;
        }
        yield { type: "thinking", delta: "Synthesizing findings..." };
        yield { type: "text", delta: "Final synthesized report from subagent." };
        yield {
          type: "done",
          text: "Final synthesized report from subagent.",
          toolCalls: [],
          stopReason: "stop",
          usage: { inputTokens: 120, outputTokens: 45 },
        };
      },
      async complete() {
        throw new Error("complete() should not be called directly");
      },
    };

    const delegateTool = createSubagentDelegationTool({
      projectRoot: root,
      provider,
      modelName: "gpt-test",
      projectRecord: { id: "test", name: "test", root },
      mode: "home",
      reasoningEffort: "medium",
      extraTools: [mockWebSearch],
      clientOverride,
      onEvent: (ev) => events.push({ type: ev.type, subagent: structuredClone(ev.subagent) }),
    });

    const output = await delegateTool.execute({
      role: "researcher",
      task: "Gather latest Morocco AI news.",
    });

    assert.equal(streamCalls, 2);
    assert.equal(searchExecuted, 1);
    assert.deepEqual(seenEfforts, ["medium", "medium"]);
    assert.match(output, /^\[Subagent: Researcher\]/);
    assert.match(output, /Final synthesized report from subagent\./);

    assert.ok(events.some((e) => e.type === "subagent_start" && e.subagent.status === "running"));
    assert.ok(events.some((e) => e.type === "subagent_step" && e.subagent.steps.some((s) => s.toolName.startsWith("web_search"))));
    const finish = events.find((e) => e.type === "subagent_finish");
    assert.equal(finish?.subagent.status, "completed");

    // Verify no false Connection problem / empty response retry steps occurred
    const retrySteps = events.flatMap((e) => e.subagent.steps || []).filter((s) => /Connection problem|Rate limited/i.test(s.toolName));
    assert.equal(retrySteps.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("home mode binds web_search/fetch_url extraTools, deduplicates names, and excludes code-repo-only tools", async () => {
  const root = await mkdirScratch("nexus-subagent-tools-");
  try {
    let homeToolNames = [];
    let homeSystemPrompt = "";
    let codeToolNames = [];

    const mockWebSearch = {
      name: "web_search",
      description: "Search web",
      parameters: { type: "object", properties: { query: { type: "string" } } },
      execute: async () => "ok",
    };
    const mockFetchUrl = {
      name: "fetch_url",
      description: "Fetch URL",
      parameters: { type: "object", properties: { url: { type: "string" } } },
      execute: async () => "ok",
    };
    const duplicateReadFile = {
      name: "read_file",
      description: "Duplicate read_file should be deduped",
      parameters: { type: "object", properties: {} },
      execute: async () => "dup",
    };

    const makeCaptureClient = (onRequest) => ({
      providerId: "test",
      label: "Test",
      model: "gpt-test",
      async *stream(req) {
        onRequest(req);
        yield {
          type: "done",
          text: "Done.",
          toolCalls: [],
          stopReason: "stop",
        };
      },
      async complete() {
        return { text: "Done.", toolCalls: [], stopReason: "stop" };
      },
    });

    await executeSubagentTask({
      role: "researcher",
      task: "Check available Home tools",
      projectRoot: root,
      provider,
      modelName: "gpt-test",
      projectRecord: { id: "test", name: "test", root },
      mode: "home",
      extraTools: [mockWebSearch, mockFetchUrl, duplicateReadFile],
      clientOverride: makeCaptureClient((req) => {
        homeToolNames = (req.tools || []).map((t) => t.name);
        homeSystemPrompt = req.system || "";
      }),
    });

    assert.ok(homeToolNames.includes("web_search"));
    assert.ok(homeToolNames.includes("fetch_url"));
    assert.ok(homeToolNames.includes("grep_search"));
    assert.ok(homeToolNames.includes("read_file"));
    assert.equal(new Set(homeToolNames).size, homeToolNames.length, "tool names must be deduplicated");
    assert.ok(!homeToolNames.includes("git_status_diff"), "git_status_diff should be excluded in home mode");
    assert.ok(!homeToolNames.includes("get_symbol_outline"), "get_symbol_outline should be excluded in home mode");
    assert.ok(!homeToolNames.includes("find_symbol_references"), "find_symbol_references should be excluded in home mode");
    assert.ok(!homeToolNames.includes("get_diagnostics"), "get_diagnostics should be excluded in home mode");
    assert.ok(!homeToolNames.includes("lsp_rename"), "lsp_rename should be excluded in home mode");
    assert.match(homeSystemPrompt, /web_search \(WebSearch\)/);
    assert.match(homeSystemPrompt, /fetch_url \(WebFetch\)/);

    await executeSubagentTask({
      role: "researcher",
      task: "Check available Code tools",
      projectRoot: root,
      provider,
      modelName: "gpt-test",
      projectRecord: { id: "test", name: "test", root },
      mode: "code",
      clientOverride: makeCaptureClient((req) => {
        codeToolNames = (req.tools || []).map((t) => t.name);
      }),
    });

    assert.ok(codeToolNames.includes("git_status_diff"), "git_status_diff should be available in code mode");
    assert.ok(codeToolNames.includes("get_symbol_outline"), "get_symbol_outline should be available in code mode");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("genuine transient error triggers Connection problem retry once and recovers on attempt 2", async () => {
  const root = await mkdirScratch("nexus-subagent-retry-");
  try {
    const events = [];
    let attempts = 0;

    const clientOverride = {
      providerId: "test",
      label: "Test",
      model: "gpt-test",
      async *stream() {
        attempts++;
        if (attempts === 1) {
          throw new Error("ECONNRESET socket hang up");
        }
        yield {
          type: "done",
          text: "Recovered after transient failure.",
          toolCalls: [],
          stopReason: "stop",
        };
      },
      async complete() {
        throw new Error("unused");
      },
    };

    const output = await executeSubagentTask({
      role: "researcher",
      task: "Run task with transient attempt 1 failure",
      projectRoot: root,
      provider,
      modelName: "gpt-test",
      projectRecord: { id: "test", name: "test", root },
      retryBaseDelayMs: 5,
      clientOverride,
      onEvent: (ev) => events.push({ type: ev.type, subagent: structuredClone(ev.subagent) }),
    });

    assert.equal(attempts, 2);
    assert.match(output, /Recovered after transient failure\./);
    assert.ok(events.some((e) => e.type === "subagent_step" && e.subagent.steps.some((s) => /Connection problem .*retry 2\/4/i.test(s.toolName))));
    const finish = events.find((e) => e.type === "subagent_finish");
    assert.equal(finish?.subagent.status, "completed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("aborted AbortSignal cancels retry backoff promptly without waiting full backoff delay", async () => {
  const root = await mkdirScratch("nexus-subagent-abort-");
  try {
    const controller = new AbortController();
    const events = [];
    let attempts = 0;

    const clientOverride = {
      providerId: "test",
      label: "Test",
      model: "gpt-test",
      async *stream() {
        attempts++;
        throw new Error("ECONNRESET connection dropped");
      },
      async complete() {
        throw new Error("unused");
      },
    };

    const startedAt = Date.now();
    const output = await executeSubagentTask({
      role: "researcher",
      task: "Abort during retry backoff",
      projectRoot: root,
      provider,
      modelName: "gpt-test",
      projectRecord: { id: "test", name: "test", root },
      retryBaseDelayMs: 10_000,
      signal: controller.signal,
      clientOverride,
      onEvent: (ev) => {
        events.push({ type: ev.type, subagent: structuredClone(ev.subagent) });
        if (ev.type === "subagent_step" && ev.subagent.steps.some((s) => /Connection problem/i.test(s.toolName))) {
          setTimeout(() => controller.abort(new Error("Cancelled by test")), 20);
        }
      },
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(attempts, 1);
    assert.ok(elapsedMs < 2_000, `Expected prompt abort during 10s backoff, took ${elapsedMs}ms`);
    assert.match(output, /^\[Subagent: Researcher Failed\]/);
    const finish = events.find((e) => e.type === "subagent_finish");
    assert.equal(finish?.subagent.status, "failed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
