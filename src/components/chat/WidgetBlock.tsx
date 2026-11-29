import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  Maximize2,
  MessageCirclePlus,
  RotateCcw,
  SlidersHorizontal,
  Trophy,
} from "lucide-react";
import {
  computeTone,
  computeTableRows,
  conditionHolds,
  evalFormula,
  formatWidgetValue,
  interpolatePrompt,
  parseWidget,
} from "../../utils/widget-blocks.js";
import { clearWidgetState, loadWidgetState, saveWidgetState } from "../../utils/widget-state.js";

import { WidgetChartView } from "./WidgetChart.js";
import { WidgetPlotView } from "./WidgetPlot.js";
import { openVisualFullscreen } from "../common/VisualFullscreen.js";

type PersistedWidgetPayload = {
  values?: Record<string, number>;
  checked?: Record<string, boolean>;
  activeTab?: number;
  quizAnswers?: Record<number, number>;
  flashIndex?: number;
  flashFlipped?: boolean;
};

/**
 * Interactive widget block — the "Intelligent UI" surface for Home and
 * Notebook answers: sliders/toggles/segmented controls drive formula-computed
 * stat cards, gauges, continuous function plots, multi-series charts, dynamic
 * tables, tabs, checklists, sortable comparisons, quizzes, flashcards, and
 * clickable action cards — with per-thread state persistence.
 */
export function WidgetBlock({
  source,
  persistKey,
  streaming = false,
}: {
  source: string;
  persistKey?: string;
  streaming?: boolean;
}) {
  const widgetUid = useId();
  const spec = useMemo(() => parseWidget(source), [source]);
  const defaults = useMemo(
    () => Object.fromEntries((spec?.inputs || []).map((input) => [input.name, input.value])),
    [spec]
  );

  const initialPersisted = useMemo(
    () => (!streaming && persistKey ? loadWidgetState<PersistedWidgetPayload>(persistKey) : null),
    // Hydrate once per persistKey mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [persistKey]
  );

  const [values, setValues] = useState<Record<string, number>>(() => ({
    ...defaults,
    ...(initialPersisted?.values || {}),
  }));
  const [checked, setChecked] = useState<Record<string, boolean>>(() => ({
    ...(initialPersisted?.checked || {}),
  }));
  const [activeTab, setActiveTab] = useState<number>(() =>
    typeof initialPersisted?.activeTab === "number" ? initialPersisted.activeTab : 0
  );
  const [quizAnswers, setQuizAnswers] = useState<Record<number, number>>(() => ({
    ...(initialPersisted?.quizAnswers || {}),
  }));
  const [flashIndex, setFlashIndex] = useState<number>(() =>
    typeof initialPersisted?.flashIndex === "number" ? initialPersisted.flashIndex : 0
  );
  const [flashFlipped, setFlashFlipped] = useState<boolean>(() => Boolean(initialPersisted?.flashFlipped));
  const [compareFilter, setCompareFilter] = useState<string>("");
  const [compareSort, setCompareSort] = useState<{ colIdx: number; asc: boolean } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const touchedInputsRef = useRef<Set<string>>(new Set());
  const skipFirstSaveRef = useRef(true);

  // Merge newly parsed default input keys while streaming arrives without
  // clobbering sliders the user already moved.
  useEffect(() => {
    setValues((current) => {
      let changed = false;
      const next = { ...current };
      for (const [k, v] of Object.entries(defaults)) {
        if (!(k in next) && !touchedInputsRef.current.has(k)) {
          next[k] = v;
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [defaults]);

  useEffect(() => {
    if (skipFirstSaveRef.current) {
      skipFirstSaveRef.current = false;
      return;
    }
    if (streaming || !persistKey) return;
    saveWidgetState(persistKey, {
      values,
      checked,
      activeTab,
      quizAnswers,
      flashIndex,
      flashFlipped,
    } satisfies PersistedWidgetPayload);
  }, [streaming, persistKey, values, checked, activeTab, quizAnswers, flashIndex, flashFlipped]);

  if (!spec) {
    return <pre className="rich-mermaid-fallback"><code>{source}</code></pre>;
  }

  const setValue = (name: string, value: number) => {
    touchedInputsRef.current.add(name);
    setValues((current) => ({ ...current, [name]: value }));
  };

  const resetAll = () => {
    touchedInputsRef.current.clear();
    setValues(defaults);
    setChecked({});
    setActiveTab(0);
    setQuizAnswers({});
    setFlashIndex(0);
    setFlashFlipped(false);
    setCompareFilter("");
    setCompareSort(null);
    clearWidgetState(persistKey);
  };

  const copyText = (text: string, label: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(label);
      setTimeout(() => setCopied(null), 1600);
    }).catch(() => {});
  };

  const askPrompt = (rawPrompt: string) => {
    const prompt = interpolatePrompt(rawPrompt, values).trim();
    if (!prompt) return;
    window.dispatchEvent(new CustomEvent("nexus:widget-ask", { detail: prompt }));
  };

  const runAction = (index: number) => {
    const action = spec.actions[index];
    if (!action) return;
    if (action.kind === "copy") {
      const value = evalFormula(action.expr, values);
      if (Number.isFinite(value)) copyText(String(value), action.label);
    } else if (action.kind === "link") {
      // https-only; the app shell blocks non-http(s) window.open targets.
      window.open(action.url, "_blank", "noopener,noreferrer");
    } else if (action.kind === "ask") {
      askPrompt(action.prompt);
    }
  };

  const isItemChecked = (listIdx: number, itemIdx: number, defaultDone: boolean) => {
    const key = `${listIdx}:${itemIdx}`;
    return key in checked ? Boolean(checked[key]) : defaultDone;
  };

  const visibleStats = spec.stats.filter((stat) => conditionHolds(stat.when, values));
  const visibleGauges = spec.gauges.filter((gauge) => conditionHolds(gauge.when, values));
  const safeTabIdx = spec.tabs.length ? Math.min(Math.max(0, activeTab), spec.tabs.length - 1) : 0;
  const safeFlashIdx = spec.flashcards.length ? Math.min(Math.max(0, flashIndex), spec.flashcards.length - 1) : 0;

  const answeredQuizCount = spec.quiz.filter((_, idx) => idx in quizAnswers).length;
  const correctQuizCount = spec.quiz.filter((q, idx) => {
    const picked = quizAnswers[idx];
    return typeof picked === "number" && Boolean(q.choices[picked]?.correct);
  }).length;

  const hasInteractiveReset =
    spec.inputs.length > 0 ||
    spec.checklists.length > 0 ||
    spec.quiz.length > 0 ||
    spec.flashcards.length > 0 ||
    spec.tabs.length > 1;

  return (
    <div className="widget-block" role="group" aria-label={spec.title || "Interactive tool"}>
      {(spec.title || streaming) && (
        <div className="widget-head">
          <SlidersHorizontal size={13} />
          <span className="widget-title">{spec.title || "Interactive tool"}</span>
          {!streaming && (
            <button
              type="button"
              className="rich-chart-btn widget-fullscreen-btn"
              title="Open fullscreen with zoom (interactive)"
              onClick={(event) => {
                event.stopPropagation();
                openVisualFullscreen({ kind: "widget", source, title: spec.title || "Interactive tool" });
              }}
            >
              <Maximize2 size={11} />
            </button>
          )}
          <span className={`widget-badge${streaming ? " streaming" : ""}`}>
            {streaming ? "BUILDING…" : "INTERACTIVE"}
          </span>
        </div>
      )}

      {spec.inputs.length > 0 && (
        <div className="widget-inputs">
          {spec.inputs.map((input) => (
            <div key={input.name} className="widget-input-row">
              <label className="widget-input-label" htmlFor={`${widgetUid}-${input.name}`}>
                {input.label || input.name}
                {input.kind !== "toggle" && (
                  <span className="widget-input-value">
                    {input.optionLabels && input.options
                      ? input.optionLabels[input.options.indexOf(values[input.name])] ?? formatWidgetValue(values[input.name])
                      : formatWidgetValue(values[input.name])}
                  </span>
                )}
              </label>
              {input.kind === "slider" && (
                <input
                  id={`${widgetUid}-${input.name}`}
                  type="range"
                  min={input.min}
                  max={input.max}
                  step={input.step || (input.max! - input.min!) / 100}
                  value={values[input.name]}
                  onChange={(event) => setValue(input.name, Number(event.target.value))}
                />
              )}
              {input.kind === "number" && (
                <input
                  id={`${widgetUid}-${input.name}`}
                  type="number"
                  value={values[input.name]}
                  min={input.min}
                  max={input.max}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    if (Number.isFinite(next)) setValue(input.name, next);
                  }}
                />
              )}
              {input.kind === "select" && (
                <div className="widget-segmented" role="radiogroup" aria-label={input.label || input.name}>
                  {(input.options || []).map((option, optIdx) => (
                    <button
                      key={`${optIdx}-${String(option)}`}
                      type="button"
                      className={values[input.name] === option ? "active" : ""}
                      onClick={() => setValue(input.name, option)}
                    >
                      {input.optionLabels?.[optIdx] || option}
                    </button>
                  ))}
                </div>
              )}
              {input.kind === "toggle" && (
                <button
                  id={`${widgetUid}-${input.name}`}
                  type="button"
                  role="switch"
                  aria-checked={values[input.name] === 1}
                  className={`widget-toggle ${values[input.name] === 1 ? "on" : ""}`}
                  onClick={() => setValue(input.name, values[input.name] === 1 ? 0 : 1)}
                >
                  <span className="widget-toggle-knob" />
                  <span className="widget-toggle-state">{values[input.name] === 1 ? "ON" : "OFF"}</span>
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {spec.tabs.length > 0 && (
        <div className="widget-tabs">
          <div className="widget-tabs-bar" role="tablist">
            {spec.tabs.map((tab, idx) => (
              <button
                key={`${tab.label}-${idx}`}
                type="button"
                role="tab"
                aria-selected={safeTabIdx === idx}
                className={`widget-tab-btn${safeTabIdx === idx ? " active" : ""}`}
                onClick={() => setActiveTab(idx)}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <div className="widget-tab-panel" role="tabpanel">
            {spec.tabs[safeTabIdx]?.body}
          </div>
        </div>
      )}

      {visibleStats.length > 0 && (
        <div className="widget-stats">
          {visibleStats.map((stat) => {
            const value = evalFormula(stat.expr, values);
            return (
              <div key={stat.label} className={`widget-stat tone-${computeTone(stat.tone, value)}`}>
                <span className="widget-stat-label">{stat.label}</span>
                <span className="widget-stat-value">{formatWidgetValue(value, stat)}</span>
              </div>
            );
          })}
        </div>
      )}

      {visibleGauges.length > 0 && (
        <div className="widget-gauges">
          {visibleGauges.map((gauge) => {
            const value = evalFormula(gauge.expr, values);
            const max = evalFormula(gauge.max, values);
            const fraction = Number.isFinite(value) && Number.isFinite(max) && max > 0
              ? Math.min(1, Math.max(0, value / max))
              : Number.isFinite(value) && value < 0 ? 0 : 1;
            const tone = computeTone(gauge.tone, value);
            return (
              <div key={gauge.label} className={`widget-gauge tone-${tone}`}>
                <div className="widget-gauge-top">
                  <span className="widget-stat-label">{gauge.label}</span>
                  <span className="widget-stat-value">{formatWidgetValue(value, gauge)}</span>
                </div>
                <div className="widget-gauge-track">
                  <div className={`widget-gauge-fill tone-${tone}`} style={{ width: `${fraction * 100}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {spec.plots.map((plot, index) => (
        <WidgetPlotView
          key={`${plot.title}-${index}`}
          plot={plot}
          values={values}
          onCopyCsv={(csv) => copyText(csv, `plot-${index}`)}
        />
      ))}

      {spec.charts.map((chart, index) => (
        <WidgetChartView
          key={`${chart.title}-${index}`}
          chart={chart}
          values={values}
          onCopyCsv={(csv) => copyText(csv, `chart-${index}`)}
        />
      ))}

      {spec.cards.length > 0 && (
        <div className="widget-cards-grid">
          {spec.cards.map((card, index) =>
            card.ask ? (
              <button
                key={index}
                type="button"
                className="widget-smart-card widget-card-clickable"
                onClick={() => askPrompt(card.ask!)}
                title={card.ask}
              >
                <div className="widget-smart-card-head">
                  <strong>{card.title}</strong>
                  {card.badge ? (
                    <span className="widget-smart-card-badge">{card.badge}</span>
                  ) : (
                    <ArrowUpRight size={12} className="widget-card-arrow" />
                  )}
                </div>
                <span className="widget-smart-card-body">{card.body}</span>
              </button>
            ) : (
              <div key={index} className="widget-smart-card">
                <div className="widget-smart-card-head">
                  <strong>{card.title}</strong>
                  {card.badge && <span className="widget-smart-card-badge">{card.badge}</span>}
                </div>
                <span className="widget-smart-card-body">{card.body}</span>
              </div>
            )
          )}
        </div>
      )}

      {spec.checklists.map((list, listIdx) => {
        const total = list.items.length;
        const doneCount = list.items.filter((item, itemIdx) => isItemChecked(listIdx, itemIdx, item.done)).length;
        const pct = total ? Math.round((doneCount / total) * 100) : 0;
        return (
          <div key={`${list.title}-${listIdx}`} className="widget-checklist">
            <div className="widget-checklist-head">
              <span>{list.title || "Checklist"}</span>
              <span className="widget-checklist-count">
                {doneCount} / {total} ({pct}%)
              </span>
            </div>
            <div className="widget-checklist-bar">
              <div className="widget-checklist-fill" style={{ width: `${pct}%` }} />
            </div>
            <div className="widget-checklist-items">
              {list.items.map((item, itemIdx) => {
                const isDone = isItemChecked(listIdx, itemIdx, item.done);
                const key = `${listIdx}:${itemIdx}`;
                return (
                  <button
                    key={key}
                    type="button"
                    role="checkbox"
                    aria-checked={isDone}
                    className={`widget-check-item${isDone ? " done" : ""}`}
                    onClick={() => setChecked((curr) => ({ ...curr, [key]: !isDone }))}
                  >
                    <span className={`widget-check-box${isDone ? " done" : ""}`}>
                      {isDone && <Check size={10} />}
                    </span>
                    <span className="widget-check-text">
                      <strong>{item.text}</strong>
                      {item.detail && <small>{item.detail}</small>}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}

      {spec.comparisons.map((cmp, cmpIdx) => {
        const q = compareFilter.trim().toLowerCase();
        const colCount = Math.max(cmp.columns.length, cmp.items[0]?.cells.length || 0);
        const headers = cmp.columns.length
          ? cmp.columns
          : Array.from({ length: colCount }, (_, i) => `Attribute ${i + 1}`);
        const filtered = cmp.items.filter(
          (item) =>
            !q ||
            item.label.toLowerCase().includes(q) ||
            item.cells.some((c) => c.toLowerCase().includes(q))
        );
        const rows = compareSort
          ? [...filtered].sort((a, b) => {
              const av = a.cells[compareSort.colIdx] || "";
              const bv = b.cells[compareSort.colIdx] || "";
              const an = Number(av.replace(/[^0-9.-]+/g, ""));
              const bn = Number(bv.replace(/[^0-9.-]+/g, ""));
              const ord =
                av && bv && Number.isFinite(an) && Number.isFinite(bn) && /\d/.test(av) && /\d/.test(bv)
                  ? an - bn
                  : av.localeCompare(bv);
              return compareSort.asc ? ord : -ord;
            })
          : filtered;

        return (
          <div key={`${cmp.title}-${cmpIdx}`} className="widget-table widget-compare" role="group" aria-label={cmp.title || "Comparison"}>
            <div className="widget-chart-head widget-compare-head">
              <span className="widget-chart-title">{cmp.title || "Comparison"}</span>
              {cmp.items.length >= 4 && (
                <input
                  type="text"
                  className="widget-compare-filter"
                  placeholder="Filter options…"
                  value={compareFilter}
                  onChange={(e) => setCompareFilter(e.target.value)}
                />
              )}
            </div>
            <table>
              <thead>
                <tr>
                  <th>Option</th>
                  {headers.map((col, colIdx) => (
                    <th key={colIdx}>
                      <button
                        type="button"
                        className="widget-compare-sort"
                        onClick={() =>
                          setCompareSort((curr) =>
                            curr?.colIdx === colIdx ? { colIdx, asc: !curr.asc } : { colIdx, asc: true }
                          )
                        }
                      >
                        <span>{col}</span>
                        {compareSort?.colIdx === colIdx && <span>{compareSort.asc ? " ↑" : " ↓"}</span>}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((item) => (
                  <tr key={item.label} className={item.winner ? "widget-compare-winner" : ""}>
                    <td className="widget-table-row-label">
                      <button
                        type="button"
                        className="widget-compare-option-btn"
                        onClick={() => askPrompt(`Compare ${item.label} in more detail`)}
                        title={`Ask Nexus more about ${item.label}`}
                      >
                        {item.winner && <Trophy size={10} className="widget-winner-icon" />}
                        <span>{item.label}</span>
                      </button>
                    </td>
                    {headers.map((_, colIdx) => (
                      <td key={colIdx}>{item.cells[colIdx] || "—"}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}

      {spec.quiz.length > 0 && (
        <div className="widget-quiz">
          <div className="widget-checklist-head">
            <span>Practice Check</span>
            <span className="widget-checklist-count">
              Score: {correctQuizCount} / {answeredQuizCount || spec.quiz.length}
            </span>
          </div>
          {spec.quiz.map((q, qIdx) => {
            const pickedIdx = quizAnswers[qIdx];
            const pickedChoice = typeof pickedIdx === "number" ? q.choices[pickedIdx] : undefined;
            const correctChoice = q.choices.find((c) => c.correct);
            const explanation = pickedChoice?.explanation || correctChoice?.explanation;
            return (
              <div key={qIdx} className="widget-quiz-item">
                <div className="widget-quiz-q">
                  {qIdx + 1}. {q.question}
                </div>
                <div className="widget-quiz-choices">
                  {q.choices.map((choice, cIdx) => {
                    const isPicked = pickedIdx === cIdx;
                    const reveal = typeof pickedIdx === "number";
                    const cls = !reveal
                      ? ""
                      : choice.correct
                        ? " correct"
                        : isPicked
                          ? " wrong"
                          : "";
                    return (
                      <button
                        key={cIdx}
                        type="button"
                        className={`widget-quiz-choice${isPicked ? " picked" : ""}${cls}`}
                        onClick={() => setQuizAnswers((curr) => ({ ...curr, [qIdx]: cIdx }))}
                      >
                        {choice.label}
                      </button>
                    );
                  })}
                </div>
                {typeof pickedIdx === "number" && explanation && (
                  <div className="widget-quiz-explain">{explanation}</div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {spec.flashcards.length > 0 && (
        <div className="widget-flashcard-wrap">
          <button
            type="button"
            className={`widget-flashcard${flashFlipped ? " flipped" : ""}`}
            onClick={() => setFlashFlipped((v) => !v)}
            title="Click to flip card"
          >
            <span className="widget-flashcard-side">{flashFlipped ? "ANSWER" : "PROMPT"}</span>
            <span className="widget-flashcard-text">
              {flashFlipped ? spec.flashcards[safeFlashIdx].back : spec.flashcards[safeFlashIdx].front}
            </span>
            <span className="widget-flashcard-hint">Click card to flip</span>
          </button>
          <div className="widget-flashcard-nav">
            <button
              type="button"
              className="widget-action"
              onClick={() => {
                setFlashFlipped(false);
                setFlashIndex((i) => (i - 1 + spec.flashcards.length) % spec.flashcards.length);
              }}
            >
              <ChevronLeft size={12} /> Prev
            </button>
            <span className="widget-checklist-count">
              {safeFlashIdx + 1} / {spec.flashcards.length}
            </span>
            <button
              type="button"
              className="widget-action"
              onClick={() =>
                askPrompt(`Explain this concept with an intuitive example: ${spec.flashcards[safeFlashIdx].front}`)
              }
            >
              <MessageCirclePlus size={12} /> Explain
            </button>
            <button
              type="button"
              className="widget-action"
              onClick={() => {
                setFlashFlipped(false);
                setFlashIndex((i) => (i + 1) % spec.flashcards.length);
              }}
            >
              Next <ChevronRight size={12} />
            </button>
          </div>
        </div>
      )}

      {spec.steps.length > 0 && (
        <div className="widget-steps" style={{ display: "flex", flexDirection: "column", gap: 0 }}>
          {spec.steps.map((step, index) => (
            <div key={index} style={{ display: "flex", gap: 10, position: "relative" }}>
              <div style={{ display: "flex", flexDirection: "column", alignItems: "center", flex: "none" }}>
                <span
                  style={{
                    display: "grid", placeItems: "center", width: 24, height: 24, borderRadius: 999,
                    background: "var(--accent-soft, #12271e)", border: "1px solid var(--nexus-glow, rgba(52,211,153,0.25))",
                    color: "var(--nexus-green, #34d399)", fontSize: 10, fontWeight: 700, flex: "none",
                  }}
                >
                  {step.badge}
                </span>
                {index < spec.steps.length - 1 && (
                  <span style={{ width: 1.5, flex: 1, minHeight: 18, background: "var(--line, #24334a)" }} />
                )}
              </div>
              <div style={{ paddingBottom: index < spec.steps.length - 1 ? 14 : 0, paddingTop: 2, minWidth: 0 }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text, #dce1eb)" }}>{step.title}</div>
                {step.detail && <div style={{ fontSize: 10.5, lineHeight: 1.5, color: "var(--muted, #8b98ab)", marginTop: 2 }}>{step.detail}</div>}
              </div>
            </div>
          ))}
        </div>
      )}

      {spec.tables.map((table, tableIndex) => {
        const rows = computeTableRows(table, values);
        const columns = table.columns.length
          ? table.columns
          : ["", ...Array.from({ length: (table.rows[0]?.cells.length || 1) }, (_, i) => `col ${i + 1}`)];
        const csv = ["label," + columns.slice(1).map((c) => JSON.stringify(c)).join(","), ...rows.map((row) => [JSON.stringify(row.label), ...row.cells.map(String)].join(","))].join("\n");
        return (
          <div key={`${table.title}-${tableIndex}`} className="widget-table" role="group" aria-label={table.title || "table"}>
            <div className="widget-chart-head">
              <span className="widget-chart-title">{table.title}</span>
              <button type="button" className="rich-chart-btn" title="Copy table as CSV" onClick={() => copyText(csv, `table-${tableIndex}`)}>
                <Copy size={11} />
              </button>
            </div>
            <table>
              <thead>
                <tr>
                  {columns.map((column, index) => (
                    <th key={index}>{column}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.label}>
                    <td className="widget-table-row-label">{row.label}</td>
                    {row.cells.map((cell, index) => (
                      <td key={index}>{formatWidgetValue(cell, { decimals: 2 })}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}

      {(spec.actions.length > 0 || spec.note || hasInteractiveReset) && (
        <div className="widget-footer">
          {hasInteractiveReset && (
            <button type="button" className="widget-action" title="Reset every input to its default value" onClick={resetAll}>
              <RotateCcw size={12} />
              Reset
            </button>
          )}
          {spec.actions.map((action, index) => (
            <button
              key={`${action.kind}-${action.label}`}
              type="button"
              className="widget-action"
              onClick={() => runAction(index)}
              title={
                action.kind === "copy" ? "Copy the computed value to the clipboard"
                : action.kind === "link" ? action.url
                : "Send this follow-up to the assistant"
              }
            >
              {action.kind === "copy" ? <Copy size={12} /> : action.kind === "link" ? <ExternalLink size={12} /> : <MessageCirclePlus size={12} />}
              {action.kind === "copy" && copied === action.label ? "Copied!" : action.label}
            </button>
          ))}
          {spec.note && <span className="widget-note">{spec.note}</span>}
        </div>
      )}
    </div>
  );
}
