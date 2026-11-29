// Hard & soft autonomy budget guardrails for long-running agent goals.
// Replaces dead Infinity budgets with configurable step caps, USD spend
// caps, and a consecutive no-progress circuit breaker.

import type { AgentMode } from "../agent-types.js";

export type AutonomyBudgetOptions = {
  maxSteps?: number;
  softCostUsd?: number;
  hardCostUsd?: number;
  maxNoProgressTurns?: number;
};

export type AutonomyBudgetCheck = {
  status: "ok" | "soft_warn" | "pause";
  reason?: string;
};

export type AutonomyBudgetSnapshot = {
  stepsUsed: number;
  maxSteps: number;
  estimatedCostUsd: number;
  softCostUsd: number;
  hardCostUsd: number;
  consecutiveNoProgressTurns: number;
  maxNoProgressTurns: number;
};

const DEFAULT_STEPS_BY_MODE: Record<AgentMode, number> = {
  plan: 40,
  ask: 100,
  auto: 180,
  full: 250,
};

export function defaultAutonomyBudgetOptions(mode: AgentMode): Required<AutonomyBudgetOptions> {
  return {
    maxSteps: DEFAULT_STEPS_BY_MODE[mode] ?? 150,
    softCostUsd: 2.0,
    hardCostUsd: 5.0,
    maxNoProgressTurns: 6,
  };
}

export class AutonomyBudget {
  private maxSteps: number;
  private softCostUsd: number;
  private hardCostUsd: number;
  private maxNoProgressTurns: number;

  private stepsUsed = 0;
  private estimatedCostUsd = 0;
  private consecutiveNoProgressTurns = 0;
  private lastSignature = "";
  private softCostWarned = false;
  private softStepWarned = false;

  constructor(options: AutonomyBudgetOptions = {}) {
    this.maxSteps = options.maxSteps ?? 150;
    this.softCostUsd = options.softCostUsd ?? 2.0;
    this.hardCostUsd = options.hardCostUsd ?? 5.0;
    this.maxNoProgressTurns = options.maxNoProgressTurns ?? 6;
  }

  recordStep(input: { toolName: string; argsHash?: string; madeProgress: boolean; costUsd?: number | null }): void {
    this.stepsUsed++;
    if (typeof input.costUsd === "number" && Number.isFinite(input.costUsd) && input.costUsd > 0) {
      this.estimatedCostUsd = input.costUsd;
    }
    const sig = `${input.toolName}::${input.argsHash ?? ""}`;
    if (input.madeProgress && sig !== this.lastSignature) {
      this.consecutiveNoProgressTurns = 0;
    } else if (sig === this.lastSignature || !input.madeProgress) {
      this.consecutiveNoProgressTurns++;
    } else {
      this.consecutiveNoProgressTurns = 0;
    }
    this.lastSignature = sig;
  }

  updateCost(estimatedCostUsd: number | null | undefined): void {
    if (typeof estimatedCostUsd === "number" && Number.isFinite(estimatedCostUsd) && estimatedCostUsd >= 0) {
      this.estimatedCostUsd = Math.max(this.estimatedCostUsd, estimatedCostUsd);
    }
  }

  check(): AutonomyBudgetCheck {
    if (Number.isFinite(this.maxSteps) && this.stepsUsed >= this.maxSteps) {
      return {
        status: "pause",
        reason: `Autonomy step cap reached (${this.stepsUsed}/${this.maxSteps} tool steps).`,
      };
    }
    if (this.hardCostUsd > 0 && Number.isFinite(this.hardCostUsd) && this.estimatedCostUsd >= this.hardCostUsd) {
      return {
        status: "pause",
        reason: `Estimated run cost cap reached ($${this.estimatedCostUsd.toFixed(2)} >= $${this.hardCostUsd.toFixed(2)}).`,
      };
    }
    if (Number.isFinite(this.maxNoProgressTurns) && this.consecutiveNoProgressTurns >= this.maxNoProgressTurns) {
      return {
        status: "pause",
        reason: `No-progress circuit breaker triggered (${this.consecutiveNoProgressTurns} consecutive unproductive steps).`,
      };
    }
    if (!this.softCostWarned && this.softCostUsd > 0 && this.estimatedCostUsd >= this.softCostUsd) {
      this.softCostWarned = true;
      return {
        status: "soft_warn",
        reason: `Estimated spend reached $${this.estimatedCostUsd.toFixed(2)} (soft limit $${this.softCostUsd.toFixed(2)}).`,
      };
    }
    if (!this.softStepWarned && Number.isFinite(this.maxSteps) && this.stepsUsed >= Math.floor(this.maxSteps * 0.8)) {
      this.softStepWarned = true;
      return {
        status: "soft_warn",
        reason: `Used ${this.stepsUsed} of ${this.maxSteps} autonomy steps (80%).`,
      };
    }
    return { status: "ok" };
  }

  extend(extra: { extraSteps?: number; extraCostUsd?: number; resetNoProgress?: boolean } = {}): void {
    if (extra.extraSteps && extra.extraSteps > 0) this.maxSteps += extra.extraSteps;
    if (extra.extraCostUsd && extra.extraCostUsd > 0) this.hardCostUsd += extra.extraCostUsd;
    if (extra.resetNoProgress !== false) this.consecutiveNoProgressTurns = 0;
    this.softStepWarned = false;
  }

  snapshot(): AutonomyBudgetSnapshot {
    return {
      stepsUsed: this.stepsUsed,
      maxSteps: this.maxSteps,
      estimatedCostUsd: this.estimatedCostUsd,
      softCostUsd: this.softCostUsd,
      hardCostUsd: this.hardCostUsd,
      consecutiveNoProgressTurns: this.consecutiveNoProgressTurns,
      maxNoProgressTurns: this.maxNoProgressTurns,
    };
  }
}
