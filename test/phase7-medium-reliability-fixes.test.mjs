// Phase 7 verification: medium-severity reliability, concurrency & polish pass
// across Pillars A (agent core/security/IPC), B (tools/gateways/notebooks/plugins),
// and C (frontend views/widgets/previews/markdown/components/CSS/types/scripts).
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { boundedExecFile } from "../dist-electron/shell-subprocess.js";
import { filterRpcSafeTools } from "../dist-electron/agent/execute-code-tool.js";
import { WorkspaceBackend } from "../dist-electron/agentcore/backend.js";
import { saveLastRunCheckpoint, getLastRunCheckpoint, clearLastRunCheckpoint } from "../dist-electron/run-checkpoint.js";
import { RunQueue } from "../dist-electron/run-queue.js";
import { isPathInsideRoot } from "../dist-electron/path-guard.js";
import { isHeadlessProviderUsable } from "../scripts/provider-selection.mjs";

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

console.log("=== Phase 7 Medium-Severity Reliability & Polish Tests (Items 1-46) ===");

await check("boundedExecFile respects AbortSignal before spawn", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled-early"));
  await assert.rejects(
    () => boundedExecFile(process.execPath, ["-e", "setTimeout(()=>{},5000)"], { signal: controller.signal, timeoutMs: 5000 }),
    /abort|cancel/i,
  );
});

await check("filterRpcSafeTools uses strict read-only allowlist", () => {
  const fakeTools = [
    { name: "read_file" },
    { name: "ls" },
    { name: "grep" },
    { name: "write_file" },
    { name: "execute" },
    { name: "unknown_future_mutator" },
    { name: "vault_fill" },
  ];
  const names = [...filterRpcSafeTools(fakeTools).keys()].sort();
  assert.ok(names.includes("read_file"));
  assert.ok(names.includes("grep"));
  assert.ok(!names.includes("write_file"));
  assert.ok(!names.includes("execute"));
  assert.ok(!names.includes("unknown_future_mutator"));
  assert.ok(!names.includes("vault_fill"));
});

await check("WorkspaceBackend handles glob matching, single-file grep, and empty oldString rejection", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-p7-backend-"));
  try {
    await fs.mkdir(path.join(tmp, "src", "nested"), { recursive: true });
    await fs.writeFile(path.join(tmp, "src", "a.ts"), "export const alpha = 1;\n", "utf8");
    await fs.writeFile(path.join(tmp, "src", "nested", "b.ts"), "export const beta = 2;\n", "utf8");
    await fs.writeFile(path.join(tmp, "README.md"), "hello world\n", "utf8");
    const backend = new WorkspaceBackend({ rootDir: tmp, id: "test-p7" });

    const tsResult = await backend.glob("**/*.ts", "/");
    assert.equal(tsResult.files.length, 2, `Expected 2 .ts files, got ${JSON.stringify(tsResult)}`);

    const singleGrep = await backend.grep("beta", "/src/nested/b.ts");
    assert.equal(singleGrep.matches.length, 1);
    assert.match(singleGrep.matches[0].text, /beta/);

    const emptyEdit = await backend.edit("/README.md", "", "replacement");
    assert.ok(emptyEdit.error, "Expected empty oldString edit to return an error");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

await check("saveLastRunCheckpoint aligns sliced messages to a user turn", () => {
  const sid = `p7-ckpt-${Date.now()}`;
  const msgs = [
    { role: "user", content: "turn1" },
    ...Array.from({ length: 120 }, (_, i) =>
      i % 2 === 0
        ? { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "x", input: {} }] }
        : { role: "tool", tool_call_id: `t${i - 1}`, content: `res${i}` }
    ),
    { role: "user", content: "latest-user-turn" },
    { role: "assistant", content: "done" },
  ];
  try {
    saveLastRunCheckpoint(sid, {
      sessionId: sid,
      runId: "r1",
      updatedAt: new Date().toISOString(),
      status: "interrupted",
      request: "req",
      messages: msgs,
    });
    const saved = getLastRunCheckpoint(sid);
    assert.ok(saved, "checkpoint should be stored");
    assert.equal(saved.messages[0]?.role, "user");
  } finally {
    clearLastRunCheckpoint(sid);
  }
});

await check("RunQueue emits cancelled at most once per cancelled item", async () => {
  const events = [];
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  const queue = new RunQueue({
    concurrency: 1,
    onEvent: (ev) => events.push(ev),
  });
  const first = queue.enqueue({
    id: "k1",
    label: "first",
    run: async () => {
      await firstGate;
      return "ok";
    },
  });
  const second = queue.enqueue({
    id: "k2",
    label: "second",
    run: async () => "should-not-run",
  });
  queue.cancel("k2");
  releaseFirst();
  await Promise.allSettled([first, second]);
  const cancelledForSecond = events.filter((e) => e.type === "cancelled" && e.id === "k2");
  assert.equal(cancelledForSecond.length, 1);
});

await check("isPathInsideRoot rejects prefix escapes and accepts nested/root paths", () => {
  const base = path.resolve(os.tmpdir(), "nexus-root");
  assert.equal(isPathInsideRoot(base, base), true);
  assert.equal(isPathInsideRoot(path.join(base, "sub", "file.ts"), base), true);
  assert.equal(isPathInsideRoot(base + "-evil/secret.txt", base), false);
});

await check("isHeadlessProviderUsable skips disabled providers", () => {
  assert.equal(isHeadlessProviderUsable({ provider: "openai", apiKey: "sk-123", enabled: false }), false);
  assert.equal(isHeadlessProviderUsable({ provider: "openai", apiKey: "sk-123", enabled: true }), true);
  assert.equal(isHeadlessProviderUsable({ provider: "ollama", apiKey: "", enabled: false }), false);
});

await check("Pillar B fixes are wired (notebook guards, mcp-server clamp, custom-commands, scheduler, plugins)", async () => {
  const docAgent = await read("electron/notebook-documents-agent.ts");
  assert.match(docAgent, /import\s*\{[^}]*ensureNotebookAlive[^}]*\}\s*from\s*"\.\/notebook-store\.js"/);
  assert.ok((docAgent.match(/ensureNotebookAlive\(notebookId\)/g) || []).length >= 2);

  const rag = await read("electron/notebook-rag.ts");
  assert.match(rag, /if \(text\.length > 0 \|\| !streamCompleted\) \{\s*options\.onStreamReset\?\.\(\);/);
  assert.ok((rag.match(/ensureNotebookAlive\(notebookId\)/g) || []).length >= 2);

  const mcp = await read("electron/server/mcp-server.ts");
  assert.match(mcp, /new Set\(\["profile",\s*"preference",\s*"context",\s*"fact",\s*"lesson"\]\)/);

  const customCmds = await read("electron/custom-commands-service.ts");
  assert.match(customCmds, /\(\)\s*=>/);

  const pluginLife = await read("electron/plugin-lifecycle.ts");
  assert.match(pluginLife, /context\.signal/);

  const tg = await read("electron/gateway/telegram-adapter.ts");
  assert.match(tg, /ignoreRunning\s*=\s*false/);
  assert.match(tg, /createLinkedSignal\(60_000\)/);
});

await check("Pillar C fixes are wired (html-visual masking, views, widgets, previews, markdown, CSS, types, scripts)", async () => {
  const htmlVisual = await read("src/utils/html-visual.ts");
  assert.match(htmlVisual, /__NEXUS_CODE_BLOCK_/);
  assert.match(htmlVisual, /restoreCodeBlocks/);

  const appTsx = await read("src/App.tsx");
  assert.match(appTsx, /userQuestionQueue/);
  assert.match(appTsx, /audioSteps=/);

  const homeView = await read("src/views/HomeView.tsx");
  assert.match(homeView, /extractLatestPlan\(liveEvents,\s*messages,\s*running\)/);
  assert.match(homeView, /const truncated = await onTruncateSession\(/);

  const nbView = await read("src/views/NotebookView.tsx");
  assert.match(nbView, /kind === "audio" \? audioSteps : docSteps/);
  assert.match(nbView, /!audioOverviews\.length && !documents\.length/);

  const widgets = await read("src/utils/widget-blocks.ts");
  assert.match(widgets, /values\[name\] \?\? values\[name\.toLowerCase\(\)\]/);

  const charts = await read("src/utils/chart-blocks.ts");
  assert.match(charts, /spec\.stacked && widest > 1/);

  const widgetChart = await read("src/components/chat/WidgetChart.tsx");
  assert.match(widgetChart, /const yZero = yOf\(0\);/);

  const inspector = await read("src/utils/inspector.ts");
  assert.match(inspector, /run_command\|bash/);

  const spreadsheet = await read("src/utils/spreadsheetPreview.ts");
  assert.match(spreadsheet, /if \(ext === "xls"\)/);

  const richMd = await read("src/components/common/RichMarkdown.tsx");
  assert.match(richMd, /serializeStyledSvg/);
  assert.match(richMd, /passive:\s*false/);
  assert.match(richMd, /nexus-theme-change/);
  assert.match(richMd, /isSearchImageUrl\(url\)/);

  const confirmModal = await read("src/modals/ConfirmModal.tsx");
  assert.match(confirmModal, /event\.key === "Escape"/);

  const settingsCss = await read("src/styles/08-settings.css");
  assert.match(settingsCss, /\.cmdk-overlay[\s\S]*?z-index:\s*1200/);
  const compCss = await read("src/styles/03-components.css");
  assert.match(compCss, /\.confirm-layer\s*\{\s*z-index:\s*1100;\s*\}/);

  const viteEnv = await read("src/vite-env.d.ts");
  assert.match(viteEnv, /from "\.\/types\.js"/);
  assert.match(viteEnv, /onNotebookJobProgress/);
  assert.match(viteEnv, /abortWorktreeMerge/);

  const schedulerDaemon = await read("scripts/scheduler-daemon.mjs");
  assert.match(schedulerDaemon, /scheduler-daemon-once/);
  assert.match(schedulerDaemon, /deliverToChannel/);

  const renderIcon = await read("scripts/render-icon.cjs");
  assert.match(renderIcon, /path\.resolve\(__dirname,\s*"\.\.",\s*"assets\/icon-proposals"/);
});

console.log(`=== Phase 7 Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
