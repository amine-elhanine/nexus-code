// Interactive confirmation for vault autofill.
//
// The renderer receives entry metadata only (name, type, origin, field names),
// never secret values. A renderer decision can only allow the exact
// entry+origin shown; "allow for session" is clamped to "allow once" when the
// vault policy requires confirmation on every fill.
import crypto from "node:crypto";
import type { VaultFillConfirmationRequest, VaultFillDecision, VaultFillOutcome, VaultItemType } from "./vault-types.js";

const CONFIRM_TIMEOUT_MS = 120_000;

type PendingConfirmation = {
  request: VaultFillConfirmationRequest;
  resolve: (decision: VaultFillOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
};

let notifier: ((request: VaultFillConfirmationRequest) => void) | null = null;
let resolvedNotifier: ((id: string) => void) | null = null;
const pending = new Map<string, PendingConfirmation>();
const sessionGrants = new Map<string, Set<string>>();

function grantKey(entryId: string, origin: string): string {
  return `${entryId}|${origin}`;
}

function notifyResolved(id: string): void {
  try {
    resolvedNotifier?.(id);
  } catch {
    /* best effort */
  }
}

export function setVaultConfirmNotifier(listener: ((request: VaultFillConfirmationRequest) => void) | null): void {
  notifier = listener;
}

export function setVaultConfirmResolvedNotifier(listener: ((id: string) => void) | null): void {
  resolvedNotifier = listener;
}

export function listPendingVaultConfirmations(): VaultFillConfirmationRequest[] {
  return [...pending.values()].map((entry) => entry.request);
}

export function resolveVaultFillConfirmation(id: string, decision: VaultFillDecision): boolean {
  const entry = pending.get(String(id || ""));
  if (!entry) return false;
  clearTimeout(entry.timer);
  pending.delete(entry.request.id);
  let outcome: VaultFillOutcome = decision;
  if (decision === "allow_session" && !entry.request.allowSession) outcome = "allow_once";
  if (outcome === "allow_session" && entry.request.sessionId) {
    const key = grantKey(entry.request.entryId, entry.request.origin);
    const set = sessionGrants.get(entry.request.sessionId) || new Set<string>();
    set.add(key);
    sessionGrants.set(entry.request.sessionId, set);
  }
  entry.resolve(outcome);
  notifyResolved(entry.request.id);
  return true;
}

export function cancelPendingVaultConfirmations(sessionId?: string): void {
  for (const [id, entry] of [...pending]) {
    if (sessionId && entry.request.sessionId !== sessionId) continue;
    clearTimeout(entry.timer);
    pending.delete(id);
    entry.resolve("deny");
    notifyResolved(id);
  }
}

/** Drop remembered "allow for this session" grants (all sessions when omitted). */
export function clearVaultSessionGrants(sessionId?: string): void {
  if (sessionId) sessionGrants.delete(sessionId);
  else sessionGrants.clear();
}

export function resetVaultConfirmationsForTesting(): void {
  cancelPendingVaultConfirmations();
  sessionGrants.clear();
  notifier = null;
  resolvedNotifier = null;
}

export async function requestVaultFillConfirmation(input: {
  sessionId?: string;
  entryId: string;
  entryName: string;
  entryType: VaultItemType;
  origin: string;
  fields: string[];
  requireMode: "once_per_session" | "every_fill";
  unattended?: boolean;
  allowUnattended?: boolean;
}): Promise<VaultFillOutcome> {
  if (input.unattended) {
    return input.allowUnattended ? "allow_session" : "needs_human";
  }
  const key = grantKey(input.entryId, input.origin);
  if (input.requireMode === "once_per_session" && input.sessionId && sessionGrants.get(input.sessionId)?.has(key)) {
    return "allow_session";
  }
  if (!notifier) return "deny";
  const request: VaultFillConfirmationRequest = {
    id: `vf_${crypto.randomUUID()}`,
    sessionId: input.sessionId,
    entryId: input.entryId,
    entryName: input.entryName,
    entryType: input.entryType,
    origin: input.origin,
    fields: [...input.fields],
    allowSession: input.requireMode === "once_per_session",
    createdAt: new Date().toISOString(),
  };
  return new Promise<VaultFillOutcome>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(request.id);
      notifyResolved(request.id);
      resolve("deny");
    }, CONFIRM_TIMEOUT_MS);
    timer.unref?.();
    pending.set(request.id, { request, resolve, timer });
    try {
      notifier?.(request);
    } catch {
      clearTimeout(timer);
      pending.delete(request.id);
      notifyResolved(request.id);
      resolve("deny");
    }
  });
}
