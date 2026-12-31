import React, { useEffect, useState, useMemo } from "react";
import {
  AlertCircle,
  Bot,
  Box,
  Boxes,
  Check,
  CheckCircle2,
  ChevronDown,
  Container,
  Copy,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Files,
  FolderCode,
  FolderPlus,
  GitBranch,
  Globe,
  Image,
  Info,
  Library,
  Loader2,
  MessageSquare,
  NotebookPen,
  Package,
  PackageSearch,
  Palette,
  PencilRuler,
  Presentation,
  Puzzle,
  RefreshCw,
  Search,
  Send,
  Server,
  Settings,
  Shield,
  ShieldCheck,
  Sparkles,
  Tag,
  Terminal,
  Trash2,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import { ConfirmModal } from "../../modals/ConfirmModal.js";
import { Modal } from "../common/Modal.js";
import { Toggle } from "../common/Toggle.js";
import { ExecutablePlugins } from "./ExecutablePlugins.js";
import { APP_PLUGIN_MODE_ORDER, appModeLabel, normalizeAppModeList, type AppPluginMode } from "../../utils/appPlugins.js";

type Plugin = {
  id: string;
  name: string;
  description?: string;
  version?: string;
  author?: string;
  source: string;
  capabilities?: string[];
  /** [] / omitted = all modes (home, code, notebook). */
  modes?: string[];
  installed?: boolean;
  installedVersion?: string;
};

type Feedback = {
  type: "success" | "error" | "info";
  message: string;
};

type DesktopAppExternalMcpStatus = {
  serverId: string;
  serverName: string;
  presetId: string;
  presetLabel: string;
  transport: "stdio" | "http" | "sse";
  target: string;
  configured: boolean;
  enabled: boolean;
  requiresAuth: boolean;
  setupHint: string;
  docsUrl?: string;
  matchedCustomServer?: boolean;
};

type DesktopAppMcpField = {
  key: string;
  target: "env" | "header";
  label: string;
  placeholder?: string;
  help?: string;
  secret?: boolean;
  required?: boolean;
  prefix?: string;
};

type DesktopAppMcpPresetOption = {
  id: string;
  label: string;
  description: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  url?: string;
  defaultEnv?: Record<string, string>;
  defaultHeaders?: Record<string, string>;
  requiresAuth: boolean;
  fields: DesktopAppMcpField[];
  setupHint: string;
  docsUrl?: string;
};

type DesktopAppMcpConfigState = {
  app: DesktopApp;
  spec: {
    appId: string;
    serverId: string;
    serverName: string;
    defaultPresetId: string;
    presets: DesktopAppMcpPresetOption[];
  };
  presetId: string;
  fieldValues: Record<string, string>;
  storedFields: Record<string, boolean>;
  showAdvanced: boolean;
  customUrl: string;
  customCommand: string;
  customArgsText: string;
  testing: boolean;
  saving: boolean;
  testResult: { ok: boolean; tools: string[]; error?: string } | null;
  error: string | null;
};

type DesktopApp = {
  id: string;
  name: string;
  vendor: string;
  description: string;
  category: string;
  extensions: string[];
  installed: boolean;
  installedPath?: string;
  connected: boolean;
  connectedAt?: string;
  downloadUrl: string;
  installCommand?: string;
  opensFiles: boolean;
  vaults?: string[];
  mcpServer?: { id: string; title: string; description: string; tools: string[] };
  externalMcp?: DesktopAppExternalMcpStatus;
  modes?: string[];
};

function desktopAppIcon(appId: string, size = 18) {
  switch (appId) {
    case "word":
      return <FileText size={size} />;
    case "excel":
      return <FileSpreadsheet size={size} />;
    case "powerpoint":
      return <Presentation size={size} />;
    case "obsidian":
    case "notion":
      return <NotebookPen size={size} />;
    case "vscode":
      return <Terminal size={size} />;
    case "zotero":
      return <Library size={size} />;
    case "pdf":
      return <FileText size={size} />;
    case "design":
      return <PencilRuler size={size} />;
    case "linkedin":
      return <Globe size={size} />;
    case "freecad":
      return <Boxes size={size} />;
    case "blender":
      return <Box size={size} />;
    case "gimp":
      return <Image size={size} />;
    case "inkscape":
      return <PencilRuler size={size} />;
    case "slack":
    case "discord":
      return <MessageSquare size={size} />;
    case "github-desktop":
      return <GitBranch size={size} />;
    case "docker":
      return <Container size={size} />;
    case "postman":
      return <Send size={size} />;
    case "claude":
    case "codex":
    case "pi":
    case "dsh":
    case "gemini":
    case "opencode":
    case "aider":
    case "copilot":
      return <Bot size={size} />;
    default:
      return <Files size={size} />;
  }
}

type ConfirmTarget = {
  type: "uninstall" | "removeDev";
  plugin: Plugin;
};

type CapabilityFilter = "all" | "skills" | "commands" | "agents" | "tools" | "rules" | "mcp" | "hooks";
type FilterTab = "apps" | "all" | "installed" | "available" | "dev";

const CAPABILITY_TABS: Array<{ id: CapabilityFilter; label: string; icon: React.ReactNode }> = [
  { id: "all", label: "All types", icon: <Puzzle size={12} /> },
  { id: "skills", label: "Skills", icon: <Sparkles size={12} /> },
  { id: "commands", label: "Commands", icon: <Terminal size={12} /> },
  { id: "agents", label: "Sub-agents", icon: <Bot size={12} /> },
  { id: "rules", label: "Rules", icon: <Shield size={12} /> },
  { id: "tools", label: "Tools", icon: <Wrench size={12} /> },
  { id: "mcp", label: "MCP", icon: <Server size={12} /> },
  { id: "hooks", label: "Hooks", icon: <Zap size={12} /> },
];

/** Catalog sections shown in the default browse view, in display order. */
const CATEGORY_ORDER: Array<{ id: Exclude<CapabilityFilter, "all">; label: string }> = [
  { id: "skills", label: "Skills" },
  { id: "commands", label: "Slash Commands" },
  { id: "agents", label: "Sub-agents" },
  { id: "rules", label: "Rules" },
  { id: "mcp", label: "MCP Servers" },
  { id: "tools", label: "Tools" },
  { id: "hooks", label: "Hooks" },
];
const CATEGORY_LABELS: Record<string, string> = Object.fromEntries(
  CATEGORY_ORDER.map((entry) => [entry.id, entry.label])
);

/** Plugins shown per section before the "Show all" reveal. */
const SECTION_PREVIEW_COUNT = 12;

function capabilityIcon(cap: string, size = 10) {
  switch (cap) {
    case "skills":
      return <Sparkles size={size} />;
    case "commands":
      return <Terminal size={size} />;
    case "agents":
      return <Bot size={size} />;
    case "tools":
      return <Wrench size={size} />;
    case "rules":
      return <Shield size={size} />;
    case "mcp":
      return <Server size={size} />;
    case "hooks":
      return <Zap size={size} />;
    default:
      return <Tag size={size} />;
  }
}

function describeCapability(cap: string): string {
  switch (cap) {
    case "skills":
      return "Injects procedural skill knowledge and guidelines for agent execution.";
    case "commands":
      return "Registers custom slash commands (`/name`) in chat.";
    case "agents":
      return "Equips specialist sub-agents accessible via delegation.";
    case "tools":
      return "Contributes sandboxed code tools executed out-of-process with permission gates.";
    case "rules":
      return "Provides framework standards and workspace coding rules.";
    case "mcp":
      return "Bundles Model Context Protocol (MCP) servers managed with explicit approval and encrypted keys.";
    case "hooks":
      return "Executes lifecycle hooks on agent steps and events.";
    case "ui":
      return "Provides sandboxed modal views triggered from Managed Extensions.";
    case "services":
      return "Provides background event listeners and dynamic prompt context providers.";
    default:
      return `Provides ${cap} plugin functionality.`;
  }
}

function primaryCategory(plugin: Plugin): string {
  const caps = (plugin.capabilities || []).map((cap) => cap.toLowerCase());
  for (const category of CATEGORY_ORDER) {
    if (caps.includes(category.id)) return category.id;
  }
  return "other";
}

function rowIcon(plugin: Plugin, isDev: boolean, size = 18) {
  if (isDev) return <FolderCode size={size} />;
  const category = primaryCategory(plugin);
  switch (category) {
    case "skills":
      return <Sparkles size={size} />;
    case "commands":
      return <Terminal size={size} />;
    case "agents":
      return <Bot size={size} />;
    case "rules":
      return <Shield size={size} />;
    case "mcp":
      return <Server size={size} />;
    case "tools":
      return <Wrench size={size} />;
    case "hooks":
      return <Zap size={size} />;
    default:
      return <Puzzle size={size} />;
  }
}

const DEFAULT_PLUGIN_REGISTRY_URL =
  "https://raw.githubusercontent.com/amine-elhanine/nexus-code/main/registry.json";

function PluginRow({
  plugin,
  isDev,
  isOfficial,
  isBusy,
  hasUpdate,
  onOpen,
  onInstall,
  onUninstall,
  onRemoveDev,
}: {
  plugin: Plugin;
  isDev: boolean;
  isOfficial: boolean;
  isBusy: boolean;
  hasUpdate: boolean;
  onOpen: () => void;
  onInstall: () => void;
  onUninstall: () => void;
  onRemoveDev: () => void;
}) {
  const category = primaryCategory(plugin);
  return (
    <div
      className={`mkt-row${plugin.installed ? " installed" : ""}`}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      aria-label={`${plugin.name}${plugin.description ? ` — ${plugin.description}` : ""}`}
      title={plugin.description || plugin.name}
    >
      <div className={`mkt-row-icon tone-${category}`}>{rowIcon(plugin, isDev)}</div>
      <div className="mkt-row-info">
        <div className="mkt-row-title-line">
          <span className="mkt-row-name">{plugin.name}</span>
          {plugin.version && <span className="mkt-row-version">v{plugin.version}</span>}
          {isOfficial && (
            <span className="mkt-official-icon" title="Official Nexus plugin">
              <ShieldCheck size={12} />
            </span>
          )}
          {isDev && <span className="mkt-dev-tag">Local</span>}
        </div>
        <p className="mkt-row-desc">{plugin.description || "No description provided."}</p>
      </div>
      <div className="mkt-row-actions" onClick={(event) => event.stopPropagation()}>
        {hasUpdate && (
          <button
            type="button"
            className="mkt-action-btn update"
            onClick={onInstall}
            disabled={isBusy}
            title={`Update to v${plugin.version}`}
          >
            {isBusy ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
            <span>Update</span>
          </button>
        )}
        {plugin.installed ? (
          <button type="button" className="mkt-action-btn" onClick={onOpen} title="Open plugin details">
            <span>Open</span>
          </button>
        ) : (
          <button
            type="button"
            className="mkt-action-btn"
            onClick={onInstall}
            disabled={isBusy}
            title="Install plugin globally"
          >
            {isBusy && <Loader2 size={12} className="spin" />}
            <span>{isBusy ? "Installing…" : "Install"}</span>
          </button>
        )}
        {isDev && (
          <button
            type="button"
            className="mkt-icon-danger"
            onClick={onRemoveDev}
            disabled={isBusy}
            title="Remove from your developer catalog"
            aria-label={`Remove ${plugin.name} from developer catalog`}
          >
            <X size={13} />
          </button>
        )}
        <Toggle
          checked={Boolean(plugin.installed)}
          disabled={isBusy}
          onChange={(next) => {
            if (next) onInstall();
            else onUninstall();
          }}
          title={plugin.installed ? "Installed — toggle off to uninstall" : "Toggle on to install"}
        />
      </div>
    </div>
  );
}

export function PluginMarketplace({
  hasProject,
  activeMode = "home",
  onOpenAppPanel,
  onUseAppWithAgent,
}: {
  hasProject: boolean;
  activeMode?: "home" | "code" | "notebook";
  onOpenAppPanel?: (appId: string, modes?: string[]) => void;
  /** Route "Use with agent" into the agent composer (mode switch + starter prompt). */
  onUseAppWithAgent?: (appId: string, appName: string, modes?: string[]) => void;
}) {
  const api = window.nexus;
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [devCatalogIds, setDevCatalogIds] = useState<Set<string>>(new Set());
  const [registryUrl, setRegistryUrl] = useState("");
  const [devRoot, setDevRoot] = useState("");
  const [showConfigModal, setShowConfigModal] = useState(false);
  const [savingRegistry, setSavingRegistry] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filterTab, setFilterTab] = useState<FilterTab>("apps");
  const [capFilter, setCapFilter] = useState<CapabilityFilter>("all");
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({});
  const [selectedPlugin, setSelectedPlugin] = useState<Plugin | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(null);
  const [managedRefreshTick, setManagedRefreshTick] = useState(0);
  const [apps, setApps] = useState<DesktopApp[]>([]);
  const [appsLoading, setAppsLoading] = useState(true);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [appBusy, setAppBusy] = useState<string | null>(null);
  const [installApp, setInstallApp] = useState<DesktopApp | null>(null);
  const [installMessage, setInstallMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [installChecking, setInstallChecking] = useState(false);
  const [installPageOpened, setInstallPageOpened] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [mcpConfigModal, setMcpConfigModal] = useState<DesktopAppMcpConfigState | null>(null);
  const [mcpConfigLoading, setMcpConfigLoading] = useState(false);

  const isCustomRegistry = Boolean(
    registryUrl.trim() && registryUrl.trim() !== DEFAULT_PLUGIN_REGISTRY_URL
  );

  const refresh = async (showFeedback = false) => {
    try {
      const [items, config] = await Promise.all([
        api.listMarketplacePlugins(),
        api.getPluginRegistry(),
      ]);
      setPlugins(items || []);
      const devIds = new Set<string>((config?.developerCatalog || []).map((p: { id: string }) => p.id));
      setDevCatalogIds(devIds);
      setRegistryUrl(config?.registryUrl || DEFAULT_PLUGIN_REGISTRY_URL);
      setDevRoot(config?.devRoot || "");
      if (showFeedback) {
        setFeedback({ type: "success", message: "Marketplace catalog is up to date." });
      }
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : "Could not load Marketplace catalog.",
      });
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const [items, config] = await Promise.all([
          api.listMarketplacePlugins(),
          api.getPluginRegistry(),
        ]);
        if (cancelled) return;
        setPlugins(items || []);
        setDevCatalogIds(new Set<string>((config?.developerCatalog || []).map((p: { id: string }) => p.id)));
        setRegistryUrl(config?.registryUrl || DEFAULT_PLUGIN_REGISTRY_URL);
        setDevRoot(config?.devRoot || "");
      } catch (error) {
        if (cancelled) return;
        setFeedback({
          type: "error",
          message: error instanceof Error ? error.message : "Could not load Marketplace catalog.",
        });
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [hasProject]);

  const loadDesktopApps = async (force = false): Promise<DesktopApp[]> => {
    if (typeof api?.listDesktopApps !== "function") {
      setAppsLoading(false);
      return [];
    }
    try {
      const list = await api.listDesktopApps(force);
      const normalized = Array.isArray(list) ? (list as DesktopApp[]) : [];
      setApps(normalized);
      setAppsError(null);
      return normalized;
    } catch (error) {
      setAppsError(error instanceof Error ? error.message : "Could not check installed applications.");
      return [];
    } finally {
      setAppsLoading(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refresh(true);
      await loadDesktopApps(true);
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    void loadDesktopApps();
  }, []);

  function openInstallModal(app: DesktopApp) {
    setInstallApp(app);
    setInstallMessage(null);
    setInstallPageOpened(false);
    setCopiedCommand(false);
  }

  async function handleOpenInstallPage(app: DesktopApp) {
    try {
      await api.openDesktopAppInstall(app.id);
      setInstallPageOpened(true);
      setInstallMessage({ ok: true, text: `Opened the official ${app.name} download page in your browser.` });
    } catch (error) {
      setInstallMessage({
        ok: false,
        text: error instanceof Error ? error.message : "Could not open the download page.",
      });
    }
  }

  async function copyInstallCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedCommand(true);
      setTimeout(() => setCopiedCommand(false), 1800);
    } catch { /* clipboard unavailable — command stays selectable */ }
  }

  async function openMcpConfigModal(app: DesktopApp) {
    if (typeof api.getDesktopAppMcpConfig !== "function") return;
    setMcpConfigLoading(true);
    setFeedback(null);
    try {
      const cfg = await api.getDesktopAppMcpConfig(app.id);
      const activePreset =
        cfg.spec.presets.find((preset) => preset.id === cfg.presetId) || cfg.spec.presets[0];
      const fieldValues: Record<string, string> = {};
      for (const field of activePreset.fields) {
        if (field.secret === false) {
          const raw = field.target === "header" ? cfg.server?.headers?.[field.key] : cfg.server?.env?.[field.key];
          if (raw) fieldValues[field.key] = raw;
        }
      }
      setMcpConfigModal({
        app,
        spec: cfg.spec,
        presetId: activePreset.id,
        fieldValues,
        storedFields: cfg.storedFields || {},
        showAdvanced: false,
        customUrl: cfg.server?.transport !== "stdio" ? cfg.server?.url || activePreset.url || "" : activePreset.url || "",
        customCommand: cfg.server?.transport === "stdio" ? cfg.server?.command || activePreset.command || "" : activePreset.command || "",
        customArgsText:
          cfg.server?.transport === "stdio" && cfg.server?.args?.length
            ? cfg.server.args.join("\n")
            : (activePreset.args || []).join("\n"),
        testing: false,
        saving: false,
        testResult: null,
        error: null,
      });
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : `Could not load MCP settings for ${app.name}.`,
      });
    } finally {
      setMcpConfigLoading(false);
    }
  }

  function selectMcpPreset(nextPresetId: string) {
    setMcpConfigModal((prev) => {
      if (!prev) return prev;
      const preset = prev.spec.presets.find((entry) => entry.id === nextPresetId);
      if (!preset) return prev;
      return {
        ...prev,
        presetId: preset.id,
        customUrl: preset.url || "",
        customCommand: preset.command || "",
        customArgsText: (preset.args || []).join("\n"),
        testResult: null,
        error: null,
      };
    });
  }

  function buildMcpConfigPayload(state: DesktopAppMcpConfigState) {
    const preset = state.spec.presets.find((entry) => entry.id === state.presetId) || state.spec.presets[0];
    const trimmedArgs = state.customArgsText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const useAdvanced = state.showAdvanced;
    return {
      appId: state.app.id,
      presetId: preset.id,
      fieldValues: state.fieldValues,
      ...(useAdvanced
        ? preset.transport === "stdio"
          ? {
              transport: "stdio" as const,
              command: state.customCommand.trim() || preset.command,
              args: trimmedArgs,
            }
          : {
              transport: preset.transport,
              url: state.customUrl.trim() || preset.url,
            }
        : {}),
    };
  }

  async function handleTestMcpConfig() {
    if (!mcpConfigModal) return;
    setMcpConfigModal((prev) => (prev ? { ...prev, testing: true, testResult: null, error: null } : prev));
    try {
      const result = await api.testDesktopAppMcpConfig(buildMcpConfigPayload(mcpConfigModal));
      setMcpConfigModal((prev) => (prev ? { ...prev, testing: false, testResult: result } : prev));
    } catch (error) {
      setMcpConfigModal((prev) =>
        prev
          ? {
              ...prev,
              testing: false,
              error: error instanceof Error ? error.message : "MCP connection test failed.",
            }
          : prev
      );
    }
  }

  async function handleSaveMcpConfig() {
    if (!mcpConfigModal) return;
    setMcpConfigModal((prev) => (prev ? { ...prev, saving: true, error: null } : prev));
    try {
      const preset =
        mcpConfigModal.spec.presets.find((entry) => entry.id === mcpConfigModal.presetId) ||
        mcpConfigModal.spec.presets[0];
      const list = await api.saveDesktopAppMcpConfig({
        ...buildMcpConfigPayload(mcpConfigModal),
        enabled: true,
      });
      if (Array.isArray(list)) setApps(list as DesktopApp[]);
      const appName = mcpConfigModal.app.name;
      setMcpConfigModal(null);
      setFeedback({
        type: "success",
        message: `"${appName}" MCP server saved and enabled (${preset.label}). Tools load on the next agent run.`,
      });
    } catch (error) {
      setMcpConfigModal((prev) =>
        prev
          ? {
              ...prev,
              saving: false,
              error: error instanceof Error ? error.message : "Could not save MCP settings.",
            }
          : prev
      );
    }
  }

  async function handleConnectApp(app: DesktopApp) {
    if (!app.installed) {
      openInstallModal(app);
      return;
    }
    setAppBusy(app.id);
    setFeedback(null);
    try {
      const list = await api.connectDesktopApp(app.id);
      const nextList = Array.isArray(list) ? (list as DesktopApp[]) : [];
      if (nextList.length) setApps(nextList);
      const refreshed = nextList.find((entry) => entry.id === app.id);
      if (refreshed?.externalMcp && (!refreshed.externalMcp.configured || !refreshed.externalMcp.enabled)) {
        setFeedback({
          type: "info",
          message: `Finish setting up ${app.name}'s MCP server to enable its tools.`,
        });
        void openMcpConfigModal(refreshed);
      } else if (refreshed?.externalMcp) {
        setFeedback({
          type: "success",
          message: `"${app.name}" connected via MCP (${refreshed.externalMcp.presetLabel}).`,
        });
      } else {
        setFeedback({
          type: "success",
          message:
            app.id === "obsidian"
              ? `"${app.name}" connected. The agent can now search, read, and write notes in your vaults.`
              : `"${app.name}" connected. The agent can now use ${app.name}.`,
        });
      }
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : `Could not connect ${app.name}.`,
      });
      void loadDesktopApps(true);
    } finally {
      setAppBusy(null);
    }
  }

  async function handleDisconnectApp(app: DesktopApp) {
    setAppBusy(app.id);
    setFeedback(null);
    try {
      const list = await api.disconnectDesktopApp(app.id);
      if (Array.isArray(list)) setApps(list as DesktopApp[]);
      setFeedback({ type: "info", message: `"${app.name}" disconnected.` });
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : `Could not disconnect ${app.name}.`,
      });
    } finally {
      setAppBusy(null);
    }
  }

  async function handleLaunchApp(app: DesktopApp) {
    try {
      await api.launchDesktopApp(app.id);
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : `Could not launch ${app.name}.`,
      });
    }
  }

  async function toggleAppMode(app: DesktopApp, mode: string) {
    const current = normalizeAppModeList(app.modes);
    const nextRaw = current.includes(mode as AppPluginMode)
      ? current.filter((entry) => entry !== mode)
      : [...current, mode as AppPluginMode];
    const next = APP_PLUGIN_MODE_ORDER.filter((entry) => nextRaw.includes(entry)) as string[];
    if (!next.length) {
      setFeedback({ type: "info", message: `Keep at least one mode enabled for ${app.name}.` });
      return;
    }
    setAppBusy(app.id);
    setFeedback(null);
    try {
      const list = await api.setDesktopAppModes(app.id, next);
      if (Array.isArray(list)) {
        setApps(list as DesktopApp[]);
        try {
          window.dispatchEvent(new CustomEvent("nexus:app-plugin-modes-changed", { detail: list }));
        } catch { /* mode pruning is best-effort */ }
      }
      setFeedback({
        type: "success",
        message: `${app.name} is now available in ${next.map((entry) => appModeLabel(entry)).join(", ")}.`,
      });
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : `Could not update modes for ${app.name}.`,
      });
      void loadDesktopApps(true);
    } finally {
      setAppBusy(null);
    }
  }

  async function handleCheckAgain(app: DesktopApp) {
    setInstallChecking(true);
    setInstallMessage(null);
    try {
      const list = await loadDesktopApps(true);
      const refreshed = list.find((entry) => entry.id === app.id);
      if (refreshed?.installed) {
        const connectedList = await api.connectDesktopApp(app.id);
        setApps(Array.isArray(connectedList) ? (connectedList as DesktopApp[]) : list);
        setInstallApp(null);
        setFeedback({
          type: "success",
          message: `"${app.name}" installed and connected — the agent can use it now.`,
        });
      } else {
        setInstallMessage({
          ok: false,
          text: `Not detected yet. Finish installing ${app.name}, then click Check again.`,
        });
      }
    } catch (error) {
      setInstallMessage({
        ok: false,
        text: error instanceof Error ? error.message : `Could not connect ${app.name}.`,
      });
    } finally {
      setInstallChecking(false);
    }
  }

  async function handleSaveRegistry() {
    const url = registryUrl.trim() || DEFAULT_PLUGIN_REGISTRY_URL;
    setSavingRegistry(true);
    setFeedback(null);
    try {
      const config = await api.getPluginRegistry();
      await api.savePluginRegistry({
        registryUrl: url,
        developerCatalog: config?.developerCatalog || [],
        devRoot: devRoot.trim() || undefined,
      });
      setRegistryUrl(url);
      await refresh(true);
      setShowConfigModal(false);
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : "Could not save registry URL.",
      });
    } finally {
      setSavingRegistry(false);
    }
  }

  async function handleResetRegistry() {
    setSavingRegistry(true);
    setFeedback(null);
    try {
      const config = await api.getPluginRegistry();
      await api.savePluginRegistry({
        registryUrl: DEFAULT_PLUGIN_REGISTRY_URL,
        developerCatalog: config?.developerCatalog || [],
        devRoot: config?.devRoot,
      });
      setRegistryUrl(DEFAULT_PLUGIN_REGISTRY_URL);
      await refresh(true);
      setShowConfigModal(false);
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : "Could not reset registry URL.",
      });
    } finally {
      setSavingRegistry(false);
    }
  }

  async function handlePickDevRoot() {
    setBusy("devroot");
    try {
      const picked = await api.pickDevRoot();
      if (!picked) return;
      const config = await api.getPluginRegistry();
      await api.savePluginRegistry({
        registryUrl: config?.registryUrl,
        developerCatalog: config?.developerCatalog || [],
        devRoot: picked,
      });
      setDevRoot(picked);
      await refresh();
      setFeedback({
        type: "success",
        message: "Dev folder linked — plugins inside it appear automatically in your catalog.",
      });
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : "Could not link dev folder.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleClearDevRoot() {
    setBusy("devroot");
    setFeedback(null);
    try {
      const config = await api.getPluginRegistry();
      await api.savePluginRegistry({
        registryUrl: config?.registryUrl,
        developerCatalog: config?.developerCatalog || [],
      });
      setDevRoot("");
      await refresh(true);
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : "Could not unlink dev folder.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function handlePublish() {
    setBusy("publish");
    try {
      const entry = await api.publishPlugin();
      if (!entry) return;
      await refresh();
      const entryObj = entry as { name?: string };
      setFeedback({
        type: "success",
        message: `Added "${entryObj.name || "Plugin"}" to your developer catalog.`,
      });
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : "Could not add plugin to catalog.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleInstall(plugin: Plugin) {
    setBusy(plugin.id);
    setFeedback(null);
    try {
      await api.installPlugin(plugin);
      await refresh();
      setManagedRefreshTick((t) => t + 1);
      window.dispatchEvent(new CustomEvent("skills:updated"));
      if (selectedPlugin?.id === plugin.id) {
        setSelectedPlugin((prev) => (prev ? { ...prev, installed: true, installedVersion: plugin.version } : null));
      }
      setFeedback({
        type: "success",
        message: `"${plugin.name}" installed globally. Enable any tools or MCP servers in Managed Extensions.`,
      });
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : "Plugin installation failed.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleUninstall(plugin: Plugin) {
    setBusy(plugin.id);
    setFeedback(null);
    try {
      await api.uninstallPlugin(plugin.id);
      await refresh();
      setManagedRefreshTick((t) => t + 1);
      window.dispatchEvent(new CustomEvent("skills:updated"));
      if (selectedPlugin?.id === plugin.id) {
        setSelectedPlugin((prev) => (prev ? { ...prev, installed: false, installedVersion: undefined } : null));
      }
      setFeedback({
        type: "success",
        message: `"${plugin.name}" uninstalled.`,
      });
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : "Could not remove plugin.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function handleRemovePublished(plugin: Plugin) {
    setBusy(plugin.id);
    setFeedback(null);
    try {
      if (plugin.installed) {
        await api.uninstallPlugin(plugin.id).catch(() => undefined);
      }
      await api.removePublishedPlugin(plugin.id);
      await refresh();
      setManagedRefreshTick((t) => t + 1);
      if (selectedPlugin?.id === plugin.id) setSelectedPlugin(null);
      setFeedback({
        type: "success",
        message: plugin.installed
          ? `Removed "${plugin.name}" from your developer catalog and uninstalled its bundle.`
          : `Removed "${plugin.name}" from your developer catalog.`,
      });
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : "Could not remove plugin from catalog.",
      });
    } finally {
      setBusy(null);
    }
  }

  const isDevPlugin = (plugin: Plugin) =>
    devCatalogIds.has(plugin.id) || !plugin.source.toLowerCase().startsWith("https://");

  const isOfficialPlugin = (plugin: Plugin) =>
    !isCustomRegistry && !isDevPlugin(plugin) && (plugin.author || "").trim().toLowerCase() === "nexus";

  const counts = useMemo(() => {
    const installed = plugins.filter((p) => p.installed).length;
    const dev = plugins.filter(isDevPlugin).length;
    const available = plugins.filter((p) => !p.installed).length;
    const byCap: Record<Exclude<CapabilityFilter, "all">, number> = {
      skills: 0,
      commands: 0,
      agents: 0,
      tools: 0,
      rules: 0,
      mcp: 0,
      hooks: 0,
    };
    for (const p of plugins) {
      for (const cap of p.capabilities || []) {
        const key = cap.toLowerCase() as Exclude<CapabilityFilter, "all">;
        if (key in byCap) byCap[key]++;
      }
    }
    return { all: plugins.length, installed, available, dev, byCap };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plugins, devCatalogIds]);

  const filteredPlugins = useMemo(() => {
    let result = plugins.filter((plugin) => {
      if (filterTab === "installed" && !plugin.installed) return false;
      if (filterTab === "available" && plugin.installed) return false;
      if (filterTab === "dev" && !isDevPlugin(plugin)) return false;
      if (capFilter !== "all" && !(plugin.capabilities || []).some((c) => c.toLowerCase() === capFilter)) return false;

      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const nameMatch = plugin.name.toLowerCase().includes(q);
        const idMatch = plugin.id.toLowerCase().includes(q);
        const descMatch = (plugin.description || "").toLowerCase().includes(q);
        const authorMatch = (plugin.author || "").toLowerCase().includes(q);
        const versionMatch = (plugin.version || "").toLowerCase().includes(q);
        const capMatch = (plugin.capabilities || []).some((c) => c.toLowerCase().includes(q));
        if (!nameMatch && !idMatch && !descMatch && !authorMatch && !versionMatch && !capMatch) return false;
      }
      return true;
    });

    // Featured order: official registry suites, then installed, then alphabetical.
    result = [...result].sort((a, b) => {
      const aOfficial = isOfficialPlugin(a) ? 1 : 0;
      const bOfficial = isOfficialPlugin(b) ? 1 : 0;
      if (aOfficial !== bOfficial) return bOfficial - aOfficial;
      if (Boolean(a.installed) !== Boolean(b.installed)) return a.installed ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plugins, filterTab, capFilter, searchQuery, devCatalogIds, isCustomRegistry]);

  const showCategorySections = filterTab === "all" && capFilter === "all" && !searchQuery.trim();

  const sections = useMemo(() => {
    if (!showCategorySections) {
      const label = searchQuery.trim()
        ? `Results for “${searchQuery.trim()}”`
        : filterTab === "installed"
          ? "Installed plugins"
          : filterTab === "available"
            ? "Available plugins"
            : filterTab === "dev"
              ? "Local developer plugins"
              : capFilter !== "all"
                ? `Category: ${CATEGORY_LABELS[capFilter] || capFilter}`
                : "Plugins";
      return [{ id: "results", label, plugins: filteredPlugins }];
    }
    const buckets = new Map<string, Plugin[]>();
    for (const plugin of filteredPlugins) {
      const category = primaryCategory(plugin);
      if (!buckets.has(category)) buckets.set(category, []);
      buckets.get(category)!.push(plugin);
    }
    const order = [...CATEGORY_ORDER.map((entry) => entry.id as string), "other"];
    return order
      .filter((id) => buckets.has(id))
      .map((id) => ({
        id,
        label: id === "other" ? "Other" : CATEGORY_LABELS[id],
        plugins: buckets.get(id)!,
      }));
  }, [showCategorySections, filteredPlugins, searchQuery, filterTab, capFilter]);

  const visibleApps = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return apps;
    return apps.filter((app) =>
      [app.name, app.vendor, app.description, app.category, ...(app.extensions || []), ...(app.vaults || [])]
        .some((value) => (value || "").toLowerCase().includes(q))
    );
  }, [apps, searchQuery]);

  // Re-check installation automatically when the user returns from installing.
  useEffect(() => {
    if (!installApp) return;
    const app = installApp;
    const onFocus = () => {
      void (async () => {
        if (installChecking) return;
        try {
          const list = await api.listDesktopApps(true);
          if (!Array.isArray(list)) return;
          const refreshed = (list as DesktopApp[]).find((entry) => entry.id === app.id);
          if (!refreshed?.installed) return;
          if (refreshed.connected) {
            setApps(list as DesktopApp[]);
            setInstallApp(null);
            return;
          }
          const connectedList = await api.connectDesktopApp(app.id);
          setApps(Array.isArray(connectedList) ? (connectedList as DesktopApp[]) : (list as DesktopApp[]));
          setInstallApp(null);
          setFeedback({
            type: "success",
            message: `"${app.name}" installed and connected — the agent can use it now.`,
          });
        } catch { /* silent — manual Check again is still available */ }
      })();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [installApp, installChecking, api]);

  const tabs: Array<{ id: FilterTab; label: string; count: number }> = [
    { id: "apps", label: "Apps", count: apps.filter((app) => app.installed).length },
    { id: "all", label: "All", count: counts.all },
    { id: "installed", label: "Installed", count: counts.installed },
    { id: "available", label: "Available", count: counts.available },
    ...(counts.dev > 0 || filterTab === "dev"
      ? [{ id: "dev" as FilterTab, label: "Local Dev", count: counts.dev }]
      : []),
  ];

  const renderRow = (plugin: Plugin) => {
    const isDev = isDevPlugin(plugin);
    const isBusy = busy === plugin.id;
    const hasUpdate = Boolean(
      plugin.installed &&
        plugin.version &&
        (plugin.installedVersion || "") !== plugin.version
    );
    return (
      <PluginRow
        key={plugin.id}
        plugin={plugin}
        isDev={isDev}
        isOfficial={isOfficialPlugin(plugin)}
        isBusy={isBusy}
        hasUpdate={hasUpdate}
        onOpen={() => setSelectedPlugin(plugin)}
        onInstall={() => void handleInstall(plugin)}
        onUninstall={() => setConfirmTarget({ type: "uninstall", plugin })}
        onRemoveDev={() => setConfirmTarget({ type: "removeDev", plugin })}
      />
    );
  };

  const renderAppRow = (app: DesktopApp) => {
    const isBusy = appBusy === app.id;
    const statusLabel = app.connected ? "Connected" : app.installed ? "Installed" : "Not installed";
    const appModes = normalizeAppModeList(app.modes);
    const hasMetaFooter = Boolean(app.mcpServer || (app.vaults && app.vaults.length > 0));
    const extNeedsSetup = Boolean(
      app.externalMcp && app.connected && (!app.externalMcp.configured || !app.externalMcp.enabled)
    );
    const hasAnyMcp = Boolean(app.mcpServer || app.externalMcp);
    const mcpPillTitle = app.mcpServer
      ? `MCP server: ${app.mcpServer.id} — ${app.mcpServer.description}`
      : app.externalMcp
        ? extNeedsSetup
          ? `MCP server needs setup — ${app.externalMcp.setupHint}`
          : `MCP server: ${app.externalMcp.serverName} (${app.externalMcp.presetLabel})`
        : "";
    const triggerPrimaryAction = () => {
      if (!app.installed) {
        openInstallModal(app);
      } else if (!app.connected) {
        void handleConnectApp(app);
      } else if (extNeedsSetup) {
        void openMcpConfigModal(app);
      } else if (app.mcpServer && onOpenAppPanel) {
        onOpenAppPanel(app.id, appModes);
      } else if (onUseAppWithAgent) {
        onUseAppWithAgent(app.id, app.name, appModes);
      } else {
        void handleLaunchApp(app);
      }
    };
    return (
      <div
        key={app.id}
        className={`mkt-row mkt-app-row${app.connected ? " installed" : ""}`}
        role="button"
        tabIndex={0}
        onClick={triggerPrimaryAction}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          triggerPrimaryAction();
        }}
        aria-label={`${app.name} — ${statusLabel}`}
        title={app.description}
      >
        <div className="mkt-app-card-main">
          <div className={`mkt-row-icon app-${app.id}`}>{desktopAppIcon(app.id)}</div>
          <div className="mkt-row-info">
            <div className="mkt-row-title-line">
              <span className="mkt-row-name">{app.name}</span>
              <span className={`mkt-status-pill ${app.connected ? "connected" : app.installed ? "installed" : "missing"}`}>
                {app.connected && <Check size={10} />}
                {statusLabel}
              </span>
              {hasAnyMcp && (() => {
                const shortPreset = app.externalMcp && !extNeedsSetup
                  ? app.externalMcp.presetId === "local-desktop"
                    ? "Desktop"
                    : app.externalMcp.presetId === "remote-official"
                      ? "Remote"
                      : app.externalMcp.presetId === "stdio-token"
                        ? "API Key"
                        : app.externalMcp.presetId === "local-sse"
                          ? "Legacy SSE"
                          : app.externalMcp.matchedCustomServer
                            ? "Custom"
                            : ""
                  : "";
                return (
                  <span
                    className={`mkt-mcp-pill${extNeedsSetup ? " needs-setup" : ""}`}
                    title={mcpPillTitle}
                  >
                    {extNeedsSetup ? "MCP · Setup" : shortPreset ? `MCP · ${shortPreset}` : "MCP"}
                  </span>
                );
              })()}
            </div>
            <p className="mkt-row-desc mkt-app-desc">{app.description}</p>
          </div>
          <div className="mkt-row-actions" onClick={(event) => event.stopPropagation()}>
            {!app.installed && (
              <button
                type="button"
                className="mkt-action-btn install"
                onClick={() => openInstallModal(app)}
                title={`Install ${app.name}`}
              >
                <Download size={12} />
                <span>Install</span>
              </button>
            )}
            {app.installed && !app.connected && (
              <button
                type="button"
                className="mkt-action-btn accent"
                onClick={() => void handleConnectApp(app)}
                disabled={isBusy}
                title={`Connect ${app.name}`}
              >
                {isBusy && <Loader2 size={12} className="spin" />}
                <span>Connect</span>
              </button>
            )}
            {app.installed && app.connected && (
              <>
                {app.mcpServer && onOpenAppPanel ? (
                  <button
                    type="button"
                    className="mkt-action-btn accent"
                    onClick={() => onOpenAppPanel(app.id, appModes)}
                    title={`Open ${app.name} in the sidebar workspace (${appModes.map(appModeLabel).join("/")} mode)`}
                  >
                    <Sparkles size={12} />
                    <span>Open</span>
                  </button>
                ) : extNeedsSetup ? (
                  <>
                    <button
                      type="button"
                      className="mkt-action-btn accent"
                      onClick={() => void openMcpConfigModal(app)}
                      disabled={mcpConfigLoading}
                      title={`Configure the ${app.name} MCP server`}
                    >
                      <Settings size={12} />
                      <span>Configure MCP</span>
                    </button>
                    <button
                      type="button"
                      className="mkt-icon-btn"
                      onClick={() => void handleLaunchApp(app)}
                      title={`Launch ${app.name} externally`}
                      aria-label={`Launch ${app.name} externally`}
                    >
                      <ExternalLink size={12} />
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="mkt-action-btn accent"
                      onClick={() => {
                        if (onUseAppWithAgent) onUseAppWithAgent(app.id, app.name, appModes);
                        else void handleLaunchApp(app);
                      }}
                      title={`Ask the agent to use ${app.name} for a task — opens the agent composer with a starter prompt`}
                    >
                      <Sparkles size={12} />
                      <span>Use with agent</span>
                    </button>
                    {app.externalMcp && (
                      <button
                        type="button"
                        className="mkt-icon-btn"
                        onClick={() => void openMcpConfigModal(app)}
                        disabled={mcpConfigLoading}
                        title={`Configure ${app.name} MCP server`}
                        aria-label={`Configure ${app.name} MCP server`}
                      >
                        <Settings size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="mkt-icon-btn"
                      onClick={() => void handleLaunchApp(app)}
                      title={`Launch ${app.name} externally`}
                      aria-label={`Launch ${app.name} externally`}
                    >
                      <ExternalLink size={12} />
                    </button>
                  </>
                )}
              </>
            )}
            <Toggle
              checked={app.connected}
              disabled={isBusy}
              onChange={(next) => {
                if (next) {
                  if (!app.installed) openInstallModal(app);
                  else void handleConnectApp(app);
                } else {
                  void handleDisconnectApp(app);
                }
              }}
              title={
                app.connected
                  ? `Connected — toggle off to disconnect ${app.name}`
                  : app.installed
                    ? `Toggle on to connect ${app.name}`
                    : `Install ${app.name} first`
              }
            />
          </div>
        </div>
        {hasMetaFooter && (
          <div className="mkt-app-card-meta" onClick={(event) => event.stopPropagation()}>
            {app.mcpServer ? (
              <div className="mkt-app-meta-left">
                <span className="mkt-app-meta-label">Modes</span>
                <span className="mkt-mode-chips" role="group" aria-label={`${app.name} modes`}>
                  {APP_PLUGIN_MODE_ORDER.map((mode) => {
                    const active = appModes.includes(mode);
                    return (
                      <button
                        key={mode}
                        type="button"
                        className={`mkt-mode-chip${active ? " active" : ""}`}
                        onClick={() => void toggleAppMode(app, mode)}
                        disabled={isBusy}
                        aria-pressed={active}
                        title={
                          active
                            ? `${appModeLabel(mode)} mode enabled — click to remove ${app.name} from ${appModeLabel(mode)} mode`
                            : `Enable ${app.name} in ${appModeLabel(mode)} mode`
                        }
                      >
                        {appModeLabel(mode)}
                      </button>
                    );
                  })}
                </span>
              </div>
            ) : <span />}
            {app.vaults && app.vaults.length > 0 && (
              <span className="mkt-vault-pill" title={`Obsidian vaults:\n${app.vaults.join("\n")}`}>
                Vault: {app.vaults[0].split(/[\\/]/).pop()}
              </span>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="marketplace-container marketplace-zc">
      {/* Top bar: view tabs + search + actions */}
      <div className="mkt-topbar">
        <div className="mkt-tabs" role="tablist" aria-label="Plugin marketplace views">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={filterTab === tab.id}
              className={`mkt-tab${filterTab === tab.id ? " active" : ""}`}
              onClick={() => setFilterTab(tab.id)}
            >
              <span>{tab.label}</span>
              <span className="mkt-tab-count">{tab.count}</span>
            </button>
          ))}
        </div>

        <div className="mkt-topbar-actions">
          <div className="mkt-search">
            <Search size={13} className="mkt-search-icon" />
            <input
              type="text"
              className="mkt-search-input"
              placeholder={filterTab === "apps" ? "Search apps" : "Search plugins"}
              aria-label={filterTab === "apps" ? "Search desktop apps" : "Search plugins"}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="mkt-search-clear"
                onClick={() => setSearchQuery("")}
                title="Clear search"
                aria-label="Clear search"
              >
                <X size={12} />
              </button>
            )}
          </div>

          <button
            type="button"
            className="mkt-icon-btn"
            onClick={() => void handleRefresh()}
            disabled={refreshing || loading}
            title={filterTab === "apps" ? "Re-check installed desktop apps" : "Refresh catalog from registry"}
            aria-label={filterTab === "apps" ? "Re-check installed desktop apps" : "Refresh catalog"}
          >
            <RefreshCw size={14} className={refreshing ? "spin" : ""} />
          </button>

          {filterTab !== "apps" && (
            <>
              <button
                type="button"
                className="mkt-btn"
                onClick={() => void handlePublish()}
                disabled={busy === "publish"}
                title="Add a local plugin folder to your developer catalog"
              >
                {busy === "publish" ? <Loader2 size={13} className="spin" /> : <FolderPlus size={13} />}
                <span>Add plugin</span>
              </button>

              <button
                type="button"
                className="mkt-icon-btn"
                onClick={() => setShowConfigModal(true)}
                title="Registry & developer settings"
                aria-label="Registry and developer settings"
              >
                <Settings size={14} />
              </button>

              <button
                type="button"
                className="mkt-manage-btn"
                onClick={() => setFilterTab(filterTab === "installed" ? "all" : "installed")}
                title={filterTab === "installed" ? "Back to all plugins" : "View and manage installed plugins"}
              >
                {filterTab === "installed" ? "Browse plugins" : "Manage plugins"}
              </button>
            </>
          )}
        </div>
      </div>

      {/* Capability category filter chips (plugins only) */}
      {filterTab !== "apps" && (
        <div className="mkt-cap-row" role="group" aria-label="Filter plugins by capability">
          {CAPABILITY_TABS.map((tab) => {
            const count = tab.id === "all" ? counts.all : counts.byCap[tab.id];
            return (
              <button
                key={tab.id}
                type="button"
                className={`mkt-cap-pill${capFilter === tab.id ? " active" : ""}`}
                onClick={() => setCapFilter(tab.id)}
                aria-pressed={capFilter === tab.id}
              >
                {tab.icon}
                <span>{tab.label}</span>
                <span className="mkt-cap-count">{count}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Interactive feedback alert */}
      {feedback && (
        <div className={`market-notice-banner ${feedback.type}`}>
          {feedback.type === "success" && <CheckCircle2 size={15} style={{ flex: "none" }} />}
          {feedback.type === "error" && <AlertCircle size={15} style={{ flex: "none" }} />}
          {feedback.type === "info" && <Info size={15} style={{ flex: "none" }} />}
          <div style={{ flex: 1 }}>{feedback.message}</div>
          <button
            type="button"
            className="market-notice-close"
            onClick={() => setFeedback(null)}
            title="Dismiss notification"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {filterTab !== "apps" && (
        <ExecutablePlugins hasProject={hasProject} activeMode={activeMode} refreshTick={managedRefreshTick} />
      )}

      {/* Desktop app connectors */}
      {filterTab === "apps" ? (
        appsLoading ? (
          <div className="market-empty-state">
            <Loader2 size={28} className="spin text-nexus-green" />
            <h4>Checking installed applications…</h4>
            <p>Looking for Word, Excel, PowerPoint, Obsidian, and more on this computer.</p>
          </div>
        ) : appsError ? (
          <div className="market-empty-state">
            <AlertCircle size={36} className="text-faint" />
            <h4>Could not check installed applications</h4>
            <p>{appsError}</p>
            <button type="button" className="mkt-manage-btn" onClick={() => void loadDesktopApps(true)}>
              <RefreshCw size={13} /> Try again
            </button>
          </div>
        ) : visibleApps.length === 0 ? (
          <div className="market-empty-state">
            <PackageSearch size={36} className="text-faint" />
            <h4>No apps matching &ldquo;{searchQuery}&rdquo;</h4>
            <p>Try a different app name (Word, Excel, PowerPoint, Obsidian, VS Code, …).</p>
            <button type="button" className="mkt-btn" onClick={() => setSearchQuery("")}>
              Clear search query
            </button>
          </div>
        ) : (
          <div className="mkt-sections">
            <section className="mkt-section">
              <div className="mkt-section-head">
                <h4 className="mkt-section-title">Desktop apps</h4>
                <span className="mkt-section-count">{visibleApps.length}</span>
                <span className="mkt-section-rule" />
              </div>
              <p className="mkt-apps-hint">
                Connect Figma, Notion, GitHub, Slack, Discord, Postman, Docker, Zotero, Blender, and Office apps directly via MCP servers — no browser clicking required. Choose which modes (Home, Code, Notebook) each document MCP plugin appears in.
              </p>
              <div className="mkt-apps-grid">{visibleApps.map((app) => renderAppRow(app))}</div>
            </section>
          </div>
        )
      ) : loading ? (
        <div className="market-empty-state">
          <Loader2 size={28} className="spin text-nexus-green" />
          <h4>Loading plugin catalog…</h4>
          <p>Syncing extensions from registry.</p>
        </div>
      ) : filteredPlugins.length === 0 ? (
        <div className="market-empty-state">
          {searchQuery ? (
            <>
              <PackageSearch size={36} className="text-faint" />
              <h4>No extensions matching &ldquo;{searchQuery}&rdquo;</h4>
              <p>Try searching for a different keyword or clear your filter.</p>
              <button type="button" className="mkt-btn" onClick={() => setSearchQuery("")}>
                Clear search query
              </button>
            </>
          ) : filterTab === "installed" ? (
            <>
              <Puzzle size={36} className="text-faint" />
              <h4>No plugins installed</h4>
              <p>
                Explore available plugins to empower your agent with skills, rules, and subagents across all modes.
              </p>
              <button type="button" className="mkt-manage-btn" onClick={() => setFilterTab("available")}>
                Explore available plugins
              </button>
            </>
          ) : filterTab === "dev" ? (
            <>
              <FolderCode size={36} className="text-faint" />
              <h4>No developer plugins registered</h4>
              <p>Add a local folder containing manifest.json to test custom plugins.</p>
              <button type="button" className="mkt-btn" onClick={() => void handlePublish()}>
                <FolderPlus size={13} /> Add local plugin
              </button>
            </>
          ) : capFilter !== "all" ? (
            <>
              <Puzzle size={36} className="text-faint" />
              <h4>No {CAPABILITY_TABS.find((t) => t.id === capFilter)?.label} plugins</h4>
              <p>No plugin in the catalog provides this capability yet.</p>
              <button type="button" className="mkt-btn" onClick={() => setCapFilter("all")}>
                Show all types
              </button>
            </>
          ) : (
            <>
              <Package size={36} className="text-faint" />
              <h4>No plugins in catalog</h4>
              <p>Check for updates from the {isCustomRegistry ? "custom" : "official"} registry or import a local plugin.</p>
              <button type="button" className="mkt-manage-btn" onClick={() => void handleRefresh()}>
                <RefreshCw size={13} /> Sync registry
              </button>
            </>
          )}
        </div>
      ) : (
        <div className="mkt-sections">
          {sections.map((section) => {
            const isExpanded = Boolean(expandedSections[section.id]);
            const visiblePlugins = isExpanded ? section.plugins : section.plugins.slice(0, SECTION_PREVIEW_COUNT);
            return (
              <section key={section.id} className="mkt-section">
                <div className="mkt-section-head">
                  <h4 className="mkt-section-title">{section.label}</h4>
                  <span className="mkt-section-count">{section.plugins.length}</span>
                  <span className="mkt-section-rule" />
                </div>
                <div className="mkt-rows-grid">{visiblePlugins.map((plugin) => renderRow(plugin))}</div>
                {section.plugins.length > SECTION_PREVIEW_COUNT && (
                  <button
                    type="button"
                    className="mkt-more-btn"
                    onClick={() =>
                      setExpandedSections((prev) => ({ ...prev, [section.id]: !prev[section.id] }))
                    }
                  >
                    <span>{isExpanded ? "Show less" : `Show all ${section.plugins.length}`}</span>
                    <ChevronDown size={13} className={isExpanded ? "mkt-more-chev open" : "mkt-more-chev"} />
                  </button>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* Install guidance for missing desktop apps */}
      {installApp && (
        <Modal
          title={`Install ${installApp.name}`}
          subtitle="Install the desktop app, then Nexus detects it and connects it automatically."
          onClose={() => setInstallApp(null)}
        >
          <div className="mkt-install-body">
            <div className="mkt-install-hero">
              <div className={`mkt-row-icon app-${installApp.id}`}>{desktopAppIcon(installApp.id, 22)}</div>
              <div>
                <h4>{installApp.name} isn&apos;t installed yet</h4>
                <p>
                  Nexus couldn&apos;t find {installApp.name} on this computer. Install it from the official source,
                  then click <strong>Check again</strong> — if it&apos;s detected, Nexus connects it right away.
                </p>
              </div>
            </div>

            <div className="mkt-install-steps">
              <div className="mkt-install-step">
                <span className="mkt-step-num">1</span>
                <div className="mkt-step-content">
                  <strong>Install {installApp.name}</strong>
                  <p>Open the official download page and run the installer.</p>
                  <div className="mkt-install-actions-row">
                    <button
                      type="button"
                      className="mkt-manage-btn"
                      onClick={() => void handleOpenInstallPage(installApp)}
                    >
                      <ExternalLink size={13} />
                      <span>Open download page</span>
                    </button>
                    {installPageOpened && (
                      <span className="mkt-install-opened">
                        <Check size={12} /> Page opened in your browser
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {installApp.installCommand && (
                <div className="mkt-install-step">
                  <span className="mkt-step-num">2</span>
                  <div className="mkt-step-content">
                    <strong>Or install from a terminal</strong>
                    <div className="mkt-install-cmd">
                      <code>{installApp.installCommand}</code>
                      <button
                        type="button"
                        className="mkt-copy-btn"
                        onClick={() => void copyInstallCommand(installApp.installCommand!)}
                        title="Copy install command"
                      >
                        {copiedCommand ? <Check size={12} /> : <Copy size={12} />}
                        <span>{copiedCommand ? "Copied" : "Copy"}</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}

              <div className="mkt-install-step">
                <span className="mkt-step-num">{installApp.installCommand ? 3 : 2}</span>
                <div className="mkt-step-content">
                  <strong>Come back and connect</strong>
                  <p>After the install finishes, click Check again. Nexus connects {installApp.name} automatically.</p>
                </div>
              </div>
            </div>

            {installMessage && (
              <div className={`mkt-install-msg ${installMessage.ok ? "ok" : "warn"}`}>
                {installMessage.ok ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
                <span>{installMessage.text}</span>
              </div>
            )}

            <div className="mkt-install-footer">
              <button type="button" className="mkt-btn" onClick={() => setInstallApp(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="mkt-manage-btn"
                onClick={() => void handleCheckAgain(installApp)}
                disabled={installChecking}
              >
                {installChecking ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
                <span>{installChecking ? "Checking…" : "Check again"}</span>
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Plugin Details Modal */}
      {selectedPlugin && (
        <Modal
          title={selectedPlugin.name}
          subtitle={`Extension details, capabilities, and workspace status`}
          onClose={() => setSelectedPlugin(null)}
          wide
        >
          <div className="market-modal-body">
            <div className="modal-hero-split">
              <div className="modal-plugin-identity">
                <div className="modal-avatar-large">
                  {isDevPlugin(selectedPlugin) ? (
                    <FolderCode size={26} />
                  ) : selectedPlugin.capabilities?.includes("hooks") ? (
                    <Zap size={26} />
                  ) : selectedPlugin.capabilities?.includes("agents") ? (
                    <Bot size={26} />
                  ) : (
                    <Sparkles size={26} />
                  )}
                </div>
                <div>
                  <div className="modal-name-row">
                    <h3>{selectedPlugin.name}</h3>
                    {selectedPlugin.version && <span className="market-version-pill large">v{selectedPlugin.version}</span>}
                    {selectedPlugin.installed && (
                      <span className="market-badge installed">
                        <Check size={11} /> Installed globally
                      </span>
                    )}
                  </div>
                  <span className="modal-author-lbl">
                    Created by <strong>{selectedPlugin.author || "Nexus Contributor"}</strong>
                  </span>
                </div>
              </div>

              <div className="modal-top-actions">
                {selectedPlugin.installed ? (
                  <button
                    type="button"
                    className="market-btn danger"
                    onClick={() => setConfirmTarget({ type: "uninstall", plugin: selectedPlugin })}
                    disabled={busy === selectedPlugin.id}
                  >
                    {busy === selectedPlugin.id ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                    <span>Uninstall Extension</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="market-btn primary"
                    onClick={() => void handleInstall(selectedPlugin)}
                    disabled={busy === selectedPlugin.id}
                  >
                    {busy === selectedPlugin.id ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
                    <span>Install Globally</span>
                  </button>
                )}
              </div>
            </div>

            <div className="modal-section">
              <h5 className="modal-section-title">Overview</h5>
              <p className="modal-desc-full">
                {selectedPlugin.description || "No detailed description provided for this extension."}
              </p>
            </div>

            <div className="modal-section">
              <h5 className="modal-section-title">Bundled Capabilities</h5>
              <div className="modal-caps-grid">
                {(selectedPlugin.capabilities || []).map((cap) => (
                  <div key={cap} className="modal-cap-card">
                    <div className="cap-icon-wrap">
                      {capabilityIcon(cap, 16)}
                    </div>
                    <div>
                      <strong className="cap-card-title">{cap.toUpperCase()}</strong>
                      <p className="cap-card-sub">
                        {describeCapability(cap)}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="modal-section">
              <h5 className="modal-section-title">Technical Details</h5>
              <div className="modal-specs-table">
                <div className="spec-row">
                  <span className="spec-key">Extension ID</span>
                  <span className="spec-val"><code>{selectedPlugin.id}</code></span>
                </div>
                <div className="spec-row">
                  <span className="spec-key">Supported Modes</span>
                  <span className="spec-val">
                    {(selectedPlugin.modes && selectedPlugin.modes.length > 0)
                      ? selectedPlugin.modes.join(", ")
                      : "All Modes (Code, Home, Notebook)"}
                  </span>
                </div>
                <div className="spec-row">
                  <span className="spec-key">Distribution Source</span>
                  <span className="spec-val font-mono">{selectedPlugin.source}</span>
                </div>
                {selectedPlugin.installedVersion && (
                  <div className="spec-row">
                    <span className="spec-key">Installed Version</span>
                    <span className="spec-val font-mono">v{selectedPlugin.installedVersion}</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </Modal>
      )}

      {/* Developer & Registry Settings Modal */}
      {showConfigModal && (
        <Modal
          title="Marketplace Feeds & Developer Settings"
          subtitle="Configure external registry feeds and auto-discovery directories for custom extensions."
          onClose={() => setShowConfigModal(false)}
        >
          <div className="market-config-modal-body">
            {/* Custom Registry Section */}
            <div className="config-section-card">
              <div className="config-card-header">
                <Globe size={16} className="text-nexus-green" />
                <div>
                  <h4>Registry Feed URL</h4>
                  <p>Point to a public JSON registry index or GitHub raw document.</p>
                </div>
              </div>

              <div className="config-field-group">
                <input
                  type="text"
                  className="market-config-input"
                  value={registryUrl}
                  onChange={(e) => setRegistryUrl(e.target.value)}
                  placeholder={DEFAULT_PLUGIN_REGISTRY_URL}
                  spellCheck={false}
                />
                <div className="config-btn-row">
                  <button
                    type="button"
                    className="market-btn primary"
                    onClick={() => void handleSaveRegistry()}
                    disabled={savingRegistry}
                  >
                    {savingRegistry ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
                    <span>Save & Sync</span>
                  </button>

                  {isCustomRegistry && (
                    <button
                      type="button"
                      className="market-btn secondary"
                      onClick={() => void handleResetRegistry()}
                      disabled={savingRegistry}
                      title="Reset to official Nexus registry feed"
                    >
                      <RefreshCw size={13} />
                      <span>Reset to Official</span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Dev Root Directory */}
            <div className="config-section-card">
              <div className="config-card-header">
                <FolderCode size={16} style={{ color: "var(--orange, #e5aa64)" }} />
                <div>
                  <h4>Local Dev Auto-Discovery Folder</h4>
                  <p>Every subfolder containing a <code>manifest.json</code> is automatically listed in your catalog.</p>
                </div>
              </div>

              <div className="config-field-group">
                <div className="devroot-display-box" title={devRoot || "No directory linked"}>
                  {devRoot || "No folder currently linked"}
                </div>
                <div className="config-btn-row">
                  <button
                    type="button"
                    className="market-btn secondary"
                    onClick={() => void handlePickDevRoot()}
                    disabled={busy === "devroot"}
                  >
                    {busy === "devroot" ? <Loader2 size={13} className="spin" /> : <FolderPlus size={13} />}
                    <span>{devRoot ? "Change Dev Folder" : "Link Dev Folder"}</span>
                  </button>

                  {devRoot && (
                    <button
                      type="button"
                      className="market-btn danger-subtle"
                      onClick={() => void handleClearDevRoot()}
                      disabled={busy === "devroot"}
                    >
                      <X size={13} />
                      <span>Unlink</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </Modal>
      )}

      {/* Configure MCP Server Modal */}
      {mcpConfigModal && (() => {
        const activePreset =
          mcpConfigModal.spec.presets.find((entry) => entry.id === mcpConfigModal.presetId) ||
          mcpConfigModal.spec.presets[0];
        return (
          <Modal
            title={`Configure ${mcpConfigModal.app.name} MCP`}
            subtitle={`Server id: ${mcpConfigModal.spec.serverId} · tools exposed as mcp__${mcpConfigModal.spec.serverName}__*`}
            onClose={() => setMcpConfigModal(null)}
            wide
          >
            <div className="mkt-mcp-modal-body">
              <div className="mkt-mcp-presets" role="radiogroup" aria-label={`${mcpConfigModal.app.name} MCP presets`}>
                {mcpConfigModal.spec.presets.map((preset) => {
                  const selected = preset.id === activePreset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`mkt-mcp-preset-btn${selected ? " active" : ""}`}
                      onClick={() => selectMcpPreset(preset.id)}
                    >
                      <div className="mkt-mcp-preset-head">
                        <strong>{preset.label}</strong>
                        <span className="mkt-mcp-preset-transport">{preset.transport.toUpperCase()}</span>
                      </div>
                      <small>{preset.description}</small>
                    </button>
                  );
                })}
              </div>

              <div className="mkt-mcp-hint-box">
                <Info size={14} style={{ flex: "none", marginTop: 1 }} />
                <div className="mkt-mcp-hint-text">
                  <span>{activePreset.setupHint}</span>
                  {activePreset.docsUrl && (
                    <button
                      type="button"
                      className="mkt-mcp-docs-link"
                      onClick={() => void api.openExternal(activePreset.docsUrl!)}
                    >
                      <ExternalLink size={11} />
                      <span>Setup guide</span>
                    </button>
                  )}
                </div>
              </div>

              {activePreset.fields.length > 0 && (
                <div className="mkt-mcp-fields">
                  {activePreset.fields.map((field) => {
                    const isSaved = Boolean(mcpConfigModal.storedFields[field.key]);
                    const isSecret = field.secret !== false;
                    return (
                      <label key={field.key} className="mkt-mcp-field">
                        <span className="mkt-mcp-field-label">
                          <strong>{field.label}</strong>
                          <span className="mkt-mcp-field-key">{field.key}</span>
                          {isSaved && <span className="mkt-mcp-saved-badge">Saved</span>}
                        </span>
                        <input
                          type={isSecret ? "password" : "text"}
                          value={mcpConfigModal.fieldValues[field.key] || ""}
                          placeholder={
                            isSaved
                              ? "Saved (leave blank to keep)"
                              : field.placeholder || ""
                          }
                          onChange={(event) => {
                            const value = event.target.value;
                            setMcpConfigModal((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    fieldValues: { ...prev.fieldValues, [field.key]: value },
                                    testResult: null,
                                  }
                                : prev
                            );
                          }}
                        />
                        {field.help && <small>{field.help}</small>}
                      </label>
                    );
                  })}
                </div>
              )}

              <div className="mkt-mcp-advanced">
                <button
                  type="button"
                  className="mkt-mcp-advanced-toggle"
                  onClick={() =>
                    setMcpConfigModal((prev) => (prev ? { ...prev, showAdvanced: !prev.showAdvanced } : prev))
                  }
                >
                  <ChevronDown size={13} className={mcpConfigModal.showAdvanced ? "mkt-more-chev open" : "mkt-more-chev"} />
                  <span>Advanced connection overrides</span>
                </button>
                {mcpConfigModal.showAdvanced && (
                  <div className="mkt-mcp-fields">
                    {activePreset.transport === "stdio" ? (
                      <>
                        <label className="mkt-mcp-field">
                          <span className="mkt-mcp-field-label"><strong>Command</strong></span>
                          <input
                            type="text"
                            value={mcpConfigModal.customCommand}
                            onChange={(event) =>
                              setMcpConfigModal((prev) => (prev ? { ...prev, customCommand: event.target.value, testResult: null } : prev))
                            }
                            placeholder={activePreset.command || "npx"}
                          />
                        </label>
                        <label className="mkt-mcp-field">
                          <span className="mkt-mcp-field-label"><strong>Arguments</strong> <small>one per line</small></span>
                          <textarea
                            rows={3}
                            value={mcpConfigModal.customArgsText}
                            onChange={(event) =>
                              setMcpConfigModal((prev) => (prev ? { ...prev, customArgsText: event.target.value, testResult: null } : prev))
                            }
                            placeholder={(activePreset.args || []).join("\n")}
                          />
                        </label>
                      </>
                    ) : (
                      <label className="mkt-mcp-field">
                        <span className="mkt-mcp-field-label"><strong>Endpoint URL</strong></span>
                        <input
                          type="text"
                          value={mcpConfigModal.customUrl}
                          onChange={(event) =>
                            setMcpConfigModal((prev) => (prev ? { ...prev, customUrl: event.target.value, testResult: null } : prev))
                          }
                          placeholder={activePreset.url || "http://127.0.0.1:3845/mcp"}
                        />
                      </label>
                    )}
                  </div>
                )}
              </div>

              <div className="mkt-mcp-test-row">
                {(() => {
                  const isOAuthPreset =
                    activePreset.transport === "http" &&
                    !activePreset.requiresAuth &&
                    Boolean(activePreset.url?.startsWith("https://"));
                  return (
                    <button
                      type="button"
                      className="mkt-btn"
                      disabled={mcpConfigModal.testing || mcpConfigModal.saving}
                      onClick={() => void handleTestMcpConfig()}
                    >
                      {mcpConfigModal.testing ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                      <span>
                        {mcpConfigModal.testing
                          ? isOAuthPreset
                            ? "Waiting for browser sign-in…"
                            : "Testing…"
                          : isOAuthPreset
                            ? "Sign in & Test"
                            : "Test connection"}
                      </span>
                    </button>
                  );
                })()}
                {mcpConfigModal.testResult?.ok && (
                  <small className="fetch-ok">
                    Connected · {mcpConfigModal.testResult.tools.length} tool{mcpConfigModal.testResult.tools.length === 1 ? "" : "s"}
                    {mcpConfigModal.testResult.tools.length > 0
                      ? `: ${mcpConfigModal.testResult.tools.slice(0, 8).join(", ")}${mcpConfigModal.testResult.tools.length > 8 ? ` (+${mcpConfigModal.testResult.tools.length - 8} more)` : ""}`
                      : ""}
                  </small>
                )}
                {mcpConfigModal.testResult && !mcpConfigModal.testResult.ok && (
                  <small className="fetch-error">{mcpConfigModal.testResult.error || "Connection failed."}</small>
                )}
              </div>

              {mcpConfigModal.error && (
                <div className="mkt-install-msg warn">
                  <AlertCircle size={13} />
                  <span>{mcpConfigModal.error}</span>
                </div>
              )}

              <div className="mkt-install-footer">
                <button
                  type="button"
                  className="mkt-btn"
                  onClick={() => setMcpConfigModal(null)}
                  disabled={mcpConfigModal.saving}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="mkt-action-btn accent"
                  onClick={() => void handleSaveMcpConfig()}
                  disabled={mcpConfigModal.saving}
                >
                  {mcpConfigModal.saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
                  <span>{mcpConfigModal.saving ? "Saving…" : "Save & Enable"}</span>
                </button>
              </div>
            </div>
          </Modal>
        );
      })()}

      {/* Confirmation Modal */}
      {confirmTarget && (
        <ConfirmModal
          title={
            confirmTarget.type === "uninstall"
              ? `Uninstall "${confirmTarget.plugin.name}"?`
              : `Remove "${confirmTarget.plugin.name}"?`
          }
          message={
            confirmTarget.type === "uninstall"
              ? `This will remove the installed plugin bundle and dispose its tools, MCP servers, skills, sub-agents, commands, rules, and hooks.`
              : confirmTarget.plugin.installed
              ? `This will remove the plugin from your developer catalog AND uninstall its bundle. The source folder on your computer will remain intact.`
              : `This will remove the plugin from your developer catalog. The source folder on your computer will remain intact.`
          }
          confirmLabel={confirmTarget.type === "uninstall" ? "Uninstall" : "Remove"}
          danger
          onConfirm={() => {
            const target = confirmTarget;
            setConfirmTarget(null);
            if (target.type === "uninstall") {
              void handleUninstall(target.plugin);
            } else {
              void handleRemovePublished(target.plugin);
            }
          }}
          onCancel={() => setConfirmTarget(null)}
        />
      )}
    </div>
  );
}
