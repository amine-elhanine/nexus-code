import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Isolate store/trust state before importing modules that touch APPDATA.
const tmpAppData = await fsp.mkdtemp(path.join(os.tmpdir(), "nexus-phase3-"));
process.env.APPDATA = tmpAppData;
process.env.LOCALAPPDATA = tmpAppData;
process.env.HOME = tmpAppData;

const results = [];
async function run(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`  FAIL ${name}:`, err instanceof Error ? err.message : err);
  }
}

console.log("=== Phase 3 Runtime, LLM & Verification Fixes Tests ===");

const { normalizeToolCallArgs, normalizeArgAliases } = await import("../dist-electron/loop-prevention.js");
const { AutonomyBudget } = await import("../dist-electron/agent/autonomy-budget.js");
const { StepBudgetExceededError, runAgentLoop } = await import("../dist-electron/agentcore/loop.js");
const { PROVIDERS, createChatModel } = await import("../dist-electron/providers.js");
const { createChatClient } = await import("../dist-electron/agentcore/llm/factory.js");
const { CompositeAgentBackend, createSkillBackend } = await import("../dist-electron/agentcore/backend.js");
const { computeOutputReserve } = await import("../dist-electron/agent/context-budget.js");
const { pickVerificationCommands } = await import("../dist-electron/task-routing.js");
const { approveWorkspaceConfig } = await import("../dist-electron/workspace-trust.js");
const { sanitizeSchema } = await import("../dist-electron/agentcore/llm/google.js");
const { parseSupervisorReviewVerdict, createSupervisorOrchestrator } = await import("../dist-electron/agent/supervisor-orchestrator.js");
const { createBackgroundTools } = await import("../dist-electron/agent/background-jobs.js");
const { isCommandRunCancelled } = await import("../dist-electron/command-service.js");

await run("1. normalizeToolCallArgs is scoped to filesystem and shell tools only", async () => {
  const root = "C:\\Users\\alice\\project";
  const cronCall = { name: "schedule_cronjob", args: { target: "/Users/alice/project/foo", path: "abc" } };
  normalizeToolCallArgs(cronCall, root);
  assert.equal(cronCall.args.target, "/Users/alice/project/foo");
  assert.equal("file_path" in cronCall.args, false);

  const mcpCall = { name: "mcp__github__get_file", args: { path: "README.md", target: "/Users/alice/project/x" } };
  normalizeToolCallArgs(mcpCall, root);
  assert.equal("file_path" in mcpCall.args, false);
  assert.equal(mcpCall.args.target, "/Users/alice/project/x");

  const readCall = { name: "read_file", args: { filePath: "/Users/alice/project/src/a.ts" } };
  normalizeArgAliases(readCall);
  assert.equal(readCall.args.file_path, "/Users/alice/project/src/a.ts");
  normalizeToolCallArgs(readCall, root);
  assert.equal(readCall.args.file_path, "/src/a.ts");
});

await run("2. read_file pagination hash, AutonomyBudget reset, and StepBudgetExceededError reason", async () => {
  const agentSrc = await fsp.readFile(path.resolve("electron/agent-service.ts"), "utf8");
  assert.ok(agentSrc.includes("offset=${a.offset ?? 0}"), "formatCallArgsDetail must include offset/limit");
  assert.ok(agentSrc.includes("hardPauseReason"), "agent-service must distinguish hard pause reason from budget exhaustion");

  const budget = new AutonomyBudget({ maxSteps: 20, maxNoProgressTurns: 3 });
  budget.recordStep({ toolName: "read_file", argsHash: "Path: a.ts (offset=0, limit=100)", madeProgress: true });
  budget.recordStep({ toolName: "read_file", argsHash: "Path: a.ts (offset=100, limit=100)", madeProgress: true });
  budget.recordStep({ toolName: "read_file", argsHash: "Path: a.ts (offset=200, limit=100)", madeProgress: true });
  budget.recordStep({ toolName: "read_file", argsHash: "Path: a.ts (offset=300, limit=100)", madeProgress: true });
  assert.equal(budget.check().status, "ok");

  const err = new StepBudgetExceededError(12, true, "No-progress circuit breaker triggered");
  assert.equal(err.isHardPause, true);
  assert.equal(err.reason, "No-progress circuit breaker triggered");
  assert.match(err.message, /Step budget paused: No-progress circuit breaker triggered/);
});

await run("3. Home deliverable artifact emission is reachable in mode === 'auto'", async () => {
  const agentSrc = await fsp.readFile(path.resolve("electron/agent-service.ts"), "utf8");
  assert.ok(agentSrc.includes('else if (mode === "auto" && profile.contract !== "home")'), "Code walkthrough branch must not shadow Home deliverables");
  assert.ok(agentSrc.includes('else if (profile.contract === "home" && homeFreshFiles && homeFreshFiles.length > 0)'), "Home deliverable branch must run in auto mode");
});

await run("4. ollama envKey is empty and unknown provider does not leak OPENAI_API_KEY", async () => {
  const ollama = PROVIDERS.find((p) => p.id === "ollama");
  assert.equal(ollama?.envKey, "");

  const prevOpenAi = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-secret-must-not-leak";
  let seenAuth = "";
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    seenAuth = String(init?.headers?.authorization || init?.headers?.Authorization || "");
    return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const client = await createChatModel(
      { id: "plugin_custom", provider: "plugin_custom", label: "Custom Plugin", apiKey: "", baseUrl: "http://127.0.0.1:9999/v1", models: ["m1"], enabled: true },
      "m1",
    );
    await client.complete({ messages: [{ role: "user", content: "hi" }] }).catch(() => {});
    assert.ok(!seenAuth.includes("sk-secret-must-not-leak"), `OPENAI_API_KEY leaked: ${seenAuth}`);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
  }
});

await run("5. bedrock throws explicit deferred error and azure /responses uses Azure headers & URL", async () => {
  await assert.rejects(
    () => createChatClient({ provider: "bedrock", apiKey: "k" }, "claude-3"),
    /deferred/i,
  );

  let seenUrl = "";
  let seenApiKey = "";
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seenUrl = String(url);
    seenApiKey = String(init?.headers?.["api-key"] || "");
    return new Response(
      'data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed","response":{}}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  try {
    const az = await createChatClient(
      {
        provider: "azure",
        baseUrl: "https://my-res.openai.azure.com",
        apiKey: "az-key-123",
        modelEndpoints: { "gpt-5": "responses" },
      },
      "gpt-5",
    );
    await az.complete({ messages: [{ role: "user", content: "hello" }] });
    assert.match(seenUrl, /my-res\.openai\.azure\.com\/openai\/deployments\/gpt-5\/responses/i);
    assert.equal(seenApiKey, "az-key-123");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

await run("6. CompositeAgentBackend preserves mount prefix on ls, glob, and grep", async () => {
  const workDir = await fsp.mkdtemp(path.join(tmpAppData, "ws-"));
  const skillDir = await fsp.mkdtemp(path.join(tmpAppData, "skills-"));
  await fsp.mkdir(path.join(skillDir, "demo"), { recursive: true });
  await fsp.writeFile(path.join(skillDir, "demo", "SKILL.md"), "# Demo\nneedle phrase here\n", "utf8");

  const composite = new CompositeAgentBackend({ rootDir: workDir, id: "test-comp" });
  composite.mount("/global-skills", createSkillBackend({ rootDir: skillDir, id: "gs", readOnly: true }));

  const listed = await composite.ls("/global-skills/demo");
  assert.ok(listed.files.some((f) => f.path === "/global-skills/demo/SKILL.md"), `ls dropped mount prefix: ${JSON.stringify(listed)}`);

  const globbed = await composite.glob("*.md", "/global-skills");
  assert.ok(globbed.files.some((f) => f.path === "/global-skills/demo/SKILL.md"), `glob dropped mount prefix: ${JSON.stringify(globbed)}`);

  const grepped = await composite.grep("needle", "/global-skills");
  assert.ok(grepped.matches.some((m) => m.path === "/global-skills/demo/SKILL.md"), `grep dropped mount prefix: ${JSON.stringify(grepped)}`);
});

await run("7. runAgentLoop marks final answer step event with isFinal: true", async () => {
  const stepEvents = [];
  const fakeClient = {
    async *stream() {
      yield { type: "text", delta: "Final answer." };
      yield { type: "done", text: "Final answer.", toolCalls: [], stopReason: "stop" };
    },
    async complete() {
      return { text: "Final answer.", toolCalls: [], stopReason: "stop" };
    },
  };
  for await (const ev of runAgentLoop({
    client: fakeClient,
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    onEvent: (ev) => {
      if (ev.type === "step") stepEvents.push(ev);
    },
  })) {
    void ev;
  }
  assert.equal(stepEvents.length, 1);
  assert.equal(stepEvents[0].isFinal, true);

  const agentSrc = await fsp.readFile(path.resolve("electron/agent-service.ts"), "utf8");
  assert.ok(agentSrc.includes("if (!event.isFinal && event.messages.length > 2)"), "AgentContextRelaunch must skip final answer step");
});

await run("8. computeOutputReserve adjusts on failover and agent-service updates outputReserve", async () => {
  assert.ok(computeOutputReserve(128_000, 16_384, false) === 16_384);
  assert.ok(computeOutputReserve(8_192, 16_384, true) <= 2_048);
  const agentSrc = await fsp.readFile(path.resolve("electron/agent-service.ts"), "utf8");
  assert.ok(agentSrc.includes("let { compactionThreshold, outputReserve } = contextBudget;"));
  assert.ok(agentSrc.includes("outputReserve = computeOutputReserve(nextWindow, nextMaxOutput, compactModel);"));
});

await run("9. verify-node.ts respects decideHomeVerification passed outcome without overriding via unfinishedHomePlan", async () => {
  const verifySrc = await fsp.readFile(path.resolve("electron/agent/verify-node.ts"), "utf8");
  assert.ok(!verifySrc.includes('if (unfinishedHomePlan) return { verification: "failed" };'));
});

await run("10. pickVerificationCommands reads package.json:nexus.verification when .nexus/verification.json is absent", async () => {
  const projDir = await fsp.mkdtemp(path.join(tmpAppData, "verify-proj-"));
  const cfgObj = { commands: ["npm run verify-custom"] };
  await fsp.writeFile(
    path.join(projDir, "package.json"),
    JSON.stringify({ name: "tmp", nexus: { verification: cfgObj } }),
    "utf8",
  );
  await approveWorkspaceConfig(projDir, "verification", JSON.stringify(cfgObj));
  const cmds = pickVerificationCommands(projDir);
  assert.deepEqual(cmds, ["npm run verify-custom"]);
});

await run("11. mcp.ts serializes concurrent getMcpTools with inFlight lock and activeCalls refcounting", async () => {
  const mcpSrc = await fsp.readFile(path.resolve("electron/agentcore/mcp.ts"), "utf8");
  assert.ok(mcpSrc.includes("inFlight && inFlight.fingerprint === mark"));
  assert.ok(mcpSrc.includes("entry.activeCalls += 1"));
  assert.ok(mcpSrc.includes("const prev = cache;\n  cache = null;") || mcpSrc.includes("const prev = cache;\r\n  cache = null;"));
  assert.ok(mcpSrc.includes("myGen !== cacheGeneration"));
});

await run("12. background-jobs cleans up RunState and accepts pinned command policy", async () => {
  const bgSrc = await fsp.readFile(path.resolve("electron/agent/background-jobs.ts"), "utf8");
  assert.ok(bgSrc.includes("endCommandRun(jobRunId)"));
  assert.ok(bgSrc.includes("endCommandRun(job.jobRunId)"));
  assert.ok(bgSrc.includes("policy: options.policy, policyTrusted: options.policyTrusted"));
  const tools = createBackgroundTools({
    projectRoot: tmpAppData,
    runId: "bg-policy-test",
    requireApproval: false,
    policy: { allow: [], ask: [], deny: ["echo *"] },
    policyTrusted: true,
  });
  const runBg = tools.find((t) => t.name === "run_background");
  assert.ok(runBg);
  assert.equal(isCommandRunCancelled("bg-policy-test"), false);
});

await run("13. Gemini sanitizeSchema handles multi-type arrays and z.array(z.any())", async () => {
  const multi = sanitizeSchema({ type: ["string", "number", "null"], description: "mixed" });
  assert.equal(multi?.type, "STRING");
  assert.equal(multi?.nullable, true);
  assert.equal(Array.isArray(multi?.type), false);

  const anyArr = sanitizeSchema({ type: "array", items: {} });
  assert.equal(anyArr?.type, "ARRAY");
  assert.deepEqual(anyArr?.items, { type: "STRING" });

  const bareArr = sanitizeSchema({ type: "array" });
  assert.equal(bareArr?.type, "ARRAY");
  assert.deepEqual(bareArr?.items, { type: "STRING" });
});

await run("14. Supervisor orchestrator preserves explicit ok:false, clears poisoned client cache, and bumps reasoning maxOutputTokens", async () => {
  const verdict = parseSupervisorReviewVerdict(JSON.stringify({ ok: false, issues: [], summary: "Missing final section" }));
  assert.equal(verdict.ok, false);
  assert.match(verdict.issues, /Missing final section/);

  let attempts = 0;
  let seenMaxOutput = 0;
  const sup = createSupervisorOrchestrator({
    config: { enabled: true, provider: { provider: "openai", apiKey: "k" }, modelName: "o3", effort: "high", trigger: "always" },
    usage: { addModelUsage() {} },
    emit() {},
    isCancelled: () => false,
    createClient: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient init failure");
      return {
        async *stream() {
          yield { type: "text", delta: '{"ok":true}' };
          yield { type: "done", stopReason: "stop" };
        },
        async complete(req) {
          seenMaxOutput = req.maxOutputTokens ?? 0;
          return { text: '{"ok":true}', toolCalls: [], stopReason: "stop" };
        },
      };
    },
  });
  await sup.reviewHomeOutcome({ request: "test", workerAnswer: "ans", producedFiles: [] });
  assert.equal(attempts, 1, "first review fails gracefully on transient init error");
  await sup.reviewCodeDiff({ request: "test", diff: "+line", workerAnswer: "ans" });
  assert.equal(attempts, 2, "rejected client promise must be cleared so subsequent call retries");
  assert.ok(seenMaxOutput >= 4096, `expected maxOutputTokens >= 4096 when effort is active, got ${seenMaxOutput}`);
});

try {
  await fsp.rm(tmpAppData, { recursive: true, force: true });
} catch { /* ignore */ }

const failed = results.filter((r) => !r.ok);
console.log(`\nPhase 3 results: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
