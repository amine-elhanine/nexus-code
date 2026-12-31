import type { AgentContextBreakdownEntry, AgentContextSnapshot } from "../types.js";

export type ContextHistoryMessage = {
  createdAt?: string;
  context?: AgentContextSnapshot;
};

export type ContextTimelinePoint = {
  key: string;
  usedTokens: number;
  createdAt?: string;
};

export type ContextUsageTokensHint = {
  usedTokens?: number;
  inputTokens?: number;
  totalTokens?: number;
} | null | undefined;

/**
 * Derive the "added over time" context history from persisted context
 * snapshots. Consecutive snapshots with the same token count (for example the
 * final context event plus the assistant row carrying the same finalContext)
 * are coalesced so the chart only shows real movements.
 */
export function buildContextTimeline(
  messages: ReadonlyArray<ContextHistoryMessage> | null | undefined,
  contextUsage?: ContextUsageTokensHint,
): ContextTimelinePoint[] {
  const points: ContextTimelinePoint[] = [];
  const list = messages || [];
  for (let i = 0; i < list.length; i++) {
    const message = list[i];
    const snapshot = message?.context;
    if (!snapshot || !Number.isFinite(snapshot.usedTokens) || snapshot.usedTokens <= 0) continue;
    const next: ContextTimelinePoint = {
      key: `snapshot-${i}`,
      usedTokens: snapshot.usedTokens,
      createdAt: message.createdAt,
    };
    const last = points[points.length - 1];
    if (last && last.usedTokens === next.usedTokens) {
      last.createdAt = next.createdAt || last.createdAt;
    } else {
      points.push(next);
    }
  }

  const usageTokens =
    contextUsage?.usedTokens || contextUsage?.inputTokens || contextUsage?.totalTokens || 0;
  if (usageTokens > 0) {
    const last = points[points.length - 1];
    if (!last || last.usedTokens !== usageTokens) {
      points.push({ key: "current", usedTokens: usageTokens });
    }
  }
  return points;
}

/** Keep the chart readable for very long sessions while preserving endpoints. */
export function sampleTimeline(points: ContextTimelinePoint[], maxPoints = 64): ContextTimelinePoint[] {
  if (points.length <= maxPoints || maxPoints < 2) return points;
  const sampled: ContextTimelinePoint[] = [];
  const step = (points.length - 1) / (maxPoints - 1);
  let lastIndex = -1;
  for (let i = 0; i < maxPoints; i++) {
    const index = Math.round(i * step);
    if (index === lastIndex) continue;
    lastIndex = index;
    sampled.push(points[index]);
  }
  return sampled;
}

export type ContextCategoryTone =
  | "session"
  | "system"
  | "rules"
  | "tools"
  | "mcp"
  | "plugins"
  | "skills"
  | "other";

export type ContextCategoryDefinition = {
  label: string;
  tone: ContextCategoryTone;
  description: string;
};

export type ContextCategoryRow = ContextCategoryDefinition & {
  tokens: number;
  percent: number;
};

const CATEGORY_DEFINITIONS: Record<string, ContextCategoryDefinition> = {
  messages: {
    label: "Session",
    tone: "session",
    description: "Conversation turns retained in context",
  },
  session: {
    label: "Session",
    tone: "session",
    description: "Conversation turns retained in context",
  },
  "system prompt": {
    label: "System prompt",
    tone: "system",
    description: "Core agent instructions sent with every request",
  },
  system: {
    label: "System prompt",
    tone: "system",
    description: "Core agent instructions sent with every request",
  },
  "meta context": {
    label: "Configuration & rules",
    tone: "rules",
    description: "Project rules, memory, repo map, project instructions, and plugin context",
  },
  "configuration & rules": {
    label: "Configuration & rules",
    tone: "rules",
    description: "Project rules, memory, repo map, project instructions, and plugin context",
  },
  "system tools": {
    label: "Tool catalogue",
    tone: "tools",
    description: "Built-in tool schemas sent with every request",
  },
  "tool catalogue": {
    label: "Tool catalogue",
    tone: "tools",
    description: "Built-in tool schemas sent with every request",
  },
  "mcp tools": {
    label: "MCP tools",
    tone: "mcp",
    description: "Tool schemas exposed by connected MCP servers",
  },
  "plugin tools": {
    label: "Plugin tools",
    tone: "plugins",
    description: "Tool schemas exposed by app plugins",
  },
  skills: {
    label: "Skills",
    tone: "skills",
    description: "Mounted skill catalogue",
  },
};

export function describeContextCategory(rawLabel: string): ContextCategoryDefinition {
  const key = (rawLabel || "").trim().toLowerCase();
  return (
    CATEGORY_DEFINITIONS[key] || {
      label: rawLabel?.trim() || "Other",
      tone: "other",
      description: "Additional context",
    }
  );
}

/** Map raw breakdown entries onto friendly panel categories and sorted rows. */
export function buildContextBreakdown(
  entries: ReadonlyArray<AgentContextBreakdownEntry> | null | undefined,
): ContextCategoryRow[] {
  const merged = new Map<string, ContextCategoryRow>();
  for (const entry of entries || []) {
    if (!entry || !Number.isFinite(entry.tokens) || entry.tokens <= 0) continue;
    const definition = describeContextCategory(entry.label || "Other");
    const existing = merged.get(definition.label);
    if (existing) {
      existing.tokens += entry.tokens;
    } else {
      merged.set(definition.label, { ...definition, tokens: entry.tokens, percent: 0 });
    }
  }
  const rows = Array.from(merged.values());
  const total = rows.reduce((sum, row) => sum + row.tokens, 0);
  for (const row of rows) {
    row.percent = total > 0 ? (row.tokens / total) * 100 : 0;
  }
  rows.sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label));
  return rows;
}
