// Multi-turn gateway runner: turns one chat message into an agent run bound
// to a persistent session (one conversation per channel+chat per area).
// Supports both Nexus assistant areas:
//   - "home": general assistant workspace (no code project required)
//   - "code": a local workspace project (mode→backend policy, checkpoints)
// Unlike the scheduled runner it preserves conversation history and does NOT
// mark the run unattended — approvals route back to the chat as inline
// buttons instead.

import path from "node:path";
import {
  getAppSettings,
  listProviders,
  listProjects,
  upsertProject,
  createSession,
  getSession,
  appendSessionMessages,
  updateSession,
  updateProjectFacts,
  createHomeSession,
  getHomeSession,
  appendHomeSessionMessages,
  updateHomeSession,
  getHomeMemory,
  mutateHomeMemory,
  type ProjectRecord,
  type ProviderConfig,
} from "../store.js";
import {
  getAgentBackend,
  beginCommandRun,
  endCommandRun,
  isCommandRunCancelled,
} from "../command-service.js";
import { runProjectAgent, type AgentEvent, type AgentSettings, type HistoryInput } from "../agent-service.js";
import { createWorkspaceCheckpoint } from "../diff-service.js";
import { pushCheckpoint } from "../checkpoint-stack.js";
import { findRunProject, selectRunProvider } from "../run-target.js";
import { ensureHomeDir } from "../home-service.js";
import { addMemoryFact, parseHomeMemory } from "../home-memory-service.js";
import type { ChannelAgentMode, ChannelMode } from "../channel-types.js";

export type GatewayRunInput = {
  channelId: string;
  channelName: string;
  chatId: string;
  /** Assistant area: "home" (general) or "code" (project workspace). */
  agentMode?: ChannelAgentMode;
  projectId?: string;
  projectRoot?: string;
  sessionId?: string;
  mode: ChannelMode;
  providerId?: string;
  model?: string;
  text: string;
  onEvent?: (event: AgentEvent) => void;
};

export type GatewayRunResult = {
  projectId: string;
  sessionId: string;
  response: string;
  verification: string;
  createdSession: boolean;
};

export type GatewayRunner = (
  input: GatewayRunInput,
  context: { signal: AbortSignal; onSessionCreated?: (sessionId: string) => void },
) => Promise<GatewayRunResult>;

export type GatewayRunnerDeps = {
  listProviders: typeof listProviders;
  listProjects: typeof listProjects;
  upsertProject: typeof upsertProject;
  createSession: typeof createSession;
  getSession: typeof getSession;
  appendSessionMessages: typeof appendSessionMessages;
  updateSession: typeof updateSession;
  updateProjectFacts: typeof updateProjectFacts;
  getAppSettings: typeof getAppSettings;
  getAgentBackend: typeof getAgentBackend;
  runProjectAgent: typeof runProjectAgent;
  beginCommandRun: typeof beginCommandRun;
  endCommandRun: typeof endCommandRun;
  isCommandRunCancelled: typeof isCommandRunCancelled;
  createWorkspaceCheckpoint: typeof createWorkspaceCheckpoint;
  pushCheckpoint: typeof pushCheckpoint;
  ensureHomeDir: typeof ensureHomeDir;
  createHomeSession: typeof createHomeSession;
  getHomeSession: typeof getHomeSession;
  appendHomeSessionMessages: typeof appendHomeSessionMessages;
  updateHomeSession: typeof updateHomeSession;
  getHomeMemory: typeof getHomeMemory;
  mutateHomeMemory: typeof mutateHomeMemory;
};

const DEFAULT_DEPS: GatewayRunnerDeps = {
  listProviders,
  listProjects,
  upsertProject,
  createSession,
  getSession,
  appendSessionMessages,
  updateSession,
  updateProjectFacts,
  getAppSettings,
  getAgentBackend,
  runProjectAgent,
  beginCommandRun,
  endCommandRun,
  isCommandRunCancelled,
  createWorkspaceCheckpoint,
  pushCheckpoint,
  ensureHomeDir,
  createHomeSession,
  getHomeSession,
  appendHomeSessionMessages,
  updateHomeSession,
  getHomeMemory,
  mutateHomeMemory,
};

type TranscriptItem = Record<string, unknown>;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCancellation(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  const name = (error as { name?: string } | null)?.name;
  return name === "RunCancelledError" || name === "AbortError" || name === "RunQueueCancelledError";
}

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

/** Prior conversation turns as agent history (events are not flattened into turns). */
function buildHistory(messages: Array<{ role: string; text: string }> | undefined): HistoryInput[] {
  const history: HistoryInput[] = [];
  for (const message of messages || []) {
    if (message.role === "user" || message.role === "assistant") {
      history.push({ role: message.role, text: String(message.text ?? "") });
    }
  }
  return history;
}

async function resolveProject(
  input: GatewayRunInput,
  deps: GatewayRunnerDeps,
): Promise<ProjectRecord> {
  const projects = await deps.listProjects();
  const found = findRunProject(projects, { projectId: input.projectId, projectRoot: input.projectRoot });
  if (found) return found;
  const root = input.projectRoot ? path.resolve(input.projectRoot) : "";
  if (root) {
    return await deps.upsertProject({ name: path.basename(root) || root, root });
  }
  throw new Error(
    `Channel "${input.channelName}" has no workspace: pick a project for the channel in Settings → Channels, or switch to Home mode.`,
  );
}

function sessionTitle(input: GatewayRunInput): string {
  const firstLine = String(input.text || "").replace(/\s+/g, " ").trim().slice(0, 60);
  return `💬 ${firstLine || `${input.channelName} chat`}`;
}

function resolveAgentMode(input: GatewayRunInput): ChannelAgentMode {
  if (input.agentMode === "home" || input.agentMode === "code") return input.agentMode;
  return input.projectId || input.projectRoot ? "code" : "home";
}

export function createGatewayRunner(overrides: Partial<GatewayRunnerDeps> = {}): GatewayRunner {
  const deps: GatewayRunnerDeps = { ...DEFAULT_DEPS, ...overrides };

  async function applyMemoryCandidates(candidates: unknown): Promise<void> {
    const list = Array.isArray(candidates) ? candidates : [];
    if (list.length === 0) return;
    await deps.mutateHomeMemory((latest) => {
      const current = parseHomeMemory(latest);
      const known = new Set(
        [...current.profile, ...current.preferences, ...current.facts, ...(current.lessons ?? []), ...current.context]
          .map((item) => item.toLowerCase()),
      );
      const validCats = ["profile", "preference", "fact", "context", "lesson"];
      let merged = latest;
      for (const candidate of list.slice(0, 4)) {
        const fact = String((candidate as { fact?: string }).fact || "").trim().slice(0, 200);
        if (!fact || known.has(fact.toLowerCase())) continue;
        const rawCat = (candidate as { category?: string }).category;
        const category = rawCat && validCats.includes(rawCat) ? rawCat : "fact";
        merged = addMemoryFact(merged, category as "profile" | "preference" | "fact" | "context" | "lesson", fact);
        known.add(fact.toLowerCase());
      }
      return merged;
    }).catch(() => undefined);
  }

  /** General-assistant (Home) turn — no code project, Home session store. */
  async function runHomeTurn(
    input: GatewayRunInput,
    context: { signal: AbortSignal; onSessionCreated?: (sessionId: string) => void },
    provider: ProviderConfig,
    model: string,
  ): Promise<GatewayRunResult> {
    const homeRoot = await deps.ensureHomeDir();
    let session: { id: string; messages: Array<Record<string, unknown>>; memory?: string } | null = null;
    let createdSession = false;
    if (input.sessionId) {
      const existing = await deps.getHomeSession(input.sessionId).catch(() => null);
      if (existing) session = existing as unknown as typeof session;
    }
    if (!session) {
      const created = await deps.createHomeSession(sessionTitle(input));
      session = created as unknown as typeof session;
      createdSession = true;
    }
    const sessionId = session!.id;
    context.onSessionCreated?.(sessionId);

    const priorMessages = [...((session!.messages || []) as unknown as Array<{ role: string; text: string }>)];
    const history = buildHistory(priorMessages);

    const appSettings = await deps.getAppSettings().catch(() => ({}) as Record<string, unknown>);
    const editPolicy: "auto" | "ask" = (appSettings as { editPolicy?: "auto" | "ask" }).editPolicy === "ask" ? "ask" : "auto";
    const layoutVisuals = ((appSettings as { homeLayoutVisuals?: "auto" | "rich" | "simple" }).homeLayoutVisuals) || "auto";
    const homeMemory = await deps.getHomeMemory().catch(() => "");

    deps.beginCommandRun(sessionId);
    const collector = createTranscriptCollector();
    let result: Awaited<ReturnType<typeof runProjectAgent>> | null = null;
    let terminalError: unknown = null;

    await deps.appendHomeSessionMessages(sessionId, [
      { role: "user", text: input.text, createdAt: new Date().toISOString() },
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
      const { backend } = await deps.getAgentBackend(homeRecord, { runId: sessionId, readOnly: false, editPolicy });
      const runSettings: AgentSettings = { provider, model };
      result = await deps.runProjectAgent({
        projectRoot: homeRoot,
        telemetryRoot: homeRoot,
        taskKind: "general",
        skillsMode: "home",
        sessionId,
        request: input.text,
        settings: runSettings,
        memory: { projectMemory: homeMemory, sessionMemory: session!.memory || "" },
        history,
        mode: "auto",
        agentBackend: backend,
        editPolicy,
        layoutVisuals,
        onHomeMemoryUpdate: (mutate) => deps.mutateHomeMemory((current) => mutate(current)),
        onUserQuestion: async () => null,
        onMemoryCandidates: (candidates) => applyMemoryCandidates(candidates),
        onEvent: (event) => {
          collector.handleEvent(event);
          try {
            input.onEvent?.(event);
          } catch { /* live relay is best-effort */ }
        },
        isCancelled: () => context.signal.aborted || deps.isCommandRunCancelled(sessionId),
      });
    } catch (error) {
      terminalError = error;
    } finally {
      deps.endCommandRun(sessionId);
    }

    if (terminalError) {
      collector.flushThinking();
      const cancelled = isCancellation(terminalError, context.signal);
      const nowIso = new Date().toISOString();
      const rows: TranscriptItem[] = [
        ...collector.items,
        cancelled
          ? { role: "assistant", text: "⏹️ Run stopped.", createdAt: nowIso }
          : { role: "event", kind: "error", text: `Channel run failed: ${errorText(terminalError)}`, createdAt: nowIso },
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
      projectId: "home",
      sessionId,
      response: responseText,
      verification: String(result?.verification || "none"),
      createdSession,
    };
  }

  return async function runGatewayTurn(
    input: GatewayRunInput,
    context: { signal: AbortSignal; onSessionCreated?: (sessionId: string) => void },
  ): Promise<GatewayRunResult> {
    const agentMode = resolveAgentMode(input);
    const { provider, model } = selectRunProvider(await deps.listProviders(), {
      providerId: input.providerId,
      model: input.model,
      label: `Channel "${input.channelName}"`,
    });
    if (agentMode === "home") {
      return await runHomeTurn(input, context, provider, model);
    }

    const project = await resolveProject(input, deps);

    let session: { id: string; messages: Array<Record<string, unknown>>; memory?: string } | null = null;
    let createdSession = false;
    if (input.sessionId) {
      const existing = await deps.getSession(project.id, input.sessionId).catch(() => null);
      if (existing) session = existing as unknown as typeof session;
    }
    if (!session) {
      const created = await deps.createSession(project.id, sessionTitle(input), "gateway");
      session = created as unknown as typeof session;
      createdSession = true;
    }
    const sessionId = session!.id;
    context.onSessionCreated?.(sessionId);

    const priorMessages = [...((session!.messages || []) as unknown as Array<{ role: string; text: string }>)];
    const history = buildHistory(priorMessages);

    const appSettings = await deps.getAppSettings().catch(() => ({}) as Record<string, unknown>);
    const configuredEditPolicy = (appSettings as { editPolicy?: "auto" | "ask" }).editPolicy === "ask" ? "ask" : "auto";
    const editPolicy: "auto" | "ask" =
      input.mode === "full" ? "auto" : input.mode === "ask" || configuredEditPolicy === "ask" ? "ask" : "auto";

    deps.beginCommandRun(sessionId);
    const collector = createTranscriptCollector();
    let result: Awaited<ReturnType<typeof runProjectAgent>> | null = null;
    let terminalError: unknown = null;

    // Persist the incoming user message FIRST so a failed setup still leaves
    // the user's request in the transcript (matching the interactive lanes).
    await deps.appendSessionMessages(project.id, sessionId, [
      { role: "user", text: input.text, createdAt: new Date().toISOString() },
    ] as never).catch(() => undefined);

    let checkpointId: string | null = null;
    if (input.mode !== "plan") {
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
        { runId: sessionId, readOnly: input.mode === "plan", fullAccess: input.mode === "full", editPolicy },
      );
      const settings: AgentSettings = { provider, model };
      result = await deps.runProjectAgent({
        projectRoot: project.root,
        telemetryRoot: project.root,
        sessionId,
        request: input.text,
        settings,
        memory: {
          projectMemory: project.memory || "",
          sessionMemory: session!.memory || "",
          facts: project.facts ?? "",
        },
        history,
        mode: input.mode,
        agentBackend: backend,
        editPolicy,
        taskKind: "code",
        skillsMode: "code",
        onProjectMemoryUpdate: (mutate) => deps.updateProjectFacts(project.id, mutate),
        // No interactive question UI on chat platforms yet: let the model
        // best-guess and explain rather than block the conversation.
        onUserQuestion: async () => null,
        onEvent: (event) => {
          collector.handleEvent(event);
          try {
            input.onEvent?.(event);
          } catch { /* live relay is best-effort */ }
        },
        isCancelled: () => context.signal.aborted || deps.isCommandRunCancelled(sessionId),
      });
    } catch (error) {
      terminalError = error;
    } finally {
      deps.endCommandRun(sessionId);
    }

    if (terminalError) {
      collector.flushThinking();
      const cancelled = isCancellation(terminalError, context.signal);
      const nowIso = new Date().toISOString();
      const rows: TranscriptItem[] = [
        ...collector.items,
        cancelled
          ? { role: "assistant", text: "⏹️ Run stopped.", createdAt: nowIso }
          : { role: "event", kind: "error", text: `Channel run failed: ${errorText(terminalError)}`, createdAt: nowIso },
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
    return {
      projectId: project.id,
      sessionId,
      response: responseText,
      verification: String(result?.verification || "none"),
      createdSession,
    };
  };
}

// Re-exported for tests that want to verify history shaping without a runner.
export { buildHistory as buildGatewayHistory };
