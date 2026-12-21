// Scheduled jobs engine + run queue tests (dist-electron/scheduled-jobs-service.js,
// run-queue.js). Uses an in-memory store + injectable clock and executor — no
// network, no Electron, no real state file.
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";
import { RunQueue, RunQueueCancelledError } from "../dist-electron/run-queue.js";
import { ScheduledJobsService, RunQueueCancelledError as ReexportedCancel } from "../dist-electron/scheduled-jobs-service.js";
import { setRunUnattended, requestCommandApproval, setApprovalNotifier } from "../dist-electron/approval-service.js";

function memoryStore(initial = []) {
  let jobs = structuredClone(initial);
  let saves = 0;
  return {
    store: {
      load: async () => structuredClone(jobs),
      save: async (next) => {
        jobs = structuredClone(next);
        saves += 1;
      },
    },
    get jobs() { return structuredClone(jobs); },
    get saves() { return saves; },
  };
}

function makeJob(overrides = {}) {
  return {
    name: "Nightly sweep",
    prompt: "Run tests and summarize failures.",
    cron: "* * * * *",
    mode: "auto",
    projectId: "proj-1",
    projectRoot: "C:\\repo",
    ...overrides,
  };
}

function makeService(options = {}) {
  const clock = { value: options.start ?? new Date(2026, 0, 1, 8, 0, 0) };
  const mem = options.memory ?? memoryStore(options.initialJobs ?? []);
  const runs = [];
  const changes = [];
  const finished = [];
  const cancelledSessionIds = [];
  const executor = options.executor ?? (async (job, context) => {
    runs.push({ job, context });
    context.onSessionCreated?.(`sess-${runs.length}`);
    return { sessionId: `sess-${runs.length}`, response: `ran ${job.name}`, verification: "passed" };
  });
  const service = new ScheduledJobsService({
    store: mem.store,
    executor,
    now: () => clock.value,
    tickIntervalMs: 60_000,
    cancelActiveRun: (sessionId) => cancelledSessionIds.push(sessionId),
    onChanged: (jobs) => changes.push(jobs),
    onRunFinished: (job, run) => finished.push({ job, run }),
  });
  return { service, mem, clock, runs, changes, finished, cancelledSessionIds };
}

// ── RunQueue ────────────────────────────────────────────────────────────────

test("run queue: sequential FIFO execution, failures do not block the next task", async () => {
  const events = [];
  const queue = new RunQueue({ concurrency: 1, onEvent: (event) => events.push(event.type) });
  const order = [];
  const p1 = queue.enqueue({ id: "a", run: async () => { order.push("a"); await new Promise((r) => setTimeout(r, 15)); return 1; } });
  const p2 = queue.enqueue({ id: "b", run: async () => { order.push("b"); return 2; } });
  const p3 = queue.enqueue({ id: "c", run: async () => { order.push("c"); throw new Error("boom"); } });
  const p4 = queue.enqueue({ id: "d", run: async () => { order.push("d"); return 4; } });
  assert.equal(queue.queuedCount, 3);
  assert.equal(queue.activeCount, 1);
  assert.equal(await p1, 1);
  assert.equal(await p2, 2);
  await assert.rejects(p3, /boom/);
  assert.equal(await p4, 4);
  assert.deepEqual(order, ["a", "b", "c", "d"]);
  await queue.idle();
  assert.equal(queue.activeCount, 0);
  assert.ok(events.includes("failed"));
  // Settled ids are released and reusable.
  assert.equal(await queue.enqueue({ id: "a", run: async () => 9 }), 9);
});

test("run queue: duplicate active ids are rejected", async () => {
  const queue = new RunQueue();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = queue.enqueue({ id: "same", run: async () => { await gate; return "first"; } });
  await assert.rejects(queue.enqueue({ id: "same", run: async () => "second" }), /already queued or running/);
  release();
  assert.equal(await first, "first");
});

test("run queue: cancel queued rejects without running; cancel running aborts signal", async () => {
  const queue = new RunQueue();
  const ran = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = queue.enqueue({ id: "first", run: async ({ signal }) => { ran.push("first"); await gate; return signal.aborted ? "aborted" : "ok"; } });
  const second = queue.enqueue({ id: "second", run: async () => { ran.push("second"); return "second"; } });
  assert.equal(queue.cancel("second"), true);
  await assert.rejects(second, RunQueueCancelledError);
  assert.equal(queue.cancel("first"), true);
  release();
  await assert.rejects(first, RunQueueCancelledError);
  await queue.idle();
  assert.deepEqual(ran, ["first"]);
  assert.equal(queue.cancel("missing"), false);
});

// ── ScheduledJobsService ────────────────────────────────────────────────────

test("scheduler: create validates inputs and computes nextRunAt", async () => {
  const { service, clock } = makeService();
  await service.ready();
  await assert.rejects(service.create({ ...makeJob(), name: "  " }), /name is required/i);
  await assert.rejects(service.create({ ...makeJob(), prompt: "" }), /prompt is required/i);
  await assert.rejects(service.create({ ...makeJob(), cron: "not a cron" }), /3|5|Invalid/i);
  await assert.rejects(service.create({ ...makeJob(), cron: "0 0 30 2 *" }), /never fires/i);
  await assert.rejects(service.create({ ...makeJob(), target: "code", projectId: "", projectRoot: "" }), /workspace/i);

  const created = await service.create(makeJob({ cron: "0 9 * * *" }));
  assert.match(created.id, /^schedjob_/);
  assert.equal(created.enabled, true);
  assert.equal(created.mode, "auto");
  assert.equal(created.nextRunAt, new Date(2026, 0, 1, 9, 0, 0).toISOString());
  assert.equal(created.runCount, 0);
  assert.deepEqual(created.runs, []);
  assert.equal(service.list().length, 1);

  const disabled = await service.create(makeJob({ name: "Paused", cron: "0 9 * * *", enabled: false }));
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.nextRunAt, undefined);
  assert.equal(clock.value.toISOString(), new Date(2026, 0, 1, 8, 0, 0).toISOString());
});

test("scheduler: tick runs due jobs, records the session/run and advances nextRunAt", async () => {
  const { service, mem, clock, runs, finished } = makeService();
  await service.ready();
  const job = await service.create(makeJob({ cron: "* * * * *" }));
  assert.equal(job.nextRunAt, new Date(2026, 0, 1, 8, 1, 0).toISOString());

  // Before due time: nothing happens.
  clock.value = new Date(2026, 0, 1, 8, 0, 30);
  assert.equal(await service.tick(), 0);
  await service.waitForIdle();
  assert.equal(runs.length, 0);

  // At due time: one run enqueued, nextRunAt advances immediately.
  clock.value = new Date(2026, 0, 1, 8, 1, 0);
  assert.equal(await service.tick(), 1);
  const during = service.get(job.id);
  assert.equal(during.nextRunAt, new Date(2026, 0, 1, 8, 2, 0).toISOString());
  await service.waitForIdle();
  const after = service.get(job.id);
  assert.equal(after.lastStatus, "success");
  assert.equal(after.lastSessionId, "sess-1");
  assert.equal(after.lastError, undefined);
  assert.equal(after.runCount, 1);
  assert.equal(after.runs.length, 1);
  assert.equal(after.runs[0].status, "success");
  assert.equal(after.runs[0].trigger, "schedule");
  assert.equal(after.runs[0].sessionId, "sess-1");
  assert.equal(after.runs[0].verification, "passed");
  assert.equal(after.runs[0].responsePreview, "ran Nightly sweep");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].context.trigger, "schedule");
  assert.equal(runs[0].job.prompt, "Run tests and summarize failures.");
  assert.equal(finished.length, 1);
  assert.equal(mem.jobs[0].lastStatus, "success");
  assert.ok(mem.saves >= 2);
});

test("scheduler: failed runs are recorded with the error and still advance the schedule", async () => {
  const failing = async () => { throw new Error("provider exploded"); };
  const { service, clock } = makeService({ executor: failing });
  await service.ready();
  const job = await service.create(makeJob({ cron: "*/5 * * * *" }));
  clock.value = new Date(2026, 0, 1, 8, 5, 0);
  assert.equal(await service.tick(), 1);
  await service.waitForIdle();
  const after = service.get(job.id);
  assert.equal(after.lastStatus, "failed");
  assert.equal(after.lastError, "provider exploded");
  assert.equal(after.runs[0].status, "failed");
  assert.equal(after.runs[0].error, "provider exploded");
  assert.equal(after.nextRunAt, new Date(2026, 0, 1, 8, 10, 0).toISOString());
});

test("scheduler: a busy job skips overlapping occurrences instead of stacking runs", async () => {
  let resolveRun;
  let started = 0;
  const executor = (job, context) => {
    started += 1;
    context.onSessionCreated?.("sess-slow");
    return new Promise((resolve) => {
      resolveRun = () => resolve({ sessionId: "sess-slow", response: "slow done", verification: "none" });
    });
  };
  const { service, clock } = makeService({ executor });
  await service.ready();
  const job = await service.create(makeJob({ cron: "* * * * *" }));
  clock.value = new Date(2026, 0, 1, 8, 1, 0);
  assert.equal(await service.tick(), 1);
  assert.equal(service.isBusy(), true);
  assert.equal(service.get(job.id).lastStatus, "running");

  // Next due time while still running: tick advances the schedule, enqueues nothing.
  clock.value = new Date(2026, 0, 1, 8, 2, 0);
  assert.equal(await service.tick(), 0);
  assert.equal(service.get(job.id).nextRunAt, new Date(2026, 0, 1, 8, 3, 0).toISOString());
  assert.equal(started, 1);

  resolveRun();
  await service.waitForIdle();
  const after = service.get(job.id);
  assert.equal(after.lastStatus, "success");
  assert.equal(after.runCount, 1);
  assert.equal(after.runs.length, 1);
  assert.equal(after.nextRunAt, new Date(2026, 0, 1, 8, 3, 0).toISOString());
});

test("scheduler: runNow works on disabled jobs; refuses while already running", async () => {
  let release;
  const executor = (job, context) => {
    context.onSessionCreated?.("sess-manual");
    return new Promise((resolve) => { release = () => resolve({ sessionId: "sess-manual", response: "manual done" }); });
  };
  const { service } = makeService({ executor });
  await service.ready();
  const job = await service.create(makeJob({ enabled: false }));
  assert.equal(job.nextRunAt, undefined);
  const summary = service.runNow(job.id);
  assert.deepEqual({ ...summary, runId: "ignored" }, { queued: true, runId: "ignored" });
  assert.throws(() => service.runNow(job.id), /already running or queued/);
  await new Promise((resolve) => setTimeout(resolve, 5));
  release();
  await service.waitForIdle();
  const after = service.get(job.id);
  assert.equal(after.lastStatus, "success");
  assert.equal(after.runs[0].trigger, "manual");
  assert.equal(after.nextRunAt, undefined, "manual run does not schedule a disabled job");
  await assert.rejects(async () => service.runNow("missing-id"), /not found/);
});

test("scheduler: cancelJob aborts a running job and cancels its active session commands", async () => {
  const executor = (job, context) => new Promise((resolve, reject) => {
    context.onSessionCreated?.("sess-cancel");
    context.signal.addEventListener("abort", () => {
      reject(Object.assign(new Error("cancelled"), { name: "RunCancelledError" }));
    });
  });
  const { service, cancelledSessionIds } = makeService({ executor });
  await service.ready();
  const job = await service.create(makeJob());
  service.runNow(job.id);
  // Let the queue start the task.
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(service.cancelJob(job.id), true);
  assert.deepEqual(cancelledSessionIds, ["sess-cancel"]);
  await service.waitForIdle();
  const after = service.get(job.id);
  assert.equal(after.lastStatus, "cancelled");
  assert.equal(after.lastError, "Run cancelled.");
  assert.equal(after.runs[0].status, "cancelled");
  assert.equal(service.cancelJob(job.id), false);
});

test("scheduler: update validates atomically, toggling recomputes nextRunAt, optional fields clear", async () => {
  const { service, clock, mem } = makeService();
  await service.ready();
  const job = await service.create(makeJob({ cron: "0 9 * * *", providerId: "prov-1", model: "m1" }));
  const original = service.get(job.id);

  await assert.rejects(service.update(job.id, { cron: "bad cron" }), /Invalid|5/);
  assert.equal(service.get(job.id).cron, "0 9 * * *", "rejected patch leaves the job untouched");
  assert.equal(service.get(job.id).nextRunAt, original.nextRunAt);

  const paused = await service.update(job.id, { enabled: false });
  assert.equal(paused.enabled, false);
  assert.equal(paused.nextRunAt, undefined);

  clock.value = new Date(2026, 0, 1, 12, 34, 0);
  const resumed = await service.update(job.id, { enabled: true });
  assert.equal(resumed.enabled, true);
  assert.equal(resumed.nextRunAt, new Date(2026, 0, 2, 9, 0, 0).toISOString());

  const cleared = await service.update(job.id, { providerId: "", model: "" });
  assert.equal(cleared.providerId, undefined);
  assert.equal(cleared.model, undefined);

  await assert.rejects(service.update(job.id, { projectId: "", projectRoot: "" }), /workspace/i);
  const unchanged = service.get(job.id);
  assert.equal(unchanged.projectId, "proj-1");
  assert.equal(mem.jobs[0].cron, "0 9 * * *");
});

test("scheduler: remove deletes a job; missing jobs return false", async () => {
  const { service } = makeService();
  await service.ready();
  const job = await service.create(makeJob());
  assert.equal(await service.remove(job.id), true);
  assert.equal(service.list().length, 0);
  assert.equal(await service.remove(job.id), false);
});

test("scheduler: start() loads persisted jobs, repairs stale 'running' and skips missed catch-up", async () => {
  const start = new Date(2026, 0, 1, 8, 0, 0);
  const stale = {
    id: "schedjob_stale",
    name: "Interrupted",
    prompt: "do work",
    cron: "0 9 * * *",
    enabled: true,
    mode: "auto",
    projectId: "proj-1",
    createdAt: "2025-12-31T00:00:00.000Z",
    updatedAt: "2025-12-31T00:00:00.000Z",
    lastStatus: "running",
    lastRunAt: new Date(2026, 0, 1, 7, 0, 0).toISOString(),
    nextRunAt: new Date(2026, 0, 1, 8, 30, 0).toISOString(),
    runCount: 3,
    runs: [],
  };
  const overdue = {
    ...stale,
    id: "schedjob_overdue",
    name: "Missed while closed",
    lastStatus: "success",
    nextRunAt: new Date(2025, 11, 31, 9, 0, 0).toISOString(),
  };
  const { service, mem, runs, clock } = makeService({ initialJobs: [stale, overdue], start });
  await service.start();
  try {
    const repaired = service.get("schedjob_stale");
    assert.equal(repaired.lastStatus, "failed");
    assert.equal(repaired.lastError, "Run interrupted by app restart.");
    const missed = service.get("schedjob_overdue");
    const expected = new Date(2026, 0, 1, 9, 0, 0).toISOString();
    assert.equal(missed.nextRunAt, expected, "missed occurrence rolls forward to the next future slot");
    assert.equal(missed.lastStatus, "success");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(runs.length, 0, "no catch-up runs are executed on startup");
    assert.equal(mem.jobs.find((j) => j.id === "schedjob_stale").lastStatus, "failed");
  } finally {
    service.stop({ cancelRunning: true });
  }
  void clock;
});

test("scheduler: run history is capped at 20, runCount keeps climbing", async () => {
  const { service } = makeService();
  await service.ready();
  const job = await service.create(makeJob());
  for (let i = 0; i < 23; i++) {
    service.runNow(job.id);
    await service.waitForIdle();
  }
  const after = service.get(job.id);
  assert.equal(after.runCount, 23);
  assert.equal(after.runs.length, 20);
  assert.equal(after.lastStatus, "success");
});

test("scheduler: emits change notifications and persists snapshots through the injected store", async () => {
  const { service, mem, changes } = makeService();
  await service.ready();
  const job = await service.create(makeJob());
  assert.ok(changes.length >= 1);
  assert.equal(changes.at(-1).length, 1);
  service.runNow(job.id);
  await service.waitForIdle();
  const persisted = mem.jobs[0];
  assert.equal(persisted.id, job.id);
  assert.equal(persisted.runCount, 1);
  assert.equal(persisted.runs.length, 1);
  assert.equal(ReexportedCancel, RunQueueCancelledError);
});

test("store: scheduled jobs persist in nexus-state.json and sessions carry origin", async () => {
  const scratch = await mkdirScratch("nexus-sched-store-");
  const previousAppData = process.env.APPDATA;
  process.env.APPDATA = scratch;
  try {
    const store = await import("../dist-electron/store.js");
    const job = {
      id: "schedjob_persist",
      name: "Persisted",
      prompt: "hello",
      cron: "0 9 * * *",
      enabled: true,
      mode: "auto",
      projectId: "proj-x",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-02T09:00:00.000Z",
      runCount: 0,
      runs: [],
    };
    await store.saveScheduledJobs([job]);
    const loaded = await store.listScheduledJobs();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].name, "Persisted");
    const onDisk = JSON.parse(await fs.readFile(path.join(scratch, "nexus", "nexus-state.json"), "utf8"));
    assert.equal(onDisk.scheduledJobs[0].id, "schedjob_persist");

    const project = await store.upsertProject({ name: "Sched", root: path.join(scratch, "repo") });
    const session = await store.createSession(project.id, "⏰ Test run", "scheduler");
    assert.equal(session.origin, "scheduler");
    const reloaded = await store.getSession(project.id, session.id);
    assert.equal(reloaded.origin, "scheduler");
  } finally {
    if (previousAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previousAppData;
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test("approval policy: unattended runs deny immediately even with a notifier attached", async () => {
  const notified = [];
  setApprovalNotifier((request) => notified.push(request));
  const saved = process.env.NEXUS_APPROVAL;
  try {
    delete process.env.NEXUS_APPROVAL;
    setRunUnattended("run-unattended", true);
    const decision = await requestCommandApproval({
      runId: "run-unattended",
      command: "npm install",
      cwd: ".",
      reason: "test",
    });
    assert.equal(decision, "deny");
    assert.equal(notified.length, 0, "must not prompt a UI nobody is watching");
    setRunUnattended("run-unattended", false);
  } finally {
    setApprovalNotifier(null);
    if (saved === undefined) delete process.env.NEXUS_APPROVAL;
    else process.env.NEXUS_APPROVAL = saved;
  }

  // NEXUS_APPROVAL=allow opts unattended runs into session approval.
  setApprovalNotifier(() => { throw new Error("should not notify"); });
  try {
    process.env.NEXUS_APPROVAL = "allow";
    setRunUnattended("run-allow", true);
    assert.equal(await requestCommandApproval({ runId: "run-allow", command: "npm ci", cwd: ".", reason: "test" }), "session");
    setRunUnattended("run-allow", false);
  } finally {
    setApprovalNotifier(null);
    if (saved === undefined) delete process.env.NEXUS_APPROVAL;
    else process.env.NEXUS_APPROVAL = saved;
  }
});

test("scheduler: corrupted persisted cron never crashes start()/tick()", async () => {
  const bad = {
    id: "schedjob_bad",
    name: "Broken",
    prompt: "do work",
    cron: "not a cron",
    enabled: true,
    mode: "auto",
    projectId: "proj-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    runCount: 0,
    runs: [],
  };
  const { service, runs } = makeService({ initialJobs: [bad] });
  await service.start();
  try {
    assert.equal(await service.tick(), 0);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(runs.length, 0);
    assert.equal(service.list().length, 1);
    assert.equal(service.get("schedjob_bad").nextRunAt, undefined);
  } finally {
    service.stop({ cancelRunning: true });
  }
});

test("scheduler: home targets need no workspace; code targets require one; switching clears project fields", async () => {
  const { service } = makeService();
  await service.ready();
  const home = await service.create({ name: "Morning brief", prompt: "Summarize the news", cron: "0 9 * * *", target: "home" });
  assert.equal(home.target, "home");
  assert.equal(home.projectId, undefined);
  assert.equal(home.projectRoot, undefined);
  assert.equal(home.nextRunAt, new Date(2026, 0, 1, 9, 0, 0).toISOString());

  await assert.rejects(
    service.create({ name: "Code job", prompt: "Run tests", cron: "0 9 * * *", target: "code" }),
    /workspace/i,
  );
  const code = await service.create({
    name: "Code job", prompt: "Run tests", cron: "0 9 * * *", target: "code", projectId: "proj-1", projectRoot: "C:\repo",
  });
  assert.equal(code.target, "code");
  assert.equal(code.projectId, "proj-1");

  const switchedHome = await service.update(code.id, { target: "home" });
  assert.equal(switchedHome.target, "home");
  assert.equal(switchedHome.projectId, undefined);
  assert.equal(switchedHome.projectRoot, undefined);

  await assert.rejects(service.update(code.id, { target: "code" }), /workspace/i);
  assert.equal(service.get(code.id).target, "home", "rejected switch leaves the job untouched");
  const switchedCode = await service.update(code.id, { target: "code", projectId: "proj-1", projectRoot: "C:\repo" });
  assert.equal(switchedCode.target, "code");
  assert.equal(switchedCode.projectId, "proj-1");
});
