// Gateway runner tests (electron/gateway/gateway-runner.ts) with injected
// fakes: session reuse, history shaping, transcript persistence, backend
// policy mapping, checkpoints, error/cancel tails, provider/workspace errors.
import test from "node:test";
import assert from "node:assert/strict";
import { createGatewayRunner, buildGatewayHistory } from "../dist-electron/gateway/gateway-runner.js";

function makeProject(overrides = {}) {
  return {
    id: "proj-1",
    name: "Repo",
    root: "C:\\repo",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    memory: "project memory",
    facts: "project facts",
    sessions: [],
    ...overrides,
  };
}

function makeHarness(options = {}) {
  const project = makeProject(options.project);
  const provider = { id: "prov-1", label: "Test Provider", provider: "openai", apiKey: "sk-test", models: ["test-model"] };
  const sessions = new Map();
  let sessionCounter = 0;
  const records = {
    created: [],
    appended: [],
    updated: [],
    backendOptions: [],
    runOptions: [],
    checkpoints: [],
    pushed: [],
    projectUpdates: [],
    upserted: [],
    beginRuns: [],
    endRuns: [],
    sessionEvents: [],
    homeCreated: [],
    homeAppended: [],
    homeUpdated: [],
    homeMemoryUpdates: [],
  };
  const deps = {
    listProviders: async () => options.providers ?? [provider],
    listProjects: async () => (options.projects ?? [project]),
    upsertProject: async (input) => {
      records.upserted.push(input);
      return { ...project, id: "proj-new", name: input.name, root: input.root, memory: "", facts: "" };
    },
    createSession: async (projectId, title, origin) => {
      const session = { id: `sess-${++sessionCounter}`, title, origin, messages: [], memory: "" };
      sessions.set(session.id, session);
      records.created.push({ projectId, title, origin, session });
      return session;
    },
    getSession: async (projectId, sessionId) => {
      if (options.getSession) return options.getSession(projectId, sessionId);
      return sessions.get(sessionId) ?? null;
    },
    appendSessionMessages: async (projectId, sessionId, messages) => {
      const session = sessions.get(sessionId);
      if (session) session.messages.push(...messages);
      records.appended.push({ projectId, sessionId, messages });
    },
    updateSession: async (projectId, sessionId, patch) => {
      records.updated.push({ projectId, sessionId, patch });
      return { id: sessionId, ...patch };
    },
    updateProjectFacts: async (projectId, mutate) => {
      records.projectUpdates.push({ projectId, mutate });
    },
    getAppSettings: async () => options.appSettings ?? {},
    getAgentBackend: async (proj, backendOptions) => {
      records.backendOptions.push({ proj, options: backendOptions });
      return { backend: { id: "fake-backend" }, workspace: proj.root };
    },
    runProjectAgent: async (runOptions) => {
      records.runOptions.push(runOptions);
      runOptions.onEvent({ type: "thinking", text: "checking", timestamp: "2026-01-01T09:00:00.000Z" });
      runOptions.onEvent({ type: "tool", text: "Read file", timestamp: "2026-01-01T09:00:01.000Z" });
      runOptions.onEvent({ type: "token", text: "partial" });
      runOptions.onEvent({ type: "assistant", text: "final" });
      return {
        response: "All good.",
        verification: "passed",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0.01 },
        context: { usedTokens: 15, contextWindow: 1000, compactionThreshold: 800, estimated: false },
        memoryEntry: "Task: chat | Result: good",
      };
    },
    beginCommandRun: (runId) => records.beginRuns.push(runId),
    endCommandRun: (runId) => records.endRuns.push(runId),
    isCommandRunCancelled: () => Boolean(options.cancelled),
    createWorkspaceCheckpoint: async (root, checkpointId) => {
      records.checkpoints.push({ root, checkpointId });
      return checkpointId;
    },
    pushCheckpoint: async (projectId, sessionId, root, checkpointId) => {
      records.pushed.push({ projectId, sessionId, root, checkpointId });
    },
    ensureHomeDir: async () => "C:/Users/me/Documents/Nexus",
    createHomeSession: async (title) => {
      const session = { id: "home-sess-1", title, messages: [], memory: "" };
      sessions.set(session.id, session);
      records.homeCreated.push({ title, session });
      return session;
    },
    getHomeSession: async (sessionId) => {
      if (options.getHomeSession) return options.getHomeSession(sessionId);
      return sessions.get(sessionId) ?? null;
    },
    appendHomeSessionMessages: async (sessionId, messages) => {
      const session = sessions.get(sessionId);
      if (session) session.messages.push(...messages);
      records.homeAppended.push({ sessionId, messages });
    },
    updateHomeSession: async (sessionId, patch) => {
      records.homeUpdated.push({ sessionId, patch });
      return { id: sessionId, ...patch };
    },
    getHomeMemory: async () => "home memory",
    mutateHomeMemory: async (mutate) => {
      const next = mutate("## Remembered Facts\n- existing");
      records.homeMemoryUpdates.push(next);
      return next;
    },
    ...(options.deps || {}),
  };
  return { deps, records, project, provider, sessions };
}

function input(overrides = {}) {
  return {
    channelId: "chan-1",
    channelName: "Test Bot",
    chatId: "111",
    projectId: "proj-1",
    projectRoot: "C:\\repo",
    mode: "auto",
    text: "hello there",
    ...overrides,
  };
}

test("gateway runner: first turn creates a gateway session, persists transcript and pushes a checkpoint", async () => {
  const h = makeHarness();
  const runner = createGatewayRunner(h.deps);
  const controller = new AbortController();
  const sessionEvents = [];
  const result = await runner(input(), {
    signal: controller.signal,
    onSessionCreated: (sessionId) => sessionEvents.push(sessionId),
  });

  assert.equal(result.projectId, "proj-1");
  assert.equal(result.sessionId, "sess-1");
  assert.equal(result.response, "All good.");
  assert.equal(result.verification, "passed");
  assert.equal(result.createdSession, true);
  assert.deepEqual(sessionEvents, ["sess-1"]);
  assert.equal(h.records.created.length, 1);
  assert.equal(h.records.created[0].projectId, "proj-1");
  assert.equal(h.records.created[0].origin, "gateway");
  assert.equal(h.records.created[0].title, "💬 hello there");

  assert.deepEqual(h.records.beginRuns, ["sess-1"]);
  assert.deepEqual(h.records.endRuns, ["sess-1"]);

  assert.equal(h.records.backendOptions.length, 1);
  assert.equal(h.records.backendOptions[0].options.runId, "sess-1");
  assert.equal(h.records.backendOptions[0].options.readOnly, false);
  assert.equal(h.records.backendOptions[0].options.fullAccess, false);
  assert.equal(h.records.backendOptions[0].options.editPolicy, "auto");

  const runOptions = h.records.runOptions[0];
  assert.equal(runOptions.projectRoot, "C:\\repo");
  assert.equal(runOptions.request, "hello there");
  assert.equal(runOptions.mode, "auto");
  assert.equal(runOptions.taskKind, "code");
  assert.equal(runOptions.skillsMode, "code");
  assert.deepEqual(runOptions.history, []);
  assert.equal(runOptions.settings.provider.id, "prov-1");
  assert.equal(runOptions.settings.model, "test-model");
  assert.equal(runOptions.memory.projectMemory, "project memory");
  assert.equal(runOptions.memory.facts, "project facts");
  assert.equal(typeof runOptions.onProjectMemoryUpdate, "function");
  assert.equal(await runOptions.onUserQuestion([]), null);

  // First append = the raw user message; second = transcript rows + assistant.
  assert.equal(h.records.appended.length, 2);
  assert.equal(h.records.appended[0].messages[0].role, "user");
  assert.equal(h.records.appended[0].messages[0].text, "hello there");
  const rows = h.records.appended[1].messages;
  assert.equal(rows[0].kind, "thinking");
  assert.equal(rows[1].kind, "tool");
  const final = rows.at(-1);
  assert.equal(final.role, "assistant");
  assert.equal(final.text, "All good.");
  assert.equal(final.usage.totalTokens, 15);
  assert.equal(final.context.usedTokens, 15);

  assert.equal(h.records.updated.length, 1);
  assert.equal(h.records.updated[0].patch.memory, "Task: chat | Result: good");
  assert.equal(h.records.checkpoints.length, 1);
  assert.deepEqual(h.records.pushed, [{
    projectId: "proj-1",
    sessionId: "sess-1",
    root: "C:\\repo",
    checkpointId: h.records.checkpoints[0].checkpointId,
  }]);
});

test("gateway runner: follow-up turn reuses the session and passes only user/assistant history", async () => {
  const existing = {
    id: "sess-existing",
    title: "Old chat",
    origin: "gateway",
    memory: "session memory",
    messages: [
      { role: "user", text: "hi" },
      { role: "assistant", text: "hello" },
      { role: "event", kind: "tool", text: "Read file" },
      { role: "user", text: "follow-up" },
    ],
  };
  const h = makeHarness({
    getSession: async (_projectId, sessionId) => (sessionId === "sess-existing" ? existing : null),
  });
  const runner = createGatewayRunner(h.deps);
  const result = await runner(input({ sessionId: "sess-existing", text: "third message" }), {
    signal: new AbortController().signal,
  });

  assert.equal(result.sessionId, "sess-existing");
  assert.equal(result.createdSession, false);
  assert.equal(h.records.created.length, 0);
  const runOptions = h.records.runOptions[0];
  assert.deepEqual(runOptions.history, [
    { role: "user", text: "hi" },
    { role: "assistant", text: "hello" },
    { role: "user", text: "follow-up" },
  ]);
  assert.equal(runOptions.memory.sessionMemory, "session memory");
  assert.equal(h.records.appended[0].messages[0].text, "third message");
  assert.equal(h.records.appended[1].messages.at(-1).text, "All good.");
});

test("gateway runner: a stale session id falls back to a fresh session", async () => {
  const h = makeHarness({ getSession: async () => null });
  const runner = createGatewayRunner(h.deps);
  const result = await runner(input({ sessionId: "sess-deleted" }), { signal: new AbortController().signal });
  assert.equal(result.createdSession, true);
  assert.equal(result.sessionId, "sess-1");
  assert.equal(h.records.created.length, 1);
});

test("gateway runner: maps modes to backend policy and honours global editPolicy", async () => {
  {
    const h = makeHarness();
    await createGatewayRunner(h.deps)(input({ mode: "plan" }), { signal: new AbortController().signal });
    assert.equal(h.records.backendOptions[0].options.readOnly, true);
    assert.equal(h.records.checkpoints.length, 0);
    assert.equal(h.records.pushed.length, 0);
  }
  {
    const h = makeHarness();
    await createGatewayRunner(h.deps)(input({ mode: "full" }), { signal: new AbortController().signal });
    assert.equal(h.records.backendOptions[0].options.fullAccess, true);
    assert.equal(h.records.backendOptions[0].options.editPolicy, "auto");
  }
  {
    const h = makeHarness();
    await createGatewayRunner(h.deps)(input({ mode: "ask" }), { signal: new AbortController().signal });
    assert.equal(h.records.backendOptions[0].options.editPolicy, "ask");
  }
  {
    const h = makeHarness({ appSettings: { editPolicy: "ask" } });
    await createGatewayRunner(h.deps)(input({ mode: "auto" }), { signal: new AbortController().signal });
    assert.equal(h.records.backendOptions[0].options.editPolicy, "ask");
  }
});

test("gateway runner: failure persists an error row, ends the command run and rethrows", async () => {
  const h = makeHarness({
    deps: { runProjectAgent: async () => { throw new Error("provider down"); } },
  });
  await assert.rejects(
    () => createGatewayRunner(h.deps)(input(), { signal: new AbortController().signal }),
    /provider down/,
  );
  const rows = h.records.appended[1].messages;
  const errorRow = rows.at(-1);
  assert.equal(errorRow.role, "event");
  assert.equal(errorRow.kind, "error");
  assert.match(errorRow.text, /Channel run failed: provider down/);
  assert.deepEqual(h.records.endRuns, ["sess-1"]);
  assert.equal(h.records.pushed.length, 0);
});

test("gateway runner: cancellation persists a stop row and rethrows", async () => {
  const controller = new AbortController();
  const h = makeHarness({
    deps: {
      runProjectAgent: async (runOptions) => {
        controller.abort();
        assert.equal(runOptions.isCancelled(), true);
        throw Object.assign(new Error("cancelled"), { name: "RunCancelledError" });
      },
    },
  });
  await assert.rejects(
    () => createGatewayRunner(h.deps)(input(), { signal: controller.signal }),
    (error) => error.name === "RunCancelledError",
  );
  const rows = h.records.appended[1].messages;
  assert.match(rows.at(-1).text, /stopped/i);
  assert.deepEqual(h.records.endRuns, ["sess-1"]);
  assert.equal(h.records.pushed.length, 0);
});

test("gateway runner: resolves workspace by root and registers unknown roots; missing provider/workspace fail before session creation", async () => {
  const savedKey = process.env.NEXUS_API_KEY;
  const savedOpenAi = process.env.OPENAI_API_KEY;
  try {
    delete process.env.NEXUS_API_KEY;
    delete process.env.OPENAI_API_KEY;

    {
      const h = makeHarness({ projects: [] });
      const result = await createGatewayRunner(h.deps)(input({ projectId: undefined, projectRoot: "D:\\new-repo", model: "override" }), {
        signal: new AbortController().signal,
      });
      assert.equal(h.records.upserted.length, 1);
      assert.equal(h.records.upserted[0].root, "D:\\new-repo");
      assert.equal(result.projectId, "proj-new");
      assert.equal(h.records.runOptions[0].settings.model, "override");
    }
    {
      const h = makeHarness({ deps: { listProviders: async () => [] } });
      await assert.rejects(
        () => createGatewayRunner(h.deps)(input(), { signal: new AbortController().signal }),
        /no configured provider/i,
      );
      assert.equal(h.records.created.length, 0);
    }
    {
      const h = makeHarness({ projects: [] });
      await assert.rejects(
        () => createGatewayRunner(h.deps)(input({ agentMode: "code", projectId: undefined, projectRoot: undefined }), { signal: new AbortController().signal }),
        /no workspace/i,
      );
    }
    {
      process.env.NEXUS_API_KEY = "env-key";
      process.env.NEXUS_MODEL = "env-model";
      const h = makeHarness({ deps: { listProviders: async () => [] } });
      await createGatewayRunner(h.deps)(input({ providerId: undefined }), { signal: new AbortController().signal });
      assert.equal(h.records.runOptions[0].settings.provider.id, "headless");
      assert.equal(h.records.runOptions[0].settings.model, "env-model");
    }
  } finally {
    if (savedKey === undefined) delete process.env.NEXUS_API_KEY;
    else process.env.NEXUS_API_KEY = savedKey;
    if (savedOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedOpenAi;
    delete process.env.NEXUS_MODEL;
  }
});

test("gateway history builder keeps only user/assistant turns", () => {
  assert.deepEqual(buildGatewayHistory([
    { role: "user", text: "a" },
    { role: "event", text: "tool" },
    { role: "assistant", text: "b" },
    { role: "system", text: "ignored" },
  ]), [{ role: "user", text: "a" }, { role: "assistant", text: "b" }]);
  assert.deepEqual(buildGatewayHistory(undefined), []);
});

test("gateway runner: home mode uses the Home assistant workspace, a Home session and shared Home memory", async () => {
  const h = makeHarness();
  const runner = createGatewayRunner(h.deps);
  const sessionEvents = [];
  const result = await runner(input({ agentMode: "home", projectId: undefined, projectRoot: undefined, text: "plan my week" }), {
    signal: new AbortController().signal,
    onSessionCreated: (sessionId) => sessionEvents.push(sessionId),
  });

  assert.equal(result.projectId, "home");
  assert.equal(result.sessionId, "home-sess-1");
  assert.equal(result.createdSession, true);
  assert.deepEqual(sessionEvents, ["home-sess-1"]);
  assert.equal(h.records.homeCreated.length, 1);
  assert.equal(h.records.homeCreated[0].title, "💬 plan my week");
  assert.equal(h.records.created.length, 0, "no code session is created");
  assert.equal(h.records.checkpoints.length, 0);
  assert.equal(h.records.upserted.length, 0);

  assert.equal(h.records.backendOptions.length, 1);
  assert.equal(h.records.backendOptions[0].proj.id, "home");
  assert.equal(h.records.backendOptions[0].proj.root, "C:/Users/me/Documents/Nexus");
  assert.equal(h.records.backendOptions[0].options.readOnly, false);
  assert.equal(h.records.backendOptions[0].options.editPolicy, "auto");

  const runOptions = h.records.runOptions[0];
  assert.equal(runOptions.taskKind, "general");
  assert.equal(runOptions.skillsMode, "home");
  assert.equal(runOptions.mode, "auto");
  assert.equal(runOptions.projectRoot, "C:/Users/me/Documents/Nexus");
  assert.equal(runOptions.request, "plan my week");
  assert.equal(runOptions.memory.projectMemory, "home memory");
  assert.deepEqual(runOptions.history, []);
  assert.equal(typeof runOptions.onHomeMemoryUpdate, "function");
  assert.equal(await runOptions.onUserQuestion([]), null);

  assert.equal(h.records.homeAppended.length, 2);
  assert.equal(h.records.homeAppended[0].messages[0].role, "user");
  assert.equal(h.records.homeAppended[0].messages[0].text, "plan my week");
  assert.equal(h.records.homeAppended[1].messages.at(-1).role, "assistant");
  assert.equal(h.records.homeAppended[1].messages.at(-1).text, "All good.");
  assert.equal(h.records.homeUpdated[0].patch.memory, "Task: chat | Result: good");
  assert.deepEqual(h.records.beginRuns, ["home-sess-1"]);
  assert.deepEqual(h.records.endRuns, ["home-sess-1"]);

  await runOptions.onMemoryCandidates([{ fact: "User likes Monday planning", category: "preference" }]);
  assert.equal(h.records.homeMemoryUpdates.length, 1);
  assert.match(h.records.homeMemoryUpdates[0], /User likes Monday planning/);
});

test("gateway runner: home follow-up reuses the Home conversation history; stale ids start a fresh chat", async () => {
  const existing = {
    id: "home-existing",
    title: "Old chat",
    memory: "home session memory",
    messages: [
      { role: "user", text: "hi" },
      { role: "assistant", text: "hello" },
      { role: "event", kind: "tool", text: "x" },
    ],
  };
  const h = makeHarness({ getHomeSession: async (sessionId) => (sessionId === "home-existing" ? existing : null) });
  const runner = createGatewayRunner(h.deps);
  const result = await runner(input({ agentMode: "home", projectId: undefined, projectRoot: undefined, sessionId: "home-existing", text: "next" }), {
    signal: new AbortController().signal,
  });
  assert.equal(result.sessionId, "home-existing");
  assert.equal(result.createdSession, false);
  assert.equal(h.records.homeCreated.length, 0);
  assert.deepEqual(h.records.runOptions[0].history, [
    { role: "user", text: "hi" },
    { role: "assistant", text: "hello" },
  ]);
  assert.equal(h.records.runOptions[0].memory.sessionMemory, "home session memory");

  const stale = await runner(input({ agentMode: "home", projectId: undefined, projectRoot: undefined, sessionId: "gone", text: "fresh" }), {
    signal: new AbortController().signal,
  });
  assert.equal(stale.createdSession, true);
  assert.equal(stale.sessionId, "home-sess-1");
});

test("gateway runner: follows active Nexus selected model (defaultProviderId/defaultModel/defaultEffort) in both Home and Code modes", async () => {
  const providers = [
    { id: "prov-first", label: "First", provider: "openai", apiKey: "sk-1", models: ["first-a", "first-b"] },
    { id: "prov-selected", label: "Selected", provider: "anthropic", apiKey: "sk-2", models: ["claude-sonnet", "claude-opus"] },
  ];
  const h = makeHarness({
    providers,
    appSettings: {
      defaultProviderId: "prov-selected",
      defaultModel: "claude-opus",
      defaultEffort: "high",
    },
  });
  const runner = createGatewayRunner(h.deps);

  // Home turn with no channel override uses the active Nexus selection.
  await runner(input({ agentMode: "home", projectId: undefined, projectRoot: undefined, providerId: undefined, model: undefined }), {
    signal: new AbortController().signal,
  });
  assert.equal(h.records.runOptions[0].settings.provider.id, "prov-selected");
  assert.equal(h.records.runOptions[0].settings.model, "claude-opus");
  assert.equal(h.records.runOptions[0].settings.effort, "high");
  assert.deepEqual(h.records.homeUpdated[0].patch.model, { providerId: "prov-selected", model: "claude-opus", effort: "high" });

  // Code turn with no channel override uses the active Nexus selection.
  await runner(input({ agentMode: "code", providerId: undefined, model: undefined }), {
    signal: new AbortController().signal,
  });
  assert.equal(h.records.runOptions[1].settings.provider.id, "prov-selected");
  assert.equal(h.records.runOptions[1].settings.model, "claude-opus");
  assert.equal(h.records.runOptions[1].settings.effort, "high");
  assert.deepEqual(h.records.updated[0].patch.model, { providerId: "prov-selected", model: "claude-opus", effort: "high" });
});

test("gateway runner: explicit channel providerId/model override wins over active Nexus selection", async () => {
  const providers = [
    { id: "prov-first", label: "First", provider: "openai", apiKey: "sk-1", models: ["first-a", "first-b"] },
    { id: "prov-selected", label: "Selected", provider: "anthropic", apiKey: "sk-2", models: ["claude-sonnet", "claude-opus"] },
  ];
  const h = makeHarness({
    providers,
    appSettings: {
      defaultProviderId: "prov-selected",
      defaultModel: "claude-opus",
      defaultEffort: "high",
    },
  });
  const runner = createGatewayRunner(h.deps);

  await runner(input({ agentMode: "home", projectId: undefined, projectRoot: undefined, providerId: "prov-first", model: "first-b" }), {
    signal: new AbortController().signal,
  });
  assert.equal(h.records.runOptions[0].settings.provider.id, "prov-first");
  assert.equal(h.records.runOptions[0].settings.model, "first-b");
  assert.equal(h.records.runOptions[0].settings.effort, undefined);
});

test("gateway runner: falls back to session.model when defaultProviderId is disabled/missing, then to first usable provider", async () => {
  const providers = [
    { id: "prov-first", label: "First", provider: "openai", apiKey: "sk-1", models: ["first-a"] },
    { id: "prov-sess", label: "SessionProv", provider: "google", apiKey: "sk-2", models: ["gemini-2.5-pro", "gemini-2.5-flash"] },
    { id: "prov-off", label: "Disabled", provider: "openai", apiKey: "sk-3", enabled: false, models: ["off-model"] },
  ];
  const existing = {
    id: "home-with-model",
    title: "Existing",
    memory: "",
    model: { providerId: "prov-sess", model: "gemini-2.5-flash", effort: "low" },
    messages: [{ role: "user", text: "hi" }],
  };
  const h = makeHarness({
    providers,
    appSettings: { defaultProviderId: "prov-off", defaultModel: "off-model" },
    getHomeSession: async (id) => (id === "home-with-model" ? existing : null),
  });
  const runner = createGatewayRunner(h.deps);

  // Disabled defaultProviderId falls back gracefully to bound session.model.
  await runner(input({ agentMode: "home", projectId: undefined, projectRoot: undefined, sessionId: "home-with-model", providerId: undefined, model: undefined }), {
    signal: new AbortController().signal,
  });
  assert.equal(h.records.runOptions[0].settings.provider.id, "prov-sess");
  assert.equal(h.records.runOptions[0].settings.model, "gemini-2.5-flash");
  assert.equal(h.records.runOptions[0].settings.effort, "low");

  // With no valid defaultProviderId and no session model, falls back to first usable provider.
  await runner(input({ agentMode: "home", projectId: undefined, projectRoot: undefined, providerId: undefined, model: undefined }), {
    signal: new AbortController().signal,
  });
  assert.equal(h.records.runOptions[1].settings.provider.id, "prov-first");
  assert.equal(h.records.runOptions[1].settings.model, "first-a");
});

test("gateway runner: keyless local providers (ollama and loopback custom baseUrl) are usable; unkeyed remote and disabled ollama are rejected", async () => {
  const providers = [
    { id: "ollama-local", label: "Ollama", provider: "ollama", apiKey: "", models: ["qwen3-coder", "llama3.3"] },
    { id: "lmstudio", label: "LM Studio", provider: "custom", apiKey: "", baseUrl: "http://127.0.0.1:1234/v1", models: ["local-model"] },
    { id: "remote-empty", label: "Remote", provider: "openai", apiKey: "", models: ["gpt-5"] },
    { id: "ollama-off", label: "Ollama Off", provider: "ollama", apiKey: "", enabled: false, models: ["qwen3-coder"] },
  ];
  const h = makeHarness({
    providers,
    appSettings: { defaultProviderId: "ollama-local", defaultModel: "llama3.3" },
  });
  const runner = createGatewayRunner(h.deps);

  // Explicit ollama with empty apiKey works.
  await runner(input({ agentMode: "home", projectId: undefined, projectRoot: undefined, providerId: "ollama-local", model: "qwen3-coder" }), {
    signal: new AbortController().signal,
  });
  assert.equal(h.records.runOptions[0].settings.provider.id, "ollama-local");
  assert.equal(h.records.runOptions[0].settings.model, "qwen3-coder");

  // Default ollama with empty apiKey works.
  await runner(input({ agentMode: "home", projectId: undefined, projectRoot: undefined, providerId: undefined, model: undefined }), {
    signal: new AbortController().signal,
  });
  assert.equal(h.records.runOptions[1].settings.provider.id, "ollama-local");
  assert.equal(h.records.runOptions[1].settings.model, "llama3.3");

  // Explicit loopback custom endpoint with empty apiKey works.
  await runner(input({ agentMode: "home", projectId: undefined, projectRoot: undefined, providerId: "lmstudio", model: "local-model" }), {
    signal: new AbortController().signal,
  });
  assert.equal(h.records.runOptions[2].settings.provider.id, "lmstudio");
  assert.equal(h.records.runOptions[2].settings.model, "local-model");

  // Unkeyed remote provider is still rejected.
  await assert.rejects(
    () => runner(input({ agentMode: "home", projectId: undefined, projectRoot: undefined, providerId: "remote-empty" }), {
      signal: new AbortController().signal,
    }),
    /remote-empty.*missing, disabled, or has no API key/i,
  );

  // Disabled ollama provider is still rejected.
  await assert.rejects(
    () => runner(input({ agentMode: "home", projectId: undefined, projectRoot: undefined, providerId: "ollama-off" }), {
      signal: new AbortController().signal,
    }),
    /ollama-off.*missing, disabled, or has no API key/i,
  );
});

test("gateway runner: extracts inbound files, collects generated/linked artifacts, and deduplicates sent files", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const pathMod = await import("node:path");
  const homeDir = await mkdtemp(pathMod.join(os.tmpdir(), "gw-runner-art-"));
  const chartFile = pathMod.join(homeDir, "chart.png");
  const reportFile = pathMod.join(homeDir, "report.pdf");
  const alreadySentFile = pathMod.join(homeDir, "sent.png");
  await writeFile(chartFile, Buffer.from("png-bytes"));
  await writeFile(reportFile, Buffer.from("pdf-bytes"));
  await writeFile(alreadySentFile, Buffer.from("sent-bytes"));

  const h = makeHarness({
    deps: {
      ensureHomeDir: async () => homeDir,
      runProjectAgent: async (runOptions) => {
        h.records.runOptions.push(runOptions);
        runOptions.onEvent({
          type: "artifact",
          text: "Generated chart",
          artifact: { filename: "chart.png", path: chartFile },
        });
        runOptions.onEvent({
          type: "artifact",
          text: "Already sent",
          artifact: { filename: "sent.png", path: alreadySentFile },
        });
        runOptions.gatewayContext?.onFileSent?.(alreadySentFile);
        return {
          response: "Here are your files: ![Chart](chart.png) and [Report](report.pdf) and ![Sent](sent.png).",
          verification: "passed",
        };
      },
    },
  });

  try {
    const runner = createGatewayRunner(h.deps);
    const result = await runner(
      input({
        agentMode: "home",
        projectId: undefined,
        projectRoot: undefined,
        channelKind: "telegram",
        attachments: [
          {
            kind: "file",
            filename: "data.json",
            mimeType: "application/json",
            dataBase64: Buffer.from('{"ok":true}').toString("base64"),
            size: 11,
          },
          {
            kind: "image",
            filename: "shot.png",
            mimeType: "image/png",
            dataBase64: Buffer.from("img").toString("base64"),
            size: 3,
          },
        ],
      }),
      { signal: new AbortController().signal },
    );

    const runOpts = h.records.runOptions[0];
    assert.equal(runOpts.layoutVisuals, "simple");
    assert.equal(runOpts.gatewayContext.kind, "telegram");
    assert.equal(runOpts.attachmentDocs.length, 1);
    assert.equal(runOpts.attachmentDocs[0].name, "data.json");
    assert.equal(runOpts.attachmentDocs[0].text, '{"ok":true}');
    assert.equal(runOpts.importableAttachments.length, 2);
    assert.equal(runOpts.images.length, 1);

    assert.ok(Array.isArray(result.artifacts));
    const names = result.artifacts.map((a) => a.filename).sort();
    assert.deepEqual(names, ["chart.png", "report.pdf"], "must deduplicate chart.png and exclude already-sent sent.png");
    assert.equal(result.artifacts.find((a) => a.filename === "chart.png")?.kind, "photo");
    assert.equal(result.artifacts.find((a) => a.filename === "report.pdf")?.kind, "document");
  } finally {
    await rm(homeDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
