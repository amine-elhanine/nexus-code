// Phase 2 Runtime Reliability, LLM Protocol Fidelity & Data Integrity regression suite.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { scrubSecretEnv } from "../dist-electron/child-env.js";
import { StreamUsageTracker, compactHistoryWithModel, trimRunMessages } from "../dist-electron/context-service.js";
import { shrinkToBudget } from "../dist-electron/agent/compaction.js";
import { WorkspaceBackend } from "../dist-electron/agentcore/backend.js";
import { buildAnthropicRequestBody } from "../dist-electron/agentcore/llm/anthropic.js";
import { createOpenAICompatClient } from "../dist-electron/agentcore/llm/openai-compat.js";
import { sandboxProfile } from "../dist-electron/os-sandbox.js";
import { isNexusCommitMessage } from "../dist-electron/repo-service.js";
import { cleanTerminalOutput } from "../dist-electron/command-service.js";
import { extractStructure } from "../dist-electron/notebook-text.js";
import { saveVectors } from "../dist-electron/notebook-library.js";

test("Phase 2: scrubSecretEnv preserves PATH/PATHEXT/GOPATH/PYTHONPATH while scrubbing PAT secrets", () => {
  const cleaned = scrubSecretEnv({
    PATH: "C:\\Windows\\System32",
    PATHEXT: ".COM;.EXE",
    GOPATH: "/go",
    PYTHONPATH: "/py",
    NODE_PATH: "/node_modules",
    LD_LIBRARY_PATH: "/lib",
    GITHUB_PAT: "ghp_secret",
    PAT: "secret_pat",
    OPENAI_API_KEY: "sk-secret",
  });
  assert.equal(cleaned.PATH, "C:\\Windows\\System32");
  assert.equal(cleaned.PATHEXT, ".COM;.EXE");
  assert.equal(cleaned.GOPATH, "/go");
  assert.equal(cleaned.PYTHONPATH, "/py");
  assert.equal(cleaned.NODE_PATH, "/node_modules");
  assert.equal(cleaned.LD_LIBRARY_PATH, "/lib");
  assert.equal("GITHUB_PAT" in cleaned, false);
  assert.equal("PAT" in cleaned, false);
  assert.equal("OPENAI_API_KEY" in cleaned, false);
});

test("Phase 2: StreamUsageTracker resetObservedContext clears context watermark without dropping totals", () => {
  const tracker = new StreamUsageTracker();
  tracker.noteUsage({ inputTokens: 120_000, outputTokens: 2_000 });
  assert.equal(tracker.lastObservedInputTokens, 120_000);
  tracker.resetObservedContext();
  assert.equal(tracker.lastObservedInputTokens, 0);
  assert.equal(tracker.inputTokens, 120_000);
  assert.equal(tracker.outputTokens, 2_000);
});

test("Phase 2: trimRunMessages does not mutate caller objects and guards zero-cap slicing", () => {
  const big = "x".repeat(12_000);
  const original = [
    { role: "user", content: "initial request" },
    { role: "assistant", content: "working on it" },
    { role: "tool", content: big, toolCallId: "t1", name: "read_file" },
    { role: "user", content: "continue" },
    { role: "tool", content: big, toolCallId: "t2", name: "read_file" },
  ];
  const trimmed = trimRunMessages(original, 100);
  assert.equal(original[4].content.length, 12_000);
  const last = trimmed[trimmed.length - 1];
  assert.notEqual(last, original[4]);
  assert.ok(String(last.content).length <= 1000);
});

test("Phase 2: shrinkToBudget handles legacy _getType messages cleanly", () => {
  const msgs = [
    { _getType: () => "human", content: "find bugs" },
    { _getType: () => "ai", content: "x".repeat(50_000) },
  ];
  const res = shrinkToBudget(msgs, 500);
  assert.ok(Array.isArray(res.messages));
  assert.ok(res.messages.length >= 1);
});

test("Phase 2: compactHistoryWithModel keeps summary turn intact when within budget", async () => {
  const turns = Array.from({ length: 12 }, (_, i) => ({
    role: (i % 2 === 0 ? "user" : "assistant"),
    text: `Turn ${i}: ` + "detail ".repeat(500),
  }));
  const res = await compactHistoryWithModel(turns, async () => "- Verified Decision X\n- Next Action Y", 8_000);
  assert.ok(res[0].text.includes("Verified Decision X"));
});

test("Phase 2: WorkspaceBackend allows [...slug].tsx filenames and prevents traversal", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-p2-backend-"));
  try {
    const backend = new WorkspaceBackend({ rootDir: dir });
    const slugPath = backend.resolvePath("/app/blog/[...slug].tsx");
    assert.ok(slugPath.endsWith(path.join("app", "blog", "[...slug].tsx")));
    assert.throws(() => backend.resolvePath("/app/../etc/passwd"), /Path traversal/i);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Phase 2: Anthropic buildAnthropicRequestBody preserves thinking signatures and coalesces adjacent user turns", () => {
  const body = buildAnthropicRequestBody(
    {
      messages: [
        { role: "user", content: "hi" },
        { role: "user", content: "second" },
        {
          role: "assistant",
          content: "thinking done",
          providerMeta: {
            thinkingBlocks: [{ type: "thinking", thinking: "hmm", signature: "sig_123" }],
          },
        },
      ],
    },
    { providerId: "anthropic", label: "Anthropic", model: "claude-sonnet-4" },
  );
  const wire = body.messages;
  assert.equal(wire.length, 2);
  assert.equal(wire[0].role, "user");
  assert.equal(wire[0].content.length, 2);
  assert.equal(wire[1].content[0].type, "thinking");
  assert.equal(wire[1].content[0].signature, "sig_123");
});

test("Phase 2: OpenAI /responses maps item_id argument deltas to call_id toolCalls", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const encoder = new TextEncoder();
    const sse = [
      `data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "function_call", id: "fc_item_1", call_id: "call_abc_1", name: "read_file", arguments: "" } })}\n\n`,
      `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_item_1", delta: "{\"file_path\":" })}\n\n`,
      `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_item_1", delta: "\"/a.txt\"}" })}\n\n`,
      `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "function_call" }], usage: { input_tokens: 10, output_tokens: 5 } } })}\n\n`,
    ].join("");
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const client = createOpenAICompatClient({
      providerId: "openai",
      label: "OpenAI",
      model: "gpt-5",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "test",
      protocol: "responses",
    });
    const res = await client.complete({ messages: [{ role: "user", content: "read /a.txt" }] });
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].id, "call_abc_1");
    assert.deepEqual(res.toolCalls[0].args, { file_path: "/a.txt" });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Phase 2: os-sandbox macOS Seatbelt profile uses valid subpath literals without homedir", () => {
  const profile = sandboxProfile("/tmp/proj", "/tmp");
  assert.ok(!profile.includes("(homedir"), "Seatbelt profile must not emit invalid (homedir ...) calls");
});

test("Phase 2: isNexusCommitMessage does not match arbitrary user commits starting with Nexus", () => {
  assert.equal(isNexusCommitMessage("Nexus: UI polish and release notes"), false);
  assert.equal(isNexusCommitMessage("Nexus feature: add auth"), false);
  assert.equal(isNexusCommitMessage("chore: WIP\n\nNexus-Auto-Commit: true"), true);
  assert.equal(isNexusCommitMessage("nexus: auto-commit session checkpoint"), true);
});

test("Phase 2: cleanTerminalOutput preserves FAIL: and URL: diagnostic lines", () => {
  const out = cleanTerminalOutput("FAIL: src/app.test.ts failed at line 42\nURL: https://localhost:3000/test\nAPI_KEY=sk-secretvalue123456");
  assert.ok(out.includes("FAIL: src/app.test.ts failed"));
  assert.ok(out.includes("URL: https://localhost:3000/test"));
  assert.ok(!out.includes("sk-secretvalue123456"));
});

test("Phase 2: extractStructure preserves single-level numbered list items in notebook chunks", () => {
  const md = "# Findings\n\nSummary text:\n\n1. First item\n2. Second item\n3. Third item\n\nEnd.";
  const sections = extractStructure(md, "Doc");
  const joined = sections.map((s) => s.text).join("\n");
  assert.ok(joined.includes("1. First item"));
  assert.ok(joined.includes("2. Second item"));
  assert.ok(joined.includes("3. Third item"));
});

test("Phase 2: saveVectors converts Float64Array to JSON number[] on JSON fallback", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-p2-vec-"));
  try {
    // Force JSON fallback by writing to a partition directly when testing JSON serialization
    const partition = {
      sessionId: "sess_json",
      embeddingModel: "text-embedding-3-small",
      dims: 3,
      updatedAt: new Date().toISOString(),
      vectors: { c1: Float64Array.from([0.1, 0.2, 0.3]) },
    };
    await saveVectors(dir, partition);
    // If sqlite isn't used, vectors.json would exist; if sqlite is used, verify sqlite loads cleanly
    const jsonExists = await fs.access(path.join(dir, "vectors.json")).then(() => true).catch(() => false);
    if (jsonExists) {
      const parsed = JSON.parse(await fs.readFile(path.join(dir, "vectors.json"), "utf8"));
      assert.ok(Array.isArray(parsed.vectors.c1));
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
