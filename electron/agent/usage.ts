// Usage accounting for streamed agent runs.
// Extracted verbatim from agent-service.ts; no behavior change.

import type { AgentUsage } from "../agent-types.js";
import { StreamUsageTracker } from "../context-service.js";
import { calculateAgentUsage } from "../subagent-service.js";

// Invocation-level usage objects come from the protocol adapters via the
// agent loop's "usage" event; StreamUsageTracker sums them across model
// invocations, never overwriting with the latest one.
export class UsageAccumulator {
  private tracker = new StreamUsageTracker();
  private extraInputTokens = 0;
  private extraOutputTokens = 0;
  private extraKnownCostUsd: number | null = null;
  private supervisorInputTokens = 0;
  private supervisorOutputTokens = 0;
  private supervisorKnownCostUsd: number | null = null;
  private supervisorModelName?: string;

  noteUsage(usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number } | null) {
    this.tracker.noteUsage(usage);
  }

  /** Largest single model-call input seen so far — the live context size. */
  get observedInputTokens(): number {
    return this.tracker.lastObservedInputTokens;
  }

  resetObservedContext() {
    this.tracker.resetObservedContext();
  }

  get hasObservedInputTokens(): boolean {
    return this.tracker.sawExactInput && this.tracker.lastObservedInputTokens > 0;
  }

  /** Sum of exact input totals across all model invocations in this run. */
  get cumulativeInputTokens(): number {
    return this.tracker.inputTokens;
  }

  // Prompt-cache totals across the run (see StreamUsageTracker) — the
  // hover-card cache hit rate divides these by the exact input total.
  get cacheReadTokens(): number {
    return this.tracker.cacheReadTokens;
  }

  get cacheCreationTokens(): number {
    return this.tracker.cacheCreationTokens;
  }

  addSubagent(usage?: AgentUsage) {
    if (!usage) return;
    // Subagent input/output are complete invocation totals, so they are added
    // directly on top of the parent run's own usage.
    this.tracker.addTotals(usage.inputTokens || 0, usage.outputTokens || 0);
  }

  /**
   * Accumulate complete usage from another model role (such as the Supervisor
   * orchestrator or a model-overridden subagent) using its own pre-calculated
   * cost rather than pricing its tokens at the worker's rate.
   */
  addModelUsage(usage: AgentUsage | undefined, role: "supervisor" | "subagent", modelLabel?: string) {
    if (!usage) return;
    const input = usage.inputTokens || 0;
    const output = usage.outputTokens || 0;
    this.extraInputTokens += input;
    this.extraOutputTokens += output;
    if (typeof usage.estimatedCost === "number" && Number.isFinite(usage.estimatedCost)) {
      this.extraKnownCostUsd = (this.extraKnownCostUsd ?? 0) + usage.estimatedCost;
    }
    if (role === "supervisor") {
      this.supervisorInputTokens += input;
      this.supervisorOutputTokens += output;
      if (modelLabel) this.supervisorModelName = modelLabel;
      if (typeof usage.estimatedCost === "number" && Number.isFinite(usage.estimatedCost)) {
        this.supervisorKnownCostUsd = (this.supervisorKnownCostUsd ?? 0) + usage.estimatedCost;
      }
    }
  }

  finalize(modelName: string, fallbackInputEstimate = 0, fallbackOutputEstimate = 0): AgentUsage {
    const workerInput = this.tracker.inputTokens;
    const workerOutput = this.tracker.outputTokens;
    const sawExactInput = this.tracker.sawExactInput;
    const sawExactOutput = this.tracker.sawExactOutput;
    const finalWorkerInput = !sawExactInput && workerInput === 0 && fallbackInputEstimate > 0 ? fallbackInputEstimate : workerInput;
    const finalWorkerOutput = !sawExactOutput && workerOutput === 0 && fallbackOutputEstimate > 0 ? fallbackOutputEstimate : workerOutput;
    const cacheReadTokens = this.tracker.cacheReadTokens;
    const cacheCreationTokens = this.tracker.cacheCreationTokens;
    const workerUsage = calculateAgentUsage(finalWorkerInput, finalWorkerOutput, modelName, cacheReadTokens, cacheCreationTokens);

    const combinedInput = finalWorkerInput + this.extraInputTokens;
    const combinedOutput = finalWorkerOutput + this.extraOutputTokens;
    let combinedCost: number | null = workerUsage.estimatedCost;
    if (this.extraKnownCostUsd != null) {
      combinedCost = (combinedCost ?? 0) + this.extraKnownCostUsd;
    }

    const usage: AgentUsage = {
      inputTokens: combinedInput,
      outputTokens: combinedOutput,
      totalTokens: combinedInput + combinedOutput,
      estimatedCost: combinedCost != null ? Number(combinedCost.toFixed(6)) : null,
    };
    // Provider-reported prompt-cache totals (only meaningful alongside exact
    // input totals); omitted entirely when the provider reports none, so old
    // persisted sessions stay shape-compatible.
    if (cacheReadTokens > 0 || cacheCreationTokens > 0) {
      usage.cacheReadTokens = cacheReadTokens;
      usage.cacheCreationTokens = cacheCreationTokens;
    }
    if (this.supervisorInputTokens + this.supervisorOutputTokens > 0) {
      usage.supervisorTokens = this.supervisorInputTokens + this.supervisorOutputTokens;
      usage.supervisorCost = this.supervisorKnownCostUsd != null ? Number(this.supervisorKnownCostUsd.toFixed(6)) : null;
      if (this.supervisorModelName) usage.supervisorModel = this.supervisorModelName;
    }
    return usage;
  }
}
