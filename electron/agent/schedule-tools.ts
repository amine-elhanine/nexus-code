// Agent tool for managing persistent scheduled tasks & one-shot reminders
// (Phase 6 — Hermes `cronjob` parity). Works against the live singleton
// ScheduledJobsService in main/daemon mode, or falls back to a store-backed
// instance in plain CLI runs.

import { z } from "zod";
import { tool, type AgentTool } from "../agentcore/tools.js";
import { describeCron, parseOneShotSchedule } from "../cron.js";
import {
  getActiveScheduledJobsService,
  ScheduledJobsService,
} from "../scheduled-jobs-service.js";
import { listScheduledJobs, saveScheduledJobs } from "../store.js";
import type { ScheduledJobMode, ScheduledJobRecord, ScheduledJobTarget } from "../scheduled-jobs-types.js";

export type ScheduleToolsOptions = {
  getService?: () => ScheduledJobsService | null;
  defaultTarget?: ScheduledJobTarget;
  defaultProjectId?: string;
  defaultProjectRoot?: string;
};

async function resolveService(options: ScheduleToolsOptions): Promise<ScheduledJobsService> {
  const live = options.getService ? options.getService() : getActiveScheduledJobsService();
  if (live) {
    await live.ready();
    return live;
  }
  const fallback = new ScheduledJobsService({
    store: { load: listScheduledJobs, save: saveScheduledJobs },
    executor: async () => { throw new Error("Fallback scheduler instance cannot execute jobs directly."); },
  });
  await fallback.ready();
  return fallback;
}

function formatJob(job: ScheduledJobRecord): string {
  const schedule = job.oneShot
    ? `once at ${job.runAt || job.nextRunAt || job.cron}`
    : `${describeCron(job.cron)} (${job.cron})${job.timezone ? ` [${job.timezone}]` : ""}`;
  const delivery = job.deliverTo ? ` → deliver:${job.deliverTo.channelId}:${job.deliverTo.chatId}` : "";
  const status = job.enabled ? "enabled" : "paused";
  const next = job.nextRunAt ? ` | next: ${job.nextRunAt}` : "";
  const last = job.lastStatus ? ` | last: ${job.lastStatus}` : "";
  return `- [${job.id}] ${job.name} (${job.target || "home"}, ${job.mode}, ${status}) — ${schedule}${delivery}${next}${last}`;
}

export function createScheduleTools(options: ScheduleToolsOptions = {}): AgentTool[] {
  const scheduleCronjob = tool(
    async (args: {
      action: "list" | "create" | "update" | "pause" | "resume" | "delete" | "run_now";
      id?: string;
      name?: string;
      prompt?: string;
      cron?: string;
      run_at?: string;
      timezone?: string;
      target?: ScheduledJobTarget;
      mode?: ScheduledJobMode;
      deliver_channel_id?: string;
      deliver_chat_id?: string;
      skills?: string[];
    }) => {
      try {
        const svc = await resolveService(options);
        switch (args.action) {
          case "list": {
            const jobs = svc.list();
            if (!jobs.length) return "No scheduled tasks configured.";
            return `Scheduled tasks (${jobs.length}):\n${jobs.map(formatJob).join("\n")}`;
          }
          case "create": {
            if (!args.name?.trim()) return "Error: `name` is required to create a scheduled task.";
            if (!args.prompt?.trim()) return "Error: `prompt` is required to create a scheduled task.";
            const isOneShot = Boolean(args.run_at?.trim());
            let runAt: string | undefined;
            if (isOneShot) {
              const parsed = parseOneShotSchedule(args.run_at!.trim());
              if (!parsed) return `Error: Invalid run_at "${args.run_at}". Use ISO-8601 or relative offset like "in 30m" / "in 2h".`;
              runAt = parsed.runAt;
            } else if (!args.cron?.trim()) {
              return "Error: Either `cron` (5-field expression or @daily/@hourly) or `run_at` (for a one-shot reminder) is required.";
            }
            const target = args.target || options.defaultTarget || "home";
            const deliverTo = args.deliver_channel_id?.trim() && args.deliver_chat_id?.trim()
              ? { channelId: args.deliver_channel_id.trim(), chatId: args.deliver_chat_id.trim() }
              : undefined;
            const job = await svc.create({
              name: args.name.trim(),
              prompt: args.prompt.trim(),
              cron: args.cron?.trim() || (isOneShot ? args.run_at!.trim() : ""),
              ...(args.timezone?.trim() ? { timezone: args.timezone.trim() } : {}),
              ...(isOneShot ? { oneShot: true, runAt } : {}),
              ...(deliverTo ? { deliverTo } : {}),
              ...(args.skills?.length ? { skills: args.skills } : {}),
              target,
              mode: args.mode || "auto",
              ...(target === "code" && options.defaultProjectId ? { projectId: options.defaultProjectId } : {}),
              ...(target === "code" && options.defaultProjectRoot ? { projectRoot: options.defaultProjectRoot } : {}),
            });
            return `Created scheduled task:\n${formatJob(job)}`;
          }
          case "update": {
            if (!args.id?.trim()) return "Error: `id` is required for update.";
            const patch: Record<string, unknown> = {};
            if (args.name !== undefined) patch.name = args.name;
            if (args.prompt !== undefined) patch.prompt = args.prompt;
            if (args.cron !== undefined) patch.cron = args.cron;
            if (args.run_at !== undefined) patch.runAt = args.run_at;
            if (args.timezone !== undefined) patch.timezone = args.timezone;
            if (args.target !== undefined) patch.target = args.target;
            if (args.mode !== undefined) patch.mode = args.mode;
            if (args.skills !== undefined) patch.skills = args.skills;
            if (args.deliver_channel_id && args.deliver_chat_id) {
              patch.deliverTo = { channelId: args.deliver_channel_id.trim(), chatId: args.deliver_chat_id.trim() };
            }
            const job = await svc.update(args.id.trim(), patch);
            return `Updated scheduled task:\n${formatJob(job)}`;
          }
          case "pause": {
            if (!args.id?.trim()) return "Error: `id` is required for pause.";
            const job = await svc.update(args.id.trim(), { enabled: false });
            return `Paused scheduled task:\n${formatJob(job)}`;
          }
          case "resume": {
            if (!args.id?.trim()) return "Error: `id` is required for resume.";
            const job = await svc.update(args.id.trim(), { enabled: true });
            return `Resumed scheduled task:\n${formatJob(job)}`;
          }
          case "delete": {
            if (!args.id?.trim()) return "Error: `id` is required for delete.";
            const ok = await svc.remove(args.id.trim());
            return ok ? `Deleted scheduled task "${args.id.trim()}".` : `Scheduled task "${args.id.trim()}" not found.`;
          }
          case "run_now": {
            if (!args.id?.trim()) return "Error: `id` is required for run_now.";
            const live = options.getService ? options.getService() : getActiveScheduledJobsService();
            if (!live) return "Cannot trigger run_now without a live scheduler service running (start Nexus desktop app or scheduler daemon).";
            const summary = live.runNow(args.id.trim());
            return `Queued immediate run (${summary.runId}) for task "${args.id.trim()}".`;
          }
          default:
            return `Unsupported action "${String(args.action)}".`;
        }
      } catch (err) {
        return `schedule_cronjob error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
    {
      name: "schedule_cronjob",
      description:
        "Create, list, update, pause, resume, delete, or trigger persistent scheduled tasks and one-shot reminders (cron or relative times like 'in 30m'). Supports optional IANA timezone, preferred skills, and delivering results to a paired gateway channel (Telegram/Discord/Slack).",
      schema: z.object({
        action: z.enum(["list", "create", "update", "pause", "resume", "delete", "run_now"]),
        id: z.string().optional().describe("Scheduled task ID (required for update/pause/resume/delete/run_now)."),
        name: z.string().max(120).optional().describe("Short task name (for create/update)."),
        prompt: z.string().max(20_000).optional().describe("Task prompt the agent will execute when fired."),
        cron: z.string().max(120).optional().describe("5-field cron expression (e.g. '0 8 * * *') or macro (@daily, @hourly, @weekly)."),
        run_at: z.string().max(80).optional().describe("For one-shot reminders: ISO-8601 timestamp or relative offset like 'in 30m', 'in 2h', 'in 1d'."),
        timezone: z.string().max(80).optional().describe("Optional IANA timezone (e.g. 'UTC', 'America/New_York', 'Europe/Paris')."),
        target: z.enum(["home", "code"]).optional().describe("Where the task runs: 'home' (general assistant) or 'code' (current workspace)."),
        mode: z.enum(["plan", "ask", "auto", "full"]).optional().describe("Execution permission mode."),
        deliver_channel_id: z.string().optional().describe("Optional gateway channel ID to deliver the run summary to."),
        deliver_chat_id: z.string().optional().describe("Optional allowlisted chat ID on that channel."),
        skills: z.array(z.string()).max(12).optional().describe("Optional skill names to hint for the run."),
      }),
    },
  );
  return [scheduleCronjob];
}
