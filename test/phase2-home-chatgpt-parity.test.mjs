import test, { after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";

const origAppData = process.env.APPDATA;
const origHomeRoot = process.env.NEXUS_HOME_ROOT;

const scratchAppData = await mkdirScratch("nexus-phase2-appdata-");
const scratchHome = await mkdirScratch("nexus-phase2-home-");
process.env.APPDATA = scratchAppData;
process.env.NEXUS_HOME_ROOT = scratchHome;

after(async () => {
  if (origAppData === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = origAppData;
  if (origHomeRoot === undefined) delete process.env.NEXUS_HOME_ROOT;
  else process.env.NEXUS_HOME_ROOT = origHomeRoot;
  await fs.rm(scratchAppData, { recursive: true, force: true }).catch(() => {});
  await fs.rm(scratchHome, { recursive: true, force: true }).catch(() => {});
});

const { writeHomeFile } = await import("../dist-electron/home-service.js");
const {
  getArtifactVersions,
  readArtifactVersionContent,
  restoreArtifactVersion,
} = await import("../dist-electron/home-artifact-service.js");
const {
  createHomeSession,
  appendHomeSessionMessages,
  truncateHomeSessionFromMessage,
  switchSessionBranch,
  setSessionMessageFeedback,
  getHomeSession,
  deleteHomeSession,
} = await import("../dist-electron/store.js");
const {
  cleanTextForSpeech,
  transcribeAudio,
  synthesizeSpeech,
} = await import("../dist-electron/voice-service.js");
const {
  createDataSandboxTool,
  parseSimpleCsv,
  renderSvgChart,
} = await import("../dist-electron/data-sandbox-tool.js");
const {
  ensureBuiltinToolCatalog,
  getBuiltinToolRecord,
} = await import("../dist-electron/agent/builtin-tool-catalog.js");
const { HomeRunSchema } = await import("../dist-electron/ipc/schemas.js");

test("Phase 2 Canvas: writeHomeFile, version history, readArtifactVersionContent & restore", async () => {
  const v1Text = "# Version 1\nInitial text.";
  const v2Text = "# Version 2\nRefined text.";

  const res1 = await writeHomeFile("notes/draft.md", v1Text, "sess-canvas");
  assert.equal(res1.path, "notes/draft.md");
  const disk1 = await fs.readFile(path.join(scratchHome, "notes/draft.md"), "utf8");
  assert.equal(disk1, v1Text);

  const hist1 = await getArtifactVersions(scratchHome, "notes/draft.md");
  assert.ok(hist1);
  assert.equal(hist1.currentVersion, 1);

  await writeHomeFile("notes/draft.md", v2Text, "sess-canvas");
  const hist2 = await getArtifactVersions(scratchHome, "notes/draft.md");
  assert.ok(hist2);
  assert.equal(hist2.currentVersion, 2);

  const snap1 = await readArtifactVersionContent(scratchHome, "notes/draft.md", 1);
  assert.ok(snap1);
  assert.equal(snap1.version, 1);
  assert.equal(snap1.text, v1Text);

  const restored = await restoreArtifactVersion(scratchHome, "notes/draft.md", 1);
  assert.equal(restored, true);
  const diskAfterRestore = await fs.readFile(path.join(scratchHome, "notes/draft.md"), "utf8");
  assert.equal(diskAfterRestore, v1Text);

  const hist3 = await getArtifactVersions(scratchHome, "notes/draft.md");
  assert.ok(hist3);
  assert.equal(hist3.currentVersion, 3);

  await assert.rejects(() => writeHomeFile(".nexus/hooks.json", "{}"), /blocked|disabled|hooks|state/i);
  await assert.rejects(() => writeHomeFile("slides.pptx", "raw"), /binary|pptx|supported/i);
});

test("Phase 2 Branching & Feedback: non-destructive tree switch & userFeedback persistence", async () => {
  const session = await createHomeSession("Branch Test");
  const now = new Date().toISOString();

  await appendHomeSessionMessages(session.id, [
    { role: "user", text: "Prompt A", createdAt: now },
    { role: "assistant", text: "Answer A", createdAt: now },
  ]);

  const truncated = await truncateHomeSessionFromMessage(session.id, 0);
  assert.ok(truncated);
  assert.equal(truncated.messages.length, 0);
  assert.ok(truncated.branches?.["0"]);
  assert.equal(truncated.branches["0"].allVariants.length, 1);
  assert.equal(truncated.branches["0"].allVariants[0].messages[0].text, "Prompt A");

  await appendHomeSessionMessages(session.id, [
    { role: "user", text: "Prompt B", createdAt: now },
    { role: "assistant", text: "Answer B", createdAt: now },
  ]);

  const switchedToA = await switchSessionBranch(null, session.id, 0, 0);
  assert.ok(switchedToA);
  assert.equal(switchedToA.messages[0].text, "Prompt A");
  assert.equal(switchedToA.messages[1].text, "Answer A");
  assert.equal(switchedToA.branches?.["0"]?.activeIdx, 0);
  assert.equal(switchedToA.branches?.["0"]?.allVariants.length, 2);

  const reloaded = await getHomeSession(session.id);
  assert.ok(reloaded);
  assert.equal(reloaded.messages[0].text, "Prompt A");
  assert.equal(reloaded.branches?.["0"]?.allVariants.length, 2);

  const switchedToB = await switchSessionBranch(null, session.id, 0, 1);
  assert.ok(switchedToB);
  assert.equal(switchedToB.messages[0].text, "Prompt B");
  assert.equal(switchedToB.branches?.["0"]?.activeIdx, 1);

  const fbUp = await setSessionMessageFeedback(null, session.id, 1, "up");
  assert.ok(fbUp);
  assert.equal(fbUp.messages[1].userFeedback, "up");

  const fbCleared = await setSessionMessageFeedback(null, session.id, 1, null);
  assert.ok(fbCleared);
  assert.equal(fbCleared.messages[1].userFeedback, undefined);

  await deleteHomeSession(session.id);
});

test("Phase 2 Voice: cleanTextForSpeech sanitization & offline graceful fallback", async () => {
  const spoken = cleanTextForSpeech(
    "# Quarterly Summary\n\nSee [Q3 Report](https://example.com/q3) [S1] **revenue** grew `18%`.\n\n```js\nconsole.log('secret');\n```\nCheck https://example.org/raw next."
  );
  assert.doesNotMatch(spoken, /```/);
  assert.doesNotMatch(spoken, /https?:\/\//);
  assert.doesNotMatch(spoken, /\[S1\]/);
  assert.doesNotMatch(spoken, /^#/);
  assert.match(spoken, /Quarterly Summary/);
  assert.match(spoken, /Q3 Report/);
  assert.match(spoken, /revenue grew 18%/);

  const stt = await transcribeAudio({
    audioBase64: Buffer.from("fake-audio-bytes").toString("base64"),
    mimeType: "audio/webm",
  });
  assert.equal(stt.ok, false);
  assert.equal(stt.fallbackWebSpeech, true);

  // Without cloud providers or local fallbacks, reports browser TTS fallback cleanly.
  const ttsNoFallback = await synthesizeSpeech({ text: "Hello world!", disableFallbacks: true });
  assert.equal(ttsNoFallback.ok, false);
  assert.equal(ttsNoFallback.fallbackBrowserTts, true);

  // With local OS fallback enabled, returns real audio (or fallback flag if OS binary is absent).
  const tts = await synthesizeSpeech({ text: "Hello world!" });
  if (tts.ok) {
    assert.ok(tts.audioBase64 && tts.audioBase64.length > 64);
    assert.ok(tts.mimeType);
  } else {
    assert.equal(tts.fallbackBrowserTts, true);
  }
});

test("Phase 2 Data Sandbox & Schemas: catalog registration, HomeRunSchema, zero-config JS analysis & SVG chart", async () => {
  ensureBuiltinToolCatalog();
  const rec = getBuiltinToolRecord("run_data_analysis");
  assert.ok(rec);
  assert.deepEqual(rec.modes, ["home", "code"]);

  assert.equal(HomeRunSchema.safeParse({ sessionId: "sess-1", request: "Analyze Q3", toolMode: "data" }).success, true);
  assert.equal(HomeRunSchema.safeParse({ sessionId: "sess-1", request: "Analyze Q3", toolMode: "invalid-mode" }).success, false);

  const parsedCsv = parseSimpleCsv("month,revenue\nJan,100\nFeb,150\nMar,200\n");
  assert.equal(parsedCsv.length, 3);
  assert.equal(parsedCsv[1].revenue, 150);

  const sampleSvg = renderSvgChart({
    type: "line",
    title: "Quick Check",
    labels: ["A", "B"],
    datasets: [{ label: "Series", data: [10, 20] }],
  });
  assert.match(sampleSvg, /^<svg/);

  const wsDir = await mkdirScratch("nexus-phase2-sandbox-");
  try {
    await fs.writeFile(path.join(wsDir, "sales.csv"), "month,revenue\nJan,100\nFeb,150\nMar,200\n", "utf8");
    const artifacts = [];
    const dataTool = createDataSandboxTool({
      projectRoot: wsDir,
      onArtifact: (art) => artifacts.push(art),
    });

    const output = await dataTool.execute({
      language: "javascript",
      code: [
        "const rows = loadCsv('sales.csv');",
        "console.log('MEAN=' + mean(rows.map(r => r.revenue)));",
        "const reg = linearRegression([1, 2, 3], rows.map(r => r.revenue));",
        "console.log('R2=' + reg.r2);",
        "saveSvgChart({",
        "  filename: 'revenue.svg',",
        "  type: 'bar',",
        "  title: 'Monthly Revenue',",
        "  labels: rows.map(r => String(r.month)),",
        "  datasets: [{ label: 'Revenue', data: rows.map(r => Number(r.revenue)) }]",
        "});",
      ].join("\n"),
    });

    assert.match(output, /MEAN=150/);
    assert.match(output, /R2=1/);
    assert.match(output, /Saved outputs to workspace: revenue\.svg/);

    const svgOnDisk = await fs.readFile(path.join(wsDir, "revenue.svg"), "utf8");
    assert.match(svgOnDisk, /<svg/);
    assert.ok(artifacts.some((a) => a.filename === "revenue.svg"));

    const svgVersions = await getArtifactVersions(wsDir, "revenue.svg");
    assert.ok(svgVersions);
    assert.equal(svgVersions.currentVersion, 1);

    const sandboxEntries = await fs.readdir(path.join(wsDir, ".nexus", "data-sandbox")).catch(() => []);
    assert.equal(sandboxEntries.filter((name) => name.startsWith("run-")).length, 0);
  } finally {
    await fs.rm(wsDir, { recursive: true, force: true }).catch(() => {});
  }
});
