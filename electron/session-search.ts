// Full-text search over past conversations (Home chats + Code sessions) using
// node:sqlite FTS5 — zero native dependencies, mirroring the notebook vectors
// store's runtime approach. When node:sqlite/FTS5 is unavailable the search
// reports itself unavailable instead of failing the run.
//
// The index is a disposable cache: every search call syncs changed messages
// (hash-compared), prunes deleted ones, and queries with bm25 ranking + snippet.

import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { tool } from "./agentcore/tools.js";

export interface SessionSearchMessage {
  role: "user" | "assistant" | "event";
  text: string;
  kind?: string;
}

export interface SessionSearchRecord {
  id: string;
  title?: string;
  createdAt?: string;
  messages: SessionSearchMessage[];
}

export interface SessionSearchHit {
  sessionId: string;
  title: string;
  date: string;
  role: string;
  messageIndex: number;
  snippet: string;
}

export interface SessionSearchResult {
  hits: SessionSearchHit[];
  available: boolean;
  error?: string;
}

let ftsAvailable: boolean | null = null;

async function loadSqlite(): Promise<any | null> {
  if (ftsAvailable === false) return null;
  try {
    const mod: any = await import("node:sqlite");
    if (ftsAvailable === null) {
      const probe = new mod.DatabaseSync(":memory:");
      probe.exec("CREATE VIRTUAL TABLE probe USING fts5(x)");
      try {
        probe.close();
      } catch { /* ignore */ }
      ftsAvailable = true;
    }
    return mod;
  } catch {
    ftsAvailable = false;
    return null;
  }
}

function isIndexableMessage(message: SessionSearchMessage): boolean {
  if (!message || (message.role !== "user" && message.role !== "assistant")) return false;
  // Skip status/tool/token/usage/context/artifact/thinking rows — only real
  // conversational text is searchable.
  if (message.kind && message.kind !== "assistant") return false;
  return String(message.text || "").trim().length >= 3;
}

function rowHash(title: string, text: string): string {
  return crypto.createHash("sha1").update(`${title}\n${text}`).digest("hex").slice(0, 20);
}

/** Builds a safe FTS5 MATCH expression (quoted tokens joined by OR). */
export function buildSessionFtsQuery(raw: string): string {
  const tokens = String(raw || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .map((token) => token.replace(/["*()^:]/g, "").trim())
    .filter((token) => token.length >= 2)
    .slice(0, 8);
  if (!tokens.length) return "";
  return [...new Set(tokens)].map((token) => `"${token}"`).join(" OR ");
}

function syncIndex(db: any, sessions: SessionSearchRecord[]): void {
  db.exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(session_id UNINDEXED, message_index UNINDEXED, role UNINDEXED, title, text, tokenize='unicode61 remove_diacritics 2')"
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS message_hashes (session_id TEXT NOT NULL, message_index INTEGER NOT NULL, text_hash TEXT NOT NULL, PRIMARY KEY(session_id, message_index))"
  );

  const existing = new Map<string, string>();
  for (const row of db.prepare("SELECT session_id, message_index, text_hash FROM message_hashes").all()) {
    existing.set(`${row.session_id}\u0000${row.message_index}`, String(row.text_hash || ""));
  }
  const deleteFts = db.prepare("DELETE FROM messages_fts WHERE session_id = ? AND message_index = ?");
  const deleteHash = db.prepare("DELETE FROM message_hashes WHERE session_id = ? AND message_index = ?");
  const insertFts = db.prepare(
    "INSERT INTO messages_fts (session_id, message_index, role, title, text) VALUES (?, ?, ?, ?, ?)"
  );
  const insertHash = db.prepare(
    "INSERT INTO message_hashes (session_id, message_index, text_hash) VALUES (?, ?, ?)"
  );

  const validKeys = new Set<string>();
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const session of sessions) {
      const sessionId = String(session?.id || "").trim();
      if (!sessionId) continue;
      const title = String(session.title || "").trim().slice(0, 200);
      const messages = Array.isArray(session.messages) ? session.messages : [];
      for (let index = 0; index < messages.length; index++) {
        const message = messages[index];
        if (!isIndexableMessage(message)) continue;
        const text = String(message.text || "").trim().slice(0, 20_000);
        const key = `${sessionId}\u0000${index}`;
        validKeys.add(key);
        const hash = rowHash(title, text);
        if (existing.get(key) === hash) continue;
        if (existing.has(key)) {
          deleteFts.run(sessionId, index);
          deleteHash.run(sessionId, index);
        }
        insertFts.run(sessionId, index, message.role, title, text);
        insertHash.run(sessionId, index, hash);
      }
    }
    for (const key of existing.keys()) {
      if (validKeys.has(key)) continue;
      const separator = key.indexOf("\u0000");
      const sessionId = key.slice(0, separator);
      const messageIndex = Number(key.slice(separator + 1));
      deleteFts.run(sessionId, messageIndex);
      deleteHash.run(sessionId, messageIndex);
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Syncs the FTS index for the given sessions and returns ranked matches.
 * Reuses the index file at `indexPath`; safe to call repeatedly.
 */
export async function searchSessionHistory(options: {
  indexPath: string;
  sessions: SessionSearchRecord[];
  query: string;
  limit?: number;
}): Promise<SessionSearchResult> {
  const matchQuery = buildSessionFtsQuery(options.query);
  if (!matchQuery) return { hits: [], available: true };
  const mod = await loadSqlite();
  if (!mod) return { hits: [], available: false, error: "SQLite FTS5 is not available in this runtime." };
  try {
    await fs.mkdir(path.dirname(options.indexPath), { recursive: true });
    const db = new mod.DatabaseSync(options.indexPath);
    try {
      db.exec("PRAGMA busy_timeout=5000");
      syncIndex(db, Array.isArray(options.sessions) ? options.sessions : []);
      const limit = Math.min(Math.max(Math.floor(options.limit ?? 5), 1), 20);
      const rows = db
        .prepare(
          `SELECT session_id AS sessionId, message_index AS messageIndex, role, title,
                  snippet(messages_fts, 4, '[', ']', '…', 14) AS snippet
           FROM messages_fts
           WHERE messages_fts MATCH ?
           ORDER BY bm25(messages_fts)
           LIMIT ?`
        )
        .all(matchQuery, limit);
      const sessionsById = new Map(options.sessions.map((session) => [session.id, session]));
      const hits: SessionSearchHit[] = rows.map((row: any) => {
        const session = sessionsById.get(String(row.sessionId || ""));
        return {
          sessionId: String(row.sessionId || ""),
          title: String(row.title || session?.title || "(untitled)"),
          date: String(session?.createdAt || "").slice(0, 10),
          role: String(row.role || ""),
          messageIndex: Number(row.messageIndex || 0),
          snippet: String(row.snippet || "").replace(/\s+/g, " ").trim(),
        };
      });
      return { hits, available: true };
    } finally {
      try {
        db.close();
      } catch { /* ignore */ }
    }
  } catch (error) {
    return { hits: [], available: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function formatSessionSearchResults(hits: SessionSearchHit[], query: string): string {
  if (!hits.length) return `No past conversations matched "${String(query || "").trim()}".`;
  return (
    `Top ${hits.length} past conversation match(es):\n` +
    hits
      .map((hit, index) => {
        const date = hit.date ? `[${hit.date}] ` : "";
        const snippet = hit.snippet.length > 320 ? `${hit.snippet.slice(0, 320)}…` : hit.snippet;
        return `${index + 1}. ${date}${hit.title} (session ${hit.sessionId}, msg #${hit.messageIndex + 1}, ${hit.role}): ${snippet}`;
      })
      .join("\n")
  );
}

/** Model-facing tool wrapper over a search callback wired by the host process. */
export function createSessionSearchTool(options: {
  search: (query: string, limit: number) => Promise<string>;
  /** Optional auxiliary LLM synthesizer to turn raw snippets into a concise answer. */
  synthesize?: (query: string, rawHits: string) => Promise<string | null>;
}) {
  return tool(
    async ({ query, limit }: { query: string; limit?: number }) => {
      try {
        const text = String(query || "").trim();
        if (!text) return "A non-empty search query is required.";
        const max = Math.min(Math.max(Math.floor(limit ?? 5), 1), 10);
        const raw = await options.search(text, max);
        if (options.synthesize && raw && !raw.startsWith("No past conversations")) {
          try {
            const summary = await options.synthesize(text, raw);
            if (summary && summary.trim()) {
              return `${summary.trim()}\n\n---\nSources:\n${raw}`;
            }
          } catch { /* fall back to raw snippets */ }
        }
        return raw;
      } catch (error) {
        return `Session search failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    {
      name: "session_search",
      description:
        "Full-text search over past conversations (Home chats and Code sessions). Use when the user refers to something discussed earlier that is not in the current context ('what did we decide about X', 'the document I asked about last week'). Returns ranked snippets with session id, date, role, and message index.",
      schema: z.object({
        query: z.string().min(2).max(200).describe("Keywords describing what to find in past conversations."),
        limit: z.number().int().min(1).max(10).optional().describe("Maximum matching snippets to return (default 5)."),
      }),
    }
  );
}
