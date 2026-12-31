// Context sidebar helpers: "added over time" timeline derivation from session
// context snapshots, downsampling, and friendly breakdown category mapping.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildContextBreakdown,
  buildContextTimeline,
  describeContextCategory,
  sampleTimeline,
} from "../src/utils/contextPanel.ts";

const snapshot = (usedTokens) => ({
  usedTokens,
  contextWindow: 128_000,
  compactionThreshold: 108_800,
  estimated: false,
});

test("buildContextTimeline reads persisted snapshots and coalesces duplicate token counts", () => {
  const messages = [
    { createdAt: "2026-01-01T10:00:00Z", context: snapshot(1200) },
    { createdAt: "2026-01-01T10:01:00Z", context: snapshot(1200) },
    { createdAt: "2026-01-01T10:02:00Z", context: snapshot(3400) },
    { createdAt: "2026-01-01T10:03:00Z" },
    { createdAt: "2026-01-01T10:04:00Z", context: snapshot(3400) },
  ];
  const timeline = buildContextTimeline(messages, {
    usedTokens: 3400,
    inputTokens: 3400,
    outputTokens: 0,
    totalTokens: 3400,
    estimatedCost: null,
  });
  assert.equal(timeline.length, 2);
  assert.deepEqual(
    timeline.map((point) => point.usedTokens),
    [1200, 3400],
  );
  assert.equal(timeline[0].createdAt, "2026-01-01T10:01:00Z");
  assert.equal(timeline[1].createdAt, "2026-01-01T10:04:00Z");
});

test("buildContextTimeline appends the current usage point when it moved past the last snapshot", () => {
  const messages = [
    { createdAt: "2026-01-01T10:00:00Z", context: snapshot(1200) },
    { createdAt: "2026-01-01T10:01:00Z", context: snapshot(3400) },
  ];
  const timeline = buildContextTimeline(messages, { usedTokens: 2500 });
  assert.deepEqual(
    timeline.map((point) => point.usedTokens),
    [1200, 3400, 2500],
  );
  assert.equal(timeline[2].key, "current");
});

test("buildContextTimeline falls back to a single current point without snapshots", () => {
  const empty = buildContextTimeline([], undefined);
  assert.deepEqual(empty, []);

  const fallback = buildContextTimeline(
    [{ createdAt: "2026-01-01T10:00:00Z" }],
    { inputTokens: 9000, totalTokens: 9500 },
  );
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].usedTokens, 9000);
});

test("buildContextTimeline ignores zero/invalid snapshots", () => {
  const timeline = buildContextTimeline([
    { context: snapshot(0) },
    { context: snapshot(Number.NaN) },
    { context: snapshot(-5) },
    { context: snapshot(800) },
  ]);
  assert.deepEqual(
    timeline.map((point) => point.usedTokens),
    [800],
  );
});

test("sampleTimeline caps long histories while preserving endpoints", () => {
  const points = Array.from({ length: 100 }, (_, i) => ({
    key: `p-${i}`,
    usedTokens: (i + 1) * 100,
  }));
  const sampled = sampleTimeline(points, 10);
  assert.equal(sampled.length, 10);
  assert.equal(sampled[0].key, "p-0");
  assert.equal(sampled[sampled.length - 1].key, "p-99");
  assert.ok(sampleTimeline(points.slice(0, 5), 10).length === 5);
});

test("describeContextCategory maps runtime breakdown labels to friendly panel categories", () => {
  assert.equal(describeContextCategory("Messages").label, "Session");
  assert.equal(describeContextCategory("System prompt").label, "System prompt");
  assert.equal(describeContextCategory("Meta context").label, "Configuration & rules");
  assert.equal(describeContextCategory("System tools").label, "Tool catalogue");
  assert.equal(describeContextCategory("MCP tools").label, "MCP tools");
  assert.equal(describeContextCategory("Plugin tools").label, "Plugin tools");
  assert.equal(describeContextCategory("Skills").label, "Skills");
  assert.equal(describeContextCategory("Custom bucket").label, "Custom bucket");
  assert.equal(describeContextCategory("Custom bucket").tone, "other");
});

test("buildContextBreakdown merges aliases, sorts descending, and computes relative percentages", () => {
  const rows = buildContextBreakdown([
    { label: "Messages", tokens: 1200 },
    { label: "System prompt", tokens: 2100 },
    { label: "Meta context", tokens: 400 },
    { label: "System tools", tokens: 1700 },
    { label: "Skills", tokens: 600 },
    { label: "Session", tokens: 300 },
    { label: "Ignored empty", tokens: 0 },
  ]);
  assert.deepEqual(
    rows.map((row) => row.label),
    ["System prompt", "Tool catalogue", "Session", "Skills", "Configuration & rules"],
  );
  const total = rows.reduce((sum, row) => sum + row.tokens, 0);
  assert.equal(total, 6300);
  assert.equal(rows[0].tokens, 2100);
  assert.equal(rows[0].tone, "system");
  assert.equal(rows[2].tokens, 1500);
  assert.equal(rows[2].tone, "session");
  assert.ok(Math.abs(rows[0].percent - (2100 / 6300) * 100) < 1e-9);
  assert.ok(Math.abs(rows.reduce((sum, row) => sum + row.percent, 0) - 100) < 1e-9);
});

test("buildContextBreakdown handles empty and missing entries", () => {
  assert.deepEqual(buildContextBreakdown(undefined), []);
  assert.deepEqual(buildContextBreakdown([]), []);
});
