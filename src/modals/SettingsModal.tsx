import React, { useEffect, useState } from "react";
import { Eye, EyeOff, KeyRound, FolderOpen, ChevronLeft, ChevronRight, Globe, Puzzle, Server, Terminal, Download, Upload, RefreshCw, Loader2, Check, BookOpen, Plus, Settings2, Trash2, X, Palette, FileText, Shield, ShieldCheck, Search, Sparkles, SlidersHorizontal, Store, Keyboard, HardDrive, Activity, Mic, Volume2 } from "lucide-react";
import { Toggle } from "../components/common/Toggle.js";
import { ProviderManager } from "../components/settings/ProviderManager.js";
import { McpManager } from "../components/settings/McpManager.js";
import { SkillsManager } from "../components/settings/SkillsManager.js";
import { VaultSettings } from "../components/settings/VaultSettings.js";
import { ProviderModelSelect } from "../components/settings/ProviderModelSelect.js";
import { MemoryRow } from "../views/MemoryView.js";
import { APP_THEMES, applyTheme, getStoredThemeId } from "../state/theme.js";
import { resolveModelEfforts, formatEffortLabel } from "../utils/modelEfforts.js";
import type { EmbeddingEndpointKind, EmbeddingProviderConfig, ProviderConfig, ProviderDefinition, SupervisorConfig, UpdaterState } from "../types.js";

export type SettingsSection = "appearance" | "browser" | "vault" | "providers" | "voice" | "notebook" | "mcp" | "skills" | "rules" | "insights" | "services" | "updates" | "workspace" | "shortcuts" | "storage" | "migration";

export function SettingsModal({
  area,
  hasProject,
  skillsEnabled,
  onToggleSkills,
  rulesEnabled,
  onToggleRules,
  providers,
  providerDefinitions,
  onProvidersChange,
  supervisorConfig,
  onUpdateSupervisorConfig,
  onManageServices,
  updater,
  appVersion,
  onCheckUpdates,
  onQuitAndInstall,
  onClose,
  initialSection,
}: {
  area: "home" | "code" | "notebook";
  hasProject: boolean;
  skillsEnabled: boolean;
  onToggleSkills: (enabled: boolean) => Promise<void>;
  rulesEnabled: boolean;
  onToggleRules: (enabled: boolean) => Promise<void>;
  providers: ProviderConfig[];
  providerDefinitions: ProviderDefinition[];
  onProvidersChange: (providers: ProviderConfig[]) => void;
  supervisorConfig?: SupervisorConfig;
  onUpdateSupervisorConfig?: (patch: Partial<SupervisorConfig>) => void | Promise<void>;
  onManageServices: () => void;
  updater: UpdaterState;
  appVersion: string;
  onCheckUpdates: () => void;
  onQuitAndInstall: () => void;
  onClose: () => void;
  initialSection?: string;
}) {
const VALID_SECTIONS = new Set<SettingsSection>([
  "appearance", "browser", "vault", "providers", "voice", "notebook", "mcp", "skills",
  "rules", "insights", "services", "updates", "workspace",
  "shortcuts", "storage", "migration",
]);

function normalizeSection(sec?: string): SettingsSection {
  return sec && VALID_SECTIONS.has(sec as SettingsSection) ? (sec as SettingsSection) : "appearance";
}

  const api = window.nexus;
  // Full-page settings: Escape returns to the app unless a nested dialog
  // (ConfirmModal, plugin modal, …) is open above this page.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector(".modal-layer")) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  const [section, setSection] = useState<SettingsSection>(() => normalizeSection(initialSection));
  useEffect(() => {
    if (initialSection) setSection(normalizeSection(initialSection));
  }, [initialSection]);
  const [navSearch, setNavSearch] = useState("");
  const [themeId, setThemeId] = useState(() => getStoredThemeId());
  const [themeNote, setThemeNote] = useState("");
  const [layoutVisuals, setLayoutVisuals] = useState<"auto" | "rich" | "simple">("auto");
  const [layoutVisualsNote, setLayoutVisualsNote] = useState("");
  const [localSupervisor, setLocalSupervisor] = useState<SupervisorConfig>(
    () => supervisorConfig ?? { enabled: false, providerId: "", model: "", effort: "", trigger: "adaptive" }
  );
  const [supervisorNote, setSupervisorNote] = useState("");
  useEffect(() => {
    if (supervisorConfig) setLocalSupervisor(supervisorConfig);
  }, [supervisorConfig]);
  const [headless, setHeadless] = useState(true);
  const [editPolicy, setEditPolicy] = useState<"auto" | "ask">("auto");
  const [editPolicyNote, setEditPolicyNote] = useState("");
  const [commandSandbox, setCommandSandbox] = useState<"off" | "auto" | "strict">("off");
  const [sandboxPlatform, setSandboxPlatform] = useState<string>("");
  const [sandboxNote, setSandboxNote] = useState("");
  const [executionBackendKind, setExecutionBackendKind] = useState<"local" | "docker" | "ssh" | "singularity" | "modal" | "daytona">("local");
  const [dockerImage, setDockerImage] = useState("");
  const [dockerHardened, setDockerHardened] = useState(true);
  const [dockerNetwork, setDockerNetwork] = useState<"bridge" | "none">("bridge");
  const [dockerMemory, setDockerMemory] = useState("");
  const [dockerCpus, setDockerCpus] = useState("");
  const [sshTarget, setSshTarget] = useState("");
  const [sshPort, setSshPort] = useState("");
  const [sshRoot, setSshRoot] = useState("");
  const [sshRemoteFiles, setSshRemoteFiles] = useState(false);
  const [singularityImage, setSingularityImage] = useState("");
  const [modalApp, setModalApp] = useState("");
  const [daytonaWorkspace, setDaytonaWorkspace] = useState("");
  const [executionNote, setExecutionNote] = useState("");
  // Phase 8: Profiles, Persona (SOUL.md), Memory Provider, Approval Mode, API Server, CDP
  const [profilesList, setProfilesList] = useState<Array<{ id: string; name: string }>>([]);
  const [activeProfileId, setActiveProfileId] = useState("default");
  const [newProfileName, setNewProfileName] = useState("");
  const [personaId, setPersonaId] = useState("default");
  const [personaOptions, setPersonaOptions] = useState<Array<{ id: string; name: string; description: string }>>([]);
  const [soulContent, setSoulContent] = useState("");
  const [memProviderKind, setMemProviderKind] = useState<"builtin" | "honcho" | "mem0">("builtin");
  const [memProviderBaseUrl, setMemProviderBaseUrl] = useState("");
  const [memProviderKey, setMemProviderKey] = useState("");
  const [memProviderUserId, setMemProviderUserId] = useState("");
  const [memProviderWorkspace, setMemProviderWorkspace] = useState("");
  const [approvalMode, setApprovalMode] = useState<"manual" | "smart">("manual");
  const [apiServerEnabled, setApiServerEnabled] = useState(false);
  const [apiServerPort, setApiServerPort] = useState("8787");
  const [browserCdpUrl, setBrowserCdpUrl] = useState("");
  const [hermesNote, setHermesNote] = useState("");
  const [searchBackend, setSearchBackend] = useState<string>("auto");
  const [searchKeys, setSearchKeys] = useState<{ tavily: string; brave: string; exa: string }>({ tavily: "", brave: "", exa: "" });
  const [searxngBaseUrl, setSearxngBaseUrl] = useState("");
  const [searchNote, setSearchNote] = useState("");
  const [rerankEnabled, setRerankEnabled] = useState(false);
  const [rerankProviderId, setRerankProviderId] = useState("");
  const [rerankModel, setRerankModel] = useState("");
  const [rerankNote, setRerankNote] = useState("");
  const [visionEnabled, setVisionEnabled] = useState(true);
  const [visionProviderId, setVisionProviderId] = useState("");
  const [visionModel, setVisionModel] = useState("");
  const [visionNote, setVisionNote] = useState("");
  const [parserEnabled, setParserEnabled] = useState(false);
  const [parserProvider, setParserProvider] = useState<"local" | "llamaparse">("local");
  const [parserApiKey, setParserApiKey] = useState("");
  const [parserBaseUrl, setParserBaseUrl] = useState("https://api.cloud.llamaindex.ai");
  const [parserTier, setParserTier] = useState("cost_effective");
  const [parserVersion, setParserVersion] = useState("latest");
  const [parserTimeout, setParserTimeout] = useState("600");
  const [parserNote, setParserNote] = useState("");
  const [notebookSubTab, setNotebookSubTab] = useState<"pipeline" | "parser" | "vision" | "custom">("pipeline");
  const [insightsSummary, setInsightsSummary] = useState<{
    totalRuns: number;
    passedRuns: number;
    failedRuns: number;
    interruptedRuns: number;
    undoneRuns: number;
    totalRepairs: number;
    totalCost: number;
    totalTokens: number;
    avgDurationMs: number;
    avgToolCalls: number;
    passRate: number | null;
    recent: Array<any>;
  } | null>(null);
  const [learnedLessons, setLearnedLessons] = useState<Array<{
    id: string;
    category: string;
    summary: string;
    confidence: number;
    status: string;
    appliedCount: number;
    successCount: number;
    failureCount: number;
    updatedAt: string;
  }>>([]);
  const [draftSkills, setDraftSkills] = useState<Array<{ name: string; description: string; path: string; source: string; modes: string[]; status?: string }>>([]);
  const [skillStats, setSkillStats] = useState<Array<{ name: string; appliedCount: number; successCount: number; failureCount: number; lastOutcome: string; lastUsedAt: string }>>([]);
  const [memoryStats, setMemoryStats] = useState<Array<{ id: string; preview: string; appliedCount: number; successCount: number; failureCount: number; lastOutcome: string; lastUsedAt: string }>>([]);
  const [userModelText, setUserModelText] = useState("");
  const [userModelItems, setUserModelItems] = useState(0);
  const [migrationScan, setMigrationScan] = useState<{
    homeDir: string;
    projectRoot: string;
    sources: Array<{
      source: "claude" | "cursor" | "codex" | "openclaw";
      label: string;
      detected: boolean;
      items: Array<{ id: string; source: string; kind: string; label: string; detail?: string; selectedByDefault: boolean; requiresProject?: boolean }>;
    }>;
  } | null>(null);
  const [migrationLoading, setMigrationLoading] = useState(false);
  const [migrationSelected, setMigrationSelected] = useState<Record<string, boolean>>({});
  const [migrationKeys, setMigrationKeys] = useState(false);
  const [migrationNote, setMigrationNote] = useState("");
  const [migrationBusy, setMigrationBusy] = useState("");

  async function loadMigration() {
    setMigrationLoading(true);
    setMigrationNote("");
    try {
      const scan = await api.scanMigration();
      setMigrationScan(scan);
      const nextSel: Record<string, boolean> = {};
      for (const source of scan?.sources || []) {
        for (const item of source.items || []) nextSel[item.id] = Boolean(item.selectedByDefault);
      }
      setMigrationSelected(nextSel);
    } catch (error) {
      setMigrationNote(error instanceof Error ? error.message : "Could not scan for importable configurations.");
    } finally {
      setMigrationLoading(false);
    }
  }

  async function runMigration(source: "claude" | "cursor" | "codex" | "openclaw") {
    if (!migrationScan) return;
    const sourceScan = migrationScan.sources.find((entry) => entry.source === source);
    if (!sourceScan) return;
    const ids = sourceScan.items
      .filter((item) => (item.kind === "provider-keys" ? migrationKeys : Boolean(migrationSelected[item.id])))
      .map((item) => item.id);
    if (!ids.length) {
      setMigrationNote(`Select at least one ${sourceScan.label} item to import.`);
      return;
    }
    setMigrationBusy(source);
    setMigrationNote("");
    try {
      const res = await api.applyMigration({ source, itemIds: ids, importKeys: migrationKeys });
      const parts = [`imported ${res.imported.length} item${res.imported.length === 1 ? "" : "s"}`];
      if (res.skipped.length) parts.push(`skipped ${res.skipped.length}`);
      if (res.mcpAdded) parts.push(`${res.mcpAdded} MCP server${res.mcpAdded === 1 ? "" : "s"}`);
      if (res.memoryAdded) parts.push(`${res.memoryAdded} memory fact${res.memoryAdded === 1 ? "" : "s"}`);
      if (res.keysAdded) parts.push(`${res.keysAdded} provider key${res.keysAdded === 1 ? "" : "s"}`);
      const firstSkip = res.skipped[0];
      setMigrationNote(`${sourceScan.label}: ${parts.join(" · ")}.${firstSkip ? ` First skip: ${firstSkip.label} — ${firstSkip.reason}.` : ""}`);
      await loadMigration();
    } catch (error) {
      setMigrationNote(error instanceof Error ? error.message : "Import failed.");
    } finally {
      setMigrationBusy("");
    }
  }
  const [skillPatchCandidates, setSkillPatchCandidates] = useState<Array<{ id: string; skillName: string; skillPath: string; description?: string; instructions: string; reason: string; evidence: { sessionId: string; request: string; failureSummary: string; timestamp: string }; status: string; createdAt: string; updatedAt: string }>>([]);
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [insightsNote, setInsightsNote] = useState("");
  const [voiceSttProviderId, setVoiceSttProviderId] = useState("");
  const [voiceSttModel, setVoiceSttModel] = useState("");
  const [voiceTtsProviderId, setVoiceTtsProviderId] = useState("");
  const [voiceTtsModel, setVoiceTtsModel] = useState("");
  const [voiceTtsVoice, setVoiceTtsVoice] = useState("");
  const [voiceLanguage, setVoiceLanguage] = useState("");
  const [voiceAutoSend, setVoiceAutoSend] = useState(true);
  const [voiceStatusInfo, setVoiceStatusInfo] = useState<{
    sttProviders: Array<{ id: string; label: string; provider: string; defaultModel: string }>;
    ttsProviders: Array<{ id: string; label: string; provider: string; defaultModel: string }>;
    hasLocalOsTts: boolean;
    hasLocalOsStt: boolean;
  } | null>(null);
  const [voiceTestBusy, setVoiceTestBusy] = useState(false);
  const [voiceTestNote, setVoiceTestNote] = useState("");

  async function refreshVoiceStatus() {
    try {
      const status = await api.getVoiceStatus?.();
      if (!status) return;
      setVoiceStatusInfo({
        sttProviders: status.sttProviders,
        ttsProviders: status.ttsProviders,
        hasLocalOsTts: status.hasLocalOsTts,
        hasLocalOsStt: status.hasLocalOsStt,
      });
      setVoiceSttProviderId(status.settings.voiceSttProviderId || "");
      setVoiceSttModel(status.settings.voiceSttModel || "");
      setVoiceTtsProviderId(status.settings.voiceTtsProviderId || "");
      setVoiceTtsModel(status.settings.voiceTtsModel || "");
      setVoiceTtsVoice(status.settings.voiceTtsVoice || "");
      setVoiceLanguage(status.settings.voiceLanguage || "");
      setVoiceAutoSend(status.settings.voiceAutoSend !== false);
    } catch { /* ignore */ }
  }

  async function saveVoiceSetting(patch: {
    voiceSttProviderId?: string;
    voiceSttModel?: string;
    voiceTtsProviderId?: string;
    voiceTtsModel?: string;
    voiceTtsVoice?: string;
    voiceLanguage?: string;
    voiceAutoSend?: boolean;
  }) {
    try {
      await api.saveAppSettings?.(patch);
      setVoiceTestNote("Saved.");
      setTimeout(() => setVoiceTestNote((n) => (n === "Saved." ? "" : n)), 1800);
    } catch (err) {
      setVoiceTestNote(err instanceof Error ? err.message : "Failed to save voice setting.");
    }
  }

  async function handleTestVoice() {
    setVoiceTestBusy(true);
    setVoiceTestNote("Synthesizing test clip…");
    try {
      const res = await api.synthesizeSpeech?.({
        text: "Hello! Nexus voice mode is ready.",
        providerId: voiceTtsProviderId || undefined,
        model: voiceTtsModel.trim() || undefined,
        voice: voiceTtsVoice.trim() || undefined,
      });
      if (res?.ok && res.audioBase64) {
        const audio = new Audio(`data:${res.mimeType || "audio/mpeg"};base64,${res.audioBase64}`);
        await audio.play().catch(() => {});
        setVoiceTestNote(`Played via ${res.provider || "configured TTS"}.`);
      } else {
        setVoiceTestNote(res?.error || "No TTS engine responded; browser speech fallback will be used.");
      }
    } catch (err) {
      setVoiceTestNote(err instanceof Error ? err.message : "Voice test failed.");
    } finally {
      setVoiceTestBusy(false);
    }
  }

  async function refreshInsights() {
    setInsightsLoading(true);
    setInsightsNote("");
    try {
      const [summary, lessons, skills, stats, patches, memory, userModel] = await Promise.all([
        typeof api.getTelemetrySummary === "function" ? api.getTelemetrySummary() : Promise.resolve(null),
        typeof api.listLearnedLessons === "function" ? api.listLearnedLessons() : Promise.resolve([]),
        typeof (api as any).listSkills === "function" ? (api as any).listSkills() : Promise.resolve([]),
        typeof api.getSkillStats === "function" ? api.getSkillStats() : Promise.resolve([]),
        typeof api.listSkillPatchCandidates === "function" ? api.listSkillPatchCandidates() : Promise.resolve([]),
        typeof api.getMemoryStats === "function" ? api.getMemoryStats() : Promise.resolve([]),
        typeof api.getUserModel === "function" ? api.getUserModel() : Promise.resolve(null),
      ]);
      if (summary) setInsightsSummary(summary);
      if (Array.isArray(lessons)) setLearnedLessons(lessons);
      if (Array.isArray(skills)) {
        setDraftSkills(skills.filter((s: any) => s?.status === "draft"));
      }
      if (Array.isArray(stats)) setSkillStats(stats);
      if (Array.isArray(patches)) {
        setSkillPatchCandidates(patches.filter((p: any) => p?.status === "pending"));
      }
      if (Array.isArray(memory)) {
        setMemoryStats([...memory].sort((a: any, b: any) => (b.appliedCount ?? 0) - (a.appliedCount ?? 0)).slice(0, 12));
      }
      if (userModel && typeof userModel.text === "string") {
        setUserModelText(userModel.text);
        setUserModelItems(Number(userModel.memoryItems || 0));
      }
    } catch (error) {
      setInsightsNote(error instanceof Error ? error.message : "Could not load self-improvement insights.");
    } finally {
      setInsightsLoading(false);
    }
  }

  useEffect(() => {
    if (section === "insights") {
      void refreshInsights();
    }
    if (section === "migration") {
      void loadMigration();
    }
    if (section === "voice") {
      void refreshVoiceStatus();
    }
  }, [section]);

  useEffect(() => {
    const typed = api as unknown as { getBrowserHeadless?: () => Promise<boolean> };
    if (typeof typed.getBrowserHeadless === "function") {
      typed.getBrowserHeadless().then(setHeadless).catch(() => {});
    }
    const sandboxApi = api as unknown as { getSandboxConfig?: () => Promise<{ commandSandbox?: "off" | "auto" | "strict"; platform?: string }> };
    sandboxApi.getSandboxConfig?.().then((cfg) => {
      const m = cfg?.commandSandbox;
      setCommandSandbox(m === "strict" ? "strict" : m === "auto" ? "auto" : "off");
      if (cfg?.platform) setSandboxPlatform(cfg.platform);
    }).catch(() => {});
    api.getExecutionBackend?.().then((cfg) => {
      const eb = cfg?.executionBackend as Record<string, any> | undefined;
      if (eb?.kind) setExecutionBackendKind(eb.kind);
      setDockerImage(eb?.dockerImage || "");
      setDockerHardened(eb?.dockerHardened !== false);
      setDockerNetwork(eb?.dockerNetwork === "none" ? "none" : "bridge");
      setDockerMemory(eb?.dockerMemory || "");
      setDockerCpus(eb?.dockerCpus || "");
      setSshTarget(eb?.sshTarget || "");
      setSshPort(eb?.sshPort ? String(eb.sshPort) : "");
      setSshRoot(eb?.sshRoot || "");
      setSshRemoteFiles(Boolean(eb?.sshRemoteFiles));
      setSingularityImage(eb?.singularityImage || "");
      setModalApp(eb?.modalApp || "");
      setDaytonaWorkspace(eb?.daytonaWorkspace || "");
    }).catch(() => {});
    api.getAppSettings?.().then((s: any) => {
      if (s?.approvalMode === "smart" || s?.approvalMode === "manual") setApprovalMode(s.approvalMode);
      setApiServerEnabled(Boolean(s?.apiServerEnabled));
      setApiServerPort(s?.apiServerPort ? String(s.apiServerPort) : "8787");
      setBrowserCdpUrl(s?.browserCdpUrl || "");
      if (s?.memoryProvider) {
        setMemProviderKind(s.memoryProvider.kind || "builtin");
        setMemProviderBaseUrl(s.memoryProvider.baseUrl || "");
        setMemProviderKey(s.memoryProvider.apiKey || "");
        setMemProviderUserId(s.memoryProvider.userId || "");
        setMemProviderWorkspace(s.memoryProvider.workspaceId || "");
      }
    }).catch(() => {});
    api.listProfiles?.().then((r) => {
      if (r?.activeProfile) setActiveProfileId(r.activeProfile);
      if (Array.isArray(r?.profiles)) setProfilesList(r.profiles);
    }).catch(() => {});
    api.getPersona?.().then((p) => {
      if (p?.activeId) setPersonaId(p.activeId);
      if (Array.isArray(p?.personas)) setPersonaOptions(p.personas);
      setSoulContent(p?.soul || "");
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const typed = api as unknown as { getNotebookParser?: () => Promise<{ provider: "local" | "llamaparse"; enabled: boolean; apiKey: string; baseUrl: string; tier: string; version: string; timeoutSeconds: number }> };
    typed.getNotebookParser?.().then((value) => {
      setParserEnabled(value.enabled);
      setParserProvider(value.provider);
      setParserApiKey(value.apiKey || "");
      setParserBaseUrl(value.baseUrl || "https://api.cloud.llamaindex.ai");
      setParserTier(value.tier || "cost_effective");
      setParserVersion(value.version || "latest");
      setParserTimeout(String(value.timeoutSeconds || 600));
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const typed = api as unknown as { getAppSettings?: () => Promise<{ notebookRerankEnabled?: boolean; notebookRerankProviderId?: string; notebookRerankModel?: string; notebookVisionEnabled?: boolean; notebookVisionProviderId?: string; notebookVisionModel?: string; theme?: string; editPolicy?: string; homeLayoutVisuals?: "auto" | "rich" | "simple"; supervisorEnabled?: boolean; supervisorProviderId?: string; supervisorModel?: string; supervisorEffort?: string; supervisorTrigger?: "adaptive" | "always" }> };
    typed.getAppSettings?.().then((value) => {
      setEditPolicy(value.editPolicy === "ask" ? "ask" : "auto");
      setLayoutVisuals(value.homeLayoutVisuals === "rich" || value.homeLayoutVisuals === "simple" ? value.homeLayoutVisuals : "auto");
      if (!supervisorConfig) {
        setLocalSupervisor({
          enabled: Boolean(value.supervisorEnabled),
          providerId: value.supervisorProviderId || "",
          model: value.supervisorModel || "",
          effort: value.supervisorEffort || "",
          trigger: value.supervisorTrigger === "always" ? "always" : "adaptive",
        });
      }
      setRerankEnabled(Boolean(value.notebookRerankEnabled));
      setRerankProviderId(value.notebookRerankProviderId || "");
      setRerankModel(value.notebookRerankModel || "");
      setVisionEnabled(value.notebookVisionEnabled !== false);
      setVisionProviderId(value.notebookVisionProviderId || "");
      setVisionModel(value.notebookVisionModel || "");
      if (typeof value.theme === "string" && value.theme) {
        setThemeId(applyTheme(value.theme));
      } else {
        applyTheme(getStoredThemeId());
      }
    }).catch(() => {
      applyTheme(getStoredThemeId());
    });
  }, []);

  async function updateSupervisorSetting(patch: Partial<SupervisorConfig>) {
    const next: SupervisorConfig = { ...localSupervisor, ...patch };
    setLocalSupervisor(next);
    setSupervisorNote("");
    try {
      if (onUpdateSupervisorConfig) {
        await onUpdateSupervisorConfig(patch);
      } else {
        const typed = api as unknown as { saveAppSettings?: (value: unknown) => Promise<unknown> };
        await typed.saveAppSettings?.({
          supervisorEnabled: next.enabled,
          supervisorProviderId: next.providerId,
          supervisorModel: next.model,
          supervisorEffort: next.effort || "",
          supervisorTrigger: next.trigger,
        });
      }
      setSupervisorNote("Supervisor Mode updated.");
    } catch (error) {
      setSupervisorNote(error instanceof Error ? error.message : "Could not save supervisor settings.");
    }
  }

  async function selectLayoutVisuals(next: "auto" | "rich" | "simple") {
    setLayoutVisuals(next);
    setLayoutVisualsNote("");
    try {
      const typed = api as unknown as { saveAppSettings?: (value: unknown) => Promise<unknown> };
      if (typeof typed.saveAppSettings === "function") {
        await typed.saveAppSettings({ homeLayoutVisuals: next });
        setLayoutVisualsNote("Home Layout & Visuals preference updated.");
      }
    } catch (error) {
      setLayoutVisualsNote(error instanceof Error ? error.message : "Could not save layout preference.");
    }
  }

  async function selectTheme(nextId: string) {
    const applied = applyTheme(nextId);
    setThemeId(applied);
    setThemeNote("");
    try {
      const typed = api as unknown as { saveAppSettings?: (value: unknown) => Promise<unknown> };
      if (typeof typed.saveAppSettings === "function") {
        await typed.saveAppSettings({ theme: applied });
      }
    } catch (error) {
      setThemeNote(error instanceof Error ? error.message : "Could not save theme.");
    }
  }

  useEffect(() => {
    const api = (window as any).nexus;
    api?.getSearchConfig?.().then((config: { backend?: string; searxngBaseUrl?: string; hasTavilyKey?: boolean; hasBraveKey?: boolean; hasExaKey?: boolean } | undefined) => {
      if (!config) return;
      setSearchBackend(config.backend || "auto");
      setSearxngBaseUrl(config.searxngBaseUrl || "");
      setSearchKeys({
        tavily: config.hasTavilyKey ? "••••••••" : "",
        brave: config.hasBraveKey ? "••••••••" : "",
        exa: config.hasExaKey ? "••••••••" : "",
      });
    }).catch(() => undefined);
  }, []);

  async function saveSearchConfigUi() {
    const api = (window as any).nexus;
    if (!api?.saveSearchConfig) {
      setSearchNote("Search settings are unavailable in this build.");
      return;
    }
    try {
      const unmask = (value: string) => (/^•+$/.test(value) ? undefined : value);
      await api.saveSearchConfig({
        backend: searchBackend,
        tavilyKey: unmask(searchKeys.tavily),
        braveKey: unmask(searchKeys.brave),
        exaKey: unmask(searchKeys.exa),
        searxngBaseUrl: searchBackend === "searxng" ? searxngBaseUrl : null,
      });
      setSearchNote("Saved. web_search now routes through the selected backend (auto falls back to DuckDuckGo).");
    } catch (error) {
      setSearchNote(error instanceof Error ? error.message : "Could not save search settings.");
    }
  }

  async function saveRerankConfig() {
    const typed = api as unknown as { saveAppSettings?: (value: unknown) => Promise<unknown> };
    if (!typed.saveAppSettings) return;
    try {
      await typed.saveAppSettings({ notebookRerankEnabled: rerankEnabled, notebookRerankProviderId: rerankProviderId || undefined, notebookRerankModel: rerankModel.trim() || undefined });
      setRerankNote(rerankEnabled ? "Saved. Notebook answers will use this model to rerank evidence." : "Saved. Local reranking remains active.");
    } catch (error) {
      setRerankNote(error instanceof Error ? error.message : "Could not save reranking settings.");
    }
  }

  async function saveVisionConfig() {
    const typed = api as unknown as { saveAppSettings?: (value: unknown) => Promise<unknown> };
    if (!typed.saveAppSettings) return;
    try {
      await typed.saveAppSettings({ notebookVisionEnabled: visionEnabled, notebookVisionProviderId: visionProviderId || undefined, notebookVisionModel: visionModel.trim() || undefined });
      setVisionNote(visionEnabled ? "Saved. New image and scanned-PDF ingestion will use this model." : "Saved. Visual analysis is disabled.");
    } catch (error) {
      setVisionNote(error instanceof Error ? error.message : "Could not save vision settings.");
    }
  }

  async function saveParserConfig() {
    const typed = api as unknown as { saveNotebookParser?: (value: unknown) => Promise<unknown> };
    if (!typed.saveNotebookParser) return;
    try {
      await typed.saveNotebookParser({
        enabled: parserEnabled,
        provider: parserProvider,
        apiKey: parserApiKey || undefined,
        baseUrl: parserBaseUrl.trim() || "https://api.cloud.llamaindex.ai",
        tier: parserTier,
        version: parserVersion.trim() || "latest",
        timeoutSeconds: Number(parserTimeout) || 600,
      });
      setParserNote(parserEnabled && parserProvider === "llamaparse" ? "Saved. New notebook files will be parsed with LlamaParse." : "Saved. Local parsing is active.");
    } catch (error) {
      setParserNote(error instanceof Error ? error.message : "Could not save parser settings.");
    }
  }

  async function saveEditPolicy(next: "auto" | "ask") {
    setEditPolicy(next);
    const typed = api as unknown as { saveAppSettings?: (value: unknown) => Promise<unknown> };
    if (typeof typed.saveAppSettings !== "function") return;
    try {
      await typed.saveAppSettings({ editPolicy: next });
      setEditPolicyNote(next === "ask" ? "Saved. Code runs will pause for your approval before changing files." : "Saved. Code runs change files without pausing.");
    } catch (error) {
      setEditPolicyNote(error instanceof Error ? error.message : "Could not save edit approval setting.");
    }
  }

  async function setHeadlessValue(next: boolean) {
    setHeadless(next);
    try {
      const typed = api as unknown as { setBrowserHeadless?: (v: boolean) => Promise<boolean> };
      if (typeof typed.setBrowserHeadless === "function") {
        setHeadless(await typed.setBrowserHeadless(next));
      }
    } catch {
      setHeadless(!next);
    }
  }

  const [embeddingProviderId, setEmbeddingProviderId] = useState("");
  const [embeddingModel, setEmbeddingModel] = useState("text-embedding-3-small");
  const [embeddingNote, setEmbeddingNote] = useState("");
  const [embProviders, setEmbProviders] = useState<EmbeddingProviderConfig[]>([]);
  const [embForm, setEmbForm] = useState<{ id?: string; name: string; kind: EmbeddingEndpointKind; baseUrl: string; apiKey: string; models: string[] }>({
    name: "",
    kind: "openai",
    baseUrl: "",
    apiKey: "",
    models: [],
  });
  const [isEditingEmb, setIsEditingEmb] = useState(false);
  const [newEmbModel, setNewEmbModel] = useState("");
  const [testingEmb, setTestingEmb] = useState(false);
  const [embTestNote, setEmbTestNote] = useState("");
  const [embTestError, setEmbTestError] = useState("");

  const EMB_KINDS: Array<{ id: EmbeddingEndpointKind; label: string; showBase: boolean; basePlaceholder: string; keyHint: string; modelPlaceholder: string }> = [
    { id: "openai", label: "OpenAI-compatible", showBase: true, basePlaceholder: "http://127.0.0.1:1234/v1 (blank = api.openai.com)", keyHint: "Optional — only if the endpoint requires a key", modelPlaceholder: "text-embedding-3-small" },
    { id: "ollama", label: "Ollama", showBase: true, basePlaceholder: "http://127.0.0.1:11434", keyHint: "Not needed for Ollama", modelPlaceholder: "nomic-embed-text" },
    { id: "gemini", label: "Google Gemini", showBase: false, basePlaceholder: "", keyHint: "Google AI Studio key (required)", modelPlaceholder: "text-embedding-004" },
    { id: "cohere", label: "Cohere", showBase: false, basePlaceholder: "", keyHint: "Cohere API key (required)", modelPlaceholder: "embed-english-v3.0" },
  ];
  const embKindMeta = EMB_KINDS.find((k) => k.id === embForm.kind) || EMB_KINDS[0];

  type EmbApi = {
    getNotebookEmbedding?: () => Promise<{ providerId: string; model: string }>;
    saveNotebookEmbedding?: (cfg: { providerId: string; model: string }) => Promise<{ providerId: string; model: string }>;
    listEmbeddingProviders?: () => Promise<EmbeddingProviderConfig[]>;
    saveEmbeddingProvider?: (p: unknown) => Promise<EmbeddingProviderConfig[]>;
    removeEmbeddingProvider?: (id: string) => Promise<EmbeddingProviderConfig[]>;
    testEmbeddingProvider?: (input: { id?: string; kind: string; baseUrl?: string; apiKey?: string; model: string }) => Promise<{ dims: number }>;
  };
  const embApi = api as unknown as EmbApi;

  useEffect(() => {
    if (typeof embApi.getNotebookEmbedding === "function") {
      embApi.getNotebookEmbedding().then((cfg) => {
        setEmbeddingProviderId(cfg.providerId || "");
        setEmbeddingModel(cfg.model || "text-embedding-3-small");
      }).catch(() => {});
    }
    if (typeof embApi.listEmbeddingProviders === "function") {
      embApi.listEmbeddingProviders().then(setEmbProviders).catch(() => {});
    }
  }, []);

  async function saveEmbeddingConfig() {
    try {
      if (typeof embApi.saveNotebookEmbedding === "function") {
        await embApi.saveNotebookEmbedding({ providerId: embeddingProviderId, model: embeddingModel.trim() || "text-embedding-3-small" });
        setEmbeddingNote("Saved. Re-index notebook sources to apply the new embedding space.");
      } else {
        setEmbeddingNote("Notebook backend is unavailable in this build.");
      }
    } catch (error) {
      setEmbeddingNote(error instanceof Error ? error.message : "Save failed.");
    }
  }

  function resetEmbForm() {
    setEmbForm({ name: "", kind: "openai", baseUrl: "", apiKey: "", models: [] });
    setIsEditingEmb(false);
    setNewEmbModel("");
    setEmbTestNote("");
    setEmbTestError("");
  }

  function useOpenRouterEmbeddingPreset() {
    setEmbForm({
      name: "OpenRouter",
      kind: "openai",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "",
      models: ["openai/text-embedding-3-small"],
    });
    setIsEditingEmb(false);
    setNewEmbModel("");
    setEmbTestNote("");
    setEmbTestError("");
  }

  function useMistralEmbeddingPreset() {
    setEmbForm({
      name: "Mistral",
      kind: "openai",
      baseUrl: "https://api.mistral.ai/v1",
      apiKey: "",
      models: ["mistral-embed"],
    });
    setIsEditingEmb(false);
    setNewEmbModel("");
    setEmbTestNote("");
    setEmbTestError("");
  }

  function handleEditEmb(provider: EmbeddingProviderConfig) {
    setEmbForm({ id: provider.id, name: provider.name, kind: provider.kind, baseUrl: provider.baseUrl || "", apiKey: provider.apiKey || "", models: [...provider.models] });
    setIsEditingEmb(true);
    setNewEmbModel("");
    setEmbTestNote("");
    setEmbTestError("");
  }

  async function handleSaveEmb() {
    if (!embForm.name.trim() || typeof embApi.saveEmbeddingProvider !== "function") return;
    try {
      const saved = await embApi.saveEmbeddingProvider({
        id: isEditingEmb ? embForm.id : undefined,
        name: embForm.name.trim(),
        kind: embForm.kind,
        baseUrl: embForm.baseUrl.trim() || undefined,
        apiKey: embForm.apiKey,
        models: embForm.models,
      });
      setEmbProviders(saved);
      resetEmbForm();
    } catch (error) {
      setEmbTestError(error instanceof Error ? error.message : "Unable to save embedding provider.");
    }
  }

  async function handleDeleteEmb(providerId: string) {
    if (typeof embApi.removeEmbeddingProvider !== "function") return;
    if (!window.confirm("Delete this embedding provider? Notebooks using it will fall back to local embeddings.")) return;
    try {
      const remaining = await embApi.removeEmbeddingProvider(providerId);
      setEmbProviders(remaining);
      if (embeddingProviderId === providerId) setEmbeddingProviderId("");
      if (embForm.id === providerId) resetEmbForm();
    } catch (error) {
      setEmbTestError(error instanceof Error ? error.message : "Unable to delete embedding provider.");
    }
  }

  async function testEndpoint(id: string | undefined, kind: string, baseUrl: string, apiKey: string, model: string) {
    if (typeof embApi.testEmbeddingProvider !== "function" || !model.trim()) return;
    setTestingEmb(true);
    setEmbTestNote("");
    setEmbTestError("");
    try {
      const result = await embApi.testEmbeddingProvider({ id, kind, baseUrl: baseUrl.trim() || undefined, apiKey, model: model.trim() });
      setEmbTestNote(`Connection OK — endpoint returned ${result.dims}-dimensional embeddings.`);
    } catch (error) {
      setEmbTestError(error instanceof Error ? error.message : "Connection test failed.");
    } finally {
      setTestingEmb(false);
    }
  }

  const activeEmbProvider = embProviders.find((p) => p.id === embeddingProviderId);
  const activeRerankProvider = providers.find((p) => p.id === rerankProviderId);

  type NavItem = {
    id: SettingsSection;
    label: string;
    icon: React.ReactNode;
    badge?: string | number | null;
    badgeType?: "active" | "alert" | "neutral";
    hidden?: boolean;
  };

  const navGroups: Array<{ title: string; items: NavItem[] }> = [
    {
      title: "Preferences",
      items: [
        { id: "appearance", label: "Appearance", icon: <Palette size={13} /> },
        {
          id: "browser",
          label: "Agent Browser",
          icon: <Globe size={13} />,
          badge: headless ? "Headless" : "Live",
          badgeType: headless ? "neutral" : "active",
        },
        { id: "vault", label: "Vault", icon: <ShieldCheck size={13} /> },
      ],
    },
    {
      title: "AI & Agents",
      items: [
        {
          id: "providers",
          label: "AI Providers",
          icon: <KeyRound size={13} />,
          badge: providers.length > 0 ? providers.length : null,
          badgeType: "neutral",
        },
        { id: "voice", label: "Voice & Audio", icon: <Mic size={13} /> },
        { id: "notebook", label: "Notebook RAG", icon: <BookOpen size={13} /> },
        { id: "mcp", label: "MCP Servers", icon: <Server size={13} /> },
        {
          id: "skills",
          label: "Skills",
          icon: <Puzzle size={13} />,
          badge: skillsEnabled ? "ON" : "OFF",
          badgeType: skillsEnabled ? "active" : "neutral",
        },
        {
          id: "rules",
          label: "Rules",
          icon: <Shield size={13} />,
          badge: rulesEnabled ? "ON" : "OFF",
          badgeType: rulesEnabled ? "active" : "neutral",
        },
        {
          id: "insights",
          label: "Insights",
          icon: <Activity size={13} />,
          badge: draftSkills.length > 0 ? draftSkills.length : learnedLessons.length > 0 ? learnedLessons.length : null,
          badgeType: draftSkills.length > 0 ? "alert" : "neutral",
        },
      ],
    },
    {
      title: "System & Data",
      items: [
        { id: "shortcuts", label: "Shortcuts", icon: <Keyboard size={13} /> },
        { id: "storage", label: "Data & Storage", icon: <HardDrive size={13} /> },
        { id: "services", label: "Services", icon: <Terminal size={13} /> },
        {
          id: "updates",
          label: "Updates",
          icon: <Download size={13} />,
          badge: updater.status === "available" || updater.status === "downloaded" ? "Update" : null,
          badgeType: updater.status === "available" || updater.status === "downloaded" ? "alert" : "neutral",
        },
        { id: "workspace", label: "Runtime & Workspace", icon: <FolderOpen size={13} /> },
        { id: "migration", label: "Import & Migration", icon: <Upload size={13} /> },
      ],
    },
  ];

  const SECTION_METAS: Record<SettingsSection, { kicker: string; title: string; subtitle: string }> = {
    appearance: {
      kicker: "Preferences",
      title: "Appearance & Theme",
      subtitle: "Customize the interface color scheme and visual palette across the entire application.",
    },
    browser: {
      kicker: "Preferences",
      title: "Agent Browser & Runs",
      subtitle: "Browser automation visibility, run approval policy, and the web-search backend used during research.",
    },
    vault: {
      kicker: "Preferences",
      title: "Secure Vault",
      subtitle: "Encrypted storage for logins, cards, identity details, and API keys. Deterministic exact-origin autofill with human confirmation — the AI model never sees secret values.",
    },
    providers: {
      kicker: "AI & Agents",
      title: "AI Providers & Endpoints",
      subtitle: "Configure API credentials, endpoints, and model catalogs for OpenAI, Anthropic, Gemini, Ollama, and custom servers.",
    },
    voice: {
      kicker: "AI & Agents",
      title: "Voice & Audio",
      subtitle: "Choose speech-to-text (dictation) and text-to-speech (Voice Mode) providers, models, voices, and offline fallbacks.",
    },
    notebook: {
      kicker: "AI & Agents",
      title: "Notebook Knowledge & RAG",
      subtitle: "Configure dense vector embeddings, document OCR parsing, visual extraction, and evidence reranking for grounded answers.",
    },
    mcp: {
      kicker: "AI & Agents",
      title: "Model Context Protocol (MCP)",
      subtitle: "Connect external tools, databases, and services to the agent via standard MCP transports.",
    },
    skills: {
      kicker: "AI & Agents",
      title: "Agent Skills Middleware",
      subtitle: "Enable and inspect specialized SKILL.md instruction sets available to the agent across workspace modes.",
    },
    rules: {
      kicker: "AI & Agents",
      title: "Engineering Standards (System Rules)",
      subtitle: "Toggle the bundled coding standards injected into Code runs; auto-matched to the detected project stack.",
    },
    insights: {
      kicker: "AI & Agents",
      title: "Self-Improvement Insights",
      subtitle: "Inspect closed-loop run telemetry, Proof-of-Fix lessons with confidence decay, and promote draft learned skills.",
    },
    services: {
      kicker: "System",
      title: "Background Services & Daemons",
      subtitle: "Monitor and manage long-running daemon processes, dev servers, and live terminal logs.",
    },
    updates: {
      kicker: "System",
      title: "Application Updates",
      subtitle: "Manage software updates, view current version information, and trigger upgrades.",
    },
    workspace: {
      kicker: "System",
      title: "Runtime & Workspace",
      subtitle: "Configure command sandboxing, execution backends, profiles, persona, local API server, and workspace folder access.",
    },
    shortcuts: {
      kicker: "System & Data",
      title: "Keyboard Shortcuts",
      subtitle: "Navigate across Home, Code, and Notebook workspaces at keyboard speed.",
    },
    storage: {
      kicker: "System & Data",
      title: "Data & Local Storage",
      subtitle: "Manage local SQLite conversation history, Nexus workspace deliverables, and cached UI preferences.",
    },
    migration: {
      kicker: "System & Data",
      title: "Import & Migration",
      subtitle: "Bring rules, instructions, skills, commands, MCP servers, memory notes, and (opt-in) provider keys over from Claude Code, Cursor, Codex CLI, and OpenClaw.",
    },
  };

  return (
    <div className="settings-page" role="dialog" aria-modal="true" aria-label="Settings">
      <div className="modal-card settings-modal-card settings-page-card">
        <div className="modal-card-head settings-page-head">
          <div className="settings-page-head-left">
            <button type="button" className="settings-page-back" onClick={onClose} title="Back to app (Esc)">
              <ChevronLeft size={16} />
            </button>
            <div>
              <span className="view-kicker">NEXUS</span>
              <h2>Settings</h2>
              <p>Unified preferences for Home, Code, and Notebook workspaces.</p>
            </div>
          </div>
          <div className="settings-page-head-actions">
            <button type="button" className="icon-plain" onClick={onClose} title="Close settings (Esc)">
              <X size={16} />
            </button>
          </div>
        </div>
      <div className="settings-layout">
        <aside className="settings-side">
          <div className="settings-side-search">
            <Search size={13} />
            <input
              value={navSearch}
              onChange={(e) => setNavSearch(e.target.value)}
              placeholder="Filter settings…"
              aria-label="Filter settings sections"
            />
            {navSearch && (
              <button type="button" className="settings-side-search-clear" onClick={() => setNavSearch("")} title="Clear">
                <X size={11} />
              </button>
            )}
          </div>
          <div className="settings-side-nav">
            {navGroups.map((group) => {
              const q = navSearch.trim().toLowerCase();
              const visibleItems = group.items.filter(
                (item) => !item.hidden && (!q || item.label.toLowerCase().includes(q) || group.title.toLowerCase().includes(q))
              );
              if (!visibleItems.length) return null;
              return (
                <div key={group.title} className="settings-side-group">
                  <span className="settings-side-title">{group.title}</span>
                  {visibleItems.map((item) => {
                    const isActive = section === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`settings-side-btn${isActive ? " active" : ""}`}
                        onClick={() => setSection(item.id)}
                      >
                        <span className="settings-side-btn-icon">{item.icon}</span>
                        <span className="settings-side-btn-label">{item.label}</span>
                        {item.badge != null && (
                          <span className={`settings-side-badge ${item.badgeType === "active" ? "active-badge" : item.badgeType === "alert" ? "alert-badge" : ""}`}>
                            {item.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
          <div className="settings-side-footer">
            <div className="settings-side-footer-meta">
              <strong>Nexus Unified Suite</strong>
              <small>{appVersion ? `v${appVersion}` : "Desktop Edition"} · {APP_THEMES.find((t) => t.id === themeId)?.name || "Theme"}</small>
            </div>
          </div>
        </aside>
        <section className="settings-body">
          <div className="settings-hero">
            <div className="settings-hero-top">
              <span className="settings-hero-kicker">{SECTION_METAS[section]?.kicker || "Settings"}</span>
            </div>
            <h3 className="settings-hero-title">{SECTION_METAS[section]?.title || section}</h3>
            <p className="settings-hero-subtitle">{SECTION_METAS[section]?.subtitle || ""}</p>
          </div>
          {section === "appearance" && (
            <div className="setting-card">
              <div className="setting-row">
                <span className="setting-icon"><Palette size={15} /></span>
                <div className="setting-text">
                  <strong>Interface Color Theme</strong>
                  <small>Choose a curated visual palette across Home, Code, and Notebook. Applies immediately.</small>
                </div>
                <span className="setting-status-pill">{APP_THEMES.find((t) => t.id === themeId)?.name || themeId}</span>
              </div>
              <div className="theme-grid">
                {APP_THEMES.map((theme) => {
                  const selected = theme.id === themeId;
                  return (
                    <button
                      key={theme.id}
                      type="button"
                      className={`theme-card${selected ? " selected" : ""}`}
                      onClick={() => void selectTheme(theme.id)}
                      title={theme.description}
                    >
                      <span className="theme-preview" style={{ background: theme.swatches[0] }}>
                        <span className="theme-preview-top" style={{ background: theme.swatches[1] }}>
                          <i style={{ background: "#ff5f57" }} />
                          <i style={{ background: "#febc2e" }} />
                          <i style={{ background: theme.accent }} />
                        </span>
                        <span className="theme-preview-body">
                          <span className="theme-preview-side" style={{ background: theme.swatches[1] }} />
                          <span className="theme-preview-main" style={{ background: theme.swatches[1] }}>
                            <i style={{ background: theme.accent, width: "70%" }} />
                            <i style={{ background: theme.swatches[3], width: "45%" }} />
                            <i style={{ background: "currentColor", opacity: 0.25, width: "85%" }} />
                          </span>
                        </span>
                      </span>
                      <span className="theme-meta">
                        <span>
                          <strong>{theme.name}</strong>
                          <small>{theme.description}</small>
                        </span>
                        <span className="theme-check"><Check size={12} /></span>
                      </span>
                      <span className="theme-swatches">
                        {theme.swatches.map((color) => (
                          <i key={color} style={{ background: color }} />
                        ))}
                      </span>
                    </button>
                  );
                })}
              </div>
              {!!themeNote && <div className="settings-note" style={{ marginTop: 8 }}><Check size={12} /><span>{themeNote}</span></div>}

              <div className="setting-row setting-row-inline" style={{ marginTop: 18, paddingTop: 16, borderTop: "1px solid var(--border-subtle)" }}>
                <span className="setting-icon"><Sparkles size={15} /></span>
                <div className="setting-text">
                  <strong>Home Layout &amp; Visuals</strong>
                  <small>Choose whether Home mode answers with adaptive interactive widgets/visuals or simpler markdown text.</small>
                </div>
                <div className="seg seg-inline" role="group" aria-label="Home Layout and Visuals">
                  <button
                    type="button"
                    className={layoutVisuals === "auto" ? "active" : ""}
                    onClick={() => void selectLayoutVisuals("auto")}
                  >
                    Auto
                  </button>
                  <button
                    type="button"
                    className={layoutVisuals === "rich" ? "active" : ""}
                    onClick={() => void selectLayoutVisuals("rich")}
                  >
                    Rich UI
                  </button>
                  <button
                    type="button"
                    className={layoutVisuals === "simple" ? "active" : ""}
                    onClick={() => void selectLayoutVisuals("simple")}
                  >
                    Simple Text
                  </button>
                </div>
              </div>
              {!!layoutVisualsNote && <div className="settings-note" style={{ marginTop: 8 }}><Check size={12} /><span>{layoutVisualsNote}</span></div>}
            </div>
          )}

          {section === "appearance" && (
            <div className="setting-card" style={{ marginTop: 14 }}>
              {(() => {
                const supervisorProviders = providers
                  .filter((p) => p.enabled !== false)
                  .map((p) => {
                    const allowed = new Set(p.supervisorModels || []);
                    return { ...p, models: (p.models || []).filter((m) => allowed.has(m)) };
                  })
                  .filter((p) => p.models.length > 0);
                const supProvider = supervisorProviders.find((p) => p.id === localSupervisor.providerId) ?? supervisorProviders[0];
                const supDef = providerDefinitions.find((d) => d.id === supProvider?.provider);
                const supEfforts = supProvider && localSupervisor.model ? resolveModelEfforts(supProvider.provider, localSupervisor.model, supProvider, supDef) : [];
                const activeProviderValid = Boolean(
                  supProvider && localSupervisor.model && supProvider.models.includes(localSupervisor.model)
                );
                return (
                  <>
                    <div className="setting-row setting-row-inline">
                      <span className="setting-icon"><ShieldCheck size={15} /></span>
                      <div className="setting-text">
                        <strong>Supervisor (Orchestrator) Mode</strong>
                        <small>Pair a smarter orchestrator model (architectural planning, unsticking failures, quality/diff review) over your faster chat worker model.</small>
                      </div>
                      <Toggle
                        checked={localSupervisor.enabled}
                        onChange={(checked) => {
                          if (checked && !activeProviderValid && supervisorProviders[0]) {
                            void updateSupervisorSetting({
                              enabled: true,
                              providerId: supervisorProviders[0].id,
                              model: supervisorProviders[0].models[0] || "",
                            });
                          } else {
                            void updateSupervisorSetting({ enabled: checked });
                          }
                        }}
                      />
                    </div>

                    <div className="setting-row setting-row-inline" style={{ marginTop: 12 }}>
                      <div className="setting-text">
                        <strong>Activation Mode</strong>
                        <small>Adaptive runs on Code tasks and complex or deliverable Home tasks; Always runs on every non-Plan prompt.</small>
                      </div>
                      <div className="seg seg-inline" role="group" aria-label="Supervisor activation mode">
                        <button
                          type="button"
                          className={localSupervisor.trigger === "adaptive" ? "active" : ""}
                          onClick={() => void updateSupervisorSetting({ trigger: "adaptive" })}
                        >
                          Adaptive
                        </button>
                        <button
                          type="button"
                          className={localSupervisor.trigger === "always" ? "active" : ""}
                          onClick={() => void updateSupervisorSetting({ trigger: "always" })}
                        >
                          Always
                        </button>
                      </div>
                    </div>

                    <div className="setting-row setting-row-inline" style={{ marginTop: 12 }}>
                      <div className="setting-text">
                        <strong>Supervisor Model</strong>
                        <small>Only models checked as Supervisor models in Providers appear here.</small>
                      </div>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                        <select
                          className="select-field"
                          value={localSupervisor.providerId}
                          disabled={supervisorProviders.length === 0}
                          onChange={(e) => {
                            const nextProvId = e.target.value;
                            const nextProv = supervisorProviders.find((p) => p.id === nextProvId);
                            void updateSupervisorSetting({
                              providerId: nextProvId,
                              model: nextProv?.models[0] || "",
                              effort: "",
                            });
                          }}
                        >
                          <option value="">{supervisorProviders.length ? "Select provider…" : "No supervisor models checked"}</option>
                          {supervisorProviders.map((p) => (
                            <option key={p.id} value={p.id}>{p.label}</option>
                          ))}
                        </select>
                        <ProviderModelSelect
                          value={supProvider && supProvider.models.includes(localSupervisor.model) ? localSupervisor.model : ""}
                          models={supProvider?.models || []}
                          disabled={!supProvider}
                          emptyOption="Select supervisor model…"
                          onChange={(model) => void updateSupervisorSetting({ providerId: localSupervisor.providerId || supProvider?.id || "", model, effort: "" })}
                        />
                        {supEfforts.length > 0 && (
                          <select
                            className="select-field"
                            value={localSupervisor.effort || ""}
                            onChange={(e) => void updateSupervisorSetting({ effort: e.target.value })}
                          >
                            <option value="">Effort: Auto</option>
                            {supEfforts.map((eff) => (
                              <option key={eff} value={eff}>{formatEffortLabel(eff)}</option>
                            ))}
                          </select>
                        )}
                        {supervisorProviders.length === 0 && (
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => setSection("providers")}
                          >
                            Choose in Providers
                          </button>
                        )}
                      </div>
                    </div>
                    {!!supervisorNote && <div className="settings-note" style={{ marginTop: 8 }}><Check size={12} /><span>{supervisorNote}</span></div>}
                  </>
                );
              })()}
            </div>
          )}

          {section === "browser" && (
            <div className="settings-group-label">Browser automation</div>
          )}
          {section === "browser" && (
            <div className="setting-card">
              <div className="setting-row setting-row-inline">
                <span className="setting-icon">{headless ? <EyeOff size={15} /> : <Eye size={15} />}</span>
                <div className="setting-text">
                  <strong>Agent browser visibility</strong>
                  <small>
                    {headless
                      ? "Hidden — the agent inspects and operates pages silently in the background."
                      : "Watching — the built-in Browser drawer follows the agent live."}
                  </small>
                </div>
                <div className="seg seg-inline" role="group" aria-label="Agent browser visibility">
                  <button
                    type="button"
                    className={headless ? "active" : ""}
                    onClick={() => void setHeadlessValue(true)}
                  >
                    <EyeOff size={12} /> Headless
                  </button>
                  <button
                    type="button"
                    className={!headless ? "active" : ""}
                    onClick={() => void setHeadlessValue(false)}
                  >
                    <Eye size={12} /> Watching
                  </button>
                </div>
              </div>
              <div className="settings-note" style={{ marginTop: "12px" }}>
                <Globe size={12} />
                <span>Same switch lives in the Browser drawer toolbar. Follow the agent with the Follow banner there.</span>
              </div>
            </div>
          )}

          {section === "browser" && (
            <div className="settings-group-label">Run approvals & search</div>
          )}
          {section === "browser" && (
            <div className="setting-card">
              <div className="setting-row setting-row-inline">
                <span className="setting-icon">{editPolicy === "ask" ? <ShieldCheck size={15} /> : <Shield size={15} />}</span>
                <div className="setting-text">
                  <strong>Code file-edit approval policy</strong>
                  <small>
                    {editPolicy === "ask"
                      ? "Every file change in Code runs pauses and waits for your confirmation."
                      : "Code agent modifies files directly — instant Undo and Git Diffs always protect your work."}
                  </small>
                </div>
                <div className="seg seg-inline" role="group" aria-label="Edit approval">
                  <button
                    type="button"
                    className={editPolicy === "ask" ? "active" : ""}
                    onClick={() => void saveEditPolicy("ask")}
                  >
                    <ShieldCheck size={12} /> Ask first
                  </button>
                  <button
                    type="button"
                    className={editPolicy === "auto" ? "active" : ""}
                    onClick={() => void saveEditPolicy("auto")}
                  >
                    <Shield size={12} /> Auto edit
                  </button>
                </div>
              </div>
              {editPolicyNote ? (
                <div className="settings-note" style={{ marginTop: "12px" }}>
                  <Check size={12} />
                  <span>{editPolicyNote}</span>
                </div>
              ) : null}
            </div>
          )}

          {section === "browser" && (
            <div className="setting-card">
              <div className="setting-row setting-row-inline">
                <span className="setting-icon"><Globe size={15} /></span>
                <div className="setting-text">
                  <strong>Web search backend</strong>
                  <small>
                    Auto uses the first configured API key below and falls back to the free DuckDuckGo scraper. API backends return clean JSON — no scraping brittleness during deep research.
                  </small>
                </div>
                <select
                  value={searchBackend}
                  onChange={(e) => setSearchBackend(e.target.value)}
                  style={{ fontSize: 12, padding: "5px 8px", borderRadius: 6, background: "var(--bg-elevated, #242424)", color: "inherit", border: "1px solid var(--border-subtle, #333)" }}
                  aria-label="Search backend"
                >
                  <option value="auto">Auto</option>
                  <option value="tavily">Tavily</option>
                  <option value="brave">Brave</option>
                  <option value="exa">Exa</option>
                  <option value="searxng">SearXNG (self-hosted)</option>
                  <option value="ddg">DuckDuckGo only</option>
                </select>
              </div>
              <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
                {([
                  ["tavily", "Tavily API key", "tvly-…"],
                  ["brave", "Brave Search API key", "BSA…"],
                  ["exa", "Exa API key", "…"],
                ] as const).map(([slot, label, placeholder]) => (
                  <label key={slot} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                    <span style={{ width: 150, opacity: 0.85 }}>{label}</span>
                    <input
                      type="password"
                      className="text-field"
                      value={searchKeys[slot]}
                      onChange={(e) => setSearchKeys((prev) => ({ ...prev, [slot]: e.target.value }))}
                      placeholder={placeholder}
                      style={{ flex: 1, fontSize: 12 }}
                      autoComplete="off"
                    />
                  </label>
                ))}
                {searchBackend === "searxng" && (
                  <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                    <span style={{ width: 150, opacity: 0.85 }}>SearXNG base URL</span>
                    <input
                      type="text"
                      className="text-field"
                      value={searxngBaseUrl}
                      onChange={(e) => setSearxngBaseUrl(e.target.value)}
                      placeholder="http://127.0.0.1:8080"
                      style={{ flex: 1, fontSize: 12 }}
                    />
                  </label>
                )}
              </div>
              <div style={{ marginTop: 10, display: "flex", alignItems: "center", gap: 10 }}>
                <button type="button" className="primary" onClick={() => void saveSearchConfigUi()} style={{ fontSize: 12, padding: "6px 12px", borderRadius: 6, cursor: "pointer" }}>
                  Save search settings
                </button>
                {searchNote ? <span style={{ fontSize: 11, opacity: 0.8 }}>{searchNote}</span> : null}
              </div>
            </div>
          )}

          {section === "providers" && (
            <ProviderManager providers={providers} definitions={providerDefinitions} onProvidersChange={onProvidersChange} />
          )}

          {section === "notebook" && (
            <>
              <div className="settings-subtabs">
                <button
                  type="button"
                  className={`settings-subtab-btn${notebookSubTab === "pipeline" ? " active" : ""}`}
                  onClick={() => setNotebookSubTab("pipeline")}
                >
                  <BookOpen size={13} />
                  <span>Embeddings & Reranker</span>
                </button>
                <button
                  type="button"
                  className={`settings-subtab-btn${notebookSubTab === "parser" ? " active" : ""}`}
                  onClick={() => setNotebookSubTab("parser")}
                >
                  <FileText size={13} />
                  <span>Document Parser (OCR)</span>
                </button>
                <button
                  type="button"
                  className={`settings-subtab-btn${notebookSubTab === "vision" ? " active" : ""}`}
                  onClick={() => setNotebookSubTab("vision")}
                >
                  <Eye size={13} />
                  <span>Vision Model</span>
                </button>
                <button
                  type="button"
                  className={`settings-subtab-btn${notebookSubTab === "custom" ? " active" : ""}`}
                  onClick={() => setNotebookSubTab("custom")}
                >
                  <Server size={13} />
                  <span>Custom Endpoints ({embProviders.length})</span>
                </button>
              </div>

              {notebookSubTab === "pipeline" && (
                <>
                  <div className="setting-card">
                    <div className="setting-row">
                      <span className="setting-icon"><BookOpen size={14} /></span>
                      <div className="setting-text">
                        <strong>Active notebook embeddings</strong>
                        <small>Vector space for Notebook RAG. Changing it requires re-indexing sources (Notebook → source → re-index).</small>
                      </div>
                    </div>
                    <label className="field-label" style={{ marginTop: 10 }}>Embedding provider</label>
                    <select
                      value={embeddingProviderId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setEmbeddingProviderId(nextId);
                        // Don't carry a model the next provider doesn't serve.
                        const nextModels = embProviders.find((p) => p.id === nextId)?.models ?? [];
                        if (!nextModels.includes(embeddingModel)) setEmbeddingModel(nextModels[0] ?? "");
                      }}
                      className="select-field"
                    >
                      <option value="">Local built-in (offline, no key)</option>
                      {embProviders.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                    <label className="field-label" style={{ marginTop: 10 }}>Embedding model</label>
                    <ProviderModelSelect
                      value={embeddingModel}
                      models={activeEmbProvider?.models ?? []}
                      onChange={setEmbeddingModel}
                      disabled={!embeddingProviderId}
                      emptyHint={activeEmbProvider
                        ? "This provider has no models yet — add one in its model list below."
                        : "Local built-in hashes locally with a fixed model."}
                      staleLabel={embeddingProviderId ? " — not in this provider's list" : ""}
                    />
                    <small style={{ display: "block", marginTop: 6 }}>
                      {embeddingProviderId
                        ? `Models configured on ${activeEmbProvider?.name ?? "this provider"}. Changing the model changes the vector space and requires re-indexing sources.`
                        : "Offline hashing — no key, no network, and re-indexing is not required."}
                    </small>
                    <div className="modal-actions" style={{ marginTop: 12 }}>
                      <button
                        className="secondary"
                        disabled={testingEmb || !embeddingProviderId || !embeddingModel.trim()}
                        onClick={() => {
                          const p = embProviders.find((x) => x.id === embeddingProviderId);
                          if (p) void testEndpoint(p.id, p.kind, p.baseUrl || "", p.apiKey, embeddingModel);
                        }}
                        title="Embed one short text with the selected provider + model"
                      >
                        {testingEmb ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} Test
                      </button>
                      <button className="primary full" onClick={() => void saveEmbeddingConfig()}>
                        <Check size={14} /> Save embedding config
                      </button>
                    </div>
                    {!!embeddingNote && <div className="settings-note" style={{ marginTop: 8 }}><Check size={12} /><span>{embeddingNote}</span></div>}
                    {embTestNote && <div style={{ margin: "6px 0", color: "var(--green)", fontSize: "11px" }}>{embTestNote}</div>}
                    {embTestError && <div style={{ margin: "6px 0", color: "var(--red)", fontSize: "11px" }}>{embTestError}</div>}
                  </div>

                  <div className="setting-card">
                    <div className="setting-row">
                      <span className="setting-icon"><Settings2 size={14} /></span>
                      <div className="setting-text">
                        <strong>Evidence reranking</strong>
                        <small>Optionally ask a configured chat model to judge which retrieved passages best answer each question. This adds latency and model cost.</small>
                      </div>
                    </div>
                    <div className="toggle-row" style={{ marginTop: 10 }}>
                      <Toggle checked={rerankEnabled} onChange={setRerankEnabled} title={rerankEnabled ? "Disable model-based reranking" : "Enable model-based reranking"} />
                      <span>Enable model-based reranking</span>
                    </div>
                    <label className="field-label" style={{ marginTop: 10 }}>Reranker provider</label>
                    <select className="select-field" value={rerankProviderId} onChange={(e) => { setRerankProviderId(e.target.value); setRerankModel(""); }} disabled={!rerankEnabled}>
                      <option value="">Use first configured provider</option>
                      {providers.filter((provider) => provider.enabled !== false).map((provider) => <option key={provider.id} value={provider.id}>{provider.label}</option>)}
                    </select>
                    <label className="field-label" style={{ marginTop: 10 }}>Reranker model</label>
                    <ProviderModelSelect
                      value={rerankModel}
                      models={activeRerankProvider?.models ?? []}
                      onChange={setRerankModel}
                      disabled={!rerankEnabled}
                      emptyOption="Provider default (first model)"
                      emptyHint={activeRerankProvider ? "This provider has no models yet." : "Pick a provider above to list its models."}
                    />
                    <div className="modal-actions" style={{ marginTop: 12 }}>
                      <button className="primary full" onClick={() => void saveRerankConfig()}><Check size={14} /> Save reranking config</button>
                    </div>
                    {!!rerankNote && <div className="settings-note" style={{ marginTop: 8 }}><Check size={12} /><span>{rerankNote}</span></div>}
                  </div>

                  <div className="setting-card">
                    <div className="setting-row">
                      <div className="setting-text">
                        <strong>Pipeline architecture</strong>
                        <small>semantic (vector) + lexical (BM25) + graph (entity expansion) → RRF fusion → rerank → grounded answer with citations → LLM self-evaluation with one retry.</small>
                      </div>
                    </div>
                  </div>
                </>
              )}

              {notebookSubTab === "parser" && (
                <div className="setting-card">
                  <div className="setting-row">
                    <span className="setting-icon"><BookOpen size={14} /></span>
                    <div className="setting-text">
                      <strong>Document parser</strong>
                      <small>LlamaParse handles OCR, layouts, tables, figures, slides, and scanned pages before the notebook indexes the result. The local parser remains available as an offline fallback.</small>
                    </div>
                  </div>
                  <div className="toggle-row" style={{ marginTop: 10 }}>
                    <Toggle checked={parserEnabled} onChange={setParserEnabled} title={parserEnabled ? "Disable configured parser" : "Use configured parser for new and re-indexed files"} />
                    <span>Use configured parser for new and re-indexed files</span>
                  </div>
                  <label className="field-label" style={{ marginTop: 10 }}>Parser</label>
                  <select className="select-field" value={parserProvider} onChange={(e) => setParserProvider(e.target.value as "local" | "llamaparse")}>
                    <option value="llamaparse">LlamaParse (Llama Cloud)</option>
                    <option value="local">Local/offline parser</option>
                  </select>
                  {parserProvider === "llamaparse" && <>
                    <label className="field-label" style={{ marginTop: 10 }}>Llama Cloud API key</label>
                    <input className="text-field" type="password" value={parserApiKey} onChange={(e) => setParserApiKey(e.target.value)} placeholder="Paste your Llama Cloud API key" />
                    <label className="field-label" style={{ marginTop: 10 }}>Base URL</label>
                    <input className="text-field" value={parserBaseUrl} onChange={(e) => setParserBaseUrl(e.target.value)} placeholder="https://api.cloud.llamaindex.ai" />
                    <div style={{ marginTop: 10, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                      <label>Tier<select className="select-field" value={parserTier} onChange={(e) => setParserTier(e.target.value)}><option value="cost_effective">Cost effective</option><option value="agentic">Agentic</option><option value="agentic_plus">Agentic plus</option><option value="fast">Fast</option></select></label>
                      <label>Version<input className="text-field" value={parserVersion} onChange={(e) => setParserVersion(e.target.value)} placeholder="latest" /></label>
                    </div>
                    <label className="field-label" style={{ marginTop: 10 }}>Timeout (seconds)</label>
                    <input className="text-field" type="number" min={30} max={3600} value={parserTimeout} onChange={(e) => setParserTimeout(e.target.value)} />
                  </>}
                  <div className="modal-actions" style={{ marginTop: 12 }}><button className="primary full" onClick={() => void saveParserConfig()}><Check size={14} /> Save parser config</button></div>
                  {!!parserNote && <div className="settings-note" style={{ marginTop: 8 }}><Check size={12} /><span>{parserNote}</span></div>}
                </div>
              )}

              {notebookSubTab === "vision" && (
                <div className="setting-card">
                  <div className="setting-row">
                    <span className="setting-icon"><Eye size={14} /></span>
                    <div className="setting-text">
                      <strong>Vision model</strong>
                      <small>Used for standalone images, embedded Office images, PDF figures, and scanned PDF pages. Leave the model blank to use the provider default.</small>
                    </div>
                  </div>
                  <div className="toggle-row" style={{ marginTop: 10 }}>
                    <Toggle checked={visionEnabled} onChange={setVisionEnabled} title={visionEnabled ? "Disable visual analysis" : "Enable visual analysis during ingestion"} />
                    <span>Enable visual analysis during ingestion</span>
                  </div>
                  <label className="field-label" style={{ marginTop: 10 }}>Vision provider</label>
                  <select className="select-field" value={visionProviderId} onChange={(e) => { setVisionProviderId(e.target.value); setVisionModel(""); }} disabled={!visionEnabled}>
                    <option value="">Use first configured provider</option>
                    {providers.filter((provider) => provider.enabled !== false).map((provider) => <option key={provider.id} value={provider.id}>{provider.label}</option>)}
                  </select>
                  <label className="field-label" style={{ marginTop: 10 }}>Vision model</label>
                  <input className="text-field" value={visionModel} onChange={(e) => setVisionModel(e.target.value)} placeholder="Use provider default vision model" disabled={!visionEnabled} list="vision-models" />
                  <datalist id="vision-models">
                    {(providers.find((provider) => provider.id === visionProviderId)?.models || []).map((model) => <option key={model} value={model} />)}
                  </datalist>
                  <div className="modal-actions" style={{ marginTop: 12 }}>
                    <button className="primary full" onClick={() => void saveVisionConfig()}><Check size={14} /> Save vision config</button>
                  </div>
                  {!!visionNote && <div className="settings-note" style={{ marginTop: 8 }}><Check size={12} /><span>{visionNote}</span></div>}
                </div>
              )}

              {notebookSubTab === "custom" && (
                <div className="setting-card">
                  <div className="pane-top" style={{ padding: "0 0 8px 0" }}>
                    <span>CUSTOM EMBEDDING PROVIDERS</span>
                    <div style={{ display: "flex", gap: 4 }}>
                      <button className="secondary" style={{ padding: "4px 7px", fontSize: 9 }} onClick={useOpenRouterEmbeddingPreset} title="Use the OpenRouter embedding preset">OpenRouter preset</button>
                      <button className="secondary" style={{ padding: "4px 7px", fontSize: 9 }} onClick={useMistralEmbeddingPreset} title="Use the Mistral embedding preset">Mistral preset</button>
                      <button className="pane-action" onClick={resetEmbForm} title="Add new embedding provider"><Plus size={14} /></button>
                    </div>
                  </div>
                  {embProviders.map((provider) => (
                    <div className={`provider-card ${embForm.id === provider.id ? "active" : ""}`} key={provider.id}>
                      <div className="provider-card-main" onClick={() => handleEditEmb(provider)} style={{ cursor: "pointer" }}>
                        <span className="provider-logo">{provider.name.slice(0, 1).toUpperCase()}</span>
                        <div>
                          <strong>{provider.name}</strong>
                          <small>{EMB_KINDS.find((k) => k.id === provider.kind)?.label || provider.kind} · {provider.models.length} models · {provider.apiKey ? "key configured" : "no key"}</small>
                        </div>
                      </div>
                      <div className="provider-card-actions">
                        <button onClick={() => handleEditEmb(provider)} title="Edit"><Settings2 size={13} /></button>
                        <button className="danger" onClick={() => void handleDeleteEmb(provider.id)} title="Delete"><Trash2 size={13} /></button>
                      </div>
                    </div>
                  ))}
                  {!embProviders.length && (
                    <div className="empty-provider">
                      <BookOpen size={18} />
                      <p>No custom embedding providers. Add one below — e.g. a local TEI/vLLM/LM Studio server.</p>
                    </div>
                  )}

                  <div className="form-title" style={{ marginTop: 12 }}>
                    <span>{isEditingEmb ? `Edit ${embForm.name || "provider"}` : "Add embedding provider"}</span>
                    <small>{isEditingEmb ? "Editing endpoint" : "Own base URL, key and models"}</small>
                  </div>
                  <label>
                    Display name
                    <input value={embForm.name} onChange={(e) => setEmbForm((prev) => ({ ...prev, name: e.target.value }))} placeholder="My embedding server" />
                  </label>
                  <label>
                    Endpoint type
                    <select value={embForm.kind} onChange={(e) => setEmbForm((prev) => ({ ...prev, kind: e.target.value as EmbeddingEndpointKind }))}>
                      {EMB_KINDS.map((k) => (
                        <option key={k.id} value={k.id}>{k.label}</option>
                      ))}
                    </select>
                  </label>
                  {embKindMeta.showBase && (
                    <label>
                      Base URL {embForm.kind === "openai" ? <small>blank = api.openai.com</small> : null}
                      <input value={embForm.baseUrl} onChange={(e) => setEmbForm((prev) => ({ ...prev, baseUrl: e.target.value }))} placeholder={embKindMeta.basePlaceholder} />
                    </label>
                  )}
                  <label>
                    API key
                    <input
                      type="password"
                      value={embForm.apiKey}
                      onChange={(e) => setEmbForm((prev) => ({ ...prev, apiKey: e.target.value }))}
                      placeholder={embKindMeta.keyHint}
                    />
                  </label>
                  <label style={{ marginBottom: "4px" }}>
                    Models ({embForm.models.length}) <small>each embedding model separately</small>
                  </label>
                  <div className="model-list-editor">
                    {embForm.models.map((model, idx) => (
                      <div className="model-row-item" key={idx}>
                        <input
                          value={model}
                          onChange={(e) => setEmbForm((prev) => {
                            const next = [...prev.models];
                            next[idx] = e.target.value;
                            return { ...prev, models: next };
                          })}
                          placeholder={embKindMeta.modelPlaceholder}
                        />
                        <button type="button" onClick={() => setEmbForm((prev) => ({ ...prev, models: prev.models.filter((_, i) => i !== idx) }))} title="Remove model">
                          <X size={13} />
                        </button>
                      </div>
                    ))}
                    {!embForm.models.length && (
                      <div style={{ color: "var(--muted)", fontSize: "10.5px", padding: "4px 0" }}>
                        No models yet — add one below.
                      </div>
                    )}
                  </div>
                  <div className="model-add-bar">
                    <input
                      value={newEmbModel}
                      onChange={(e) => setNewEmbModel(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          const raw = newEmbModel.trim();
                          if (raw) setEmbForm((prev) => ({ ...prev, models: Array.from(new Set([...prev.models, ...raw.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean)])) }));
                          setNewEmbModel("");
                        }
                      }}
                      placeholder={embKindMeta.modelPlaceholder}
                    />
                    <button
                      type="button"
                      className="secondary"
                      disabled={!newEmbModel.trim()}
                      onClick={() => {
                        const raw = newEmbModel.trim();
                        if (raw) setEmbForm((prev) => ({ ...prev, models: Array.from(new Set([...prev.models, ...raw.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean)])) }));
                        setNewEmbModel("");
                      }}
                    >
                      <Plus size={13} /> Add
                    </button>
                  </div>
                  <div className="provider-fetch">
                    <button
                      className="secondary"
                      disabled={testingEmb || !newEmbModel.trim() && !embForm.models[0]}
                      onClick={() => void testEndpoint(embForm.id, embForm.kind, embForm.baseUrl, embForm.apiKey, newEmbModel.trim() || embForm.models[0] || "")}
                    >
                      {testingEmb ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} Test connection
                    </button>
                  </div>
                  {embTestNote && <div style={{ margin: "6px 0", color: "var(--green)", fontSize: "11px" }}>{embTestNote}</div>}
                  {embTestError && <div style={{ margin: "6px 0", color: "var(--red)", fontSize: "11px" }}>{embTestError}</div>}
                  <div className="modal-actions" style={{ marginTop: "16px" }}>
                    {isEditingEmb && <button className="secondary" onClick={resetEmbForm}>Cancel edit</button>}
                    <button className="primary full" disabled={!embForm.name.trim()} onClick={() => void handleSaveEmb()}>
                      <Check size={14} /> {isEditingEmb ? "Save changes" : "Add embedding provider"}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {section === "mcp" && (
            <McpManager />
          )}

          {section === "skills" && (
            <SkillsManager hasProject={hasProject} enabled={skillsEnabled} onToggle={onToggleSkills} mode={area || "code"} />
          )}

          {section === "rules" && (
            <div className="skills-top-banner">
              <div className="skills-top-banner-info">
                <strong>
                  <Shield size={15} style={{ color: "var(--nexus-bright)" }} />
                  Engineering Standards
                </strong>
                <small>
                  Bundled coding standards (style, testing, security, git workflow) auto-matched to the project
                  stack and injected into Code runs. Your own project rules (AGENTS.md, .nexus/rules) always apply
                  regardless of this switch.
                </small>
              </div>
              <Toggle
                checked={rulesEnabled}
                onChange={(next) => void onToggleRules(next)}
                title={rulesEnabled ? "Disable system rules" : "Enable system rules"}
              />
            </div>
          )}

          {section === "services" && (
            <div className="setting-card">
              <button className="setting-nav-row" onClick={onManageServices}>
                <span className="setting-icon"><Terminal size={14} /></span>
                <span className="setting-text">
                  <strong>Background services</strong>
                  <small>Dev servers and daemons need their live logs view — open it</small>
                </span>
                <ChevronRight size={14} />
              </button>
            </div>
          )}

          {section === "updates" && (
            <div className="setting-card">
              <div className="setting-row">
                <span className="setting-icon"><Download size={14} /></span>
                <div className="setting-text">
                  <strong>App updates</strong>
                  <small>Checked automatically on launch. Installs on restart.</small>
                </div>
              </div>
              <div style={{ marginTop: "10px" }}>
                <MemoryRow label="Installed version" value={appVersion ? `v${appVersion}` : "…"} />
                {updater.status === "checking" && (
                  <MemoryRow label="Status" value="Checking for updates…" />
                )}
                {(updater.status === "idle" || updater.status === "up-to-date") && (
                  <MemoryRow
                    label="Status"
                    value={updater.status === "up-to-date" ? "You're on the latest version" : "Not checked yet"}
                  />
                )}
                {updater.status === "available" && (
                  <MemoryRow label="Status" value={`v${updater.version} found — downloading…`} />
                )}
                {updater.status === "downloading" && (
                  <MemoryRow label="Status" value={`Downloading v${updater.version}… ${updater.percent}%`} />
                )}
                {updater.status === "downloaded" && (
                  <MemoryRow label="Status" value={`v${updater.version} ready to install`} />
                )}
                {updater.status === "error" && (
                  <MemoryRow label="Status" value={`Check failed: ${updater.message}`} />
                )}
              </div>
              <div className="modal-actions" style={{ marginTop: "12px" }}>
                {updater.status === "downloaded" ? (
                  <button className="primary full" onClick={onQuitAndInstall}>
                    <Check size={14} /> Restart to install v{updater.version}
                  </button>
                ) : (
                  <button
                    className="secondary full"
                    disabled={updater.status === "checking" || updater.status === "downloading"}
                    onClick={onCheckUpdates}
                  >
                    {updater.status === "checking" || updater.status === "downloading" ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <RefreshCw size={13} />
                    )}
                    {updater.status === "checking" || updater.status === "downloading" ? "Working…" : "Check for updates"}
                  </button>
                )}
              </div>
              <div className="settings-note" style={{ marginTop: "10px" }}>
                <Download size={12} />
                <span>Auto-update covers the installed app. Portable builds must be re-downloaded manually.</span>
              </div>
            </div>
          )}

          {section === "shortcuts" && (
            <div className="shortcuts-groups">
              {[
                {
                  category: "Navigation & Modes",
                  items: [
                    { title: "Open Command Palette", desc: "Jump to any mode, conversation, notebook, or setting", keys: ["Ctrl", "K"] },
                    { title: "Switch to Home Mode", desc: "Open general conversation & canvas studio", keys: ["Ctrl", "1"] },
                    { title: "Switch to Code Mode", desc: "Open agentic coding & terminal workspace", keys: ["Ctrl", "2"] },
                    { title: "Switch to Notebook Mode", desc: "Open source-grounded research notebook studio", keys: ["Ctrl", "3"] },
                    { title: "Open Settings", desc: "Open this unified preferences dialog", keys: ["Ctrl", ","] },
                  ],
                },
                {
                  category: "Workspace & Panels",
                  items: [
                    { title: "New Conversation", desc: "Start a fresh chat in Home mode", keys: ["Ctrl", "N"] },
                    { title: "Toggle Left Sidebar", desc: "Collapse or expand the navigation & history rail", keys: ["Ctrl", "B"] },
                    { title: "Toggle Right Inspector", desc: "Collapse or expand the right context drawer", keys: ["Ctrl", "J"] },
                  ],
                },
                {
                  category: "Composer & Prompting",
                  items: [
                    { title: "Send Message", desc: "Submit prompt in any composer (Shift+Enter for newline)", keys: ["Enter"] },
                    { title: "Mention Skill or File", desc: "Trigger inline autocomplete in the composer", keys: ["@"] },
                    { title: "Slash Commands", desc: "Open quick slash command menu in the composer", keys: ["/"] },
                  ],
                },
              ].map((group) => (
                <div key={group.category} className="shortcuts-group">
                  <div className="shortcuts-group-title">{group.category}</div>
                  <div className="setting-card shortcuts-card">
                    <div className="shortcuts-grid">
                      {group.items.map((sc) => (
                        <div key={sc.title} className="shortcut-row">
                          <div className="shortcut-row-info">
                            <strong>{sc.title}</strong>
                            <small>{sc.desc}</small>
                          </div>
                          <div className="shortcut-keys">
                            {sc.keys.map((k, idx) => (
                              <React.Fragment key={k}>
                                {idx > 0 && <span className="shortcut-plus">+</span>}
                                <kbd className="shortcut-kbd">{k}</kbd>
                              </React.Fragment>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {section === "insights" && (
            <>
              <div className="setting-card">
                <div className="setting-row">
                  <span className="setting-icon"><Activity size={15} /></span>
                  <div className="setting-text">
                    <strong>Closed-Loop Telemetry</strong>
                    <small>Local-only run outcomes, verification pass rate, repair loop efficiency, and undo tracking.</small>
                  </div>
                  <button type="button" className="secondary" disabled={insightsLoading} onClick={() => void refreshInsights()}>
                    {insightsLoading ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} Refresh
                  </button>
                </div>
                <div style={{ marginTop: 12 }}>
                  <MemoryRow label="Recorded Runs" value={String(insightsSummary?.totalRuns ?? 0)} />
                  <MemoryRow
                    label="Verification Pass Rate"
                    value={insightsSummary?.passRate != null ? `${Math.round(insightsSummary.passRate * 100)}% (${insightsSummary.passedRuns}/${insightsSummary.passedRuns + insightsSummary.failedRuns})` : "—"}
                  />
                  <MemoryRow label="Self-Healing Repairs" value={String(insightsSummary?.totalRepairs ?? 0)} />
                  <MemoryRow label="User Undos" value={String(insightsSummary?.undoneRuns ?? 0)} />
                  <MemoryRow label="Avg Tools / Run" value={String(insightsSummary?.avgToolCalls ?? 0)} />
                  <MemoryRow label="Estimated Total Cost" value={insightsSummary ? `$${insightsSummary.totalCost.toFixed(4)}` : "$0.0000"} />
                </div>
                {!!insightsNote && (
                  <div className="settings-note" style={{ marginTop: 10 }}>
                    <Activity size={12} />
                    <span>{insightsNote}</span>
                  </div>
                )}
              </div>

              <div className="setting-card">
                <div className="setting-row">
                  <span className="setting-icon"><Sparkles size={15} /></span>
                  <div className="setting-text">
                    <strong>Draft Learned Skills ({draftSkills.length})</strong>
                    <small>Skills synthesized during runs start as drafts so you can review and promote trusted playbooks.</small>
                  </div>
                </div>
                <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                  {draftSkills.length === 0 ? (
                    <div style={{ fontSize: "12px", color: "var(--muted)" }}>No pending draft skills for this workspace.</div>
                  ) : (
                    draftSkills.map((skill) => (
                      <div key={skill.path} className="setting-row" style={{ alignItems: "center", gap: 8 }}>
                        <div className="setting-text">
                          <strong>{skill.name}</strong>
                          <small>{skill.description || skill.path}</small>
                          {(() => {
                            const st = skillStats.find((s) => s.name.toLowerCase() === skill.name.toLowerCase());
                            return st ? (
                              <small>
                                applied {st.appliedCount}× · {st.successCount} pass / {st.failureCount} fail · last {st.lastOutcome}
                              </small>
                            ) : null;
                          })()}
                        </div>
                        <button
                          type="button"
                          className="secondary"
                          onClick={async () => {
                            try {
                              await api.promoteDraftSkill(skill.path);
                              setInsightsNote(`Promoted "${skill.name}" to active skill.`);
                              await refreshInsights();
                            } catch (error) {
                              setInsightsNote(error instanceof Error ? error.message : "Could not promote skill.");
                            }
                          }}
                        >
                          <Check size={13} /> Promote
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="setting-card">
                <div className="setting-row">
                  <span className="setting-icon"><BookOpen size={15} /></span>
                  <div className="setting-text">
                    <strong>User Model ({userModelItems} memory item{userModelItems === 1 ? "" : "s"})</strong>
                    <small>A structured, usage-ranked view of who you are and how you like to work, derived from Home memory and injected into Home prompts under a fixed budget.</small>
                  </div>
                  <button
                    type="button"
                    className="secondary"
                    onClick={async () => {
                      try {
                        const res = await api.consolidateMemory();
                        setInsightsNote(
                          res.merged + res.removed > 0
                            ? `Consolidated memory: merged ${res.merged}, removed ${res.removed} (${res.before} → ${res.after} items).`
                            : "Memory is already consolidated — nothing to merge or remove."
                        );
                        await refreshInsights();
                      } catch (error) {
                        setInsightsNote(error instanceof Error ? error.message : "Could not consolidate memory.");
                      }
                    }}
                  >
                    <Sparkles size={13} /> Consolidate memory
                  </button>
                </div>
                <div style={{ marginTop: 10 }}>
                  {userModelText ? (
                    <pre style={{ margin: 0, fontSize: 11.5, lineHeight: 1.5, whiteSpace: "pre-wrap", color: "var(--text)" }}>{userModelText}</pre>
                  ) : (
                    <div style={{ fontSize: "12px", color: "var(--muted)" }}>No user model yet — add durable profile, preference, or context items to Home memory.</div>
                  )}
                </div>
              </div>

              <div className="setting-card">
                <div className="setting-row">
                  <span className="setting-icon"><BookOpen size={15} /></span>
                  <div className="setting-text">
                    <strong>Memory Fact Performance ({memoryStats.length})</strong>
                    <small>Memory bullets injected into runs are scored by pass/fail/undo feedback, closing the write → recall → outcome loop.</small>
                  </div>
                </div>
                <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                  {memoryStats.length === 0 ? (
                    <div style={{ fontSize: "12px", color: "var(--muted)" }}>No memory fact outcomes recorded yet. Facts are scored once injected into a run.</div>
                  ) : (
                    memoryStats.map((stat) => {
                      const total = stat.successCount + stat.failureCount;
                      const rate = total > 0 ? Math.round((stat.successCount / total) * 100) : 0;
                      return (
                        <div key={stat.id} className="setting-row" style={{ alignItems: "flex-start", gap: 8 }}>
                          <div className="setting-text">
                            <strong>{stat.preview}</strong>
                            <small>
                              applied {stat.appliedCount}× · {stat.successCount} pass / {stat.failureCount} fail ({rate}%) · last: {stat.lastOutcome}
                            </small>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="setting-card">
                <div className="setting-row">
                  <span className="setting-icon"><Sparkles size={15} /></span>
                  <div className="setting-text">
                    <strong>Skill Performance ({skillStats.length})</strong>
                    <small>Every skill loaded during a run is scored by pass/fail/undo telemetry so stale playbooks surface for review.</small>
                  </div>
                </div>
                <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                  {skillStats.length === 0 ? (
                    <div style={{ fontSize: "12px", color: "var(--muted)" }}>No skill outcomes recorded yet. Skills are scored once a run loads them.</div>
                  ) : (
                    skillStats.map((stat) => {
                      const total = stat.successCount + stat.failureCount;
                      const rate = total > 0 ? Math.round((stat.successCount / total) * 100) : 0;
                      return (
                        <div key={stat.name} className="setting-row" style={{ alignItems: "flex-start", gap: 8 }}>
                          <div className="setting-text">
                            <strong>{stat.name}</strong>
                            <small>
                              applied {stat.appliedCount}× · {stat.successCount} pass / {stat.failureCount} fail ({rate}%) · last: {stat.lastOutcome}
                            </small>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="setting-card">
                <div className="setting-row">
                  <span className="setting-icon"><ShieldCheck size={15} /></span>
                  <div className="setting-text">
                    <strong>Pending Skill Patches ({skillPatchCandidates.length})</strong>
                    <small>When a run that loaded a skill fails verification, a revised SKILL.md is proposed for review — never applied automatically.</small>
                  </div>
                </div>
                <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                  {skillPatchCandidates.length === 0 ? (
                    <div style={{ fontSize: "12px", color: "var(--muted)" }}>No pending skill patches.</div>
                  ) : (
                    skillPatchCandidates.map((patch) => (
                      <div key={patch.id} className="setting-row" style={{ alignItems: "flex-start", gap: 8 }}>
                        <div className="setting-text">
                          <strong>{patch.skillName}</strong>
                          <small>{patch.reason || patch.evidence?.failureSummary || "Failed verification run"}</small>
                        </div>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            type="button"
                            className="secondary"
                            title="Apply patch"
                            onClick={async () => {
                              try {
                                await api.applySkillPatchCandidate(patch.id);
                                setInsightsNote(`Applied skill patch to "${patch.skillName}".`);
                                await refreshInsights();
                              } catch (error) {
                                setInsightsNote(error instanceof Error ? error.message : "Could not apply skill patch.");
                              }
                            }}
                          >
                            <Check size={13} /> Apply
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            title="Dismiss patch"
                            onClick={async () => {
                              try {
                                await api.dismissSkillPatchCandidate(patch.id);
                                setInsightsNote(`Dismissed patch for "${patch.skillName}".`);
                                await refreshInsights();
                              } catch (error) {
                                setInsightsNote(error instanceof Error ? error.message : "Could not dismiss skill patch.");
                              }
                            }}
                          >
                            <X size={13} />
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="setting-card">
                <div className="setting-row">
                  <span className="setting-icon"><ShieldCheck size={15} /></span>
                  <div className="setting-text">
                    <strong>Proof-of-Fix Lesson Registry ({learnedLessons.length})</strong>
                    <small>Lessons extracted exclusively from verified failure → fix → pass transitions, scored by confidence.</small>
                  </div>
                </div>
                <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                  {learnedLessons.length === 0 ? (
                    <div style={{ fontSize: "12px", color: "var(--muted)" }}>No verified Proof-of-Fix lessons recorded in this workspace yet.</div>
                  ) : (
                    learnedLessons.map((lesson) => (
                      <div key={lesson.id} className="setting-row" style={{ alignItems: "flex-start", gap: 8 }}>
                        <div className="setting-text">
                          <strong>
                            {lesson.summary}{" "}
                            <span className="setting-status-pill" style={{ marginLeft: 6 }}>
                              {lesson.status} · {Math.round(lesson.confidence * 100)}%
                            </span>
                          </strong>
                          <small>
                            {lesson.category} · applied {lesson.appliedCount}× · {lesson.successCount} pass / {lesson.failureCount} fail
                          </small>
                        </div>
                        <button
                          type="button"
                          className="secondary"
                          title="Delete lesson"
                          onClick={async () => {
                            try {
                              const next = await api.deleteLearnedLesson(lesson.id);
                              setLearnedLessons(Array.isArray(next) ? next : []);
                            } catch (error) {
                              setInsightsNote(error instanceof Error ? error.message : "Could not delete lesson.");
                            }
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </>
          )}

          {section === "migration" && (
            <>
              <div className="setting-card">
                <div className="setting-row">
                  <span className="setting-icon"><Upload size={15} /></span>
                  <div className="setting-text">
                    <strong>Import from other agents</strong>
                    <small>Scan Claude Code, Cursor, Codex CLI, and OpenClaw for rules, instructions, skills, commands, MCP servers, memory notes, and (opt-in) provider keys. Nothing changes until you press Import selected.</small>
                  </div>
                  <button type="button" className="secondary" disabled={migrationLoading} onClick={() => void loadMigration()}>
                    {migrationLoading ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} Rescan
                  </button>
                </div>
                {!!migrationNote && (
                  <div className="settings-note" style={{ marginTop: 10 }}>
                    <Activity size={12} />
                    <span>{migrationNote}</span>
                  </div>
                )}
              </div>
              {(migrationScan?.sources || []).map((source) => (
                <div className="setting-card" key={source.source}>
                  <div className="setting-row">
                    <span className="setting-icon"><Download size={15} /></span>
                    <div className="setting-text">
                      <strong>
                        {source.label} {source.detected ? `(${source.items.length} item${source.items.length === 1 ? "" : "s"} found)` : "(nothing found)"}
                      </strong>
                      <small>
                        {source.detected
                          ? "Select the items to import into Nexus. Existing files are never overwritten."
                          : "No configuration found on this machine for this agent."}
                      </small>
                    </div>
                    {source.detected && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={migrationBusy === source.source}
                        onClick={() => void runMigration(source.source)}
                      >
                        {migrationBusy === source.source ? <Loader2 size={13} className="spin" /> : <Upload size={13} />} Import selected
                      </button>
                    )}
                  </div>
                  {source.detected && (
                    <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
                      {source.items
                        .filter((item) => item.kind !== "provider-keys")
                        .map((item) => (
                          <label key={item.id} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 12, cursor: "pointer" }}>
                            <input
                              type="checkbox"
                              checked={Boolean(migrationSelected[item.id])}
                              onChange={(e) => setMigrationSelected((prev) => ({ ...prev, [item.id]: e.target.checked }))}
                            />
                            <span>
                              <strong style={{ fontWeight: 500 }}>{item.label}</strong>
                              {item.detail ? <small style={{ display: "block", color: "var(--muted)" }}>{item.detail}</small> : null}
                            </span>
                          </label>
                        ))}
                    </div>
                  )}
                </div>
              ))}
              {migrationScan && (
                <div className="setting-card">
                  <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 12, cursor: "pointer" }}>
                    <input type="checkbox" checked={migrationKeys} onChange={(e) => setMigrationKeys(e.target.checked)} />
                    <span>
                      <strong style={{ fontWeight: 500 }}>Also import detected provider API keys (opt-in)</strong>
                      <small style={{ display: "block", color: "var(--muted)" }}>
                        Key values are never shown during the scan. When enabled, keys found in the selected source's config are saved into Nexus provider settings (existing providers with a key are left untouched).
                      </small>
                    </span>
                  </label>
                </div>
              )}
            </>
          )}

          {section === "vault" && <VaultSettings />}

          {section === "voice" && (
            <>
              <div className="setting-card">
                <div className="setting-row">
                  <div className="setting-row-copy">
                    <strong>Active Voice Engines</strong>
                    <small>
                      {voiceStatusInfo
                        ? `STT: ${voiceStatusInfo.sttProviders.map((p) => p.label).join(", ") || (voiceStatusInfo.hasLocalOsStt ? "Windows Speech (offline)" : "None configured")} · TTS: ${voiceStatusInfo.ttsProviders.map((p) => p.label).join(", ") || (voiceStatusInfo.hasLocalOsTts ? "OS Speech (offline)" : "Browser fallback")}`
                        : "Loading voice engine status…"}
                    </small>
                  </div>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void refreshVoiceStatus()}>
                    <RefreshCw size={12} /> Refresh
                  </button>
                </div>
              </div>

              <div className="setting-card">
                <div className="setting-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}>
                  <div className="setting-row-copy">
                    <strong>Speech-to-Text (Dictation &amp; Mic)</strong>
                    <small>Recorded audio is converted to 16 kHz mono WAV before transcription.</small>
                  </div>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                    <span>Provider</span>
                    <select
                      value={voiceSttProviderId}
                      onChange={(e) => {
                        const next = e.target.value;
                        setVoiceSttProviderId(next);
                        void saveVoiceSetting({ voiceSttProviderId: next });
                      }}
                    >
                      <option value="">Auto (Best available)</option>
                      {providers.filter((p) => p.enabled !== false).map((p) => (
                        <option key={p.id} value={p.id}>{p.label} ({p.provider})</option>
                      ))}
                    </select>
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                    <span>STT Model Override (optional)</span>
                    <input
                      type="text"
                      value={voiceSttModel}
                      placeholder="gpt-4o-mini-transcribe / whisper-large-v3-turbo / gemini-2.5-flash"
                      onChange={(e) => setVoiceSttModel(e.target.value)}
                      onBlur={() => void saveVoiceSetting({ voiceSttModel: voiceSttModel.trim() })}
                    />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                    <span>Language</span>
                    <select
                      value={voiceLanguage}
                      onChange={(e) => {
                        const next = e.target.value;
                        setVoiceLanguage(next);
                        void saveVoiceSetting({ voiceLanguage: next });
                      }}
                    >
                      <option value="">Auto-detect</option>
                      <option value="en">English (en)</option>
                      <option value="fr">French (fr)</option>
                      <option value="es">Spanish (es)</option>
                      <option value="de">German (de)</option>
                      <option value="ar">Arabic (ar)</option>
                      <option value="it">Italian (it)</option>
                      <option value="pt">Portuguese (pt)</option>
                      <option value="ja">Japanese (ja)</option>
                      <option value="zh">Chinese (zh)</option>
                    </select>
                  </label>
                </div>
              </div>

              <div className="setting-card">
                <div className="setting-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}>
                  <div className="setting-row-copy">
                    <strong>Text-to-Speech (Voice Mode)</strong>
                    <small>Supports OpenAI, Google Gemini TTS, ElevenLabs, Edge TTS, Piper, and local OS speech.</small>
                  </div>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                    <span>Provider</span>
                    <select
                      value={voiceTtsProviderId}
                      onChange={(e) => {
                        const next = e.target.value;
                        setVoiceTtsProviderId(next);
                        void saveVoiceSetting({ voiceTtsProviderId: next });
                      }}
                    >
                      <option value="">Auto (Best available)</option>
                      {providers.filter((p) => p.enabled !== false).map((p) => (
                        <option key={p.id} value={p.id}>{p.label} ({p.provider})</option>
                      ))}
                    </select>
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                    <span>TTS Model Override (optional)</span>
                    <input
                      type="text"
                      value={voiceTtsModel}
                      placeholder="gpt-4o-mini-tts / tts-1 / gemini-2.5-flash-preview-tts"
                      onChange={(e) => setVoiceTtsModel(e.target.value)}
                      onBlur={() => void saveVoiceSetting({ voiceTtsModel: voiceTtsModel.trim() })}
                    />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                    <span>Voice Name (optional)</span>
                    <input
                      type="text"
                      value={voiceTtsVoice}
                      placeholder="nova, alloy, shimmer, Kore, Puck, en-US-AriaNeural"
                      onChange={(e) => setVoiceTtsVoice(e.target.value)}
                      onBlur={() => void saveVoiceSetting({ voiceTtsVoice: voiceTtsVoice.trim() })}
                    />
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={voiceAutoSend}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setVoiceAutoSend(next);
                        void saveVoiceSetting({ voiceAutoSend: next });
                      }}
                    />
                    <span>Auto-send turn on silence in Voice Mode</span>
                  </label>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={voiceTestBusy}
                      onClick={() => void handleTestVoice()}
                    >
                      {voiceTestBusy ? <Loader2 size={13} className="spin" /> : <Volume2 size={13} />}
                      <span>Test Voice</span>
                    </button>
                    {voiceTestNote && <small style={{ color: "var(--muted)" }}>{voiceTestNote}</small>}
                  </div>
                </div>
              </div>
            </>
          )}

          {section === "storage" && (
            <>
              <div className="setting-card">
                <button className="setting-nav-row" onClick={() => void api.openHomeFolder()}>
                  <span className="setting-icon"><FolderOpen size={15} /></span>
                  <span className="setting-text">
                    <strong>Open Nexus Deliverables Folder</strong>
                    <small>Inspect generated PDFs, Word documents, slide decks, spreadsheets, and saved attachments on disk.</small>
                  </span>
                  <ChevronRight size={14} />
                </button>
              </div>
              <div className="setting-card">
                <div className="setting-row">
                  <span className="setting-icon"><HardDrive size={15} /></span>
                  <div className="setting-text">
                    <strong>Local-First SQLite Persistence</strong>
                    <small>All conversations, coding checkpoints, vector embeddings, and API keys are stored locally on your machine and never synced to external cloud telemetry.</small>
                  </div>
                </div>
                <div style={{ marginTop: 12 }}>
                  <MemoryRow label="Configured AI Providers" value={String(providers.length)} />
                  <MemoryRow label="Custom Embedding Endpoints" value={String(embProviders.length)} />
                  <MemoryRow label="Active Theme" value={APP_THEMES.find((t) => t.id === themeId)?.name || themeId} />
                </div>
              </div>
            </>
          )}

          {section === "workspace" && (
            <>
              <div className="setting-card">
                <div className="setting-row">
                  <span className="setting-icon"><Shield size={15} /></span>
                  <div className="setting-text">
                    <strong>OS Command Sandbox ({commandSandbox === "strict" ? "Strict" : commandSandbox === "auto" ? "Auto" : "Off"})</strong>
                    <small>
                      {sandboxPlatform === "darwin"
                        ? "Uses macOS sandbox-exec to block writes outside the workspace and protect ~/.ssh, ~/.aws, ~/.gnupg, and credential stores."
                        : sandboxPlatform === "linux"
                          ? "Uses Linux bubblewrap (bwrap) when installed to mount / read-only and isolate workspace writes (strict masks credential dirs)."
                          : "Scopes TEMP/TMP and tool caches (strict isolates npm/pip/git system config) into .nexus/tmp inside the workspace on Windows."}
                    </small>
                  </div>
                  <select
                    className="input"
                    aria-label="OS Command Sandbox Mode"
                    style={{ width: 120, padding: "4px 8px", fontSize: 12 }}
                    value={commandSandbox}
                    onChange={async (e) => {
                      const nextMode = (e.target.value === "strict" ? "strict" : e.target.value === "auto" ? "auto" : "off") as "off" | "auto" | "strict";
                      setCommandSandbox(nextMode);
                      setSandboxNote("");
                      try {
                        const sandboxApi = api as unknown as { saveSandboxConfig?: (input: { commandSandbox: "off" | "auto" | "strict" }) => Promise<unknown> };
                        await sandboxApi.saveSandboxConfig?.({ commandSandbox: nextMode });
                        setSandboxNote(
                          nextMode === "strict"
                            ? "OS command sandbox set to Strict isolation."
                            : nextMode === "auto"
                              ? "OS command sandbox enabled (Auto)."
                              : "OS command sandbox turned off."
                        );
                      } catch (error) {
                        setSandboxNote(error instanceof Error ? error.message : "Could not save sandbox setting.");
                      }
                    }}
                  >
                    <option value="off">Off</option>
                    <option value="auto">Auto</option>
                    <option value="strict">Strict</option>
                  </select>
                </div>
                {!!sandboxNote && (
                  <div className="settings-note" style={{ marginTop: 10 }}>
                    <ShieldCheck size={12} />
                    <span>{sandboxNote}</span>
                  </div>
                )}
              </div>
              <div className="setting-card">
                <div className="setting-row">
                  <span className="setting-icon"><Terminal size={15} /></span>
                  <div className="setting-text">
                    <strong>Execution Backend ({executionBackendKind})</strong>
                    <small>
                      Where approved shell commands run (Local, hardened Docker, SSH, Singularity, Modal, or Daytona). Permission policy, approvals, and path guards still apply first.
                    </small>
                  </div>
                  <select
                    className="input"
                    aria-label="Execution Backend"
                    style={{ width: 130, padding: "4px 8px", fontSize: 12 }}
                    value={executionBackendKind}
                    onChange={(e) => {
                      setExecutionBackendKind(e.target.value as any);
                      setExecutionNote("");
                    }}
                  >
                    <option value="local">Local</option>
                    <option value="docker">Docker</option>
                    <option value="ssh">SSH</option>
                    <option value="singularity">Singularity</option>
                    <option value="modal">Modal</option>
                    <option value="daytona">Daytona</option>
                  </select>
                </div>
                {executionBackendKind === "docker" && (
                  <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
                    <small style={{ color: "var(--muted)" }}>Docker image (default node:22-bookworm). Runs hardened by default (--cap-drop=ALL, no-new-privileges, resource limits).</small>
                    <input
                      className="input"
                      placeholder="node:22-bookworm"
                      value={dockerImage}
                      onChange={(e) => setDockerImage(e.target.value)}
                      style={{ fontSize: 12 }}
                    />
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                      <label style={{ fontSize: 11, display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <input type="checkbox" checked={dockerHardened} onChange={(e) => setDockerHardened(e.target.checked)} />
                        Hardened flags
                      </label>
                      <select className="input" value={dockerNetwork} onChange={(e) => setDockerNetwork(e.target.value as "bridge" | "none")} style={{ width: 110, fontSize: 11, padding: "2px 6px" }}>
                        <option value="bridge">net: bridge</option>
                        <option value="none">net: none</option>
                      </select>
                      <input className="input" placeholder="mem (2g)" value={dockerMemory} onChange={(e) => setDockerMemory(e.target.value)} style={{ width: 80, fontSize: 11 }} />
                      <input className="input" placeholder="cpus (2)" value={dockerCpus} onChange={(e) => setDockerCpus(e.target.value)} style={{ width: 70, fontSize: 11 }} />
                    </div>
                  </div>
                )}
                {executionBackendKind === "ssh" && (
                  <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
                    <small style={{ color: "var(--muted)" }}>Remote host reachable via key-based SSH (BatchMode). Optionally route file read/write/edit/grep/glob over SSH too.</small>
                    <div style={{ display: "flex", gap: 6 }}>
                      <input
                        className="input"
                        placeholder="user@host"
                        value={sshTarget}
                        onChange={(e) => setSshTarget(e.target.value)}
                        style={{ flex: 1, fontSize: 12 }}
                      />
                      <input
                        className="input"
                        placeholder="port"
                        value={sshPort}
                        onChange={(e) => setSshPort(e.target.value)}
                        style={{ width: 70, fontSize: 12 }}
                      />
                    </div>
                    <input
                      className="input"
                      placeholder="Remote workspace path (optional)"
                      value={sshRoot}
                      onChange={(e) => setSshRoot(e.target.value)}
                      style={{ fontSize: 12 }}
                    />
                    <label style={{ fontSize: 11, display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <input type="checkbox" checked={sshRemoteFiles} onChange={(e) => setSshRemoteFiles(e.target.checked)} />
                      Route file operations over SSH
                    </label>
                  </div>
                )}
                {executionBackendKind === "singularity" && (
                  <div style={{ marginTop: 10 }}>
                    <input className="input" placeholder="docker://ubuntu:24.04 or /path/to/image.sif" value={singularityImage} onChange={(e) => setSingularityImage(e.target.value)} style={{ fontSize: 12, width: "100%" }} />
                  </div>
                )}
                {executionBackendKind === "modal" && (
                  <div style={{ marginTop: 10 }}>
                    <input className="input" placeholder="Modal app name (optional)" value={modalApp} onChange={(e) => setModalApp(e.target.value)} style={{ fontSize: 12, width: "100%" }} />
                  </div>
                )}
                {executionBackendKind === "daytona" && (
                  <div style={{ marginTop: 10 }}>
                    <input className="input" placeholder="Daytona workspace name" value={daytonaWorkspace} onChange={(e) => setDaytonaWorkspace(e.target.value)} style={{ fontSize: 12, width: "100%" }} />
                  </div>
                )}
                <div style={{ marginTop: 10, display: "flex", justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="secondary"
                    onClick={async () => {
                      setExecutionNote("");
                      try {
                        const payload: {
                          kind: "local" | "docker" | "ssh" | "singularity" | "modal" | "daytona";
                          dockerImage?: string;
                          dockerHardened?: boolean;
                          dockerNetwork?: "bridge" | "none";
                          dockerMemory?: string;
                          dockerCpus?: string;
                          sshTarget?: string;
                          sshPort?: number;
                          sshRoot?: string;
                          sshRemoteFiles?: boolean;
                          singularityImage?: string;
                          modalApp?: string;
                          daytonaWorkspace?: string;
                        } = { kind: executionBackendKind };
                        if (executionBackendKind === "docker") {
                          payload.dockerImage = dockerImage.trim() || undefined;
                          payload.dockerHardened = dockerHardened;
                          payload.dockerNetwork = dockerNetwork;
                          if (dockerMemory.trim()) payload.dockerMemory = dockerMemory.trim();
                          if (dockerCpus.trim()) payload.dockerCpus = dockerCpus.trim();
                        }
                        if (executionBackendKind === "ssh") {
                          payload.sshTarget = sshTarget.trim();
                          const port = Number(sshPort);
                          if (sshPort.trim() && Number.isInteger(port) && port >= 1 && port <= 65535) payload.sshPort = port;
                          if (sshRoot.trim()) payload.sshRoot = sshRoot.trim();
                          payload.sshRemoteFiles = sshRemoteFiles;
                        }
                        if (executionBackendKind === "singularity") payload.singularityImage = singularityImage.trim();
                        if (executionBackendKind === "modal" && modalApp.trim()) payload.modalApp = modalApp.trim();
                        if (executionBackendKind === "daytona") payload.daytonaWorkspace = daytonaWorkspace.trim();
                        await api.saveExecutionBackend(payload);
                        setExecutionNote(`Execution backend saved: ${executionBackendKind}.`);
                      } catch (error) {
                        setExecutionNote(error instanceof Error ? error.message : "Could not save execution backend.");
                      }
                    }}
                  >
                    Save backend
                  </button>
                </div>
                {!!executionNote && (
                  <div className="settings-note" style={{ marginTop: 10 }}>
                    <Terminal size={12} />
                    <span>{executionNote}</span>
                  </div>
                )}
              </div>
              <div className="setting-card">
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div>
                    <strong>Profiles, Persona &amp; Runtime</strong>
                    <div style={{ fontSize: 11, color: "var(--muted)" }}>Isolated profiles, live SOUL.md persona, memory backend, smart approvals, local API server, and CDP browser attach.</div>
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                    <select className="input" aria-label="Active profile" value={activeProfileId} onChange={async (e) => {
                      const next = e.target.value;
                      try {
                        const reg = await api.switchProfile(next);
                        setActiveProfileId(reg.activeProfile);
                        setProfilesList(reg.profiles);
                        setHermesNote(`Switched to profile "${next}". Restart app for full isolation.`);
                      } catch (err) { setHermesNote(err instanceof Error ? err.message : "Profile switch failed."); }
                    }} style={{ fontSize: 12, width: 150 }}>
                      {profilesList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                    <input className="input" placeholder="New profile name" value={newProfileName} onChange={(e) => setNewProfileName(e.target.value)} style={{ fontSize: 12, flex: 1, minWidth: 120 }} />
                    <button type="button" className="secondary" onClick={async () => {
                      if (!newProfileName.trim()) return;
                      try {
                        await api.createProfile({ name: newProfileName.trim() });
                        const reg = await api.listProfiles();
                        setProfilesList(reg.profiles);
                        setNewProfileName("");
                        setHermesNote("Profile created.");
                      } catch (err) { setHermesNote(err instanceof Error ? err.message : "Could not create profile."); }
                    }}>Create</button>
                  </div>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <select className="input" aria-label="Active persona" value={personaId} onChange={async (e) => {
                      const next = e.target.value;
                      setPersonaId(next);
                      await api.setPersona(next).catch(() => undefined);
                      setHermesNote(`Persona set to "${next}".`);
                    }} style={{ fontSize: 12, width: 170 }}>
                      {personaOptions.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                    <small style={{ color: "var(--muted)" }}>SOUL.md below overrides voice &amp; working style across modes.</small>
                  </div>
                  <textarea className="input" rows={3} placeholder="SOUL.md — describe how Nexus should communicate and think…" value={soulContent} onChange={(e) => setSoulContent(e.target.value)} style={{ fontSize: 12, width: "100%" }} />
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                    <select className="input" aria-label="Memory provider" value={memProviderKind} onChange={(e) => setMemProviderKind(e.target.value as any)} style={{ fontSize: 12, width: 130 }}>
                      <option value="builtin">Memory: Built-in</option>
                      <option value="honcho">Memory: Honcho</option>
                      <option value="mem0">Memory: Mem0</option>
                    </select>
                    {memProviderKind !== "builtin" && (
                      <>
                        <input className="input" placeholder="Base URL (optional)" value={memProviderBaseUrl} onChange={(e) => setMemProviderBaseUrl(e.target.value)} style={{ fontSize: 12, flex: 1, minWidth: 140 }} />
                        <input className="input" type="password" placeholder="API key" value={memProviderKey} onChange={(e) => setMemProviderKey(e.target.value)} style={{ fontSize: 12, width: 140 }} />
                        <input className="input" placeholder="User/Peer ID" value={memProviderUserId} onChange={(e) => setMemProviderUserId(e.target.value)} style={{ fontSize: 12, width: 110 }} />
                        {memProviderKind === "honcho" && <input className="input" placeholder="Workspace ID" value={memProviderWorkspace} onChange={(e) => setMemProviderWorkspace(e.target.value)} style={{ fontSize: 12, width: 110 }} />}
                      </>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
                    <select className="input" aria-label="Approval mode" value={approvalMode} onChange={(e) => setApprovalMode(e.target.value as "manual" | "smart")} style={{ fontSize: 12, width: 165 }}>
                      <option value="manual">Approvals: Manual</option>
                      <option value="smart">Approvals: Smart (LLM)</option>
                    </select>
                    <label style={{ fontSize: 11, display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <input type="checkbox" checked={apiServerEnabled} onChange={(e) => setApiServerEnabled(e.target.checked)} />
                      OpenAI API server
                    </label>
                    <input className="input" placeholder="port" value={apiServerPort} onChange={(e) => setApiServerPort(e.target.value)} style={{ width: 68, fontSize: 12 }} />
                    <input className="input" placeholder="CDP URL (http://127.0.0.1:9222)" value={browserCdpUrl} onChange={(e) => setBrowserCdpUrl(e.target.value)} style={{ flex: 1, minWidth: 180, fontSize: 12 }} />
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                    <button type="button" className="secondary" onClick={async () => {
                      try {
                        const res = await api.saveSoulFile(soulContent);
                        const port = Number(apiServerPort);
                        await api.saveAppSettings({
                          approvalMode,
                          apiServerEnabled,
                          ...(Number.isInteger(port) && port >= 1024 && port <= 65535 ? { apiServerPort: port } : {}),
                          browserCdpUrl: browserCdpUrl.trim() || undefined,
                          memoryProvider: {
                            kind: memProviderKind,
                            ...(memProviderBaseUrl.trim() ? { baseUrl: memProviderBaseUrl.trim() } : {}),
                            ...(memProviderKey ? { apiKey: memProviderKey } : {}),
                            ...(memProviderUserId.trim() ? { userId: memProviderUserId.trim() } : {}),
                            ...(memProviderWorkspace.trim() ? { workspaceId: memProviderWorkspace.trim() } : {}),
                          },
                        });
                        setHermesNote(`Saved (SOUL.md scan: ${res.scanSeverity}).`);
                      } catch (err) { setHermesNote(err instanceof Error ? err.message : "Could not save settings."); }
                    }}>Save runtime &amp; persona</button>
                  </div>
                  {!!hermesNote && <div className="settings-note"><span>{hermesNote}</span></div>}
                </div>
              </div>
              {area === "home" && (
                <div className="setting-card">
                  <button className="setting-nav-row" onClick={() => void api.openHomeFolder()}>
                    <span className="setting-icon"><FolderOpen size={14} /></span>
                    <span className="setting-text">
                      <strong>Nexus folder</strong>
                      <small>Where Home documents land — open it in your file manager</small>
                    </span>
                    <ChevronRight size={14} />
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      </div>
      </div>
    </div>
  );
}
