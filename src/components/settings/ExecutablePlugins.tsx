import React, { useCallback, useEffect, useState } from "react";
import { Check, ExternalLink, KeyRound, Loader2, Play, Server, Shield, Square, TriangleAlert } from "lucide-react";
import { Modal } from "../common/Modal.js";
import { PluginUiModal } from "../plugins/PluginUiModal.js";

type ExecMcpServer = {
  id: string;
  name?: string;
  description?: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  url?: string;
};

type ExecSecretSpec = {
  key: string;
  label?: string;
  description?: string;
  optional?: boolean;
};

type ExecPlugin = {
  id: string;
  dir: string;
  status: string;
  error?: string;
  capabilities: string[];
  grantedPermissions: string[];
  mcpServers?: ExecMcpServer[];
  requiredSecrets?: ExecSecretSpec[];
  configuredSecrets?: Record<string, string>;
  manifest?: {
    id: string;
    name: string;
    version: string;
    apiVersion: string;
    description: string;
    capabilities: string[];
    modes?: string[];
    modesImplicit: boolean;
    permissions: string[];
    ui: Array<{ slot: string; title: string; entry?: string }>;
    mcp?: Array<{ id: string; name?: string; description?: string; transport: string }>;
  };
};

type OpenUi = { pluginId: string; entry: string; title: string } | null;

/**
 * Managed extensions (sandboxed `entry` tools & plugin-bundled MCP servers)
 * with explicit enable/disable, permission approval, and encrypted key entry.
 * Declarative bundles (skills/agents/commands/rules/hooks) keep working
 * automatically without this panel.
 */
export function ExecutablePlugins({
  hasProject: _hasProject,
  activeMode = "home",
  refreshTick = 0,
}: {
  hasProject?: boolean;
  activeMode?: "home" | "code" | "notebook";
  refreshTick?: number;
}) {
  const api = window.nexus;
  const [items, setItems] = useState<ExecPlugin[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [pendingEnable, setPendingEnable] = useState<ExecPlugin | null>(null);
  const [keysModalPlugin, setKeysModalPlugin] = useState<ExecPlugin | null>(null);
  const [draftSecrets, setDraftSecrets] = useState<Record<string, string>>({});
  const [openUi, setOpenUi] = useState<OpenUi>(null);

  const refresh = useCallback(async () => {
    try {
      const list = await api.listExecutablePlugins().catch(() => []);
      setItems((list || []) as ExecPlugin[]);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh, refreshTick]);

  useEffect(() => {
    const onUpdated = () => {
      void refresh();
    };
    window.addEventListener("skills:updated", onUpdated);
    const unsub = api.onSkillsChanged?.(() => {
      void refresh();
    });
    return () => {
      window.removeEventListener("skills:updated", onUpdated);
      unsub?.();
    };
  }, [api, refresh]);

  function openEnablePrompt(plugin: ExecPlugin) {
    setDraftSecrets({});
    setPendingEnable(plugin);
  }

  function openKeysPrompt(plugin: ExecPlugin) {
    setDraftSecrets({});
    setKeysModalPlugin(plugin);
  }

  async function doEnable(plugin: ExecPlugin, secretsInput?: Record<string, string>) {
    setBusy(plugin.id);
    setNotice(null);
    try {
      const payloadSecrets: Record<string, string> = {};
      for (const [k, v] of Object.entries(secretsInput ?? {})) {
        if (v.trim()) payloadSecrets[k] = v.trim();
      }
      await api.enablePlugin(
        plugin.id,
        plugin.manifest?.permissions || [],
        Object.keys(payloadSecrets).length ? payloadSecrets : undefined,
      );
      await refresh();
      setNotice({ type: "success", message: `"${plugin.manifest?.name || plugin.id}" enabled.` });
    } catch (error) {
      setNotice({ type: "error", message: error instanceof Error ? error.message : "Enable failed." });
    } finally {
      setBusy(null);
      setPendingEnable(null);
      setDraftSecrets({});
    }
  }

  async function doDisable(plugin: ExecPlugin) {
    setBusy(plugin.id);
    setNotice(null);
    try {
      await api.disablePlugin(plugin.id);
      await refresh();
      setNotice({
        type: "success",
        message: `"${plugin.manifest?.name || plugin.id}" disabled — its tools, MCP servers, and listeners were removed.`,
      });
    } catch (error) {
      setNotice({ type: "error", message: error instanceof Error ? error.message : "Disable failed." });
    } finally {
      setBusy(null);
    }
  }

  async function doSaveKeys(plugin: ExecPlugin) {
    if (typeof api.savePluginSecrets !== "function") return;
    setBusy(plugin.id);
    setNotice(null);
    try {
      const updates: Record<string, string> = {};
      for (const sec of plugin.requiredSecrets ?? []) {
        const val = draftSecrets[sec.key];
        if (val !== undefined && val !== "") {
          updates[sec.key] = val.trim();
        }
      }
      await api.savePluginSecrets(plugin.id, updates);
      await refresh();
      setNotice({ type: "success", message: `Saved encrypted keys for "${plugin.manifest?.name || plugin.id}".` });
      setKeysModalPlugin(null);
      setDraftSecrets({});
    } catch (error) {
      setNotice({ type: "error", message: error instanceof Error ? error.message : "Could not save plugin keys." });
    } finally {
      setBusy(null);
    }
  }

  function hasAllRequiredSecrets(plugin: ExecPlugin, secrets: Record<string, string>): boolean {
    const reqs = (plugin.requiredSecrets || []).filter((s) => !s.optional);
    return reqs.every((s) => Boolean((secrets[s.key] || "").trim() || plugin.configuredSecrets?.[s.key]));
  }

  if (loading) {
    return (
      <div className="empty-pane" style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <Loader2 size={13} className="spin" /> Checking managed extensions…
      </div>
    );
  }

  if (!items.length) return null;

  return (
    <section className="market-section" style={{ marginBottom: 16 }}>
      <div className="project-dropdown-head">
        <span>MANAGED EXTENSIONS (TOOLS &amp; MCP)</span>
        <span className="notebook-head-count-pill">{items.length}</span>
      </div>
      <p style={{ color: "#687588", fontSize: "11px", lineHeight: 1.5, margin: "6px 0 10px" }}>
        Sandboxed code tools and plugin-bundled MCP servers. Enabling approves the listed permissions and starts the extension&apos;s tools or MCP connections with encrypted secret storage.
      </p>
      {notice && (
        <div className={`market-feedback ${notice.type}`} style={{ marginBottom: 8 }}>
          {notice.type === "error" ? <TriangleAlert size={12} /> : <Shield size={12} />}
          <span>{notice.message}</span>
        </div>
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {items.map((plugin) => {
          const enabled = plugin.status === "enabled";
          const reqs = plugin.requiredSecrets || [];
          const missingSecrets = reqs.filter((s) => !s.optional && !plugin.configuredSecrets?.[s.key]);
          const hasMcp = Boolean(plugin.mcpServers?.length);
          const needsApprovalPrompt =
            (plugin.manifest?.permissions?.length || 0) > 0 ||
            hasMcp ||
            reqs.length > 0;

          return (
            <div key={plugin.id} className="home-file-row" style={{ alignItems: "flex-start" }}>
              {hasMcp && !(plugin.manifest?.capabilities || []).includes("tools") ? (
                <Server size={13} style={{ flex: "none", marginTop: 2, color: enabled ? "var(--nexus-green)" : "#687588" }} />
              ) : (
                <Shield size={13} style={{ flex: "none", marginTop: 2, color: enabled ? "var(--nexus-green)" : "#687588" }} />
              )}
              <div className="home-file-info">
                <span className="home-file-name">
                  {plugin.manifest?.name || plugin.id}{" "}
                  <small>v{plugin.manifest?.version || "?"} · api {plugin.manifest?.apiVersion || "?"}</small>
                </span>
                <small>
                  {plugin.status}
                  {plugin.manifest?.modesImplicit ? " · all modes" : plugin.manifest?.modes?.length ? ` · ${plugin.manifest.modes.join(", ")}` : ""}
                  {plugin.manifest?.permissions?.length ? ` · perms: ${plugin.manifest.permissions.join(", ")}` : " · no permissions"}
                </small>
                {plugin.mcpServers && plugin.mcpServers.length > 0 && (
                  <small style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
                    {plugin.mcpServers.map((s) => (
                      <span key={s.id} className="market-cap-pill compact">
                        <Server size={9} /> MCP · {s.transport}: {s.transport === "stdio" ? s.command : s.url}
                      </span>
                    ))}
                  </small>
                )}
                {missingSecrets.length > 0 && (
                  <small style={{ color: "#f5a524" }}>
                    Needs keys: {missingSecrets.map((s) => s.key).join(", ")}
                  </small>
                )}
                {plugin.capabilities.length > 0 && <small>active: {plugin.capabilities.join(", ")}</small>}
                {plugin.error && <small style={{ color: "#e5484d" }}>{plugin.error}</small>}
                {plugin.manifest?.ui?.length ? (
                  <small>
                    ui: {plugin.manifest.ui.map((u) => `${u.slot}:${u.title}`).join(", ")}
                    {enabled && (
                      <>
                        {" "}
                        {plugin.manifest.ui
                          .filter((u) => u.entry)
                          .map((u) => (
                            <button
                              key={`${u.slot}:${u.title}`}
                              className="pane-action"
                              style={{ display: "inline-flex", marginLeft: 6 }}
                              onClick={() => setOpenUi({ pluginId: plugin.id, entry: u.entry as string, title: u.title })}
                              title={`Open ${u.title} (sandboxed plugin UI)`}
                            >
                              <ExternalLink size={12} /> Open {u.title}
                            </button>
                          ))}
                      </>
                    )}
                  </small>
                ) : null}
              </div>
              <div style={{ display: "flex", gap: 6, flex: "none", alignItems: "center" }}>
                {reqs.length > 0 && typeof api.savePluginSecrets === "function" && (
                  <button
                    className="pane-action"
                    disabled={busy === plugin.id}
                    onClick={() => openKeysPrompt(plugin)}
                    title="Configure encrypted API keys / secrets"
                  >
                    <KeyRound size={12} /> Keys
                  </button>
                )}
                {enabled ? (
                  <button
                    className="pane-action"
                    disabled={busy === plugin.id}
                    onClick={() => void doDisable(plugin)}
                    title="Disable and remove all registrations"
                  >
                    <Square size={13} /> Disable
                  </button>
                ) : (
                  <button
                    className="pane-action"
                    disabled={busy === plugin.id}
                    onClick={() => {
                      if (needsApprovalPrompt) openEnablePrompt(plugin);
                      else void doEnable(plugin);
                    }}
                    title="Enable this extension"
                  >
                    <Play size={13} /> Enable
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {pendingEnable && (
        <Modal
          title={`Enable "${pendingEnable.manifest?.name || pendingEnable.id}"?`}
          subtitle="Review permissions, MCP connections, and any required API keys before enabling."
          onClose={() => { setPendingEnable(null); setDraftSecrets({}); }}
        >
          <div style={{ padding: "14px 18px", display: "flex", flexDirection: "column", gap: 12, fontSize: 12 }}>
            {(pendingEnable.manifest?.permissions?.length || 0) > 0 && (
              <div>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>Requested Permissions</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {(pendingEnable.manifest?.permissions || []).map((perm) => (
                    <span key={perm} className="market-cap-pill">{perm}</span>
                  ))}
                </div>
              </div>
            )}

            {pendingEnable.mcpServers && pendingEnable.mcpServers.length > 0 && (
              <div>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>Bundled MCP Servers</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {pendingEnable.mcpServers.map((s) => (
                    <div
                      key={s.id}
                      style={{
                        padding: "8px 10px",
                        borderRadius: 6,
                        background: "var(--panel2)",
                        border: "1px solid var(--line)",
                      }}
                    >
                      <div style={{ fontWeight: 600 }}>
                        {s.name || s.id} <small style={{ color: "var(--muted)" }}>({s.transport})</small>
                      </div>
                      <div style={{ fontFamily: "monospace", fontSize: 11, color: "var(--muted)", marginTop: 2 }}>
                        {s.transport === "stdio" ? s.command : s.url}
                      </div>
                      {s.description && <div style={{ color: "var(--muted)", marginTop: 2 }}>{s.description}</div>}
                    </div>
                  ))}
                </div>
                <small style={{ color: "var(--muted)", display: "block", marginTop: 4 }}>
                  Only enable third-party stdio commands or remote MCP endpoints from sources you trust.
                </small>
              </div>
            )}

            {pendingEnable.requiredSecrets && pendingEnable.requiredSecrets.length > 0 && (
              <div>
                <div style={{ fontWeight: 600, marginBottom: 6 }}>Required Keys &amp; Secrets</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {pendingEnable.requiredSecrets.map((sec) => {
                    const alreadySaved = Boolean(pendingEnable.configuredSecrets?.[sec.key]);
                    return (
                      <label key={sec.key} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        <span>
                          <strong>{sec.label || sec.key}</strong>{" "}
                          <small style={{ color: "var(--muted)" }}>
                            <code>{sec.key}</code> · {sec.optional ? "optional" : "required"}
                          </small>
                        </span>
                        {sec.description && <small style={{ color: "var(--muted)" }}>{sec.description}</small>}
                        <input
                          type="password"
                          value={draftSecrets[sec.key] ?? ""}
                          onChange={(e) => setDraftSecrets((prev) => ({ ...prev, [sec.key]: e.target.value }))}
                          placeholder={alreadySaved ? "******** (saved — leave blank to keep)" : `Enter ${sec.key}`}
                          style={{
                            padding: "6px 8px",
                            borderRadius: 6,
                            border: "1px solid var(--line2)",
                            background: "var(--panel)",
                            color: "var(--text)",
                            fontSize: 12,
                          }}
                        />
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="modal-actions" style={{ marginTop: 4 }}>
              <button
                type="button"
                className="secondary"
                onClick={() => { setPendingEnable(null); setDraftSecrets({}); }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy === pendingEnable.id || !hasAllRequiredSecrets(pendingEnable, draftSecrets)}
                onClick={() => void doEnable(pendingEnable, draftSecrets)}
              >
                <Check size={13} /> Approve &amp; Enable
              </button>
            </div>
          </div>
        </Modal>
      )}

      {keysModalPlugin && (
        <Modal
          title={`Configure Keys · ${keysModalPlugin.manifest?.name || keysModalPlugin.id}`}
          subtitle="Encrypted locally in your OS credential store. Never exposed to the renderer."
          onClose={() => { setKeysModalPlugin(null); setDraftSecrets({}); }}
        >
          <div style={{ padding: "14px 18px", display: "flex", flexDirection: "column", gap: 10, fontSize: 12 }}>
            {(keysModalPlugin.requiredSecrets || []).map((sec) => {
              const alreadySaved = Boolean(keysModalPlugin.configuredSecrets?.[sec.key]);
              return (
                <label key={sec.key} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <span>
                    <strong>{sec.label || sec.key}</strong>{" "}
                    <small style={{ color: "var(--muted)" }}>
                      <code>{sec.key}</code> · {sec.optional ? "optional" : "required"}
                    </small>
                  </span>
                  {sec.description && <small style={{ color: "var(--muted)" }}>{sec.description}</small>}
                  <input
                    type="password"
                    value={draftSecrets[sec.key] ?? ""}
                    onChange={(e) => setDraftSecrets((prev) => ({ ...prev, [sec.key]: e.target.value }))}
                    placeholder={alreadySaved ? "******** (saved — enter new value to replace)" : `Enter ${sec.key}`}
                    style={{
                      padding: "6px 8px",
                      borderRadius: 6,
                      border: "1px solid var(--line2)",
                      background: "var(--panel)",
                      color: "var(--text)",
                      fontSize: 12,
                    }}
                  />
                </label>
              );
            })}
            <div className="modal-actions" style={{ marginTop: 4 }}>
              <button
                type="button"
                className="secondary"
                onClick={() => { setKeysModalPlugin(null); setDraftSecrets({}); }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy === keysModalPlugin.id}
                onClick={() => void doSaveKeys(keysModalPlugin)}
              >
                <Check size={13} /> Save Keys
              </button>
            </div>
          </div>
        </Modal>
      )}

      {openUi && (
        <PluginUiModal
          pluginId={openUi.pluginId}
          entry={openUi.entry}
          title={openUi.title}
          mode={activeMode}
          onClose={() => setOpenUi(null)}
        />
      )}
    </section>
  );
}
