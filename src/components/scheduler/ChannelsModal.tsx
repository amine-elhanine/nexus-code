import React, { useCallback, useEffect, useMemo, useState } from "react";
import { MessageSquare, Radio, Plus, Pencil, Trash2, X, AlertTriangle, CheckCircle2, XCircle, Send, ShieldCheck, Power, Loader2, Home, FolderGit2 } from "lucide-react";
import { Toggle } from "../common/Toggle.js";
import { ConfirmModal } from "../../modals/ConfirmModal.js";

type ChannelMode = "plan" | "ask" | "auto" | "full";
type AgentMode = "home" | "code";

type ChannelKind = "telegram" | "discord" | "slack";

type ChannelView = {
  id: string;
  kind: ChannelKind;
  name: string;
  enabled: boolean;
  token: string;
  hasToken: boolean;
  appToken?: string;
  hasAppToken?: boolean;
  allowedChatIds: string[];
  agentMode?: AgentMode;
  sessionId?: string;
  projectId?: string;
  projectRoot?: string;
  mode: ChannelMode;
  providerId?: string;
  model?: string;
  createdAt: string;
  updatedAt: string;
};

type ChannelStatus = {
  id: string;
  kind: string;
  name: string;
  enabled: boolean;
  running: boolean;
  botUsername?: string;
  error?: string;
  allowedChats: number;
};

type GatewayStatus = { channels: ChannelStatus[]; activeRuns: number };

type ProjectOption = { id: string; name: string; root: string };
type ProviderOption = { id: string; label: string; provider: string; models: string[]; enabled?: boolean };
type SessionOption = { id: string; title: string; updatedAt?: string };

interface ChannelsModalProps {
  onClose: () => void;
  projects: ProjectOption[];
  providers: ProviderOption[];
  activeProjectId?: string;
}

const MODE_OPTIONS: Array<{ value: ChannelMode; label: string }> = [
  { value: "plan", label: "Plan (read-only)" },
  { value: "ask", label: "Ask (approve risky actions)" },
  { value: "auto", label: "Auto (approve risky commands)" },
  { value: "full", label: "Full access (no prompts)" },
];

function parseChatIds(text: string): string[] {
  return [...new Set(
    text
      .split(/[\s,;]+/)
      .map((value) => value.trim())
      .filter(Boolean),
  )];
}

function channelAgentMode(channel: ChannelView): AgentMode {
  if (channel.agentMode === "home" || channel.agentMode === "code") return channel.agentMode;
  return channel.projectId || channel.projectRoot ? "code" : "home";
}

function sessionLabel(session: SessionOption): string {
  const title = (session.title || "Untitled").replace(/\s+/g, " ").trim().slice(0, 42);
  return `${title} — ${session.id.slice(-8)}`;
}

export const ChannelsModal: React.FC<ChannelsModalProps> = ({ onClose, projects, providers, activeProjectId }) => {
  const api = window.nexus;
  const [channels, setChannels] = useState<ChannelView[]>([]);
  const [status, setStatus] = useState<GatewayStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [kind, setKind] = useState<ChannelKind>("telegram");
  const [name, setName] = useState("Telegram");
  const [token, setToken] = useState("");
  const [appToken, setAppToken] = useState("");
  const [allowedText, setAllowedText] = useState("");
  const [agentMode, setAgentMode] = useState<AgentMode>("home");
  const [projectId, setProjectId] = useState(activeProjectId || projects[0]?.id || "");
  const [sessionId, setSessionId] = useState("");
  const [mode, setMode] = useState<ChannelMode>("auto");
  const [providerId, setProviderId] = useState("");
  const [model, setModel] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [homeSessions, setHomeSessions] = useState<SessionOption[]>([]);
  const [projectSessions, setProjectSessions] = useState<SessionOption[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [creatingSession, setCreatingSession] = useState(false);

  const loadChannels = useCallback(async () => {
    try {
      const list = await api.listChannels();
      setChannels(Array.isArray(list) ? list : []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [api]);

  const loadHomeSessions = useCallback(async () => {
    try {
      const list = await api.listHomeSessions?.();
      setHomeSessions((Array.isArray(list) ? list : []).map((session: any) => ({
        id: String(session.id),
        title: String(session.title || "Untitled"),
        updatedAt: session.updatedAt,
      })));
    } catch {
      setHomeSessions([]);
    }
  }, [api]);

  useEffect(() => {
    void loadChannels();
    void loadHomeSessions();
    void api.getGatewayStatus?.().then((next) => setStatus(next)).catch(() => undefined);
    const offStatus = api.onGatewayStatus?.((next) => {
      if (next && typeof next === "object") setStatus(next as GatewayStatus);
    });
    return () => { offStatus?.(); };
  }, [api, loadChannels, loadHomeSessions]);

  // Load sessions for the selected Code workspace while editing.
  useEffect(() => {
    if (!formOpen || agentMode !== "code" || !projectId) {
      setProjectSessions([]);
      return;
    }
    let cancelled = false;
    setSessionsLoading(true);
    void api.listSessions(projectId)
      .then((list) => {
        if (cancelled) return;
        setProjectSessions((Array.isArray(list) ? list : []).map((session) => ({
          id: String(session.id),
          title: String(session.title || "Untitled"),
          updatedAt: session.updatedAt,
        })));
      })
      .catch(() => { if (!cancelled) setProjectSessions([]); })
      .finally(() => { if (!cancelled) setSessionsLoading(false); });
    return () => { cancelled = true; };
  }, [api, formOpen, agentMode, projectId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector(".confirm-layer")) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (!projectId || !projects.some((project) => project.id === projectId)) {
      setProjectId(activeProjectId || projects[0]?.id || "");
    }
  }, [activeProjectId, projectId, projects]);

  const enabledProviderOptions = useMemo(() => providers.filter((provider) => provider.enabled !== false), [providers]);
  const statusById = useMemo(() => new Map((status?.channels || []).map((entry) => [entry.id, entry])), [status]);
  const runningCount = (status?.channels || []).filter((entry) => entry.running).length;
  const editingChannel = editingId ? channels.find((c) => c.id === editingId) ?? null : null;
  const sessionOptions = agentMode === "home" ? homeSessions : projectSessions;
  const sessionFallback = sessionId && !sessionOptions.some((session) => session.id === sessionId)
    ? { id: sessionId, title: `${editingId ? "Current session" : "Session"}` }
    : null;

  const resetForm = () => {
    setFormOpen(false);
    setEditingId(null);
    setKind("telegram");
    setName("Telegram");
    setToken("");
    setAppToken("");
    setAllowedText("");
    setAgentMode("home");
    setProjectId(activeProjectId || projects[0]?.id || "");
    setSessionId("");
    setMode("auto");
    setProviderId("");
    setModel("");
    setEnabled(true);
    setFormError(null);
    setTestResult(null);
    setTesting(false);
    setProjectSessions([]);
  };

  const openCreate = () => {
    resetForm();
    setFormOpen(true);
  };

  const openEdit = (channel: ChannelView) => {
    setEditingId(channel.id);
    setKind(channel.kind || "telegram");
    setName(channel.name);
    setToken("");
    setAppToken("");
    setAllowedText((channel.allowedChatIds || []).join("\n"));
    const area = channelAgentMode(channel);
    setAgentMode(area);
    const matched = projects.find((project) => project.id === channel.projectId)
      || (channel.projectRoot ? projects.find((project) => project.root.toLowerCase() === channel.projectRoot!.toLowerCase()) : undefined);
    setProjectId(matched?.id || channel.projectId || activeProjectId || projects[0]?.id || "");
    setSessionId(channel.sessionId || "");
    setMode(channel.mode || "auto");
    setProviderId(channel.providerId || "");
    setModel(channel.model || "");
    setEnabled(channel.enabled !== false);
    setFormError(null);
    setTestResult(null);
    setFormOpen(true);
  };

  const createNewSession = async () => {
    setFormError(null);
    setCreatingSession(true);
    try {
      if (agentMode === "code") {
        const project = projects.find((entry) => entry.id === projectId);
        if (!project) throw new Error("Choose a Code workspace first.");
        const created = await api.createSession(project.id, "Telegram session");
        const list = await api.listSessions(project.id);
        setProjectSessions((Array.isArray(list) ? list : []).map((session) => ({
          id: String(session.id),
          title: String(session.title || "Untitled"),
          updatedAt: session.updatedAt,
        })));
        setSessionId(created.id);
      } else {
        const created = await api.createHomeSession("Telegram chat");
        await loadHomeSessions();
        setSessionId(created.id);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingSession(false);
    }
  };

  const submitForm = async () => {
    setFormError(null);
    const trimmedName = name.trim();
    const trimmedToken = token.trim();
    const trimmedAppToken = appToken.trim();
    const project = projects.find((entry) => entry.id === projectId);
    const allowedChatIds = parseChatIds(allowedText);
    if (!trimmedName) return setFormError("Name is required.");
    const needsToken = !editingId || !editingChannel?.hasToken;
    const needsAppToken = kind === "slack" && (!editingId || !editingChannel?.hasAppToken);
    if (needsToken && !trimmedToken) return setFormError(`A ${kind === "slack" ? "Slack bot token (xoxb-...)" : kind === "discord" ? "Discord bot token" : "Telegram bot token"} is required.`);
    if (needsAppToken && !trimmedAppToken) return setFormError("Slack Socket Mode requires an app-level token (xapp-...).");
    if (agentMode === "code" && !project) return setFormError("Choose a workspace (project) for Code mode — or switch to Home.");
    setSaving(true);
    try {
      const payload = {
        ...(editingId ? { id: editingId } : {}),
        kind,
        name: trimmedName,
        enabled,
        ...(trimmedToken ? { token: trimmedToken } : {}),
        ...(kind === "slack" && trimmedAppToken ? { appToken: trimmedAppToken } : {}),
        allowedChatIds,
        agentMode,
        sessionId: sessionId || "",
        projectId: agentMode === "code" ? project?.id || "" : "",
        projectRoot: agentMode === "code" ? project?.root || "" : "",
        mode: agentMode === "code" ? mode : "auto",
        providerId: providerId || "",
        model: model.trim(),
      };
      const saved = await api.saveChannel(payload);
      setChannels((current) => {
        const exists = current.some((entry) => entry.id === saved.id);
        return exists ? current.map((entry) => (entry.id === saved.id ? saved : entry)) : [...current, saved];
      });
      resetForm();
      void loadChannels();
      void api.getGatewayStatus?.().then((next) => setStatus(next)).catch(() => undefined);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const testConnection = async () => {
    setTestResult(null);
    setTesting(true);
    try {
      const result = await api.testChannel({
        ...(editingId ? { id: editingId } : {}),
        kind,
        ...(token.trim() ? { token: token.trim() } : {}),
        ...(kind === "slack" && appToken.trim() ? { appToken: appToken.trim() } : {}),
      });
      if (result?.ok) {
        setTestResult({ ok: true, message: `Connected${result.username ? ` as @${result.username}` : ""}.` });
      } else {
        setTestResult({ ok: false, message: result?.error || "Connection test failed." });
      }
    } catch (err) {
      setTestResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const toggleEnabled = async (channel: ChannelView, next: boolean) => {
    setBusyId(channel.id);
    try {
      const saved = await api.saveChannel({ id: channel.id, kind: channel.kind, name: channel.name, enabled: next });
      setChannels((current) => current.map((entry) => (entry.id === saved.id ? saved : entry)));
      void api.getGatewayStatus?.().then((s) => setStatus(s)).catch(() => undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const deleteChannel = async (id: string) => {
    setBusyId(id);
    try {
      await api.deleteChannel(id);
      setChannels((current) => current.filter((entry) => entry.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
      setConfirmDeleteId(null);
    }
  };

  const pendingDelete = confirmDeleteId ? channels.find((channel) => channel.id === confirmDeleteId) : null;

  return (
    <>
      <div className="modal-layer" onClick={onClose}>
        <div className="modal-card sched-modal-card channels-modal-card" onClick={(event) => event.stopPropagation()}>
          <div className="modal-card-head sched-modal-head">
            <div>
              <div className="sched-title-row">
                <MessageSquare size={18} />
                <h2>Channels</h2>
                {runningCount > 0 && <span className="sched-badge running">{runningCount} online</span>}
                <span className="sched-badge">{channels.length} channel{channels.length === 1 ? "" : "s"}</span>
                {status && status.activeRuns > 0 && <span className="sched-badge">{status.activeRuns} running</span>}
              </div>
              <p className="sched-subtitle">
                Chat with Nexus from a messaging app. Telegram bot tokens are encrypted at rest; only allowlisted chat IDs can run tasks.
                Pick an assistant mode (Home general assistant or a Code workspace) and an optional session — chats can switch with{" "}
                <code>/area</code>, <code>/project</code>, <code>/session</code>, or start fresh with <code>/new</code>.
              </p>
            </div>
            <button className="icon-plain" onClick={onClose} title="Close">
              <X size={16} />
            </button>
          </div>

          {error && (
            <div className="sched-error-banner" role="alert">
              <AlertTriangle size={14} />
              <span>{error}</span>
              <button className="icon-plain" onClick={() => setError(null)} title="Dismiss"><X size={12} /></button>
            </div>
          )}

          {formOpen && (
            <div className="sched-form">
              <div className="sched-form-grid">
                <label className="sched-field">
                  <span>Platform</span>
                  <select
                    value={kind}
                    disabled={Boolean(editingId)}
                    onChange={(event) => {
                      const nextKind = event.target.value as ChannelKind;
                      setKind(nextKind);
                      if (!editingId && (name === "Telegram" || name === "Discord" || name === "Slack")) {
                        setName(nextKind === "discord" ? "Discord" : nextKind === "slack" ? "Slack" : "Telegram");
                      }
                    }}
                  >
                    <option value="telegram">Telegram</option>
                    <option value="discord">Discord</option>
                    <option value="slack">Slack (Socket Mode)</option>
                  </select>
                </label>
                <label className="sched-field">
                  <span>Name</span>
                  <input type="text" value={name} maxLength={80} placeholder="Telegram" onChange={(event) => setName(event.target.value)} />
                </label>
                <label className="sched-field">
                  <span>Assistant mode</span>
                  <select value={agentMode} onChange={(event) => { setAgentMode(event.target.value as AgentMode); setSessionId(""); }}>
                    <option value="home">Home — general assistant (no project needed)</option>
                    <option value="code">Code — workspace project</option>
                  </select>
                </label>
                <label className="sched-field sched-field-wide">
                  <span>
                    {kind === "slack" ? "Slack bot token (xoxb-…)" : kind === "discord" ? "Discord bot token" : "Telegram bot token"}{" "}
                    {editingId && (
                      <em className="channels-field-note">
                        {editingChannel?.hasToken ? "(leave blank to keep the stored token)" : "(token missing — enter your bot token)"}
                      </em>
                    )}
                  </span>
                  <input
                    type="password"
                    value={token}
                    maxLength={512}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={
                      editingId && editingChannel?.hasToken
                        ? "••••••••  stored token unchanged"
                        : kind === "slack"
                          ? "xoxb-..."
                          : kind === "discord"
                            ? "Discord bot token..."
                            : "123456789:ABCdef..."
                    }
                    onChange={(event) => setToken(event.target.value)}
                  />
                </label>
                {kind === "slack" && (
                  <label className="sched-field sched-field-wide">
                    <span>
                      Slack app-level token (xapp-… with connections:write){" "}
                      {editingId && (
                        <em className="channels-field-note">
                          {editingChannel?.hasAppToken ? "(leave blank to keep stored)" : "(token missing — enter your app-level token)"}
                        </em>
                      )}
                    </span>
                    <input
                      type="password"
                      value={appToken}
                      maxLength={512}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={editingId && editingChannel?.hasAppToken ? "••••••••  stored token unchanged" : "xapp-..."}
                      onChange={(event) => setAppToken(event.target.value)}
                    />
                  </label>
                )}
                <label className="sched-field sched-field-wide">
                  <span>Allowed chat IDs (comma or newline separated)</span>
                  <textarea
                    value={allowedText}
                    rows={2}
                    placeholder={"123456789\n987654321"}
                    onChange={(event) => setAllowedText(event.target.value)}
                  />
                  <div className="sched-cron-hint">
                    Start the channel, message your bot — an unpaired chat replies with its numeric chat ID. Add that ID here to pair it.
                  </div>
                </label>

                {agentMode === "code" ? (
                  <>
                    <label className="sched-field">
                      <span>Workspace</span>
                      <select
                        value={projectId}
                        onChange={(event) => { setProjectId(event.target.value); setSessionId(""); }}
                      >
                        {projects.length === 0 && <option value="">No projects yet</option>}
                        {projects.map((project) => (
                          <option key={project.id} value={project.id}>{project.name}</option>
                        ))}
                      </select>
                    </label>
                    <label className="sched-field">
                      <span>Permissions</span>
                      <select value={mode} onChange={(event) => setMode(event.target.value as ChannelMode)}>
                        {MODE_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>{option.label}</option>
                        ))}
                      </select>
                    </label>
                  </>
                ) : (
                  <div className="sched-field sched-field-wide sched-target-note">
                    <span>Assistant workspace</span>
                    <div className="sched-target-note-box">
                      Home chats run in your Documents/Nexus assistant workspace and always use Auto permissions — no code project needed.
                    </div>
                  </div>
                )}

                <div className="sched-field sched-field-wide">
                  <span>{agentMode === "home" ? "Starting conversation" : "Starting session"}</span>
                  <div className="channels-session-row">
                    <select value={sessionId} onChange={(event) => setSessionId(event.target.value)}>
                      <option value="">{agentMode === "home" ? "New conversation per chat (default)" : "New session per chat (default)"}</option>
                      {sessionFallback && <option value={sessionFallback.id}>{sessionFallback.title} — {sessionFallback.id.slice(-8)}</option>}
                      {sessionOptions.map((session) => (
                        <option key={session.id} value={session.id}>{sessionLabel(session)}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="secondary channels-new-session-btn"
                      onClick={() => void createNewSession()}
                      disabled={creatingSession || saving || (agentMode === "code" && !projectId)}
                    >
                      {creatingSession ? <Loader2 size={13} className="sched-spin" /> : <Plus size={13} />}
                      {agentMode === "home" ? "New chat" : "New session"}
                    </button>
                  </div>
                  <div className="sched-cron-hint">
                    {sessionsLoading
                      ? "Loading sessions…"
                      : agentMode === "home"
                        ? "Leave on default so each chat gets its own conversation, pick an existing Home chat to continue it, or create a new one."
                        : "Leave on default so each chat gets its own session in this workspace, pick an existing session to continue it, or create a new one."}
                  </div>
                </div>

                <label className="sched-field">
                  <span>Provider</span>
                  <select value={providerId} onChange={(event) => setProviderId(event.target.value)}>
                    <option value="">Active Nexus model (default)</option>
                    {enabledProviderOptions.map((provider) => (
                      <option key={provider.id} value={provider.id}>{provider.label || provider.provider}</option>
                    ))}
                  </select>
                </label>
                <label className="sched-field">
                  <span>Model override (optional)</span>
                  <input
                    type="text"
                    value={model}
                    list="channels-model-options"
                    placeholder={providerId ? "Leave blank for provider default" : "Follow Nexus selected model"}
                    onChange={(event) => setModel(event.target.value)}
                  />
                  {(() => {
                    const chosen = enabledProviderOptions.find((p) => p.id === providerId);
                    if (!chosen?.models?.length) return null;
                    return (
                      <datalist id="channels-model-options">
                        {chosen.models.map((m) => (
                          <option key={m} value={m} />
                        ))}
                      </datalist>
                    );
                  })()}
                </label>
                <div className="sched-field sched-field-wide channels-enabled-field">
                  <span>Channel enabled</span>
                  <div className="channels-toggle-line">
                    <Toggle checked={enabled} onChange={setEnabled} title="Enable channel" />
                    <small>{enabled ? "Adapters start as soon as you save." : "Saved but stopped."}</small>
                  </div>
                </div>
              </div>
              {formError && <div className="sched-form-error"><AlertTriangle size={13} /> {formError}</div>}
              {testResult && (
                <div className={`channels-test-result ${testResult.ok ? "ok" : "fail"}`}>
                  {testResult.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />} {testResult.message}
                </div>
              )}
              <div className="channels-form-actions">
                <button className="secondary" onClick={() => void testConnection()} disabled={testing || saving}>
                  {testing ? <Loader2 size={13} className="sched-spin" /> : <Radio size={13} />} Test connection
                </button>
                <div className="channels-form-actions-right">
                  <button className="secondary" onClick={resetForm} disabled={saving}>Cancel</button>
                  <button className="primary" onClick={() => void submitForm()} disabled={saving}>
                    {saving ? "Saving…" : editingId ? "Save changes" : "Create channel"}
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="sched-body">
            {loading ? (
              <div className="sched-empty">Loading channels…</div>
            ) : channels.length === 0 && !formOpen ? (
              <div className="sched-empty">
                <MessageSquare size={26} />
                <strong>No chat channels yet</strong>
                <span>
                  Connect a Telegram bot to chat with Nexus from your phone or chat app — in Home (general assistant) or a Code
                  workspace, with per-chat sessions, session history and approval buttons.
                </span>
              </div>
            ) : (
              <div className="sched-list">
                {channels.map((channel) => {
                  const busy = busyId === channel.id;
                  const live = statusById.get(channel.id);
                  const isRunning = Boolean(live?.running);
                  const channelError = live?.error;
                  const area = channelAgentMode(channel);
                  const project = projects.find((entry) => entry.id === channel.projectId)
                    || (channel.projectRoot ? projects.find((entry) => entry.root.toLowerCase() === channel.projectRoot!.toLowerCase()) : undefined);
                  return (
                    <div key={channel.id} className={`sched-card ${channel.enabled ? "" : "disabled"}`}>
                      <div className="sched-card-head">
                        <div className="sched-card-title">
                          <div className={`sched-status-dot ${isRunning ? "success" : channelError ? "failed" : "idle"}`} />
                          <div>
                            <strong>{channel.name}</strong>
                            <div className="sched-meta">
                              <span className="sched-mono">{channel.kind}</span>
                              <span>·</span>
                              <span className={`channels-area-chip ${area}`}>
                                {area === "home" ? <Home size={10} /> : <FolderGit2 size={10} />}
                                {area === "home" ? "Home assistant" : `Code · ${project?.name || channel.projectId || channel.projectRoot || "workspace"}`}
                              </span>
                              {area === "code" && (
                                <>
                                  <span>·</span>
                                  <span>{channel.mode}</span>
                                </>
                              )}
                              <span>·</span>
                              <span>{channel.sessionId ? `session ${channel.sessionId.slice(-8)}` : "new session per chat"}</span>
                              <span>·</span>
                              <span>{channel.allowedChatIds.length} allowed chat{channel.allowedChatIds.length === 1 ? "" : "s"}</span>
                              <span>·</span>
                              <span className={`channels-state-text ${isRunning ? "online" : channelError ? "failed" : ""}`}>
                                {!channel.enabled ? "disabled" : isRunning ? `online${live?.botUsername ? ` @${live.botUsername}` : ""}` : channelError ? "error" : "stopped"}
                              </span>
                            </div>
                          </div>
                        </div>
                        <div className="sched-card-actions">
                          <Toggle
                            checked={channel.enabled}
                            disabled={busy}
                            title={channel.enabled ? "Stop channel" : "Start channel"}
                            onChange={(next) => void toggleEnabled(channel, next)}
                          />
                          <button className="sched-icon-btn" onClick={() => openEdit(channel)} disabled={busy} title="Edit channel">
                            <Pencil size={13} />
                          </button>
                          <button className="sched-icon-btn danger" onClick={() => setConfirmDeleteId(channel.id)} disabled={busy} title="Delete channel">
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                      {channelError && channel.enabled && (
                        <div className="sched-last-error">
                          <AlertTriangle size={12} /> {channelError}
                        </div>
                      )}
                      <div className="channels-card-foot">
                        <span className="channels-help-line">
                          <Send size={11} /> Message your bot, then send <code>/help</code> or any task.
                        </span>
                        <span className="channels-token-state">{channel.hasToken ? "token stored" : "token missing"}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="sched-footer channels-footer">
            <div className="sched-footer-left">
              {!formOpen && (
                <button className="primary" onClick={openCreate}>
                  <Plus size={14} /> New channel
                </button>
              )}
            </div>
            <div className="channels-footer-note">
              <ShieldCheck size={13} />
              <span>
                Gateway runs while Nexus is open. For always-on hosting run <code>npm run gateway:daemon</code>.
              </span>
            </div>
          </div>
          {channels.some((channel) => channel.enabled && channel.allowedChatIds.length === 0) && (
            <div className="sched-bg-note">
              <Power size={12} /> An enabled channel has no allowed chat IDs yet — every incoming chat will be refused (it receives its chat ID so you can allowlist it).
            </div>
          )}
        </div>
      </div>

      {pendingDelete && (
        <ConfirmModal
          title="Delete channel?"
          message={`"${pendingDelete.name}" will be disconnected and its bot token removed from disk. Existing chat sessions are kept in their workspace.`}
          confirmLabel="Delete channel"
          onConfirm={() => void deleteChannel(pendingDelete.id)}
          onCancel={() => setConfirmDeleteId(null)}
        />
      )}
    </>
  );
};
