// Human takeover flow for 2FA / CAPTCHA / Cloudflare / email-phone checks.
//
// Interactive runs surface the actual agent webview to the user and block the
// tool call until the human clicks Done or Cancel. Unattended runs never wait:
// they return { status: "needs_human" } immediately.
import crypto from "node:crypto";
import type { ChallengeKind } from "./challenge-detectors.js";

export type HandoffRequest = {
  id: string;
  sessionId?: string;
  scope: "home" | "code";
  kind: ChallengeKind | "manual";
  label: string;
  detail?: string;
  origin?: string;
  url?: string;
  createdAt: string;
};

export type HandoffResult = {
  status: "completed" | "cancelled" | "needs_human" | "timeout";
  message: string;
};

export type HandoffEvent =
  | { type: "request"; request: HandoffRequest }
  | { type: "resolved"; id: string; decision: "done" | "cancel" };

type Pending = {
  request: HandoffRequest;
  resolve: (result: HandoffResult) => void;
  timer: ReturnType<typeof setTimeout>;
};

const HANDOFF_TIMEOUT_MS = 10 * 60_000;

let notifier: ((event: HandoffEvent) => void) | null = null;
const pending = new Map<string, Pending>();

function emit(event: HandoffEvent): void {
  try {
    notifier?.(event);
  } catch {
    /* notifier is best-effort */
  }
}

export function setHandoffNotifier(listener: ((event: HandoffEvent) => void) | null): void {
  notifier = listener;
}

export function listPendingHandoffs(): HandoffRequest[] {
  return [...pending.values()].map((entry) => entry.request);
}

export function getPendingHandoff(id: string): HandoffRequest | null {
  return pending.get(String(id || ""))?.request || null;
}

export function requestHandoff(input: {
  sessionId?: string;
  scope: "home" | "code";
  kind: ChallengeKind | "manual";
  label: string;
  detail?: string;
  origin?: string;
  url?: string;
  unattended?: boolean;
  timeoutMs?: number;
}): Promise<HandoffResult> {
  if (input.unattended) {
    return Promise.resolve({
      status: "needs_human",
      message: `${input.label}: a human must complete this verification, but the run is unattended. Stop and report that human verification is required.`,
    });
  }
  if (!notifier) {
    return Promise.resolve({
      status: "needs_human",
      message: `${input.label}: no interactive user interface is available to take over. Report that human verification is required.`,
    });
  }
  const request: HandoffRequest = {
    id: `ho_${crypto.randomUUID()}`,
    sessionId: input.sessionId,
    scope: input.scope === "home" ? "home" : "code",
    kind: input.kind,
    label: input.label.slice(0, 160),
    detail: input.detail ? input.detail.slice(0, 300) : undefined,
    origin: input.origin,
    url: input.url ? input.url.slice(0, 1000) : undefined,
    createdAt: new Date().toISOString(),
  };
  return new Promise<HandoffResult>((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(request.id);
      emit({ type: "resolved", id: request.id, decision: "cancel" });
      resolve({ status: "timeout", message: `${request.label}: the human takeover timed out.` });
    }, input.timeoutMs ?? HANDOFF_TIMEOUT_MS);
    timer.unref?.();
    pending.set(request.id, { request, resolve, timer });
    emit({ type: "request", request });
  });
}

export function resolveHandoff(id: string, decision: "done" | "cancel"): boolean {
  const entry = pending.get(String(id || ""));
  if (!entry) return false;
  clearTimeout(entry.timer);
  pending.delete(entry.request.id);
  emit({ type: "resolved", id: entry.request.id, decision });
  entry.resolve(
    decision === "done"
      ? { status: "completed", message: "Human takeover completed. Continue the task from the current browser state." }
      : { status: "cancelled", message: "Human takeover was cancelled. Do not retry the blocked verification; report what you were doing." }
  );
  return true;
}

export function cancelPendingHandoffs(sessionId?: string): void {
  for (const [id, entry] of [...pending]) {
    if (sessionId && entry.request.sessionId !== sessionId) continue;
    clearTimeout(entry.timer);
    pending.delete(id);
    emit({ type: "resolved", id: entry.request.id, decision: "cancel" });
    entry.resolve({ status: "cancelled", message: "Run cancelled while waiting for human takeover." });
  }
}

export function resetHandoffForTesting(): void {
  cancelPendingHandoffs();
  notifier = null;
}
