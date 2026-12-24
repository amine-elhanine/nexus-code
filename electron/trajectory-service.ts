import { promises as fs } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { redactSecrets } from "./agent/run-telemetry.js";

export type TrajectoryStep = {
  step_index: number;
  timestamp: string;
  source: "USER" | "MODEL" | "TOOL" | "SYSTEM";
  type: "USER_INPUT" | "PLANNER_RESPONSE" | "TOOL_CALL" | "TOOL_RESULT" | "STATUS" | "ERROR";
  content: string;
  thinking?: string;
  tool_calls?: Array<{ name: string; args: any }>;
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number; estimatedCost: number | null };
};

// Trajectory JSONL is append-only per session and includes full tool-call
// args, so a long-lived session grew without bound. Cap: rotate once at 10
// MB (transcript.jsonl → transcript.1.jsonl), bounding a session at ~20 MB —
// recent history stays in the primary file the viewer reads.
const MAX_TRAJECTORY_BYTES = 10 * 1024 * 1024;

export class TrajectoryLogger {
  private logPath: string;
  private prevPath: string;
  private stepCount = 0;
  // Ordered, non-blocking writes: chained so the hot tool-event loop never
  // awaits disk I/O, while lines still land in step order.
  private tail: Promise<void> = Promise.resolve();

  constructor(projectRoot: string, sessionId: string) {
    const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const dir = path.join(projectRoot, ".nexus", "trajectories", safeSessionId);
    this.logPath = path.join(dir, "transcript.jsonl");
    this.prevPath = path.join(dir, "transcript.1.jsonl");
  }

  async init(): Promise<void> {
    await fs.mkdir(path.dirname(this.logPath), { recursive: true });
  }

  // Serialized behind this.tail, so no rename/write race is possible.
  private async rotateIfNeeded(): Promise<void> {
    try {
      const stat = await fs.stat(this.logPath);
      if (stat.size < MAX_TRAJECTORY_BYTES) return;
      await fs.rm(this.prevPath, { force: true });
      await fs.rename(this.logPath, this.prevPath);
    } catch { /* missing file — append continues either way */ }
  }

  log(step: Omit<TrajectoryStep, "step_index" | "timestamp">): Promise<void> {
    this.stepCount++;
    const safeToolCalls = step.tool_calls?.map((tc) => {
      try {
        return { ...tc, args: JSON.parse(redactSecrets(JSON.stringify(tc.args ?? {}))) };
      } catch {
        return { ...tc, args: redactSecrets(String(tc.args ?? "")) };
      }
    });
    const entry: TrajectoryStep = {
      step_index: this.stepCount,
      timestamp: new Date().toISOString(),
      ...step,
      content: redactSecrets(String(step.content ?? "")),
      ...(step.thinking !== undefined ? { thinking: redactSecrets(String(step.thinking)) } : {}),
      ...(safeToolCalls ? { tool_calls: safeToolCalls } : {}),
    };
    const logPath = this.logPath;
    this.tail = this.tail
      .then(async () => {
        await this.rotateIfNeeded();
        await fs.appendFile(logPath, JSON.stringify(entry) + "\n", "utf8");
      })
      .catch(() => {
        // Non-blocking log failure
      });
    return this.tail;
  }
}

export async function readSessionTrajectory(projectRoot: string, sessionId: string): Promise<TrajectoryStep[]> {
  const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const primaryPath = path.join(projectRoot, ".nexus", "trajectories", safeSessionId, "transcript.jsonl");

  for (const logPath of [primaryPath]) {
    try {
      const content = await fs.readFile(logPath, "utf8");
      const steps: TrajectoryStep[] = [];
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          steps.push(JSON.parse(line) as TrajectoryStep);
        } catch {
          // Skip malformed/truncated lines safely
        }
      }
      return steps;
    } catch {
      // try next
    }
  }
  return [];
}

export interface TrajectorySummary {
  steps: number;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number;
  bySource: Record<string, number>;
  byType: Record<string, number>;
  toolCalls: number;
  toolHistogram: Record<string, number>;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCost: number | null;
  errors: number;
}

/** Aggregated statistics over a trajectory (pure, deterministic). */
export function summarizeTrajectory(steps: TrajectoryStep[]): TrajectorySummary {
  const summary: TrajectorySummary = {
    steps: steps.length,
    startedAt: null,
    endedAt: null,
    durationMs: 0,
    bySource: {},
    byType: {},
    toolCalls: 0,
    toolHistogram: {},
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCost: null,
    errors: 0,
  };
  let totalCost = 0;
  let sawCost = false;
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    if (step.source) summary.bySource[step.source] = (summary.bySource[step.source] || 0) + 1;
    if (step.type) summary.byType[step.type] = (summary.byType[step.type] || 0) + 1;
    if (step.type === "ERROR") summary.errors++;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length) {
      summary.toolCalls += calls.length;
      for (const call of calls) {
        const name = String(call?.name || "unknown");
        summary.toolHistogram[name] = (summary.toolHistogram[name] || 0) + 1;
      }
    } else if (step.type === "TOOL_CALL") {
      summary.toolCalls++;
    }
    if (step.usage) {
      summary.inputTokens += Number(step.usage.inputTokens) || 0;
      summary.outputTokens += Number(step.usage.outputTokens) || 0;
      summary.totalTokens += Number(step.usage.totalTokens) || 0;
      if (typeof step.usage.estimatedCost === "number" && Number.isFinite(step.usage.estimatedCost)) {
        totalCost += step.usage.estimatedCost;
        sawCost = true;
      }
    }
    if (step.timestamp) {
      if (!summary.startedAt || step.timestamp < summary.startedAt) summary.startedAt = step.timestamp;
      if (!summary.endedAt || step.timestamp > summary.endedAt) summary.endedAt = step.timestamp;
    }
  }
  if (summary.startedAt && summary.endedAt) {
    const start = Date.parse(summary.startedAt);
    const end = Date.parse(summary.endedAt);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) summary.durationMs = end - start;
  }
  summary.estimatedCost = sawCost ? Math.round(totalCost * 1_000_000) / 1_000_000 : null;
  return summary;
}

export type TrajectoryExportFormat = "jsonl.gz" | "json" | "json.gz" | "summary";

export interface TrajectoryExport {
  sessionId: string;
  filename: string;
  mimeType: string;
  buffer: Buffer;
  steps: number;
  summary: TrajectorySummary;
}

function sanitizeStepForExport(step: TrajectoryStep, includeThinking: boolean): TrajectoryStep {
  const toolCalls = step.tool_calls?.map((call) => {
    try {
      return { ...call, args: JSON.parse(redactSecrets(JSON.stringify(call.args ?? {}))) };
    } catch {
      return { ...call, args: redactSecrets(String(call.args ?? "")) };
    }
  });
  return {
    ...step,
    content: redactSecrets(String(step.content ?? "")),
    ...(step.thinking !== undefined
      ? { thinking: includeThinking ? redactSecrets(String(step.thinking)) : "[omitted]" }
      : {}),
    ...(toolCalls ? { tool_calls: toolCalls } : {}),
  };
}

/**
 * Exports a session trajectory (Phase 5): gzip-compressed JSONL (default),
 * plain/compressed JSON with summary + steps, or a summary-only JSON. Secrets
 * are redacted again at export time; thinking is included unless disabled.
 */
export async function exportSessionTrajectory(
  projectRoot: string,
  sessionId: string,
  options: { format?: TrajectoryExportFormat; includeThinking?: boolean } = {}
): Promise<TrajectoryExport> {
  const steps = await readSessionTrajectory(projectRoot, sessionId);
  if (!steps.length) throw new Error(`No trajectory recorded for session "${sessionId}".`);
  const safeId = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "session";
  const summary = summarizeTrajectory(steps);
  const format: TrajectoryExportFormat =
    options.format === "json" || options.format === "json.gz" || options.format === "summary" ? options.format : "jsonl.gz";
  const base = { sessionId, filename: "", mimeType: "", buffer: Buffer.alloc(0), steps: steps.length, summary };
  if (format === "summary") {
    const body = JSON.stringify({ sessionId, exportedAt: new Date().toISOString(), summary }, null, 2) + "\n";
    return { ...base, filename: `session-${safeId}-summary.json`, mimeType: "application/json", buffer: Buffer.from(body, "utf8") };
  }
  const sanitized = steps.map((step) => sanitizeStepForExport(step, options.includeThinking !== false));
  if (format === "json" || format === "json.gz") {
    const body = JSON.stringify({ sessionId, exportedAt: new Date().toISOString(), summary, steps: sanitized }, null, 2) + "\n";
    const raw = Buffer.from(body, "utf8");
    if (format === "json.gz") {
      return { ...base, filename: `session-${safeId}-trajectory.json.gz`, mimeType: "application/gzip", buffer: gzipSync(raw) };
    }
    return { ...base, filename: `session-${safeId}-trajectory.json`, mimeType: "application/json", buffer: raw };
  }
  const lines = sanitized.map((step) => JSON.stringify(step)).join("\n") + "\n";
  return {
    ...base,
    filename: `session-${safeId}-trajectory.jsonl.gz`,
    mimeType: "application/gzip",
    buffer: gzipSync(Buffer.from(lines, "utf8")),
  };
}
