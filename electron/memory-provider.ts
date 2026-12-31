// Pluggable MemoryProvider architecture (Phase 8 — Hermes/Honcho/Mem0 parity).
// Supports Built-in local memory (with optional portable MEMORY.md / USER.md
// sync), Honcho dialectic user modeling REST API, and Mem0 REST API. Every
// external call is time-bounded and degrades gracefully on error so runs never
// fail because an optional memory service is offline.

import { promises as fs } from "node:fs";
import path from "node:path";

export type MemoryProviderConfig = {
  kind: "builtin" | "honcho" | "mem0";
  baseUrl?: string;
  apiKey?: string;
  workspaceId?: string;
  userId?: string;
};

export type MemoryPrefetchContext = {
  query: string;
  sessionId?: string;
  mode: "home" | "code";
};

export type MemorySyncTurnContext = {
  userMessage: string;
  assistantMessage: string;
  sessionId?: string;
  mode: "home" | "code";
};

export interface MemoryProvider {
  readonly id: string;
  readonly name: string;
  prefetch(ctx: MemoryPrefetchContext): Promise<string>;
  syncTurn(ctx: MemorySyncTurnContext): Promise<void>;
  onSessionEnd?(sessionId: string): Promise<void>;
}

type FetchLike = typeof fetch;

export class BuiltinMemoryProvider implements MemoryProvider {
  readonly id = "builtin";
  readonly name = "Built-in Local Memory";
  private readonly profileDir?: string;

  constructor(options: { profileDir?: string } = {}) {
    this.profileDir = options.profileDir;
  }

  async prefetch(_ctx: MemoryPrefetchContext): Promise<string> {
    if (!this.profileDir) return "";
    const parts: string[] = [];
    for (const file of ["USER.md", "MEMORY.md"]) {
      try {
        const text = (await fs.readFile(path.join(this.profileDir, "memories", file), "utf8")).trim();
        if (text) parts.push(`### ${file}\n${text.slice(0, 2000)}`);
      } catch { /* optional file */ }
    }
    return parts.join("\n\n");
  }

  async syncTurn(_ctx: MemorySyncTurnContext): Promise<void> {
    // Built-in extraction continues to run through home-memory-service/self-improvement.
  }
}

export class HonchoMemoryProvider implements MemoryProvider {
  readonly id = "honcho";
  readonly name = "Honcho User Modeling";
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly workspaceId: string;
  private readonly peerId: string;
  private readonly fetchImpl: FetchLike;

  constructor(config: MemoryProviderConfig, fetchImpl: FetchLike = fetch) {
    this.baseUrl = (config.baseUrl || "https://api.honcho.dev").replace(/\/+$/, "");
    this.apiKey = config.apiKey || "";
    this.workspaceId = config.workspaceId || "nexus";
    this.peerId = config.userId || "user";
    this.fetchImpl = fetchImpl;
  }

  async prefetch(ctx: MemoryPrefetchContext): Promise<string> {
    if (!this.apiKey) return "";
    try {
      const res = await this.fetchImpl(
        `${this.baseUrl}/v2/workspaces/${encodeURIComponent(this.workspaceId)}/peers/${encodeURIComponent(this.peerId)}/representation`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ query: ctx.query.slice(0, 500) }),
          signal: AbortSignal.timeout(5_000),
        },
      );
      if (!res.ok) return "";
      const json = (await res.json()) as { representation?: string; summary?: string };
      return String(json.representation || json.summary || "").trim().slice(0, 2000);
    } catch {
      return "";
    }
  }

  async syncTurn(ctx: MemorySyncTurnContext): Promise<void> {
    if (!this.apiKey || !ctx.sessionId) return;
    try {
      await this.fetchImpl(
        `${this.baseUrl}/v2/workspaces/${encodeURIComponent(this.workspaceId)}/sessions/${encodeURIComponent(ctx.sessionId)}/messages`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            messages: [
              { peer_id: this.peerId, content: ctx.userMessage.slice(0, 2000) },
              { peer_id: "nexus-assistant", content: ctx.assistantMessage.slice(0, 2000) },
            ],
          }),
          signal: AbortSignal.timeout(5_000),
        },
      );
    } catch { /* best effort */ }
  }
}

export class Mem0MemoryProvider implements MemoryProvider {
  readonly id = "mem0";
  readonly name = "Mem0";
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly userId: string;
  private readonly fetchImpl: FetchLike;

  constructor(config: MemoryProviderConfig, fetchImpl: FetchLike = fetch) {
    this.baseUrl = (config.baseUrl || "https://api.mem0.ai").replace(/\/+$/, "");
    this.apiKey = config.apiKey || "";
    this.userId = config.userId || "nexus-user";
    this.fetchImpl = fetchImpl;
  }

  async prefetch(ctx: MemoryPrefetchContext): Promise<string> {
    if (!this.apiKey) return "";
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/memories/search/`, {
        method: "POST",
        headers: { authorization: `Token ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ query: ctx.query.slice(0, 500), user_id: this.userId, limit: 8 }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return "";
      const json = (await res.json()) as Array<{ memory?: string }> | { results?: Array<{ memory?: string }> };
      const items = Array.isArray(json) ? json : (Array.isArray(json?.results) ? json.results : []);
      const lines = items.map((i) => String(i?.memory || "").trim()).filter(Boolean).slice(0, 8);
      return lines.length ? lines.map((l) => `- ${l}`).join("\n") : "";
    } catch {
      return "";
    }
  }

  async syncTurn(ctx: MemorySyncTurnContext): Promise<void> {
    if (!this.apiKey) return;
    try {
      await this.fetchImpl(`${this.baseUrl}/v1/memories/`, {
        method: "POST",
        headers: { authorization: `Token ${this.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          user_id: this.userId,
          messages: [
            { role: "user", content: ctx.userMessage.slice(0, 2000) },
            { role: "assistant", content: ctx.assistantMessage.slice(0, 2000) },
          ],
        }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch { /* best effort */ }
  }
}

export function createMemoryProvider(
  config: MemoryProviderConfig | undefined,
  options: { profileDir?: string; fetchImpl?: FetchLike } = {},
): MemoryProvider {
  if (config?.kind === "honcho") return new HonchoMemoryProvider(config, options.fetchImpl);
  if (config?.kind === "mem0") return new Mem0MemoryProvider(config, options.fetchImpl);
  return new BuiltinMemoryProvider({ profileDir: options.profileDir });
}
