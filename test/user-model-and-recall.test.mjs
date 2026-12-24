import test from "node:test";
import assert from "node:assert/strict";

const {
  applyMemoryCandidates,
  consolidateMemory,
  countMemoryItems,
  parseHomeMemory,
  selectRelevantHomeMemory,
} = await import("../dist-electron/home-memory-service.js");

const {
  buildCompactionMemoryFlushPrompt,
  selectApplicableLessons,
  selectApplicableLessonsSemantic,
  selectRelevantHomeMemorySemantic,
  semanticCosineSimilarity,
} = await import("../dist-electron/agent/self-improvement.js");

const { buildUserModel, formatUserModel, buildUserModelText } = await import("../dist-electron/user-model.js");

test("1. consolidateMemory merges near-duplicates (newest wins), drops cross-section duplicates, and caps", () => {
  const messy = [
    "## Preferences",
    "- Prefers TypeScript",
    "- Prefers TypeScript for backend work",
    "- Prefers tabs",
    "",
    "## Remembered Facts",
    "- Lives in Paris",
    "- Prefers tabs",
    "",
    "## Project Context",
    "- Building the quarterly report",
  ].join("\n");

  const result = consolidateMemory(messy);
  assert.equal(result.changed, true);
  assert.equal(result.merged, 1, "older near-duplicate preference collapsed into the newer wording");
  assert.ok(result.removed >= 1, "context duplicate of a higher-priority bullet removed");
  const struct = parseHomeMemory(result.memory);
  assert.deepEqual(struct.preferences, ["Prefers TypeScript for backend work", "Prefers tabs"]);
  assert.ok(struct.facts.includes("Lives in Paris"));
  assert.ok(!struct.context.includes("Prefers tabs"));
  assert.ok(!result.memory.includes("## Preferences\n- Prefers TypeScript\n"));

  // Idempotent: a second pass finds nothing more to do
  const again = consolidateMemory(result.memory);
  assert.equal(again.changed, false);

  // Capacity cap applies after merging
  const big = "## Preferences\n- Prefers dark mode\n\n## Remembered Facts\n- Fact one\n- Fact two\n- Fact three";
  const capped = consolidateMemory(big, { maxItems: 2 });
  assert.equal(countMemoryItems(capped.memory), 2);

  // Near-duplicates are consolidated automatically once memory nears capacity
  const nearCap = "## Preferences\n- Prefers TypeScript\n- Prefers TypeScript for backend work\n\n## Remembered Facts\n- Lives in Paris";
  const applied = applyMemoryCandidates(nearCap, [{ category: "fact", fact: "Works at Acme" }], { maxItems: 4 });
  assert.equal(countMemoryItems(applied.memory), 3);
  assert.deepEqual(parseHomeMemory(applied.memory).preferences, ["Prefers TypeScript for backend work"]);
});

test("2. buildUserModel classifies memory bullets and ranks them by outcome stats", () => {
  const memory = [
    "## User Profile",
    "- Aicha, data scientist in Lyon",
    "",
    "## Preferences",
    "- Output in French, concise",
    "- Respond briefly with bullets",
    "- Prefers dark mode",
    "- Prefers TypeScript over JavaScript",
    "",
    "## Project Context",
    "- Building a quarterly report for the board",
    "",
    "## Learned Patterns & Lessons",
    "- Always verify figures against source data",
    "",
    "## Remembered Facts",
    "- Works at Acme Corp",
  ].join("\n");

  const stats = [
    { preview: "Prefers TypeScript over JavaScript", appliedCount: 8, successCount: 7, failureCount: 0 },
    { preview: "Prefers dark mode", appliedCount: 4, successCount: 0, failureCount: 4 },
    { preview: "Respond briefly with bullets", appliedCount: 6, successCount: 5, failureCount: 1 },
    { preview: "Output in French, concise", appliedCount: 3, successCount: 0, failureCount: 3 },
  ];
  const model = buildUserModel(memory, { stats, now: "2026-12-24T00:00:00.000Z" });
  assert.equal(model.version, 1);
  assert.deepEqual(model.identity, ["Aicha, data scientist in Lyon"]);
  assert.equal(model.sourceItems, 8);
  // Communication vs general preference split
  assert.deepEqual(model.communication, ["Respond briefly with bullets", "Output in French, concise"], "higher success-rate style bullet ranks first");
  assert.deepEqual(model.preferences, ["Prefers TypeScript over JavaScript", "Prefers dark mode"]);
  assert.equal(model.goals[0], "Building a quarterly report for the board");
  assert.equal(model.workingAgreements[0], "Always verify figures against source data");
  assert.equal(model.facts[0], "Works at Acme Corp");

  const text = formatUserModel(model, 2000);
  assert.match(text, /^## User Model/);
  assert.match(text, /### Identity\n- Aicha, data scientist in Lyon/);
  assert.match(text, /### Communication style\n- Respond briefly with bullets\n- Output in French, concise/);

  // Budget trimming keeps the header and the highest-ranked items
  const tiny = formatUserModel(model, 120);
  assert.ok(tiny.length <= 125);
  assert.match(tiny, /## User Model/);
  assert.match(tiny, /Aicha/);
  assert.doesNotMatch(tiny, /Works at Acme Corp/);

  // Empty memory yields an empty model text
  assert.equal(buildUserModelText(""), "");
});

test("3. selectApplicableLessonsSemantic surfaces semantically-relevant lessons without keyword overlap", async () => {
  const now = "2026-12-24T00:00:00.000Z";
  const makeLesson = (id, summary, confidence = 0.8) => ({
    id,
    category: "lesson",
    summary,
    triggerPattern: `trigger::${id}`,
    fixSummary: "fix",
    evidence: { sessionId: "s", changedFiles: [], timestamp: now },
    confidence,
    appliedCount: 0,
    successCount: 1,
    failureCount: 0,
    status: "active",
    lastUsedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  const iconLesson = makeLesson("icon", "When `npm run build` fails with icon errors, delete stale cache");
  const bundleLesson = makeLesson("bundle", "Fix bundle size warnings before release");
  const unrelated = makeLesson("other", "Format markdown tables neatly");

  const request = "graphic symbols missing from bundle after packaging";
  // The icon lesson shares no tokens with the request; the bundle lesson shares "bundle".
  const embed = async (texts) =>
    texts.map((text, index) => {
      if (index === 0) return [1, 0, 0];
      if (String(text).includes("icon errors")) return [0.98, 0.2, 0];
      if (String(text).includes("bundle size")) return [0.05, 0.99, 0];
      return [0, 0, 1];
    });

  const semantic = await selectApplicableLessonsSemantic([iconLesson, bundleLesson, unrelated], request, 3, { embed });
  assert.equal(semantic[0].id, "icon", "semantic match outranks the single keyword hit");
  assert.ok(semantic.some((lesson) => lesson.id === "bundle"));
  assert.equal(semantic.length, 3);

  // Embedding failure falls back to the synchronous keyword selector
  const failing = async () => {
    throw new Error("embedding service down");
  };
  const fallback = await selectApplicableLessonsSemantic([iconLesson, bundleLesson, unrelated], request, 3, { embed: failing });
  assert.deepEqual(
    fallback.map((lesson) => lesson.id),
    selectApplicableLessons([iconLesson, bundleLesson, unrelated], request, 3).map((lesson) => lesson.id)
  );
  assert.equal(fallback[0].id, "bundle");

  // Timeout also falls back cleanly
  const hanging = () => new Promise(() => {});
  const timedOut = await selectApplicableLessonsSemantic([bundleLesson], request, 1, { embed: hanging, timeoutMs: 10 });
  assert.equal(timedOut[0].id, "bundle");

  // Cosine helper is defensive
  assert.equal(semanticCosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(semanticCosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(semanticCosineSimilarity([1], [1, 0]), 0);
  assert.equal(semanticCosineSimilarity([], []), 0);
});

test("4. selectRelevantHomeMemorySemantic surfaces semantic facts, always keeps profile/preferences, and falls back", async () => {
  const raw = [
    "## User Profile",
    "- Aicha, data scientist",
    "",
    "## Preferences",
    "- Output in French",
    "",
    "## Remembered Facts",
    "- Lives in Paris",
    "- Allergic to peanuts",
  ].join("\n");
  const request = "I cannot eat nutty snacks";
  const embed = async (texts) =>
    texts.map((text, index) => {
      if (index === 0) return [1, 0, 0];
      if (String(text).includes("Allergic to peanuts")) return [0.96, 0.28, 0];
      if (String(text).includes("Lives in Paris")) return [0, 1, 0];
      return [0, 0, 1];
    });

  const selected = await selectRelevantHomeMemorySemantic(raw, request, 1500, { embed });
  assert.match(selected, /## User Profile\n- Aicha, data scientist/);
  assert.match(selected, /## Preferences\n- Output in French/);
  assert.match(selected, /Allergic to peanuts/, "semantic match surfaced despite zero keyword overlap");
  assert.doesNotMatch(selected, /Lives in Paris/, "unrelated fact above the similarity threshold is not injected");

  const failing = async () => {
    throw new Error("embedding down");
  };
  const fallback = await selectRelevantHomeMemorySemantic(raw, request, 1500, { embed: failing });
  assert.equal(fallback, selectRelevantHomeMemory(raw, request, 1500));

  // Empty memory short-circuits
  assert.equal(await selectRelevantHomeMemorySemantic("", request, 1000, { embed }), "");
});

test("5. pre-compaction prompt helper still carries existing memory and replaces contract", () => {
  const prompt = buildCompactionMemoryFlushPrompt({
    taskKind: "general",
    transcript: "User: my timezone is UTC+2\nAssistant: Noted.",
    existingMemory: "## Remembered Facts\n- Lives in Paris",
  });
  assert.match(prompt, /"replaces"/);
  assert.match(prompt, /Lives in Paris/);
});
