import { useEffect, useRef, useState, type SetStateAction } from "react";
import type { SlashCommand } from "../components/chat/SlashCommandPopup.js";
import { nowIso } from "../utils/format.js";
import { createAgentEventSink } from "./agentEventPipeline.js";
import { useInflightGuard } from "./useComposer.js";
import { useActiveRunHydration } from "./useActiveRunHydration.js";
import { isKnownBinaryFile } from "../utils/binaryFiles.js";
import { resolveModelEfforts } from "../utils/modelEfforts.js";
import type {
  AppView,
  ArtifactItem,
  ChatItem,
  ConfirmDialogState,
  FileEntry,
  ProjectRecord,
  ProviderConfig,
  ProviderDefinition,
  SessionRecord,
  WorkspaceDiffFile,
  ChatAttachment,
  SkillInfo,
} from "../types.js";

// Shared frozen-empty arrays so optional message/event props keep a stable
// identity across renders (see currentMessages / liveEventsForSession below).
const EMPTY_MESSAGES: ChatItem[] = [];
const EMPTY_EVENTS: ChatItem[] = [];

// Mirrors electron/providers.ts PROVIDERS — only used until the IPC catalog
// loads (or if it fails). Keep in sync when editing the provider catalog.
export const FALLBACK_PROVIDERS: ProviderDefinition[] = [
  {
    id: "openai",
    label: "OpenAI",
    packageName: "builtin",
    envKey: "OPENAI_API_KEY",
    defaultBaseUrl: "https://api.openai.com/v1",
    models: ["gpt-5.5", "gpt-5.5-mini", "gpt-4.1", "gpt-4.1-mini", "o3", "o4-mini"],
    modelEfforts: {
      "gpt-5.5": ["none", "low", "medium", "high"],
      "gpt-5.5-mini": ["none", "low", "medium", "high"],
      "o3": ["low", "medium", "high"],
      "o4-mini": ["low", "medium", "high"],
    },
  },
  {
    id: "anthropic",
    label: "Claude (Anthropic)",
    packageName: "builtin",
    envKey: "ANTHROPIC_API_KEY",
    defaultBaseUrl: "https://api.anthropic.com",
    models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
    modelEfforts: {
      "claude-opus-4-6": ["low", "medium", "high", "max"],
      "claude-sonnet-4-6": ["low", "medium", "high", "max"],
    },
  },
  {
    id: "google",
    label: "Google Gemini",
    packageName: "builtin",
    envKey: "GOOGLE_API_KEY",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    models: ["gemini-3.7-pro", "gemini-3.7-flash", "gemini-2.5-flash"],
    modelEfforts: {
      "gemini-3.7-pro": ["none", "low", "medium", "high"],
      "gemini-3.7-flash": ["none", "low", "medium", "high"],
      "gemini-2.5-flash": ["none", "low", "medium", "high"],
    },
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    packageName: "builtin",
    envKey: "OPENROUTER_API_KEY",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    models: ["anthropic/claude-sonnet-4.6", "openai/gpt-5.5", "google/gemini-3.7-pro"],
    modelEfforts: {
      "openai/gpt-5.5": ["none", "low", "medium", "high"],
      "google/gemini-3.7-pro": ["none", "low", "medium", "high"],
      "anthropic/claude-sonnet-4.6": ["low", "medium", "high", "max"],
    },
  },
  { id: "tokenrouter", label: "TokenRouter", packageName: "builtin", envKey: "TOKENROUTER_API_KEY", defaultBaseUrl: "https://api.tokenrouter.com/v1", models: [] },
  {
    id: "deepseek",
    label: "DeepSeek",
    packageName: "builtin",
    envKey: "DEEPSEEK_API_KEY",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    models: ["deepseek-chat", "deepseek-reasoner", "deepseek-v4-pro", "deepseek-v4-flash"],
    modelEfforts: {
      "deepseek-reasoner": ["low", "medium", "high"],
      "deepseek-v4-pro": ["low", "medium", "high"],
    },
  },
  { id: "zai", label: "Z.AI (GLM)", packageName: "builtin", envKey: "ZAI_API_KEY", defaultBaseUrl: "https://api.z.ai/api/paas/v4", models: ["glm-5.4", "glm-5.3", "glm-5.2", "glm-4.7-flash"] },
  { id: "moonshot", label: "Moonshot (Kimi)", packageName: "builtin", envKey: "MOONSHOT_API_KEY", defaultBaseUrl: "https://api.moonshot.ai/v1", models: ["kimi-k3", "kimi-k2.6", "kimi-k2.5"] },
  { id: "nvidia", label: "NVIDIA NIM", packageName: "builtin", envKey: "NVIDIA_API_KEY", defaultBaseUrl: "https://integrate.api.nvidia.com/v1", models: ["nvidia/nemotron-3-ultra-550b-a55b", "nvidia/nemotron-3.5-super-vl", "deepseek-ai/deepseek-v4-pro", "qwen/qwen3-next-80b-a3b-instruct", "openai/gpt-oss-120b"] },
  { id: "mimo", label: "Xiaomi MiMo", packageName: "builtin", envKey: "MIMO_API_KEY", defaultBaseUrl: "https://api.xiaomimimo.com/v1", models: ["mimo-v2-pro", "mimo-v2-flash"] },
  { id: "minimax", label: "MiniMax", packageName: "builtin", envKey: "MINIMAX_API_KEY", defaultBaseUrl: "https://api.minimax.io/v1", models: ["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash", "MiniMax-M3", "DeepSeek-Flash"] },
  { id: "qwen", label: "Qwen (DashScope)", packageName: "builtin", envKey: "DASHSCOPE_API_KEY", defaultBaseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", models: ["qwen4-max", "qwen3.7-plus", "qwen3.8-flash"] },
  { id: "mistral", label: "Mistral", packageName: "builtin", envKey: "MISTRAL_API_KEY", defaultBaseUrl: "https://api.mistral.ai/v1", models: ["mistral-large-latest", "codestral-latest", "mistral-small-latest"] },
  { id: "groq", label: "Groq", packageName: "builtin", envKey: "GROQ_API_KEY", defaultBaseUrl: "https://api.groq.com/openai/v1", models: ["openai/gpt-oss-120b", "llama-4-scout-17b-16e-instruct", "qwen/qwen3-32b"] },
  { id: "xai", label: "xAI", packageName: "builtin", envKey: "XAI_API_KEY", defaultBaseUrl: "https://api.x.ai/v1", models: ["grok-4", "grok-4-fast", "grok-3-mini"] },
  {
    id: "opencode-zen",
    label: "OpenCode Zen",
    packageName: "builtin",
    envKey: "OPENCODE_API_KEY",
    defaultBaseUrl: "https://opencode.ai/zen/v1",
    models: ["kimi-k2.6", "kimi-k2.5", "deepseek-v4-pro", "deepseek-v4-flash", "glm-5.2", "qwen3.7-max", "claude-opus-4-6", "claude-sonnet-4-6", "gpt-5.5"],
    modelEfforts: {
      "gpt-5.5": ["none", "low", "medium", "high"],
      "deepseek-v4-pro": ["low", "medium", "high"],
      "claude-opus-4-6": ["low", "medium", "high", "max"],
      "claude-sonnet-4-6": ["low", "medium", "high", "max"],
    },
  },
  { id: "together", label: "Together AI", packageName: "builtin", envKey: "TOGETHER_AI_API_KEY", defaultBaseUrl: "https://api.together.xyz/v1", models: ["Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8", "meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8"] },
  { id: "fireworks", label: "Fireworks", packageName: "builtin", envKey: "FIREWORKS_API_KEY", defaultBaseUrl: "https://api.fireworks.ai/inference/v1", models: ["accounts/fireworks/models/glm-5p2", "accounts/fireworks/models/qwen3-coder"] },
  { id: "cerebras", label: "Cerebras", packageName: "builtin", envKey: "CEREBRAS_API_KEY", defaultBaseUrl: "https://api.cerebras.ai/v1", models: ["gpt-oss-120b", "qwen-3-32b", "llama-3.3-70b"] },
  { id: "ollama", label: "Ollama", packageName: "builtin", envKey: "OLLAMA_BASE_URL", defaultBaseUrl: "http://127.0.0.1:11434", models: ["qwen3-coder", "devstral", "llama3.3"] },
  {
    id: "azure",
    label: "Azure OpenAI",
    packageName: "builtin",
    envKey: "AZURE_OPENAI_API_KEY",
    models: ["gpt-5.5", "gpt-4.1", "o3"],
    modelEfforts: {
      "gpt-5.5": ["none", "low", "medium", "high"],
      "o3": ["low", "medium", "high"],
    },
  },
  { id: "custom", label: "Custom (OpenAI-compatible)", packageName: "builtin", envKey: "CUSTOM_API_KEY", models: [] },
];

export function sortSessionsByUpdatedAt(list: SessionRecord[]): SessionRecord[] {
  return [...list].sort((a, b) => {
    const tA = new Date(a.updatedAt || a.createdAt || 0).getTime();
    const tB = new Date(b.updatedAt || b.createdAt || 0).getTime();
    return tB - tA;
  });
}

export function useAppController() {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [activeProject, setActiveProject] = useState<ProjectRecord | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [activeSession, setActiveSession] = useState<SessionRecord | null>(null);
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [providerDefinitions, setProviderDefinitions] = useState<ProviderDefinition[]>(FALLBACK_PROVIDERS);
  const [selectedProviderId, setSelectedProviderId] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [selectedEffort, setSelectedEffort] = useState("");
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const [gitBranch, setGitBranch] = useState("No Git repository");
  const [activeFile, setActiveFile] = useState("");
  const [openFiles, setOpenFiles] = useState<string[]>([]);
  const [fileBuffers, setFileBuffers] = useState<Record<string, { content: string; saved: string }>>({});
  const fileBuffersRef = useRef<Record<string, { content: string; saved: string }>>({});
  fileBuffersRef.current = fileBuffers;
  // Binary workspace files (pptx/docx/xlsx/pdf/images) never enter the editor
  // buffer — this path opens the FilePreviewModal in App instead.
  const [workspacePreviewPath, setWorkspacePreviewPath] = useState<string | null>(null);
  const [diff, setDiff] = useState<WorkspaceDiffFile[]>([]);
  // Explorer decorations: path -> git code (U/A/M/D/R) from `git status`.
  const [gitStatus, setGitStatus] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState("");
  const [attachedImages, setAttachedImages] = useState<string[]>([]);
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [streamingBySession, setStreamingBySession] = useState<Record<string, string>>({});
  // Live events are bucketed per session so concurrent runs in different
  // sessions each render their own activity, never each other's.
  const [liveEvents, setLiveEvents] = useState<Record<string, ChatItem[]>>({});
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(new Set());
  const [runStartedAtBySession, setRunStartedAtBySession] = useState<Record<string, number>>({});
  const liveEventsRef = useRef<Record<string, ChatItem[]>>({});
  // Reasoning deltas accumulate per session into a single live "thinking"
  // step (Claude-Code-style). Cleared whenever a tool/status event or the
  // final assistant message ends the current thinking burst.
  const thinkingAccRef = useRef<Record<string, string>>({});
  const activeSessionRef = useRef<SessionRecord | null>(null);
  activeSessionRef.current = activeSession ?? null;
  const sessionsRef = useRef<SessionRecord[]>([]);
  sessionsRef.current = sessions;
  // Same-tick double-submit guard (shared composer hook — see submit).
  const submitInflight = useInflightGuard();
  // Latest editor state for post-run refreshes (see loadWorkspace).
  const activeFileRef = useRef<string | null>(null);
  activeFileRef.current = activeFile;
  const dirtyRef = useRef(false);
  // Same pattern for the project: the mount-only event subscription below
  // must read the current project, not the mount-time one.
  const activeProjectRef = useRef<ProjectRecord | null>(null);
  activeProjectRef.current = activeProject ?? null;
  const [view, setView] = useState<AppView>("chat");
  const [mode, setMode] = useState("Auto");
  const [showSessions, setShowSessions] = useState(true);
  const [showContext, setShowContext] = useState(false);
  const [showProviders, setShowProviders] = useState(false);
  const [skillsEnabled, setSkillsEnabled] = useState(true);
  const [installedSkills, setInstalledSkills] = useState<SkillInfo[]>([]);

  const refreshSkills = async () => {
    try {
      const list = await api.listSkills();
      if (Array.isArray(list)) setInstalledSkills(list as SkillInfo[]);
    } catch { /* ignore */ }
  };
  const [rulesEnabled, setRulesEnabled] = useState(true);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const [activeArtifact, setActiveArtifact] = useState<ArtifactItem | null>(null);
  const [worktreeStatus, setWorktreeStatus] = useState<{ isGit: boolean; worktree: { worktreePath: string; branch: string } | null } | null>(null);
  const [projectRules, setProjectRules] = useState<{ hasRules: boolean; ruleFiles: any[]; combinedPromptSection: string } | null>(null);
  const [showRulesModal, setShowRulesModal] = useState(false);
  const [customCommands, setCustomCommands] = useState<SlashCommand[]>([]);
  // Area: "home" = general assistant, "code" = repo coding agent, "notebook" = isolated RAG notebooks.
  const [area, setArea] = useState<"home" | "code" | "notebook">("home");
  const areaRef = useRef<"home" | "code" | "notebook">(area);
  areaRef.current = area;
  const workspaceStaleRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const refreshPendingPathsRef = useRef<{ all: boolean; paths: Set<string> }>({ all: false, paths: new Set() });
  const loadWorkspaceRef = useRef<(options?: { autoOpenFirst?: boolean; changedPaths?: string[] }) => Promise<void>>(async () => {});
  const [showDaemonsModal, setShowDaemonsModal] = useState(false);
  const [showMcp, setShowMcp] = useState(false);
  const [showSkills, setShowSkills] = useState(false);
  const [inspectDiffFile, setInspectDiffFile] = useState<WorkspaceDiffFile | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [isolateWorktree, setIsolateWorktree] = useState(false);
  const [branches, setBranches] = useState<string[]>([]);
  const [revealLocation, setRevealLocation] = useState<{ path: string; line: number; column?: number; nonce: number } | null>(null);

  const activeBuffer = activeFile ? fileBuffers[activeFile] : undefined;
  const fileContent = activeBuffer?.content ?? "";
  const savedContent = activeBuffer?.saved ?? "";
  const dirty = fileContent !== savedContent;
  dirtyRef.current = dirty;
  const dirtyFiles: Record<string, boolean> = {};
  for (const [bufPath, buf] of Object.entries(fileBuffers)) {
    if (buf.content !== buf.saved) dirtyFiles[bufPath] = true;
  }

  function setFileContent(nextOrUpdater: SetStateAction<string>) {
    const target = activeFileRef.current || activeFile;
    if (!target) return;
    setFileBuffers((prev) => {
      const existing = prev[target] ?? { content: "", saved: "" };
      const nextContent = typeof nextOrUpdater === "function" ? nextOrUpdater(existing.content) : nextOrUpdater;
      return { ...prev, [target]: { content: nextContent, saved: existing.saved } };
    });
  }

  function clearSessionStream(bucket: string) {
    setStreamingBySession((curr) => {
      if (!curr[bucket]) return curr;
      const { [bucket]: _dropped, ...rest } = curr;
      return rest;
    });
  }

  function clearRunStartedAt(bucket: string) {
    setRunStartedAtBySession((curr) => {
      if (curr[bucket] === undefined) return curr;
      const { [bucket]: _dropped, ...rest } = curr;
      return rest;
    });
  }

  const streamingText = activeSession ? (streamingBySession[activeSession.id] || "") : "";
  const selectedProvider = providers.find((provider) => provider.id === selectedProviderId);
  const definition = providerDefinitions.find((provider) => provider.id === selectedProvider?.provider) || providerDefinitions[0];
  // Stable empty identities: fresh `[]` literals here would change identity on
  // every render, re-firing every effect keyed on messages/liveEvents (which
  // re-pinned the chat transcript to the bottom every re-render).
  const currentMessages = (activeSession?.messages || EMPTY_MESSAGES) as ChatItem[];
  const running = Boolean(activeSession && runningSessionIds.has(activeSession.id));
  const runStartedAt = activeSession ? (runStartedAtBySession[activeSession.id] ?? null) : null;
  const liveEventsForSession = activeSession ? liveEvents[activeSession.id] || EMPTY_EVENTS : EMPTY_EVENTS;
  // Nexus telemetry storage (.nexus/.deepagents) is machinery,
  // not project content — the explorer never shows it, matching how IDEs
  // hide their own metadata folders.
  const TELEMETRY_DIRS = new Set([".nexus", ".deepagents"]);
  const visibleFiles = files.filter((entry) => {
    if (TELEMETRY_DIRS.has(entry.path.split("/")[0])) return false;
    const parts = entry.path.split("/");
    return parts.length === 1 || parts.slice(0, -1).every((_, index) => expandedFolders.has(parts.slice(0, index + 1).join("/")));
  });

  const api = window.nexus;

  // Reattach running-session state when the renderer reloads mid-run: main
  // keeps the agent run alive and holds its run slot until it finishes.
  useActiveRunHydration(api, {
    markRunning: (runs) => {
      setRunningSessionIds((current) => {
        const next = new Set(current);
        for (const run of runs) next.add(run.sessionId);
        return next;
      });
      setRunStartedAtBySession((curr) => {
        const next = { ...curr };
        for (const run of runs) {
          if (next[run.sessionId] === undefined) next[run.sessionId] = Number(run.startedAt) || Date.now();
        }
        return next;
      });
    },
    pruneRunning: (sessionIds) => {
      if (!sessionIds.length) return;
      const drop = new Set(sessionIds);
      setRunningSessionIds((current) => {
        let changed = false;
        const next = new Set(current);
        for (const id of drop) if (next.has(id)) { next.delete(id); changed = true; }
        return changed ? next : current;
      });
      setRunStartedAtBySession((curr) => {
        let changed = false;
        const next = { ...curr };
        for (const id of drop) if (next[id] !== undefined) { delete next[id]; changed = true; }
        return changed ? next : curr;
      });
    },
  });

  useEffect(() => {
    void Promise.all([
      (api as { listProjectsSummary?: () => Promise<ProjectRecord[]> }).listProjectsSummary?.() ?? api.listProjects(),
      api.listProviders(),
      api.listProviderDefinitions(),
      api.getRulesConfig(),
      api.getSkillsConfig(),
      api.listCustomCommands("home"),
      api.listSkills().catch(() => []),
    ]).then(async ([projectList, providerList, definitions, rulesConfig, skillsConfig, cmds, initialSkills]) => {
      setProjects(projectList);
      setProviders(providerList);
      if (definitions?.length) setProviderDefinitions(definitions);
      // Auto-discover efforts in background for any existing models without efforts
      for (const prov of providerList) {
        for (const m of prov.models || []) {
          if (!prov.modelEfforts || prov.modelEfforts[m] === undefined) {
            void api.detectProviderModelEfforts(prov.id, m).catch(() => {});
          }
        }
      }
      setRulesEnabled(rulesConfig?.enabled !== false);
      setSkillsEnabled(skillsConfig?.enabled !== false);
      if (cmds?.length) setCustomCommands(cmds as SlashCommand[]);
      if (Array.isArray(initialSkills)) setInstalledSkills(initialSkills as SkillInfo[]);
      if (projectList[0]) {
        await activateProject(projectList[0].id);
      } else {
        const appCfg = await api.getAppSettings?.().catch(() => null);
        const defProv = appCfg?.defaultProviderId
          ? providerList.find((p) => p.id === appCfg.defaultProviderId && p.enabled !== false)
          : undefined;
        if (defProv && appCfg?.defaultModel && (!defProv.models.length || defProv.models.includes(appCfg.defaultModel))) {
          setSelectedProviderId(defProv.id);
          setSelectedModel(appCfg.defaultModel);
          setSelectedEffort(appCfg.defaultEffort || "");
        } else if (providerList.length > 0) {
          const first = providerList.find((p) => p.enabled !== false) || providerList[0];
          setSelectedProviderId(first.id);
          setSelectedModel(first.models[0] || "");
          setSelectedEffort("");
        }
      }
    });

    // Shared streaming skeleton (agentEventPipeline.ts) — this controller
    // supplies Code-specific final-fold + reconcile behavior.
    const handleAgentEvent = createAgentEventSink({
      liveEventsRef,
      thinkingAccRef,
      activeSessionRef,
      setLiveEvents,
      rafBatch: true,
      appendStreamingToken: () => {},
      clearStreamingText: () => {},
      appendSessionToken: (bucket, delta) => setStreamingBySession((curr) => ({ ...curr, [bucket]: (curr[bucket] || "") + delta })),
      clearSessionStreamingText: clearSessionStream,
      onContextItem: (bucket, item) => setActiveSession((current) => current?.id === bucket
        ? { ...current, messages: [...current.messages, item] }
        : current),
      onCustomEvent: (event) => {
        if (event.type === "artifact" && event.artifact
          && event.artifact.filename === "implementation_plan.md"
          && event.artifact.status === "pending_approval") {
          setActiveArtifact(event.artifact);
        }
        return false; // artifact events still flow into the live log
      },
      onRunEnded: (bucket) => {
        setRunningSessionIds((current) => {
          const next = new Set(current);
          next.delete(bucket);
          return next;
        });
        clearRunStartedAt(bucket);
      },
      onFinal: (bucket, event, log) => {
        // Reflect the completed response and folded activity log into the active session immediately.
        setActiveSession((current) => {
          if (!current || current.id !== bucket) return current;
          const base = current.messages;
          const logItems = log.filter((entry) => entry.kind !== "usage" && entry.kind !== "context");
          const finalItem: ChatItem = event.type === "assistant"
            ? { role: "assistant", text: event.text, createdAt: event.timestamp || nowIso(), usage: event.usage }
            : { role: "event", kind: "error", text: event.text, createdAt: event.timestamp || nowIso() };
          return { ...current, messages: [...base, ...logItems, finalItem] };
        });
      },
      reconcile: (bucket) => {
        const projectId = activeProjectRef.current?.id || "";
        void api.listSessions(projectId).then((fresh) => {
          if (!fresh || activeProjectRef.current?.id !== projectId) return;
          setSessions(sortSessionsByUpdatedAt(fresh as unknown as SessionRecord[]));
          const freshCurrent = (fresh as unknown as SessionRecord[]).find((s) => s.id === bucket);
          if (freshCurrent) {
            setActiveSession((prev) => {
              if (!prev || prev.id !== bucket) return prev;
              // The main process persists the final assistant message only
              // after the run promise settles — this refetch can round-trip
              // BEFORE that persist lands, and blindly adopting the shorter
              // server copy would wipe the just-streamed answer (the Home
              // controller hit exactly this and guards the same way).
              const serverMessages = freshCurrent.messages || [];
              if (serverMessages.length < prev.messages.length) return prev;
              return { ...prev, messages: serverMessages, usage: freshCurrent.usage, checkpointId: freshCurrent.checkpointId, checkpointIds: freshCurrent.checkpointIds };
            });
          }
        }).catch(() => { /* sidebar keeps its current list */ });
      },
    });
    const unsubAgent = api.onAgentEvent((event) => {
      const sid = event.sessionId;
      if (sid) {
        const isCodeSession = activeSessionRef.current?.id === sid || sessionsRef.current.some((s) => s.id === sid);
        if (!isCodeSession) {
          if (event.type === "assistant" || event.type === "error") {
            setRunningSessionIds((current) => {
              if (!current.has(sid)) return current;
              const next = new Set(current);
              next.delete(sid);
              return next;
            });
            clearRunStartedAt(sid);
            clearSessionStream(sid);
            delete thinkingAccRef.current[sid];
            if (sid in liveEventsRef.current) {
              const { [sid]: _dropped, ...rest } = liveEventsRef.current;
              liveEventsRef.current = rest;
              setLiveEvents(rest);
            }
          }
          return;
        }
      }
      handleAgentEvent(event);
    });

    const unsubSkills = api.onSkillsChanged ? api.onSkillsChanged(() => { void refreshSkills(); }) : undefined;
    const onCustomSkillsUpdated = () => { void refreshSkills(); };
    window.addEventListener("skills:updated", onCustomSkillsUpdated);

    const offWorkspaceChanged = api.onWorkspaceChanged?.((payload) => {
      if (areaRef.current === "code" && activeProjectRef.current) {
        void refreshWorkspaceFiles(payload?.paths);
      } else {
        workspaceStaleRef.current = true;
      }
    });

    return () => {
      handleAgentEvent.dispose();
      if (typeof unsubAgent === "function") unsubAgent();
      unsubSkills?.();
      if (typeof offWorkspaceChanged === "function") offWorkspaceChanged();
      window.removeEventListener("skills:updated", onCustomSkillsUpdated);
    };
  }, []);

  function resetWorkspace() {
    setFiles([]);
    setExpandedFolders(new Set());
    setActiveFile("");
    setOpenFiles([]);
    setFileBuffers({});
    setWorkspacePreviewPath(null);
    setDiff([]);
    setGitBranch("No Git repository");
    setWorktreeStatus(null);
  }

  async function loadGit(projectIdAtStart?: string) {
    try {
      const [info, statusEntries, branchInfo] = await Promise.all([
        api.getGit(),
        api.getWorkspaceGitStatus().catch(() => []),
        api.listBranches?.().catch(() => null) ?? Promise.resolve(null),
      ]);
      if (projectIdAtStart !== undefined && activeProjectRef.current?.id !== projectIdAtStart) return;
      const nextBranch = branchInfo?.current || info.branch;
      setGitBranch((prev) => (prev === nextBranch ? prev : nextBranch));
      if (branchInfo?.branches) {
        const nextBranches = branchInfo.branches;
        setBranches((prev) =>
          prev.length === nextBranches.length && prev.every((b, i) => b === nextBranches[i]) ? prev : nextBranches
        );
      }
      const map: Record<string, string> = {};
      for (const entry of statusEntries || []) map[entry.path] = entry.code;
      setGitStatus((prev) => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(map);
        if (prevKeys.length === nextKeys.length && nextKeys.every((k) => prev[k] === map[k])) return prev;
        return map;
      });
    } catch {
      if (projectIdAtStart !== undefined && activeProjectRef.current?.id !== projectIdAtStart) return;
      setGitBranch((prev) => (prev === "No Git repository" ? prev : "No Git repository"));
      setBranches((prev) => (prev.length === 0 ? prev : []));
      setGitStatus((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    }
  }

  useEffect(() => {
    let cancelled = false;
    void api.listCustomCommands(area).then((cmds) => {
      if (!cancelled) setCustomCommands(cmds as SlashCommand[]);
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [area]);

  useEffect(() => {
    if (area !== "code" || !activeProject?.id) return;
    void api.watchWorkspace?.().catch(() => {});
    if (workspaceStaleRef.current) {
      workspaceStaleRef.current = false;
      void refreshWorkspaceFiles();
    }
    const handleFocus = () => {
      if (areaRef.current === "code" && activeProjectRef.current) {
        void refreshWorkspaceFiles();
      }
    };
    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
    };
  }, [area, activeProject?.id]);

  function applySessionModelOrFallback(
    sessionModel: SessionRecord["model"] | undefined,
    providerList: ProviderConfig[],
    appCfg?: { defaultProviderId?: string; defaultModel?: string; defaultEffort?: string } | null,
    preserveCurrent = false,
  ) {
    const targetProvider = sessionModel ? providerList.find((p) => p.id === sessionModel.providerId && p.enabled !== false) : undefined;
    const isValid = targetProvider && sessionModel ? targetProvider.models.includes(sessionModel.model) : false;
    if (isValid && sessionModel) {
      setSelectedProviderId(sessionModel.providerId);
      setSelectedModel(sessionModel.model);
      setSelectedEffort(sessionModel.effort || "");
      return;
    }
    if (preserveCurrent && selectedProviderId && selectedModel) {
      const currProvider = providerList.find((p) => p.id === selectedProviderId && p.enabled !== false);
      if (currProvider && currProvider.models.includes(selectedModel)) {
        return;
      }
    }
    const defaultProvider = appCfg?.defaultProviderId
      ? providerList.find((p) => p.id === appCfg.defaultProviderId && p.enabled !== false)
      : undefined;
    const defaultModelValid = defaultProvider && appCfg?.defaultModel
      ? (!defaultProvider.models.length || defaultProvider.models.includes(appCfg.defaultModel))
      : false;
    if (defaultProvider && defaultModelValid && appCfg?.defaultModel) {
      setSelectedProviderId(defaultProvider.id);
      setSelectedModel(appCfg.defaultModel);
      setSelectedEffort(appCfg.defaultEffort || "");
    } else if (providerList.length > 0) {
      const first = providerList.find((p) => p.enabled !== false) || providerList[0];
      setSelectedProviderId(first.id);
      setSelectedModel(first.models[0] || "");
      setSelectedEffort("");
    } else {
      setSelectedProviderId("");
      setSelectedModel("");
      setSelectedEffort("");
    }
  }

  async function activateProject(projectId: string, targetSessionId?: string) {
    resetWorkspace();
    const result = await api.activateProject(projectId);
    setActiveProject(result.project);
    let chosenSession = result.session;
    if (targetSessionId && targetSessionId !== result.session?.id) {
      try {
        const target = await api.activateSession(projectId, targetSessionId);
        if (target) chosenSession = target;
      } catch { /* fallback to default session */ }
    }
    setActiveSession(chosenSession);
    setSessions(sortSessionsByUpdatedAt(result.project.sessions));
    const currentProviders = await api.listProviders();
    setProviders(currentProviders);
    const appCfg = await api.getAppSettings?.().catch(() => null);
    applySessionModelOrFallback(chosenSession?.model, currentProviders, appCfg, false);
    void api.getProjectRules(projectId).then(setProjectRules).catch(() => setProjectRules(null));
    void api.listCustomCommands(area).then((c) => setCustomCommands(c as SlashCommand[])).catch(() => {});
    void refreshSkills();
    if (chosenSession?.id) {
      void api.getWorktreeStatus(chosenSession.id).then(setWorktreeStatus).catch(() => setWorktreeStatus(null));
    } else {
      setWorktreeStatus(null);
    }
    await loadWorkspace();
  }

  async function loadWorkspace(options?: { autoOpenFirst?: boolean; changedPaths?: string[] }) {
    const autoOpenFirst = options?.autoOpenFirst ?? true;
    const changedPaths = options?.changedPaths;
    const projectIdAtStart = activeProjectRef.current?.id;
    // activeFile/dirty are read through refs: this runs as a post-run refresh
    // from submit's closure, where the captured state is the value from RUN
    // START — a file opened or edits typed during a long run were invisible,
    // and `dirty === false` from the stale closure let the reload overwrite
    // the user's unsaved buffer. (Same ref pattern as activeSessionRef.)
    const currentActiveFile = activeFileRef.current;
    try {
      const paths = await api.listWorkspace();
      if (activeProjectRef.current?.id !== projectIdAtStart) return;
      const mapped = paths.map((p) => ({
        path: p.replace(/\\/g, "/").replace(/\/$/, ""),
        kind: p.endsWith("/") ? ("folder" as const) : ("file" as const),
      }));
      setFiles((prev) =>
        prev.length === mapped.length && prev.every((item, i) => item.path === mapped[i].path && item.kind === mapped[i].kind)
          ? prev
          : mapped
      );
      const validFileSet = new Set(mapped.filter((entry) => entry.kind === "file").map((entry) => entry.path));
      // Reloads happen after agent runs, undos, reverts and watcher events.
      // Keep the user's editor intact: retain open tabs and the active file,
      // re-reading its content from disk so external/agent edits surface —
      // unless the buffer has unsaved edits, which win. Only fall back to the
      // first file when autoOpenFirst is enabled and nothing valid is open.
      // Project switches reset explicitly via resetWorkspace() before calling this.
      setOpenFiles((current) => {
        const next = current.filter((file) => validFileSet.has(file));
        return next.length === current.length ? current : next;
      });
      setFileBuffers((prev) => {
        let changed = false;
        const next: Record<string, { content: string; saved: string }> = {};
        for (const [p, b] of Object.entries(prev)) {
          if (validFileSet.has(p)) {
            next[p] = b;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      if (currentActiveFile && validFileSet.has(currentActiveFile)) {
        const activeBuf = fileBuffersRef.current[currentActiveFile];
        const normChanged = changedPaths?.length
          ? new Set(changedPaths.map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "")))
          : null;
        const shouldReread = !normChanged || normChanged.has(currentActiveFile);
        if (shouldReread && (!activeBuf || activeBuf.content === activeBuf.saved)) {
          try {
            const result = await api.readFile(currentActiveFile);
            if (activeProjectRef.current?.id !== projectIdAtStart) return;
            setFileBuffers((prev) => {
              const existing = prev[currentActiveFile];
              if (existing && existing.content !== existing.saved) return prev;
              if (existing && existing.content === result.content && existing.saved === result.content) return prev;
              return { ...prev, [currentActiveFile]: { content: result.content, saved: result.content } };
            });
          } catch { /* keep the current buffer */ }
        }
      } else if (autoOpenFirst) {
        // Auto-picking a tab on reload must never land on a binary file —
        // those live in the previewer, not the editor.
        const first = mapped.find((item) => item.kind === "file" && !isKnownBinaryFile(item.path));
        if (first) await openFile(first.path);
      }
      await loadGit(projectIdAtStart);
      if (activeProjectRef.current?.id !== projectIdAtStart) return;
      // Keep the Undo button / diff counts truthful right after (re)load.
      try {
        const nextDiff = await api.getDiff();
        if (activeProjectRef.current?.id !== projectIdAtStart) return;
        setDiff((prev) => (JSON.stringify(prev) === JSON.stringify(nextDiff) ? prev : nextDiff));
      } catch {
        /* diff stays unchanged */
      }
    } catch {
      if (activeProjectRef.current?.id !== projectIdAtStart) return;
      setFiles((prev) => (prev.length === 0 ? prev : []));
      setGitBranch((prev) => (prev === "No Git repository" ? prev : "No Git repository"));
    }
  }
  loadWorkspaceRef.current = loadWorkspace;

  async function refreshWorkspaceFiles(changedPaths?: string[]) {
    if (refreshInFlightRef.current) {
      if (!changedPaths?.length) {
        refreshPendingPathsRef.current.all = true;
      } else {
        for (const p of changedPaths) refreshPendingPathsRef.current.paths.add(p);
      }
      return;
    }
    refreshInFlightRef.current = true;
    let nextPaths = changedPaths;
    try {
      while (true) {
        await loadWorkspaceRef.current({ autoOpenFirst: false, changedPaths: nextPaths });
        const pending = refreshPendingPathsRef.current;
        if (!pending.all && pending.paths.size === 0) break;
        nextPaths = pending.all ? undefined : [...pending.paths];
        pending.all = false;
        pending.paths.clear();
      }
    } finally {
      refreshInFlightRef.current = false;
    }
  }

  function collapseAllFolders() {
    setExpandedFolders(new Set());
  }

  function toggleFolder(folder: string) {
    setExpandedFolders((current) => {
      const next = new Set(current);
      if (next.has(folder)) next.delete(folder);
      else next.add(folder);
      return next;
    });
  }

  function deleteProjectById(projectId: string, onDeleted?: (id: string) => void) {
    const proj = projects.find((p) => p.id === projectId);
    setConfirmDialog({
      title: `Delete project "${proj?.name || "project"}"?`,
      message: "This will permanently delete the project and all its saved coding sessions.",
      confirmLabel: "Delete project",
      danger: true,
      onConfirm: async () => {
        setConfirmDialog(null);
        try {
          const remaining = await api.deleteProject(projectId);
          setProjects(remaining);
          if (projectId === activeProject?.id) {
            resetWorkspace();
            setActiveProject(null);
            setActiveSession(null);
            setSessions([]);
          }
          onDeleted?.(projectId);
        } catch (error) {
          console.error(error);
        }
      },
    });
  }

  function deleteProjectSession(projectId: string, sessionId: string, onDeleted?: (projectId: string, sessionId: string) => void) {
    const proj = projects.find((p) => p.id === projectId);
    const projSessList = (projectId === activeProject?.id ? sessions : (proj?.sessions || [])) as SessionRecord[];
    const sess = projSessList.find((s) => s.id === sessionId);
    setConfirmDialog({
      title: `Delete session "${sess?.title || "session"}"?`,
      message: "This will permanently delete this coding session and its memory.",
      confirmLabel: "Delete session",
      danger: true,
      onConfirm: async () => {
        setConfirmDialog(null);
        try {
          const updatedProject = await api.deleteSession(projectId, sessionId);
          setProjects((current) => current.map((p) => (p.id === updatedProject.id ? updatedProject : p)));
          const sorted = sortSessionsByUpdatedAt(updatedProject.sessions);
          if (projectId === activeProject?.id) {
            setSessions(sorted);
            if (activeSession?.id === sessionId) {
              const nextSession = sorted[0] || null;
              setActiveSession(nextSession);
              if (nextSession) {
                const m = nextSession.model;
                const p = m ? providers.find((x) => x.id === m.providerId) : undefined;
                if (p && m && p.models.includes(m.model)) {
                  setSelectedProviderId(m.providerId);
                  setSelectedModel(m.model);
                  setSelectedEffort(m.effort || "");
                } else if (providers.length > 0) {
                  setSelectedProviderId(providers[0].id);
                  setSelectedModel(providers[0].models[0] || "");
                  setSelectedEffort("");
                } else {
                  setSelectedProviderId("");
                  setSelectedModel("");
                  setSelectedEffort("");
                }
                void refreshWorktreeStatus(nextSession.id);
              } else {
                setWorktreeStatus(null);
              }
            }
          }
          onDeleted?.(projectId, sessionId);
        } catch (error) {
          console.error(error);
        }
      },
    });
  }

  function deleteActiveSession(sessionId: string) {
    if (!activeProject) return;
    deleteProjectSession(activeProject.id, sessionId);
  }

  async function renameSession(sessionId: string, title: string, targetProjectId?: string) {
    const pid = targetProjectId || activeProject?.id;
    if (!pid) return null;
    const next = title.trim().slice(0, 80);
    if (!next) return null;
    try {
      const updated = await api.updateSession(pid, sessionId, { title: next });
      if (pid === activeProject?.id) {
        setSessions((current) => sortSessionsByUpdatedAt(current.map((s) => (s.id === updated.id ? updated : s))));
        setActiveSession((current) => (current && current.id === updated.id ? updated : current));
      }
      return updated;
    } catch (error) {
      console.error(error);
      return null;
    }
  }

  async function openProjectFromDialog() {
    const result = await api.selectProject();
    if (!result) return;
    resetWorkspace();
    setProjects(await api.listProjects());
    setActiveProject(result.project);
    setActiveSession(result.session);
    setSessions(sortSessionsByUpdatedAt(result.project.sessions));
    const currentProviders = await api.listProviders();
    setProviders(currentProviders);
    const appCfg = await api.getAppSettings?.().catch(() => null);
    applySessionModelOrFallback(result.session.model, currentProviders, appCfg, false);
    void api.getProjectRules(result.project.id).then(setProjectRules).catch(() => setProjectRules(null));
    void api.listCustomCommands(area).then((c) => setCustomCommands(c as SlashCommand[])).catch(() => {});
    void refreshSkills();
    if (result.session?.id) {
      void api.getWorktreeStatus(result.session.id).then(setWorktreeStatus).catch(() => setWorktreeStatus(null));
    } else {
      setWorktreeStatus(null);
    }
    await loadWorkspace();
  }

  async function createSession(targetProjectId?: string) {
    const pid = targetProjectId || activeProject?.id;
    if (!pid) return null;
    const sess = await api.createSession(pid, "New coding task");
    if (pid !== activeProject?.id) {
      await activateProject(pid, sess.id);
      setView("chat");
      return sess;
    }
    setSessions((current) => sortSessionsByUpdatedAt([sess, ...current]));
    setActiveSession(sess);
    applySessionModelOrFallback(sess.model, providers, null, true);
    void refreshWorktreeStatus(sess.id);
    setView("chat");
    return sess;
  }

  async function truncateSession(fromIndex: number) {
    if (!activeProject || !activeSession || typeof api?.truncateSession !== "function") return null;
    try {
      const updated = await api.truncateSession(activeProject.id, activeSession.id, fromIndex);
      setActiveSession(updated);
      setSessions((current) => sortSessionsByUpdatedAt(current.map((s) => (s.id === updated.id ? updated : s))));
      return updated;
    } catch (err) {
      console.error("Failed to truncate session", err);
      return null;
    }
  }

  async function forkSession(fromIndex: number, newTitle?: string) {
    if (!activeProject || !activeSession || typeof api?.forkSession !== "function") return null;
    try {
      const forked = await api.forkSession(activeProject.id, activeSession.id, fromIndex, newTitle);
      setActiveSession(forked);
      setSessions((current) => sortSessionsByUpdatedAt([forked, ...current]));
      return forked;
    } catch (err) {
      console.error("Failed to fork session", err);
      return null;
    }
  }

  async function switchSessionBranch(forkIndex: number, targetIndex: number) {
    if (!activeProject || !activeSession || typeof api?.switchSessionBranch !== "function") return null;
    try {
      const updated = await api.switchSessionBranch(activeProject.id, activeSession.id, forkIndex, targetIndex);
      setActiveSession(updated);
      setSessions((current) => sortSessionsByUpdatedAt(current.map((s) => (s.id === updated.id ? updated : s))));
      return updated;
    } catch (err) {
      console.error("Failed to switch session branch", err);
      return null;
    }
  }

  async function recordMessageFeedback(messageIndex: number, feedback: "up" | "down" | null) {
    if (!activeProject || !activeSession || typeof api?.recordMessageFeedback !== "function") return null;
    try {
      const updated = await api.recordMessageFeedback({
        scope: "code",
        projectId: activeProject.id,
        sessionId: activeSession.id,
        messageIndex,
        feedback,
      });
      setActiveSession((curr) => (curr && curr.id === updated.id ? { ...curr, messages: updated.messages } : curr));
      return updated;
    } catch (err) {
      console.error("Failed to record feedback", err);
      return null;
    }
  }

  function enterHome() {
    setArea("home");
  }

  async function enterCode() {
    setArea("code");
    if (!activeProject && projects[0]) {
      await activateProject(projects[0].id);
    }
  }

  function enterNotebook() {
    setArea("notebook");
  }

  async function refreshWorktreeStatus(sessionId?: string) {
    const sid = sessionId || activeSessionRef.current?.id || activeSession?.id;
    if (!sid) {
      setWorktreeStatus(null);
      return;
    }
    try {
      const wt = await api.getWorktreeStatus(sid);
      setWorktreeStatus(wt);
    } catch {
      setWorktreeStatus(null);
    }
  }

  async function createWorktreeForActiveSession() {
    const sid = activeSessionRef.current?.id || activeSession?.id;
    if (!sid) return;
    try {
      await api.createWorktree(sid);
      await refreshWorktreeStatus(sid);
      await loadWorkspace();
      await refreshDiff();
    } catch (error) {
      console.error("Failed to create session worktree", error);
    }
  }

  async function activateSession(sessionId: string) {
    if (!activeProject) return;
    const sess = await api.activateSession(activeProject.id, sessionId);
    setActiveSession(sess);
    setWorkspacePreviewPath(null);
    void refreshWorktreeStatus(sessionId);
    void loadWorkspace({ autoOpenFirst: false });
    const targetProvider = sess.model ? providers.find((p) => p.id === sess.model?.providerId) : undefined;
    const isValid = targetProvider && sess.model ? targetProvider.models.includes(sess.model.model) : false;
    if (isValid && sess.model) {
      setSelectedProviderId(sess.model.providerId);
      setSelectedModel(sess.model.model);
      setSelectedEffort(sess.model.effort || "");
    } else if (providers.length > 0) {
      setSelectedProviderId(providers[0].id);
      setSelectedModel(providers[0].models[0] || "");
      setSelectedEffort("");
    } else {
      setSelectedProviderId("");
      setSelectedModel("");
      setSelectedEffort("");
    }
    setView("chat");
  }

  async function openFile(file: string) {
    if (file.endsWith("/")) return;
    // Binary containers never enter the editor buffer: previewing them as
    // text would show mojibake, and an accidental save would corrupt the
    // file. Route to the preview modal instead.
    if (isKnownBinaryFile(file)) {
      setWorkspacePreviewPath(file);
      return;
    }
    setActiveFile(file);
    setOpenFiles((current) => (current.includes(file) ? current : [...current, file]));
    const existingBuf = fileBuffersRef.current[file];
    if (existingBuf && existingBuf.content !== existingBuf.saved) {
      return;
    }
    try {
      const result = await api.readFile(file);
      setFileBuffers((prev) => ({ ...prev, [file]: { content: result.content, saved: result.content } }));
    } catch (error) {
      // Unknown-extension binary caught by the backend's NUL-byte guard —
      // still better in the previewer (clean download card) than in Monaco.
      if (error instanceof Error && /binary file/i.test(error.message)) {
        setWorkspacePreviewPath(file);
        return;
      }
      setFileBuffers((prev) => ({ ...prev, [file]: { content: `// Unable to read ${file}`, saved: "" } }));
    }
  }

  function closeFile(filePath: string) {
    setOpenFiles((current) => current.filter((f) => f !== filePath));
    setFileBuffers((prev) => {
      if (!(filePath in prev)) return prev;
      const { [filePath]: _dropped, ...rest } = prev;
      return rest;
    });
  }

  async function saveFile() {
    if (!activeFile) return;
    const buf = fileBuffersRef.current[activeFile];
    if (!buf || buf.content === buf.saved) return;
    await api.writeFile(activeFile, buf.content);
    setFileBuffers((prev) => ({ ...prev, [activeFile]: { content: buf.content, saved: buf.content } }));
    await refreshDiff();
  }

  async function openFileAtLine(file: string, line: number, column?: number) {
    await openFile(file);
    setRevealLocation({ path: file, line, column, nonce: Date.now() });
  }

  async function refreshDiff() {
    try {
      setDiff(await api.getDiff());
    } catch {
      setDiff([]);
    }
  }

  async function submit(overrideRequest?: string) {
    const rawRequest = (overrideRequest || draft).trim();
    const hasFiles = attachedImages.length > 0 || attachments.length > 0;
    if ((!rawRequest && !hasFiles) || running) return;
    // Same-tick double-submit guard (shared composer hook): `running` state
    // is set asynchronously, so a double Enter inside one event tick passes
    // the state check twice — the backend rejects the twin run, but the
    // optimistic user message below would already duplicate in the transcript
    // (Home and Notebook got this first; Code had the same hole).
    const submitKey = activeSession?.id || "__new__";
    if (submitInflight.has(submitKey)) return;
    submitInflight.start(submitKey);
    // Attachment-only sends get a readable transcript line; the agent still
    // receives the extracted file contents via attachmentDocs.
    const request = rawRequest || `Please review the attached file${attachments.length === 1 ? "" : "s"}: ${attachments.map((a) => a.name).join(", ")}`;
    const session = activeSession;
    if (!activeProject || !session) {
      submitInflight.end(submitKey);
      setView("files");
      return;
    }
    if (!providers.length) {
      submitInflight.end(submitKey);
      setShowProviders(true);
      return;
    }
    const imagesToSend = attachedImages.length ? [...attachedImages] : undefined;
    const attachmentsToSend = attachments.length ? [...attachments] : undefined;
    setAttachedImages([]);
    setAttachments([]);
    setRunningSessionIds((current) => new Set(current).add(session.id));
    setRunStartedAtBySession((curr) => ({ ...curr, [session.id]: Date.now() }));
    setDraft("");
    clearSessionStream(session.id);
    const { [session.id]: _dropped, ...rest } = liveEventsRef.current;
    liveEventsRef.current = rest;
    setLiveEvents(rest);
    const userMsgTime = nowIso();
    setActiveSession((current) =>
      current
        ? {
            ...current,
            updatedAt: userMsgTime,
            messages: [...current.messages, { role: "user", text: request, images: imagesToSend, attachments: attachmentsToSend, createdAt: userMsgTime }],
          }
        : current
    );
    setSessions((current) => {
      const idx = current.findIndex((s) => s.id === session.id);
      if (idx === -1) return current;
      const updatedSess: SessionRecord = {
        ...current[idx],
        updatedAt: userMsgTime,
      };
      const without = current.filter((s) => s.id !== session.id);
      return [updatedSess, ...without];
    });
    const runProjectId = activeProject.id;
    try {
      await api.runAgent({
        request,
        images: imagesToSend,
        attachments: attachmentsToSend,
        providerId: selectedProviderId || undefined,
        model: selectedModel || undefined,
        effort: selectedEffort || undefined,
        sessionId: session.id,
        projectId: runProjectId,
        mode: mode.toLowerCase(),
        useWorktree: isolateWorktree,
      });
      // The final assistant message and transcript are persisted by the main
      // process; refresh from the store so usage/checkpoint state is exact.
      try {
        if (activeProjectRef.current?.id === runProjectId) {
          const freshSessions = await api.listSessions(runProjectId);
          if (activeProjectRef.current?.id === runProjectId) {
            setSessions(sortSessionsByUpdatedAt(freshSessions as unknown as SessionRecord[]));
            const freshCurrent = (freshSessions as unknown as SessionRecord[]).find((s) => s.id === session.id);
            if (freshCurrent) {
              setActiveSession((prev) => (prev && prev.id === session.id ? { ...prev, messages: freshCurrent.messages, usage: freshCurrent.usage, checkpointId: freshCurrent.checkpointId, checkpointIds: freshCurrent.checkpointIds } : prev));
            }
            const wt = await api.getWorktreeStatus(session.id);
            if (activeProjectRef.current?.id === runProjectId) {
              setWorktreeStatus(wt);
            }
          }
          await refreshDiff();
          await loadWorkspace();
        }
      } catch {
        /* sidebar keeps its current list */
      }
    } catch (error) {
      setRunningSessionIds((current) => {
        const next = new Set(current);
        next.delete(session.id);
        return next;
      });
      clearSessionStream(session.id);
      const log = liveEventsRef.current[session.id] || [];
      const { [session.id]: _dropped, ...rest } = liveEventsRef.current;
      liveEventsRef.current = rest;
      setLiveEvents(rest);
      setActiveSession((current) =>
        current && current.id === session.id
          ? {
              ...current,
              messages: [
                ...current.messages,
                ...log,
                { role: "event", kind: "error", text: error instanceof Error ? error.message : "Agent failed", createdAt: nowIso() },
              ],
            }
          : current
      );
      // Reconcile with server truth after a failure: the backend persisted the
      // user request (before any fallible setup) plus the error entry. Adopt
      // the server copy only when it is not shorter — never clobber richer
      // local state (same never-clobber rule as Home mode's finally block).
      // This keeps the transcript intact across a model switch, which replaces
      // the view with the server session via updateSession.
      try {
        if (activeProjectRef.current?.id === runProjectId) {
          const fresh = await api.listSessions(runProjectId);
          if (activeProjectRef.current?.id === runProjectId) {
            const freshCurrent = (fresh as unknown as SessionRecord[]).find((s) => s.id === session.id);
            if (freshCurrent) {
              setActiveSession((current) => {
                if (!current || current.id !== session.id) return current;
                const serverMessages = freshCurrent.messages || [];
                if (serverMessages.length < current.messages.length) return current;
                return { ...current, messages: serverMessages, usage: freshCurrent.usage, checkpointId: freshCurrent.checkpointId, checkpointIds: freshCurrent.checkpointIds };
              });
            }
          }
        }
      } catch { /* keep local reconciliation */ }
    } finally {
      setRunningSessionIds((current) => {
        const next = new Set(current);
        next.delete(session.id);
        return next;
      });
      clearRunStartedAt(session.id);
      clearSessionStream(session.id);
      submitInflight.end(submitKey);
    }
  }

  async function stopAgent() {
    const sid = activeSession?.id;
    if (sid) {
      setRunningSessionIds((current) => {
        const next = new Set(current);
        next.delete(sid);
        return next;
      });
      clearRunStartedAt(sid);
      clearSessionStream(sid);
    }
    try {
      // Scoped: only this session's run is cancelled, others keep working.
      await api.cancelAgent(sid);
    } catch {
      /* already stopped */
    }
  }

  async function refreshActiveSession() {
    if (!activeProject || !activeSession) return;
    try {
      const freshSessions = await api.listSessions(activeProject.id);
      setSessions(sortSessionsByUpdatedAt(freshSessions as unknown as SessionRecord[]));
      const freshCurrent = (freshSessions as unknown as SessionRecord[]).find((s) => s.id === activeSession.id);
      if (freshCurrent) setActiveSession(freshCurrent);
    } catch { /* keep current session on failure */ }
  }

  function undoStack(): string[] {
    if (activeSession?.checkpointIds?.length) return activeSession.checkpointIds;
    if (activeSession?.checkpointId) return [activeSession.checkpointId];
    return [];
  }

  async function undoRun(checkpointId: string) {
    if (!checkpointId || !activeSession || !activeProject || undoing) return;
    setUndoing(true);
    try {
      // Main pops the id from the stack; refresh from the store so the
      // remaining levels stay exact (multi-level Undo).
      await api.restoreCheckpoint(checkpointId);
      await refreshActiveSession();
      await refreshDiff();
      await loadWorkspace();
    } catch (error) {
      // Unknown/expired checkpoints surface to the user instead of vanishing.
      const message = error instanceof Error ? error.message : "Undo failed.";
      setConfirmDialog({
        title: "Could not undo run",
        message,
        confirmLabel: "Dismiss",
        danger: false,
        onConfirm: () => setConfirmDialog(null),
      });
      await refreshActiveSession();
    } finally {
      setUndoing(false);
    }
  }

  // One-click Undo for the Code area: pops the latest pre-run snapshot
  // (files + Nexus-only session-branch commits), otherwise falls back to
  // discarding the current git diff (manual saves with no checkpoint).
  async function undoLatest() {
    if (undoing || running) return;
    const stack = undoStack();
    if (stack.length && activeSession && activeProject) {
      await undoRun(stack[stack.length - 1]);
      return;
    }
    // No checkpoint (manual edits, or history already kept/cleared):
    // refresh first so we don't offer a stale destructive action.
    let currentDiff = diff;
    try {
      currentDiff = await api.getDiff();
      setDiff(currentDiff);
    } catch {
      /* keep the last known diff */
    }
    if (!currentDiff.length) return;
    revertAllChanges();
  }

  const undoLevels = undoStack().length;
  const canUndo = undoLevels > 0 || diff.length > 0;

  async function keepChanges() {
    if (activeProject && activeSession) {
      try {
        await api.clearCheckpoints();
      } catch {
        /* backend clear is best-effort; still refresh below */
      }
      await refreshActiveSession();
    }
  }

  async function revertSingleFile(filePath: string) {
    try {
      await api.revertFile(filePath);
      await refreshDiff();
      await loadWorkspace();
    } catch (error) {
      console.error(error);
    }
  }

  async function revertSingleHunk(filePath: string, hunkHeader: string) {
    try {
      await (api as unknown as { revertHunk: (f: string, h: string) => Promise<boolean> }).revertHunk(filePath, hunkHeader);
      await refreshDiff();
      await loadWorkspace();
    } catch (error) {
      console.error(error);
    }
  }

  async function steerSession(overrideMessage?: string) {
    const sid = activeSession?.id;
    const msg = (overrideMessage ?? draft).trim();
    if (!sid || !msg) return;
    setDraft("");
    setActiveSession((curr) =>
      curr && curr.id === sid
        ? { ...curr, messages: [...curr.messages, { role: "user", text: msg, createdAt: nowIso() }] }
        : curr
    );
    await api.steerAgent?.({
      sessionId: sid,
      projectId: activeProject?.id,
      scope: "code",
      message: msg,
    }).catch(() => {});
  }

  async function stageFile(filePath: string) {
    await api.stageFile?.(filePath);
    await Promise.all([refreshDiff(), loadGit()]);
  }

  async function unstageFile(filePath: string) {
    await api.unstageFile?.(filePath);
    await Promise.all([refreshDiff(), loadGit()]);
  }

  async function stageAll() {
    await api.stageAll?.();
    await Promise.all([refreshDiff(), loadGit()]);
  }

  async function unstageAll() {
    await api.unstageAll?.();
    await Promise.all([refreshDiff(), loadGit()]);
  }

  async function stageHunk(filePath: string, hunkHeader: string) {
    await api.stageHunk?.(filePath, hunkHeader);
    await Promise.all([refreshDiff(), loadGit()]);
  }

  async function commitChanges(message: string) {
    const res = await api.commitChanges?.({ message });
    await Promise.all([refreshDiff(), loadGit(), loadWorkspace()]);
    return res;
  }

  async function checkoutBranch(branch: string, createNew = false) {
    await api.checkoutBranch?.({ branch, createNew });
    await Promise.all([refreshDiff(), loadGit(), loadWorkspace()]);
  }

  function revertAllChanges() {
    setConfirmDialog({
      title: "Discard all changes?",
      message: "Discard all uncommitted changes in the project workspace? This action cannot be undone.",
      confirmLabel: "Discard changes",
      danger: true,
      onConfirm: async () => {
        setConfirmDialog(null);
        try {
          await api.revertAll();
          await refreshDiff();
          await loadWorkspace();
        } catch (error) {
          console.error(error);
        }
      },
    });
  }

  async function switchModel(providerId: string, model: string, effort?: string) {
    if (!providerId || !model) {
      setSelectedProviderId("");
      setSelectedModel("");
      setSelectedEffort("");
      if (activeProject && activeSession) {
        const targetProjectId = activeProject.id;
        const targetSessionId = activeSession.id;
        const updated = await api.updateSession(targetProjectId, targetSessionId, { model: undefined });
        setActiveSession((curr) => (curr && curr.id === targetSessionId ? updated : curr));
        if (activeProjectRef.current?.id === targetProjectId) {
          setSessions((current) => sortSessionsByUpdatedAt(current.map((s) => (s.id === updated.id ? updated : s))));
        }
      }
      return;
    }
    const prov = providers.find((p) => p.id === providerId);
    const def = providerDefinitions.find((d) => d.id === (prov?.provider || providerId));
    const supported = resolveModelEfforts(providerId, model, prov, def);
    const nextEffort = supported.length === 0
      ? ""
      : effort !== undefined
        ? (supported.includes(effort) ? effort : "")
        : (selectedEffort && supported.includes(selectedEffort) ? selectedEffort : "");

    setSelectedProviderId(providerId);
    setSelectedModel(model);
    setSelectedEffort(nextEffort);
    void api.saveAppSettings?.({
      defaultProviderId: providerId,
      defaultModel: model,
      defaultEffort: nextEffort || "",
    }).catch(() => {});
    if (activeProject && activeSession) {
      const targetProjectId = activeProject.id;
      const targetSessionId = activeSession.id;
      const modelPayload = { providerId, model, effort: nextEffort || undefined };
      const updated = await api.updateSession(targetProjectId, targetSessionId, { model: modelPayload });
      setActiveSession((curr) => (curr && curr.id === targetSessionId ? updated : curr));
      if (activeProjectRef.current?.id === targetProjectId) {
        setSessions((current) => sortSessionsByUpdatedAt(current.map((s) => (s.id === updated.id ? updated : s))));
      }
    }

    if (prov && (!prov.modelEfforts || prov.modelEfforts[model] === undefined)) {
      void api.detectProviderModelEfforts(providerId, model).then(async (detected) => {
        if (detected && detected.length > 0) {
          const fresh = await api.listProviders();
          setProviders(fresh);
        }
      }).catch(() => {});
    }
  }

  async function switchEffort(effort: string) {
    setSelectedEffort(effort);
    if (selectedProviderId && selectedModel) {
      void api.saveAppSettings?.({
        defaultProviderId: selectedProviderId,
        defaultModel: selectedModel,
        defaultEffort: effort || "",
      }).catch(() => {});
    }
    if (activeProject && activeSession && selectedProviderId && selectedModel) {
      const targetProjectId = activeProject.id;
      const targetSessionId = activeSession.id;
      const modelPayload = { providerId: selectedProviderId, model: selectedModel, effort: effort || undefined };
      const updated = await api.updateSession(targetProjectId, targetSessionId, { model: modelPayload });
      setActiveSession((curr) => (curr && curr.id === targetSessionId ? updated : curr));
      if (activeProjectRef.current?.id === targetProjectId) {
        setSessions((current) => sortSessionsByUpdatedAt(current.map((s) => (s.id === updated.id ? updated : s))));
      }
    }
  }

  function handleProvidersChange(nextProviders: ProviderConfig[]) {
    setProviders(nextProviders);
    const activeProv = nextProviders.find((p) => p.id === selectedProviderId);
    const modelValid = activeProv && activeProv.enabled !== false ? activeProv.models.includes(selectedModel) : false;
    if (!activeProv || !modelValid) {
      // Disabled connections stay configured but are not selectable.
      const usable = nextProviders.filter((p) => p.enabled !== false);
      const fallbackId = usable[0]?.id || "";
      const fallbackModel = usable[0]?.models[0] || "";
      const prov = usable[0];
      const def = providerDefinitions.find((d) => d.id === (prov?.provider || fallbackId));
      const supported = resolveModelEfforts(fallbackId, fallbackModel, prov, def);
      const fallbackEffort = selectedEffort && supported.includes(selectedEffort) ? selectedEffort : "";
      setSelectedProviderId(fallbackId);
      setSelectedModel(fallbackModel);
      setSelectedEffort(fallbackEffort);
      if (fallbackId && fallbackModel) {
        void api.saveAppSettings?.({
          defaultProviderId: fallbackId,
          defaultModel: fallbackModel,
          defaultEffort: fallbackEffort || "",
        }).catch(() => {});
      }
      if (activeProject && activeSession) {
        const targetProjectId = activeProject.id;
        const targetSessionId = activeSession.id;
        const modelPayload = fallbackId && fallbackModel ? { providerId: fallbackId, model: fallbackModel, effort: fallbackEffort || undefined } : undefined;
        void api.updateSession(targetProjectId, targetSessionId, { model: modelPayload }).then((updated) => {
          setActiveSession((curr) => (curr && curr.id === targetSessionId ? updated : curr));
          if (activeProjectRef.current?.id === targetProjectId) {
            setSessions((current) => sortSessionsByUpdatedAt(current.map((s) => (s.id === updated.id ? updated : s))));
          }
        }).catch(() => {});
      }
    }
  }

  async function removeProjectFact(fact: string) {
    if (!activeProject) return;
    try {
      const project = await api.removeProjectFact(activeProject.id, fact);
      setActiveProject(project);
    } catch (error) {
      console.error("Failed to remove project fact", error);
    }
  }

  async function clearSessionMemory() {
    if (!activeProject || !activeSession) return;
    try {
      const session = await api.updateSessionMemory(activeProject.id, activeSession.id, "");
      setActiveSession(session);
    } catch (error) {
      console.error("Failed to clear session memory", error);
    }
  }

  /** Reload projects + the active project's sessions without disturbing the
   *  active session (used after background/scheduled runs create sessions). */
  async function refreshSessions() {
    try {
      const projectList =
        (await (api as { listProjectsSummary?: () => Promise<ProjectRecord[]> }).listProjectsSummary?.()) ??
        (await api.listProjects());
      setProjects(projectList);
      const current = activeProjectRef.current;
      if (!current) return;
      const fresh = await api.listSessions(current.id);
      if (Array.isArray(fresh)) setSessions(sortSessionsByUpdatedAt(fresh as unknown as SessionRecord[]));
      const updatedActive = projectList.find((project) => project.id === current.id);
      if (updatedActive) setActiveProject(updatedActive);
    } catch (error) {
      console.error("Failed to refresh sessions", error);
    }
  }

  return {
    projects,
    activeProject,
    sessions,
    activeSession,
    providers,
    providerDefinitions,
    selectedProviderId,
    selectedModel,
    selectedEffort,
    setSelectedEffort,
    files,
    expandedFolders,
    gitBranch,
    activeFile,
    openFiles,
    fileContent,
    setFileContent,
    workspacePreviewPath,
    setWorkspacePreviewPath,
    dirty,
    dirtyFiles,
    diff,
    gitStatus,
    draft,
    setDraft,
    streamingText,
    liveEvents: liveEventsForSession,
    view,
    setView,
    mode,
    setMode,
    running,
    runStartedAt,
    runStartedAtBySession,
    showSessions,
    setShowSessions,
    showContext,
    setShowContext,
    showProviders,
    setShowProviders,
    showMcp,
    setShowMcp,
    showSkills,
    setShowSkills,
    skillsEnabled,
    setSkillsEnabled,
    installedSkills,
    refreshSkills,
    refreshSessions,
    rulesEnabled,
    setRulesEnabled,
    confirmDialog,
    setConfirmDialog,
    activeArtifact,
    setActiveArtifact,
    worktreeStatus,
    attachedImages,
    setAttachedImages,
    attachments,
    setAttachments,
    projectRules,
    showRulesModal,
    setShowRulesModal,
    customCommands,
    showDaemonsModal,
    setShowDaemonsModal,
    inspectDiffFile,
    setInspectDiffFile,
    isolateWorktree,
    setIsolateWorktree,
    branches,
    revealLocation,
    runningSessionIds,
    liveEventsBySession: liveEvents,
    selectedProvider,
    definition,
    currentMessages,
    visibleFiles,
    area,
    enterHome,
    enterCode,
    enterNotebook,
    setArea,
    // Actions
    activateProject,
    deleteProjectById,
    deleteProjectSession,
    openProjectFromDialog,
    createSession,
    activateSession,
    refreshActiveSession,
    deleteActiveSession,
    renameSession,
    truncateSession,
    forkSession,
    switchSessionBranch,
    recordMessageFeedback,
    openFile,
    openFileAtLine,
    closeFile,
    saveFile,
    refreshWorktreeStatus,
    createWorktreeForActiveSession,
    toggleFolder,
    collapseAllFolders,
    loadWorkspace,
    refreshWorkspaceFiles,
    refreshDiff,
    revertSingleFile,
    revertSingleHunk,
    revertAllChanges,
    stageFile,
    unstageFile,
    stageAll,
    unstageAll,
    stageHunk,
    commitChanges,
    checkoutBranch,
    steerSession,
    undoRun,
    undoLatest,
    undoStack,
    undoLevels,
    canUndo,
    undoing,
    keepChanges,
    switchModel,
    switchEffort,
    handleProvidersChange,
    removeProjectFact,
    clearSessionMemory,
    submit,
    stopAgent,
    setActiveFile,
    setOpenFiles,
  };
}
