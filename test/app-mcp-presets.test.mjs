// Tests for external MCP presets for desktop app plugins (Notion,
// GitHub, Slack, Discord, Postman, Docker, Zotero, Blender) plus store
// round-trip and MCP task-routing gating.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { rm } from "node:fs/promises";
import { mkdirScratch } from "./helpers/scratch.mjs";

const scratch = await mkdirScratch("nexus-app-mcp-presets-");
process.env.APPDATA = path.join(scratch, "appdata");

const {
  APP_EXTERNAL_MCP_SPECS,
  DEFAULT_SECRET_MASK,
  buildMcpServerFromPreset,
  findMatchingMcpServer,
  getAppExternalMcpPreset,
  getAppExternalMcpSpec,
  inferPresetIdForServer,
  isMcpServerConfiguredForApp,
  promptMatchesEnabledMcp,
  resolveExternalMcpStatus,
} = await import("../dist-electron/app-mcp-presets.js");
const { shouldSkipMcpForTask } = await import("../dist-electron/task-routing.js");
const { buildConnectedAppsPrompt, listDesktopAppsStatus } = await import("../dist-electron/desktop-apps-service.js");
const { listMcpServers, upsertMcpServer, SECRET_MASK } = await import("../dist-electron/store.js");

test("1. All 8 external MCP desktop apps expose valid presets and Figma is removed", () => {
  const expected = ["notion", "github-desktop", "slack", "discord", "postman", "docker", "zotero", "blender"];
  for (const appId of expected) {
    const spec = getAppExternalMcpSpec(appId);
    assert.ok(spec, `missing MCP spec for ${appId}`);
    assert.ok(spec.presets.length >= 1, `${appId} should have at least one preset`);
    const defPreset = getAppExternalMcpPreset(appId);
    assert.equal(defPreset.id, spec.defaultPresetId);
  }
  assert.equal(Object.keys(APP_EXTERNAL_MCP_SPECS).length, 8);
  assert.equal(DEFAULT_SECRET_MASK, SECRET_MASK);
  assert.equal(getAppExternalMcpSpec("figma"), undefined);
  assert.equal(getAppExternalMcpSpec("notion").presets.length >= 1, true);
  assert.equal(getAppExternalMcpSpec("docker").defaultPresetId, "docker-mcp-gateway");
});

test("2. buildMcpServerFromPreset handles Bearer prefix deduplication and preserves masked secrets", () => {
  const remote = buildMcpServerFromPreset({
    appId: "postman",
    presetId: "remote-official",
    fieldValues: { Authorization: "Bearer PMAK-secret123" },
    enabled: true,
    secretMask: SECRET_MASK,
  });
  assert.equal(remote.id, "app-mcp-postman");
  assert.equal(remote.name, "postman");
  assert.equal(remote.transport, "http");
  assert.equal(remote.headers.Authorization, "Bearer PMAK-secret123", "must not double-prefix Bearer");

  // Round-tripping SECRET_MASK preserves the stored token
  const preserved = buildMcpServerFromPreset({
    appId: "postman",
    presetId: "remote-official",
    fieldValues: { Authorization: SECRET_MASK },
    existing: remote,
    enabled: true,
    secretMask: SECRET_MASK,
  });
  assert.equal(preserved.headers.Authorization, "Bearer PMAK-secret123");

  // Blank value on a previously saved field also preserves the stored token
  const preservedBlank = buildMcpServerFromPreset({
    appId: "postman",
    presetId: "remote-official",
    fieldValues: { Authorization: "" },
    existing: remote,
    enabled: true,
    secretMask: SECRET_MASK,
  });
  assert.equal(preservedBlank.headers.Authorization, "Bearer PMAK-secret123");

  // Raw token without prefix gets prefixed properly
  const rawToken = buildMcpServerFromPreset({
    appId: "postman",
    presetId: "remote-official",
    fieldValues: { Authorization: "PMAK-abc123" },
  });
  assert.equal(rawToken.headers.Authorization, "Bearer PMAK-abc123");

  // Stdio env vars + overrides
  const notion = buildMcpServerFromPreset({
    appId: "notion",
    presetId: "stdio-token",
    fieldValues: { NOTION_TOKEN: "ntn_live" },
  });
  assert.equal(notion.transport, "stdio");
  assert.equal(notion.command, "npx");
  assert.equal(notion.env.NOTION_TOKEN, "ntn_live");
  assert.equal(inferPresetIdForServer("notion", notion), "stdio-token");
  assert.equal(isMcpServerConfiguredForApp("notion", notion), true);
  assert.equal(isMcpServerConfiguredForApp("notion", { ...notion, env: {} }), false);
});

test("3. resolveExternalMcpStatus and findMatchingMcpServer support managed and custom servers", () => {
  const customPostman = {
    id: "user_custom_1",
    name: "my-postman-mcp",
    enabled: true,
    transport: "http",
    url: "https://mcp.postman.com/mcp",
  };
  const match = findMatchingMcpServer("postman", [customPostman]);
  assert.ok(match);
  assert.equal(match.matchedCustom, true);

  const status = resolveExternalMcpStatus("postman", [customPostman]);
  assert.equal(status.configured, true);
  assert.equal(status.enabled, true);
  assert.equal(status.matchedCustomServer, true);
  assert.equal(status.serverName, "my-postman-mcp");

  // Managed unconfigured server reports configured=false
  const unconfigured = resolveExternalMcpStatus("slack", []);
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.enabled, false);
  assert.equal(unconfigured.requiresAuth, true);
});

test("4. promptMatchesEnabledMcp and shouldSkipMcpForTask keep MCP for enabled external apps", () => {
  const dockerServer = buildMcpServerFromPreset({ appId: "docker", presetId: "docker-mcp-gateway", enabled: true });
  const notionServer = buildMcpServerFromPreset({
    appId: "notion",
    presetId: "stdio-token",
    fieldValues: { NOTION_TOKEN: "ntn_live" },
    enabled: true,
  });
  const disabledSlack = buildMcpServerFromPreset({
    appId: "slack",
    presetId: "stdio-token",
    fieldValues: { SLACK_BOT_TOKEN: "xoxb-x" },
    enabled: false,
  });

  assert.equal(promptMatchesEnabledMcp("Check running containers", [dockerServer]), true);
  assert.equal(promptMatchesEnabledMcp("Read my Notion page", [notionServer]), true);
  assert.equal(promptMatchesEnabledMcp("Send a Slack message", [disabledSlack]), false);
  assert.equal(promptMatchesEnabledMcp("Summarize this text", [dockerServer]), false);

  assert.equal(shouldSkipMcpForTask("Build a Dockerfile and inspect docker containers"), false);
  assert.equal(shouldSkipMcpForTask("Create a Word document (.docx) about Q3 results"), true);
});

test("5. Store round-trip persists managed app MCP servers and surfaces them in listDesktopAppsStatus", async () => {
  const postmanServer = buildMcpServerFromPreset({
    appId: "postman",
    presetId: "remote-official",
    fieldValues: { Authorization: "PMAK_store_test" },
    enabled: true,
    secretMask: SECRET_MASK,
  });
  await upsertMcpServer(postmanServer);

  const saved = await listMcpServers();
  const storedPostman = saved.find((s) => s.id === "app-mcp-postman");
  assert.ok(storedPostman);
  assert.equal(storedPostman.enabled, true);
  assert.equal(storedPostman.headers.Authorization, "Bearer PMAK_store_test");

  // Disconnecting toggles enabled=false without losing stored credentials
  await upsertMcpServer({ ...storedPostman, enabled: false });
  const afterDisable = (await listMcpServers()).find((s) => s.id === "app-mcp-postman");
  assert.equal(afterDisable.enabled, false);
  assert.equal(afterDisable.headers.Authorization, "Bearer PMAK_store_test");

  // Re-enabling keeps credentials intact
  await upsertMcpServer({ ...afterDisable, enabled: true });
  const afterEnable = (await listMcpServers()).find((s) => s.id === "app-mcp-postman");
  assert.equal(afterEnable.enabled, true);
  assert.equal(afterEnable.headers.Authorization, "Bearer PMAK_store_test");

  // listDesktopAppsStatus exposes renderer-safe externalMcp without secret values
  const statuses = await listDesktopAppsStatus({
    connected: { postman: { connected: true } },
    mcpServers: await listMcpServers(),
  });
  const postmanStatus = statuses.find((s) => s.id === "postman");
  assert.ok(postmanStatus.externalMcp);
  assert.equal(postmanStatus.externalMcp.configured, true);
  assert.equal(postmanStatus.externalMcp.enabled, true);
  assert.equal(postmanStatus.externalMcp.presetId, "remote-official");
  assert.ok(!JSON.stringify(postmanStatus).includes("PMAK_store_test"), "must never leak raw secrets in status");
});

test("6. buildConnectedAppsPrompt reports built-in Design Studio and external MCP app status", async () => {
  const stdioNotion = buildMcpServerFromPreset({
    appId: "notion",
    presetId: "stdio-token",
    fieldValues: { NOTION_TOKEN: "ntn_test" },
    enabled: true,
    secretMask: SECRET_MASK,
  });
  const statuses = await listDesktopAppsStatus({
    connected: { design: { connected: true }, notion: { connected: true } },
    mcpServers: [stdioNotion],
  });

  const livePrompt = buildConnectedAppsPrompt(statuses, {
    activeMcpServers: ["notion"],
    activeMcpToolsByServer: {
      notion: ["mcp__notion__search", "mcp__notion__get_page"],
    },
  });
  assert.match(livePrompt, /Design Studio.*mcp__design__/i);
  assert.match(livePrompt, /mcp__notion__\*/i);
  assert.doesNotMatch(livePrompt, /mcp__figma__|figma\.com|do NOT log into Figma/i);

  const missingPrompt = buildConnectedAppsPrompt(statuses, {
    activeMcpServers: [],
    activeMcpToolsByServer: {},
  });
  assert.match(missingPrompt, /Notion/i);
  assert.doesNotMatch(missingPrompt, /do NOT log into Figma/i);
});

test.after(async () => {
  await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
});
