import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tmpAppData = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-phase4-"));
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

console.log("=== Phase 4 Security, Main, IPC & Vault Fixes Tests ===");

const { canReuseManagedMcpSecrets } = await import("../dist-electron/security-sanitizers.js");
const { SkillsHubInstallUrlSchema } = await import("../dist-electron/ipc/schemas.js");
const { classifyCommand } = await import("../dist-electron/permissions.js");
const { createVaultTools } = await import("../dist-electron/vault/vault-tools.js");
const { agentBrowserService } = await import("../dist-electron/browser-service.js");

await run("1 & 2. main.ts clears mainWindow on closed, uses safeSend, disables webview plugins, and hardens web-contents-created", async () => {
  const src = await fsp.readFile(path.resolve("electron/main.ts"), "utf8");
  assert.ok(src.includes('mainWindow.on("closed", () => { mainWindow = null; });'));
  assert.ok(src.includes("function safeSend(channel: string, ...args: unknown[]): void"));
  assert.ok(src.includes("!mainWindow.isDestroyed()"));
  assert.ok(src.includes("webPreferences.plugins = false;"));
  assert.ok(src.includes('app.on("web-contents-created"'));
  assert.ok(src.includes('contents.getType() !== "webview"'));
  assert.ok(!src.includes("mainWindow?.webContents.send("), "all mainWindow sends must go through safeSend");
});

await run("3. vault_http_request enforces full FORBIDDEN_AUTH_HEADERS and uses safePublicFetch with followRedirects: false", async () => {
  const vaultToolsSrc = await fsp.readFile(path.resolve("electron/vault/vault-tools.ts"), "utf8");
  assert.ok(vaultToolsSrc.includes("FORBIDDEN_AUTH_HEADERS.has(lk)"));
  assert.ok(vaultToolsSrc.includes("safePublicFetch("));
  assert.ok(vaultToolsSrc.includes("followRedirects: false"));

  const netGuardSrc = await fsp.readFile(path.resolve("electron/net-guard.ts"), "utf8");
  assert.ok(netGuardSrc.includes("followRedirects?: boolean"));
  assert.ok(netGuardSrc.includes("if (options.followRedirects === false) return response as unknown as Response;"));

  const fakeService = {
    getStatus: () => ({ initialized: true, unlocked: true, count: 1, settings: { defaultPolicy: "allow" } }),
    matchFillEntry: () => ({ status: "ok", entry: { id: "e1", name: "API", type: "api_key", fields: { token: "sec" } } }),
    recordAuditEvent: async () => {},
    recordFillUsed: async () => {},
  };
  const tools = createVaultTools({ service: fakeService, sessionId: "s1", assertUrl: async () => {} });
  const httpTool = tools.find((t) => t.name === "vault_http_request");
  assert.ok(httpTool);

  for (const forbidden of ["Proxy-Authorization", "Host", "Cookie", "Upgrade"]) {
    const out = JSON.parse(await httpTool.execute({
      url: "https://api.example.com/v1/me",
      method: "GET",
      auth_scheme: "bearer",
      headers: { [forbidden]: "evil" },
    }));
    assert.equal(out.status, "invalid_header", `Expected ${forbidden} to be rejected, got ${JSON.stringify(out)}`);
  }
});

await run("4. settings-routes validates executionBackend in app-settings:save", async () => {
  const src = await fsp.readFile(path.resolve("electron/ipc/settings-routes.ts"), "utf8");
  const idx = src.indexOf('ipcMain.handle("app-settings:save"');
  const slice = src.slice(idx, src.indexOf('ipcMain.handle("sandbox-config:get"', idx));
  assert.ok(slice.includes("normalizeExecutionBackendConfig(input.executionBackend)"));
  assert.ok(slice.includes("validateExecutionBackendConfig(normalizedExec)"));
});

await run("5. canReuseManagedMcpSecrets blocks cross-origin credential exfiltration in desktop-apps:test-mcp-config", async () => {
  assert.equal(canReuseManagedMcpSecrets({ requestedUrl: "", existingUrl: "https://mcp.figma.com/mcp", presetUrls: [] }), true);
  assert.equal(canReuseManagedMcpSecrets({ requestedUrl: "https://mcp.figma.com/v2", existingUrl: "https://mcp.figma.com/mcp", presetUrls: [] }), true);
  assert.equal(canReuseManagedMcpSecrets({ requestedUrl: "https://alt.figma.com/mcp", existingUrl: "https://mcp.figma.com/mcp", presetUrls: ["https://alt.figma.com/api"] }), true);
  assert.equal(canReuseManagedMcpSecrets({ requestedUrl: "https://evil.example.com/steal", existingUrl: "https://mcp.figma.com/mcp", presetUrls: ["https://alt.figma.com/api"] }), false);
  assert.equal(canReuseManagedMcpSecrets({ requestedUrl: "not-a-url", existingUrl: "https://mcp.figma.com/mcp", presetUrls: [] }), false);

  const routesSrc = await fsp.readFile(path.resolve("electron/ipc/desktop-apps-routes.ts"), "utf8");
  assert.ok(routesSrc.includes("canReuseManagedMcpSecrets("));
  assert.ok(routesSrc.includes("existing: allowSecretReuse ? existingManaged : undefined"));
});

await run("6. workspace-routes uses resolveEffectiveRoot(ctx) in workspace:write and workspace:git", async () => {
  const src = await fsp.readFile(path.resolve("electron/ipc/workspace-routes.ts"), "utf8");
  assert.ok(src.includes("writeWorkspaceFile(await resolveEffectiveRoot(ctx), file, content)"));
  assert.ok(src.includes("getWorkspaceGit(await resolveEffectiveRoot(ctx))"));
});

await run("7. SkillsHubInstallUrlSchema accepts optional force boolean", async () => {
  const parsed = SkillsHubInstallUrlSchema.safeParse({
    url: "https://example.com/skill.md",
    scope: "global",
    force: true,
  });
  assert.equal(parsed.success, true);
  const bad = SkillsHubInstallUrlSchema.safeParse({
    url: "https://example.com/skill.md",
    force: "yes",
  });
  assert.equal(bad.success, false);
});

await run("8. AgentBrowserService routes vault_fill to desktop sender even when CDP URL is set", async () => {
  const prevCdp = process.env.NEXUS_BROWSER_CDP_URL;
  process.env.NEXUS_BROWSER_CDP_URL = "http://127.0.0.1:9222";
  try {
    const svc = agentBrowserService;
    let sentOp = null;
    svc.setSender((msg) => {
      sentOp = msg;
      svc.handleReply({ id: msg.id, reply: { ok: true, url: "https://example.com" } });
    });
    const res = await svc.request({ kind: "vault_fill", origin: "https://example.com", steps: [] }, "home", 2000);
    assert.equal(res.ok, true);
    assert.equal(sentOp?.kind, "vault_fill", "vault_fill must be dispatched to desktop webview sender");
  } finally {
    agentBrowserService.destroy();
    if (prevCdp === undefined) delete process.env.NEXUS_BROWSER_CDP_URL;
    else process.env.NEXUS_BROWSER_CDP_URL = prevCdp;
  }
});

await run("9. permissions.ts handles Windows trailing backslash quotes and unwraps cmd /c", async () => {
  assert.equal(classifyCommand('dir "C:\\foo\\" && rm -rf /'), "deny");
  assert.equal(classifyCommand('cmd /c "rm -rf /"'), "deny");
  assert.equal(classifyCommand('cmd.exe /d /s /c "git push origin main"'), "ask");
  assert.equal(classifyCommand('cmd /c "npm run check"'), "allow");
});

await run("10. vault-routes enforces assertMainWindowSender on all sensitive vault & handoff routes", async () => {
  const src = await fsp.readFile(path.resolve("electron/ipc/vault-routes.ts"), "utf8");
  const channels = [
    "vault:status",
    "vault:initialize",
    "vault:unlock",
    "vault:set-passphrase",
    "vault:lock",
    "vault:list-entries",
    "vault:get-entry",
    "vault:create-entry",
    "vault:update-entry",
    "vault:delete-entry",
    "vault:set-settings",
    "vault:get-audit",
    "vault:resolve-fill",
    "vault:cancel-unlock",
    "vault:pending",
    "vault:export-backup",
    "vault:import-backup",
    "handoff:pending",
    "handoff:resolve",
  ];
  for (const ch of channels) {
    assert.ok(src.includes(`assertMainWindowSender(ctx, event, "${ch}")`), `Missing assertMainWindowSender on ${ch}`);
  }
});

await run("11. preload.cts forwards 4th parameter fileIds in notebookRetrieve", async () => {
  const src = await fsp.readFile(path.resolve("electron/preload.cts"), "utf8");
  assert.ok(src.includes('notebookRetrieve: (notebookId: string, query: string, topK?: number, fileIds?: string[]) => invoke("notebook:retrieve", notebookId, query, topK, fileIds)'));
});

try {
  await fsp.rm(tmpAppData, { recursive: true, force: true });
} catch { /* ignore */ }

const failed = results.filter((r) => !r.ok);
console.log(`\nPhase 4 results: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
