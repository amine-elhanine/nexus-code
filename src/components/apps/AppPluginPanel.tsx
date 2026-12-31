import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ExternalLink,
  FolderOpen,
  Loader2,
  RefreshCw,
  Sparkles,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { ConfirmModal } from "../../modals/ConfirmModal.js";
import { appModeLabel, getAppPluginMeta } from "../../utils/appPlugins.js";
import { AppPluginIcon } from "./AppPluginIcon.js";
import { AppResourcePreview } from "./AppResourcePreview.js";

type AppResourceRecord = {
  id: string;
  appId: string;
  sessionId: string;
  name: string;
  originalPath: string;
  storedPath: string;
  imported: boolean;
  active?: boolean;
  size?: number;
  openedAt: string;
  updatedAt: string;
};

type ObsidianVaultNote = {
  vault: string;
  path: string;
  relativePath: string;
  title: string;
};

/**
 * Right-sidebar workspace for a document app plugin (Presentations, Documents,
 * Spreadsheets, Notes). The user opens/imports a resource here; it renders
 * inline and is bound to the current session so the agent's MCP tools
 * (mcp__presentations__*, mcp__documents__*, …) can read, edit, and delete it.
 */
export function AppPluginPanel({
  appId,
  sessionId,
  mode,
  workspaceFiles = [],
  onCloseTab,
}: {
  appId: string;
  sessionId: string;
  mode?: "home" | "code" | "notebook";
  workspaceFiles?: Array<{ path: string }>;
  onCloseTab?: () => void;
}) {
  const api = window.nexus;
  const meta = getAppPluginMeta(appId);
  const [resources, setResources] = useState<AppResourceRecord[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [slideInfo, setSlideInfo] = useState<{ slide: number; total: number } | null>(null);
  const [vaultNotes, setVaultNotes] = useState<ObsidianVaultNote[]>([]);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeId;

  const bumpPreview = useCallback(() => setReloadTick((tick) => tick + 1), []);
  const handleSlideChange = useCallback((slide: number, total: number) => {
    setSlideInfo({ slide, total });
  }, []);

  const loadResources = useCallback(
    async (preferredId?: string) => {
      try {
        const list = await api.listAppResources(sessionId);
        const mine = (Array.isArray(list) ? list : []).filter(
          (record: AppResourceRecord) => record.appId === appId
        );
        setResources(mine);
        setActiveId((prev) => {
          if (preferredId && mine.some((record) => record.id === preferredId)) return preferredId;
          if (prev && mine.some((record) => record.id === prev)) return prev;
          return mine.find((record) => record.active)?.id || mine[mine.length - 1]?.id || null;
        });
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not load the session's documents.");
      } finally {
        setLoading(false);
      }
    },
    [api, sessionId, appId]
  );

  useEffect(() => {
    setLoading(true);
    setSlideInfo(null);
    setNotice(null);
    void loadResources();
  }, [loadResources]);

  useEffect(() => {
    if (typeof api.onAppResourcesChanged !== "function") return;
    const off = api.onAppResourcesChanged((payload) => {
      if (!payload) return;
      if (payload.sessionId && payload.sessionId !== sessionId) return;
      if (payload.appId && payload.appId !== appId) return;
      const selectId =
        payload.reason === "open" || payload.reason === "active" ? payload.resourceId : undefined;
      void loadResources(selectId);
      bumpPreview();
    });
    return () => {
      if (typeof off === "function") off();
    };
  }, [api, sessionId, appId, loadResources, bumpPreview]);

  useEffect(() => {
    if (appId !== "obsidian") {
      setVaultNotes([]);
      return;
    }
    let cancelled = false;
    if (typeof api.listObsidianVaultNotes === "function") {
      void api
        .listObsidianVaultNotes()
        .then((list) => {
          if (!cancelled) setVaultNotes(Array.isArray(list) ? list : []);
        })
        .catch(() => { /* vault listing is best-effort */ });
    }
    return () => {
      cancelled = true;
    };
  }, [api, appId]);

  const activeResource = resources.find((record) => record.id === activeId) || null;

  useEffect(() => {
    setSlideInfo(null);
  }, [activeId]);

  const workspaceOptions = useMemo(() => {
    if (!meta) return [];
    const exts = meta.extensions.map((ext) => ext.toLowerCase());
    const seen = new Set<string>();
    const out: Array<{ path: string; name: string }> = [];
    for (const file of workspaceFiles || []) {
      if (!file?.path || seen.has(file.path)) continue;
      const label = file.path.split("/").pop() || file.path;
      const lower = label.toLowerCase();
      if (!exts.some((ext) => lower.endsWith(ext))) continue;
      seen.add(file.path);
      out.push({ path: file.path, name: label });
      if (out.length >= 100) break;
    }
    return out;
  }, [workspaceFiles, meta]);

  if (!meta) {
    return (
      <div className="app-panel app-panel-unsupported">
        <TriangleAlert size={18} />
        <span>This app does not have a sidebar workspace yet. Use Open to launch it externally.</span>
      </div>
    );
  }

  const handlePick = async () => {
    setBusy("pick");
    setError(null);
    try {
      const record = await api.pickAppResource(appId, sessionId, mode);
      if (record) {
        await loadResources(record.id);
        bumpPreview();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open the file.");
    } finally {
      setBusy(null);
    }
  };

  const handleOpenWorkspace = async (path: string) => {
    if (!path) return;
    setBusy("workspace");
    setError(null);
    setNotice(null);
    try {
      const record = await api.openAppResource({ appId, sessionId, path, mode });
      await loadResources(record.id);
      bumpPreview();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open that workspace file.");
    } finally {
      setBusy(null);
    }
  };

  const handleSelect = async (resourceId: string) => {
    setActiveId(resourceId);
    try {
      const list = await api.setActiveAppResource(sessionId, appId, resourceId);
      const mine = (Array.isArray(list) ? list : []).filter(
        (record: AppResourceRecord) => record.appId === appId
      );
      setResources(mine);
      bumpPreview();
    } catch {
      /* selection is local even if persisting fails */
    }
  };

  const handleRemove = async () => {
    if (!activeResource) return;
    setConfirmRemove(false);
    setBusy("remove");
    try {
      await api.deleteAppResource(sessionId, activeResource.id);
      await loadResources();
      bumpPreview();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove the document.");
    } finally {
      setBusy(null);
    }
  };

  const handleOpenExternal = async () => {
    if (!activeResource) return;
    setNotice(null);
    try {
      await api.openAppResourceExternal(sessionId, activeResource.id);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not open the file in the desktop app.");
    }
  };

  const handleCreateDesign = async () => {
    setBusy("create");
    setError(null);
    setNotice(null);
    try {
      const created = await api.createDesignResource(sessionId, undefined, mode);
      await loadResources(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create a new design file.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="app-panel">
      <div className="app-panel-head">
        <div className="app-panel-title">
          <span className={`app-panel-icon app-${appId}`}>
            <AppPluginIcon appId={appId} size={16} />
          </span>
          <div className="app-panel-title-text">
            <strong>{meta.title}</strong>
            <small>MCP · {meta.mcpServer}{mode ? ` · ${appModeLabel(mode)} mode` : ""}</small>
          </div>
        </div>
        <div className="app-panel-head-actions">
          {slideInfo && slideInfo.total > 0 && (
            <span className="app-panel-slide-pill">
              Slide {slideInfo.slide} / {slideInfo.total}
            </span>
          )}
          <button
            type="button"
            className="app-panel-icon-btn"
            onClick={() => {
              bumpPreview();
              void loadResources(activeId || undefined);
            }}
            title="Refresh preview"
            aria-label="Refresh preview"
          >
            <RefreshCw size={13} />
          </button>
          {appId !== "design" && (
            <button
              type="button"
              className="app-panel-icon-btn"
              onClick={() => void handleOpenExternal()}
              disabled={!activeResource}
              title={`Open in ${appId === "powerpoint" ? "PowerPoint" : appId === "word" ? "Word" : appId === "excel" ? "Excel" : appId === "pdf" ? "PDF viewer" : "Obsidian"}`}
              aria-label="Open in desktop app"
            >
              <ExternalLink size={13} />
            </button>
          )}
          {onCloseTab && (
            <button
              type="button"
              className="app-panel-icon-btn"
              onClick={onCloseTab}
              title="Close panel"
              aria-label="Close panel"
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="app-panel-picker">
        <select
          className="app-panel-select"
          value={activeId || ""}
          onChange={(event) => {
            if (event.target.value) void handleSelect(event.target.value);
          }}
          aria-label={`Opened ${meta.fileLabel}s in this session`}
          disabled={resources.length === 0}
        >
          {resources.length === 0 && <option value="">No {meta.fileLabel} open</option>}
          {resources.map((record) => (
            <option key={record.id} value={record.id}>
              {record.name}
            </option>
          ))}
        </select>

        {appId === "design" && (
          <button
            type="button"
            className="mkt-btn app-panel-pick-btn"
            onClick={() => void handleCreateDesign()}
            disabled={busy === "create"}
            title="Create a new Design Studio file"
          >
            {busy === "create" ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
            <span>New design</span>
          </button>
        )}

        <button
          type="button"
          className="mkt-btn app-panel-pick-btn"
          onClick={() => void handlePick()}
          disabled={busy === "pick"}
          title={`Open a ${meta.fileLabel} file from disk`}
        >
          {busy === "pick" ? <Loader2 size={13} className="spin" /> : <FolderOpen size={13} />}
          <span>Open file…</span>
        </button>

        {workspaceOptions.length > 0 && (
          <select
            className="app-panel-select app-panel-workspace-select"
            value=""
            onChange={(event) => void handleOpenWorkspace(event.target.value)}
            aria-label={`Open a ${meta.fileLabel} from the workspace`}
            disabled={busy === "workspace"}
            title="Open a file from the workspace"
          >
            <option value="">From workspace…</option>
            {workspaceOptions.map((file) => (
              <option key={file.path} value={file.path}>
                {file.path}
              </option>
            ))}
          </select>
        )}

        {appId === "obsidian" && vaultNotes.length > 0 && (
          <select
            className="app-panel-select app-panel-workspace-select"
            value=""
            onChange={(event) => void handleOpenWorkspace(event.target.value)}
            aria-label="Open an Obsidian vault note"
            disabled={busy === "workspace"}
            title="Open a note from your Obsidian vaults"
          >
            <option value="">From vault…</option>
            {vaultNotes.map((note) => (
              <option key={note.path} value={note.path}>
                {note.relativePath} ({note.vault.split(/[\\/]/).pop()})
              </option>
            ))}
          </select>
        )}

        {activeResource && (
          <button
            type="button"
            className="app-panel-icon-btn danger"
            onClick={() => setConfirmRemove(true)}
            disabled={busy === "remove"}
            title="Remove this document from the session"
            aria-label="Remove this document from the session"
          >
            <Trash2 size={13} />
          </button>
        )}
      </div>

      {error && (
        <div className="app-panel-banner error" role="alert">
          <TriangleAlert size={13} />
          <span>{error}</span>
          <button type="button" className="app-panel-banner-close" onClick={() => setError(null)} title="Dismiss">
            <X size={12} />
          </button>
        </div>
      )}
      {notice && (
        <div className="app-panel-banner info">
          <Sparkles size={13} />
          <span>{notice}</span>
          <button type="button" className="app-panel-banner-close" onClick={() => setNotice(null)} title="Dismiss">
            <X size={12} />
          </button>
        </div>
      )}

      <div className="app-panel-body">
        {loading ? (
          <div className="app-panel-empty">
            <Loader2 size={20} className="spin" />
            <p>Loading session documents…</p>
          </div>
        ) : activeResource ? (
          <AppResourcePreview
            resourceId={activeResource.id}
            sessionId={sessionId}
            fileName={activeResource.name}
            reloadKey={reloadTick}
            onSlideChange={handleSlideChange}
          />
        ) : (
          <div className="app-panel-empty">
            <span className={`app-panel-empty-icon app-${appId}`}>
              <AppPluginIcon appId={appId} size={22} />
            </span>
            <h4>Open a {meta.fileLabel}</h4>
            <p>
              Ask the agent to open or create a {meta.fileLabel} for this session — it calls
              <code> mcp__{meta.mcpServer}__open_document</code> itself and the file appears here automatically. Or pick
              one from disk{workspaceOptions.length ? ", from your workspace" : ""}
              {appId === "obsidian" && vaultNotes.length ? ", or from an Obsidian vault" : ""} — once open, the agent can
              explain, summarize, update, or delete parts of it.
            </p>
            <div className="app-panel-empty-actions">
              {appId === "design" && (
                <button type="button" className="mkt-action-btn accent" onClick={() => void handleCreateDesign()} disabled={busy === "create"}>
                  {busy === "create" ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                  <span>+ New design</span>
                </button>
              )}
              <button type="button" className="mkt-manage-btn" onClick={() => void handlePick()} disabled={busy === "pick"}>
                {busy === "pick" ? <Loader2 size={13} className="spin" /> : <FolderOpen size={13} />}
                <span>Open file…</span>
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="app-panel-foot">
        <Sparkles size={12} />
        <span>
          MCP tools: <code>mcp__{meta.mcpServer}__*</code> — this session&apos;s agent can read, edit, or delete content
          from {activeResource ? `"${activeResource.name}"` : `the opened ${meta.fileLabel}`}.
        </span>
      </div>

      {confirmRemove && activeResource && (
        <ConfirmModal
          title={`Remove "${activeResource.name}" from this session?`}
          message={
            activeResource.imported
              ? "The session's imported working copy will be deleted. Your original file on disk stays untouched."
              : "The note stays in your Obsidian vault — it will only be closed from this session."
          }
          confirmLabel="Remove"
          danger
          onConfirm={() => void handleRemove()}
          onCancel={() => setConfirmRemove(false)}
        />
      )}
    </div>
  );
}
