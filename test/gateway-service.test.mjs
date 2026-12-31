// Gateway service tests (electron/gateway/gateway-service.ts) using a fake
// adapter + injected runner/approval hooks — no network, no Electron.
import test from "node:test";
import assert from "node:assert/strict";
import { GatewayService } from "../dist-electron/gateway/gateway-service.js";

function makeChannel(overrides = {}) {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: "chan-1",
    kind: "telegram",
    name: "Test Bot",
    enabled: true,
    token: "123:secret",
    allowedChatIds: ["111"],
    projectId: "proj-1",
    projectRoot: "C:\\repo",
    mode: "auto",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

class FakeAdapter {
  constructor(id) {
    this.id = id;
    this.kind = "telegram";
    this.botUsername = "test_bot";
    this.handlers = null;
    this.started = false;
    this.stopped = false;
    this.failStart = null;
    this.sent = [];
    this.edits = [];
    this.answers = [];
    this.nextMessageId = 100;
  }
  async start(handlers) {
    if (this.failStart) throw new Error(this.failStart);
    this.handlers = handlers;
    this.started = true;
  }
  async stop() {
    this.started = false;
    this.stopped = true;
  }
  async send(chatId, message) {
    const id = String(++this.nextMessageId);
    this.sent.push({ chatId, id, ...message });
    return id;
  }
  async edit(chatId, messageId, message) {
    this.edits.push({ chatId, messageId, ...message });
    return true;
  }
  async answerCallback(callbackId, text) {
    this.answers.push({ callbackId, text });
  }
  async receive(text, options = {}) {
    if (!this.handlers) throw new Error("adapter not started");
    await this.handlers.onMessage({
      channelId: this.id,
      chatId: options.chatId ?? "111",
      userId: options.userId ?? "77",
      username: options.username ?? "alice",
      text,
      messageId: options.messageId ?? "1",
    });
  }
  async callback(data, options = {}) {
    if (!this.handlers?.onCallback) throw new Error("adapter has no callback handler");
    await this.handlers.onCallback({
      channelId: this.id,
      chatId: options.chatId ?? "111",
      userId: options.userId ?? "77",
      callbackId: options.callbackId ?? "cb-1",
      data,
      messageId: options.messageId ?? "101",
    });
  }
}

function makeHarness(options = {}) {
  const adapters = [];
  const failStartIds = new Set(options.failStartIds || []);
  const factory = (channel) => {
    const adapter = new FakeAdapter(channel.id);
    if (failStartIds.has(channel.id)) adapter.failStart = "Unauthorized";
    adapters.push(adapter);
    return adapter;
  };
  let bindings = structuredClone(options.initialBindings || {});
  const store = {
    loadBindings: async () => structuredClone(bindings),
    saveBindings: async (next) => { bindings = structuredClone(next); },
  };
  let sessionCounter = 0;
  const runnerCalls = [];
  const runner = options.runner ?? (async (input, context) => {
    const sessionId = input.sessionId || `sess-${++sessionCounter}`;
    context.onSessionCreated?.(sessionId);
    return {
      projectId: input.agentMode === "home" ? "home" : (input.projectId || "proj-1"),
      sessionId,
      response: options.response ?? "Done.",
      verification: "none",
      createdSession: !input.sessionId,
    };
  });
  const trackedRunner = async (input, context) => {
    runnerCalls.push({ input, context });
    return runner(input, context);
  };
  const approvalListeners = new Set();
  const resolvedApprovals = [];
  const cancelledRuns = [];
  const statuses = [];
  const finished = [];
  const service = new GatewayService({
    store,
    runner: trackedRunner,
    adapterFactory: factory,
    listProjects: options.listProjects ?? (async () => [
      { id: "proj-1", name: "Repo", root: "C:\\repo" },
      { id: "proj-2", name: "Other", root: "C:\\other" },
    ]),
    listHomeSessions: options.listHomeSessions ?? (async () => []),
    listSessions: options.listSessions ?? (async () => []),
    concurrency: options.concurrency ?? 1,
    onChanged: (status) => statuses.push(status),
    onRunFinished: (info) => finished.push(info),
    addApprovalListener: (listener) => {
      approvalListeners.add(listener);
      return () => approvalListeners.delete(listener);
    },
    resolveApproval: (id, decision) => {
      resolvedApprovals.push({ id, decision });
      return options.resolveResult !== false;
    },
    cancelRun: (sessionId) => cancelledRuns.push(sessionId),
  });
  return {
    service,
    adapters,
    runnerCalls,
    approvalListeners,
    resolvedApprovals,
    cancelledRuns,
    statuses,
    finished,
    getBindings: () => structuredClone(bindings),
    emitApprovalRequest: (request) => {
      for (const listener of [...approvalListeners]) listener(request);
    },
  };
}

async function waitFor(predicate, label = "condition", tries = 200) {
  for (let i = 0; i < tries; i++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("gateway: allowlist refuses unpaired chats with their chat ID and runs allowed chats", async () => {
  const h = makeHarness();
  await h.service.start([makeChannel()]);
  try {
    const adapter = h.adapters[0];
    await adapter.receive("hello", { chatId: "999" });
    assert.equal(h.runnerCalls.length, 0);
    const refusal = adapter.sent.at(-1);
    assert.equal(refusal.chatId, "999");
    assert.match(refusal.text, /not paired/i);
    assert.match(refusal.text, /999/);

    await adapter.receive("hello", { chatId: "111" });
    await h.service.waitForIdle();
    assert.equal(h.runnerCalls.length, 1);
    assert.equal(h.runnerCalls[0].input.text, "hello");
    assert.equal(h.service.status().activeRuns, 0);
  } finally {
    await h.service.stop();
  }
});

test("gateway: prompt runs send a placeholder, persist the session binding and edit in the final reply", async () => {
  const h = makeHarness({ response: "Final answer" });
  await h.service.start([makeChannel()]);
  try {
    const adapter = h.adapters[0];
    await adapter.receive("do the thing", { messageId: "42" });
    assert.equal(adapter.sent[0].text, "⏳ Working on it…");
    assert.equal(adapter.sent[0].replyToMessageId, "42");
    await h.service.waitForIdle();
    assert.equal(h.runnerCalls.length, 1);
    const input = h.runnerCalls[0].input;
    assert.equal(input.channelId, "chan-1");
    assert.equal(input.chatId, "111");
    assert.equal(input.mode, "auto");
    assert.equal(input.projectId, "proj-1");
    assert.equal(input.projectRoot, "C:\\repo");
    assert.equal(input.sessionId, undefined);
    const placeholderId = adapter.sent[0].id;
    const finalEdit = adapter.edits.find((edit) => edit.messageId === placeholderId && edit.text === "Final answer");
    assert.ok(finalEdit, "final response edits the placeholder");
    const bindings = h.service.listBindings();
    assert.equal(bindings["chan-1|111"].sessionId, "sess-1");
    assert.equal(bindings["chan-1|111"].projectId, "proj-1");
    assert.equal(h.finished.length, 1);
    assert.equal(h.finished[0].result.response, "Final answer");
  } finally {
    await h.service.stop();
  }
});

test("gateway: follow-up messages reuse the bound session and bindings survive a service restart", async () => {
  const h = makeHarness({ response: "First" });
  await h.service.start([makeChannel()]);
  let savedBindings;
  try {
    const adapter = h.adapters[0];
    await adapter.receive("first message");
    await h.service.waitForIdle();
    savedBindings = h.getBindings();
    assert.equal(savedBindings["chan-1|111"].sessionId, "sess-1");

    await adapter.receive("second message");
    await h.service.waitForIdle();
    assert.equal(h.runnerCalls.length, 2);
    assert.equal(h.runnerCalls[1].input.sessionId, "sess-1", "second message reuses the bound session");
  } finally {
    await h.service.stop();
  }

  const restarted = makeHarness({ initialBindings: savedBindings });
  await restarted.service.start([makeChannel()]);
  try {
    const adapter = restarted.adapters[0];
    await adapter.receive("after restart");
    await restarted.service.waitForIdle();
    assert.equal(restarted.runnerCalls[0].input.sessionId, "sess-1");
  } finally {
    await restarted.service.stop();
  }
});

test("gateway: a busy chat refuses concurrent messages; /cancel aborts the run and cancels its session", async () => {
  let releaseStarted;
  const startedPromise = new Promise((resolve) => { releaseStarted = resolve; });
  const runner = async (input, context) => {
    context.onSessionCreated?.("sess-slow");
    releaseStarted();
    return await new Promise((_, reject) => {
      context.signal.addEventListener("abort", () => {
        reject(Object.assign(new Error("cancelled"), { name: "RunCancelledError" }));
      });
    });
  };
  const h = makeHarness({ runner });
  await h.service.start([makeChannel()]);
  try {
    const adapter = h.adapters[0];
    await adapter.receive("first");
    await startedPromise;
    assert.equal(h.service.status().activeRuns, 1);

    await adapter.receive("second");
    assert.match(adapter.sent.at(-1).text, /already in progress/);
    assert.equal(h.runnerCalls.length, 1);

    await adapter.receive("/cancel");
    await h.service.waitForIdle();
    assert.deepEqual(h.cancelledRuns, ["sess-slow"]);
    assert.match(adapter.sent.at(-1).text, /Cancelling/);
    const placeholderId = adapter.sent[0].id;
    assert.ok(adapter.edits.some((edit) => edit.messageId === placeholderId && /Run cancelled/.test(edit.text)));
    assert.equal(h.service.status().activeRuns, 0);
    assert.equal(h.finished.at(-1).cancelled, true);
  } finally {
    await h.service.stop();
  }
});

test("gateway: commands /help /mode /status /projects /project /new update bindings and replies", async () => {
  const h = makeHarness();
  await h.service.start([makeChannel()]);
  try {
    const adapter = h.adapters[0];
    await adapter.receive("/help");
    assert.match(adapter.sent.at(-1).text, /\/new/);
    assert.match(adapter.sent.at(-1).text, /\/mode/);

    await adapter.receive("/mode");
    assert.match(adapter.sent.at(-1).text, /Current mode: auto/);
    await adapter.receive("/mode nonsense");
    assert.match(adapter.sent.at(-1).text, /Unknown mode/);
    await adapter.receive("/mode plan");
    assert.match(adapter.sent.at(-1).text, /Mode set to plan/);
    assert.equal(h.getBindings()["chan-1|111"].mode, "plan");

    await adapter.receive("/status");
    const status = adapter.sent.at(-1).text;
    assert.match(status, /Repo/);
    assert.match(status, /Mode: plan/);
    assert.match(status, /new conversation/);

    await adapter.receive("/projects");
    assert.match(adapter.sent.at(-1).text, /Repo/);
    assert.match(adapter.sent.at(-1).text, /Other/);

    await adapter.receive("hello");
    await h.service.waitForIdle();
    assert.equal(h.runnerCalls[0].input.mode, "plan");
    assert.equal(h.runnerCalls[0].input.projectId, "proj-1");

    await adapter.receive("/project other");
    assert.match(adapter.sent.at(-1).text, /Switched to Code workspace: Other/);
    assert.equal(h.getBindings()["chan-1|111"].projectId, "proj-2");
    assert.equal(Boolean(h.getBindings()["chan-1|111"].sessionId), false, "/project starts a fresh conversation");

    await adapter.receive("next");
    await h.service.waitForIdle();
    assert.equal(h.runnerCalls[1].input.projectId, "proj-2");
    assert.equal(h.runnerCalls[1].input.projectRoot, "C:\\other");
    assert.equal(h.runnerCalls[1].input.sessionId, undefined);
    assert.equal(h.getBindings()["chan-1|111"].sessionId, "sess-2");

    await adapter.receive("/new");
    assert.match(adapter.sent.at(-1).text, /new (Home|Code) conversation/);
    assert.equal(Boolean(h.getBindings()["chan-1|111"].sessionId), false);

    await adapter.receive("/project");
    assert.match(adapter.sent.at(-1).text, /Usage: \/project/);
    await adapter.receive("/project does-not-exist");
    assert.match(adapter.sent.at(-1).text, /not found/);
    await adapter.receive("/wat");
    assert.match(adapter.sent.at(-1).text, /Unknown command/);
  } finally {
    await h.service.stop();
  }
});

test("gateway: /project ambiguity lists matching workspaces", async () => {
  const h = makeHarness({
    listProjects: async () => [
      { id: "p1", name: "Web App", root: "C:\\web" },
      { id: "p2", name: "Web Docs", root: "C:\\docs" },
    ],
  });
  await h.service.start([makeChannel({ projectId: "p1", projectRoot: "C:\\web" })]);
  try {
    const adapter = h.adapters[0];
    await adapter.receive("/project web");
    assert.match(adapter.sent.at(-1).text, /Multiple workspaces match/);
    assert.match(adapter.sent.at(-1).text, /Web App/);
    assert.match(adapter.sent.at(-1).text, /Web Docs/);
  } finally {
    await h.service.stop();
  }
});

test("gateway: long responses edit the placeholder and send remaining chunks", async () => {
  const lines = Array.from({ length: 240 }, (_, i) => `line ${i} ${"word ".repeat(10)}`);
  const response = lines.join("\n");
  const h = makeHarness({ response });
  await h.service.start([makeChannel()]);
  try {
    const adapter = h.adapters[0];
    await adapter.receive("big answer");
    await h.service.waitForIdle();
    const placeholderId = adapter.sent[0].id;
    const firstChunkEdit = adapter.edits.find((edit) => edit.messageId === placeholderId);
    assert.ok(firstChunkEdit);
    const delivered = [firstChunkEdit.text, ...adapter.sent.slice(1).map((message) => message.text)];
    assert.ok(delivered.length >= 2);
    for (const chunk of delivered) assert.ok(chunk.length <= 4000, `chunk too long: ${chunk.length}`);
    assert.ok(delivered.join("\n").includes("line 239"));
    for (const message of adapter.sent.slice(1)) assert.equal(message.keyboard, undefined);
  } finally {
    await h.service.stop();
  }
});

test("gateway: runner failure edits the placeholder with the error and clears the active run", async () => {
  const h = makeHarness({
    runner: async () => { throw new Error("provider exploded"); },
  });
  await h.service.start([makeChannel()]);
  try {
    const adapter = h.adapters[0];
    await adapter.receive("boom");
    await h.service.waitForIdle();
    const placeholderId = adapter.sent[0].id;
    const errorEdit = adapter.edits.find((edit) => edit.messageId === placeholderId);
    assert.match(errorEdit.text, /Run failed: provider exploded/);
    assert.equal(h.service.status().activeRuns, 0);
    assert.match(h.finished.at(-1).error, /provider exploded/);
  } finally {
    await h.service.stop();
  }
});

test("gateway: approval requests become inline buttons and callbacks resolve them", async () => {
  let releaseRun;
  let markStarted;
  const gate = new Promise((resolve) => { releaseRun = resolve; });
  const started = new Promise((resolve) => { markStarted = resolve; });
  const runner = async (input, context) => {
    context.onSessionCreated?.("sess-approval");
    markStarted();
    await gate;
    return {
      projectId: "proj-1",
      sessionId: "sess-approval",
      response: "approved done",
      verification: "none",
      createdSession: true,
    };
  };
  const h = makeHarness({ runner });
  await h.service.start([makeChannel()]);
  try {
    const adapter = h.adapters[0];
    await adapter.receive("deploy");
    await started;
    assert.equal(h.service.ownsRun("sess-approval"), true);
    assert.equal(h.service.ownsRun("other-run"), false);

    h.emitApprovalRequest({
      id: "approval_123",
      runId: "sess-approval",
      command: "npm test",
      cwd: "C:\\repo",
      reason: "Runs tests",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await waitFor(() => adapter.sent.some((message) => message.keyboard), "approval prompt");
    const prompt = adapter.sent.find((message) => message.keyboard);
    assert.match(prompt.text, /Approval needed/);
    assert.match(prompt.text, /npm test/);
    const buttons = prompt.keyboard.flat();
    assert.deepEqual(buttons.map((button) => button.data), [
      "approval:approval_123:once",
      "approval:approval_123:session",
      "approval:approval_123:deny",
    ]);

    // Unpaired callback chats are refused.
    await adapter.callback("approval:approval_123:once", { chatId: "999" });
    assert.ok(adapter.answers.some((answer) => /not paired/.test(String(answer.text))));
    assert.equal(h.resolvedApprovals.length, 0);

    // Paired callback resolves + edits the prompt + answers the query.
    await adapter.callback("approval:approval_123:once", { chatId: "111", callbackId: "cb-9" });
    assert.deepEqual(h.resolvedApprovals, [{ id: "approval_123", decision: "once" }]);
    assert.equal(adapter.answers.at(-1).callbackId, "cb-9");
    assert.match(adapter.answers.at(-1).text, /Approved once/);
    assert.ok(adapter.edits.some((edit) => edit.messageId === prompt.id && /Approved once/.test(edit.text)));

    releaseRun();
    await h.service.waitForIdle();
    assert.equal(h.service.ownsRun("sess-approval"), false);
    const placeholderId = adapter.sent[0].id;
    assert.ok(adapter.edits.some((edit) => edit.messageId === placeholderId && edit.text === "approved done"));
  } finally {
    await h.service.stop();
  }
});

test("gateway: stale approval callbacks report that the request is no longer pending", async () => {
  const h = makeHarness({ resolveResult: false });
  await h.service.start([makeChannel()]);
  try {
    const adapter = h.adapters[0];
    await adapter.callback("approval:approval_old:deny", { chatId: "111", callbackId: "cb-2" });
    assert.match(adapter.answers.at(-1).text, /no longer pending/);
    await adapter.callback("not-an-approval", { chatId: "111", callbackId: "cb-3" });
    assert.equal(h.resolvedApprovals.length, 1, "invalid callback data does not resolve anything");
  } finally {
    await h.service.stop();
  }
});

test("gateway: status reports adapters/errors; reload stops old adapters; stop removes approval listener", async () => {
  const h = makeHarness({ failStartIds: ["chan-fail"] });
  const status = await h.service.start([
    makeChannel(),
    makeChannel({ id: "chan-off", name: "Disabled", enabled: false }),
    makeChannel({ id: "chan-notoken", name: "No token", token: "" }),
    makeChannel({ id: "chan-fail", name: "Broken" }),
  ]);
  try {
    const byId = new Map(status.channels.map((entry) => [entry.id, entry]));
    assert.equal(byId.get("chan-1").running, true);
    assert.equal(byId.get("chan-1").botUsername, "test_bot");
    assert.equal(byId.get("chan-off").running, false);
    assert.equal(byId.get("chan-notoken").error, "Bot token is missing.");
    assert.equal(byId.get("chan-fail").error, "Unauthorized");
    assert.equal(h.approvalListeners.size, 1);

    const firstAdapter = h.adapters[0];
    await h.service.reload([makeChannel({ enabled: false })]);
    assert.equal(firstAdapter.stopped, true);
    assert.equal(h.service.status().channels[0].running, false);

    await h.service.reload([makeChannel()]);
    assert.equal(h.service.status().channels[0].running, true);
  } finally {
    await h.service.stop();
  }
  assert.equal(h.approvalListeners.size, 0);
  assert.equal(h.service.status().channels[0]?.running, false);
});

test("gateway: home channels need no project; /area switches between Home and Code and resumes each conversation", async () => {
  const h = makeHarness({
    listHomeSessions: async () => [{ id: "home-1", title: "Groceries" }],
    listSessions: async () => [{ id: "code-1", title: "Refactor" }],
  });
  await h.service.start([makeChannel({ agentMode: "home", projectId: undefined, projectRoot: undefined })]);
  try {
    const adapter = h.adapters[0];
    await adapter.receive("plan dinner");
    await h.service.waitForIdle();
    assert.equal(h.runnerCalls[0].input.agentMode, "home");
    assert.equal(h.runnerCalls[0].input.projectId, undefined);
    assert.equal(h.runnerCalls[0].input.projectRoot, undefined);
    assert.equal(h.runnerCalls[0].input.sessionId, undefined);
    const b1 = h.getBindings()["chan-1|111"];
    assert.equal(b1.agentMode, "home");
    assert.equal(b1.homeSessionId, "sess-1");
    assert.equal(b1.sessionId, undefined);

    await adapter.receive("/status");
    const statusText = adapter.sent.at(-1).text;
    assert.match(statusText, /Area: Home \(general assistant\)/);
    assert.match(statusText, /Workspace: Home/);
    assert.match(statusText, /Session: sess-1/);
    assert.match(statusText, /Mode: auto/);

    await adapter.receive("/area");
    assert.match(adapter.sent.at(-1).text, /Current area: Home/);
    await adapter.receive("/area code");
    assert.match(adapter.sent.at(-1).text, /Pick a workspace first with \/project/);

    await adapter.receive("/project Repo");
    assert.match(adapter.sent.at(-1).text, /Switched to Code workspace: Repo/);
    assert.equal(h.getBindings()["chan-1|111"].agentMode, "code");

    await adapter.receive("/session");
    assert.match(adapter.sent.at(-1).text, /Code sessions/);
    assert.match(adapter.sent.at(-1).text, /Refactor/);

    await adapter.receive("fix the tests");
    await h.service.waitForIdle();
    assert.equal(h.runnerCalls[1].input.agentMode, "code");
    assert.equal(h.runnerCalls[1].input.projectId, "proj-1");
    assert.ok(h.runnerCalls[1].input.projectRoot.endsWith("repo"));
    assert.equal(h.runnerCalls[1].input.sessionId, undefined);
    assert.equal(h.getBindings()["chan-1|111"].sessionId, "sess-2");

    await adapter.receive("/area home");
    assert.match(adapter.sent.at(-1).text, /Switched to Home/);
    await adapter.receive("what's for dinner?");
    await h.service.waitForIdle();
    assert.equal(h.runnerCalls[2].input.agentMode, "home");
    assert.equal(h.runnerCalls[2].input.sessionId, "sess-1", "switching back resumes the Home conversation");
    assert.equal(h.runnerCalls[2].input.projectId, undefined);
  } finally {
    await h.service.stop();
  }
});

test("gateway: channel default session + /session list, pick and new", async () => {
  const h = makeHarness({
    listHomeSessions: async () => [
      { id: "home-a", title: "Groceries" },
      { id: "home-b", title: "Trip plan" },
    ],
  });
  await h.service.start([makeChannel({ agentMode: "home", projectId: undefined, projectRoot: undefined, sessionId: "home-a" })]);
  try {
    const adapter = h.adapters[0];
    await adapter.receive("hello");
    await h.service.waitForIdle();
    assert.equal(h.runnerCalls[0].input.sessionId, "home-a");
    assert.equal(h.getBindings()["chan-1|111"].homeSessionId, "home-a");

    await adapter.receive("/session");
    const listing = adapter.sent.at(-1).text;
    assert.match(listing, /Home conversations/);
    assert.match(listing, /Groceries/);
    assert.match(listing, /Trip plan/);
    assert.match(listing, /Current: home-a/);
    assert.match(listing, /\/session new/);

    await adapter.receive("/session 2");
    assert.match(adapter.sent.at(-1).text, /Now using session "Trip plan"/);
    assert.equal(h.getBindings()["chan-1|111"].homeSessionId, "home-b");

    await adapter.receive("next");
    await h.service.waitForIdle();
    assert.equal(h.runnerCalls[1].input.sessionId, "home-b");

    await adapter.receive("/session missing-id");
    assert.match(adapter.sent.at(-1).text, /not found/);

    await adapter.receive("/session new");
    assert.match(adapter.sent.at(-1).text, /Starting a new Home conversation/);
    assert.equal(Boolean(h.getBindings()["chan-1|111"].homeSessionId), false);
  } finally {
    await h.service.stop();
  }
});

test("gateway: delayed progress edit never overwrites the final answer", async () => {
  let releaseProgress;
  const progressStarted = new Promise((resolve) => { releaseProgress = resolve; });
  const h = makeHarness({
    runner: async (input, context) => {
      context.onSessionCreated?.("sess-race");
      input.onEvent?.({ type: "status", text: "still thinking" });
      await new Promise((r) => setTimeout(r, 15));
      return {
        projectId: "proj-1",
        sessionId: "sess-race",
        response: "**FINAL_COMPLETE_ANSWER**",
        verification: "none",
        createdSession: true,
      };
    },
  });
  await h.service.start([makeChannel()]);
  try {
    const adapter = h.adapters[0];
    const origEdit = adapter.edit.bind(adapter);
    adapter.edit = async (chatId, messageId, message) => {
      if (String(message.text).includes("still thinking")) {
        releaseProgress();
        await new Promise((r) => setTimeout(r, 60));
      }
      return origEdit(chatId, messageId, message);
    };
    await adapter.receive("race test");
    await progressStarted;
    await h.service.waitForIdle();
    const lastEdit = adapter.edits.at(-1);
    assert.equal(lastEdit.text, "**FINAL_COMPLETE_ANSWER**");
    assert.equal(lastEdit.format, "markdown");
  } finally {
    await h.service.stop();
  }
});

test("gateway: forwards inbound file attachments, delivers outbound artifacts, and splits long attachment text", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const pathMod = await import("node:path");
  const dir = await mkdtemp(pathMod.join(os.tmpdir(), "gw-art-"));
  const chartPath = pathMod.join(dir, "chart.png");
  await writeFile(chartPath, Buffer.from("fake-png-bytes"));

  const h = makeHarness({
    runner: async (input, context) => {
      context.onSessionCreated?.("sess-file");
      return {
        projectId: "home",
        sessionId: "sess-file",
        response: "Here is your chart.",
        verification: "none",
        createdSession: true,
        artifacts: [{ path: chartPath, filename: "chart.png", mimeType: "image/png", kind: "photo" }],
      };
    },
  });
  await h.service.start([makeChannel({ agentMode: "home", projectId: undefined, projectRoot: undefined })]);
  try {
    const adapter = h.adapters[0];
    // Inbound document with no caption text still triggers a run with attachment bytes intact
    await adapter.handlers.onMessage({
      channelId: "chan-1",
      chatId: "111",
      userId: "77",
      text: "",
      messageId: "50",
      attachments: [
        {
          kind: "file",
          filename: "notes.txt",
          mimeType: "text/plain",
          dataBase64: Buffer.from("hello file body").toString("base64"),
          size: 15,
        },
        {
          kind: "file",
          filename: "huge.bin",
          mimeType: "application/octet-stream",
          size: 25 * 1024 * 1024,
          skippedReason: "exceeds Telegram's 20 MB bot download limit",
        },
      ],
    });
    await h.service.waitForIdle();

    const runInput = h.runnerCalls[0].input;
    assert.equal(runInput.channelKind, "telegram");
    assert.equal(runInput.attachments.length, 1);
    assert.equal(runInput.attachments[0].filename, "notes.txt");
    assert.match(runInput.text, /huge\.bin/);
    assert.match(runInput.text, /20 MB/);

    // Outbound artifact automatically delivered after the reply
    const mediaMsg = adapter.sent.find((m) => m.attachments?.length === 1);
    assert.ok(mediaMsg, "expected outbound artifact attachment");
    assert.equal(mediaMsg.attachments[0].filename, "chart.png");
    assert.equal(mediaMsg.attachments[0].kind, "photo");

    // deliverToChannel with attachment + >4000-char text splits the text into chunks
    const beforeCount = adapter.sent.length;
    const hugeText = Array.from({ length: 120 }, (_, i) => `Row ${i}: ` + "abcde ".repeat(12)).join("\n\n");
    const deliv = await h.service.deliverToChannel("chan-1", "111", {
      text: hugeText,
      attachments: [{ kind: "photo", filename: "chart.png", mimeType: "image/png", buffer: Buffer.from("png") }],
    });
    assert.equal(deliv.ok, true);
    const added = adapter.sent.slice(beforeCount);
    assert.ok(added.length >= 3, `expected attachment + multiple text chunks, got ${added.length}`);
    assert.equal(added[0].attachments.length, 1);
    assert.equal(added[0].text, "");
    assert.ok(added.slice(1).every((m) => m.format === "markdown"));
    assert.ok(added.slice(1).map((m) => m.text).join("\n").includes("Row 119:"));
  } finally {
    await h.service.stop();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
