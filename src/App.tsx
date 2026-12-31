import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookOpen, Check, ChevronDown, ChevronRight, Code2, Copy, Download, FileCode2, FileText,
  Folder, FolderOpen, GitBranch, GitFork, Home, Sparkles, X, Globe, Bot,
  MessageSquare, MoreHorizontal, MoreVertical, PanelLeft, PanelRight, Pencil, Pin, PinOff, Plus, RefreshCw, Search,
  Terminal, Trash2, SlidersHorizontal, Database, Cpu, Brain, Command, TriangleAlert, AppWindow, CheckCircle2,
  Maximize2, Minimize2, CalendarClock, Puzzle, Gauge
} from "lucide-react";
import { WindowControls } from "./components/common/WindowControls.js";
import { ConfirmModal } from "./modals/ConfirmModal.js";
import { ErrorBoundary } from "./components/common/ErrorBoundary.js";
import { ProviderModal } from "./modals/ProviderModal.js";
import { McpModal } from "./modals/McpModal.js";
import { SkillsModal } from "./modals/SkillsModal.js";
import { SettingsModal } from "./modals/SettingsModal.js";
import { PluginMarketplacePage } from "./modals/PluginMarketplacePage.js";
import { AppPluginPanel } from "./components/apps/AppPluginPanel.js";
import { AppPluginIcon } from "./components/apps/AppPluginIcon.js";
import { getAppPluginMeta } from "./utils/appPlugins.js";
import { CommandPalette } from "./components/ui/CommandPalette.js";
import { SidebarContextMenu, type SidebarMenuItem } from "./components/ui/SidebarContextMenu.js";
import { DaemonsModal } from "./components/daemons/DaemonsModal.js";
import { ScheduledJobsModal } from "./components/scheduler/ScheduledJobsModal.js";
import { ChannelsModal } from "./components/scheduler/ChannelsModal.js";
import { ProjectRulesModal } from "./components/rules/ProjectRulesModal.js";
import { CodeInspectorSidebar } from "./components/code/CodeInspectorSidebar.js";
import { CodeFilesPanel } from "./components/code/CodeFilesPanel.js";
import { CodeOverviewCard } from "./components/code/CodeOverviewCard.js";
import { isKnownBinaryFile } from "./utils/binaryFiles.js";
import { extractLatestPlan } from "./components/chat/SlidingPlanDrawer.js";
import { buildInspectorGoals, buildInspectorTasks } from "./utils/inspector.js";
const MonacoDiffModal = lazy(() => import("./components/diff/MonacoDiffModal.js").then((module) => ({ default: module.MonacoDiffModal })));
const FilePreviewModal = lazy(() => import("./components/home/FilePreviewModal.js").then((module) => ({ default: module.FilePreviewModal })));
const AttachmentPreviewModal = lazy(() => import("./components/home/AttachmentPreviewModal.js").then((module) => ({ default: module.AttachmentPreviewModal })));
const ArtifactViewer = lazy(() => import("./components/artifacts/ArtifactViewer.js").then((module) => ({ default: module.ArtifactViewer })));
import { SidebarBrowser } from "./components/browser/SidebarBrowser.js";
import { AgentBrowserHost } from "./components/browser/AgentBrowserHost.js";
import { VaultPromptHost } from "./components/vault/VaultPromptHost.js";
import { ContextPanel } from "./components/context/ContextPanel.js";
const XTermView = lazy(() => import("./components/terminal/XTermView.js").then((module) => ({ default: module.XTermView })));
import { VisualFullscreenLayer } from "./components/common/VisualFullscreen.js";
import { AgentView } from "./views/AgentView.js";
const HomeView = lazy(() => import("./views/HomeView.js").then((module) => ({ default: module.HomeView })));
const HomeCanvasDrawer = lazy(() => import("./components/home/HomeCanvasDrawer.js").then((module) => ({ default: module.HomeCanvasDrawer })));
const NotebookView = lazy(() => import("./views/NotebookView.js").then((module) => ({ default: module.NotebookView })));
const MonacoEditorView = lazy(() => import("./components/editor/MonacoEditorView.js").then((module) => ({ default: module.MonacoEditorView })));
import { useNotebookController } from "./state/useNotebookController.js";
import { useHomeController } from "./state/useHomeController.js";
const DiffView = lazy(() => import("./views/DiffView.js").then((module) => ({ default: module.DiffView })));
import { MemoryView } from "./views/MemoryView.js";
import { useAppController, sortSessionsByUpdatedAt } from "./state/useAppController.js";
import { getStoredThemeId, isThemeLight } from "./state/theme.js";
import { getSessionUsage, getSessionContextUsage, fileIcon } from "./utils/format.js";
import { resolveWorkspaceArtifactPath } from "./utils/deliverables.js";
import type { ChatAttachment, ProjectRecord, SessionRecord, UpdaterState, FileEntry, SupervisorConfig } from "./types.js";

function groupHomeSessions(sessions: SessionRecord[]): Array<{ label: string; sessions: SessionRecord[] }> {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = 86_400_000;
  const buckets: Array<{ label: string; sessions: SessionRecord[] }> = [
    { label: "Today", sessions: [] },
    { label: "Yesterday", sessions: [] },
    { label: "Previous 7 days", sessions: [] },
    { label: "Older", sessions: [] },
  ];
  for (const session of [...sessions].sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))) {
    const t = Date.parse(session.updatedAt || session.createdAt || "") || 0;
    if (t >= startOfToday) buckets[0].sessions.push(session);
    else if (t >= startOfToday - day) buckets[1].sessions.push(session);
    else if (t >= startOfToday - 7 * day) buckets[2].sessions.push(session);
    else buckets[3].sessions.push(session);
  }
  return buckets.filter((b) => b.sessions.length > 0);
}

/* Codex-style relative label for the Task list ("8m", "3h", "2d", "1w"). */
function relativeTime(iso?: string): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const minutes = Math.round((Date.now() - t) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.round(days / 7);
  if (weeks < 5) return `${weeks}w`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function App() {
  const {
    projects,
    activeProject,
    sessions,
    activeSession,
    providers,
    providerDefinitions,
    selectedProviderId,
    selectedModel,
    selectedEffort,
    files,
    expandedFolders,
    gitBranch,
    activeFile,
    openFiles,
    fileContent,
    setFileContent,
    dirty,
    dirtyFiles,
    diff,
    draft,
    setDraft,
    streamingText,
    liveEvents,
    view,
    setView,
    mode,
    setMode,
    running,
    runStartedAt,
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
    rulesEnabled,
    setRulesEnabled,
    setSkillsEnabled,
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
    installedSkills,
    refreshSkills,
    refreshSessions,
    showDaemonsModal,
    setShowDaemonsModal,
    inspectDiffFile,
    setInspectDiffFile,
    selectedProvider,
    currentMessages,
    visibleFiles,
    area,
    enterHome,
    enterCode,
    enterNotebook,
    setArea,
    activateProject,
    deleteProjectById,
    deleteProjectSession,
    openProjectFromDialog,
    createSession,
    activateSession,
    refreshActiveSession,
    deleteActiveSession,
    renameSession,
    gitStatus,
    openFile,
    closeFile,
    saveFile,
    refreshWorktreeStatus,
    createWorktreeForActiveSession,
    workspacePreviewPath,
    setWorkspacePreviewPath,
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
    branches,
    revealLocation,
    openFileAtLine,
    isolateWorktree,
    setIsolateWorktree,
    steerSession,
    runningSessionIds,
    liveEventsBySession,
    undoRun,
    undoLatest,
    canUndo,
    undoing,
    switchModel,
    switchEffort,
    handleProvidersChange,
    removeProjectFact,
    clearSessionMemory,
    submit,
    stopAgent,
    truncateSession,
    forkSession,
    switchSessionBranch,
    recordMessageFeedback,
    setActiveFile,
    setOpenFiles,
  } = useAppController();

  const api = window.nexus;
  const sortedSessions = useMemo(() => sortSessionsByUpdatedAt(sessions), [sessions]);
  // Codex-style sidebar: every opened project listed with its own sessions.
  const [projectSessions, setProjectSessions] = useState<Record<string, SessionRecord[]>>({});
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(new Set());
  // Codex-style Task list: search filter + "Show more" on long session lists.
  const [taskSearch, setTaskSearch] = useState<string | null>(null);
  const [fullyShownProjects, setFullyShownProjects] = useState<Set<string>>(new Set());

  // Lazily load sessions for each project (the controller only keeps the
  // active project's sessions in `sessions`).
  useEffect(() => {
    if (area !== "code") return;
    const missing = projects.filter((p) => !projectSessions[p.id]);
    if (!missing.length) return;
    let cancelled = false;
    for (const p of missing) {
      api
        .listSessions(p.id)
        .then((list) => {
          if (cancelled) return;
          setProjectSessions((prev) => ({ ...prev, [p.id]: sortSessionsByUpdatedAt(list as unknown as SessionRecord[]) }));
        })
        .catch(() => {
          if (cancelled) return;
          setProjectSessions((prev) => ({ ...prev, [p.id]: [] }));
        });
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [area, projects]);

  // Keep the active project's block in sync with the authoritative `sessions`.
  useEffect(() => {
    if (activeProject) {
      setProjectSessions((prev) => ({ ...prev, [activeProject.id]: sortedSessions }));
    }
  }, [activeProject?.id, sortedSessions]);

  // The active project starts expanded.
  useEffect(() => {
    if (activeProject) {
      setExpandedProjects((prev) => (prev.has(activeProject.id) ? prev : new Set(prev).add(activeProject.id)));
    }
  }, [activeProject?.id]);

  const toggleProjectExpanded = (id: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else {
        next.add(id);
        if (!projectSessions[id] && typeof api?.listSessions === "function") {
          api
            .listSessions(id)
            .then((list) => {
              setProjectSessions((p) => ({ ...p, [id]: sortSessionsByUpdatedAt(list as unknown as SessionRecord[]) }));
            })
            .catch(() => {
              setProjectSessions((p) => ({ ...p, [id]: [] }));
            });
        }
      }
      return next;
    });
  };

  const toggleProjectFullyShown = (id: string) => {
    setFullyShownProjects((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openProjectSession = async (projectId: string, sessionId: string) => {
    if (activeProject?.id !== projectId) {
      await activateProject(projectId, sessionId);
    } else {
      await activateSession(sessionId);
    }
    setCodeMainTab("agent");
  };

  const handleDeleteProject = (projectId: string) => {
    deleteProjectById(projectId, (id) => {
      setProjectSessions((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setExpandedProjects((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    });
  };

  const handleDeleteSession = (projectId: string, sessionId: string) => {
    deleteProjectSession(projectId, sessionId, (pid, sid) => {
      setProjectSessions((prev) => {
        const currentList = prev[pid];
        if (!currentList) return prev;
        return {
          ...prev,
          [pid]: currentList.filter((s) => s.id !== sid),
        };
      });
    });
  };
  const home = useHomeController();
  const notebook = useNotebookController(area === "notebook");

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [searchFilter, setSearchFilter] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [showScheduledJobs, setShowScheduledJobs] = useState(false);
  const [showChannels, setShowChannels] = useState(false);
  const [showMarketplace, setShowMarketplace] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] = useState<string | undefined>(undefined);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [attachmentPreview, setAttachmentPreview] = useState<ChatAttachment | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingSessionProjectId, setEditingSessionProjectId] = useState<string | null>(null);
  const [editingSessionTitle, setEditingSessionTitle] = useState("");
  const [pinnedProjectIds, setPinnedProjectIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem("nexus_pinned_projects");
      const parsed = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : []);
    } catch {
      return new Set();
    }
  });
  const [pinnedSessionIds, setPinnedSessionIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem("nexus_pinned_sessions");
      const parsed = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : []);
    } catch {
      return new Set();
    }
  });
  const [sidebarMenu, setSidebarMenu] = useState<
    | { kind: "project"; project: ProjectRecord; anchorRect: DOMRect }
    | { kind: "session"; project: ProjectRecord; session: SessionRecord; anchorRect: DOMRect }
    | null
  >(null);

  const togglePinProject = useCallback((projectId: string) => {
    setPinnedProjectIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      try {
        localStorage.setItem("nexus_pinned_projects", JSON.stringify([...next]));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const togglePinSession = useCallback((sessionId: string) => {
    setPinnedSessionIds((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      try {
        localStorage.setItem("nexus_pinned_sessions", JSON.stringify([...next]));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const copySidebarText = useCallback((value: string) => {
    if (!value) return;
    void navigator.clipboard?.writeText(value).catch(() => {});
  }, []);

  const handleCreateProjectSession = useCallback(
    async (projectId: string) => {
      setExpandedProjects((prev) => (prev.has(projectId) ? prev : new Set(prev).add(projectId)));
      const sess = await createSession(projectId);
      if (sess) {
        setProjectSessions((prev) => {
          const existing = prev[projectId] || [];
          const withoutDup = existing.filter((item) => item.id !== sess.id);
          return { ...prev, [projectId]: sortSessionsByUpdatedAt([sess, ...withoutDup]) };
        });
      }
      setCodeMainTab("agent");
    },
    [createSession]
  );

  const handleForkProjectSession = useCallback(
    async (projectId: string, session: SessionRecord) => {
      if (typeof api?.forkSession !== "function") return;
      try {
        const forked = await api.forkSession(projectId, session.id, session.messages?.length ?? 0);
        if (!forked) return;
        setProjectSessions((prev) => {
          const existing = prev[projectId] || [];
          return { ...prev, [projectId]: sortSessionsByUpdatedAt([forked, ...existing]) };
        });
        await openProjectSession(projectId, forked.id);
      } catch (err) {
        console.error("Failed to fork session", err);
      }
    },
    [api, openProjectSession]
  );

  const orderedProjects = useMemo(() => {
    if (pinnedProjectIds.size === 0) return projects;
    const pinned: ProjectRecord[] = [];
    const rest: ProjectRecord[] = [];
    for (const p of projects) {
      if (pinnedProjectIds.has(p.id)) pinned.push(p);
      else rest.push(p);
    }
    return [...pinned, ...rest];
  }, [projects, pinnedProjectIds]);
  const [currentThemeId, setCurrentThemeId] = useState(() => getStoredThemeId());

  useEffect(() => {
    const handleThemeChange = (e: Event) => {
      const customEvent = e as CustomEvent<{ id: string; isLight: boolean }>;
      if (customEvent.detail?.id) {
        setCurrentThemeId(customEvent.detail.id);
      }
    };
    window.addEventListener("nexus-theme-change", handleThemeChange);
    return () => window.removeEventListener("nexus-theme-change", handleThemeChange);
  }, []);

  // Background scheduled runs and channel (gateway) runs create sessions in
  // the main process (Code or Home); refresh both sidebars when one finishes
  // so new sessions appear unprompted.
  const refreshSessionsRef = useRef(refreshSessions);
  refreshSessionsRef.current = refreshSessions;
  const refreshHomeSessionsRef = useRef(home.refreshSessions);
  refreshHomeSessionsRef.current = home.refreshSessions;
  useEffect(() => {
    const refreshAll = () => {
      void refreshSessionsRef.current();
      void refreshHomeSessionsRef.current?.();
    };
    const offScheduler = window.nexus?.onSchedulerRunFinished?.(refreshAll);
    const offGateway = window.nexus?.onGatewayRunFinished?.(refreshAll);
    return () => {
      offScheduler?.();
      offGateway?.();
    };
  }, []);

  const isLightTheme = isThemeLight(currentThemeId);
  const [codeMainTab, setCodeMainTab] = useState<"agent" | "editor" | "diff" | "terminal" | "browser" | "memory">("agent");
  const [codeSelectedArtifact, setCodeSelectedArtifact] = useState<string | null>(null);
  const [codeSidebarExpanded, setCodeSidebarExpanded] = useState(false);
  const [codeBrowserTabs, setCodeBrowserTabs] = useState<Array<{ id: string; url: string; title: string }>>([]);
  const [agentBrowserTab, setAgentBrowserTab] = useState<{ active: boolean; url: string; title: string }>({
    active: false,
    url: "about:blank",
    title: "Agent",
  });

  const [codeRightSidebarWidth, setCodeRightSidebarWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem("nexus_code_right_sidebar_width");
      if (saved) {
        const parsed = parseInt(saved, 10);
        if (!isNaN(parsed) && parsed >= 320 && parsed <= 1600) return parsed;
      }
    } catch {
      // ignore
    }
    return 480;
  });
  const [isResizingCodeRightSidebar, setIsResizingCodeRightSidebar] = useState(false);

  const handleCodeResizePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsResizingCodeRightSidebar(true);
    document.body.classList.add("sidebar-resizing-active");

    const startX = e.clientX;
    const startWidth = codeRightSidebarWidth;

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const delta = startX - moveEvent.clientX;
      const maxWidth = Math.max(340, Math.floor(window.innerWidth * 0.85));
      const nextWidth = Math.max(320, Math.min(maxWidth, startWidth + delta));
      setCodeRightSidebarWidth(nextWidth);
    };

    const handlePointerUp = (upEvent: PointerEvent) => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
      document.body.classList.remove("sidebar-resizing-active");
      setIsResizingCodeRightSidebar(false);
      const delta = startX - upEvent.clientX;
      const maxWidth = Math.max(340, Math.floor(window.innerWidth * 0.85));
      const finalWidth = Math.max(320, Math.min(maxWidth, startWidth + delta));
      try {
        localStorage.setItem("nexus_code_right_sidebar_width", String(finalWidth));
      } catch {
        // ignore
      }
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
  }, [codeRightSidebarWidth]);
  const [codeRightSidebarOpen, setCodeRightSidebarOpen] = useState(false);
  const [codeRightSidebarTab, setCodeRightSidebarTab] = useState<string>("inspector");
  const [inspectorTabOpen, setInspectorTabOpen] = useState(true);
  const [filesTabOpen, setFilesTabOpen] = useState(true);
  const [filesTreeCollapsed, setFilesTreeCollapsed] = useState(false);
  const [diffTabOpen, setDiffTabOpen] = useState(false);
  const [terminalTabOpen, setTerminalTabOpen] = useState(false);
  const [memoryTabOpen, setMemoryTabOpen] = useState(false);
  const [contextTabOpen, setContextTabOpen] = useState(true);
  const [appPanelsByMode, setAppPanelsByMode] = useState<{
    home: string[];
    code: string[];
    notebook: string[];
  }>({ home: [], code: [], notebook: [] });
  const [homeAppPanelRequest, setHomeAppPanelRequest] = useState<{ appId: string; token: number } | null>(null);
  const [notebookAppTab, setNotebookAppTab] = useState<string>("");
  const [showAddTabMenu, setShowAddTabMenu] = useState(false);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const addBtnRef = useRef<HTMLButtonElement | null>(null);
  const addTabWrapperRef = useRef<HTMLDivElement | null>(null);
  const [menuPositionStyle, setMenuPositionStyle] = useState<React.CSSProperties>({});

  // App plugin workspaces (Marketplace → Apps → Open): each plugin runs in the
  // modes configured for it (Home / Code / Notebook). Open routes to the
  // plugin's configured mode (current mode when allowed, else its first mode)
  // and focuses that mode's right-sidebar workspace.
  const openAppPanel = useCallback(
    (appId: string, modes?: string[]) => {
      const meta = getAppPluginMeta(appId);
      if (!meta) return false;
      type PanelMode = "home" | "code" | "notebook";
      const validModes = (modes && modes.length ? modes : ["home", "code", "notebook"])
        .filter((mode): mode is PanelMode => mode === "home" || mode === "code" || mode === "notebook");
      const configured: PanelMode[] = validModes.length ? validModes : ["home", "code", "notebook"];
      const currentArea: PanelMode = area === "home" || area === "code" || area === "notebook" ? area : "home";
      const targetMode: PanelMode = configured.includes(currentArea) ? currentArea : configured[0];
      setAppPanelsByMode((prev) =>
        prev[targetMode].includes(appId)
          ? prev
          : { ...prev, [targetMode]: [...prev[targetMode], appId] }
      );
      if (targetMode === "code") {
        setCodeRightSidebarOpen(true);
        setCodeRightSidebarTab(`app:${appId}`);
        if (area !== "code") void enterCode();
        if (!activeSession && activeProject) void createSession();
      } else if (targetMode === "home") {
        setHomeAppPanelRequest({ appId, token: Date.now() + Math.random() });
        if (area !== "home") setArea("home");
      } else {
        setNotebookAppTab(`app:${appId}`);
        if (area !== "notebook") setArea("notebook");
      }
      return true;
    },
    [area, activeSession, activeProject, enterCode, createSession, setArea]
  );

  // Agent-first plugin usage (Marketplace → Apps → "Use with agent"): route
  // straight into the agent composer in the app's configured mode with a
  // starter prompt — the agent drives the app itself (automate_app / MCP
  // tools / the built-in Browser) instead of opening it externally.
  const useAppWithAgent = useCallback(
    (appId: string, appName: string, modes?: string[]) => {
      type PanelMode = "home" | "code" | "notebook";
      const validModes = (modes && modes.length ? modes : ["home", "code", "notebook"]).filter(
        (mode): mode is PanelMode => mode === "home" || mode === "code" || mode === "notebook"
      );
      const configured: PanelMode[] = validModes.length ? validModes : ["home", "code", "notebook"];
      const currentArea: PanelMode = area === "home" || area === "code" || area === "notebook" ? area : "home";
      const targetMode: PanelMode = configured.includes(currentArea) ? currentArea : configured[0];
      const starter = `Use ${appName} to `;
      setShowMarketplace(false);
      if (targetMode === "code") {
        if (area !== "code") void enterCode();
        setDraft(starter);
      } else if (targetMode === "notebook") {
        if (area !== "notebook") setArea("notebook");
        notebook.setDraft(starter);
      } else {
        if (area !== "home") setArea("home");
        home.setDraft(starter);
      }
      void appId;
    },
    [area, enterCode, home, notebook, setArea, setDraft]
  );

  const removeAppPanelFromMode = useCallback((mode: "home" | "code" | "notebook", appId: string) => {
    setAppPanelsByMode((prev) => ({ ...prev, [mode]: prev[mode].filter((id) => id !== appId) }));
  }, []);

  const closeCodeAppPanel = useCallback(
    (appId: string) => {
      const tabId = `app:${appId}`;
      const remaining = appPanelsByMode.code.filter((id) => id !== appId);
      setAppPanelsByMode((prev) => ({ ...prev, code: prev.code.filter((id) => id !== appId) }));
      if (codeRightSidebarTab !== tabId) return;
      if (remaining.length > 0) {
        setCodeRightSidebarTab(`app:${remaining[remaining.length - 1]}`);
      } else if (filesTabOpen) {
        setCodeRightSidebarTab("files");
      } else if (diffTabOpen) {
        setCodeRightSidebarTab("diff");
      } else if (terminalTabOpen) {
        setCodeRightSidebarTab("terminal");
      } else if (inspectorTabOpen) {
        setCodeRightSidebarTab("inspector");
      } else if (contextTabOpen) {
        setCodeRightSidebarTab("context");
      } else if (memoryTabOpen) {
        setCodeRightSidebarTab("memory");
      } else if (codeSelectedArtifact) {
        setCodeRightSidebarTab("artifact");
      } else if (codeBrowserTabs.length > 0) {
        setCodeRightSidebarTab(codeBrowserTabs[codeBrowserTabs.length - 1].id);
      } else {
        setCodeRightSidebarOpen(false);
      }
    },
    [
      appPanelsByMode.code,
      codeRightSidebarTab,
      filesTabOpen,
      diffTabOpen,
      terminalTabOpen,
      inspectorTabOpen,
      contextTabOpen,
      memoryTabOpen,
      codeSelectedArtifact,
      codeBrowserTabs,
    ]
  );

  const closeNotebookAppPanel = useCallback(
    (appId: string) => {
      const tabId = `app:${appId}`;
      const remaining = appPanelsByMode.notebook.filter((id) => id !== appId);
      setAppPanelsByMode((prev) => ({ ...prev, notebook: prev.notebook.filter((id) => id !== appId) }));
      if (notebookAppTab === tabId) {
        setNotebookAppTab(remaining.length ? `app:${remaining[remaining.length - 1]}` : "");
      }
    },
    [appPanelsByMode.notebook, notebookAppTab]
  );

  const activeNotebookAppTab = (() => {
    const list = appPanelsByMode.notebook;
    if (!list.length) return "";
    if (notebookAppTab.startsWith("app:") && list.includes(notebookAppTab.slice(4))) return notebookAppTab;
    return `app:${list[0]}`;
  })();

  // When a plugin's configured modes change in Marketplace → Apps, drop that
  // plugin's open workspace from modes it is no longer enabled for.
  useEffect(() => {
    const handler = (event: Event) => {
      const list = (event as CustomEvent).detail;
      if (!Array.isArray(list)) return;
      const modesById = new Map<string, string[]>();
      for (const entry of list) {
        if (entry && typeof entry.id === "string") {
          modesById.set(entry.id, Array.isArray(entry.modes) ? entry.modes.map((mode: unknown) => String(mode)) : []);
        }
      }
      setAppPanelsByMode((prev) => {
        const next = { home: [...prev.home], code: [...prev.code], notebook: [...prev.notebook] };
        let changed = false;
        for (const mode of ["home", "code", "notebook"] as const) {
          next[mode] = next[mode].filter((appId) => {
            const modes = modesById.get(appId);
            const allowed = !modes || modes.length === 0 || modes.includes(mode);
            if (!allowed) changed = true;
            return allowed;
          });
        }
        return changed ? next : prev;
      });
    };
    window.addEventListener("nexus:app-plugin-modes-changed", handler);
    return () => window.removeEventListener("nexus:app-plugin-modes-changed", handler);
  }, []);

  // If the active Code app panel was removed (tab closed or mode disabled),
  // fall back to another open tab or close the sidebar.
  useEffect(() => {
    if (!codeRightSidebarTab.startsWith("app:")) return;
    const appId = codeRightSidebarTab.slice(4);
    if (appPanelsByMode.code.includes(appId)) return;
    const remaining = appPanelsByMode.code;
    if (remaining.length > 0) {
      setCodeRightSidebarTab(`app:${remaining[remaining.length - 1]}`);
    } else if (filesTabOpen) {
      setCodeRightSidebarTab("files");
    } else if (diffTabOpen) {
      setCodeRightSidebarTab("diff");
    } else if (terminalTabOpen) {
      setCodeRightSidebarTab("terminal");
    } else if (inspectorTabOpen) {
      setCodeRightSidebarTab("inspector");
    } else if (contextTabOpen) {
      setCodeRightSidebarTab("context");
    } else if (memoryTabOpen) {
      setCodeRightSidebarTab("memory");
    } else if (codeSelectedArtifact) {
      setCodeRightSidebarTab("artifact");
    } else if (codeBrowserTabs.length > 0) {
      setCodeRightSidebarTab(codeBrowserTabs[codeBrowserTabs.length - 1].id);
    } else {
      setCodeRightSidebarOpen(false);
    }
  }, [
    appPanelsByMode.code,
    codeRightSidebarTab,
    filesTabOpen,
    diffTabOpen,
    terminalTabOpen,
    inspectorTabOpen,
    contextTabOpen,
    memoryTabOpen,
    codeSelectedArtifact,
    codeBrowserTabs,
  ]);

  // When an agent MCP tool opens/selects a document, focus the matching app
  // panel in the mode the agent ran in (payload.mode) or the current mode.
  useEffect(() => {
    if (typeof api?.onAppResourcesChanged !== "function") return;
    const off = api.onAppResourcesChanged((payload) => {
      if (!payload?.openPanel || !payload.appId) return;
      if (!getAppPluginMeta(payload.appId)) return;
      const payloadMode =
        payload.mode === "home" || payload.mode === "code" || payload.mode === "notebook"
          ? payload.mode
          : undefined;
      openAppPanel(payload.appId, payloadMode ? [payloadMode] : undefined);
    });
    return () => {
      if (typeof off === "function") off();
    };
  }, [api, openAppPanel]);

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

  const workspaceFileCount = useMemo(
    () =>
      files.filter(
        (entry) =>
          entry.kind === "file" &&
          !entry.path.startsWith(".nexus/") &&
          !entry.path.startsWith(".deepagents/") &&
          entry.path !== ".nexus" &&
          entry.path !== ".deepagents"
      ).length,
    [files]
  );

  const ensureFilesSplitWidth = useCallback(() => {
    setCodeRightSidebarWidth((curr) => {
      if (curr >= 680) return curr;
      const next = Math.max(680, Math.min(Math.floor(window.innerWidth * 0.52), 720));
      try {
        localStorage.setItem("nexus_code_right_sidebar_width", String(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const handleOpenCodeFile = useCallback(
    (filePath: string) => {
      void openFile(filePath);
      if (!isKnownBinaryFile(filePath)) {
        setFilesTabOpen(true);
        setCodeRightSidebarOpen(true);
        setCodeRightSidebarTab("files");
        if (!codeSidebarExpanded) ensureFilesSplitWidth();
      }
    },
    [openFile, codeSidebarExpanded, ensureFilesSplitWidth]
  );

  const handleCloseOpenFile = useCallback(
    (filePath: string) => {
      const remaining = openFiles.filter((f) => f !== filePath);
      closeFile(filePath);
      if (activeFile === filePath) {
        const fallback = remaining[remaining.length - 1] || "";
        if (fallback) void openFile(fallback);
        else setActiveFile("");
      }
    },
    [openFiles, activeFile, closeFile, openFile, setActiveFile]
  );

  const diffTotals = useMemo(() => {
    return (diff || []).reduce(
      (acc, file) => ({
        add: acc.add + (file.additions || 0),
        del: acc.del + (file.deletions || 0),
      }),
      { add: 0, del: 0 }
    );
  }, [diff]);

  useEffect(() => {
    if (diff.length > 0) {
      setDiffTabOpen(true);
    }
  }, [diff.length]);

  // Scroll active tab into view whenever codeRightSidebarTab or activeFile changes
  useEffect(() => {
    const activeEl = tabsScrollRef.current?.querySelector(".sidebar-tab.active");
    if (activeEl) {
      activeEl.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    }
  }, [codeRightSidebarTab, activeFile]);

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
    const newTab = {
      id: newId,
      url: targetUrl,
      title: hostTitle || "Browser",
    };
    setCodeBrowserTabs((prev) => [...prev, newTab]);
    setCodeRightSidebarTab(newId);
    setCodeRightSidebarOpen(true);
    setShowAddTabMenu(false);
    return newId;
  }, []);

  const closeAgentBrowserTab = useCallback(() => {
    setAgentBrowserTab((prev) => ({ ...prev, active: false }));
    if (codeRightSidebarTab === "agent-browser") {
      if (codeBrowserTabs.length > 0) {
        setCodeRightSidebarTab(codeBrowserTabs[codeBrowserTabs.length - 1].id);
      } else if (filesTabOpen) {
        setCodeRightSidebarTab("files");
      } else if (diffTabOpen) {
        setCodeRightSidebarTab("diff");
      } else if (inspectorTabOpen) {
        setCodeRightSidebarTab("inspector");
      } else if (terminalTabOpen) {
        setCodeRightSidebarTab("terminal");
      } else if (contextTabOpen) {
        setCodeRightSidebarTab("context");
      } else if (memoryTabOpen) {
        setCodeRightSidebarTab("memory");
      } else if (codeSelectedArtifact) {
        setCodeRightSidebarTab("artifact");
      } else {
        setCodeRightSidebarOpen(false);
      }
    }
  }, [codeRightSidebarTab, codeBrowserTabs, diffTabOpen, inspectorTabOpen, filesTabOpen, terminalTabOpen, contextTabOpen, memoryTabOpen, codeSelectedArtifact]);

  const closeSidebarTab = useCallback(
    (tab: "inspector" | "files" | "diff" | "editor" | "terminal" | "browser" | "artifact" | "memory" | string, filePath?: string) => {
      let nextOpenFiles = openFiles;
      let nextInspector = inspectorTabOpen;
      let nextFiles = filesTabOpen;
      let nextDiff = diffTabOpen;
      let nextTerminal = terminalTabOpen;
      let nextUserTabs = codeBrowserTabs;
      let nextAgentBrowser = agentBrowserTab.active;
      let nextArtifact = Boolean(codeSelectedArtifact);
      let nextMemory = memoryTabOpen;
      let nextContext = contextTabOpen;

      if (tab === "editor" && filePath) {
        nextOpenFiles = openFiles.filter((f) => f !== filePath);
        closeFile(filePath);
        if (activeFile === filePath) {
          const fallbackFile = nextOpenFiles[nextOpenFiles.length - 1] || "";
          if (fallbackFile) void openFile(fallbackFile);
          else setActiveFile("");
        }
      } else if (tab === "editor") {
        nextOpenFiles = [];
        for (const f of openFiles) closeFile(f);
        setOpenFiles([]);
        setActiveFile("");
      } else if (tab === "inspector") {
        nextInspector = false;
        setInspectorTabOpen(false);
      } else if (tab === "files") {
        nextFiles = false;
        setFilesTabOpen(false);
      } else if (tab === "diff") {
        nextDiff = false;
        setDiffTabOpen(false);
      } else if (tab === "terminal") {
        nextTerminal = false;
        setTerminalTabOpen(false);
      } else if (tab === "agent-browser") {
        nextAgentBrowser = false;
        setAgentBrowserTab((prev) => ({ ...prev, active: false }));
      } else if (tab.startsWith("browser-") || codeBrowserTabs.some((t) => t.id === tab)) {
        nextUserTabs = codeBrowserTabs.filter((t) => t.id !== tab);
        setCodeBrowserTabs(nextUserTabs);
      } else if (tab === "browser") {
        nextUserTabs = [];
        setCodeBrowserTabs([]);
      } else if (tab === "artifact") {
        nextArtifact = false;
        setCodeSelectedArtifact(null);
      } else if (tab === "memory") {
        nextMemory = false;
        setMemoryTabOpen(false);
      } else if (tab === "context") {
        nextContext = false;
        setContextTabOpen(false);
      }

      const wasActive =
        (tab === "editor" && (codeRightSidebarTab === "editor" && (!filePath || filePath === activeFile || nextOpenFiles.length === 0))) ||
        (codeRightSidebarTab === tab);

      if (wasActive) {
        if (nextFiles) {
          setCodeRightSidebarTab("files");
        } else if (nextDiff) {
          setCodeRightSidebarTab("diff");
        } else if (nextInspector) {
          setCodeRightSidebarTab("inspector");
        } else if (nextTerminal) {
          setCodeRightSidebarTab("terminal");
        } else if (nextUserTabs.length > 0) {
          setCodeRightSidebarTab(nextUserTabs[nextUserTabs.length - 1].id);
        } else if (nextAgentBrowser) {
          setCodeRightSidebarTab("agent-browser");
        } else if (nextContext) {
          setCodeRightSidebarTab("context");
        } else if (nextMemory) {
          setCodeRightSidebarTab("memory");
        } else if (nextArtifact) {
          setCodeRightSidebarTab("artifact");
        } else {
          setCodeRightSidebarOpen(false);
        }
      }
    },
    [openFiles, activeFile, inspectorTabOpen, filesTabOpen, diffTabOpen, terminalTabOpen, codeBrowserTabs, agentBrowserTab.active, codeSelectedArtifact, contextTabOpen, memoryTabOpen, codeRightSidebarTab, setOpenFiles, setActiveFile]
  );

  // Fetch daemons for the Inspector Background Tasks list
  const [inspectorDaemons, setInspectorDaemons] = useState<any[]>([]);

  useEffect(() => {
    if (area !== "code") return;
    let mounted = true;
    const fetchDaemons = async () => {
      try {
        if (window.nexus?.listDaemons) {
          const list = await window.nexus.listDaemons();
          if (!mounted) return;
          // Bail out when unchanged: a fresh array identity here re-rendered
          // the entire app every 3s, re-firing the transcript auto-scroll.
          setInspectorDaemons((prev) => {
            const next = list || [];
            return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
          });
        }
      } catch {
        // ignore
      }
    };
    void fetchDaemons();
    const interval = setInterval(fetchDaemons, 3000);
    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, [area]);

  // Assemble dynamic tasks from background daemons and executed session tool calls
  const inspectorTasks = useMemo(
    () => buildInspectorTasks(inspectorDaemons, currentMessages),
    [inspectorDaemons, currentMessages]
  );

  // Assemble goals from plan steps or user conversation checkpoints
  const inspectorGoals = useMemo(
    () => buildInspectorGoals(liveEvents, currentMessages, running),
    [liveEvents, currentMessages, running]
  );

  useEffect(() => {
    if (typeof api?.onBrowserAgentActivity === "function") {
      const unsub = api.onBrowserAgentActivity((payload) => {
        if (!payload?.url) return;
        if (payload.scope && payload.scope !== "code") return;
        if (payload.autoFollow === false) return;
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
        setCodeRightSidebarOpen(true);
        setCodeRightSidebarTab("agent-browser");
      });
      return unsub;
    }
  }, [api]);

  // Close opened artifact in Code sidebar and dismiss attachment preview whenever active task session switches
  useEffect(() => {
    setCodeSelectedArtifact(null);
    setCodeSidebarExpanded(false);
    setCodeRightSidebarOpen(false);
    setCodeRightSidebarTab("inspector");
    setAttachmentPreview(null);
  }, [activeSession?.id]);

  // Dismiss attachment/image preview modal when Home active session switches
  useEffect(() => {
    setAttachmentPreview(null);
  }, [home.activeSession?.id]);

  // Memoized: each call iterates the session's ENTIRE message array, and this
  // ran unmemoized on every App render — i.e. once per streamed token.
  const currentSessionUsage = useMemo(() => getSessionUsage(activeSession), [activeSession]);
  const currentSessionContextUsage = useMemo(() => getSessionContextUsage(activeSession), [activeSession]);

  // Electron Updater & System status
  const [updater, setUpdater] = useState<UpdaterState>({ status: "idle" });
  const [appVersion, setAppVersion] = useState("");
  const [supervisorConfig, setSupervisorConfig] = useState<SupervisorConfig>({
    enabled: false,
    providerId: "",
    model: "",
    effort: "",
    trigger: "adaptive",
  });
  const updateSupervisorConfig = useCallback((patch: Partial<SupervisorConfig>) => {
    setSupervisorConfig((prev) => {
      const next: SupervisorConfig = { ...prev, ...patch };
      void (api as unknown as { saveAppSettings?: (v: unknown) => Promise<unknown> }).saveAppSettings?.({
        supervisorEnabled: next.enabled,
        supervisorProviderId: next.providerId,
        supervisorModel: next.model,
        supervisorEffort: next.effort || "",
        supervisorTrigger: next.trigger,
      }).catch(() => {});
      return next;
    });
  }, [api]);
  useEffect(() => {
    void api.getAppSettings?.().then((s) => {
      if (!s) return;
      setSupervisorConfig({
        enabled: Boolean(s.supervisorEnabled),
        providerId: s.supervisorProviderId || "",
        model: s.supervisorModel || "",
        effort: s.supervisorEffort || "",
        trigger: s.supervisorTrigger === "always" ? "always" : "adaptive",
      });
    }).catch(() => {});
  }, [api]);
  const [approvalQueue, setApprovalQueue] = useState<Array<{ id: string; runId?: string; command: string; cwd: string; reason: string; approvalKey?: string }>>([]);
  const approvalRequest = approvalQueue[0] ?? null;
  const [userQuestionQueue, setUserQuestionQueue] = useState<Array<{ id: string; sessionId: string; questions: Array<{ header: string; question: string; options: string[] }> }>>([]);
  const userQuestion = userQuestionQueue[0] ?? null;
  const [questionAnswers, setQuestionAnswers] = useState<Record<string, string>>({});

  useEffect(() => {
    setQuestionAnswers({});
  }, [userQuestion?.id]);

  useEffect(() => {
    void api.getAppVersion().then(setAppVersion).catch(() => {});
    void api.getUpdaterState?.().then((state) => {
      if (state && typeof state === "object" && "status" in state) setUpdater(state as UpdaterState);
    }).catch(() => {});
    return api.onUpdaterStatus((state) => setUpdater(state as UpdaterState));
  }, [api]);

  useEffect(() => {
    const applyApproval = (request: { id: string; runId?: string; command: string; cwd: string; reason: string; approvalKey?: string; createdAt?: string }) =>
      setApprovalQueue((prev) => (prev.some((item) => item.id === request.id) ? prev : [...prev, request as (typeof prev)[number]]));
    const off = api.onCommandApprovalRequest(applyApproval);
    // Renderer reload recovery: main keeps a waiting run + its pending
    // approval alive; pull anything still pending once our listener is live.
    void (api as unknown as { getPendingApprovals?: () => Promise<Array<{ id: string; runId?: string; command: string; cwd: string; reason: string; approvalKey?: string; createdAt: string }>> }).getPendingApprovals?.()
      .then((pending) => { if (Array.isArray(pending)) pending.forEach(applyApproval); })
      .catch(() => {});
    return off;
  }, [api]);
  useEffect(() => {
    const applyQuestion = (request: { id: string; sessionId: string; questions: Array<{ header: string; question: string; options: string[] }> }) => {
      setUserQuestionQueue((prev) => (prev.some((item) => item.id === request.id) ? prev : [...prev, request]));
    };
    const off = (api as unknown as { onUserQuestionRequest?: (l: (r: { id: string; sessionId: string; questions: Array<{ header: string; question: string; options: string[] }> }) => void) => () => void }).onUserQuestionRequest?.(applyQuestion);
    void (api as unknown as { getPendingUserQuestions?: () => Promise<Array<{ id: string; sessionId: string; questions: Array<{ header: string; question: string; options: string[] }> }>> }).getPendingUserQuestions?.()
      .then((pending) => {
        if (!Array.isArray(pending) || !pending.length) return;
        pending.forEach(applyQuestion);
      })
      .catch(() => {});
    return off;
  }, [api]);

  async function answerApproval(decision: "once" | "session" | "deny") {
    const request = approvalQueue[0];
    if (!request) return;
    setApprovalQueue((prev) => prev.filter((item) => item.id !== request.id));
    await api.resolveCommandApproval(request.id, decision).catch(() => {});
  }

  useEffect(() => {
    if (!approvalRequest) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = (e.target instanceof Element ? e.target : document.activeElement) as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) return;
      const key = e.key.toLowerCase();
      let decision: "once" | "session" | "deny" | null = null;
      if (key === "y") decision = "once";
      else if (key === "a") decision = "session";
      else if (key === "n" || e.key === "Escape") decision = "deny";
      if (!decision) return;
      e.preventDefault();
      const requestId = approvalRequest.id;
      setApprovalQueue((prev) => prev.filter((item) => item.id !== requestId));
      void api.resolveCommandApproval(requestId, decision).catch(() => {});
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [approvalRequest, api]);

  function openImagePreview(src: string) {
    const match = attachments.find((a) => a.url === src);
    if (match) setAttachmentPreview(match);
    else setAttachmentPreview({ url: src, name: src.split("/").pop() || "image", mimeType: "image/png", size: 0 });
  }

  function openSettingsSection(sec?: string) {
    setSettingsInitialSection(sec);
    setShowSettings(true);
  }

  // Keyboard Shortcuts. The area-switch handlers are read through a ref:
  // enterHome/enterCode/enterNotebook are plain (non-useCallback) functions
  // recreated on every render of useAppController, so listing them as deps
  // removed and re-added this window keydown listener on EVERY App render —
  // i.e. once per streamed token.
  const areaActionsRef = useRef({
    area,
    enterHome,
    enterCode,
    enterNotebook,
    openSettingsSection,
    createHomeChat: () => void home.createChat(),
    createCodeSession: () => void createSession(),
    createNotebook: () => void notebook.createNotebook("New notebook"),
    toggleTerminalDrawer: () => {
      setTerminalTabOpen(true);
      setCodeRightSidebarOpen((open) => {
        if (open && codeRightSidebarTab === "terminal") return false;
        setCodeRightSidebarTab("terminal");
        return true;
      });
    },
  });
  areaActionsRef.current = {
    area,
    enterHome,
    enterCode,
    enterNotebook,
    openSettingsSection,
    createHomeChat: () => void home.createChat(),
    createCodeSession: () => void createSession(),
    createNotebook: () => void notebook.createNotebook("New notebook"),
    toggleTerminalDrawer: () => {
      setTerminalTabOpen(true);
      setCodeRightSidebarOpen((open) => {
        if (open && codeRightSidebarTab === "terminal") return false;
        setCodeRightSidebarTab("terminal");
        return true;
      });
    },
  };
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const mod = event.ctrlKey || event.metaKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      if (key === "k") {
        event.preventDefault();
        setShowCommandPalette((v) => !v);
      } else if (key === "b") {
        event.preventDefault();
        setSidebarCollapsed((v) => !v);
      } else if (key === "n") {
        event.preventDefault();
        const curArea = areaActionsRef.current.area;
        if (curArea === "home") areaActionsRef.current.createHomeChat();
        else if (curArea === "code") areaActionsRef.current.createCodeSession();
        else areaActionsRef.current.createNotebook();
      } else if (key === "j") {
        if (areaActionsRef.current.area === "code") {
          event.preventDefault();
          areaActionsRef.current.toggleTerminalDrawer();
        }
      } else if (key === ",") {
        event.preventDefault();
        areaActionsRef.current.openSettingsSection("appearance");
      } else if (key === "1") {
        event.preventDefault();
        void areaActionsRef.current.enterHome();
      } else if (key === "2") {
        event.preventDefault();
        void areaActionsRef.current.enterCode();
      } else if (key === "3") {
        event.preventDefault();
        areaActionsRef.current.enterNotebook();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  // Filtered sessions for Home mode
  const filteredHomeSessions = useMemo(() => {
    const query = searchFilter.trim().toLowerCase();
    if (!query) return home.sessions;
    return home.sessions.filter((s) => (s.title || "").toLowerCase().includes(query));
  }, [home.sessions, searchFilter]);

  const groupedHomeSessions = useMemo(() => {
    return groupHomeSessions(filteredHomeSessions);
  }, [filteredHomeSessions]);

  const handleStartRename = (session: { id: string; title: string }, projectId?: string) => {
    setEditingSessionId(session.id);
    setEditingSessionProjectId(projectId ?? null);
    setEditingSessionTitle(session.title);
  };

  const handleCommitRename = () => {
    if (editingSessionId && editingSessionTitle.trim()) {
      const nextTitle = editingSessionTitle.trim();
      const targetProjectId = editingSessionProjectId;
      const targetSessionId = editingSessionId;
      if (area === "home") {
        void api.updateHomeSession(targetSessionId, { title: nextTitle }).then(() => home.refreshSessions());
      } else {
        void renameSession(targetSessionId, nextTitle, targetProjectId || undefined).then((updated) => {
          if (updated && targetProjectId) {
            setProjectSessions((prev) => {
              const list = prev[targetProjectId];
              if (!list) return prev;
              return {
                ...prev,
                [targetProjectId]: sortSessionsByUpdatedAt(
                  list.map((s) => (s.id === updated.id ? updated : s))
                ),
              };
            });
          }
        });
      }
    }
    setEditingSessionId(null);
    setEditingSessionProjectId(null);
    setEditingSessionTitle("");
  };

  const sidebarMenuItems = useMemo<SidebarMenuItem[]>(() => {
    if (!sidebarMenu) return [];
    if (sidebarMenu.kind === "project") {
      const proj = sidebarMenu.project;
      const isPinned = pinnedProjectIds.has(proj.id);
      return [
        {
          id: "pin-project",
          label: isPinned ? "Unpin project" : "Pin project",
          icon: isPinned ? <PinOff size={14} /> : <Pin size={14} />,
          onSelect: () => togglePinProject(proj.id),
        },
        {
          id: "new-session",
          label: "New conversation",
          icon: <Plus size={14} />,
          onSelect: () => void handleCreateProjectSession(proj.id),
        },
        {
          id: "copy-name",
          label: "Copy project name",
          icon: <Copy size={14} />,
          onSelect: () => copySidebarText(proj.name),
        },
        {
          id: "copy-path",
          label: "Copy project path",
          icon: <Copy size={14} />,
          onSelect: () => copySidebarText(proj.root),
        },
        {
          id: "project-rules",
          label: "Project rules",
          icon: <SlidersHorizontal size={14} />,
          onSelect: () => {
            if (activeProject?.id !== proj.id) {
              void activateProject(proj.id).then(() => setShowRulesModal(true));
            } else {
              setShowRulesModal(true);
            }
          },
        },
        {
          id: "open-explorer",
          label: "Show in Explorer",
          icon: <FolderOpen size={14} />,
          onSelect: () => void api.openProjectFolder?.(proj.id),
        },
        { type: "separator", id: "sep-proj-danger" },
        {
          id: "delete-project",
          label: "Delete project",
          icon: <Trash2 size={14} />,
          danger: true,
          onSelect: () => void handleDeleteProject(proj.id),
        },
      ];
    }

    const { project: proj, session: sess } = sidebarMenu;
    const isSessPinned = pinnedSessionIds.has(sess.id);
    const isProjPinned = pinnedProjectIds.has(proj.id);
    return [
      {
        id: "rename-session",
        label: "Rename",
        icon: <Pencil size={14} />,
        onSelect: () => handleStartRename({ id: sess.id, title: sess.title || "" }, proj.id),
      },
      {
        id: "pin-session",
        label: isSessPinned ? "Unpin conversation" : "Pin conversation",
        icon: isSessPinned ? <PinOff size={14} /> : <Pin size={14} />,
        onSelect: () => togglePinSession(sess.id),
      },
      {
        id: "pin-session-project",
        label: isProjPinned ? "Unpin project" : "Pin project",
        icon: isProjPinned ? <PinOff size={14} /> : <Pin size={14} />,
        onSelect: () => togglePinProject(proj.id),
      },
      { type: "separator", id: "sep-sess-mid" },
      {
        id: "copy-session-title",
        label: "Copy title",
        icon: <Copy size={14} />,
        onSelect: () => copySidebarText(sess.title || "Untitled task"),
      },
      {
        id: "fork-session",
        label: "Fork conversation",
        icon: <GitFork size={14} />,
        disabled: !(sess.messages?.length),
        onSelect: () => void handleForkProjectSession(proj.id, sess),
      },
      {
        id: "export-session",
        label: "Export HTML",
        icon: <Download size={14} />,
        onSelect: () => void api.exportSession?.(sess.id),
      },
      { type: "separator", id: "sep-sess-danger" },
      {
        id: "delete-session",
        label: "Delete",
        icon: <Trash2 size={14} />,
        danger: true,
        onSelect: () => void handleDeleteSession(proj.id, sess.id),
      },
    ];
  }, [
    sidebarMenu,
    pinnedProjectIds,
    pinnedSessionIds,
    togglePinProject,
    togglePinSession,
    handleCreateProjectSession,
    handleForkProjectSession,
    copySidebarText,
    activeProject?.id,
    activateProject,
    setShowRulesModal,
    api,
  ]);

  return (
    <div className={`app-root ${isLightTheme ? "theme-light" : ""}`} data-theme={currentThemeId}>

      {/* Main Collapsible Sidebar. Inline error boundary: the main view stage
          already had one, but a crash in the sidebar previously blanked the
          whole window (no boundary covered it). */}
      <ErrorBoundary variant="inline" label="sidebar">
      <aside className={`app-sidebar ${sidebarCollapsed ? "collapsed" : ""}`}>
        {/* Sidebar Header */}
        <div className="sidebar-header">
          {!sidebarCollapsed && (
            <div className="sidebar-brand">
              <span className="brand-dot" />
              <span>Nexus</span>
            </div>
          )}
          <button
            className="btn btn-icon btn-ghost sidebar-toggle-btn"
            onClick={() => setSidebarCollapsed((v) => !v)}
            title={sidebarCollapsed ? "Expand sidebar (⌘B)" : "Collapse sidebar (⌘B)"}
            style={{ zIndex: 1001, position: "relative" }}
          >
            <PanelLeft size={16} />
          </button>
        </div>

        {/* Mode Switcher */}
        {!sidebarCollapsed && (
          <div className="mode-switcher-container">
            <div className="mode-switcher">
              <button
                className={`mode-pill mode-home ${area === "home" ? "active" : ""}`}
                onClick={() => void enterHome()}
                title="Home (Conversation & canvas)"
              >
                <Sparkles size={14} />
                <span>Home</span>
              </button>
              <button
                className={`mode-pill mode-code ${area === "code" ? "active" : ""}`}
                onClick={() => void enterCode()}
                title="Code (Agentic engineering workspace)"
              >
                <Code2 size={14} />
                <span>Code</span>
              </button>
              <button
                className={`mode-pill mode-notebook ${area === "notebook" ? "active" : ""}`}
                onClick={() => enterNotebook()}
                title="Notebook (Grounded research studio)"
              >
                <BookOpen size={14} />
                <span>Notebook</span>
              </button>
            </div>
          </div>
        )}

        {/* Primary Action Button */}
        {!sidebarCollapsed && (
          <div className="sidebar-action-wrap">
            {area === "home" && (
              <button
                className="sidebar-new-btn"
                onClick={() => void home.createChat()}
              >
                <Plus size={15} />
                <span>New chat</span>
              </button>
            )}
            {area === "code" && (
              <button
                className="sidebar-new-btn"
                onClick={() => void createSession()}
              >
                <Plus size={15} />
                <span>New task</span>
              </button>
            )}
            {area === "notebook" && (
              <button
                className="sidebar-new-btn"
                onClick={() => void notebook.createNotebook("New notebook")}
              >
                <Plus size={15} />
                <span>New notebook</span>
              </button>
            )}
          </div>
        )}

        {/* Fixed Search Input in Home Sidebar so it never clips */}
        {!sidebarCollapsed && area === "home" && (
          <div className="sidebar-search-wrap">
            <div className="sidebar-search-box">
              <Search size={13} />
              <input
                placeholder="Search chats..."
                value={searchFilter}
                onChange={(e) => setSearchFilter(e.target.value)}
              />
              {searchFilter && (
                <button
                  type="button"
                  onClick={() => setSearchFilter("")}
                  style={{ display: "inline-flex", color: "var(--text-tertiary)" }}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Sidebar Middle Content */}
        {!sidebarCollapsed && (
          <div className="sidebar-content">
            {/* HOME MODE: Date-grouped Chat History */}
            {area === "home" && (
              <>
                {groupedHomeSessions.map((group) => (
                  <div key={group.label} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    <div className="history-group-title">{group.label}</div>
                    {group.sessions.map((s) => {
                      const isActive = home.activeSession?.id === s.id;
                      const isEditing = editingSessionId === s.id;
                      return (
                        <div
                          key={s.id}
                          className={`history-item ${isActive ? "active" : ""}`}
                          role="button"
                          tabIndex={0}
                          onClick={() => void home.selectChat(s.id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              void home.selectChat(s.id);
                            }
                          }}
                        >
                          {isEditing ? (
                            <input
                              className="input"
                              style={{ padding: "2px 6px", fontSize: "0.82rem" }}
                              value={editingSessionTitle}
                              autoFocus
                              onChange={(e) => setEditingSessionTitle(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") handleCommitRename();
                                else if (e.key === "Escape") setEditingSessionId(null);
                              }}
                              onBlur={handleCommitRename}
                              onClick={(e) => e.stopPropagation()}
                            />
                          ) : (
                            <>
                              <span className="history-item-label">{s.title || "Untitled chat"}</span>
                              <div className="history-actions" onClick={(e) => e.stopPropagation()}>
                                <button
                                  className="btn btn-icon-sm btn-ghost"
                                  title="Rename"
                                  onClick={() => handleStartRename(s)}
                                >
                                  <Pencil size={12} />
                                </button>
                                <button
                                  className="btn btn-icon-sm btn-ghost"
                                  title="Delete"
                                  onClick={() =>
                                    setConfirmDialog({
                                      title: `Delete chat "${s.title || "Untitled chat"}"?`,
                                      message: "This permanently deletes this chat and its messages. It can't be undone.",
                                      confirmLabel: "Delete chat",
                                      danger: true,
                                      onConfirm: () => {
                                        setConfirmDialog(null);
                                        void home.deleteChat(s.id);
                                      },
                                    })
                                  }
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </>
            )}

            {/* CODE MODE: Task Sessions */}
            {area === "code" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div className="history-group-title">Active Workspace</div>
                <button
                  className="card"
                  style={{ padding: "8px 10px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
                  onClick={openProjectFromDialog}
                  title="Create or open project"
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <FolderOpen size={14} style={{ color: "var(--accent-code)", flexShrink: 0 }} />
                    <span style={{ fontSize: "0.82rem", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      New Project
                    </span>
                  </div>
                  <Plus size={13} style={{ color: "var(--text-tertiary)", flexShrink: 0 }} />
                </button>

                <>
                    <div className="tasklist-head">
                      <span>Task list</span>
                      <button
                        type="button"
                        className={`btn btn-icon-sm btn-ghost ${taskSearch !== null ? "active" : ""}`}
                        title={taskSearch !== null ? "Close search" : "Search tasks"}
                        onClick={() => setTaskSearch((v) => (v === null ? "" : null))}
                      >
                        <Search size={13} />
                      </button>
                    </div>
                    {taskSearch !== null && (
                      <input
                        className="input tasklist-search"
                        autoFocus
                        placeholder="Filter sessions…"
                        value={taskSearch}
                        onChange={(e) => setTaskSearch(e.target.value)}
                      />
                    )}
                    {orderedProjects.map((p) => {
                      const isActiveProject = activeProject?.id === p.id;
                      const isExpanded = expandedProjects.has(p.id);
                      const isProjPinned = pinnedProjectIds.has(p.id);
                      const isProjMenuOpen = sidebarMenu?.kind === "project" && sidebarMenu.project.id === p.id;
                      const projSessions = projectSessions[p.id];
                      const allSessions = projSessions || [];
                      const filteredRaw = taskSearch
                        ? allSessions.filter((s) => (s.title || "Untitled task").toLowerCase().includes(taskSearch.toLowerCase()))
                        : allSessions;
                      const filtered = pinnedSessionIds.size === 0
                        ? filteredRaw
                        : [
                            ...filteredRaw.filter((s) => pinnedSessionIds.has(s.id)),
                            ...filteredRaw.filter((s) => !pinnedSessionIds.has(s.id)),
                          ];
                      const showAll = fullyShownProjects.has(p.id) || Boolean(taskSearch);
                      const visible = showAll ? filtered : filtered.slice(0, 4);
                      const hiddenCount = filtered.length - visible.length;
                      return (
                        <div key={p.id} className="project-tree">
                          <div
                            className={`history-item project-row ${isActiveProject ? "active" : ""} ${isProjMenuOpen ? "menu-open" : ""}`}
                            onClick={() => {
                              toggleProjectExpanded(p.id);
                            }}
                            title={p.name}
                          >
                            {isExpanded ? <ChevronDown size={12} style={{ flexShrink: 0 }} /> : <ChevronRight size={12} style={{ flexShrink: 0 }} />}
                            <FolderOpen size={13} style={{ flexShrink: 0, color: "var(--accent-code)" }} />
                            <span className="history-item-label">{p.name}</span>
                            {isProjPinned && <Pin size={10} className="sidebar-pin-indicator" aria-label="Pinned project" />}
                            <div className="history-actions" onClick={(e) => e.stopPropagation()}>
                              <button
                                type="button"
                                className={`btn btn-icon-sm btn-ghost sidebar-row-menu-btn ${isProjMenuOpen ? "active" : ""}`}
                                title="Project options"
                                aria-label="Project options"
                                aria-haspopup="menu"
                                aria-expanded={isProjMenuOpen}
                                onClick={(e) => {
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  setSidebarMenu((curr) =>
                                    curr?.kind === "project" && curr.project.id === p.id
                                      ? null
                                      : { kind: "project", project: p, anchorRect: rect }
                                  );
                                }}
                              >
                                <MoreVertical size={13} />
                              </button>
                              <button
                                type="button"
                                className="btn btn-icon-sm btn-ghost"
                                title="New conversation in project"
                                aria-label="New conversation in project"
                                onClick={() => void handleCreateProjectSession(p.id)}
                              >
                                <Plus size={13} />
                              </button>
                            </div>
                          </div>
                          {isExpanded && (
                            <div className="project-sessions">
                              {visible.map((s) => {
                                const isActive = activeSession?.id === s.id && isActiveProject;
                                const isEditing = editingSessionId === s.id;
                                const isSessPinned = pinnedSessionIds.has(s.id);
                                const isSessMenuOpen = sidebarMenu?.kind === "session" && sidebarMenu.session.id === s.id;
                                const isSessRunning = runningSessionIds?.has(s.id);
                                const needsApproval = approvalQueue.some((req) => req.runId === s.id);
                                const sessEvents = liveEventsBySession?.[s.id] || [];
                                const lastPlanEv = [...sessEvents].reverse().find((ev) => ev.kind === "plan" && ev.plan?.length);
                                const stepDone = lastPlanEv?.plan?.filter((it) => it.status === "completed").length ?? 0;
                                const stepTotal = lastPlanEv?.plan?.length ?? 0;
                                return (
                                  <div
                                    key={s.id}
                                    className={`history-item ${isActive ? "active" : ""} ${isSessMenuOpen ? "menu-open" : ""}`}
                                    role="button"
                                    tabIndex={0}
                                    onClick={() => void openProjectSession(p.id, s.id)}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter" || e.key === " ") {
                                        e.preventDefault();
                                        void openProjectSession(p.id, s.id);
                                      }
                                    }}
                                  >
                                    {isEditing ? (
                                      <input
                                        className="input"
                                        style={{ padding: "2px 6px", fontSize: "0.8rem", width: "100%" }}
                                        value={editingSessionTitle}
                                        autoFocus
                                        onChange={(e) => setEditingSessionTitle(e.target.value)}
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter") handleCommitRename();
                                          else if (e.key === "Escape") {
                                            setEditingSessionId(null);
                                            setEditingSessionProjectId(null);
                                          }
                                        }}
                                        onBlur={handleCommitRename}
                                        onClick={(e) => e.stopPropagation()}
                                      />
                                    ) : (
                                      <>
                                        <MessageSquare size={12} style={{ flexShrink: 0 }} />
                                        <span className="history-item-label">{s.title || "Untitled task"}</span>
                                        {isSessPinned && <Pin size={10} className="sidebar-pin-indicator" aria-label="Pinned conversation" />}
                                        {needsApproval ? (
                                          <span className="session-live-badge approval" title="Waiting for command approval">
                                            Approval
                                          </span>
                                        ) : isSessRunning ? (
                                          <span className="session-live-badge running" title="Agent run in progress">
                                            <span className="session-live-dot" />
                                            {stepTotal > 0 ? `${stepDone}/${stepTotal}` : "Running"}
                                          </span>
                                        ) : isActive && diff.length > 0 ? (
                                          <span className="session-live-badge diff" title={`${diff.length} changed file(s)`}>
                                            {diff.length}Δ
                                          </span>
                                        ) : (
                                          <span className="session-time">{relativeTime(s.updatedAt || s.createdAt)}</span>
                                        )}
                                        <div className="history-actions" onClick={(e) => e.stopPropagation()}>
                                          <button
                                            type="button"
                                            className={`btn btn-icon-sm btn-ghost sidebar-row-menu-btn ${isSessMenuOpen ? "active" : ""}`}
                                            title="Conversation options"
                                            aria-label="Conversation options"
                                            aria-haspopup="menu"
                                            aria-expanded={isSessMenuOpen}
                                            onClick={(e) => {
                                              const rect = e.currentTarget.getBoundingClientRect();
                                              setSidebarMenu((curr) =>
                                                curr?.kind === "session" && curr.session.id === s.id
                                                  ? null
                                                  : { kind: "session", project: p, session: s, anchorRect: rect }
                                              );
                                            }}
                                          >
                                            <MoreVertical size={13} />
                                          </button>
                                        </div>
                                      </>
                                    )}
                                  </div>
                                );
                              })}
                              {filtered.length === 0 && (
                                <div className="project-empty">{taskSearch ? "No matching sessions" : "No sessions yet"}</div>
                              )}
                              {hiddenCount > 0 && (
                                <button
                                  type="button"
                                  className="show-more-row"
                                  onClick={() => toggleProjectFullyShown(p.id)}
                                >
                                  Show more
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                </>
              </div>
            )}

            {/* NOTEBOOK MODE: Notebook Switcher */}
            {area === "notebook" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div className="history-group-title">Notebooks</div>
                {notebook.notebooks.map((nb) => {
                  const isActive = notebook.activeNotebook?.id === nb.id;
                  return (
                    <div
                      key={nb.id}
                      className={`history-item ${isActive ? "active" : ""}`}
                      onClick={() => notebook.enterNotebook(nb)}
                    >
                      <BookOpen size={13} style={{ flexShrink: 0, color: "var(--accent-notebook)" }} />
                      <span className="history-item-label">{nb.name}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Sidebar Footer */}
        {!sidebarCollapsed && (
          <div className="sidebar-footer">
            <button
              className="footer-btn"
              onClick={() => setShowCommandPalette(true)}
              title="Command Palette (⌘K)"
            >
              <Command size={14} />
              <span>Commands</span>
              <kbd style={{ marginLeft: "auto", fontSize: "0.7rem", opacity: 0.6 }}>⌘K</kbd>
            </button>
            <button
              className="footer-btn"
              onClick={() => setShowScheduledJobs(true)}
              title="Scheduled tasks"
            >
              <CalendarClock size={14} />
              <span>Scheduled</span>
            </button>
            <button
              className="footer-btn"
              onClick={() => setShowChannels(true)}
              title="Chat channels (Telegram gateway)"
            >
              <MessageSquare size={14} />
              <span>Channels</span>
            </button>
            <button
              className="footer-btn"
              onClick={() => setShowMarketplace(true)}
              title="Plugin Marketplace"
            >
              <Puzzle size={14} />
              <span>Marketplace</span>
            </button>
            <button
              className="footer-btn"
              onClick={() => openSettingsSection("appearance")}
              title="Settings (⌘,)"
            >
              <SlidersHorizontal size={14} />
              <span>Settings</span>
            </button>
          </div>
        )}
      </aside>
      </ErrorBoundary>

      {/* Main View Area */}
      <main className="app-main">
        <div className={`app-view-stage${area === "home" ? " area-home" : ""}`}>
          <ErrorBoundary>
            <Suspense fallback={<div className="modal-overlay">Loading...</div>}>
              {area === "home" && (
                <HomeView
                  messages={home.currentMessages}
                  draft={home.draft}
                  setDraft={home.setDraft}
                  submit={(override, toolModeOverride) => void home.submit(override, { providerId: selectedProviderId, model: selectedModel, effort: selectedEffort }, toolModeOverride)}
                  running={home.running}
                  runStartedAt={home.runStartedAt}
                  onStop={() => void home.stopAgent()}
                  streamingText={home.streamingText}
                  liveEvents={home.liveEvents}
                  selectedProviderId={selectedProviderId}
                  selectedModel={selectedModel}
                  selectedEffort={selectedEffort}
                  providers={providers}
                  definitions={providerDefinitions}
                  switchModel={(pId, m, eff) => void switchModel(pId, m, eff)}
                  switchEffort={(eff) => void switchEffort(eff)}
                  onOpenProviders={() => setShowProviders(true)}
                  sessionUsage={home.sessionUsage}
                  contextUsage={getSessionContextUsage(home.activeSession)}
                  activeSessionId={home.activeSession?.id}
                  sessionTitle={home.activeSession?.title}
                  onRefreshActiveSession={() => (home.activeSession?.id ? home.selectChat(home.activeSession.id) : undefined)}
                  appPanels={appPanelsByMode.home}
                  appPanelRequest={homeAppPanelRequest}
                  appPanelSessionId={home.activeSession?.id || "default"}
                  onCloseAppPanel={(appId) => removeAppPanelFromMode("home", appId)}
                  homeFiles={home.homeFiles}
                  homeSessionFiles={home.homeSessionFiles}
                  onRefreshSessionFiles={() => {
                    if (home.activeSession?.id) void home.refreshSessionFiles(home.activeSession.id);
                  }}
                  onTruncateSession={(idx) => home.truncateChat(idx)}
                  onForkSession={(idx) => home.forkChat(idx)}
                  onSwitchBranch={(forkIdx, targetIdx) => home.switchBranch(forkIdx, targetIdx)}
                  onRecordFeedback={(idx, fb) => home.recordFeedback(idx, fb)}
                  onHandoffToCode={(text) => {
                    void enterCode();
                    setDraft(text);
                  }}
                  attachedImages={home.attachedImages}
                  setAttachedImages={home.setAttachedImages}
                  attachments={home.attachments}
                  setAttachments={home.setAttachments}
                  hasProvider={providers.length > 0}
                  onOpenImage={(src) => setAttachmentPreview({ url: src, name: "image", mimeType: "image/png", size: 0 })}
                  onOpenAttachment={(a) => setAttachmentPreview(a)}
                  onDownloadFile={(path) => void api.downloadHomeFile(path)}
                  customCommands={customCommands}
                  skills={installedSkills}
                  onRefreshSkills={refreshSkills}
                  daemons={inspectorDaemons}
                  onOpenAllDaemons={() => setShowDaemonsModal(true)}
                  homeMemory={home.homeMemory}
                  homeStructure={home.homeStructure}
                  activeSession={home.activeSession}
                  onRemoveHomeFact={(category, fact) => void home.removeFact(category, fact)}
                  onClearSessionMemory={() => void home.clearSessionMemory()}
                  supervisorConfig={supervisorConfig}
                  onUpdateSupervisorConfig={updateSupervisorConfig}
                  onOpenSupervisorSettings={() => openSettingsSection("appearance")}
                />
              )}

              {area === "code" && (
                <div style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%", overflow: "hidden" }}>
                  {/* Top Codex Workbench Header */}
                  <header className="code-workbench-header">
                    <div className="code-workbench-breadcrumb">
                      <FolderOpen size={13} style={{ color: "var(--accent-code)", flexShrink: 0 }} />
                      <span className="code-breadcrumb-project">{activeProject ? activeProject.name : "No project"}</span>
                      <span className="code-breadcrumb-sep">/</span>
                      <span className="code-breadcrumb-task" title={activeSession?.title || "Ready for your task"}>
                        {activeSession?.title || "Ready for your task"}
                      </span>
                    </div>

                    <div className="code-workbench-actions">
                      {updater.status === "downloaded" && (
                        <button
                          type="button"
                          className="btn-restart-update"
                          onClick={() => void api.quitAndInstallUpdate()}
                          title="Restart to apply downloaded update"
                        >
                          <span>Restart to Update &rarr;</span>
                        </button>
                      )}

                      <CodeOverviewCard
                        diffTotals={diffTotals}
                        gitBranch={gitBranch || "main"}
                        tasksCount={inspectorTasks.length}
                        goalsCount={inspectorGoals.length}
                        planItems={inspectorGoals.map((g) => ({ content: g.text, status: g.status }))}
                        onOpenDiff={() => {
                          setDiffTabOpen(true);
                          setCodeRightSidebarOpen(true);
                          setCodeRightSidebarTab("diff");
                        }}
                        onOpenEditor={() => {
                          setFilesTabOpen(true);
                          setCodeRightSidebarOpen(true);
                          setCodeRightSidebarTab("files");
                          if (!codeSidebarExpanded && activeFile) ensureFilesSplitWidth();
                        }}
                        onOpenTerminal={() => {
                          setTerminalTabOpen(true);
                          setCodeRightSidebarOpen(true);
                          setCodeRightSidebarTab("terminal");
                        }}
                        onOpenInspector={() => {
                          setInspectorTabOpen(true);
                          setCodeRightSidebarOpen(true);
                          setCodeRightSidebarTab("inspector");
                        }}
                      />

                      <button
                        type="button"
                        className={`btn btn-icon-sm btn-ghost code-action-btn ${codeRightSidebarOpen ? "active" : ""}`}
                        onClick={() => {
                          setCodeRightSidebarOpen((prev) => {
                            const next = !prev;
                            if (next) {
                              if (!inspectorTabOpen && !filesTabOpen && !diffTabOpen && !terminalTabOpen && codeBrowserTabs.length === 0 && !agentBrowserTab.active && !codeSelectedArtifact && !memoryTabOpen && !contextTabOpen) {
                                setInspectorTabOpen(true);
                                setCodeRightSidebarTab("inspector");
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

                  {/* Code Mode Workspace: Central Agent View with Right Tool Sidebar */}
                  <div className="code-agent-container" style={{ display: "flex", flex: 1, minHeight: 0, width: "100%", height: "100%", overflow: "hidden" }}>
                    <div style={{ display: "flex", flex: 1, minWidth: 0, minHeight: 0, height: "100%", position: "relative" }}>
                      <AgentView
                        hasProject={Boolean(activeProject)}
                        projectName={activeProject?.name}
                        projectRoot={activeProject?.root}
                        gitBranch={gitBranch || undefined}
                        onOpenProject={openProjectFromDialog}
                        onRefreshActiveSession={refreshActiveSession}
                        activeFile={activeFile}
                        messages={currentMessages}
                        draft={draft}
                        setDraft={setDraft}
                        submit={(override) => void submit(override)}
                        running={running}
                        runStartedAt={runStartedAt}
                        onStop={() => void stopAgent()}
                        streamingText={streamingText}
                        liveEvents={liveEvents}
                        mode={mode}
                        setMode={setMode}
                        selectedProviderId={selectedProviderId}
                        selectedModel={selectedModel}
                        selectedEffort={selectedEffort}
                        providers={providers}
                        definitions={providerDefinitions}
                        files={files}
                        onOpenDiff={() => {
                          setDiffTabOpen(true);
                          setCodeRightSidebarOpen(true);
                          setCodeRightSidebarTab("diff");
                        }}
                        onOpenEditor={() => {
                          setFilesTabOpen(true);
                          setCodeRightSidebarOpen(true);
                          setCodeRightSidebarTab("files");
                          if (!codeSidebarExpanded && activeFile) ensureFilesSplitWidth();
                        }}
                        onOpenTerminal={() => {
                          setTerminalTabOpen(true);
                          setCodeRightSidebarOpen(true);
                          setCodeRightSidebarTab("terminal");
                        }}
                        onOpenExtensions={() => setShowSkills(true)}
                        codeRightSidebarOpen={codeRightSidebarOpen}
                        tasksCount={inspectorTasks.length}
                        goalsCount={inspectorGoals.length}
                        onOpenInspector={() => {
                          setInspectorTabOpen(true);
                          setCodeRightSidebarOpen(true);
                          setCodeRightSidebarTab("inspector");
                        }}
                        switchModel={(pId, m, eff) => void switchModel(pId, m, eff)}
                        switchEffort={(eff) => void switchEffort(eff)}
                        onOpenProviders={() => setShowProviders(true)}
                        onAttachFile={() => {
                          setDraft((curr) => `${curr}${curr ? "\n" : ""}@${activeFile || "current-file"}`);
                        }}
                        onAttachDiff={() => {
                          setDraft((curr) => `${curr}${curr ? "\n" : ""}Review the current Git diff`);
                        }}
                        sessionUsage={currentSessionUsage}
                        contextUsage={currentSessionContextUsage}
                        activeSessionId={activeSession?.id}
                        worktreeStatus={worktreeStatus}
                        onCreateWorktree={() => void createWorktreeForActiveSession()}
                        onMergeSuccess={() => {
                          void refreshWorktreeStatus();
                          void loadWorkspace();
                          void refreshDiff();
                        }}
                        onDiscardSuccess={() => {
                          void refreshWorktreeStatus();
                          void loadWorkspace();
                          void refreshDiff();
                        }}
                        attachedImages={attachedImages}
                        setAttachedImages={setAttachedImages}
                        attachments={attachments}
                        setAttachments={setAttachments}
                        onOpenImage={openImagePreview}
                        onOpenAttachment={(a) => setAttachmentPreview(a)}
                        onOpenArtifact={(art) => {
                          const target = resolveWorkspaceArtifactPath(
                            art.path || art.filename || art.name,
                            files,
                            activeProject?.root
                          );
                          setCodeSelectedArtifact(target);
                          setCodeRightSidebarTab("artifact");
                          setCodeRightSidebarOpen(true);
                        }}
                        customCommands={customCommands}
                        skills={installedSkills}
                        onRefreshSkills={refreshSkills}
                        onTruncateSession={(idx: number) => truncateSession(idx)}
                        onForkSession={(idx: number) => forkSession(idx)}
                        onSwitchBranch={(forkIdx: number, targetIdx: number) => switchSessionBranch(forkIdx, targetIdx)}
                        onRecordFeedback={(idx: number, fb: "up" | "down" | null) => recordMessageFeedback(idx, fb)}
                        activeSession={activeSession}
                        onOpenFile={(filePath) => {
                          void openFileAtLine(filePath, 1, 1);
                          setFilesTabOpen(true);
                          setCodeRightSidebarOpen(true);
                          setCodeRightSidebarTab("files");
                          if (!codeSidebarExpanded) ensureFilesSplitWidth();
                        }}
                        onSteer={(msg?: string) => void steerSession(msg)}
                        isolateWorktree={isolateWorktree}
                        onToggleIsolateWorktree={setIsolateWorktree}
                        supervisorConfig={supervisorConfig}
                        onUpdateSupervisorConfig={updateSupervisorConfig}
                        onOpenSupervisorSettings={() => openSettingsSection("appearance")}
                      />
                    </div>
                    {codeRightSidebarOpen && (
                      <aside
                        className={`workbench-right-sidebar ${isResizingCodeRightSidebar ? "resizing" : ""}`}
                        style={{
                          width: codeSidebarExpanded ? Math.max(codeRightSidebarWidth, 840) : codeRightSidebarWidth,
                          maxWidth: "85%",
                          height: "100%",
                          borderLeft: "1px solid var(--border-default)",
                          background: "var(--bg-surface)",
                          display: "flex",
                          flexDirection: "column",
                          minWidth: 320,
                          position: "relative",
                          zIndex: 10,
                          transition: isResizingCodeRightSidebar ? "none" : "width 0.2s cubic-bezier(0.16, 1, 0.3, 1)",
                        }}
                      >
                        {/* Draggable left edge resize handle */}
                        <div
                          className="sidebar-resize-handle"
                          onPointerDown={handleCodeResizePointerDown}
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
                                className={`sidebar-tab ${codeRightSidebarTab === "inspector" ? "active" : ""}`}
                                onClick={() => setCodeRightSidebarTab("inspector")}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") setCodeRightSidebarTab("inspector");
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

                            {filesTabOpen && (
                              <div
                                role="button"
                                tabIndex={0}
                                className={`sidebar-tab ${codeRightSidebarTab === "files" ? "active" : ""}`}
                                onClick={() => setCodeRightSidebarTab("files")}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") setCodeRightSidebarTab("files");
                                }}
                                title="Workspace Files & Editor (auto-updating)"
                              >
                                <Folder size={12} />
                                <span className="sidebar-tab-text">Files</span>
                                {workspaceFileCount > 0 && <span className="sidebar-tab-badge">{workspaceFileCount}</span>}
                                <button
                                  type="button"
                                  className="sidebar-tab-close-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    closeSidebarTab("files");
                                  }}
                                  title="Close Files"
                                >
                                  <X size={11} />
                                </button>
                              </div>
                            )}

                            {diffTabOpen && (
                              <div
                                role="button"
                                tabIndex={0}
                                className={`sidebar-tab ${codeRightSidebarTab === "diff" ? "active" : ""}`}
                                onClick={() => setCodeRightSidebarTab("diff")}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") setCodeRightSidebarTab("diff");
                                }}
                                title="Review changes"
                              >
                                <GitBranch size={12} />
                                <span className="sidebar-tab-text">Review</span>
                                {diff.length > 0 && <span className="sidebar-tab-badge">{diff.length}</span>}
                                <button
                                  type="button"
                                  className="sidebar-tab-close-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    closeSidebarTab("diff");
                                  }}
                                  title="Close Review"
                                >
                                  <X size={11} />
                                </button>
                              </div>
                            )}

                            {terminalTabOpen && (
                              <div
                                role="button"
                                tabIndex={0}
                                className={`sidebar-tab ${codeRightSidebarTab === "terminal" ? "active" : ""}`}
                                onClick={() => setCodeRightSidebarTab("terminal")}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") setCodeRightSidebarTab("terminal");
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

                            {codeBrowserTabs.map((tab) => (
                              <div
                                key={tab.id}
                                role="button"
                                tabIndex={0}
                                className={`sidebar-tab ${codeRightSidebarTab === tab.id ? "active" : ""}`}
                                onClick={() => setCodeRightSidebarTab(tab.id)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") setCodeRightSidebarTab(tab.id);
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
                                className={`sidebar-tab ${codeRightSidebarTab === "agent-browser" ? "active" : ""}`}
                                onClick={() => setCodeRightSidebarTab("agent-browser")}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") setCodeRightSidebarTab("agent-browser");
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

                            {codeSelectedArtifact && (
                              <div
                                role="button"
                                tabIndex={0}
                                className={`sidebar-tab ${codeRightSidebarTab === "artifact" ? "active" : ""}`}
                                onClick={() => setCodeRightSidebarTab("artifact")}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") setCodeRightSidebarTab("artifact");
                                }}
                                title={codeSelectedArtifact}
                              >
                                <FileText size={12} />
                                <span className="sidebar-tab-text">{codeSelectedArtifact.split("/").pop() || "Artifact"}</span>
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
                                className={`sidebar-tab ${codeRightSidebarTab === "memory" ? "active" : ""}`}
                                onClick={() => setCodeRightSidebarTab("memory")}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") setCodeRightSidebarTab("memory");
                                }}
                                title="Project & Session Memory"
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
                                className={`sidebar-tab ${codeRightSidebarTab === "context" ? "active" : ""}`}
                                onClick={() => setCodeRightSidebarTab("context")}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") setCodeRightSidebarTab("context");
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

                            {appPanelsByMode.code.map((panelAppId) => {
                              const meta = getAppPluginMeta(panelAppId);
                              if (!meta) return null;
                              const tabId = `app:${panelAppId}`;
                              return (
                                <div
                                  key={tabId}
                                  role="button"
                                  tabIndex={0}
                                  className={`sidebar-tab app-plugin-tab ${codeRightSidebarTab === tabId ? "active" : ""}`}
                                  onClick={() => {
                                    setCodeRightSidebarTab(tabId);
                                    setCodeRightSidebarOpen(true);
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === " ") setCodeRightSidebarTab(tabId);
                                  }}
                                  title={`${meta.title} — MCP ${meta.mcpServer}`}
                                >
                                  <AppPluginIcon appId={panelAppId} size={12} />
                                  <span className="sidebar-tab-text">{meta.title}</span>
                                  <button
                                    type="button"
                                    className="sidebar-tab-close-btn"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      closeCodeAppPanel(panelAppId);
                                    }}
                                    title={`Close ${meta.title}`}
                                  >
                                    <X size={11} />
                                  </button>
                                </div>
                              );
                            })}

                            {/* + Add Tab Button with Dropdown (inside the scroll container right next to the tabs) */}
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
                                      setDiffTabOpen(true);
                                      setCodeRightSidebarTab("diff");
                                      setCodeRightSidebarOpen(true);
                                      setShowAddTabMenu(false);
                                    }}
                                  >
                                    <GitBranch size={13} />
                                    <span>Review</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="sidebar-tab-add-item"
                                    onClick={() => {
                                      setInspectorTabOpen(true);
                                      setCodeRightSidebarTab("inspector");
                                      setCodeRightSidebarOpen(true);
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
                                      setFilesTabOpen(true);
                                      setCodeRightSidebarTab("files");
                                      setCodeRightSidebarOpen(true);
                                      setShowAddTabMenu(false);
                                    }}
                                  >
                                    <Folder size={13} />
                                    <span>Files</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="sidebar-tab-add-item"
                                    onClick={() => {
                                      setTerminalTabOpen(true);
                                      setCodeRightSidebarTab("terminal");
                                      setCodeRightSidebarOpen(true);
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
                                      setCodeRightSidebarTab("memory");
                                      setCodeRightSidebarOpen(true);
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
                                      setCodeRightSidebarTab("context");
                                      setCodeRightSidebarOpen(true);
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
                              onClick={() => setCodeSidebarExpanded((prev) => !prev)}
                              title={codeSidebarExpanded ? "Collapse width" : "Expand width"}
                            >
                              {codeSidebarExpanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
                            </button>

                            <button
                              type="button"
                              className="sidebar-tab-close"
                              onClick={() => setCodeRightSidebarOpen(false)}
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
                              display: codeRightSidebarTab === "inspector" ? "flex" : "none",
                              flex: 1,
                              minHeight: 0,
                              width: "100%",
                              height: "100%",
                            }}
                          >
                            <CodeInspectorSidebar
                              tasks={inspectorTasks}
                              goals={inspectorGoals}
                              onOpenDiff={() => {
                                setDiffTabOpen(true);
                                setCodeRightSidebarTab("diff");
                              }}
                              onOpenFiles={() => {
                                setFilesTabOpen(true);
                                setCodeRightSidebarTab("files");
                                setCodeRightSidebarOpen(true);
                              }}
                              onOpenTerminal={() => {
                                setTerminalTabOpen(true);
                                setCodeRightSidebarTab("terminal");
                              }}
                              onOpenBrowser={() => {
                                addUserBrowserTab();
                              }}
                              onOpenMemory={() => {
                                setMemoryTabOpen(true);
                                setCodeRightSidebarTab("memory");
                              }}
                              onOpenContext={() => {
                                setContextTabOpen(true);
                                setCodeRightSidebarTab("context");
                                setCodeRightSidebarOpen(true);
                              }}
                              onNavigateUrl={(url) => {
                                addUserBrowserTab(url);
                              }}
                              onOpenAllDaemons={() => setShowDaemonsModal(true)}
                            />
                          </div>

                          {/* Sidebar Tab 1b: Unified Workspace Files + Editor Split */}
                          {filesTabOpen && (
                            <div
                              style={{
                                display: codeRightSidebarTab === "files" ? "flex" : "none",
                                flex: 1,
                                minHeight: 0,
                                width: "100%",
                                height: "100%",
                                overflow: "hidden",
                              }}
                            >
                              <CodeFilesPanel
                                projectName={activeProject?.name}
                                files={files}
                                visibleFiles={visibleFiles}
                                expandedFolders={expandedFolders}
                                activeFile={activeFile}
                                gitStatus={gitStatus}
                                onToggleFolder={toggleFolder}
                                onCollapseAll={collapseAllFolders}
                                onOpenFile={handleOpenCodeFile}
                                onRefresh={() => void refreshWorkspaceFiles()}
                                hasOpenFile={Boolean(activeFile)}
                                treeCollapsed={filesTreeCollapsed}
                                onToggleTreeCollapsed={() => setFilesTreeCollapsed((prev) => !prev)}
                                editorNode={
                                  <Suspense fallback={null}>
                                    <MonacoEditorView
                                      activeFile={activeFile}
                                      openFiles={openFiles}
                                      setActiveFile={setActiveFile}
                                      setOpenFiles={setOpenFiles}
                                      content={fileContent}
                                      setContent={setFileContent}
                                      dirty={dirty}
                                      dirtyFiles={dirtyFiles}
                                      save={() => void saveFile()}
                                      onSelectFile={(fp) => void openFile(fp)}
                                      onCloseFile={handleCloseOpenFile}
                                      leadingControl={
                                        filesTreeCollapsed ? (
                                          <button
                                            type="button"
                                            className="code-files-icon-btn"
                                            onClick={() => setFilesTreeCollapsed(false)}
                                            title="Show file tree"
                                            aria-label="Show file tree"
                                          >
                                            <PanelLeft size={13} />
                                          </button>
                                        ) : null
                                      }
                                      revealLocation={revealLocation}
                                    />
                                  </Suspense>
                                }
                              />
                            </div>
                          )}

                          {/* Sidebar Tab 3: Git Diff */}
                          {diffTabOpen && (
                            <div
                              style={{
                                display: codeRightSidebarTab === "diff" ? "flex" : "none",
                                flex: 1,
                                minHeight: 0,
                                width: "100%",
                                height: "100%",
                                overflow: "hidden",
                              }}
                            >
                              <DiffView
                                diff={diff}
                                checkpointId={activeSession?.checkpointId}
                                undoing={undoing}
                                onUndoRun={(id) => void undoRun(id)}
                                onRefresh={() => void refreshDiff()}
                                onRevertFile={(path) => void revertSingleFile(path)}
                                onRevertAll={() => void revertAllChanges()}
                                onInspectFile={(file) => setInspectDiffFile(file)}
                                onRevertHunk={(path, hunkHeader) => void revertSingleHunk(path, hunkHeader)}
                                onStageFile={(path) => void stageFile(path)}
                                onUnstageFile={(path) => void unstageFile(path)}
                                onStageAll={() => void stageAll()}
                                onUnstageAll={() => void unstageAll()}
                                onStageHunk={(path, hunkHeader) => void stageHunk(path, hunkHeader)}
                                onCommit={(msg) => commitChanges(msg)}
                                branches={branches}
                                currentBranch={gitBranch}
                                onCheckoutBranch={(br, create) => checkoutBranch(br, create)}
                              />
                            </div>
                          )}

                          {/* Sidebar Tab 4: Terminal */}
                          {terminalTabOpen && (
                            <div
                              style={{
                                display: codeRightSidebarTab === "terminal" ? "flex" : "none",
                                flex: 1,
                                minHeight: 0,
                                width: "100%",
                                height: "100%",
                                overflow: "hidden",
                              }}
                            >
                              <XTermView
                                projectRoot={worktreeStatus?.worktree?.worktreePath || activeProject?.root}
                                files={files}
                                isVisible={codeRightSidebarTab === "terminal"}
                                onOpenFileAtLine={(filePath, line, col) => {
                                  void openFileAtLine(filePath, line, col);
                                  setFilesTabOpen(true);
                                  setCodeRightSidebarOpen(true);
                                  setCodeRightSidebarTab("files");
                                  if (!codeSidebarExpanded) ensureFilesSplitWidth();
                                }}
                                onFixInAgent={(selection) => {
                                  const prompt = `Fix this terminal error:\n\`\`\`\n${selection.slice(0, 4000)}\n\`\`\``;
                                  if (running) {
                                    void steerSession(prompt);
                                  } else {
                                    void submit(prompt);
                                  }
                                }}
                              />
                            </div>
                          )}

                          {/* Sidebar Tab: User Browser Tabs */}
                          {codeBrowserTabs.map((tab) => (
                            <div
                              key={tab.id}
                              style={{
                                display: codeRightSidebarTab === tab.id ? "flex" : "none",
                                flexDirection: "column",
                                flex: 1,
                                minHeight: 0,
                                width: "100%",
                                height: "100%",
                                position: "relative",
                              }}
                            >
                              <SidebarBrowser
                                sessionId={activeSession?.id}
                                browserScope="code"
                                tabId={tab.id}
                                initialUrl={tab.url}
                                hideTabBar={true}
                                isAgentOnly={false}
                                projectRoot={activeProject?.root}
                                files={files}
                                onSendToAgent={(prompt) => void submit(prompt)}
                                onTitleChange={(title, url) => {
                                  setCodeBrowserTabs((prev) =>
                                    prev.map((t) => (t.id === tab.id ? { ...t, title: title || t.title, url: url || t.url } : t))
                                  );
                                }}
                              />
                            </div>
                          ))}

                          {/* Sidebar Tab: Agent Browser (controlled by agent) */}
                          {agentBrowserTab.active && (
                            <div
                              key="agent-browser-panel"
                              style={{
                                display: codeRightSidebarTab === "agent-browser" ? "flex" : "none",
                                flexDirection: "column",
                                flex: 1,
                                minHeight: 0,
                                width: "100%",
                                height: "100%",
                                position: "relative",
                              }}
                            >
                              <SidebarBrowser
                                sessionId={activeSession?.id}
                                browserScope="code"
                                tabId="agent-browser"
                                initialUrl={agentBrowserTab.url}
                                hideTabBar={true}
                                isAgentOnly={true}
                                projectRoot={activeProject?.root}
                                files={files}
                                onSendToAgent={(prompt) => void submit(prompt)}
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

                          {/* Sidebar Tab 6: Artifact Canvas (Presentations, Docx, etc.) */}
                          {codeSelectedArtifact && (
                            <div
                              style={{
                                display: codeRightSidebarTab === "artifact" ? "flex" : "none",
                                flex: 1,
                                minHeight: 0,
                                width: "100%",
                                height: "100%",
                              }}
                            >
                              <Suspense fallback={null}>
                                <HomeCanvasDrawer
                                  filePath={codeSelectedArtifact}
                                  sessionId={activeSession?.id}
                                  scope="code"
                                  width="100%"
                                  isExpanded={codeSidebarExpanded}
                                  onToggleExpand={() => setCodeSidebarExpanded((p) => !p)}
                                  refreshToken={running ? "running" : `${currentMessages.length}`}
                                  onClose={() => {
                                    setCodeSelectedArtifact(null);
                                    setCodeRightSidebarTab("inspector");
                                  }}
                                  onDownload={(path: string) => {
                                    void api.downloadWorkspaceFile?.(path);
                                  }}
                                  onRefine={(prompt: string) => void submit(prompt)}
                                />
                              </Suspense>
                            </div>
                          )}

                          {/* Sidebar Tab 7: Project & Session Memory */}
                          {memoryTabOpen && (
                            <div
                              style={{
                                display: codeRightSidebarTab === "memory" ? "flex" : "none",
                                flexDirection: "column",
                                flex: 1,
                                minHeight: 0,
                                width: "100%",
                                height: "100%",
                                overflowY: "auto",
                              }}
                            >
                              <MemoryView
                                project={activeProject}
                                session={activeSession}
                                onRemoveFact={(fact) => void removeProjectFact(fact)}
                                onClearSessionMemory={() => void clearSessionMemory()}
                              />
                            </div>
                          )}

                          {/* Sidebar Tab: Context window */}
                          {contextTabOpen && (
                            <div
                              style={{
                                display: codeRightSidebarTab === "context" ? "flex" : "none",
                                flexDirection: "column",
                                flex: 1,
                                minHeight: 0,
                                width: "100%",
                                height: "100%",
                                overflow: "hidden",
                              }}
                            >
                              <ContextPanel
                                contextUsage={currentSessionContextUsage}
                                sessionUsage={currentSessionUsage}
                                activeSession={activeSession}
                                activeSessionId={activeSession?.id}
                                providerId={selectedProviderId}
                                model={selectedModel}
                                providers={providers}
                                definitions={providerDefinitions}
                                running={running}
                                onCompacted={refreshActiveSession}
                              />
                            </div>
                          )}

                          {/* App plugin document workspaces (Presentations / Documents / Spreadsheets / Notes) */}
                          {appPanelsByMode.code.map((panelAppId) => {
                            const meta = getAppPluginMeta(panelAppId);
                            if (!meta) return null;
                            const tabId = `app:${panelAppId}`;
                            return (
                              <div
                                key={tabId}
                                className="app-panel-tab-host"
                                style={{
                                  display: codeRightSidebarTab === tabId ? "flex" : "none",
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
                                  sessionId={activeSession?.id || "default"}
                                  mode="code"
                                  workspaceFiles={files}
                                  onCloseTab={() => closeCodeAppPanel(panelAppId)}
                                />
                              </div>
                            );
                          })}
                        </div>
                      </aside>
                    )}
                  </div>
                </div>
              )}

              {area === "notebook" && (
                <div className="notebook-area-shell">
                  <div className="notebook-area-main">
                    <NotebookView
                      notebooks={notebook.notebooks}
                  sourceCounts={notebook.sourceCounts}
                  activeNotebook={notebook.activeNotebook}
                  setActiveNotebook={(nb) => notebook.enterNotebook(nb)}
                  sources={notebook.sources}
                  activeChat={notebook.activeChat}
                  stats={notebook.stats}
                  draft={notebook.draft}
                  setDraft={notebook.setDraft}
                  asking={notebook.asking}
                  notice={notebook.notice}
                  excludedIds={notebook.excludedIds}
                  scopedIds={notebook.scopedIds}
                  streaming={notebook.activeChat ? notebook.streamByChat[notebook.activeChat.id] || "" : ""}
                  workingSteps={notebook.activeChat ? notebook.stepsByChat[notebook.activeChat.id] || [] : []}
                  agentThinking={notebook.activeChat ? notebook.thinkingByChat[notebook.activeChat.id] || "" : ""}
                  passage={notebook.passage}
                  settings={notebook.settings}
                  notes={notebook.notes}
                  documents={notebook.documents}
                  quizzes={notebook.quizzes}
                  flashcards={notebook.flashcards}
                  mindmaps={notebook.mindmaps}
                  generatingDoc={notebook.generatingDoc}
                  generatingQuiz={notebook.generatingQuiz}
                  generatingFlashcards={notebook.generatingFlashcards}
                  generatingMindmap={notebook.generatingMindmap}
                  docSteps={notebook.activeNotebook ? notebook.stepsByChat[`nbdoc:${notebook.activeNotebook.id}`] || [] : []}
                  quizSteps={notebook.activeNotebook ? notebook.stepsByChat[`nbquiz:${notebook.activeNotebook.id}`] || [] : []}
                  fichesSteps={notebook.activeNotebook ? notebook.stepsByChat[`nbfiches:${notebook.activeNotebook.id}`] || [] : []}
                  mapSteps={notebook.activeNotebook ? notebook.stepsByChat[`nbmap:${notebook.activeNotebook.id}`] || [] : []}
                  onGenerateDocument={(kind, format, prompt) => void notebook.generateDocument(kind, format, prompt, selectedProviderId, selectedModel)}
                  onCancelGeneration={(kind) => void notebook.stopGeneration(kind)}
                  onGenerateQuiz={(topic, count, quizType) => void notebook.generateQuiz(topic, count, quizType, selectedProviderId, selectedModel)}
                  onDeleteQuiz={(quiz) => setConfirmDialog({
                    title: `Delete quiz "${quiz.title}"?`,
                    message: "This permanently deletes the quiz. It can't be undone.",
                    confirmLabel: "Delete quiz",
                    danger: true,
                    onConfirm: () => {
                      setConfirmDialog(null);
                      void notebook.removeQuiz(quiz.id);
                    },
                  })}
                  onGenerateFlashcards={(topic, count) => void notebook.generateFlashcards(topic, count, selectedProviderId, selectedModel)}
                  onDeleteFlashcards={(set) => setConfirmDialog({
                    title: `Delete flashcards "${set.title}"?`,
                    message: "This permanently deletes the card set. It can't be undone.",
                    confirmLabel: "Delete flashcards",
                    danger: true,
                    onConfirm: () => {
                      setConfirmDialog(null);
                      void notebook.removeFlashcards(set.id);
                    },
                  })}
                  onGenerateMindmap={(topic) => void notebook.generateMindmap(topic, selectedProviderId, selectedModel)}
                  onDeleteMindmap={(map) => setConfirmDialog({
                    title: `Delete mind map "${map.title}"?`,
                    message: "This permanently deletes the mind map. It can't be undone.",
                    confirmLabel: "Delete mind map",
                    danger: true,
                    onConfirm: () => {
                      setConfirmDialog(null);
                      void notebook.removeMindmap(map.id);
                    },
                  })}
                  summaries={notebook.summaries}
                  generatingSummary={notebook.generatingSummary}
                  summarySteps={notebook.activeNotebook ? notebook.stepsByChat[`nbsum:${notebook.activeNotebook.id}`] || [] : []}
                  onGenerateSummary={(topic, length) => void notebook.generateSummary(topic, length, selectedProviderId, selectedModel)}
                  onDeleteSummary={(summary) => setConfirmDialog({
                    title: `Delete summary "${summary.title}"?`,
                    message: "This permanently deletes the summary. It can't be undone.",
                    confirmLabel: "Delete summary",
                    danger: true,
                    onConfirm: () => {
                      setConfirmDialog(null);
                      void notebook.removeSummary(summary.id);
                    },
                  })}
                  audioOverviews={notebook.audioOverviews}
                  generatingAudio={notebook.generatingAudio}
                  audioSteps={notebook.activeNotebook ? notebook.stepsByChat[`nbaudio:${notebook.activeNotebook.id}`] || [] : []}
                  onGenerateAudio={(topic) => void notebook.generateAudioOverview(topic, selectedProviderId, selectedModel)}
                  onDeleteAudio={(audio) => setConfirmDialog({
                    title: `Delete audio overview "${audio.title}"?`,
                    message: "This permanently deletes the audio overview script. It can't be undone.",
                    confirmLabel: "Delete audio overview",
                    danger: true,
                    onConfirm: () => {
                      setConfirmDialog(null);
                      void notebook.removeAudioOverview(audio.id);
                    },
                  })}
                  onDownloadDocument={(id) => void notebook.downloadDocument(id)}
                  onDeleteDocument={(doc) => setConfirmDialog({
                    title: `Delete document "${doc.title}"?`,
                    message: "This permanently deletes the document — the generated file on disk is removed too.",
                    confirmLabel: "Delete document",
                    danger: true,
                    onConfirm: () => {
                      setConfirmDialog(null);
                      void notebook.removeDocument(doc.id);
                    },
                  })}
                  onCreateNotebook={(name) => void notebook.createNotebook(name)}
                  onDeleteNotebook={(nb) => setConfirmDialog({
                    title: `Delete session "${nb.name}"?`,
                    message: "This permanently deletes the session with all its sources, index, chats, notes, and generated outputs.",
                    confirmLabel: "Delete session",
                    danger: true,
                    onConfirm: () => {
                      setConfirmDialog(null);
                      void notebook.removeNotebook(nb.id);
                    },
                  })}
                  onPickFiles={() => void notebook.uploadFromPicker()}
                  onImportYouTube={(url) => void notebook.importYouTube(url)}
                  onImportWebsite={(url) => void notebook.importWebsite(url)}
                  onBrowserFiles={(browserFiles) => void notebook.uploadBrowserFiles(browserFiles)}
                  importingLink={notebook.importingLink}
                  isUploading={notebook.isUploading}
                  ingestDetail={notebook.ingestDetail}
                  onRefresh={() => {
                    if (notebook.activeNotebook) void notebook.refreshNotebookDetail(notebook.activeNotebook.id);
                  }}
                  onToggleScope={(id) => notebook.toggleScope(id)}
                  onSetScopeExcluded={(ids) => notebook.setScopeExcluded(ids)}
                  onResetScope={() => notebook.resetScope()}
                  onOpenPassage={(chunkId) => void notebook.openPassage(chunkId)}
                  onClosePassage={() => notebook.closePassage()}
                  onPassageAction={(action, passage) => {
                    const citation = {
                      index: 1,
                      sourceId: passage.sourceId,
                      sourceName: passage.sourceName,
                      chunkId: passage.chunkId,
                      heading: passage.headingPath.join(" › ") || passage.sourceName,
                      excerpt: passage.text.slice(0, 400),
                      snippet: passage.text.replace(/\s+/g, " ").slice(0, 200),
                      score: 1,
                    };
                    if (action === "save") {
                      void notebook.saveNote({ title: passage.headingPath.at(-1) || passage.sourceName, content: passage.text, citations: [citation] });
                      return;
                    }
                    const prompts = {
                      explain: "Explain this passage clearly, define the important terms, and stay grounded in my notebook sources.",
                      simplify: "Rewrite this passage in simpler language without losing important meaning.",
                      compare: "Compare this passage with the other relevant sources in my notebook. Point out agreements, differences, and uncertainty.",
                      quiz: "Create a short quiz about this passage. Ask me one question at a time and wait for my answer.",
                    } as const;
                    notebook.closePassage();
                    void notebook.ask(selectedProviderId, selectedModel, selectedEffort || undefined, 8, `${prompts[action]}\n\nPassage from ${passage.sourceName} (${passage.headingPath.join(" › ")}):\n${passage.text}`);
                  }}
                  onSaveInstructions={(value) => void notebook.saveInstructions(value)}
                  onSaveNote={(note) => void notebook.saveNote(note)}
                  onDeleteNote={(note) => setConfirmDialog({
                    title: `Delete note "${note.title}"?`,
                    message: "This permanently deletes the note. It can't be undone.",
                    confirmLabel: "Delete note",
                    danger: true,
                    onConfirm: () => {
                      setConfirmDialog(null);
                      void notebook.removeNote(note.id);
                    },
                  })}
                  onRename={(name) => void notebook.renameCurrentNotebook(name)}
                  onReindexAll={() => void notebook.reindexAll()}
                  onDeleteSource={(source) => setConfirmDialog({
                    title: `Delete source "${source.filename}"?`,
                    message: "This removes the file and all its derived index data. Re-upload it to restore.",
                    confirmLabel: "Delete source",
                    danger: true,
                    onConfirm: async () => {
                      setConfirmDialog(null);
                      if (!notebook.activeNotebook) return;
                      try {
                        await (api as unknown as { notebookDeleteSource: (a: string, b: string) => Promise<unknown> }).notebookDeleteSource(notebook.activeNotebook.id, source.id);
                        await notebook.refreshNotebookDetail(notebook.activeNotebook.id);
                      } catch (error) {
                        notebook.setNotice(error instanceof Error ? error.message : "Delete failed.");
                      }
                    },
                  })}
                  onReindexSource={async (sourceId) => {
                    if (!notebook.activeNotebook) return;
                    try {
                      notebook.setNotice("Re-indexing source…");
                      await (api as unknown as { notebookReindexSource: (a: string, b: string) => Promise<unknown> }).notebookReindexSource(notebook.activeNotebook.id, sourceId);
                      await notebook.refreshNotebookDetail(notebook.activeNotebook.id);
                      notebook.setNotice("Source re-indexed.");
                    } catch (error) {
                      notebook.setNotice(error instanceof Error ? error.message : "Re-index failed.");
                    }
                  }}
                  onAsk={() => void notebook.ask(selectedProviderId, selectedModel, selectedEffort)}
                  onStop={() => void notebook.stopAsk()}
                  onExitToSessions={() => notebook.exitToSessions()}
                  onHandoffToCode={(prompt) => {
                    void enterCode();
                    setDraft(prompt);
                  }}
                  onHandoffToHome={(prompt) => {
                    void enterHome();
                    home.setDraft(prompt);
                  }}
                  selectedProviderId={selectedProviderId}
                  selectedModel={selectedModel}
                  selectedEffort={selectedEffort}
                  providers={providers}
                  definitions={providerDefinitions}
                  switchModel={(pId, m, eff) => void switchModel(pId, m, eff)}
                  onOpenProviders={() => setShowProviders(true)}
                  hasProvider={providers.length > 0}
                  customCommands={customCommands}
                    />
                  </div>
                  {appPanelsByMode.notebook.length > 0 && (
                    <aside
                      className="workbench-right-sidebar app-plugin-dock"
                      style={{
                        width: 460,
                        minWidth: 320,
                        maxWidth: "60%",
                        height: "100%",
                        borderLeft: "1px solid var(--border-default)",
                        background: "var(--bg-surface)",
                        display: "flex",
                        flexDirection: "column",
                        position: "relative",
                        zIndex: 10,
                        flexShrink: 0,
                      }}
                    >
                      <div className="sidebar-tab-strip">
                        <div className="sidebar-tabs-scroll-container">
                          {appPanelsByMode.notebook.map((panelAppId) => {
                            const meta = getAppPluginMeta(panelAppId);
                            if (!meta) return null;
                            const tabId = `app:${panelAppId}`;
                            return (
                              <div
                                key={tabId}
                                role="button"
                                tabIndex={0}
                                className={`sidebar-tab app-plugin-tab ${activeNotebookAppTab === tabId ? "active" : ""}`}
                                onClick={() => setNotebookAppTab(tabId)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") setNotebookAppTab(tabId);
                                }}
                                title={`${meta.title} — MCP ${meta.mcpServer}`}
                              >
                                <AppPluginIcon appId={panelAppId} size={12} />
                                <span className="sidebar-tab-text">{meta.title}</span>
                                <button
                                  type="button"
                                  className="sidebar-tab-close-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    closeNotebookAppPanel(panelAppId);
                                  }}
                                  title={`Close ${meta.title}`}
                                >
                                  <X size={11} />
                                </button>
                              </div>
                            );
                          })}
                        </div>
                        <div style={{ flex: 1 }} />
                      </div>
                      <div style={{ display: "flex", flex: 1, minHeight: 0, width: "100%", height: "100%", position: "relative" }}>
                        {appPanelsByMode.notebook.map((panelAppId) => {
                          const meta = getAppPluginMeta(panelAppId);
                          if (!meta) return null;
                          const tabId = `app:${panelAppId}`;
                          return (
                            <div
                              key={tabId}
                              className="app-panel-tab-host"
                              style={{
                                display: activeNotebookAppTab === tabId ? "flex" : "none",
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
                                sessionId={notebook.activeChat?.id || "notebook"}
                                mode="notebook"
                                workspaceFiles={[]}
                                onCloseTab={() => closeNotebookAppPanel(panelAppId)}
                              />
                            </div>
                          );
                        })}
                      </div>
                    </aside>
                  )}
                </div>
              )}
            </Suspense>
          </ErrorBoundary>
        </div>
      </main>

      {/* Global Modals & Palettes. Inline boundary: modals were outside every
          error boundary, so one throw during modal render unmounted the whole
          root to a blank window. */}
      <ErrorBoundary variant="inline" label="modals">
      {showCommandPalette && (
        <CommandPalette
          open={showCommandPalette}
          onClose={() => setShowCommandPalette(false)}
          mainArea={area}
          onSwitchArea={(targetArea) => {
            if (targetArea === "home") void enterHome();
            else if (targetArea === "code") void enterCode();
            else if (targetArea === "notebook") enterNotebook();
          }}
          onNewHomeChat={() => void home.createChat()}
          onNewCodeSession={() => void createSession()}
          onNewNotebook={() => void notebook.createNotebook("New notebook")}
          onOpenProject={() => void openProjectFromDialog()}
          onToggleLeftSidebar={() => setSidebarCollapsed((v) => !v)}
          onToggleRightDrawer={() => {
            if (area === "code") setCodeRightSidebarOpen((v) => !v);
          }}
          onOpenContextTab={(tab) => {
            if (area !== "code") void enterCode();
            setCodeRightSidebarOpen(true);
            if (tab === "files") {
              setFilesTabOpen(true);
              setCodeRightSidebarTab("files");
            } else if (tab === "diff") {
              setDiffTabOpen(true);
              setCodeRightSidebarTab("diff");
            } else if (tab === "terminal") {
              setTerminalTabOpen(true);
              setCodeRightSidebarTab("terminal");
            } else if (tab === "browser") {
              addUserBrowserTab();
            } else if (tab === "memory") {
              setMemoryTabOpen(true);
              setCodeRightSidebarTab("memory");
            } else if (tab === "artifacts") {
              setInspectorTabOpen(true);
              setCodeRightSidebarTab("inspector");
            }
          }}
          onOpenSettingsSection={(sec) => openSettingsSection(sec)}
          sessions={sessions}
          homeSessions={home.sessions}
          notebooks={notebook.notebooks}
          onSelectCodeSession={(id) => void activateSession(id)}
          onSelectHomeSession={(id) => void home.selectChat(id)}
          onSelectNotebook={(id) => {
            const match = notebook.notebooks.find((n) => n.id === id);
            if (match) notebook.enterNotebook(match);
          }}
        />
      )}

      {showSettings && (
        <SettingsModal
          area={area}
          hasProject={Boolean(activeProject)}
          skillsEnabled={skillsEnabled}
          onToggleSkills={async (enabled) => {
            setSkillsEnabled(enabled);
            await api.saveSkillsConfig({ enabled });
          }}
          rulesEnabled={rulesEnabled}
          onToggleRules={async (enabled) => {
            setRulesEnabled(enabled);
            await api.saveRulesConfig({ enabled });
          }}
          providers={providers}
          providerDefinitions={providerDefinitions}
          onProvidersChange={handleProvidersChange}
          supervisorConfig={supervisorConfig}
          onUpdateSupervisorConfig={updateSupervisorConfig}
          onManageServices={() => {
            setShowSettings(false);
            setShowDaemonsModal(true);
          }}
          updater={updater}
          appVersion={appVersion}
          onCheckUpdates={() => void api.checkForUpdates()}
          onQuitAndInstall={() => void api.quitAndInstallUpdate()}
          onClose={() => setShowSettings(false)}
          initialSection={settingsInitialSection}
        />
      )}

      {showMarketplace && (
        <PluginMarketplacePage
          hasProject={Boolean(activeProject)}
          activeMode={area}
          onClose={() => setShowMarketplace(false)}
          onOpenAppPanel={(appId, modes) => {
            setShowMarketplace(false);
            openAppPanel(appId, modes);
          }}
          onUseAppWithAgent={useAppWithAgent}
        />
      )}

      {showProviders && (
        <ProviderModal
          providers={providers}
          definitions={providerDefinitions}
          onProvidersChange={handleProvidersChange}
          onClose={() => setShowProviders(false)}
        />
      )}

      {showMcp && (
        <McpModal
          onClose={() => setShowMcp(false)}
        />
      )}

      {showSkills && (
        <SkillsModal
          hasProject={Boolean(activeProject)}
          enabled={skillsEnabled}
          onToggle={async (enabled) => {
            setSkillsEnabled(enabled);
            await api.saveSkillsConfig({ enabled });
          }}
          onClose={() => setShowSkills(false)}
        />
      )}

      {showDaemonsModal && (
        <DaemonsModal
          onClose={() => setShowDaemonsModal(false)}
        />
      )}

      {showScheduledJobs && (
        <ScheduledJobsModal
          projects={projects.map((project) => ({ id: project.id, name: project.name, root: project.root }))}
          providers={providers.map((provider) => ({
            id: provider.id,
            label: provider.label,
            provider: provider.provider,
            models: provider.models || [],
            enabled: provider.enabled,
          }))}
          activeProjectId={activeProject?.id}
          onClose={() => {
            setShowScheduledJobs(false);
            void refreshSessions();
          }}
          onDataChanged={() => void refreshSessions()}
        />
      )}

      {showChannels && (
        <ChannelsModal
          projects={projects.map((project) => ({ id: project.id, name: project.name, root: project.root }))}
          providers={providers.map((provider) => ({
            id: provider.id,
            label: provider.label,
            provider: provider.provider,
            models: provider.models || [],
            enabled: provider.enabled,
          }))}
          activeProjectId={activeProject?.id}
          onClose={() => {
            setShowChannels(false);
            void refreshSessions();
          }}
        />
      )}

      {showRulesModal && (
        <ProjectRulesModal
          ruleFiles={projectRules?.ruleFiles || []}
          onClose={() => setShowRulesModal(false)}
        />
      )}

      {/* Human in the loop approval request modal */}
      {approvalRequest && (
        <div className="modal-overlay">
          <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <TriangleAlert size={18} style={{ color: "var(--warning)" }} />
                <span>Command Approval Request</span>
                {approvalQueue.length > 1 && (
                  <span style={{ fontSize: 11, padding: "2px 7px", borderRadius: 999, background: "var(--bg-elevated)", border: "1px solid var(--border-default)", color: "var(--text-secondary)" }}>
                    1 of {approvalQueue.length}
                  </span>
                )}
              </div>
            </div>
            <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <p>{approvalRequest.reason}</p>
              <pre><code>{approvalRequest.command}</code></pre>
              <small style={{ color: "var(--text-tertiary)" }}>Working directory: {approvalRequest.cwd}</small>
              {approvalRequest.runId && (
                <small style={{ color: "var(--text-tertiary)" }}>Run: {approvalRequest.runId}</small>
              )}
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => void answerApproval("deny")}>Deny (N)</button>
              <button className="btn btn-secondary" onClick={() => void answerApproval("session")}>Allow for run (A)</button>
              <button className="btn btn-primary" onClick={() => void answerApproval("once")}>Allow once (Y)</button>
            </div>
          </div>
        </div>
      )}

      {/* Agent question modal */}
      {userQuestion && (
        <div className="modal-overlay">
          <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-title">Agent Question</div>
            </div>
            <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {userQuestion.questions.map((q) => (
                <div key={q.header} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <strong>{q.header}</strong>
                  <p>{q.question}</p>
                  {q.options.length > 0 && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {q.options.map((opt) => (
                        <button
                          key={opt}
                          className={`btn btn-sm ${questionAnswers[q.header] === opt ? "btn-primary" : "btn-secondary"}`}
                          onClick={() => setQuestionAnswers((curr) => ({ ...curr, [q.header]: opt }))}
                        >
                          {opt}
                        </button>
                      ))}
                    </div>
                  )}
                  <input
                    type="text"
                    className="input"
                    placeholder="Or type a custom answer…"
                    value={questionAnswers[q.header] || ""}
                    onChange={(e) => setQuestionAnswers((curr) => ({ ...curr, [q.header]: e.target.value }))}
                  />
                </div>
              ))}
            </div>
            <div className="modal-footer">
              <button
                className="btn btn-secondary"
                onClick={() => {
                  const id = userQuestion.id;
                  setUserQuestionQueue((prev) => prev.filter((item) => item.id !== id));
                  void (api as unknown as { resolveUserQuestion: (id: string, a: null, c: boolean) => Promise<unknown> }).resolveUserQuestion(id, null, true);
                }}
              >
                Skip
              </button>
              <button
                className="btn btn-primary"
                onClick={() => {
                  const id = userQuestion.id;
                  const answers = { ...questionAnswers };
                  setUserQuestionQueue((prev) => prev.filter((item) => item.id !== id));
                  void (api as unknown as { resolveUserQuestion: (id: string, a: Record<string, string>) => Promise<unknown> }).resolveUserQuestion(id, answers);
                }}
              >
                Send answers
              </button>
            </div>
          </div>
        </div>
      )}

      {attachmentPreview && (
        <Suspense fallback={null}>
          <AttachmentPreviewModal
            attachment={attachmentPreview}
            onClose={() => setAttachmentPreview(null)}
          />
        </Suspense>
      )}

      {workspacePreviewPath && (
        <Suspense fallback={null}>
          <FilePreviewModal
            filePath={workspacePreviewPath}
            onClose={() => setWorkspacePreviewPath(null)}
            onDownload={(file) => { void api.downloadWorkspaceFile(file); }}
            load={() => api.readWorkspaceFileBase64(workspacePreviewPath)}
          />
        </Suspense>
      )}

      {inspectDiffFile && (
        <Suspense fallback={null}>
          <MonacoDiffModal
            fileName={inspectDiffFile.name || inspectDiffFile.path.split("/").pop() || inspectDiffFile.path}
            filePath={inspectDiffFile.path}
            patch={inspectDiffFile.patch}
            additions={inspectDiffFile.additions}
            deletions={inspectDiffFile.deletions}
            onClose={() => setInspectDiffFile(null)}
            onRevertFile={(file) => {
              setInspectDiffFile(null);
              void revertSingleFile(file);
            }}
          />
        </Suspense>
      )}

      {activeArtifact && (
        <Suspense fallback={null}>
          <ArtifactViewer
            artifact={activeArtifact}
            onClose={() => setActiveArtifact(null)}
            onApproveAndExecute={(plan) => {
              setActiveArtifact(null);
              void submit(`Approved plan — proceed to implement:\n\n${plan}`);
            }}
          />
        </Suspense>
      )}

      {confirmDialog && (
        <ConfirmModal
          title={confirmDialog.title}
          message={confirmDialog.message}
          confirmLabel={confirmDialog.confirmLabel}
          danger={confirmDialog.danger}
          onConfirm={() => {
            confirmDialog.onConfirm();
            setConfirmDialog(null);
          }}
          onCancel={() => setConfirmDialog(null)}
        />
      )}
      </ErrorBoundary>

      {/* Top Window Controls (anchored right: 150px so header buttons receive clicks directly) */}
      <div className="window-drag-region">
        {updater.status === "downloaded" && (
          <button
            type="button"
            className="badge badge-success"
            style={{ marginRight: 12, cursor: "pointer" }}
            onClick={() => void api.quitAndInstallUpdate()}
          >
            <Download size={11} /> Restart to update
          </button>
        )}
        <WindowControls />
      </div>

      {/* Fullscreen overlay for inline visual blocks & mermaid diagrams */}
      <VisualFullscreenLayer />

      {/* Background Agent Webviews Host for real in-browser navigation & inspection */}
      <AgentBrowserHost />

      {sidebarMenu && (
        <SidebarContextMenu
          anchorRect={sidebarMenu.anchorRect}
          items={sidebarMenuItems}
          onClose={() => setSidebarMenu(null)}
        />
      )}

      {/* Global Vault unlock + fill-confirmation prompts (metadata only) */}
      <VaultPromptHost />
    </div>
  );
}

export default App;
