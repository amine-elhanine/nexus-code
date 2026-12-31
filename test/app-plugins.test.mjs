// App plugins end-to-end: document ops (pptx/docx/xlsx), session resources,
// and MCP-style tools (mcp__presentations__*, mcp__documents__*, …).
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.error(`  ✗ ${name}`);
    console.error(error);
    failed++;
  }
}

const root = await mkdirScratch("nexus-app-plugins-");
// Isolate persisted state + imports dir before importing store-backed modules.
const appData = path.join(root, "appdata");
const importsDir = path.join(root, "imports");
await fs.mkdir(appData, { recursive: true });
process.env.APPDATA = appData;
process.env.HOME = root;
process.env.USERPROFILE = root;
process.env.XDG_CONFIG_HOME = path.join(root, ".config");
process.env.NEXUS_DOCUMENT_IMPORTS_DIR = importsDir;

const PptxGenJS = (await import("pptxgenjs")).default;
const docx = await import("docx");
const ExcelJS = (await import("exceljs")).default;
const ops = await import("../dist-electron/document-ops.js");
const resources = await import("../dist-electron/app-resources-service.js");
const mcp = await import("../dist-electron/app-plugins-mcp.js");
const desktopApps = await import("../dist-electron/desktop-apps-service.js");
const store = await import("../dist-electron/store.js");
const { isDeepStrictEqual } = await import("node:util");

// ── Fixtures ───────────────────────────────────────────────────────────────
const pptxPath = path.join(root, "Quarterly Review.pptx");
{
  const deck = new PptxGenJS();
  deck.layout = "LAYOUT_WIDE";
  const s1 = deck.addSlide();
  s1.addText("Quarterly Review", { x: 0.5, y: 0.5, w: 9, h: 1, fontSize: 32 });
  s1.addText("Prepared for the board", { x: 0.5, y: 1.6, w: 9, h: 0.6 });
  s1.addNotes("Welcome everyone and set the agenda.");
  const s2 = deck.addSlide();
  s2.addText("Results", { x: 0.5, y: 0.5, w: 9, h: 1, fontSize: 28 });
  s2.addText("Revenue grew 25% year over year", { x: 0.5, y: 1.6, w: 9, h: 0.6 });
  s2.addNotes("Highlight the growth drivers.");
  const s3 = deck.addSlide();
  s3.addText("Thank you", { x: 0.5, y: 0.5, w: 9, h: 1, fontSize: 32 });
  await deck.writeFile({ fileName: pptxPath });
}

const docxPath = path.join(root, "Proposal.docx");
{
  const doc = new docx.Document({
    sections: [{
      children: [
        new docx.Paragraph({ text: "Project Proposal", heading: docx.HeadingLevel.HEADING_1 }),
        new docx.Paragraph({ text: "The project starts in January with a budget of 50000." }),
        new docx.Paragraph({ text: "Deliverables include a report and a presentation." }),
      ],
    }],
  });
  const buffer = await docx.Packer.toBuffer(doc);
  await fs.writeFile(docxPath, buffer);
}

const xlsxPath = path.join(root, "Budget.xlsx");
{
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Budget");
  ws.addRow(["Item", "Cost", "Status"]);
  ws.addRow(["Design", 1200, "Approved"]);
  ws.addRow(["Development", 4800, "Pending"]);
  ws.addRow(["Testing", 900, "Pending"]);
  const summary = wb.addWorksheet("Summary");
  summary.addRow(["Metric", "Value"]);
  summary.addRow(["Total", 6900]);
  await wb.xlsx.writeFile(xlsxPath);
}

const csvPath = path.join(root, "Notes.csv");
await fs.writeFile(csvPath, "Name,Role\nAlice,Lead\nBob,Engineer\n", "utf8");

// Minimal valid single-page PDF with Helvetica text (same pattern as notebook-parse.test.mjs).
function minimalPdf(lines) {
  const objects = [];
  const content = `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map((l) => `(${l}) Tj T*`).join(" ")} ET`;
  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj");
  objects.push("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj");
  objects.push("4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj");
  objects.push(`3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 4 0 R >> >> >>\nendobj`);
  objects.push(`5 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj`);
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj + "\n";
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, "latin1");
}

const pdfPath = path.join(root, "Report.pdf");
await fs.writeFile(pdfPath, minimalPdf(["Nexus PDF Report", "Quarterly revenue is 42 dollars."]));

const vaultDir = path.join(root, "MyVault");
await fs.mkdir(path.join(vaultDir, "Projects"), { recursive: true });
await fs.writeFile(path.join(vaultDir, "Welcome.md"), "# Welcome\n\nThis vault tracks Nexus plugins.", "utf8");
await fs.writeFile(path.join(vaultDir, "Projects", "Roadmap.md"), "# Roadmap\n\n- Ship app plugins\n- Add MCP tools", "utf8");
{
  const configPath = desktopApps.obsidianConfigFile(process.platform, process.env);
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, JSON.stringify({ vaults: { main: { path: vaultDir, ts: 1, open: true } } }), "utf8");
}

// Ops tests mutate their own copies so the resource/MCP tests below see pristine fixtures.
const opsPptxPath = path.join(root, "ops-review.pptx");
const opsDocxPath = path.join(root, "ops-proposal.docx");
const opsXlsxPath = path.join(root, "ops-budget.xlsx");
const opsCsvPath = path.join(root, "ops-notes.csv");
await fs.copyFile(pptxPath, opsPptxPath);
await fs.copyFile(docxPath, opsDocxPath);
await fs.copyFile(xlsxPath, opsXlsxPath);
await fs.copyFile(csvPath, opsCsvPath);

function toolByName(tools, name) {
  const found = tools.find((tool) => tool.name === name);
  assert.ok(found, `missing tool ${name} (have ${tools.map((t) => t.name).join(", ")})`);
  return found;
}
const run = (tools, name, args = {}) => toolByName(tools, name).execute(args);

// ── Document ops ───────────────────────────────────────────────────────────
await test("pptx: inspect slides/notes, replace text, delete a slide", async () => {
  const info = await ops.inspectPptx(opsPptxPath);
  assert.equal(info.slideCount, 3);
  assert.equal(info.slides[0].title, "Quarterly Review");
  assert.ok(info.slides[0].notes.join(" ").includes("agenda"));
  assert.ok(info.slides[1].paragraphs.join(" ").includes("Revenue grew 25%"));

  const updated = await ops.updatePptxText(opsPptxPath, { find: "Revenue grew 25%", replace: "Revenue grew 30%" });
  assert.equal(updated.replacements, 1);
  assert.deepEqual(updated.slides, [2]);
  const afterUpdate = await ops.inspectPptx(opsPptxPath);
  assert.ok(afterUpdate.slides[1].paragraphs.join(" ").includes("Revenue grew 30%"));

  const deleted = await ops.deletePptxSlide(opsPptxPath, 3);
  assert.equal(deleted.slideCount, 2);
  const afterDelete = await ops.inspectPptx(opsPptxPath);
  assert.equal(afterDelete.slideCount, 2);
  assert.equal(afterDelete.slides[1].title, "Results");
  await assert.rejects(() => ops.deletePptxSlide(opsPptxPath, 9), /out of range/);
});

await test("docx: inspect paragraphs, replace text, append paragraphs + headings", async () => {
  const info = await ops.inspectDocx(opsDocxPath);
  assert.equal(info.paragraphs.length, 3);
  assert.equal(info.paragraphs[0].text, "Project Proposal");
  assert.equal(info.paragraphs[0].style, "Heading1");

  const replaced = await ops.replaceDocxText(opsDocxPath, { find: "50000", replace: "65000" });
  assert.equal(replaced.replacements, 1);

  const appended = await ops.appendDocxText(opsDocxPath, { text: "## Next Steps\n- Approve budget\nKick-off on Monday" });
  assert.equal(appended.paragraphsAdded, 3);

  const after = await ops.inspectDocx(opsDocxPath);
  const all = after.text;
  assert.ok(all.includes("budget of 65000"));
  assert.ok(!all.includes("50000"));
  assert.ok(all.includes("Next Steps"));
  assert.ok(all.includes("• Approve budget"));
  assert.ok(all.includes("Kick-off on Monday"));
  assert.ok(after.paragraphs.some((p) => p.style === "Heading2"));
});

await test("xlsx/csv: inspect, update a cell, delete a row", async () => {
  const info = await ops.inspectSpreadsheet(opsXlsxPath);
  assert.deepEqual(info.sheetNames, ["Budget", "Summary"]);
  assert.equal(info.sheets[0].name, "Budget");
  assert.deepEqual(info.sheets[0].rows[1], ["Design", 1200, "Approved"]);

  const updated = await ops.updateXlsxCell(opsXlsxPath, { sheet: "Budget", cell: "C3", value: "Approved" });
  assert.equal(updated.previous, "Pending");
  const deleted = await ops.deleteXlsxRow(opsXlsxPath, { sheet: "Budget", row: 4 });
  assert.equal(deleted.rowCount, 3);

  const after = await ops.inspectSpreadsheet(opsXlsxPath, { sheet: "Budget" });
  assert.equal(after.sheets[0].rows.length, 3);
  assert.deepEqual(after.sheets[0].rows[2], ["Development", 4800, "Approved"]);
  const summary = await ops.inspectSpreadsheet(opsXlsxPath, { sheet: "Summary" });
  assert.equal(summary.sheets[0].rows[1][1], 6900, "other sheets untouched");

  const csvBefore = await ops.inspectSpreadsheet(opsCsvPath);
  assert.equal(csvBefore.sheets[0].rowCount, 3);
  await ops.updateXlsxCell(opsCsvPath, { cell: "B2", value: "Manager" });
  await ops.deleteXlsxRow(opsCsvPath, { row: 3 });
  const csvAfter = await ops.inspectSpreadsheet(opsCsvPath);
  assert.equal(csvAfter.sheets[0].rowCount, 2);
  assert.equal(csvAfter.sheets[0].rows[1][1], "Manager");
});

// ── Session resources + MCP tools ──────────────────────────────────────────
const sessionId = "session-app-plugins";
const allConnected = ["powerpoint", "word", "excel", "obsidian", "pdf"];

await test("session resources: import copy, read, active selection, delete keeps original", async () => {
  const opened = await resources.openAppResourceFromPath({
    appId: "powerpoint",
    sessionId,
    sourcePath: pptxPath,
    workspaceRoot: root,
  });
  assert.equal(opened.appId, "powerpoint");
  assert.equal(opened.imported, true);
  assert.ok(resources.isPathInside(importsDir, opened.storedPath), "working copy lives in document-imports");
  assert.notEqual(path.resolve(opened.storedPath), path.resolve(pptxPath));
  const originalBytes = await fs.readFile(pptxPath);
  const copyBytes = await fs.readFile(opened.storedPath);
  assert.ok(originalBytes.equals(copyBytes));

  const list = await resources.listAppResources(sessionId, "powerpoint");
  assert.equal(list.length, 1);
  assert.equal(list[0].active, true);

  const read = await resources.readAppResourceFile(sessionId, opened.id);
  assert.equal(read.mime, "application/vnd.openxmlformats-officedocument.presentationml.presentation");
  assert.equal(Buffer.from(read.base64, "base64").equals(copyBytes), true);

  // Reopening the same source reuses the record.
  const reopened = await resources.openAppResourceFromPath({ appId: "powerpoint", sessionId, sourcePath: pptxPath });
  assert.equal(reopened.id, opened.id);
  assert.equal((await resources.listAppResources(sessionId, "powerpoint")).length, 1);

  // Session isolation.
  assert.deepEqual(await resources.listAppResources("other-session"), []);
});

await test("MCP presentations tools: get_view, update_text, delete_slide, beforeEdit gate", async () => {
  const tools = mcp.createAppPluginMcpTools({
    projectRoot: root,
    sessionId,
    connectedAppIds: allConnected,
  });
  for (const expected of [
    "mcp__presentations__get_view",
    "mcp__presentations__update_text",
    "mcp__presentations__delete_slide",
    "mcp__documents__get_view",
    "mcp__spreadsheets__update_cell",
    "mcp__notes__search",
  ]) {
    assert.ok(tools.some((tool) => tool.name === expected), `missing ${expected}`);
  }

  const view = await run(tools, "mcp__presentations__get_view");
  assert.ok(view.includes("Quarterly Review"));
  assert.ok(view.includes("Revenue grew 25%"), view);
  assert.ok(view.includes("3 slides"), view);
  // Models sometimes pass the session id (from the imports path) as resource_id.
  const wrongIdView = await run(tools, "mcp__presentations__get_view", { resource_id: sessionId });
  assert.ok(wrongIdView.includes("Quarterly Review"), `unknown resource_id should fall back to active document: ${wrongIdView}`);
  const slideView = await run(tools, "mcp__presentations__get_view", { slide: 2 });
  assert.ok(slideView.includes("slide 2/3"));
  assert.ok(slideView.includes("Highlight the growth drivers"), "speaker notes included");

  const update = await run(tools, "mcp__presentations__update_text", {
    find: "Revenue grew 25%",
    replace: "Revenue grew 40%",
  });
  assert.ok(update.includes("replaced 1 occurrence"), update);
  const list = await resources.listAppResources(sessionId, "powerpoint");
  const storedPath = list[0].storedPath;
  assert.ok((await ops.inspectPptx(storedPath)).slides[1].paragraphs.join(" ").includes("Revenue grew 40%"));
  // The user's original file never changed.
  assert.ok((await ops.inspectPptx(pptxPath)).slides[1].paragraphs.join(" ").includes("Revenue grew 25%"));

  // Edit-approval gate blocks writes without touching the file.
  const gatedTools = mcp.createAppPluginMcpTools({
    projectRoot: root,
    sessionId,
    connectedAppIds: allConnected,
    beforeEdit: async () => "Edit denied by the user (test gate).",
  });
  const denied = await run(gatedTools, "mcp__presentations__delete_slide", { slide: 1 });
  assert.ok(denied.includes("Edit denied"), denied);
  assert.equal((await ops.inspectPptx(storedPath)).slideCount, 3);

  // Plan mode is read-only.
  const planTools = mcp.createAppPluginMcpTools({
    projectRoot: root,
    sessionId,
    readOnly: true,
    connectedAppIds: allConnected,
  });
  const blocked = await run(planTools, "mcp__presentations__delete_slide", { slide: 1 });
  assert.ok(blocked.includes("Plan mode is read-only"), blocked);

  const deleted = await run(tools, "mcp__presentations__delete_slide", { slide: 2 });
  assert.ok(deleted.includes("now has 2 slides"), deleted);
  assert.equal((await ops.inspectPptx(storedPath)).slideCount, 2);

  const closed = await run(tools, "mcp__presentations__delete_document");
  assert.ok(closed.includes("removed"), closed);
  assert.equal((await resources.listAppResources(sessionId, "powerpoint")).length, 0);
  await assert.rejects(() => fs.stat(storedPath), "working copy deleted");
  assert.ok((await fs.stat(pptxPath)).isFile(), "original file intact");
});

await test("MCP documents tools: open, get_view, update_text, append_text", async () => {
  const tools = mcp.createAppPluginMcpTools({ projectRoot: root, sessionId, connectedAppIds: allConnected });
  const opened = await run(tools, "mcp__documents__open_document", { path: "Proposal.docx" });
  assert.ok(opened.includes("Proposal.docx"), opened);
  assert.ok(opened.includes("3 paragraphs"), opened);

  const view = await run(tools, "mcp__documents__get_view");
  assert.ok(view.includes("Project Proposal"));
  assert.ok(view.includes("budget of 50000"));

  const updated = await run(tools, "mcp__documents__update_text", { find: "January", replace: "February" });
  assert.ok(updated.includes("replaced 1 occurrence"), updated);
  await run(tools, "mcp__documents__append_text", { text: "## Risks\nTimeline risk is low" });

  const after = await run(tools, "mcp__documents__get_view");
  assert.ok(after.includes("February"));
  assert.ok(after.includes("Timeline risk is low"));

  // Original fixture untouched (imported copy was edited).
  const original = await ops.inspectDocx(docxPath);
  assert.ok(original.text.includes("January"));
});

await test("MCP spreadsheets tools: open, get_view, update_cell, delete_row", async () => {
  const tools = mcp.createAppPluginMcpTools({ projectRoot: root, sessionId, connectedAppIds: allConnected });
  const opened = await run(tools, "mcp__spreadsheets__open_document", { path: "Budget.xlsx" });
  assert.ok(opened.includes("Budget.xlsx"), opened);
  assert.ok(opened.includes("Budget, Summary"), opened);

  const view = await run(tools, "mcp__spreadsheets__get_view", { max_rows: 10 });
  assert.ok(view.includes("Sheet \"Budget\"") || view.includes("sheet \"Budget\""), view);
  assert.ok(view.includes("Development"));
  assert.ok(view.includes("4800"));
  const summaryView = await run(tools, "mcp__spreadsheets__get_view", { sheet: "Summary" });
  assert.ok(summaryView.includes("6900"));

  const updated = await run(tools, "mcp__spreadsheets__update_cell", {
    sheet: "Budget",
    cell: "C3",
    value: "Approved",
  });
  assert.ok(updated.includes("Budget!C3"), updated);
  const deleted = await run(tools, "mcp__spreadsheets__delete_row", { sheet: "Budget", row: 4 });
  assert.ok(deleted.includes("Deleted row 4"), deleted);

  const stored = (await resources.listAppResources(sessionId, "excel"))[0].storedPath;
  const after = await ops.inspectSpreadsheet(stored, { sheet: "Budget" });
  assert.equal(after.sheets[0].rows.length, 3);
  assert.deepEqual(after.sheets[0].rows[2], ["Development", 4800, "Approved"]);
});

await test("MCP notes tools: open vault note, view, search, write, delete_note → vault trash", async () => {
  const tools = mcp.createAppPluginMcpTools({ projectRoot: root, sessionId, connectedAppIds: allConnected });
  const vaults = await run(tools, "mcp__notes__list_vaults");
  assert.ok(vaults.includes("MyVault"));

  const search = await run(tools, "mcp__notes__search", { query: "plugins" });
  assert.ok(search.includes("Welcome.md"), search);

  const opened = await run(tools, "mcp__notes__open_document", { title: "Welcome" });
  assert.ok(opened.includes("Welcome.md"), opened);
  const noteResource = (await resources.listAppResources(sessionId, "obsidian"))[0];
  assert.equal(noteResource.imported, false, "vault notes are edited in place");

  const view = await run(tools, "mcp__notes__get_view");
  assert.ok(view.includes("This vault tracks Nexus plugins."));

  const wrote = await run(tools, "mcp__notes__write", { content: "- Added via MCP", mode: "append" });
  assert.ok(wrote.includes("Appended to Obsidian note"), wrote);
  assert.ok((await fs.readFile(path.join(vaultDir, "Welcome.md"), "utf8")).includes("- Added via MCP"));

  const deleted = await run(tools, "mcp__notes__delete_note");
  assert.ok(deleted.includes(".trash"), deleted);
  await assert.rejects(() => fs.stat(path.join(vaultDir, "Welcome.md")), "note moved out of the vault");
  const trashEntries = await fs.readdir(path.join(vaultDir, ".trash"));
  assert.equal(trashEntries.length, 1);
  assert.ok(trashEntries[0].startsWith("Welcome-"));
  assert.equal((await resources.listAppResources(sessionId, "obsidian")).length, 0);
});

await test("MCP pdf tools: open, get_view (all/page), search, delete_document", async () => {
  assert.ok(resources.APP_PLUGIN_FILE_TYPES.pdf.extensions.includes(".pdf"));
  const tools = mcp.createAppPluginMcpTools({ projectRoot: root, sessionId, connectedAppIds: allConnected });
  for (const expected of [
    "mcp__pdf__open_document",
    "mcp__pdf__get_view",
    "mcp__pdf__search",
    "mcp__pdf__delete_document",
  ]) {
    assert.ok(tools.some((tool) => tool.name === expected), `missing ${expected}`);
  }

  const opened = await run(tools, "mcp__pdf__open_document", { path: "Report.pdf" });
  assert.ok(opened.includes("Report.pdf"), opened);
  assert.ok(opened.includes("1 page"), opened);

  const view = await run(tools, "mcp__pdf__get_view");
  assert.ok(view.includes("Nexus PDF Report"), view);
  assert.ok(view.includes("Quarterly revenue is 42 dollars"), view);

  const pageView = await run(tools, "mcp__pdf__get_view", { page: 1 });
  assert.ok(pageView.includes("Page 1/1"), pageView);
  const outOfRange = await run(tools, "mcp__pdf__get_view", { page: 5 });
  assert.ok(outOfRange.includes("out of range"), outOfRange);

  const search = await run(tools, "mcp__pdf__search", { query: "revenue" });
  assert.ok(search.includes("Page 1"), search);
  assert.ok(search.includes("Quarterly revenue"), search);
  const noHit = await run(tools, "mcp__pdf__search", { query: "nonexistent-term" });
  assert.ok(noHit.includes("No occurrences"), noHit);

  assert.equal((await resources.listAppResources(sessionId, "pdf")).length, 1);
  const closed = await run(tools, "mcp__pdf__delete_document");
  assert.ok(closed.includes("removed"), closed);
  assert.equal((await resources.listAppResources(sessionId, "pdf")).length, 0);
});

await test("open resources prompt lists active sidebar documents with MCP tools", async () => {
  const promptEmpty = resources.buildOpenResourcesPrompt([]);
  assert.equal(promptEmpty, "");
  const prompt = resources.buildOpenResourcesPrompt([
    {
      id: "res_x",
      appId: "word",
      sessionId,
      name: "Proposal.docx",
      originalPath: docxPath,
      storedPath: "C:\\imports\\Proposal.docx",
      imported: true,
      active: true,
      openedAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:00:00.000Z",
    },
  ]);
  assert.ok(prompt.includes("Open Documents in the Sidebar"));
  assert.ok(prompt.includes("MCP server `documents`"));
  assert.ok(prompt.includes("mcp__documents__get_view"));
  assert.ok(prompt.includes("(active in sidebar)"));
  assert.ok(prompt.includes("Proposal.docx"));
  assert.ok(prompt.includes("resource_id: res_x"), "prompt exposes the exact resource_id");
  assert.ok(prompt.includes("NEVER pass the session id"), "prompt warns against session-id resource_ids");
});

await test("connected apps prompt mentions the app plugin MCP servers", async () => {
  const statuses = await desktopApps.listDesktopAppsStatus({
    connected: { powerpoint: { connected: true }, obsidian: { connected: true } },
    platform: "win32",
    env: { ProgramFiles: "C:\\PF" },
    exists: () => false,
  });
  // Connected requires installed=true — force installed via a fake exists.
  const fake = await desktopApps.listDesktopAppsStatus({
    connected: { powerpoint: { connected: true }, obsidian: { connected: true } },
    platform: "win32",
    env: { ProgramFiles: "C:\\PF", LOCALAPPDATA: "C:\\AD" },
    exists: (candidate) => /POWERPNT\.EXE$/i.test(candidate) || /Obsidian\.exe$/i.test(candidate),
  });
  assert.ok(statuses.filter((app) => app.id !== "design").every((app) => !app.connected));
  assert.equal(statuses.find((app) => app.id === "design")?.connected, true, "built-in Design Studio is connected by default");
  const ppt = fake.find((app) => app.id === "powerpoint");
  assert.ok(ppt.mcpServer, "mcpServer metadata present");
  assert.equal(ppt.mcpServer.id, "presentations");
  const prompt = desktopApps.buildConnectedAppsPrompt(fake);
  assert.ok(prompt.includes("MCP tools: mcp__presentations__"), "connected-apps prompt lists the presentation MCP tools");
  assert.ok(prompt.includes("mcp__presentations__get_view"));
  assert.ok(prompt.includes("mcp__notes__search"));
  assert.ok(isDeepStrictEqual(fake.find((app) => app.id === "excel").connected, false));
});

await test("store persists connected apps and session resources", async () => {
  await store.setConnectedApp("word", true);
  assert.deepEqual((await store.getConnectedApps()).word.connected, true);
  await store.setConnectedApp("word", false);
  assert.equal((await store.getConnectedApps()).word, undefined);
  const remaining = await store.listSessionResources(sessionId);
  assert.ok(Array.isArray(remaining));
});

await test("per-mode app plugin configuration controls statuses, resources, and MCP tools", async () => {
  // Mode helpers canonicalize + validate.
  assert.deepEqual(desktopApps.normalizeAppModes(["notebook", "HOME", "bogus", "code"]), ["home", "code", "notebook"]);
  assert.deepEqual(desktopApps.normalizeAppModes([]), ["home", "code", "notebook"]);
  assert.deepEqual(desktopApps.normalizeAppModes(["notebook"]), ["notebook"]);
  assert.equal(desktopApps.appAllowsMode(["home"], "home"), true);
  assert.equal(desktopApps.appAllowsMode(["home"], "code"), false);
  assert.equal(desktopApps.appAllowsMode(undefined, "code"), true);

  // Store persists per-app modes; status reflects the override (and defaults otherwise).
  const savedModes = await store.setAppPluginModes("word", ["home"]);
  assert.deepEqual(savedModes.word, ["home"]);
  assert.deepEqual((await store.getAppPluginModes()).word, ["home"]);
  const statuses = await desktopApps.listDesktopAppsStatus({
    connected: { word: { connected: true }, powerpoint: { connected: true } },
    appPluginModes: await store.getAppPluginModes(),
    platform: "win32",
    env: { ProgramFiles: "C:\\PF", LOCALAPPDATA: "C:\\AD" },
    exists: (candidate) => /WINWORD\.EXE$/i.test(candidate) || /POWERPNT\.EXE$/i.test(candidate),
  });
  assert.deepEqual(statuses.find((app) => app.id === "word").modes, ["home"]);
  assert.deepEqual(statuses.find((app) => app.id === "powerpoint").modes, ["home", "code", "notebook"]);
  assert.ok(desktopApps.buildConnectedAppsPrompt(statuses).includes("modes: home"));

  // MCP tools are only created for apps enabled in the active mode.
  const homeSession = "session-mode-home";
  const homeCopy = path.join(root, "home-mode.docx");
  await fs.copyFile(docxPath, homeCopy);
  const openedHome = await resources.openAppResourceFromPath({
    appId: "word",
    sessionId: homeSession,
    sourcePath: homeCopy,
    mode: "home",
  });
  assert.equal(openedHome.mode, "home");
  const homeTools = mcp.createAppPluginMcpTools({
    projectRoot: root,
    sessionId: homeSession,
    mode: "home",
    connectedAppIds: ["word"],
  });
  assert.ok(homeTools.some((t) => t.name === "mcp__documents__get_view"));
  assert.ok(!homeTools.some((t) => t.name.startsWith("mcp__presentations__")));
  const codeTools = mcp.createAppPluginMcpTools({
    projectRoot: root,
    sessionId: homeSession,
    mode: "code",
    connectedAppIds: [],
  });
  assert.equal(codeTools.length, 0, "no MCP tools when the app is disabled for the mode");

  // Re-opening the same resource in another mode records the new mode.
  const moved = await resources.openAppResourceFromPath({
    appId: "word",
    sessionId: homeSession,
    sourcePath: homeCopy,
    mode: "code",
  });
  assert.equal(moved.id, openedHome.id);
  assert.equal(moved.mode, "code");
  assert.equal((await resources.listAppResources(homeSession, "word"))[0].mode, "code");
  assert.deepEqual(await store.setAppPluginModes("word", ["home", "code", "notebook"]), {
    word: ["home", "code", "notebook"],
  });
});

await fs.rm(root, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
