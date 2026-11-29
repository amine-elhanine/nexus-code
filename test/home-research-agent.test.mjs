// Tests for the Home research-subagent tool (electron/home-research-agent.ts)
// — the context firewall for broad research phases (G2 parity mechanism).
// Exercises tool identity/validation plus bounded steps, wall-clock timeout,
// live subagent_step progress streaming, graceful digest synthesis, and
// SSE idle timeout handling.
import test from "node:test";
import assert from "node:assert/strict";

const {
  createHomeResearchTool,
  HOME_RESEARCH_DIGEST_CAP,
  HOME_RESEARCH_MAX_STEPS,
  HOME_RESEARCH_TIMEOUT_MS,
} = await import("../dist-electron/home-research-agent.js");
const { sseFrom } = await import("../dist-electron/agentcore/llm/sse.js");

const provider = { id: "p1", label: "Test", provider: "openai", apiKey: "sk-test", models: ["gpt-test"] };

test("research tool: identity + schema + finite defaults", () => {
  const research = createHomeResearchTool({
    projectRoot: ".",
    provider,
    modelName: "gpt-test",
    researchTools: [],
  });
  assert.equal(research.name, "research");
  assert.match(research.description, /fresh-context research subagent/);
  assert.match(research.description, new RegExp(String(HOME_RESEARCH_DIGEST_CAP)));
  assert.ok(Number.isFinite(HOME_RESEARCH_MAX_STEPS) && HOME_RESEARCH_MAX_STEPS > 0);
  assert.ok(Number.isFinite(HOME_RESEARCH_TIMEOUT_MS) && HOME_RESEARCH_TIMEOUT_MS > 0);
});

test("research tool: empty question refused without touching a provider", async () => {
  const research = createHomeResearchTool({ projectRoot: ".", provider, modelName: "gpt-test", researchTools: [] });
  const result = await research.execute({ question: "   " });
  assert.match(String(result), /the question is required/);
});

test("research tool: oversized question rejected by schema before any provider call", async () => {
  const research = createHomeResearchTool({ projectRoot: ".", provider, modelName: "gpt-test", researchTools: [] });
  const result = await research.execute({ question: "x".repeat(2_001) });
  assert.match(String(result), /Invalid tool arguments|too long|schema/i);
});

test("research tool: enforces maxSteps, emits live subagent_step events, and synthesizes digest", async () => {
  const events = [];
  let streamCalls = 0;
  let synthCalled = false;

  const mockSearchTool = {
    name: "web_search",
    description: "search web",
    parameters: { type: "object", properties: { query: { type: "string" } } },
    execute: async ({ query }) => `Found source about ${query} at https://example.com/${streamCalls}`,
  };

  const clientOverride = {
    providerId: "test",
    label: "Test",
    model: "gpt-test",
    async *stream() {
      streamCalls++;
      yield {
        type: "done",
        text: "",
        toolCalls: [{ id: `c_${streamCalls}`, name: "web_search", args: { query: `ai news step ${streamCalls}` } }],
        stopReason: "tool",
      };
    },
    async complete() {
      synthCalled = true;
      return {
        text: "- Synthesized AI news from 2 gathered searches (https://example.com/1)",
        toolCalls: [],
        stopReason: "stop",
      };
    },
  };

  const research = createHomeResearchTool({
    projectRoot: ".",
    provider,
    modelName: "gpt-test",
    researchTools: [mockSearchTool],
    maxSteps: 2,
    timeoutMs: 10_000,
    clientOverride,
    onEvent: (ev) => events.push(ev),
  });

  const out = await research.execute({ question: "What are the latest AI news?" });
  assert.equal(streamCalls, 2);
  assert.equal(synthCalled, true);
  assert.match(String(out), /Synthesized AI news/);
  assert.ok(events.some((e) => e.type === "subagent_start"));
  assert.ok(events.some((e) => e.type === "subagent_step" && e.subagent.steps.length >= 1));
  assert.ok(events.some((e) => e.type === "subagent_finish" && e.subagent.status === "completed"));
});

test("research tool: wall-clock timeoutMs aborts a stalled stream cleanly", async () => {
  const clientOverride = {
    providerId: "test",
    label: "Test",
    model: "gpt-test",
    async *stream({ signal }) {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason || new Error("Aborted"));
        signal?.addEventListener("abort", () => reject(signal.reason || new Error("Aborted")), { once: true });
      });
    },
    async complete() {
      return { text: "", toolCalls: [], stopReason: "stop" };
    },
  };

  const events = [];
  const research = createHomeResearchTool({
    projectRoot: ".",
    provider,
    modelName: "gpt-test",
    researchTools: [],
    timeoutMs: 80,
    clientOverride,
    onEvent: (ev) => events.push(ev),
  });

  const out = await research.execute({ question: "Wait forever on a dead connection" });
  assert.match(String(out), /Research failed:.*timed out/i);
  assert.ok(events.some((e) => e.type === "subagent_finish" && e.subagent.status === "failed"));
});

test("sseFrom: throws clear idle timeout when response stream stalls mid-read", async () => {
  const stalledStream = new ReadableStream({
    start() {
      // Intentionally emit nothing until cancelled.
    },
  });
  const fakeResponse = new Response(stalledStream, { status: 200 });
  const sse = sseFrom(fakeResponse, 60);
  await assert.rejects(
    async () => {
      for await (const _ev of sse.events()) {
        // never receives data
      }
    },
    /Provider stream idle timeout/
  );
});
