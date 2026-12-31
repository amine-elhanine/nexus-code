// Vault service: encrypted-at-rest secret storage with main-process-only
// decryption, deterministic origin-bound lookup, auto-lock and sanitized audit.
//
// Security invariants:
// - New vaults are refused when neither safeStorage nor a master passphrase can
//   wrap the random data key (no plaintext fallback).
// - The DEK and decrypted items live only in this main-process singleton while
//   unlocked; lock() clears them and the auto-lock timer wipes access after the
//   configured inactivity window.
// - Secret fields never appear in audit records, metadata listings, or errors.
// - Every autofill must match the page's exact HTTPS origin against the entry's
//   origins (and the optional global allowlist).
import crypto from "node:crypto";
import { writeFileAtomic } from "../atomic-write.js";
import { VaultFileStore, validateVaultFile, defaultVaultFilePath } from "./vault-store.js";
import { isSecretFieldName } from "./secret-fields.js";
import { cancelPendingVaultConfirmations, clearVaultSessionGrants } from "./vault-confirmation.js";
import {
  DEFAULT_SCRYPT,
  decryptDocument,
  decryptField,
  encryptDocument,
  encryptField,
  randomDek,
  unwrapDekPassphrase,
  wrapDekPassphrase,
} from "./vault-crypto.js";
import {
  DEFAULT_VAULT_SETTINGS,
  type StoredVaultItem,
  type VaultAuditEntry,
  type VaultDocument,
  type VaultFieldMap,
  type VaultFile,
  type VaultItemInput,
  type VaultItemMeta,
  type VaultItemType,
  type VaultItemView,
  type VaultSettings,
  type VaultStatus,
  type VaultUnlockRequest,
} from "./vault-types.js";

const ITEM_TYPES = new Set<VaultItemType>(["login", "card", "api_key", "identity"]);
const FIELD_KEY_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const MAX_FIELDS = 50;
const MAX_FIELD_VALUE = 16_384;
const MAX_NOTES = 20_000;
const MAX_AUDIT = 500;
const UNLOCK_TIMEOUT_MS = 120_000;

export { isSecretFieldName };

/** Strict exact HTTPS origin normalization: no path, query, userinfo or http. */
export function normalizeHttpsOrigin(raw: string): string {
  let value = String(raw || "").trim();
  if (!value) throw new Error("Origin is required.");
  value = value.replace(/\/+$/, "");
  if (!/^https:\/\//i.test(value)) throw new Error("Origins must start with https:// (exact origin only).");
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid origin "${value.slice(0, 120)}".`);
  }
  if (parsed.protocol !== "https:") throw new Error("Origins must use https://.");
  if (parsed.username || parsed.password) throw new Error("Origins must not contain credentials.");
  if (/\*/.test(value) || /[\s]/.test(value)) throw new Error("Origins must be exact hostnames (no wildcards or spaces).");
  if (parsed.hostname.endsWith(".")) throw new Error("Origins must not use a trailing dot.");
  const lower = value.toLowerCase();
  // Explicit default port :443 is normalized to the canonical origin.
  const defaultPortForm = parsed.port === "" ? `https://${parsed.hostname}:443` : "";
  if (parsed.origin !== lower && lower !== defaultPortForm) {
    throw new Error("Enter an exact origin like https://example.com (no path, query, or fragment).");
  }
  return parsed.origin;
}

function normalizeSettings(raw: Partial<VaultSettings> | undefined): VaultSettings {
  const base: VaultSettings = { ...DEFAULT_VAULT_SETTINGS, ...(raw || {}) };
  const autoLockMinutes = Number.isInteger(base.autoLockMinutes) && base.autoLockMinutes >= 1 && base.autoLockMinutes <= 120
    ? base.autoLockMinutes
    : DEFAULT_VAULT_SETTINGS.autoLockMinutes;
  let allowedOrigins: string[] = [];
  if (Array.isArray(base.allowedOrigins)) {
    const out: string[] = [];
    for (const rawOrigin of base.allowedOrigins.slice(0, 100)) {
      try {
        const origin = normalizeHttpsOrigin(String(rawOrigin));
        if (!out.includes(origin)) out.push(origin);
      } catch {
        /* drop invalid stored entries */
      }
    }
    allowedOrigins = out;
  }
  return {
    autoLockMinutes,
    requireConfirmation: base.requireConfirmation === "every_fill" ? "every_fill" : "once_per_session",
    allowUnattended: base.allowUnattended === true,
    allowedOrigins,
  };
}

function validateOrigins(input: unknown, type: VaultItemType): string[] {  const raw = Array.isArray(input) ? input : [];
  const out: string[] = [];
  for (const value of raw.slice(0, 20)) {
    const origin = normalizeHttpsOrigin(String(value));
    if (!out.includes(origin)) out.push(origin);
  }
  if (!out.length && type !== "api_key") {
    throw new Error("Add at least one exact https:// origin where this entry may be autofilled.");
  }
  return out;
}

function parseVaultJson(raw: Buffer | string): VaultFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
  } catch {
    throw new Error("Backup is not a valid encrypted vault file.");
  }
  return validateVaultFile(parsed);
}

function validateFields(input: unknown): VaultFieldMap {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Entry fields are required.");
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_FIELDS) throw new Error(`An entry can hold at most ${MAX_FIELDS} fields.`);
  const fields: VaultFieldMap = {};
  let nonEmpty = 0;
  for (const [rawKey, rawValue] of entries) {
    const key = String(rawKey || "").trim();
    if (!FIELD_KEY_RE.test(key)) throw new Error("Field names may contain only letters, numbers, _ . - (max 64).");
    if (typeof rawValue !== "string") throw new Error(`Field "${key}" must be a string.`);
    if (rawValue.length > MAX_FIELD_VALUE) throw new Error(`Field "${key}" is too long.`);
    fields[key] = rawValue;
    if (rawValue.length > 0) nonEmpty++;
  }
  if (nonEmpty === 0) throw new Error("Add at least one non-empty field.");
  return fields;
}

function validateItemInput(input: VaultItemInput): VaultItemInput {
  if (!input || typeof input !== "object") throw new Error("Entry payload is required.");
  if (!ITEM_TYPES.has(input.type)) throw new Error("Unsupported entry type.");
  const name = String(input.name || "").trim();
  if (!name) throw new Error("Entry name is required.");
  if (name.length > 160) throw new Error("Entry name is too long.");
  const origins = validateOrigins(input.origins, input.type);
  const fields = validateFields(input.fields);
  const notes = typeof input.notes === "string" ? input.notes : "";
  if (notes.length > MAX_NOTES) throw new Error("Entry notes are too long.");
  const tags = Array.isArray(input.tags)
    ? [...new Set(input.tags.map((tag) => String(tag || "").trim().slice(0, 40)).filter(Boolean))].slice(0, 20)
    : [];
  return { type: input.type, name, origins, fields, notes, favorite: input.favorite === true, tags };
}

export type DecryptedItem = VaultItemInput & {
  id: string;
  createdAt: string;
  updatedAt: string;
  version: number;
  lastUsedAt?: string;
};

type UnlockedState = {
  file: VaultFile;
  dek: Buffer;
  items: Map<string, DecryptedItem>;
  settings: VaultSettings;
  audit: VaultAuditEntry[];
};

export type VaultServiceEvent =
  | { type: "status"; status: VaultStatus }
  | { type: "unlock-request"; request: VaultUnlockRequest }
  | { type: "unlock-resolved"; id: string; sessionId?: string; unlocked: boolean };

type PendingUnlock = {
  request: VaultUnlockRequest;
  resolve: (unlocked: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type FillMatchResult =
  | { status: "ok"; origin: string; entry: DecryptedItem; candidates: VaultItemMeta[] }
  | { status: "not_found"; origin: string; reason: string; candidates: VaultItemMeta[] };

// Re-exported for consumers that build deterministic autofill plans.
export type { VaultItemInput, VaultItemType, VaultItemMeta, VaultItemView, VaultSettings, VaultStatus, VaultAuditEntry } from "./vault-types.js";

export class VaultService {
  private readonly store: VaultFileStore;
  private readonly now: () => Date;
  private state: UnlockedState | null = null;
  private notifier: ((event: VaultServiceEvent) => void) | null = null;
  private autoLockTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingUnlocks = new Map<string, PendingUnlock>();
  private persistQueue: Promise<void> = Promise.resolve();
  private pendingBackupImportedAudit = false;

  constructor(opts?: { store?: VaultFileStore; now?: () => Date }) {
    this.store = opts?.store || new VaultFileStore();
    this.now = opts?.now || (() => new Date());
  }

  setNotifier(listener: ((event: VaultServiceEvent) => void) | null): void {
    this.notifier = listener;
  }

  private emit(event: VaultServiceEvent): void {
    try {
      this.notifier?.(event);
    } catch {
      /* notifier is best-effort */
    }
  }

  private iso(): string {
    return this.now().toISOString();
  }

  private async emitStatus(): Promise<VaultStatus> {
    const status = await this.getStatus();
    this.emit({ type: "status", status });
    return status;
  }

  private clearAutoLock(): void {
    if (this.autoLockTimer) {
      clearTimeout(this.autoLockTimer);
      this.autoLockTimer = null;
    }
  }

  private touch(): void {
    this.clearAutoLock();
    if (!this.state) return;
    const minutes = this.state.settings.autoLockMinutes;
    this.autoLockTimer = setTimeout(() => {
      void this.lock("inactivity").catch(() => {});
    }, minutes * 60_000);
    this.autoLockTimer.unref?.();
  }

  private resolvePendingUnlocks(unlocked: boolean): void {
    for (const [id, entry] of [...this.pendingUnlocks]) {
      clearTimeout(entry.timer);
      this.pendingUnlocks.delete(id);
      entry.resolve(unlocked);
      this.emit({ type: "unlock-resolved", id, sessionId: entry.request.sessionId, unlocked });
    }
  }

  // Serialized so concurrent mutations never interleave writes or overwrite a
  // newer snapshot with a stale one. The snapshot is built when the queued run
  // executes, so every write captures the latest in-memory state.
  private persist(): Promise<void> {
    const run = async (): Promise<void> => {
      const state = this.state;
      if (!state) throw new Error("Vault is locked.");
      const items: StoredVaultItem[] = [...state.items.values()].map((item) => {
        const fields: StoredVaultItem["fields"] = {};
        for (const [key, value] of Object.entries(item.fields)) {
          fields[key] = encryptField(state.dek, item.id, key, item.version, value);
        }
        return {
          id: item.id,
          type: item.type,
          name: item.name,
          origins: item.origins,
          notes: item.notes,
          favorite: item.favorite === true,
          tags: item.tags || [],
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          version: item.version,
          lastUsedAt: item.lastUsedAt,
          fields,
        };
      });
      const doc: VaultDocument = {
        version: 1,
        settings: state.settings,
        items,
        audit: state.audit.slice(-MAX_AUDIT),
      };
      const file: VaultFile = {
        ...state.file,
        updatedAt: this.iso(),
        document: encryptDocument(state.dek, doc),
      };
      await this.store.write(file);
      state.file = file;
    };
    const next = this.persistQueue.then(run, run);
    this.persistQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async recordAudit(entry: Omit<VaultAuditEntry, "id" | "timestamp">): Promise<void> {
    const state = this.state;
    if (!state) return;
    const full: VaultAuditEntry = {
      id: `va_${crypto.randomUUID()}`,
      timestamp: this.iso(),
      action: entry.action,
      outcome: entry.outcome,
      ...(entry.entryId ? { entryId: entry.entryId } : {}),
      ...(entry.entryName ? { entryName: entry.entryName } : {}),
      ...(entry.origin ? { origin: entry.origin } : {}),
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      ...(entry.detail ? { detail: entry.detail.slice(0, 500) } : {}),
    };
    const previousAudit = state.audit;
    const nextAudit = [...previousAudit, full];
    state.audit = nextAudit.length > MAX_AUDIT ? nextAudit.slice(-MAX_AUDIT) : nextAudit;
    try {
      await this.persist();
    } catch (error) {
      // Never keep an audit record whose write failed — it would otherwise leak
      // into the next successful persist (e.g. lock/unlock).
      if (this.state === state) state.audit = previousAudit;
      throw error;
    }
  }

  private toMeta(item: DecryptedItem): VaultItemMeta {
    return {
      id: item.id,
      type: item.type,
      name: item.name,
      origins: [...item.origins],
      fieldNames: Object.keys(item.fields),
      favorite: item.favorite === true,
      tags: [...(item.tags || [])],
      hasNotes: Boolean(item.notes && item.notes.trim()),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      version: item.version,
      ...(item.lastUsedAt ? { lastUsedAt: item.lastUsedAt } : {}),
    };
  }

  private toView(item: DecryptedItem): VaultItemView {
    return { ...this.toMeta(item), fields: { ...item.fields }, notes: item.notes || "" };
  }

  private requireUnlocked(): UnlockedState {
    if (!this.state) throw new Error("Vault is locked. Unlock it in Settings → Vault first.");
    return this.state;
  }

  async getStatus(): Promise<VaultStatus> {
    if (this.state) {
      return {
        initialized: true,
        locked: false,
        itemCount: this.state.items.size,
        hasSafeStorageWrap: Boolean(this.state.file.wraps.safeStorage),
        hasPassphraseWrap: Boolean(this.state.file.wraps.passphrase),
        safeStorageAvailable: this.store.safeStorageAvailable(),
        settings: { ...this.state.settings, allowedOrigins: [...this.state.settings.allowedOrigins] },
      };
    }
    let file: VaultFile | null = null;
    let corrupted = false;
    let corruptionError: string | undefined;
    try {
      file = await this.store.read();
    } catch (error) {
      // read() returns null for a missing file and throws only when an existing
      // vault.enc cannot be parsed/validated. Report that explicitly so the UI
      // offers recovery instead of treating the vault as uninitialized.
      corrupted = true;
      corruptionError = (error instanceof Error ? error.message : "Vault file could not be read.").slice(0, 200);
      file = null;
    }
    return {
      initialized: Boolean(file) || corrupted,
      locked: true,
      itemCount: null,
      hasSafeStorageWrap: Boolean(file?.wraps?.safeStorage),
      hasPassphraseWrap: Boolean(file?.wraps?.passphrase),
      safeStorageAvailable: this.store.safeStorageAvailable(),
      settings: { ...DEFAULT_VAULT_SETTINGS, allowedOrigins: [] },
      ...(corrupted ? { corrupted: true, error: corruptionError } : {}),
    };
  }

  async initialize(passphrase?: string): Promise<VaultStatus> {
    if (await this.store.exists()) throw new Error("Vault is already initialized.");
    const pass = typeof passphrase === "string" && passphrase.length > 0 ? passphrase : undefined;
    if (pass !== undefined) {
      if (pass.length < 8) throw new Error("Master passphrase must be at least 8 characters.");
      if (pass.length > 256) throw new Error("Master passphrase is too long.");
    }
    const dek = randomDek();
    const wraps: VaultFile["wraps"] = {};
    const safe = this.store.wrapWithSafeStorage(dek);
    if (safe) wraps.safeStorage = safe;
    if (pass !== undefined) wraps.passphrase = wrapDekPassphrase(dek, pass);
    if (!wraps.safeStorage && !wraps.passphrase) {
      dek.fill(0);
      throw new Error("OS credential store is unavailable. Set a master passphrase to encrypt the vault.");
    }
    const settings = { ...DEFAULT_VAULT_SETTINGS, allowedOrigins: [] as string[] };
    const doc: VaultDocument = { version: 1, settings, items: [], audit: [] };
    const file: VaultFile = {
      format: "nexus-vault",
      version: 1,
      updatedAt: this.iso(),
      wraps,
      document: encryptDocument(dek, doc),
    };
    await this.store.write(file);
    this.state = { file, dek, items: new Map(), settings, audit: [] };
    this.touch();
    await this.recordAudit({
      action: "initialized",
      outcome: "ok",
      detail: [wraps.safeStorage ? "os-keychain" : "", wraps.passphrase ? "master-passphrase" : ""].filter(Boolean).join("+"),
    });
    return this.emitStatus();
  }

  private async decryptWithDek(file: VaultFile, dek: Buffer): Promise<UnlockedState> {
    if (dek.length !== 32) throw new Error("Invalid vault key.");
    const doc = decryptDocument(dek, file.document);
    const items = new Map<string, DecryptedItem>();
    for (const stored of doc.items || []) {
      if (!stored || typeof stored.id !== "string" || !ITEM_TYPES.has(stored.type)) throw new Error("Vault item is malformed.");
      const fields: VaultFieldMap = {};
      for (const [key, blob] of Object.entries(stored.fields || {})) {
        fields[key] = decryptField(dek, stored.id, key, Number(stored.version) || 1, blob);
      }
      items.set(stored.id, {
        id: stored.id,
        type: stored.type,
        name: String(stored.name || ""),
        origins: Array.isArray(stored.origins) ? stored.origins.slice() : [],
        fields,
        notes: typeof stored.notes === "string" ? stored.notes : "",
        favorite: stored.favorite === true,
        tags: Array.isArray(stored.tags) ? stored.tags.slice() : [],
        createdAt: String(stored.createdAt || ""),
        updatedAt: String(stored.updatedAt || ""),
        version: Number(stored.version) || 1,
        lastUsedAt: typeof stored.lastUsedAt === "string" ? stored.lastUsedAt : undefined,
      });
    }
    return {
      file,
      dek,
      items,
      settings: normalizeSettings(doc.settings),
      audit: Array.isArray(doc.audit) ? doc.audit.slice(-MAX_AUDIT) : [],
    };
  }

  async unlock(passphrase?: string): Promise<VaultStatus> {
    if (this.state) {
      this.touch();
      return this.getStatus();
    }
    const file = await this.store.read();
    if (!file) throw new Error("Vault is not initialized yet.");
    const pass = typeof passphrase === "string" && passphrase.length > 0 ? passphrase : undefined;
    const candidates: Array<{ dek: Buffer; method: string }> = [];
    let safeFailed = false;
    if (file.wraps.safeStorage && this.store.safeStorageAvailable()) {
      try {
        candidates.push({ dek: this.store.unwrapWithSafeStorage(file.wraps.safeStorage), method: "os-keychain" });
      } catch {
        safeFailed = true;
      }
    }
    let passphraseError = false;
    if (pass !== undefined && file.wraps.passphrase) {
      try {
        candidates.push({ dek: unwrapDekPassphrase(file.wraps.passphrase, pass), method: "master-passphrase" });
      } catch {
        passphraseError = true;
      }
    }
    let unlocked: UnlockedState | null = null;
    let method = "";
    for (const candidate of candidates) {
      try {
        unlocked = await this.decryptWithDek(file, candidate.dek);
        method = candidate.method;
        break;
      } catch {
        candidate.dek.fill(0);
      }
    }
    if (!unlocked) {
      for (const candidate of candidates) candidate.dek.fill(0);
      const hasPassWrap = Boolean(file.wraps.passphrase);
      const hasSafeWrap = Boolean(file.wraps.safeStorage);
      if (pass === undefined && hasPassWrap && (!hasSafeWrap || !this.store.safeStorageAvailable() || safeFailed)) {
        throw new Error("Master passphrase is required to unlock the vault.");
      }
      if (pass !== undefined && hasPassWrap) throw new Error(passphraseError ? "Invalid vault passphrase." : "Could not decrypt the vault with that passphrase.");
      if (hasSafeWrap && !this.store.safeStorageAvailable()) throw new Error("OS credential store is unavailable. Enter the master passphrase.");
      if (safeFailed) throw new Error("OS credential store could not decrypt this vault. Enter the master passphrase.");
      throw new Error("Could not unlock the vault.");
    }
    for (const candidate of candidates) {
      if (candidate.dek !== unlocked.dek) candidate.dek.fill(0);
    }
    this.state = unlocked;
    this.clearAutoLock();
    this.touch();
    if (this.pendingBackupImportedAudit) {
      this.pendingBackupImportedAudit = false;
      try {
        await this.recordAudit({ action: "backup_imported", outcome: "ok", detail: "encrypted backup imported" });
      } catch {
        /* audit must not block unlocking */
      }
    }
    await this.recordAudit({ action: "unlocked", outcome: "ok", detail: method });
    this.resolvePendingUnlocks(true);
    return this.emitStatus();
  }

  async lock(reason: "manual" | "inactivity" | string = "manual"): Promise<VaultStatus> {
    this.clearAutoLock();
    cancelPendingVaultConfirmations();
    clearVaultSessionGrants();
    if (!this.state) return this.getStatus();
    try {
      await this.recordAudit({ action: "locked", outcome: "info", detail: reason });
    } catch {
      /* best effort before wiping memory */
    }
    // Let any in-flight/queued encrypted write finish before the DEK is wiped.
    try {
      await this.persistQueue;
    } catch {
      /* best effort */
    }
    const state = this.state;
    if (state) {
      try {
        state.dek.fill(0);
      } catch {
        /* ignore */
      }
      this.state = null;
    }
    return this.emitStatus();
  }

  async setSettings(patch: Partial<VaultSettings>): Promise<VaultStatus> {
    const state = this.requireUnlocked();
    const next = { ...state.settings };
    if (patch.autoLockMinutes !== undefined) {
      if (!Number.isInteger(patch.autoLockMinutes) || patch.autoLockMinutes < 1 || patch.autoLockMinutes > 120) {
        throw new Error("Auto-lock timeout must be between 1 and 120 minutes.");
      }
      next.autoLockMinutes = patch.autoLockMinutes;
    }
    if (patch.requireConfirmation !== undefined) {
      if (patch.requireConfirmation !== "once_per_session" && patch.requireConfirmation !== "every_fill") {
        throw new Error("Invalid fill confirmation policy.");
      }
      next.requireConfirmation = patch.requireConfirmation;
    }
    if (patch.allowUnattended !== undefined) next.allowUnattended = patch.allowUnattended === true;
    if (patch.allowedOrigins !== undefined) {
      if (!Array.isArray(patch.allowedOrigins) || patch.allowedOrigins.length > 100) throw new Error("Origin allowlist is too large.");
      const origins: string[] = [];
      for (const raw of patch.allowedOrigins) {
        const origin = normalizeHttpsOrigin(String(raw));
        if (!origins.includes(origin)) origins.push(origin);
      }
      next.allowedOrigins = origins;
    }
    const previousSettings = state.settings;
    state.settings = next;
    try {
      await this.recordAudit({ action: "settings_updated", outcome: "ok", detail: "policy updated" });
    } catch (error) {
      if (this.state === state) state.settings = previousSettings;
      throw error;
    }
    this.touch();
    return this.emitStatus();
  }

  /** Add or replace the master-passphrase wrap for the unlocked vault's DEK. */
  async setPassphrase(passphrase: string): Promise<VaultStatus> {
    const state = this.requireUnlocked();
    const pass = String(passphrase ?? "");
    if (pass.length < 8) throw new Error("Master passphrase must be at least 8 characters.");
    if (pass.length > 256) throw new Error("Master passphrase is too long.");
    const previousFile = state.file;
    const wrap = wrapDekPassphrase(state.dek, pass);
    state.file = { ...previousFile, wraps: { ...previousFile.wraps, passphrase: wrap } };
    try {
      await this.recordAudit({ action: "passphrase_set", outcome: "ok", detail: "master passphrase wrap saved" });
    } catch (error) {
      if (this.state === state) state.file = previousFile;
      throw error;
    }
    this.touch();
    return this.emitStatus();
  }

  listEntries(type?: VaultItemType): VaultItemMeta[] {
    const state = this.requireUnlocked();
    const items = [...state.items.values()].filter((item) => !type || item.type === type);
    items.sort((a, b) => Number(b.favorite === true) - Number(a.favorite === true) || a.name.localeCompare(b.name));
    return items.map((item) => this.toMeta(item));
  }

  getItem(id: string): VaultItemView | null {
    const state = this.requireUnlocked();
    const item = state.items.get(String(id || ""));
    return item ? this.toView(item) : null;
  }

  async createItem(rawInput: VaultItemInput): Promise<VaultItemMeta> {
    const state = this.requireUnlocked();
    const input = validateItemInput(rawInput);
    const now = this.iso();
    const item: DecryptedItem = {
      ...input,
      id: `vi_${crypto.randomUUID()}`,
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    state.items.set(item.id, item);
    try {
      await this.recordAudit({ action: "item_created", outcome: "ok", entryId: item.id, entryName: item.name });
    } catch (error) {
      state.items.delete(item.id);
      throw error;
    }
    this.touch();
    return this.toMeta(item);
  }

  async updateItem(id: string, rawInput: VaultItemInput): Promise<VaultItemMeta> {
    const state = this.requireUnlocked();
    const existing = state.items.get(String(id || ""));
    if (!existing) throw new Error("Vault entry not found.");
    const input = validateItemInput(rawInput);
    const updated: DecryptedItem = {
      ...existing,
      ...input,
      id: existing.id,
      createdAt: existing.createdAt,
      updatedAt: this.iso(),
      version: existing.version + 1,
    };
    const previous = existing;
    state.items.set(existing.id, updated);
    try {
      await this.recordAudit({ action: "item_updated", outcome: "ok", entryId: updated.id, entryName: updated.name });
    } catch (error) {
      if (this.state === state) state.items.set(existing.id, previous);
      throw error;
    }
    this.touch();
    return this.toMeta(updated);
  }

  async deleteItem(id: string): Promise<boolean> {
    const state = this.requireUnlocked();
    const existing = state.items.get(String(id || ""));
    if (!existing) return false;
    state.items.delete(existing.id);
    try {
      await this.recordAudit({ action: "item_deleted", outcome: "ok", entryId: existing.id, entryName: existing.name });
    } catch (error) {
      if (this.state === state) state.items.set(existing.id, existing);
      throw error;
    }
    this.touch();
    return true;
  }

  getAudit(limit = 100): VaultAuditEntry[] {
    const state = this.requireUnlocked();
    const cap = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
    return state.audit.slice(-cap).reverse();
  }

  async recordAuditEvent(entry: Omit<VaultAuditEntry, "id" | "timestamp">): Promise<void> {
    if (!this.state) return;
    await this.recordAudit(entry);
  }

  async markItemUsed(id: string): Promise<void> {
    const state = this.state;
    if (!state) return;
    const item = state.items.get(id);
    if (!item) return;
    const previous = item.lastUsedAt;
    item.lastUsedAt = this.iso();
    try {
      await this.persist();
    } catch (error) {
      if (this.state === state) item.lastUsedAt = previous;
      throw error;
    }
  }

  /** Mark an entry used and append its fill audit record in ONE encrypted write. */
  async recordFillUsed(entryId: string, entry: Omit<VaultAuditEntry, "id" | "timestamp">): Promise<void> {
    const state = this.requireUnlocked();
    const item = state.items.get(entryId);
    const previous = item?.lastUsedAt;
    if (item) item.lastUsedAt = this.iso();
    try {
      await this.recordAudit(entry);
    } catch (error) {
      if (item && this.state === state) item.lastUsedAt = previous;
      throw error;
    }
  }

  // ---- origin-bound deterministic entry lookup --------------------------------

  matchFillEntry(input: { origin: string; entryId?: string; intent?: string }): FillMatchResult {
    const state = this.requireUnlocked();
    const origin = normalizeHttpsOrigin(input.origin);
    const all = [...state.items.values()].filter((item) => item.origins.includes(origin));
    const candidates = all.map((item) => this.toMeta(item));
    if (state.settings.allowedOrigins.length && !state.settings.allowedOrigins.includes(origin)) {
      return { status: "not_found", origin, reason: "origin_not_allowed", candidates: [] };
    }
    if (input.entryId) {
      const item = state.items.get(input.entryId);
      if (!item) return { status: "not_found", origin, reason: "entry_not_found", candidates };
      if (!item.origins.includes(origin)) return { status: "not_found", origin, reason: "origin_mismatch", candidates: [] };
      return { status: "ok", origin, entry: item, candidates };
    }
    if (!all.length) return { status: "not_found", origin, reason: "no_entry_for_origin", candidates: [] };
    const intent = String(input.intent || "").trim().toLowerCase();
    if (intent) {
      const tokens = intent.split(/[^a-z0-9@._-]+/).filter((token) => token.length >= 2).slice(0, 12);
      const scored = all.map((item) => {
        const haystack = `${item.name} ${item.type} ${(item.tags || []).join(" ")} ${Object.keys(item.fields).join(" ")}`.toLowerCase();
        let score = 0;
        for (const token of tokens) if (haystack.includes(token)) score++;
        if (item.name.toLowerCase() === intent) score += 4;
        if (item.name.toLowerCase().includes(intent)) score += 2;
        return { item, score };
      }).sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
      const best = scored[0];
      if (best && best.score > 0 && (scored.length === 1 || best.score > scored[1].score)) {
        return { status: "ok", origin, entry: best.item, candidates };
      }
    }
    if (all.length === 1) return { status: "ok", origin, entry: all[0], candidates };
    return { status: "not_found", origin, reason: "ambiguous_entry", candidates };
  }

  // ---- redaction ---------------------------------------------------------------

  private static readonly REDACT_STOPWORDS = new Set([
    "true", "false", "null", "none", "user", "name", "home", "work", "test",
    "visa", "card", "city", "state", "email", "login", "admin", "http", "https",
    "text", "code", "page", "site", "form", "data", "item", "open", "save",
    "send", "next", "back", "done", "edit", "view", "help", "more", "info",
    "list", "auto", "main",
  ]);

  /** Metadata-free check for whether any unlocked vault entry is bound to this exact HTTPS origin. */
  hasEntryForOrigin(rawOrigin: string): boolean {
    if (!this.state || typeof rawOrigin !== "string" || !rawOrigin) return false;
    let origin: string;
    try {
      origin = normalizeHttpsOrigin(rawOrigin);
    } catch {
      return false;
    }
    for (const item of this.state.items.values()) {
      if (item.origins.includes(origin)) return true;
    }
    return false;
  }

  /** Redact every known vault credential value (secrets, emails, usernames, card & identity data) from agent-visible text. */
  redactSecrets(text: string): string {
    if (!this.state || typeof text !== "string" || !text) return text;
    const exactValues = new Set<string>();
    const ciValues = new Set<string>();

    const addExact = (candidate: string, minLen = 4, checkStopword = false) => {
      const trimmed = candidate.trim();
      if (trimmed.length < minLen) return;
      if (checkStopword && VaultService.REDACT_STOPWORDS.has(trimmed.toLowerCase())) return;
      exactValues.add(trimmed);
    };

    const addEncoded = (candidate: string) => {
      try {
        const enc = encodeURIComponent(candidate);
        if (enc !== candidate && enc.length >= 6) exactValues.add(enc);
      } catch {
        /* ignore malformed surrogate pairs */
      }
    };

    const addCi = (candidate: string, minLen = 5) => {
      const trimmed = candidate.trim();
      if (trimmed.length < minLen) return;
      ciValues.add(trimmed);
      try {
        const enc = encodeURIComponent(trimmed);
        if (enc !== trimmed && enc.length >= 6) ciValues.add(enc);
      } catch {
        /* ignore */
      }
    };

    for (const item of this.state.items.values()) {
      let expMonth = "";
      let expYear = "";
      for (const [key, value] of Object.entries(item.fields)) {
        if (typeof value !== "string") continue;
        const trimmed = value.trim();
        if (!trimmed) continue;

        const normKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");
        if (item.type === "card") {
          if (/^(exp(iry|iration)?month|month|mm)$/.test(normKey)) expMonth = trimmed;
          if (/^(exp(iry|iration)?year|year|yyyy)$/.test(normKey)) expYear = trimmed;
        }

        const isSecret = isSecretFieldName(key);
        const isEmail = /email/i.test(key) || (trimmed.includes("@") && trimmed.length >= 5);
        const isPhone = /phone|mobile|tel/i.test(key) || (/^[+()0-9 .-]{7,}$/.test(trimmed) && trimmed.replace(/\D/g, "").length >= 7);

        if (isSecret) {
          addExact(trimmed, 4, false);
          addEncoded(trimmed);
          if (/^[0-9 -]{12,}$/.test(trimmed)) {
            const digits = trimmed.replace(/\D/g, "");
            if (digits.length >= 12) exactValues.add(digits);
          }
        } else if (isEmail) {
          addCi(trimmed, 5);
        } else {
          addExact(trimmed, 4, true);
          addEncoded(trimmed);
          if (isPhone) {
            const digits = trimmed.replace(/\D/g, "");
            if (digits.length >= 7) exactValues.add(digits);
          }
        }
      }

      if (item.type === "card" && /^\d{1,2}$/.test(expMonth) && /^\d{2,4}$/.test(expYear)) {
        const mNum = String(parseInt(expMonth, 10));
        const mm = mNum.padStart(2, "0");
        const yy = expYear.slice(-2);
        const yyyy = expYear.length === 2 ? `20${expYear}` : expYear;
        for (const form of [`${mm}/${yy}`, `${mm}/${yyyy}`, `${mNum}/${yy}`, `${mm}-${yy}`, `${mm}-${yyyy}`]) {
          if (form.length >= 4) exactValues.add(form);
        }
      }
    }

    if (!exactValues.size && !ciValues.size) return text;
    let out = text;
    for (const secret of [...exactValues].sort((a, b) => b.length - a.length)) {
      if (!secret) continue;
      out = out.split(secret).join("[REDACTED]");
    }
    for (const secret of [...ciValues].sort((a, b) => b.length - a.length)) {
      if (!secret) continue;
      const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(escaped, "gi"), "[REDACTED]");
    }
    return out;
  }

  // ---- backup (encrypted file only) -------------------------------------------

  async exportBackup(destinationPath: string): Promise<{ exported: boolean; filePath: string; bytes: number }> {
    const dest = String(destinationPath || "").trim();
    if (!dest) throw new Error("Backup destination is required.");
    const raw = await this.store.readRaw();
    if (!raw) throw new Error("Vault file does not exist yet.");
    parseVaultJson(raw);
    await writeFileAtomic(dest, raw);
    if (this.state) await this.recordAudit({ action: "backup_exported", outcome: "ok", detail: `encrypted backup (${raw.length} bytes)` });
    return { exported: true, filePath: dest, bytes: raw.length };
  }

  async importBackup(sourcePath: string): Promise<VaultStatus> {
    const src = String(sourcePath || "").trim();
    if (!src) throw new Error("Backup path is required.");
    const fs = await import("node:fs/promises");
    let raw: Buffer;
    try {
      raw = await fs.readFile(src);
    } catch {
      throw new Error("Backup file could not be read.");
    }
    parseVaultJson(raw);
    this.clearAutoLock();
    cancelPendingVaultConfirmations();
    clearVaultSessionGrants();
    try {
      await this.persistQueue;
    } catch {
      /* best effort */
    }
    if (this.state) {
      try {
        this.state.dek.fill(0);
      } catch {
        /* ignore */
      }
      this.state = null;
    }
    this.resolvePendingUnlocks(false);
    await this.store.writeRaw(raw);
    this.pendingBackupImportedAudit = true;
    return this.emitStatus();
  }

  // ---- interactive unlock wait --------------------------------------------------

  listPendingUnlockRequests(): VaultUnlockRequest[] {
    return [...this.pendingUnlocks.values()].map((entry) => entry.request);
  }

  cancelUnlockRequest(id: string): boolean {
    const entry = this.pendingUnlocks.get(String(id || ""));
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pendingUnlocks.delete(entry.request.id);
    entry.resolve(false);
    this.emit({ type: "unlock-resolved", id: entry.request.id, sessionId: entry.request.sessionId, unlocked: false });
    return true;
  }

  cancelUnlockRequests(sessionId?: string): number {
    let count = 0;
    for (const [id, entry] of [...this.pendingUnlocks]) {
      if (sessionId && entry.request.sessionId !== sessionId) continue;
      clearTimeout(entry.timer);
      this.pendingUnlocks.delete(id);
      entry.resolve(false);
      this.emit({ type: "unlock-resolved", id: entry.request.id, sessionId: entry.request.sessionId, unlocked: false });
      count++;
    }
    return count;
  }

  async ensureUnlocked(opts?: { sessionId?: string; interactive?: boolean; reason?: string; timeoutMs?: number }): Promise<{ ok: boolean; status: VaultStatus; reason?: string }> {
    let status = await this.getStatus();
    if (status.locked === false) return { ok: true, status };
    if (!status.initialized) return { ok: false, status, reason: "not_initialized" };
    if (!opts?.interactive || !this.notifier) return { ok: false, status, reason: "locked" };
    const id = `vu_${crypto.randomUUID()}`;
    const request: VaultUnlockRequest = {
      id,
      sessionId: opts.sessionId,
      reason: (opts.reason || "The agent needs the vault to fill a saved credential. Unlock it to continue.").slice(0, 200),
      createdAt: this.iso(),
    };
    const unlocked = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingUnlocks.delete(id);
        this.emit({ type: "unlock-resolved", id, sessionId: request.sessionId, unlocked: false });
        resolve(false);
      }, opts.timeoutMs ?? UNLOCK_TIMEOUT_MS);
      timer.unref?.();
      this.pendingUnlocks.set(id, { request, resolve, timer });
      this.emit({ type: "unlock-request", request });
    });
    status = await this.getStatus();
    return unlocked && !status.locked ? { ok: true, status } : { ok: false, status, reason: "cancelled" };
  }
}

export const vaultService = new VaultService();

// Re-export for tests that want to validate crypto parameters without importing
// vault-crypto directly.
export { DEFAULT_SCRYPT, defaultVaultFilePath };
