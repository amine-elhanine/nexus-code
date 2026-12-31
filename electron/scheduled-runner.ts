// Executor that turns a ScheduledJobRecord into a real Nexus agent run.
//
// Two targets:
//   - "home" (default): the general assistant workspace (Documents/Nexus),
//     taskKind "general", skillsMode "home" — no code project required.
//   - "code": a specific local workspace/project, taskKind "code".
// Both run headlessly with a fresh session (origin "scheduler" for Code),
// transcript persistence, and the unattended approval policy (risky commands
// are denied unless NEXUS_APPROVAL=allow or the job runs in Full access mode).
//
// Runs in Electron main AND in the headless scheduler daemon — every import
// here must stay plain-Node safe.

import path from "node:path";
import {
  getAppSettings,
  listProviders,
  listProjects,
  upsertProject,
  createSession,
  appendSessionMessages,
  updateSession,
  updateProjectFacts,
  createHomeSession,
  appendHomeSessionMessages,
  updateHomeSession,
  getHomeMemory,
  mutateHomeMemory,
  type ProjectRecord,
  type ProviderConfig,
} from "./store.js";
import {
  getAgentBackend,
  beginCommandRun,
  endCommandRun,
  isCommandRunCancelled,
} from "./command-service.js";
import { runProjectAgent, type AgentEvent, type AgentSettings } from "./agent-service.js";
import { setRunUnattended } from "./approval-service.js";
import { createWorkspaceCheckpoint } from "./diff-service.js";
import { pushCheckpoint } from "./checkpoint-stack.js";
import { findRunProject, selectRunProvider } from "./run-target.js";
import { ensureHomeDir } from "./home-service.js";
import { applyMemoryCandidates as mergeMemoryCandidates, MAX_HOME_MEMORY_ITEMS, type MemoryCandidate } from "./home-memory-service.js";
import { createStoreSessionSearch } from "./session-search-store.js";
import type {
  ScheduledJobExecutionContext,
  ScheduledJobExecutionResult,
  ScheduledJobExecutor,
} from "./scheduled-jobs-service.js";
import type { ScheduledJobRecord } from "./scheduled-jobs-types.js";

export type ScheduledRunnerDeps = {
  listProviders: typeof listProviders;
  listProjects: typeof listProjects;
  upsertProject: typeof upsertProject;
  createSession: typeof createSession;
  appendSessionMessages: typeof appendSessionMessages;
  updateSession: typeof updateSession;
  updateProjectFacts: typeof updateProjectFacts;
  getAppSettings: typeof getAppSettings;
  getAgentBackend: typeof getAgentBackend;
  runProjectAgent: typeof runProjectAgent;
  beginCommandRun: typeof beginCommandRun;
  endCommandRun: typeof endCommandRun;
  isCommandRunCancelled: typeof isCommandRunCancelled;
  setRunUnattended: typeof setRunUnattended;
  createWorkspaceCheckpoint: typeof createWorkspaceCheckpoint;
  pushCheckpoint: typeof pushCheckpoint;
  ensureHomeDir: typeof ensureHomeDir;
  createHomeSession: typeof createHomeSession;
  appendHomeSessionMessages: typeof appendHomeSessionMessages;
  updateHomeSession: typeof updateHomeSession;
  getHomeMemory: typeof getHomeMemory;
  mutateHomeMemory: typeof mutateHomeMemory;
};

const DEFAULT_DEPS: ScheduledRunnerDeps = {
  listProviders,
  listProjects,
  upsertProject,
  createSession,
  appendSessionMessages,
  updateSession,
  updateProjectFacts,
  getAppSettings,
  getAgentBackend,
  runProjectAgent,
  beginCommandRun,
  endCommandRun,
  isCommandRunCancelled,
  setRunUnattended,
  createWorkspaceCheckpoint,
  pushCheckpoint,
  ensureHomeDir,
  createHomeSession,
  appendHomeSessionMessages,
  updateHomeSession,
  getHomeMemory,
  mutateHomeMemory,
};

type TranscriptItem = Record<string, unknown>;

/**
 * Mirrors run-lane.ts createRunTranscript without importing it (keeps this
 * module free of ipc/electron-bound dependencies): thinking deltas collapse
 * into one ephemeral row, non-streaming events become persisted event rows.
 */
function createTranscriptCollector() {
  const items: TranscriptItem[] = [];
  let accumulatedThinking = "";
  let thinkingStartTimestamp = "";
  const flushThinking = () => {
    if (accumulatedThinking.trim()) {
      items.push({
        role: "event",
        text: accumulatedThinking.trim(),
        kind: "thinking",
        createdAt: thinkingStartTimestamp || new Date().toISOString(),
        detail: accumulatedThinking.trim(),
      });
      accumulatedThinking = "";
      thinkingStartTimestamp = "";
    }
  };
  const handleEvent = (event: AgentEvent) => {
    if (event.type === "thinking") {
      if (!thinkingStartTimestamp) thinkingStartTimestamp = event.timestamp || new Date().toISOString();
      accumulatedThinking += event.text || "";
      return;
    }
    if (event.type === "token" || event.type === "assistant") return;
    flushThinking();
    items.push({
      role: "event",
      text: event.text,
      kind: event.type,
      createdAt: event.timestamp || new Date().toISOString(),
      ...(event.items ? { plan: event.items } : {}),
      ...(event.subagent ? { subagent: event.subagent } : {}),
      ...(event.artifact ? { artifact: event.artifact } : {}),
      ...(event.type === "usage" ? {} : event.usage ? { usage: event.usage } : {}),
      ...(event.context ? { context: event.context } : {}),
      ...(event.detail ? { detail: event.detail } : {}),
    });
  };
  return { items, flushThinking, handleEvent };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCancellation(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  const name = (error as { name?: string } | null)?.name;
  return name === "RunCancelledError" || name === "AbortError" || name === "RunQueueCancelledError";
}

function resolveTarget(job: ScheduledJobRecord): "home" | "code" {
  if (job.target === "home" || job.target === "code") return job.target;
  return job.projectId || job.projectRoot ? "code" : "home";
}

/** Resolve the job's workspace: existing project by id, matching root, or register the root. */
async function resolveProject(job: ScheduledJobRecord, deps: ScheduledRunnerDeps): Promise<ProjectRecord> {
  const root = job.projectRoot ? path.resolve(job.projectRoot) : "";
  const projects = await deps.listProjects();
  const found = findRunProject(projects, { projectId: job.projectId, projectRoot: job.projectRoot });
  if (found) return found;
  if (root) {
    // Register the workspace so sessions/transcripts have a home in the UI.
    return await deps.upsertProject({ name: path.basename(root) || root, root });
  }
  throw new Error(
    `Scheduled task "${job.name}" has no workspace: its project was deleted and no projectRoot fallback is set.`,
  );
}

function resolveProvider(
  job: ScheduledJobRecord,
  providers: ProviderConfig[],
  appSettings?: { defaultProviderId?: string; defaultModel?: string; defaultEffort?: string },
): { provider: ProviderConfig; model: string; effort?: string } {
  return selectRunProvider(providers, {
    providerId: job.providerId,
    model: job.model,
    defaultProviderId: appSettings?.defaultProviderId,
    defaultModel: appSettings?.defaultModel,
    defaultEffort: appSettings?.defaultEffort,
    label: `Scheduled task "${job.name}"`,
  });
}

function sessionTitle(job: ScheduledJobRecord, startedAt: Date): string {
  let when = "";
  try {
    when = startedAt.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    when = startedAt.toISOString();
  }
  return `⏰ ${job.name} · ${when}`;
}

function jobPromptWithSkills(job: ScheduledJobRecord): string {
  if (!job.skills?.length) return job.prompt;
  return `[Preferred skills for this task: ${job.skills.join(", ")}]\n\n${job.prompt}`;
}

export function createScheduledJobExecutor(overrides: Partial<ScheduledRunnerDeps> = {}): ScheduledJobExecutor {
  const deps: ScheduledRunnerDeps = { ...DEFAULT_DEPS, ...overrides };

  /** General-assistant scheduled run (no code project involved). */
  async function executeHomeJob(
    job: ScheduledJobRecord,
    context: ScheduledJobExecutionContext,
    provider: ProviderConfig,
    model: string,
    effort?: string,
  ): Promise<ScheduledJobExecutionResult> {
    const homeRoot = await deps.ensureHomeDir();
    const startedAt = new Date();
    const session = await deps.createHomeSession(sessionTitle(job, startedAt));
    const sessionId = session.id;
    context.onSessionCreated?.(sessionId);

    const appSettings = await deps.getAppSettings().catch(() => ({}) as Record<string, unknown>);
    const layoutVisuals = ((appSettings as { homeLayoutVisuals?: "auto" | "rich" | "simple" }).homeLayoutVisuals) || "auto";
    const homeMemoryAtStart = await deps.getHomeMemory().catch(() => "");

    deps.setRunUnattended(sessionId, true);
    deps.beginCommandRun(sessionId);
    const collector = createTranscriptCollector();
    let result: Awaited<ReturnType<typeof runProjectAgent>> | null = null;
    let terminalError: unknown = null;

    await deps.appendHomeSessionMessages(sessionId, [
      { role: "user", text: job.prompt, createdAt: new Date().toISOString() },
    ] as never).catch(() => undefined);

    try {
      const homeRecord: ProjectRecord = {
        id: "home",
        name: "Home",
        root: homeRoot,
        createdAt: "",
        updatedAt: "",
        memory: "",
        sessions: [],
      };
      const { backend } = await deps.getAgentBackend(homeRecord, { runId: sessionId, readOnly: false, editPolicy: "auto" });
      const settings: AgentSettings = { provider, model, ...(effort ? { effort } : {}) };
      const effectivePrompt = jobPromptWithSkills(job);
      result = await deps.runProjectAgent({
        projectRoot: homeRoot,
        telemetryRoot: homeRoot,
        taskKind: "general",
        skillsMode: "home",
        sessionId,
        request: effectivePrompt,
        searchSessionHistory: createStoreSessionSearch(homeRoot),
        settings,
        memory: { projectMemory: homeMemoryAtStart, sessionMemory: session.memory || "" },
        history: [],
        mode: "auto",
        agentBackend: backend,
        editPolicy: "auto",
        layoutVisuals,
        onHomeMemoryUpdate: (mutate) => deps.mutateHomeMemory((current) => mutate(current)),
        onUserQuestion: async () => null,
        onMemoryCandidates: async (candidates) => {
          if (!Array.isArray(candidates) || candidates.length === 0) return;
          await deps.mutateHomeMemory((latest) => {
            return mergeMemoryCandidates(latest, candidates as MemoryCandidate[], { maxItems: MAX_HOME_MEMORY_ITEMS, limit: 4 }).memory;
          }).catch(() => undefined);
        },
        onEvent: (event) => {
          collector.handleEvent(event);
          try {
            context.onEvent?.(event);
          } catch { /* live relay is best-effort */ }
        },
        isCancelled: () => context.signal.aborted || deps.isCommandRunCancelled(sessionId),
      });
    } catch (error) {
      terminalError = error;
    } finally {
      deps.setRunUnattended(sessionId, false);
      deps.endCommandRun(sessionId);
    }

    if (terminalError) {
      collector.flushThinking();
      const cancelled = isCancellation(terminalError, context.signal);
      const nowIso = new Date().toISOString();
      const rows: TranscriptItem[] = [
        ...collector.items,
        cancelled
          ? { role: "assistant", text: "⏹️ Scheduled run cancelled.", createdAt: nowIso }
          : { role: "event", kind: "error", text: `Scheduled run failed: ${errorText(terminalError)}`, createdAt: nowIso },
      ];
      await deps.appendHomeSessionMessages(sessionId, rows as never).catch(() => undefined);
      throw terminalError;
    }

    collector.flushThinking();
    const responseText = String(result?.response || "");
    const nowIso = new Date().toISOString();
    const rows: TranscriptItem[] = [
      ...collector.items,
      {
        role: "assistant",
        text: responseText,
        createdAt: nowIso,
        ...(result?.usage ? { usage: result.usage } : {}),
        ...(result?.context ? { context: result.context } : {}),
      },
    ];
    await deps.appendHomeSessionMessages(sessionId, rows as never).catch(() => undefined);
    if (result?.memoryEntry) {
      await deps.updateHomeSession(sessionId, { memory: result.memoryEntry }).catch(() => undefined);
    }
    return {
      sessionId,
      response: responseText,
      verification: String(result?.verification || "none"),
    };
  }

  return async function executeScheduledJob(
    job: ScheduledJobRecord,
    context: ScheduledJobExecutionContext,
  ): Promise<ScheduledJobExecutionResult> {
    const appSettings = await deps.getAppSettings().catch(() => ({}) as Record<string, unknown>);
    const { provider, model, effort } = resolveProvider(
      job,
      await deps.listProviders(),
      appSettings as { defaultProviderId?: string; defaultModel?: string; defaultEffort?: string },
    );
    const target = resolveTarget(job);
    if (target === "home") {
      return await executeHomeJob(job, context, provider, model, effort);
    }

    const project = await resolveProject(job, deps);
    const startedAt = new Date();
    const session = await deps.createSession(project.id, sessionTitle(job, startedAt), "scheduler");
    const sessionId = session.id;
    context.onSessionCreated?.(sessionId);

    const configuredEditPolicy = (appSettings as { editPolicy?: "auto" | "ask" }).editPolicy === "ask" ? "ask" : "auto";
    const editPolicy: "auto" | "ask" =
      job.mode === "full" ? "auto" : job.mode === "ask" || configuredEditPolicy === "ask" ? "ask" : "auto";

    // Unattended run: approvals never wait on a UI nobody is watching.
    deps.setRunUnattended(sessionId, true);
    deps.beginCommandRun(sessionId);
    const collector = createTranscriptCollector();
    let result: Awaited<ReturnType<typeof runProjectAgent>> | null = null;
    let terminalError: unknown = null;

    await deps.appendSessionMessages(project.id, sessionId, [
      { role: "user", text: job.prompt, createdAt: new Date().toISOString() },
    ] as never).catch(() => undefined);

    // Undo-ready baseline for mutating runs (mirrors the interactive lane):
    // a scheduled job's workspace edits stay restorable via Undo run in the
    // session it created. Best-effort — checkpoint failure never kills a run.
    let checkpointId: string | null = null;
    if (job.mode !== "plan") {
      try {
        checkpointId = `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        await deps.createWorkspaceCheckpoint(project.root, checkpointId);
      } catch {
        checkpointId = null;
      }
    }

    try {
      const { backend } = await deps.getAgentBackend(
        { ...project, root: project.root },
        {
          runId: sessionId,
          readOnly: job.mode === "plan",
          fullAccess: job.mode === "full",
          editPolicy,
        },
      );
      const settings: AgentSettings = { provider, model, ...(effort ? { effort } : {}) };
      const effectivePrompt = jobPromptWithSkills(job);
      result = await deps.runProjectAgent({
        projectRoot: project.root,
        telemetryRoot: project.root,
        sessionId,
        request: effectivePrompt,
        searchSessionHistory: createStoreSessionSearch(project.root),
        settings,
        memory: {
          projectMemory: project.memory || "",
          sessionMemory: session.memory || "",
          facts: project.facts ?? "",
        },
        history: [],
        mode: job.mode,
        agentBackend: backend,
        editPolicy,
        taskKind: "code",
        skillsMode: "code",
        onProjectMemoryUpdate: (mutate) => deps.updateProjectFacts(project.id, mutate),
        onUserQuestion: async () => null,
        onEvent: (event) => {
          collector.handleEvent(event);
          try {
            context.onEvent?.(event);
          } catch { /* live relay is best-effort */ }
        },
        isCancelled: () => context.signal.aborted || deps.isCommandRunCancelled(sessionId),
      });
    } catch (error) {
      terminalError = error;
    } finally {
      deps.setRunUnattended(sessionId, false);
      deps.endCommandRun(sessionId);
    }

    if (terminalError) {
      collector.flushThinking();
      const cancelled = isCancellation(terminalError, context.signal);
      const nowIso = new Date().toISOString();
      const rows: TranscriptItem[] = [
        ...collector.items,
        cancelled
          ? { role: "assistant", text: "⏹️ Scheduled run cancelled.", createdAt: nowIso }
          : { role: "event", kind: "error", text: `Scheduled run failed: ${errorText(terminalError)}`, createdAt: nowIso },
      ];
      await deps.appendSessionMessages(project.id, sessionId, rows as never).catch(() => undefined);
      throw terminalError;
    }

    collector.flushThinking();
    const responseText = String(result?.response || "");
    const nowIso = new Date().toISOString();
    const rows: TranscriptItem[] = [
      ...collector.items,
      {
        role: "assistant",
        text: responseText,
        createdAt: nowIso,
        ...(result?.usage ? { usage: result.usage } : {}),
        ...(result?.context ? { context: result.context } : {}),
      },
    ];
    await deps.appendSessionMessages(project.id, sessionId, rows as never).catch(() => undefined);
    if (result?.memoryEntry) {
      await deps.updateSession(project.id, sessionId, { memory: result.memoryEntry }).catch(() => undefined);
    }
    if (checkpointId) {
      await deps.pushCheckpoint(project.id, sessionId, project.root, checkpointId).catch(() => undefined);
    }
    const verification = String(result?.verification || "none");
    return {
      sessionId,
      response: responseText,
      verification,
    };
  };
}
