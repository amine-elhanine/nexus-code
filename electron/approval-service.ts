import crypto from "node:crypto";
import { getSmartApprovalClassifier } from "./smart-approval.js";

export type CommandApprovalRequest = {
  id: string;
  runId?: string;
  command: string;
  cwd: string;
  reason: string;
  approvalKey?: string;
  createdAt: string;
};

export type ApprovalDecision = "once" | "session" | "deny";
type Pending = CommandApprovalRequest & { resolve: (decision: ApprovalDecision) => void; timer: NodeJS.Timeout };
let notify: ((request: CommandApprovalRequest) => void) | null = null;
// Additional approval listeners (e.g. the omnichannel gateway turning approval
// requests into inline chat buttons). The primary `notify` stays the desktop
// renderer bridge; every listener sees every request and decides whether it
// owns the run (the gateway checks its active run→chat map).
const listeners = new Set<(request: CommandApprovalRequest) => void>();
const pending = new Map<string, Pending>();
const sessionApprovals = new Map<string, Set<string>>();
// Runs that are executing unattended (scheduled jobs, headless daemon). Even
// when a UI is attached, these never wait on an approval prompt nobody is
// watching: they follow the same policy as the headless CLI (deny unless
// NEXUS_APPROVAL=allow).
const unattendedRuns = new Set<string>();
const APPROVAL_TIMEOUT_MS = 120_000;

export function setRunUnattended(runId: string, unattended: boolean): void {
  if (!runId) return;
  if (unattended) unattendedRuns.add(runId);
  else unattendedRuns.delete(runId);
}

export function isRunUnattended(runId?: string): boolean {
  return Boolean(runId && unattendedRuns.has(runId));
}

export function setApprovalNotifier(listener: ((request: CommandApprovalRequest) => void) | null) {
  notify = listener;
}

/** Register an additional approval listener; returns an unsubscribe function. */
export function addApprovalNotifier(listener: (request: CommandApprovalRequest) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notifyApproval(request: CommandApprovalRequest): void {
  try {
    notify?.(request);
  } catch { /* a broken notifier must not block others */ }
  for (const listener of [...listeners]) {
    try {
      listener(request);
    } catch { /* listeners are best-effort */ }
  }
}

export async function requestCommandApproval(input: Omit<CommandApprovalRequest, "id" | "createdAt"> & { smartMode?: boolean }): Promise<ApprovalDecision> {
  if (input.runId && input.approvalKey && sessionApprovals.get(input.runId)?.has(input.approvalKey)) return "session";
  if (input.runId && unattendedRuns.has(input.runId)) {
    return process.env.NEXUS_APPROVAL === "allow" ? "session" : "deny";
  }
  if (input.smartMode) {
    const classifier = getSmartApprovalClassifier();
    if (classifier) {
      const verdict = await classifier({ command: input.command, cwd: input.cwd, reason: input.reason }).catch(() => null);
      if (verdict?.decision === "allow") return "once";
      if (verdict?.decision === "deny") return "deny";
    }
  }
  if (!notify && listeners.size === 0) {
    // Headless/CI: no UI or channel is attached. Deny by default (safe);
    // NEXUS_APPROVAL=allow explicitly opts unattended runs into auto-approving
    // risky commands.
    if (process.env.NEXUS_APPROVAL === "allow") return "session";
    return "deny";
  }
  const request: CommandApprovalRequest = { ...input, id: `approval_${crypto.randomUUID()}`, createdAt: new Date().toISOString() };
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(request.id);
      resolve("deny");
    }, APPROVAL_TIMEOUT_MS);
    pending.set(request.id, { ...request, resolve, timer });
    notifyApproval(request);
  });
}

export function resolveCommandApproval(id: string, decision: ApprovalDecision | boolean): boolean {
  const request = pending.get(id);
  if (!request) return false;
  clearTimeout(request.timer);
  pending.delete(id);
  const resolved: ApprovalDecision = typeof decision === "boolean" ? (decision ? "once" : "deny") : decision;
  if (resolved === "session" && request.runId && request.approvalKey) {
    const set = sessionApprovals.get(request.runId) || new Set<string>();
    set.add(request.approvalKey);
    sessionApprovals.set(request.runId, set);
  }
  request.resolve(resolved);
  return true;
}

export function cancelCommandApprovals(runId?: string) {
  for (const [id, request] of pending) {
    if (runId && request.runId !== runId) continue;
    clearTimeout(request.timer);
    pending.delete(id);
    request.resolve("deny");
  }
  if (runId) sessionApprovals.delete(runId);
  else sessionApprovals.clear();
}

export function pendingApprovalCount() { return pending.size; }

/** Snapshot of approval prompts still waiting for an answer (public fields only). */
export function listPendingApprovals(): CommandApprovalRequest[] {
  return [...pending.values()].map(({ resolve: _resolve, timer: _timer, ...request }) => request);
}
