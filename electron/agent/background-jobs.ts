// Background command execution for agent runs (G4 parity: OpenCode's
// `background: true` shells / ZCode's background commands).
//
// A long build, install or dev-server command must not hold the whole agent
// turn hostage while the model has nothing to do but wait. These tools start
// a command through the SAME executeCommand pipeline (policy gates, approval
// prompts, env scrub, run-scoped abort) without awaiting it, and expose
// job_status + stop_background_job so the agent can collect output or cleanly
// terminate lingering dev servers and long-running background jobs.

import { z } from "zod";
import { tool } from "../agentcore/tools.js";
import { beginCommandRun, cancelCommandRun, endCommandRun, executeCommand, getRunAbortSignal } from "../command-service.js";
import type { CommandPolicy } from "../permissions.js";

const MAX_OUTPUT_TAIL_CHARS = 2_000;
const MAX_ACTIVE_JOBS = 3;

type BackgroundJob = {
  id: string;
  jobRunId: string;
  command: string;
  startedAt: number;
  settled: boolean;
  stopped: boolean;
  exitCode: number | null;
  failed: boolean;
  outputTail: string;
};

export function createBackgroundTools(options: {
  projectRoot: string;
  runId?: string;
  fullAccess?: boolean;
  /** Pinned command policy inherited from the parent run. */
  policy?: CommandPolicy;
  policyTrusted?: boolean;
  /** Tests/headless: disable the approval prompt inside the job. */
  requireApproval?: boolean;
}) {
  const jobs = new Map<string, BackgroundJob>();
  let counter = 0;

  const tailOf = (text: string): string => {
    const cleaned = String(text || "");
    return cleaned.length > MAX_OUTPUT_TAIL_CHARS ? `…${cleaned.slice(-MAX_OUTPUT_TAIL_CHARS)}` : cleaned;
  };

  const describe = (job: BackgroundJob): string => {
    const seconds = Math.round((Date.now() - job.startedAt) / 100) / 10;
    const status = job.stopped
      ? "stopped by agent"
      : job.settled
        ? (job.failed ? `FAILED (exit ${job.exitCode})` : `completed (exit ${job.exitCode})`)
        : "still running";
    return `job ${job.id} · ${status} · ${seconds}s elapsed\ncommand: ${job.command}\noutput (tail):\n${job.outputTail || "(no output yet)"}`;
  };

  const runBackground = tool(
    async ({ command }: { command: string }) => {
      const activeCount = [...jobs.values()].filter((job) => !job.settled).length;
      if (activeCount >= MAX_ACTIVE_JOBS) {
        return `[run_background refused: ${MAX_ACTIVE_JOBS} jobs are already running. Collect results with job_status or stop one with stop_background_job before starting more.]`;
      }
      counter += 1;
      const id = `bg_${counter}`;
      const jobRunId = `${options.runId || "bg"}:${id}:${Date.now()}`;
      const job: BackgroundJob = {
        id,
        jobRunId,
        command,
        startedAt: Date.now(),
        settled: false,
        stopped: false,
        exitCode: null,
        failed: false,
        outputTail: "",
      };
      jobs.set(id, job);

      // Register isolated per-job runId so stop_background_job can kill this
      // exact process tree without cancelling the parent agent turn, while still
      // forwarding parent run cancellation down to the child job.
      beginCommandRun(jobRunId);
      const parentSignal = options.runId ? getRunAbortSignal(options.runId) : undefined;
      const onParentAbort = () => cancelCommandRun(jobRunId);
      if (parentSignal) {
        if (parentSignal.aborted) onParentAbort();
        else parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }

      const promise = executeCommand(options.projectRoot, command, {
        runId: jobRunId,
        requireApproval: options.requireApproval ?? true,
        fullAccess: options.fullAccess,
        ...(options.policy !== undefined ? { policy: options.policy, policyTrusted: options.policyTrusted } : {}),
        onOutput: (chunk) => {
          job.outputTail = tailOf(job.outputTail + chunk);
        },
      });
      void promise
        .then((result) => {
          if (!job.stopped) {
            job.settled = true;
            job.exitCode = (result as any)?.exitCode ?? 0;
            job.failed = job.exitCode !== 0;
          }
          job.outputTail = tailOf(String((result as any)?.output ?? "") || job.outputTail);
        })
        .catch((error) => {
          if (!job.stopped) {
            job.settled = true;
            job.failed = true;
            job.exitCode = (error as any)?.exitCode ?? 1;
          }
          job.outputTail = tailOf(`${job.outputTail}\n${error?.message || String(error)}`);
        })
        .finally(() => {
          parentSignal?.removeEventListener("abort", onParentAbort);
          endCommandRun(jobRunId);
        });
      return [
        `Background job ${id} started (approval and policy gates apply — a prompt may appear while it waits).`,
        `Do NOT sleep or poll in a loop: continue other work and call job_status ONCE after you expect this to have finished, or stop_background_job("${id}") when finished with a server.`,
        `Current output tail:`,
        job.outputTail || "(no output yet)",
      ].join("\n");
    },
    {
      name: "run_background",
      description:
        "Start a long-running shell command (build, install, dev server, test suite) in the background and continue working immediately. " +
        "Returns a job id right away. The command runs under the exact same permission pipeline as execute (policy + approval). " +
        "Do not sleep-poll: do other useful work, check job_status once, and call stop_background_job when a dev server is no longer needed. Foreground execute is still right for quick commands.",
      schema: z.object({
        command: z.string().min(1).max(8_000).describe("The shell command to run in the background."),
      }),
    }
  );

  const jobStatus = tool(
    async ({ jobId }: { jobId?: string }) => {
      if (jobId) {
        const job = jobs.get(jobId);
        if (!job) return `[job_status: unknown job "${jobId}". Known jobs: ${[...jobs.keys()].join(", ") || "none"}]`;
        return describe(job);
      }
      if (jobs.size === 0) return "[job_status: no background jobs have been started this run.]";
      return [...jobs.values()].map(describe).join("\n\n");
    },
    {
      name: "job_status",
      description:
        "Check background jobs started with run_background: status, elapsed time and the last 2000 characters of output. " +
        "Call WITHOUT an id for a one-line summary of every job, or with a specific job id for its full tail. " +
        "Check once after you expect completion — not in a polling loop.",
      schema: z.object({
        jobId: z.string().max(40).optional().describe("Specific job id (e.g. bg_1). Omit to summarize all jobs."),
      }),
    }
  );

  const stopBackground = tool(
    async ({ jobId }: { jobId: string }) => {
      const id = String(jobId || "").trim();
      const job = jobs.get(id);
      if (!job) {
        return `[stop_background_job: unknown job "${id}". Known jobs: ${[...jobs.keys()].join(", ") || "none"}]`;
      }
      if (job.settled) {
        return `Background job ${id} already finished (${job.stopped ? "stopped" : `exit ${job.exitCode}`}).`;
      }
      job.stopped = true;
      job.settled = true;
      job.failed = false;
      cancelCommandRun(job.jobRunId);
      endCommandRun(job.jobRunId);
      return `Stopped background job ${id} (${job.command}).\nLast output tail:\n${job.outputTail || "(no output yet)"}`;
    },
    {
      name: "stop_background_job",
      description:
        "Terminate a running background job (e.g. a dev server or hung build) started with run_background by its job id.",
      schema: z.object({
        jobId: z.string().min(1).max(40).describe("Background job id to stop (e.g. bg_1)."),
      }),
    }
  );

  return [runBackground, jobStatus, stopBackground];
}
