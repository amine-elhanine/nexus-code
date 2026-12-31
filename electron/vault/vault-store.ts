// Encrypted vault file store.
//
// Only ciphertext (wrapped DEK + encrypted document) ever touches disk:
//   <userData>/vault/vault.enc
//
// Writes use atomic rename so a crash mid-save cannot truncate the vault.
// Backups are byte copies of this encrypted file (never decrypted exports).
import { promises as fs } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { writeFileAtomic } from "../atomic-write.js";
import type { VaultFile } from "./vault-types.js";

const electronRequire = createRequire(import.meta.url);

export type SafeStorageLike = {
  isEncryptionAvailable?: () => boolean;
  encryptString: (value: string) => Buffer;
  decryptString: (buffer: Buffer) => string;
};

type ElectronShim = {
  app?: { getPath?: (name: string) => string };
  safeStorage?: SafeStorageLike;
};

function electronMod(): ElectronShim {
  try {
    const mod = electronRequire("electron") as unknown;
    if (mod && typeof mod === "object") return mod as ElectronShim;
    return {};
  } catch {
    return {};
  }
}

export function defaultVaultFilePath(): string {
  const app = electronMod().app;
  const userData = app?.getPath ? app.getPath("userData") : path.join(process.env.APPDATA || process.cwd(), "nexus");
  return path.join(userData, "vault", "vault.enc");
}

export function validateVaultFile(raw: unknown): VaultFile {
  if (!raw || typeof raw !== "object") throw new Error("Vault file is not an object.");
  const file = raw as Partial<VaultFile>;
  if (file.format !== "nexus-vault" || file.version !== 1) throw new Error("Unsupported vault file format.");
  if (!file.wraps || typeof file.wraps !== "object") throw new Error("Vault file is missing key wraps.");
  if (!file.document || typeof file.document !== "object" || typeof file.document.iv !== "string" || typeof file.document.tag !== "string" || typeof file.document.data !== "string") {
    throw new Error("Vault file is missing its encrypted document.");
  }
  if (file.wraps.safeStorage !== undefined && typeof file.wraps.safeStorage !== "string") {
    throw new Error("Invalid vault key wrap.");
  }
  if (file.wraps.passphrase !== undefined) {
    const p = file.wraps.passphrase;
    if (typeof p?.salt !== "string" || typeof p?.iv !== "string" || typeof p?.tag !== "string" || typeof p?.data !== "string") {
      throw new Error("Invalid vault passphrase wrap.");
    }
  }
  if (!file.wraps.safeStorage && !file.wraps.passphrase) throw new Error("Vault has no key wrap.");
  return file as VaultFile;
}

export class VaultFileStore {
  private readonly filePathOverride?: string;
  private readonly safeStorageOverride?: SafeStorageLike | null;

  constructor(opts?: { filePath?: string; safeStorage?: SafeStorageLike | null }) {
    this.filePathOverride = opts?.filePath;
    this.safeStorageOverride = opts?.safeStorage;
  }

  filePath(): string {
    return this.filePathOverride || defaultVaultFilePath();
  }

  safeStorage(): SafeStorageLike | undefined {
    if (this.safeStorageOverride !== undefined) return this.safeStorageOverride || undefined;
    return electronMod().safeStorage;
  }

  safeStorageAvailable(): boolean {
    const ss = this.safeStorage();
    try {
      return Boolean(ss?.isEncryptionAvailable?.());
    } catch {
      return false;
    }
  }

  async exists(): Promise<boolean> {
    try {
      await fs.access(this.filePath());
      return true;
    } catch {
      return false;
    }
  }

  async read(): Promise<VaultFile | null> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath(), "utf8");
    } catch (error: any) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Vault file is corrupted (invalid JSON).");
    }
    return validateVaultFile(parsed);
  }

  async write(file: VaultFile): Promise<void> {
    const validated = validateVaultFile(file);
    await writeFileAtomic(this.filePath(), JSON.stringify(validated));
  }

  async readRaw(): Promise<Buffer | null> {
    try {
      return await fs.readFile(this.filePath());
    } catch (error: any) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
  }

  async writeRaw(bytes: Buffer | Uint8Array): Promise<void> {
    await writeFileAtomic(this.filePath(), bytes);
  }

  wrapWithSafeStorage(dek: Buffer): string | null {
    const ss = this.safeStorage();
    if (!ss || !this.safeStorageAvailable()) return null;
    try {
      return ss.encryptString(dek.toString("base64")).toString("base64");
    } catch {
      return null;
    }
  }

  unwrapWithSafeStorage(wrapped: string): Buffer {
    const ss = this.safeStorage();
    if (!ss || !this.safeStorageAvailable()) throw new Error("OS credential store is unavailable.");
    const decrypted = ss.decryptString(Buffer.from(wrapped, "base64"));
    const dek = Buffer.from(decrypted, "base64");
    if (dek.length !== 32) throw new Error("Invalid wrapped vault key.");
    return dek;
  }

  /** Read/validate an external encrypted backup file without decrypting it. */
  async validateBackupFile(sourcePath: string): Promise<VaultFile> {
    const raw = await fs.readFile(sourcePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Backup is not a valid encrypted vault file.");
    }
    return validateVaultFile(parsed);
  }
}
