#!/usr/bin/env node
// Batch evaluation runner (Phase 5 — Hermes parity): executes a manifest of
// agent tasks in fresh disposable workspaces and validates each case with
// objective checks (files, commands, response text).
//
// Usage:
//   node scripts/eval-batch.mjs --manifest cases.json [--out results.json]
//       [--provider <id|label>] [--model <name>] [--api-key <key>] [--base-url <url>]
//       [--timeout-ms 300000]
//
// Manifest formats:
//   JSON:  { "cases": [ { "id": "...", "kind": "code"|"general", "request": "...",
//             "mode": "auto", "setup": { "files": { "path": "content" } },
//             "checks": [ { "type": "file-contains", "path": "out.txt", "text": "hi" } ] } ] }
//   or a bare array of cases, or .jsonl (one case per line).
//
// Exits 0 when every selected case passes, 1 when any case fails, 2 on setup
// errors (missing manifest, no usable provider).

import { parseArgs } from "node:util";
import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";
import {
  agentEvalReadinessError,
  evaluateBatchChecks,
  redactEvalOutput,
  resolveAgentEvalRuntime,
} from "./eval-runner-utils.mjs";

const { values } = parseArgs({
  options: {
    manifest: { type: "string" },
    out: { type: "string" },
    provider: { type: "string" },
    model: { type: "string" },
    "api-key": { type: "string" },
    "base-url": { type: "string" },
    "timeout-ms": { type: "string" },
    "only": { type: "string" },
  },
});

const usage = () => {
  process.stderr.write(
    "Usage: node scripts/eval-batch.mjs --manifest <cases.json|.jsonl> [--out results.json] [--only id1,id2] [--provider <id|label>] [--model <name>] [--api-key <key>] [--base-url <url>] [--timeout-ms 300000]\n"
  );
};

if (!values.manifest) {
  usage();
  process.exit(2);
}

async function loadManifest(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    throw new Error(`Could not read manifest ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const trimmed = String(raw || "").trim();
  if (!trimmed) throw new Error("Manifest is empty.");
  const parseJsonl = () =>
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, index) => {
        try {
          return JSON.parse(line);
        } catch {
          throw new Error(`Invalid JSON on manifest line ${index + 1}.`);
        }
      });
  if (/\.jsonl$/i.test(filePath)) return parseJsonl();
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.cases)) return parsed.cases;
    throw new Error("Manifest JSON must be an array of cases or { cases: [...] }.");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Manifest JSON must be")) throw error;
    // Fallback: a .json file holding JSONL lines.
    try {
      const lines = parseJsonl();
      if (lines.length > 1) return lines;
    } catch { /* use the original JSON error below */ }
    throw error instanceof Error ? error : new Error(String(error));
  }
}

let cases;
try {
  cases = await loadManifest(path.resolve(values.manifest));
  if (!Array.isArray(cases) || cases.length === 0) throw new Error("Manifest contains no cases.");
  for (const [index, testCase] of cases.entries()) {
    if (!testCase || typeof testCase !== "object" || !String(testCase.request || "").trim()) {
      throw new Error(`Case #${index + 1} is missing a non-empty "request".`);
    }
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}

const onlyIds = values.only ? new Set(String(values.only).split(",").map((id) => id.trim()).filter(Boolean)) : null;
if (onlyIds) {
  cases = cases.filter((testCase, index) => onlyIds.has(String(testCase.id || `case-${index + 1}`)));
  if (!cases.length) {
    process.stderr.write("--only matched no cases in the manifest.\n");
    process.exit(2);
  }
}

const timeoutMsRaw = values["timeout-ms"] === undefined ? 300_000 : Number(values["timeout-ms"]);
if (!Number.isSafeInteger(timeoutMsRaw) || timeoutMsRaw < 5_000 || timeoutMsRaw > 1_800_000) {
  process.stderr.write("--timeout-ms must be an integer from 5000 to 1800000.\n");
  process.exit(2);
}

// ── Provider resolution (mirrors eval-agent.mjs) ────────────────────────────
const providerStore = await import("../dist-electron/store.js");
const { PROVIDERS } = await import("../dist-electron/providers.js");
const configuredProviders = await providerStore.listProviders().catch(() => []);
const explicitApiKey = values["api-key"] || process.env.NEXUS_API_KEY || process.env.OPENAI_API_KEY || "";
const runtime = resolveAgentEvalRuntime({
  providers: configuredProviders,
  providerSelection: values.provider,
  modelSelection: values.model,
  apiKey: explicitApiKey,
  env: process.env,
});
const providerKind = runtime.configuredProvider?.provider || runtime.providerKind || "openai";
const providerEnvKey = PROVIDERS.find((definition) => definition.id === providerKind)?.envKey || "OPENAI_API_KEY";
const readinessError = agentEvalReadinessError({
  runtime,
  providerSelection: values.provider,
  apiKey: explicitApiKey,
  providerEnvKey,
  env: process.env,
  baseUrl: values["base-url"],
});
if (readinessError) {
  process.stderr.write(`${readinessError}\n`);
  process.exit(2);
}
const explicitBaseUrl = values["base-url"] || process.env.NEXUS_BASE_URL || "";
const provider = runtime.configuredProvider
  ? {
      ...runtime.configuredProvider,
      ...(explicitApiKey ? { apiKey: explicitApiKey } : {}),
      ...(explicitBaseUrl ? { baseUrl: explicitBaseUrl } : {}),
    }
  : {
      id: "headless",
      label: "Headless",
      provider: providerKind,
      apiKey: explicitApiKey || process.env[providerEnvKey] || "",
      baseUrl: explicitBaseUrl || undefined,
      models: [],
    };
const model = runtime.model || provider.models?.[0] || process.env.OPENAI_MODEL || "gpt-4.1-mini";
const secrets = [explicitApiKey, provider.apiKey, process.env.NEXUS_API_KEY, process.env.OPENAI_API_KEY, process.env[providerEnvKey]]
  .filter((secret) => typeof secret === "string" && secret.length >= 6);

// ── Execution ───────────────────────────────────────────────────────────────
const { runProjectAgent } = await import("../dist-electron/agent-service.js");
const { getAgentBackend, beginCommandRun, endCommandRun, cancelCommandRun, isCommandRunCancelled } = await import(
  "../dist-electron/command-service.js"
);
const { parseDisabledPromptAssets } = await import("../dist-electron/prompt-assets.js");

const results = [];
let passedCount = 0;
for (const [index, testCase] of cases.entries()) {
  const id = String(testCase.id || `case-${index + 1}`);
  const kind = testCase.kind === "general" ? "general" : "code";
  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), `nexus-eval-batch-${id.replace(/[^a-z0-9_-]/gi, "-").slice(0, 32)}-`));
  const workspace = path.join(runRoot, "workspace");
  const runId = `eval-batch-${id}-${Date.now().toString(36)}`;
  await fs.mkdir(workspace, { recursive: true });
  let setupFilesWritten = 0;
  for (const [relPath, content] of Object.entries(testCase.setup?.files || {})) {
    const target = path.resolve(workspace, String(relPath));
    if (target !== path.resolve(workspace) && !target.startsWith(path.resolve(workspace) + path.sep)) continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, String(content), "utf8");
    setupFilesWritten++;
  }
  beginCommandRun(runId);
  const startedAt = Date.now();
  let response = "";
  let verification = "none";
  let runError = null;
  let timedOut = false;
  try {
    const { backend } = await getAgentBackend(
      { id: runId, name: id, root: workspace, createdAt: "", updatedAt: "", memory: "", sessions: [] },
      { runId, readOnly: false, fullAccess: true }
    );
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        cancelCommandRun(runId);
      } catch { /* ignore */ }
    }, timeoutMsRaw);
    try {
      const result = await runProjectAgent({
        projectRoot: workspace,
        telemetryRoot: workspace,
        sessionId: runId,
        request: String(testCase.request),
        settings: {
          provider,
          model,
          apiKey: provider.apiKey,
          baseUrl: provider.baseUrl,
          ...(testCase.contextWindow ? { contextWindow: Number(testCase.contextWindow) } : {}),
        },
        memory: { projectMemory: "", sessionMemory: "" },
        history: [],
        mode: testCase.mode === "plan" ? "plan" : "auto",
        taskKind: kind,
        skillsMode: kind === "general" ? "home" : "code",
        agentBackend: backend,
        disabledPromptAssets: testCase.withoutAssets ? parseDisabledPromptAssets(testCase.withoutAssets) : undefined,
        onEvent: () => {},
        isCancelled: () => isCommandRunCancelled(runId),
        onUserQuestion: async () => null,
      });
      response = String(result?.response || "");
      verification = String(result?.verification || "none");
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    runError = error instanceof Error ? error.message : String(error);
  }
  const checks = await evaluateBatchChecks(workspace, testCase.checks || [], { response, env: process.env });
  endCommandRun(runId);
  const passed = !runError && !timedOut && checks.every((check) => check.passed) && (checks.length > 0 || response.trim().length > 0);
  if (passed) passedCount++;
  results.push({
    id,
    kind,
    passed,
    durationMs: Date.now() - startedAt,
    setupFiles: setupFilesWritten,
    verification,
    error: runError ? redactEvalOutput(runError, secrets) : timedOut ? `Timed out after ${timeoutMsRaw}ms` : null,
    checks,
    responsePreview: redactEvalOutput(response, secrets).replace(/\s+/g, " ").trim().slice(0, 400),
  });
  process.stderr.write(`[eval-batch] ${id}: ${passed ? "PASS" : "FAIL"} (${Date.now() - startedAt}ms)\n`);
  await fs.rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
}

const report = {
  version: 1,
  generatedAt: new Date().toISOString(),
  model,
  provider: provider.label || provider.provider || provider.id,
  total: results.length,
  passed: passedCount,
  failed: results.length - passedCount,
  passRate: results.length ? Math.round((passedCount / results.length) * 1000) / 1000 : 0,
  cases: results,
};

if (values.out) {
  const outPath = path.resolve(values.out);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exit(report.failed > 0 ? 1 : 0);
