// Store-backed session search callback: collects all Home chats + Code
// sessions from the persisted store and runs the FTS5 index/search over them.
// Kept separate from session-search.ts so the pure search module stays free of
// Electron-dependent store imports (and testable in plain Node).

import path from "node:path";
import { listHomeSessions, listProjects } from "./store.js";
import {
  formatSessionSearchResults,
  searchSessionHistory,
  type SessionSearchRecord,
} from "./session-search.js";

/** Builds the model-facing search callback over all stored Home + Code sessions. */
export function createStoreSessionSearch(scopeRoot: string): (query: string, limit?: number) => Promise<string> {
  const indexPath = path.join(scopeRoot, ".nexus", "telemetry", "session-search.sqlite");
  return async (query: string, limit = 5): Promise<string> => {
    const sessions: SessionSearchRecord[] = [];
    try {
      const homeSessions = await listHomeSessions();
      for (const session of homeSessions) {
        sessions.push({
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          messages: session.messages as never,
        });
      }
      const projects = await listProjects();
      for (const project of projects) {
        for (const session of project.sessions || []) {
          sessions.push({
            id: session.id,
            title: session.title,
            createdAt: session.createdAt,
            messages: session.messages as never,
          });
        }
      }
    } catch { /* store read is best-effort; search reports what it has */ }
    const res = await searchSessionHistory({ indexPath, sessions, query, limit });
    if (!res.available) return res.error || "Session search is unavailable in this runtime.";
    return formatSessionSearchResults(res.hits, query);
  };
}
