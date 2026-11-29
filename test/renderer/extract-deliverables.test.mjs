import assert from "node:assert/strict";
import { extractDeliverablesFromText } from "../../src/utils/deliverables.js";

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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
