#!/usr/bin/env node
/**
 * Closed-loop self-improvement evaluation & paired-ablation harness.
 *
 * Compares baseline vs. candidate telemetry records (pass rate, repair count,
 * tool calls, cost, and user undo rate) to confirm self-improvement changes
 * produce measurable gains rather than regressions.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function summarizeSet(runs) {
  const list = Array.isArray(runs) ? runs : [];
  if (list.length === 0) {
    return { count: 0, passRate: 0, avgRepairs: 0, avgToolCalls: 0, avgCost: 0, undoRate: 0 };
  }
  let passed = 0;
  let verified = 0;
  let repairs = 0;
  let tools = 0;
  let cost = 0;
  let undone = 0;
  for (const r of list) {
    if (r?.verification === "passed" || r?.verification === "failed") {
      verified++;
      if (r.verification === "passed") passed++;
    }
    repairs += Number(r?.repairs || 0);
    tools += Number(r?.toolCalls || 0);
    cost += Number(r?.estimatedCost || 0);
    if (r?.userFeedback === "undone") undone++;
  }
  const n = list.length;
  return {
    count: n,
    passRate: verified > 0 ? Math.round((passed / verified) * 1000) / 1000 : 0,
    avgRepairs: Math.round((repairs / n) * 1000) / 1000,
    avgToolCalls: Math.round((tools / n) * 100) / 100,
    avgCost: Math.round((cost / n) * 1_000_000) / 1_000_000,
    undoRate: Math.round((undone / n) * 1000) / 1000,
  };
}

export function evaluateAblation(baselineRuns, candidateRuns) {
  const baseline = summarizeSet(baselineRuns);
  const candidate = summarizeSet(candidateRuns);
  const delta = {
    passRate: Math.round((candidate.passRate - baseline.passRate) * 1000) / 1000,
    avgRepairs: Math.round((candidate.avgRepairs - baseline.avgRepairs) * 1000) / 1000,
    avgToolCalls: Math.round((candidate.avgToolCalls - baseline.avgToolCalls) * 100) / 100,
    avgCost: Math.round((candidate.avgCost - baseline.avgCost) * 1_000_000) / 1_000_000,
    undoRate: Math.round((candidate.undoRate - baseline.undoRate) * 1000) / 1000,
  };
  const improved =
    candidate.count > 0 &&
    delta.passRate >= 0 &&
    delta.undoRate <= 0 &&
    (delta.passRate > 0 || delta.avgRepairs < 0 || delta.avgToolCalls < 0 || delta.undoRate < 0);
  return { baseline, candidate, delta, improved };
}

async function loadOutcomeFile(filePath) {
  const raw = await fs.readFile(path.resolve(filePath), "utf8");
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) return JSON.parse(trimmed);
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--smoke")) {
    const syntheticBaseline = [
      { verification: "failed", repairs: 2, toolCalls: 14, estimatedCost: 0.04, userFeedback: "none" },
      { verification: "passed", repairs: 2, toolCalls: 12, estimatedCost: 0.03, userFeedback: "undone" },
      { verification: "passed", repairs: 1, toolCalls: 10, estimatedCost: 0.02, userFeedback: "none" },
    ];
    const syntheticCandidate = [
      { verification: "passed", repairs: 0, toolCalls: 8, estimatedCost: 0.02, userFeedback: "accepted" },
      { verification: "passed", repairs: 1, toolCalls: 9, estimatedCost: 0.025, userFeedback: "accepted" },
      { verification: "passed", repairs: 0, toolCalls: 7, estimatedCost: 0.015, userFeedback: "none" },
    ];
    const report = evaluateAblation(syntheticBaseline, syntheticCandidate);
    if (!report.improved || report.delta.passRate <= 0 || report.delta.avgRepairs >= 0) {
      console.error("Smoke ablation failed:", JSON.stringify(report, null, 2));
      process.exit(1);
    }
    console.log(JSON.stringify({ mode: "smoke", ...report }, null, 2));
    return;
  }

  const baseIdx = args.indexOf("--baseline");
  const candIdx = args.indexOf("--candidate");
  if (baseIdx < 0 || candIdx < 0 || !args[baseIdx + 1] || !args[candIdx + 1]) {
    console.error("Usage: node scripts/self-improve-eval.mjs --smoke | --baseline <file> --candidate <file>");
    process.exit(2);
  }
  const [baselineRuns, candidateRuns] = await Promise.all([
    loadOutcomeFile(args[baseIdx + 1]),
    loadOutcomeFile(args[candIdx + 1]),
  ]);
  const report = evaluateAblation(baselineRuns, candidateRuns);
  console.log(JSON.stringify(report, null, 2));
  if (!report.improved) process.exit(1);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
