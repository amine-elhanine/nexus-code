import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tmpAppData = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-phase5-"));
process.env.APPDATA = tmpAppData;
process.env.LOCALAPPDATA = tmpAppData;
process.env.HOME = tmpAppData;

const results = [];
async function run(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`  FAIL ${name}:`, err instanceof Error ? err.message : err);
  }
}

console.log("=== Phase 5 High-Priority Fixes Tests (Workstreams 1-13) ===");

const { applyUnifiedDiffHunks } = await import("../dist-electron/edit-tools.js");
const { decodeHtmlEntities } = await import("../dist-electron/html-text.js");
const { markdownToSheets } = await import("../dist-electron/home-deliverables.js");
const { sanitizeQuestions } = await import("../dist-electron/notebook-quiz.js");
const { resolveImageGenBackend } = await import("../dist-electron/image-gen-tool.js");
const { APP_PLUGIN_FILE_TYPES } = await import("../dist-electron/app-resources-service.js");
const { parseCommandModes, commandAppliesToScope, normalizeCommandScopes } = await import("../dist-electron/custom-commands-service.js");
const { acquireDaemonLock } = await import("../dist-electron/daemon-lock.js");
const { startApiServer } = await import("../dist-electron/server/api-server.js");
const { AcpServer } = await import("../dist-electron/server/acp-server.js");
const { PassThrough } = await import("node:stream");

await run("1. command-service parenthesizes Windows command, strips /d, handles Windows timeout & POSIX remote cwd", async () => {
  const src = await fsp.readFile(path.resolve("electron/command-service.ts"), "utf8");
  assert.ok(src.includes("(${effectiveCommand}) &&"), "Windows wrapped command must be parenthesized");
  assert.ok(src.includes("(?:\\/d\\s+)?"), "commandLeavesProjectRoot must strip /d flag");
  assert.ok(src.includes("killChild(child);"), "Windows timeout must call killChild");
  assert.ok(src.includes("path.posix.resolve(newCwdLine)"), "POSIX remote cwd must use path.posix.resolve");
});

await run("2. edit-tools normalizes CRLF hunks and hardens attachment imports", async () => {
  const orig = "line1\nline2\nline3\n";
  const crlfPatch = "@@ -1,3 +1,3 @@\r\n line1\r\n-line2\r\n+LINE2\r\n line3\r\n";
  const patched = applyUnifiedDiffHunks(orig, crlfPatch);
  assert.equal(patched, "line1\nLINE2\nline3\n");

  const src = await fsp.readFile(path.resolve("electron/edit-tools.ts"), "utf8");
  assert.ok(src.includes("path.basename(destination).includes(\".\")"));
  assert.ok(src.includes("getBlockedStatePathReason(relDest, projectRoot)"));
});

await run("3. browser-service keys/closes cdpSessions & browser-tool guards normalizeUrl and top-level action", async () => {
  const bsSrc = await fsp.readFile(path.resolve("electron/browser-service.ts"), "utf8");
  assert.ok(bsSrc.includes("`${scope}:${cdpUrl || \"auto\"}`"));
  assert.ok(bsSrc.includes("this.cdpSessions.clear()"));

  const btSrc = await fsp.readFile(path.resolve("electron/browser-tool.ts"), "utf8");
  assert.ok(btSrc.includes("targetUrl = normalizeUrl(rawUrl);"));
  assert.ok(btSrc.includes("topDiffersFromFirst"));
});

await run("4. terminal-service handles ev:error and sends kills before shutdown=true", async () => {
  const src = await fsp.readFile(path.resolve("electron/terminal-service.ts"), "utf8");
  assert.ok(src.includes('if (msg.ev === "error")'));
  const killIdx = src.indexOf("public killAll()");
  const killBody = src.slice(killIdx, src.indexOf("public getSession", killIdx));
  assert.ok(killBody.indexOf("this.killSession(id)") < killBody.indexOf("this.shutdown = true"));
});

await run("5. lsp-service maps extensions, guards stdin error, sends exit before closed, deduplicates failures, rolls back rename", async () => {
  const src = await fsp.readFile(path.resolve("electron/lsp-service.ts"), "utf8");
  assert.ok(src.includes('"typescriptreact"'));
  assert.ok(src.includes('"javascriptreact"'));
  assert.ok(src.includes('proc.stdin?.on("error"'));
  assert.ok(src.includes("recordedFailures = new WeakSet"));
  assert.ok(src.includes("totalEdits += edits.length"));
  const shutIdx = src.indexOf("shutdown(): void");
  const shutBody = src.slice(shutIdx, shutIdx + 300);
  assert.ok(shutBody.indexOf('this.notify("exit"') < shutBody.indexOf("this.closed = true"));
});

await run("6. diff-service, repo-map-service, and project-index-service hardening", async () => {
  const diffSrc = await fsp.readFile(path.resolve("electron/diff-service.ts"), "utf8");
  assert.ok(diffSrc.includes('"core.quotepath=false"'));
  assert.ok(diffSrc.includes('":!.nexus", ":!.deepagents"'));
  assert.ok(diffSrc.includes('statusOutput.startsWith("AM")'));
  assert.ok(diffSrc.includes('rawPath.split(" -> ")'));

  const rmSrc = await fsp.readFile(path.resolve("electron/repo-map-service.ts"), "utf8");
  assert.ok(rmSrc.includes('watcher.on("error"'));

  const piSrc = await fsp.readFile(path.resolve("electron/project-index-service.ts"), "utf8");
  assert.ok(piSrc.includes("base.replace(/\\.(?:[cm]?js|jsx)$/i"));
});

await run("7. gateways use per-adapter chunk limits, Discord OP 1/7/9 & row packing, Slack disconnect/subtype/running guards", async () => {
  const gwSrc = await fsp.readFile(path.resolve("electron/gateway/gateway-service.ts"), "utf8");
  assert.ok(gwSrc.includes("function maxCharsForKind"));
  assert.ok(gwSrc.includes("pruneExpiredPrompts"));

  const discSrc = await fsp.readFile(path.resolve("electron/gateway/discord-adapter.ts"), "utf8");
  assert.ok(discSrc.includes("payload.op === 1"));
  assert.ok(discSrc.includes("payload.op === 7"));
  assert.ok(discSrc.includes("payload.op === 9"));

  const slackSrc = await fsp.readFile(path.resolve("electron/gateway/slack-adapter.ts"), "utf8");
  assert.ok(slackSrc.includes('env.type === "disconnect"'));
  assert.ok(slackSrc.includes('ev.subtype !== "file_share"'));
  assert.ok(slackSrc.includes("if (!this.running) return;"));
});

await run("8. cron jump optimization, atomic daemon lock, and IPv6/port daemon cleanup", async () => {
  const lockDir = await fsp.mkdtemp(path.join(tmpAppData, "lock-"));
  const res = await acquireDaemonLock("gateway", { dir: lockDir, owner: "phase5" });
  assert.equal(res.acquired, true);
  await res.handle.release();

  const dsSrc = await fsp.readFile(path.resolve("electron/daemon-service.ts"), "utf8");
  assert.ok(dsSrc.includes('probe("::1")'));
  assert.ok(dsSrc.includes("active.process?.pid || active.info.port"));

  const cronSrc = await fsp.readFile(path.resolve("electron/cron.ts"), "utf8");
  assert.ok(cronSrc.includes("minsLeftInDay > 120 ? minsLeftInDay - 60"));
});

await run("9. voice-service UTF-8/windowsHide/stdin guard, api-server system/responses-SSE/IPv6, acp-server Set<AbortController>", async () => {
  const vSrc = await fsp.readFile(path.resolve("electron/voice-service.ts"), "utf8");
  assert.ok(vSrc.includes("[Console]::InputEncoding = [System.Text.Encoding]::UTF8"));
  assert.ok(vSrc.includes("windowsHide: true"));
  assert.ok(vSrc.includes('proc.stdin.on("error"'));

  const api = await startApiServer({
    host: "127.0.0.1",
    port: 0,
    runner: async ({ request, onEvent }) => {
      onEvent?.({ type: "token", text: `echo:${request}` });
      return { response: `echo:${request}` };
    },
  });
  try {
    const resp = await fetch(`${api.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "nexus-home",
        instructions: "Be concise.",
        stream: true,
        input: [{ role: "user", content: "hi" }],
      }),
    });
    const text = await resp.text();
    assert.match(text, /event: response\.output_text\.delta/);
    assert.match(text, /Be concise\./);
    assert.match(text, /event: response\.completed/);
  } finally {
    await api.close();
  }

  const out = new PassThrough();
  const acp = new AcpServer({ input: new PassThrough(), output: out, runner: async () => ({ response: "ok" }) });
  acp.stop();
  const acpSrc = await fsp.readFile(path.resolve("electron/server/acp-server.ts"), "utf8");
  assert.ok(acpSrc.includes("activeControllers: Set<AbortController>"));
});

await run("10. websearch, image-gen custom key isolation, and data-sandbox Python cwd/auto-detect", async () => {
  const prevGoogle = process.env.GOOGLE_API_KEY;
  process.env.GOOGLE_API_KEY = "goog-secret-must-not-leak";
  try {
    const backend = resolveImageGenBackend({
      id: "custom1",
      provider: "custom",
      label: "Custom",
      baseUrl: "https://custom.example.com/v1",
      apiKey: "",
      models: ["img"],
      enabled: true,
    });
    assert.equal(backend, null, "custom provider with empty apiKey must not fall back to GOOGLE_API_KEY");
  } finally {
    if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = prevGoogle;
  }

  const wsSrc = await fsp.readFile(path.resolve("electron/websearch-tool.ts"), "utf8");
  assert.ok(wsSrc.includes("contents: { text: true }"));
  assert.ok(wsSrc.includes("if (ddgResults.length > 0) return cacheSuccess"));

  const dsSrc = await fsp.readFile(path.resolve("electron/data-sandbox-tool.ts"), "utf8");
  assert.ok(dsSrc.includes("NEXUS_OUT_DIR: outDir"));
  assert.ok(dsSrc.includes('req.resolve("exceljs")'));
  assert.ok(dsSrc.includes("cwd: root"));
});

await run("11. skills-hub, app-plugins-mcp, skills-service, and plugins-service hardening", async () => {
  const hubSrc = await fsp.readFile(path.resolve("electron/skills-hub-service.ts"), "utf8");
  assert.ok(hubSrc.includes("findSkillEntry(extracted.dir)"));
  assert.ok(hubSrc.includes("if (entryFile && scan.sanitized !== skillMd)"));

  const apmSrc = await fsp.readFile(path.resolve("electron/app-plugins-mcp.ts"), "utf8");
  assert.ok(apmSrc.includes("gateWrite(`mcp__${serverId}__open_document`"));
  assert.ok(apmSrc.includes("Note path is outside Obsidian vaults and workspace"));

  const skSrc = await fsp.readFile(path.resolve("electron/skills-service.ts"), "utf8");
  assert.ok(skSrc.includes(".nexus-skill-materialized"));

  const plSrc = await fsp.readFile(path.resolve("electron/plugins-service.ts"), "utf8");
  assert.ok(plSrc.includes("safePublicFetch("));
  assert.ok(plSrc.includes('base === ".mcp.json"'));
});

await run("12. html-text & deliverable-inspect decode &amp; last, home-deliverables deduplicates XLSX sheet names, quiz respects explicit mcq", async () => {
  assert.equal(decodeHtmlEntities("&amp;lt;script&amp;gt;"), "&lt;script&gt;");

  const sheets = markdownToSheets("## Summary\n| A |\n| - |\n| 1 |\n\n## Summary\n| B |\n| - |\n| 2 |\n");
  assert.equal(sheets.length, 2);
  assert.notEqual(sheets[0].name.toLowerCase(), sheets[1].name.toLowerCase());

  const qs = sanitizeQuestions(
    {
      questions: [
        { type: "mcq", question: "Q1?", options: ["A", "B", "C", "D"], correctIndex: 0 },
        { type: "mcq", question: "Q2?", options: ["A", "B", "C", "D"], correctIndex: 1 },
      ],
    },
    2,
    "mixed",
    [],
  );
  assert.equal(qs[0].type, "mcq");
  assert.equal(qs[1].type, "mcq");

  const docOpsSrc = await fsp.readFile(path.resolve("electron/document-ops.ts"), "utf8");
  assert.ok(docOpsSrc.includes("notesRel.target.startsWith(\"/\")"));
  assert.ok(docOpsSrc.includes("<p:sldId\\b[^>]*(?:\\/>|>[\\s\\S]*?<\\/p:sldId>)"));

  const nbpSrc = await fsp.readFile(path.resolve("electron/notebook-parse.ts"), "utf8");
  assert.ok(nbpSrc.includes('const cleanTarget = target.replace(/^\\/+/, "");'));

  const nbdaSrc = await fsp.readFile(path.resolve("electron/notebook-documents-agent.ts"), "utf8");
  assert.ok(nbdaSrc.includes("findDeliverable([workDir], path.join(workDir, outFile)"));
});

await run("13. plugin-lifecycle, app-resources legacy exts removed, migration guards, hooks ok:!isError, multi-mode commands", async () => {
  assert.ok(!APP_PLUGIN_FILE_TYPES.word.extensions.includes(".doc"));
  assert.ok(!APP_PLUGIN_FILE_TYPES.powerpoint.extensions.includes(".ppt"));
  assert.ok(!APP_PLUGIN_FILE_TYPES.excel.extensions.includes(".xls"));

  assert.deepEqual(normalizeCommandScopes("home, code"), ["home", "code"]);
  const parsed = parseCommandModes("---\nmodes: [home, code]\n---\nHello");
  assert.equal(commandAppliesToScope(parsed, "home"), true);
  assert.equal(commandAppliesToScope(parsed, "code"), true);
  assert.equal(commandAppliesToScope(parsed, "notebook"), false);

  const plSrc = await fsp.readFile(path.resolve("electron/plugin-lifecycle.ts"), "utf8");
  assert.ok(plSrc.includes("seenEvents"));
  assert.ok(plSrc.includes("eventName.replace(/[^a-zA-Z0-9_-]+/g, \"_\")"));

  const hooksSrc = await fsp.readFile(path.resolve("electron/hooks-service.ts"), "utf8");
  assert.ok(hooksSrc.includes("const ok = !(typeof result === \"object\" && result !== null && result.isError);"));
  assert.ok(hooksSrc.includes("skipPluginEvents: isPluginOwnedTool"));

  const migSrc = await fsp.readFile(path.resolve("electron/migration-service.ts"), "utf8");
  assert.ok(migSrc.includes("const flushCurrent = () =>"));
  assert.ok(migSrc.includes("ctx.projectRoot ? path.join(ctx.projectRoot, \".claude\") : \"\""));
});

try {
  await fsp.rm(tmpAppData, { recursive: true, force: true });
} catch { /* ignore */ }

const failed = results.filter((r) => !r.ok);
console.log(`\nPhase 5 results: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
