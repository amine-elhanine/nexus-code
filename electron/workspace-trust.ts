// Unified SHA-256 workspace trust gate for repo-local executable configs
// (.nexus/hooks.json, .nexus/plugins/*/hooks.json, .nexus/verification.json,
// package.json nexus.verification & nexus.permissions).
//
// Any config file living inside an untrusted/cloned repository (or writable by
// the agent inside the workspace) must match a user-approved SHA-256 content
// hash before Nexus executes commands or trusts allow-lists from it.

import crypto from "node:crypto";
import path from "node:path";
import {
  getTrustedWorkspaceHash,
  getTrustedWorkspaceHashSync,
  setTrustedWorkspaceHash,
} from "./store.js";

export type WorkspaceTrustKind =
  | "hooks"
  | "plugin-hooks"
  | "verification"
  | "package-permissions";

export function sha256Text(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function trustKey(projectRoot: string, kind: WorkspaceTrustKind, qualifier?: string): string {
  const normRoot = path.resolve(projectRoot);
  return qualifier ? `${normRoot}::${kind}::${qualifier}` : `${normRoot}::${kind}`;
}

export async function isTrustedWorkspaceConfig(
  projectRoot: string,
  kind: WorkspaceTrustKind,
  content: string,
  qualifier?: string,
): Promise<boolean> {
  const hash = sha256Text(content);
  const stored = await getTrustedWorkspaceHash(trustKey(projectRoot, kind, qualifier)).catch(() => undefined);
  return stored === hash;
}

export function isTrustedWorkspaceConfigSync(
  projectRoot: string,
  kind: WorkspaceTrustKind,
  content: string,
  qualifier?: string,
): boolean {
  const hash = sha256Text(content);
  const stored = getTrustedWorkspaceHashSync(trustKey(projectRoot, kind, qualifier));
  return stored === hash;
}

export async function approveWorkspaceConfig(
  projectRoot: string,
  kind: WorkspaceTrustKind,
  content: string,
  qualifier?: string,
): Promise<string> {
  const hash = sha256Text(content);
  await setTrustedWorkspaceHash(trustKey(projectRoot, kind, qualifier), hash);
  return hash;
}
