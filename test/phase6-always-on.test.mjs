import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { promises as fs } from "node:fs";
import { mkdirScratch } from "./helpers/scratch.mjs";

const { isValidTimezone, nextCronOccurrence, parseOneShotSchedule } = await import("../dist-electron/cron.js");
const { ScheduledJobsService } = await import("../dist-electron/scheduled-jobs-service.js");
const {
  addQuestionNotifier,
  requestUserQuestion,
  resolveUserQuestion,
  cancelPendingUserQuestions,
  listPendingUserQuestions,
} = await import("../dist-electron/question-service.js");
const { setRunUnattended } = await import("../dist-electron/approval-service.js");
const { DiscordAdapter, testDiscordToken } = await import("../dist-electron/gateway/discord-adapter.js");
const { SlackAdapter, testSlackToken } = await import("../dist-electron/gateway/slack-adapter.js");
const { TelegramAdapter } = await import("../dist-electron/gateway/telegram-adapter.js");
const { GatewayService } = await import("../dist-electron/gateway/gateway-service.js");
const { createScheduleTools } = await import("../dist-electron/agent/schedule-tools.js");
const { createGatewayTools } = await import("../dist-electron/agent/gateway-tools.js");
const { acquireDaemonLock, inspectDaemonLock } = await import("../dist-electron/daemon-lock.js");
const { renderSystemdUnit, renderLaunchdPlist, renderWindowsTaskArgs, installDaemonService } = await import("../dist-electron/daemon-installer.js");

function makeFakeWs() {
  const listeners = new Map();
  const sent = [];
  const ws = {
    readyState: 1,
    sent,
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    send(data) { sent.push(data); },
    close() { this.readyState = 3; for (const fn of listeners.get("close") || []) fn({}); },
    emit(type, ev) { for (const fn of listeners.get(type) || []) fn(ev); },
  };
  return ws;
}

test("cron: timezone validation, timezone-aware next occurrence, and one-shot parsing", () => {
  assert.equal(isValidTimezone("UTC"), true);
  assert.equal(isValidTimezone("America/New_York"), true);
  assert.equal(isValidTimezone("Mars/Olympus_Mons"), false);

  // 2026-12-26T07:30:00Z -> next 08:00 UTC is 2026-12-26T08:00:00.000Z
  const nextUtc = nextCronOccurrence("0 8 * * *", new Date("2026-12-26T07:30:00Z"), { timezone: "UTC" });
  assert.equal(nextUtc?.toISOString(), "2026-12-26T08:00:00.000Z");

  // Same cron in America/New_York (EST = UTC-5 in Dec) -> 13:00Z
  const nextNy = nextCronOccurrence("0 8 * * *", new Date("2026-12-26T07:30:00Z"), { timezone: "America/New_York" });
  assert.equal(nextNy?.toISOString(), "2026-12-26T13:00:00.000Z");

  const ref = new Date("2026-12-26T10:00:00Z");
  const rel = parseOneShotSchedule("in 2h30m", ref);
  assert.equal(rel?.runAt, "2026-12-26T12:30:00.000Z");

  const iso = parseOneShotSchedule("2026-12-31T23:59:00Z", ref);
  assert.equal(iso?.runAt, "2026-12-31T23:59:00.000Z");

  assert.equal(parseOneShotSchedule("not-a-time", ref), null);
});

test("scheduler: one-shot auto-disables after firing and triggers onDeliver", async () => {
  let stored = [];
  const delivered = [];
  const nowRef = { value: new Date("2026-12-26T10:00:00Z") };
  const svc = new ScheduledJobsService({
    store: {
      load: async () => structuredClone(stored),
      save: async (jobs) => { stored = structuredClone(jobs); },
    },
    executor: async () => ({ sessionId: "s1", response: "Morning digest ready", verification: "none" }),
    onDeliver: async (job, run, response) => { delivered.push({ job, run, response }); },
    now: () => nowRef.value,
  });

  const created = await svc.create({
    name: "Reminder",
    prompt: "Send ping",
    oneShot: true,
    runAt: "in 10m",
    deliverTo: { channelId: "ch1", chatId: "12345" },
  });
  assert.equal(created.oneShot, true);
  assert.equal(created.enabled, true);
  assert.equal(created.nextRunAt, "2026-12-26T10:10:00.000Z");

  // Advance past runAt and tick
  nowRef.value = new Date("2026-12-26T10:11:00Z");
  const enqueued = await svc.tick(nowRef.value);
  assert.equal(enqueued, 1);
  await svc.waitForIdle();

  const after = svc.get(created.id);
  assert.equal(after.enabled, false, "one-shot job auto-disables after firing");
  assert.equal(after.nextRunAt, undefined);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].response, "Morning digest ready");
  assert.equal(delivered[0].job.deliverTo.chatId, "12345");
});

test("question-service: unattended returns null, interactive resolves", async () => {
  setRunUnattended("unatt-1", true);
  const resUnatt = await requestUserQuestion("unatt-1", [{ header: "Q", question: "Pick?", options: ["A", "B"] }]);
  assert.equal(resUnatt, null);
  setRunUnattended("unatt-1", false);

  let captured = null;
  const off = addQuestionNotifier((req) => { captured = req; });
  try {
    const promise = requestUserQuestion("sess-1", [{ header: "Format", question: "Which?", options: ["PDF", "DOCX"] }], 5000);
    assert.ok(captured && captured.id);
    assert.equal(listPendingUserQuestions().length, 1);
    assert.equal(resolveUserQuestion(captured.id, { Format: "PDF" }), true);
    const answer = await promise;
    assert.equal(answer, "Format: PDF");
    assert.equal(listPendingUserQuestions().length, 0);
  } finally {
    off();
    cancelPendingUserQuestions();
  }
});

test("DiscordAdapter: identifies, receives messages/buttons, sends multipart/components", async () => {
  const ws = makeFakeWs();
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, init });
    if (url.endsWith("/users/@me")) return { ok: true, status: 200, json: async () => ({ id: "bot1", username: "nexusbot" }) };
    if (url.includes("/messages")) return { ok: true, status: 200, json: async () => ({ id: "msg-99" }) };
    if (url.includes("/interactions/")) return { ok: true, status: 204, json: async () => null };
    return { ok: true, status: 200, arrayBuffer: async () => Buffer.from("imgbytes").buffer };
  };
  const testRes = await testDiscordToken("tok", { fetchImpl });
  assert.equal(testRes.ok, true);
  assert.equal(testRes.username, "nexusbot");

  const received = [];
  const callbacks = [];
  const adapter = new DiscordAdapter({ id: "dc1", token: "tok", fetchImpl, webSocketFactory: () => ws });
  await adapter.start({
    onMessage: (m) => { received.push(m); },
    onCallback: (c) => { callbacks.push(c); },
  });
  ws.emit("message", { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }) });
  assert.equal(JSON.parse(ws.sent[0]).op, 2, "sends IDENTIFY");

  ws.emit("message", {
    data: JSON.stringify({
      op: 0, t: "MESSAGE_CREATE", s: 1,
      d: { id: "m1", channel_id: "ch-dc", content: "hello", author: { id: "u1", username: "alice", bot: false }, attachments: [{ url: "https://cdn.example/a.png", filename: "a.png", content_type: "image/png", size: 8 }] },
    }),
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(received.length, 1);
  assert.equal(received[0].text, "hello");
  assert.equal(received[0].attachments[0].kind, "image");

  ws.emit("message", {
    data: JSON.stringify({
      op: 0, t: "INTERACTION_CREATE", s: 2,
      d: { id: "i1", token: "itok", type: 3, channel_id: "ch-dc", data: { custom_id: "approval:a1:once" }, member: { user: { id: "u1", username: "alice" } }, message: { id: "m1" } },
    }),
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].data, "approval:a1:once");

  const sentId = await adapter.send("ch-dc", {
    text: "Pick",
    keyboard: [[{ label: "Yes", data: "ok" }]],
    attachments: [{ kind: "photo", filename: "pic.png", mimeType: "image/png", buffer: Buffer.from("png") }],
  });
  assert.equal(sentId, "msg-99");
  await adapter.answerCallback("i1", "Done", { interactionId: "i1", interactionToken: "itok" });
  await adapter.stop();
});

test("SlackAdapter: Socket Mode ACK, events, interactive actions, and testSlackToken", async () => {
  const ws = makeFakeWs();
  const fetchImpl = async (url) => {
    if (url.endsWith("/auth.test")) return { ok: true, status: 200, json: async () => ({ ok: true, user_id: "UBOT", user: "nexus" }) };
    if (url.endsWith("/apps.connections.open")) return { ok: true, status: 200, json: async () => ({ ok: true, url: "wss://wss-primary.slack.com/link" }) };
    if (url.endsWith("/chat.postMessage")) return { ok: true, status: 200, json: async () => ({ ok: true, ts: "123.456" }) };
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const check = await testSlackToken("xoxb-1", "xapp-1", { fetchImpl });
  assert.equal(check.ok, true);
  assert.equal(check.username, "nexus");

  const received = [];
  const callbacks = [];
  const adapter = new SlackAdapter({ id: "sl1", token: "xoxb-1", appToken: "xapp-1", fetchImpl, webSocketFactory: () => ws });
  await adapter.start({ onMessage: (m) => { received.push(m); }, onCallback: (c) => { callbacks.push(c); } });

  ws.emit("message", {
    data: JSON.stringify({ envelope_id: "env1", type: "events_api", payload: { event: { type: "message", channel: "C123", user: "U1", text: "hi slack", ts: "1.0" } } }),
  });
  ws.emit("message", {
    data: JSON.stringify({ envelope_id: "env2", type: "interactive", payload: { type: "block_actions", channel: { id: "C123" }, user: { id: "U1" }, actions: [{ value: "q:q1:0" }] } }),
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(JSON.parse(ws.sent[0]).envelope_id, "env1", "acks envelope");
  assert.equal(received[0].text, "hi slack");
  assert.equal(callbacks[0].data, "q:q1:0");

  const ts = await adapter.send("C123", { text: "Choose", keyboard: [[{ label: "A", data: "a" }]] });
  assert.equal(ts, "123.456");
  await adapter.stop();
});

test("TelegramAdapter: uploads outbound voice/photo via multipart FormData", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 42 } }) };
  };
  const adapter = new TelegramAdapter({ id: "tg1", token: "123:abc", fetchImpl });
  const id = await adapter.send("999", {
    text: "Voice note",
    attachments: [{ kind: "voice", filename: "note.ogg", mimeType: "audio/ogg", buffer: Buffer.from("OggS") }],
  });
  assert.equal(id, "42");
  assert.ok(calls.some((c) => c.url.endsWith("/sendVoice") && c.init.body instanceof FormData));
  assert.ok(calls.some((c) => c.url.endsWith("/sendMessage")));
});

test("GatewayService: ask_user inline buttons resolve questions & deliverToChannel enforces allowlist", async () => {
  const sent = [];
  let onCallbackFn = null;
  const fakeAdapter = {
    id: "ch1", kind: "telegram", botUsername: "bot",
    async start(handlers) { onCallbackFn = handlers.onCallback; },
    async stop() {},
    async send(chatId, msg) { sent.push({ chatId, msg }); return `m${sent.length}`; },
    async edit() { return true; },
    async answerCallback() {},
  };
  let qListener = null;
  let resolvedArgs = null;
  const gw = new GatewayService({
    store: { loadBindings: async () => ({}), saveBindings: async () => {} },
    runner: async (input, ctx) => {
      ctx.onSessionCreated?.("gw-s1");
      await new Promise((r) => setTimeout(r, 30));
      return { projectId: "home", sessionId: "gw-s1", response: "ok", verification: "none", createdSession: true };
    },
    adapterFactory: () => fakeAdapter,
    addQuestionListener: (fn) => { qListener = fn; return () => { qListener = null; }; },
    resolveQuestion: (id, val) => { resolvedArgs = { id, val }; return true; },
  });
  await gw.start([{
    id: "ch1", kind: "telegram", name: "Test", enabled: true, token: "t",
    allowedChatIds: ["111"], agentMode: "home", mode: "auto", createdAt: "", updatedAt: "",
  }]);

  // Allowlist check on proactive delivery
  const denied = await gw.deliverToChannel("ch1", "999", { text: "nope" });
  assert.equal(denied.ok, false);
  const ok = await gw.deliverToChannel("ch1", "111", { text: "hello" });
  assert.equal(ok.ok, true);

  // Trigger a live run and send a clarifying question via listener -> click button -> assert resolution
  let onMsgFn = null;
  fakeAdapter.start = async (handlers) => { onMsgFn = handlers.onMessage; onCallbackFn = handlers.onCallback; };
  await gw.reload([{
    id: "ch1", kind: "telegram", name: "Test", enabled: true, token: "t",
    allowedChatIds: ["111"], agentMode: "home", mode: "auto", createdAt: "", updatedAt: "",
  }]);
  void onMsgFn({ channelId: "ch1", chatId: "111", text: "ask me", messageId: "u1" });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(qListener, "question listener registered");
  await qListener({ id: "q42", sessionId: "gw-s1", questions: [{ header: "Format", question: "Pick format", options: ["PDF", "DOCX"] }], createdAt: "" });
  await new Promise((r) => setTimeout(r, 10));
  const qMsg = sent.find((s) => s.msg.text?.includes("Pick format"));
  assert.ok(qMsg, "question sent to chat");
  assert.equal(qMsg.msg.keyboard[0][0].data, "q:q42:0");
  await onCallbackFn({ channelId: "ch1", chatId: "111", callbackId: "cb1", data: "q:q42:0" });
  assert.deepEqual(resolvedArgs, { id: "q42", val: "Format: PDF" });
  await gw.waitForIdle();
  await gw.stop();
  assert.equal(qListener, null);
});

test("agent tools: schedule_cronjob CRUD & send_message allowlist + safePath enforcement", async () => {
  const scratch = await mkdirScratch("nexus-p6-tools-");
  await fs.writeFile(path.join(scratch, "report.txt"), "hello report", "utf8");
  let jobs = [];
  const svc = new ScheduledJobsService({
    store: { load: async () => structuredClone(jobs), save: async (j) => { jobs = structuredClone(j); } },
    executor: async () => ({ response: "done" }),
  });
  const [schedTool] = createScheduleTools({ getService: () => svc });
  const createdOut = await schedTool.execute({ action: "create", name: "Ping", prompt: "say hi", run_at: "in 2h" });
  assert.match(String(createdOut), /Created scheduled task/);
  const listOut = await schedTool.execute({ action: "list" });
  assert.match(String(listOut), /Ping/);
  const jobId = jobs[0].id;
  await schedTool.execute({ action: "pause", id: jobId });
  assert.equal(svc.get(jobId).enabled, false);
  await schedTool.execute({ action: "delete", id: jobId });
  assert.equal(svc.list().length, 0);

  const delivered = [];
  const fakeGw = {
    listPublicChannels: () => [{ id: "ch1", kind: "telegram", name: "Main", running: true, allowedChatIds: ["111"] }],
    deliverToChannel: async (ch, chat, msg) => {
      if (chat !== "111") return { ok: false, error: "not allowlisted" };
      delivered.push({ ch, chat, msg });
      return { ok: true, messageId: "m1" };
    },
  };
  const [sendTool] = createGatewayTools({ projectRoot: scratch, getGateway: () => fakeGw });
  const traversal = await sendTool.execute({ text: "x", attachment_paths: ["../outside.txt"] });
  assert.match(String(traversal), /rejected/i);
  const okSend = await sendTool.execute({ text: "See report", attachment_paths: ["report.txt"] });
  assert.match(String(okSend), /Message sent to ch1:111/);
  assert.equal(delivered[0].msg.attachments.length, 1);
});

test("daemon-lock & daemon-installer: single owner lock, stale reclaim, and dry-run generators", async () => {
  const scratch = await mkdirScratch("nexus-lock-");
  const first = await acquireDaemonLock("gateway", { owner: "desktop", dir: scratch });
  assert.equal(first.acquired, true);
  assert.equal((await inspectDaemonLock("gateway", scratch))?.pid, process.pid);
  await first.handle.release();
  assert.equal(await inspectDaemonLock("gateway", scratch), null);

  // Stale dead PID gets reclaimed
  await fs.writeFile(path.join(scratch, "scheduler.lock.json"), JSON.stringify({ name: "scheduler", pid: 999999, owner: "dead", startedAt: "2020-01-01" }));
  const reclaimed = await acquireDaemonLock("scheduler", { owner: "new", dir: scratch });
  assert.equal(reclaimed.acquired, true);
  await reclaimed.handle.release();

  const unit = renderSystemdUnit({ kind: "gateway", nodePath: "/usr/bin/node", workingDir: "/opt/nexus" });
  assert.match(unit, /\[Service\]/);
  assert.match(unit, /gateway-daemon\.mjs/);

  const plist = renderLaunchdPlist({ kind: "scheduler", nodePath: "/usr/bin/node", workingDir: "/opt/nexus", homeDir: "/Users/me" });
  assert.match(plist, /com\.nexus\.scheduler/);

  const win = renderWindowsTaskArgs({ kind: "gateway", nodePath: "C:\\node.exe", workingDir: "C:\\nexus" });
  assert.equal(win.command, "schtasks");
  assert.equal(win.taskName, "Nexus-Gateway");

  const dry = await installDaemonService({ kind: "gateway", platform: "linux", homeDir: scratch, workingDir: scratch }, { dryRun: true });
  assert.equal(dry.ok, true);
  assert.match(dry.command, /systemctl --user/);
});
