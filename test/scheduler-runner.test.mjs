// Scheduled job executor tests (electron/scheduled-runner.ts) with fully
// injected fakes — no network, no real store, no Electron. Also runs the
// headless daemon CLI for its no-network paths.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirScratch } from "./helpers/scratch.mjs";

const execFileAsync = promisify(execFile);
const TEST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const { createScheduledJobExecutor } = await import("../dist-electron/scheduled-runner.js");

function makeJob(overrides = {}) {
  return {
    id: "schedjob_1",
    name: "Nightly sweep",
    prompt: "Run the tests and report failures.",
    cron: "0 9 * * *",
    enabled: true,
    mode: "auto",
    projectId: "proj-1",
    projectRoot: "C:\\repo",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    runCount: 0,
    runs: [],
    ...overrides,
  };
}

function makeHarness(overrides = {}) {
  const record = {
    appended: [],
    sessions: [],
    updates: [],
    backendOptions: [],
    runOptions: [],
    unattended: [],
    events: [],
    beginRuns: [],
    endRuns: [],
    projectUpdates: [],
    upserted: [],
    checkpoints: [],
    pushedCheckpoints: [],
    homeCreated: [],
    homeAppended: [],
    homeUpdated: [],
    homeMemoryUpdates: [],
  };
  const project = {
    id: "proj-1",
    name: "Repo",
    root: "C:\\repo",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    memory: "project memory",
    facts: "project facts",
    sessions: [],
  };
  const provider = { id: "prov-1", label: "Test Provider", provider: "openai", apiKey: "sk-test", models: ["test-model"] };
  const deps = {
    listProviders: async () => [provider],
    listProjects: async () => [project],
    upsertProject: async (input) => {
      record.upserted.push(input);
      return { ...project, id: "proj-new", name: input.name, root: input.root, memory: "", facts: "" };
    },
    createSession: async (projectId, title, origin) => {
      const session = { id: "sess-1", title, origin, projectId, memory: "", messages: [] };
      record.sessions.push({ projectId, title, origin, session });
      return session;
    },
    appendSessionMessages: async (projectId, sessionId, messages) => {
      record.appended.push({ projectId, sessionId, messages });
    },
    updateSession: async (projectId, sessionId, patch) => {
      record.updates.push({ projectId, sessionId, patch });
      return { id: sessionId, ...patch };
    },
    updateProjectFacts: async (projectId, mutate) => {
      record.projectUpdates.push({ projectId, mutate });
    },
    getAppSettings: async () => ({}),
    getAgentBackend: async (proj, options) => {
      record.backendOptions.push({ proj, options });
      return { backend: { id: "fake-backend" }, workspace: proj.root };
    },
    runProjectAgent: async (options) => {
      record.runOptions.push(options);
      options.onEvent({ type: "thinking", text: "checking", timestamp: "2026-01-01T09:00:00.000Z" });
      options.onEvent({ type: "tool", text: "Run tests", timestamp: "2026-01-01T09:00:01.000Z" });
      options.onEvent({ type: "token", text: "partial" });
      options.onEvent({ type: "assistant", text: "final text" });
      return {
        response: "All tests pass.",
        verification: "passed",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0.01 },
        context: { usedTokens: 15, contextWindow: 1000, compactionThreshold: 800, estimated: false },
        memoryEntry: "Task: tests | Result: passed",
      };
    },
    beginCommandRun: (runId) => record.beginRuns.push(runId),
    endCommandRun: (runId) => record.endRuns.push(runId),
    isCommandRunCancelled: () => false,
    setRunUnattended: (runId, value) => record.unattended.push({ runId, value }),
    createWorkspaceCheckpoint: async (root, checkpointId) => {
      record.checkpoints.push({ root, checkpointId });
      return checkpointId;
    },
    pushCheckpoint: async (projectId, sessionId, root, checkpointId) => {
      record.pushedCheckpoints.push({ projectId, sessionId, root, checkpointId });
    },
    ensureHomeDir: async () => "C:/Users/me/Documents/Nexus",
    createHomeSession: async (title) => {
      const session = { id: "home-sess-1", title, messages: [], memory: "" };
      record.homeCreated.push({ title, session });
      return session;
    },
    appendHomeSessionMessages: async (sessionId, messages) => {
      record.homeAppended.push({ sessionId, messages });
    },
    updateHomeSession: async (sessionId, patch) => {
      record.homeUpdated.push({ sessionId, patch });
      return { id: sessionId, ...patch };
    },
    getHomeMemory: async () => "home memory",
    mutateHomeMemory: async (mutate) => {
      const next = mutate("## Remembered Facts\n- existing");
      record.homeMemoryUpdates.push(next);
      return next;
    },
    ...overrides,
  };
  return { deps, record, provider, project };
}

test("scheduled runner: executes a run, persists transcript, tags session origin and resets unattended", async () => {
  const { deps, record } = makeHarness();
  const executor = createScheduledJobExecutor(deps);
  const context = {
    runId: "run-1",
    trigger: "schedule",
    signal: new AbortController().signal,
    onSessionCreated: () => {},
    onEvent: (event) => record.events.push(event),
  };
  const result = await executor(makeJob(), context);

  assert.deepEqual(result, { sessionId: "sess-1", response: "All tests pass.", verification: "passed" });
  assert.equal(record.sessions.length, 1);
  assert.match(record.sessions[0].title, /^⏰ Nightly sweep · /);
  assert.equal(record.sessions[0].origin, "scheduler");
  assert.deepEqual(record.beginRuns, ["sess-1"]);
  assert.deepEqual(record.endRuns, ["sess-1"]);

  // Unattended flag is set before the run and cleared afterwards (finally).
  assert.deepEqual(record.unattended, [
    { runId: "sess-1", value: true },
    { runId: "sess-1", value: false },
  ]);

  // Backend policy follows the job mode.
  assert.equal(record.backendOptions.length, 1);
  assert.equal(record.backendOptions[0].options.readOnly, false);
  assert.equal(record.backendOptions[0].options.fullAccess, false);
  assert.equal(record.backendOptions[0].options.editPolicy, "auto");
  assert.equal(record.backendOptions[0].options.runId, "sess-1");

  // runProjectAgent receives the job prompt, provider/model, memory and an
  // unattended-safe question handler.
  assert.equal(record.runOptions.length, 1);
  const runOptions = record.runOptions[0];
  assert.equal(runOptions.projectRoot, "C:\\repo");
  assert.equal(runOptions.request, "Run the tests and report failures.");
  assert.equal(runOptions.mode, "auto");
  assert.equal(runOptions.taskKind, "code");
  assert.equal(runOptions.skillsMode, "code");
  assert.deepEqual(runOptions.history, []);
  assert.equal(runOptions.settings.provider.id, "prov-1");
  assert.equal(runOptions.settings.model, "test-model");
  assert.equal(runOptions.memory.projectMemory, "project memory");
  assert.equal(runOptions.memory.facts, "project facts");
  assert.equal(await runOptions.onUserQuestion([{ header: "h", question: "q", options: [] }]), null);

  // The task prompt is persisted as the user turn, then the thinking burst
  // collapses into one row and tool + final assistant rows persist with usage/context.
  assert.equal(record.appended.length, 2);
  assert.equal(record.appended[0].projectId, "proj-1");
  assert.equal(record.appended[0].sessionId, "sess-1");
  assert.equal(record.appended[0].messages[0].role, "user");
  assert.equal(record.appended[0].messages[0].text, "Run the tests and report failures.");
  const rows = record.appended[1].messages;
  assert.equal(rows[0].kind, "thinking");
  assert.equal(rows[0].text, "checking");
  assert.equal(rows[1].kind, "tool");
  assert.equal(rows[1].text, "Run tests");
  const final = rows.at(-1);
  assert.equal(final.role, "assistant");
  assert.equal(final.text, "All tests pass.");
  assert.equal(final.usage.totalTokens, 15);
  assert.equal(final.context.usedTokens, 15);
  assert.equal(rows.some((row) => row.kind === "token"), false, "streaming token deltas are never persisted");

  // Session memory pointer is rolled forward and the undo checkpoint is pushed.
  assert.equal(record.updates.length, 1);
  assert.equal(record.updates[0].patch.memory, "Task: tests | Result: passed");
  assert.equal(record.checkpoints.length, 1);
  assert.match(record.checkpoints[0].checkpointId, /^cp_/);
  assert.equal(record.checkpoints[0].root, "C:\\repo");
  assert.equal(record.pushedCheckpoints.length, 1);
  assert.equal(record.pushedCheckpoints[0].projectId, "proj-1");
  assert.equal(record.pushedCheckpoints[0].sessionId, "sess-1");
  assert.equal(record.pushedCheckpoints[0].checkpointId, record.checkpoints[0].checkpointId);
  // Live events were relayed to the caller.
  assert.ok(record.events.some((event) => event.type === "tool"));
});

test("scheduled runner: maps job modes to backend policy and honours global editPolicy", async () => {
  // plan → read-only, no workspace checkpoint (nothing can be mutated)
  {
    const { deps, record } = makeHarness();
    await createScheduledJobExecutor(deps)(makeJob({ mode: "plan" }), { runId: "r", trigger: "manual", signal: new AbortController().signal });
    assert.equal(record.backendOptions[0].options.readOnly, true);
    assert.equal(record.checkpoints.length, 0);
    assert.equal(record.pushedCheckpoints.length, 0);
  }
  // full → fullAccess true, editPolicy auto
  {
    const { deps, record } = makeHarness();
    await createScheduledJobExecutor(deps)(makeJob({ mode: "full" }), { runId: "r", trigger: "manual", signal: new AbortController().signal });
    assert.equal(record.backendOptions[0].options.fullAccess, true);
    assert.equal(record.backendOptions[0].options.editPolicy, "auto");
  }
  // ask → editPolicy ask
  {
    const { deps, record } = makeHarness();
    await createScheduledJobExecutor(deps)(makeJob({ mode: "ask" }), { runId: "r", trigger: "manual", signal: new AbortController().signal });
    assert.equal(record.backendOptions[0].options.editPolicy, "ask");
  }
  // Global editPolicy=ask applies to auto-mode scheduled jobs too.
  {
    const { deps, record } = makeHarness({ getAppSettings: async () => ({ editPolicy: "ask" }) });
    await createScheduledJobExecutor(deps)(makeJob({ mode: "auto" }), { runId: "r", trigger: "manual", signal: new AbortController().signal });
    assert.equal(record.backendOptions[0].options.editPolicy, "ask");
  }
});

test("scheduled runner: explicit model override wins; project resolved by root registers a workspace", async () => {
  const { deps, record } = makeHarness({
    listProjects: async () => [],
    listProviders: async () => [{ id: "p", label: "P", provider: "openai", apiKey: "k", models: ["default-model"] }],
  });
  const executor = createScheduledJobExecutor(deps);
  await executor(makeJob({ projectId: undefined, projectRoot: "D:\\other-repo", model: "override-model" }), {
    runId: "r",
    trigger: "schedule",
    signal: new AbortController().signal,
  });
  assert.equal(record.upserted.length, 1);
  assert.equal(record.upserted[0].root, "D:\\other-repo");
  assert.equal(record.sessions[0].projectId, "proj-new");
  assert.equal(record.runOptions[0].settings.model, "override-model");
});

test("scheduled runner: failure persists an error row, resets unattended state and rethrows", async () => {
  const { deps, record } = makeHarness({
    runProjectAgent: async () => { throw new Error("provider down"); },
  });
  const executor = createScheduledJobExecutor(deps);
  await assert.rejects(
    () => executor(makeJob(), { runId: "r", trigger: "manual", signal: new AbortController().signal }),
    /provider down/,
  );
  const rows = record.appended[1].messages;
  const errorRow = rows.at(-1);
  assert.equal(errorRow.role, "event");
  assert.equal(errorRow.kind, "error");
  assert.match(errorRow.text, /Scheduled run failed: provider down/);
  assert.deepEqual(record.unattended.at(-1), { runId: "sess-1", value: false });
  assert.deepEqual(record.endRuns, ["sess-1"]);
  assert.equal(record.pushedCheckpoints.length, 0, "failed runs do not push an undo checkpoint onto the session stack");
});

test("scheduled runner: checkpoint creation failures are non-fatal", async () => {
  const { deps, record } = makeHarness({
    createWorkspaceCheckpoint: async () => { throw new Error("git unavailable"); },
  });
  const result = await createScheduledJobExecutor(deps)(makeJob(), {
    runId: "r",
    trigger: "manual",
    signal: new AbortController().signal,
  });
  assert.equal(result.response, "All tests pass.");
  assert.equal(record.backendOptions.length, 1);
  assert.equal(record.pushedCheckpoints.length, 0);
});

test("scheduled runner: cancellation persists a stop row and rethrows the cancellation error", async () => {
  const controller = new AbortController();
  const { deps, record } = makeHarness({
    runProjectAgent: async (options) => {
      controller.abort();
      assert.equal(options.isCancelled(), true);
      throw Object.assign(new Error("cancelled"), { name: "RunCancelledError" });
    },
    isCommandRunCancelled: () => controller.signal.aborted,
  });
  const executor = createScheduledJobExecutor(deps);
  await assert.rejects(
    () => executor(makeJob(), { runId: "r", trigger: "manual", signal: controller.signal }),
    (error) => error.name === "RunCancelledError",
  );
  const rows = record.appended[1].messages;
  assert.match(rows.at(-1).text, /cancelled/i);
  assert.equal(record.unattended.at(-1).value, false);
  assert.deepEqual(record.endRuns, ["sess-1"]);
});

test("scheduled runner: missing provider or workspace fails clearly before creating a session", async () => {
  const savedKey = process.env.NEXUS_API_KEY;
  const savedOpenAiKey = process.env.OPENAI_API_KEY;
  try {
    delete process.env.NEXUS_API_KEY;
    delete process.env.OPENAI_API_KEY;
    {
      const { deps, record } = makeHarness({ listProviders: async () => [] });
      await assert.rejects(
        () => createScheduledJobExecutor(deps)(makeJob(), { runId: "r", trigger: "manual", signal: new AbortController().signal }),
        /no configured provider/i,
      );
      assert.equal(record.sessions.length, 0);
    }
    {
      const { deps } = makeHarness();
      await assert.rejects(
        () => createScheduledJobExecutor(deps)(makeJob({ target: "code", projectId: undefined, projectRoot: undefined }), {
          runId: "r",
          trigger: "manual",
          signal: new AbortController().signal,
        }),
        /no workspace/i,
      );
    }
    {
      // Env key fallback for headless/daemon runs (no usable stored provider).
      process.env.NEXUS_API_KEY = "env-key";
      process.env.NEXUS_MODEL = "env-model";
      const { deps, record } = makeHarness({ listProviders: async () => [] });
      await createScheduledJobExecutor(deps)(makeJob(), { runId: "r", trigger: "manual", signal: new AbortController().signal });
      assert.equal(record.runOptions[0].settings.provider.id, "headless");
      assert.equal(record.runOptions[0].settings.provider.apiKey, "env-key");
      assert.equal(record.runOptions[0].settings.model, "env-model");
    }
  } finally {
    if (savedKey === undefined) delete process.env.NEXUS_API_KEY;
    else process.env.NEXUS_API_KEY = savedKey;
    if (savedOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedOpenAiKey;
    delete process.env.NEXUS_MODEL;
  }
});

test("scheduler daemon CLI: --help / --list / --once work against a scratch APPDATA without network", async () => {
  const scratch = await mkdirScratch("nexus-sched-daemon-");
  const env = { ...process.env, APPDATA: scratch };
  try {
    const help = await execFileAsync(process.execPath, ["scripts/scheduler-daemon.mjs", "--help"], { cwd: TEST_ROOT, env, timeout: 60_000 });
    assert.match(help.stdout, /--once/);
    assert.match(help.stdout, /--list/);

    const list = await execFileAsync(process.execPath, ["scripts/scheduler-daemon.mjs", "--list"], { cwd: TEST_ROOT, env, timeout: 60_000 });
    assert.match(list.stdout, /No scheduled tasks stored/);

    const once = await execFileAsync(process.execPath, ["scripts/scheduler-daemon.mjs", "--once"], { cwd: TEST_ROOT, env, timeout: 60_000 });
    assert.match(once.stdout, /enqueued 0 due job/);
  } finally {
    const fs = await import("node:fs/promises");
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test("scheduled runner: home target runs in the Home assistant workspace without any code project", async () => {
  const { deps, record } = makeHarness();
  const result = await createScheduledJobExecutor(deps)(
    makeJob({ target: "home", projectId: undefined, projectRoot: undefined, name: "Morning brief", prompt: "Summarize today's news." }),
    { runId: "r", trigger: "schedule", signal: new AbortController().signal },
  );
  assert.equal(result.sessionId, "home-sess-1");
  assert.equal(result.response, "All tests pass.");
  assert.equal(result.verification, "passed");
  assert.equal(record.homeCreated.length, 1);
  assert.match(record.homeCreated[0].title, /^⏰ Morning brief · /);
  assert.equal(record.sessions.length, 0, "no code session/project is created for Home jobs");
  assert.equal(record.upserted.length, 0);
  assert.equal(record.checkpoints.length, 0, "Home runs do not create workspace checkpoints");

  assert.equal(record.homeAppended.length, 2);
  assert.equal(record.homeAppended[0].sessionId, "home-sess-1");
  assert.equal(record.homeAppended[0].messages[0].role, "user");
  assert.equal(record.homeAppended[0].messages[0].text, "Summarize today's news.");
  const rows = record.homeAppended[1].messages;
  assert.equal(rows[0].kind, "thinking");
  assert.equal(rows.at(-1).role, "assistant");
  assert.equal(rows.at(-1).text, "All tests pass.");

  assert.equal(record.backendOptions.length, 1);
  assert.equal(record.backendOptions[0].proj.id, "home");
  assert.equal(record.backendOptions[0].proj.root, "C:/Users/me/Documents/Nexus");
  assert.equal(record.backendOptions[0].options.readOnly, false);
  assert.equal(record.backendOptions[0].options.editPolicy, "auto");
  assert.equal(record.backendOptions[0].options.runId, "home-sess-1");

  const runOptions = record.runOptions[0];
  assert.equal(runOptions.projectRoot, "C:/Users/me/Documents/Nexus");
  assert.equal(runOptions.taskKind, "general");
  assert.equal(runOptions.skillsMode, "home");
  assert.equal(runOptions.mode, "auto");
  assert.equal(runOptions.request, "Summarize today's news.");
  assert.equal(runOptions.memory.projectMemory, "home memory");
  assert.deepEqual(runOptions.history, []);
  assert.equal(typeof runOptions.onHomeMemoryUpdate, "function");
  assert.equal(typeof runOptions.onMemoryCandidates, "function");
  assert.equal(await runOptions.onUserQuestion([]), null);

  assert.deepEqual(record.unattended, [
    { runId: "home-sess-1", value: true },
    { runId: "home-sess-1", value: false },
  ]);
  assert.deepEqual(record.beginRuns, ["home-sess-1"]);
  assert.deepEqual(record.endRuns, ["home-sess-1"]);
  assert.equal(record.homeUpdated.length, 1);
  assert.equal(record.homeUpdated[0].patch.memory, "Task: tests | Result: passed");

  // Home memory candidates from the agent are applied through the shared mutate queue.
  await runOptions.onMemoryCandidates([{ fact: "User prefers concise briefings", category: "preference" }]);
  assert.equal(record.homeMemoryUpdates.length, 1);
  assert.match(record.homeMemoryUpdates[0], /User prefers concise briefings/);
});
