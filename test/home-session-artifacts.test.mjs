import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyArtifactCategory,
  collectSessionArtifacts,
} from "../src/utils/session-artifacts.ts";

test("classifyArtifactCategory categorizes Home deliverable extensions accurately", () => {
  assert.equal(classifyArtifactCategory("Q3-Deck.pptx"), "presentation");
  assert.equal(classifyArtifactCategory("briefing.pdf"), "document");
  assert.equal(classifyArtifactCategory("roadmap.docx"), "document");
  assert.equal(classifyArtifactCategory("notes.md"), "document");
  assert.equal(classifyArtifactCategory("budget.xlsx"), "spreadsheet");
  assert.equal(classifyArtifactCategory("metrics.csv"), "spreadsheet");
  assert.equal(classifyArtifactCategory("diagram.png"), "image");
  assert.equal(classifyArtifactCategory("chart.svg"), "image");
  assert.equal(classifyArtifactCategory("dashboard.html"), "code");
  assert.equal(classifyArtifactCategory("archive.zip"), "file");
});

test("collectSessionArtifacts merges disk session files with live events, deduplicates, and sorts newest first", () => {
  const result = collectSessionArtifacts({
    sessionFiles: [
      { path: "reports/summary.pdf", name: "summary.pdf", size: 42_000, modified: "2026-11-29T01:00:00Z" },
      { path: "decks/launch.pptx", name: "launch.pptx", size: 88_000, modified: "2026-11-29T02:00:00Z" },
      { path: ".nexus/journal.json", name: "journal.json", size: 120, modified: "2026-11-29T03:00:00Z" },
    ],
    messages: [
      {
        artifact: { path: "/reports/summary.pdf", filename: "summary.pdf", updatedAt: "2026-11-29T01:05:00Z" },
      },
      {
        artifact: { path: "notes/outline.md", filename: "outline.md", createdAt: "2026-11-29T00:30:00Z" },
      },
    ],
    liveEvents: [
      {
        artifact: { path: "charts/revenue.png", filename: "revenue.png", updatedAt: "2026-11-29T02:30:00Z" },
      },
    ],
  });

  assert.deepEqual(
    result.map((r) => r.path),
    ["charts/revenue.png", "decks/launch.pptx", "reports/summary.pdf", "notes/outline.md"]
  );
  assert.equal(result[2].size, 42_000, "disk size preserved across deduplication");
  assert.equal(result[2].source, "disk");
  assert.equal(result[0].source, "event");
  assert.equal(result[0].category, "image");
});

test("collectSessionArtifacts returns empty array when session has no artifacts", () => {
  assert.deepEqual(collectSessionArtifacts({ sessionFiles: [], messages: [], liveEvents: [] }), []);
});
