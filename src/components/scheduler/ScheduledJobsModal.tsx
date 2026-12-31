import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarClock, Clock, Play, Square, Pencil, Trash2, Plus, X, RefreshCw, AlertTriangle, CheckCircle2, XCircle, XOctagon, History, Bell, Power } from "lucide-react";
import { Toggle } from "../common/Toggle.js";
import { ConfirmModal } from "../../modals/ConfirmModal.js";

type Target = "home" | "code";
type Recurrence = "daily" | "weekly" | "monthly" | "interval" | "custom";
type IntervalUnit = "minutes" | "hours";

type ScheduledJobRun = {
  id: string;
  trigger: "schedule" | "manual";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: "success" | "failed" | "cancelled";
  sessionId?: string;
  verification?: string;
  responsePreview?: string;
  error?: string;
};

type ScheduledJob = {
  id: string;
  name: string;
  prompt: string;
  cron: string;
  timezone?: string;
  oneShot?: boolean;
  runAt?: string;
  deliverTo?: { channelId: string; chatId: string };
  enabled: boolean;
  target?: Target;
  mode: "plan" | "ask" | "auto" | "full";
  projectId?: string;
  projectRoot?: string;
  providerId?: string;
  model?: string;
  createdAt: string;
  updatedAt: string;
  nextRunAt?: string;
  lastRunAt?: string;
  lastStatus?: "success" | "failed" | "cancelled" | "running";
  lastError?: string;
  lastSessionId?: string;
  runCount: number;
  runs: ScheduledJobRun[];
};

type ProjectOption = { id: string; name: string; root: string };
type ProviderOption = { id: string; label: string; provider: string; models: string[]; enabled?: boolean };

interface ScheduledJobsModalProps {
  onClose: () => void;
  projects: ProjectOption[];
  providers: ProviderOption[];
  activeProjectId?: string;
  /** Fired after a run finishes so the sidebar can pick up the new session. */
  onDataChanged?: () => void;
}

const RECURRENCE_OPTIONS: Array<{ value: Recurrence; label: string }> = [
  { value: "daily", label: "Every day" },
  { value: "weekly", label: "Days of the week" },
  { value: "monthly", label: "Day of the month" },
  { value: "interval", label: "Repeating interval" },
  { value: "custom", label: "Custom cron (advanced)" },
];

const WEEKDAYS: Array<{ value: number; label: string }> = [
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
  { value: 0, label: "Sun" },
];

const TARGET_OPTIONS: Array<{ value: Target; label: string }> = [
  { value: "home", label: "General assistant (Home)" },
  { value: "code", label: "Code workspace" },
];

const MODE_OPTIONS: Array<{ value: ScheduledJob["mode"]; label: string; hint: string }> = [
  { value: "plan", label: "Plan", hint: "Read-only — explores and reports, never edits files or runs shell commands." },
  { value: "auto", label: "Auto", hint: "Autonomous edits + verification. Risky commands still need approval, so they are auto-denied while unattended." },
  { value: "ask", label: "Ask", hint: "Asks before file edits; unattended edit approvals are auto-denied." },
  { value: "full", label: "Full access", hint: "No approval prompts except hard destructive guardrails. Use with care for unattended tasks." },
];

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function jobTarget(job: ScheduledJob): Target {
  if (job.target === "home" || job.target === "code") return job.target;
  return job.projectId || job.projectRoot ? "code" : "home";
}

/** Build a 5-field cron expression from the friendly schedule builder. */
function composeCron(input: {
  recurrence: Recurrence;
  timeOfDay: string;
  weekdays: number[];
  monthDay: number;
  intervalValue: number;
  intervalUnit: IntervalUnit;
  customCron: string;
}): { cron: string; error?: string } {
  const parseTime = () => {
    const match = /^(\d{1,2}):(\d{2})$/.exec(input.timeOfDay.trim());
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return { hour, minute };
  };
  if (input.recurrence === "custom") {
    const cron = input.customCron.trim();
    return cron ? { cron } : { cron: "", error: "Enter a cron expression." };
  }
  if (input.recurrence === "interval") {
    const value = Number(input.intervalValue);
    if (!Number.isInteger(value)) return { cron: "", error: "Enter a whole number for the interval." };
    if (input.intervalUnit === "minutes") {
      if (value < 1 || value > 59) return { cron: "", error: "Minutes interval must be between 1 and 59." };
      return { cron: `*/${value} * * * *` };
    }
    if (value < 1 || value > 23) return { cron: "", error: "Hours interval must be between 1 and 23." };
    return { cron: `0 */${value} * * *` };
  }
  const time = parseTime();
  if (!time) return { cron: "", error: "Choose a time of day (HH:MM)." };
  if (input.recurrence === "daily") {
    return { cron: `${time.minute} ${time.hour} * * *` };
  }
  if (input.recurrence === "weekly") {
    const days = [...new Set(input.weekdays)].filter((day) => day >= 0 && day <= 6);
    if (days.length === 0) return { cron: "", error: "Pick at least one day of the week." };
    const sorted = days.sort((a, b) => (a === 0 ? 7 : a) - (b === 0 ? 7 : b));
    return { cron: `${time.minute} ${time.hour} * * ${sorted.join(",")}` };
  }
  const day = Number(input.monthDay);
  if (!Number.isInteger(day) || day < 1 || day > 31) return { cron: "", error: "Choose a day of the month (1–31)." };
  return { cron: `${time.minute} ${time.hour} ${day} * *` };
}

/** Parse a stored cron back into the friendly builder; unrecognized → custom. */
function parseCronToBuilder(cron: string) {
  const text = String(cron || "").trim();
  const defaults = {
    recurrence: "custom" as Recurrence,
    timeOfDay: "09:00",
    weekdays: [1] as number[],
    monthDay: 1,
    intervalValue: 30,
    intervalUnit: "minutes" as IntervalUnit,
    customCron: text,
  };
  if (!text) return defaults;
  let match = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(text);
  if (match) {
    const hour = Number(match[2]);
    const minute = Number(match[1]);
    if (hour <= 23 && minute <= 59) {
      return { ...defaults, recurrence: "daily" as Recurrence, timeOfDay: `${pad2(hour)}:${pad2(minute)}`, customCron: text };
    }
  }
  match = /^(\d{1,2}) (\d{1,2}) \* \* ([0-7,]+)$/.exec(text);
  if (match) {
    const hour = Number(match[2]);
    const minute = Number(match[1]);
    const rawDays = match[3].split(",").map(Number);
    const days = [...new Set(rawDays.map((day) => (day === 7 ? 0 : day)))].filter((day) => day >= 0 && day <= 6);
    if (hour <= 23 && minute <= 59 && days.length > 0 && rawDays.every((day) => Number.isInteger(day) && day >= 0 && day <= 7)) {
      return { ...defaults, recurrence: "weekly" as Recurrence, timeOfDay: `${pad2(hour)}:${pad2(minute)}`, weekdays: days, customCron: text };
    }
  }
  match = /^(\d{1,2}) (\d{1,2}) (\d{1,2}) \* \*$/.exec(text);
  if (match) {
    const hour = Number(match[2]);
    const minute = Number(match[1]);
    const day = Number(match[3]);
    if (hour <= 23 && minute <= 59 && day >= 1 && day <= 31) {
      return { ...defaults, recurrence: "monthly" as Recurrence, timeOfDay: `${pad2(hour)}:${pad2(minute)}`, monthDay: day, customCron: text };
    }
  }
  match = /^\*\/(\d{1,2}) \* \* \* \*$/.exec(text);
  if (match) {
    const value = Number(match[1]);
    if (value >= 1 && value <= 59) {
      return { ...defaults, recurrence: "interval" as Recurrence, intervalUnit: "minutes" as IntervalUnit, intervalValue: value, customCron: text };
    }
  }
  match = /^0 \*\/(\d{1,2}) \* \* \*$/.exec(text);
  if (match) {
    const value = Number(match[1]);
    if (value >= 1 && value <= 23) {
      return { ...defaults, recurrence: "interval" as Recurrence, intervalUnit: "hours" as IntervalUnit, intervalValue: value, customCron: text };
    }
  }
  return defaults;
}

function formatWhen(iso?: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

function StatusIcon({ status }: { status?: ScheduledJob["lastStatus"] }) {
  if (status === "running") return <RefreshCw size={12} className="sched-spin" />;
  if (status === "success") return <CheckCircle2 size={12} />;
  if (status === "failed") return <XCircle size={12} />;
  if (status === "cancelled") return <XOctagon size={12} />;
  return <Clock size={12} />;
}

export const ScheduledJobsModal: React.FC<ScheduledJobsModalProps> = ({
  onClose,
  projects,
  providers,
  activeProjectId,
  onDataChanged,
}) => {
  const api = window.nexus;
  const [jobs, setJobs] = useState<ScheduledJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState<Record<string, boolean>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [backgroundMode, setBackgroundMode] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [target, setTarget] = useState<Target>("home");
  const [mode, setMode] = useState<ScheduledJob["mode"]>("auto");
  const [projectId, setProjectId] = useState(activeProjectId || projects[0]?.id || "");
  const [providerId, setProviderId] = useState("");
  const [model, setModel] = useState("");
  const [recurrence, setRecurrence] = useState<Recurrence>("daily");
  const [timeOfDay, setTimeOfDay] = useState("09:00");
  const [weekdays, setWeekdays] = useState<number[]>([1]);
  const [monthDay, setMonthDay] = useState(1);
  const [intervalValue, setIntervalValue] = useState(30);
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>("minutes");
  const [customCron, setCustomCron] = useState("0 9 * * *");
  const [timezone, setTimezone] = useState("");
  const [oneShot, setOneShot] = useState(false);
  const [runAtInput, setRunAtInput] = useState("");
  const [deliverChannelId, setDeliverChannelId] = useState("");
  const [deliverChatId, setDeliverChatId] = useState("");
  const [channelOptions, setChannelOptions] = useState<Array<{ id: string; name: string; kind: string; allowedChatIds: string[] }>>([]);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [cronInfo, setCronInfo] = useState<{ valid: boolean; description?: string; error?: string; nextRunAt?: string | null } | null>(null);
  const cronCheckSeq = useRef(0);

  const cronResult = useMemo(
    () => composeCron({ recurrence, timeOfDay, weekdays, monthDay, intervalValue, intervalUnit, customCron }),
    [recurrence, timeOfDay, weekdays, monthDay, intervalValue, intervalUnit, customCron],
  );

  const loadJobs = useCallback(async () => {
    try {
      const list = await api.listScheduledJobs();
      setJobs(Array.isArray(list) ? list : []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadJobs();
    const offJobs = api.onScheduledJobsChanged?.((next) => {
      if (Array.isArray(next)) setJobs(next as ScheduledJob[]);
    });
    const offFinished = api.onSchedulerRunFinished?.((payload) => {
      void loadJobs();
      if (payload?.run) onDataChanged?.();
    });
    void api.getBackgroundMode?.().then((enabled) => setBackgroundMode(Boolean(enabled))).catch(() => undefined);
    void api.listChannels?.().then((list) => {
      if (Array.isArray(list)) {
        setChannelOptions(list.map((c: any) => ({ id: String(c.id), name: String(c.name || c.kind), kind: String(c.kind), allowedChatIds: Array.isArray(c.allowedChatIds) ? c.allowedChatIds.map(String) : [] })));
      }
    }).catch(() => undefined);
    return () => {
      offJobs?.();
      offFinished?.();
    };
  }, [api, loadJobs, onDataChanged]);

  // Live schedule hint (description + next run) for the composed cron.
  useEffect(() => {
    if (!formOpen) return;
    if (oneShot) {
      setCronInfo(null);
      return;
    }
    if (cronResult.error) {
      setCronInfo({ valid: false, error: cronResult.error });
      return;
    }
    const seq = ++cronCheckSeq.current;
    const timer = setTimeout(() => {
      void api.describeCron?.(cronResult.cron)
        .then((info) => {
          if (seq === cronCheckSeq.current) setCronInfo(info);
        })
        .catch((err) => {
          if (seq === cronCheckSeq.current) setCronInfo({ valid: false, error: err instanceof Error ? err.message : String(err) });
        });
    }, 160);
    return () => clearTimeout(timer);
  }, [api, cronResult.cron, cronResult.error, formOpen, oneShot]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector(".confirm-layer")) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (!projectId || !projects.some((project) => project.id === projectId)) {
      setProjectId(activeProjectId || projects[0]?.id || "");
    }
  }, [activeProjectId, projectId, projects]);

  const enabledProviderOptions = useMemo(() => providers.filter((provider) => provider.enabled !== false), [providers]);
  const runningCount = useMemo(() => jobs.filter((job) => job.lastStatus === "running").length, [jobs]);

  const resetForm = () => {
    setFormOpen(false);
    setEditingId(null);
    setName("");
    setPrompt("");
    setTarget("home");
    setMode("auto");
    setProjectId(activeProjectId || projects[0]?.id || "");
    setProviderId("");
    setModel("");
    setRecurrence("daily");
    setTimeOfDay("09:00");
    setWeekdays([1]);
    setMonthDay(1);
    setIntervalValue(30);
    setIntervalUnit("minutes");
    setCustomCron("0 9 * * *");
    setTimezone("");
    setOneShot(false);
    setRunAtInput("");
    setDeliverChannelId("");
    setDeliverChatId("");
    setFormError(null);
    setCronInfo(null);
  };

  const openCreate = () => {
    resetForm();
    setFormOpen(true);
  };

  const openEdit = (job: ScheduledJob) => {
    setEditingId(job.id);
    setName(job.name);
    setPrompt(job.prompt);
    const parsedTarget = jobTarget(job);
    setTarget(parsedTarget);
    const matchedProject = projects.find((project) => project.id === job.projectId || (job.projectRoot && project.root.toLowerCase() === job.projectRoot.toLowerCase()));
    setProjectId(matchedProject?.id || job.projectId || activeProjectId || projects[0]?.id || "");
    setProviderId(job.providerId || "");
    setModel(job.model || "");
    setMode(job.mode || "auto");
    const parsed = parseCronToBuilder(job.cron);
    setRecurrence(parsed.recurrence);
    setTimeOfDay(parsed.timeOfDay);
    setWeekdays(parsed.weekdays);
    setMonthDay(parsed.monthDay);
    setIntervalValue(parsed.intervalValue);
    setIntervalUnit(parsed.intervalUnit);
    setCustomCron(parsed.customCron);
    setTimezone(job.timezone || "");
    setOneShot(Boolean(job.oneShot));
    setRunAtInput(job.runAt || "");
    setDeliverChannelId(job.deliverTo?.channelId || "");
    setDeliverChatId(job.deliverTo?.chatId || "");
    setFormError(null);
    setCronInfo(null);
    setFormOpen(true);
  };

  const toggleWeekday = (day: number) => {
    setWeekdays((current) => (current.includes(day) ? current.filter((value) => value !== day) : [...current, day]));
  };

  const submitForm = async () => {
    setFormError(null);
    const trimmedName = name.trim();
    const trimmedPrompt = prompt.trim();
    const project = projects.find((entry) => entry.id === projectId);
    if (!trimmedName) return setFormError("Name is required.");
    if (!trimmedPrompt) return setFormError("Describe what should be done each time.");
    if (target === "code" && !project) return setFormError("Choose a workspace (project) for a Code task.");
    if (oneShot && !runAtInput.trim()) return setFormError("Enter a one-shot time (e.g. 'in 30m' or ISO timestamp).");
    const composed = composeCron({ recurrence, timeOfDay, weekdays, monthDay, intervalValue, intervalUnit, customCron });
    if (!oneShot && composed.error) return setFormError(composed.error);
    if (!oneShot && cronInfo && cronInfo.valid === false) return setFormError(cronInfo.error || "Invalid schedule.");
    setSaving(true);
    try {
      const deliverTo = deliverChannelId.trim() && deliverChatId.trim()
        ? { channelId: deliverChannelId.trim(), chatId: deliverChatId.trim() }
        : undefined;
      const payload = {
        name: trimmedName,
        prompt: trimmedPrompt,
        cron: oneShot ? runAtInput.trim() : composed.cron,
        timezone: timezone.trim() || undefined,
        oneShot,
        runAt: oneShot ? runAtInput.trim() : undefined,
        ...(deliverTo ? { deliverTo } : {}),
        target,
        mode: target === "code" ? mode : "auto",
        projectId: target === "code" ? project?.id || "" : "",
        projectRoot: target === "code" ? project?.root || "" : "",
        providerId: providerId || "",
        model: model.trim(),
      };
      if (editingId) {
        const updated = await api.updateScheduledJob(editingId, payload);
        setJobs((current) => current.map((job) => (job.id === updated.id ? updated : job)));
      } else {
        const created = await api.createScheduledJob({ ...payload, enabled: true });
        setJobs((current) => [...current, created]);
      }
      resetForm();
      void loadJobs();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (job: ScheduledJob, enabled: boolean) => {
    setBusyId(job.id);
    try {
      const updated = await api.updateScheduledJob(job.id, { enabled });
      setJobs((current) => current.map((entry) => (entry.id === updated.id ? updated : entry)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const runNow = async (job: ScheduledJob) => {
    setError(null);
    setBusyId(job.id);
    try {
      await api.runScheduledJobNow(job.id);
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const cancelRun = async (job: ScheduledJob) => {
    setBusyId(job.id);
    try {
      await api.cancelScheduledJob(job.id);
      await loadJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const deleteJob = async (id: string) => {
    setBusyId(id);
    try {
      await api.deleteScheduledJob(id);
      setJobs((current) => current.filter((job) => job.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
      setConfirmDeleteId(null);
    }
  };

  const toggleBackgroundMode = async (next: boolean) => {
    setBackgroundMode(next);
    try {
      await api.setBackgroundMode?.(next);
    } catch (err) {
      setBackgroundMode(!next);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const jobPendingDelete = confirmDeleteId ? jobs.find((job) => job.id === confirmDeleteId) : null;
  const selectedModeHint = MODE_OPTIONS.find((option) => option.value === mode)?.hint;

  return (
    <>
      <div className="modal-layer" onClick={onClose}>
        <div className="modal-card sched-modal-card" onClick={(event) => event.stopPropagation()}>
          <div className="modal-card-head sched-modal-head">
            <div>
              <div className="sched-title-row">
                <CalendarClock size={18} />
                <h2>Scheduled tasks</h2>
                {runningCount > 0 && <span className="sched-badge running">{runningCount} running</span>}
                <span className="sched-badge">{jobs.length} task{jobs.length === 1 ? "" : "s"}</span>
              </div>
              <p className="sched-subtitle">
                Run tasks on a schedule in the Home general assistant or a Code workspace. Each run creates its own session
                (marked ⏰) in the sidebar. Unattended runs never wait on approval prompts — risky commands are denied unless{" "}
                <code>NEXUS_APPROVAL=allow</code> is set or the task uses Full access.
              </p>
            </div>
            <button className="icon-plain" onClick={onClose} title="Close">
              <X size={16} />
            </button>
          </div>

          {error && (
            <div className="sched-error-banner" role="alert">
              <AlertTriangle size={14} />
              <span>{error}</span>
              <button className="icon-plain" onClick={() => setError(null)} title="Dismiss"><X size={12} /></button>
            </div>
          )}

          {formOpen && (
            <div className="sched-form">
              <div className="sched-form-grid">
                <label className="sched-field">
                  <span>Name</span>
                  <input
                    type="text"
                    value={name}
                    maxLength={120}
                    placeholder="Morning briefing"
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
                <label className="sched-field">
                  <span>Run in</span>
                  <select value={target} onChange={(event) => setTarget(event.target.value as Target)}>
                    {TARGET_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </label>
                <label className="sched-field sched-field-wide">
                  <span>What should be done each time?</span>
                  <textarea
                    value={prompt}
                    rows={3}
                    maxLength={20000}
                    placeholder="Summarize today's top tech news and save a short briefing with sources."
                    onChange={(event) => setPrompt(event.target.value)}
                  />
                </label>
                {target === "code" ? (
                  <>
                    <label className="sched-field">
                      <span>Workspace</span>
                      <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                        {projects.length === 0 && <option value="">No projects yet</option>}
                        {projects.map((project) => (
                          <option key={project.id} value={project.id}>{project.name}</option>
                        ))}
                      </select>
                    </label>
                    <label className="sched-field">
                      <span>Permissions</span>
                      <select value={mode} onChange={(event) => setMode(event.target.value as ScheduledJob["mode"])}>
                        {MODE_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>{option.label}</option>
                        ))}
                      </select>
                    </label>
                  </>
                ) : (
                  <div className="sched-field sched-field-wide sched-target-note">
                    <span>Target</span>
                    <div className="sched-target-note-box">
                      Runs in the Home assistant workspace (documents, research, deliverables) — no code project needed.
                    </div>
                  </div>
                )}
                <label className="sched-field">
                  <span>Provider</span>
                  <select value={providerId} onChange={(event) => setProviderId(event.target.value)}>
                    <option value="">First configured provider</option>
                    {enabledProviderOptions.map((provider) => (
                      <option key={provider.id} value={provider.id}>{provider.label || provider.provider}</option>
                    ))}
                  </select>
                </label>
                <label className="sched-field">
                  <span>Model override (optional)</span>
                  <input
                    type="text"
                    value={model}
                    placeholder="Leave blank for provider default"
                    onChange={(event) => setModel(event.target.value)}
                  />
                </label>

                <label className="sched-field">
                  <span>Timezone (optional IANA)</span>
                  <input
                    type="text"
                    value={timezone}
                    placeholder="Local time (e.g. UTC, America/New_York)"
                    onChange={(event) => setTimezone(event.target.value)}
                  />
                </label>
                <label className="sched-field">
                  <span>One-shot reminder</span>
                  <input
                    type="text"
                    value={runAtInput}
                    placeholder="Optional: 'in 30m' or 2026-12-31T09:00:00Z"
                    onChange={(event) => {
                      const val = event.target.value;
                      setRunAtInput(val);
                      setOneShot(Boolean(val.trim()));
                    }}
                  />
                </label>
                {channelOptions.length > 0 && (
                  <>
                    <label className="sched-field">
                      <span>Deliver to channel (optional)</span>
                      <select
                        value={deliverChannelId}
                        onChange={(event) => {
                          const cid = event.target.value;
                          setDeliverChannelId(cid);
                          const ch = channelOptions.find((c) => c.id === cid);
                          setDeliverChatId(ch?.allowedChatIds[0] || "");
                        }}
                      >
                        <option value="">Desktop notification only</option>
                        {channelOptions.map((c) => (
                          <option key={c.id} value={c.id}>{c.name} ({c.kind})</option>
                        ))}
                      </select>
                    </label>
                    {deliverChannelId && (
                      <label className="sched-field">
                        <span>Target chat ID</span>
                        <input
                          type="text"
                          value={deliverChatId}
                          placeholder="Allowlisted chat ID"
                          onChange={(event) => setDeliverChatId(event.target.value)}
                        />
                      </label>
                    )}
                  </>
                )}

                <div className="sched-field sched-field-wide">
                  <span>{oneShot ? "Recurring cron (ignored while one-shot is set)" : "Schedule (local time unless timezone set)"}</span>
                  <div className="sched-schedule-row">
                    <select
                      aria-label="Recurrence"
                      value={recurrence}
                      onChange={(event) => {
                        const next = event.target.value as Recurrence;
                        setRecurrence(next);
                        if (next === "custom" && customCron === "0 9 * * *" && !cronResult.error) setCustomCron(cronResult.cron);
                      }}
                    >
                      {RECURRENCE_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </select>
                    {(recurrence === "daily" || recurrence === "weekly" || recurrence === "monthly") && (
                      <label className="sched-inline-field">
                        <span>at</span>
                        <input
                          type="time"
                          aria-label="Time of day"
                          value={timeOfDay}
                          onChange={(event) => setTimeOfDay(event.target.value)}
                        />
                      </label>
                    )}
                    {recurrence === "monthly" && (
                      <label className="sched-inline-field">
                        <span>on day</span>
                        <select aria-label="Day of month" value={monthDay} onChange={(event) => setMonthDay(Number(event.target.value))}>
                          {Array.from({ length: 31 }, (_, index) => index + 1).map((day) => (
                            <option key={day} value={day}>{day}</option>
                          ))}
                        </select>
                      </label>
                    )}
                    {recurrence === "interval" && (
                      <label className="sched-inline-field">
                        <span>every</span>
                        <input
                          type="number"
                          min={1}
                          max={intervalUnit === "minutes" ? 59 : 23}
                          aria-label="Interval value"
                          value={intervalValue}
                          onChange={(event) => setIntervalValue(Number(event.target.value))}
                        />
                        <select aria-label="Interval unit" value={intervalUnit} onChange={(event) => setIntervalUnit(event.target.value as IntervalUnit)}>
                          <option value="minutes">minutes</option>
                          <option value="hours">hours</option>
                        </select>
                      </label>
                    )}
                    {recurrence === "custom" && (
                      <input
                        type="text"
                        className={`sched-cron-input ${cronInfo && !cronInfo.valid ? "sched-input-invalid" : ""}`}
                        aria-label="Cron expression"
                        value={customCron}
                        maxLength={120}
                        spellCheck={false}
                        placeholder="0 9 * * *"
                        onChange={(event) => setCustomCron(event.target.value)}
                      />
                    )}
                  </div>
                  {recurrence === "weekly" && (
                    <div className="sched-weekday-row">
                      {WEEKDAYS.map((day) => (
                        <button
                          type="button"
                          key={day.value}
                          className={`sched-chip ${weekdays.includes(day.value) ? "active" : ""}`}
                          onClick={() => toggleWeekday(day.value)}
                        >
                          {day.label}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className={`sched-cron-hint ${!oneShot && cronInfo && !cronInfo.valid ? "invalid" : ""}`}>
                    {oneShot ? (
                      "Runs once at the selected date and time."
                    ) : cronInfo ? (
                      cronInfo.valid ? (
                        <>
                          {cronInfo.description}
                          {cronInfo.nextRunAt ? ` · next run ${formatWhen(cronInfo.nextRunAt)}` : ""}
                          {recurrence !== "custom" && cronResult.cron ? (
                            <> <span className="sched-cron-preview">{cronResult.cron}</span></>
                          ) : null}
                        </>
                      ) : (
                        cronInfo.error
                      )
                    ) : (
                      "Choose when the task runs — a time of day, days of the week, or a day of each month."
                    )}
                  </div>
                </div>
              </div>
              {target === "code" && selectedModeHint && <p className="sched-mode-hint">{selectedModeHint}</p>}
              {formError && <div className="sched-form-error"><AlertTriangle size={13} /> {formError}</div>}
              <div className="sched-form-actions">
                <button className="secondary" onClick={resetForm} disabled={saving}>Cancel</button>
                <button className="primary" onClick={() => void submitForm()} disabled={saving || Boolean(!oneShot && cronInfo && !cronInfo.valid)}>
                  {saving ? "Saving…" : editingId ? "Save changes" : "Create task"}
                </button>
              </div>
            </div>
          )}

          <div className="sched-body">
            {loading ? (
              <div className="sched-empty">Loading scheduled tasks…</div>
            ) : jobs.length === 0 && !formOpen ? (
              <div className="sched-empty">
                <CalendarClock size={26} />
                <strong>No scheduled tasks yet</strong>
                <span>
                  Schedule a task to run Nexus on its own — a daily briefing or weekly review in the Home assistant,
                  or a recurring check in a Code workspace.
                </span>
              </div>
            ) : (
              <div className="sched-list">
                {jobs.map((job) => {
                  const busy = busyId === job.id;
                  const isRunning = job.lastStatus === "running";
                  const historyVisible = Boolean(historyOpen[job.id]);
                  const jobArea = jobTarget(job);
                  const project = jobArea === "code"
                    ? (projects.find((entry) => entry.id === job.projectId) || (job.projectRoot ? projects.find((entry) => entry.root.toLowerCase() === job.projectRoot!.toLowerCase()) : undefined))
                    : undefined;
                  return (
                    <div key={job.id} className={`sched-card ${job.enabled ? "" : "disabled"}`}>
                      <div className="sched-card-head">
                        <div className="sched-card-title">
                          <div className={`sched-status-dot ${job.lastStatus || "idle"}`} />
                          <div>
                            <strong>{job.name}</strong>
                            <div className="sched-meta">
                              <span className="sched-mono">{job.cron}</span>
                              <span>·</span>
                              <span>{jobArea === "code" ? `Code · ${project?.name || job.projectId || job.projectRoot || "workspace"}` : "Home assistant"}</span>
                              {jobArea === "code" && (
                                <>
                                  <span>·</span>
                                  <span>{job.mode}</span>
                                </>
                              )}
                              <span>·</span>
                              <span>next: {job.enabled ? formatWhen(job.nextRunAt) : "disabled"}</span>
                              <span>·</span>
                              <span>last: {job.lastStatus ? `${job.lastStatus} (${formatWhen(job.lastRunAt)})` : "never"}</span>
                            </div>
                          </div>
                        </div>
                        <div className="sched-card-actions">
                          <Toggle
                            checked={job.enabled}
                            disabled={busy}
                            title={job.enabled ? "Pause schedule" : "Enable schedule"}
                            onChange={(next) => void toggleEnabled(job, next)}
                          />
                          {isRunning ? (
                            <button className="sched-action-btn danger" onClick={() => void cancelRun(job)} disabled={busy} title="Cancel running task">
                              <Square size={12} /> Stop
                            </button>
                          ) : (
                            <button className="sched-action-btn" onClick={() => void runNow(job)} disabled={busy} title="Run now">
                              <Play size={12} /> Run now
                            </button>
                          )}
                          <button className="sched-icon-btn" onClick={() => openEdit(job)} disabled={busy} title="Edit task">
                            <Pencil size={13} />
                          </button>
                          <button className="sched-icon-btn danger" onClick={() => setConfirmDeleteId(job.id)} disabled={busy} title="Delete task">
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                      <p className="sched-prompt-preview">{job.prompt}</p>
                      {job.lastError && job.lastStatus !== "running" && (
                        <div className="sched-last-error">
                          <AlertTriangle size={12} /> {job.lastError}
                        </div>
                      )}
                      <div className="sched-card-foot">
                        <button
                          className="sched-history-toggle"
                          onClick={() => setHistoryOpen((current) => ({ ...current, [job.id]: !current[job.id] }))}
                        >
                          <History size={12} /> History ({job.runs.length})
                          {job.runCount > job.runs.length ? ` · ${job.runCount} total runs` : ""}
                        </button>
                        <span className="sched-last-session">
                          {job.lastSessionId ? `Session: ${job.lastSessionId}` : ""}
                        </span>
                      </div>
                      {historyVisible && job.runs.length > 0 && (
                        <div className="sched-history">
                          {job.runs.map((run) => (
                            <div key={run.id} className={`sched-run ${run.status}`}>
                              <span className="sched-run-status"><StatusIcon status={run.status} /> {run.status}</span>
                              <span>{formatWhen(run.startedAt)}</span>
                              <span>{run.trigger}</span>
                              <span>{formatDuration(run.durationMs)}</span>
                              {run.verification && run.verification !== "none" && <span>verify: {run.verification}</span>}
                              {run.error && <span className="sched-run-error">{run.error}</span>}
                              {!run.error && run.responsePreview && <span className="sched-run-preview">{run.responsePreview}</span>}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="sched-footer">
            <div className="sched-footer-left">
              {!formOpen && (
                <button className="primary" onClick={openCreate}>
                  <Plus size={14} /> New scheduled task
                </button>
              )}
            </div>
            <label className="sched-background-row" title="Hides the window to the system tray when closed so scheduled tasks keep running">
              <Power size={13} />
              <span>
                <strong>Keep running in the system tray</strong>
                <small>Close hides Nexus instead of quitting, so schedules fire while the window is closed.</small>
              </span>
              <Toggle checked={backgroundMode} onChange={(next) => void toggleBackgroundMode(next)} title="Keep running in background" />
            </label>
          </div>
          {!backgroundMode && (
            <div className="sched-bg-note">
              <Bell size={12} /> Scheduled tasks fire while Nexus is open. Enable tray mode above (or run the headless daemon:
              {" "}<code>npm run scheduler:daemon</code>) to keep them firing after you close the window.
            </div>
          )}
        </div>
      </div>

      {jobPendingDelete && (
        <ConfirmModal
          title="Delete scheduled task?"
          message={`"${jobPendingDelete.name}" will stop running and its run history will be removed. Existing sessions created by it are kept.`}
          confirmLabel="Delete task"
          onConfirm={() => void deleteJob(jobPendingDelete.id)}
          onCancel={() => setConfirmDeleteId(null)}
        />
      )}
    </>
  );
};
