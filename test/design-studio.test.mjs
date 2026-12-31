// Unit & integration tests for Nexus Design Studio (built-in Figma clone):
// - Removal of external Figma plugin & legacy store migration
// - Built-in Design Studio registration, defaultConnected & explicit opt-out
// - Pure-Node vector document engine (auto-layout, tokens, batch ops, SVG)
// - End-to-end mcp__design__* agent tool suite
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { mkdirScratch } from "./helpers/scratch.mjs";

const scratch = await mkdirScratch("nexus-design-studio-");
const appDataDir = path.join(scratch, "appdata");
const workspaceDir = path.join(scratch, "workspace");
process.env.APPDATA = appDataDir;
await mkdir(workspaceDir, { recursive: true });

// Seed legacy Figma state before importing store.ts to verify auto-migration.
const legacyStoreDir = path.join(appDataDir, "nexus");
await mkdir(legacyStoreDir, { recursive: true });
await writeFile(
  path.join(legacyStoreDir, "nexus-state.json"),
  JSON.stringify(
    {
      projects: [],
      providers: [],
      connectedApps: { figma: { connected: true }, word: { connected: true } },
      mcpServers: [
        {
          id: "app-mcp-figma",
          name: "figma",
          enabled: true,
          transport: "http",
          url: "https://mcp.figma.com/mcp",
        },
        {
          id: "app-mcp-notion",
          name: "notion",
          enabled: false,
          transport: "stdio",
          command: "npx",
          args: ["-y", "@notionhq/notion-mcp-server"],
        },
      ],
    },
    null,
    2
  ),
  "utf8"
);

const {
  getAppExternalMcpSpec,
} = await import("../dist-electron/app-mcp-presets.js");
const {
  getDesktopAppDefinition,
  listDesktopAppsStatus,
} = await import("../dist-electron/desktop-apps-service.js");
const {
  getConnectedApps,
  listMcpServers,
  setConnectedApp,
} = await import("../dist-electron/store.js");
const {
  createEmptyDesignDocument,
  addFrame,
  applyNodeOperations,
  resolveTokenColor,
  resolveTokenFont,
  summarizeDesignDocument,
  renderFrameToSvg,
  renderPageToSvg,
  upsertPage,
  findNodeById,
} = await import("../dist-electron/design-studio-ops.js");
const {
  createAppPluginMcpTools,
} = await import("../dist-electron/app-plugins-mcp.js");

test("1. External Figma plugin is removed and legacy state is migrated out on load", async () => {
  assert.equal(getAppExternalMcpSpec("figma"), undefined);
  assert.equal(getDesktopAppDefinition("figma"), undefined);

  const connected = await getConnectedApps();
  assert.equal(connected.figma, undefined, "legacy connectedApps.figma should be stripped");
  assert.equal(connected.word?.connected, true, "other connected apps must be preserved");

  const servers = await listMcpServers();
  assert.equal(
    servers.find((s) => s.id === "app-mcp-figma"),
    undefined,
    "legacy app-mcp-figma server should be stripped"
  );
  assert.ok(
    servers.find((s) => s.id === "app-mcp-notion"),
    "other MCP servers must be preserved"
  );
});

test("2. Built-in Design Studio is registered, defaultConnected, and can be toggled off", async () => {
  const def = getDesktopAppDefinition("design");
  assert.ok(def, "design definition should exist");
  assert.equal(def.builtin, true);
  assert.equal(def.defaultConnected, true);

  const initialStatuses = await listDesktopAppsStatus({ connected: {}, mcpServers: [] });
  const initialDesign = initialStatuses.find((s) => s.id === "design");
  assert.ok(initialDesign);
  assert.equal(initialDesign.installed, true);
  assert.equal(initialDesign.connected, true, "should default to connected");

  await setConnectedApp("design", false);
  const afterOff = await getConnectedApps();
  assert.equal(afterOff.design?.connected, false, "explicit opt-out must persist connected: false");

  const offStatuses = await listDesktopAppsStatus({ connected: afterOff, mcpServers: [] });
  assert.equal(offStatuses.find((s) => s.id === "design")?.connected, false);

  await setConnectedApp("design", true);
  const onStatuses = await listDesktopAppsStatus({ connected: await getConnectedApps(), mcpServers: [] });
  assert.equal(onStatuses.find((s) => s.id === "design")?.connected, true);
});

test("3. Design Studio engine handles auto-layout, tokens, batch ops, and SVG rendering", () => {
  const doc = createEmptyDesignDocument("Banking App", {
    pageName: "Onboarding",
    background: "#0A0E17",
    tokens: { colors: { primary: "#5B6CFF", accent: "#14B8A6", surface: "#141B2D" } },
  });

  // Token resolution syntaxes
  assert.equal(resolveTokenColor("$primary", doc.tokens), "#5B6CFF");
  assert.equal(resolveTokenColor("var(--accent)", doc.tokens), "#14B8A6");
  assert.equal(resolveTokenColor("{colors.surface}", doc.tokens), "#141B2D");
  assert.equal(resolveTokenColor("#FFFFFF", doc.tokens), "#FFFFFF");
  assert.match(resolveTokenFont("$sans", doc.tokens), /Inter/);

  // Auto-layout 8 mobile frames with zero horizontal overlap
  const frames = [];
  for (let i = 0; i < 8; i++) {
    const { frame } = addFrame(doc, {
      name: `Screen ${i + 1}`,
      preset: "mobile",
      fill: {
        type: "linear",
        angle: 135,
        stops: [
          { offset: 0, color: "$surface" },
          { offset: 1, color: "#0B1020" },
        ],
      },
      radius: 28,
      clipContent: true,
      shadow: { x: 0, y: 16, blur: 32, color: "rgba(0,0,0,0.45)" },
      children: [
        {
          id: `hero-${i}`,
          type: "rect",
          name: "Hero Card",
          x: 20,
          y: 80,
          width: 350,
          height: 160,
          radius: [20, 20, 8, 8],
          fill: "$primary",
        },
        {
          id: `title-${i}`,
          type: "text",
          name: "Heading",
          x: 24,
          y: 270,
          width: 342,
          height: 80,
          text: `Welcome\nScreen ${i + 1}`,
          fontSize: 28,
          fontWeight: 700,
          color: "#F8FAFC",
        },
        {
          id: `icon-${i}`,
          type: "path",
          name: "Checkmark",
          x: 24,
          y: 360,
          width: 24,
          height: 24,
          d: "M4 12 L10 18 L20 6",
          stroke: "var(--accent)",
          strokeWidth: 2.5,
        },
      ],
    });
    frames.push(frame);
  }

  for (let i = 1; i < frames.length; i++) {
    const prevRight = frames[i - 1].x + frames[i - 1].width;
    assert.ok(frames[i].x >= prevRight + 80, `frame ${i} should not overlap frame ${i - 1}`);
  }

  // Batch operations: add, update, duplicate, reorder, delete
  const batch = applyNodeOperations(doc, undefined, [
    {
      op: "add",
      parentId: frames[0].id,
      node: { id: "cta-0", type: "rect", name: "CTA", x: 24, y: 740, width: 342, height: 52, radius: 14, fill: "$accent" },
    },
    { op: "update", nodeId: "title-0", patch: { text: "Hello\nNexus" } },
    { op: "duplicate", nodeId: "cta-0", offsetX: 0, offsetY: -64 },
    { op: "reorder", nodeId: "cta-0", index: 0 },
    { op: "delete", nodeId: "hero-7" },
  ]);
  assert.equal(batch.errors.length, 0, `unexpected batch errors: ${batch.errors.join(", ")}`);
  assert.equal(findNodeById(doc, "hero-7"), null);
  assert.equal(findNodeById(doc, "title-0")?.node.text, "Hello\nNexus");

  // Summary & SVG compilation
  const summary = summarizeDesignDocument(doc, { includeChildren: false });
  assert.equal(summary.pages[0].frames.length, 8);

  const frameSvg = renderFrameToSvg(doc, frames[0]);
  assert.match(frameSvg, /<svg[^>]+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(frameSvg, /<linearGradient/);
  assert.match(frameSvg, /<filter/);
  assert.match(frameSvg, /<clipPath/);
  assert.match(frameSvg, /<path/);
  assert.match(frameSvg, /Hello/);
  assert.match(frameSvg, /Nexus/);
  assert.match(frameSvg, /#14B8A6/);

  const page = upsertPage(doc, { name: "Components", background: "#111827" });
  assert.equal(doc.pages.length, 2);
  assert.equal(page.name, "Components");

  const pageSvg = renderPageToSvg(doc, doc.pages[0]);
  assert.match(pageSvg, /Hello/);
  assert.match(pageSvg, /Nexus/);
  assert.match(pageSvg, /Screen 2/);
  assert.match(pageSvg, /Screen 8/);
});

test("4. End-to-end mcp__design__* agent tools create, edit, export, and delete a design", async () => {
  const tools = createAppPluginMcpTools({
    sessionId: "sess-design-e2e",
    projectRoot: workspaceDir,
    mode: "home",
    connectedAppIds: ["design"],
    fullAccess: true,
  });

  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const expectedTools = [
    "mcp__design__create_document",
    "mcp__design__open_document",
    "mcp__design__get_document",
    "mcp__design__set_tokens",
    "mcp__design__upsert_page",
    "mcp__design__add_frame",
    "mcp__design__batch_nodes",
    "mcp__design__update_node",
    "mcp__design__delete_node",
    "mcp__design__export_svg",
    "mcp__design__delete_document",
  ];
  for (const name of expectedTools) {
    assert.ok(byName[name], `missing tool ${name}`);
  }

  const created = JSON.parse(
    await byName.mcp__design__create_document.execute({
      name: "Habits App",
      page_name: "Flows",
      tokens: { colors: { primary: "#8B5CF6" } },
    })
  );
  assert.equal(created.ok, true);
  assert.ok(created.resource_id);

  const tokensRes = JSON.parse(
    await byName.mcp__design__set_tokens.execute({
      resource_id: created.resource_id,
      colors: { accent: "#22C55E" },
    })
  );
  assert.equal(tokensRes.ok, true);
  assert.equal(tokensRes.tokens.colors.accent, "#22C55E");

  const pageRes = JSON.parse(
    await byName.mcp__design__upsert_page.execute({
      resource_id: created.resource_id,
      name: "Marketing",
      background: "#0F172A",
    })
  );
  assert.equal(pageRes.ok, true);

  const frameRes = JSON.parse(
    await byName.mcp__design__add_frame.execute({
      resource_id: created.resource_id,
      page_id: pageRes.pageId,
      name: "Landing",
      preset: "mobile",
      fill: "#0B0F17",
      children: [
        { id: "headline", type: "text", name: "Headline", x: 24, y: 80, width: 342, height: 60, text: "Build habits", fontSize: 32, color: "#FFFFFF" },
        { id: "btn", type: "rect", name: "Button", x: 24, y: 740, width: 342, height: 52, radius: 12, fill: "$primary" },
      ],
    })
  );
  assert.equal(frameRes.ok, true);
  assert.equal(frameRes.childCount, 2);

  const batchRes = JSON.parse(
    await byName.mcp__design__batch_nodes.execute({
      resource_id: created.resource_id,
      page_id: pageRes.pageId,
      operations: [
        { op: "add", parentId: frameRes.frameId, node: { id: "badge", type: "ellipse", name: "Badge", x: 24, y: 36, width: 16, height: 16, fill: "$accent" } },
      ],
    })
  );
  assert.equal(batchRes.ok, true);

  const updRes = JSON.parse(
    await byName.mcp__design__update_node.execute({
      resource_id: created.resource_id,
      node_id: "headline",
      patch: { text: "Build lasting habits" },
    })
  );
  assert.equal(updRes.ok, true);

  const delNodeRes = JSON.parse(
    await byName.mcp__design__delete_node.execute({
      resource_id: created.resource_id,
      node_id: "badge",
    })
  );
  assert.equal(delNodeRes.ok, true);

  const summary = JSON.parse(
    await byName.mcp__design__get_document.execute({
      resource_id: created.resource_id,
      frame_id: frameRes.frameId,
    })
  );
  assert.ok(JSON.stringify(summary).includes("Build lasting habits"));

  // Inline SVG export
  const inlineSvg = await byName.mcp__design__export_svg.execute({
    resource_id: created.resource_id,
    frame_id: frameRes.frameId,
  });
  assert.match(inlineSvg, /<svg/);
  assert.match(inlineSvg, /Build lasting/);
  assert.match(inlineSvg, /habits/);
  assert.match(inlineSvg, /#8B5CF6/);

  // File SVG export
  const fileExport = JSON.parse(
    await byName.mcp__design__export_svg.execute({
      resource_id: created.resource_id,
      frame_id: frameRes.frameId,
      output_path: "exports/landing.svg",
    })
  );
  assert.equal(fileExport.ok, true);
  const diskSvg = await readFile(fileExport.path, "utf8");
  assert.match(diskSvg, /Build lasting/);
  assert.match(diskSvg, /habits/);

  // Close / delete document from session
  const closed = await byName.mcp__design__delete_document.execute({
    resource_id: created.resource_id,
  });
  assert.match(closed, /Closed|removed/i);
});

test.after(async () => {
  await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
});
