// Approval + blocking-question IPC routes.
//
// - "command:approval": renderer answers an interactive approval prompt.
// - "question:resolve": renderer answers an agent ask_user request.
// - Delegates question state to pure-Node question-service.ts so gateway
//   channels (Telegram/Discord/Slack buttons) and CLI share the same queue.

import { ipcMain } from "electron";
import { resolveCommandApproval, listPendingApprovals } from "../approval-service.js";
import {
  cancelPendingUserQuestions,
  listPendingUserQuestions,
  requestUserQuestion,
  resolveUserQuestion,
  setQuestionNotifier,
} from "../question-service.js";
import type { MainIpcContext } from "./context.js";
import { assertPayload, CommandApprovalSchema, QuestionResolveSchema } from "./schemas.js";

export { listPendingUserQuestions, cancelPendingUserQuestions };

export function registerUserQuestionRoutes(
  ctx: MainIpcContext,
  options: { isGatewayOwnedRun?: (sessionId: string) => boolean } = {},
): MainIpcContext["askUserBlocking"] {
  ipcMain.handle("command:approval", (_event, payload: { id: string; decision: "once" | "session" | "deny" }) => {
    assertPayload(CommandApprovalSchema, payload, "command:approval");
    return resolveCommandApproval(payload.id, payload.decision);
  });
  ipcMain.handle("approvals:pending", () => listPendingApprovals());
  ipcMain.handle("question:pending", () => listPendingUserQuestions());

  ipcMain.handle("question:resolve", (_event, payload: { id: string; answers?: Record<string, string> | null; cancelled?: boolean }) => {
    assertPayload(QuestionResolveSchema, payload, "question:resolve");
    if (payload.cancelled || !payload.answers) {
      return resolveUserQuestion(payload.id, null, { cancelled: true });
    }
    return resolveUserQuestion(payload.id, payload.answers);
  });

  setQuestionNotifier((request) => {
    // Gateway-owned runs render clarifying questions as chat buttons instead.
    if (options.isGatewayOwnedRun?.(request.sessionId)) return;
    ctx.window()?.webContents.send("question:request", request);
  });

  const askUserBlocking: MainIpcContext["askUserBlocking"] = (sessionId, questions) => {
    return requestUserQuestion(sessionId, questions, 120_000);
  };
  return askUserBlocking;
}
