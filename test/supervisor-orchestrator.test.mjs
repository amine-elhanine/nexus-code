import assert from "node:assert/strict";
import {
  resolveSupervisorRunConfig,
  shouldActivateSupervisor,
  parseSupervisorReviewVerdict,
  createSupervisorOrchestrator,
} from "../dist-electron/agent/supervisor-orchestrator.js";
import { UsageAccumulator } from "../dist-electron/agent/usage.js";
import {
  AppSettingsSaveSchema,
  ProviderModelsAddSchema,
  ProviderModelsUpdateSchema,
} from "../dist-electron/ipc/schemas.js";

const providers = [
  {
    id: "anthropic-main",
    label: "Anthropic",
    provider: "anthropic",
    apiKey: "sk-ant-test",
    models: ["claude-opus-4-6", "claude-sonnet-4-6"],
    enabled: true,
  },
  {
    id: "openai-main",
    label: "OpenAI",
    provider: "openai",
    apiKey: "sk-openai-test",
    models: ["gpt-5.4", "gpt-5.4-mini"],
    enabled: true,
  },
  {
    id: "disabled-prov",
    label: "Disabled",
    provider: "openai",
    apiKey: "sk-disabled",
    models: ["gpt-5.4"],
    enabled: false,
  },
];

// 1. resolveSupervisorRunConfig
assert.equal(
  resolveSupervisorRunConfig(
    { supervisorEnabled: false, supervisorProviderId: "anthropic-main", supervisorModel: "claude-opus-4-6" },
    providers,
  ),
  undefined,
  "disabled supervisor resolves to undefined"
);

assert.equal(
  resolveSupervisorRunConfig(
    { supervisorEnabled: true, supervisorProviderId: "disabled-prov", supervisorModel: "gpt-5.4" },
    providers,
  ),
  undefined,
  "disabled provider resolves to undefined"
);

assert.equal(
  resolveSupervisorRunConfig(
    { supervisorEnabled: true, supervisorProviderId: "anthropic-main", supervisorModel: "" },
    providers,
  ),
  undefined,
  "empty model name resolves to undefined"
);

const resolved = resolveSupervisorRunConfig(
  {
    supervisorEnabled: true,
    supervisorProviderId: "anthropic-main",
    supervisorModel: "claude-opus-4-6",
    supervisorEffort: "high",
    supervisorTrigger: "always",
  },
  providers,
);
assert.ok(resolved, "valid supervisor config resolves");
assert.equal(resolved.enabled, true);
assert.equal(resolved.provider.id, "anthropic-main");
assert.equal(resolved.modelName, "claude-opus-4-6");
assert.equal(resolved.effort, "high");
assert.equal(resolved.trigger, "always");

// 2. shouldActivateSupervisor
const adaptiveConfig = resolveSupervisorRunConfig(
  {
    supervisorEnabled: true,
    supervisorProviderId: "anthropic-main",
    supervisorModel: "claude-opus-4-6",
    supervisorTrigger: "adaptive",
  },
  providers,
);
assert.ok(adaptiveConfig);

assert.equal(
  shouldActivateSupervisor({
    config: adaptiveConfig,
    mode: "plan",
    taskKind: "code",
    effectiveComplexity: "complex",
    isSimple: false,
  }),
  false,
  "plan mode never activates supervisor"
);

assert.equal(
  shouldActivateSupervisor({
    config: resolved,
    mode: "plan",
    taskKind: "general",
    effectiveComplexity: "simple",
    isSimple: true,
  }),
  false,
  "plan mode skips supervisor even when trigger=always"
);

assert.equal(
  shouldActivateSupervisor({
    config: adaptiveConfig,
    mode: "auto",
    taskKind: "code",
    effectiveComplexity: "simple",
    isSimple: true,
  }),
  false,
  "adaptive skips simple tasks"
);

assert.equal(
  shouldActivateSupervisor({
    config: adaptiveConfig,
    mode: "auto",
    taskKind: "code",
    effectiveComplexity: "complex",
    isSimple: false,
  }),
  true,
  "adaptive activates on complex Code tasks"
);

assert.equal(
  shouldActivateSupervisor({
    config: adaptiveConfig,
    mode: "auto",
    taskKind: "general",
    effectiveComplexity: "simple",
    isSimple: false,
    expectsDeliverable: false,
  }),
  false,
  "adaptive skips simple Home chat without deliverable"
);

assert.equal(
  shouldActivateSupervisor({
    config: adaptiveConfig,
    mode: "auto",
    taskKind: "general",
    effectiveComplexity: "simple",
    isSimple: false,
    expectsDeliverable: true,
  }),
  true,
  "adaptive activates on deliverable Home tasks"
);

assert.equal(
  shouldActivateSupervisor({
    config: resolved,
    mode: "auto",
    taskKind: "general",
    effectiveComplexity: "simple",
    isSimple: true,
  }),
  true,
  "trigger=always activates on simple non-Plan runs"
);

// 3. parseSupervisorReviewVerdict
assert.deepEqual(
  parseSupervisorReviewVerdict('```json\n{"ok": false, "issues": ["Missing edge test", "Null check needed"]}\n```'),
  { ok: false, issues: "Missing edge test\n- Null check needed", summary: "" }
);
assert.equal(parseSupervisorReviewVerdict('{"ok": true, "summary": "Looks good"}').ok, true);
assert.equal(parseSupervisorReviewVerdict("PASS: Everything verified cleanly.").ok, true);
const plainFail = parseSupervisorReviewVerdict("FAIL: Broken import in router.ts");
assert.equal(plainFail.ok, false);
assert.match(plainFail.issues, /Broken import/);
assert.equal(parseSupervisorReviewVerdict("Unstructured prose comment").ok, true);

// 4. Orchestrator + separate multi-model usage/cost accounting
const usage = new UsageAccumulator();
usage.noteUsage({ inputTokens: 10000, outputTokens: 2000 }); // worker tokens

const mockResponses = [
  JSON.stringify({
    blueprint: "Split parser into lexer and validator.",
    steps: ["Create lexer helper", "Wire validator into route", "Add tests"],
    risks: ["Preserve legacy empty-string fallback"],
  }),
  "Check imported path casing and run build before editing.",
  "Second guidance hint: check zod strict schema keys.",
  JSON.stringify({ ok: false, issues: "Null check missing on optional settings payload." }),
  JSON.stringify({ ok: true, summary: "All requirements met." }),
];
let callIdx = 0;

const events = [];
const orchestrator = createSupervisorOrchestrator({
  config: adaptiveConfig,
  usage,
  emit: (type, text, items) => events.push({ type, text, items }),
  isCancelled: () => false,
  createClient: async (_cfg, model) => ({
    providerId: "anthropic",
    label: "Anthropic",
    model,
    async *stream() {},
    async complete() {
      const text = mockResponses[callIdx++] ?? '{"ok": true}';
      return {
        text,
        toolCalls: [],
        stopReason: "stop",
        usage: { inputTokens: 2000, outputTokens: 500 },
      };
    },
  }),
});

const planResult = await orchestrator.planTask({
  request: "Refactor parser cleanly",
  taskKind: "code",
  repoMap: "src/parser.ts",
});
assert.equal(planResult.used, true);
assert.match(planResult.blueprint, /Split parser into lexer and validator/);
assert.equal(planResult.initialTodos.length, 3);
assert.equal(events.some((e) => /blueprint ready/i.test(e.text)), true);

const unstick1 = await orchestrator.unstickWorker({
  request: "Refactor parser cleanly",
  taskKind: "code",
  failureSummary: "tsc failed on import",
});
assert.match(unstick1 || "", /SUPERVISOR GUIDANCE/);

const unstick2 = await orchestrator.unstickWorker({
  request: "Refactor parser cleanly",
  taskKind: "code",
  failureSummary: "schema test failed",
});
assert.match(unstick2 || "", /strict schema/);

const unstick3 = await orchestrator.unstickWorker({
  request: "Refactor parser cleanly",
  taskKind: "code",
  failureSummary: "third attempt",
});
assert.equal(unstick3, null, "unstickWorker caps at 2 calls per run");

const codeReview = await orchestrator.reviewCodeDiff({
  request: "Refactor parser cleanly",
  diff: "--- a.ts\n+const x = 1;",
  workerAnswer: "Done",
});
assert.equal(codeReview.ok, false);
assert.match(codeReview.issues, /Null check missing/);

const codeReviewSecond = await orchestrator.reviewCodeDiff({
  request: "Refactor parser cleanly",
  diff: "--- a.ts\n+const x = 1;",
  workerAnswer: "Done",
});
assert.equal(codeReviewSecond.ok, true, "reviewCodeDiff caps at 1 call per run");

const homeReview = await orchestrator.reviewHomeOutcome({
  request: "Write executive brief",
  workerAnswer: "Complete brief...",
  producedFiles: ["brief.pdf"],
});
assert.equal(homeReview.ok, true);

// Worker priced at gpt-4o-mini (or gpt-5.4-mini / cheaper model) + Supervisor at claude-opus-4-6
const finalized = usage.finalize("gpt-4o-mini");
assert.equal(finalized.inputTokens, 10000 + 5 * 2000);
assert.equal(finalized.outputTokens, 2000 + 5 * 500);
assert.equal(finalized.totalTokens, finalized.inputTokens + finalized.outputTokens);
assert.equal(finalized.supervisorTokens, 5 * (2000 + 500));
assert.equal(finalized.supervisorModel, "claude-opus-4-6");
assert.ok(typeof finalized.supervisorCost === "number" && finalized.supervisorCost > 0);
assert.ok(typeof finalized.estimatedCost === "number" && finalized.estimatedCost > finalized.supervisorCost);

// 5. Client failure fail-safe behavior
const failingOrchestrator = createSupervisorOrchestrator({
  config: adaptiveConfig,
  usage: new UsageAccumulator(),
  emit: () => {},
  isCancelled: () => false,
  createClient: async () => ({
    providerId: "anthropic",
    label: "Anthropic",
    model: "claude-opus-4-6",
    async *stream() {},
    async complete() {
      throw new Error("network timeout");
    },
  }),
});
const failedPlan = await failingOrchestrator.planTask({ request: "Build feature", taskKind: "code" });
assert.equal(failedPlan.used, false);
assert.equal(failedPlan.blueprint, "");
assert.deepEqual(await failingOrchestrator.reviewCodeDiff({ request: "x", diff: "y", workerAnswer: "z" }), { ok: true, issues: "" });
assert.deepEqual(await failingOrchestrator.reviewHomeOutcome({ request: "x", workerAnswer: "z", producedFiles: [] }), { ok: true, feedback: "" });

// 6. IPC Save Schema validation
const parsedValid = AppSettingsSaveSchema.safeParse({
  supervisorEnabled: true,
  supervisorProviderId: "anthropic-main",
  supervisorModel: "claude-opus-4-6",
  supervisorEffort: "high",
  supervisorTrigger: "adaptive",
});
assert.equal(parsedValid.success, true);

const parsedInvalid = AppSettingsSaveSchema.safeParse({
  supervisorTrigger: "bogus",
});
assert.equal(parsedInvalid.success, false);

// 7. Per-model supervisorModels eligibility + IPC schemas
const scopedProviders = [
  {
    id: "openai-main",
    label: "OpenAI",
    provider: "openai",
    apiKey: "sk-openai-test",
    models: ["gpt-5.4", "gpt-5.4-mini"],
    supervisorModels: ["gpt-5.4"],
    enabled: true,
  },
];
assert.equal(
  resolveSupervisorRunConfig(
    { supervisorEnabled: true, supervisorProviderId: "openai-main", supervisorModel: "gpt-5.4-mini" },
    scopedProviders,
  ),
  undefined,
  "unchecked model must not resolve when supervisorModels array is present"
);
const checkedSup = resolveSupervisorRunConfig(
  { supervisorEnabled: true, supervisorProviderId: "openai-main", supervisorModel: "gpt-5.4" },
  scopedProviders,
);
assert.ok(checkedSup && checkedSup.modelName === "gpt-5.4");

assert.equal(
  ProviderModelsAddSchema.safeParse(["prov_1", ["gpt-5.4"], undefined, true]).success,
  true,
  "ProviderModelsAddSchema accepts undefined efforts + boolean asSupervisor flag"
);
assert.equal(
  ProviderModelsUpdateSchema.safeParse(["prov_1", "gpt-5.4", { supervisor: true }]).success,
  true,
  "ProviderModelsUpdateSchema accepts supervisor flag"
);

console.log("PASS supervisor-orchestrator.test.mjs");
