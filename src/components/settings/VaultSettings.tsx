import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Eye, EyeOff, KeyRound, Lock, Unlock, Plus, Trash2, RefreshCw, Download, Upload,
  ShieldCheck, Save, X, Wand2, Clock, Globe, History, AlertTriangle, CheckCircle2,
} from "lucide-react";
import type {
  VaultAuditEntry, VaultEntryInput, VaultItemMeta, VaultItemType, VaultSettings as VaultSettingsType, VaultStatus,
} from "../../vault-types.js";

type FieldRow = { key: string; value: string; show: boolean };
type EntryDraft = {
  id?: string;
  type: VaultItemType;
  name: string;
  origins: string;
  fields: FieldRow[];
  notes: string;
  favorite: boolean;
  tags: string;
};

const ITEM_TYPE_LABELS: Record<VaultItemType, string> = {
  login: "Login",
  card: "Card",
  api_key: "API key",
  identity: "Identity",
};

function defaultFieldsForType(type: VaultItemType): FieldRow[] {
  const keys: Record<VaultItemType, string[]> = {
    login: ["username", "password"],
    card: ["cardholder", "card_number", "exp_month", "exp_year", "cvv"],
    api_key: ["api_key"],
    identity: ["first_name", "last_name", "email", "phone", "address", "city", "state", "postal", "country"],
  };
  return (keys[type] || keys.login).map((key) => ({ key, value: "", show: false }));
}

function emptyDraft(type: VaultItemType = "login"): EntryDraft {
  return {
    type,
    name: "",
    origins: "",
    fields: defaultFieldsForType(type),
    notes: "",
    favorite: false,
    tags: "",
  };
}

function splitOrigins(text: string): string[] {
  return [...new Set(String(text || "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
}

function generateSecret(length = 18): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*-_=+";
  const out: string[] = [];
  const buf = new Uint32Array(length);
  if (typeof window !== "undefined" && window.crypto?.getRandomValues) window.crypto.getRandomValues(buf);
  else for (let i = 0; i < length; i++) buf[i] = Math.floor(Math.random() * 0xffffffff);
  for (let i = 0; i < length; i++) out.push(chars[buf[i] % chars.length]);
  return out.join("");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTime(iso?: string): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export const VaultSettings: React.FC = () => {
  const api = window.nexus;
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [entries, setEntries] = useState<VaultItemMeta[]>([]);
  const [audit, setAudit] = useState<VaultAuditEntry[]>([]);
  const [setupPassphrase, setSetupPassphrase] = useState("");
  const [unlockPassphrase, setUnlockPassphrase] = useState("");
  const [draft, setDraft] = useState<EntryDraft | null>(null);
  const [draftError, setDraftError] = useState("");
  const [loadingEntryId, setLoadingEntryId] = useState<string | null>(null);
  const [filterType, setFilterType] = useState<"" | VaultItemType>("");
  const [settingsDraft, setSettingsDraft] = useState<VaultSettingsType | null>(null);
  const [originsText, setOriginsText] = useState("");
  const [newPassphrase, setNewPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const settingsDirtyRef = useRef(false);
  const filterTypeRef = useRef(filterType);
  filterTypeRef.current = filterType;

  const applyStatus = useCallback((next: VaultStatus) => {
    setStatus(next);
    setSettingsDraft((current) => current ?? { ...next.settings, allowedOrigins: [...next.settings.allowedOrigins] });
    setOriginsText((current) => current || next.settings.allowedOrigins.join("\n"));
  }, []);

  const refreshEntries = useCallback(async (type?: "" | VaultItemType) => {
    const activeType = type === undefined ? filterTypeRef.current : type;
    try {
      const [list, log] = await Promise.all([
        api.vaultListEntries(activeType ? { type: activeType } : undefined),
        api.vaultGetAudit({ limit: 100 }),
      ]);
      setEntries(list);
      setAudit(log);
    } catch {
      /* background refresh is best-effort */
    }
  }, [api]);

  const loadVault = useCallback(async (opts?: { silent?: boolean; forceSettings?: boolean }) => {
    try {
      const next = await api.vaultStatus();
      setStatus(next);
      if (!next.locked) {
        await refreshEntries();
        // Never clobber unsaved policy/origin edits on background refreshes.
        if (!settingsDirtyRef.current || opts?.forceSettings) {
          const s = next.settings;
          setSettingsDraft({ ...s, allowedOrigins: [...s.allowedOrigins] });
          setOriginsText(s.allowedOrigins.join("\n"));
          settingsDirtyRef.current = false;
        }
      } else {
        setEntries([]);
        setAudit([]);
        setDraft(null);
      }
      if (!opts?.silent) setError("");
    } catch (e) {
      if (!opts?.silent) setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, [api, refreshEntries]);

  useEffect(() => {
    setLoading(true);
    void loadVault();
  }, [loadVault]);

  useEffect(() => {
    const offStatus = api.onVaultStatus?.((next) => {
      setStatus(next);
      void loadVault({ silent: true });
    });
    return () => {
      offStatus?.();
    };
  }, [api, loadVault]);

  // When a prompt unlocks the vault, refresh so the page flips to unlocked.
  useEffect(() => {
    if (!status || status.locked) return;
    if (!entries.length && status.itemCount) void loadVault({ silent: true });
    if (!settingsDraft) applyStatus(status);
  }, [status, entries.length, settingsDraft, loadVault, applyStatus]);

  const refresh = () => {
    setNotice("");
    setError("");
    settingsDirtyRef.current = false;
    void loadVault({ forceSettings: true });
  };

  function changeFilterType(next: "" | VaultItemType) {
    setFilterType(next);
    void refreshEntries(next);
  }

  async function initializeVault() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await api.vaultInitialize({ passphrase: setupPassphrase || undefined });
      setSetupPassphrase("");
      applyStatus(next);
      setNotice("Vault created, encrypted at rest, and unlocked for this session.");
      await loadVault({ silent: true });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function unlockVault(useKeychain: boolean) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await api.vaultUnlock(useKeychain ? {} : { passphrase: unlockPassphrase || undefined });
      setUnlockPassphrase("");
      applyStatus(next);
      setNotice("Vault unlocked. It will auto-lock after the configured inactivity window.");
      await loadVault({ silent: true });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function lockVault() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await api.vaultLock();
      settingsDirtyRef.current = false;
      setDraftError("");
      setNewPassphrase("");
      setConfirmPassphrase("");
      setStatus(next);
      setEntries([]);
      setAudit([]);
      setDraft(null);
      setNotice("Vault locked and decrypted secrets cleared from memory.");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveSettings() {
    if (!settingsDraft) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await api.vaultSetSettings({
        autoLockMinutes: Number(settingsDraft.autoLockMinutes) || 15,
        requireConfirmation: settingsDraft.requireConfirmation,
        allowUnattended: settingsDraft.allowUnattended,
        allowedOrigins: splitOrigins(originsText),
      });
      settingsDirtyRef.current = false;
      applyStatus(next);
      setNotice("Vault policy saved.");
      await loadVault({ silent: true });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function savePassphrase() {
    if (newPassphrase.length < 8) {
      setError("Master passphrase must be at least 8 characters.");
      return;
    }
    if (newPassphrase.length > 256) {
      setError("Master passphrase is too long.");
      return;
    }
    if (newPassphrase !== confirmPassphrase) {
      setError("Master passphrases do not match.");
      return;
    }
    const hadPassphrase = Boolean(status?.hasPassphraseWrap);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await api.vaultSetPassphrase({ passphrase: newPassphrase });
      setNewPassphrase("");
      setConfirmPassphrase("");
      applyStatus(next);
      setNotice(
        hadPassphrase
          ? "Master passphrase updated. The OS keychain wrap (if present) is unchanged."
          : "Master passphrase added — this vault can now also be unlocked with it."
      );
      await loadVault({ silent: true });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  function startCreate() {
    setError("");
    setNotice("");
    setDraftError("");
    setDraft(emptyDraft());
  }

  async function startEdit(meta: VaultItemMeta) {
    setError("");
    setNotice("");
    setDraftError("");
    setLoadingEntryId(meta.id);
    try {
      const view = await api.vaultGetEntry(meta.id);
      if (!view) {
        setError("Entry not found.");
        return;
      }
      setDraft({
        id: view.id,
        type: view.type,
        name: view.name,
        origins: view.origins.join("\n"),
        fields: Object.entries(view.fields).map(([key, value]) => ({ key, value, show: false })),
        notes: view.notes || "",
        favorite: view.favorite,
        tags: (view.tags || []).join(", "),
      });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoadingEntryId(null);
    }
  }

  async function saveDraft() {
    if (!draft) return;
    setDraftError("");
    const fields: Record<string, string> = {};
    const seen = new Set<string>();
    for (const row of draft.fields) {
      const key = row.key.trim();
      if (!key) continue;
      if (seen.has(key)) {
        setDraftError(`Duplicate field name "${key}". Field names must be unique.`);
        return;
      }
      seen.add(key);
      fields[key] = row.value;
    }
    const payload: VaultEntryInput = {
      type: draft.type,
      name: draft.name.trim(),
      origins: splitOrigins(draft.origins),
      fields,
      notes: draft.notes,
      favorite: draft.favorite,
      tags: draft.tags.split(",").map((s) => s.trim()).filter(Boolean),
    };
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (draft.id) await api.vaultUpdateEntry({ id: draft.id, entry: payload });
      else await api.vaultCreateEntry(payload);
      setDraft(null);
      setNotice(draft.id ? "Vault entry updated." : "Vault entry saved (encrypted at rest).");
      await loadVault({ silent: true });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  function changeDraftType(nextType: VaultItemType) {
    setDraftError("");
    setDraft((current) => {
      if (!current) return current;
      const allBlank = current.fields.every((row) => !row.value.trim());
      if (!current.id && allBlank) {
        return { ...current, type: nextType, fields: defaultFieldsForType(nextType) };
      }
      return { ...current, type: nextType };
    });
  }

  async function deleteEntry(meta: VaultItemMeta) {
    if (!window.confirm(`Delete vault entry "${meta.name}"? This cannot be undone.`)) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.vaultDeleteEntry(meta.id);
      if (draft?.id === meta.id) setDraft(null);
      setNotice("Vault entry deleted.");
      await loadVault({ silent: true });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function exportBackup() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api.vaultExportBackup();
      if (result.cancelled) return;
      if (result.exported) setNotice(`Encrypted backup exported (${result.bytes ?? 0} bytes): ${result.filePath || ""}`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function importBackup() {
    if (!window.confirm("Importing an encrypted backup replaces the current vault file and locks the vault. Continue?")) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api.vaultImportBackup();
      if (result.cancelled) return;
      if (result.imported) {
        setDraft(null);
        setStatus(result.status || (await api.vaultStatus()));
        setNotice("Encrypted backup imported. Unlock the vault to use it.");
        await loadVault({ silent: true });
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const visibleEntries = useMemo(
    () => (filterType ? entries.filter((entry) => entry.type === filterType) : entries),
    [entries, filterType]
  );

  const updateDraftField = (idx: number, patch: Partial<FieldRow>) => {
    setDraft((current) => {
      if (!current) return current;
      return { ...current, fields: current.fields.map((row, i) => (i === idx ? { ...row, ...patch } : row)) };
    });
  };

  if (loading && !status) {
    return (
      <div className="vault-settings">
        <div className="vault-loading"><RefreshCw size={15} className="spin" /> Loading vault status…</div>
      </div>
    );
  }

  return (
    <div className="vault-settings">
      {error && (
        <div className="vault-alert vault-alert-error" role="alert">
          <AlertTriangle size={15} /><span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="vault-alert vault-alert-ok" role="status">
          <CheckCircle2 size={15} /><span>{notice}</span>
        </div>
      )}

      {!status ? (
        <div className="vault-card">
          <p>Could not read the vault status.</p>
          <button type="button" className="secondary" onClick={refresh}>Retry</button>
        </div>
      ) : status.corrupted ? (
        <div className="vault-card vault-recovery-card">
          <div className="vault-card-title"><AlertTriangle size={18} /><h3>Vault file could not be read</h3></div>
          <p className="vault-muted">
            The encrypted vault file exists on disk but could not be parsed or validated. It may be corrupted or from
            an unsupported version. Do not delete or overwrite it — keep a copy in case you need to recover it.
          </p>
          {status.error && (
            <div className="vault-alert vault-alert-error" role="alert">
              <AlertTriangle size={15} /><span>{status.error}</span>
            </div>
          )}
          <div className="vault-actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void importBackup()}>
              {busy ? <RefreshCw size={14} className="spin" /> : <Upload size={14} />} Import encrypted backup
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={refresh}>
              <RefreshCw size={14} /> Retry
            </button>
          </div>
          <p className="vault-muted vault-small">
            Importing validates the backup file before replacing the current one. Restore or inspect the existing
            vault.enc manually if you have another copy or an older backup file.
          </p>
        </div>
      ) : !status.initialized ? (
        <div className="vault-card vault-setup-card">
          <div className="vault-card-title"><ShieldCheck size={18} /><h3>Create your encrypted Vault</h3></div>
          <p className="vault-muted">
            Store logins, cards, identity details, and API keys in one AES-256-GCM encrypted vault. Secret values are
            decrypted only in the main process while unlocked and are filled into exact HTTPS origins by hard-coded
            rules — the AI model never sees them.
          </p>
          <ul className="vault-points">
            <li>The vault file holds only ciphertext (wrapped key + encrypted document).</li>
            <li>OS keychain wraps the key when available; an optional master passphrase adds a second wrap.</li>
            <li>No plaintext fallback: if no keychain and no passphrase, creation is refused.</li>
            <li>Locked at startup, auto-locks after inactivity, and requires confirmation per policy before fills.</li>
          </ul>
          <div className={`vault-callout ${status.safeStorageAvailable ? "vault-callout-ok" : "vault-callout-warn"}`}>
            {status.safeStorageAvailable
              ? "OS credential store (safeStorage) is available — you can optionally add a master passphrase below."
              : "OS credential store is unavailable on this system — a master passphrase (8+ characters) is REQUIRED to encrypt the vault."}
          </div>
          <label className="vault-field">
            <span>Master passphrase {status.safeStorageAvailable ? "(optional)" : "(required)"}</span>
            <input
              type="password"
              value={setupPassphrase}
              onChange={(e) => setSetupPassphrase(e.target.value)}
              placeholder={status.safeStorageAvailable ? "Optional extra protection" : "At least 8 characters"}
              autoComplete="new-password"
            />
          </label>
          <div className="vault-actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void initializeVault()}>
              {busy ? <RefreshCw size={14} className="spin" /> : <ShieldCheck size={14} />} Create Vault
            </button>
          </div>
        </div>
      ) : status.locked ? (
        <div className="vault-card vault-unlock-card">
          <div className="vault-card-title"><Lock size={18} /><h3>Vault is locked</h3></div>
          <p className="vault-muted">
            The vault starts locked and clears decrypted secrets from memory after inactivity. Unlock it to manage
            entries or let an agent fill a saved credential.
          </p>
          {status.hasPassphraseWrap && (
            <label className="vault-field">
              <span>Master passphrase</span>
              <input
                type="password"
                value={unlockPassphrase}
                onChange={(e) => setUnlockPassphrase(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && unlockPassphrase) void unlockVault(false);
                }}
                placeholder="Enter master passphrase"
                autoComplete="current-password"
              />
            </label>
          )}
          <div className="vault-actions">
            {status.hasPassphraseWrap && (
              <button type="button" className="primary" disabled={busy || !unlockPassphrase} onClick={() => void unlockVault(false)}>
                {busy ? <RefreshCw size={14} className="spin" /> : <Unlock size={14} />} Unlock with passphrase
              </button>
            )}
            {status.hasSafeStorageWrap && status.safeStorageAvailable && (
              <button type="button" className={status.hasPassphraseWrap ? "secondary" : "primary"} disabled={busy} onClick={() => void unlockVault(true)}>
                <KeyRound size={14} /> Unlock with OS keychain
              </button>
            )}
            {!status.hasPassphraseWrap && !(status.hasSafeStorageWrap && status.safeStorageAvailable) && (
              <button type="button" className="primary" disabled={busy} onClick={() => void unlockVault(true)}>
                <Unlock size={14} /> Unlock
              </button>
            )}
            <button type="button" className="secondary" disabled={busy} onClick={refresh}>
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
          <p className="vault-muted vault-small">
            {status.hasSafeStorageWrap ? "OS keychain wrap present. " : ""}
            {status.hasPassphraseWrap ? "Master passphrase wrap present." : ""}
          </p>
        </div>
      ) : (
        <>
          <div className="vault-toolbar">
            <div className="vault-toolbar-status">
              <span className="vault-pill vault-pill-ok"><Unlock size={12} /> Unlocked</span>
              <span className="vault-muted">{status.itemCount ?? entries.length} saved entr{(status.itemCount ?? entries.length) === 1 ? "y" : "ies"}</span>
              <span className="vault-pill"><Clock size={12} /> Auto-lock {status.settings.autoLockMinutes} min</span>
              <span className="vault-pill">{status.hasSafeStorageWrap ? "OS keychain" : "no keychain"}{status.hasPassphraseWrap ? " + passphrase" : ""}</span>
            </div>
            <div className="vault-toolbar-actions">
              <button type="button" className="secondary" disabled={busy} onClick={() => void exportBackup()}>
                <Download size={13} /> Export encrypted backup
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => void importBackup()}>
                <Upload size={13} /> Import backup
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => void lockVault()}>
                <Lock size={13} /> Lock now
              </button>
            </div>
          </div>

          <div className="vault-card">
            <div className="vault-card-title"><KeyRound size={17} /><h3>Master passphrase wrap</h3></div>
            <p className="vault-muted">
              {status.hasPassphraseWrap
                ? "A master passphrase wrap is set. Saving a new passphrase replaces that wrap; the OS keychain wrap (if present) is kept."
                : "This vault is unlocked by the OS keychain only. Add a master passphrase wrap so it can still be unlocked if OS safeStorage becomes unavailable."}
            </p>
            <div className="vault-form-grid">
              <label className="vault-field">
                <span>New master passphrase (8+ characters)</span>
                <input
                  type="password"
                  value={newPassphrase}
                  onChange={(e) => setNewPassphrase(e.target.value)}
                  placeholder="At least 8 characters"
                  autoComplete="new-password"
                />
              </label>
              <label className="vault-field">
                <span>Confirm master passphrase</span>
                <input
                  type="password"
                  value={confirmPassphrase}
                  onChange={(e) => setConfirmPassphrase(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newPassphrase && confirmPassphrase) void savePassphrase();
                  }}
                  placeholder="Repeat the passphrase"
                  autoComplete="new-password"
                />
              </label>
            </div>
            <div className="vault-actions">
              <button type="button" className="primary" disabled={busy || !newPassphrase || !confirmPassphrase} onClick={() => void savePassphrase()}>
                {busy ? <RefreshCw size={14} className="spin" /> : <Save size={14} />}
                {status.hasPassphraseWrap ? "Update passphrase" : "Add passphrase wrap"}
              </button>
            </div>
          </div>

          <div className="vault-card">
            <div className="vault-card-head">
              <div className="vault-card-title"><KeyRound size={17} /><h3>Saved entries</h3></div>
              <div className="vault-toolbar-actions">
                <select className="vault-select" value={filterType} onChange={(e) => changeFilterType(e.target.value as "" | VaultItemType)}>
                  <option value="">All types</option>
                  {Object.entries(ITEM_TYPE_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
                <button type="button" className="primary" disabled={busy} onClick={startCreate}>
                  <Plus size={14} /> New entry
                </button>
              </div>
            </div>
            {draft && (
              <div className="vault-editor">
                <div className="vault-editor-head">
                  <strong>{draft.id ? "Edit entry" : "New entry"}</strong>
                  <button type="button" className="icon-plain" onClick={() => setDraft(null)} title="Close editor"><X size={15} /></button>
                </div>
                <div className="vault-form-grid">
                  <label className="vault-field">
                    <span>Type</span>
                    <select className="vault-select" value={draft.type} onChange={(e) => changeDraftType(e.target.value as VaultItemType)}>
                      {Object.entries(ITEM_TYPE_LABELS).map(([value, label]) => (
                        <option key={value} value={value}>{label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="vault-field">
                    <span>Name</span>
                    <input
                      type="text"
                      value={draft.name}
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                      placeholder="e.g. GitHub — work account"
                    />
                  </label>
                </div>
                <label className="vault-field">
                  <span>Allowed exact HTTPS origins {draft.type === "api_key" ? "(optional)" : "(required)"}</span>
                  <textarea
                    rows={2}
                    value={draft.origins}
                    onChange={(e) => setDraft({ ...draft, origins: e.target.value })}
                    placeholder={"https://github.com\nhttps://example.com"}
                  />
                  <small className="vault-muted">One exact origin per line, e.g. https://github.com — no paths, no http, no wildcards. Subdomains must be listed separately.</small>
                </label>
                <div className="vault-fields">
                  <div className="vault-fields-head">
                    <span>Fields (masked by default)</span>
                    <button
                      type="button"
                      className="secondary vault-mini"
                      onClick={() => setDraft({ ...draft, fields: [...draft.fields, { key: "", value: "", show: false }] })}
                    >
                      <Plus size={12} /> Add field
                    </button>
                  </div>
                  {draft.fields.map((row, idx) => (
                    <div className="vault-field-row" key={idx}>
                      <input
                        type="text"
                        className="vault-key-input"
                        value={row.key}
                        onChange={(e) => updateDraftField(idx, { key: e.target.value })}
                        placeholder="field name (username, password, card_number…)"
                      />
                      <div className="vault-value-wrap">
                        <input
                          type={row.show ? "text" : "password"}
                          value={row.value}
                          onChange={(e) => updateDraftField(idx, { value: e.target.value })}
                          placeholder="secret value"
                          autoComplete="off"
                          spellCheck={false}
                        />
                        <button
                          type="button"
                          className="icon-plain"
                          title={row.show ? "Hide value" : "Reveal value"}
                          onClick={() => updateDraftField(idx, { show: !row.show })}
                        >
                          {row.show ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                        <button
                          type="button"
                          className="icon-plain"
                          title="Generate strong secret"
                          onClick={() => updateDraftField(idx, { value: generateSecret(18), show: false })}
                        >
                          <Wand2 size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-plain"
                          title="Remove field"
                          onClick={() => setDraft({ ...draft, fields: draft.fields.filter((_, i) => i !== idx) })}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                <label className="vault-field">
                  <span>Notes (encrypted inside the vault document; never sent to agent tools)</span>
                  <textarea rows={2} value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} placeholder="Optional notes (e.g. recovery hints)" />
                </label>
                <div className="vault-form-grid">
                  <label className="vault-field">
                    <span>Tags (comma separated)</span>
                    <input type="text" value={draft.tags} onChange={(e) => setDraft({ ...draft, tags: e.target.value })} placeholder="work, personal" />
                  </label>
                  <label className="vault-check">
                    <input type="checkbox" checked={draft.favorite} onChange={(e) => setDraft({ ...draft, favorite: e.target.checked })} />
                    <span>Favorite (sort first)</span>
                  </label>
                </div>
                {draftError && (
                  <div className="vault-alert vault-alert-error" role="alert">
                    <AlertTriangle size={15} /><span>{draftError}</span>
                  </div>
                )}
                <div className="vault-actions">
                  <button type="button" className="primary" disabled={busy || !draft.name.trim()} onClick={() => void saveDraft()}>
                    {busy ? <RefreshCw size={14} className="spin" /> : <Save size={14} />} {draft.id ? "Save changes" : "Save entry"}
                  </button>
                  <button type="button" className="secondary" disabled={busy} onClick={() => setDraft(null)}>Cancel</button>
                </div>
              </div>
            )}
            {visibleEntries.length === 0 ? (
              <div className="vault-empty">
                <ShieldCheck size={20} />
                <p>No entries yet. Create one to let the agent fill it securely without ever seeing the secret.</p>
              </div>
            ) : (
              <div className="vault-entry-list">
                {visibleEntries.map((entry) => (
                  <div className={`vault-entry${draft?.id === entry.id ? " is-editing" : ""}`} key={entry.id}>
                    <div className="vault-entry-main">
                      <div className="vault-entry-title">
                        <span className={`vault-type-badge vault-type-${entry.type}`}>{ITEM_TYPE_LABELS[entry.type]}</span>
                        <strong>{entry.favorite ? "★ " : ""}{entry.name}</strong>
                      </div>
                      <div className="vault-entry-meta">
                        {entry.origins.length ? entry.origins.join(", ") : "no origin-bound fill"}
                        {" · "}fields: {entry.fieldNames.join(", ") || "—"}
                        {entry.lastUsedAt ? ` · last used ${formatTime(entry.lastUsedAt)}` : ""}
                      </div>
                      {entry.tags.length > 0 && (
                        <div className="vault-tags">{entry.tags.map((tag) => <span key={tag} className="vault-tag">{tag}</span>)}</div>
                      )}
                    </div>
                    <div className="vault-entry-actions">
                      <button type="button" className="secondary vault-mini" disabled={busy || loadingEntryId === entry.id} onClick={() => void startEdit(entry)}>
                        {loadingEntryId === entry.id ? <RefreshCw size={12} className="spin" /> : <Eye size={12} />} Edit
                      </button>
                      <button type="button" className="secondary vault-mini vault-danger" disabled={busy} onClick={() => void deleteEntry(entry)}>
                        <Trash2 size={12} /> Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="vault-two-col">
            <div className="vault-card">
              <div className="vault-card-title"><Globe size={17} /><h3>Fill policy & origins</h3></div>
              {settingsDraft && (
                <>
                  <label className="vault-field">
                    <span>Auto-lock after inactivity (minutes, 1–120)</span>
                    <input
                      type="number"
                      min={1}
                      max={120}
                      value={settingsDraft.autoLockMinutes}
                      onChange={(e) => {
                        settingsDirtyRef.current = true;
                        setSettingsDraft({ ...settingsDraft, autoLockMinutes: Number(e.target.value) });
                      }}
                    />
                  </label>
                  <label className="vault-field">
                    <span>Confirmation before fills</span>
                    <select
                      className="vault-select"
                      value={settingsDraft.requireConfirmation}
                      onChange={(e) => {
                        settingsDirtyRef.current = true;
                        setSettingsDraft({ ...settingsDraft, requireConfirmation: e.target.value as VaultSettingsType["requireConfirmation"] });
                      }}
                    >
                      <option value="once_per_session">Once per entry + origin per session</option>
                      <option value="every_fill">Every fill</option>
                    </select>
                  </label>
                  <label className="vault-check vault-check-box">
                    <input
                      type="checkbox"
                      checked={settingsDraft.allowUnattended}
                      onChange={(e) => {
                        settingsDirtyRef.current = true;
                        setSettingsDraft({ ...settingsDraft, allowUnattended: e.target.checked });
                      }}
                    />
                    <span>
                      <strong>Allow unattended vault fills</strong>
                      <small className="vault-muted">Default OFF. Scheduled/unattended runs cannot use the vault unless you explicitly enable this; otherwise they return needs_human.</small>
                    </span>
                  </label>
                  <label className="vault-field">
                    <span>Global origin allowlist (optional — empty means each entry's own exact origins)</span>
                    <textarea
                      rows={3}
                      value={originsText}
                      onChange={(e) => {
                        settingsDirtyRef.current = true;
                        setOriginsText(e.target.value);
                      }}
                      placeholder={"https://github.com\nhttps://mail.google.com"}
                    />
                  </label>
                  <div className="vault-actions">
                    <button type="button" className="primary" disabled={busy} onClick={() => void saveSettings()}>
                      {busy ? <RefreshCw size={14} className="spin" /> : <Save size={14} />} Save policy
                    </button>
                  </div>
                </>
              )}
            </div>

            <div className="vault-card">
              <div className="vault-card-title"><History size={17} /><h3>Audit log (latest 100, encrypted in vault)</h3></div>
              {audit.length === 0 ? (
                <p className="vault-muted">No audit events yet.</p>
              ) : (
                <div className="vault-audit-list">
                  {audit.map((item) => (
                    <div className={`vault-audit-row vault-audit-${item.outcome}`} key={item.id}>
                      <span className="vault-audit-time">{formatTime(item.timestamp)}</span>
                      <span className="vault-audit-action">{item.action}</span>
                      <span className="vault-audit-detail">
                        {item.entryName ? `${item.entryName} · ` : ""}
                        {item.origin ? `${item.origin} · ` : ""}
                        {item.detail || ""}
                      </span>
                      <span className={`vault-audit-outcome`}>{item.outcome}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
};
