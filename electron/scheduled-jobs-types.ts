// Shared record types for scheduled (cron) agent jobs. Kept in their own
// module so store.ts (persistence) and scheduled-jobs-service.ts (engine)
// can both depend on them without an import cycle.

export type ScheduledJobMode = "plan" | "ask" | "auto" | "full";
/** Where the task runs: "home" = general assistant workspace (no code project
 *  required — the default, like other agent apps' scheduled tasks); "code" =
 *  a specific local code workspace/project. */
export type ScheduledJobTarget = "home" | "code";
export type ScheduledJobRunStatus = "success" | "failed" | "cancelled";
export type ScheduledJobLastStatus = ScheduledJobRunStatus | "running";
export type ScheduledJobTrigger = "schedule" | "manual";

export type ScheduledJobRun = {
  id: string;
  trigger: ScheduledJobTrigger;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: ScheduledJobRunStatus;
  sessionId?: string;
  verification?: string;
  responsePreview?: string;
  error?: string;
};

export type ScheduledJobDeliveryTarget = {
  channelId: string;
  chatId: string;
};

export type ScheduledJobRecord = {
  id: string;
  name: string;
  prompt: string;
  /** 5-field cron expression (local time or `timezone`) or a @daily/@hourly/... macro.
   *  For one-shot tasks, may be empty or hold the original time expression. */
  cron: string;
  /** Optional IANA timezone for cron evaluation (e.g. "America/New_York", "UTC"). */
  timezone?: string;
  /** True for one-time reminders/timers that auto-disable after running once. */
  oneShot?: boolean;
  /** ISO-8601 fire timestamp for one-shot tasks. */
  runAt?: string;
  /** Optional chat channel destination to push the run result to. */
  deliverTo?: ScheduledJobDeliveryTarget;
  /** Optional skill names to hint/pin for this scheduled run. */
  skills?: string[];
  enabled: boolean;
  /** Default "home" (general assistant). "code" requires a workspace. */
  target?: ScheduledJobTarget;
  mode: ScheduledJobMode;
  /** Code-target project binding: projectId is preferred; projectRoot is the
   *  fallback used by the headless daemon when the desktop app never
   *  registered it. Unused (omitted) for Home targets. */
  projectId?: string;
  projectRoot?: string;
  providerId?: string;
  model?: string;
  createdAt: string;
  updatedAt: string;
  nextRunAt?: string;
  lastRunAt?: string;
  lastStatus?: ScheduledJobLastStatus;
  lastError?: string;
  lastSessionId?: string;
  runCount: number;
  /** Newest first, capped at SCHEDULED_JOB_LIMITS.maxRuns. */
  runs: ScheduledJobRun[];
};

export type ScheduledJobInput = {
  name: string;
  prompt: string;
  cron?: string;
  timezone?: string;
  oneShot?: boolean;
  runAt?: string;
  deliverTo?: ScheduledJobDeliveryTarget;
  skills?: string[];
  enabled?: boolean;
  target?: ScheduledJobTarget;
  mode?: ScheduledJobMode;
  projectId?: string;
  projectRoot?: string;
  providerId?: string;
  model?: string;
};

export type ScheduledJobPatch = Partial<ScheduledJobInput>;

export const SCHEDULED_JOB_LIMITS = {
  maxJobs: 100,
  maxRuns: 20,
  maxName: 120,
  maxPrompt: 20_000,
  maxCron: 120,
  previewChars: 400,
} as const;

export const SCHEDULED_JOB_MODES: readonly ScheduledJobMode[] = ["plan", "ask", "auto", "full"];
export const SCHEDULED_JOB_TARGETS: readonly ScheduledJobTarget[] = ["home", "code"];
