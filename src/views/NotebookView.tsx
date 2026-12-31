import React, { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowLeft, ArrowUp, BookOpen, Check, Clapperboard, Download, FileText, Globe, HelpCircle,
  Layers, Loader2, Network, PanelLeft, PanelRight, Plus, Presentation, RefreshCw, Search, Sparkles, Square, Trash2, Upload, X,
  FolderArchive, MoreVertical, Workflow, Compass, AlertCircle, Clock, Cpu, UploadCloud, Headphones, Code2,
} from "lucide-react";
import { ModelSelect } from "./AgentView.js";
import { useAutosizeTextarea } from "../state/useComposer.js";
import { ActivityGroupView, CopyTextButton } from "../components/chat/ChatMessageItem.js";
import { SlashCommandPopup, filterSlashCommands, type SlashCommand } from "../components/chat/SlashCommandPopup.js";
import { RichMarkdown } from "../components/common/RichMarkdown.js";
import { timeLabel } from "../utils/format.js";
import { SourcePassageModal, type PassageAction } from "../components/notebook/SourcePassageModal.js";
import { ChatShell } from "../components/chat/ChatShell.js";
import { DocumentViewerModal } from "../components/notebook/DocumentViewerModal.js";
import { QuizPlayerModal } from "../components/notebook/QuizPlayerModal.js";
import { FlashcardPlayerModal } from "../components/notebook/FlashcardPlayerModal.js";
import { MindmapViewerModal } from "../components/notebook/MindmapViewerModal.js";
import { AudioPlayerModal } from "../components/notebook/AudioPlayerModal.js";
import { FilePreviewModal } from "../components/home/FilePreviewModal.js";
import { SlidingPlanDrawer, extractLatestPlan } from "../components/chat/SlidingPlanDrawer.js";
import type { ChatItem, NotebookAudioOverview, NotebookChat, NotebookCitation, NotebookDocument, NotebookEvaluation, NotebookFlashcardSet, NotebookMeta, NotebookMindmap, NotebookNote, NotebookPassage, NotebookQuiz, NotebookQuizType, NotebookSettings, NotebookSource, NotebookStats, NotebookSummary, NotebookSummaryLength, ProviderConfig, ProviderDefinition, AgentUsage, AgentContextUsageSnapshot } from "../types.js";

function verdictColor(verdict?: string) {
  if (verdict === "grounded") return "#3fb950";
  if (verdict === "partial") return "#d29922";
  if (verdict === "ungrounded") return "#f85149";
  return "#8b949e";
}

/** Deterministic hue for a notebook's card icon tint. */
function hueFor(id: string): number {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

/** Compact relative time for studio output rows ("3 min ago", "2 mo ago"). */
function relTime(iso?: string): string {
  if (!iso) return "";
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months} mo ago`;
  return `${Math.round(months / 12)}y ago`;
}

function sourceProgressPercent(status: NotebookSource["status"]): number {
  if (status === "ready") return 100;
  if (status === "indexing") return 88;
  if (status === "chunking") return 65;
  if (status === "parsing") return 35;
  if (status === "uploaded") return 12;
  return 0;
}

function ingestionBadge(status: NotebookSource["status"]) {
  if (status === "ready") {
    return <span className="ingestion-badge ready"><Check size={10} /> ready</span>;
  }
  if (status === "failed") {
    return <span className="ingestion-badge error"><AlertCircle size={10} /> failed</span>;
  }
  if (status === "uploaded") {
    return <span className="ingestion-badge queued"><Clock size={10} /> queued</span>;
  }
  if (status === "parsing") {
    return <span className="ingestion-badge parsing"><Loader2 size={10} className="spin" /> parsing…</span>;
  }
  if (status === "chunking") {
    return <span className="ingestion-badge chunking"><Layers size={10} className="spin" /> chunking…</span>;
  }
  return <span className="ingestion-badge indexing"><Cpu size={10} className="spin" /> indexing…</span>;
}

function getSourceIcon(filename: string) {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".pdf")) return <FileText size={14} className="file-icon-pdf" />;
  if (lower.endsWith(".docx") || lower.endsWith(".doc")) return <FileText size={14} className="file-icon-doc" />;
  if (lower.endsWith(".pptx") || lower.endsWith(".ppt")) return <Presentation size={14} className="file-icon-ppt" />;
  if (lower.includes("youtube.com") || lower.includes("youtu.be")) return <Clapperboard size={14} className="file-icon-video" />;
  if (lower.startsWith("http://") || lower.startsWith("https://") || lower.endsWith(".html") || lower.endsWith(".htm")) return <Globe size={14} className="file-icon-web" />;
  return <FileText size={14} className="file-icon-text" />;
}

/**
 * Turn registered inline [Sn] citation markers into clickable anchors that the
 * assistant-message wrapper intercepts (deep-links to the passage). Only
 * markers with a registered citation become anchors — a fabricated [S9]
 * stays literal text, which keeps the honesty signal visible. The `(?!\()`
 * guard avoids double-wrapping markers already written as markdown links.
 */
function linkInlineCitations(text: string, citations?: NotebookCitation[]): string {
  if (!text || !citations?.length) return text;
  const known = new Set(citations.map((c) => c.index));
  return text.replace(/\[(S(\d+))\](?!\()/g, (match, label, num) =>
    known.has(Number(num)) ? `[${label}](#cite-${label})` : match
  );
}

function CitationHoverChip({
  citation,
  onOpenPassage,
}: {
  citation: NotebookCitation;
  onOpenPassage: (chunkId: string) => void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <div
      style={{ position: "relative", display: "inline-block" }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        className="citation-row clickable"
        onClick={() => onOpenPassage(citation.chunkId)}
        style={{ cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 4 }}
      >
        <span className="citation-tag">[S{citation.index}]</span>
        <span className="citation-name">{citation.sourceName} — {citation.heading}</span>
        {typeof citation.page === "number" && <span className="citation-page" title="Source page/slide">· p. {citation.page}</span>}
        <span className="citation-score">{(citation.score || 1).toFixed(2)}</span>
      </button>

      {hovered && (
        <div
          className="citation-hover-popover"
          style={{
            position: "absolute",
            bottom: "calc(100% + 6px)",
            left: 0,
            zIndex: 100,
            width: 320,
            maxWidth: "85vw",
            background: "var(--panel)",
            border: "1px solid var(--border-strong)",
            borderRadius: 6,
            padding: "8px 12px",
            boxShadow: "0 6px 18px rgba(0,0,0,0.4)",
            fontSize: 11,
            lineHeight: 1.45,
            pointerEvents: "none",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
            <strong style={{ color: "var(--accent-strong)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {citation.sourceName}
            </strong>
            <span style={{ opacity: 0.6, fontSize: 10 }}>Score: {(citation.score || 1).toFixed(2)}</span>
          </div>
          {citation.heading && (
            <div style={{ opacity: 0.8, fontWeight: 600, marginBottom: 4 }}>
              {citation.heading}
            </div>
          )}
          <div style={{ opacity: 0.9, fontStyle: "italic", maxHeight: 80, overflow: "hidden" }}>
            “{citation.snippet || citation.excerpt}”
          </div>
          <div style={{ marginTop: 6, fontSize: 9, opacity: 0.5, textAlign: "right" }}>
            Click to view full passage
          </div>
        </div>
      )}
    </div>
  );
}

type StudioKind = NotebookDocument["kind"] | "quiz" | "fiches" | "mindmap" | "summary" | "audio";

/** Builds the rich markdown preview for a saved summary. */
function summaryToMarkdown(summary: NotebookSummary): string {
  const lines = [`# ${summary.title}`, "", "## Overview", "", summary.overview, ""];
  for (const section of summary.sections) {
    lines.push(`## ${section.heading}`, "", section.body, "");
    if (section.keyPoints.length) {
      lines.push("**Key points:**", "");
      for (const point of section.keyPoints) lines.push(`- ${point}`);
      lines.push("");
    }
  }
  lines.push("## Key takeaways", "");
  for (const takeaway of summary.takeaways) lines.push(`- ${takeaway}`);
  return lines.join("\n");
}

/** Right-panel Studio: output-type tiles on top, generation composer, outputs below. */
function StudioPanel({ generating, generatingQuiz, generatingFlashcards, generatingMindmap, generatingSummary, generatingAudio, hasSources, docSteps, quizSteps, fichesSteps, mapSteps, summarySteps, audioSteps = [], onGenerate, onCancelGeneration, onGenerateQuiz, onGenerateFlashcards, onGenerateMindmap, onGenerateSummary, onGenerateAudio }: {
  generating: boolean;
  generatingQuiz: boolean;
  generatingFlashcards: boolean;
  generatingMindmap: boolean;
  generatingSummary: boolean;
  generatingAudio: boolean;
  hasSources: boolean;
  docSteps: string[];
  quizSteps: string[];
  fichesSteps: string[];
  mapSteps: string[];
  summarySteps: string[];
  audioSteps?: string[];
  onGenerate: (kind: NotebookDocument["kind"], format: NotebookDocument["format"], prompt: string) => void;
  onCancelGeneration: (kind: "document" | "quiz" | "flashcards" | "mindmap" | "summary" | "audio") => void;
  onGenerateQuiz: (topic: string, count: number, quizType: NotebookQuizType) => void;
  onGenerateFlashcards: (topic: string, count: number) => void;
  onGenerateMindmap: (topic: string) => void;
  onGenerateSummary: (topic: string, length: NotebookSummaryLength) => void;
  onGenerateAudio: (topic: string) => void;
}) {
  const [kind, setKind] = useState<StudioKind>("report");
  const [format, setFormat] = useState<NotebookDocument["format"]>("docx");
  const [prompt, setPrompt] = useState("");
  const [quizCount, setQuizCount] = useState(5);
  const [quizType, setQuizType] = useState<NotebookQuizType>("mixed");
  const [fichesCount, setFichesCount] = useState(10);
  const [summaryLength, setSummaryLength] = useState<NotebookSummaryLength>("standard");

  useEffect(() => {
    setFormat(kind === "slides" ? "pptx" : "docx");
  }, [kind]);

  const tiles = [
    { key: "report", icon: <FileText size={15} />, label: "Reports", tone: "green" },
    { key: "slides", icon: <Presentation size={15} />, label: "Presentation", tone: "yellow" },
    { key: "audio", icon: <Headphones size={15} />, label: "Audio Overview", tone: "amber" },
    { key: "quiz", icon: <HelpCircle size={15} />, label: "Quiz", tone: "blue" },
    { key: "fiches", icon: <Layers size={15} />, label: "Flashcards", tone: "purple" },
    { key: "mindmap", icon: <Network size={15} />, label: "Mind map", tone: "pink" },
    { key: "summary", icon: <Sparkles size={15} />, label: "Summary", tone: "gray" },
  ] as const;

  const busy = kind === "quiz" ? generatingQuiz : kind === "fiches" ? generatingFlashcards : kind === "mindmap" ? generatingMindmap : kind === "summary" ? generatingSummary : kind === "audio" ? generatingAudio : generating;
  const steps = kind === "quiz" ? quizSteps : kind === "fiches" ? fichesSteps : kind === "mindmap" ? mapSteps : kind === "summary" ? summarySteps : kind === "audio" ? audioSteps : docSteps;
  const activeGenerations: Array<{ kind: "document" | "quiz" | "flashcards" | "mindmap" | "summary" | "audio"; label: string; running: boolean }> = [
    { kind: "document", label: "document", running: generating },
    { kind: "audio", label: "audio overview", running: generatingAudio },
    { kind: "quiz", label: "quiz", running: generatingQuiz },
    { kind: "flashcards", label: "flashcards", running: generatingFlashcards },
    { kind: "mindmap", label: "mind map", running: generatingMindmap },
    { kind: "summary", label: "summary", running: generatingSummary },
  ];

  return (
    <div>
      <div className="studio-grid">
        {tiles.map((tile) => {
          const active = kind === tile.key;
          return (
            <button
              key={tile.key}
              className={`studio-card tone-${tile.tone}${active ? " active" : ""}`}
              onClick={() => setKind(tile.key)}
              title={tile.key === "report" ? "Generate a grounded report (DOCX/PDF)" : tile.key === "slides" ? "Generate grounded slides (PPTX)" : tile.key === "quiz" ? "Generate an interactive grounded quiz" : tile.key === "fiches" ? "Generate interactive grounded flashcards" : tile.key === "mindmap" ? "Generate an interactive grounded mind map" : "Generate a rich grounded summary"}
            >
              <span className="studio-card-icon">{tile.icon}</span>
              <span className="studio-card-label">{tile.label}</span>
            </button>
          );
        })}
      </div>
      <div className="studio-composer">
        <input
          type="text"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={kind === "slides" ? "Slide deck topic… (empty = full overview)" : kind === "audio" ? "Discussion topic… (empty = comprehensive deep dive)" : kind === "quiz" ? "Quiz topic… (empty = full overview)" : kind === "fiches" ? "Flashcard topic… (empty = full overview)" : kind === "mindmap" ? "Mind-map topic… (empty = full overview)" : kind === "summary" ? "Summary topic… (empty = full overview)" : "Report topic… (empty = full overview)"}
          spellCheck={false}
          className="text-field"
        />
        {kind === "report" && (
          <div className="doc-toggle-group studio-format" role="group" aria-label="Report format">
            <button className={`doc-toggle${format === "docx" ? " active" : ""}`} onClick={() => setFormat("docx")} title="Word document">DOCX</button>
            <button className={`doc-toggle${format === "pdf" ? " active" : ""}`} onClick={() => setFormat("pdf")} title="PDF document">PDF</button>
          </div>
        )}
        {kind === "quiz" && (
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <label style={{ display: "flex", gap: 4, alignItems: "center", fontSize: 12 }}>
              Questions
              <input
                type="number"
                min={3}
                max={20}
                value={quizCount}
                onChange={(e) => setQuizCount(Math.min(20, Math.max(3, Number(e.target.value) || 5)))}
                className="text-field"
                style={{ width: 60 }}
              />
            </label>
            <div className="doc-toggle-group studio-format" role="group" aria-label="Question type">
              <button className={`doc-toggle${quizType === "mcq" ? " active" : ""}`} onClick={() => setQuizType("mcq")} title="Multiple choice, 4 options">MCQ</button>
              <button className={`doc-toggle${quizType === "truefalse" ? " active" : ""}`} onClick={() => setQuizType("truefalse")} title="True / False">T/F</button>
              <button className={`doc-toggle${quizType === "mixed" ? " active" : ""}`} onClick={() => setQuizType("mixed")} title="Blend of MCQ and True/False">Mixed</button>
            </div>
          </div>
        )}
        {kind === "fiches" && (
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <label style={{ display: "flex", gap: 4, alignItems: "center", fontSize: 12 }}>
              Cards
              <input
                type="number"
                min={3}
                max={30}
                value={fichesCount}
                onChange={(e) => setFichesCount(Math.min(30, Math.max(3, Number(e.target.value) || 10)))}
                className="text-field"
                style={{ width: 60 }}
              />
            </label>
          </div>
        )}
        {kind === "summary" && (
          <div className="doc-toggle-group studio-format" role="group" aria-label="Summary length">
            <button className={`doc-toggle${summaryLength === "brief" ? " active" : ""}`} onClick={() => setSummaryLength("brief")} title="Short overview with 3 sections">Brief</button>
            <button className={`doc-toggle${summaryLength === "standard" ? " active" : ""}`} onClick={() => setSummaryLength("standard")} title="Full synthesis with 5 sections">Standard</button>
            <button className={`doc-toggle${summaryLength === "detailed" ? " active" : ""}`} onClick={() => setSummaryLength("detailed")} title="Deep dive with 7 sections">Detailed</button>
          </div>
        )}
        {kind === "quiz" ? (
          <button
            className={`studio-generate${busy ? " is-busy" : ""}`}
            disabled={busy || !hasSources}
            onClick={() => onGenerateQuiz(prompt.trim(), quizCount, quizType)}
            title={hasSources ? "Generate an interactive quiz with citations" : "Upload sources first"}
          >
            {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
            {busy ? " Generating…" : " Generate Quiz"}
          </button>
        ) : kind === "fiches" ? (
          <button
            className={`studio-generate${busy ? " is-busy" : ""}`}
            disabled={busy || !hasSources}
            onClick={() => onGenerateFlashcards(prompt.trim(), fichesCount)}
            title={hasSources ? "Generate interactive flashcards with citations" : "Upload sources first"}
          >
            {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
            {busy ? " Generating…" : " Generate Flashcards"}
          </button>
        ) : kind === "mindmap" ? (
          <button
            className={`studio-generate${busy ? " is-busy" : ""}`}
            disabled={busy || !hasSources}
            onClick={() => onGenerateMindmap(prompt.trim())}
            title={hasSources ? "Generate an interactive mind map with citations" : "Upload sources first"}
          >
            {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
            {busy ? " Generating…" : " Generate Mind Map"}
          </button>
        ) : kind === "summary" ? (
          <button
            className={`studio-generate${busy ? " is-busy" : ""}`}
            disabled={busy || !hasSources}
            onClick={() => onGenerateSummary(prompt.trim(), summaryLength)}
            title={hasSources ? "Generate a rich grounded summary with citations" : "Upload sources first"}
          >
            {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
            {busy ? " Generating…" : " Generate Summary"}
          </button>
        ) : kind === "audio" ? (
          <button
            className={`studio-generate${busy ? " is-busy" : ""}`}
            disabled={busy || !hasSources}
            onClick={() => onGenerateAudio(prompt.trim())}
            title={hasSources ? "Generate a 2-host audio overview discussion grounded in sources" : "Upload sources first"}
          >
            {busy ? <Loader2 size={13} className="spin" /> : <Headphones size={13} />}
            {busy ? " Generating…" : " Generate Audio Overview"}
          </button>
        ) : (
          <button
            className={`studio-generate${busy ? " is-busy" : ""}`}
            disabled={busy || !hasSources}
            onClick={() => onGenerate(kind as NotebookDocument["kind"], kind === "slides" ? "pptx" : format, prompt.trim())}
            title={hasSources ? "Generate from in-scope sources with citations" : "Upload sources first"}
          >
            {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
            {busy ? " Generating…" : kind === "slides" ? " Generate PPTX" : ` Generate ${format.toUpperCase()}`}
          </button>
        )}
      </div>
      {activeGenerations.filter((job) => job.running).map((job) => (
        <button key={job.kind} className="studio-stop-btn" onClick={() => onCancelGeneration(job.kind)} style={{ marginTop: 6 }} title={`Stop ${job.label} generation`}>
          <Square size={11} fill="currentColor" /> Stop {job.label} generation
        </button>
      ))}
      {(busy || steps.length > 0) && (
        <div style={{ marginTop: 8 }}>
          <ActivityGroupView
            events={(steps.length ? steps : ["Starting the agent…"]).map((step, index) => ({
              role: "event",
              text: step,
              kind: step.startsWith("Working:") || step.includes("·") ? "tool" : "status",
              createdAt: new Date(Date.now() - (steps.length - index) * 1000).toISOString(),
            }))}
            running={busy}
            currentText={
              busy
                ? steps[steps.length - 1] || "Starting the agent…"
                : `${steps.length || 1} step${steps.length === 1 ? "" : "s"} completed`
            }
          />
        </div>
      )}
    </div>
  );
}

export function NotebookView({
  notebooks,
  sourceCounts,
  activeNotebook,
  setActiveNotebook,
  sources,
  activeChat,
  stats,
  draft,
  setDraft,
  asking,
  notice,
  excludedIds,
  scopedIds,
  streaming,
  workingSteps,
  agentThinking,
  passage,
  settings,
  notes,
  documents,
  quizzes,
  flashcards,
  mindmaps,
  summaries,
  audioOverviews,
  generatingDoc,
  generatingQuiz,
  generatingFlashcards,
  generatingMindmap,
  generatingSummary,
  generatingAudio,
  docSteps,
  quizSteps,
  fichesSteps,
  mapSteps,
  summarySteps,
  audioSteps = [],
  onGenerateDocument,
  onCancelGeneration,
  onGenerateQuiz,
  onDeleteQuiz,
  onGenerateFlashcards,
  onDeleteFlashcards,
  onGenerateMindmap,
  onDeleteMindmap,
  onGenerateSummary,
  onDeleteSummary,
  onGenerateAudio,
  onDeleteAudio,
  onHandoffToCode,
  onHandoffToHome,
  onDownloadDocument,
  onDeleteDocument,
  onCreateNotebook,
  onDeleteNotebook,
  onPickFiles,
  onImportYouTube,
  onImportWebsite,
  onBrowserFiles,
  onRefresh,
  onDeleteSource,
  onReindexSource,
  onReindexAll,
  onToggleScope,
  onSetScopeExcluded,
  onResetScope,
  onOpenPassage,
  onClosePassage,
  onPassageAction,
  onSaveInstructions,
  onSaveNote,
  onDeleteNote,
  onRename,
  onAsk,
  onStop,
  onExitToSessions,
  selectedProviderId,
  selectedModel,
  selectedEffort,
  providers,
  definitions,
  switchModel,
  switchEffort,
  onOpenProviders,
  hasProvider,
  customCommands,
  importingLink,
  isUploading,
  ingestDetail,
}: {
  notebooks: NotebookMeta[];
  sourceCounts: Record<string, number>;
  activeNotebook: NotebookMeta | null;
  setActiveNotebook: (nb: NotebookMeta) => void;
  sources: NotebookSource[];
  activeChat: NotebookChat | null;
  stats: NotebookStats | null;
  draft: string;
  setDraft: (value: string) => void;
  asking: boolean;
  notice: string;
  excludedIds: string[];
  scopedIds: string[];
  streaming: string;
  workingSteps: string[];
  /** Live agent reasoning for the active chat (Claude-Code-style thinking block). */
  agentThinking: string;
  passage: NotebookPassage | null;
  settings: NotebookSettings;
  notes: NotebookNote[];
  documents: NotebookDocument[];
  quizzes: NotebookQuiz[];
  flashcards: NotebookFlashcardSet[];
  mindmaps: NotebookMindmap[];
  summaries: NotebookSummary[];
  audioOverviews: NotebookAudioOverview[];
  generatingDoc: boolean;
  generatingQuiz: boolean;
  generatingFlashcards: boolean;
  generatingMindmap: boolean;
  generatingSummary: boolean;
  generatingAudio: boolean;
  docSteps: string[];
  quizSteps: string[];
  fichesSteps: string[];
  mapSteps: string[];
  summarySteps: string[];
  audioSteps?: string[];
  onGenerateDocument: (kind: NotebookDocument["kind"], format: NotebookDocument["format"], prompt: string) => void;
  onCancelGeneration: (kind: "document" | "quiz" | "flashcards" | "mindmap" | "summary" | "audio") => void;
  onGenerateQuiz: (topic: string, count: number, quizType: NotebookQuizType) => void;
  onDeleteQuiz: (quiz: NotebookQuiz) => void;
  onGenerateFlashcards: (topic: string, count: number) => void;
  onDeleteFlashcards: (set: NotebookFlashcardSet) => void;
  onGenerateMindmap: (topic: string) => void;
  onDeleteMindmap: (map: NotebookMindmap) => void;
  onGenerateSummary: (topic: string, length: NotebookSummaryLength) => void;
  onDeleteSummary: (summary: NotebookSummary) => void;
  onGenerateAudio: (topic: string) => void;
  onDeleteAudio: (audio: NotebookAudioOverview) => void;
  onHandoffToCode?: (prompt: string) => void;
  onHandoffToHome?: (prompt: string) => void;
  onDownloadDocument: (docId: string) => void;
  onDeleteDocument: (doc: NotebookDocument) => void;
  onCreateNotebook: (name: string) => void;
  onDeleteNotebook: (nb: NotebookMeta) => void;
  onPickFiles: () => void;
  onImportYouTube: (url: string) => void;
  onImportWebsite: (url: string) => void;
  onBrowserFiles: (files: FileList | File[]) => void;
  importingLink?: { kind: "youtube" | "website"; url: string } | null;
  isUploading?: boolean;
  ingestDetail?: string;
  onRefresh: () => void;
  onDeleteSource: (source: NotebookSource) => void;
  onReindexSource: (sourceId: string) => void;
  onReindexAll: () => void;
  onToggleScope: (sourceId: string) => void;
  onSetScopeExcluded: (ids: string[]) => void;
  onResetScope: () => void;
  onOpenPassage: (chunkId: string) => void;
  onClosePassage: () => void;
  onPassageAction: (action: PassageAction, passage: NotebookPassage) => void;
  onSaveInstructions: (instructions: string) => void;
  onSaveNote: (note: { title: string; content: string; citations: NotebookNote["citations"] }) => void;
  onDeleteNote: (note: NotebookNote) => void;
  onRename: (name: string) => void;
  onAsk: () => void;
  onStop: () => void;
  onExitToSessions: () => void;
  selectedProviderId: string;
  selectedModel: string;
  selectedEffort?: string;
  providers: ProviderConfig[];
  definitions: ProviderDefinition[];
  switchModel: (providerId: string, model: string, effort?: string) => void;
  switchEffort?: (effort: string) => void;
  onOpenProviders: () => void;
  hasProvider: boolean;
  customCommands?: SlashCommand[];
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const askTextareaRef = useRef<HTMLTextAreaElement>(null);
  // Auto-resize ask textarea (shared composer hook, Home-tuned dimensions)
  useAutosizeTextarea(askTextareaRef, draft, { min: 26, max: 160 });

  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);

  // Widget "ask" buttons (interactive tools inside answers) prefill the composer.
  useEffect(() => {
    const onWidgetAsk = (event: Event) => {
      const prompt = (event as CustomEvent<string>).detail;
      if (typeof prompt === "string" && prompt.trim()) {
        setDraft(prompt);
        setTimeout(() => askTextareaRef.current?.focus(), 10);
      }
    };
    window.addEventListener("nexus:widget-ask", onWidgetAsk);
    return () => window.removeEventListener("nexus:widget-ask", onWidgetAsk);
  }, [setDraft]);

  const matchingCommands = useMemo(() => {
    if (slashQuery === null) return [];
    return filterSlashCommands(slashQuery, customCommands, [], "notebook");
  }, [slashQuery, customCommands]);

  function updateCursorTriggers(value: string, cursorPosition: number) {
    const beforeCursor = value.slice(0, cursorPosition);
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

  function handleSlashSelect(cmd: SlashCommand) {
    if (!askTextareaRef.current) return;
    const cursor = askTextareaRef.current.selectionStart || draft.length;
    const beforeCursor = draft.slice(0, cursor);
    const afterCursor = draft.slice(cursor);
    const updatedBefore = beforeCursor.replace(/(?:^|\s)\/([a-zA-Z0-9_-]*)$/, (match) => {
      const leadingWhitespace = match.match(/^\s/)?.[0] || "";
      return `${leadingWhitespace}${cmd.command} `;
    });
    const nextDraft = `${updatedBefore}${afterCursor}`;
    setDraft(nextDraft);
    setSlashQuery(null);
    setSlashIndex(0);

    const newCursor = updatedBefore.length;
    setTimeout(() => {
      if (askTextareaRef.current) {
        askTextareaRef.current.focus();
        askTextareaRef.current.setSelectionRange(newCursor, newCursor);
      }
    }, 0);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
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
    if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      onAsk();
    }
  }

  const [editingName, setEditingName] = useState<string | null>(null);
  const [instructionDraft, setInstructionDraft] = useState(settings.instructions);
  const [notebookSearch, setNotebookSearch] = useState("");

  const [showSources, setShowSources] = useState(() => {
    try {
      const saved = localStorage.getItem("nexus-notebook-show-sources");
      return saved !== null ? saved === "true" : true;
    } catch {
      return true;
    }
  });

  const [showStudio, setShowStudio] = useState(() => {
    try {
      const saved = localStorage.getItem("nexus-notebook-show-studio");
      return saved !== null ? saved === "true" : true;
    } catch {
      return true;
    }
  });

  const [sourcesWidth, setSourcesWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem("nexus-notebook-sources-width"));
      return saved >= 180 && saved <= 500 ? saved : 250;
    } catch {
      return 250;
    }
  });

  const [studioWidth, setStudioWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem("nexus-notebook-studio-width"));
      return saved >= 220 && saved <= 600 ? saved : 280;
    } catch {
      return 280;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem("nexus-notebook-show-sources", String(showSources));
    } catch { /* ignore */ }
  }, [showSources]);

  useEffect(() => {
    try {
      localStorage.setItem("nexus-notebook-show-studio", String(showStudio));
    } catch { /* ignore */ }
  }, [showStudio]);

  function startSourcesResize(event: React.PointerEvent) {
    event.preventDefault();
    const startX = event.clientX;
    const startW = sourcesWidth;
    let latest = startW;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "ew-resize";
    const move = (ev: PointerEvent) => {
      latest = Math.min(500, Math.max(180, startW + (ev.clientX - startX)));
      setSourcesWidth(latest);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      try {
        localStorage.setItem("nexus-notebook-sources-width", String(Math.round(latest)));
      } catch { /* ignore */ }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  function startStudioResize(event: React.PointerEvent) {
    event.preventDefault();
    const startX = event.clientX;
    const startW = studioWidth;
    let latest = startW;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "ew-resize";
    const move = (ev: PointerEvent) => {
      latest = Math.min(600, Math.max(220, startW + (startX - ev.clientX)));
      setStudioWidth(latest);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      try {
        localStorage.setItem("nexus-notebook-studio-width", String(Math.round(latest)));
      } catch { /* ignore */ }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }
  const [viewDocId, setViewDocId] = useState<string | null>(null);
  const [viewNoteId, setViewNoteId] = useState<string | null>(null);
  const [viewQuizId, setViewQuizId] = useState<string | null>(null);
  const [viewFichesId, setViewFichesId] = useState<string | null>(null);
  const [viewMapId, setViewMapId] = useState<string | null>(null);
  const [viewSummaryId, setViewSummaryId] = useState<string | null>(null);
  const [viewAudioId, setViewAudioId] = useState<string | null>(null);
  const viewDoc = viewDocId ? documents.find((d) => d.id === viewDocId) || null : null;
  const viewNote = viewNoteId ? notes.find((n) => n.id === viewNoteId) || null : null;
  const viewQuiz = viewQuizId ? quizzes.find((q) => q.id === viewQuizId) || null : null;
  const viewFiches = viewFichesId ? flashcards.find((s) => s.id === viewFichesId) || null : null;
  const viewMap = viewMapId ? mindmaps.find((m) => m.id === viewMapId) || null : null;
  const viewSummary = viewSummaryId ? summaries.find((s) => s.id === viewSummaryId) || null : null;
  const viewAudio = viewAudioId ? audioOverviews.find((a) => a.id === viewAudioId) || null : null;

  // Close any opened document, note, quiz, mind map, flashcards, or audio when switching notebooks
  useEffect(() => {
    setViewDocId(null);
    setViewNoteId(null);
    setViewQuizId(null);
    setViewFichesId(null);
    setViewMapId(null);
    setViewSummaryId(null);
    setViewAudioId(null);
  }, [activeNotebook?.id]);

  // Link import form, shared by YouTube transcripts and website crawls.
  const [linkKind, setLinkKind] = useState<"youtube" | "website" | null>(null);
  const [linkUrl, setLinkUrl] = useState("");
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newNotebookName, setNewNotebookName] = useState("");

  function submitLink() {
    const link = linkUrl.trim();
    if (!link || !linkKind) return;
    if (linkKind === "youtube") onImportYouTube(link);
    else onImportWebsite(link);
    setLinkUrl("");
    setLinkKind(null);
  }

  function toggleLinkForm(kind: "youtube" | "website") {
    setLinkKind((prev) => (prev === kind ? null : kind));
    setLinkUrl("");
  }

  // Sources "Select all": checked = everything in scope. Unchecking keeps the
  // first source selected (the scope must never be empty).
  const allSourcesSelected = excludedIds.length === 0 && sources.length > 0;
  function toggleSelectAll() {
    if (allSourcesSelected) {
      onSetScopeExcluded(sources.slice(1).map((s) => s.id));
    } else {
      onResetScope();
    }
  }

  useEffect(() => setInstructionDraft(settings.instructions), [settings.instructions]);

  function submitRename() {
    if (editingName !== null && editingName.trim()) onRename(editingName);
    setEditingName(null);
  }

  // Scroll contract (stick-to-bottom, autoscroll, lazy-visual re-pin) is
  // owned by ChatShell — one implementation for all three chat areas.
  const messageCount = activeChat?.messages.length || 0;

  const latestAnswer = [...(activeChat?.messages || [])].reverse().find((message) => message.role === "assistant" && message.text.trim());

  const evalSummary = useMemo(() => {
    // Average over the new structural shape only — legacy messages carry the
    // old 1-10 groundedness score, which measures something else entirely.
    const evals = (activeChat?.messages || [])
      .map((m) => m.evaluation)
      .filter((e): e is Extract<NotebookEvaluation, { citationCoverage: number }> => Boolean(e && "citationCoverage" in e));
    if (!evals.length) return null;
    const avg = evals.reduce((sum, e) => sum + e.citationCoverage, 0) / evals.length;
    return { count: evals.length, avgPct: Math.round(avg * 100) };
  }, [activeChat]);

  const latestPlan = useMemo(() => extractLatestPlan(undefined, activeChat?.messages as any, asking), [activeChat?.messages, asking]);

  const notebookSessionUsage = useMemo<AgentUsage | null>(() => {
    if (!activeChat || !activeChat.messages?.length) return null;
    let inChars = 0;
    let outChars = 0;
    for (const msg of activeChat.messages) {
      if (msg.role === "user") {
        inChars += (msg.text || "").length;
      } else {
        outChars += (msg.text || "").length;
        if (msg.citations) {
          for (const c of msg.citations) inChars += (c.snippet || "").length;
        }
      }
    }
    const inputTokens = Math.max(0, Math.round(inChars / 4));
    const outputTokens = Math.max(0, Math.round(outChars / 4));
    return {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      estimatedCost: null,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    };
  }, [activeChat]);

  const notebookContextUsage = useMemo<AgentContextUsageSnapshot | null>(() => {
    if (!activeChat) return null;
    const inTokens = notebookSessionUsage?.inputTokens ?? 0;
    const outTokens = notebookSessionUsage?.outputTokens ?? 0;
    const used = inTokens + outTokens;
    return {
      usedTokens: used,
      inputTokens: inTokens,
      outputTokens: outTokens,
      totalTokens: used,
      estimatedCost: null,
      estimated: true,
      cacheInputTokens: inTokens,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    };
  }, [activeChat, notebookSessionUsage]);

  function exportTranscript() {
    if (!activeChat || !activeNotebook) return;
    const lines = [`# ${activeNotebook.name} — ${activeChat.title}`, ""];
    for (const message of activeChat.messages) {
      lines.push(message.role === "user" ? "## You" : "## Notebook");
      lines.push("", message.text, "");
      if (message.role === "assistant" && message.citations?.length) {
        lines.push("**Sources:** " + message.citations.map((c) => `[S${c.index}] ${c.sourceName} — ${c.heading}`).join("; "), "");
      }
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${activeNotebook.name.replace(/[^\w\-]+/g, "_")}-${activeChat.title.replace(/[^\w\-]+/g, "_")}.md`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  // ---- Sessions overview: pick a session to enter ----
  if (!activeNotebook) {
    const query = notebookSearch.trim().toLowerCase();
    const filtered = query ? notebooks.filter((nb) => nb.name.toLowerCase().includes(query)) : notebooks;
    return (
      <div className="agent-view notebook-view nb-home">
        <div className="nb-home-top">
          <h1 className="nb-home-title">Notebooks</h1>
          <div className="nb-home-actions">
            <label className="nb-home-search">
              <Search size={13} />
              <input
                value={notebookSearch}
                onChange={(e) => setNotebookSearch(e.target.value)}
                placeholder="Search notebooks"
                spellCheck={false}
              />
            </label>
            <button
              className="nb-new-pill"
              onClick={() => setShowCreateForm((v) => !v)}
              title="Create a new notebook"
            >
              <Plus size={14} /> New notebook
            </button>
          </div>
        </div>
        {showCreateForm && (
          <div className="nb-create-bar">
            <BookOpen size={16} style={{ color: "var(--accent)" }} />
            <input
              type="text"
              className="nb-create-input"
              placeholder="Enter notebook title (e.g. Q4 Market Analysis, Compiler Design Study)…"
              value={newNotebookName}
              autoFocus
              onChange={(e) => setNewNotebookName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  onCreateNotebook(newNotebookName.trim());
                  setNewNotebookName("");
                  setShowCreateForm(false);
                } else if (e.key === "Escape") {
                  setShowCreateForm(false);
                }
              }}
            />
            <button
              type="button"
              className="primary"
              onClick={() => {
                onCreateNotebook(newNotebookName.trim());
                setNewNotebookName("");
                setShowCreateForm(false);
              }}
            >
              Create Notebook
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => setShowCreateForm(false)}
            >
              Cancel
            </button>
          </div>
        )}
        {!!notice && <div className="input-note" style={{ margin: "0 0 8px" }}>{notice}</div>}
        <div className="nb-home-grid">
          {filtered.map((nb) => {
            const hue = hueFor(nb.id);
            const count = sourceCounts[nb.id] ?? 0;
            return (
              <div key={nb.id} className="nb-home-card" onClick={() => setActiveNotebook(nb)} title={`Open ${nb.name}`}>
                <div className="nb-home-card-top">
                  <span
                    className="nb-home-card-icon"
                    style={{ background: `hsl(${hue} 45% 20%)`, color: `hsl(${hue} 80% 70%)` }}
                  >
                    <BookOpen size={16} />
                  </span>
                  <button
                    className="nb-home-card-menu"
                    title="Delete notebook"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteNotebook(nb);
                    }}
                  >
                    <MoreVertical size={14} />
                  </button>
                </div>
                <div className="nb-home-card-name">{nb.name}</div>
                <div className="nb-home-card-meta">
                  {new Date(nb.updatedAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}
                  {" · "}
                  {count} source{count === 1 ? "" : "s"}
                </div>
              </div>
            );
          })}
          <div className="nb-home-card nb-home-card-new" onClick={() => onCreateNotebook("")} title="Create a new notebook">
            <span className="nb-home-card-new-icon"><Plus size={20} /></span>
            <span>New notebook</span>
          </div>
        </div>
        {!filtered.length && (
          <div className="empty-pane" style={{ padding: "4px 26px" }}>
            {notebooks.length ? "No notebooks match your search." : "No notebooks yet — create one to start uploading documents."}
          </div>
        )}
      </div>
    );
  }

  // ---- Entered session: sources left, chat middle, cited sources right ----
  const pendingCount = sources.filter((s) => s.status !== "ready" && s.status !== "failed").length;
  const scopedCount = scopedIds.length;
  const queuedCount = sources.filter((s) => s.status === "uploaded").length;
  const parsingCount = sources.filter((s) => s.status === "parsing").length;
  const chunkingCount = sources.filter((s) => s.status === "chunking").length;
  const indexingCount = sources.filter((s) => s.status === "indexing").length;
  const readyCount = sources.filter((s) => s.status === "ready").length;
  const totalCount = sources.length;

  const overallProgressPercent = totalCount === 0 ? 0 : Math.round(
    sources.reduce((sum, s) => sum + sourceProgressPercent(s.status), 0) / totalCount
  );
  const showIngestionCard = pendingCount > 0 || Boolean(importingLink) || Boolean(isUploading);

  return (
    <div className="agent-view notebook-view">
      <div className="nb-topbar">
        <button className="nb-topbar-back" onClick={onExitToSessions} title="Back to all notebooks">
          <ArrowLeft size={16} />
        </button>
        <div className="nb-topbar-center">
          {editingName !== null ? (
            <input
              autoFocus
              value={editingName}
              onChange={(e) => setEditingName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  submitRename();
                } else if (e.key === "Escape") {
                  setEditingName(null);
                }
              }}
              onBlur={submitRename}
              className="text-field notebook-rename-field"
            />
          ) : (
            <button className="nb-topbar-title" onClick={() => setEditingName(activeNotebook.name)} title="Click to rename">
              {activeNotebook.name}
            </button>
          )}
          <span className="nb-topbar-sub">
            {stats
              ? `${stats.readySources}/${stats.sources} sources ready · ${stats.chunks} chunks · ${stats.embeddingModel || "no index yet"}`
              : "Upload sources on the left, then ask below."}
          </span>
        </div>
        <div className="nb-topbar-actions">
          <button
            className={`drawer-pill-btn${showSources ? " active" : ""}`}
            onClick={() => setShowSources((v) => !v)}
            title={showSources ? "Collapse Sources card" : "Open Sources card"}
          >
            <PanelLeft size={13} />
            <span>Sources</span>
            <em className="drawer-pill-badge">{scopedCount}/{sources.length}</em>
          </button>
          <button
            className={`drawer-pill-btn${showStudio ? " active" : ""}`}
            onClick={() => setShowStudio((v) => !v)}
            title={showStudio ? "Collapse Studio card" : "Open Studio card"}
          >
            <PanelRight size={13} />
            <span>Studio</span>
            {(documents.length + notes.length + quizzes.length + flashcards.length + mindmaps.length + summaries.length + audioOverviews.length) > 0 && (
              <em className="drawer-pill-badge">
                {documents.length + notes.length + quizzes.length + flashcards.length + mindmaps.length + summaries.length + audioOverviews.length}
              </em>
            )}
          </button>
          <button className="nb-icon-btn" onClick={onRefresh} title="Refresh sources and stats">
            <RefreshCw size={14} />
          </button>
          <button className="nb-icon-btn" onClick={exportTranscript} disabled={!activeChat?.messages.length} title="Export this chat as Markdown">
            <Download size={14} />
          </button>
        </div>
      </div>

      <div className="notebook-layout">
        {/* Left sidebar: upload + ingestion pipeline + file scope */}
        {showSources ? (
          <aside className="notebook-side notebook-side-sources" style={{ width: sourcesWidth }}>
            <div className="notebook-side-head">
              <strong className="nb-panel-title">Sources</strong>
              <div className="notebook-side-head-actions">
                <span className="nb-panel-count">{scopedCount}/{sources.length}</span>
                {excludedIds.length > 0 && (
                  <button className="pane-action" onClick={onResetScope} title="Include all sources in questions">
                    <RefreshCw size={11} />
                  </button>
                )}
                <button className="context-panel-icon" onClick={() => setShowSources(false)} title="Collapse sources panel">
                  <PanelLeft size={14} />
                </button>
              </div>
            </div>
            <div className="notebook-side-body">
              <div className="notebook-sources-toolbar">
                <button className="notebook-add-btn primary-add" onClick={onPickFiles} title="Upload documents, PDFs, PPTX, or notes">
                  <Plus size={14} /> Add sources
                </button>
                <div className="notebook-quick-add-group">
                  <button
                    className={`notebook-quick-btn${linkKind === "youtube" ? " active" : ""}`}
                    onClick={() => toggleLinkForm("youtube")}
                    title="Add a YouTube video transcript as a source"
                  >
                    <Clapperboard size={13} />
                    <span>YouTube</span>
                  </button>
                  <button
                    className={`notebook-quick-btn${linkKind === "website" ? " active" : ""}`}
                    onClick={() => toggleLinkForm("website")}
                    title="Add a website or online article as a source"
                  >
                    <Globe size={13} />
                    <span>Web URL</span>
                  </button>
                </div>
              </div>

              {linkKind && (
                <form
                  className="notebook-link-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    submitLink();
                  }}
                >
                  <div className="notebook-link-input-row">
                    <span className="notebook-link-kind-icon">
                      {linkKind === "youtube" ? <Clapperboard size={13} /> : <Globe size={13} />}
                    </span>
                    <input
                      type="text"
                      value={linkUrl}
                      onChange={(e) => setLinkUrl(e.target.value)}
                      placeholder={linkKind === "youtube" ? "Paste a YouTube link…" : "Paste a website link…"}
                      spellCheck={false}
                      autoFocus
                    />
                    <button
                      type="button"
                      className="notebook-link-cancel"
                      onClick={() => {
                        setLinkKind(null);
                        setLinkUrl("");
                      }}
                      title="Cancel"
                    >
                      <X size={12} />
                    </button>
                  </div>
                  <button
                    type="submit"
                    className="notebook-link-submit"
                    disabled={!linkUrl.trim()}
                  >
                    {linkKind === "youtube" ? "Ingest Video Transcript" : "Fetch Web Page"}
                  </button>
                </form>
              )}

              <input
                type="file"
                ref={fileInputRef}
                style={{ display: "none" }}
                multiple
                accept=".txt,.md,.markdown,.json,.csv,.tsv,.log,.tex,.pdf,.docx,.pptx,.html,.htm,.png,.jpg,.jpeg,.webp"
                onChange={(e) => {
                  if (e.target.files?.length) void onBrowserFiles(e.target.files);
                  e.target.value = "";
                }}
              />

              {sources.length > 0 && (
                <div className="nb-select-all">
                  <input
                    type="checkbox"
                    checked={allSourcesSelected}
                    onChange={toggleSelectAll}
                    title={allSourcesSelected ? "Deselect all but the first source" : "Select all sources"}
                  />
                  <span>Select all</span>
                  <small>{scopedCount}/{sources.length} selected</small>
                </div>
              )}

              {showIngestionCard && (
                <div className="notebook-ingestion-card">
                  <div className="notebook-ingestion-head">
                    <div className="notebook-ingestion-title">
                      <Loader2 size={13} className="spin" />
                      <span>
                        {importingLink
                          ? (importingLink.kind === "youtube" ? "Importing YouTube Video" : "Crawling Web Page")
                          : isUploading
                          ? "Uploading Files…"
                          : `Processing ${pendingCount} file${pendingCount === 1 ? "" : "s"}`}
                      </span>
                    </div>
                    <span className="notebook-ingestion-pill">
                      {readyCount} of {totalCount} ready ({overallProgressPercent}%)
                    </span>
                  </div>

                  {importingLink && (
                    <div className="notebook-ingestion-in-flight">
                      {importingLink.kind === "youtube" ? <Clapperboard size={12} className="spin" /> : <Globe size={12} className="spin" />}
                      <span className="in-flight-url" title={importingLink.url}>{importingLink.url}</span>
                    </div>
                  )}

                  {isUploading && !importingLink && (
                    <div className="notebook-ingestion-in-flight">
                      <UploadCloud size={12} className="spin" />
                      <span>Reading and adding files to session…</span>
                    </div>
                  )}

                  {ingestDetail && (
                    <div className="notebook-ingestion-in-flight">
                      <Cpu size={12} className="spin" />
                      <span className="in-flight-url">{ingestDetail}</span>
                    </div>
                  )}

                  <div className="notebook-ingestion-progress-track">
                    <div
                      className="notebook-ingestion-progress-fill"
                      style={{ width: `${Math.max(overallProgressPercent, importingLink || isUploading ? 12 : 5)}%` }}
                    />
                  </div>

                  <div className="notebook-ingestion-stepper">
                    <div className={`ingestion-step${queuedCount > 0 ? " active" : readyCount > 0 ? " done" : ""}`}>
                      <span className="step-dot" />
                      <span>Queued{queuedCount > 0 ? ` (${queuedCount})` : ""}</span>
                    </div>
                    <span className="step-arrow">→</span>
                    <div className={`ingestion-step${parsingCount > 0 ? " active" : ""}`}>
                      <span className="step-dot" />
                      <span>Parse{parsingCount > 0 ? ` (${parsingCount})` : ""}</span>
                    </div>
                    <span className="step-arrow">→</span>
                    <div className={`ingestion-step${chunkingCount > 0 ? " active" : ""}`}>
                      <span className="step-dot" />
                      <span>Chunk{chunkingCount > 0 ? ` (${chunkingCount})` : ""}</span>
                    </div>
                    <span className="step-arrow">→</span>
                    <div className={`ingestion-step${indexingCount > 0 ? " active" : ""}`}>
                      <span className="step-dot" />
                      <span>Index{indexingCount > 0 ? ` (${indexingCount})` : ""}</span>
                    </div>
                    <span className="step-arrow">→</span>
                    <div className={`ingestion-step${readyCount === totalCount && totalCount > 0 ? " done" : ""}`}>
                      <span className="step-dot" />
                      <span>Ready{readyCount > 0 ? ` (${readyCount})` : ""}</span>
                    </div>
                  </div>
                </div>
              )}

              <div className="notebook-sources-list">
                {sources.map((source) => {
                  const inScope = !excludedIds.includes(source.id);
                  const isProcessing = source.status !== "ready" && source.status !== "failed";
                  // The last in-scope source cannot be excluded: an empty
                  // selection would silently fall back to searching all files.
                  const isLastInScope = inScope && scopedCount <= 1;
                  return (
                    <div
                      className={`notebook-source-card${inScope ? " in-scope" : " excluded"}${isProcessing ? " is-processing" : ""}`}
                      key={source.id}
                      title={source.error || `${source.chunks} chunks · ${source.chars} chars`}
                    >
                      <div className="notebook-source-row">
                        <input
                          type="checkbox"
                          checked={inScope}
                          onChange={() => onToggleScope(source.id)}
                          disabled={isLastInScope}
                          title={isLastInScope ? "At least one source must stay selected" : inScope ? "In scope for search (click to exclude)" : "Excluded from search (click to include)"}
                          className="scope-checkbox"
                        />
                        <span className="notebook-source-icon">
                          {getSourceIcon(source.filename)}
                        </span>
                        <div className="notebook-source-info">
                          <span className="notebook-source-name" title={source.filename}>
                            {source.filename}
                          </span>
                          <div className="notebook-source-submeta">
                            {ingestionBadge(source.status)}
                            {source.status === "ready" && (
                              <span className="notebook-source-chunks">{source.chunks} chunks</span>
                            )}
                            {source.status === "failed" && source.error && (
                              <span className="notebook-source-error" title={source.error}>{source.error}</span>
                            )}
                          </div>
                        </div>
                        <div className="notebook-source-actions">
                          <button
                            className="pane-action"
                            onClick={() => onReindexSource(source.id)}
                            title={source.status === "failed" ? "Retry ingestion from raw bytes" : "Re-parse and re-index this source"}
                          >
                            <RefreshCw size={11} />
                          </button>
                          <button
                            className="pane-action danger"
                            onClick={() => onDeleteSource(source)}
                            title="Delete source and all its derived data"
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                      </div>
                      {isProcessing && (
                        <div className="notebook-source-mini-progress">
                          <div
                            className={`notebook-source-mini-bar ${source.status}`}
                            style={{ width: `${sourceProgressPercent(source.status)}%` }}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
                {!sources.length && (
                  <div className="notebook-empty-box">
                    <FolderArchive size={20} />
                    <p>No sources in this session</p>
                    <small>Upload documents, slides, videos, or web links to ground the agentic RAG.</small>
                  </div>
                )}
              </div>

              <div className="notebook-pipeline-card">
                <div className="notebook-pipeline-head">
                  <div className="notebook-pipeline-title">
                    <Workflow size={12} />
                    <span>RAG Pipeline</span>
                  </div>
                  <button
                    className="notebook-pipeline-reindex-btn"
                    onClick={onReindexAll}
                    title="Re-embed every file from stored chunks (e.g. after changing embedding model)"
                  >
                    <RefreshCw size={10} />
                    <span>Re-index all</span>
                  </button>
                </div>
                <div className="notebook-pipeline-model-row">
                  <span>Embedding</span>
                  <span className="notebook-pipeline-model-tag" title={stats?.embeddingModel || "pending"}>
                    {stats?.embeddingModel || "built-in"}
                  </span>
                </div>
                <div className="notebook-pipeline-flow">
                  <span>OCR</span>
                  <span className="notebook-flow-arrow">›</span>
                  <span>Chunk</span>
                  <span className="notebook-flow-arrow">›</span>
                  <span>Hybrid</span>
                  <span className="notebook-flow-arrow">›</span>
                  <span>Rerank</span>
                </div>
              </div>
            </div>
            <div className="context-resize notebook-resize-right" onPointerDown={startSourcesResize} title="Drag to resize sources sidebar" />
          </aside>
        ) : (
          <button className="nb-collapsed-rail nb-collapsed-rail-left" onClick={() => setShowSources(true)} title="Expand Sources card">
            <PanelLeft size={15} />
            <span className="nb-rail-label">Sources</span>
            <em className="nb-rail-count">{scopedCount}</em>
          </button>
        )}

        {/* Middle: chatting interface */}
        <div className="notebook-main">
          <ChatShell className="agent-transcript" transcriptRef={transcriptRef} scrollKey={`${messageCount}:${asking}:${streaming}`}>
            {!activeChat && <div className="empty-pane">Starting the chat… upload sources on the left, then ask.</div>}
            {activeChat && sources.length > 0 && (
              <div className="nb-overview-card">
                <div className="nb-overview-head">
                  <span className="nb-overview-badge">
                    <Sparkles size={11} />
                    Notebook Overview
                  </span>
                  <span className="nb-overview-stats">
                    {readyCount}/{sources.length} sources indexed · {stats?.chunks ?? 0} passages
                  </span>
                </div>
                <h3 className="nb-overview-title">{activeNotebook.name}</h3>
                <p className="nb-overview-summary">
                  {summaries[0]?.overview
                    ? summaries[0].overview
                    : stats?.digest?.topics?.length
                      ? `Auto-indexed research workspace covering ${stats.digest.topics.slice(0, 6).join(", ")}. Ask questions below to retrieve cited passages or generate Studio outputs.`
                      : `Grounded workspace with ${sources.length} uploaded source${sources.length === 1 ? "" : "s"} (${sources.slice(0, 3).map((s) => s.filename).join(", ")}${sources.length > 3 ? "…" : ""}). Every answer cites exact source passages.`}
                </p>
                {stats?.digest?.topics && stats.digest.topics.length > 0 && (
                  <div className="nb-overview-topics">
                    {stats.digest.topics.slice(0, 8).map((topic) => (
                      <span key={topic} className="nb-topic-pill">{topic}</span>
                    ))}
                  </div>
                )}
                <div className="nb-overview-questions">
                  <button
                    type="button"
                    className="nb-question-chip"
                    onClick={() => setDraft("Synthesize an executive overview of all in-scope sources with key findings.")}
                  >
                    <Sparkles size={12} />
                    <span>Executive synthesis</span>
                  </button>
                  <button
                    type="button"
                    className="nb-question-chip"
                    onClick={() => setDraft("What are the core arguments, methodologies, and supporting evidence across these sources?")}
                  >
                    <BookOpen size={12} />
                    <span>Core arguments & evidence</span>
                  </button>
                  <button
                    type="button"
                    className="nb-question-chip"
                    onClick={() => setDraft("Identify any contradictions, trade-offs, or open questions between the uploaded documents.")}
                  >
                    <HelpCircle size={12} />
                    <span>Compare & find gaps</span>
                  </button>
                </div>
              </div>
            )}
            {activeChat && !activeChat.messages.length && !streaming && (
              <div className="empty-agent">
                <div className="empty-agent-icon">
                  <Sparkles size={20} />
                </div>
                <h2>Grounded Notebook Discussion</h2>
                <p>
                  Ask questions, explore concepts, or generate documents grounded in your sources.
                  The agent searches your index, quotes passages, and plans multi-step research.
                </p>
                <div className="home-suggestions">
                  <button className="home-suggestion" onClick={() => setDraft("Give me a comprehensive summary of all in-scope sources.")}>
                    <FileText size={13} />
                    <span>Summarize sources</span>
                  </button>
                  <button className="home-suggestion" onClick={() => setDraft("What are the key concepts, definitions, and theories covered?")}>
                    <BookOpen size={13} />
                    <span>Key concepts</span>
                  </button>
                  <button className="home-suggestion" onClick={() => setDraft("Create a practice quiz with 5 questions based on these documents.")}>
                    <HelpCircle size={13} />
                    <span>Quiz me</span>
                  </button>
                  <button className="home-suggestion" onClick={() => setDraft("Compare the main arguments and find any points of agreement or disagreement.")}>
                    <Sparkles size={13} />
                    <span>Compare perspectives</span>
                  </button>
                </div>
              </div>
            )}
            {activeChat?.messages.map((message, index) => (
              <div key={`${message.createdAt}-${index}`} className={`chat-item ${message.role}${message.metadata?.refused ? " refused" : ""}`}>
                <div className="chat-author">
                  {message.role === "assistant" ? (
                    <>
                      <span className="agent-avatar">
                        <BookOpen size={12} />
                      </span>{" "}
                      Notebook
                    </>
                  ) : (
                    <>
                      <span className="you-avatar">ME</span> You
                    </>
                  )}
                  <time>{timeLabel(message.createdAt)}</time>
                </div>
                {message.role === "assistant" ? (
                  // Inline [Sn] markers become clickable anchors that deep-link
                  // to the source passage (the same CitationHoverChip targets):
                  // citations were reachable only through the collapsed list
                  // below, so a claim's evidence took two clicks to find.
                  <div
                    onClickCapture={(e) => {
                      const anchor = (e.target as HTMLElement).closest("a");
                      const href = anchor?.getAttribute("href") || "";
                      const match = /^#cite-S(\d+)$/.exec(href);
                      if (!match) return;
                      const cite = message.citations?.find((c) => c.index === Number(match[1]));
                      if (!cite) return;
                      e.preventDefault();
                      e.stopPropagation();
                      onOpenPassage(cite.chunkId);
                    }}
                  >
                    <RichMarkdown source={linkInlineCitations(message.text, message.citations)} className="chat-message-text" />
                  </div>
                ) : (
                  <div className="chat-text">{message.text}</div>
                )}
                {message.role === "assistant" && !!message.steps?.length && (
                  <div style={{ margin: "6px 0" }}>
                    <ActivityGroupView
                      events={message.steps.map((st) => ({
                        role: "event",
                        text: st.title,
                        kind: (st.status === "failed" ? "error" : "tool") as any,
                        detail: st.detail,
                        createdAt: message.createdAt,
                      }))}
                      running={false}
                      currentText={`${message.steps.length} research step${message.steps.length === 1 ? "" : "s"} completed`}
                    />
                  </div>
                )}
                {message.role === "assistant" && Boolean(message.text?.trim()) && (
                  <div className="nb-answer-actions">
                    <CopyTextButton text={message.text} />
                    <button
                      className="nb-save-note-btn"
                      onClick={() => onSaveNote({ title: message.text.slice(0, 60), content: message.text, citations: message.citations || [] })}
                      title="Save this answer as a cited note"
                    >
                      <FileText size={11} /> Save to notes
                    </button>
                    {onHandoffToCode && (
                      <button
                        className="nb-save-note-btn"
                        onClick={() => {
                          const sourcesText = message.citations?.length
                            ? `\n\nReferenced Notebook Sources:\n` + message.citations.map((c) => `- ${c.sourceName} (${c.heading}): "${c.snippet || c.excerpt}"`).join("\n")
                            : "";
                          onHandoffToCode(`Implement the following based on our research:\n\n${message.text}${sourcesText}`);
                        }}
                        title="Send this research & citations to Code Mode to implement"
                      >
                        <Code2 size={11} /> Send to Code
                      </button>
                    )}
                    {onHandoffToHome && (
                      <button
                        className="nb-save-note-btn"
                        onClick={() => {
                          const sourcesText = message.citations?.length
                            ? `\n\nSources:\n` + message.citations.map((c) => `- ${c.sourceName} (${c.heading}): "${c.snippet || c.excerpt}"`).join("\n")
                            : "";
                          onHandoffToHome(`Create a presentation / deliverable based on this:\n\n${message.text}${sourcesText}`);
                        }}
                        title="Send this research & citations to Home Mode to create deliverables"
                      >
                        <Presentation size={11} /> Create in Home
                      </button>
                    )}
                  </div>
                )}
                {message.role === "assistant" && message.metadata?.refused && (
                  <span className="eval-pill" style={{ borderColor: verdictColor("ungrounded") }} title="The groundedness gate refused rather than guessing">
                    not in your files
                  </span>
                )}
                {message.role === "assistant" && message.evaluation && (
                  <span
                    className="eval-pill"
                    style={{ borderColor: verdictColor(message.evaluation.verdict) }}
                    title={"citationCoverage" in message.evaluation
                      ? `Structural citation check only. It verifies that prose claims carry registered [Sn] markers; it does not verify that a passage entails a claim.${message.evaluation.issues?.length ? `\n${message.evaluation.issues.join("\n")}` : ""}`
                      : (message.evaluation.issues || []).join("\n") || "Legacy groundedness evaluation"}
                  >
                    {"citationCoverage" in message.evaluation
                      ? `citation coverage ${Math.round(message.evaluation.citationCoverage * 100)}% · ${message.evaluation.verdict === "grounded" ? "well-cited" : message.evaluation.verdict === "partial" ? "citation gaps" : "citation check failed"}`
                      : `groundedness ${message.evaluation.groundedness}/10 · ${message.evaluation.verdict}`}
                  </span>
                )}
                {message.role === "assistant" && !!message.citations?.length && (
                  <details className="retrieval-trace citation-trace" style={{ marginTop: 8 }}>
                    <summary>citations ({message.citations.length} passage{message.citations.length === 1 ? "" : "s"})</summary>
                    <div className="citation-list" style={{ marginTop: 6, display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {message.citations.map((cite) => (
                        <CitationHoverChip key={cite.chunkId} citation={cite} onOpenPassage={onOpenPassage} />
                      ))}
                    </div>
                  </details>
                )}
                {message.role === "assistant" && !!message.retrieval?.length && (
                  <details className="retrieval-trace">
                    <summary>retrieval trace ({message.retrieval.length} passages{message.metadata?.routing ? ` · ${message.metadata.routing}` : ""})</summary>
                    {message.retrieval.map((r) => (
                      <div key={r.chunkId} className="retrieval-row">
                        <span>{r.score.toFixed(3)}</span>
                        <span>{r.methods.join("+")}</span>
                        <span>{r.sourceName}</span>
                      </div>
                    ))}
                  </details>
                )}
              </div>
            ))}
            {asking && (
              <ActivityGroupView
                events={[
                  ...(workingSteps.length ? workingSteps : ["Starting the notebook agent…"]).map((step, index) => ({
                    role: "event" as const,
                    text: step,
                    kind: (step.startsWith("Working:") || step.includes("·") ? "tool" : "status") as any,
                    createdAt: new Date(Date.now() - (workingSteps.length - index) * 1000).toISOString(),
                  })),
                  // Live reasoning block: the accumulated thinking deltas ride
                  // at the end of the feed as a THINKING step (Claude-Code-style),
                  // expandable with the full reasoning text inside.
                  ...(agentThinking.trim()
                    ? [{ role: "event" as const, text: agentThinking, kind: "thinking" as any, detail: agentThinking, createdAt: new Date().toISOString() }]
                    : []),
                ]}
                running={true}
                currentText={
                  streaming
                    ? "Synthesizing grounded answer…"
                    : workingSteps[workingSteps.length - 1] || "Agentic research in progress…"
                }
              />
            )}
            {!!streaming && (
              <div className="chat-item assistant streaming">
                <div className="chat-author">
                  <span className="agent-avatar">
                    <BookOpen size={12} />
                  </span>{" "}
                  Notebook
                </div>
                <RichMarkdown source={streaming} className="chat-message-text" />
                <span className="stream-caret">▍</span>
              </div>
            )}
          </ChatShell>
          <div className="agent-input-area">
            <SlidingPlanDrawer
              plan={latestPlan?.plan}
              running={asking}
              isInterrupted={latestPlan?.isInterrupted}
              onContinue={() => void onAsk()}
            />
            <div className="agent-input" style={{ position: "relative" }}>
              {slashQuery !== null && matchingCommands.length > 0 && (
                <SlashCommandPopup
                  filter={slashQuery}
                  items={matchingCommands}
                  customCommands={customCommands}
                  defaults={[]}
                  scope="notebook"
                  onSelect={handleSlashSelect}
                  selectedIndex={slashIndex}
                />
              )}
              <textarea
                ref={askTextareaRef}
                value={draft}
                onChange={(e) =>
                  handleDraftChange(
                    e.target.value,
                    e.target.selectionStart || e.target.value.length
                  )
                }
                onSelect={(e) => {
                  const target = e.currentTarget;
                  updateCursorTriggers(target.value, target.selectionStart || target.value.length);
                }}
                onKeyDown={handleKeyDown}
                placeholder={excludedIds.length ? `Ask ${scopedCount} selected file${scopedCount === 1 ? "" : "s"}… (Enter to send)` : "Ask about your sources… (Enter to send)"}
                rows={3}
              />
              <div className="input-footer">
                <div className="input-left">
                  <span
                    className="nb-source-chip"
                    title={excludedIds.length ? `${scopedCount} of ${sources.length} sources in scope` : `All ${sources.length} sources in scope`}
                  >
                    <FileText size={10} /> {scopedCount}/{sources.length} sources
                  </span>
                  <ModelSelect
                    selectedProviderId={selectedProviderId}
                    selectedModel={selectedModel}
                    selectedEffort={selectedEffort}
                    providers={providers}
                    definitions={definitions}
                    switchModel={switchModel}
                    switchEffort={switchEffort}
                    onOpenProviders={onOpenProviders}
                    sessionUsage={notebookSessionUsage}
                    contextUsage={notebookContextUsage}
                    activeSessionId={activeChat?.id}
                    canCompact={false}
                  />
                </div>
                <button className={`send-button${asking ? " stop" : ""}`} disabled={(!asking && !draft.trim()) || (!hasProvider && !asking)} onClick={asking ? onStop : onAsk} title={asking ? "Stop" : "Ask notebook"}>
                  {asking ? <Square size={13} fill="currentColor" /> : <ArrowUp size={16} />}
                </button>
              </div>
            </div>
            {!!notice && <div className="input-note">{notice}</div>}
            {!notice && <div className="input-note nb-disclaimer">Notebook answers are grounded in your sources — verify the citations.</div>}
            {!hasProvider && <div className="input-note">Configure a provider (top right) to chat.</div>}
          </div>
        </div>

        {/* Right sidebar: Studio (output types on top, generated outputs below) */}
        {showStudio ? (
          <aside className="notebook-side notebook-side-studio" style={{ width: studioWidth }}>
            <div className="context-resize" onPointerDown={startStudioResize} title="Drag to resize studio sidebar" />
            <div className="notebook-side-head">
              <strong className="nb-panel-title">Studio</strong>
              <div className="notebook-side-head-actions">
                <button className="context-panel-icon" onClick={() => setShowStudio(false)} title="Collapse studio panel">
                  <PanelRight size={14} />
                </button>
              </div>
            </div>
            <div className="notebook-side-body">
              <StudioPanel
                generating={generatingDoc}
                generatingQuiz={generatingQuiz}
                generatingFlashcards={generatingFlashcards}
                generatingMindmap={generatingMindmap}
                generatingSummary={generatingSummary}
                generatingAudio={generatingAudio}
                hasSources={sources.length > 0}
                docSteps={docSteps}
                quizSteps={quizSteps}
                fichesSteps={fichesSteps}
                mapSteps={mapSteps}
                summarySteps={summarySteps}
                audioSteps={audioSteps}
                onGenerate={onGenerateDocument}
                onCancelGeneration={onCancelGeneration}
                onGenerateQuiz={onGenerateQuiz}
                onGenerateFlashcards={onGenerateFlashcards}
                onGenerateMindmap={onGenerateMindmap}
                onGenerateSummary={onGenerateSummary}
                onGenerateAudio={onGenerateAudio}
              />

              <div className="context-section-title" style={{ marginTop: 12 }}>
                <span>OUTPUTS</span><small>{documents.length + notes.length + quizzes.length + flashcards.length + mindmaps.length + summaries.length + audioOverviews.length}</small>
              </div>
              <div className="nb-output-list">
                {audioOverviews.map((audio) => (
                  <div className="nb-output-row clickable" key={audio.id} onClick={() => { setViewDocId(null); setViewNoteId(null); setViewQuizId(null); setViewFichesId(null); setViewMapId(null); setViewSummaryId(null); setViewAudioId(audio.id); }} title="Listen to this Audio Overview">
                    <span className="nb-output-icon tone-audio" style={{ color: "#f59e0b" }}><Headphones size={13} /></span>
                    <div className="nb-output-main">
                      <strong className="nb-output-title">{audio.title}</strong>
                      <span className="nb-output-meta">~{audio.durationMinutes} min · {audio.turns.length} turns · {relTime(audio.createdAt)}</span>
                    </div>
                    <button className="nb-output-menu" onClick={(e) => { e.stopPropagation(); onDeleteAudio(audio); }} title="Delete audio overview"><MoreVertical size={13} /></button>
                  </div>
                ))}
                {summaries.map((summary) => (
                  <div className="nb-output-row clickable" key={summary.id} onClick={() => { setViewDocId(null); setViewNoteId(null); setViewQuizId(null); setViewFichesId(null); setViewMapId(null); setViewAudioId(null); setViewSummaryId(summary.id); }} title="Read this summary">
                    <span className="nb-output-icon tone-summary"><Sparkles size={13} /></span>
                    <div className="nb-output-main">
                      <strong className="nb-output-title">{summary.title}</strong>
                      <span className="nb-output-meta">{summary.citations.length} sources · {relTime(summary.createdAt)}</span>
                    </div>
                    <button className="nb-output-menu" onClick={(e) => { e.stopPropagation(); onDeleteSummary(summary); }} title="Delete summary"><MoreVertical size={13} /></button>
                  </div>
                ))}
                {mindmaps.map((map) => (
                  <div className="nb-output-row clickable" key={map.id} onClick={() => { setViewDocId(null); setViewNoteId(null); setViewQuizId(null); setViewFichesId(null); setViewSummaryId(null); setViewAudioId(null); setViewMapId(map.id); }} title="Open this mind map">
                    <span className="nb-output-icon tone-mindmap"><Network size={13} /></span>
                    <div className="nb-output-main">
                      <strong className="nb-output-title">{map.title}</strong>
                      <span className="nb-output-meta">{map.citations.length} sources · {relTime(map.createdAt)}</span>
                    </div>
                    <button className="nb-output-menu" onClick={(e) => { e.stopPropagation(); onDeleteMindmap(map); }} title="Delete mind map"><MoreVertical size={13} /></button>
                  </div>
                ))}
                {flashcards.map((set) => (
                  <div className="nb-output-row clickable" key={set.id} onClick={() => { setViewDocId(null); setViewNoteId(null); setViewQuizId(null); setViewMapId(null); setViewSummaryId(null); setViewAudioId(null); setViewFichesId(set.id); }} title="Study these flashcards">
                    <span className="nb-output-icon tone-flashcards"><Layers size={13} /></span>
                    <div className="nb-output-main">
                      <strong className="nb-output-title">{set.title}</strong>
                      <span className="nb-output-meta">{set.citations.length} sources · {relTime(set.createdAt)}</span>
                    </div>
                    <button className="nb-output-menu" onClick={(e) => { e.stopPropagation(); onDeleteFlashcards(set); }} title="Delete flashcards"><MoreVertical size={13} /></button>
                  </div>
                ))}
                {quizzes.map((quiz) => (
                  <div className="nb-output-row clickable" key={quiz.id} onClick={() => { setViewDocId(null); setViewNoteId(null); setViewFichesId(null); setViewMapId(null); setViewSummaryId(null); setViewAudioId(null); setViewQuizId(quiz.id); }} title="Take this quiz">
                    <span className="nb-output-icon tone-quiz"><HelpCircle size={13} /></span>
                    <div className="nb-output-main">
                      <strong className="nb-output-title">{quiz.title}</strong>
                      <span className="nb-output-meta">{quiz.citations.length} sources · {relTime(quiz.createdAt)}</span>
                    </div>
                    <button className="nb-output-menu" onClick={(e) => { e.stopPropagation(); onDeleteQuiz(quiz); }} title="Delete quiz"><MoreVertical size={13} /></button>
                  </div>
                ))}
                {documents.map((doc) => (
                  <div className="nb-output-row clickable" key={doc.id} onClick={() => { setViewNoteId(null); setViewQuizId(null); setViewFichesId(null); setViewMapId(null); setViewSummaryId(null); setViewAudioId(null); setViewDocId(doc.id); }} title="Open in window">
                    <span className="nb-output-icon tone-doc"><FileText size={13} /></span>
                    <div className="nb-output-main">
                      <strong className="nb-output-title">{doc.title}</strong>
                      <span className="nb-output-meta">{doc.citations.length} sources · {relTime(doc.createdAt)}</span>
                    </div>
                    <button className="nb-output-menu" onClick={(e) => { e.stopPropagation(); onDownloadDocument(doc.id); }} title={`Download ${doc.filename}`}><Download size={13} /></button>
                    <button className="nb-output-menu" onClick={(e) => { e.stopPropagation(); onDeleteDocument(doc); }} title="Delete document"><MoreVertical size={13} /></button>
                  </div>
                ))}
                {notes.map((note) => (
                  <div className="nb-output-row clickable" key={note.id} onClick={() => { setViewDocId(null); setViewQuizId(null); setViewFichesId(null); setViewMapId(null); setViewSummaryId(null); setViewAudioId(null); setViewNoteId(note.id); }} title="Open in window">
                    <span className="nb-output-icon tone-note"><FileText size={13} /></span>
                    <div className="nb-output-main">
                      <strong className="nb-output-title">{note.title}</strong>
                      <span className="nb-output-meta">{note.citations.length} sources · {relTime(note.createdAt)}</span>
                    </div>
                    <button className="nb-output-menu" onClick={(e) => { e.stopPropagation(); onDeleteNote(note); }} title="Delete note"><MoreVertical size={13} /></button>
                  </div>
                ))}
                {!audioOverviews.length && !documents.length && !notes.length && !quizzes.length && !flashcards.length && !mindmaps.length && !summaries.length && (
                  <div className="notebook-empty-box" style={{ padding: '16px 12px' }}>
                    <Sparkles size={20} />
                    <p>No outputs yet</p>
                    <small>Generate summaries, mind maps, quizzes, flashcards, or reports from the studio tiles above.</small>
                  </div>
                )}
              </div>
              {latestAnswer && (
                <button
                  className="new-session-btn nb-add-note-btn"
                  onClick={() => onSaveNote({ title: latestAnswer.text.slice(0, 60), content: latestAnswer.text, citations: latestAnswer.citations || [] })}
                  title="Save the latest grounded answer as a cited note"
                  style={{ marginTop: 8 }}
                >
                  <Plus size={13} /> Add note
                </button>
              )}

              <div className="notebook-goal-card">
                <div className="notebook-goal-head">
                  <div className="notebook-goal-title">
                    <Compass size={12} />
                    <span>Notebook Goal & Persona</span>
                  </div>
                </div>
                <textarea
                  className="text-field notebook-instructions"
                  value={instructionDraft}
                  onChange={(event) => setInstructionDraft(event.target.value)}
                  placeholder="Tell the notebook how to help: e.g. teach me like a professor, compare evidence, use concise bullet points…"
                  rows={3}
                  style={{ margin: 0 }}
                />
                <button
                  className="notebook-goal-save-btn"
                  onClick={() => onSaveInstructions(instructionDraft)}
                  disabled={instructionDraft === settings.instructions}
                >
                  <Check size={12} /> Save goal
                </button>
              </div>

              {stats?.digest && !!stats.digest.topics.length && (
                <>
                  <div className="context-section-title" style={{ marginTop: 12 }}><span>SESSION DIGEST</span></div>
                  <div className="digest-topics">{stats.digest.topics.join(" · ")}</div>
                </>
              )}
              {!!evalSummary && (
                <div className="settings-note" style={{ margin: "8px 0" }} title="Structural citation coverage across new answers; this does not measure whether each cited passage semantically supports its claim.">
                  <span>⌀ citation coverage {evalSummary.avgPct}% across {evalSummary.count} answer{evalSummary.count === 1 ? "" : "s"}</span>
                </div>
              )}
              <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
                <button className="new-session-btn" onClick={exportTranscript} disabled={!activeChat?.messages.length} title="Download this chat as Markdown">
                  <Download size={13} /> Export chat
                </button>
              </div>
            </div>
          </aside>
        ) : (
          <button className="nb-collapsed-rail nb-collapsed-rail-right" onClick={() => setShowStudio(true)} title="Expand Studio card">
            <PanelRight size={15} />
            <span className="nb-rail-label">Studio</span>
            <em className="nb-rail-count">
              {documents.length + notes.length + quizzes.length + flashcards.length + mindmaps.length + summaries.length + audioOverviews.length}
            </em>
          </button>
        )}
      </div>
      {passage && <SourcePassageModal passage={passage} onClose={onClosePassage} onAction={(action) => onPassageAction(action, passage)} />}
      {viewDoc && activeNotebook && (
        <FilePreviewModal
          filePath={viewDoc.filename}
          load={() => window.nexus.notebookReadDocument(activeNotebook.id, viewDoc.id)}
          onClose={() => setViewDocId(null)}
          onDownload={() => onDownloadDocument(viewDoc.id)}
        />
      )}
      {viewNote && (
        <DocumentViewerModal
          title={viewNote.title}
          subtitle={`Saved note · created ${new Date(viewNote.createdAt).toLocaleString()}`}
          meta={`${viewNote.citations.length} cited passage${viewNote.citations.length === 1 ? "" : "s"}`}
          markdown={viewNote.content}
          citations={viewNote.citations}
          onClose={() => setViewNoteId(null)}
        />
      )}
      {viewQuiz && (
        <QuizPlayerModal quiz={viewQuiz} onClose={() => setViewQuizId(null)} />
      )}
      {viewFiches && (
        <FlashcardPlayerModal set={viewFiches} onClose={() => setViewFichesId(null)} />
      )}
      {viewMap && (
        <MindmapViewerModal map={viewMap} onClose={() => setViewMapId(null)} />
      )}
      {viewSummary && (
        <DocumentViewerModal
          title={viewSummary.title}
          subtitle={`${viewSummary.length === "brief" ? "Brief" : viewSummary.length === "standard" ? "Standard" : "Detailed"} summary · ${viewSummary.sections.length} sections · topic: ${viewSummary.topic}`}
          meta={`${viewSummary.citations.length} cited passage${viewSummary.citations.length === 1 ? "" : "s"}`}
          prompt={viewSummary.topic}
          markdown={summaryToMarkdown(viewSummary)}
          citations={viewSummary.citations}
          onClose={() => setViewSummaryId(null)}
        />
      )}
      {viewAudio && (
        <AudioPlayerModal
          audio={viewAudio}
          onClose={() => setViewAudioId(null)}
          onAskFollowUp={(q) => {
            setDraft(q);
          }}
        />
      )}
    </div>
  );
}
