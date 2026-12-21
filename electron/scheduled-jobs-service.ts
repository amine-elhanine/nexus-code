// Persistent scheduled (cron) agent jobs — Phase 1 of the "always-on Nexus"
// roadmap. Pure Node (no Electron imports): the desktop main process and the
// headless scheduler daemon both drive the same engine.
//
// Design notes:
// - Jobs live in the app store (nexus-state.json) via injected load/save so
//   tests and the daemon use the same persistence contract.
// - Execution goes through RunQueue (one unattended run at a time) and is
//   scheduled BEFORE the run starts: a long run never causes a tight retry
//   loop, and an overdue occurrence is skipped (not stacked) while a job is
//   already in flight.
// - Missed runs while the app was closed are NOT caught up on startup — the
//   next run is simply the next future occurrence. Unattended agent runs can
//   mutate a workspace, so silently replaying them on launch would surprise.
// - Each job keeps a capped run history (newest first) with status, session
//   id, verification and a short response preview for the UI.

import { nextCronOccurrence, parseCronExpression } from "./cron.js";
import { RunQueue, RunQueueCancelledError } from "./run-queue.js";
import { uid } from "./uid.js";
import {
  SCHEDULED_JOB_LIMITS,
  SCHEDULED_JOB_MODES,
  type ScheduledJobInput,
  type ScheduledJobLastStatus,
  type ScheduledJobMode,
  type ScheduledJobPatch,
  type ScheduledJobRecord,
  type ScheduledJobRun,
  type ScheduledJobRunStatus,
  type ScheduledJobTarget,
  type ScheduledJobTrigger,
} from "./scheduled-jobs-types.js";

export type ScheduledJobStore = {
  load: () => Promise<ScheduledJobRecord[]>;
  save: (jobs: ScheduledJobRecord[]) => Promise<void>;
};

export type ScheduledJobExecutionContext = {
  runId: string;
  trigger: ScheduledJobTrigger;
  signal: AbortSignal;
  /** Called by the executor once the run's session exists (for cancel + live events). */
  onSessionCreated?: (sessionId: string) => void;
  /** Optional progress relay (agent events) for a live UI. */
  onEvent?: (event: unknown) => void;
};

export type ScheduledJobExecutionResult = {
  sessionId?: string;
  response?: string;
  verification?: string;
  usage?: unknown;
};

export type ScheduledJobExecutor = (
  job: ScheduledJobRecord,
  context: ScheduledJobExecutionContext,
) => Promise<ScheduledJobExecutionResult>;

export type ScheduledJobsServiceOptions = {
  store: ScheduledJobStore;
  executor: ScheduledJobExecutor;
  now?: () => Date;
  concurrency?: number;
  /** How often the service checks for due jobs. Default 30s. */
  tickIntervalMs?: number;
  /** Abort the executor's active run (e.g. cancelCommandRun + approvals). */
  cancelActiveRun?: (sessionId: string) => void;
  onChanged?: (jobs: ScheduledJobRecord[]) => void;
  onRunFinished?: (job: ScheduledJobRecord, run: ScheduledJobRun) => void;
  onEvent?: (jobId: string, sessionId: string | undefined, event: unknown) => void;
};

export type ScheduledJobSummary = {
  queued: true;
  runId: string;
};

const DEFAULT_TICK_MS = 30_000;

function clone<T>(value: T): T {
  return structuredClone(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCancelError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  const name = (error as { name?: string } | null)?.name;
  return name === "RunQueueCancelledError" || name === "RunCancelledError" || name === "AbortError";
}

function normalizeMode(value: unknown, fallback: ScheduledJobMode = "auto"): ScheduledJobMode {
  return typeof value === "string" && (SCHEDULED_JOB_MODES as readonly string[]).includes(value)
    ? (value as ScheduledJobMode)
    : fallback;
}

function normalizeTarget(value: unknown, fallback: ScheduledJobTarget = "home"): ScheduledJobTarget {
  return value === "home" || value === "code" ? value : fallback;
}

function optionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function validateName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name) throw new Error("Scheduled task name is required.");
  if (name.length > SCHEDULED_JOB_LIMITS.maxName) {
    throw new Error(`Scheduled task name is too long (max ${SCHEDULED_JOB_LIMITS.maxName} characters).`);
  }
  return name;
}

function validatePrompt(value: unknown): string {
  const prompt = typeof value === "string" ? value.trim() : "";
  if (!prompt) throw new Error("Scheduled task prompt is required.");
  if (prompt.length > SCHEDULED_JOB_LIMITS.maxPrompt) {
    throw new Error(`Scheduled task prompt is too long (max ${SCHEDULED_JOB_LIMITS.maxPrompt} characters).`);
  }
  return prompt;
}

function validateCron(value: unknown): string {
  const cron = typeof value === "string" ? value.trim() : "";
  if (!cron) throw new Error("Schedule (cron expression) is required.");
  if (cron.length > SCHEDULED_JOB_LIMITS.maxCron) {
    throw new Error(`Cron expression is too long (max ${SCHEDULED_JOB_LIMITS.maxCron} characters).`);
  }
  const schedule = parseCronExpression(cron);
  // Reject expressions that can never fire (e.g. "0 0 30 2 *").
  if (!nextCronOccurrence(schedule, new Date())) {
    throw new Error("This cron expression never fires (check the day-of-month / month combination).");
  }
  return cron;
}

/** Parse-tolerant next occurrence: a corrupted or hand-edited cron in persisted
 *  state must never crash start()/tick(). Validation happens at create/update. */
function nextOccurrenceSafe(cron: string, from: Date): Date | null {
  try {
    return nextCronOccurrence(cron, from);
  } catch {
    return null;
  }
}

function normalizeStoredJob(raw: unknown): ScheduledJobRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as Record<string, unknown>;
  const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : null;
  const name = typeof entry.name === "string" ? entry.name.slice(0, SCHEDULED_JOB_LIMITS.maxName) : "";
  const prompt = typeof entry.prompt === "string" ? entry.prompt.slice(0, SCHEDULED_JOB_LIMITS.maxPrompt) : "";
  const cron = typeof entry.cron === "string" ? entry.cron.trim().slice(0, SCHEDULED_JOB_LIMITS.maxCron) : "";
  if (!id || !name || !prompt || !cron) return null;
  const createdAt = typeof entry.createdAt === "string" ? entry.createdAt : new Date().toISOString();
  const updatedAt = typeof entry.updatedAt === "string" ? entry.updatedAt : createdAt;
  const lastStatus = typeof entry.lastStatus === "string" && ["success", "failed", "cancelled", "running"].includes(entry.lastStatus)
    ? (entry.lastStatus as ScheduledJobLastStatus)
    : undefined;
  const runs = Array.isArray(entry.runs)
    ? (entry.runs as unknown[]).filter((run): run is ScheduledJobRun => Boolean(run && typeof run === "object")).slice(0, SCHEDULED_JOB_LIMITS.maxRuns)
    : [];
  const projectId = optionalTrimmed(entry.projectId);
  const projectRoot = optionalTrimmed(entry.projectRoot);
  const target = normalizeTarget(entry.target, projectId || projectRoot ? "code" : "home");
  return {
    id,
    name,
    prompt,
    cron,
    enabled: entry.enabled !== false,
    target,
    mode: normalizeMode(entry.mode),
    ...(target === "code" && projectId ? { projectId } : {}),
    ...(target === "code" && projectRoot ? { projectRoot } : {}),
    ...(optionalTrimmed(entry.providerId) ? { providerId: optionalTrimmed(entry.providerId) } : {}),
    ...(optionalTrimmed(entry.model) ? { model: optionalTrimmed(entry.model) } : {}),
    createdAt,
    updatedAt,
    ...(optionalTrimmed(entry.nextRunAt) ? { nextRunAt: optionalTrimmed(entry.nextRunAt) } : {}),
    ...(optionalTrimmed(entry.lastRunAt) ? { lastRunAt: optionalTrimmed(entry.lastRunAt) } : {}),
    ...(lastStatus ? { lastStatus } : {}),
    ...(optionalTrimmed(entry.lastError) ? { lastError: optionalTrimmed(entry.lastError) } : {}),
    ...(optionalTrimmed(entry.lastSessionId) ? { lastSessionId: optionalTrimmed(entry.lastSessionId) } : {}),
    runCount: typeof entry.runCount === "number" && Number.isFinite(entry.runCount) ? Math.max(0, Math.floor(entry.runCount)) : runs.length,
    runs,
  };
}

export class ScheduledJobsService {
  private readonly store: ScheduledJobStore;
  private readonly executor: ScheduledJobExecutor;
  private readonly now: () => Date;
  private readonly tickIntervalMs: number;
  private readonly cancelActiveRun?: (sessionId: string) => void;
  private readonly onChanged?: (jobs: ScheduledJobRecord[]) => void;
  private readonly onRunFinished?: (job: ScheduledJobRecord, run: ScheduledJobRun) => void;
  private readonly onEvent?: (jobId: string, sessionId: string | undefined, event: unknown) => void;
  private readonly queue: RunQueue;
  private readonly active = new Map<string, { runId: string; runFor: string; sessionId?: string }>();
  private jobs: ScheduledJobRecord[] = [];
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(options: ScheduledJobsServiceOptions) {
    this.store = options.store;
    this.executor = options.executor;
    this.now = options.now ?? (() => new Date());
    this.tickIntervalMs = Math.max(1_000, Number(options.tickIntervalMs ?? DEFAULT_TICK_MS) || DEFAULT_TICK_MS);
    this.cancelActiveRun = options.cancelActiveRun;
    this.onChanged = options.onChanged;
    this.onRunFinished = options.onRunFinished;
    this.onEvent = options.onEvent;
    this.queue = new RunQueue({ concurrency: options.concurrency ?? 1 });
  }

  /** Load persisted jobs and start the timer loop. Idempotent. */
  async start(): Promise<void> {
    await this.ensureLoaded();
    if (this.started) return;
    this.started = true;

    const now = this.now();
    let changed = false;
    for (const job of this.jobs) {
      // A "running" status can only mean the previous process died mid-run.
      if (job.lastStatus === "running") {
        job.lastStatus = "failed";
        job.lastError = "Run interrupted by app restart.";
        changed = true;
      }
      if (!job.enabled) continue;
      const next = nextOccurrenceSafe(job.cron, now);
      const nextIso = next ? next.toISOString() : undefined;
      const current = job.nextRunAt ? Date.parse(job.nextRunAt) : Number.NaN;
      // Missing, invalid, or overdue (missed while closed): schedule the next
      // future occurrence instead of replaying missed runs.
      if (!job.nextRunAt || !Number.isFinite(current) || current <= now.getTime()) {
        if (job.nextRunAt !== nextIso) {
          job.nextRunAt = nextIso;
          changed = true;
        }
      }
    }
    if (changed) await this.safePersist();
    this.emitChanged();

    // Run one tick on start so a job that became due during initialization is
    // picked up promptly (the tick re-reads nextRunAt against now()).
    void this.tick().catch((error) => console.error("[scheduler] initial tick failed:", errorMessage(error)));

    this.timer = setInterval(() => {
      void this.tick().catch((error) => console.error("[scheduler] tick failed:", errorMessage(error)));
    }, this.tickIntervalMs);
    this.timer.unref?.();
  }

  /** Stop the timer; optionally cancel queued/running executions. */
  stop(options: { cancelRunning?: boolean } = {}): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.started = false;
    if (options.cancelRunning !== false) {
      for (const [jobId, active] of [...this.active.entries()]) {
        this.queue.cancel(`scheduler:${jobId}`);
        if (active.sessionId) {
          try {
            this.cancelActiveRun?.(active.sessionId);
          } catch { /* best effort */ }
        }
      }
    }
  }

  /** Resolves once no scheduled run is queued or executing. */
  async waitForIdle(): Promise<void> {
    await this.queue.idle();
    await this.persistQueue.catch(() => undefined);
  }

  /** True while any job is queued or executing. */
  isBusy(): boolean {
    return this.active.size > 0;
  }

  /** Wait until persisted jobs have been loaded (call before sync reads). */
  async ready(): Promise<void> {
    await this.ensureLoaded();
  }

  list(): ScheduledJobRecord[] {
    return this.jobs.map(clone).sort((a, b) => {
      const aNext = a.nextRunAt ? Date.parse(a.nextRunAt) : Number.POSITIVE_INFINITY;
      const bNext = b.nextRunAt ? Date.parse(b.nextRunAt) : Number.POSITIVE_INFINITY;
      if (aNext !== bNext) return aNext - bNext;
      return a.createdAt.localeCompare(b.createdAt);
    });
  }

  get(id: string): ScheduledJobRecord | null {
    const job = this.jobs.find((entry) => entry.id === id);
    return job ? clone(job) : null;
  }

  async create(input: ScheduledJobInput): Promise<ScheduledJobRecord> {
    await this.ensureLoaded();
    if (this.jobs.length >= SCHEDULED_JOB_LIMITS.maxJobs) {
      throw new Error(`Scheduled task limit reached (${SCHEDULED_JOB_LIMITS.maxJobs}). Delete one before adding another.`);
    }
    const name = validateName(input?.name);
    const prompt = validatePrompt(input?.prompt);
    const cron = validateCron(input?.cron);
    const projectId = optionalTrimmed(input?.projectId);
    const projectRoot = optionalTrimmed(input?.projectRoot);
    const target = normalizeTarget(input?.target, projectId || projectRoot ? "code" : "home");
    if (target === "code" && !projectId && !projectRoot) {
      throw new Error("A workspace (project) is required for Code scheduled tasks.");
    }
    const now = this.now();
    const timestamp = now.toISOString();
    const enabled = input?.enabled !== false;
    const next = enabled ? nextCronOccurrence(cron, now) : null;
    const job: ScheduledJobRecord = {
      id: uid("schedjob"),
      name,
      prompt,
      cron,
      enabled,
      target,
      mode: normalizeMode(input?.mode),
      ...(target === "code" && projectId ? { projectId } : {}),
      ...(target === "code" && projectRoot ? { projectRoot } : {}),
      ...(optionalTrimmed(input?.providerId) ? { providerId: optionalTrimmed(input?.providerId) } : {}),
      ...(optionalTrimmed(input?.model) ? { model: optionalTrimmed(input?.model) } : {}),
      createdAt: timestamp,
      updatedAt: timestamp,
      ...(next ? { nextRunAt: next.toISOString() } : {}),
      runCount: 0,
      runs: [],
    };
    this.jobs.push(job);
    await this.persist();
    this.emitChanged();
    return clone(job);
  }

  async update(id: string, patch: ScheduledJobPatch): Promise<ScheduledJobRecord> {
    await this.ensureLoaded();
    const index = this.jobs.findIndex((entry) => entry.id === id);
    if (index < 0) throw new Error(`Scheduled task "${id}" not found.`);
    // Validate on a draft so a rejected patch never leaves partial mutations
    // in the live job list.
    const draft = clone(this.jobs[index]);
    const nextPatch = patch && typeof patch === "object" ? patch : {};
    if (nextPatch.name !== undefined) draft.name = validateName(nextPatch.name);
    if (nextPatch.prompt !== undefined) draft.prompt = validatePrompt(nextPatch.prompt);
    let cronChanged = false;
    if (nextPatch.cron !== undefined) {
      draft.cron = validateCron(nextPatch.cron);
      cronChanged = true;
    }
    if (nextPatch.mode !== undefined) draft.mode = normalizeMode(nextPatch.mode, draft.mode);
    if (nextPatch.target !== undefined) draft.target = normalizeTarget(nextPatch.target, draft.target ?? "home");
    let enabledChanged = false;
    if (nextPatch.enabled !== undefined) {
      const enabled = Boolean(nextPatch.enabled);
      if (enabled !== draft.enabled) enabledChanged = true;
      draft.enabled = enabled;
    }
    if (nextPatch.projectId !== undefined) {
      const value = optionalTrimmed(nextPatch.projectId);
      if (value) draft.projectId = value;
      else delete draft.projectId;
    }
    if (nextPatch.projectRoot !== undefined) {
      const value = optionalTrimmed(nextPatch.projectRoot);
      if (value) draft.projectRoot = value;
      else delete draft.projectRoot;
    }
    if (nextPatch.providerId !== undefined) {
      const value = optionalTrimmed(nextPatch.providerId);
      if (value) draft.providerId = value;
      else delete draft.providerId;
    }
    if (nextPatch.model !== undefined) {
      const value = optionalTrimmed(nextPatch.model);
      if (value) draft.model = value;
      else delete draft.model;
    }
    const target = normalizeTarget(draft.target, "home");
    draft.target = target;
    if (target === "home") {
      delete draft.projectId;
      delete draft.projectRoot;
    } else if (!draft.projectId && !draft.projectRoot) {
      throw new Error("A workspace (project) is required for Code scheduled tasks.");
    }
    if (cronChanged || enabledChanged || (draft.enabled && !draft.nextRunAt)) {
      if (draft.enabled) {
        const next = nextCronOccurrence(draft.cron, this.now());
        draft.nextRunAt = next ? next.toISOString() : undefined;
      } else {
        delete draft.nextRunAt;
      }
    }
    draft.updatedAt = this.now().toISOString();
    this.jobs[index] = draft;
    await this.persist();
    this.emitChanged();
    return clone(draft);
  }

  async remove(id: string): Promise<boolean> {
    await this.ensureLoaded();
    const index = this.jobs.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    if (this.active.has(id)) this.cancelJob(id);
    this.jobs.splice(index, 1);
    await this.persist();
    this.emitChanged();
    return true;
  }

  /** Queue an immediate run (even when disabled). Returns immediately. */
  runNow(id: string): ScheduledJobSummary {
    const job = this.jobs.find((entry) => entry.id === id);
    if (!job) throw new Error(`Scheduled task "${id}" not found.`);
    if (this.active.has(id)) throw new Error(`Scheduled task "${job.name}" is already running or queued.`);
    const runId = this.enqueueRun(job, "manual", this.now());
    return { queued: true, runId };
  }

  /** Cancel the queued/running execution for a job. Returns true when something was cancelled. */
  cancelJob(id: string): boolean {
    const active = this.active.get(id);
    if (!active) return false;
    const cancelled = this.queue.cancel(`scheduler:${id}`);
    if (active.sessionId) {
      try {
        this.cancelActiveRun?.(active.sessionId);
      } catch { /* best effort */ }
    }
    return cancelled;
  }

  /**
   * Check for due jobs and enqueue them. Public for tests and the daemon's
   * deterministic single-tick mode. Returns the number of jobs enqueued.
   */
  async tick(now: Date = this.now()): Promise<number> {
    await this.ensureLoaded();
    const nowMs = now.getTime();
    let changed = false;
    let enqueued = 0;
    for (const job of this.jobs) {
      if (!job.enabled) continue;
      if (!job.nextRunAt) {
        const next = nextOccurrenceSafe(job.cron, now);
        job.nextRunAt = next ? next.toISOString() : undefined;
        if (job.nextRunAt) changed = true;
        continue;
      }
      const dueAt = Date.parse(job.nextRunAt);
      if (!Number.isFinite(dueAt)) {
        const next = nextOccurrenceSafe(job.cron, now);
        job.nextRunAt = next ? next.toISOString() : undefined;
        changed = true;
        continue;
      }
      if (dueAt > nowMs) continue;

      // Advance the schedule BEFORE running so a long run can't retrigger.
      const next = nextOccurrenceSafe(job.cron, now);
      job.nextRunAt = next ? next.toISOString() : undefined;
      changed = true;
      if (this.active.has(job.id)) continue; // still busy: skip this occurrence
      this.enqueueRun(job, "schedule", now);
      enqueued += 1;
    }
    if (changed) await this.safePersist();
    if (changed) this.emitChanged();
    return enqueued;
  }

  private enqueueRun(job: ScheduledJobRecord, trigger: ScheduledJobTrigger, now: Date): string {
    const runId = uid("schedrun");
    this.active.set(job.id, { runId, runFor: now.toISOString() });
    this.queue
      .enqueue({
        id: `scheduler:${job.id}`,
        label: job.name,
        run: (context) => this.executeJob(job.id, runId, trigger, context.signal),
      })
      .catch(() => {
        // executeJob records failures itself; enqueue rejections (e.g. a
        // duplicate raced us) must clear the active marker so the job isn't
        // wedged until restart.
        const current = this.active.get(job.id);
        if (current?.runId === runId) this.active.delete(job.id);
      });
    return runId;
  }

  private async executeJob(
    jobId: string,
    runId: string,
    trigger: ScheduledJobTrigger,
    signal: AbortSignal,
  ): Promise<void> {
    const job = this.jobs.find((entry) => entry.id === jobId);
    if (!job) {
      this.active.delete(jobId);
      return;
    }
    const startedAt = this.now();
    const startedIso = startedAt.toISOString();
    job.lastStatus = "running";
    delete job.lastError;
    job.lastRunAt = startedIso;
    await this.safePersist();
    this.emitChanged();

    let result: ScheduledJobExecutionResult = {};
    let status: ScheduledJobRunStatus = "success";
    let runError: string | undefined;
    try {
      result = await this.executor(clone(job), {
        runId,
        trigger,
        signal,
        onSessionCreated: (sessionId) => {
          const entry = this.active.get(jobId);
          if (entry) entry.sessionId = sessionId;
        },
        onEvent: (event) => {
          const sessionId = this.active.get(jobId)?.sessionId;
          try {
            this.onEvent?.(jobId, sessionId, event);
          } catch { /* listeners are best-effort */ }
        },
      });
      if (signal.aborted) {
        status = "cancelled";
        runError = "Run cancelled.";
      }
    } catch (error) {
      if (isCancelError(error, signal)) {
        status = "cancelled";
        runError = "Run cancelled.";
      } else {
        status = "failed";
        runError = errorMessage(error).slice(0, 2_000);
      }
    }

    this.active.delete(jobId);
    const finishedAt = this.now();
    const run: ScheduledJobRun = {
      id: runId,
      trigger,
      startedAt: startedIso,
      finishedAt: finishedAt.toISOString(),
      durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
      status,
      ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      ...(result.verification ? { verification: String(result.verification) } : {}),
      ...(result.response !== undefined
        ? { responsePreview: String(result.response).slice(0, SCHEDULED_JOB_LIMITS.previewChars) }
        : {}),
      ...(runError ? { error: runError } : {}),
    };

    // The job may have been deleted while the run was executing.
    const current = this.jobs.find((entry) => entry.id === jobId);
    if (current) {
      current.lastStatus = status;
      delete current.lastError;
      if (runError) current.lastError = runError;
      current.lastRunAt = startedIso;
      if (result.sessionId) current.lastSessionId = result.sessionId;
      current.runCount = (current.runCount || 0) + 1;
      current.runs = [run, ...(current.runs || [])].slice(0, SCHEDULED_JOB_LIMITS.maxRuns);
      await this.safePersist();
      this.emitChanged();
      try {
        this.onRunFinished?.(clone(current), clone(run));
      } catch { /* listeners are best-effort */ }
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const raw = await this.store.load();
        this.jobs = (Array.isArray(raw) ? raw : [])
          .map(normalizeStoredJob)
          .filter((job): job is ScheduledJobRecord => Boolean(job));
      } finally {
        this.loaded = true;
        this.loadPromise = null;
      }
    })();
    return this.loadPromise;
  }

  private persist(): Promise<void> {
    const snapshot = this.jobs.map(clone);
    const run = this.persistQueue.then(() => this.store.save(snapshot));
    this.persistQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async safePersist(): Promise<void> {
    try {
      await this.persist();
    } catch (error) {
      console.error("[scheduler] failed to persist scheduled jobs:", errorMessage(error));
    }
  }

  private emitChanged(): void {
    try {
      this.onChanged?.(this.list());
    } catch { /* listeners are best-effort */ }
  }
}

export { RunQueueCancelledError };
