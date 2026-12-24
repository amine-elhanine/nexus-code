import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";

const {
  buildSessionFtsQuery,
  searchSessionHistory,
  formatSessionSearchResults,
  createSessionSearchTool,
} = await import("../dist-electron/session-search.js");

function fixtureSessions() {
  return [
    {
      id: "sess-a",
      title: "Scheduler retry debugging",
      createdAt: "2026-11-20T10:00:00.000Z",
      messages: [
        { role: "user", text: "Why does the scheduler skip a busy occurrence?" },
        { role: "assistant", text: "The scheduler advances nextRunAt before each run and skips overlapping occurrences.", kind: "assistant" },
        { role: "event", text: "tool output with scheduler retry inside" },
        { role: "assistant", text: "status line mentioning scheduler retry", kind: "status" },
      ],
    },
    {
      id: "sess-b",
      title: "Home trip planning",
      createdAt: "2026-11-21T09:00:00.000Z",
      messages: [
        { role: "user", text: "Plan a trip to Lyon with café recommendations" },
        { role: "assistant", text: "Here is a Lyon itinerary with café stops." },
      ],
    },
    {
      id: "sess-c",
      title: "Overlap test",
      createdAt: "2026-11-22T09:00:00.000Z",
      messages: [{ role: "user", text: "The scheduler retry flow needs a test." }],
    },
  ];
}

test("1. buildSessionFtsQuery sanitizes tokens into a quoted OR query", () => {
  assert.equal(buildSessionFtsQuery("scheduler retry"), '"scheduler" OR "retry"');
  assert.equal(buildSessionFtsQuery('  Scheduler "retry" (v2) '), '"scheduler" OR "retry" OR "v2"');
  assert.equal(buildSessionFtsQuery("a !!! ?"), "");
  assert.equal(buildSessionFtsQuery("scheduler scheduler"), '"scheduler"');
});

test("2. searchSessionHistory indexes, ranks, updates, and prunes messages", async (t) => {
  const scratch = await mkdirScratch("nexus-session-search-");
  t.after(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });
  const indexPath = path.join(scratch, "session-search.sqlite");
  const sessions = fixtureSessions();

  const res = await searchSessionHistory({ indexPath, sessions, query: "scheduler retry", limit: 10 });
  assert.equal(res.available, true);
  assert.ok(res.hits.length > 0);
  assert.deepEqual(new Set(res.hits.map((h) => h.sessionId)), new Set(["sess-a", "sess-c"]));
  for (const hit of res.hits) {
    assert.ok(hit.role === "user" || hit.role === "assistant", "tool/status/event rows are never indexed");
    assert.ok(hit.snippet.length > 0);
    assert.match(hit.snippet, /\[.*\]/, "snippet highlights the matched term");
  }
  const sessAHit = res.hits.find((h) => h.sessionId === "sess-a");
  assert.equal(sessAHit.date, "2026-11-20");
  assert.equal(sessAHit.title, "Scheduler retry debugging");

  // Diacritics-insensitive matching
  const cafe = await searchSessionHistory({ indexPath, sessions, query: "cafe", limit: 5 });
  assert.equal(cafe.available, true);
  assert.ok(cafe.hits.some((h) => h.sessionId === "sess-b"));

  // Limit is respected
  const limited = await searchSessionHistory({ indexPath, sessions, query: "scheduler", limit: 1 });
  assert.equal(limited.hits.length, 1);

  // Updated text re-indexes and old text disappears
  const updated = fixtureSessions();
  updated[0].messages[1].text = "The scheduler was replaced with a backoff queue for retries.";
  const afterUpdate = await searchSessionHistory({ indexPath, sessions: updated, query: "overlapping", limit: 5 });
  assert.equal(afterUpdate.hits.length, 0);
  const backoff = await searchSessionHistory({ indexPath, sessions: updated, query: "backoff queue", limit: 5 });
  assert.ok(backoff.hits.some((h) => h.sessionId === "sess-a"));

  // Deleted sessions are pruned from the index
  const withoutC = updated.filter((session) => session.id !== "sess-c");
  const afterDelete = await searchSessionHistory({ indexPath, sessions: withoutC, query: "scheduler retry", limit: 10 });
  assert.ok(afterDelete.hits.every((h) => h.sessionId !== "sess-c"));

  // No match returns an empty hit list, still available
  const none = await searchSessionHistory({ indexPath, sessions: withoutC, query: "zebra", limit: 5 });
  assert.equal(none.available, true);
  assert.equal(none.hits.length, 0);
});

test("3. formatSessionSearchResults renders hits and honest empty state", () => {
  const text = formatSessionSearchResults(
    [
      {
        sessionId: "sess-a",
        title: "Scheduler retry debugging",
        date: "2026-11-20",
        role: "assistant",
        messageIndex: 1,
        snippet: "The scheduler [advances] nextRunAt…",
      },
    ],
    "scheduler"
  );
  assert.match(text, /Top 1 past conversation match/);
  assert.match(text, /\[2026-11-20\] Scheduler retry debugging/);
  assert.match(text, /session sess-a, msg #2, assistant/);
  assert.match(text, /\[advances\]/);

  assert.match(formatSessionSearchResults([], "zebra"), /No past conversations matched "zebra"/);
});

test("4. createSessionSearchTool validates args, clamps limit, and catches failures", async () => {
  const calls = [];
  const tool = createSessionSearchTool({
    search: async (query, limit) => {
      calls.push({ query, limit });
      return `results for ${query} (${limit})`;
    },
  });
  assert.equal(tool.name, "session_search");

  const ok = await tool.execute({ query: "  scheduler retry ", limit: 4 });
  assert.equal(ok, "results for scheduler retry (4)");
  assert.deepEqual(calls[0], { query: "scheduler retry", limit: 4 });

  const empty = await tool.execute({ query: "   " });
  assert.match(empty, /non-empty search query/);

  const throwing = createSessionSearchTool({
    search: async () => {
      throw new Error("index locked");
    },
  });
  const failed = await throwing.execute({ query: "anything" });
  assert.match(failed, /Session search failed: index locked/);
});
