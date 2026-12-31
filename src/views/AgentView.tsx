import React, { useEffect, useMemo, useRef, useState, useCallback, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Sparkles, GitBranch, Check, FileCode2,
  Paperclip, FileText, Plus, Square, ArrowUp, FolderOpen, ChevronRight, X,
  Bug, Code2, CheckCircle2, Compass, MessageSquare, Zap, Flame, Terminal, Cpu, Brain,
  Search, Settings
} from "lucide-react";
import { WorktreeBar } from "../components/worktree/WorktreeBar.js";
import { SlashCommandPopup, filterSlashCommands, DEFAULT_SLASH_COMMANDS, type SlashCommand } from "../components/chat/SlashCommandPopup.js";
import { ChatItemView, ActivityGroupView, StreamingAssistantMessage } from "../components/chat/ChatMessageItem.js";
import { TaskTimerBadge } from "../components/chat/TaskTimerBadge.js";
import { fileIcon, toTimestampMs } from "../utils/format.js";
import { ATTACHMENT_ACCEPT, formatAttachmentSize, isImageAttachment, openChatAttachment } from "../utils/attachments.js";
import { insertAtCursor } from "../utils/textarea.js";
import { useAutosizeTextarea } from "../state/useComposer.js";
import { ChatShell } from "../components/chat/ChatShell.js";
import { formatCost } from "../types.js";
import type { ChatItem, FileEntry, ProviderConfig, ProviderDefinition, AgentUsage, AgentContextUsageSnapshot, ArtifactItem, ChatAttachment, SkillInfo, SupervisorConfig } from "../types.js";
import { SlidingPlanDrawer, extractLatestPlan } from "../components/chat/SlidingPlanDrawer.js";
import { resolveModelEfforts, formatEffortLabel, resolveModelMaxOutput, resolveMeterContextWindow, formatContextWindow, formatTokenCount, computeCompactionThreshold } from "../utils/modelEfforts.js";

const AGENT_STARTERS = [
  { tone: "blue", icon: <Sparkles size={15} />, label: "Review changes & test", desc: "Inspect git diff, run test suites, and fix any failures", prompt: "Review all recent Git changes, run the test suites, and fix any failing tests or type errors." },
  { tone: "rose", icon: <Bug size={15} />, label: "Fix bug or regression", desc: "Locate error stacktraces and repair broken logic", prompt: "Debug and fix the issue where " },
  { tone: "emerald", icon: <Code2 size={15} />, label: "Add feature or endpoint", desc: "Design and implement new functionality with full type safety", prompt: "Add a feature to " },
  { tone: "violet", icon: <Compass size={15} />, label: "Explore architecture", desc: "Map out project modules, symbol references, and flow", prompt: "Analyze the workspace architecture, list the main entry points, and summarize the key design patterns used." },
] as const;

const CODE_ACTION_PILLS = [
  { id: "diff", label: "Review Diff", icon: <GitBranch size={13} />, prefix: "Review current git diff and changes: ", placeholder: "Ask to review git diff, inspect modified files, or explain changes...", compactPlaceholder: "Ask to review the git diff…" },
  { id: "test", label: "Run Tests", icon: <CheckCircle2 size={13} />, prefix: "Run workspace tests and fix any failures: ", placeholder: "Ask to run unit or integration tests, fix broken suites, or check coverage...", compactPlaceholder: "Ask to run tests…" },
  { id: "inspect", label: "Inspect Code", icon: <Search size={13} />, prefix: "Inspect and trace codebase architecture for: ", placeholder: "Ask to trace functions, inspect dependencies, or map symbols in the workspace...", compactPlaceholder: "Ask to inspect the codebase…" },
  { id: "terminal", label: "Terminal Run", icon: <Terminal size={13} />, prefix: "Run build or terminal command: ", placeholder: "Describe a terminal command, dev server check, or build task to execute...", compactPlaceholder: "Describe a command to run…" },
];

export function ModelContextLine({
  providerId,
  model,
  provider,
  definition,
  sessionUsage,
  contextUsage,
  activeSessionId,
  canCompact = true,
  onCompacted,
}: {
  providerId: string;
  model: string;
  provider?: ProviderConfig;
  definition?: ProviderDefinition;
  sessionUsage?: AgentUsage | null;
  contextUsage?: AgentContextUsageSnapshot | null;
  activeSessionId?: string;
  canCompact?: boolean;
  onCompacted?: () => void | Promise<void>;
}) {
  const [detectedContext, setDetectedContext] = useState<{ contextWindow?: number; maxOutput?: number } | null>(null);
  const [isHovered, setIsHovered] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const [compactNotice, setCompactNotice] = useState<string | null>(null);
  const [tooltipPos, setTooltipPos] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    arrowLeft: number;
    placement: "above" | "below";
  } | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lineRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);

  const cancelPendingHide = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  const updateTooltipPos = useCallback(() => {
    if (!lineRef.current) return;
    const rect = lineRef.current.getBoundingClientRect();
    const tooltipWidth = 340;
    const pillCenter = rect.left + rect.width / 2;
    let left = pillCenter - tooltipWidth / 2;
    left = Math.max(16, Math.min(window.innerWidth - tooltipWidth - 16, left));
    const arrowLeft = Math.max(20, Math.min(tooltipWidth - 20, pillCenter - left));

    const spaceAbove = rect.top;
    if (spaceAbove >= 280) {
      setTooltipPos({
        left,
        bottom: Math.max(8, window.innerHeight - rect.top + 8),
        arrowLeft,
        placement: "above",
      });
    } else {
      setTooltipPos({
        left,
        top: Math.max(8, rect.bottom + 8),
        arrowLeft,
        placement: "below",
      });
    }
  }, []);

  const withinHoverRegion = (x: number, y: number) => {
    const pad = 12;
    const rects = [lineRef.current?.getBoundingClientRect(), tooltipRef.current?.getBoundingClientRect()];
    return rects.some((rect) => rect && x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad);
  };

  const hideIfPointerLeft = () => {
    hoverTimerRef.current = null;
    const point = lastPointerRef.current;
    if (point && withinHoverRegion(point.x, point.y)) {
      hoverTimerRef.current = setTimeout(hideIfPointerLeft, 350);
      return;
    }
    setIsHovered(false);
  };

  const scheduleHide = () => {
    cancelPendingHide();
    hoverTimerRef.current = setTimeout(hideIfPointerLeft, 200);
  };

  const handleMouseEnter = (event?: React.MouseEvent) => {
    if (event) lastPointerRef.current = { x: event.clientX, y: event.clientY };
    cancelPendingHide();
    updateTooltipPos();
    setIsHovered(true);
  };

  const handleMouseLeave = () => {
    scheduleHide();
  };

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isHovered) return;
    const onPointerMove = (event: PointerEvent) => {
      lastPointerRef.current = { x: event.clientX, y: event.clientY };
      if (withinHoverRegion(event.clientX, event.clientY)) {
        cancelPendingHide();
      } else if (!hoverTimerRef.current) {
        hoverTimerRef.current = setTimeout(hideIfPointerLeft, 200);
      }
    };
    const onScrollOrResize = () => {
      updateTooltipPos();
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [isHovered, updateTooltipPos]);

  const modelBasename = model.includes("/") ? model.split("/").pop()! : model;
  useEffect(() => {
    setDetectedContext(null);
    if (!providerId || !model) return;

    const savedCtx = provider?.modelContextWindows?.[model] ?? provider?.modelContextWindows?.[modelBasename];
    if (savedCtx === undefined) {
      const api = typeof window !== "undefined" ? (window.nexus) : undefined;
      if (api?.detectProviderModelContext) {
        void api.detectProviderModelContext(providerId, model).then((res) => {
          if (res && res.contextWindow) {
            setDetectedContext({ contextWindow: res.contextWindow, maxOutput: res.maxOutput });
          }
        }).catch(() => {});
      }
    }
  }, [providerId, model, provider?.id]);

  const contextWindow = resolveMeterContextWindow({
    providerId,
    model,
    providerConfig: provider,
    providerDef: definition,
    detectedContextWindow: detectedContext?.contextWindow,
    contextUsage,
  });

  const maxOutput =
    provider?.modelMaxOutputs?.[model] ??
    provider?.modelMaxOutputs?.[modelBasename] ??
    detectedContext?.maxOutput ??
    resolveModelMaxOutput(providerId, model, provider, definition);

  // Always derived from the displayed window: a stale/failover snapshot's
  // threshold belongs to its own model window, not the selected model's.
  const compactionThreshold = computeCompactionThreshold(contextWindow, maxOutput);
  const thresholdPct = Math.min(95, Math.max(5, (compactionThreshold / contextWindow) * 100));

  const ctxLabel = formatContextWindow(contextWindow);
  const usedTokens = contextUsage?.usedTokens || contextUsage?.inputTokens || contextUsage?.totalTokens || sessionUsage?.inputTokens || sessionUsage?.totalTokens || 0;
  const pct = Math.min(100, Math.max(0, (usedTokens / contextWindow) * 100));
  const remainingTokens = Math.max(0, contextWindow - usedTokens);
  const tokensToThreshold = Math.max(0, compactionThreshold - usedTokens);

  // Per-category prompt composition
  const breakdownRows = contextUsage?.breakdown?.length ? contextUsage.breakdown : null;
  const breakdownTotal = breakdownRows ? breakdownRows.reduce((sum, entry) => sum + entry.tokens, 0) : 0;

  // Prompt-cache hit rate for the run / session
  const cacheInput = contextUsage?.cacheInputTokens ?? sessionUsage?.inputTokens ?? 0;
  const cacheRead = contextUsage?.cacheReadTokens ?? sessionUsage?.cacheReadTokens ?? 0;
  const cacheRate = cacheInput > 0 ? (cacheRead / cacheInput) * 100 : 0;

  const isNearThreshold = usedTokens >= compactionThreshold * 0.85;
  const isAtThreshold = usedTokens >= compactionThreshold;

  let statusTone: "normal" | "warning" | "critical" = "normal";
  if (isAtThreshold || pct >= 90) statusTone = "critical";
  else if (isNearThreshold || pct >= 70) statusTone = "warning";

  let badgeLabel = "CTX";
  let badgeClass = "context-badge";
  if (isAtThreshold) {
    badgeLabel = "AUTO-COMPACT";
    badgeClass = "context-badge critical";
  } else if (isNearThreshold) {
    badgeLabel = "NEAR COMPACT";
    badgeClass = "context-badge warning";
  }

  const handleCompactNow = async () => {
    const api = typeof window !== "undefined" ? (window.nexus) : undefined;
    if (!api?.compactSession) return;
    setIsCompacting(true);
    setCompactNotice(null);
    try {
      const res = await api.compactSession({ sessionId: activeSessionId });
      await onCompacted?.();
      if (res?.freedTokens) {
        setCompactNotice(`Freed ${formatTokenCount(res.freedTokens)} tokens`);
      } else if (res?.notice) {
        setCompactNotice(res.notice);
      } else {
        setCompactNotice("Context compacted successfully.");
      }
    } catch (err) {
      setCompactNotice(err instanceof Error ? err.message : "Compaction failed");
    } finally {
      setIsCompacting(false);
    }
  };

  return (
    <div
      ref={lineRef}
      className={`model-context-line status-${statusTone}`}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      role="group"
      aria-label={`Context window ${ctxLabel} — retained context ${usedTokens.toLocaleString()} of ${formatTokenCount(contextWindow)} tokens. Auto-compacts at ${thresholdPct.toFixed(0)}%`}
    >
      <span className={badgeClass}>{badgeLabel}</span>
      <span className="context-value">{ctxLabel}</span>
      <div
        className="context-meter-track"
        title={`Retained context: ${usedTokens.toLocaleString()} / ${formatTokenCount(contextWindow)} tokens (${pct.toFixed(1)}%) • Auto-compacts at ${thresholdPct.toFixed(0)}% (${formatTokenCount(compactionThreshold)} tokens)`}
      >
        <div
          className="context-meter-threshold"
          style={{ left: `${thresholdPct}%` }}
          title={`Auto-compaction threshold: ${formatTokenCount(compactionThreshold)} tokens (${thresholdPct.toFixed(0)}%)`}
        />
        <div
          className={`context-meter-fill status-${statusTone}`}
          style={{ width: `${usedTokens > 0 ? Math.max(pct, 4) : 0}%` }}
        />
      </div>

      {isHovered && tooltipPos && typeof document !== "undefined" && createPortal(
        <div
          ref={tooltipRef}
          className={`context-info-tooltip placement-${tooltipPos.placement}`}
          style={{
            position: "fixed",
            left: `${tooltipPos.left}px`,
            top: tooltipPos.top !== undefined ? `${tooltipPos.top}px` : undefined,
            bottom: tooltipPos.bottom !== undefined ? `${tooltipPos.bottom}px` : undefined,
            zIndex: 99999,
            transform: "none",
            ["--arrow-left" as any]: `${tooltipPos.arrowLeft}px`,
          }}
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
        >
          <div className="ctx-tip-header">
            <div className="ctx-tip-title-wrap">
              <span className="ctx-tip-title">Context Window</span>
              <span className="ctx-tip-model-pill" title={model}>
                {model}
              </span>
            </div>
            <span
              className="ctx-total"
              title={`${usedTokens.toLocaleString()} / ${contextWindow.toLocaleString()} tokens (${pct.toFixed(1)}%)`}
            >
              {formatTokenCount(usedTokens)}
              <span className="ctx-total-dim"> / {ctxLabel} ({pct.toFixed(1)}%)</span>
            </span>
          </div>

          <div className="ctx-bar-wrap">
            <div className="ctx-bar-track">
              <div
                className="ctx-bar-threshold-mark"
                style={{ left: `${thresholdPct}%` }}
                title={`Auto-compacts at ${thresholdPct.toFixed(0)}% (${formatTokenCount(compactionThreshold)} tokens)`}
              />
              <div
                className={`ctx-bar-fill status-${statusTone}`}
                style={{ width: `${usedTokens > 0 ? Math.max(pct, 3) : 0}%` }}
              />
            </div>
          </div>

          {breakdownRows && (
            <div className="ctx-breakdown-section">
              <div className="ctx-breakdown-grid">
                {breakdownRows.map((entry, index) => (
                  <div
                    key={entry.label}
                    className="ctx-breakdown-item"
                    title={`${entry.label}: ~${entry.tokens.toLocaleString()} tokens`}
                  >
                    <span className="ctx-breakdown-dot" style={{ opacity: Math.max(0.4, 1 - index * 0.12) }} />
                    <span className="ctx-breakdown-label">{entry.label}</span>
                    <span className="ctx-breakdown-pct">
                      {breakdownTotal > 0 ? ((entry.tokens / breakdownTotal) * 100).toFixed(1) : "0.0"}%
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="ctx-stats-grid">
            <div
              className={`ctx-stat-card${cacheRead > 0 ? " highlight-success" : ""}`}
              title={
                cacheInput > 0
                  ? `${formatTokenCount(cacheRead)} (${cacheRead.toLocaleString()}) of ${formatTokenCount(cacheInput)} (${cacheInput.toLocaleString()}) input tokens served from prompt cache`
                  : "Prompt cache accounting for this session"
              }
            >
              <span className="ctx-stat-label">Cache Hit</span>
              <span className="ctx-stat-val">
                {cacheRead > 0
                  ? `${cacheRate.toFixed(cacheRate < 10 ? 1 : 0)}% (${formatTokenCount(cacheRead)})`
                  : cacheInput > 0
                  ? "0% (0 cached)"
                  : "0% (fresh)"}
              </span>
            </div>

            <div className="ctx-stat-card" title={`${contextWindow.toLocaleString()} tokens total context limit`}>
              <span className="ctx-stat-label">Context Limit</span>
              <span className="ctx-stat-val">
                {formatTokenCount(contextWindow)} <span className="ctx-stat-sub">({contextWindow.toLocaleString()})</span>
              </span>
            </div>

            <div className="ctx-stat-card" title={`${usedTokens.toLocaleString()} of ${contextWindow.toLocaleString()} tokens used (${pct.toFixed(1)}%)`}>
              <span className="ctx-stat-label">Retained Context</span>
              <span className="ctx-stat-val">
                {formatTokenCount(usedTokens)} <span className="ctx-stat-sub">({pct.toFixed(1)}%)</span>
              </span>
            </div>

            <div
              className="ctx-stat-card highlight-warning"
              title={`Auto-compaction threshold: ${compactionThreshold.toLocaleString()} tokens (${thresholdPct.toFixed(1)}%)`}
            >
              <span className="ctx-stat-label">Auto-Compact At</span>
              <span className="ctx-stat-val">
                {formatTokenCount(compactionThreshold)} <span className="ctx-stat-sub">({thresholdPct.toFixed(0)}%)</span>
              </span>
            </div>

            <div className="ctx-stat-card" title={`${tokensToThreshold.toLocaleString()} tokens remaining before auto-compaction triggers`}>
              <span className="ctx-stat-label">Headroom</span>
              <span className="ctx-stat-val">{formatTokenCount(tokensToThreshold)} tokens</span>
            </div>

            <div className="ctx-stat-card" title={maxOutput ? `${maxOutput.toLocaleString()} tokens max completion limit` : "Default max output"}>
              <span className="ctx-stat-label">Max Output</span>
              <span className="ctx-stat-val">{maxOutput ? `${formatTokenCount(maxOutput)}` : "Default"}</span>
            </div>

            <div className="ctx-stat-card" title={`Input: ${(sessionUsage?.inputTokens ?? 0).toLocaleString()} • Output: ${(sessionUsage?.outputTokens ?? 0).toLocaleString()} tokens`}>
              <span className="ctx-stat-label">Session In / Out</span>
              <span className="ctx-stat-val">
                {formatTokenCount(sessionUsage?.inputTokens ?? 0)} / {formatTokenCount(sessionUsage?.outputTokens ?? 0)}
              </span>
            </div>

            <div className="ctx-stat-card" title="Estimated cost for current session">
              <span className="ctx-stat-label">Est. Cost</span>
              <span className="ctx-stat-val">
                {sessionUsage?.estimatedCost != null && sessionUsage.estimatedCost > 0
                  ? formatCost(sessionUsage.estimatedCost)
                  : "$0.00"}
              </span>
            </div>

            {Boolean(sessionUsage?.supervisorTokens && sessionUsage.supervisorTokens > 0) && (
              <div
                className="ctx-stat-card"
                title={`Supervisor orchestrator model: ${sessionUsage?.supervisorModel || "configured"}`}
              >
                <span className="ctx-stat-label">Supervisor ({sessionUsage?.supervisorModel || "Orch"})</span>
                <span className="ctx-stat-val">
                  {formatTokenCount(sessionUsage?.supervisorTokens || 0)} · {sessionUsage?.supervisorCost != null ? formatCost(sessionUsage.supervisorCost) : "—"}
                </span>
              </div>
            )}
          </div>

          {canCompact !== false && (
            <div className="ctx-actions">
              <button
                type="button"
                className="ctx-compact-btn"
                disabled={isCompacting || usedTokens < 1000}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleCompactNow();
                }}
                title={usedTokens < 1000 ? "Session is fresh, compaction not needed yet" : "Compact context now (like Claude Code /compact)"}
              >
                <Sparkles size={11} />
                {isCompacting ? "Compacting History…" : "Compact Context Now"}
              </button>
              {compactNotice && (
                <div className="ctx-compact-notice">
                  <span>{compactNotice}</span>
                </div>
              )}
            </div>
          )}

          <div className="ctx-tip-footer">
            <span>Auto-compacts near context window limit like Claude Code & Codex</span>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

function shortenModelLabel(model: string): string {
  const clean = (model || "").trim();
  if (!clean) return "Select model";
  const tail = clean.includes("/") ? clean.split("/").pop()! : clean;
  return tail.length > 20 ? `${tail.slice(0, 18)}…` : tail;
}

export function ModelSelect({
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
  canCompact = true,
  onCompacted,
  supervisorConfig,
  onUpdateSupervisorConfig,
  onOpenSupervisorSettings,
}: {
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
  canCompact?: boolean;
  onCompacted?: () => void | Promise<void>;
  supervisorConfig?: SupervisorConfig;
  onUpdateSupervisorConfig?: (patch: Partial<SupervisorConfig>) => void;
  onOpenSupervisorSettings?: () => void;
}) {
  const provider = providers.find((item) => item.id === selectedProviderId);
  const def = definitions.find((d) => d.id === (provider?.provider || selectedProviderId));
  const modelExists = provider?.models.includes(selectedModel);

  const [discoveredEfforts, setDiscoveredEfforts] = useState<string[] | null>(null);
  const [isModelOpen, setIsModelOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<"model" | "orchestrator">("model");
  const [modelSearch, setModelSearch] = useState("");
  const [modelMenuPos, setModelMenuPos] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    placement: "above" | "below";
  } | null>(null);
  const [hoveredModel, setHoveredModel] = useState<{
    target: "model" | "orchestrator";
    providerId: string;
    model: string;
    efforts: string[];
    top: number;
    left: number;
  } | null>(null);

  const modelBtnRef = useRef<HTMLButtonElement | null>(null);
  const modelMenuRef = useRef<HTMLDivElement | null>(null);
  const hoverSubmenuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const submenuCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelSubmenuClose = useCallback(() => {
    if (submenuCloseTimerRef.current) {
      clearTimeout(submenuCloseTimerRef.current);
      submenuCloseTimerRef.current = null;
    }
  }, []);

  const scheduleSubmenuClose = useCallback(() => {
    cancelSubmenuClose();
    submenuCloseTimerRef.current = setTimeout(() => {
      setHoveredModel(null);
    }, 160);
  }, [cancelSubmenuClose]);

  useEffect(() => () => cancelSubmenuClose(), [cancelSubmenuClose]);

  const updateModelMenuPos = useCallback(() => {
    if (!modelBtnRef.current) return;
    const rect = modelBtnRef.current.getBoundingClientRect();
    const menuWidth = 290;
    let left = rect.left;
    left = Math.max(12, Math.min(window.innerWidth - menuWidth - 12, left));

    const spaceAbove = rect.top;
    if (spaceAbove >= 280) {
      setModelMenuPos({
        left,
        bottom: Math.max(8, window.innerHeight - rect.top + 6),
        placement: "above",
      });
    } else {
      setModelMenuPos({
        left,
        top: Math.max(8, rect.bottom + 6),
        placement: "below",
      });
    }
  }, []);

  // Click outside & Escape for model/orchestrator menu and hover effort submenu
  useEffect(() => {
    if (!isModelOpen) {
      cancelSubmenuClose();
      setHoveredModel(null);
      return;
    }
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        (modelMenuRef.current && modelMenuRef.current.contains(target)) ||
        (hoverSubmenuRef.current && hoverSubmenuRef.current.contains(target)) ||
        (modelBtnRef.current && modelBtnRef.current.contains(target))
      ) {
        return;
      }
      setIsModelOpen(false);
    };
    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        setIsModelOpen(false);
      }
    };
    const handleResizeOrScroll = () => {
      updateModelMenuPos();
      setHoveredModel(null);
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleResizeOrScroll, true);
    window.addEventListener("resize", handleResizeOrScroll);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleResizeOrScroll, true);
      window.removeEventListener("resize", handleResizeOrScroll);
    };
  }, [isModelOpen, updateModelMenuPos, cancelSubmenuClose]);

  // Background auto-discover efforts for selected model if not cached yet
  useEffect(() => {
    setDiscoveredEfforts(null);
    if (!selectedProviderId || !selectedModel || !provider || !modelExists) return;

    if (!provider.modelEfforts || provider.modelEfforts[selectedModel] === undefined) {
      const api = typeof window !== "undefined" ? (window.nexus) : undefined;
      if (api?.detectProviderModelEfforts) {
        void api.detectProviderModelEfforts(selectedProviderId, selectedModel).then((detected) => {
          if (detected && detected.length > 0) {
            setDiscoveredEfforts(detected);
          }
        }).catch(() => {});
      }
    }
  }, [selectedProviderId, selectedModel, provider?.id, modelExists]);

  const supportedEfforts = resolveModelEfforts(selectedProviderId, selectedModel, provider, def);
  const displayEfforts = useMemo(() => {
    if (supportedEfforts.length > 0) return supportedEfforts;
    if (discoveredEfforts && discoveredEfforts.length > 0) return discoveredEfforts;
    return [];
  }, [supportedEfforts, discoveredEfforts]);

  const hasSelectedModel = Boolean(selectedModel);

  const totalModelsCount = useMemo(() => {
    return providers.reduce((sum, p) => sum + (p.enabled !== false ? p.models.length : 0), 0);
  }, [providers]);

  const supervisorProviders = useMemo(
    () =>
      (providers || [])
        .filter((p) => p.enabled !== false)
        .map((p) => {
          const allowed = new Set(p.supervisorModels || []);
          return { ...p, models: (p.models || []).filter((m) => allowed.has(m)) };
        })
        .filter((p) => p.models.length > 0),
    [providers]
  );

  const totalSupervisorModels = useMemo(
    () => supervisorProviders.reduce((sum, p) => sum + p.models.length, 0),
    [supervisorProviders]
  );

  const isSupervisorConfigured = Boolean(
    supervisorConfig?.enabled &&
      supervisorConfig.providerId &&
      supervisorConfig.model &&
      supervisorProviders.some((p) => p.id === supervisorConfig.providerId && p.models.includes(supervisorConfig.model))
  );

  const filterList = useCallback((source: ProviderConfig[]) => {
    const q = modelSearch.trim().toLowerCase();
    const enabled = source.filter((p) => p.enabled !== false);
    if (!q) return enabled;
    return enabled
      .map((p) => {
        const matchesProvider = p.label.toLowerCase().includes(q);
        const matchingModels = p.models.filter((m) => matchesProvider || m.toLowerCase().includes(q));
        return { ...p, models: matchingModels };
      })
      .filter((p) => p.models.length > 0);
  }, [modelSearch]);

  const filteredProviders = useMemo(() => filterList(providers), [filterList, providers]);
  const filteredSupervisorProviders = useMemo(() => filterList(supervisorProviders), [filterList, supervisorProviders]);

  const openEffortSubmenuForRow = useCallback((
    e: React.MouseEvent<HTMLButtonElement>,
    target: "model" | "orchestrator",
    prov: ProviderConfig,
    m: string,
    efforts: string[]
  ) => {
    cancelSubmenuClose();
    if (!efforts.length) {
      setHoveredModel(null);
      return;
    }
    const rowRect = e.currentTarget.getBoundingClientRect();
    const menuRect = modelMenuRef.current?.getBoundingClientRect() ?? rowRect;
    const submenuWidth = 172;
    const estHeight = Math.min(260, 36 + (efforts.length + 1) * 30);
    const fitsRight = menuRect.right + submenuWidth + 12 <= window.innerWidth;
    const left = fitsRight ? menuRect.right + 4 : Math.max(8, menuRect.left - submenuWidth - 4);
    const top = Math.max(8, Math.min(window.innerHeight - estHeight - 8, rowRect.top - 4));
    setHoveredModel({
      target,
      providerId: prov.id,
      model: m,
      efforts,
      top,
      left,
    });
  }, [cancelSubmenuClose]);

  const effortsForModelItem = useCallback((item: ProviderConfig, m: string) => {
    const itemDef = definitions.find((d) => d.id === item.provider);
    const resolved = resolveModelEfforts(item.provider, m, item, itemDef);
    if (resolved.length > 0) return resolved;
    if (item.id === selectedProviderId && m === selectedModel && discoveredEfforts?.length) {
      return discoveredEfforts;
    }
    return [];
  }, [definitions, selectedProviderId, selectedModel, discoveredEfforts]);

  const showOrchestratorTab = Boolean(supervisorConfig && onUpdateSupervisorConfig);

  return (
    <div className="model-select-wrapper">
      <button
        ref={modelBtnRef}
        type="button"
        className={`model-select${isModelOpen ? " active" : ""}`}
        onClick={() => {
          if (!isModelOpen) {
            updateModelMenuPos();
            setModelSearch("");
            setHoveredModel(null);
            setActiveTab("model");
            setIsModelOpen(true);
            setTimeout(() => searchInputRef.current?.focus(), 60);
          } else {
            setIsModelOpen(false);
          }
        }}
        title={
          selectedModel
            ? isSupervisorConfigured
              ? `Model: ${selectedModel}${selectedEffort ? ` (${formatEffortLabel(selectedEffort)})` : ""} · Orchestrator: ${supervisorConfig!.model}`
              : `Model: ${selectedModel}${selectedEffort ? ` (${formatEffortLabel(selectedEffort)})` : ""}`
            : "Select model"
        }
        aria-haspopup="dialog"
        aria-expanded={isModelOpen}
      >
        <Cpu size={12} className="model-select-icon" />
        <span className="model-select-text">
          {selectedModel || (providers.length ? "Select model…" : "Configure provider…")}
        </span>
        {hasSelectedModel && selectedEffort && displayEfforts.length > 0 && (
          <span className="model-select-effort-pill">{formatEffortLabel(selectedEffort)}</span>
        )}
        {isSupervisorConfigured && supervisorConfig && (
          <span className="model-select-sup-pill" title={`Orchestrator: ${supervisorConfig.model} (${supervisorConfig.trigger})`}>
            <Brain size={10} />
            <span>{shortenModelLabel(supervisorConfig.model)}</span>
          </span>
        )}
      </button>

      {isModelOpen && modelMenuPos && typeof document !== "undefined" && createPortal(
        <div
          ref={modelMenuRef}
          className={`model-menu-popover placement-${modelMenuPos.placement}`}
          style={{
            position: "fixed",
            left: `${modelMenuPos.left}px`,
            top: modelMenuPos.top !== undefined ? `${modelMenuPos.top}px` : undefined,
            bottom: modelMenuPos.bottom !== undefined ? `${modelMenuPos.bottom}px` : undefined,
            zIndex: 99999,
          }}
          role="dialog"
          aria-label="Select Model or Orchestrator"
        >
          {showOrchestratorTab && (
            <div className="model-menu-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "model"}
                className={`model-menu-tab${activeTab === "model" ? " active" : ""}`}
                onClick={() => {
                  setActiveTab("model");
                  setModelSearch("");
                  setHoveredModel(null);
                }}
              >
                <Cpu size={11} />
                <span>Model</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "orchestrator"}
                className={`model-menu-tab${activeTab === "orchestrator" ? " active" : ""}`}
                onClick={() => {
                  setActiveTab("orchestrator");
                  setModelSearch("");
                  setHoveredModel(null);
                }}
              >
                <Brain size={11} />
                <span>Orchestrator</span>
                {isSupervisorConfigured && <span className="model-tab-dot" />}
              </button>
            </div>
          )}

          {activeTab === "model" ? (
            <>
              {totalModelsCount > 4 && (
                <div className="model-menu-search-box">
                  <Search size={12} className="model-search-icon" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    className="model-search-input"
                    placeholder="Search models…"
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        setIsModelOpen(false);
                      }
                    }}
                  />
                  {modelSearch && (
                    <button
                      type="button"
                      className="model-search-clear"
                      onClick={() => setModelSearch("")}
                      title="Clear search"
                    >
                      <X size={10} />
                    </button>
                  )}
                </div>
              )}

              <div className="model-menu-list">
                {filteredProviders.length === 0 ? (
                  <div className="model-menu-empty">No matching models found</div>
                ) : (
                  filteredProviders.map((item) => (
                    <div key={item.id} className="model-menu-group">
                      <div className="model-menu-group-header">
                        <span>{item.label}</span>
                      </div>
                      {item.models.map((m) => {
                        const isSelected = item.id === selectedProviderId && m === selectedModel;
                        const itemEfforts = effortsForModelItem(item, m);
                        return (
                          <button
                            key={`${item.id}-${m}`}
                            type="button"
                            className={`model-menu-item${isSelected ? " selected" : ""}`}
                            onMouseEnter={(e) => openEffortSubmenuForRow(e, "model", item, m, itemEfforts)}
                            onMouseLeave={scheduleSubmenuClose}
                            onClick={() => {
                              switchModel(item.id, m);
                              setIsModelOpen(false);
                            }}
                            title={itemEfforts.length ? `${m} — hover for reasoning effort` : m}
                          >
                            <span className="model-item-name">{m}</span>
                            <span className="model-item-right">
                              {isSelected && selectedEffort && itemEfforts.length > 0 && (
                                <span className="model-item-effort-tag">{formatEffortLabel(selectedEffort)}</span>
                              )}
                              {isSelected && <Check size={12} className="model-item-check" />}
                              {itemEfforts.length > 0 && <ChevronRight size={11} className="model-item-submenu-arrow" />}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>
            </>
          ) : (
            supervisorConfig && onUpdateSupervisorConfig && (
              <>
                <div className="supervisor-popover-head">
                  <div className="supervisor-popover-title">
                    <Brain size={13} />
                    <div>
                      <strong>Orchestrator</strong>
                      <small>Smarter planner &amp; reviewer</small>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`supervisor-enable-btn${supervisorConfig.enabled ? " on" : ""}`}
                    onClick={() => {
                      if (!supervisorConfig.enabled && !isSupervisorConfigured && supervisorProviders[0]) {
                        onUpdateSupervisorConfig({
                          enabled: true,
                          providerId: supervisorProviders[0].id,
                          model: supervisorProviders[0].models[0] || "",
                        });
                      } else {
                        onUpdateSupervisorConfig({ enabled: !supervisorConfig.enabled });
                      }
                    }}
                  >
                    {supervisorConfig.enabled ? "On" : "Off"}
                  </button>
                </div>

                <div className="supervisor-trigger-row">
                  <span>Run on</span>
                  <div className="seg seg-inline" role="group" aria-label="Supervisor trigger">
                    <button
                      type="button"
                      className={supervisorConfig.trigger === "adaptive" ? "active" : ""}
                      onClick={() => onUpdateSupervisorConfig({ trigger: "adaptive" })}
                      title="Activate automatically on Code tasks and multi-step / deliverable Home tasks"
                    >
                      Adaptive
                    </button>
                    <button
                      type="button"
                      className={supervisorConfig.trigger === "always" ? "active" : ""}
                      onClick={() => onUpdateSupervisorConfig({ trigger: "always" })}
                      title="Plan and review every non-Plan run"
                    >
                      Always
                    </button>
                  </div>
                </div>

                {totalSupervisorModels > 4 && (
                  <div className="model-menu-search-box">
                    <Search size={12} className="model-search-icon" />
                    <input
                      ref={searchInputRef}
                      type="text"
                      className="model-search-input"
                      placeholder="Search orchestrator model…"
                      value={modelSearch}
                      onChange={(e) => setModelSearch(e.target.value)}
                    />
                    {modelSearch && (
                      <button type="button" className="model-search-clear" onClick={() => setModelSearch("")} title="Clear search">
                        <X size={10} />
                      </button>
                    )}
                  </div>
                )}

                <div className="model-menu-list">
                  {filteredSupervisorProviders.length === 0 ? (
                    <div className="model-menu-empty" style={{ padding: "12px", lineHeight: 1.45 }}>
                      {supervisorProviders.length === 0 ? (
                        <>
                          <div>No models checked for Orchestrator yet.</div>
                          <div style={{ marginTop: 4, fontSize: "10.5px", opacity: 0.8 }}>
                            Open Providers and check &ldquo;Add to Supervisor models&rdquo; or &ldquo;Sup&rdquo; next to a model.
                          </div>
                        </>
                      ) : (
                        "No matching orchestrator models"
                      )}
                    </div>
                  ) : (
                    filteredSupervisorProviders.map((item) => (
                      <div key={item.id} className="model-menu-group">
                        <div className="model-menu-group-header">
                          <span>{item.label}</span>
                        </div>
                        {item.models.map((m) => {
                          const isSelected = item.id === supervisorConfig.providerId && m === supervisorConfig.model;
                          const itemEfforts = effortsForModelItem(item, m);
                          return (
                            <button
                              key={`${item.id}-${m}`}
                              type="button"
                              className={`model-menu-item${isSelected ? " selected" : ""}`}
                              onMouseEnter={(e) => openEffortSubmenuForRow(e, "orchestrator", item, m, itemEfforts)}
                              onMouseLeave={scheduleSubmenuClose}
                              onClick={() => {
                                onUpdateSupervisorConfig({
                                  enabled: true,
                                  providerId: item.id,
                                  model: m,
                                  effort: "",
                                });
                                setIsModelOpen(false);
                              }}
                              title={itemEfforts.length ? `${m} — hover for reasoning effort` : m}
                            >
                              <span className="model-item-name">{m}</span>
                              <span className="model-item-right">
                                {isSelected && supervisorConfig.effort && itemEfforts.length > 0 && (
                                  <span className="model-item-effort-tag">{formatEffortLabel(supervisorConfig.effort)}</span>
                                )}
                                {isSelected && <Check size={12} className="model-item-check" />}
                                {itemEfforts.length > 0 && <ChevronRight size={11} className="model-item-submenu-arrow" />}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ))
                  )}
                </div>
              </>
            )
          )}

          <div className="model-menu-footer">
            <button
              type="button"
              className="model-menu-action-btn"
              onClick={() => {
                setIsModelOpen(false);
                onOpenProviders();
              }}
            >
              <Settings size={12} />
              <span>{activeTab === "orchestrator" ? "Manage Supervisor Models…" : "Configure Providers…"}</span>
            </button>
            {activeTab === "orchestrator" && onOpenSupervisorSettings && (
              <button
                type="button"
                className="model-menu-action-btn"
                onClick={() => {
                  setIsModelOpen(false);
                  onOpenSupervisorSettings();
                }}
              >
                <Brain size={12} />
                <span>Orchestrator Settings…</span>
              </button>
            )}
          </div>
        </div>,
        document.body
      )}

      {isModelOpen && hoveredModel && typeof document !== "undefined" && createPortal(
        <div
          ref={hoverSubmenuRef}
          className="model-effort-submenu"
          style={{
            top: `${hoveredModel.top}px`,
            left: `${hoveredModel.left}px`,
          }}
          onMouseEnter={cancelSubmenuClose}
          onMouseLeave={scheduleSubmenuClose}
          role="dialog"
          aria-label="Reasoning Effort"
        >
          <div className="effort-menu-header">
            <span>Reasoning Effort</span>
          </div>
          <div className="effort-menu-list">
            {(() => {
              const currentEffort =
                hoveredModel.target === "model"
                  ? hoveredModel.providerId === selectedProviderId && hoveredModel.model === selectedModel
                    ? selectedEffort || ""
                    : undefined
                  : hoveredModel.providerId === supervisorConfig?.providerId && hoveredModel.model === supervisorConfig?.model
                    ? supervisorConfig?.effort || ""
                    : undefined;
              const applyEffort = (eff: string) => {
                if (hoveredModel.target === "model") {
                  if (hoveredModel.providerId === selectedProviderId && hoveredModel.model === selectedModel && switchEffort) {
                    switchEffort(eff);
                  } else {
                    switchModel(hoveredModel.providerId, hoveredModel.model, eff);
                  }
                } else {
                  onUpdateSupervisorConfig?.({
                    enabled: true,
                    providerId: hoveredModel.providerId,
                    model: hoveredModel.model,
                    effort: eff,
                  });
                }
                setHoveredModel(null);
                setIsModelOpen(false);
              };
              return (
                <>
                  <button
                    type="button"
                    className={`effort-menu-item${currentEffort === "" ? " selected" : ""}`}
                    onClick={() => applyEffort("")}
                  >
                    <div className="effort-item-text">
                      <span className="effort-item-name">Auto</span>
                      <span className="effort-item-badge">Default</span>
                    </div>
                    {currentEffort === "" && <Check size={12} className="effort-item-check" />}
                  </button>
                  {hoveredModel.efforts.map((eff) => {
                    const isSelected = Boolean(currentEffort && currentEffort.toLowerCase() === eff.toLowerCase());
                    return (
                      <button
                        key={eff}
                        type="button"
                        className={`effort-menu-item${isSelected ? " selected" : ""}`}
                        onClick={() => applyEffort(eff)}
                      >
                        <span className="effort-item-name">{formatEffortLabel(eff)}</span>
                        {isSelected && <Check size={12} className="effort-item-check" />}
                      </button>
                    );
                  })}
                </>
              );
            })()}
          </div>
        </div>,
        document.body
      )}

      {hasSelectedModel && (
        <ModelContextLine
          providerId={selectedProviderId}
          model={selectedModel}
          provider={provider}
          definition={def}
          sessionUsage={sessionUsage}
          contextUsage={contextUsage}
          activeSessionId={activeSessionId}
          canCompact={canCompact}
          onCompacted={onCompacted}
        />
      )}
    </div>
  );
}

export function AgentView({
  hasProject,
  projectName,
  projectRoot,
  gitBranch,
  onOpenProject,
  activeFile,
  messages,
  draft,
  setDraft,
  submit,
  running,
  runStartedAt,
  onStop,
  streamingText,
  liveEvents,
  mode,
  setMode,
  selectedProviderId,
  selectedModel,
  selectedEffort,
  providers,
  definitions,
  files,
  switchModel,
  switchEffort,
  onOpenProviders,
  onAttachFile,
  onAttachDiff,
  sessionUsage,
  contextUsage,
  activeSessionId,
  worktreeStatus,
  onOpenArtifact,
  onOpenImage,
  onOpenAttachment,
  onOpenFile,
  onOpenDiff,
  onMergeSuccess,
  onDiscardSuccess,
  onCreateWorktree,
  attachedImages,
  setAttachedImages,
  attachments,
  setAttachments,
  customCommands,
  skills,
  onRefreshSkills,
  onTruncateSession,
  onForkSession,
  onSwitchBranch,
  onRecordFeedback,
  activeSession,
  onSteer,
  isolateWorktree = false,
  onToggleIsolateWorktree,
  codeRightSidebarOpen,
  onOpenInspector,
  onOpenEditor,
  onOpenTerminal,
  onOpenExtensions,
  tasksCount,
  goalsCount,
  supervisorConfig,
  onUpdateSupervisorConfig,
  onOpenSupervisorSettings,
  onRefreshActiveSession,
}: {
  hasProject: boolean;
  projectName?: string;
  projectRoot?: string;
  gitBranch?: string;
  onOpenProject?: () => void;
  activeFile: string;
  messages: ChatItem[];
  draft: string;
  setDraft: (value: string) => void;
  submit: (override?: string) => void;
  running: boolean;
  runStartedAt?: number | null;
  onStop: () => void;
  onSteer?: (message?: string) => void;
  isolateWorktree?: boolean;
  onToggleIsolateWorktree?: (next: boolean) => void;
  streamingText: string;
  liveEvents: ChatItem[];
  mode: string;
  setMode: (value: string) => void;
  selectedProviderId: string;
  selectedModel: string;
  selectedEffort?: string;
  providers: ProviderConfig[];
  definitions: ProviderDefinition[];
  files: FileEntry[];
  switchModel: (providerId: string, model: string, effort?: string) => void;
  switchEffort?: (effort: string) => void;
  onOpenProviders: () => void;
  onAttachFile: () => void;
  onAttachDiff: () => void;
  sessionUsage?: AgentUsage;
  contextUsage?: AgentUsage | null;
  activeSessionId?: string;
  worktreeStatus?: { isGit: boolean; worktree: { worktreePath: string; branch: string } | null } | null;
  onOpenArtifact?: (artifact: ArtifactItem) => void;
  onOpenImage?: (src: string) => void;
  onOpenAttachment?: (attachment: ChatAttachment) => void;
  onOpenFile?: (filePath: string) => void;
  onOpenDiff?: () => void;
  onMergeSuccess?: () => void;
  onDiscardSuccess?: () => void;
  onCreateWorktree?: () => void;
  attachedImages: string[];
  setAttachedImages: React.Dispatch<React.SetStateAction<string[]>>;
  attachments: ChatAttachment[];
  setAttachments: React.Dispatch<React.SetStateAction<ChatAttachment[]>>;
  customCommands?: SlashCommand[];
  skills?: SkillInfo[];
  onRefreshSkills?: () => void;
  onTruncateSession?: (fromIndex: number) => Promise<any>;
  onForkSession?: (fromIndex: number) => Promise<any>;
  onSwitchBranch?: (forkIndex: number, targetIndex: number) => Promise<any>;
  onRecordFeedback?: (messageIndex: number, feedback: "up" | "down" | null) => Promise<any>;
  activeSession?: import("../types.js").SessionRecord | null;
  codeRightSidebarOpen?: boolean;
  onOpenInspector?: (section?: "tasks" | "goals") => void;
  onOpenEditor?: () => void;
  onOpenTerminal?: () => void;
  onOpenExtensions?: () => void;
  tasksCount?: number;
  goalsCount?: number;
  supervisorConfig?: SupervisorConfig;
  onUpdateSupervisorConfig?: (patch: Partial<SupervisorConfig>) => void;
  onOpenSupervisorSettings?: () => void;
  onRefreshActiveSession?: () => void | Promise<void>;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const bottomAnchorRef = useRef<HTMLDivElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  // Stick to the bottom only while the user is already there; reading history
  // mid-run must not be yanked around by every streamed token.
  const stickToBottomRef = useRef(true);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = transcriptRef.current;
    if (!el) return;
    if (smooth) {
      bottomAnchorRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const api = window.nexus;
  const [showComposerMenu, setShowComposerMenu] = useState(false);
  const [composerMenuPos, setComposerMenuPos] = useState<{ bottom: number; left: number }>({ bottom: 96, left: 24 });
  const composerMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const [activeCodePill, setActiveCodePill] = useState<string | null>(null);

  // Auto-resize textarea (shared composer hook, Home-tuned 26-180px)
  useAutosizeTextarea(textareaRef, draft, { min: 26, max: 180 });

  useEffect(() => {
    if (!showComposerMenu) return;
    const close = (e: PointerEvent | MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".composer-plus-menu") || target?.closest(".code-attach-btn")) return;
      setShowComposerMenu(false);
    };
    const closeOnResize = () => setShowComposerMenu(false);
    window.addEventListener("pointerdown", close);
    window.addEventListener("resize", closeOnResize);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", closeOnResize);
    };
  }, [showComposerMenu]);

  // The composer adapts to its own column width (the inspector sidebar resizes
  // the center column without changing the viewport). CSS container queries
  // handle layout; JS only swaps to a shorter placeholder once the column is
  // too narrow for the full hint.
  const composerWrapperRef = useRef<HTMLDivElement | null>(null);
  const [composerNarrow, setComposerNarrow] = useState(false);
  useEffect(() => {
    const el = composerWrapperRef.current;
    if (!el) return;
    const apply = (width: number) => setComposerNarrow(width <= 520);
    if (typeof ResizeObserver === "undefined") {
      const measure = () => {
        const cs = getComputedStyle(el);
        apply(el.clientWidth - parseFloat(cs.paddingLeft || "0") - parseFloat(cs.paddingRight || "0"));
      };
      measure();
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) apply(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const lastSkillsFetchRef = useRef<number>(0);

  useEffect(() => {
    const onWidgetAsk = (event: Event) => {
      const prompt = (event as CustomEvent<string>).detail;
      if (typeof prompt !== "string" || !prompt.trim()) return;
      if (!running) submit(prompt);
      else setDraft(prompt);
    };
    window.addEventListener("nexus:widget-ask", onWidgetAsk);
    return () => window.removeEventListener("nexus:widget-ask", onWidgetAsk);
  }, [running, submit, setDraft]);

  const matchingCommands = useMemo(() => {
    if (slashQuery === null) return [];
    return filterSlashCommands(slashQuery, customCommands, DEFAULT_SLASH_COMMANDS, "code");
  }, [slashQuery, customCommands]);

  const latestPlan = useMemo(() => extractLatestPlan(liveEvents, messages, running), [liveEvents, messages, running]);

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

  const transcriptNodes: ReactNode[] = [];
  let pendingActivity: ChatItem[] = [];
  let pendingArtifacts: ArtifactItem[] = [];
  let lastUserCreatedAt: string | undefined;
  const flushActivity = (finishedAt?: string) => {
    if (pendingActivity.length) {
      transcriptNodes.push(
        <ActivityGroupView
          key={`activity-${pendingActivity[0].createdAt}-${transcriptNodes.length}`}
          events={pendingActivity}
          running={false}
          startedAt={lastUserCreatedAt}
          finishedAt={finishedAt}
          artifactScope="code"
          onOpenArtifact={onOpenArtifact}
          onOpenImage={onOpenImage}
          onOpenAttachment={onOpenAttachment}
          onOpenFile={onOpenFile}
        />
      );
      pendingActivity = [];
    }
  };
  function openAttachment(attachment: ChatAttachment) {
    openChatAttachment(attachment, onOpenAttachment, onOpenImage);
  }
  messages.forEach((message, index) => {
    if (message.role === "event") {
      pendingActivity.push(message);
      if (message.artifact) {
        pendingArtifacts.push(message.artifact);
      }
    } else {
      flushActivity(message.role === "assistant" ? message.createdAt : undefined);
      const turnArtifacts = message.role === "assistant" && pendingArtifacts.length > 0 ? [...pendingArtifacts] : undefined;
      if (message.role === "assistant") {
        pendingArtifacts = [];
      }
      let turnDurationMs: number | null = null;
      if (message.role === "assistant") {
        const startMs = toTimestampMs(lastUserCreatedAt);
        const endMs = toTimestampMs(message.createdAt);
        if (startMs !== null && endMs !== null && endMs >= startMs && endMs - startMs < 24 * 60 * 60 * 1000) {
          turnDurationMs = endMs - startMs;
        }
      }
      const bGroup = activeSession?.branches?.[String(index)];
      const branchTotal = bGroup?.allVariants?.length
        ? bGroup.allVariants.length + (bGroup.activeIdx >= bGroup.allVariants.length && index < messages.length ? 1 : 0)
        : 0;
      const branchInfo = branchTotal > 1 && bGroup
        ? { forkIndex: index, current: Math.min(bGroup.activeIdx, branchTotal - 1) + 1, total: branchTotal }
        : undefined;
      transcriptNodes.push(
        <ChatItemView
          key={`${message.createdAt}-${index}`}
          message={message}
          index={index}
          sessionId={activeSessionId}
          artifacts={turnArtifacts}
          turnDurationMs={turnDurationMs}
          artifactScope="code"
          workspaceFiles={files}
          projectRoot={projectRoot}
          onOpenArtifact={onOpenArtifact}
          onOpenImage={onOpenImage}
          onOpenAttachment={onOpenAttachment}
          branchInfo={branchInfo}
          onSwitchBranch={running || !onSwitchBranch ? undefined : (forkIdx, targetIdx) => void onSwitchBranch(forkIdx, targetIdx)}
          onFeedback={!onRecordFeedback ? undefined : (idx, fb) => void onRecordFeedback(idx, fb)}
          onEditAndSubmit={running || !onTruncateSession ? undefined : (idx, nextText) => {
            void Promise.resolve(onTruncateSession(idx)).then(() => submit(nextText));
          }}
          onEditMessage={running ? undefined : (idx, text) => {
            setDraft(text);
            void onTruncateSession?.(idx);
          }}
          onForkChat={running ? undefined : (idx) => {
            void onForkSession?.(idx);
          }}
          onRegenerate={running ? undefined : (idx) => {
            let userIdx = idx;
            for (let i = idx - 1; i >= 0; i--) {
              if (messages[i]?.role === "user") {
                userIdx = i;
                break;
              }
            }
            const promptText = messages[userIdx]?.text || "";
            if (promptText) {
              void Promise.resolve(onTruncateSession?.(userIdx)).then(() => {
                submit(promptText);
              });
            }
          }}
        />
      );
      if (message.role === "user") {
        lastUserCreatedAt = message.createdAt;
      }
    }
  });
  flushActivity();

  const [localSkills, setLocalSkills] = useState<SkillInfo[] | null>(null);
  const effectiveSkills = localSkills || skills || [];

  const mentionItems = useMemo(() => {
    if (mentionQuery === null) return [];
    const query = mentionQuery.toLowerCase();
    const matchingSkills = effectiveSkills
      .filter((s) => {
        if (s.modes && s.modes.length > 0 && !s.modes.includes("code")) return false;
        return (
          s.name.toLowerCase().includes(query) ||
          (query.length >= 2 && s.description.toLowerCase().includes(query))
        );
      })
      .slice(0, 5)
      .map((s) => ({ kind: "skill" as const, name: s.name, description: s.description }));

    const matchingFileList = files
      .filter((f) => f.kind === "file" && f.path.toLowerCase().includes(query))
      .slice(0, 8)
      .map((f) => ({ kind: "file" as const, path: f.path }));

    return [...matchingSkills, ...matchingFileList];
  }, [mentionQuery, effectiveSkills, files]);

  function updateCursorTriggers(value: string, cursorPosition: number) {
    const beforeCursor = value.slice(0, cursorPosition);
    const mentionMatch = beforeCursor.match(/@([a-zA-Z0-9_./-]*)$/);
    if (mentionMatch) {
      setMentionQuery(mentionMatch[1]);
      setMentionIndex(0);
      setSlashQuery(null);
      const now = Date.now();
      if (now - lastSkillsFetchRef.current > 5000) {
        lastSkillsFetchRef.current = now;
        onRefreshSkills?.();
        api?.listSkills?.().then((list) => {
          if (Array.isArray(list)) setLocalSkills(list);
        }).catch(() => {});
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
  }

  function handleDraftChange(value: string, cursorPosition: number) {
    setDraft(value);
    updateCursorTriggers(value, cursorPosition);
  }

  function insertMentionItem(item: { kind: "skill"; name: string } | { kind: "file"; path: string }) {
    const textToInsert = item.kind === "skill" ? `@${item.name} ` : `@${item.path} `;
    const result = insertAtCursor(textareaRef.current, draft, /@([a-zA-Z0-9_./-]*)$/, textToInsert);
    if (!result) return;
    setDraft(result.nextDraft);
    setMentionQuery(null);
    setTimeout(() => textareaRef.current?.focus(), 10);
  }

  function handleSlashSelect(cmd: SlashCommand) {
    if (cmd.mode) {
      setMode(cmd.mode === "plan" ? "Plan" : cmd.mode === "auto" ? "Auto" : cmd.mode === "full" ? "Full" : "Ask");
    }
    const result = insertAtCursor(textareaRef.current, draft, /(?:^|\s)\/([a-zA-Z0-9_-]*)$/, (match) => {
      const leadingWhitespace = match.match(/^\s/)?.[0] || "";
      return `${leadingWhitespace}${cmd.command} `;
    });
    if (!result) return;
    setDraft(result.nextDraft);
    setSlashQuery(null);
    setSlashIndex(0);

    const newCursor = result.cursor;
    setTimeout(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(newCursor, newCursor);
      }
    }, 0);
  }

  function handleSendMessage(overrideText?: string) {
    const text = (overrideText ?? draft).trim();
    if (text === "/diff") {
      setDraft("");
      onOpenDiff?.();
      return;
    }
    if (text === "/help") {
      setDraft("");
      stickToBottomRef.current = true;
      submit("What tools, commands, and skills are available in this project?");
      setTimeout(() => scrollToBottom(true), 60);
      return;
    }
    if (text === "/checkpoint") {
      setDraft("");
      stickToBottomRef.current = true;
      submit("Create checkpoint and review workspace state");
      setTimeout(() => scrollToBottom(true), 60);
      return;
    }
    if (text === "/test") {
      setDraft("");
      stickToBottomRef.current = true;
      submit("Run project verification and tests");
      setTimeout(() => scrollToBottom(true), 60);
      return;
    }
    stickToBottomRef.current = true;
    submit(overrideText);
    setTimeout(() => scrollToBottom(true), 60);
  }

  function handlePaste(event: React.ClipboardEvent<HTMLTextAreaElement>) {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith("image/")) {
        event.preventDefault();
        const file = item.getAsFile();
        if (file) {
          const reader = new FileReader();
          reader.onload = async (loadEvt) => {
            const rawUrl = loadEvt.target?.result as string;
            if (rawUrl) {
              if (api?.saveAttachment) {
                try {
                  const saved = await api.saveAttachment(rawUrl, file.name || "pasted-image.png");
                  setAttachments((current) => [...current, { url: saved.url, name: file.name || "pasted-image.png", mimeType: file.type || "image/png", size: file.size }]);
                  setAttachedImages((current) => [...current, saved.url]);
                  return;
                } catch { /* ignore fallback */ }
              }
              setAttachments((current) => [...current, { url: rawUrl, name: file.name || "pasted-image.png", mimeType: file.type || "image/png", size: file.size }]);
              setAttachedImages((current) => [...current, rawUrl]);
            }
          };
          reader.readAsDataURL(file);
        }
      }
    }
  }

  function handleImageFileSelect(event: React.ChangeEvent<HTMLInputElement>) {
    const fileList = event.target.files;
    if (!fileList) return;
    for (let i = 0; i < fileList.length; i++) {
      const file = fileList[i];
      if (file.type || file.name) {
        const mimeType = file.type || "application/octet-stream";
        const isImage = mimeType.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(file.name);
        const reader = new FileReader();
        reader.onload = async (loadEvt) => {
          const rawUrl = loadEvt.target?.result as string;
          if (rawUrl) {
            if (api?.saveAttachment) {
              try {
                const saved = await api.saveAttachment(rawUrl, file.name);
                setAttachments((current) => [...current, { url: saved.url, name: file.name, mimeType, size: file.size }]);
                if (isImage) setAttachedImages((current) => [...current, saved.url]);
                return;
              } catch { /* ignore fallback */ }
            }
            setAttachments((current) => [...current, { url: rawUrl, name: file.name, mimeType, size: file.size }]);
            if (isImage) setAttachedImages((current) => [...current, rawUrl]);
          }
        };
        reader.readAsDataURL(file);
      }
    }
    event.target.value = "";
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (mentionQuery !== null && mentionItems.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionIndex((current) => (current + 1) % mentionItems.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIndex((current) => (current - 1 + mentionItems.length) % mentionItems.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        insertMentionItem(mentionItems[mentionIndex]);
        return;
      }
      if (event.key === "Escape") {
        setMentionQuery(null);
        return;
      }
    }

    if (slashQuery !== null && matchingCommands.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSlashIndex((c) => (c + 1) % matchingCommands.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSlashIndex((c) => (c - 1 + matchingCommands.length) % matchingCommands.length);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashQuery(null);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        if (!event.ctrlKey && !event.metaKey && !event.shiftKey) {
          event.preventDefault();
          const selected = matchingCommands[((slashIndex % matchingCommands.length) + matchingCommands.length) % matchingCommands.length];
          if (selected) {
            handleSlashSelect(selected);
          }
          return;
        }
      }
    }

    if (event.key === "Enter") {
      if (event.ctrlKey || event.metaKey || event.shiftKey) {
        if (event.ctrlKey || event.metaKey) {
          event.preventDefault();
          const target = event.currentTarget;
          const start = target.selectionStart || 0;
          const end = target.selectionEnd || 0;
          const val = draft;
          const nextVal = val.substring(0, start) + "\n" + val.substring(end);
          setDraft(nextVal);
          setTimeout(() => {
            if (textareaRef.current) {
              textareaRef.current.selectionStart = textareaRef.current.selectionEnd = start + 1;
            }
          }, 0);
        }
        return;
      }
      event.preventDefault();
      if (running && onSteer && draft.trim()) {
        onSteer(draft.trim());
        setDraft("");
        return;
      }
      const pillObj = CODE_ACTION_PILLS.find((p) => p.id === activeCodePill);
      if (pillObj && draft.trim() && !draft.startsWith(pillObj.prefix)) {
        handleSendMessage(`${pillObj.prefix}${draft.trim()}`);
      } else {
        handleSendMessage();
      }
      setActiveCodePill(null);
    }
  }

  return (
    <div className="agent-view" style={{ position: "relative" }}>
      {activeSessionId && worktreeStatus?.isGit && worktreeStatus.worktree && (
        <WorktreeBar
          sessionId={activeSessionId}
          isGit={worktreeStatus.isGit}
          worktree={worktreeStatus.worktree}
          onMergeSuccess={onMergeSuccess}
          onDiscardSuccess={onDiscardSuccess}
        />
      )}
      <ChatShell
        className={`agent-transcript${!messages.length && !running ? " is-empty" : ""}`}
        transcriptRef={transcriptRef}
        stickRef={stickToBottomRef}
        scrollKey={`${messages.length}:${liveEvents.length}:${streamingText}:${running}`}
      >
        {!messages.length && (
          <div className="code-empty-hero">
            {hasProject ? (
              <div className="code-hero-status">
                <span className="code-hero-status-dot" />
                <span className="code-hero-status-project">{projectName || "Workspace"}</span>
                {gitBranch && (
                  <span className="code-hero-status-branch">
                    <GitBranch size={11} />
                    <span>{gitBranch}</span>
                  </span>
                )}
                <span className="code-hero-status-mode">{mode}</span>
              </div>
            ) : (
              <button
                type="button"
                className="code-hero-status is-open-project"
                onClick={onOpenProject}
                title="Open or create a local project folder"
              >
                <FolderOpen size={12} />
                <span>Open a local project</span>
                <ChevronRight size={12} />
              </button>
            )}
            <h2 className="code-hero-title">What are we building?</h2>
            <p className="code-hero-subtitle">
              Inspect, edit, test, and ship with live diffs. Use <kbd>@</kbd> for files &amp; skills or <kbd>/</kbd> for commands.
            </p>
            <div className="code-starter-grid">
              {AGENT_STARTERS.map((starter) => (
                <button
                  key={starter.label}
                  type="button"
                  className="code-starter-card"
                  onClick={() => {
                    setDraft(starter.prompt);
                    textareaRef.current?.focus();
                  }}
                >
                  <span className={`code-starter-icon-box tone-${starter.tone}`}>{starter.icon}</span>
                  <div className="code-starter-text">
                    <span className="code-starter-title">{starter.label}</span>
                    <span className="code-starter-desc">{starter.desc}</span>
                  </div>
                  <ChevronRight size={14} className="code-starter-arrow" />
                </button>
              ))}
            </div>
          </div>
        )}
        {transcriptNodes}
        {running && (
          <ActivityGroupView
            events={liveEvents}
            running={true}
            startedAt={activeRunStartedAt}
            currentText={streamingText ? "Writing response…" : undefined}
            artifactScope="code"
            onOpenArtifact={onOpenArtifact}
            onOpenImage={onOpenImage}
            onOpenAttachment={openAttachment}
            onOpenFile={onOpenFile}
          />
        )}
        {running && streamingText && (
          <StreamingAssistantMessage
            text={streamingText}
            artifactScope="code"
            workspaceFiles={files}
            projectRoot={projectRoot}
            onOpenArtifact={onOpenArtifact}
          />
        )}
        <div ref={bottomAnchorRef} className="transcript-bottom-anchor" style={{ height: 1, minHeight: 1, flexShrink: 0 }} />
      </ChatShell>
      <div className="code-composer-wrapper" ref={composerWrapperRef}>
        <input
          type="file"
          ref={imageInputRef}
          style={{ display: "none" }}
          accept={ATTACHMENT_ACCEPT}
          multiple
          onChange={handleImageFileSelect}
        />
        <SlidingPlanDrawer
          plan={latestPlan?.plan}
          running={running}
          isInterrupted={latestPlan?.isInterrupted}
          onContinue={() => submit("continue")}
        />
        <div className={`code-composer-box${running ? " is-running" : ""}`} style={{ position: "relative" }}>
          {mentionQuery !== null && mentionItems.length > 0 && (
            <div className="mention-dropdown">
              {mentionItems.map((item, idx) => (
                <button
                  key={item.kind === "skill" ? `skill-${item.name}` : `file-${item.path}`}
                  className={`mention-item ${idx === mentionIndex ? "active" : ""}`}
                  onClick={() => insertMentionItem(item)}
                >
                  {item.kind === "skill" ? (
                    <>
                      <Sparkles size={12} style={{ color: "#34d399", flexShrink: 0 }} />
                      <span style={{ fontWeight: 600 }}>@{item.name}</span>
                      <span className="mention-badge">Skill</span>
                      {item.description && <span className="mention-desc">— {item.description}</span>}
                    </>
                  ) : (
                    <>
                      {fileIcon(item.path)}
                      <span>{item.path}</span>
                    </>
                  )}
                </button>
              ))}
            </div>
          )}
          {slashQuery !== null && matchingCommands.length > 0 && (
            <SlashCommandPopup
              filter={slashQuery}
              items={matchingCommands}
              customCommands={customCommands}
              scope="code"
              selectedIndex={slashIndex}
              onSelect={handleSlashSelect}
            />
          )}
          {(activeCodePill || attachments.length > 0) && (
            <div className="code-composer-context-strip">
              {(() => {
                const pillObj = CODE_ACTION_PILLS.find((p) => p.id === activeCodePill);
                return pillObj ? (
                  <span className="code-active-pill-chip">
                    {pillObj.icon}
                    <span>{pillObj.label}</span>
                    <button
                      type="button"
                      onClick={() => setActiveCodePill(null)}
                      title={`Clear ${pillObj.label}`}
                      aria-label={`Clear ${pillObj.label}`}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ) : null;
              })()}
              {attachments.map((attachment, idx) => (
                <div className="home-attachment-pill" key={`${attachment.url}-${idx}`}>
                  <button
                    type="button"
                    className="attachment-chip-main"
                    onClick={() => openAttachment(attachment)}
                    title={`${attachment.name} — click to preview`}
                  >
                    {isImageAttachment(attachment)
                      ? <img src={attachment.url} alt={attachment.name} className="image-preview-thumb" />
                      : <FileText size={13} />}
                    <span className="attachment-file-name">{attachment.name}</span>
                    <small>{formatAttachmentSize(attachment.size)}</small>
                  </button>
                  <button
                    type="button"
                    className="image-preview-remove"
                    onClick={() => {
                      setAttachments((current) => current.filter((_, i) => i !== idx));
                      setAttachedImages((current) => current.filter((image) => image !== attachment.url));
                    }}
                    title={`Remove ${attachment.name}`}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={textareaRef}
            className="code-composer-textarea"
            rows={1}
            value={draft}
            onFocus={() => {
              onRefreshSkills?.();
              api?.listSkills?.().then((list) => {
                if (Array.isArray(list)) setLocalSkills(list);
              }).catch(() => {});
            }}
            onChange={(event) =>
              handleDraftChange(
                event.target.value,
                event.target.selectionStart || event.target.value.length
              )
            }
            onSelect={(event) => {
              const target = event.currentTarget;
              updateCursorTriggers(target.value, target.selectionStart || target.value.length);
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={
              running
                ? composerNarrow
                  ? "Steer the running agent…"
                  : "Steer the running agent… (Enter to inject guidance)"
                : (() => {
                    const pillObj = CODE_ACTION_PILLS.find((p) => p.id === activeCodePill);
                    if (pillObj) return composerNarrow ? pillObj.compactPlaceholder : pillObj.placeholder;
                    if (messages.length) {
                      return composerNarrow
                        ? "Ask for follow-up changes…"
                        : "Ask for follow-up changes… (@ files, / commands)";
                    }
                    return composerNarrow
                      ? "Describe a task, bug, or feature…"
                      : "Describe a task, bug, or feature… (@ files, / commands, Ctrl+V images)";
                  })()
            }
          />
          <div className="code-composer-toolbar">
            <div className="code-composer-tools-group">
              <div className="composer-more-wrap">
                <button
                  ref={composerMenuBtnRef}
                  type="button"
                  className={`code-attach-btn${showComposerMenu ? " active" : ""}`}
                  onClick={() => {
                    const rect = composerMenuBtnRef.current?.getBoundingClientRect();
                    if (rect) {
                      setComposerMenuPos({
                        bottom: Math.max(16, window.innerHeight - rect.top + 8),
                        left: Math.max(12, Math.min(rect.left, window.innerWidth - 275)),
                      });
                    }
                    setShowComposerMenu((v) => !v);
                  }}
                  title="Attach context (Current file, Git diff, files, images)"
                  aria-label="Attach context"
                >
                  <Plus size={15} />
                </button>
                {showComposerMenu && typeof document !== "undefined" && createPortal(
                  <div
                    className="home-plus-menu-popover composer-plus-menu"
                    style={{ bottom: `${composerMenuPos.bottom}px`, left: `${composerMenuPos.left}px` }}
                    role="menu"
                  >
                    <button
                      type="button"
                      className="home-plus-menu-item"
                      disabled={!activeFile}
                      onClick={() => {
                        setShowComposerMenu(false);
                        onAttachFile();
                      }}
                    >
                      <FileCode2 size={14} />
                      <span>Attach current file{activeFile ? ` (${activeFile.split("/").pop()})` : ""}</span>
                    </button>
                    <button
                      type="button"
                      className="home-plus-menu-item"
                      onClick={() => {
                        setShowComposerMenu(false);
                        onAttachDiff();
                      }}
                    >
                      <GitBranch size={14} />
                      <span>Attach Git diff</span>
                    </button>
                    <button
                      type="button"
                      className="home-plus-menu-item"
                      onClick={() => {
                        imageInputRef.current?.click();
                        setShowComposerMenu(false);
                      }}
                    >
                      <Paperclip size={14} />
                      <span>Attach file (image, PDF, Word, Excel, …)</span>
                    </button>
                  </div>,
                  document.body
                )}
              </div>
              <div className="code-mode-segmented mode-select" role="radiogroup" aria-label="Execution autonomy mode">
                {([
                  { id: "Plan", icon: <Compass size={12} />, hint: "Plan mode — design architecture & step-by-step plan before editing" },
                  { id: "Ask", icon: <MessageSquare size={12} />, hint: "Ask mode — read-only codebase Q&A and explanations" },
                  { id: "Auto", icon: <Zap size={12} />, hint: "Auto mode — autonomous coding with standard command safety checks" },
                  { id: "Full", icon: <Flame size={12} />, hint: "Full Access — every command runs without approval prompts (destructive guardrails still enforced)" },
                ] as const).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={mode === item.id}
                    aria-label={item.id}
                    className={`mode-pill-btn ${mode === item.id ? "active" : ""} mode-${item.id.toLowerCase()}`}
                    onClick={() => setMode(item.id)}
                    title={item.hint}
                  >
                    <span className="mode-pill-icon">{item.icon}</span>
                    <span>{item.id}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="code-composer-right">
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
              {running && (
                <TaskTimerBadge startedAt={activeRunStartedAt} running={true} variant="composer" />
              )}
              {running && onSteer && draft.trim() && (
                <button
                  type="button"
                  className="composer-steer-btn"
                  onClick={() => {
                    onSteer(draft.trim());
                    setDraft("");
                  }}
                  title="Send live steering guidance to the running agent (Enter)"
                >
                  <ArrowUp size={13} />
                  <span>Steer</span>
                </button>
              )}
              <button
                type="button"
                className={`code-send-btn composer-send-btn ${running ? "composer-stop-btn" : ""}`}
                disabled={!running && !draft.trim() && attachments.length === 0}
                onClick={running ? onStop : () => {
                  const pillObj = CODE_ACTION_PILLS.find((p) => p.id === activeCodePill);
                  if (pillObj && draft.trim() && !draft.startsWith(pillObj.prefix)) {
                    handleSendMessage(`${pillObj.prefix}${draft.trim()}`);
                  } else {
                    handleSendMessage();
                  }
                  setActiveCodePill(null);
                }}
                title={running ? "Stop agent execution" : "Send message (Enter)"}
              >
                {running ? <Square size={12} fill="currentColor" /> : <ArrowUp size={15} />}
              </button>
            </div>
          </div>
        </div>
        <div className="code-quick-rail">
          {CODE_ACTION_PILLS.map((pill) => (
            <button
              key={pill.id}
              type="button"
              className={`code-quick-chip ${activeCodePill === pill.id ? "active" : ""}`}
              onClick={() => {
                setActiveCodePill((curr) => (curr === pill.id ? null : pill.id));
                textareaRef.current?.focus();
              }}
              title={pill.placeholder}
            >
              {pill.icon}
              <span>{pill.label}</span>
            </button>
          ))}
          {worktreeStatus?.isGit && !worktreeStatus.worktree && onToggleIsolateWorktree && (
            <button
              type="button"
              className={`code-quick-chip ${isolateWorktree ? "worktree-active" : ""}`}
              onClick={() => onToggleIsolateWorktree(!isolateWorktree)}
              title="Automatically isolate new runs in a separate Git worktree branch"
            >
              <GitBranch size={13} />
              <span>{isolateWorktree ? "Worktree: Auto-Isolate ✓" : "Worktree: Shared"}</span>
            </button>
          )}
          {activeSessionId && worktreeStatus?.isGit && !worktreeStatus.worktree && onCreateWorktree && (
            <button
              type="button"
              className="code-quick-chip"
              onClick={onCreateWorktree}
              title="Create an isolated git worktree branch for this coding session"
            >
              <GitBranch size={13} />
              <span>Isolate in Worktree</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
