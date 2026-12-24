import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";

const {
  shouldProposeSkillCandidate,
  buildSkillCandidatePrompt,
  parseSkillCandidate,
  saveAutoSkillCandidate,
  recordSkillOutcome,
  loadSkillStats,
  buildSkillPatchPrompt,
  parseSkillPatch,
  upsertSkillPatchCandidate,
  loadSkillCandidates,
  applySkillPatchCandidate,
  dismissSkillPatchCandidate,
  findLoadedSkillInfo,
} = await import("../dist-electron/agent/self-improvement.js");

const { listSkills, createSkill } = await import("../dist-electron/skills-service.js");
const { recordRunOutcome, recordUserFeedback, readRunOutcomes } = await import("../dist-electron/agent/run-telemetry.js");

function withGlobalSkillsDir(t, dir) {
  const prev = process.env.NEXUS_GLOBAL_SKILLS_DIR;
  process.env.NEXUS_GLOBAL_SKILLS_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.NEXUS_GLOBAL_SKILLS_DIR;
    else process.env.NEXUS_GLOBAL_SKILLS_DIR = prev;
  });
}

test("1. shouldProposeSkillCandidate gates complex successful runs only", () => {
  const longResponse = "Completed the workflow with verified steps. ".repeat(6);
  const base = { repairs: 0, toolCalls: 0, changedFilesCount: 0, request: "Refactor the scheduler retry flow", response: longResponse };

  // Code: requires passed verification + complexity signal
  assert.equal(shouldProposeSkillCandidate({ ...base, taskKind: "code", verification: "passed", toolCalls: 12 }), true);
  assert.equal(shouldProposeSkillCandidate({ ...base, taskKind: "code", verification: "passed", repairs: 1, toolCalls: 2 }), true);
  assert.equal(shouldProposeSkillCandidate({ ...base, taskKind: "code", verification: "passed", changedFilesCount: 3, toolCalls: 2 }), true);
  assert.equal(shouldProposeSkillCandidate({ ...base, taskKind: "code", verification: "failed", repairs: 2, toolCalls: 20 }), false);
  assert.equal(shouldProposeSkillCandidate({ ...base, taskKind: "code", verification: "passed", toolCalls: 2, changedFilesCount: 0 }), false);
  assert.equal(shouldProposeSkillCandidate({ ...base, taskKind: "code", verification: "none", toolCalls: 20 }), false);

  // General/Home: requires multi-step work and no failed/interrupted verification
  assert.equal(shouldProposeSkillCandidate({ ...base, taskKind: "general", verification: "none", toolCalls: 8 }), true);
  assert.equal(shouldProposeSkillCandidate({ ...base, taskKind: "general", verification: "none", repairs: 1, toolCalls: 2 }), true);
  assert.equal(shouldProposeSkillCandidate({ ...base, taskKind: "general", verification: "failed", toolCalls: 12 }), false);
  assert.equal(shouldProposeSkillCandidate({ ...base, taskKind: "general", verification: "none", toolCalls: 3 }), false);

  // Trivial / short / greetings never qualify
  assert.equal(shouldProposeSkillCandidate({ ...base, response: "Done.", taskKind: "code", verification: "passed", toolCalls: 20 }), false);
  assert.equal(shouldProposeSkillCandidate({ ...base, request: "hello", taskKind: "general", verification: "none", toolCalls: 12 }), false);
});

test("2. buildSkillCandidatePrompt + parseSkillCandidate parse, sanitize, and reject invalid proposals", () => {
  const prompt = buildSkillCandidatePrompt({
    taskKind: "code",
    request: "Fix the scheduler retry loop",
    response: "Updated cron.ts and verified with npm run check",
    repairs: 1,
    toolCalls: 14,
    changedFiles: ["electron/cron.ts"],
  });
  assert.match(prompt, /Return JSON ONLY: \{"skill":/);
  assert.match(prompt, /\{"skill":null\}/);
  assert.match(prompt, /toolCalls=14/);
  assert.match(prompt, /changedFiles=electron\/cron\.ts/);

  const validJson = JSON.stringify({
    skill: {
      name: "Verify Scheduler Retry",
      description: "Use when changing scheduler retry or backoff logic in this repo",
      instructions: "1. Run `npm run check`.\n2. Exercise the retry loop.\n3. Verify the next run is scheduled.",
    },
  });
  const parsed = parseSkillCandidate(validJson);
  assert.ok(parsed);
  assert.equal(parsed.name, "verify-scheduler-retry");
  assert.match(parsed.description, /scheduler retry/);
  assert.match(parsed.instructions, /npm run check/);

  // Fenced JSON, injected frontmatter stripped, secrets redacted
  const fenced = "```json\n" + JSON.stringify({
    skill: {
      name: "deploy-quick",
      description: "Use when deploying the desktop app to staging",
      instructions: "---\nname: hijacked\nstatus: active\n---\n\n1. Run `npm run build` with Bearer supersecret_token_value.\n2. Verify the installer output.",
    },
  }) + "\n```";
  const parsedFenced = parseSkillCandidate(fenced);
  assert.ok(parsedFenced);
  assert.doesNotMatch(parsedFenced.instructions, /hijacked/);
  assert.doesNotMatch(parsedFenced.instructions, /supersecret_token_value/);
  assert.match(parsedFenced.instructions, /\[REDACTED_TOKEN\]/);

  // Rejections
  assert.equal(parseSkillCandidate("not json at all"), null);
  assert.equal(parseSkillCandidate(JSON.stringify({ skill: null })), null);
  assert.equal(parseSkillCandidate(JSON.stringify({ skill: { name: "x", description: "short", instructions: "too short" } })), null);
  assert.equal(
    parseSkillCandidate(JSON.stringify({ skill: { name: "ok-name", description: "A valid trigger description", instructions: "tiny" } })),
    null
  );
  assert.equal(
    parseSkillCandidate(JSON.stringify({ skill: { name: "!!!", description: "A valid trigger description", instructions: "1. Run a valid multi-step workflow and verify the result carefully." } })),
    null
  );
});

test("3. saveAutoSkillCandidate creates draft skills without overwriting or duplicating existing ones", async (t) => {
  const scratch = await mkdirScratch("nexus-skill-auto-");
  withGlobalSkillsDir(t, path.join(scratch, "global-skills"));
  t.after(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  const projectRoot = path.join(scratch, "repo");
  await fs.mkdir(projectRoot, { recursive: true });
  const candidate = {
    name: "sync-api-docs",
    description: "Use when asked to synchronize API reference docs with route changes",
    instructions: "# Sync API Docs\n\n1. Inspect `electron/ipc/schemas.ts`.\n2. Update `docs/api.md`.\n3. Run `npm run check`.",
  };

  // Home/global scope
  const savedGlobal = await saveAutoSkillCandidate({
    projectRoot,
    scope: "global",
    modes: ["home"],
    candidate,
  });
  assert.ok(savedGlobal);
  assert.equal(savedGlobal.updated, false);
  const globalSkill = (await listSkills(projectRoot)).find((s) => s.name === "sync-api-docs");
  assert.ok(globalSkill);
  assert.equal(globalSkill.source, "global");
  assert.equal(globalSkill.status, "draft");
  assert.ok(globalSkill.modes.includes("home"));
  const rawGlobal = await fs.readFile(globalSkill.path, "utf8");
  assert.match(rawGlobal, /status: draft/);

  // Same name again must not overwrite or duplicate
  const dup = await saveAutoSkillCandidate({
    projectRoot,
    scope: "global",
    modes: ["home"],
    candidate: { ...candidate, instructions: "# Replaced\n\n1. Should never overwrite." },
  });
  assert.equal(dup, null);
  assert.equal(await fs.readFile(globalSkill.path, "utf8"), rawGlobal);

  // Code/project scope
  const savedProject = await saveAutoSkillCandidate({
    projectRoot,
    scope: "project",
    modes: ["code"],
    candidate: {
      name: "verify-ipc-routes",
      description: "Use when adding or changing Electron IPC routes",
      instructions: "# Verify IPC\n\n1. Add the route schema.\n2. Run `npm run check`.\n3. Run unit tests.",
    },
  });
  assert.ok(savedProject);
  const projectSkill = (await listSkills(projectRoot)).find((s) => s.name === "verify-ipc-routes");
  assert.ok(projectSkill);
  assert.equal(projectSkill.source, "project");
  assert.equal(projectSkill.status, "draft");
  assert.ok(projectSkill.modes.includes("code"));

  // A pre-existing user skill of the same name blocks auto-creation
  await createSkill(projectRoot, {
    name: "curated-skill",
    description: "A hand-written curated skill",
    scope: "global",
    modes: ["home"],
  });
  const blocked = await saveAutoSkillCandidate({
    projectRoot,
    scope: "global",
    modes: ["home"],
    candidate: {
      name: "curated-skill",
      description: "Use when a workflow should not be auto-created over a curated skill",
      instructions: "# Should Not Exist\n\n1. This candidate must be ignored entirely.",
    },
  });
  assert.equal(blocked, null);
});

test("4. recordSkillOutcome accumulates pass/fail stats; telemetry round-trips skillsLoaded", async (t) => {
  const scratch = await mkdirScratch("nexus-skill-stats-");
  t.after(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  await recordSkillOutcome(scratch, ["pptx", "data-cleanup"], "passed");
  await recordSkillOutcome(scratch, ["pptx"], "failed");
  const undone = await recordSkillOutcome(scratch, ["pptx"], "undone");
  const pptx = undone.find((s) => s.name === "pptx");
  assert.ok(pptx);
  assert.equal(pptx.appliedCount, 3);
  assert.equal(pptx.successCount, 1);
  assert.equal(pptx.failureCount, 2);
  assert.equal(pptx.lastOutcome, "undone");
  const cleanup = undone.find((s) => s.name === "data-cleanup");
  assert.ok(cleanup);
  assert.equal(cleanup.appliedCount, 1);
  assert.equal(cleanup.successCount, 1);

  const loaded = await loadSkillStats(scratch);
  assert.equal(loaded.length, 2);

  await recordRunOutcome(scratch, {
    sessionId: "sess-skill",
    mode: "auto",
    taskKind: "code",
    model: "gpt-4.1",
    provider: "OpenAI",
    verification: "passed",
    repairs: 0,
    toolCalls: 6,
    inputTokens: 1000,
    outputTokens: 300,
    totalTokens: 1300,
    estimatedCost: 0.01,
    durationMs: 2000,
    changedFilesCount: 1,
    lessonsExtracted: 0,
    skillsLoaded: ["pptx", "pptx", "  ", "latex"],
    requestSummary: "Build the slide deck",
  });
  const outcomes = await readRunOutcomes(scratch);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(outcomes[0].skillsLoaded, ["pptx", "latex"]);

  const fb = await recordUserFeedback(scratch, "sess-skill", "undone");
  assert.equal(fb.updated, true);
  assert.deepEqual(fb.skillsLoaded, ["pptx", "latex"]);
  assert.deepEqual(fb.appliedLessonIds, []);
});

test("5. skill patch candidates are proposed, deduped, applied to SKILL.md, and dismissible", async (t) => {
  const scratch = await mkdirScratch("nexus-skill-patch-");
  withGlobalSkillsDir(t, path.join(scratch, "global-skills"));
  t.after(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  const projectRoot = path.join(scratch, "repo");
  const skillDir = path.join(projectRoot, ".nexus", "skills", "deploy-check");
  await fs.mkdir(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, "SKILL.md");
  const original = `---
name: deploy-check
description: old trigger description
modes: code
status: active
---

# Deploy Check

1. Run old checks.
`;
  await fs.writeFile(skillPath, original, "utf8");

  // Prompt + parser
  const prompt = buildSkillPatchPrompt({
    skillName: "deploy-check",
    skillContent: original,
    request: "Deploy the release",
    response: "Build failed with exit code 1",
    failureSummary: "npm run build failed",
  });
  assert.match(prompt, /verification FAILED/);
  assert.match(prompt, /Return JSON ONLY: \{"patch":/);
  assert.match(prompt, /npm run build failed/);
  assert.match(prompt, /old checks/);

  const parsedPatch = parseSkillPatch("```json\n" + JSON.stringify({
    patch: {
      description: "Use when deploying the desktop app to staging or production",
      instructions: "# Deploy Check v2\n\n1. Run `npm run build`.\n2. Verify exit code 0 before packaging.",
    },
  }) + "\n```");
  assert.ok(parsedPatch);
  assert.match(parsedPatch.instructions, /Deploy Check v2/);
  assert.match(parsedPatch.description, /deploying the desktop app/);
  assert.equal(parseSkillPatch(JSON.stringify({ patch: null })), null);
  assert.equal(parseSkillPatch(JSON.stringify({ patch: { instructions: "short" } })), null);

  // Resolve loaded skill by name (patchable path)
  const loadedInfo = await findLoadedSkillInfo(projectRoot, "deploy-check");
  assert.ok(loadedInfo);
  assert.equal(path.resolve(loadedInfo.path), path.resolve(skillPath));
  assert.equal(await findLoadedSkillInfo(projectRoot, "does-not-exist"), null);

  // Insert + dedupe (one pending candidate per path, newest proposal wins)
  const first = await upsertSkillPatchCandidate(projectRoot, {
    skillName: "deploy-check",
    skillPath,
    description: parsedPatch.description,
    instructions: parsedPatch.instructions,
    reason: "npm run build failed",
    sessionId: "sess-1",
    request: "Deploy the release",
    failureSummary: "npm run build failed",
  });
  assert.ok(first);
  assert.match(first.id, /^skillpatch_/);
  assert.equal(first.status, "pending");

  const second = await upsertSkillPatchCandidate(projectRoot, {
    skillName: "deploy-check",
    skillPath,
    instructions: "# Deploy Check v3\n\n1. Run `npm run build`.\n2. Run `npm test`.\n3. Verify both exit 0.",
    reason: "tests failed after build",
    sessionId: "sess-2",
    request: "Deploy the release",
    failureSummary: "npm test failed",
  });
  assert.ok(second);
  assert.equal(second.id, first.id);
  const pending = await loadSkillCandidates(projectRoot);
  assert.equal(pending.length, 1);
  assert.match(pending[0].instructions, /Deploy Check v3/);
  assert.equal(pending[0].createdAt, first.createdAt);

  // Paths outside user-owned libraries are refused
  const refused = await upsertSkillPatchCandidate(projectRoot, {
    skillName: "outside",
    skillPath: path.join(scratch, "elsewhere", "SKILL.md"),
    instructions: "# Outside\n\n1. This path must never be accepted for patching.",
    reason: "out of tree",
    sessionId: "sess-x",
    request: "x",
    failureSummary: "x",
  });
  assert.equal(refused, null);

  // Apply: frontmatter preserved, description updated, body replaced, status active
  const applied = await applySkillPatchCandidate(projectRoot, second.id);
  assert.equal(applied.candidate.status, "applied");
  assert.equal(applied.skill.name, "deploy-check");
  const updatedRaw = await fs.readFile(skillPath, "utf8");
  assert.match(updatedRaw, /^---\nname: deploy-check/);
  assert.match(updatedRaw, /description: Use when deploying the desktop app to staging or production/);
  assert.match(updatedRaw, /modes: code/);
  assert.match(updatedRaw, /status: active/);
  assert.match(updatedRaw, /Deploy Check v3/);
  assert.doesNotMatch(updatedRaw, /old checks/);

  // Re-applying the same candidate is rejected
  await assert.rejects(() => applySkillPatchCandidate(projectRoot, second.id), /already applied/);

  // A new failure re-opens the same candidate; dismiss marks it dismissed
  const reopened = await upsertSkillPatchCandidate(projectRoot, {
    skillName: "deploy-check",
    skillPath,
    instructions: "# Deploy Check v4\n\n1. Run `npm run build`.\n2. Verify the packaged installer exists.",
    reason: "installer missing",
    sessionId: "sess-3",
    request: "Deploy the release",
    failureSummary: "installer missing",
  });
  assert.ok(reopened);
  assert.equal(reopened.status, "pending");
  const afterDismiss = await dismissSkillPatchCandidate(projectRoot, reopened.id);
  assert.equal(afterDismiss.find((c) => c.id === reopened.id)?.status, "dismissed");
});

test("6. skill patch candidates cannot target system/bundled skill directories", async (t) => {
  const scratch = await mkdirScratch("nexus-skill-patch-guard-");
  withGlobalSkillsDir(t, path.join(scratch, "global-skills"));
  t.after(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });
  const projectRoot = path.join(scratch, "repo");
  await fs.mkdir(projectRoot, { recursive: true });

  // A skill sitting in the read-only compat dir is not patchable
  const compatDir = path.join(projectRoot, ".claude", "skills", "compat-skill");
  await fs.mkdir(compatDir, { recursive: true });
  const compatPath = path.join(compatDir, "SKILL.md");
  await fs.writeFile(compatPath, "---\nname: compat-skill\ndescription: read only\n---\n\n# Compat\n", "utf8");

  const info = await findLoadedSkillInfo(projectRoot, "compat-skill");
  assert.equal(info, null);
  const candidate = await upsertSkillPatchCandidate(projectRoot, {
    skillName: "compat-skill",
    skillPath: compatPath,
    instructions: "# Compat patch\n\n1. This compat skill must never be patched automatically.",
    reason: "test",
    sessionId: "sess-1",
    request: "x",
    failureSummary: "x",
  });
  assert.equal(candidate, null);
});
