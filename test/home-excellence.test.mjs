// Home "ChatGPT-grade" upgrades: answer/deliverable craft prompts, rich
// PDF/DOCX/PPTX rendering (hero, KPI strips, callouts, steps, sections,
// speaker notes) and SVG chart embedding.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";

const { wantsInteractiveWidget, wantsHtmlVisual } = await import("../dist-electron/prompt-modules.js");
const { buildSystemPrompt } = await import("../dist-electron/agent-prompt.js");
const { markdownToDocumentHtml, markdownToSlidesPlan } = await import("../dist-electron/notebook-documents.js");
const { createDeliverable } = await import("../dist-electron/home-deliverables.js");
const { inspectDeliverable } = await import("../dist-electron/deliverable-inspect.js");
const { default: JSZip } = await import("jszip");

const memory = { projectMemory: "", sessionMemory: "", facts: "" };
const homePrompt = (request, contract = null) =>
  buildSystemPrompt("auto", "/tmp/w", "P", "m", memory, "", "complex", false, "general", "", contract, "", "", "", false, { request });

test("broadened visual intents", () => {
  assert.ok(wantsInteractiveWidget("should I rent vs buy a house"));
  assert.ok(wantsInteractiveWidget("break-even analysis for my shop"));
  assert.ok(wantsHtmlVisual("how does a transformer work"));
  assert.ok(!wantsHtmlVisual("capital of France"));
});

test("Home prompts inject craft guides appropriately", () => {
  const qa = homePrompt("Explain the difference between TCP and UDP");
  assert.match(qa, /Answer craft/);
  assert.match(qa, /```visual fence/);
  const deliverable = homePrompt("Create a PDF report about solar power", { expectsOutput: true, needsResearch: false, expectedFormats: ["pdf"] });
  assert.match(deliverable, /Deliverable craft/);
  assert.doesNotMatch(deliverable, /Answer craft/);
  const greet = homePrompt("hi");
  assert.doesNotMatch(greet, /Answer craft|Deliverable craft/);
});

const RICH_MD = `# Solar Energy Outlook
A concise briefing on global solar adoption.

> KPI: Capacity | 1.6 TW | 2024 installed
> KPI: Growth | 29% | year over year

## Drivers
Module prices fell sharply. See [IEA](https://www.iea.org).

> Warning: Grid congestion is rising.

> Key Takeaway: Solar is now the cheapest new power.

1. Permit the site
2. Install panels
3. Connect to grid

![Chart](data:image/svg+xml;base64,PHN2Zy8+)
`;

test("markdownToDocumentHtml renders hero, KPIs, callouts, ol, links, @page, svg", () => {
  const html = markdownToDocumentHtml(RICH_MD, "Solar");
  assert.match(html, /class="doc-hero"/);
  assert.match(html, /doc-subtitle">A concise briefing/);
  assert.match(html, /class="kpi-grid"/);
  assert.equal((html.match(/class="kpi-card"/g) || []).length, 2);
  assert.match(html, /callout-warn/);
  assert.match(html, /callout-success/);
  assert.match(html, /<ol class="ordered-list">/);
  assert.match(html, /<a href="https:\/\/www\.iea\.org" class="doc-link">IEA<\/a>/);
  assert.match(html, /@page/);
  assert.match(html, /src="data:image\/svg\+xml;base64,/);
});

test("docx renders KPI strip, callouts, footer page numbers, svg caption without leaks", async (t) => {
  const dir = await mkdirScratch("nexus-home-excellence-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "chart.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
  const md = RICH_MD.replace(/!\[Chart\]\([^)]+\)/, "![Capacity chart](chart.svg)") + "\n" + "Solar energy adoption keeps accelerating across every region worldwide as costs fall and storage matures. ".repeat(6) + "\n";
  const result = await createDeliverable({ projectRoot: dir, fileName: "solar.docx", format: "docx", content: md, request: "solar energy outlook report" });
  assert.equal(result.ok, true, result.message);
  const zip = await JSZip.loadAsync(await fs.readFile(path.join(dir, "solar.docx")));
  const doc = await zip.file("word/document.xml").async("string");
  assert.match(doc, /1\.6 TW/);
  assert.match(doc, /WARNING/);
  assert.match(doc, /\[Figure: Capacity chart\]/);
  assert.doesNotMatch(doc, /base64/);
  const footers = Object.keys(zip.files).filter((n) => /word\/footer\d*\.xml$/.test(n));
  assert.ok(footers.length >= 1);
  const footerXml = await zip.file(footers[0]).async("string");
  assert.match(footerXml, /PAGE/);
  const inspection = await inspectDeliverable(dir, "solar.docx", "solar energy outlook report");
  assert.equal(inspection.ok, true, inspection.problems.join("; "));
});

const DECK_MD = `# Solar Strategy
Where we go next.

## Section: Market
Why solar wins now.

## Headline numbers
> KPI: Capacity | 1.6 TW | 2024
> KPI: Growth | 29% | YoY
- Prices fell — modules are 90% cheaper than 2010
- Demand rose — record installs in every region
> Notes: Emphasize the price collapse first.

## Rollout plan
1. Survey — assess roof and grid
2. Install — mount panels and inverters
3. Connect — commission with utility
`;

test("slides plan detects section, KPI, steps, and notes", () => {
  const plan = markdownToSlidesPlan(DECK_MD, "Solar");
  assert.equal(plan.slides[0].layout, "section");
  assert.equal(plan.slides[0].title, "Market");
  assert.equal(plan.slides[1].kpis.length, 2);
  assert.match(plan.slides[1].notes, /price collapse/);
  assert.ok(!(plan.slides[1].callouts || []).some((c) => /Notes/i.test(c.title)));
  assert.equal(plan.slides[2].layout, "steps");
  assert.equal(plan.slides[2].steps.length, 3);
});

test("pptx renders archetypes with real speaker notes", async (t) => {
  const dir = await mkdirScratch("nexus-home-excellence-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const result = await createDeliverable({ projectRoot: dir, fileName: "solar.pptx", format: "pptx", content: DECK_MD, request: "solar strategy deck" });
  assert.equal(result.ok, true, result.message);
  const zip = await JSZip.loadAsync(await fs.readFile(path.join(dir, "solar.pptx")));
  const s2 = await zip.file("ppt/slides/slide2.xml").async("string");
  assert.match(s2, /SECTION 01/);
  const s3 = await zip.file("ppt/slides/slide3.xml").async("string");
  assert.match(s3, /1\.6 TW/);
  assert.doesNotMatch(s3, /price collapse/);
  const s4 = await zip.file("ppt/slides/slide4.xml").async("string");
  assert.match(s4, />02</);
  const notes = Object.keys(zip.files).filter((n) => /ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n));
  const notesXml = (await Promise.all(notes.map((n) => zip.file(n).async("string")))).join("");
  assert.match(notesXml, /price collapse/);
});
