// Omnichannel gateway service: bridges chat platforms (Telegram via channel
// adapters) to Nexus agent runs. Pure Node — the desktop main process and the
// headless gateway daemon both drive the same service.
//
// Features:
// - allowlist pairing (unknown chats get their chat ID back, never access)
// - per-chat session bindings (persisted), workspace + mode overrides
// - commands: /help /new /mode /status /cancel /project /projects
// - one run per chat at a time (global FIFO queue; busy reply while active)
// - live progress edits on the placeholder message, chunked final replies
// - command/edit approvals rendered as inline chat buttons (Allow once /
//   Allow session / Deny), resolved through the shared approval service
// - service status + reload for the desktop UI / daemon

import { addApprovalNotifier, resolveCommandApproval, type ApprovalDecision, type CommandApprovalRequest } from "../approval-service.js";
import { RunQueue } from "../run-queue.js";
import {
  listProjects as storeListProjects,
  listHomeSessions as storeListHomeSessions,
  listSessions as storeListSessions,
} from "../store.js";
import {
  CHANNEL_MODES,
  gatewayBindingKey,
  resolveChannelAgentMode,
  type ChannelAgentMode,
  type ChannelConfig,
  type ChannelMode,
  type GatewayBinding,
  type GatewayBindings,
} from "../channel-types.js";
import { createTelegramAdapter } from "./telegram-adapter.js";
import {
  splitMessageText,
  type ChannelAdapter,
  type IncomingChannelCallback,
  type IncomingChannelMessage,
  type OutgoingChannelMessage,
  type OutgoingKeyboardButton,
} from "./types.js";
import type { GatewayRunner, GatewayRunResult } from "./gateway-runner.js";

export type GatewayStore = {
  loadBindings: () => Promise<GatewayBindings>;
  saveBindings: (bindings: GatewayBindings) => Promise<void>;
};

export type GatewayChannelStatus = {
  id: string;
  kind: string;
  name: string;
  enabled: boolean;
  running: boolean;
  botUsername?: string;
  error?: string;
  allowedChats: number;
};

export type GatewayStatus = {
  channels: GatewayChannelStatus[];
  activeRuns: number;
};

export type GatewayRunFinishedInfo = {
  channelId: string;
  channelName: string;
  chatId: string;
  result?: GatewayRunResult;
  error?: string;
  cancelled?: boolean;
};

export type GatewayServiceOptions = {
  store: GatewayStore;
  runner: GatewayRunner;
  adapterFactory?: (channel: ChannelConfig) => ChannelAdapter;
  listProjects?: () => Promise<Array<{ id: string; name: string; root: string }>>;
  listHomeSessions?: () => Promise<Array<{ id: string; title?: string; updatedAt?: string }>>;
  listSessions?: (projectId: string) => Promise<Array<{ id: string; title?: string; updatedAt?: string }>>;
  concurrency?: number;
  now?: () => Date;
  logger?: (message: string) => void;
  onChanged?: (status: GatewayStatus) => void;
  onRunFinished?: (info: GatewayRunFinishedInfo) => void;
  addApprovalListener?: (listener: (request: CommandApprovalRequest) => void) => () => void;
  resolveApproval?: (id: string, decision: ApprovalDecision) => boolean;
  cancelRun?: (sessionId: string) => void;
};

type ChannelRuntimeState = {
  running: boolean;
  botUsername?: string;
  error?: string;
};

type ActiveChatRun = {
  queueId: string;
  channelId: string;
  chatId: string;
  sessionId?: string;
};

type ApprovalPromptInfo = {
  channelId: string;
  chatId: string;
  text: string;
  messageId?: string;
};

const MAX_SEND_CHARS = 4000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCancellation(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  const name = (error as { name?: string } | null)?.name;
  return name === "RunCancelledError" || name === "AbortError" || name === "RunQueueCancelledError";
}

const HELP_TEXT = [
  "🤖 Nexus gateway commands",
  "/help — show this message",
  "/new — start a fresh conversation in the current area",
  "/area [home|code] — show or switch assistant area (Home general assistant / Code workspace)",
  "/mode [plan|ask|auto|full] — show or set the Code execution mode",
  "/session [new|number|id] — list, pick, or start a session in the current area",
  "/project <name or id> — switch to a Code workspace (starts a fresh conversation)",
  "/projects — list Code workspaces",
  "/status — show area, workspace, session, mode and run state",
  "/cancel — stop the current run",
  "",
  "Send any other text to run it as a task in the current area/session.",
].join("\n");

function modeHint(mode: ChannelMode): string {
  if (mode === "plan") return "Plan is read-only: it explores and reports without editing files or running shell commands.";
  if (mode === "ask") return "Ask pauses for approval before risky actions and file edits; approval prompts arrive as buttons in this chat.";
  if (mode === "full") return "Full access runs commands without approval prompts — only hard destructive guardrails remain.";
  return "Auto edits and verifies autonomously; risky commands wait for your approval buttons in this chat.";
}

export class GatewayService {
  private readonly store: GatewayStore;
  private readonly runner: GatewayRunner;
  private readonly adapterFactory: (channel: ChannelConfig) => ChannelAdapter;
  private readonly listProjects: () => Promise<Array<{ id: string; name: string; root: string }>>;
  private readonly listHomeSessions: () => Promise<Array<{ id: string; title?: string; updatedAt?: string }>>;
  private readonly listSessions: (projectId: string) => Promise<Array<{ id: string; title?: string; updatedAt?: string }>>;
  private readonly now: () => Date;
  private readonly logger?: (message: string) => void;
  private readonly onChanged?: (status: GatewayStatus) => void;
  private readonly onRunFinished?: (info: GatewayRunFinishedInfo) => void;
  private readonly addApprovalListener: (listener: (request: CommandApprovalRequest) => void) => () => void;
  private readonly resolveApproval: (id: string, decision: ApprovalDecision) => boolean;
  private readonly cancelRun?: (sessionId: string) => void;
  private readonly queue: RunQueue;

  private channels = new Map<string, ChannelConfig>();
  private adapters = new Map<string, ChannelAdapter>();
  private channelStates = new Map<string, ChannelRuntimeState>();
  private bindings: GatewayBindings = {};
  private bindingsLoaded = false;
  private bindingsLoadPromise: Promise<void> | null = null;
  private bindingsSaveChain: Promise<void> = Promise.resolve();
  private activeByChat = new Map<string, ActiveChatRun>();
  private runToChat = new Map<string, { channelId: string; chatId: string }>();
  private approvalPrompts = new Map<string, ApprovalPromptInfo>();
  private removeApprovalListener: (() => void) | null = null;
  private lifecycleChain: Promise<unknown> = Promise.resolve();

  constructor(options: GatewayServiceOptions) {
    this.store = options.store;
    this.runner = options.runner;
    this.listProjects = options.listProjects ?? (() => storeListProjects());
    this.listHomeSessions = options.listHomeSessions ?? (() => storeListHomeSessions());
    this.listSessions = options.listSessions ?? ((projectId) => storeListSessions(projectId));
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger;
    this.onChanged = options.onChanged;
    this.onRunFinished = options.onRunFinished;
    this.addApprovalListener = options.addApprovalListener ?? addApprovalNotifier;
    this.resolveApproval = options.resolveApproval ?? resolveCommandApproval;
    this.cancelRun = options.cancelRun;
    this.queue = new RunQueue({ concurrency: options.concurrency ?? 2 });
    this.adapterFactory = options.adapterFactory ?? ((channel) => createTelegramAdapter({
      id: channel.id,
      token: channel.token || "",
      logger: (message) => this.logger?.(message),
    }));
  }

  /** Load persisted bindings; call once before/through start(). */
  async ready(): Promise<void> {
    await this.ensureBindings();
  }

  /** Start (or restart) adapters for the given channel configs. Awaits adapter starts. */
  async start(channels: ChannelConfig[]): Promise<GatewayStatus> {
    await this.ensureBindings();
    this.registerApprovalListener();
    await this.stopAdaptersOnly();
    this.channels = new Map((channels || []).map((channel) => [channel.id, structuredClone(channel)]));
    this.channelStates.clear();
    for (const channel of this.channels.values()) {
      this.channelStates.set(channel.id, { running: false });
    }
    const starts: Array<Promise<void>> = [];
    for (const channel of this.channels.values()) {
      if (!channel.enabled) continue;
      if (!String(channel.token || "").trim()) {
        this.channelStates.set(channel.id, { running: false, error: "Bot token is missing." });
        continue;
      }
      starts.push(this.startChannel(channel));
    }
    await Promise.allSettled(starts);
    this.emitChanged();
    return this.status();
  }

  /** Serialized reload after channel config changes (desktop IPC / daemon). */
  reload(channels: ChannelConfig[]): Promise<GatewayStatus> {
    const next = this.lifecycleChain.then(() => this.start(channels));
    this.lifecycleChain = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Stop adapters and (by default) cancel queued/running gateway runs. */
  async stop(options: { cancelRunning?: boolean } = {}): Promise<void> {
    if (options.cancelRunning !== false) {
      for (const active of this.activeByChat.values()) {
        this.queue.cancel(active.queueId);
        if (active.sessionId) {
          try {
            this.cancelRun?.(active.sessionId);
          } catch { /* best effort */ }
        }
      }
      this.queue.cancelAll();
    }
    await this.stopAdaptersOnly();
    if (this.removeApprovalListener) {
      this.removeApprovalListener();
      this.removeApprovalListener = null;
    }
    this.emitChanged();
  }

  /** Resolves when no gateway run is queued/running and bindings are persisted. */
  async waitForIdle(): Promise<void> {
    await this.queue.idle();
    await this.bindingsSaveChain.catch(() => undefined);
  }

  /** True when the given run/session id belongs to a live gateway chat run. */
  ownsRun(runId?: string): boolean {
    return Boolean(runId && this.runToChat.has(runId));
  }

  status(): GatewayStatus {
    const channels: GatewayChannelStatus[] = [...this.channels.values()].map((channel) => {
      const adapter = this.adapters.get(channel.id);
      const state = this.channelStates.get(channel.id);
      const botUsername = adapter?.botUsername || state?.botUsername;
      const error = state?.error || adapter?.lastError;
      return {
        id: channel.id,
        kind: channel.kind,
        name: channel.name,
        enabled: channel.enabled,
        running: Boolean(adapter && state?.running && !error),
        ...(botUsername ? { botUsername } : {}),
        ...(error ? { error } : {}),
        allowedChats: channel.allowedChatIds.length,
      };
    });
    return { channels, activeRuns: this.activeByChat.size };
  }

  /** Expose bindings snapshot (tests / diagnostics). */
  listBindings(): GatewayBindings {
    return structuredClone(this.bindings);
  }

  private registerApprovalListener(): void {
    if (this.removeApprovalListener) return;
    this.removeApprovalListener = this.addApprovalListener((request) => {
      void this.handleApprovalRequest(request).catch((error) => {
        this.logger?.(`[gateway] approval prompt failed: ${errorMessage(error)}`);
      });
    });
  }

  private async startChannel(channel: ChannelConfig): Promise<void> {
    let adapter: ChannelAdapter;
    try {
      adapter = this.adapterFactory(channel);
    } catch (error) {
      this.channelStates.set(channel.id, { running: false, error: errorMessage(error) });
      this.logger?.(`[gateway] channel "${channel.name}" could not be created: ${errorMessage(error)}`);
      return;
    }
    this.adapters.set(channel.id, adapter);
    try {
      await adapter.start({
        onMessage: (message) => this.handleMessage(channel.id, message),
        onCallback: (callback) => this.handleCallback(channel.id, callback),
      });
      this.channelStates.set(channel.id, { running: true, botUsername: adapter.botUsername });
      this.logger?.(`[gateway] channel "${channel.name}" (${channel.kind}) started${adapter.botUsername ? ` as @${adapter.botUsername}` : ""}`);
    } catch (error) {
      this.adapters.delete(channel.id);
      this.channelStates.set(channel.id, { running: false, error: errorMessage(error) });
      this.logger?.(`[gateway] channel "${channel.name}" failed to start: ${errorMessage(error)}`);
    }
  }

  private async stopAdaptersOnly(): Promise<void> {
    const entries = [...this.adapters.entries()];
    this.adapters.clear();
    await Promise.allSettled(entries.map(async ([, adapter]) => {
      try {
        await adapter.stop();
      } catch (error) {
        this.logger?.(`[gateway] adapter stop failed: ${errorMessage(error)}`);
      }
    }));
    for (const [id, state] of this.channelStates) {
      state.running = false;
      void id;
    }
  }

  private emitChanged(): void {
    try {
      this.onChanged?.(this.status());
    } catch { /* listeners are best-effort */ }
  }

  private async ensureBindings(): Promise<void> {
    if (this.bindingsLoaded) return;
    if (this.bindingsLoadPromise) return this.bindingsLoadPromise;
    this.bindingsLoadPromise = (async () => {
      try {
        const loaded = await this.store.loadBindings();
        this.bindings = loaded && typeof loaded === "object" ? structuredClone(loaded) : {};
      } finally {
        this.bindingsLoaded = true;
        this.bindingsLoadPromise = null;
      }
    })();
    return this.bindingsLoadPromise;
  }

  private saveBindings(): Promise<void> {
    const snapshot = structuredClone(this.bindings);
    const run = this.bindingsSaveChain.then(() => this.store.saveBindings(snapshot));
    this.bindingsSaveChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private bindingOf(channelId: string, chatId: string): GatewayBinding | undefined {
    return this.bindings[gatewayBindingKey(channelId, chatId)];
  }

  private channelArea(channel: ChannelConfig): ChannelAgentMode {
    return resolveChannelAgentMode(channel);
  }

  private effectiveArea(channel: ChannelConfig, binding?: GatewayBinding): ChannelAgentMode {
    if (binding?.agentMode === "home" || binding?.agentMode === "code") return binding.agentMode;
    return this.channelArea(channel);
  }

  private effectiveProject(channel: ChannelConfig, binding?: GatewayBinding): { projectId?: string; projectRoot?: string } {
    return {
      projectId: binding?.projectId || channel.projectId,
      projectRoot: binding?.projectRoot || channel.projectRoot,
    };
  }

  /** Session bound to this chat for the given area. An explicit "" binding
   *  value means "detached — start a new conversation" and suppresses the
   *  channel's default session; undefined falls back to that channel default. */
  private sessionIdForArea(channel: ChannelConfig, binding: GatewayBinding | undefined, area: ChannelAgentMode): string | undefined {
    if (area === "home") {
      if (binding && binding.homeSessionId !== undefined) return binding.homeSessionId || undefined;
      return this.channelArea(channel) === "home" ? channel.sessionId : undefined;
    }
    if (binding && binding.sessionId !== undefined) return binding.sessionId || undefined;
    return this.channelArea(channel) === "code" ? channel.sessionId : undefined;
  }

  private async updateBinding(
    channelId: string,
    chatId: string,
    patch: Partial<Omit<GatewayBinding, "channelId" | "chatId" | "updatedAt">>,
  ): Promise<GatewayBinding> {
    await this.ensureBindings();
    const key = gatewayBindingKey(channelId, chatId);
    const existing = this.bindings[key] || { channelId, chatId, updatedAt: this.now().toISOString() };
    const next: GatewayBinding = { ...existing, updatedAt: this.now().toISOString() };
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      (next as unknown as Record<string, unknown>)[field] = value;
    }
    this.bindings[key] = next;
    await this.saveBindings().catch((error) => this.logger?.(`[gateway] failed to persist bindings: ${errorMessage(error)}`));
    return next;
  }

  /** Clear only the given area's session for this chat (leaves the other area's
   *  conversation and its project/mode settings intact). Stores "" (explicitly
   *  detached) so a channel-level default session is not re-applied. */
  private async clearAreaSession(channelId: string, chatId: string, area: ChannelAgentMode): Promise<void> {
    await this.ensureBindings();
    const key = gatewayBindingKey(channelId, chatId);
    const existing = this.bindings[key] || { channelId, chatId, updatedAt: this.now().toISOString() };
    const next: GatewayBinding = { ...existing, updatedAt: this.now().toISOString() };
    if (area === "home") next.homeSessionId = "";
    else next.sessionId = "";
    this.bindings[key] = next;
    await this.saveBindings().catch((error) => this.logger?.(`[gateway] failed to persist bindings: ${errorMessage(error)}`));
  }

  private isAllowed(channel: ChannelConfig, chatId: string): boolean {
    return channel.allowedChatIds.includes(String(chatId));
  }

  private async safeSend(adapter: ChannelAdapter, chatId: string, message: OutgoingChannelMessage): Promise<string | undefined> {
    try {
      return await adapter.send(chatId, message);
    } catch (error) {
      this.logger?.(`[gateway] send failed: ${errorMessage(error)}`);
      return undefined;
    }
  }

  private async safeEdit(adapter: ChannelAdapter, chatId: string, messageId: string, message: OutgoingChannelMessage): Promise<boolean> {
    if (!adapter.edit) return false;
    try {
      return await adapter.edit(chatId, messageId, message);
    } catch (error) {
      this.logger?.(`[gateway] edit failed: ${errorMessage(error)}`);
      return false;
    }
  }

  private async deliverFinal(
    adapter: ChannelAdapter,
    chatId: string,
    placeholderId: string | undefined,
    text: string,
    replyToMessageId?: string,
  ): Promise<void> {
    const chunks = splitMessageText(String(text ?? "") || "(no response)", MAX_SEND_CHARS);
    let firstDelivered = false;
    if (placeholderId && adapter.edit) {
      firstDelivered = await this.safeEdit(adapter, chatId, placeholderId, { text: chunks[0] });
    }
    for (let index = firstDelivered ? 1 : 0; index < chunks.length; index++) {
      await this.safeSend(adapter, chatId, {
        text: chunks[index],
        ...(index === 0 && !firstDelivered && replyToMessageId ? { replyToMessageId } : {}),
      });
    }
  }

  private async handleMessage(channelId: string, message: IncomingChannelMessage): Promise<void> {
    const channel = this.channels.get(channelId);
    const adapter = this.adapters.get(channelId);
    if (!channel || !adapter) return;
    const chatId = String(message.chatId || "").trim();
    if (!chatId) return;

    if (!this.isAllowed(channel, chatId)) {
      await this.safeSend(adapter, chatId, {
        text: [
          "🔒 This chat is not paired with this Nexus instance.",
          `Chat ID: ${chatId}`,
          "Ask the owner to add this chat ID to the channel allowlist in Settings → Channels.",
        ].join("\n"),
        ...(message.messageId ? { replyToMessageId: message.messageId } : {}),
      });
      return;
    }

    const text = String(message.text || "").trim();
    if (!text) {
      await this.safeSend(adapter, chatId, {
        text: "Please send a text message. (Images, voice notes and files are not supported on this channel yet.)",
        ...(message.messageId ? { replyToMessageId: message.messageId } : {}),
      });
      return;
    }

    if (text.startsWith("/")) {
      await this.handleCommand(channel, adapter, message, text);
      return;
    }
    await this.handlePrompt(channel, adapter, message, text);
  }

  private async handleCommand(
    channel: ChannelConfig,
    adapter: ChannelAdapter,
    message: IncomingChannelMessage,
    text: string,
  ): Promise<void> {
    const chatId = message.chatId;
    const reply = (body: string) => this.safeSend(adapter, chatId, {
      text: body,
      ...(message.messageId ? { replyToMessageId: message.messageId } : {}),
    });
    const match = /^\/([a-zA-Z0-9_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/.exec(text);
    const command = (match?.[1] || "").toLowerCase();
    const args = String(match?.[2] || "").trim();

    if (command === "start" || command === "help") {
      await reply(HELP_TEXT);
      return;
    }

    const active = this.activeByChat.get(gatewayBindingKey(channel.id, chatId));

    if (command === "new") {
      if (active) {
        await reply("⏳ A run is in progress in this chat. Send /cancel to stop it before starting a new conversation.");
        return;
      }
      const area = this.effectiveArea(channel, this.bindingOf(channel.id, chatId));
      await this.clearAreaSession(channel.id, chatId, area);
      await reply(`🆕 Starting a new ${area === "home" ? "Home" : "Code"} conversation. Your next message creates a fresh session (area/workspace/mode are kept).`);
      return;
    }

    if (command === "area") {
      const binding = this.bindingOf(channel.id, chatId);
      const current = this.effectiveArea(channel, binding);
      if (!args) {
        const { projectId, projectRoot } = this.effectiveProject(channel, binding);
        const projectLabel = projectId || projectRoot;
        await reply(
          `Current area: ${current === "home" ? "Home (general assistant)" : `Code${projectLabel ? ` — ${projectLabel}` : ""}`}\n` +
          "Switch with /area home or /area code (pick a workspace with /project <name or id> first).",
        );
        return;
      }
      const next = args.toLowerCase();
      if (next !== "home" && next !== "code") {
        await reply(`Unknown area "${args}". Valid areas: home, code.`);
        return;
      }
      if (active) {
        await reply("⏳ A run is in progress in this chat. Send /cancel to stop it before switching areas.");
        return;
      }
      if (next === "code") {
        const { projectId, projectRoot } = this.effectiveProject(channel, binding);
        if (!projectId && !projectRoot) {
          await reply("Pick a workspace first with /project <name or id> (use /projects to list them), then switch with /area code.");
          return;
        }
      }
      await this.updateBinding(channel.id, chatId, { agentMode: next });
      await reply(next === "home"
        ? "✅ Switched to Home (general assistant)."
        : "✅ Switched to Code workspace. Use /project to change workspace or /session to pick a session.");
      return;
    }

    if (command === "session") {
      const binding = this.bindingOf(channel.id, chatId);
      const area = this.effectiveArea(channel, binding);
      const { projectId, projectRoot } = this.effectiveProject(channel, binding);
      if (area === "code" && !projectId && !projectRoot) {
        await reply("No Code workspace selected. Use /project <name or id> first (or /area home for the general assistant).");
        return;
      }
      let sessions: Array<{ id: string; title?: string; updatedAt?: string }> = [];
      try {
        sessions = area === "home"
          ? await this.listHomeSessions()
          : await this.listSessions(projectId || "");
      } catch (error) {
        await reply(`Could not list sessions: ${errorMessage(error)}`);
        return;
      }
      const currentSession = this.sessionIdForArea(channel, binding, area);
      if (!args) {
        const listed = sessions.slice(0, 10)
          .map((session, index) => `${index + 1}. ${String(session.title || "Untitled").slice(0, 48)} — ${session.id}`)
          .join("\n");
        await reply([
          `💬 ${area === "home" ? "Home conversations" : "Code sessions"}${area === "code" && projectId ? ` (${projectId})` : ""}`,
          `Current: ${currentSession || "new conversation (next message creates one)"}`,
          listed ? `Recent:\n${listed}` : "No sessions yet — send a message to start one.",
          "",
          "Use /session <number|id> to continue one, or /session new to start fresh.",
        ].join("\n"));
        return;
      }
      if (active) {
        await reply("⏳ A run is in progress in this chat. Send /cancel to stop it before switching sessions.");
        return;
      }
      if (args.toLowerCase() === "new") {
        await this.clearAreaSession(channel.id, chatId, area);
        await reply(`🆕 Starting a new ${area === "home" ? "Home" : "Code"} conversation. Your next message creates it.`);
        return;
      }
      const ranked = sessions.slice(0, 10);
      let match: { id: string; title?: string } | undefined;
      if (/^\d+$/.test(args)) {
        const index = Number(args) - 1;
        if (index >= 0 && index < ranked.length) match = ranked[index];
      }
      if (!match) match = sessions.find((session) => session.id === args) || sessions.find((session) => session.id.startsWith(args));
      if (!match) {
        await reply(`Session "${args}" not found in the current area. Send /session to list sessions.`);
        return;
      }
      if (area === "home") {
        await this.updateBinding(channel.id, chatId, { agentMode: "home", homeSessionId: match.id });
      } else {
        await this.updateBinding(channel.id, chatId, { agentMode: "code", sessionId: match.id });
      }
      await reply(`✅ Now using session "${String(match.title || "Untitled").slice(0, 60)}" (${match.id}). Send a message to continue it.`);
      return;
    }

    if (command === "mode") {
      const current = this.bindingOf(channel.id, chatId)?.mode ?? channel.mode;
      if (!args) {
        await reply(`Current mode: ${current}\n${modeHint(current)}\nChange it with /mode ${["plan", "ask", "auto", "full"].join("|")}`);
        return;
      }
      const next = args.toLowerCase();
      if (!(CHANNEL_MODES as readonly string[]).includes(next)) {
        await reply(`Unknown mode "${args}". Valid modes: plan, ask, auto, full.`);
        return;
      }
      await this.updateBinding(channel.id, chatId, { mode: next as ChannelMode });
      await reply(`✅ Mode set to ${next}.\n${modeHint(next as ChannelMode)}`);
      return;
    }

    if (command === "status") {
      const binding = this.bindingOf(channel.id, chatId);
      const area = this.effectiveArea(channel, binding);
      const { projectId, projectRoot } = this.effectiveProject(channel, binding);
      let workspace = "Home (general assistant)";
      if (area === "code") {
        workspace = projectId || projectRoot || "not set";
        try {
          const projects = await this.listProjects();
          const found = projects.find((project) => project.id === projectId) ||
            (projectRoot ? projects.find((project) => project.root.toLowerCase() === projectRoot.toLowerCase()) : undefined);
          if (found) workspace = `${found.name} (${found.id})`;
        } catch { /* name lookup is cosmetic */ }
      }
      const mode = area === "code" ? (binding?.mode ?? channel.mode) : "auto";
      const sessionId = this.sessionIdForArea(channel, binding, area);
      const lines = [
        "📊 Gateway status",
        `Channel: ${channel.name} (${channel.kind})`,
        `Chat: ${chatId}`,
        `Area: ${area === "home" ? "Home (general assistant)" : "Code workspace"}`,
        `Workspace: ${workspace}`,
        `Session: ${sessionId || "new conversation (next message starts one)"}`,
        `Mode: ${mode}${area === "home" ? " (Home always uses Auto)" : ""}`,
        `State: ${active ? "running" : "idle"}`,
      ];
      await reply(lines.join("\n"));
      return;
    }

    if (command === "cancel") {
      if (!active) {
        await reply("Nothing is running in this chat.");
        return;
      }
      const cancelled = this.queue.cancel(active.queueId);
      if (active.sessionId) {
        try {
          this.cancelRun?.(active.sessionId);
        } catch { /* best effort */ }
      }
      await reply(cancelled ? "⏹️ Cancelling the current run…" : "The run just finished.");
      return;
    }

    if (command === "projects") {
      try {
        const projects = await this.listProjects();
        if (projects.length === 0) {
          await reply("No workspaces are registered in Nexus yet. Open a project in the desktop app or set a workspace in Settings → Channels.");
          return;
        }
        const lines = projects.slice(0, 30).map((project) => `• ${project.name} — ${project.id}`);
        await reply(`📁 Workspaces:\n${lines.join("\n")}${projects.length > 30 ? `\n…and ${projects.length - 30} more` : ""}\n\nUse /project <name or id> to switch.`);
      } catch (error) {
        await reply(`Could not list workspaces: ${errorMessage(error)}`);
      }
      return;
    }

    if (command === "project") {
      if (!args) {
        await reply("Usage: /project <name or id> — use /projects to list workspaces.");
        return;
      }
      if (active) {
        await reply("⏳ A run is in progress in this chat. Send /cancel to stop it before switching workspaces.");
        return;
      }
      try {
        const projects = await this.listProjects();
        const needle = args.toLowerCase();
        const exact = projects.find((project) => project.id === args) ||
          projects.find((project) => project.name.toLowerCase() === needle);
        const partial = exact || projects.filter((project) => project.name.toLowerCase().includes(needle) || project.id.toLowerCase().includes(needle));
        const match = Array.isArray(partial) ? (partial.length === 1 ? partial[0] : undefined) : partial;
        if (!match) {
          const candidates = Array.isArray(partial) ? partial.slice(0, 5).map((project) => `• ${project.name} — ${project.id}`) : [];
          await reply(candidates.length
            ? `Multiple workspaces match "${args}". Be more specific:\n${candidates.join("\n")}`
            : `Workspace "${args}" not found. Use /projects to list workspaces.`);
          return;
        }
        await this.updateBinding(channel.id, chatId, { agentMode: "code", projectId: match.id, projectRoot: match.root });
        await this.clearAreaSession(channel.id, chatId, "code");
        await reply(`📁 Switched to Code workspace: ${match.name}. Your next message starts a new conversation there (use /area home to return to the general assistant).`);
      } catch (error) {
        await reply(`Could not switch workspace: ${errorMessage(error)}`);
      }
      return;
    }

    await reply(`Unknown command /${command || "?"}. Send /help for the command list.`);
  }

  private async handlePrompt(
    channel: ChannelConfig,
    adapter: ChannelAdapter,
    message: IncomingChannelMessage,
    text: string,
  ): Promise<void> {
    const chatId = message.chatId;
    const key = gatewayBindingKey(channel.id, chatId);
    if (this.activeByChat.has(key)) {
      await this.safeSend(adapter, chatId, {
        text: "⏳ A run is already in progress in this chat. Send /cancel to stop it, then try again.",
        ...(message.messageId ? { replyToMessageId: message.messageId } : {}),
      });
      return;
    }
    const binding = this.bindingOf(channel.id, chatId);
    const agentMode = this.effectiveArea(channel, binding);
    const effectiveProject = this.effectiveProject(channel, binding);
    const projectId = agentMode === "code" ? effectiveProject.projectId : undefined;
    const projectRoot = agentMode === "code" ? effectiveProject.projectRoot : undefined;
    const mode = binding?.mode ?? channel.mode;
    const sessionId = this.sessionIdForArea(channel, binding, agentMode);

    let placeholderId: string | undefined;
    try {
      placeholderId = await adapter.send(chatId, {
        text: "⏳ Working on it…",
        ...(message.messageId ? { replyToMessageId: message.messageId } : {}),
      });
    } catch (error) {
      this.logger?.(`[gateway] placeholder send failed: ${errorMessage(error)}`);
    }

    const queueId = `gateway:${channel.id}:${chatId}`;
    const active: ActiveChatRun = { queueId, channelId: channel.id, chatId };
    this.activeByChat.set(key, active);
    this.emitChanged();

    this.queue
      .enqueue({
        id: queueId,
        label: `gateway:${channel.name}`,
        run: (context) => this.executeChatRun({
          channel,
          adapter,
          active,
          message,
          text,
          agentMode,
          projectId,
          projectRoot,
          mode,
          sessionId,
          placeholderId,
        }, context.signal),
      })
      .catch(() => {
        if (this.activeByChat.get(key) === active) {
          this.activeByChat.delete(key);
          this.emitChanged();
        }
      });
  }

  private async executeChatRun(
    params: {
      channel: ChannelConfig;
      adapter: ChannelAdapter;
      active: ActiveChatRun;
      message: IncomingChannelMessage;
      text: string;
      agentMode: ChannelAgentMode;
      projectId?: string;
      projectRoot?: string;
      mode: ChannelMode;
      sessionId?: string;
      placeholderId?: string;
    },
    signal: AbortSignal,
  ): Promise<void> {
    const { channel, adapter, active, message, text, agentMode, projectId, projectRoot, mode, placeholderId } = params;
    const chatId = message.chatId;
    const key = gatewayBindingKey(channel.id, chatId);
    let result: GatewayRunResult | undefined;
    let status: "success" | "failed" | "cancelled" = "success";
    let finalText = "";
    let lastProgressAt = 0;
    let lastProgressText = "";

    const maybeProgressEdit = async (statusText: string) => {
      if (!placeholderId || !adapter.edit) return;
      const now = Date.now();
      if (now - lastProgressAt < 2500) return;
      const next = `⏳ ${statusText}`;
      if (next === lastProgressText) return;
      lastProgressAt = now;
      lastProgressText = next;
      await this.safeEdit(adapter, chatId, placeholderId, { text: next });
    };

    try {
      result = await this.runner(
        {
          channelId: channel.id,
          channelName: channel.name,
          chatId,
          agentMode,
          projectId,
          projectRoot,
          sessionId: params.sessionId,
          mode,
          providerId: channel.providerId,
          model: channel.model,
          text,
          onEvent: (event) => {
            if (event.type === "tool" || event.type === "status" || event.type === "plan") {
              const line = String(event.text || "").replace(/\s+/g, " ").trim();
              if (line) void maybeProgressEdit(line.slice(0, 300));
            }
          },
        },
        {
          signal,
          onSessionCreated: (sessionId) => {
            active.sessionId = sessionId;
            this.runToChat.set(sessionId, { channelId: channel.id, chatId });
            // Persist the binding immediately so /status and the next turn reuse
            // the session even if this run fails or is cancelled.
            if (agentMode === "home") {
              void this.updateBinding(channel.id, chatId, { agentMode: "home", homeSessionId: sessionId });
            } else {
              void this.updateBinding(channel.id, chatId, {
                agentMode: "code",
                sessionId,
                ...(projectId ? { projectId } : {}),
                ...(projectRoot ? { projectRoot } : {}),
              });
            }
          },
        },
      );
      finalText = String(result.response || "") || "(no response)";
      if (agentMode === "home") {
        await this.updateBinding(channel.id, chatId, { agentMode: "home", homeSessionId: result.sessionId });
      } else {
        await this.updateBinding(channel.id, chatId, {
          agentMode: "code",
          sessionId: result.sessionId,
          projectId: result.projectId,
          ...(projectRoot ? { projectRoot } : {}),
        });
      }
      await this.deliverFinal(adapter, chatId, placeholderId, finalText, message.messageId);
    } catch (error) {
      const cancelled = isCancellation(error, signal);
      status = cancelled ? "cancelled" : "failed";
      finalText = cancelled ? "⏹️ Run cancelled." : `❌ Run failed: ${errorMessage(error)}`;
      await this.deliverFinal(adapter, chatId, placeholderId, finalText, message.messageId);
    } finally {
      if (active.sessionId) this.runToChat.delete(active.sessionId);
      this.activeByChat.delete(key);
      this.emitChanged();
      try {
        this.onRunFinished?.({
          channelId: channel.id,
          channelName: channel.name,
          chatId,
          ...(result ? { result } : {}),
          ...(status === "failed" ? { error: finalText } : {}),
          ...(status === "cancelled" ? { cancelled: true } : {}),
        });
      } catch { /* listeners are best-effort */ }
    }
  }

  private async handleApprovalRequest(request: CommandApprovalRequest): Promise<void> {
    const target = request.runId ? this.runToChat.get(request.runId) : undefined;
    if (!target) return;
    const adapter = this.adapters.get(target.channelId);
    if (!adapter) return;
    const promptText = [
      "🔐 Approval needed",
      "",
      request.reason,
      "",
      `Command: ${request.command}`,
      `Directory: ${request.cwd}`,
    ].join("\n");
    const keyboard: OutgoingKeyboardButton[][] = [
      [
        { label: "Allow once", data: `approval:${request.id}:once` },
        { label: "Allow session", data: `approval:${request.id}:session` },
      ],
      [{ label: "Deny", data: `approval:${request.id}:deny` }],
    ];
    try {
      const messageId = await adapter.send(target.chatId, { text: promptText, keyboard });
      this.approvalPrompts.set(request.id, {
        channelId: target.channelId,
        chatId: target.chatId,
        text: promptText,
        messageId,
      });
    } catch (error) {
      this.logger?.(`[gateway] could not send approval prompt: ${errorMessage(error)}`);
    }
  }

  private async handleCallback(channelId: string, callback: IncomingChannelCallback): Promise<void> {
    const channel = this.channels.get(channelId);
    const adapter = this.adapters.get(channelId);
    if (!channel || !adapter) return;
    const chatId = String(callback.chatId || "").trim();
    if (!chatId || !this.isAllowed(channel, chatId)) {
      await adapter.answerCallback?.(callback.callbackId, "This chat is not paired.").catch(() => undefined);
      return;
    }
    const data = String(callback.data || "");
    if (!data.startsWith("approval:")) {
      await adapter.answerCallback?.(callback.callbackId).catch(() => undefined);
      return;
    }
    const [, approvalId, decisionRaw] = data.split(":");
    const decision = decisionRaw as ApprovalDecision;
    if (!approvalId || !["once", "session", "deny"].includes(decision)) {
      await adapter.answerCallback?.(callback.callbackId, "Invalid approval action.").catch(() => undefined);
      return;
    }
    let resolved = false;
    try {
      resolved = this.resolveApproval(approvalId, decision);
    } catch {
      resolved = false;
    }
    const label = !resolved
      ? "This request is no longer pending."
      : decision === "deny"
        ? "❌ Denied"
        : decision === "session"
          ? "✅ Approved for this session"
          : "✅ Approved once";
    await adapter.answerCallback?.(callback.callbackId, label).catch(() => undefined);
    const prompt = this.approvalPrompts.get(approvalId);
    this.approvalPrompts.delete(approvalId);
    if (prompt?.messageId && adapter.edit) {
      await this.safeEdit(adapter, prompt.chatId, prompt.messageId, { text: `${prompt.text}\n\n${label}` });
    }
  }
}
