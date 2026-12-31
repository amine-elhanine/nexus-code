// Pure-Node blocking user-question service (ask_user) — mirrors
// approval-service.ts so desktop UI, omnichannel gateway (Telegram/Discord/
// Slack buttons), and headless CLI can all answer clarifying questions from
// the agent without coupling to Electron IPC.

import crypto from "node:crypto";
import { isRunUnattended } from "./approval-service.js";

export type UserQuestion = {
  header: string;
  question: string;
  options: string[];
};

export type UserQuestionRequest = {
  id: string;
  sessionId: string;
  questions: UserQuestion[];
  createdAt: string;
};

type PendingQuestion = UserQuestionRequest & {
  resolve: (answer: string | null) => void;
  timer: NodeJS.Timeout;
};

const DEFAULT_QUESTION_TIMEOUT_MS = 120_000;

let primaryNotifier: ((request: UserQuestionRequest) => void) | null = null;
const listeners = new Set<(request: UserQuestionRequest) => void>();
const pendingUserQuestions = new Map<string, PendingQuestion>();

function settleQuestion(id: string, value: string | null): boolean {
  const entry = pendingUserQuestions.get(id);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pendingUserQuestions.delete(id);
  entry.resolve(value);
  return true;
}

function notifyQuestion(request: UserQuestionRequest): void {
  try {
    primaryNotifier?.(request);
  } catch { /* a broken notifier must not block others */ }
  for (const listener of [...listeners]) {
    try {
      listener(request);
    } catch { /* listeners are best-effort */ }
  }
}

export function setQuestionNotifier(listener: ((request: UserQuestionRequest) => void) | null): void {
  primaryNotifier = listener;
}

export function addQuestionNotifier(listener: (request: UserQuestionRequest) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Ask the user one or more clarifying questions and wait for an answer.
 * Unattended runs and runs with no active notifier return `null` immediately
 * (allowing the agent to make a best guess instead of hanging).
 */
export function requestUserQuestion(
  sessionId: string,
  questions: UserQuestion[],
  timeoutMs: number = DEFAULT_QUESTION_TIMEOUT_MS,
): Promise<string | null> {
  if (isRunUnattended(sessionId)) return Promise.resolve(null);
  if (!primaryNotifier && listeners.size === 0) return Promise.resolve(null);
  const id = `q_${crypto.randomUUID().slice(0, 12)}`;
  const payload: UserQuestionRequest = {
    id,
    sessionId,
    questions: Array.isArray(questions) ? questions : [],
    createdAt: new Date().toISOString(),
  };
  return new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => { settleQuestion(id, null); }, Math.max(1_000, timeoutMs));
    timer.unref?.();
    pendingUserQuestions.set(id, { ...payload, resolve, timer });
    notifyQuestion(payload);
  });
}

export function resolveUserQuestion(
  id: string,
  value: Record<string, string> | string | null | undefined,
  options?: { cancelled?: boolean },
): boolean {
  if (!pendingUserQuestions.has(id)) return false;
  if (options?.cancelled || value === null || value === undefined) {
    return settleQuestion(id, null);
  }
  if (typeof value === "string") {
    const trimmed = value.trim().slice(0, 2000);
    return settleQuestion(id, trimmed || null);
  }
  const text = Object.entries(value)
    .map(([header, answer]) => `${header}: ${answer}`)
    .join("\n")
    .slice(0, 2000);
  return settleQuestion(id, text || null);
}

/** Pending ask_user prompts still waiting for an answer (replayed on reload). */
export function listPendingUserQuestions(): UserQuestionRequest[] {
  return [...pendingUserQuestions.values()].map(({ resolve: _resolve, timer: _timer, ...payload }) => payload);
}

/** Resolve pending questions with null (best guess). Optional session filter. */
export function cancelPendingUserQuestions(sessionId?: string): void {
  for (const [id, entry] of pendingUserQuestions) {
    if (sessionId && entry.sessionId !== sessionId) continue;
    settleQuestion(id, null);
  }
}

export function pendingQuestionCount(): number {
  return pendingUserQuestions.size;
}
