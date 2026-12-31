import type { AgentEvent, AgentMode, AgentTaskKind, AgentUsage, PlanItem, SupervisorRunConfig } from "../agent-types.js";
import type { ChatClient } from "../agentcore/llm/types.js";
import { createChatClient, type ClientFactoryOptions, type ClientProviderConfig } from "../agentcore/llm/factory.js";
import type { AppSettings, ProviderConfig } from "../store.js";
import { calculateAgentUsage } from "../subagent-service.js";
import type { TaskComplexity } from "../task-routing.js";
import type { UsageAccumulator } from "./usage.js";

const MAX_SUPERVISOR_UNSTICK_CALLS = 2;

export function resolveSupervisorRunConfig(
  appSettings: Pick<AppSettings, "supervisorEnabled" | "supervisorProviderId" | "supervisorModel" | "supervisorEffort" | "supervisorTrigger"> | undefined,
  providers: ProviderConfig[],
): SupervisorRunConfig | undefined {
  if (!appSettings?.supervisorEnabled) return undefined;
  const providerId = appSettings.supervisorProviderId?.trim();
  const modelName = appSettings.supervisorModel?.trim();
  if (!providerId || !modelName) return undefined;

  const provider = providers.find((p) => p.id === providerId && p.enabled !== false);
  if (!provider) return undefined;

  if (Array.isArray(provider.supervisorModels) && !provider.supervisorModels.includes(modelName)) {
    return undefined;
  }

  const hasCredential =
    Boolean(provider.apiKey?.trim()) ||
    provider.provider === "ollama" ||
    provider.provider === "custom" ||
    Boolean(provider.baseUrl?.trim());
  if (!hasCredential) return undefined;

  return {
    enabled: true,
    provider: {
      id: provider.id,
      label: provider.label,
      provider: provider.provider,
      apiKey: provider.apiKey,
      baseUrl: provider.baseUrl,
      models: provider.models,
      modelEndpoints: provider.modelEndpoints,
      modelEfforts: provider.modelEfforts,
      modelContextWindows: provider.modelContextWindows,
      modelMaxOutputs: provider.modelMaxOutputs,
    },
    modelName,
    effort: appSettings.supervisorEffort?.trim() || undefined,
    trigger: appSettings.supervisorTrigger === "always" ? "always" : "adaptive",
  };
}

export function shouldActivateSupervisor(input: {
  config?: SupervisorRunConfig;
  mode: AgentMode;
  taskKind: AgentTaskKind;
  effectiveComplexity: TaskComplexity;
  isSimple: boolean;
  expectsDeliverable?: boolean;
}): boolean {
  const { config, mode, taskKind, effectiveComplexity, isSimple, expectsDeliverable } = input;
  if (!config?.enabled) return false;
  if (mode === "plan") return false;
  if (config.trigger === "always") return true;

  if (isSimple) return false;
  if (taskKind === "code") return effectiveComplexity !== "simple";
  return effectiveComplexity !== "simple" || Boolean(expectsDeliverable);
}

function extractFirstJsonObject(text: string): string | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  return candidate.slice(start, end + 1);
}

export function parseSupervisorReviewVerdict(rawText: string): { ok: boolean; issues: string; summary: string } {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return { ok: true, issues: "", summary: "" };

  const jsonSlice = extractFirstJsonObject(trimmed);
  if (jsonSlice) {
    try {
      const parsed = JSON.parse(jsonSlice) as {
        ok?: boolean;
        approved?: boolean;
        verdict?: string;
        issues?: string | string[];
        feedback?: string;
        summary?: string;
      };
      const verdictStr = typeof parsed.verdict === "string" ? parsed.verdict.trim().toLowerCase() : "";
      const explicitOk =
        typeof parsed.ok === "boolean"
          ? parsed.ok
          : typeof parsed.approved === "boolean"
            ? parsed.approved
            : verdictStr
              ? /^(pass|ok|approve|approved|ship)$/.test(verdictStr)
              : undefined;
      const issuesRaw = Array.isArray(parsed.issues)
        ? parsed.issues.map((item) => String(item || "").trim()).filter(Boolean).join("\n- ")
        : typeof parsed.issues === "string"
          ? parsed.issues.trim()
          : typeof parsed.feedback === "string"
            ? parsed.feedback.trim()
            : "";
      const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
      if (typeof explicitOk === "boolean") {
        return {
          ok: explicitOk,
          issues: explicitOk ? "" : issuesRaw || summary || "Supervisor requested improvements.",
          summary,
        };
      }
    } catch {
      // Fall through to heuristic text parsing below.
    }
  }

  if (/^\s*(?:VERDICT:\s*)?(?:PASS|APPROVED|OK|LGTM)\b/i.test(trimmed)) {
    return { ok: true, issues: "", summary: trimmed.slice(0, 300) };
  }
  if (/^\s*(?:VERDICT:\s*)?(?:FAIL|REJECT|ISSUES|REVISE)\b/i.test(trimmed)) {
    const cleaned = trimmed.replace(/^\s*(?:VERDICT:\s*)?(?:FAIL|REJECT|ISSUES|REVISE)\s*[:\-]?\s*/i, "").trim();
    return { ok: false, issues: cleaned || trimmed.slice(0, 800), summary: cleaned.slice(0, 200) };
  }

  return { ok: true, issues: "", summary: trimmed.slice(0, 300) };
}

function parseSupervisorBlueprint(rawText: string): { blueprint: string; initialTodos: PlanItem[] } {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return { blueprint: "", initialTodos: [] };

  const jsonSlice = extractFirstJsonObject(trimmed);
  if (jsonSlice) {
    try {
      const parsed = JSON.parse(jsonSlice) as {
        blueprint?: string;
        architecture?: string;
        approach?: string;
        risks?: string[];
        steps?: Array<string | { content?: string; step?: string }>;
        todos?: Array<string | { content?: string; step?: string }>;
      };
      const rawSteps = Array.isArray(parsed.steps)
        ? parsed.steps
        : Array.isArray(parsed.todos)
          ? parsed.todos
          : [];
      const initialTodos: PlanItem[] = rawSteps
        .map((entry) => (typeof entry === "string" ? entry : entry?.content || entry?.step || ""))
        .map((text) => text.trim())
        .filter(Boolean)
        .slice(0, 8)
        .map((content) => ({ content, status: "pending" as const }));

      const parts: string[] = [];
      const body = (parsed.blueprint || parsed.approach || parsed.architecture || "").trim();
      if (body) parts.push(body);
      if (initialTodos.length > 0) {
        parts.push("Execution Steps:\n" + initialTodos.map((item, idx) => `${idx + 1}. ${item.content}`).join("\n"));
      }
      if (Array.isArray(parsed.risks) && parsed.risks.length > 0) {
        parts.push("Pitfalls to avoid:\n" + parsed.risks.map((r) => `- ${String(r).trim()}`).filter((r) => r.length > 2).join("\n"));
      }
      const blueprint = parts.join("\n\n").trim();
      if (blueprint) return { blueprint, initialTodos };
    } catch {
      // Fall back to plain text blueprint.
    }
  }

  return { blueprint: trimmed.slice(0, 2400), initialTodos: [] };
}

export type SupervisorOrchestratorOptions = {
  config: SupervisorRunConfig;
  usage: Pick<UsageAccumulator, "addModelUsage">;
  emit: (type: AgentEvent["type"], text: string, items?: PlanItem[]) => void;
  signal?: AbortSignal;
  isCancelled: () => boolean;
  createClient?: (config: ClientProviderConfig, modelName: string, options?: ClientFactoryOptions) => Promise<ChatClient>;
};

export type SupervisorOrchestrator = ReturnType<typeof createSupervisorOrchestrator>;

export function createSupervisorOrchestrator(opts: SupervisorOrchestratorOptions) {
  const { config, usage, emit, signal, isCancelled } = opts;
  const clientFactory = opts.createClient ?? createChatClient;
  let cachedClientPromise: Promise<ChatClient> | null = null;
  let unstickCount = 0;
  let codeReviewCount = 0;
  let homeReviewCount = 0;

  const getClient = async (): Promise<ChatClient> => {
    if (!cachedClientPromise) {
      cachedClientPromise = clientFactory(
        config.provider as ClientProviderConfig,
        config.modelName,
        config.effort ? { reasoningEffort: config.effort } : undefined,
      ).catch((err) => {
        cachedClientPromise = null;
        throw err;
      });
    }
    return cachedClientPromise;
  };

  const invokeSupervisor = async (system: string, userPrompt: string, maxOutputTokens = 1200): Promise<{ text: string; usage?: AgentUsage }> => {
    if (isCancelled() || signal?.aborted) throw new Error("Cancelled");
    const client = await getClient();
    const effectiveMaxOutput = config.effort && config.effort !== "none"
      ? Math.max(maxOutputTokens, 4096)
      : maxOutputTokens;
    const res = await client.complete({
      system,
      messages: [{ role: "user", content: userPrompt }],
      maxOutputTokens: effectiveMaxOutput,
      reasoningEffort: config.effort,
      signal,
    });
    const supervisorUsage = res.usage
      ? calculateAgentUsage(
          res.usage.inputTokens || 0,
          res.usage.outputTokens || 0,
          config.modelName,
          res.usage.cacheReadTokens || 0,
          res.usage.cacheCreationTokens || 0,
        )
      : undefined;
    if (supervisorUsage) {
      usage.addModelUsage(supervisorUsage, "supervisor", config.modelName);
    }
    return { text: res.text || "", usage: supervisorUsage };
  };

  return {
    config,

    async planTask(input: {
      request: string;
      taskKind: AgentTaskKind;
      repoMap?: string;
      deliverableExpectation?: string;
      memorySummary?: string;
    }): Promise<{ blueprint: string; initialTodos: PlanItem[]; used: boolean }> {
      if (isCancelled() || signal?.aborted) return { blueprint: "", initialTodos: [], used: false };
      emit("status", `Supervisor (${config.modelName}): planning architecture & execution blueprint...`);

      const system =
        input.taskKind === "code"
          ? [
              "You are the Lead Architect Supervisor guiding a faster Coding Worker agent.",
              "Do NOT write whole files yourself. Produce a concise, concrete execution blueprint that eliminates wrong turns and wasted tool calls.",
              'Return JSON: {"blueprint": "concise architectural strategy, target files/modules, invariants, verification target", "steps": ["step 1", "step 2", ...], "risks": ["pitfall 1"]}.',
              "Keep steps between 3 and 7 crisp actionable items.",
            ].join("\n")
          : [
              "You are the Lead Orchestrator Supervisor guiding a fast Home Assistant Worker agent.",
              "Produce a tight execution plan specifying structure, research priorities, quality bar, and deliverable layout so the Worker nails the response cleanly.",
              'Return JSON: {"blueprint": "concise structure, key points, visual/document/data expectations", "steps": ["step 1", ...], "risks": ["pitfall 1"]}.',
              "Keep steps between 3 and 6 crisp actionable items.",
            ].join("\n");

      const sections = [
        `User Request:\n${input.request.slice(0, 3500)}`,
        input.deliverableExpectation ? `Expected Output:\n${input.deliverableExpectation}` : "",
        input.repoMap ? `Repository Overview:\n${input.repoMap.slice(0, 3000)}` : "",
        input.memorySummary ? `Relevant Memory:\n${input.memorySummary.slice(0, 1200)}` : "",
      ].filter(Boolean);

      try {
        const res = await invokeSupervisor(system, sections.join("\n\n"), 1100);
        const parsed = parseSupervisorBlueprint(res.text);
        if (!parsed.blueprint) return { blueprint: "", initialTodos: [], used: false };
        emit("status", `Supervisor (${config.modelName}): blueprint ready (${parsed.initialTodos.length || "structured"} steps)`);
        return { blueprint: parsed.blueprint, initialTodos: parsed.initialTodos, used: true };
      } catch (err) {
        if (isCancelled() || signal?.aborted) throw err;
        emit("status", `Supervisor planning skipped (${err instanceof Error ? err.message : "fallback to worker"})`);
        return { blueprint: "", initialTodos: [], used: false };
      }
    },

    async unstickWorker(input: {
      request: string;
      taskKind: AgentTaskKind;
      failureSummary: string;
      workerAnswer?: string;
    }): Promise<string | null> {
      if (isCancelled() || signal?.aborted) return null;
      if (unstickCount >= MAX_SUPERVISOR_UNSTICK_CALLS) return null;
      unstickCount += 1;

      emit("status", `Supervisor (${config.modelName}): diagnosing failure & crafting course correction (${unstickCount}/${MAX_SUPERVISOR_UNSTICK_CALLS})...`);
      const system = [
        "You are the Supervisor guiding a Worker agent that hit a failure or failed verification.",
        "Diagnose the root cause cleanly and give direct, actionable recovery steps so the Worker fixes it in the next turn instead of repeating the same mistake.",
        "Be concise (<= 220 words), specific to the error, and state what to check or change first.",
      ].join("\n");

      const prompt = [
        `Original Request:\n${input.request.slice(0, 2000)}`,
        `Failure / Verify Output:\n${input.failureSummary.slice(0, 3500)}`,
        input.workerAnswer ? `Worker's Last Summary:\n${input.workerAnswer.slice(0, 1200)}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      try {
        const res = await invokeSupervisor(system, prompt, 700);
        const guidance = res.text.trim();
        return guidance ? `[SUPERVISOR GUIDANCE — ${config.modelName}]\n${guidance}` : null;
      } catch {
        return null;
      }
    },

    async reviewCodeDiff(input: {
      request: string;
      diff: string;
      workerAnswer: string;
      verificationSummary?: string;
    }): Promise<{ ok: boolean; issues: string }> {
      if (isCancelled() || signal?.aborted) return { ok: true, issues: "" };
      if (codeReviewCount >= 1) return { ok: true, issues: "" };
      codeReviewCount += 1;

      emit("status", `Supervisor (${config.modelName}): reviewing code diff & correctness...`);
      const system = [
        "You are a Staff Engineer Supervisor reviewing a Worker's diff before sign-off.",
        "Approve (ok: true) unless there is a concrete bug, missing requirement from the user request, broken edge case, syntax/type risk, or leftover stub.",
        "Do NOT nitpick formatting or personal style.",
        'Respond strictly with JSON: {"ok": true | false, "issues": "concrete fix instructions if ok=false else empty string", "summary": "brief verdict"}.',
      ].join("\n");

      const prompt = [
        `User Request:\n${input.request.slice(0, 2200)}`,
        input.verificationSummary ? `Checks Run:\n${input.verificationSummary.slice(0, 1200)}` : "",
        `Worker Summary:\n${input.workerAnswer.slice(0, 1500)}`,
        `Git Diff (truncated if large):\n${input.diff.slice(0, 9000)}`,
      ]
        .filter(Boolean)
        .join("\n\n");

      try {
        const res = await invokeSupervisor(system, prompt, 800);
        const verdict = parseSupervisorReviewVerdict(res.text);
        if (verdict.ok) {
          emit("status", `Supervisor (${config.modelName}): code review approved`);
        } else {
          emit("status", `Supervisor (${config.modelName}): requested targeted fixes`);
        }
        return { ok: verdict.ok, issues: verdict.issues };
      } catch {
        return { ok: true, issues: "" };
      }
    },

    async reviewHomeOutcome(input: {
      request: string;
      workerAnswer: string;
      producedFiles: string[];
    }): Promise<{ ok: boolean; feedback: string }> {
      if (isCancelled() || signal?.aborted) return { ok: true, feedback: "" };
      if (homeReviewCount >= 1) return { ok: true, feedback: "" };
      homeReviewCount += 1;

      emit("status", `Supervisor (${config.modelName}): reviewing final deliverable quality...`);
      const system = [
        "You are the Lead Orchestrator Supervisor reviewing the Home Assistant Worker's deliverable before it goes to the user.",
        "Approve (ok: true) if the answer and/or produced files directly, accurately, and completely address the request.",
        "Reject (ok: false) ONLY if key requirements were missed, placeholders remain, requested artifacts were skipped, or clarity/accuracy has a real defect.",
        'Respond strictly with JSON: {"ok": true | false, "issues": "exact concrete improvements needed if ok=false else empty string", "summary": "brief verdict"}.',
      ].join("\n");

      const prompt = [
        `User Request:\n${input.request.slice(0, 2500)}`,
        input.producedFiles.length > 0 ? `Produced Files:\n${input.producedFiles.join("\n")}` : "Produced Files: none",
        `Worker Response:\n${input.workerAnswer.slice(0, 5000)}`,
      ].join("\n\n");

      try {
        const res = await invokeSupervisor(system, prompt, 700);
        const verdict = parseSupervisorReviewVerdict(res.text);
        if (verdict.ok) {
          emit("status", `Supervisor (${config.modelName}): deliverable approved`);
        } else {
          emit("status", `Supervisor (${config.modelName}): requested deliverable refinement`);
        }
        return { ok: verdict.ok, feedback: verdict.issues };
      } catch {
        return { ok: true, feedback: "" };
      }
    },
  };
}
