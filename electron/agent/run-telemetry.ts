import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../atomic-write.js";
import { vaultService } from "../vault/vault-service.js";

export type RunFeedback = "none" | "undone" | "accepted" | "positive" | "negative";

export interface RunOutcomeRecord {
  version: 1;
  runId: string;
  sessionId: string;
  timestamp: string;
  mode: string;
  taskKind: "code" | "general";
  model: string;
  provider: string;
  verification: "passed" | "failed" | "interrupted" | "none";
  repairs: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCost: number | null;
  durationMs: number;
  changedFilesCount: number;
  lessonsExtracted: number;
  lessonsApplied?: string[];
  skillsLoaded?: string[];
  factsApplied?: string[];
  requestSummary: string;
  userFeedback?: RunFeedback;
}

export interface TelemetrySummary {
  totalRuns: number;
  passedRuns: number;
  failedRuns: number;
  interruptedRuns: number;
  undoneRuns: number;
  totalRepairs: number;
  totalCost: number;
  totalTokens: number;
  avgDurationMs: number;
  avgToolCalls: number;
  passRate: number | null;
  recent: RunOutcomeRecord[];
}

const MAX_OUTCOME_LINES = 1500;
const RETAIN_OUTCOME_LINES = 1000;
const writeQueues = new Map<string, Promise<unknown>>();

function withPathLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath);
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.then(
    () => undefined,
    () => undefined
  );
  writeQueues.set(key, settled);
  settled.finally(() => {
    if (writeQueues.get(key) === settled) writeQueues.delete(key);
  });
  return next;
}

/**
 * Redacts API keys, bearer tokens, URL credentials, and env-style secrets from
 * persisted telemetry strings before writing to disk.
 */
export function redactSecrets(text: string): string {
  if (!text) return "";
  let out = String(text);
  // Embedded URL basic-auth / token credentials: https://user:secret@host -> https://[REDACTED]@host
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)(@)/gi, "$1[REDACTED]$3");
  // Common provider/platform token prefixes
  out = out.replace(/\bsk-(?:proj-|ant-[a-z0-9_-]*|svcacct-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_KEY]");
  out = out.replace(/\bAIza[0-9A-Za-z_-]{18,}\b/g, "[REDACTED_KEY]");
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, "[REDACTED_KEY]");
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_KEY]");
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_KEY]");
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{10,}\b/gi, "Bearer [REDACTED_TOKEN]");
  out = out.replace(/\bBasic\s+[A-Za-z0-9+/=]{10,}\b/gi, "Basic [REDACTED_TOKEN]");
  // Key-value assignments like API_KEY="...", OPENAI_KEY=..., token: "..."
  out = out.replace(
    /\b([A-Z0-9_]*(?:API_KEY|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PASSWORD|PASSWD|DATABASE_URL))\b(\s*[:=]\s*)(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s"'`,;]{6,})/gi,
    "$1$2[REDACTED]"
  );
  return vaultService.redactSecrets(out);
}

export function telemetryOutcomesPath(projectRoot: string): string {
  return path.join(projectRoot, ".nexus", "telemetry", "outcomes.jsonl");
}

function normalizeOutcomeRecord(
  input: Omit<RunOutcomeRecord, "version" | "runId" | "timestamp"> & { runId?: string; timestamp?: string }
): RunOutcomeRecord {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const cost =
    typeof input.estimatedCost === "number" && Number.isFinite(input.estimatedCost) && input.estimatedCost >= 0
      ? Math.round(input.estimatedCost * 1_000_000) / 1_000_000
      : null;
  return {
    version: 1,
    runId: input.runId && String(input.runId).trim() ? String(input.runId).trim().slice(0, 80) : `run_${crypto.randomUUID()}`,
    sessionId: String(input.sessionId || "").trim().slice(0, 120),
    timestamp: input.timestamp || new Date().toISOString(),
    mode: String(input.mode || "auto").slice(0, 32),
    taskKind: input.taskKind === "general" ? "general" : "code",
    model: String(input.model || "unknown").slice(0, 120),
    provider: redactSecrets(String(input.provider || "unknown").slice(0, 80)),
    verification:
      input.verification === "passed" || input.verification === "failed" || input.verification === "interrupted"
        ? input.verification
        : "none",
    repairs: Math.floor(num(input.repairs)),
    toolCalls: Math.floor(num(input.toolCalls)),
    inputTokens: Math.floor(num(input.inputTokens)),
    outputTokens: Math.floor(num(input.outputTokens)),
    totalTokens: Math.floor(num(input.totalTokens)),
    estimatedCost: cost,
    durationMs: Math.floor(num(input.durationMs)),
    changedFilesCount: Math.floor(num(input.changedFilesCount)),
    lessonsExtracted: Math.floor(num(input.lessonsExtracted)),
    ...(Array.isArray(input.lessonsApplied) && input.lessonsApplied.length > 0
      ? { lessonsApplied: input.lessonsApplied.map((id) => String(id).slice(0, 80)).slice(0, 20) }
      : {}),
    ...(Array.isArray(input.skillsLoaded) && input.skillsLoaded.length > 0
      ? {
          skillsLoaded: [
            ...new Set(
              input.skillsLoaded
                .map((name) => String(name).trim().slice(0, 80))
                .filter(Boolean)
            ),
          ].slice(0, 20),
        }
      : {}),
    ...(Array.isArray(input.factsApplied) && input.factsApplied.length > 0
      ? {
          factsApplied: [
            ...new Set(
              input.factsApplied
                .map((id) => String(id).trim().slice(0, 80))
                .filter(Boolean)
            ),
          ].slice(0, 60),
        }
      : {}),
    requestSummary: redactSecrets(String(input.requestSummary || "")).replace(/\s+/g, " ").trim().slice(0, 280),
    ...(input.userFeedback ? { userFeedback: input.userFeedback } : {}),
  };
}

function parseOutcomeLines(raw: string): RunOutcomeRecord[] {
  const out: RunOutcomeRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<RunOutcomeRecord>;
      if (parsed && typeof parsed === "object" && typeof parsed.runId === "string" && typeof parsed.verification === "string") {
        out.push(parsed as RunOutcomeRecord);
      }
    } catch {
      // Skip corrupted lines rather than failing telemetry reads.
    }
  }
  return out;
}

export async function recordRunOutcome(
  projectRoot: string,
  input: Omit<RunOutcomeRecord, "version" | "runId" | "timestamp"> & { runId?: string; timestamp?: string }
): Promise<RunOutcomeRecord | null> {
  if (!projectRoot) return null;
  const filePath = telemetryOutcomesPath(projectRoot);
  const record = normalizeOutcomeRecord(input);
  await withPathLock(filePath, async () => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    let existingLines: string[] = [];
    try {
      const current = await fs.readFile(filePath, "utf8");
      existingLines = current.split(/\r?\n/).filter((l) => l.trim().length > 0);
    } catch {
      existingLines = [];
    }
    const serialized = JSON.stringify(record);
    if (existingLines.length >= MAX_OUTCOME_LINES) {
      const trimmed = existingLines.slice(-(RETAIN_OUTCOME_LINES - 1));
      trimmed.push(serialized);
      await writeFileAtomic(filePath, `${trimmed.join("\n")}\n`);
    } else {
      await fs.appendFile(filePath, `${serialized}\n`, "utf8");
    }
  });
  return record;
}

export async function readRunOutcomes(projectRoot: string, limit = 200): Promise<RunOutcomeRecord[]> {
  if (!projectRoot) return [];
  const filePath = telemetryOutcomesPath(projectRoot);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = parseOutcomeLines(raw);
    const cap = Math.max(0, Math.floor(limit));
    return cap > 0 && parsed.length > cap ? parsed.slice(-cap) : parsed;
  } catch {
    return [];
  }
}

export async function recordUserFeedback(
  projectRoot: string,
  sessionId: string,
  feedback: RunFeedback
): Promise<{ updated: boolean; appliedLessonIds: string[]; skillsLoaded: string[]; factsApplied: string[] }> {
  if (!projectRoot || !sessionId) return { updated: false, appliedLessonIds: [], skillsLoaded: [], factsApplied: [] };
  const filePath = telemetryOutcomesPath(projectRoot);
  return withPathLock(filePath, async () => {
    let raw = "";
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch {
      return { updated: false, appliedLessonIds: [], skillsLoaded: [], factsApplied: [] };
    }
    const records = parseOutcomeLines(raw);
    let idx = -1;
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].sessionId === sessionId) {
        idx = i;
        break;
      }
    }
    if (idx < 0) return { updated: false, appliedLessonIds: [], skillsLoaded: [], factsApplied: [] };
    records[idx] = { ...records[idx], userFeedback: feedback };
    const nextContent = `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
    await writeFileAtomic(filePath, nextContent);
    return {
      updated: true,
      appliedLessonIds: Array.isArray(records[idx].lessonsApplied) ? [...records[idx].lessonsApplied!] : [],
      skillsLoaded: Array.isArray(records[idx].skillsLoaded) ? [...records[idx].skillsLoaded!] : [],
      factsApplied: Array.isArray(records[idx].factsApplied) ? [...records[idx].factsApplied!] : [],
    };
  });
}

export async function summarizeTelemetry(projectRoot: string, maxRecords = 500): Promise<TelemetrySummary> {
  const records = await readRunOutcomes(projectRoot, maxRecords);
  if (records.length === 0) {
    return {
      totalRuns: 0,
      passedRuns: 0,
      failedRuns: 0,
      interruptedRuns: 0,
      undoneRuns: 0,
      totalRepairs: 0,
      totalCost: 0,
      totalTokens: 0,
      avgDurationMs: 0,
      avgToolCalls: 0,
      passRate: null,
      recent: [],
    };
  }
  let passedRuns = 0;
  let failedRuns = 0;
  let interruptedRuns = 0;
  let undoneRuns = 0;
  let totalRepairs = 0;
  let totalCost = 0;
  let totalTokens = 0;
  let totalDuration = 0;
  let totalTools = 0;

  for (const r of records) {
    if (r.verification === "passed") passedRuns++;
    else if (r.verification === "failed") failedRuns++;
    else if (r.verification === "interrupted") interruptedRuns++;
    if (r.userFeedback === "undone") undoneRuns++;
    totalRepairs += r.repairs || 0;
    totalCost += r.estimatedCost || 0;
    totalTokens += r.totalTokens || 0;
    totalDuration += r.durationMs || 0;
    totalTools += r.toolCalls || 0;
  }

  const verifiedDenominator = passedRuns + failedRuns;
  return {
    totalRuns: records.length,
    passedRuns,
    failedRuns,
    interruptedRuns,
    undoneRuns,
    totalRepairs,
    totalCost: Math.round(totalCost * 10_000) / 10_000,
    totalTokens,
    avgDurationMs: Math.round(totalDuration / records.length),
    avgToolCalls: Math.round((totalTools / records.length) * 10) / 10,
    passRate: verifiedDenominator > 0 ? Math.round((passedRuns / verifiedDenominator) * 1000) / 1000 : null,
    recent: records.slice(-15).reverse(),
  };
}
