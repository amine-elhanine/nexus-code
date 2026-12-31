import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

// Isolate store state before importing store.js or anything that touches it.
const tmpAppData = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-phase2-"));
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

console.log("=== Phase 2 Critical Fixes Tests (C7-C21) ===");

const { registerCapability, clearAllCapabilities } = await import("../dist-electron/capability-registry.js");
const { createPluginAgentTools, executePluginTool } = await import("../dist-electron/tool-executor.js");
const { NotebookEmbeddingProviderSchema } = await import("../dist-electron/ipc/schemas.js");
const { resolveHostScriptPath } = await import("../dist-electron/terminal-service.js");
const { PLUGIN_SKILLS_ROUTE, skillVirtualPath, buildSkillMounts } = await import("../dist-electron/skills-service.js");
const { globalPluginsDir } = await import("../dist-electron/plugins-service.js");
const { beginCommandRun, endCommandRun, cancelCommandRun } = await import("../dist-electron/command-service.js");
const { mapCdpKey } = await import("../dist-electron/browser-cdp.js");
const { normalizeLspUriKey } = await import("../dist-electron/lsp-service.js");
const { SlackAdapter } = await import("../dist-electron/gateway/slack-adapter.js");
const { renderSystemdUnit, installDaemonService } = await import("../dist-electron/daemon-installer.js");
const { extractEdgeTtsAudioChunk, synthesizeEdgeTts } = await import("../dist-electron/voice-service.js");
const store = await import("../dist-electron/store.js");
const profiles = await import("../dist-electron/profiles-service.js");

await run("C7: createPluginAgentTools skips builtin/missing-handler ghost tools", async () => {
  clearAllCapabilities();
  registerCapability({
    id: "builtin:ghost",
    kind: "tool",
    name: "ghost",
    owner: "builtin",
    modes: ["code"],
    permissions: [],
    description: "Built-in catalog item without handler",
    data: undefined,
  });
  registerCapability({
    id: "demo:no_handler",
    kind: "tool",
    name: "no_handler",
    owner: "demo",
    modes: ["code"],
    permissions: [],
    description: "Plugin tool missing handler",
    data: { name: "no_handler", description: "missing" },
  });
  registerCapability({
    id: "demo:real",
    kind: "tool",
    name: "real",
    owner: "demo",
    modes: ["code"],
    permissions: [],
    description: "Executable plugin tool",
    data: { name: "real", description: "ok", handler: async () => "pong" },
  });
  const tools = createPluginAgentTools({ mode: "code" });
  const names = tools.map((t) => t.name);
  assert.ok(!names.includes("plugin_builtin_ghost"), `ghost tool leaked: ${names}`);
  assert.ok(!names.includes("plugin_demo_no_handler"), `no_handler tool leaked: ${names}`);
  assert.ok(names.includes("plugin_demo_real"), `real tool missing: ${names}`);

  const execGhost = await executePluginTool("builtin", "ghost", {}, { pluginId: "builtin", mode: "code" });
  assert.equal(execGhost.ok, false);
  assert.match(execGhost.error, /no executable handler/i);
  clearAllCapabilities();
});

await run("C8: multi-profile isolation prevents reading default profile state", async () => {
  const base = store.appBaseUserData();
  await fsp.mkdir(base, { recursive: true });
  await fsp.writeFile(
    path.join(base, "nexus-state.json"),
    JSON.stringify({
      providers: [{ id: "prov_default", label: "Default", apiKey: "", baseUrl: "http://localhost:11434/v1", models: ["m1"], enabled: true }],
      projects: [],
    }),
    "utf8",
  );
  store.resetStoreCache();
  const defProviders = await store.listProviders();
  assert.ok(defProviders.some((p) => p.id === "prov_default"));

  const created = await profiles.createProfile(base, { name: "Work", id: "work" });
  assert.equal(created.id, "work");
  await profiles.switchProfile(base, "work");
  store.resetStoreCache();
  const workProviders = await store.listProviders();
  assert.equal(workProviders.some((p) => p.id === "prov_default"), false, "non-default profile leaked default providers");

  await profiles.switchProfile(base, "default");
  store.resetStoreCache();
});

await run("C9: NotebookEmbeddingProviderSchema matches EmbeddingProviderConfig", async () => {
  const ok = NotebookEmbeddingProviderSchema.safeParse({
    name: "OpenAI Embed",
    kind: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test",
    models: ["text-embedding-3-small"],
  });
  assert.equal(ok.success, true, `Expected valid embedding provider payload: ${JSON.stringify(ok.error)}`);

  const badKind = NotebookEmbeddingProviderSchema.safeParse({
    name: "Bad",
    kind: "invalid-kind",
    models: ["m"],
  });
  assert.equal(badKind.success, false, "Expected invalid kind to be rejected");
});

await run("C10 & C11: undici dependency + unpacked pty-host.cjs", async () => {
  const pkg = JSON.parse(await fsp.readFile(path.resolve("package.json"), "utf8"));
  assert.ok(pkg.dependencies?.undici, "undici must be in dependencies");
  assert.ok(pkg.build?.asarUnpack?.includes("dist-electron/pty-host.cjs"), "build.asarUnpack must include dist-electron/pty-host.cjs");
  assert.equal(
    resolveHostScriptPath("C:\\Program Files\\Nexus\\resources\\app.asar\\dist-electron\\pty-host.cjs"),
    "C:\\Program Files\\Nexus\\resources\\app.asar.unpacked\\dist-electron\\pty-host.cjs",
  );
  assert.equal(
    resolveHostScriptPath("/opt/Nexus/resources/app.asar/dist-electron/pty-host.cjs"),
    "/opt/Nexus/resources/app.asar.unpacked/dist-electron/pty-host.cjs",
  );
});

await run("C12: global plugin skills map to /plugin-skills and mount cleanly", async () => {
  const pluginSkillPath = path.join(globalPluginsDir(), "acme", "skills", "helper", "SKILL.md");
  const virt = skillVirtualPath({
    name: "helper",
    description: "test",
    path: pluginSkillPath,
    source: "global",
    modes: ["code"],
  });
  assert.equal(virt, `${PLUGIN_SKILLS_ROUTE}/acme/skills/helper/SKILL.md`);
  const fakeBackend = { resolvePath: (p) => p };
  const mounts = buildSkillMounts(null, null, fakeBackend);
  assert.equal(mounts["/plugin-skills"], fakeBackend);
  assert.equal(mounts["/plugin-skills/"], fakeBackend);
});

await run("C13: cancelCommandRun cleans up detached children even after endCommandRun", async () => {
  const runId = "phase2-detached-test";
  beginCommandRun(runId);
  endCommandRun(runId);
  // Spawn a harmless node timer and ensure cancelCommandRun doesn't throw on missing runState
  cancelCommandRun(runId);
  const src = await fsp.readFile(path.resolve("electron/command-service.ts"), "utf8");
  const fnIdx = src.indexOf("export function cancelCommandRun");
  const fnBody = src.slice(fnIdx, src.indexOf("const detachedChildren", fnIdx));
  assert.ok(!fnBody.includes("if (!state) continue;"), "cancelCommandRun must not skip detachedChildren when state is absent");
  assert.ok(fnBody.includes("detachedChildren.get(id)"), "cancelCommandRun must always clean up detachedChildren");
});

await run("C14: mapCdpKey maps Electron/common key names to CDP descriptors", async () => {
  const enter = mapCdpKey("Enter");
  assert.equal(enter.text, "\r");
  assert.equal(enter.windowsVirtualKeyCode, 13);
  const up = mapCdpKey("Up");
  assert.equal(up.key, "ArrowUp");
  assert.equal(up.windowsVirtualKeyCode, 38);
  const space = mapCdpKey("Space");
  assert.equal(space.key, " ");
  assert.equal(space.text, " ");
  assert.equal(space.windowsVirtualKeyCode, 32);

  const cdpSrc = await fsp.readFile(path.resolve("electron/browser-cdp.ts"), "utf8");
  assert.ok(cdpSrc.includes("--user-data-dir="), "CdpBrowserSession must pass isolated --user-data-dir");
  assert.ok(cdpSrc.includes("this.proc.exitCode === null"), "CdpBrowserSession must verify exitCode === null");
  assert.ok(cdpSrc.includes('this.waitForEvent("Page.loadEventFired"'), "CdpBrowserSession.load must await Page.loadEventFired");
});

await run("C15: normalizeLspUriKey normalizes Windows file URIs", async () => {
  const a = normalizeLspUriKey("file:///C:/Repo/src/App.ts", "win32");
  const b = normalizeLspUriKey("file:///c%3A/Repo/src/App.ts", "win32");
  const c = normalizeLspUriKey("file:///c:/repo/src/app.ts", "win32");
  assert.equal(a, b);
  assert.equal(b, c);
});

await run("C16: SlackAdapter sends form-urlencoded body to files.getUploadURLExternal", async () => {
  const calls = [];
  const adapter = new SlackAdapter({
    id: "slack-test",
    name: "Slack Test",
    token: "xoxb-test",
    appToken: "xapp-test",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/chat.postMessage")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, ts: "1.0" }) };
      }
      if (url.endsWith("/files.getUploadURLExternal")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, upload_url: "https://files.slack.test/up", file_id: "F1" }) };
      }
      if (url === "https://files.slack.test/up") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url.endsWith("/files.completeUploadExternal")) {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  await adapter.send("C123", {
    text: "hello",
    attachments: [{ kind: "document", filename: "report.txt", buffer: Buffer.from("abc"), mimeType: "text/plain" }],
  });
  const getUpload = calls.find((c) => c.url.endsWith("/files.getUploadURLExternal"));
  assert.ok(getUpload, "Expected files.getUploadURLExternal call");
  assert.match(String(getUpload.init?.headers?.["content-type"] || ""), /application\/x-www-form-urlencoded/i);
  assert.equal(String(getUpload.init?.body), "filename=report.txt&length=3");
});

await run("C17: daemon-installer quotes WorkingDirectory, sets ELECTRON_RUN_AS_NODE, and emits Windows env vars", async () => {
  const unit = renderSystemdUnit({ kind: "gateway", nodePath: "/opt/Nexus/nexus", workingDir: "/opt/my nexus" });
  assert.ok(unit.includes('WorkingDirectory="/opt/my nexus"'), `WorkingDirectory not quoted:\n${unit}`);
  assert.ok(unit.includes('Environment="ELECTRON_RUN_AS_NODE=1"'), `Missing ELECTRON_RUN_AS_NODE:\n${unit}`);

  const winDry = await installDaemonService(
    { kind: "gateway", platform: "win32", nodePath: "C:\\Nexus\\Nexus.exe", workingDir: "C:\\My Nexus", env: { FOO: "bar" } },
    { dryRun: true },
  );
  assert.equal(winDry.ok, true);
  assert.ok(winDry.content.includes('set "FOO=bar"'), `Missing Windows env var:\n${winDry.content}`);
  assert.ok(winDry.content.includes('set "ELECTRON_RUN_AS_NODE=1"'), `Missing ELECTRON_RUN_AS_NODE in .cmd:\n${winDry.content}`);
});

await run("C18: Edge TTS parses 2-byte header length frames and waits for async Blob conversion", async () => {
  const hdr = Buffer.from("X-RequestId:abc\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n", "utf8");
  const lenPrefix = Buffer.alloc(2);
  lenPrefix.writeUInt16BE(hdr.length, 0);
  const payload = Buffer.from("REALMP3");
  const framed = Buffer.concat([lenPrefix, hdr, payload]);
  assert.deepEqual(extractEdgeTtsAudioChunk(framed), payload);

  // Legacy mock buffer without 2-byte length prefix
  const legacy = Buffer.concat([Buffer.from("hdr\r\nPath:audio\r\n"), Buffer.from("LEGACY")]);
  assert.deepEqual(extractEdgeTtsAudioChunk(legacy), Buffer.from("LEGACY"));

  // Async Blob race with Path:turn.end
  const listeners = new Map();
  const ws = {
    readyState: 1,
    send() {},
    close() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  const emit = (type, ev) => {
    for (const fn of listeners.get(type) || []) fn(ev);
  };
  const ttsPromise = synthesizeEdgeTts("Hello blob", { webSocketFactory: () => ws });
  const slowBlob = {
    arrayBuffer: () => new Promise((r) => setTimeout(() => r(framed.buffer.slice(framed.byteOffset, framed.byteOffset + framed.byteLength)), 30)),
  };
  emit("message", { data: slowBlob });
  emit("message", { data: "Path:turn.end\r\n" });
  const res = await ttsPromise;
  assert.equal(res.ok, true, `Expected async Blob TTS to succeed, got: ${JSON.stringify(res)}`);
  assert.equal(Buffer.from(res.audioBase64, "base64").toString(), "REALMP3");
});

await run("C19: api-server listens to res.on('close') for disconnect abort", async () => {
  const src = await fsp.readFile(path.resolve("electron/server/api-server.ts"), "utf8");
  assert.ok(src.includes('res.on("close", () => { if (!res.writableEnded) controller.abort(); });'), "api-server must use res.on('close')");
  assert.ok(!src.includes('req.on("close", () => { if (!res.writableEnded) controller.abort(); });'), "api-server must not use req.on('close')");
});

await run("C21: HomeCanvasDrawer resets per-file state and useAppController preserves model on createSession", async () => {
  const drawerSrc = await fsp.readFile(path.resolve("src/components/home/HomeCanvasDrawer.tsx"), "utf8");
  assert.ok(drawerSrc.includes('setTab("preview")'), "HomeCanvasDrawer must reset tab to preview on file switch");
  assert.ok(drawerSrc.includes("loadGenRef"), "HomeCanvasDrawer must guard stale async loads on file switch");
  assert.ok(drawerSrc.includes("}, [filePath, scope]);"), "HomeCanvasDrawer must reset state on [filePath, scope] change");

  const ctrlSrc = await fsp.readFile(path.resolve("src/state/useAppController.ts"), "utf8");
  assert.ok(ctrlSrc.includes("applySessionModelOrFallback(sess.model, providers, null, true)"), "createSession must preserve current selected model");
  assert.ok(ctrlSrc.includes("void api.getProjectRules(result.project.id)"), "openProjectFromDialog must refresh project rules");
  assert.ok(ctrlSrc.includes("void api.listCustomCommands(area)"), "openProjectFromDialog must refresh custom commands");
});

// Cleanup isolated APPDATA
try {
  await fsp.rm(tmpAppData, { recursive: true, force: true });
} catch { /* ignore */ }

const failed = results.filter((r) => !r.ok);
console.log(`\nPhase 2 results: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  process.exit(1);
}
