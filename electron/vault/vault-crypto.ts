// Authenticated encryption primitives for the Nexus Vault.
//
// - AES-256-GCM for every secret field and for the vault document.
// - Every field uses AAD bound to vault format + item id + field name + item
//   version, so moving ciphertext between fields/items is rejected by GCM.
// - The data-encryption key (DEK) is random per vault and wrapped either by
//   Electron safeStorage (OS credential store) and/or an scrypt-derived key from
//   an optional master passphrase. There is no plaintext fallback.
import crypto from "node:crypto";
import type { EncryptedBlob, EncryptedField, PassphraseWrap, VaultDocument } from "./vault-types.js";

const DOC_AAD = Buffer.from("nexus-vault:v1:document", "utf8");
const WRAP_AAD = Buffer.from("nexus-vault:v1:passphrase-wrap", "utf8");

export const DEFAULT_SCRYPT = { n: 16384, r: 8, p: 1 } as const;

function fieldAad(itemId: string, field: string, version: number): Buffer {
  return Buffer.from(`nexus-vault:v1:item:${itemId}:field:${field}:v${version}`, "utf8");
}

export function randomDek(): Buffer {
  return crypto.randomBytes(32);
}

export function encryptGcm(key: Buffer, plaintext: Buffer | string, aad: Buffer): EncryptedBlob {
  if (key.length !== 32) throw new Error("Vault key must be 32 bytes.");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, "utf8")), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString("base64"), tag: tag.toString("base64"), data: data.toString("base64") };
}

export function decryptGcm(key: Buffer, blob: EncryptedBlob, aad: Buffer): Buffer {
  if (key.length !== 32) throw new Error("Vault key must be 32 bytes.");
  const iv = Buffer.from(String(blob?.iv || ""), "base64");
  const tag = Buffer.from(String(blob?.tag || ""), "base64");
  const data = Buffer.from(String(blob?.data || ""), "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("Invalid vault ciphertext.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function encryptField(dek: Buffer, itemId: string, field: string, version: number, value: string): EncryptedField {
  return encryptGcm(dek, value, fieldAad(itemId, field, version));
}

export function decryptField(dek: Buffer, itemId: string, field: string, version: number, blob: EncryptedField): string {
  return decryptGcm(dek, blob, fieldAad(itemId, field, version)).toString("utf8");
}

export function encryptDocument(dek: Buffer, doc: VaultDocument): EncryptedBlob {
  return encryptGcm(dek, JSON.stringify(doc), DOC_AAD);
}

export function decryptDocument(dek: Buffer, blob: EncryptedBlob): VaultDocument {
  const raw = decryptGcm(dek, blob, DOC_AAD).toString("utf8");
  const parsed = JSON.parse(raw) as VaultDocument;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.items) || !Array.isArray(parsed.audit)) {
    throw new Error("Vault document is malformed.");
  }
  return parsed;
}

function validateScryptParams(n: number, r: number, p: number): void {
  if (!Number.isInteger(n) || n < 16384 || n > 1 << 20 || (n & (n - 1)) !== 0) {
    throw new Error("Invalid vault passphrase parameters.");
  }
  if (!Number.isInteger(r) || r < 8 || r > 32) throw new Error("Invalid vault passphrase parameters.");
  if (!Number.isInteger(p) || p < 1 || p > 4) throw new Error("Invalid vault passphrase parameters.");
  const memory = 128 * n * r;
  if (memory > 128 * 1024 * 1024) throw new Error("Vault passphrase parameters exceed the memory limit.");
}

export function derivePassphraseKey(passphrase: string, salt: Buffer, params: { n: number; r: number; p: number }): Buffer {
  validateScryptParams(params.n, params.r, params.p);
  if (typeof passphrase !== "string" || passphrase.length < 1) throw new Error("Passphrase is required.");
  return crypto.scryptSync(passphrase.normalize("NFKC"), salt, 32, {
    N: params.n,
    r: params.r,
    p: params.p,
    maxmem: 160 * 1024 * 1024,
  });
}

export function wrapDekPassphrase(dek: Buffer, passphrase: string): PassphraseWrap {
  if (typeof passphrase !== "string" || passphrase.length < 8) throw new Error("Master passphrase must be at least 8 characters.");
  const salt = crypto.randomBytes(16);
  const params = { ...DEFAULT_SCRYPT };
  const key = derivePassphraseKey(passphrase, salt, params);
  const blob = encryptGcm(key, dek, WRAP_AAD);
  return {
    salt: salt.toString("base64"),
    ...params,
    iv: blob.iv,
    tag: blob.tag,
    data: blob.data,
  };
}

export function unwrapDekPassphrase(wrap: PassphraseWrap, passphrase: string): Buffer {
  if (!wrap || typeof wrap !== "object") throw new Error("Invalid passphrase wrap.");
  const salt = Buffer.from(String(wrap.salt || ""), "base64");
  if (salt.length < 16) throw new Error("Invalid passphrase wrap.");
  const key = derivePassphraseKey(passphrase, salt, { n: wrap.n, r: wrap.r, p: wrap.p });
  const dek = decryptGcm(key, { iv: wrap.iv, tag: wrap.tag, data: wrap.data }, WRAP_AAD);
  if (dek.length !== 32) throw new Error("Invalid wrapped vault key.");
  return dek;
}

/** Wrap the DEK with an arbitrary 32-byte key (used for tests / future key sources). */
export function wrapDekWithKey(dek: Buffer, key: Buffer): EncryptedBlob {
  return encryptGcm(key, dek, WRAP_AAD);
}

export function unwrapDekWithKey(blob: EncryptedBlob, key: Buffer): Buffer {
  const dek = decryptGcm(key, blob, WRAP_AAD);
  if (dek.length !== 32) throw new Error("Invalid wrapped vault key.");
  return dek;
}
