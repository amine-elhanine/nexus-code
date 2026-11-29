// Phase 1 Foundation Cleanup regression suite.
// Verifies CRLF preservation, fuzzy indentation & ambiguity detection,
// .nexus state-guard protections, exceljs .xlsx deliverable/notebook roundtrip,
// .docx raster image embedding, Home session file ownership isolation,
// find_symbol_definition in CORE_CODE_TOOL_NAMES, and Notebook citations/parsing.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";

import { WorkspaceBackend } from "../dist-electron/agentcore/backend.js";
import { reviveMessage } from "../dist-electron/agentcore/messages.js";
import { applySearchReplaceBlocks, applyUnifiedDiffHunks } from "../dist-electron/edit-tools.js";
import { getBlockedStatePathReason, isProtectedNexusStatePath } from "../dist-electron/state-guard.js";
import { createDeliverable } from "../dist-electron/home-deliverables.js";
import { inspectDeliverable } from "../dist-electron/deliverable-inspect.js";
import { parseToMarkdown } from "../dist-electron/notebook-parse.js";
import { NOTEBOOK_ALLOWED_EXTENSIONS } from "../dist-electron/notebook-text.js";
import { markdownToDocumentHtml, renderMarkdownToDocx } from "../dist-electron/notebook-documents.js";
import { loadHomeManifest, recordHomeFilesOwnedBySession, recordHomeRunFiles } from "../dist-electron/home-service.js";
import { CORE_CODE_TOOL_NAMES, createCodeIntelligenceTools } from "../dist-electron/code-tools.js";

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

console.log("\n=== Phase 1 Foundation Cleanup tests ===");

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-p1-cleanup-"));

try {
  await test("WorkspaceBackend read/edit normalizes LF matching and preserves CRLF on disk", async () => {
    const backend = new WorkspaceBackend({ rootDir: tmpRoot });
    const filePath = path.join(tmpRoot, "crlf-sample.ts");
    await fs.writeFile(filePath, "export function greet() {\r\n  return 'hello';\r\n}\r\n", "utf8");

    const readRes = await backend.read("crlf-sample.ts", 0, 20);
    assert.ok(!readRes.error, readRes.error);
    assert.ok(readRes.content.includes("export function greet()"), "normalized read includes function header");

    const editRes = await backend.edit(
      "crlf-sample.ts",
      "export function greet() {\n  return 'hello';\n}",
      "export function greet() {\n  return 'world';\n}"
    );
    assert.ok(!editRes.error, editRes.error);
    const updatedRaw = await fs.readFile(filePath, "utf8");
    assert.ok(updatedRaw.includes("\r\n"), "disk file preserves CRLF endings");
    assert.ok(!/[^\r]\n/.test(updatedRaw), "no lone LF introduced inside CRLF file");
    assert.ok(updatedRaw.includes("return 'world';"));
  });

  await test("applySearchReplaceBlocks preserves multi-line indentation in spliceFuzzy and rejects ambiguous blocks", () => {
    const crlfSource = "function demo() {\r\n    const a = 1;\r\n    const b = 2;\r\n    return a + b;\r\n}\r\n";
    const fuzzyPatch = [
      "<<<<<<< SEARCH",
      "const a = 1;",
      "const b = 2;",
      "return a + b;",
      "======= ",
      "const a = 10;",
      "const b = 20;",
      "return a * b;",
      ">>>>>>> REPLACE",
    ].join("\n").replace("======= ", "=======");

    const patched = applySearchReplaceBlocks(crlfSource, fuzzyPatch);
    assert.ok(patched !== null, "fuzzy patch applied");
    assert.ok(patched.includes("    const a = 10;\r\n    const b = 20;\r\n    return a * b;"), `Expected 4-space indent preserved across all lines + CRLF, got:\n${JSON.stringify(patched)}`);

    const ambiguousSource = "const x = 1;\nfoo();\nconst y = 2;\nfoo();\n";
    const ambiguousPatch = [
      "<<<<<<< SEARCH",
      "foo();",
      "=======",
      "bar();",
      ">>>>>>> REPLACE",
    ].join("\n");
    assert.throws(
      () => applySearchReplaceBlocks(ambiguousSource, ambiguousPatch),
      /ambiguous|matched 2 locations/i,
      "duplicate exact SEARCH block must throw ambiguity error"
    );

    const hunksCrlf = "a\r\nb\r\nc\r\n";
    const unified = "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c";
    const hunkOut = applyUnifiedDiffHunks(hunksCrlf, unified);
    assert.equal(hunkOut, "a\r\nB\r\nc\r\n");
  });

  await test("State guard blocks .nexus config/plugin/rule/skill mutations while allowing workspace source files", async () => {
    const blockedTargets = [
      ".nexus/hooks.json",
      ".nexus/verification.json",
      ".nexus/permissions.json",
      ".nexus/package-manager.json",
      ".nexus/plugins/my-plugin/index.js",
      ".nexus/rules/strict.md",
      ".nexus/skills/custom/SKILL.md",
    ];
    for (const target of blockedTargets) {
      assert.equal(isProtectedNexusStatePath(target, tmpRoot), true, `${target} must be protected`);
      assert.ok(getBlockedStatePathReason(target, tmpRoot), `${target} must return rejection reason`);
    }
    assert.equal(isProtectedNexusStatePath("src/index.ts", tmpRoot), false);
    assert.equal(getBlockedStatePathReason("src/index.ts", tmpRoot), null);

    const backend = new WorkspaceBackend({ rootDir: tmpRoot });
    const writeBlocked = await backend.write(".nexus/hooks.json", "{}");
    assert.ok(writeBlocked.error && /hooks\.json|protected|nexus/i.test(writeBlocked.error), `Expected blocked write error, got: ${writeBlocked.error}`);
  });

  await test("exceljs .xlsx deliverable creation passes inspectDeliverable and Notebook xlsx parsing", async () => {
    assert.ok(NOTEBOOK_ALLOWED_EXTENSIONS.has("xlsx"), "xlsx enabled in NOTEBOOK_ALLOWED_EXTENSIONS");
    const md = [
      "## Revenue Summary",
      "| Quarter | Revenue | Cost | Margin |",
      "| --- | --- | --- | --- |",
      "| Q1 | 120000 | 70000 | 41.7% |",
      "| Q2 | 145000 | 82000 | 43.4% |",
      "| Q3 | 162000 | 89000 | 45.1% |",
      "| Q4 | 189000 | 98000 | 48.1% |",
      "| Total | 616000 | 339000 | 45.0% |",
    ].join("\n");
    const res = await createDeliverable({
      projectRoot: tmpRoot,
      fileName: "financial-report.xlsx",
      format: "xlsx",
      content: md,
      request: "Create a quarterly financial report spreadsheet with Revenue, Cost, Margin across Q1-Q4",
    });
    assert.equal(res.ok, true, res.message);
    const outPath = path.join(tmpRoot, "financial-report.xlsx");
    const inspection = await inspectDeliverable(tmpRoot, "financial-report.xlsx", "quarterly financial report");
    assert.equal(inspection.ok, true, `inspectDeliverable problems: ${inspection.problems?.join("; ")}`);

    const bytes = await fs.readFile(outPath);
    const parsed = await parseToMarkdown(bytes, "financial-report.xlsx");
    assert.equal(parsed.parser, "xlsx");
    assert.ok(parsed.markdown.includes("Revenue Summary"));
    assert.ok(parsed.markdown.includes("189000"));
  });

  await test("renderMarkdownToDocx & markdownToDocumentHtml embed standalone raster data-URI images", async () => {
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const md = [
      "# Executive Brief",
      "",
      "Overview paragraph before embedded figure.",
      "",
      `![Sample Chart](data:image/png;base64,${pngBase64})`,
      "",
      "Closing notes.",
    ].join("\n");

    const html = markdownToDocumentHtml(md, "Brief");
    assert.ok(html.includes('<figure class="doc-figure">'), "HTML document includes .doc-figure container");
    assert.ok(html.includes(`data:image/png;base64,${pngBase64}`), "HTML preserves safe data URI image");

    const docxBuf = await renderMarkdownToDocx(md, "Brief");
    const zip = await JSZip.loadAsync(docxBuf);
    const mediaFiles = Object.keys(zip.files).filter((k) => k.startsWith("word/media/"));
    assert.ok(mediaFiles.length >= 1, "DOCX ZIP contains embedded word/media image");
    const docXml = await zip.file("word/document.xml")?.async("string");
    assert.ok(docXml && /w:drawing/.test(docXml), "word/document.xml references w:drawing");
  });

  await test("recordHomeRunFiles does not steal files already owned by another session", async () => {
    const homeTmp = path.join(tmpRoot, "home-isolation");
    await fs.mkdir(homeTmp, { recursive: true });
    const prevHomeEnv = process.env.NEXUS_HOME_ROOT;
    process.env.NEXUS_HOME_ROOT = homeTmp;
    try {
      const ownedFile = path.join(homeTmp, "q1-notes.md");
      await fs.writeFile(ownedFile, "# Q1 Notes\nContent owned by session A", "utf8");
      const oldDate = new Date(Date.now() - 120_000);
      await fs.utimes(ownedFile, oldDate, oldDate);

      await recordHomeFilesOwnedBySession("session-A", ["q1-notes.md"]);
      await recordHomeRunFiles("session-B", Date.now(), "I reviewed q1-notes.md for you.");

      const manifest = await loadHomeManifest();
      assert.equal(manifest["q1-notes.md"]?.sessionId, "session-A", "session-B mentioning file must not reassign session-A ownership");
    } finally {
      if (prevHomeEnv === undefined) delete process.env.NEXUS_HOME_ROOT;
      else process.env.NEXUS_HOME_ROOT = prevHomeEnv;
    }
  });

  await test("find_symbol_definition is registered in CORE_CODE_TOOL_NAMES and locates exported TS symbols", async () => {
    assert.ok(CORE_CODE_TOOL_NAMES.includes("find_symbol_definition"));
    const codeDir = path.join(tmpRoot, "src");
    await fs.mkdir(codeDir, { recursive: true });
    await fs.writeFile(
      path.join(codeDir, "sample.ts"),
      "export function phaseOneTargetHelper(x: number): number {\n  return x * 2;\n}\n",
      "utf8"
    );
    const tools = createCodeIntelligenceTools(tmpRoot, { readOnly: true });
    const defTool = tools.find((t) => t.name === "find_symbol_definition");
    assert.ok(defTool, "find_symbol_definition tool exists");
    const output = await defTool.execute({ symbol: "phaseOneTargetHelper" });
    assert.ok(String(output).includes("src/sample.ts"), `Expected declaration in src/sample.ts, got: ${output}`);
  });

  await test("reviveMessage preserves providerMeta, usage, and stopReason on assistant messages", () => {
    const revived = reviveMessage({
      role: "assistant",
      content: "Done.",
      providerMeta: { responseId: "resp_123" },
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 },
      stopReason: "length",
    });
    assert.ok(revived && revived.role === "assistant");
    assert.deepEqual(revived.providerMeta, { responseId: "resp_123" });
    assert.equal(revived.usage?.cacheReadTokens, 2);
    assert.equal(revived.stopReason, "length");
  });
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
process.exit(failed > 0 ? 1 : 0);
