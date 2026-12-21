#!/usr/bin/env node
// Headless Nexus scheduler daemon: runs persistent scheduled (cron) tasks
// without the Electron UI — for always-on machines / servers.
//
// Usage:
//   node scripts/scheduler-daemon.mjs            # run forever (Ctrl+C to stop)
//   node scripts/scheduler-daemon.mjs --once     # run due jobs once, wait, exit
//   node scripts/scheduler-daemon.mjs --list     # print stored jobs and exit
//
// Requires `npm run build:electron` (imports dist-electron). Uses the same
// nexus-state.json as the desktop app; do not run the desktop app AND this
// daemon against the same state at the same time (jobs would fire twice).
//
// Headless provider keys: the desktop app encrypts keys with the OS keychain
// (unavailable in plain Node), so configure providers with plaintext keys or
// export NEXUS_API_KEY (+ optional NEXUS_MODEL / NEXUS_BASE_URL /
// NEXUS_PROVIDER_KIND) in the daemon's environment.

import { parseArgs } from "node:util";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(here, "..", "dist-electron");
const distUrl = (file) => pathToFileURL(path.join(distDir, file)).href;

let mods;
try {
  const [store, serviceMod, runnerMod, commandMod, approvalMod] = await Promise.all([
    import(distUrl("store.js")),
    import(distUrl("scheduled-jobs-service.js")),
    import(distUrl("scheduled-runner.js")),
    import(distUrl("command-service.js")),
    import(distUrl("approval-service.js")),
  ]);
  mods = { store, serviceMod, runnerMod, commandMod, approvalMod };
} catch (error) {
  process.stderr.write(
    `Could not load dist-electron modules (${error?.message || error}).\nRun "npm run build:electron" first.\n`,
  );
  process.exit(3);
}

const { listScheduledJobs, saveScheduledJobs } = mods.store;
const { ScheduledJobsService } = mods.serviceMod;
const { createScheduledJobExecutor } = mods.runnerMod;
const { cancelCommandRun } = mods.commandMod;
const { cancelCommandApprovals } = mods.approvalMod;

const { values } = parseArgs({
  options: {
    once: { type: "boolean", default: false },
    list: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  process.stdout.write(
    "Usage: node scripts/scheduler-daemon.mjs [--once] [--list] [--json]\n" +
    "  (default)  Run the scheduler loop until Ctrl+C\n" +
    "  --once     Check for due jobs once, wait for them, then exit\n" +
    "  --list     Print scheduled jobs and their next run times\n",
  );
  process.exit(0);
}

function formatJob(job) {
  const next = job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : job.enabled ? "unscheduled" : "disabled";
  const last = job.lastStatus ? `last=${job.lastStatus}` : "never run";
  return `${job.enabled ? "●" : "○"} ${job.name} [${job.id}]  cron="${job.cron}"  next=${next}  mode=${job.mode}  ${last}`;
}

const service = new ScheduledJobsService({
  store: { load: listScheduledJobs, save: saveScheduledJobs },
  executor: createScheduledJobExecutor(),
  cancelActiveRun: (sessionId) => {
    cancelCommandRun(sessionId);
    cancelCommandApprovals(sessionId);
  },
  onChanged: (jobs) => {
    if (!values.json && !values.once && !values.list) {
      process.stderr.write(`[scheduler] ${jobs.length} job(s)\n`);
    }
  },
  onRunFinished: (job, run) => {
    if (values.json) {
      process.stdout.write(`${JSON.stringify({ type: "run-finished", jobId: job.id, name: job.name, run })}\n`);
      return;
    }
    const summary = run.status === "success"
      ? (run.responsePreview || "finished").split("\n")[0].slice(0, 160)
      : run.error || run.status;
    process.stdout.write(`[scheduler] ${job.name}: ${run.status} (${Math.round(run.durationMs / 1000)}s) — ${summary}\n`);
  },
  onEvent: () => { /* daemon has no live UI */ },
});

if (values.list) {
  await service.ready();
  const jobs = service.list();
  if (values.json) {
    process.stdout.write(`${JSON.stringify(jobs, null, 2)}\n`);
  } else if (!jobs.length) {
    process.stdout.write("No scheduled tasks stored.\n");
  } else {
    for (const job of jobs) process.stdout.write(`${formatJob(job)}\n`);
  }
  process.exit(0);
}

if (values.once) {
  await service.ready();
  const enqueued = await service.tick();
  if (!values.json) process.stdout.write(`[scheduler] tick enqueued ${enqueued} due job(s)\n`);
  await service.waitForIdle();
  await service.ready();
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ type: "idle", enqueued, jobs: service.list() }, null, 2)}\n`);
  }
  process.exit(0);
}

let stopping = false;
function shutdown(signal) {
  if (stopping) process.exit(0);
  stopping = true;
  process.stderr.write(`\n[scheduler] ${signal} received — stopping (cancelling active runs)…\n`);
  service.stop({ cancelRunning: true });
  setTimeout(() => process.exit(0), 1500).unref();
  void service.waitForIdle().finally(() => process.exit(0));
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

await service.ready();
const initial = service.list();
process.stdout.write(
  `[scheduler] daemon started — ${initial.length} stored job(s), ${initial.filter((j) => j.enabled).length} enabled\n`,
);
await service.start();
