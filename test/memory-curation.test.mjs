import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mkdirScratch } from "./helpers/scratch.mjs";

const {
  addMemoryFact,
  replaceMemoryFactWithCount,
  removeMemoryFactWithCount,
  applyMemoryCandidates,
  parseCandidateFacts,
  createHomeMemoryTool,
  parseHomeMemory,
  isNearDuplicateFact,
  countMemoryItems,
} = await import("../dist-electron/home-memory-service.js");

const {
  buildSelfImprovementExtractionPrompt,
  buildCompactionMemoryFlushPrompt,
  memoryFactId,
  extractMemoryFacts,
  recordMemoryOutcome,
  loadMemoryStats,
} = await import("../dist-electron/agent/self-improvement.js");

const { recordRunOutcome, recordUserFeedback, readRunOutcomes } = await import("../dist-electron/agent/run-telemetry.js");

test("1. addMemoryFact consolidates near-duplicates and keeps distinct numbered facts", () => {
  assert.equal(isNearDuplicateFact("Prefers TypeScript", "Prefers TypeScript for backend work"), true);
  assert.equal(isNearDuplicateFact("Prefers tabs", "Prefers spaces"), false);
  assert.equal(isNearDuplicateFact("Fact item 1", "Fact item 2"), false);

  let memory = addMemoryFact("", "preference", "Prefers TypeScript");
  memory = addMemoryFact(memory, "preference", "Prefers TypeScript for backend work");
  let struct = parseHomeMemory(memory);
  assert.deepEqual(struct.preferences, ["Prefers TypeScript for backend work"]);

  // Exact duplicate across sections is a no-op (one fact lives in one section)
  memory = addMemoryFact(memory, "fact", "Prefers TypeScript for backend work");
  struct = parseHomeMemory(memory);
  assert.equal(struct.facts.length, 0);
  assert.equal(struct.preferences.length, 1);

  // Distinct facts that differ only by a number stay separate
  memory = addMemoryFact(memory, "fact", "Project item 1");
  memory = addMemoryFact(memory, "fact", "Project item 2");
  struct = parseHomeMemory(memory);
  assert.deepEqual(struct.facts, ["Project item 1", "Project item 2"]);

  // Contradicting wording of the same topic supersedes the older bullet
  memory = addMemoryFact("", "preference", "Never use tabs");
  memory = addMemoryFact(memory, "preference", "Always use tabs");
  struct = parseHomeMemory(memory);
  assert.deepEqual(struct.preferences, ["Always use tabs"]);
});

test("2. replaceMemoryFactWithCount replaces exact and paraphrased items and can move categories", () => {
  const seed = "## Preferences\n- Output in French for reports\n\n## Remembered Facts\n- GitHub login is L7A9";

  const exact = replaceMemoryFactWithCount(seed, "github login is l7a9", "GitHub login is L7A9 (Lamine)");
  assert.equal(exact.replaced, 1);
  const exactStruct = parseHomeMemory(exact.memory);
  assert.equal(exactStruct.facts.length, 1);
  assert.equal(exactStruct.facts[0], "GitHub login is L7A9 (Lamine)");

  // Paraphrased query resolves via near-duplicate matching
  const near = replaceMemoryFactWithCount(seed, "output in french", "Output in French, formal tone");
  assert.equal(near.replaced, 1);
  assert.deepEqual(parseHomeMemory(near.memory).preferences, ["Output in French, formal tone"]);

  // Moving an item to another category
  const moved = replaceMemoryFactWithCount(seed, "GitHub login is L7A9", "GitHub login is L7A9", "profile");
  assert.equal(moved.replaced, 1);
  const movedStruct = parseHomeMemory(moved.memory);
  assert.equal(movedStruct.facts.length, 0);
  assert.deepEqual(movedStruct.profile, ["GitHub login is L7A9"]);

  // No match reports honestly and leaves memory untouched
  const miss = replaceMemoryFactWithCount(seed, "Favourite colour is blue", "Favourite colour is green");
  assert.equal(miss.replaced, 0);
  assert.equal(miss.memory, seed);
});

test("3. parseCandidateFacts + extraction prompt support superseding via replaces", () => {
  const candidates = parseCandidateFacts(
    "```json\n" +
      JSON.stringify({
        candidates: [
          { category: "preference", fact: "Prefers 2-space indentation in TypeScript", replaces: "Prefers tabs" },
          { category: "fact", fact: "Lives in Paris", replaces: "Lives in Paris" },
        ],
      }) +
      "\n```"
  );
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].replaces, "Prefers tabs");
  assert.equal(candidates[1].replaces, undefined);

  const prompt = buildSelfImprovementExtractionPrompt({
    taskKind: "general",
    request: "I now prefer spaces over tabs",
    response: "Noted — updated your formatting preference.",
    existingMemory: "## Preferences\n- Prefers tabs",
  });
  assert.match(prompt, /"replaces"/);
  assert.match(prompt, /Existing memory/);
  assert.match(prompt, /Prefers tabs/);
});

test("4. applyMemoryCandidates retires superseded bullets, dedupes, and enforces maxItems", () => {
  const seed = "## Preferences\n- Prefers tabs\n\n## Remembered Facts\n- Lives in Paris";
  const res = applyMemoryCandidates(seed, [
    { category: "preference", fact: "Prefers 2-space indentation", replaces: "Prefers tabs" },
    { category: "fact", fact: "Lives in Paris" },
    { category: "fact", fact: "Works at Acme" },
  ]);
  assert.equal(res.applied.length, 2, "superseded item + new fact applied; duplicate skipped");
  const struct = parseHomeMemory(res.memory);
  assert.deepEqual(struct.preferences, ["Prefers 2-space indentation"]);
  assert.ok(struct.facts.includes("Lives in Paris"));
  assert.ok(struct.facts.includes("Works at Acme"));

  const capped = applyMemoryCandidates(seed, [{ category: "context", fact: "Temporary context item" }], { maxItems: 2 });
  assert.equal(countMemoryItems(capped.memory), 2);
});

test("5. manage_memory tool exposes replace action and memory usage budget", async () => {
  let stored = "## Preferences\n- Prefers concise answers\n\n## Remembered Facts\n- Lives in Paris";
  const tool = createHomeMemoryTool({
    name: "manage_memory",
    maxItems: 10,
    onRead: async () => stored,
    onRemember: async (category, fact) => {
      stored = addMemoryFact(stored, category, fact);
    },
    onForget: async (query) => {
      const res = removeMemoryFactWithCount(stored, query);
      stored = res.memory;
      return res.removed;
    },
    onReplace: async (query, replacement, category) => {
      const res = replaceMemoryFactWithCount(stored, query, replacement, category);
      stored = res.memory;
      return res.replaced;
    },
  });

  const rememberMsg = await tool.execute({ action: "remember", category: "preference", fact: "Prefers dark mode" });
  assert.match(rememberMsg, /Successfully saved/);
  assert.match(rememberMsg, /Memory usage: 3\/10 items/);

  const replaceMsg = await tool.execute({
    action: "replace",
    fact: "Lives in Paris",
    replacement: "Lives in Lyon",
    category: "fact",
  });
  assert.match(replaceMsg, /Replaced 1 memory item\(s\)/);
  assert.match(replaceMsg, /Lives in Lyon/);
  assert.match(replaceMsg, /Memory usage: 3\/10 items/);
  assert.equal(parseHomeMemory(stored).facts[0], "Lives in Lyon");

  const missMsg = await tool.execute({ action: "replace", fact: "Nonexistent fact", replacement: "Whatever" });
  assert.match(missMsg, /No exact match found/);
  assert.doesNotMatch(missMsg, /Replaced/);

  const listMsg = await tool.execute({ action: "list" });
  assert.match(listMsg, /Memory usage: 3\/10 items/);

  // Nudge messaging near and at capacity
  let full = "";
  for (let i = 1; i <= 8; i++) full = addMemoryFact(full, "fact", `Unique benchmark entry ${i}`);
  let fullStored = full;
  const nearFullTool = createHomeMemoryTool({
    name: "manage_memory",
    maxItems: 10,
    onRead: async () => fullStored,
    onRemember: async () => {},
    onForget: async () => 0,
    onReplace: async () => 0,
  });
  const nearMsg = await nearFullTool.execute({ action: "list" });
  assert.match(nearMsg, /Memory usage: 8\/10 items/);
  assert.match(nearMsg, /nearly full/);

  // Tool without onReplace explains itself instead of failing
  const noReplaceTool = createHomeMemoryTool({
    onRead: async () => stored,
    onRemember: async () => {},
    onForget: async () => 0,
  });
  const unavailable = await noReplaceTool.execute({ action: "replace", fact: "Lives in Lyon", replacement: "Lives in Nice" });
  assert.match(unavailable, /Replace is not available/);
});

test("6. injected memory facts get stable ids and outcome telemetry round-trips factsApplied", async (t) => {
  const scratch = await mkdirScratch("nexus-memory-outcome-");
  t.after(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  const rawMemory = "## Preferences\n- Prefers concise answers\n\n## Remembered Facts\n- Lives in Paris";
  const facts = extractMemoryFacts(rawMemory);
  assert.equal(facts.length, 2);
  assert.ok(facts[0].id.startsWith("mem_"));
  assert.equal(memoryFactId("  Prefers   concise answers "), facts[0].id);
  assert.equal(facts[0].preview, "Prefers concise answers");

  await recordMemoryOutcome(scratch, facts, "passed");
  await recordMemoryOutcome(scratch, [facts[0].id], "failed");
  const stats = await loadMemoryStats(scratch);
  const pref = stats.find((s) => s.id === facts[0].id);
  assert.ok(pref);
  assert.equal(pref.appliedCount, 2);
  assert.equal(pref.successCount, 1);
  assert.equal(pref.failureCount, 1);
  assert.equal(pref.lastOutcome, "failed");
  assert.equal(pref.preview, "Prefers concise answers");

  await recordRunOutcome(scratch, {
    sessionId: "sess-mem",
    mode: "auto",
    taskKind: "general",
    model: "gpt-4.1",
    provider: "OpenAI",
    verification: "passed",
    repairs: 0,
    toolCalls: 4,
    inputTokens: 800,
    outputTokens: 200,
    totalTokens: 1000,
    estimatedCost: 0.005,
    durationMs: 1500,
    changedFilesCount: 0,
    lessonsExtracted: 0,
    factsApplied: [facts[0].id, facts[0].id, facts[1].id],
    requestSummary: "Summarize my preferences",
  });
  const outcomes = await readRunOutcomes(scratch);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(outcomes[0].factsApplied, [facts[0].id, facts[1].id]);

  const fb = await recordUserFeedback(scratch, "sess-mem", "undone");
  assert.equal(fb.updated, true);
  assert.deepEqual(fb.factsApplied, [facts[0].id, facts[1].id]);
  assert.deepEqual(fb.skillsLoaded, []);
  assert.deepEqual(fb.appliedLessonIds, []);
});

test("7. pre-compaction memory flush prompt parses with the shared candidate parser", () => {
  const prompt = buildCompactionMemoryFlushPrompt({
    taskKind: "code",
    transcript: "User: always run npm run check before finishing\nAssistant: Noted, I will run npm run check.",
    existingMemory: "## Remembered Facts\n- Uses pnpm for installs",
  });
  assert.match(prompt, /about to be compacted/);
  assert.match(prompt, /"replaces"/);
  assert.match(prompt, /Uses pnpm for installs/);
  assert.match(prompt, /npm run check/);

  const parsed = parseCandidateFacts(
    JSON.stringify({
      candidates: [
        { category: "preference", fact: "Always run npm run check before finishing", replaces: "Runs tests before finishing" },
      ],
    })
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].replaces, "Runs tests before finishing");
});
