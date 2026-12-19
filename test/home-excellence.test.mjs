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
  assert.doesNotMatch(deliverable, /Presentation craft/);
  const pptxDeliverable = homePrompt("Create a presentation about black holes", { expectsOutput: true, needsResearch: true, expectedFormats: ["pptx"] });
  assert.match(pptxDeliverable, /Deliverable craft/);
  assert.match(pptxDeliverable, /Presentation craft/);
  assert.match(pptxDeliverable, /pptxgenjs/);
  assert.match(pptxDeliverable, /LAYOUT_WIDE/);
  assert.match(pptxDeliverable, /1280×720 JPEG/);
  assert.match(pptxDeliverable, /render_preview:\s*true/);
  assert.match(pptxDeliverable, /slide\.addNotes/);
  const greet = homePrompt("hi");
  assert.doesNotMatch(greet, /Answer craft|Deliverable craft|Presentation craft/);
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

test("pptx strips inline italic/link Markdown while preserving astronomical asterisks and identifiers", async (t) => {
  const dir = await mkdirScratch("nexus-home-excellence-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const md = `# Dark Matter Briefing
What holds galaxies together.

## Observational clues
- Silent force — acts only through *electromagnetic* absence and is a *new kind of particle* with _emphasis_
- Nearby benchmarks — M87* and Sgr A* measured by [CERN](https://home.cern), scaling 2 * 3 * 4 with foo_bar_baz
`;
  const result = await createDeliverable({ projectRoot: dir, fileName: "dark-matter.pptx", format: "pptx", content: md, request: "dark matter presentation" });
  assert.equal(result.ok, true, result.message);
  const zip = await JSZip.loadAsync(await fs.readFile(path.join(dir, "dark-matter.pptx")));
  const s2 = await zip.file("ppt/slides/slide2.xml").async("string");
  assert.match(s2, /electromagnetic/);
  assert.match(s2, /new kind of particle/);
  assert.match(s2, /emphasis/);
  assert.match(s2, /CERN/);
  assert.doesNotMatch(s2, /\*electromagnetic\*/);
  assert.doesNotMatch(s2, /\*new kind of particle\*/);
  assert.doesNotMatch(s2, /_emphasis_/);
  assert.doesNotMatch(s2, /https:\/\/home\.cern/);
  assert.match(s2, /M87\* and Sgr A\*/);
  assert.match(s2, /2 \* 3 \* 4/);
  assert.match(s2, /foo_bar_baz/);
});

test("inspectDeliverable detects off-canvas PPTX coordinate overflow (e.g. LAYOUT_16x9 with 13.33in shapes)", async (t) => {
  const dir = await mkdirScratch("nexus-home-bounds-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const zip = new JSZip();
  // 10" x 5.625" canvas (9144000 x 5143500 EMU)
  zip.file("ppt/presentation.xml", `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="9144000" cy="5143500"/></p:presentation>`);
  zip.file("ppt/slides/slide1.xml", `<?xml version="1.0"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="6858000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>Quantum Architecture Overview with enough words to pass minimum length checks across slides</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`);
  zip.file("ppt/slides/slide2.xml", `<?xml version="1.0"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="457200" y="457200"/><a:ext cx="5486400" cy="1828800"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>Second slide content covering quantum hardware and benchmarking results cleanly</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`);
  await fs.writeFile(path.join(dir, "overflow.pptx"), await zip.generateAsync({ type: "nodebuffer" }));

  const res = await inspectDeliverable(dir, "overflow.pptx", "quantum architecture deck");
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => /extend past the 10"×5\.63" canvas/i.test(p) && /LAYOUT_WIDE/i.test(p)), res.problems.join("; "));
});
