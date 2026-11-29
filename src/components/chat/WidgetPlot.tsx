import React, { useMemo, useState } from "react";
import { Copy } from "lucide-react";
import { computePlotSeries, plotToCsv, type WidgetPlot } from "../../utils/widget-blocks.js";
import { WIDGET_SERIES_COLORS } from "./WidgetChart.js";

function formatTick(value: number): string {
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 1_000_000) return `${Math.round((value / 1_000_000) * 10) / 10}M`;
  if (abs >= 1_000) return `${Math.round((value / 1_000) * 10) / 10}k`;
  if (abs < 0.01) return value.toExponential(1);
  return String(Math.round(value * 100) / 100);
}

/**
 * Interactive continuous mathematical function plotter inside ` ```widget `.
 * Evaluates sampled curves dynamically when sliders move and exposes a hover
 * crosshair readout of `(x, y)` values without leaving the card.
 */
export function WidgetPlotView({
  plot,
  values,
  onCopyCsv,
}: {
  plot: WidgetPlot;
  values: Record<string, number>;
  onCopyCsv?: (csv: string) => void;
}) {
  const curves = useMemo(() => computePlotSeries(plot, values), [plot, values]);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (!curves.length) return null;

  const width = 460;
  const height = 210;
  const pad = { top: 14, right: 16, bottom: 28, left: 46 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  let yMin = Infinity;
  let yMax = -Infinity;
  for (const curve of curves) {
    for (const pt of curve.points) {
      if (pt.y < yMin) yMin = pt.y;
      if (pt.y > yMax) yMax = pt.y;
    }
  }
  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) return null;
  if (Math.abs(yMax - yMin) < 1e-9) {
    yMin -= 1;
    yMax += 1;
  } else {
    const margin = (yMax - yMin) * 0.08;
    yMin -= margin;
    yMax += margin;
  }

  const xSpan = Math.max(1e-9, plot.to - plot.from);
  const ySpan = Math.max(1e-9, yMax - yMin);
  const mapX = (x: number) => pad.left + ((x - plot.from) / xSpan) * innerW;
  const mapY = (y: number) => pad.top + innerH - ((y - yMin) / ySpan) * innerH;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => yMin + ySpan * t);
  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => plot.from + xSpan * t);

  const primaryPoints = curves[0].points;
  const hoveredX =
    hoverIdx !== null && primaryPoints[hoverIdx] ? primaryPoints[hoverIdx].x : null;

  const handleMouseMove = (event: React.MouseEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const relX = ((event.clientX - rect.left) / rect.width) * width;
    const norm = Math.max(0, Math.min(1, (relX - pad.left) / innerW));
    const idx = Math.round(norm * (primaryPoints.length - 1));
    setHoverIdx(Math.max(0, Math.min(primaryPoints.length - 1, idx)));
  };

  return (
    <div className="widget-chart widget-plot">
      <div className="widget-chart-head">
        <span className="widget-chart-title">{plot.title || "Function plot"}</span>
        {onCopyCsv && (
          <button
            type="button"
            className="rich-chart-btn"
            title="Copy sampled points as CSV"
            onClick={() => onCopyCsv(plotToCsv(plot, values))}
          >
            <Copy size={11} />
          </button>
        )}
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="widget-chart-svg"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverIdx(null)}
        role="img"
        aria-label={plot.title || "Function plot"}
      >
        {yTicks.map((tick, i) => {
          const yPos = mapY(tick);
          return (
            <g key={`y-${i}`}>
              <line x1={pad.left} y1={yPos} x2={width - pad.right} y2={yPos} stroke="rgba(148,163,184,0.16)" strokeWidth="1" />
              <text x={pad.left - 6} y={yPos + 3} textAnchor="end" className="widget-chart-tick">
                {formatTick(tick)}
              </text>
            </g>
          );
        })}

        {yMin <= 0 && yMax >= 0 && (
          <line
            x1={pad.left}
            y1={mapY(0)}
            x2={width - pad.right}
            y2={mapY(0)}
            stroke="rgba(148,163,184,0.38)"
            strokeDasharray="3 3"
            strokeWidth="1"
          />
        )}

        {xTicks.map((tick, i) => {
          const xPos = mapX(tick);
          return (
            <g key={`x-${i}`}>
              <line x1={xPos} y1={pad.top} x2={xPos} y2={pad.top + innerH} stroke="rgba(148,163,184,0.1)" strokeWidth="1" />
              <text x={xPos} y={height - 10} textAnchor="middle" className="widget-chart-tick">
                {formatTick(tick)}
              </text>
            </g>
          );
        })}

        {curves.map((curve, idx) => {
          const d = curve.points
            .map((pt, pIdx) => `${pIdx === 0 ? "M" : "L"} ${mapX(pt.x).toFixed(2)} ${mapY(pt.y).toFixed(2)}`)
            .join(" ");
          const color = WIDGET_SERIES_COLORS[idx % WIDGET_SERIES_COLORS.length];
          return <path key={curve.name || idx} d={d} fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />;
        })}

        {hoveredX !== null && (
          <g>
            <line
              x1={mapX(hoveredX)}
              y1={pad.top}
              x2={mapX(hoveredX)}
              y2={pad.top + innerH}
              stroke="var(--nexus-green, #34d399)"
              strokeDasharray="3 2"
              strokeWidth="1"
            />
            {curves.map((curve, idx) => {
              const pt = curve.points[hoverIdx!];
              if (!pt) return null;
              return (
                <circle
                  key={`pt-${idx}`}
                  cx={mapX(pt.x)}
                  cy={mapY(pt.y)}
                  r="4"
                  fill={WIDGET_SERIES_COLORS[idx % WIDGET_SERIES_COLORS.length]}
                  stroke="var(--panel, #0d1219)"
                  strokeWidth="1.5"
                />
              );
            })}
          </g>
        )}
      </svg>

      <div className="widget-plot-meta">
        <div className="widget-legend widget-legend-row">
          {curves.map((curve, idx) => (
            <span key={curve.name || idx} className="widget-legend-item">
              <i style={{ background: WIDGET_SERIES_COLORS[idx % WIDGET_SERIES_COLORS.length] }} />
              {curve.name || `Curve ${idx + 1}`}
            </span>
          ))}
        </div>
        {hoveredX !== null && (
          <div className="widget-plot-readout">
            <span>{plot.variable} = {formatTick(hoveredX)}</span>
            {curves.map((curve, idx) => {
              const pt = curve.points[hoverIdx!];
              if (!pt) return null;
              return (
                <span key={idx} style={{ color: WIDGET_SERIES_COLORS[idx % WIDGET_SERIES_COLORS.length] }}>
                  {curve.name || `y${idx + 1}`} = {formatTick(pt.y)}
                </span>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
