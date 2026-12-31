// Phase 8 verification: low-severity polish & cleanup across LLM/SSE, IPC/security,
// packaging, backend helpers, event pipeline disposal, frontend components & CLI.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { sseFrom } from "../dist-electron/agentcore/llm/sse.js";
import { createAnthropicClient } from "../dist-electron/agentcore/llm/anthropic.js";
import { createGoogleClient } from "../dist-electron/agentcore/llm/google.js";
import { extractLocalDevServerUrl, waitForLocalServer } from "../dist-electron/project-preview.js";
import { createQuestionTool } from "../dist-electron/edit-tools.js";
import { acquireRunSlot, releaseRunSlot } from "../dist-electron/ipc/run-guard.js";
import { beginCommandRun, cancelCommandRun, endCommandRun } from "../dist-electron/command-service.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFile(path.join(root, rel), "utf8");

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS ${passed}. ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}:`, err instanceof Error ? err.message : String(err));
  }
}

console.log("=== Phase 8 Low-Severity Polish & Cleanup Tests ===");

await check("sseFrom merges multi-line data: events at EOF without trailing newline and flushes UTF-8", async () => {
  const bytes = new TextEncoder().encode("data: hello\ndata: world");
  const resp = new Response(new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(bytes.subarray(0, bytes.length - 3));
      ctrl.enqueue(bytes.subarray(bytes.length - 3));
      ctrl.close();
    },
  }));
  const events = [];
  for await (const ev of sseFrom(resp).events()) events.push(ev);
  assert.deepEqual(events, ["hello\nworld"]);
});

await check("anthropic stream throws on empty HTTP-200 SSE and coalesces consecutive assistant turns preserving thinking order", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
    const client = createAnthropicClient({ providerId: "anthropic", label: "A", apiKey: "k", model: "claude-sonnet-4" });
    await assert.rejects(
      async () => {
        for await (const _ev of client.stream({ messages: [{ role: "user", content: "hi" }] })) { /* drain */ }
      },
      /empty response/i,
    );

    let sentBody = null;
    globalThis.fetch = async (_url, init) => {
      sentBody = JSON.parse(String(init?.body || "{}"));
      const sse = [
        'data: {"type":"message_start","message":{"usage":{"input_tokens":1}}}',
        "",
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        "",
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
        "",
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
        "",
        "",
      ].join("\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    for await (const _ev of client.stream({
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: "first" },
        { role: "assistant", content: "second", providerMeta: { thinkingBlocks: [{ type: "thinking", thinking: "t", signature: "sig" }] } },
      ],
    })) { /* drain */ }
    const assistants = (sentBody?.messages || []).filter((m) => m.role === "assistant");
    assert.equal(assistants.length, 1, "consecutive assistant turns should coalesce");
    assert.equal(assistants[0].content[0]?.type, "thinking", "thinking block must stay first");
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check("google stream throws on empty HTTP-200 SSE and error payloads", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
    const client = createGoogleClient({ providerId: "google", label: "G", apiKey: "k", model: "gemini-2.5-flash" });
    await assert.rejects(
      async () => {
        for await (const _ev of client.stream({ messages: [{ role: "user", content: "hi" }] })) { /* drain */ }
      },
      /empty response/i,
    );

    globalThis.fetch = async () =>
      new Response('data: {"error":{"message":"quota exceeded"}}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
    await assert.rejects(
      async () => {
        for await (const _ev of client.stream({ messages: [{ role: "user", content: "hi" }] })) { /* drain */ }
      },
      /quota exceeded/i,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check("acquireRunSlot removes only its own waiter and shares drain deadline", async () => {
  const active = new Set(["sess-p8"]);
  beginCommandRun("sess-p8");
  cancelCommandRun("sess-p8");
  try {
    const p1 = acquireRunSlot(active, "sess-p8");
    const p2 = acquireRunSlot(active, "sess-p8");
    setTimeout(() => releaseRunSlot(active, "sess-p8"), 40);
    const settled = await Promise.allSettled([p1, p2]);
    assert.equal(settled.filter((s) => s.status === "fulfilled").length, 1);
    assert.equal(settled.filter((s) => s.status === "rejected").length, 1);
  } finally {
    endCommandRun("sess-p8");
  }
});

await check("project-preview accepts 127.x.y.z loopback and rejects invalid/non-loopback URLs", async () => {
  assert.equal(extractLocalDevServerUrl("listening on http://127.0.0.2:4173/"), "http://127.0.0.2:4173/");
  assert.equal(await waitForLocalServer("http://127.0.0.2:4173/", 200, async () => true), true);
  assert.equal(await waitForLocalServer("http://127.999.0.1:4173/", 200, async () => true), false);
  assert.equal(await waitForLocalServer("not-a-url", 200, async () => true), false);
  assert.equal(await waitForLocalServer("file:///etc/passwd", 200, async () => true), false);
});

await check("createQuestionTool clears its timeout timer on early resolution", async () => {
  let cleared = 0;
  const origClear = globalThis.clearTimeout;
  globalThis.clearTimeout = (id) => {
    cleared++;
    return origClear(id);
  };
  try {
    const qTool = createQuestionTool(async () => "yes", { timeoutMs: 120_000 });
    const out = await qTool.execute({ questions: [{ header: "H", question: "Proceed?", options: ["yes", "no"] }] });
    assert.match(out, /yes/);
    assert.ok(cleared >= 1, "expected clearTimeout to be called on early answer");
  } finally {
    globalThis.clearTimeout = origClear;
  }
});

await check("agent-cli profile delete exits non-zero when profile is missing", () => {
  const res = spawnSync(process.execPath, ["scripts/agent-cli.mjs", "profile", "delete", "nonexistent-p8-profile"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr || "", /not found/i);
});

await check("after-pack.cjs removes @langchain/langgraph-sdk, syncs asarUnpack, and handles macOS Resources", async () => {
  const src = await read("electron/after-pack.cjs");
  assert.doesNotMatch(src, /PACKAGES_WITH_BUNDLED_NODE_MODULES\s*=\s*\["@langchain\/langgraph-sdk"\]/);
  assert.match(src, /resolveUnpackGlobs/);
  assert.match(src, /Contents",\s*"Resources"/);
});

await check("IPC, main, notebook, frontend & CSS polish items are wired cleanly", async () => {
  const projRoutes = await read("electron/ipc/project-routes.ts");
  assert.match(projRoutes, /codeTaskJournalPath/);
  assert.match(projRoutes, /getHomeSession\(sessionId\)/);

  const provRoutes = await read("electron/ipc/provider-routes.ts");
  assert.match(provRoutes, /SECRET_MASK/);
  assert.match(provRoutes, /new URL\(input\.url!\)\.origin === new URL\(existing\.url!\)\.origin/);

  const mainTs = await read("electron/main.ts");
  assert.doesNotMatch(mainTs, /delete responseHeaders\["x-frame-options"\]/i);

  const nbDocAgent = await read("electron/notebook-documents-agent.ts");
  assert.match(nbDocAgent, /Excel spreadsheet \(\.xlsx\)/);

  const pipeline = await read("src/state/agentEventPipeline.ts");
  assert.match(pipeline, /handleEvent\.dispose\s*=/);
  const appCtrl = await read("src/state/useAppController.ts");
  assert.match(appCtrl, /handleAgentEvent\.dispose\(\)/);
  assert.match(appCtrl, /proj\?\.sessions \|\| \[\]/);
  assert.match(appCtrl, /void refreshWorktreeStatus\(nextSession\.id\)/);
  const homeCtrl = await read("src/state/useHomeController.ts");
  assert.match(homeCtrl, /handleAgentEvent\.dispose\(\)/);

  const appTsx = await read("src/App.tsx");
  assert.match(appTsx, /danger=\{confirmDialog\.danger\}/);

  const skills = await read("src/components/settings/SkillsManager.tsx");
  assert.match(skills, /\[scope,\s*activeTab,\s*newSkillModes,\s*mode,\s*hasProject\]/);

  const daemons = await read("src/components/daemons/DaemonsModal.tsx");
  assert.match(daemons, /mountedRef\.current/);

  const cmdk = await read("src/components/ui/CommandPalette.tsx");
  assert.match(cmdk, /scrollIntoView\(\{\s*block:\s*"nearest"\s*\}\)/);

  const flashcards = await read("src/components/notebook/FlashcardPlayerModal.tsx");
  assert.match(flashcards, /useEffect\(\(\)\s*=>\s*\{[\s\S]*?setOrder\(/);
  const quiz = await read("src/components/notebook/QuizPlayerModal.tsx");
  assert.match(quiz, /useEffect\(\(\)\s*=>\s*\{[\s\S]*?setAnswers\(\{\}\)/);

  const diffModal = await read("src/components/diff/MonacoDiffModal.tsx");
  assert.match(diffModal, /let inHunk = false;/);

  const canvas = await read("src/components/home/HomeCanvasDrawer.tsx");
  assert.match(canvas, /needsLibContainer && status !== "error"/);
  assert.match(canvas, /\{onRefine && \(\s*<div className="canvas-refine-bar">/);

  const pluginUi = await read("src/components/plugins/PluginUiModal.tsx");
  assert.match(pluginUi, /<!doctype\\s\+html/i);

  // Zero undefined Tailwind classes in the 8 cleaned components.
  const tailwindFiles = [
    "src/components/artifacts/ArtifactViewer.tsx",
    "src/components/chat/SlashCommandPopup.tsx",
    "src/components/code/CodeOverviewCard.tsx",
    "src/components/daemons/DaemonsModal.tsx",
    "src/components/diff/MonacoDiffModal.tsx",
    "src/components/rules/ProjectRulesModal.tsx",
    "src/components/worktree/WorktreeBar.tsx",
    "src/components/settings/PluginMarketplace.tsx",
  ];
  for (const file of tailwindFiles) {
    const content = await read(file);
    assert.doesNotMatch(content, /\banimate-spin\b/, `Found animate-spin in ${file}`);
    assert.doesNotMatch(content, /\btext-(?:amber|purple|blue|rose|emerald|cyan|pink|orange|gray)-400\b/, `Found Tailwind text-*-400 in ${file}`);
    assert.doesNotMatch(content, /\btext-orange\b/, `Found text-orange in ${file}`);
  }
});

console.log(`=== Phase 8 Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
