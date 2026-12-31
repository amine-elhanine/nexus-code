import React, { lazy, Suspense, useRef, useState, useEffect, useMemo, useCallback, KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Sparkles, Paperclip, ArrowUp, Square, Search, BarChart3, FileText,
  X, Presentation, Table2, Globe, Code2, PanelRight, Plus, Terminal, Brain, Bot,
  Maximize2, Minimize2, Mic, AudioLines, Image as ImageIcon, Check, FolderOpen, Gauge, Loader2
} from "lucide-react";
import { suggestsCodeMode } from "../utils/modeSuggestion.js";
import { collectSessionArtifacts } from "../utils/session-artifacts.js";
import { ChatItemView, StreamingAssistantMessage, ActivityGroupView } from "../components/chat/ChatMessageItem.js";
import { TaskTimerBadge } from "../components/chat/TaskTimerBadge.js";
import { toTimestampMs } from "../utils/format.js";
import { SlashCommandPopup, filterSlashCommands, type SlashCommand } from "../components/chat/SlashCommandPopup.js";
import { ATTACHMENT_ACCEPT, isImageAttachment, formatAttachmentSize } from "../utils/attachments.js";
import { insertAtCursor } from "../utils/textarea.js";
import { useAutosizeTextarea } from "../state/useComposer.js";
import { ChatShell } from "../components/chat/ChatShell.js";
import type { ChatItem, ProviderConfig, ProviderDefinition, ChatAttachment, SkillInfo, AgentUsage, AgentContextUsageSnapshot, ArtifactItem, SessionRecord, HomeToolMode, SupervisorConfig } from "../types.js";
import type { HomeMemoryStructureView } from "../state/useHomeController.js";
import { SlidingPlanDrawer, extractLatestPlan } from "../components/chat/SlidingPlanDrawer.js";
import { HomeArtifactsPanel } from "../components/home/HomeArtifactsPanel.js";
import { ContextPanel } from "../components/context/ContextPanel.js";
const HomeCanvasDrawer = lazy(() => import("../components/home/HomeCanvasDrawer.js").then((module) => ({ default: module.HomeCanvasDrawer })));
import { SidebarBrowser } from "../components/browser/SidebarBrowser.js";
import { CodeInspectorSidebar } from "../components/code/CodeInspectorSidebar.js";
import { MemoryView } from "./MemoryView.js";
import { AppPluginPanel } from "../components/apps/AppPluginPanel.js";
import { AppPluginIcon } from "../components/apps/AppPluginIcon.js";
import { getAppPluginMeta } from "../utils/appPlugins.js";
import { buildInspectorGoals, buildInspectorTasks } from "../utils/inspector.js";
import { ModelSelect } from "./AgentView.js";
import { VoiceModeOverlay } from "../components/voice/VoiceModeOverlay.js";
import { encodeAudioBlobForStt, pickAudioMimeType } from "../utils/audio-capture.js";

const XTermView = lazy(() => import("../components/terminal/XTermView.js").then((module) => ({ default: module.XTermView })));

type RenderBlock =
  | { kind: "message"; message: ChatItem; index: number; artifacts?: ArtifactItem[]; turnDurationMs?: number | null }
  | { kind: "events"; events: ChatItem[]; startIndex: number; startedAt?: string; finishedAt?: string };

export type HomeFile = { path: string; name: string; size: number; modified: string };

export interface HomeViewProps {
  messages: ChatItem[];
  draft: string;
  setDraft: (value: string) => void;
  submit: (override?: string, toolMode?: HomeToolMode) => void;
  running: boolean;
  runStartedAt?: number | null;
  onStop: () => void;
  streamingText: string;
  liveEvents: ChatItem[];
  selectedProviderId: string;
  selectedModel: string;
  selectedEffort?: string;
  providers: ProviderConfig[];
  definitions: ProviderDefinition[];
  switchModel: (providerId: string, model: string, effort?: string) => void;
  switchEffort?: (effort: string) => void;
  onOpenProviders: () => void;
  sessionUsage?: AgentUsage | null;
  contextUsage?: AgentContextUsageSnapshot | null;
  activeSessionId?: string;
  sessionTitle?: string;
  panelMenu?: ReactNode;
  topbarLeading?: ReactNode;
  onDownloadFile?: (path: string) => void;
  attachedImages: string[];
  setAttachedImages: (updater: (current: string[]) => string[]) => void;
  attachments: ChatAttachment[];
  setAttachments: (updater: (current: ChatAttachment[]) => ChatAttachment[]) => void;
  hasProvider: boolean;
  onOpenImage?: (src: string) => void;
  onOpenAttachment?: (attachment: ChatAttachment) => void;
  customCommands?: SlashCommand[];
  skills?: SkillInfo[];
  onRefreshSkills?: () => void;
  homeFiles?: HomeFile[];
  homeSessionFiles?: HomeFile[];
  onRefreshSessionFiles?: () => void;
  onTruncateSession?: (fromIndex: number) => Promise<any>;
  onForkSession?: (fromIndex: number) => Promise<any>;
  onSwitchBranch?: (forkIndex: number, targetIndex: number) => Promise<any>;
  onRecordFeedback?: (messageIndex: number, feedback: "up" | "down" | null) => Promise<any>;
  /** Phase 5 mode routing: hands the current draft to Code mode (App switches
   *  the area and seeds the Code composer). */
  onHandoffToCode?: (draft: string) => void;
  daemons?: Array<{ id: string; name?: string; command: string; status: string }>;
  onOpenAllDaemons?: () => void;
  homeMemory?: string;
  homeStructure?: HomeMemoryStructureView | null;
  activeSession?: SessionRecord | null;
  onRemoveHomeFact?: (category: string, fact: string) => void;
  onClearSessionMemory?: () => void;
  onRefreshActiveSession?: () => void | Promise<void>;
  supervisorConfig?: SupervisorConfig;
  onUpdateSupervisorConfig?: (patch: Partial<SupervisorConfig>) => void;
  onOpenSupervisorSettings?: () => void;
  /** App plugin sidebar workspaces routed to Home mode. */
  appPanels?: string[];
  appPanelRequest?: { appId: string; token: number } | null;
  appPanelSessionId?: string;
  onCloseAppPanel?: (appId: string) => void;
}

const HOME_TOOL_MODES: Array<{ id: Exclude<HomeToolMode, "auto">; label: string; icon: ReactNode; placeholder: string }> = [
  { id: "search", label: "Search web", icon: <Globe size={13} />, placeholder: "Search the web for current facts, news, or sources..." },
  { id: "research", label: "Deep research", icon: <Sparkles size={13} />, placeholder: "Ask a complex topic for deep multi-source web research..." },
  { id: "canvas", label: "Canvas", icon: <FileText size={13} />, placeholder: "Describe a document, report, or guide to co-edit in Canvas..." },
  { id: "image", label: "Create image", icon: <ImageIcon size={13} />, placeholder: "Describe an illustration, diagram, or visual to create..." },
  { id: "data", label: "Analyze data", icon: <BarChart3 size={13} />, placeholder: "Ask to analyze CSV/XLSX data, compute stats, or build charts..." },
];

const STARTER_PROMPTS = [
  {
    icon: <FileText size={16} />,
    title: "Write a comprehensive report",
    desc: "Generate a formatted document with clear sections & data tables",
    prompt: "Write a comprehensive research report on ",
  },
  {
    icon: <Presentation size={16} />,
    title: "Build a slide presentation",
    desc: "Create an outline and slides for a deck (.pptx)",
    prompt: "Create a detailed presentation outline with slide notes on ",
  },
  {
    icon: <Table2 size={16} />,
    title: "Create data tables & analysis",
    desc: "Structured data tables, metrics, and comparisons",
    prompt: "Create a structured comparison spreadsheet (.xlsx) analyzing ",
  },
  {
    icon: <Search size={16} />,
    title: "Deep multi-source web research",
    desc: "Gather facts, live sources, benchmarks, and citations",
    prompt: "Conduct in-depth web research with sources and citations on ",
  },
];

export function HomeView({
  messages,
  draft,
  setDraft,
  submit,
  running,
  runStartedAt,
  onStop,
  streamingText,
  liveEvents,
  selectedProviderId,
  selectedModel,
  selectedEffort,
  providers,
  definitions,
  switchModel,
  switchEffort,
  onOpenProviders,
  sessionUsage,
  contextUsage,
  activeSessionId,
  sessionTitle,
  panelMenu,
  topbarLeading,
  onDownloadFile,
  attachedImages,
  setAttachedImages,
  attachments,
  setAttachments,
  hasProvider,
  onOpenImage,
  onOpenAttachment,
  customCommands = [],
  skills = [],
  onRefreshSkills,
  homeFiles = [],
  homeSessionFiles = [],
  onRefreshSessionFiles,
  onTruncateSession,
  onForkSession,
  onSwitchBranch,
  onRecordFeedback,
  onHandoffToCode,
  daemons = [],
  onOpenAllDaemons,
  homeMemory = "",
  homeStructure,
  activeSession = null,
  onRemoveHomeFact,
  onClearSessionMemory,
  onRefreshActiveSession,
  supervisorConfig,
  onUpdateSupervisorConfig,
  onOpenSupervisorSettings,
  appPanels = [],
  appPanelRequest = null,
  appPanelSessionId,
  onCloseAppPanel,
}: HomeViewProps) {
  const api = window.nexus;
  const messagesViewportRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const plusBtnRef = useRef<HTMLButtonElement>(null);

  const [toolMode, setToolMode] = useState<HomeToolMode>("auto");
  const [showPlusMenu, setShowPlusMenu] = useState(false);
  const [plusMenuPos, setPlusMenuPos] = useState<{ bottom: number; left: number }>({ bottom: 96, left: 24 });
  const [selectedCanvasFile, setSelectedCanvasFile] = useState<string | null>(null);
  const [rightSidebarOpen, setRightSidebarOpen] = useState(false);
  const [rightSidebarTab, setRightSidebarTab] = useState<string>("inspector");
  const [inspectorTabOpen, setInspectorTabOpen] = useState(true);
  const [artifactsTabOpen, setArtifactsTabOpen] = useState(true);
  const [terminalTabOpen, setTerminalTabOpen] = useState(false);
  const [memoryTabOpen, setMemoryTabOpen] = useState(false);
  const [contextTabOpen, setContextTabOpen] = useState(true);
  const appPanelRequestToken = appPanelRequest?.token ?? null;
  const appPanelRequestAppId = appPanelRequest?.appId ?? null;
  const sessionArtifacts = useMemo(
    () => collectSessionArtifacts({ sessionFiles: homeSessionFiles, messages, liveEvents }),
    [homeSessionFiles, messages, liveEvents]
  );
  const [browserTabs, setBrowserTabs] = useState<Array<{ id: string; url: string; title: string }>>([]);
  const [agentBrowserTab, setAgentBrowserTab] = useState<{ active: boolean; url: string; title: string }>({
    active: false,
    url: "",
    title: "",
  });
  const [showAddTabMenu, setShowAddTabMenu] = useState(false);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const addBtnRef = useRef<HTMLButtonElement | null>(null);
  const addTabWrapperRef = useRef<HTMLDivElement | null>(null);
  const [menuPositionStyle, setMenuPositionStyle] = useState<React.CSSProperties>({});
  const [isSidebarExpanded, setIsSidebarExpanded] = useState(false);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const lastSkillsFetchRef = useRef<number>(0);

  // Voice dictation + Voice Mode state
  const [dictating, setDictating] = useState(false);
  const [dictationTranscribing, setDictationTranscribing] = useState(false);
  const [dictationError, setDictationError] = useState("");
  const [dictatingSeconds, setDictatingSeconds] = useState(0);
  const [voiceModeOpen, setVoiceModeOpen] = useState(false);
  const dictationRecRef = useRef<MediaRecorder | null>(null);
  const dictationStreamRef = useRef<MediaStream | null>(null);
  const dictationChunksRef = useRef<BlobPart[]>([]);
  const dictationTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const dictationErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dictationCancelledRef = useRef(false);
  const draftRef = useRef(draft);
  useEffect(() => { draftRef.current = draft; }, [draft]);
  const lastAutoCanvasRef = useRef<string>("");

  useEffect(() => {
    const onWidgetAsk = (event: Event) => {
      const prompt = (event as CustomEvent<string>).detail;
      if (typeof prompt !== "string" || !prompt.trim()) return;
      if (!running) submit(prompt, toolMode);
      else setDraft(prompt);
    };
    window.addEventListener("nexus:widget-ask", onWidgetAsk);
    return () => window.removeEventListener("nexus:widget-ask", onWidgetAsk);
  }, [running, submit, setDraft, toolMode]);

  useEffect(() => {
    if (!showPlusMenu) return;
    const close = (e: PointerEvent | MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".home-plus-menu-popover") || target?.closest(".home-plus-trigger")) return;
      setShowPlusMenu(false);
    };
    const closeOnResize = () => setShowPlusMenu(false);
    window.addEventListener("pointerdown", close);
    window.addEventListener("resize", closeOnResize);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", closeOnResize);
    };
  }, [showPlusMenu]);

  // Auto-open Canvas when Canvas mode produces a new artifact
  useEffect(() => {
    if (toolMode !== "canvas") return;
    const latestArtEvent = [...liveEvents].reverse().find((ev) => ev.kind === "artifact" && ev.artifact);
    const artPath = latestArtEvent?.artifact?.path || latestArtEvent?.artifact?.filename;
    if (artPath && artPath !== lastAutoCanvasRef.current) {
      lastAutoCanvasRef.current = artPath;
      setSelectedCanvasFile(artPath);
      setRightSidebarTab("artifact");
      setRightSidebarOpen(true);
    }
  }, [liveEvents, toolMode]);

  const [rightSidebarWidth, setRightSidebarWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem("nexus_home_right_sidebar_width");
      if (saved) {
        const parsed = parseInt(saved, 10);
        if (!isNaN(parsed) && parsed >= 320 && parsed <= 1600) return parsed;
      }
    } catch {
      // ignore
    }
    return 480;
  });
  const [isResizingRightSidebar, setIsResizingRightSidebar] = useState(false);

  const handleResizePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsResizingRightSidebar(true);
    document.body.classList.add("sidebar-resizing-active");

    const startX = e.clientX;
    const startWidth = rightSidebarWidth;

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const delta = startX - moveEvent.clientX;
      const maxWidth = Math.max(340, Math.floor(window.innerWidth * 0.85));
      const nextWidth = Math.max(320, Math.min(maxWidth, startWidth + delta));
      setRightSidebarWidth(nextWidth);
    };

    const handlePointerUp = (upEvent: PointerEvent) => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
      document.body.classList.remove("sidebar-resizing-active");
      setIsResizingRightSidebar(false);
      const delta = startX - upEvent.clientX;
      const maxWidth = Math.max(340, Math.floor(window.innerWidth * 0.85));
      const finalWidth = Math.max(320, Math.min(maxWidth, startWidth + delta));
      try {
        localStorage.setItem("nexus_home_right_sidebar_width", String(finalWidth));
      } catch {
        // ignore
      }
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
  }, [rightSidebarWidth]);

  // Clear single-file preview when switching sessions; keep the session Artifacts window synced
  useEffect(() => {
    setSelectedCanvasFile(null);
    setIsSidebarExpanded(false);
    setRightSidebarTab((curr) => (curr === "artifact" ? "artifacts" : curr));
  }, [activeSessionId]);

  // Open an app plugin workspace in the Home right sidebar when routed here.
  useEffect(() => {
    if (!appPanelRequestAppId) return;
    setRightSidebarOpen(true);
    setRightSidebarTab(`app:${appPanelRequestAppId}`);
  }, [appPanelRequestToken, appPanelRequestAppId]);

  // Keep the sidebar consistent if an app panel tab disappears from Home mode
  // (e.g. it was removed while another tab was active).
  useEffect(() => {
    if (!rightSidebarTab.startsWith("app:")) return;
    const appId = rightSidebarTab.slice(4);
    if (appPanels.includes(appId)) return;
    if (appPanels.length > 0) {
      setRightSidebarTab(`app:${appPanels[appPanels.length - 1]}`);
    } else if (inspectorTabOpen) {
      setRightSidebarTab("inspector");
    } else if (artifactsTabOpen) {
      setRightSidebarTab("artifacts");
    } else if (terminalTabOpen) {
      setRightSidebarTab("terminal");
    } else if (browserTabs.length > 0) {
      setRightSidebarTab(browserTabs[browserTabs.length - 1].id);
    } else if (agentBrowserTab.active) {
      setRightSidebarTab("agent-browser");
    } else if (contextTabOpen) {
      setRightSidebarTab("context");
    } else if (memoryTabOpen) {
      setRightSidebarTab("memory");
    } else if (selectedCanvasFile) {
      setRightSidebarTab("artifact");
    } else {
      setRightSidebarOpen(false);
    }
  }, [
    appPanels,
    rightSidebarTab,
    inspectorTabOpen,
    artifactsTabOpen,
    terminalTabOpen,
    browserTabs,
    agentBrowserTab.active,
    contextTabOpen,
    memoryTabOpen,
    selectedCanvasFile,
  ]);

  const handleToggleAddMenu = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (showAddTabMenu) {
      setShowAddTabMenu(false);
      return;
    }
    const btn = addBtnRef.current || (e?.currentTarget as HTMLElement | null);
    if (btn) {
      const rect = btn.getBoundingClientRect();
      const top = Math.round(rect.bottom + 6);
      const left = Math.round(Math.max(10, Math.min(rect.right - 160, window.innerWidth - 175)));
      setMenuPositionStyle({
        top: `${top}px`,
        left: `${left}px`,
      });
    }
    setShowAddTabMenu(true);
  };

  const handleTabsWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY !== 0 && tabsScrollRef.current) {
      tabsScrollRef.current.scrollLeft += e.deltaY;
    }
  };

  useEffect(() => {
    const activeEl = tabsScrollRef.current?.querySelector(".sidebar-tab.active");
    if (activeEl) {
      activeEl.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    }
  }, [rightSidebarTab]);

  useEffect(() => {
    if (!showAddTabMenu) return;
    const handleOutsideClick = (e: PointerEvent | MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(".sidebar-tab-add-btn") ||
        target?.closest(".sidebar-tab-add-wrapper") ||
        target?.closest(".sidebar-tab-add-menu")
      ) {
        return;
      }
      setShowAddTabMenu(false);
    };
    const handleClose = () => {
      setShowAddTabMenu(false);
    };
    window.addEventListener("pointerdown", handleOutsideClick);
    window.addEventListener("resize", handleClose);
    return () => {
      window.removeEventListener("pointerdown", handleOutsideClick);
      window.removeEventListener("resize", handleClose);
    };
  }, [showAddTabMenu]);

  const addUserBrowserTab = useCallback((initialUrl?: string) => {
    const newId = `browser-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const targetUrl = initialUrl || "https://www.google.com";
    let hostTitle = "google.com";
    try {
      const parsed = new URL(targetUrl);
      hostTitle = parsed.hostname.replace(/^www\./, "");
    } catch {
      hostTitle = "Browser";
    }
    setBrowserTabs((prev) => [...prev, { id: newId, url: targetUrl, title: hostTitle || "Browser" }]);
    setRightSidebarTab(newId);
    setRightSidebarOpen(true);
    setShowAddTabMenu(false);
    return newId;
  }, []);

  const closeAgentBrowserTab = useCallback(() => {
    setAgentBrowserTab((prev) => ({ ...prev, active: false }));
    if (rightSidebarTab === "agent-browser") {
      if (browserTabs.length > 0) {
        setRightSidebarTab(browserTabs[browserTabs.length - 1].id);
      } else if (inspectorTabOpen) {
        setRightSidebarTab("inspector");
      } else if (artifactsTabOpen) {
        setRightSidebarTab("artifacts");
      } else if (terminalTabOpen) {
        setRightSidebarTab("terminal");
      } else if (contextTabOpen) {
        setRightSidebarTab("context");
      } else if (memoryTabOpen) {
        setRightSidebarTab("memory");
      } else if (selectedCanvasFile) {
        setRightSidebarTab("artifact");
      } else {
        setRightSidebarOpen(false);
      }
    }
  }, [rightSidebarTab, browserTabs, inspectorTabOpen, artifactsTabOpen, terminalTabOpen, contextTabOpen, memoryTabOpen, selectedCanvasFile]);

  const closeSidebarTab = useCallback(
    (tab: string) => {
      let nextInspector = inspectorTabOpen;
      let nextArtifacts = artifactsTabOpen;
      let nextTerminal = terminalTabOpen;
      let nextUserTabs = browserTabs;
      let nextAgentBrowser = agentBrowserTab.active;
      let nextArtifact = Boolean(selectedCanvasFile);
      let nextMemory = memoryTabOpen;
      let nextContext = contextTabOpen;
      let nextAppPanels = appPanels;

      if (tab === "inspector") {
        nextInspector = false;
        setInspectorTabOpen(false);
      } else if (tab === "artifacts") {
        nextArtifacts = false;
        setArtifactsTabOpen(false);
      } else if (tab === "terminal") {
        nextTerminal = false;
        setTerminalTabOpen(false);
      } else if (tab === "agent-browser") {
        nextAgentBrowser = false;
        setAgentBrowserTab((prev) => ({ ...prev, active: false }));
      } else if (tab.startsWith("browser-") || browserTabs.some((t) => t.id === tab)) {
        nextUserTabs = browserTabs.filter((t) => t.id !== tab);
        setBrowserTabs(nextUserTabs);
      } else if (tab === "artifact") {
        nextArtifact = false;
        setSelectedCanvasFile(null);
      } else if (tab === "memory") {
        nextMemory = false;
        setMemoryTabOpen(false);
      } else if (tab === "context") {
        nextContext = false;
        setContextTabOpen(false);
      } else if (tab.startsWith("app:")) {
        const appId = tab.slice(4);
        nextAppPanels = appPanels.filter((id) => id !== appId);
        onCloseAppPanel?.(appId);
      }

      if (rightSidebarTab === tab) {
        if (nextInspector) {
          setRightSidebarTab("inspector");
        } else if (nextArtifacts) {
          setRightSidebarTab("artifacts");
        } else if (nextTerminal) {
          setRightSidebarTab("terminal");
        } else if (nextUserTabs.length > 0) {
          setRightSidebarTab(nextUserTabs[nextUserTabs.length - 1].id);
        } else if (nextAgentBrowser) {
          setRightSidebarTab("agent-browser");
        } else if (nextAppPanels.length > 0) {
          setRightSidebarTab(`app:${nextAppPanels[nextAppPanels.length - 1]}`);
        } else if (nextContext) {
          setRightSidebarTab("context");
        } else if (nextMemory) {
          setRightSidebarTab("memory");
        } else if (nextArtifact) {
          setRightSidebarTab("artifact");
        } else {
          setRightSidebarOpen(false);
        }
      }
    },
    [inspectorTabOpen, artifactsTabOpen, terminalTabOpen, browserTabs, agentBrowserTab.active, selectedCanvasFile, contextTabOpen, memoryTabOpen, appPanels, onCloseAppPanel, rightSidebarTab]
  );

  // Automatically follow browser agent activity in Watching mode
  useEffect(() => {
    const api = window.nexus;
    if (typeof api?.onBrowserAgentActivity === "function") {
      const unsub = api.onBrowserAgentActivity((payload) => {
        if (!payload?.url) return;
        if (payload.scope && payload.scope !== "home") return;
        if (payload.autoFollow !== false) {
          let hostTitle = "Agent";
          try {
            const parsed = new URL(payload.url);
            hostTitle = parsed.hostname.replace(/^www\./, "");
          } catch {
            hostTitle = "Agent";
          }
          setAgentBrowserTab({
            active: true,
            url: payload.url,
            title: hostTitle || "Agent",
          });
          setRightSidebarOpen(true);
          setRightSidebarTab("agent-browser");
        }
      });
      return unsub;
    }
  }, []);

  const inspectorTasks = useMemo(
    () => buildInspectorTasks(daemons, messages),
    [daemons, messages]
  );

  const inspectorGoals = useMemo(
    () => buildInspectorGoals(liveEvents, messages, running),
    [liveEvents, messages, running]
  );

  const handleRemoveHomeFact = useCallback(
    (fact: string) => {
      if (!onRemoveHomeFact) return;
      let category = "Remembered Facts";
      if (homeStructure) {
        if (homeStructure.profile.includes(fact)) category = "User Profile";
        else if (homeStructure.preferences.includes(fact)) category = "Preferences";
        else if (homeStructure.lessons?.includes(fact)) category = "Learned Patterns & Lessons";
        else if (homeStructure.context.includes(fact)) category = "Project Context";
        else if (homeStructure.facts.includes(fact)) category = "Remembered Facts";
      }
      onRemoveHomeFact(category, fact);
    },
    [onRemoveHomeFact, homeStructure]
  );

  // Group messages & events into RenderBlocks so tool runs collapse cleanly into ActivityGroupView
  const renderBlocks = useMemo<RenderBlock[]>(() => {
    const blocks: RenderBlock[] = [];
    let pendingEvents: ChatItem[] = [];
    let pendingArtifacts: ArtifactItem[] = [];
    let lastUserCreatedAt: string | undefined;

    messages.forEach((message, index) => {
      if (message.role === "event") {
        pendingEvents.push(message);
        if (message.artifact) {
          pendingArtifacts.push(message.artifact);
        }
      } else {
        let flushedEventBlock: Extract<RenderBlock, { kind: "events" }> | null = null;
        if (pendingEvents.length > 0) {
          flushedEventBlock = {
            kind: "events",
            events: pendingEvents,
            startIndex: index - pendingEvents.length,
            startedAt: lastUserCreatedAt,
          };
          blocks.push(flushedEventBlock);
          pendingEvents = [];
        }

        let turnDurationMs: number | null = null;
        if (message.role === "assistant") {
          if (flushedEventBlock) {
            flushedEventBlock.finishedAt = message.createdAt;
          }
          const startMs = toTimestampMs(lastUserCreatedAt);
          const endMs = toTimestampMs(message.createdAt);
          if (startMs !== null && endMs !== null && endMs >= startMs && endMs - startMs < 24 * 60 * 60 * 1000) {
            turnDurationMs = endMs - startMs;
          }
        }

        blocks.push({
          kind: "message",
          message,
          index,
          artifacts: message.role === "assistant" && pendingArtifacts.length > 0 ? [...pendingArtifacts] : undefined,
          turnDurationMs,
        });
        if (message.role === "user") {
          lastUserCreatedAt = message.createdAt;
        } else if (message.role === "assistant") {
          pendingArtifacts = [];
        }
      }
    });

    if (pendingEvents.length > 0) {
      blocks.push({
        kind: "events",
        events: pendingEvents,
        startIndex: messages.length - pendingEvents.length,
        startedAt: lastUserCreatedAt,
      });
    }

    return blocks;
  }, [messages]);

  const activeRunStartedAt = useMemo(() => {
    if (!running) return null;
    if (runStartedAt && Number.isFinite(runStartedAt)) return runStartedAt;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "user") {
        const ts = toTimestampMs(messages[i].createdAt);
        if (ts !== null) return ts;
        break;
      }
    }
    return toTimestampMs(liveEvents[0]?.createdAt);
  }, [running, runStartedAt, messages, liveEvents]);

  const bottomAnchorRef = useRef<HTMLDivElement | null>(null);
  const scrollToBottom = useCallback((smooth = false) => {
    if (bottomAnchorRef.current) {
      bottomAnchorRef.current.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "end" });
    } else if (messagesViewportRef.current) {
      messagesViewportRef.current.scrollTop = messagesViewportRef.current.scrollHeight;
    }
  }, []);

  // Scroll contract (stick flag, autoscroll, lazy-visual re-pin) is owned by
  // ChatShell; the stick ref stays here because slash-command submits
  // force-pin before sending.
  const stickToBottomRef = useRef(true);

  // Clean auto-resize textarea (shared composer hook, Home-tuned 26-160px)
  useAutosizeTextarea(textareaRef, draft, { min: 26, max: 160 });

  const isEmpty = messages.length === 0 && !streamingText && liveEvents.length === 0;
  const matchingCommands = slashQuery !== null ? filterSlashCommands(slashQuery, customCommands, [], "home") : [];

  type MentionItem =
    | { kind: "skill"; name: string; description: string }
    | { kind: "file"; path: string; name: string };

  const mentionItems = useMemo<MentionItem[]>(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    const skillItems: MentionItem[] = skills
      .filter((s) => s.name.toLowerCase().includes(q) || (s.description || "").toLowerCase().includes(q))
      .slice(0, 6)
      .map((s) => ({ kind: "skill", name: s.name, description: s.description || "" }));
    const fileItems: MentionItem[] = homeFiles
      .filter((f) => f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q))
      .slice(0, 6)
      .map((f) => ({ kind: "file", path: f.path, name: f.name }));
    return [...skillItems, ...fileItems].slice(0, 8);
  }, [mentionQuery, skills, homeFiles]);

  const insertMentionItem = (item: MentionItem) => {
    const replacement = item.kind === "skill" ? `@${item.name} ` : `@${item.path} `;
    const result = insertAtCursor(textareaRef.current, draft, /@([a-zA-Z0-9_./-]*)$/, () => replacement);
    if (!result) return;
    setDraft(result.nextDraft);
    setMentionQuery(null);
    textareaRef.current?.focus();
  };

  const handleSlashSelect = (cmd: SlashCommand) => {
    const result = insertAtCursor(textareaRef.current, draft, /(?:^|\s)\/([a-zA-Z0-9_-]*)$/, (match) => {
      const leadingWhitespace = match.match(/^\s/)?.[0] || "";
      return `${leadingWhitespace}${cmd.command} `;
    });
    if (!result) return;
    setDraft(result.nextDraft);
    setSlashQuery(null);
  };

  const showDictationError = useCallback((msg: string) => {
    setDictationError(msg);
    if (dictationErrorTimerRef.current) clearTimeout(dictationErrorTimerRef.current);
    dictationErrorTimerRef.current = setTimeout(() => {
      setDictationError("");
      dictationErrorTimerRef.current = null;
    }, 7000);
  }, []);

  const stopDictation = useCallback((commit: boolean) => {
    dictationCancelledRef.current = !commit;
    if (dictationTimerRef.current) {
      clearInterval(dictationTimerRef.current);
      dictationTimerRef.current = null;
    }
    const rec = dictationRecRef.current;
    dictationRecRef.current = null;
    if (!commit) {
      dictationChunksRef.current = [];
    }
    if (rec && rec.state !== "inactive") {
      try { rec.stop(); } catch { /* ignore */ }
    } else if (dictationStreamRef.current) {
      dictationStreamRef.current.getTracks().forEach((t) => t.stop());
      dictationStreamRef.current = null;
    }
    setDictating(false);
    setDictatingSeconds(0);
  }, []);

  const startDictation = useCallback(async () => {
    if (dictationTranscribing) return;
    if (dictating) {
      stopDictation(true);
      return;
    }
    setDictationError("");
    if (dictationErrorTimerRef.current) {
      clearTimeout(dictationErrorTimerRef.current);
      dictationErrorTimerRef.current = null;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      // Fallback to browser SpeechRecognition if available
      const SR = (window as unknown as { SpeechRecognition?: any; webkitSpeechRecognition?: any }).SpeechRecognition
        || (window as unknown as { webkitSpeechRecognition?: any }).webkitSpeechRecognition;
      if (SR) {
        try {
          const recog = new SR();
          recog.continuous = false;
          recog.interimResults = false;
          recog.onresult = (evt: any) => {
            const transcript = Array.from(evt.results || []).map((r: any) => r[0]?.transcript || "").join(" ").trim();
            if (transcript) {
              const cur = draftRef.current;
              setDraft(cur ? `${cur.trimEnd()} ${transcript}` : transcript);
            }
          };
          recog.onerror = (evt: any) => {
            showDictationError(`Speech recognition error: ${evt?.error || "unavailable"}.`);
          };
          recog.start();
          return;
        } catch (err) {
          showDictationError(err instanceof Error ? err.message : "Microphone unavailable.");
          return;
        }
      }
      showDictationError("Microphone recording is unavailable in this environment.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      dictationStreamRef.current = stream;
      dictationChunksRef.current = [];
      dictationCancelledRef.current = false;
      const chosenMime = pickAudioMimeType();
      const rec = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
      dictationRecRef.current = rec;
      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) dictationChunksRef.current.push(ev.data);
      };
      rec.onstop = async () => {
        dictationStreamRef.current?.getTracks().forEach((t) => t.stop());
        dictationStreamRef.current = null;
        const chunks = dictationChunksRef.current;
        dictationChunksRef.current = [];
        if (dictationCancelledRef.current || chunks.length === 0) return;
        if (!api?.transcribeAudio) {
          showDictationError("Voice transcription bridge is unavailable.");
          return;
        }
        setDictationTranscribing(true);
        try {
          const blob = new Blob(chunks, { type: rec.mimeType || chosenMime || "audio/webm" });
          const { audioBase64, mimeType } = await encodeAudioBlobForStt(blob);
          if (!audioBase64) {
            showDictationError("Recorded audio was empty. Try speaking a bit longer.");
            return;
          }
          const res = await api.transcribeAudio({
            audioBase64,
            mimeType,
            providerId: selectedProviderId || undefined,
          });
          if (res?.ok && res.text?.trim()) {
            const cur = draftRef.current;
            setDraft(cur ? `${cur.trimEnd()} ${res.text.trim()}` : res.text.trim());
            textareaRef.current?.focus();
          } else {
            showDictationError(res?.error || "Transcription failed. Configure an STT provider in Settings → Voice & Audio.");
          }
        } catch (err) {
          showDictationError(err instanceof Error ? err.message : "Voice transcription failed.");
        } finally {
          setDictationTranscribing(false);
        }
      };
      rec.start(250);
      setDictating(true);
      setDictatingSeconds(0);
      dictationTimerRef.current = setInterval(() => {
        setDictatingSeconds((s) => s + 1);
      }, 1000);
    } catch (err) {
      setDictating(false);
      const name = (err as { name?: string })?.name || "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        showDictationError("Microphone permission denied. Allow mic access in OS Privacy settings.");
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        showDictationError("No microphone detected.");
      } else {
        showDictationError(err instanceof Error ? err.message : "Could not access microphone.");
      }
    }
  }, [dictating, dictationTranscribing, stopDictation, api, selectedProviderId, setDraft, showDictationError]);

  useEffect(() => {
    return () => {
      dictationCancelledRef.current = true;
      if (dictationTimerRef.current) clearInterval(dictationTimerRef.current);
      if (dictationErrorTimerRef.current) clearTimeout(dictationErrorTimerRef.current);
      try {
        if (dictationRecRef.current && dictationRecRef.current.state !== "inactive") {
          dictationRecRef.current.stop();
        }
      } catch { /* ignore */ }
      if (dictationStreamRef.current) {
        dictationStreamRef.current.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionQuery !== null && mentionItems.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % mentionItems.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + mentionItems.length) % mentionItems.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        insertMentionItem(mentionItems[mentionIndex]);
        return;
      }
      if (e.key === "Escape") {
        setMentionQuery(null);
        return;
      }
    }

    if (slashQuery !== null && matchingCommands.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIndex((i) => (i + 1) % matchingCommands.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIndex((i) => (i - 1 + matchingCommands.length) % matchingCommands.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const cmd = matchingCommands[slashIndex] ?? matchingCommands[0];
        if (cmd) handleSlashSelect(cmd);
        return;
      }
      if (e.key === "Escape") {
        setSlashQuery(null);
        return;
      }
    }

    if (e.key === "Backspace" && !draft && toolMode !== "auto") {
      e.preventDefault();
      setToolMode("auto");
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!running && (draft.trim() || attachments.length > 0)) {
        stickToBottomRef.current = true;
        scrollToBottom(true);
        submit(undefined, toolMode);
        setSlashQuery(null);
        setMentionQuery(null);
      }
    }
  };

  const saveAndAttachFile = (file: File, fallbackName?: string) => {
    const fileName = file.name || fallbackName || "attachment";
    const mimeType = file.type || "application/octet-stream";
    const isImage = mimeType.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(fileName);
    const api = typeof window !== "undefined" ? window.nexus : undefined;
    const reader = new FileReader();
    reader.onload = async () => {
      const rawUrl = reader.result as string;
      if (!rawUrl) return;
      let url = rawUrl;
      if (api?.saveAttachment) {
        try {
          const saved = await api.saveAttachment(rawUrl, fileName);
          url = saved.url;
        } catch { /* fallback to rawUrl if saveAttachment fails */ }
      }
      setAttachments((prev) => [
        ...prev,
        { name: fileName, size: file.size, mimeType, url },
      ]);
      if (isImage) {
        setAttachedImages((prev) => [...prev, url]);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    for (let i = 0; i < files.length; i++) {
      saveAndAttachFile(files[i]);
    }
    e.target.value = "";
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith("image/")) {
        e.preventDefault();
        const file = item.getAsFile();
        if (file) saveAndAttachFile(file, "pasted-image.png");
      }
    }
  };

  const latestPlan = extractLatestPlan(liveEvents, messages, running);

  return (
    <div className="home-container">
      {/* Top Minimal Strip spanning full width */}
      <header className="home-topbar">
        <div className="home-topbar-left">
          {topbarLeading}
          {sessionTitle && (
            <span className="home-session-title">{sessionTitle}</span>
          )}
        </div>

        <div className="home-topbar-right">
          {panelMenu}
          <button
            type="button"
            className={`btn btn-icon-sm btn-ghost code-action-btn ${rightSidebarOpen ? "active" : ""}`}
            onClick={() => {
              setRightSidebarOpen((prev) => {
                const next = !prev;
                if (next) {
                  if (!inspectorTabOpen && !artifactsTabOpen && !terminalTabOpen && browserTabs.length === 0 && !agentBrowserTab.active && !selectedCanvasFile && !memoryTabOpen && !contextTabOpen && appPanels.length === 0) {
                    setInspectorTabOpen(true);
                    setArtifactsTabOpen(true);
                    setRightSidebarTab("artifacts");
                  }
                }
                return next;
              });
            }}
            title="Toggle Right Sidebar"
          >
            <PanelRight size={14} />
          </button>
        </div>
      </header>

      {/* Main Content Area: Chat Pane + Right Sidebar */}
      <div className="home-content-row">
        {/* Main Chat Pane */}
        <div className="home-chat-pane">

        {/* Messages Scroll Area — scroll contract owned by ChatShell */}
        <ChatShell
          className="home-messages-viewport"
          transcriptRef={messagesViewportRef}
          stickRef={stickToBottomRef}
          scrollKey={`${messages.length}:${liveEvents.length}:${streamingText}:${running}`}
        >
          {isEmpty ? (
            <div className="home-empty-state">
              <div className="home-empty-icon">
                <Sparkles size={24} />
              </div>
              <h1 className="home-empty-title">What can I help with?</h1>
              <p className="home-empty-desc">
                Ask questions, research live sources, build presentations, and create formatted documents.
              </p>
              <div className="home-prompts-grid">
                {STARTER_PROMPTS.map((card) => (
                  <div
                    key={card.title}
                    className="home-prompt-card"
                    onClick={() => {
                      setDraft(card.prompt);
                      textareaRef.current?.focus();
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                      <span style={{ color: "var(--accent-home)" }}>{card.icon}</span>
                      <span className="home-prompt-card-title">{card.title}</span>
                    </div>
                    <div className="home-prompt-card-desc">{card.desc}</div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="home-chat-content">
              {renderBlocks.map((block) =>
                block.kind === "events" ? (
                  <ActivityGroupView
                    key={`events-${block.startIndex}`}
                    events={block.events}
                    running={false}
                    startedAt={block.startedAt}
                    finishedAt={block.finishedAt}
                    artifactScope="home"
                    onOpenArtifact={(art) => {
                      setSelectedCanvasFile(art.path || art.filename || art.name);
                      setRightSidebarTab("artifact");
                      setRightSidebarOpen(true);
                    }}
                    onOpenImage={onOpenImage}
                  />
                ) : (
                  (() => {
                    const bGroup = activeSession?.branches?.[String(block.index)];
                    const branchTotal = bGroup?.allVariants?.length
                      ? bGroup.allVariants.length + (bGroup.activeIdx >= bGroup.allVariants.length && block.index < messages.length ? 1 : 0)
                      : 0;
                    const branchInfo = branchTotal > 1 && bGroup
                      ? { forkIndex: block.index, current: Math.min(bGroup.activeIdx, branchTotal - 1) + 1, total: branchTotal }
                      : undefined;
                    return (
                      <ChatItemView
                        key={`msg-${block.index}`}
                        message={block.message}
                        index={block.index}
                        sessionId={activeSessionId}
                        artifacts={block.artifacts}
                        turnDurationMs={block.turnDurationMs}
                        artifactScope="home"
                        onOpenAttachment={onOpenAttachment}
                        onOpenImage={onOpenImage}
                        onOpenArtifact={(art) => {
                          setSelectedCanvasFile(art.path || art.filename || art.name);
                          setRightSidebarTab("artifact");
                          setRightSidebarOpen(true);
                        }}
                        branchInfo={branchInfo}
                        onSwitchBranch={running || !onSwitchBranch ? undefined : (forkIdx, targetIdx) => void onSwitchBranch(forkIdx, targetIdx)}
                        onFeedback={!onRecordFeedback ? undefined : (idx, fb) => void onRecordFeedback(idx, fb)}
                        onEditAndSubmit={
                          onTruncateSession && block.message.role === "user" && !running
                            ? async (idx, newText) => {
                                const truncated = await onTruncateSession(idx);
                                if (!truncated) return;
                                submit(newText, toolMode);
                              }
                            : undefined
                        }
                        onEditMessage={
                          onTruncateSession && block.message.role === "user" && !running
                            ? async (idx, newText) => {
                                const truncated = await onTruncateSession(idx);
                                if (!truncated) return;
                                setDraft(newText);
                              }
                            : undefined
                        }
                        onForkChat={
                          onForkSession && !running
                            ? (idx) => {
                                void onForkSession(idx);
                              }
                            : undefined
                        }
                        onRegenerate={
                          onTruncateSession && block.message.role === "assistant" && !running
                            ? async (idx) => {
                                let userIdx = idx - 1;
                                while (userIdx >= 0 && messages[userIdx]?.role !== "user") userIdx--;
                                if (userIdx >= 0 && messages[userIdx]?.role === "user") {
                                  const promptText = messages[userIdx].text || "";
                                  const truncated = await onTruncateSession(userIdx);
                                  if (!truncated) return;
                                  submit(promptText, toolMode);
                                }
                              }
                            : undefined
                        }
                      />
                    );
                  })()
                ),
              )}

              {/* Live Tool Activity during execution */}
              {running && (
                <ActivityGroupView
                  events={liveEvents}
                  running={true}
                  startedAt={activeRunStartedAt}
                  currentText={streamingText ? "Writing response…" : undefined}
                  artifactScope="home"
                  onOpenArtifact={(art) => {
                    setSelectedCanvasFile(art.path || art.filename || art.name);
                    setRightSidebarTab("artifact");
                    setRightSidebarOpen(true);
                  }}
                  onOpenImage={onOpenImage}
                />
              )}

              {/* Live Streaming Assistant Message */}
              {running && Boolean(streamingText) && (
                <StreamingAssistantMessage
                  text={streamingText}
                  artifactScope="home"
                  onOpenArtifact={(art) => {
                    setSelectedCanvasFile(art.path || art.filename || art.name);
                    setRightSidebarTab("artifact");
                    setRightSidebarOpen(true);
                  }}
                />
              )}
              <div ref={bottomAnchorRef} style={{ height: 1, minHeight: 1, flexShrink: 0 }} />
            </div>
          )}
        </ChatShell>

        {/* Phase 5 mode routing: repo-work drafts get a one-click handoff to
            Code mode (workspace + LSP + verification tools) instead of Home
            answering without the project context. Conservative heuristic;
            the chip is a suggestion, never an auto-route. */}
        {onHandoffToCode && !running && suggestsCodeMode(draft) && (
          <button
            type="button"
            className="mode-suggestion-chip"
            onClick={() => onHandoffToCode(draft)}
            title="Hand this request to Code mode: it runs with your project workspace, language tools, and build verification."
            style={{
              alignSelf: "center",
              marginBottom: 6,
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "5px 12px",
              borderRadius: 999,
              border: "1px solid var(--border, rgba(255,255,255,0.14))",
              background: "var(--surface-2, rgba(255,255,255,0.04))",
              color: "var(--text-secondary, inherit)",
              fontSize: 12,
              cursor: "pointer",
            }}
          >
            <Code2 size={12} /> This looks like repo work — open in Code mode
          </button>
        )}

        {/* Sleek Floating Composer (Directly fixes the textarea UI bug) */}
        <div className="home-composer-wrapper">
          <input
            type="file"
            ref={fileInputRef}
            style={{ display: "none" }}
            accept={ATTACHMENT_ACCEPT}
            multiple
            onChange={handleFileSelect}
          />

          {slashQuery !== null && matchingCommands.length > 0 && (
            <SlashCommandPopup
              filter={slashQuery}
              items={matchingCommands}
              customCommands={customCommands}
              defaults={[]}
              scope="home"
              selectedIndex={slashIndex}
              onSelect={handleSlashSelect}
            />
          )}

          {/* Sliding Plan Drawer aligned identically with the composer box */}
          {latestPlan && (
            <SlidingPlanDrawer
              plan={latestPlan.plan}
              running={running}
              isInterrupted={latestPlan.isInterrupted}
              onContinue={() => submit("continue")}
            />
          )}

          {mentionQuery !== null && mentionItems.length > 0 && (
            <div className="mention-popup" role="listbox" aria-label="Mention skills or workspace files">
              {mentionItems.map((item, idx) => (
                <button
                  key={item.kind === "skill" ? `skill:${item.name}` : `file:${item.path}`}
                  type="button"
                  className={`mention-item ${idx === mentionIndex ? "active" : ""}`}
                  onClick={() => insertMentionItem(item)}
                >
                  <span className="mention-badge">{item.kind === "skill" ? "SKILL" : "FILE"}</span>
                  <span className="mention-name">{item.kind === "skill" ? `@${item.name}` : item.path}</span>
                </button>
              ))}
            </div>
          )}

          <div className="home-composer-box">
            {/* Image thumbnail previews + document attachment pills */}
            {attachments.length > 0 && (
              <div className="home-composer-thumbs">
                {attachments.map((att, idx) =>
                  isImageAttachment(att) ? (
                    <div key={`${att.url}-${idx}`} className="home-attach-thumb">
                      <img src={att.url} alt={att.name} onClick={() => onOpenAttachment?.(att)} />
                      <button
                        type="button"
                        className="home-attach-thumb-remove"
                        onClick={() => {
                          setAttachments((p) => p.filter((_, i) => i !== idx));
                          setAttachedImages((imgs) => imgs.filter((u) => u !== att.url));
                        }}
                        title="Remove image"
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ) : (
                    <div key={`${att.name}-${idx}`} className="home-attachment-pill">
                      <FileText size={12} />
                      <span style={{ maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {att.name}
                      </span>
                      <small style={{ opacity: 0.65, fontSize: 10 }}>{formatAttachmentSize(att.size)}</small>
                      <button
                        type="button"
                        className="btn-icon-sm"
                        onClick={() => {
                          setAttachments((p) => p.filter((_, i) => i !== idx));
                          setAttachedImages((imgs) => imgs.filter((u) => u !== att.url));
                        }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  )
                )}
              </div>
            )}

            {/* Textarea */}
            <textarea
              ref={textareaRef}
              className="home-composer-textarea"
              placeholder={
                HOME_TOOL_MODES.find((m) => m.id === toolMode)?.placeholder ||
                (isEmpty ? "Message Nexus, drop images, or type @ for skills/files…" : "Reply… (Enter to send, / commands, @ mentions)")
              }
              value={draft}
              onChange={(e) => {
                const val = e.target.value;
                setDraft(val);
                const cursor = e.target.selectionStart ?? val.length;
                const beforeCursor = val.slice(0, cursor);
                const mentionMatch = beforeCursor.match(/@([a-zA-Z0-9_./-]*)$/);
                if (mentionMatch) {
                  setMentionQuery(mentionMatch[1]);
                  setMentionIndex(0);
                  setSlashQuery(null);
                  const now = Date.now();
                  if (now - lastSkillsFetchRef.current > 5000) {
                    lastSkillsFetchRef.current = now;
                    onRefreshSkills?.();
                  }
                  return;
                } else {
                  setMentionQuery(null);
                }
                const slashMatch = beforeCursor.match(/(?:^|\s)\/([a-zA-Z0-9_-]*)$/);
                if (slashMatch) {
                  setSlashQuery(slashMatch[1]);
                  setSlashIndex(0);
                } else {
                  setSlashQuery(null);
                }
              }}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              rows={1}
            />

            {dictationError && (
              <div className="voice-dictate-error" role="alert">
                <span>{dictationError}</span>
                <button
                  type="button"
                  className="voice-dictate-btn"
                  onClick={() => setDictationError("")}
                  title="Dismiss"
                  aria-label="Dismiss dictation error"
                >
                  <X size={12} />
                </button>
              </div>
            )}

            {/* Whisper-Clean 2-Row Bottom Toolbar: + Tools on Left, Mic + Voice + Send on Right */}
            <div className="home-composer-toolbar">
              <div className="home-composer-tools-group">
                <button
                  ref={plusBtnRef}
                  type="button"
                  className="composer-tool-btn home-plus-trigger"
                  onClick={() => {
                    const rect = plusBtnRef.current?.getBoundingClientRect();
                    if (rect) {
                      setPlusMenuPos({
                        bottom: Math.max(16, window.innerHeight - rect.top + 8),
                        left: Math.max(12, Math.min(rect.left, window.innerWidth - 235)),
                      });
                    }
                    setShowPlusMenu((v) => !v);
                  }}
                  title="Attach files or choose tool mode"
                >
                  <Plus size={15} />
                </button>

                {showPlusMenu && typeof document !== "undefined" && createPortal(
                  <div
                    className="home-plus-menu-popover"
                    style={{ bottom: `${plusMenuPos.bottom}px`, left: `${plusMenuPos.left}px` }}
                    role="menu"
                  >
                    <button
                      type="button"
                      className="home-plus-menu-item"
                      onClick={() => {
                        setShowPlusMenu(false);
                        fileInputRef.current?.click();
                      }}
                    >
                      <Paperclip size={14} />
                      <span>Attach photos &amp; files</span>
                    </button>
                    <div className="home-plus-menu-divider" />
                    {HOME_TOOL_MODES.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        className={`home-plus-menu-item ${toolMode === m.id ? "active" : ""}`}
                        onClick={() => {
                          setToolMode(toolMode === m.id ? "auto" : m.id);
                          setShowPlusMenu(false);
                          textareaRef.current?.focus();
                        }}
                      >
                        {m.icon}
                        <span>{m.label}</span>
                        {toolMode === m.id && <Check size={12} style={{ marginLeft: "auto" }} />}
                      </button>
                    ))}
                  </div>,
                  document.body
                )}

                {toolMode !== "auto" && (() => {
                  const activeModeObj = HOME_TOOL_MODES.find((m) => m.id === toolMode);
                  if (!activeModeObj) return null;
                  return (
                    <span className="home-tool-mode-pill">
                      {activeModeObj.icon}
                      <span>{activeModeObj.label}</span>
                      <button type="button" onClick={() => setToolMode("auto")} title="Clear mode">
                        <X size={12} />
                      </button>
                    </span>
                  );
                })()}

                <ModelSelect
                  selectedProviderId={selectedProviderId}
                  selectedModel={selectedModel}
                  selectedEffort={selectedEffort}
                  providers={providers}
                  definitions={definitions}
                  switchModel={switchModel}
                  switchEffort={switchEffort}
                  onOpenProviders={onOpenProviders}
                  sessionUsage={sessionUsage}
                  contextUsage={contextUsage}
                  activeSessionId={activeSessionId}
                  onCompacted={onRefreshActiveSession}
                  supervisorConfig={supervisorConfig}
                  onUpdateSupervisorConfig={onUpdateSupervisorConfig}
                  onOpenSupervisorSettings={onOpenSupervisorSettings}
                />
              </div>

              <div className="home-composer-send-group">
                {dictationTranscribing ? (
                  <div className="voice-dictate-pill transcribing">
                    <Loader2 size={12} className="spin" />
                    <span>Transcribing…</span>
                  </div>
                ) : dictating ? (
                  <div className="voice-dictate-pill">
                    <span className="voice-dictate-dot" />
                    <span>{Math.floor(dictatingSeconds / 60)}:{String(dictatingSeconds % 60).padStart(2, "0")}</span>
                    <button type="button" className="voice-dictate-btn" onClick={() => stopDictation(false)} title="Cancel dictation">
                      <X size={12} />
                    </button>
                    <button type="button" className="voice-dictate-btn" onClick={() => stopDictation(true)} title="Finish dictation">
                      <Check size={12} />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="composer-tool-btn"
                    onClick={() => void startDictation()}
                    title="Voice dictation"
                    aria-label="Voice dictation"
                  >
                    <Mic size={14} />
                  </button>
                )}

                <button
                  type="button"
                  className="composer-tool-btn"
                  onClick={() => setVoiceModeOpen(true)}
                  title="Open hands-free Voice Mode"
                  aria-label="Open Voice Mode"
                >
                  <AudioLines size={14} />
                </button>

                {running && (
                  <TaskTimerBadge startedAt={activeRunStartedAt} running={true} variant="composer" />
                )}

                {running ? (
                  <button
                    type="button"
                    className="composer-stop-btn"
                    onClick={onStop}
                    title="Stop generation"
                  >
                    <Square size={13} fill="currentColor" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="composer-send-btn"
                    disabled={!draft.trim() && attachments.length === 0}
                    onClick={() => submit(undefined, toolMode)}
                    title="Send message (Enter)"
                  >
                    <ArrowUp size={16} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Right Sidebar: Inspector, Terminal, Browser, Artifact Canvas, Memory */}
      {rightSidebarOpen && (
        <aside
          className={`workbench-right-sidebar ${isResizingRightSidebar ? "resizing" : ""}`}
          style={{
            width: isSidebarExpanded ? Math.max(rightSidebarWidth, 840) : rightSidebarWidth,
            maxWidth: "85%",
            height: "100%",
            borderLeft: "1px solid var(--border-default)",
            background: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
            minWidth: 320,
            position: "relative",
            zIndex: 10,
            transition: isResizingRightSidebar ? "none" : "width 0.2s cubic-bezier(0.16, 1, 0.3, 1)",
          }}
        >
          {/* Draggable left edge resize handle */}
          <div
            className="sidebar-resize-handle"
            onPointerDown={handleResizePointerDown}
            title="Drag to resize sidebar"
          />

          {/* Workbench Tools Tab Strip */}
          <div className="sidebar-tab-strip">
            <div
              className="sidebar-tabs-scroll-container"
              ref={tabsScrollRef}
              onWheel={handleTabsWheel}
            >
              {inspectorTabOpen && (
                <div
                  role="button"
                  tabIndex={0}
                  className={`sidebar-tab ${rightSidebarTab === "inspector" ? "active" : ""}`}
                  onClick={() => setRightSidebarTab("inspector")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setRightSidebarTab("inspector");
                  }}
                  title="Inspector"
                >
                  <PanelRight size={12} />
                  <span className="sidebar-tab-text">Inspector</span>
                  <button
                    type="button"
                    className="sidebar-tab-close-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSidebarTab("inspector");
                    }}
                    title="Close Inspector"
                  >
                    <X size={11} />
                  </button>
                </div>
              )}

              {artifactsTabOpen && (
                <div
                  role="button"
                  tabIndex={0}
                  className={`sidebar-tab ${rightSidebarTab === "artifacts" ? "active" : ""}`}
                  onClick={() => setRightSidebarTab("artifacts")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setRightSidebarTab("artifacts");
                  }}
                  title="Session Artifacts"
                >
                  <FolderOpen size={12} />
                  <span className="sidebar-tab-text">Artifacts</span>
                  {sessionArtifacts.length > 0 && (
                    <span className="sidebar-tab-count">{sessionArtifacts.length}</span>
                  )}
                  <button
                    type="button"
                    className="sidebar-tab-close-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSidebarTab("artifacts");
                    }}
                    title="Close Artifacts"
                  >
                    <X size={11} />
                  </button>
                </div>
              )}

              {terminalTabOpen && (
                <div
                  role="button"
                  tabIndex={0}
                  className={`sidebar-tab ${rightSidebarTab === "terminal" ? "active" : ""}`}
                  onClick={() => setRightSidebarTab("terminal")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setRightSidebarTab("terminal");
                  }}
                  title="Terminal"
                >
                  <Terminal size={12} />
                  <span className="sidebar-tab-text">Terminal</span>
                  <button
                    type="button"
                    className="sidebar-tab-close-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSidebarTab("terminal");
                    }}
                    title="Close Terminal"
                  >
                    <X size={11} />
                  </button>
                </div>
              )}

              {browserTabs.map((tab) => (
                <div
                  key={tab.id}
                  role="button"
                  tabIndex={0}
                  className={`sidebar-tab ${rightSidebarTab === tab.id ? "active" : ""}`}
                  onClick={() => setRightSidebarTab(tab.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setRightSidebarTab(tab.id);
                  }}
                  title={tab.title}
                >
                  <Globe size={12} />
                  <span className="sidebar-tab-text">{tab.title}</span>
                  <button
                    type="button"
                    className="sidebar-tab-close-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSidebarTab(tab.id);
                    }}
                    title={`Close ${tab.title}`}
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}

              {agentBrowserTab.active && (
                <div
                  role="button"
                  tabIndex={0}
                  className={`sidebar-tab ${rightSidebarTab === "agent-browser" ? "active" : ""}`}
                  onClick={() => setRightSidebarTab("agent-browser")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setRightSidebarTab("agent-browser");
                  }}
                  title={`Agent Browser — ${agentBrowserTab.title}`}
                >
                  <Bot size={12} style={{ color: "var(--accent-code, #38bdf8)" }} />
                  <span className="sidebar-tab-text">
                    {agentBrowserTab.title ? `Agent: ${agentBrowserTab.title}` : "Agent Browser"}
                  </span>
                  <button
                    type="button"
                    className="sidebar-tab-close-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeAgentBrowserTab();
                    }}
                    title="Close Agent Browser"
                  >
                    <X size={11} />
                  </button>
                </div>
              )}

              {selectedCanvasFile && (
                <div
                  role="button"
                  tabIndex={0}
                  className={`sidebar-tab ${rightSidebarTab === "artifact" ? "active" : ""}`}
                  onClick={() => setRightSidebarTab("artifact")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setRightSidebarTab("artifact");
                  }}
                  title={selectedCanvasFile}
                >
                  <FileText size={12} />
                  <span className="sidebar-tab-text">{selectedCanvasFile.split("/").pop() || "Artifact"}</span>
                  <button
                    type="button"
                    className="sidebar-tab-close-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSidebarTab("artifact");
                    }}
                    title="Close Artifact"
                  >
                    <X size={11} />
                  </button>
                </div>
              )}

              {memoryTabOpen && (
                <div
                  role="button"
                  tabIndex={0}
                  className={`sidebar-tab ${rightSidebarTab === "memory" ? "active" : ""}`}
                  onClick={() => setRightSidebarTab("memory")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setRightSidebarTab("memory");
                  }}
                  title="Home & Session Memory"
                >
                  <Brain size={12} />
                  <span className="sidebar-tab-text">Memory</span>
                  <button
                    type="button"
                    className="sidebar-tab-close-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSidebarTab("memory");
                    }}
                    title="Close Memory"
                  >
                    <X size={11} />
                  </button>
                </div>
              )}

              {contextTabOpen && (
                <div
                  role="button"
                  tabIndex={0}
                  className={`sidebar-tab ${rightSidebarTab === "context" ? "active" : ""}`}
                  onClick={() => setRightSidebarTab("context")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setRightSidebarTab("context");
                  }}
                  title="Context window"
                >
                  <Gauge size={12} />
                  <span className="sidebar-tab-text">Context</span>
                  <button
                    type="button"
                    className="sidebar-tab-close-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSidebarTab("context");
                    }}
                    title="Close Context"
                  >
                    <X size={11} />
                  </button>
                </div>
              )}

              {appPanels.map((panelAppId) => {
                const meta = getAppPluginMeta(panelAppId);
                if (!meta) return null;
                const tabId = `app:${panelAppId}`;
                return (
                  <div
                    key={tabId}
                    role="button"
                    tabIndex={0}
                    className={`sidebar-tab app-plugin-tab ${rightSidebarTab === tabId ? "active" : ""}`}
                    onClick={() => setRightSidebarTab(tabId)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") setRightSidebarTab(tabId);
                    }}
                    title={`${meta.title} · Home mode`}
                  >
                    <AppPluginIcon appId={panelAppId} size={12} />
                    <span className="sidebar-tab-text">{meta.title}</span>
                    <button
                      type="button"
                      className="sidebar-tab-close-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeSidebarTab(tabId);
                      }}
                      title={`Close ${meta.title}`}
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              })}

              {/* + Add Tab Button with Dropdown */}
              <div className="sidebar-tab-add-wrapper" ref={addTabWrapperRef}>
                <button
                  type="button"
                  className="sidebar-tab-add-btn"
                  ref={addBtnRef}
                  onClick={handleToggleAddMenu}
                  title="Open interface..."
                >
                  <Plus size={13} />
                </button>
                {showAddTabMenu && typeof document !== "undefined" && createPortal(
                  <div
                    className="sidebar-tab-add-menu"
                    style={menuPositionStyle}
                  >
                    <button
                      type="button"
                      className="sidebar-tab-add-item"
                      onClick={() => {
                        setInspectorTabOpen(true);
                        setRightSidebarTab("inspector");
                        setRightSidebarOpen(true);
                        setShowAddTabMenu(false);
                      }}
                    >
                      <PanelRight size={13} />
                      <span>Inspector</span>
                    </button>
                    <button
                      type="button"
                      className="sidebar-tab-add-item"
                      onClick={() => {
                        setArtifactsTabOpen(true);
                        setRightSidebarTab("artifacts");
                        setRightSidebarOpen(true);
                        setShowAddTabMenu(false);
                      }}
                    >
                      <FolderOpen size={13} />
                      <span>Artifacts</span>
                    </button>
                    <button
                      type="button"
                      className="sidebar-tab-add-item"
                      onClick={() => {
                        setTerminalTabOpen(true);
                        setRightSidebarTab("terminal");
                        setRightSidebarOpen(true);
                        setShowAddTabMenu(false);
                      }}
                    >
                      <Terminal size={13} />
                      <span>Terminal</span>
                    </button>
                    <button
                      type="button"
                      className="sidebar-tab-add-item"
                      onClick={() => {
                        addUserBrowserTab();
                      }}
                    >
                      <Globe size={13} />
                      <span>Browser</span>
                    </button>
                    <button
                      type="button"
                      className="sidebar-tab-add-item"
                      onClick={() => {
                        setMemoryTabOpen(true);
                        setRightSidebarTab("memory");
                        setRightSidebarOpen(true);
                        setShowAddTabMenu(false);
                      }}
                    >
                      <Brain size={13} />
                      <span>Memory</span>
                    </button>
                    <button
                      type="button"
                      className="sidebar-tab-add-item"
                      onClick={() => {
                        setContextTabOpen(true);
                        setRightSidebarTab("context");
                        setRightSidebarOpen(true);
                        setShowAddTabMenu(false);
                      }}
                    >
                      <Gauge size={13} />
                      <span>Context</span>
                    </button>
                  </div>,
                  document.body
                )}
              </div>
            </div>

            <div style={{ flex: 1 }} />

            {/* Expand/Collapse sidebar width and Close */}
            <div className="sidebar-tab-actions">
              <button
                type="button"
                className="sidebar-tab-btn"
                onClick={() => setIsSidebarExpanded((prev) => !prev)}
                title={isSidebarExpanded ? "Collapse width" : "Expand width"}
              >
                {isSidebarExpanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              </button>

              <button
                type="button"
                className="sidebar-tab-close"
                onClick={() => setRightSidebarOpen(false)}
                title="Close sidebar"
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {/* Preserved tab panels: keeps mounted views alive across tab switches */}
          <div style={{ display: "flex", flex: 1, minHeight: 0, width: "100%", height: "100%", position: "relative" }}>
            {/* Sidebar Tab 1: Inspector */}
            <div
              style={{
                display: rightSidebarTab === "inspector" ? "flex" : "none",
                flex: 1,
                minHeight: 0,
                width: "100%",
                height: "100%",
              }}
            >
              <CodeInspectorSidebar
                tasks={inspectorTasks}
                goals={inspectorGoals}
                onOpenTerminal={() => {
                  setTerminalTabOpen(true);
                  setRightSidebarTab("terminal");
                }}
                onOpenBrowser={() => {
                  addUserBrowserTab();
                }}
                onOpenMemory={() => {
                  setMemoryTabOpen(true);
                  setRightSidebarTab("memory");
                }}
                onOpenArtifacts={() => {
                  setArtifactsTabOpen(true);
                  setRightSidebarTab("artifacts");
                  setRightSidebarOpen(true);
                }}
                onOpenContext={() => {
                  setContextTabOpen(true);
                  setRightSidebarTab("context");
                  setRightSidebarOpen(true);
                }}
                artifactsCount={sessionArtifacts.length}
                onNavigateUrl={(url) => {
                  addUserBrowserTab(url);
                }}
                onOpenAllDaemons={() => onOpenAllDaemons?.()}
              />
            </div>

            {/* Sidebar Tab: Session Artifacts */}
            {artifactsTabOpen && (
              <div
                style={{
                  display: rightSidebarTab === "artifacts" ? "flex" : "none",
                  flex: 1,
                  minHeight: 0,
                  width: "100%",
                  height: "100%",
                }}
              >
                <HomeArtifactsPanel
                  artifacts={sessionArtifacts}
                  selectedPath={selectedCanvasFile}
                  sessionTitle={sessionTitle}
                  running={running}
                  onSelectArtifact={(artifactPath) => {
                    setSelectedCanvasFile(artifactPath);
                    setRightSidebarTab("artifact");
                    setRightSidebarOpen(true);
                  }}
                  onDownloadArtifact={(artifactPath) => onDownloadFile?.(artifactPath)}
                  onOpenExternal={(artifactPath) => {
                    void api?.openHomeFile?.(artifactPath);
                  }}
                  onRefresh={onRefreshSessionFiles}
                />
              </div>
            )}

            {/* Sidebar Tab 2: Terminal */}
            {terminalTabOpen && (
              <div
                style={{
                  display: rightSidebarTab === "terminal" ? "flex" : "none",
                  flex: 1,
                  minHeight: 0,
                  width: "100%",
                  height: "100%",
                  overflow: "hidden",
                }}
              >
                <Suspense fallback={<div className="empty-pane">Loading terminal…</div>}>
                  <XTermView isVisible={rightSidebarTab === "terminal"} />
                </Suspense>
              </div>
            )}

            {/* Sidebar Tab: User Browser Tabs */}
            {browserTabs.map((tab) => (
              <div
                key={tab.id}
                style={{
                  display: rightSidebarTab === tab.id ? "flex" : "none",
                  flexDirection: "column",
                  flex: 1,
                  minHeight: 0,
                  width: "100%",
                  height: "100%",
                  position: "relative",
                }}
              >
                <SidebarBrowser
                  sessionId={activeSessionId || null}
                  browserScope="home"
                  tabId={tab.id}
                  initialUrl={tab.url}
                  hideTabBar={true}
                  isAgentOnly={false}
                  onSendToAgent={(prompt) => submit(prompt)}
                  onTitleChange={(title, url) => {
                    setBrowserTabs((prev) =>
                      prev.map((t) => (t.id === tab.id ? { ...t, title: title || t.title, url: url || t.url } : t))
                    );
                  }}
                />
              </div>
            ))}

            {/* Sidebar Tab: Agent Browser (controlled by agent) */}
            {agentBrowserTab.active && (
              <div
                key="home-agent-browser-panel"
                style={{
                  display: rightSidebarTab === "agent-browser" ? "flex" : "none",
                  flexDirection: "column",
                  flex: 1,
                  minHeight: 0,
                  width: "100%",
                  height: "100%",
                  position: "relative",
                }}
              >
                <SidebarBrowser
                  sessionId={activeSessionId || null}
                  browserScope="home"
                  tabId="agent-browser"
                  initialUrl={agentBrowserTab.url}
                  hideTabBar={true}
                  isAgentOnly={true}
                  onSendToAgent={(prompt) => submit(prompt)}
                  onTitleChange={(title, url) => {
                    setAgentBrowserTab((prev) => ({
                      ...prev,
                      title: title || prev.title,
                      url: url || prev.url,
                    }));
                  }}
                />
              </div>
            )}

            {/* Sidebar Tab: Artifact Preview */}
            {selectedCanvasFile && (
              <div
                style={{
                  display: rightSidebarTab === "artifact" ? "flex" : "none",
                  flex: 1,
                  minHeight: 0,
                  width: "100%",
                  height: "100%",
                }}
              >
                <Suspense fallback={null}>
                  <HomeCanvasDrawer
                    filePath={selectedCanvasFile}
                    sessionId={activeSessionId}
                    scope="home"
                    width="100%"
                    isExpanded={isSidebarExpanded}
                    onToggleExpand={() => setIsSidebarExpanded((prev) => !prev)}
                    refreshToken={running ? "running" : `${messages.length}`}
                    onClose={() => {
                      closeSidebarTab("artifact");
                    }}
                    onDownload={(path: string) => onDownloadFile?.(path)}
                    onRefine={(prompt: string) => submit(prompt)}
                  />
                </Suspense>
              </div>
            )}

            {/* Sidebar Tab: Memory */}
            {memoryTabOpen && (
              <div
                style={{
                  display: rightSidebarTab === "memory" ? "flex" : "none",
                  flexDirection: "column",
                  flex: 1,
                  minHeight: 0,
                  width: "100%",
                  height: "100%",
                  overflowY: "auto",
                }}
              >
                <MemoryView
                  project={{
                    id: "home",
                    name: "Home",
                    root: "",
                    facts: homeMemory,
                    memory: homeMemory,
                    createdAt: "",
                    updatedAt: "",
                    sessions: [],
                  }}
                  session={activeSession}
                  onRemoveFact={handleRemoveHomeFact}
                  onClearSessionMemory={() => onClearSessionMemory?.()}
                />
              </div>
            )}

            {/* Sidebar Tab: Context window */}
            {contextTabOpen && (
              <div
                style={{
                  display: rightSidebarTab === "context" ? "flex" : "none",
                  flexDirection: "column",
                  flex: 1,
                  minHeight: 0,
                  width: "100%",
                  height: "100%",
                  overflow: "hidden",
                }}
              >
                <ContextPanel
                  contextUsage={contextUsage}
                  sessionUsage={sessionUsage}
                  activeSession={activeSession}
                  activeSessionId={activeSessionId || activeSession?.id}
                  providerId={selectedProviderId}
                  model={selectedModel}
                  providers={providers}
                  definitions={definitions}
                  running={running}
                  onCompacted={onRefreshActiveSession}
                />
              </div>
            )}

            {/* Sidebar Tabs: App plugin workspaces (Home mode) */}
            {appPanels.map((panelAppId) => {
              const meta = getAppPluginMeta(panelAppId);
              if (!meta) return null;
              const tabId = `app:${panelAppId}`;
              return (
                <div
                  key={tabId}
                  className="app-panel-tab-host"
                  style={{
                    display: rightSidebarTab === tabId ? "flex" : "none",
                    flexDirection: "column",
                    flex: 1,
                    minHeight: 0,
                    width: "100%",
                    height: "100%",
                    overflow: "hidden",
                  }}
                >
                  <AppPluginPanel
                    appId={panelAppId}
                    mode="home"
                    sessionId={appPanelSessionId || activeSessionId || "default"}
                    workspaceFiles={homeFiles}
                    onCloseTab={() => closeSidebarTab(tabId)}
                  />
                </div>
              );
            })}
          </div>
        </aside>
      )}
      </div>
      <VoiceModeOverlay
        open={voiceModeOpen}
        onClose={() => setVoiceModeOpen(false)}
        running={running}
        latestAssistantText={
          [...messages].reverse().find((m) => m.role === "assistant" && m.text?.trim())?.text || ""
        }
        selectedProviderId={selectedProviderId}
        onSendTranscript={(spoken) => submit(spoken, toolMode)}
      />
    </div>
  );
}

export default HomeView;
