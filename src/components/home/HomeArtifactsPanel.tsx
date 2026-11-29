import React, { useMemo, useState } from "react";
import {
  Code2,
  Download,
  ExternalLink,
  Eye,
  File,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Presentation,
  RefreshCw,
  Search,
  Table2,
} from "lucide-react";
import { formatAttachmentSize } from "../../utils/attachments.js";
import type { ArtifactCategory, SessionArtifactEntry } from "../../utils/session-artifacts.js";

export interface HomeArtifactsPanelProps {
  artifacts: SessionArtifactEntry[];
  selectedPath?: string | null;
  sessionTitle?: string;
  running?: boolean;
  onSelectArtifact: (artifactPath: string) => void;
  onDownloadArtifact?: (artifactPath: string) => void;
  onOpenExternal?: (artifactPath: string) => void;
  onRefresh?: () => void;
}

function CategoryIcon({ category }: { category: ArtifactCategory }) {
  switch (category) {
    case "presentation":
      return <Presentation size={15} />;
    case "document":
      return <FileText size={15} />;
    case "spreadsheet":
      return <Table2 size={15} />;
    case "image":
      return <ImageIcon size={15} />;
    case "code":
      return <Code2 size={15} />;
    default:
      return <File size={15} />;
  }
}

function formatArtifactTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export const HomeArtifactsPanel: React.FC<HomeArtifactsPanelProps> = ({
  artifacts,
  selectedPath,
  sessionTitle,
  running = false,
  onSelectArtifact,
  onDownloadArtifact,
  onOpenExternal,
  onRefresh,
}) => {
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return artifacts;
    return artifacts.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.path.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q)
    );
  }, [artifacts, query]);

  return (
    <div className="home-artifacts-panel" role="region" aria-label="Session Artifacts">
      <div className="home-artifacts-header">
        <div className="home-artifacts-title-wrap">
          <FolderOpen size={14} className="home-artifacts-title-icon" />
          <div style={{ minWidth: 0 }}>
            <div className="home-artifacts-title-row">
              <span className="home-artifacts-title">Session Artifacts</span>
              <span className="home-artifacts-count">{artifacts.length}</span>
            </div>
            {sessionTitle && (
              <div className="home-artifacts-subtitle" title={sessionTitle}>
                {sessionTitle}
              </div>
            )}
          </div>
        </div>
        {onRefresh && (
          <button
            type="button"
            className="home-artifacts-icon-btn"
            onClick={onRefresh}
            title="Refresh session artifacts"
            aria-label="Refresh session artifacts"
          >
            <RefreshCw size={12} className={running ? "spin" : ""} />
          </button>
        )}
      </div>

      {artifacts.length >= 4 && (
        <div className="home-artifacts-search">
          <Search size={12} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter artifacts…"
            aria-label="Filter session artifacts"
          />
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="home-artifacts-empty">
          <FolderOpen size={24} style={{ opacity: 0.45 }} />
          <strong>{artifacts.length === 0 ? "No artifacts in this session yet" : "No matching artifacts"}</strong>
          <span>
            {artifacts.length === 0
              ? "Generated reports, slide decks, spreadsheets, images, and canvas files created in this chat will appear here."
              : "Try a different filename or extension filter."}
          </span>
        </div>
      ) : (
        <div className="home-artifacts-list">
          {filtered.map((item) => {
            const isSelected = selectedPath === item.path;
            const slash = item.path.lastIndexOf("/");
            const folder = slash >= 0 ? item.path.slice(0, slash) : "";
            const timeStr = formatArtifactTime(item.modified);
            return (
              <div
                key={item.path}
                role="button"
                tabIndex={0}
                className={`home-artifact-row${isSelected ? " active" : ""}`}
                onClick={() => onSelectArtifact(item.path)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectArtifact(item.path);
                  }
                }}
                title={`Preview ${item.path}`}
              >
                <div className={`home-artifact-icon cat-${item.category}`}>
                  <CategoryIcon category={item.category} />
                </div>
                <div className="home-artifact-meta">
                  <div className="home-artifact-name-row">
                    <span className="home-artifact-name">{item.name}</span>
                    {item.ext && <span className="home-artifact-ext">{item.ext}</span>}
                  </div>
                  <div className="home-artifact-sub">
                    {folder && <span className="home-artifact-folder">{folder}</span>}
                    {typeof item.size === "number" && <span>{formatAttachmentSize(item.size)}</span>}
                    {timeStr && <span>{timeStr}</span>}
                  </div>
                </div>
                <div className="home-artifact-actions" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="home-artifacts-icon-btn"
                    onClick={() => onSelectArtifact(item.path)}
                    title="Preview in Canvas"
                    aria-label={`Preview ${item.name}`}
                  >
                    <Eye size={12} />
                  </button>
                  {onDownloadArtifact && (
                    <button
                      type="button"
                      className="home-artifacts-icon-btn"
                      onClick={() => onDownloadArtifact(item.path)}
                      title="Save / Download"
                      aria-label={`Download ${item.name}`}
                    >
                      <Download size={12} />
                    </button>
                  )}
                  {onOpenExternal && (
                    <button
                      type="button"
                      className="home-artifacts-icon-btn"
                      onClick={() => onOpenExternal(item.path)}
                      title="Open file"
                      aria-label={`Open ${item.name}`}
                    >
                      <ExternalLink size={12} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
