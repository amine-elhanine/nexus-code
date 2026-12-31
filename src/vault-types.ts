// Renderer-side Vault types (mirror electron/vault/vault-types.ts). These are
// used only by the Settings → Vault UI and prompt modals; agent tools never
// receive secret values.

export type VaultItemType = "login" | "card" | "api_key" | "identity";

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
  fields: Record<string, string>;
  notes: string;
};

export type VaultSettings = {
  autoLockMinutes: number;
  requireConfirmation: "once_per_session" | "every_fill";
  allowUnattended: boolean;
  allowedOrigins: string[];
};

export type VaultStatus = {
  initialized: boolean;
  locked: boolean;
  itemCount: number | null;
  hasSafeStorageWrap: boolean;
  hasPassphraseWrap: boolean;
  safeStorageAvailable: boolean;
  settings: VaultSettings;
  corrupted?: boolean;
  error?: string;
};

export type VaultEntryInput = {
  type: VaultItemType;
  name: string;
  origins: string[];
  fields: Record<string, string>;
  notes?: string;
  favorite?: boolean;
  tags?: string[];
};

export type VaultAuditEntry = {
  id: string;
  timestamp: string;
  action: string;
  outcome: string;
  entryId?: string;
  entryName?: string;
  origin?: string;
  sessionId?: string;
  detail?: string;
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

export type HandoffRequest = {
  id: string;
  sessionId?: string;
  scope: "home" | "code";
  kind: string;
  label: string;
  detail?: string;
  origin?: string;
  url?: string;
  createdAt: string;
};
