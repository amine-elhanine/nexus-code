import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { tool } from "../agentcore/tools.js";
import { writeFileAtomic } from "../atomic-write.js";
import {
  createSkill,
  globalSkillsDir,
  normalizeSkillModes,
  projectSkillsDir,
  skillVirtualPath,
  upsertFrontmatterKey,
  validateSkillPathAllowed,
  type SkillInfo,
  type SkillMode,
} from "../skills-service.js";
import { redactSecrets } from "./run-telemetry.js";
import type { MemoryCandidate } from "../home-memory-service.js";
import type { CodeTaskJournal } from "../code-task-service.js";
import type { HomeTaskJournal } from "../home-task-service.js";

export interface LessonRecord {
  id: string;
  category: "fact" | "lesson" | "preference" | "workflow";
  summary: string;
  triggerPattern: string;
  fixSummary: string;
  evidence: {
    sessionId: string;
    failCommand?: string;
    failSnippet?: string;
    passCommand?: string;
    changedFiles: string[];
    timestamp: string;
  };
  confidence: number;
  appliedCount: number;
  successCount: number;
  failureCount: number;
  status: "active" | "demoted";
  lastUsedAt: string;
  createdAt: string;
  updatedAt: string;
}

const MAX_LESSONS = 120;
const lessonLocks = new Map<string, Promise<unknown>>();

function withLessonLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath);
  const prev = lessonLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.then(
    () => undefined,
    () => undefined
  );
  lessonLocks.set(key, settled);
  settled.finally(() => {
    if (lessonLocks.get(key) === settled) lessonLocks.delete(key);
  });
  return next;
}

function normalizeSkillSlug(raw: string): string {
  const cleaned = String(raw || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (cleaned.length >= 2) return cleaned;
  return "learned-workflow";
}

function sanitizeFrontmatterScalar(raw: string, maxLen = 320): string {
  return redactSecrets(String(raw || ""))
    .replace(/[\r\n\0]+/g, " ")
    .replace(/---+/g, "- - -")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Formats a learned SKILL.md document with sanitized YAML frontmatter so
 * arbitrary descriptions or caller instructions cannot inject extra frontmatter
 * blocks or break skill parsing. Agent-authored skills default to `status: draft`.
 */
export function buildLearnedSkillBody(
  name: string,
  description: string,
  instructions: string,
  modes: SkillMode[],
  options: { draft?: boolean } = {}
): string {
  const safeSlug = normalizeSkillSlug(name);
  const cleanDesc = sanitizeFrontmatterScalar(description, 320) || "Reusable workflow learned from a verified run.";
  const cleanBody = String(instructions || "").trim();
  // Strip any caller-provided frontmatter block so we guarantee clean metadata.
  const withoutFm = cleanBody.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n*/m, "").trim();
  let body = `---\nname: ${safeSlug}\ndescription: ${cleanDesc}\n---\n\n${withoutFm}\n`;
  if (modes.length) {
    body = upsertFrontmatterKey(body, "modes", modes.join(", "));
  }
  if (options.draft !== false) {
    body = upsertFrontmatterKey(body, "status", "draft");
  }
  return body;
}

/**
 * Promotes a draft learned skill (`status: draft`) to `status: active` after
 * explicit user review/approval in Settings or IPC.
 */
export async function promoteDraftSkill(skillPath: string, projectRoot?: string | null): Promise<SkillInfo> {
  const validated = validateSkillPathAllowed(skillPath, projectRoot);
  const stat = await fs.stat(validated);
  const skillMdPath = stat.isDirectory() ? path.join(validated, "SKILL.md") : validated;
  const raw = await fs.readFile(skillMdPath, "utf8");
  const updated = upsertFrontmatterKey(raw, "status", "active");
  await writeFileAtomic(skillMdPath, updated);

  const fmMatch = updated.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  let name = path.basename(path.dirname(skillMdPath));
  let description = "";
  let modesRaw = "";
  if (fmMatch) {
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const m = line.match(/^([A-Za-z_-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const k = m[1].trim().toLowerCase();
      const v = m[2].trim().replace(/^["']|["']$/g, "");
      if (k === "name" && v) name = v;
      else if (k === "description") description = v;
      else if (k === "modes") modesRaw = v;
    }
  }
  const globalRoot = path.resolve(globalSkillsDir());
  const source: SkillInfo["source"] = path.resolve(skillMdPath).startsWith(`${globalRoot}${path.sep}`) ? "global" : "project";
  return {
    name,
    description,
    path: skillMdPath,
    source,
    modes: normalizeSkillModes(modesRaw),
    status: "active",
  };
}

/**
 * Gives the agent a structured, policy-gated tool to create or refine reusable
 * `SKILL.md` skills when it discovers a non-trivial repeatable workflow.
 * Agent-created skills are tagged `status: draft` until reviewed or promoted.
 */
export function createLearnSkillTool(options: {
  projectRoot: string;
  taskKind: "code" | "general";
  beforeEdit?: (info: { tool: string; files: string[] }) => Promise<string | null>;
  onLearned?: (info: { skill: SkillInfo; updated: boolean }) => void;
}) {
  return tool(
    async ({
      name,
      description,
      instructions,
      scope,
    }: {
      name: string;
      description: string;
      instructions: string;
      scope?: "project" | "global";
    }) => {
      try {
        const slug = normalizeSkillSlug(name);
        const isHome = options.taskKind === "general";
        // Project-scoped skills are strictly Code-mode-only (skills-service contract);
        // Home skills always live in the global library scoped to "home".
        const effectiveScope: "project" | "global" = isHome
          ? "global"
          : scope === "global" || !options.projectRoot
            ? "global"
            : "project";
        const modes: SkillMode[] = isHome ? ["home"] : ["code"];
        const body = buildLearnedSkillBody(slug, description, instructions, modes, { draft: true });

        const targetRoot = effectiveScope === "global" ? globalSkillsDir() : projectSkillsDir(options.projectRoot);
        const skillMdPath = path.join(targetRoot, slug, "SKILL.md");

        let exists = false;
        try {
          await fs.access(skillMdPath);
          exists = true;
        } catch {
          exists = false;
        }

        if (options.beforeEdit) {
          const denied = await options.beforeEdit({
            tool: "learn_skill",
            files: [skillMdPath],
          });
          if (denied) return denied;
        }

        const cleanDesc = sanitizeFrontmatterScalar(description, 320);
        let skill: SkillInfo;
        if (exists) {
          await writeFileAtomic(skillMdPath, body);
          skill = {
            name: slug,
            description: cleanDesc,
            path: skillMdPath,
            source: effectiveScope,
            modes,
            status: "draft",
          };
        } else {
          skill = await createSkill(options.projectRoot, {
            name: slug,
            description: cleanDesc,
            scope: effectiveScope,
            content: body,
            modes,
          });
          skill.status = "draft";
        }

        options.onLearned?.({ skill, updated: exists });
        const vpath = skillVirtualPath(skill);
        return `${exists ? "Updated" : "Created"} reusable skill "${skill.name}" (${effectiveScope} scope, mode: ${modes.join(",")}) at \`${vpath}\` (saved as draft — review/promote in Settings -> Insights). Future runs in this mode will automatically see and load it when relevant.`;
      } catch (error) {
        return `Failed to save learned skill: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    {
      name: "learn_skill",
      description:
        "Save or refine a reusable SKILL.md workflow when you discover a multi-step procedure, domain playbook, build/deploy recipe, or non-obvious troubleshooting pattern that will help future runs. Keep skills concise, actionable, and verified.",
      schema: z.object({
        name: z.string().min(2).max(64).describe("Short kebab-case skill name (e.g. 'electron-ipc-migration', 'executive-deck-workflow')."),
        description: z.string().min(10).max(320).describe("Specific trigger description explaining when future runs should load this skill."),
        instructions: z.string().min(20).describe("Step-by-step operational markdown instructions, exact commands, pitfalls to avoid, and verification steps."),
        scope: z.enum(["project", "global"]).optional().describe("Where to store the skill: 'project' (repo-local .nexus/skills, Code mode default) or 'global' (shared across workspaces, Home mode default)."),
      }),
    }
  );
}

export function lessonsRegistryPath(projectRoot: string): string {
  return path.join(projectRoot, ".nexus", "telemetry", "lessons.json");
}

function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(0.99, Math.round(value * 1000) / 1000));
}

function normalizeTriggerSignature(command: string, snippet: string): string {
  const cleanCmd = redactSecrets(command || "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 80);
  const cleanSnippet = redactSecrets(snippet || "")
    .replace(/[A-Za-z]:\\[^\s:]+|\/[^\s:]+/g, "<path>")
    .replace(/:\d+(?::\d+)?/g, ":<line>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 120);
  return `${cleanCmd}::${cleanSnippet}`.slice(0, 200);
}

export async function loadLessons(projectRoot: string): Promise<LessonRecord[]> {
  if (!projectRoot) return [];
  try {
    const raw = await fs.readFile(lessonsRegistryPath(projectRoot), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is LessonRecord =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as LessonRecord).id === "string" &&
        typeof (item as LessonRecord).summary === "string"
    );
  } catch {
    return [];
  }
}

export async function saveLessons(projectRoot: string, lessons: LessonRecord[]): Promise<void> {
  if (!projectRoot) return;
  const filePath = lessonsRegistryPath(projectRoot);
  await withLessonLock(filePath, async () => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const bounded = [...lessons]
      .sort((a, b) => (b.confidence - a.confidence) || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_LESSONS);
    await writeFileAtomic(filePath, `${JSON.stringify(bounded, null, 2)}\n`);
  });
}

export async function deleteLesson(projectRoot: string, lessonId: string): Promise<LessonRecord[]> {
  const current = await loadLessons(projectRoot);
  const next = current.filter((l) => l.id !== lessonId);
  await saveLessons(projectRoot, next);
  return next;
}

/**
 * Proof-of-Fix Gate: extracts a structured LessonRecord ONLY when an observable
 * failure occurred, a concrete fix/change was applied, and subsequent verification
 * passed cleanly. Failed or unverified runs return null (zero superstition lessons).
 */
export function extractProofOfFixLesson(input: {
  sessionId: string;
  taskKind: "code" | "general";
  request: string;
  verification: string;
  repairs: number;
  changedFiles?: string[];
  codeJournal?: CodeTaskJournal | null;
  homeJournal?: HomeTaskJournal | null;
}): LessonRecord | null {
  if (input.verification !== "passed") return null;
  const now = new Date().toISOString();

  if (input.taskKind === "code" && input.codeJournal) {
    const checks = input.codeJournal.verification || [];
    const firstFailIdx = checks.findIndex((v) => !v.passed);
    if (firstFailIdx < 0) return null;

    const afterFail = checks.slice(firstFailIdx + 1);
    const laterPass = [...afterFail].reverse().find((v) => v.passed);
    if (!laterPass || checks[checks.length - 1]?.passed !== true) return null;

    const changedFiles = [
      ...new Set([...(input.changedFiles || []), ...(input.codeJournal.changedFiles || [])].filter(Boolean)),
    ].slice(0, 12);
    if (changedFiles.length === 0 && input.repairs <= 0) return null;

    const failCheck = checks[firstFailIdx];
    const failCommand = redactSecrets(String(failCheck.command || "")).replace(/\s+/g, " ").trim().slice(0, 100);
    const failSnippet = redactSecrets(String(failCheck.output || failCheck.command || "")).replace(/\s+/g, " ").trim().slice(0, 160);
    const passCommand = redactSecrets(String(laterPass.command || "")).replace(/\s+/g, " ").trim().slice(0, 100);
    const triggerPattern = normalizeTriggerSignature(failCommand, failSnippet);
    const id = `lesson_${crypto.createHash("sha1").update(triggerPattern).digest("hex").slice(0, 12)}`;
    const filesLabel = changedFiles.slice(0, 3).join(", ") || "workspace files";
    const fixSummary = `Modified ${filesLabel} and verified with \`${passCommand || failCommand}\``;
    const summary = `When \`${failCommand}\` fails (${failSnippet.slice(0, 80)}), ${fixSummary}`.slice(0, 240);

    return {
      id,
      category: "lesson",
      summary: redactSecrets(summary),
      triggerPattern,
      fixSummary: redactSecrets(fixSummary).slice(0, 200),
      evidence: {
        sessionId: input.sessionId,
        failCommand,
        failSnippet,
        passCommand,
        changedFiles,
        timestamp: now,
      },
      confidence: 0.72,
      appliedCount: 0,
      successCount: 1,
      failureCount: 0,
      status: "active",
      lastUsedAt: now,
      createdAt: now,
      updatedAt: now,
    };
  }

  if (input.taskKind === "general" && input.homeJournal && input.repairs > 0 && input.homeJournal.outputs.length > 0) {
    const outNames = input.homeJournal.outputs.slice(0, 3).map((o) => path.basename(o));
    const triggerPattern = `home_deliverable::${outNames.map((n) => path.extname(n).toLowerCase() || "file").join("+")}`;
    const id = `lesson_${crypto.createHash("sha1").update(triggerPattern).digest("hex").slice(0, 12)}`;
    return {
      id,
      category: "workflow",
      summary: redactSecrets(`Validate deliverable structure and formatting for ${outNames.join(", ")} before completing`).slice(0, 240),
      triggerPattern,
      fixSummary: `Inspected deliverable output (${outNames.join(", ")}) and repaired validation issues`,
      evidence: {
        sessionId: input.sessionId,
        changedFiles: outNames,
        timestamp: now,
      },
      confidence: 0.7,
      appliedCount: 0,
      successCount: 1,
      failureCount: 0,
      status: "active",
      lastUsedAt: now,
      createdAt: now,
      updatedAt: now,
    };
  }

  return null;
}

export async function upsertProofOfFixLesson(projectRoot: string, candidate: LessonRecord): Promise<LessonRecord[]> {
  const existing = await loadLessons(projectRoot);
  const idx = existing.findIndex((l) => l.id === candidate.id || l.triggerPattern === candidate.triggerPattern);
  const next = [...existing];
  if (idx >= 0) {
    const prev = next[idx];
    next[idx] = {
      ...prev,
      summary: candidate.summary,
      fixSummary: candidate.fixSummary,
      evidence: candidate.evidence,
      confidence: clampConfidence(prev.confidence + 0.08),
      successCount: prev.successCount + 1,
      status: "active",
      lastUsedAt: candidate.updatedAt,
      updatedAt: candidate.updatedAt,
    };
  } else {
    next.push(candidate);
  }
  await saveLessons(projectRoot, next);
  return next;
}

export async function recordLessonOutcome(
  projectRoot: string,
  lessonIds: string[],
  outcome: "passed" | "failed" | "undone"
): Promise<LessonRecord[]> {
  if (!projectRoot || !lessonIds.length) return [];
  const targetIds = new Set(lessonIds);
  const existing = await loadLessons(projectRoot);
  let changed = false;
  const now = new Date().toISOString();
  const next = existing.map((lesson) => {
    if (!targetIds.has(lesson.id)) return lesson;
    changed = true;
    const appliedCount = lesson.appliedCount + 1;
    const successCount = outcome === "passed" ? lesson.successCount + 1 : lesson.successCount;
    const failureCount = outcome === "passed" ? lesson.failureCount : lesson.failureCount + 1;
    const delta = outcome === "passed" ? 0.08 : outcome === "undone" ? -0.3 : -0.2;
    const confidence = clampConfidence(lesson.confidence + delta);
    const shouldDemote = confidence < 0.35 || (failureCount >= 3 && successCount < failureCount);
    return {
      ...lesson,
      appliedCount,
      successCount,
      failureCount,
      confidence,
      status: shouldDemote ? ("demoted" as const) : ("active" as const),
      lastUsedAt: now,
      updatedAt: now,
    };
  });
  if (changed) {
    await saveLessons(projectRoot, next);
  }
  return next;
}

/**
 * Applies monotonic half-life confidence decay to stale unused lessons and
 * automatically demotes entries whose confidence drops below 0.35.
 */
export function applyLessonDecay(lessons: LessonRecord[], nowMs = Date.now(), halfLifeDays = 45): LessonRecord[] {
  const halfLife = Math.max(1, halfLifeDays);
  return lessons.map((lesson) => {
    const refMs = Date.parse(lesson.lastUsedAt || lesson.updatedAt || lesson.createdAt);
    if (!Number.isFinite(refMs) || nowMs <= refMs) return lesson;
    const ageDays = (nowMs - refMs) / 86_400_000;
    if (ageDays < 1) return lesson;
    const decayed = clampConfidence(lesson.confidence * Math.pow(0.5, ageDays / halfLife));
    return {
      ...lesson,
      confidence: decayed,
      status: decayed < 0.35 ? "demoted" : lesson.status,
    };
  });
}

export function selectApplicableLessons(lessons: LessonRecord[], request: string, limit = 5): LessonRecord[] {
  const active = lessons.filter((l) => l.status === "active" && l.confidence >= 0.35);
  if (!active.length || limit <= 0) return [];
  const tokens = String(request || "")
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .filter((t) => t.length >= 3);
  const tokenSet = new Set(tokens);

  const scored = active.map((lesson) => {
    const haystack = `${lesson.triggerPattern} ${lesson.summary} ${lesson.fixSummary} ${(lesson.evidence?.changedFiles || []).join(" ")}`.toLowerCase();
    let hits = 0;
    for (const tok of tokenSet) {
      if (haystack.includes(tok)) hits++;
    }
    const score = (hits > 0 ? 1 + hits * 0.6 : 0.35) * lesson.confidence;
    return { lesson, score, hits };
  });

  scored.sort((a, b) => (b.score - a.score) || (b.lesson.confidence - a.lesson.confidence));
  return scored.slice(0, limit).map((s) => s.lesson);
}

/**
 * Deterministic post-run reflection (zero LLM calls): extracts high-confidence
 * facts and self-healing lessons directly from verified run telemetry.
 */
export function deriveDeterministicLessons(input: {
  taskKind: "code" | "general";
  supervisorRepairs: number;
  verification: string;
  codeJournal?: CodeTaskJournal | null;
  homeJournal?: HomeTaskJournal | null;
  existingMemory?: string;
}): MemoryCandidate[] {
  const existing = (input.existingMemory || "").toLowerCase();
  const out: MemoryCandidate[] = [];

  if (input.taskKind === "code" && input.codeJournal) {
    const passingCmds = (input.codeJournal.verification || [])
      .filter((v) => v.passed && v.command && v.command.length <= 100)
      .map((v) => v.command.trim());
    const uniquePassing = [...new Set(passingCmds)];
    for (const cmd of uniquePassing.slice(-2)) {
      const fact = `Verified working check command in this repository: \`${cmd}\``;
      if (!existing.includes(cmd.toLowerCase()) && !existing.includes(fact.toLowerCase())) {
        out.push({ category: "fact", fact: fact.slice(0, 200) });
      }
    }

    if (input.supervisorRepairs > 0 && input.verification === "passed") {
      const firstFail = input.codeJournal.verification.find((v) => !v.passed);
      if (firstFail) {
        const snippet = (firstFail.output || firstFail.command).replace(/\s+/g, " ").trim().slice(0, 110);
        const lesson = `Self-healed verification failure on \`${firstFail.command.slice(0, 50)}\` (${snippet}) — verify before finishing`.slice(0, 200);
        if (!existing.includes(lesson.toLowerCase())) {
          out.push({ category: "lesson", fact: lesson });
        }
      }
    }
  } else if (input.taskKind === "general" && input.homeJournal) {
    if (input.supervisorRepairs > 0 && input.verification === "passed" && input.homeJournal.outputs.length > 0) {
      const outNames = input.homeJournal.outputs.slice(0, 2).map((o) => path.basename(o)).join(", ");
      const lesson = `When producing ${outNames}, validate deliverable structure and content completeness directly before concluding`.slice(0, 200);
      if (!existing.includes(lesson.toLowerCase())) {
        out.push({ category: "lesson", fact: lesson });
      }
    }
  }

  return out;
}

/**
 * Decides whether a Code run merits a post-run LLM self-improvement / memory
 * extraction pass (mirrors `shouldExtractMemory` for Home runs).
 */
export function shouldExtractCodeMemory(
  request: string,
  response: string,
  opts: { repairs?: number; changedFilesCount?: number; toolCallCount?: number } = {}
): boolean {
  const req = (request || "").trim();
  const res = (response || "").trim();
  if (!req || !res || res.length > 16_000) return false;
  if ((opts.repairs ?? 0) > 0) return true;
  if (
    /\b(remember|always|never|convention|prefer|don't use|do not use|from now on|make sure to|our stack|we use|keep in mind|rule of thumb)\b/i.test(
      req
    )
  ) {
    return res.length >= 10;
  }
  return (opts.changedFilesCount ?? 0) >= 2 && res.length >= 120;
}

/**
 * Builds the post-run reflection & memory extraction prompt for both Home and
 * Code runs, including the `lesson` category for self-improvement.
 */
export function buildSelfImprovementExtractionPrompt(params: {
  taskKind: "code" | "general";
  request: string;
  response: string;
  repairs?: number;
  repairSummary?: string;
}): string {
  const scopeNote =
    params.taskKind === "code"
      ? "this software engineering repository"
      : "the user across future assistant chats";
  const categoryGuide =
    params.taskKind === "code"
      ? `'fact' (verified repo truths, commands, paths, env requirements), 'preference' (coding/style/testing conventions), 'context' (architectural decisions or active milestones), 'lesson' (root causes, pitfalls, or self-healing fixes learned from errors/repairs), or 'profile' (user's role)`
      : `'profile' (identity, role, background), 'preference' (tone, format, tools, language), 'fact' (durable personal/domain facts), 'lesson' (reusable workflow/quality lessons learned), or 'context' (ongoing projects/goals)`;
  const repairNote =
    (params.repairs ?? 0) > 0
      ? `\nSelf-healing repairs occurred (${params.repairs}x)${params.repairSummary ? `: ${params.repairSummary}` : ""}. If a concrete pitfall or fix pattern was discovered, capture it as a concise 'lesson'.`
      : "";

  return (
    `Reflect on this completed turn for ${scopeNote} and extract durable long-term memory candidates.\n` +
    `Return JSON ONLY: {"candidates":[{"category":"profile|preference|fact|context|lesson","fact":"..."}]}.\n` +
    `Categories: ${categoryGuide}.\n` +
    `Rules: at most 4 candidates; each fact one concise sentence (8-200 chars); durable and actionable for future runs.\n` +
    `NEVER include transient details: greetings, file diffs, line counts, tables, URLs, or one-off task output.\n` +
    `Return {"candidates":[]} when nothing durable was learned.${repairNote}\n\n` +
    `User: ${params.request.slice(0, 900)}\nAssistant: ${params.response.slice(0, 2600)}`
  );
}
