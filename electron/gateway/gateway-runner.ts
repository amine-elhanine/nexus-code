// Multi-turn gateway runner: turns one chat message into an agent run bound
// to a persistent session (one conversation per channel+chat per area).
// Supports both Nexus assistant areas:
//   - "home": general assistant workspace (no code project required)
//   - "code": a local workspace project (mode→backend policy, checkpoints)
// Unlike the scheduled runner it preserves conversation history and does NOT
// mark the run unattended — approvals route back to the chat as inline
// buttons instead.

import { promises as fs, realpathSync } from "node:fs";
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
import { applyMemoryCandidates as mergeMemoryCandidates, MAX_HOME_MEMORY_ITEMS, type MemoryCandidate } from "../home-memory-service.js";
import { createStoreSessionSearch } from "../session-search-store.js";
import { requestUserQuestion } from "../question-service.js";
import { safePath } from "../path-guard.js";
import { guessChannelAttachmentMime } from "../agent/gateway-tools.js";
import type { AttachmentDoc } from "../ipc/run-lane.js";
import type { ChannelAgentMode, ChannelMode } from "../channel-types.js";

export type IncomingGatewayAttachment = {
  kind: "image" | "audio" | "voice" | "file";
  filename?: string;
  mimeType?: string;
  dataBase64?: string;
  size?: number;
  skippedReason?: string;
};

export type OutgoingGatewayArtifact = {
  path: string;
  filename: string;
  mimeType: string;
  kind: "photo" | "document" | "voice" | "audio";
};

export type GatewayRunInput = {
  channelId: string;
  channelName: string;
  channelKind?: string;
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
  images?: string[];
  attachments?: IncomingGatewayAttachment[];
  onEvent?: (event: AgentEvent) => void;
};

export type GatewayRunResult = {
  projectId: string;
  sessionId: string;
  response: string;
  verification: string;
  createdSession: boolean;
  artifacts?: OutgoingGatewayArtifact[];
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

const GATEWAY_DOC_CHAR_CAP = 20_000;
const GATEWAY_MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;
const GATEWAY_MAX_ARTIFACTS = 10;

async function processGatewayAttachments(
  incoming: IncomingGatewayAttachment[] | undefined,
  images: string[] | undefined,
): Promise<{
  imageDataUrls: string[];
  attachmentDocs: AttachmentDoc[];
  importableAttachments: string[];
}> {
  const imageDataUrls = [...(images || [])];
  const attachmentDocs: AttachmentDoc[] = [];
  const importableAttachments: string[] = [];

  if (incoming?.length) {
    let parseToMarkdownFn: ((buf: Buffer, name: string) => Promise<{ markdown: string; truncated?: boolean }>) | null = null;
    for (const att of incoming) {
      if (!att?.dataBase64) continue;
      const mime = att.mimeType || (att.kind === "image" ? "image/jpeg" : "application/octet-stream");
      const name = att.filename || (att.kind === "image" ? "image.jpg" : "attachment");
      const dataUrl = `data:${mime};base64,${att.dataBase64}#${encodeURIComponent(name)}`;
      importableAttachments.push(dataUrl);

      if (att.kind === "image" || mime.toLowerCase().startsWith("image/")) {
        const plainUrl = `data:${mime};base64,${att.dataBase64}`;
        if (!imageDataUrls.includes(plainUrl)) imageDataUrls.push(plainUrl);
        continue;
      }

      if (att.kind === "audio" || att.kind === "voice") continue;

      try {
        const buffer = Buffer.from(att.dataBase64, "base64");
        if (
          /^(text\/|application\/json|application\/xml)/.test(mime.toLowerCase()) ||
          /\.(txt|tex|md|markdown|csv|tsv|json|yaml|yml|xml|html|htm|log|toml|js|ts|tsx|jsx|py|sh|css|sql)$/i.test(name)
        ) {
          const text = buffer.toString("utf8").replace(/^\uFEFF/, "").replace(/\u0000/g, "");
          if (!text.trim()) continue;
          const truncated = text.length > GATEWAY_DOC_CHAR_CAP;
          attachmentDocs.push({
            name,
            mimeType: mime,
            text: truncated ? text.slice(0, GATEWAY_DOC_CHAR_CAP) : text,
            truncated,
          });
          continue;
        }
        if (!parseToMarkdownFn) {
          const mod = await import("../notebook-parse.js");
          parseToMarkdownFn = mod.parseToMarkdown;
        }
        const parsed = await parseToMarkdownFn(buffer, name);
        if (parsed.markdown.trim()) {
          const truncated = parsed.markdown.length > GATEWAY_DOC_CHAR_CAP || Boolean(parsed.truncated);
          attachmentDocs.push({
            name,
            mimeType: mime,
            text: parsed.markdown.slice(0, GATEWAY_DOC_CHAR_CAP),
            truncated,
          });
        }
      } catch {
        attachmentDocs.push({
          name,
          mimeType: mime,
          text: `[Binary file ${name} (${mime}, ${att.size ?? 0} bytes) attached — import it via import_attachment if needed.]`,
          truncated: false,
        });
      }
    }
  }

  if (importableAttachments.length === 0 && imageDataUrls.length > 0) {
    importableAttachments.push(...imageDataUrls);
  }
  return { imageDataUrls, attachmentDocs, importableAttachments };
}

function isInternalPlanArtifact(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/").toLowerCase();
  return norm.includes("/.nexus/artifacts/") && norm.endsWith(".md");
}

function extractLocalMarkdownPaths(responseText: string): string[] {
  const found: string[] = [];
  const re = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(responseText)) !== null) {
    let raw = String(match[1] || "").trim().replace(/^<|>$/g, "");
    if (!raw || raw.startsWith("#")) continue;
    if (/^(?:https?:|mailto:|data:|tel:|ftp:)/i.test(raw)) continue;
    if (/^file:\/\//i.test(raw)) {
      try {
        raw = new URL(raw).pathname;
        if (/^\/[a-zA-Z]:/.test(raw)) raw = raw.slice(1);
      } catch {
        continue;
      }
    }
    try {
      raw = decodeURIComponent(raw);
    } catch { /* keep raw */ }
    if (raw) found.push(raw);
  }
  return found;
}

function canonicalFileKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync.native(resolved).toLowerCase();
  } catch {
    return resolved.toLowerCase();
  }
}

async function collectOutgoingArtifacts(
  workspaceRoot: string,
  capturedPaths: string[],
  responseText: string,
  alreadySentLower: Set<string>,
): Promise<OutgoingGatewayArtifact[]> {
  const candidates: string[] = [...capturedPaths, ...extractLocalMarkdownPaths(responseText)];
  const seen = new Set<string>();
  for (const p of alreadySentLower) {
    seen.add(canonicalFileKey(p));
    seen.add(path.resolve(p).toLowerCase());
  }
  const out: OutgoingGatewayArtifact[] = [];

  for (const candidate of candidates) {
    if (out.length >= GATEWAY_MAX_ARTIFACTS) break;
    if (!candidate) continue;
    let abs: string;
    try {
      abs = path.isAbsolute(candidate)
        ? await safePath(workspaceRoot, path.relative(workspaceRoot, path.resolve(candidate)))
        : await safePath(workspaceRoot, candidate);
    } catch {
      continue;
    }
    const key = canonicalFileKey(abs);
    if (seen.has(key) || seen.has(path.resolve(abs).toLowerCase()) || isInternalPlanArtifact(abs)) continue;
    try {
      const stat = await fs.stat(abs);
      if (!stat.isFile() || stat.size === 0 || stat.size > GATEWAY_MAX_ARTIFACT_BYTES) continue;
      const { mimeType, kind } = guessChannelAttachmentMime(abs);
      seen.add(key);
      out.push({ path: abs, filename: path.basename(abs), mimeType, kind });
    } catch { /* file missing or unreadable */ }
  }
  return out;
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
      return mergeMemoryCandidates(latest, list as MemoryCandidate[], { maxItems: MAX_HOME_MEMORY_ITEMS, limit: 4 }).memory;
    }).catch(() => undefined);
  }

  /** General-assistant (Home) turn — no code project, Home session store. */
  async function runHomeTurn(
    input: GatewayRunInput,
    context: { signal: AbortSignal; onSessionCreated?: (sessionId: string) => void },
    provider: ProviderConfig,
    model: string,
    effort: string | undefined,
    preloadedSession: { id: string; messages: Array<Record<string, unknown>>; memory?: string; model?: { providerId: string; model: string; effort?: string } } | null,
    appSettings: Record<string, unknown>,
  ): Promise<GatewayRunResult> {
    const homeRoot = await deps.ensureHomeDir();
    let session = preloadedSession;
    let createdSession = false;
    if (!session && input.sessionId) {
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

    const editPolicy: "auto" | "ask" = (appSettings as { editPolicy?: "auto" | "ask" }).editPolicy === "ask" ? "ask" : "auto";
    const homeMemory = await deps.getHomeMemory().catch(() => "");
    const { imageDataUrls, attachmentDocs, importableAttachments } = await processGatewayAttachments(
      input.attachments,
      input.images,
    );
    const capturedArtifactPaths: string[] = [];
    const sentFilePaths = new Set<string>();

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
      const runSettings: AgentSettings = { provider, model, ...(effort ? { effort } : {}) };
      result = await deps.runProjectAgent({
        projectRoot: homeRoot,
        telemetryRoot: homeRoot,
        taskKind: "general",
        skillsMode: "home",
        sessionId,
        request: input.text,
        ...(imageDataUrls.length ? { images: imageDataUrls, attachments: imageDataUrls } : {}),
        ...(attachmentDocs.length ? { attachmentDocs } : {}),
        ...(importableAttachments.length ? { importableAttachments } : {}),
        searchSessionHistory: createStoreSessionSearch(homeRoot),
        settings: runSettings,
        memory: { projectMemory: homeMemory, sessionMemory: session!.memory || "" },
        history,
        mode: "auto",
        agentBackend: backend,
        editPolicy,
        layoutVisuals: "simple",
        gatewayContext: {
          channelId: input.channelId,
          chatId: input.chatId,
          kind: input.channelKind || "telegram",
          onFileSent: (absPath) => { sentFilePaths.add(path.resolve(absPath).toLowerCase()); },
        },
        onHomeMemoryUpdate: (mutate) => deps.mutateHomeMemory((current) => mutate(current)),
        onUserQuestion: (questions) => requestUserQuestion(sessionId, questions, 120_000),
        onMemoryCandidates: (candidates) => applyMemoryCandidates(candidates),
        onEvent: (event) => {
          if (event.type === "artifact" && event.artifact?.path) {
            capturedArtifactPaths.push(String(event.artifact.path));
          }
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
    const nextModel = { providerId: provider.id, model, ...(effort ? { effort } : {}) };
    const modelChanged =
      session?.model?.providerId !== nextModel.providerId
      || session?.model?.model !== nextModel.model
      || (session?.model?.effort || undefined) !== (nextModel.effort || undefined);
    if (result?.memoryEntry || modelChanged) {
      await deps.updateHomeSession(sessionId, {
        ...(result?.memoryEntry ? { memory: result.memoryEntry } : {}),
        ...(modelChanged ? { model: nextModel } : {}),
      }).catch(() => undefined);
    }
    const artifacts = await collectOutgoingArtifacts(homeRoot, capturedArtifactPaths, responseText, sentFilePaths);
    return {
      projectId: "home",
      sessionId,
      response: responseText,
      verification: String(result?.verification || "none"),
      createdSession,
      ...(artifacts.length ? { artifacts } : {}),
    };
  }

  return async function runGatewayTurn(
    input: GatewayRunInput,
    context: { signal: AbortSignal; onSessionCreated?: (sessionId: string) => void },
  ): Promise<GatewayRunResult> {
    const agentMode = resolveAgentMode(input);
    const appSettings = await deps.getAppSettings().catch(() => ({}) as Record<string, unknown>);
    const cfg = appSettings as { defaultProviderId?: string; defaultModel?: string; defaultEffort?: string; editPolicy?: "auto" | "ask" };

    if (agentMode === "home") {
      type GatewaySession = { id: string; messages: Array<Record<string, unknown>>; memory?: string; model?: { providerId: string; model: string; effort?: string } };
      let preloadedHome: GatewaySession | null = null;
      if (input.sessionId) {
        const existing = await deps.getHomeSession(input.sessionId).catch(() => null);
        if (existing) preloadedHome = existing as unknown as GatewaySession;
      }
      const { provider, model, effort } = selectRunProvider(await deps.listProviders(), {
        providerId: input.providerId,
        model: input.model,
        defaultProviderId: cfg.defaultProviderId,
        defaultModel: cfg.defaultModel,
        defaultEffort: cfg.defaultEffort,
        sessionModel: preloadedHome?.model,
        label: `Channel "${input.channelName}"`,
      });
      return await runHomeTurn(input, context, provider, model, effort, preloadedHome, appSettings);
    }

    const project = await resolveProject(input, deps);

    type GatewaySession = { id: string; messages: Array<Record<string, unknown>>; memory?: string; model?: { providerId: string; model: string; effort?: string } };
    let session: GatewaySession | null = null;
    let createdSession = false;
    if (input.sessionId) {
      const existing = await deps.getSession(project.id, input.sessionId).catch(() => null);
      if (existing) session = existing as unknown as GatewaySession;
    }

    const { provider, model, effort } = selectRunProvider(await deps.listProviders(), {
      providerId: input.providerId,
      model: input.model,
      defaultProviderId: cfg.defaultProviderId,
      defaultModel: cfg.defaultModel,
      defaultEffort: cfg.defaultEffort,
      sessionModel: session?.model,
      label: `Channel "${input.channelName}"`,
    });

    if (!session) {
      const created = await deps.createSession(project.id, sessionTitle(input), "gateway");
      session = created as unknown as GatewaySession;
      createdSession = true;
    }
    const sessionId = session!.id;
    context.onSessionCreated?.(sessionId);

    const priorMessages = [...((session!.messages || []) as unknown as Array<{ role: string; text: string }>)];
    const history = buildHistory(priorMessages);

    const configuredEditPolicy = cfg.editPolicy === "ask" ? "ask" : "auto";
    const editPolicy: "auto" | "ask" =
      input.mode === "full" ? "auto" : input.mode === "ask" || configuredEditPolicy === "ask" ? "ask" : "auto";
    const { imageDataUrls, attachmentDocs, importableAttachments } = await processGatewayAttachments(
      input.attachments,
      input.images,
    );
    const capturedArtifactPaths: string[] = [];
    const sentFilePaths = new Set<string>();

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
      const settings: AgentSettings = { provider, model, ...(effort ? { effort } : {}) };
      result = await deps.runProjectAgent({
        projectRoot: project.root,
        telemetryRoot: project.root,
        sessionId,
        request: input.text,
        ...(imageDataUrls.length ? { images: imageDataUrls, attachments: imageDataUrls } : {}),
        ...(attachmentDocs.length ? { attachmentDocs } : {}),
        ...(importableAttachments.length ? { importableAttachments } : {}),
        searchSessionHistory: createStoreSessionSearch(project.root),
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
        gatewayContext: {
          channelId: input.channelId,
          chatId: input.chatId,
          kind: input.channelKind || "telegram",
          onFileSent: (absPath) => { sentFilePaths.add(path.resolve(absPath).toLowerCase()); },
        },
        onProjectMemoryUpdate: (mutate) => deps.updateProjectFacts(project.id, mutate),
        onUserQuestion: (questions) => requestUserQuestion(sessionId, questions, 120_000),
        onEvent: (event) => {
          if (event.type === "artifact" && event.artifact?.path) {
            capturedArtifactPaths.push(String(event.artifact.path));
          }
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
    const nextModel = { providerId: provider.id, model, ...(effort ? { effort } : {}) };
    const modelChanged =
      session?.model?.providerId !== nextModel.providerId
      || session?.model?.model !== nextModel.model
      || (session?.model?.effort || undefined) !== (nextModel.effort || undefined);
    if (result?.memoryEntry || modelChanged) {
      await deps.updateSession(project.id, sessionId, {
        ...(result?.memoryEntry ? { memory: result.memoryEntry } : {}),
        ...(modelChanged ? { model: nextModel } : {}),
      }).catch(() => undefined);
    }
    if (checkpointId) {
      await deps.pushCheckpoint(project.id, sessionId, project.root, checkpointId).catch(() => undefined);
    }
    const artifacts = await collectOutgoingArtifacts(project.root, capturedArtifactPaths, responseText, sentFilePaths);
    return {
      projectId: project.id,
      sessionId,
      response: responseText,
      verification: String(result?.verification || "none"),
      createdSession,
      ...(artifacts.length ? { artifacts } : {}),
    };
  };
}

// Re-exported for tests that want to verify history shaping without a runner.
export { buildHistory as buildGatewayHistory };
