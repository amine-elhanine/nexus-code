import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { tool } from "../agentcore/tools.js";
import { writeFileAtomic } from "../atomic-write.js";
import { scanUntrustedMarkdown } from "../skill-security.js";
import {
  createSkill,
  globalSkillsDir,
  listAllSkills,
  normalizeSkillModes,
  projectSkillsDir,
  skillVirtualPath,
  upsertFrontmatterKey,
  validateSkillPathAllowed,
  type SkillInfo,
  type SkillMode,
} from "../skills-service.js";
import { redactSecrets } from "./run-telemetry.js";
import { parseHomeMemory, selectRelevantHomeMemory, type MemoryCandidate } from "../home-memory-service.js";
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

interface PersistLearnedSkillInput {
  projectRoot: string;
  scope: "project" | "global";
  modes: SkillMode[];
  name: string;
  description: string;
  instructions: string;
  draft?: boolean;
  allowOverwrite?: boolean;
  beforeEdit?: (info: { tool: string; files: string[] }) => Promise<string | null>;
}

type PersistLearnedSkillResult =
  | { ok: true; skill: SkillInfo; updated: boolean }
  | { ok: false; denied?: string; exists?: boolean; error?: string };

/**
 * Shared writer for agent-authored skills. Builds sanitized frontmatter
 * (drafts unless explicitly promoted), refuses overwrites when
 * `allowOverwrite` is false, and runs the edit gate before touching disk.
 */
async function persistLearnedSkill(input: PersistLearnedSkillInput): Promise<PersistLearnedSkillResult> {
  try {
    const slug = normalizeSkillSlug(input.name);
    const draft = input.draft !== false;
    const body = buildLearnedSkillBody(slug, input.description, input.instructions, input.modes, { draft });
    const targetRoot = input.scope === "global" ? globalSkillsDir() : projectSkillsDir(input.projectRoot);
    const skillMdPath = path.join(targetRoot, slug, "SKILL.md");

    let exists = false;
    try {
      await fs.access(skillMdPath);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists && input.allowOverwrite === false) {
      return { ok: false, exists: true };
    }

    if (input.beforeEdit) {
      const denied = await input.beforeEdit({
        tool: "learn_skill",
        files: [skillMdPath],
      });
      if (denied) return { ok: false, denied };
    }

    const cleanDesc = sanitizeFrontmatterScalar(input.description, 320);
    let skill: SkillInfo;
    if (exists) {
      await writeFileAtomic(skillMdPath, body);
      skill = {
        name: slug,
        description: cleanDesc,
        path: skillMdPath,
        source: input.scope,
        modes: [...input.modes],
        ...(draft ? { status: "draft" as const } : {}),
      };
    } else {
      skill = await createSkill(input.projectRoot, {
        name: slug,
        description: cleanDesc,
        scope: input.scope,
        content: body,
        modes: input.modes,
      });
      if (draft) skill.status = "draft";
    }
    return { ok: true, skill, updated: exists };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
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
        const isHome = options.taskKind === "general";
        // Project-scoped skills are strictly Code-mode-only (skills-service contract);
        // Home skills always live in the global library scoped to "home".
        const effectiveScope: "project" | "global" = isHome
          ? "global"
          : scope === "global" || !options.projectRoot
            ? "global"
            : "project";
        const modes: SkillMode[] = isHome ? ["home"] : ["code"];
        const result = await persistLearnedSkill({
          projectRoot: options.projectRoot,
          scope: effectiveScope,
          modes,
          name,
          description,
          instructions,
          draft: true,
          allowOverwrite: true,
          beforeEdit: options.beforeEdit,
        });
        if (!result.ok) {
          if (result.denied) return result.denied;
          return `Failed to save learned skill: ${result.error || "unknown error"}`;
        }
        const { skill, updated } = result;
        options.onLearned?.({ skill, updated });
        const vpath = skillVirtualPath(skill);
        return `${updated ? "Updated" : "Created"} reusable skill "${skill.name}" (${effectiveScope} scope, mode: ${modes.join(",")}) at \`${vpath}\` (saved as draft — review/promote in Settings -> Insights). Future runs in this mode will automatically see and load it when relevant.`;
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

async function writeLessonsUnlocked(filePath: string, lessons: LessonRecord[]): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const bounded = [...lessons]
    .sort((a, b) => (b.confidence - a.confidence) || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, MAX_LESSONS);
  await writeFileAtomic(filePath, `${JSON.stringify(bounded, null, 2)}\n`);
}

export async function saveLessons(projectRoot: string, lessons: LessonRecord[]): Promise<void> {
  if (!projectRoot) return;
  const filePath = lessonsRegistryPath(projectRoot);
  await withLessonLock(filePath, () => writeLessonsUnlocked(filePath, lessons));
}

export async function deleteLesson(projectRoot: string, lessonId: string): Promise<LessonRecord[]> {
  if (!projectRoot) return [];
  const filePath = lessonsRegistryPath(projectRoot);
  return withLessonLock(filePath, async () => {
    const current = await loadLessons(projectRoot);
    const next = current.filter((l) => l.id !== lessonId);
    await writeLessonsUnlocked(filePath, next);
    return next;
  });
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
  if (!projectRoot) return [];
  const filePath = lessonsRegistryPath(projectRoot);
  return withLessonLock(filePath, async () => {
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
    await writeLessonsUnlocked(filePath, next);
    return next;
  });
}

export async function recordLessonOutcome(
  projectRoot: string,
  lessonIds: string[],
  outcome: "passed" | "failed" | "undone"
): Promise<LessonRecord[]> {
  if (!projectRoot || !lessonIds.length) return [];
  const targetIds = new Set(lessonIds);
  const filePath = lessonsRegistryPath(projectRoot);
  return withLessonLock(filePath, async () => {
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
      await writeLessonsUnlocked(filePath, next);
    }
    return next;
  });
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
  existingMemory?: string;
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
  const existing = String(params.existingMemory || "").trim().slice(0, 2500);
  const existingNote = existing
    ? `\nExisting memory — do NOT re-add items already stated here. When a candidate updates, corrects, or contradicts an existing item, set "replaces" to that item's EXACT wording so the old bullet is retired:\n${existing}\n`
    : "";

  return (
    `Reflect on this completed turn for ${scopeNote} and extract durable long-term memory candidates.\n` +
    `Return JSON ONLY: {"candidates":[{"category":"profile|preference|fact|context|lesson","fact":"...","replaces":"exact existing item this supersedes (optional)"}]}.\n` +
    `Categories: ${categoryGuide}.\n` +
    `Rules: at most 4 candidates; each fact one concise sentence (8-200 chars); durable and actionable for future runs.\n` +
    `NEVER include transient details: greetings, file diffs, line counts, tables, URLs, or one-off task output.\n` +
    `Return {"candidates":[]} when nothing durable was learned.${repairNote}${existingNote}\n` +
    `User: ${params.request.slice(0, 900)}\nAssistant: ${params.response.slice(0, 2600)}`
  );
}

// ── Closed-loop skill learning ──────────────────────────────────────────────
// Complex successful runs propose draft SKILL.md candidates, every skill
// loaded during a run feeds a per-root outcome stats registry, and failed runs
// that loaded a skill propose reviewable patches. Nothing here ever activates
// a skill or overwrites an existing one: drafts and patches require explicit
// human promotion/apply in Settings → Insights.

export interface SkillCandidate {
  name: string;
  description: string;
  instructions: string;
}

export type SkillOutcome = "passed" | "failed" | "undone";

export interface SkillOutcomeStat {
  name: string;
  appliedCount: number;
  successCount: number;
  failureCount: number;
  lastOutcome: SkillOutcome;
  lastUsedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface SkillPatchCandidate {
  id: string;
  skillName: string;
  skillPath: string;
  description?: string;
  instructions: string;
  reason: string;
  evidence: {
    sessionId: string;
    request: string;
    failureSummary: string;
    timestamp: string;
  };
  status: "pending" | "applied" | "dismissed";
  createdAt: string;
  updatedAt: string;
}

const MAX_SKILL_STATS = 200;
const MAX_SKILL_CANDIDATES = 30;
const MAX_SKILL_INSTRUCTIONS_CHARS = 12_000;

function extractJsonObject(text: string): unknown | null {
  if (!text || !text.trim()) return null;
  try {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const raw = (fenced ? fenced[1] : text).trim();
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    return JSON.parse(raw.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
}

/**
 * Strips a model-provided frontmatter block and code fence so the canonical
 * metadata built by buildLearnedSkillBody stays authoritative, then redacts
 * secrets before the instructions are persisted.
 */
function sanitizeSkillInstructions(raw: string): string {
  let text = String(raw || "").replace(/\r\n/g, "\n").trim();
  text = text.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n*/m, "").trim();
  text = text.replace(/^```(?:markdown|md)?\s*\n/i, "").replace(/\n```\s*$/i, "").trim();
  return redactSecrets(text).slice(0, MAX_SKILL_INSTRUCTIONS_CHARS);
}

/**
 * Write gate for automatic skill proposal: only complex, successful runs
 * merit a reflection call. Trivial edits, failed runs, greetings, and short
 * answers are rejected before any LLM cost is spent.
 */
export function shouldProposeSkillCandidate(input: {
  taskKind: "code" | "general";
  verification: string;
  repairs?: number;
  toolCalls?: number;
  changedFilesCount?: number;
  request: string;
  response: string;
}): boolean {
  const req = String(input.request || "").trim();
  const res = String(input.response || "").trim();
  if (!req || !res || res.length < 80 || res.length > 16_000) return false;
  if (
    /^(hi|hello|hey|yo|good\s+(morning|afternoon|evening)|thanks|thank you|ok|okay|continue|yes|no)\b/i.test(req) &&
    req.length < 30
  ) {
    return false;
  }
  if (input.taskKind === "code") {
    if (input.verification !== "passed") return false;
    return (input.repairs ?? 0) > 0 || (input.toolCalls ?? 0) >= 10 || (input.changedFilesCount ?? 0) >= 3;
  }
  if (input.verification === "failed" || input.verification === "interrupted") return false;
  return (input.repairs ?? 0) > 0 || (input.toolCalls ?? 0) >= 8;
}

export function buildSkillCandidatePrompt(params: {
  taskKind: "code" | "general";
  request: string;
  response: string;
  repairs?: number;
  toolCalls?: number;
  changedFiles?: string[];
}): string {
  const changed = (params.changedFiles || []).filter(Boolean).slice(0, 8).join(", ");
  return (
    `Review this completed run and decide whether it produced a genuinely reusable, multi-step workflow worth saving as a SKILL.md skill for future runs.\n` +
    `Return JSON ONLY: {"skill":{"name":"kebab-case-name","description":"when future runs should load this skill","instructions":"markdown workflow instructions"}} or {"skill":null}.\n` +
    `Rules:\n` +
    `- Propose a skill ONLY for a repeatable procedure (build/test/deploy recipes, document workflows, multi-file refactors, domain playbooks). Never for one-off answers, trivial edits, or general knowledge.\n` +
    `- name: 2-64 lowercase letters, digits, or dashes.\n` +
    `- description: 10-320 chars stating concrete trigger conditions.\n` +
    `- instructions: concise numbered steps with exact commands, paths/patterns, pitfalls, and a verification step; no secrets; no session-specific details.\n` +
    `- Return {"skill":null} when in doubt.\n\n` +
    `Run context: taskKind=${params.taskKind}; repairs=${params.repairs ?? 0}; toolCalls=${params.toolCalls ?? 0}${changed ? `; changedFiles=${changed}` : ""}.\n` +
    `User: ${String(params.request || "").slice(0, 900)}\nAssistant: ${String(params.response || "").slice(0, 2600)}`
  );
}

export function parseSkillCandidate(text: string): SkillCandidate | null {
  const parsed = extractJsonObject(text) as { skill?: unknown } | null;
  if (!parsed || typeof parsed !== "object") return null;
  const rawSkill = (parsed as { skill?: unknown }).skill;
  if (!rawSkill || typeof rawSkill !== "object") return null;
  const obj = rawSkill as Record<string, unknown>;
  const rawName = String(obj.name || "").trim();
  if (!/^[a-z0-9][a-z0-9 _-]{1,80}$/i.test(rawName)) return null;
  const description = sanitizeFrontmatterScalar(String(obj.description || ""), 320);
  const instructions = sanitizeSkillInstructions(String(obj.instructions || ""));
  if (description.length < 10) return null;
  if (instructions.length < 40) return null;
  return { name: normalizeSkillSlug(rawName), description, instructions };
}

/**
 * Persists an automatically proposed skill as a draft. Returns null when any
 * skill with that name already exists (any scope/library) — automatic learning
 * must never clobber or duplicate an existing playbook.
 */
export async function saveAutoSkillCandidate(input: {
  projectRoot: string;
  scope: "global" | "project";
  modes: SkillMode[];
  candidate: SkillCandidate;
}): Promise<{ skill: SkillInfo; updated: boolean } | null> {
  const slug = normalizeSkillSlug(input.candidate.name);
  try {
    const existing = await listAllSkills(input.projectRoot);
    if (existing.some((s) => s.name.toLowerCase() === slug.toLowerCase())) return null;
  } catch {
    /* collision check is best-effort; persistLearnedSkill still refuses overwrite */
  }
  const result = await persistLearnedSkill({
    projectRoot: input.projectRoot,
    scope: input.scope,
    modes: input.modes,
    name: slug,
    description: input.candidate.description,
    instructions: input.candidate.instructions,
    draft: true,
    allowOverwrite: false,
  });
  if (!result.ok) return null;
  return { skill: result.skill, updated: result.updated };
}

export function skillStatsPath(projectRoot: string): string {
  return path.join(projectRoot, ".nexus", "telemetry", "skill-stats.json");
}

export async function loadSkillStats(projectRoot: string): Promise<SkillOutcomeStat[]> {
  if (!projectRoot) return [];
  try {
    const raw = await fs.readFile(skillStatsPath(projectRoot), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SkillOutcomeStat =>
        Boolean(item) && typeof item === "object" && typeof (item as SkillOutcomeStat).name === "string"
    );
  } catch {
    return [];
  }
}

/**
 * Records the outcome of every skill that was loaded during a run. Stats are
 * keyed case-insensitively and bounded to the most recently used entries.
 */
export async function recordSkillOutcome(
  projectRoot: string,
  skillNames: string[],
  outcome: SkillOutcome
): Promise<SkillOutcomeStat[]> {
  if (!projectRoot) return [];
  const names = [...new Set((skillNames || []).map((n) => String(n || "").trim()).filter(Boolean))].slice(0, 12);
  if (!names.length) return loadSkillStats(projectRoot);
  const filePath = skillStatsPath(projectRoot);
  return withLessonLock(filePath, async () => {
    const current = await loadSkillStats(projectRoot);
    const now = new Date().toISOString();
    const byKey = new Map(current.map((s) => [s.name.toLowerCase(), { ...s }]));
    for (const name of names) {
      const key = name.toLowerCase();
      const prev = byKey.get(key);
      if (prev) {
        prev.appliedCount += 1;
        if (outcome === "passed") prev.successCount += 1;
        else prev.failureCount += 1;
        prev.lastOutcome = outcome;
        prev.lastUsedAt = now;
        prev.updatedAt = now;
      } else {
        byKey.set(key, {
          name,
          appliedCount: 1,
          successCount: outcome === "passed" ? 1 : 0,
          failureCount: outcome === "passed" ? 0 : 1,
          lastOutcome: outcome,
          lastUsedAt: now,
          createdAt: now,
          updatedAt: now,
        });
      }
    }
    const bounded = [...byKey.values()]
      .sort((a, b) => (b.lastUsedAt || "").localeCompare(a.lastUsedAt || ""))
      .slice(0, MAX_SKILL_STATS);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await writeFileAtomic(filePath, `${JSON.stringify(bounded, null, 2)}\n`);
    return bounded;
  });
}

export function skillCandidatesPath(projectRoot: string): string {
  return path.join(projectRoot, ".nexus", "telemetry", "skill-candidates.json");
}

export async function loadSkillCandidates(projectRoot: string): Promise<SkillPatchCandidate[]> {
  if (!projectRoot) return [];
  try {
    const raw = await fs.readFile(skillCandidatesPath(projectRoot), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SkillPatchCandidate =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as SkillPatchCandidate).id === "string" &&
        typeof (item as SkillPatchCandidate).skillPath === "string"
    );
  } catch {
    return [];
  }
}

async function writeSkillCandidatesUnlocked(filePath: string, candidates: SkillPatchCandidate[]): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const bounded = [...candidates]
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))
    .slice(0, MAX_SKILL_CANDIDATES);
  await writeFileAtomic(filePath, `${JSON.stringify(bounded, null, 2)}\n`);
}

async function saveSkillCandidates(projectRoot: string, candidates: SkillPatchCandidate[]): Promise<void> {
  if (!projectRoot) return;
  const filePath = skillCandidatesPath(projectRoot);
  await withLessonLock(filePath, () => writeSkillCandidatesUnlocked(filePath, candidates));
}

/** Auto-patching is limited to user-owned global/project skill libraries. */
function isPatchableSkillPath(skillPath: string, projectRoot: string): boolean {
  const resolved = path.resolve(skillPath);
  const roots = [path.resolve(globalSkillsDir()), path.resolve(projectSkillsDir(projectRoot))];
  return roots.some((root) => resolved.startsWith(`${root}${path.sep}`));
}

/**
 * Resolves a skill name reported by `loadedSkillNamesFromMessages` to a
 * patchable user skill (never a system/bundled skill).
 */
export async function findLoadedSkillInfo(projectRoot: string, skillName: string): Promise<SkillInfo | null> {
  try {
    const all = await listAllSkills(projectRoot);
    const match = all.find((s) => s.name.toLowerCase() === String(skillName || "").toLowerCase());
    if (!match || match.source === "system") return null;
    if (!isPatchableSkillPath(match.path, projectRoot)) return null;
    return match;
  } catch {
    return null;
  }
}

export function buildSkillPatchPrompt(params: {
  skillName: string;
  skillContent: string;
  request: string;
  response: string;
  failureSummary: string;
}): string {
  return (
    `A run that loaded the skill "${params.skillName}" ended with verification FAILED. Review the current SKILL.md and propose a revised version that fixes the gap revealed by this failure.\n` +
    `Return JSON ONLY: {"patch":{"description":"updated trigger description","instructions":"revised markdown instructions"}} or {"patch":null}.\n` +
    `Rules:\n` +
    `- Keep the skill's scope and working parts; change only what the failure evidence shows was missing, wrong, or ambiguous.\n` +
    `- instructions: a complete replacement markdown body with numbered steps, exact commands, pitfalls, and a verification step; no secrets; no session-specific details.\n` +
    `- description: optional revised trigger description (10-320 chars); omit to keep the current one.\n` +
    `- Return {"patch":null} when the failure is unrelated to the skill or no safe improvement is clear.\n\n` +
    `Failure summary: ${String(params.failureSummary || "").slice(0, 600)}\n` +
    `User: ${String(params.request || "").slice(0, 700)}\n` +
    `Assistant: ${String(params.response || "").slice(0, 1200)}\n\n` +
    `Current SKILL.md:\n${String(params.skillContent || "").slice(0, 6000)}`
  );
}

export function parseSkillPatch(text: string): { description?: string; instructions: string } | null {
  const parsed = extractJsonObject(text) as { patch?: unknown } | null;
  if (!parsed || typeof parsed !== "object") return null;
  const rawPatch = (parsed as { patch?: unknown }).patch;
  if (!rawPatch || typeof rawPatch !== "object") return null;
  const obj = rawPatch as Record<string, unknown>;
  const instructions = sanitizeSkillInstructions(String(obj.instructions || ""));
  if (instructions.length < 40) return null;
  const description = sanitizeFrontmatterScalar(String(obj.description || ""), 320);
  return {
    ...(description.length >= 10 ? { description } : {}),
    instructions,
  };
}

/**
 * Stores a reviewable patch candidate for an existing skill. One pending
 * candidate per skill path: a newer failure replaces the older proposal.
 */
export async function upsertSkillPatchCandidate(
  projectRoot: string,
  input: {
    skillName: string;
    skillPath: string;
    description?: string;
    instructions: string;
    reason: string;
    sessionId: string;
    request: string;
    failureSummary: string;
  }
): Promise<SkillPatchCandidate | null> {
  if (!projectRoot || !isPatchableSkillPath(input.skillPath, projectRoot)) return null;
  let validatedPath: string;
  try {
    validatedPath = validateSkillPathAllowed(input.skillPath, projectRoot);
  } catch {
    return null;
  }
  const instructions = sanitizeSkillInstructions(input.instructions);
  if (instructions.length < 40) return null;
  const filePath = skillCandidatesPath(projectRoot);
  return withLessonLock(filePath, async () => {
    const now = new Date().toISOString();
    const existing = await loadSkillCandidates(projectRoot);
    const id = `skillpatch_${crypto.createHash("sha1").update(validatedPath).digest("hex").slice(0, 12)}`;
    const idx = existing.findIndex((c) => c.skillPath === validatedPath || c.id === id);
    // A newer failure proposal replaces the pending one; carry over its proposed
    // description when the newer proposal omits one so the improvement is kept.
    const priorDescription = idx >= 0 && existing[idx].status === "pending" ? existing[idx].description : undefined;
    const description = input.description ?? priorDescription;
    const nextCandidate: SkillPatchCandidate = {
      id,
      skillName: normalizeSkillSlug(input.skillName || path.basename(path.dirname(validatedPath))),
      skillPath: validatedPath,
      ...(description ? { description: sanitizeFrontmatterScalar(description, 320) } : {}),
      instructions,
      reason: redactSecrets(String(input.reason || "")).replace(/\s+/g, " ").trim().slice(0, 400),
      evidence: {
        sessionId: String(input.sessionId || "").slice(0, 120),
        request: redactSecrets(String(input.request || "")).replace(/\s+/g, " ").trim().slice(0, 300),
        failureSummary: redactSecrets(String(input.failureSummary || "")).replace(/\s+/g, " ").trim().slice(0, 500),
        timestamp: now,
      },
      status: "pending",
      createdAt: idx >= 0 ? existing[idx].createdAt : now,
      updatedAt: now,
    };
    const next = idx >= 0 ? existing.map((c, i) => (i === idx ? nextCandidate : c)) : [...existing, nextCandidate];
    await writeSkillCandidatesUnlocked(filePath, next);
    return nextCandidate;
  });
}

/**
 * Applies a pending patch candidate to its SKILL.md: preserves the existing
 * frontmatter (optionally updating `description`), replaces the markdown body,
 * and marks the candidate applied. Only explicit user action calls this.
 */
export async function applySkillPatchCandidate(
  projectRoot: string,
  candidateId: string
): Promise<{ candidate: SkillPatchCandidate; skill: SkillInfo }> {
  const filePath = skillCandidatesPath(projectRoot);
  return withLessonLock(filePath, async () => {
    const candidates = await loadSkillCandidates(projectRoot);
    const idx = candidates.findIndex((c) => c.id === candidateId);
    if (idx < 0) throw new Error("Skill patch candidate not found.");
    const candidate = candidates[idx];
    if (candidate.status !== "pending") throw new Error(`Skill patch candidate is already ${candidate.status}.`);
    if (!isPatchableSkillPath(candidate.skillPath, projectRoot)) {
      throw new Error("Skill patch target is outside the editable skill libraries.");
    }
    const validatedPath = validateSkillPathAllowed(candidate.skillPath, projectRoot);
    const current = await fs.readFile(validatedPath, "utf8");
    const fmMatch = current.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const frontmatter = fmMatch ? fmMatch[0].trimEnd() : "";
    let name = candidate.skillName;
    let description = candidate.description || "";
    let modesRaw = "";
    let draft = false;
    if (fmMatch) {
      for (const line of fmMatch[1].split(/\r?\n/)) {
        const m = line.match(/^([A-Za-z_-]+)\s*:\s*(.*)$/);
        if (!m) continue;
        const k = m[1].trim().toLowerCase();
        const v = m[2].trim().replace(/^["']|["']$/g, "");
        if (k === "name" && v) name = v;
        else if (k === "description" && !candidate.description && v) description = v;
        else if (k === "modes") modesRaw = v;
        else if (k === "status") draft = v.toLowerCase() === "draft";
      }
    }
    const nextFrontmatter = candidate.description
      ? upsertFrontmatterKey(frontmatter, "description", sanitizeFrontmatterScalar(candidate.description, 320))
      : frontmatter;
    const body = candidate.instructions.trim();
    const updatedFile = nextFrontmatter ? `${nextFrontmatter}\n\n${body}\n` : `${body}\n`;
    await writeFileAtomic(validatedPath, updatedFile);

    const now = new Date().toISOString();
    const applied: SkillPatchCandidate = { ...candidate, status: "applied", updatedAt: now };
    const next = candidates.map((c, i) => (i === idx ? applied : c));
    await writeSkillCandidatesUnlocked(filePath, next);

    const globalRoot = path.resolve(globalSkillsDir());
    const source: SkillInfo["source"] = path.resolve(validatedPath).startsWith(`${globalRoot}${path.sep}`) ? "global" : "project";
    const skill: SkillInfo = {
      name,
      description,
      path: validatedPath,
      source,
      modes: normalizeSkillModes(modesRaw),
      status: draft ? "draft" : "active",
    };
    return { candidate: applied, skill };
  });
}

export async function dismissSkillPatchCandidate(
  projectRoot: string,
  candidateId: string
): Promise<SkillPatchCandidate[]> {
  if (!projectRoot) return [];
  const filePath = skillCandidatesPath(projectRoot);
  return withLessonLock(filePath, async () => {
    const candidates = await loadSkillCandidates(projectRoot);
    const idx = candidates.findIndex((c) => c.id === candidateId);
    if (idx < 0) return candidates;
    const now = new Date().toISOString();
    const next = candidates.map((c, i) => (i === idx ? { ...c, status: "dismissed" as const, updatedAt: now } : c));
    await writeSkillCandidatesUnlocked(filePath, next);
    return next;
  });
}

// ── Memory fact outcome tracking ────────────────────────────────────────────
// Every memory bullet injected into a run's prompt gets a stable id; the run
// outcome (passed / failed / undone feedback) feeds a per-root stats registry,
// mirroring the lesson and skill loops so memory facts are no longer write-
// only. Facts are keyed by their normalized text hash, never raw text.

export interface MemoryFactRef {
  id: string;
  preview: string;
}

export interface MemoryOutcomeStat {
  id: string;
  preview: string;
  appliedCount: number;
  successCount: number;
  failureCount: number;
  lastOutcome: SkillOutcome;
  lastUsedAt: string;
  createdAt: string;
  updatedAt: string;
}

export function memoryFactId(fact: string): string {
  const normalized = String(fact || "").trim().toLowerCase().replace(/\s+/g, " ");
  return `mem_${crypto.createHash("sha1").update(normalized).digest("hex").slice(0, 12)}`;
}

/** Extracts ids + previews for every memory bullet present in a markdown memory block. */
export function extractMemoryFacts(raw: string): MemoryFactRef[] {
  const struct = parseHomeMemory(raw);
  const items = [
    ...struct.profile,
    ...struct.preferences,
    ...struct.facts,
    ...(struct.lessons ?? []),
    ...struct.context,
  ];
  const out: MemoryFactRef[] = [];
  const seen = new Set<string>();
  for (const text of items) {
    const clean = String(text || "").trim();
    if (!clean) continue;
    const id = memoryFactId(clean);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, preview: clean.slice(0, 140) });
  }
  return out;
}

export function memoryStatsPath(projectRoot: string): string {
  return path.join(projectRoot, ".nexus", "telemetry", "memory-stats.json");
}

export async function loadMemoryStats(projectRoot: string): Promise<MemoryOutcomeStat[]> {
  if (!projectRoot) return [];
  try {
    const raw = await fs.readFile(memoryStatsPath(projectRoot), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is MemoryOutcomeStat =>
        Boolean(item) && typeof item === "object" && typeof (item as MemoryOutcomeStat).id === "string"
    );
  } catch {
    return [];
  }
}

/**
 * Records outcomes for injected memory facts, keyed by fact id. Accepts ids
 * (feedback paths) or `{ id, preview }` refs (run end), bounded to the most
 * recently used entries.
 */
export async function recordMemoryOutcome(
  projectRoot: string,
  facts: Array<string | { id: string; preview?: string }>,
  outcome: SkillOutcome
): Promise<MemoryOutcomeStat[]> {  if (!projectRoot) return [];
  const refs = (facts || [])
    .map((ref) =>
      typeof ref === "string"
        ? { id: String(ref || "").trim(), preview: "" }
        : { id: String(ref?.id || "").trim(), preview: String(ref?.preview || "").trim().slice(0, 140) }
    )
    .filter((ref) => ref.id);
  const unique = [...new Map(refs.map((ref) => [ref.id, ref])).values()].slice(0, 60);
  if (!unique.length) return loadMemoryStats(projectRoot);
  const filePath = memoryStatsPath(projectRoot);
  return withLessonLock(filePath, async () => {
    const current = await loadMemoryStats(projectRoot);
    const now = new Date().toISOString();
    const byId = new Map(current.map((stat) => [stat.id, { ...stat }]));
    for (const ref of unique) {
      const prev = byId.get(ref.id);
      if (prev) {
        prev.appliedCount += 1;
        if (outcome === "passed") prev.successCount += 1;
        else prev.failureCount += 1;
        prev.lastOutcome = outcome;
        if (ref.preview) prev.preview = ref.preview;
        prev.lastUsedAt = now;
        prev.updatedAt = now;
      } else {
        byId.set(ref.id, {
          id: ref.id,
          preview: ref.preview || "(preview unavailable)",
          appliedCount: 1,
          successCount: outcome === "passed" ? 1 : 0,
          failureCount: outcome === "passed" ? 0 : 1,
          lastOutcome: outcome,
          lastUsedAt: now,
          createdAt: now,
          updatedAt: now,
        });
      }
    }
    const bounded = [...byId.values()]
      .sort((a, b) => (b.lastUsedAt || "").localeCompare(a.lastUsedAt || ""))
      .slice(0, MAX_SKILL_STATS);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await writeFileAtomic(filePath, `${JSON.stringify(bounded, null, 2)}\n`);
    return bounded;
  });
}

/**
 * Pre-compaction memory flush prompt: history is about to be summarized and
 * older details dropped from the prompt, so extract anything durable that
 * should survive into long-term memory. Returns the same candidate JSON
 * format as buildSelfImprovementExtractionPrompt (parsed by parseCandidateFacts).
 */
export function buildCompactionMemoryFlushPrompt(params: {
  taskKind: "code" | "general";
  transcript: string;
  existingMemory?: string;
}): string {
  const scopeNote =
    params.taskKind === "code" ? "this software engineering repository" : "the user across future assistant chats";
  const existing = String(params.existingMemory || "").trim().slice(0, 2000);
  const existingNote = existing
    ? `\nExisting memory — do NOT re-add items already stated here. When a candidate updates, corrects, or contradicts an existing item, set "replaces" to that item's EXACT wording:\n${existing}\n`
    : "";
  return (
    `The conversation history below is about to be compacted (older turns will be replaced by a short summary). Extract durable long-term memory for ${scopeNote} that should survive the compaction.\n` +
    `Return JSON ONLY: {"candidates":[{"category":"profile|preference|fact|context|lesson","fact":"...","replaces":"exact existing item this supersedes (optional)"}]}.\n` +
    `Rules: at most 4 candidates; each fact one concise sentence (8-200 chars); durable, verified, and actionable — never transient task details, greetings, diffs, tables, or URLs.\n` +
    `Return {"candidates":[]} when nothing durable would be lost.${existingNote}\n` +
    `Conversation transcript:\n${String(params.transcript || "").slice(0, 8000)}`
  );
}

// ── Embedding-assisted recall ───────────────────────────────────────────────
// Lessons and Home memory used to be surfaced by keyword/token overlap only:
// a reworded lesson never matched, never got applied, and decayed out. These
// wrappers blend keyword hits with cosine similarity from the existing
// embedding service (notebook-embeddings; remote, local Ollama, or the
// deterministic hash fallback) and degrade to the sync keyword selectors on
// any failure/timeout — retrieval can never fail a run.

export type EmbedTextsFn = (texts: string[]) => Promise<number[][]>;

export interface SemanticRecallOptions {
  embed?: EmbedTextsFn;
  timeoutMs?: number;
}

export function semanticCosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (!a || !b || !a.length || !b.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (!normA || !normB) return 0;
  return Math.max(0, Math.min(1, dot / Math.sqrt(normA * normB)));
}

async function embedForRecall(
  texts: string[],
  embed: EmbedTextsFn | undefined,
  timeoutMs: number
): Promise<number[][] | null> {
  if (!texts.length) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const fn: EmbedTextsFn =
      embed ??
      (async (list) => {
        const mod = await import("../notebook-embeddings.js");
        const res = await mod.embedTexts(list);
        return res.vectors;
      });
    const vectors = await Promise.race([
      fn(texts),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("embedding timeout")), Math.max(250, timeoutMs));
      }),
    ]);
    if (!Array.isArray(vectors) || vectors.length !== texts.length) return null;
    if (vectors.some((vector) => !Array.isArray(vector) || vector.length === 0)) return null;
    return vectors as number[][];
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function recallTokens(request: string): string[] {
  return [...new Set(String(request || "").toLowerCase().split(/[^a-z0-9_.-]+/).filter((token) => token.length >= 3))];
}

/**
 * Semantic + keyword lesson selection. Blends token-overlap hits with cosine
 * similarity and falls back to the synchronous keyword selector on failure.
 */
export async function selectApplicableLessonsSemantic(
  lessons: LessonRecord[],
  request: string,
  limit = 5,
  opts: SemanticRecallOptions = {}
): Promise<LessonRecord[]> {
  const active = lessons.filter((lesson) => lesson.status === "active" && lesson.confidence >= 0.35);
  if (!active.length || limit <= 0) return [];
  const tokens = recallTokens(request);
  const haystacks = active.map((lesson) =>
    `${lesson.triggerPattern} ${lesson.summary} ${lesson.fixSummary} ${(lesson.evidence?.changedFiles || []).join(" ")}`.slice(0, 2000)
  );
  const keywordHits = haystacks.map((hay) => {
    const lower = hay.toLowerCase();
    let hits = 0;
    for (const token of tokens) if (lower.includes(token)) hits++;
    return hits;
  });
  const vectors = await embedForRecall(
    [String(request || "").slice(0, 2000), ...haystacks],
    opts.embed,
    opts.timeoutMs ?? 4000
  );
  if (!vectors) return selectApplicableLessons(lessons, request, limit);
  const [queryVec, ...lessonVecs] = vectors;
  const scored = active.map((lesson, index) => {
    const keywordScore = keywordHits[index] > 0 ? 1 + Math.min(keywordHits[index], 4) * 0.25 : 0;
    const semantic = semanticCosineSimilarity(queryVec, lessonVecs[index] || []);
    const combined = keywordScore * 0.45 + semantic * 0.75;
    return { lesson, score: combined * lesson.confidence + lesson.confidence * 0.1 };
  });
  scored.sort((a, b) => b.score - a.score || b.lesson.confidence - a.lesson.confidence);
  return scored.slice(0, limit).map((entry) => entry.lesson);
}

/**
 * Semantic + keyword Home memory selection (mirrors selectRelevantHomeMemory's
 * output format and budget behavior, with embedding-scored facts/lessons).
 * Falls back to the synchronous keyword selector on embedding failure.
 */
export async function selectRelevantHomeMemorySemantic(
  raw: string,
  request: string,
  budgetChars = 2000,
  opts: SemanticRecallOptions = {}
): Promise<string> {
  if (!raw || !raw.trim()) return "";
  const struct = parseHomeMemory(raw);
  const tokens = recallTokens(request);
  const keywordHits = (text: string): number => {
    const hay = String(text || "").toLowerCase();
    let hits = 0;
    for (const token of tokens) if (hay.includes(token)) hits++;
    return hits;
  };
  const factsPool = [...struct.facts, ...struct.context];
  const lessons = struct.lessons ?? [];
  let vectors: number[][] | null = null;
  if (factsPool.length || lessons.length) {
    const inputs = [
      String(request || "").slice(0, 1500),
      ...factsPool.map((text) => text.slice(0, 800)),
      ...lessons.map((text) => text.slice(0, 800)),
    ];
    vectors = await embedForRecall(inputs, opts.embed, opts.timeoutMs ?? 4000);
  }
  if (!vectors) return selectRelevantHomeMemory(raw, request, budgetChars);
  const [queryVec, ...itemVecs] = vectors;
  const factVecs = itemVecs.slice(0, factsPool.length);
  const lessonVecs = itemVecs.slice(factsPool.length);

  const sections: string[] = [];
  let used = 0;
  const push = (header: string, lines: string[]) => {
    if (!lines.length) return;
    const block = `${header}\n${lines.join("\n")}`;
    if (used + block.length > budgetChars && used > 0) return;
    sections.push(block.length > budgetChars - used && used > 0 ? block.slice(0, Math.max(0, budgetChars - used)) : block);
    used += block.length;
  };

  push("## User Profile", struct.profile.map((item) => `- ${item}`));
  push("## Preferences", struct.preferences.map((item) => `- ${item}`));

  const rankedFacts = factsPool
    .map((text, index) => ({
      text,
      index,
      score: keywordHits(text) * 0.6 + semanticCosineSimilarity(queryVec, factVecs[index] || []) * 0.8,
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const topFacts = rankedFacts.filter((entry) => entry.score > 0.28).slice(0, 10).map((entry) => `- ${entry.text}`);
  const fallbackFacts = tokens.length === 0 ? rankedFacts.slice(0, 5).map((entry) => `- ${entry.text}`) : [];
  const shownFacts = [...topFacts, ...fallbackFacts].slice(0, 10);
  push("## Remembered Facts", shownFacts);

  const rankedLessons = lessons
    .map((text, index) => ({
      text,
      index,
      score: keywordHits(text) * 0.6 + semanticCosineSimilarity(queryVec, lessonVecs[index] || []) * 0.8,
    }))
    .sort((a, b) => b.score - a.score || b.index - a.index);
  const matchingLessons = rankedLessons.filter((entry) => entry.score > 0.28).map((entry) => entry.text);
  const recentLessons = lessons.slice(-3).reverse();
  const shownLessons: string[] = [];
  const seenLessons = new Set<string>();
  for (const item of [...matchingLessons, ...recentLessons]) {
    const key = item.toLowerCase();
    if (!seenLessons.has(key)) {
      seenLessons.add(key);
      shownLessons.push(`- ${item}`);
    }
    if (shownLessons.length >= 6) break;
  }
  push("## Learned Patterns & Lessons", shownLessons);

  const rankedDeliverables = struct.recentDeliverables
    .map((deliverable) => ({ deliverable, score: keywordHits(deliverable.summary) }))
    .sort((a, b) => b.score - a.score);
  const topDeliverables = rankedDeliverables
    .filter((entry) => entry.score > 0)
    .slice(0, 3)
    .map((entry) => `- [${entry.deliverable.date}] ${entry.deliverable.summary}`);
  push("## Recent Deliverables", topDeliverables);

  const totalFacts = struct.facts.length + struct.context.length + lessons.length;
  const hidden = Math.max(
    0,
    totalFacts - shownFacts.length - shownLessons.length + struct.recentDeliverables.length - topDeliverables.length
  );
  const out = sections.join("\n\n").trim();
  if (!out) return "";
  return hidden > 0 ? `${out}\n\n[+${hidden} more memorized item(s) not shown — ask to recall a specific topic]` : out;
}

// ── Multi-file Skill CRUD (`skill_manage` — Phase 8, Hermes parity) ─────────
const ALLOWED_SKILL_SUBDIRS = new Set(["scripts", "references", "templates", "assets"]);

function validateSkillSupportRelPath(raw: string): string | null {
  const clean = String(raw || "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!clean || clean.includes("..") || clean.includes("\0")) return null;
  const parts = clean.split("/").filter(Boolean);
  if (parts.length < 2 || !ALLOWED_SKILL_SUBDIRS.has(parts[0].toLowerCase())) return null;
  return parts.join("/");
}

export function createSkillManageTool(options: {
  projectRoot: string;
  taskKind: "code" | "general";
  beforeEdit?: (info: { tool: string; files: string[] }) => Promise<string | null>;
}) {
  return tool(
    async (args: {
      action: "create" | "edit" | "patch" | "delete" | "write_file" | "remove_file";
      name: string;
      description?: string;
      instructions?: string;
      old_string?: string;
      new_string?: string;
      file_path?: string;
      file_content?: string;
      scope?: "project" | "global";
    }) => {
      try {
        const slug = normalizeSkillSlug(args.name);
        const effectiveScope: "project" | "global" = options.taskKind === "general"
          ? "global"
          : (args.scope === "global" || !options.projectRoot ? "global" : "project");
        const targetRoot = effectiveScope === "global" ? globalSkillsDir() : projectSkillsDir(options.projectRoot);
        const skillDir = path.join(targetRoot, slug);
        const skillMd = path.join(skillDir, "SKILL.md");

        if (args.action === "create" || args.action === "edit") {
          const content = String(args.instructions || "").trim();
          if (content.length < 10) return "Error: `instructions` is required (min 10 chars).";
          const scan = scanUntrustedMarkdown(content, `${slug}/SKILL.md`);
          if (scan.severity === "block") {
            return `Blocked by security scan: ${scan.findings.map((f) => f.message).join(" | ")}`;
          }
          if (options.beforeEdit) {
            const denied = await options.beforeEdit({ tool: "skill_manage", files: [skillMd] });
            if (denied) return denied;
          }
          const modes: SkillMode[] = options.taskKind === "general" ? ["home"] : ["code"];
          const body = buildLearnedSkillBody(slug, args.description || `Workflow skill ${slug}`, scan.sanitized, modes, { draft: true });
          await fs.mkdir(skillDir, { recursive: true });
          await writeFileAtomic(skillMd, body);
          return `${args.action === "create" ? "Created" : "Updated"} skill "${slug}" (${effectiveScope}, draft).`;
        }

        if (args.action === "patch") {
          if (!args.old_string || args.new_string === undefined) {
            return "Error: `old_string` and `new_string` are required for patch.";
          }
          const current = await fs.readFile(skillMd, "utf8");
          if (!current.includes(args.old_string)) return `Error: old_string not found in skill "${slug}".`;
          const scan = scanUntrustedMarkdown(args.new_string, `${slug}/SKILL.md`);
          if (scan.severity === "block") {
            return `Blocked by security scan: ${scan.findings.map((f) => f.message).join(" | ")}`;
          }
          if (options.beforeEdit) {
            const denied = await options.beforeEdit({ tool: "skill_manage", files: [skillMd] });
            if (denied) return denied;
          }
          await writeFileAtomic(skillMd, current.replace(args.old_string, () => scan.sanitized));
          return `Patched skill "${slug}".`;
        }

        if (args.action === "delete") {
          if (options.beforeEdit) {
            const denied = await options.beforeEdit({ tool: "skill_manage", files: [skillDir] });
            if (denied) return denied;
          }
          await fs.rm(skillDir, { recursive: true, force: true });
          return `Deleted skill "${slug}" (${effectiveScope}).`;
        }

        if (args.action === "write_file" || args.action === "remove_file") {
          const rel = validateSkillSupportRelPath(args.file_path || "");
          if (!rel) return "Error: `file_path` must be under scripts/, references/, templates/, or assets/ without traversal.";
          const abs = path.join(skillDir, rel);
          if (options.beforeEdit) {
            const denied = await options.beforeEdit({ tool: "skill_manage", files: [abs] });
            if (denied) return denied;
          }
          if (args.action === "remove_file") {
            await fs.rm(abs, { force: true });
            return `Removed "${rel}" from skill "${slug}".`;
          }
          const content = String(args.file_content ?? "");
          const scan = scanUntrustedMarkdown(content, `${slug}/${rel}`);
          if (scan.severity === "block") {
            return `Blocked by security scan: ${scan.findings.map((f) => f.message).join(" | ")}`;
          }
          await fs.mkdir(path.dirname(abs), { recursive: true });
          await writeFileAtomic(abs, scan.sanitized);
          return `Wrote supporting file "${rel}" in skill "${slug}".`;
        }

        return `Unsupported action "${String(args.action)}".`;
      } catch (err) {
        return `skill_manage error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
    {
      name: "skill_manage",
      description:
        "Full CRUD manager for multi-file skill bundles (SKILL.md plus supporting files under scripts/, references/, templates/, assets/). Actions: create, edit, patch, delete, write_file, remove_file. Security-scanned automatically; system skills are read-only.",
      schema: z.object({
        action: z.enum(["create", "edit", "patch", "delete", "write_file", "remove_file"]),
        name: z.string().min(2).max(64).describe("Skill slug name."),
        description: z.string().max(320).optional(),
        instructions: z.string().optional(),
        old_string: z.string().optional(),
        new_string: z.string().optional(),
        file_path: z.string().optional().describe("Relative supporting file path under scripts/, references/, templates/, or assets/."),
        file_content: z.string().optional(),
        scope: z.enum(["project", "global"]).optional(),
      }),
    },
  );
}
