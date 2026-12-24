// Structured local user model (Phase 4 — the local, no-hosted-service
// equivalent of Hermes/Honcho user modeling).
//
// Derived deterministically from Home long-term memory and ranked by the
// per-fact outcome stats (`memory-stats.json`): each bullet is classified into
// a stable set of sections (identity, preferences, communication style,
// current goals, working agreements, durable facts), usage-ranked, and rendered
// under a fixed character budget so it can be injected into prompts cheaply.
//
// This is a VIEW over Home memory — it never mutates memory. Consolidation
// (deduping/merging memory bullets) lives in home-memory-service.ts.

import { parseHomeMemory, type HomeMemoryStructure } from "./home-memory-service.js";

export interface UserModelUsageStat {
  preview: string;
  appliedCount?: number;
  successCount: number;
  failureCount: number;
}

export interface UserModel {
  version: 1;
  generatedAt: string;
  sourceItems: number;
  identity: string[];
  preferences: string[];
  communication: string[];
  goals: string[];
  workingAgreements: string[];
  facts: string[];
}

// Bullets that describe HOW the assistant should talk/format, not what the
// user prefers in general (tools/stack/process).
const COMMUNICATION_PATTERN =
  /\b(tone|language|concise|brief|verbose|formal|casual|french|english|spanish|arabic|respond|reply|answer|explain|style|writing|format|bullet|markdown|paragraph|detail|short|long|summar(?:y|ise|ize)|emoji|emojis|register|s'il|tu|vous)\b/i;

function normalizeKey(text: string): string {
  return String(text || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function dedupeItems(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = String(raw || "").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function usageScore(
  item: string,
  statsByPreview: Map<string, UserModelUsageStat>
): { score: number; applied: number } {
  const stat = statsByPreview.get(normalizeKey(item).slice(0, 140));
  if (!stat) return { score: 0.5, applied: 0 }; // unknown = neutral prior
  const total = stat.successCount + stat.failureCount;
  // Bayesian-smoothed success rate (prior: 1 success + 1 failure = neutral).
  const score = (stat.successCount + 1) / (total + 2);
  return { score, applied: stat.appliedCount ?? 0 };
}

function rankByUsage(items: string[], statsByPreview: Map<string, UserModelUsageStat>): string[] {
  return dedupeItems(items)
    .map((text, index) => ({ text, index, ...usageScore(text, statsByPreview) }))
    .sort((a, b) => b.score - a.score || b.applied - a.applied || a.index - b.index)
    .map((entry) => entry.text);
}

/** Builds the structured user model from Home memory (pure, deterministic). */
export function buildUserModel(
  memoryRaw: string,
  options: { stats?: UserModelUsageStat[]; now?: string } = {}
): UserModel {
  const struct: HomeMemoryStructure = parseHomeMemory(memoryRaw || "");
  const statsByPreview = new Map<string, UserModelUsageStat>();
  for (const stat of options.stats || []) {
    const key = normalizeKey(stat.preview || "").slice(0, 140);
    if (key) statsByPreview.set(key, stat);
  }

  const rankedPreferences = rankByUsage(struct.preferences, statsByPreview);
  const communication: string[] = [];
  const preferences: string[] = [];
  for (const pref of rankedPreferences) {
    if (COMMUNICATION_PATTERN.test(pref)) communication.push(pref);
    else preferences.push(pref);
  }

  const model: UserModel = {
    version: 1,
    generatedAt: options.now || new Date().toISOString(),
    sourceItems:
      struct.profile.length +
      struct.preferences.length +
      struct.facts.length +
      (struct.lessons?.length ?? 0) +
      struct.context.length,
    identity: rankByUsage(struct.profile, statsByPreview),
    preferences,
    communication,
    goals: rankByUsage(struct.context, statsByPreview),
    workingAgreements: rankByUsage(struct.lessons ?? [], statsByPreview),
    facts: rankByUsage(struct.facts, statsByPreview),
  };
  return model;
}

/**
 * Renders the user model as compact markdown under a fixed character budget.
 * Sections/items that do not fit are dropped lowest-value-first (sections are
 * ordered identity → preferences → style → goals → agreements → facts; within
 * a section, usage ranking already puts low-confidence items last).
 */
export function formatUserModel(model: UserModel, maxChars = 1600): string {
  const sections: Array<{ title: string; items: string[] }> = [
    { title: "Identity", items: model.identity },
    { title: "Preferences", items: model.preferences },
    { title: "Communication style", items: model.communication },
    { title: "Current goals & context", items: model.goals },
    { title: "Working agreements", items: model.workingAgreements },
    { title: "Durable facts", items: model.facts },
  ].filter((section) => section.items.length > 0);
  if (!sections.length) return "";

  const budget = Math.max(120, Math.floor(maxChars));
  let out = "## User Model";
  let used = out.length;
  for (const section of sections) {
    const header = `\n### ${section.title}`;
    if (used + header.length + 12 > budget) break;
    out += header;
    used += header.length;
    for (const item of section.items) {
      const clean = String(item || "").replace(/\s+/g, " ").trim();
      if (!clean) continue;
      const line = `\n- ${clean}`;
      if (used + line.length > budget) {
        const remaining = budget - used - 4;
        if (remaining >= 16) out += `\n- ${clean.slice(0, remaining)}…`;
        used = budget;
        return out.trim();
      }
      out += line;
      used += line.length;
    }
  }
  return out.trim();
}

/** Convenience: build + render in one call (returns "" when memory is empty). */
export function buildUserModelText(
  memoryRaw: string,
  options: { stats?: UserModelUsageStat[]; maxChars?: number; now?: string } = {}
): string {
  const model = buildUserModel(memoryRaw, options);
  return formatUserModel(model, options.maxChars ?? 1600);
}
