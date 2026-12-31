import React, { useCallback, useEffect, useState } from "react";
import { KeyRound, Lock, RefreshCw, ShieldCheck, Unlock, X } from "lucide-react";
import type {
  VaultFillConfirmationRequest,
  VaultStatus,
  VaultUnlockRequest,
} from "../../vault-types.js";

const TYPE_LABELS: Record<string, string> = {
  login: "Login",
  card: "Card",
  api_key: "API key",
  identity: "Identity",
};

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Global metadata-only prompt host:
// - Vault unlock prompts requested by an agent tool (vault_list_entries / vault_fill)
// - Fill confirmations showing entry name/type, exact HTTPS origin, and field NAMES
// Secret values are NEVER sent to or displayed by this component.
export const VaultPromptHost: React.FC = () => {
  const api = window.nexus;
  const [unlocks, setUnlocks] = useState<VaultUnlockRequest[]>([]);
  const [confirmations, setConfirmations] = useState<VaultFillConfirmationRequest[]>([]);
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const pushUnlock = useCallback((request: VaultUnlockRequest) => {
    if (!request || typeof request.id !== "string") return;
    setUnlocks((current) => (current.some((r) => r.id === request.id) ? current : [...current, request]));
    setError("");
  }, []);

  const pushConfirmation = useCallback((request: VaultFillConfirmationRequest) => {
    if (!request || typeof request.id !== "string") return;
    setConfirmations((current) => (current.some((r) => r.id === request.id) ? current : [...current, request]));
  }, []);

  useEffect(() => {
    let alive = true;
    const refreshPending = () => {
      void api
        .vaultPending?.()
        .then((pending) => {
          if (!alive || !pending) return;
          for (const request of pending.unlocks || []) pushUnlock(request);
          for (const request of pending.confirmations || []) pushConfirmation(request);
        })
        .catch(() => {});
    };
    refreshPending();
    const offUnlockReq = api.onVaultUnlockRequest?.((request) => pushUnlock(request));
    const offUnlockResolved = api.onVaultUnlockResolved?.((payload) => {
      setUnlocks((current) => {
        const next = current.filter((request) => request.id !== payload.id);
        if (next.length !== current.length) {
          setPassphrase("");
          setError("");
        }
        return next;
      });
    });
    const offConfirm = api.onVaultFillConfirmation?.((request) => pushConfirmation(request));
    const offConfirmResolved = api.onVaultFillConfirmationResolved?.((payload) => {
      setConfirmations((current) => current.filter((request) => request.id !== payload.id));
    });
    const offStatus = api.onVaultStatus?.((next) => setStatus(next));
    return () => {
      alive = false;
      offUnlockReq?.();
      offUnlockResolved?.();
      offConfirm?.();
      offConfirmResolved?.();
      offStatus?.();
    };
  }, [api, pushUnlock, pushConfirmation]);

  const activeUnlock = unlocks[0] || null;
  const activeConfirmation = confirmations[0] || null;

  // Refresh vault status (keychain/passphrase wrap capabilities) when an unlock
  // prompt appears so the modal only offers valid unlock options and never
  // flashes a passphrase input for keychain-only vaults.
  useEffect(() => {
    if (!activeUnlock) return;
    let alive = true;
    setError("");
    setPassphrase("");
    setStatus(null);
    void api
      .vaultStatus?.()
      .then((next) => {
        if (alive) setStatus(next);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [api, activeUnlock?.id]);

  async function unlock(useKeychain: boolean) {
    if (!activeUnlock) return;
    setBusy(true);
    setError("");
    try {
      await api.vaultUnlock(useKeychain ? {} : { passphrase });
      setPassphrase("");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  async function cancelUnlock() {
    if (!activeUnlock) return;
    setBusy(true);
    try {
      const cancelled = await api.vaultCancelUnlock(activeUnlock.id);
      if (!cancelled) {
        setUnlocks((current) => current.filter((request) => request.id !== activeUnlock.id));
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  async function resolveFill(decision: "allow_once" | "allow_session" | "deny") {
    if (!activeConfirmation) return;
    const id = activeConfirmation.id;
    setBusy(true);
    setError("");
    try {
      await api.vaultResolveFill(id, decision);
      setConfirmations((current) => current.filter((request) => request.id !== id));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  const statusReady = status !== null;
  const canPassphrase = Boolean(status?.hasPassphraseWrap);
  const canKeychain = Boolean(status?.hasSafeStorageWrap && status?.safeStorageAvailable);

  return (
    <>
      {activeConfirmation && (
        <div className="vault-prompt-backdrop" role="presentation">
          <div
            className="vault-prompt-card"
            role="dialog"
            aria-modal="true"
            aria-label="Confirm vault autofill"
          >
            <div className="vault-prompt-head">
              <div className="vault-prompt-icon"><ShieldCheck size={20} /></div>
              <div>
                <span className="view-kicker">Secure Vault</span>
                <h3>Allow this vault fill?</h3>
              </div>
            </div>
            <div className="vault-prompt-body">
              <p>
                The agent wants to fill <strong>{activeConfirmation.entryName}</strong> on{" "}
                <code>{activeConfirmation.origin}</code>.
              </p>
              <div className="vault-prompt-facts">
                <div>
                  <span>Entry</span>
                  <strong>
                    {activeConfirmation.entryName}{" "}
                    <em>({TYPE_LABELS[activeConfirmation.entryType] || activeConfirmation.entryType})</em>
                  </strong>
                </div>
                <div>
                  <span>Exact HTTPS origin</span>
                  <code>{activeConfirmation.origin}</code>
                </div>
                <div>
                  <span>Fields (names only)</span>
                  <code>{activeConfirmation.fields.join(", ") || "—"}</code>
                </div>
              </div>
              <p className="vault-muted vault-small">
                Values are filled inside the page by the main process and never shown to the AI model.
                The form is not submitted automatically. If a 2FA, CAPTCHA, Cloudflare, or email/phone check
                appears next, you will be asked to take over the browser.
              </p>
              {error && <div className="vault-alert vault-alert-error" role="alert"><span>{error}</span></div>}
            </div>
            <div className="vault-prompt-actions">
              <button type="button" className="secondary" disabled={busy} onClick={() => void resolveFill("deny")}>
                Deny
              </button>
              <div className="vault-prompt-actions-right">
                {activeConfirmation.allowSession && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => void resolveFill("allow_session")}
                  >
                    Allow for this session
                  </button>
                )}
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() => void resolveFill("allow_once")}
                >
                  <ShieldCheck size={14} /> Allow once
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {!activeConfirmation && activeUnlock && (
        <div className="vault-prompt-backdrop" role="presentation">
          <div
            className="vault-prompt-card"
            role="dialog"
            aria-modal="true"
            aria-label="Unlock the vault"
          >
            <div className="vault-prompt-head">
              <div className="vault-prompt-icon"><Lock size={20} /></div>
              <div>
                <span className="view-kicker">Secure Vault</span>
                <h3>Unlock the vault to continue</h3>
              </div>
              <button
                type="button"
                className="icon-plain vault-prompt-close"
                disabled={busy}
                title="Cancel"
                onClick={() => void cancelUnlock()}
              >
                <X size={16} />
              </button>
            </div>
            <div className="vault-prompt-body">
              <p className="vault-muted">{activeUnlock.reason}</p>
              <p className="vault-muted vault-small">
                Your secrets stay encrypted in the main process. The AI model only receives metadata
                (entry name, origin, field names) and never the secret values.
              </p>
              {!statusReady && (
                <p className="vault-muted vault-small">
                  <RefreshCw size={12} className="spin" /> Checking vault unlock options…
                </p>
              )}
              {statusReady && canPassphrase && (
                <label className="vault-field">
                  <span>Master passphrase</span>
                  <input
                    type="password"
                    autoFocus
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && passphrase) void unlock(false);
                    }}
                    placeholder="Enter master passphrase"
                    autoComplete="current-password"
                  />
                </label>
              )}
              {error && <div className="vault-alert vault-alert-error" role="alert"><span>{error}</span></div>}
              {statusReady && !canPassphrase && !canKeychain && (
                <div className="vault-alert vault-alert-error" role="alert">
                  <span>This vault cannot be unlocked on this system (missing keychain wrap and passphrase wrap).</span>
                </div>
              )}
            </div>
            <div className="vault-prompt-actions">
              <button type="button" className="secondary" disabled={busy} onClick={() => void cancelUnlock()}>
                Cancel
              </button>
              <div className="vault-prompt-actions-right">
                {statusReady && canKeychain && (
                  <button
                    type="button"
                    className={canPassphrase ? "secondary" : "primary"}
                    disabled={busy}
                    onClick={() => void unlock(true)}
                  >
                    {busy ? <RefreshCw size={14} className="spin" /> : <KeyRound size={14} />} Unlock with OS keychain
                  </button>
                )}
                {statusReady && canPassphrase && (
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !passphrase}
                    onClick={() => void unlock(false)}
                  >
                    {busy ? <RefreshCw size={14} className="spin" /> : <Unlock size={14} />} Unlock
                  </button>
                )}
                {statusReady && !canPassphrase && !canKeychain && (
                  <button type="button" className="primary" disabled={busy} onClick={() => void unlock(true)}>
                    <Unlock size={14} /> Try unlock
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
