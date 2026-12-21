// Renderer-reload recovery: pending approval prompts survive a page reload in
// the main process (the agent run is waiting on them). listPendingApprovals
// exposes a public-fields snapshot so the fresh renderer can re-show the
// prompt, and cancelCommandApprovals still clears them on cancel.
import test from "node:test";
import assert from "node:assert/strict";

test("pending approval snapshot lists waiting requests and clears after resolution", async () => {
  const approval = await import("../dist-electron/approval-service.js");
  const seen = [];
  approval.setApprovalNotifier((request) => seen.push(request));
  try {
    const pendingPromise = approval.requestCommandApproval({
      runId: "session-1",
      command: "npm install",
      cwd: "/tmp/project",
      reason: "Dependency change requires approval",
      approvalKey: "dependency-change",
    });
    assert.equal(seen.length, 1, "notifier fires on request");
    const snapshot = approval.listPendingApprovals();
    assert.equal(snapshot.length, 1);
    assert.equal(snapshot[0].command, "npm install");
    assert.equal(snapshot[0].runId, "session-1");
    assert.equal(snapshot[0].reason, "Dependency change requires approval");
    assert.equal(typeof snapshot[0].resolve, "undefined", "snapshot leaks no resolver");
    assert.equal(typeof snapshot[0].timer, "undefined", "snapshot leaks no timer");

    assert.equal(approval.resolveCommandApproval(snapshot[0].id, "once"), true);
    assert.equal(await pendingPromise, "once");
    assert.equal(approval.listPendingApprovals().length, 0, "resolved prompt disappears from snapshot");
    assert.equal(approval.pendingApprovalCount(), 0);
  } finally {
    approval.setApprovalNotifier(null);
  }
});

test("cancelling approvals resolves pending requests as deny and empties the snapshot", async () => {
  const approval = await import("../dist-electron/approval-service.js");
  approval.setApprovalNotifier(() => {});
  try {
    const first = approval.requestCommandApproval({ runId: "session-a", command: "git push", cwd: "/tmp", reason: "push", approvalKey: "git-push" });
    const second = approval.requestCommandApproval({ runId: "session-b", command: "npm ci", cwd: "/tmp", reason: "install", approvalKey: "dependency-change" });
    assert.equal(approval.listPendingApprovals().length, 2);
    approval.cancelCommandApprovals("session-a");
    assert.equal(await first, "deny");
    const remaining = approval.listPendingApprovals();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].runId, "session-b");
    approval.cancelCommandApprovals();
    assert.equal(await second, "deny");
    assert.equal(approval.listPendingApprovals().length, 0);
  } finally {
    approval.setApprovalNotifier(null);
  }
});
