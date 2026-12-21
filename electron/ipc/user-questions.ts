// Approval + blocking-question IPC routes.
//
// - "command:approval": renderer answers an interactive approval prompt.
// - "question:resolve": renderer answers an agent ask_user request.
// - Returns the main-side askUserBlocking helper used by agent run routes to
//   send "question:request" and await resolution with a 120s deny-by-default.

import { ipcMain } from "electron";
import { resolveCommandApproval, listPendingApprovals } from "../approval-service.js";
import type { MainIpcContext } from "./context.js";

type UserQuestion = { header: string; question: string; options: string[] };
type UserQuestionPayload = { id: string; sessionId: string; questions: UserQuestion[] };
type PendingQuestion = UserQuestionPayload & {
  resolve: (answer: string | null) => void;
  timer: NodeJS.Timeout;
};

// Module-level so main.ts can replay surviving prompts after a renderer
// reload, and the cancel routes can unblock a run waiting on ask_user.
const pendingUserQuestions = new Map<string, PendingQuestion>();

function settleQuestion(id: string, value: string | null): boolean {
  const entry = pendingUserQuestions.get(id);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pendingUserQuestions.delete(id);
  entry.resolve(value);
  return true;
}

/** Pending ask_user prompts still waiting for an answer (replayed on reload). */
export function listPendingUserQuestions(): UserQuestionPayload[] {
  return [...pendingUserQuestions.values()].map(({ resolve: _resolve, timer: _timer, ...payload }) => payload);
}

/** Resolve pending questions with null (best guess). Optional session filter. */
export function cancelPendingUserQuestions(sessionId?: string): void {
  for (const [id, entry] of pendingUserQuestions) {
    if (sessionId && entry.sessionId !== sessionId) continue;
    settleQuestion(id, null);
  }
}

export function registerUserQuestionRoutes(ctx: MainIpcContext): MainIpcContext["askUserBlocking"] {
  ipcMain.handle("command:approval", (_event, payload: { id: string; decision: "once" | "session" | "deny" }) => resolveCommandApproval(payload.id, payload.decision));
  // Pull-style replay for a fresh renderer (reload): the page mounts its
  // listeners and then asks what is still pending — push-on-load would race
  // React's listener registration.
  ipcMain.handle("approvals:pending", () => listPendingApprovals());
  ipcMain.handle("question:pending", () => listPendingUserQuestions());

  // Blocking clarifying questions (ask_user): the agent waits for the user.
  // Renderer shows a modal via "question:request" and resolves via
  // "question:resolve". Timeout / cancel falls back to best-guess (null).
  ipcMain.handle("question:resolve", (_event, payload: { id: string; answers?: Record<string, string> | null; cancelled?: boolean }) => {
    if (!pendingUserQuestions.has(payload.id)) return false;
    if (payload.cancelled || !payload.answers) {
      settleQuestion(payload.id, null);
      return true;
    }
    const text = Object.entries(payload.answers)
      .map(([header, value]) => `${header}: ${value}`)
      .join("\n")
      .slice(0, 2000);
    settleQuestion(payload.id, text || null);
    return true;
  });

  const askUserBlocking: MainIpcContext["askUserBlocking"] = (sessionId, questions) => {
    const id = `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const payload: UserQuestionPayload = { id, sessionId, questions };
    ctx.window()?.webContents.send("question:request", payload);
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => { settleQuestion(id, null); }, 120000);
      pendingUserQuestions.set(id, { ...payload, resolve, timer });
    });
  };
  return askUserBlocking;
}
