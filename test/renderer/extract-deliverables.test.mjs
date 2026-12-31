import assert from "node:assert/strict";
import { extractDeliverablesFromText, resolveWorkspaceArtifactPath } from "../../src/utils/deliverables.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.error(`  ✗ ${name}`);
    console.error(error);
    failed++;
  }
}

test("ignores conversational prose offering to generate a .docx report", () => {
  const reply1 =
    "Hey there! I'm Nexus Home, your local-first desktop assistant — I can research the web for fresh news, build polished Word, PowerPoint, Excel, and PDF documents in your workspace, and remember your preferences across chats. Since you follow Morocco, AI, and international news, I could pull together this week's top stories in those areas as a formatted report. Want me to start with a weekly AI and Morocco news briefing as a .docx?";
  const reply2 =
    "Hey! I'm Nexus Home, your local-first desktop assistant — I can research fresh news, build Word, PowerPoint, Excel, and PDF files right in your workspace, and remember your preferences over time. Given your interest in Morocco, AI, and international news, I could put together this week's top stories as a neatly formatted report. Want me to start with a weekly AI and Morocco news briefing saved as a .docx?";
  const reply3 =
    "Here is your report: Want me to start with a weekly AI and Morocco news briefing saved as a .docx?";

  assert.deepEqual(extractDeliverablesFromText(reply1), []);
  assert.deepEqual(extractDeliverablesFromText(reply2), []);
  assert.deepEqual(extractDeliverablesFromText(reply3), []);
});

test("ignores bare extension mentions in backticks or bold", () => {
  assert.deepEqual(extractDeliverablesFromText("I can save it as `.docx` or **.pdf** whenever you want."), []);
  assert.deepEqual(extractDeliverablesFromText("Try **as a .docx** if you prefer Word."), []);
});

test("extracts legitimate explicit labeled, linked, backticked, and bold deliverables", () => {
  const md = [
    "**File:** `Attack on Titan Presentation.pptx` (13 slides)",
    "File: ElGrande Toto.pptx",
    "Deliverable created: Q1_Report.docx",
    "Download [summary.pdf](file:///tmp/summary.pdf)",
    "Created `budget.xlsx` and **roadmap.pptx**.",
  ].join("\n");

  const items = extractDeliverablesFromText(md);
  assert.deepEqual(
    items.map((i) => i.filename),
    [
      "Attack on Titan Presentation.pptx",
      "ElGrande Toto.pptx",
      "Q1_Report.docx",
      "summary.pdf",
      "budget.xlsx",
      "roadmap.pptx",
    ]
  );
  assert.equal(items[0].meta, "13 slides");
  assert.equal(items[2].extension, "docx");
});

test("preserves safe relative paths from backticks and markdown links", () => {
  const md = [
    "Built `landing_page/index.html` and [notes.md](landing_page/notes.md).",
    "Also check [report.pdf](https://example.com/report.pdf) and `../outside.md`.",
  ].join("\n");

  const items = extractDeliverablesFromText(md);
  const byName = new Map(items.map((i) => [i.filename, i]));
  assert.equal(byName.get("index.html")?.path, "landing_page/index.html");
  assert.equal(byName.get("index.html")?.filename, "index.html");
  assert.equal(byName.get("notes.md")?.path, "landing_page/notes.md");
  assert.equal(byName.get("report.pdf")?.path, undefined);
  assert.equal(byName.get("outside.md")?.path, undefined);
});

test("resolveWorkspaceArtifactPath resolves bare names, roots, and prefers shallowest match", () => {
  const files = [
    { path: "landing_page", kind: "folder" },
    { path: "landing_page/index.html", kind: "file" },
    { path: "docs/nested/demo/index.html", kind: "file" },
    { path: "README.md", kind: "file" },
  ];

  // Exact match
  assert.equal(resolveWorkspaceArtifactPath("landing_page/index.html", files), "landing_page/index.html");
  // Bare filename picks shallowest match
  assert.equal(resolveWorkspaceArtifactPath("index.html", files), "landing_page/index.html");
  // Strips Windows/POSIX projectRoot prefix
  assert.equal(
    resolveWorkspaceArtifactPath("C:\\work\\test2\\landing_page\\index.html", files, "C:\\work\\test2"),
    "landing_page/index.html"
  );
  assert.equal(
    resolveWorkspaceArtifactPath("/work/test2/README.md", files, "/work/test2/"),
    "README.md"
  );
  // Leaves .nexus/artifacts/... intact when not listed in workspace files
  assert.equal(
    resolveWorkspaceArtifactPath(".nexus/artifacts/session_1/walkthrough.md", files),
    ".nexus/artifacts/session_1/walkthrough.md"
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
