import React, { useEffect, useId, useMemo, useState } from "react";
import { Activity, Gauge, PieChart, Sparkles } from "lucide-react";
import type {
  AgentContextUsageSnapshot,
  AgentUsage,
  ProviderConfig,
  ProviderDefinition,
  SessionRecord,
} from "../../types.js";
import {
  computeCompactionThreshold,
  formatTokenCount,
  resolveMeterContextWindow,
} from "../../utils/modelEfforts.js";
import {
  buildContextBreakdown,
  buildContextTimeline,
  sampleTimeline,
} from "../../utils/contextPanel.js";

export type ContextPanelProps = {
  contextUsage?: AgentContextUsageSnapshot | null;
  sessionUsage?: AgentUsage | null;
  activeSession?: SessionRecord | null;
  activeSessionId?: string;
  providerId?: string;
  model?: string;
  providers?: ProviderConfig[];
  definitions?: ProviderDefinition[];
  running?: boolean;
  onCompacted?: () => void | Promise<void>;
};

type ChartPoint = {
  key: string;
  usedTokens: number;
  createdAt?: string;
  x: number;
  y: number;
};

const CHART_WIDTH = 360;
const CHART_HEIGHT = 108;
const CHART_PAD = { top: 12, right: 8, bottom: 12, left: 8 };

function formatClock(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function ContextPanel({
  contextUsage,
  sessionUsage,
  activeSession,
  activeSessionId,
  providerId,
  model,
  providers = [],
  definitions = [],
  running = false,
  onCompacted,
}: ContextPanelProps) {
  const [detectedContext, setDetectedContext] = useState<{ contextWindow?: number } | null>(null);
  const [isCompacting, setIsCompacting] = useState(false);
  const [compactNotice, setCompactNotice] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const gradientId = `ctxp-area-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const effectiveModel =
    (model || "").trim() || contextUsage?.model || activeSession?.model?.model || "";
  const effectiveProviderId =
    (providerId || "").trim() || contextUsage?.providerId || activeSession?.model?.providerId || "";
  const provider = providers.find((item) => item.id === effectiveProviderId);
  const definition = definitions.find((item) => item.id === (provider?.provider || effectiveProviderId));
  const modelBasename = effectiveModel.includes("/")
    ? effectiveModel.split("/").pop() || effectiveModel
    : effectiveModel;

  const savedContextWindow =
    provider?.modelContextWindows?.[effectiveModel] ??
    provider?.modelContextWindows?.[modelBasename];

  useEffect(() => {
    setCompactNotice(null);
  }, [activeSessionId]);

  useEffect(() => {
    setDetectedContext(null);
    if (!effectiveProviderId || !effectiveModel || savedContextWindow !== undefined) return;
    const api = typeof window !== "undefined" ? window.nexus : undefined;
    if (typeof api?.detectProviderModelContext !== "function") return;
    let cancelled = false;
    void api
      .detectProviderModelContext(effectiveProviderId, effectiveModel)
      .then((res) => {
        if (!cancelled && res?.contextWindow) {
          setDetectedContext({ contextWindow: res.contextWindow });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [effectiveProviderId, effectiveModel, savedContextWindow]);

  const contextWindow = resolveMeterContextWindow({
    providerId: effectiveProviderId,
    model: effectiveModel,
    providerConfig: provider,
    providerDef: definition,
    detectedContextWindow: detectedContext?.contextWindow,
    contextUsage: contextUsage || undefined,
  });

  const usedTokens =
    contextUsage?.usedTokens ||
    contextUsage?.inputTokens ||
    contextUsage?.totalTokens ||
    sessionUsage?.inputTokens ||
    sessionUsage?.totalTokens ||
    0;
  const pct =
    contextWindow > 0 ? Math.min(100, Math.max(0, (usedTokens / contextWindow) * 100)) : 0;
  const pctLabel = pct >= 10 || pct === 0 ? `${Math.round(pct)}` : pct.toFixed(1);

  const compactionThreshold = computeCompactionThreshold(contextWindow);
  const thresholdPct =
    contextWindow > 0
      ? Math.min(95, Math.max(5, (compactionThreshold / contextWindow) * 100))
      : 85;
  const headroom = Math.max(0, compactionThreshold - usedTokens);

  const isNearThreshold = usedTokens >= compactionThreshold * 0.85;
  const isAtThreshold = usedTokens >= compactionThreshold;
  let statusTone: "normal" | "warning" | "critical" = "normal";
  if (isAtThreshold || pct >= 90) statusTone = "critical";
  else if (isNearThreshold || pct >= 70) statusTone = "warning";

  const cacheInput = contextUsage?.cacheInputTokens ?? sessionUsage?.inputTokens ?? 0;
  const cacheRead = contextUsage?.cacheReadTokens ?? sessionUsage?.cacheReadTokens ?? 0;
  const cacheCreation = contextUsage?.cacheCreationTokens ?? sessionUsage?.cacheCreationTokens ?? 0;
  const hasCacheData = cacheInput > 0;
  const cacheRate = hasCacheData
    ? Math.min(100, Math.max(0, (cacheRead / cacheInput) * 100))
    : 0;
  const cacheRateLabel = hasCacheData
    ? `${cacheRate.toFixed(cacheRate >= 10 ? 0 : 1)}%`
    : "—";
  const readShare = hasCacheData ? Math.min(100, Math.max(0, (cacheRead / cacheInput) * 100)) : 0;
  const creationShare = hasCacheData
    ? Math.min(100 - readShare, Math.max(0, (cacheCreation / cacheInput) * 100))
    : 0;
  const freshShare = Math.max(0, 100 - readShare - creationShare);

  const breakdownRows = useMemo(
    () => buildContextBreakdown(contextUsage?.breakdown),
    [contextUsage?.breakdown],
  );
  const breakdownTotal = useMemo(
    () => breakdownRows.reduce((sum, row) => sum + row.tokens, 0),
    [breakdownRows],
  );

  const timeline = useMemo(
    () => sampleTimeline(buildContextTimeline(activeSession?.messages, { usedTokens }), 64),
    [activeSession?.messages, usedTokens],
  );
  const chartPoints = useMemo<ChartPoint[]>(() => {
    const maxUsed = timeline.reduce((max, point) => Math.max(max, point.usedTokens), 0);
    const yMax = Math.max(1, maxUsed * 1.12);
    const innerWidth = CHART_WIDTH - CHART_PAD.left - CHART_PAD.right;
    const innerHeight = CHART_HEIGHT - CHART_PAD.top - CHART_PAD.bottom;
    return timeline.map((point, index) => {
      const x =
        timeline.length <= 1
          ? CHART_PAD.left + innerWidth / 2
          : CHART_PAD.left + (index / (timeline.length - 1)) * innerWidth;
      const ratio = Math.min(1, Math.max(0, point.usedTokens / yMax));
      const y = CHART_PAD.top + innerHeight - ratio * innerHeight;
      return { ...point, x, y };
    });
  }, [timeline]);

  const { linePath, areaPath } = useMemo(() => {
    if (chartPoints.length === 0) return { linePath: "", areaPath: "" };
    let line = `M ${chartPoints[0].x.toFixed(2)} ${chartPoints[0].y.toFixed(2)}`;
    for (let i = 1; i < chartPoints.length; i++) {
      const prev = chartPoints[i - 1];
      const curr = chartPoints[i];
      const midX = (prev.x + curr.x) / 2;
      line += ` C ${midX.toFixed(2)} ${prev.y.toFixed(2)}, ${midX.toFixed(2)} ${curr.y.toFixed(2)}, ${curr.x.toFixed(2)} ${curr.y.toFixed(2)}`;
    }
    const bottom = CHART_HEIGHT - CHART_PAD.bottom;
    const last = chartPoints[chartPoints.length - 1];
    const area = `${line} L ${last.x.toFixed(2)} ${bottom.toFixed(2)} L ${chartPoints[0].x.toFixed(2)} ${bottom.toFixed(2)} Z`;
    return { linePath: line, areaPath: area };
  }, [chartPoints]);

  const addedDelta =
    timeline.length >= 2 ? timeline[timeline.length - 1].usedTokens - timeline[0].usedTokens : 0;
  const deltaLabel =
    timeline.length < 2
      ? null
      : addedDelta > 0
        ? `+${formatTokenCount(addedDelta)}`
        : addedDelta < 0
          ? `-${formatTokenCount(Math.abs(addedDelta))}`
          : "No change";
  const firstTime = formatClock(timeline[0]?.createdAt) || "Start";
  const lastTime =
    timeline.length > 1
      ? formatClock(timeline[timeline.length - 1]?.createdAt) || "Now"
      : "Now";

  const canCompact =
    Boolean(activeSessionId) && !running && !isCompacting && usedTokens >= 1000;
  const compactTitle = !activeSessionId
    ? "No active session to compact"
    : running
      ? "Wait for the active run to finish before compacting context"
      : usedTokens < 1000
        ? "Session is fresh — compaction is not needed yet"
        : "Compact retained context now";

  const handleCompactNow = async () => {
    const api = typeof window !== "undefined" ? window.nexus : undefined;
    if (!api?.compactSession || !activeSessionId) return;
    setIsCompacting(true);
    setCompactNotice(null);
    try {
      const res = await api.compactSession({ sessionId: activeSessionId });
      if (res?.freedTokens) {
        setCompactNotice({ tone: "ok", text: `Freed ${formatTokenCount(res.freedTokens)} tokens` });
      } else if (res?.notice) {
        setCompactNotice({ tone: "ok", text: res.notice });
      } else {
        setCompactNotice({ tone: "ok", text: "Context compacted." });
      }
      try {
        await onCompacted?.();
      } catch {
        /* refresh is best-effort */
      }
    } catch (err) {
      setCompactNotice({
        tone: "error",
        text: err instanceof Error ? err.message : "Compaction failed",
      });
    } finally {
      setIsCompacting(false);
    }
  };

  const statusPill =
    statusTone === "critical" ? (
      <span className="ctxp-status-pill is-critical">Compaction due</span>
    ) : statusTone === "warning" ? (
      <span className="ctxp-status-pill is-warning">Near checkpoint</span>
    ) : null;

  return (
    <div
      className={`ctxp ctxp-tone-${statusTone}`}
      role="region"
      aria-label={`Context window ${formatTokenCount(contextWindow)}`}
    >
      <header className="ctxp-header">
        <div className="ctxp-heading">
          <span className="ctxp-heading-icon" aria-hidden="true">
            <Gauge size={15} />
          </span>
          <div className="ctxp-heading-text">
            <h2 className="ctxp-title">Context</h2>
            <span className="ctxp-model" title={effectiveModel || undefined}>
              {modelBasename || "No model selected"}
            </span>
          </div>
        </div>
        {statusPill}
      </header>

      <div className="ctxp-scroll">
        <section
          className="ctxp-hero"
          aria-label="Context used"
          title={`${usedTokens.toLocaleString()} / ${contextWindow.toLocaleString()} tokens (${pct.toFixed(1)}%)`}
        >
          <div className="ctxp-hero-top">
            <div className="ctxp-hero-pct">
              {pctLabel}
              <span className="ctxp-hero-pct-unit">%</span>
            </div>
            <div className="ctxp-hero-tokens">
              <div className="ctxp-hero-token-main">
                <strong>{formatTokenCount(usedTokens)}</strong>
                <span className="ctxp-hero-slash">/</span>
                <span>{formatTokenCount(contextWindow)}</span>
                <span className="ctxp-hero-tokens-unit">tokens</span>
              </div>
              <div className="ctxp-hero-caption">Context used</div>
            </div>
          </div>

          <div
            className="ctxp-bar"
            role="img"
            aria-label={`Context used: ${pct.toFixed(1)}% of ${formatTokenCount(contextWindow)} tokens. Checkpoint at ${Math.round(thresholdPct)}%`}
          >
            <div
              className="ctxp-bar-fill"
              style={{ width: `${usedTokens > 0 ? Math.max(pct, 2) : 0}%` }}
            />
            <div
              className="ctxp-bar-checkpoint"
              style={{ left: `${thresholdPct}%` }}
              title={`Checkpoint · auto-compact at ${formatTokenCount(compactionThreshold)} tokens (${Math.round(thresholdPct)}%)`}
            />
          </div>
          <div className="ctxp-bar-footer">
            <span className="ctxp-bar-footer-label">
              Checkpoint · {Math.round(thresholdPct)}%
            </span>
            <span
              title={`${headroom.toLocaleString()} tokens remaining before auto-compaction triggers`}
            >
              {headroom > 0 ? `${formatTokenCount(headroom)} headroom` : "Compaction due"}
            </span>
          </div>
        </section>

        <section className="ctxp-card ctxp-chart-card" aria-label="Context added over time">
          <div className="ctxp-section-head">
            <span className="ctxp-section-label">
              <Activity size={13} aria-hidden="true" />
              Added over time
            </span>
            {deltaLabel && (
              <span className={`ctxp-delta ${addedDelta < 0 ? "is-down" : ""}`}>{deltaLabel}</span>
            )}
          </div>

          {chartPoints.length > 0 ? (
            <>
              <svg
                className="ctxp-chart"
                viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
                role="img"
                aria-label={`Context usage over ${timeline.length} checkpoint${timeline.length === 1 ? "" : "s"}`}
              >
                <defs>
                  <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" className="ctxp-chart-stop-start" />
                    <stop offset="100%" className="ctxp-chart-stop-end" />
                  </linearGradient>
                </defs>
                {[0.25, 0.5, 0.75, 1].map((ratio) => {
                  const y = CHART_PAD.top + (CHART_HEIGHT - CHART_PAD.top - CHART_PAD.bottom) * (1 - ratio);
                  return (
                    <line
                      key={ratio}
                      className="ctxp-chart-grid"
                      x1={CHART_PAD.left}
                      x2={CHART_WIDTH - CHART_PAD.right}
                      y1={y}
                      y2={y}
                    />
                  );
                })}
                {chartPoints.length >= 2 && (
                  <path d={areaPath} fill={`url(#${gradientId})`} className="ctxp-chart-area" />
                )}
                <path d={linePath} className="ctxp-chart-line" />
                {chartPoints.length <= 24 ? (
                  chartPoints.map((point, index) => (
                    <circle
                      key={point.key}
                      cx={point.x}
                      cy={point.y}
                      r={index === chartPoints.length - 1 ? 3.2 : 2.2}
                      className={`ctxp-chart-dot ${index === chartPoints.length - 1 ? "is-last" : ""}`}
                    >
                      <title>
                        {`${formatTokenCount(point.usedTokens)} tokens${point.createdAt ? ` · ${formatClock(point.createdAt)}` : ""}`}
                      </title>
                    </circle>
                  ))
                ) : (
                  (() => {
                    const last = chartPoints[chartPoints.length - 1];
                    return (
                      <circle cx={last.x} cy={last.y} r={3.2} className="ctxp-chart-dot is-last">
                        <title>{`${formatTokenCount(last.usedTokens)} tokens`}</title>
                      </circle>
                    );
                  })()
                )}
              </svg>
              <div className="ctxp-chart-axis">
                <span>{firstTime}</span>
                <span>{timeline.length === 1 ? "1 checkpoint" : `${timeline.length} checkpoints`}</span>
                <span>{lastTime}</span>
              </div>
              {chartPoints.length === 1 && (
                <p className="ctxp-chart-hint">
                  Context added over time will fill in as the session runs.
                </p>
              )}
            </>
          ) : (
            <div className="ctxp-empty-inline">
              No context checkpoints yet. Send a message to start tracking growth.
            </div>
          )}
        </section>

        <section className="ctxp-card ctxp-cache-card" aria-label="Cache hit success">
          <div className="ctxp-section-head">
            <span className="ctxp-section-label">Cache hit success</span>
            <span className={`ctxp-cache-rate ${hasCacheData && cacheRate > 0 ? "has-hits" : ""}`}>
              {cacheRateLabel}
            </span>
          </div>
          <div
            className="ctxp-cache-bar"
            aria-hidden="true"
            title={
              hasCacheData
                ? `${formatTokenCount(cacheRead)} cached of ${formatTokenCount(cacheInput)} input tokens`
                : "No prompt-cache data reported yet"
            }
          >
            {readShare > 0 && (
              <span className="ctxp-cache-seg is-read" style={{ width: `${readShare}%` }} />
            )}
            {creationShare > 0 && (
              <span className="ctxp-cache-seg is-create" style={{ width: `${creationShare}%` }} />
            )}
            {hasCacheData && freshShare > 0 && (
              <span className="ctxp-cache-seg is-fresh" style={{ width: `${freshShare}%` }} />
            )}
          </div>
          <div className="ctxp-cache-meta">
            {hasCacheData ? (
              <>
                <span className="ctxp-cache-meta-item">
                  <i className="ctxp-cache-dot is-read" />
                  {formatTokenCount(cacheRead)} cached
                </span>
                {cacheCreation > 0 && (
                  <span className="ctxp-cache-meta-item">
                    <i className="ctxp-cache-dot is-create" />
                    {formatTokenCount(cacheCreation)} written
                  </span>
                )}
                <span className="ctxp-cache-meta-item ctxp-cache-meta-dim">
                  of {formatTokenCount(cacheInput)} input
                </span>
              </>
            ) : (
              <span className="ctxp-cache-meta-dim">No prompt-cache data reported yet</span>
            )}
          </div>
        </section>

        <section className="ctxp-card ctxp-breakdown-card" aria-label="Context breakdown">
          <div className="ctxp-section-head">
            <span className="ctxp-section-label">
              <PieChart size={13} aria-hidden="true" />
              Context breakdown
            </span>
            {breakdownTotal > 0 && (
              <span className="ctxp-section-value">{formatTokenCount(breakdownTotal)}</span>
            )}
          </div>
          {breakdownRows.length > 0 ? (
            <>
              <div className="ctxp-stack" aria-hidden="true">
                {breakdownRows.map((row) => (
                  <span
                    key={row.label}
                    data-tone={row.tone}
                    className="ctxp-stack-seg"
                    style={{ width: `${row.percent}%` }}
                    title={`${row.label} · ${formatTokenCount(row.tokens)}`}
                  />
                ))}
              </div>
              <div className="ctxp-breakdown-list">
                {breakdownRows.map((row) => (
                  <div
                    key={row.label}
                    className="ctxp-breakdown-row"
                    title={`${row.description} — ~${row.tokens.toLocaleString()} tokens`}
                  >
                    <span className="ctxp-dot" data-tone={row.tone} />
                    <span className="ctxp-breakdown-label">{row.label}</span>
                    <span className="ctxp-breakdown-tokens">{formatTokenCount(row.tokens)}</span>
                    <span className="ctxp-breakdown-pct">
                      {row.percent.toFixed(row.percent >= 10 ? 0 : 1)}%
                    </span>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="ctxp-empty-inline">
              A category breakdown appears after the agent starts a run.
            </div>
          )}
        </section>

        <section className="ctxp-actions" aria-label="Context actions">
          <button
            type="button"
            className="ctxp-compact-btn"
            disabled={!canCompact}
            onClick={() => void handleCompactNow()}
            title={compactTitle}
          >
            <Sparkles size={12} aria-hidden="true" />
            {isCompacting ? "Compacting…" : "Compact context"}
          </button>
          {compactNotice && (
            <div
              className={`ctxp-notice ${compactNotice.tone === "error" ? "is-error" : "is-ok"}`}
              role="status"
            >
              {compactNotice.text}
            </div>
          )}
          <p className="ctxp-footnote">
            Auto-compacts at the checkpoint before the context window fills.
          </p>
        </section>
      </div>
    </div>
  );
}

export default ContextPanel;
