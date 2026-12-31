// Secure Vault shared types.
//
// Secret values live ONLY in the encrypted vault document and in main-process
// memory while the vault is unlocked. The renderer receives plaintext fields
// only for the explicit Vault settings editor (never through agent tools), and
// agent-facing tools receive metadata / sanitized fill outcomes only.

export type VaultItemType = "login" | "card" | "api_key" | "identity";

export type VaultFieldMap = Record<string, string>;

export type VaultItemInput = {
  type: VaultItemType;
  name: string;
  /** Exact HTTPS origins this entry may ever be autofilled into. */
  origins: string[];
  fields: VaultFieldMap;
  notes?: string;
  favorite?: boolean;
  tags?: string[];
};

export type VaultItemMeta = {
  id: string;
  type: VaultItemType;
  name: string;
  origins: string[];
  fieldNames: string[];
  favorite: boolean;
  tags: string[];
  hasNotes: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
  lastUsedAt?: string;
};

export type VaultItemView = VaultItemMeta & {
  fields: VaultFieldMap;
  notes: string;
};

export type VaultSettings = {
  /** Lock after this many minutes without vault activity (1..120). */
  autoLockMinutes: number;
  /** Ask the user before filling: once per entry+origin per session, or every fill. */
  requireConfirmation: "once_per_session" | "every_fill";
  /** Explicit opt-in for scheduled/unattended runs to use vault fills without a prompt. */
  allowUnattended: boolean;
  /** Optional global origin allowlist. Empty = every entry's own exact origins are allowed. */
  allowedOrigins: string[];
};

export const DEFAULT_VAULT_SETTINGS: VaultSettings = {
  autoLockMinutes: 15,
  requireConfirmation: "once_per_session",
  allowUnattended: false,
  allowedOrigins: [],
};

export type VaultAuditAction =
  | "initialized"
  | "unlocked"
  | "locked"
  | "settings_updated"
  | "item_created"
  | "item_updated"
  | "item_deleted"
  | "fill"
  | "fill_denied"
  | "handoff"
  | "backup_exported"
  | "backup_imported"
  | "passphrase_set";

export type VaultAuditEntry = {
  id: string;
  timestamp: string;
  action: VaultAuditAction;
  outcome: "ok" | "denied" | "failed" | "info";
  entryId?: string;
  entryName?: string;
  origin?: string;
  sessionId?: string;
  detail?: string;
};

export type EncryptedBlob = { iv: string; tag: string; data: string };

export type EncryptedField = EncryptedBlob;

export type StoredVaultItem = {
  id: string;
  type: VaultItemType;
  name: string;
  origins: string[];
  notes?: string;
  favorite: boolean;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  version: number;
  lastUsedAt?: string;
  fields: Record<string, EncryptedField>;
};

export type VaultDocument = {
  version: 1;
  settings: VaultSettings;
  items: StoredVaultItem[];
  audit: VaultAuditEntry[];
};

export type PassphraseWrap = {
  salt: string;
  n: number;
  r: number;
  p: number;
  iv: string;
  tag: string;
  data: string;
};

export type VaultFile = {
  format: "nexus-vault";
  version: 1;
  updatedAt: string;
  wraps: {
    safeStorage?: string;
    passphrase?: PassphraseWrap;
  };
  document: EncryptedBlob;
};

export type VaultStatus = {
  initialized: boolean;
  locked: boolean;
  itemCount: number | null;
  hasSafeStorageWrap: boolean;
  hasPassphraseWrap: boolean;
  safeStorageAvailable: boolean;
  settings: VaultSettings;
  /** True when vault.enc exists but cannot be read/parsed (do not overwrite it). */
  corrupted?: boolean;
  error?: string;
};

export type VaultUnlockRequest = {
  id: string;
  sessionId?: string;
  reason: string;
  createdAt: string;
};

export type VaultFillConfirmationRequest = {
  id: string;
  sessionId?: string;
  entryId: string;
  entryName: string;
  entryType: VaultItemType;
  origin: string;
  fields: string[];
  allowSession: boolean;
  createdAt: string;
};

export type VaultFillDecision = "allow_once" | "allow_session" | "deny";

export type VaultFillOutcome = "allow_once" | "allow_session" | "deny" | "needs_human";

// Autofill plan: built exclusively in main from deterministic site rules.
// It crosses the main->renderer browser bridge so the hidden webview can fill
// fields, but the reply never contains values and the plan never originates
// from the model.
export type AutofillStep = {
  field: string;
  selectors: string[];
  value: string;
  secret: boolean;
};

export type VaultFillPlan = {
  origin: string;
  steps: AutofillStep[];
};

export type VaultFillResult = {
  ok: boolean;
  code?: "origin_mismatch" | "insecure_origin" | "no_page" | "script_error";
  origin?: string;
  url?: string;
  filled: Array<{ field: string; filled: boolean; reason?: string }>;
  error?: string;
};

// Browser-side signals used by the pure challenge detector. No secrets are
// included; only visible text snippets, URL/title and form metadata.
export type PageChallengeSignals = {
  url: string;
  title: string;
  text: string;
  inputHints: string[];
  iframeHints: string[];
  selectorHits: string[];
};
