import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { mkdirScratch } from "./helpers/scratch.mjs";

const scratch = await mkdirScratch("nexus-phase5-delivery-");
process.env.APPDATA = path.join(scratch, "appdata");
process.env.NEXUS_GLOBAL_SKILLS_DIR = path.join(scratch, "global-skills");
process.env.NEXUS_GLOBAL_PLUGINS_DIR = path.join(scratch, "global-plugins");

const { invokeToolRpc, listToolRpcTools } = await import("../dist-electron/tool-rpc.js");
const { upsertProject, getProject, getHomeMemory } = await import("../dist-electron/store.js");
const { TrajectoryLogger, summarizeTrajectory, exportSessionTrajectory, readSessionTrajectory } = await import(
  "../dist-electron/trajectory-service.js"
);
const { evaluateBatchChecks } = await import("../scripts/eval-runner-utils.mjs");

const projectRoot = path.join(scratch, "repo");
await fs.mkdir(projectRoot, { recursive: true });
await fs.writeFile(path.join(projectRoot, "hello.txt"), "hello rpc\nsecond line\n", "utf8");
const project = await upsertProject({ name: "rpc-repo", root: projectRoot });

test("1. tool RPC lists and invokes filesystem, execute, memory, and session_search tools", async () => {
  const tools = await listToolRpcTools(projectRoot);
  const names = tools.map((tool) => tool.name);
  for (const expected of ["ls", "read_file", "write_file", "edit_file", "delete", "execute", "manage_memory", "project_memory", "session_search"]) {
    assert.ok(names.includes(expected), `tool RPC exposes ${expected}`);
  }

  const read = await invokeToolRpc({ projectRoot, tool: "read_file", args: { file_path: "/hello.txt" } });
  assert.equal(read.ok, true);
  assert.match(read.result, /hello rpc/);

  const write = await invokeToolRpc({ projectRoot, tool: "write_file", args: { file_path: "/out.txt", content: "written by rpc\n" } });
  assert.equal(write.ok, true);
  assert.equal(await fs.readFile(path.join(projectRoot, "out.txt"), "utf8"), "written by rpc\n");

  const exec = await invokeToolRpc({ projectRoot, tool: "execute", args: { command: 'node -e "console.log(1337)"' }, fullAccess: true });
  assert.equal(exec.ok, true);
  assert.match(exec.result, /1337/);

  // Home memory round-trip through the shared tool
  const remember = await invokeToolRpc({ projectRoot, tool: "manage_memory", args: { action: "remember", category: "preference", fact: "Prefers tool RPC for automation" } });
  assert.equal(remember.ok, true);
  assert.match(await getHomeMemory(), /Prefers tool RPC for automation/);
  const search = await invokeToolRpc({ projectRoot, tool: "manage_memory", args: { action: "search", fact: "tool RPC" } });
  assert.equal(search.ok, true);
  assert.match(search.result, /Prefers tool RPC for automation/);
  const forget = await invokeToolRpc({ projectRoot, tool: "manage_memory", args: { action: "forget", fact: "Prefers tool RPC for automation" } });
  assert.match(forget.result, /Removed 1 item/);

  // Project memory writes into store projects[].facts
  const projRemember = await invokeToolRpc({ projectRoot, tool: "project_memory", args: { action: "remember", category: "fact", fact: "Build command is npm run build" } });
  assert.equal(projRemember.ok, true);
  assert.match((await getProject(project.id)).facts, /Build command is npm run build/);

  // Session search works (empty index → honest no-match)
  const session = await invokeToolRpc({ projectRoot, tool: "session_search", args: { query: "deployment decision" } });
  assert.equal(session.ok, true);
  assert.match(session.result, /No past conversations matched/);

  // Invalid args and unknown tools come back as structured failures
  const invalid = await invokeToolRpc({ projectRoot, tool: "read_file", args: { nope: true } });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /Invalid tool arguments/);
  const unknown = await invokeToolRpc({ projectRoot, tool: "definitely_not_a_tool" });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /Unknown tool/);
});

test("2. nexus-agent CLI `tool` and `--list-tools` RPC modes emit stable JSON", () => {
  const env = { ...process.env, APPDATA: process.env.APPDATA, NEXUS_GLOBAL_SKILLS_DIR: process.env.NEXUS_GLOBAL_SKILLS_DIR, NEXUS_GLOBAL_PLUGINS_DIR: process.env.NEXUS_GLOBAL_PLUGINS_DIR };
  const cli = path.resolve("scripts/agent-cli.mjs");

  const list = spawnSync(process.execPath, [cli, "--list-tools", "--project", projectRoot, "--json"], { encoding: "utf8", env, timeout: 60_000 });
  assert.equal(list.status, 0, list.stderr);
  const parsedList = JSON.parse(list.stdout);
  assert.equal(parsedList.ok, true);
  assert.ok(parsedList.tools.some((tool) => tool.name === "read_file"));

  const call = spawnSync(
    process.execPath,
    [cli, "tool", "read_file", "--project", projectRoot, "--args", JSON.stringify({ file_path: "/hello.txt" }), "--json"],
    { encoding: "utf8", env, timeout: 60_000 }
  );
  assert.equal(call.status, 0, call.stderr);
  const parsedCall = JSON.parse(call.stdout);
  assert.equal(parsedCall.ok, true);
  assert.equal(parsedCall.tool, "read_file");
  assert.match(parsedCall.result, /hello rpc/);

  // Invalid args JSON exits 2 with a clear message
  const badArgs = spawnSync(process.execPath, [cli, "tool", "read_file", "--project", projectRoot, "--args", "{not json", "--json"], { encoding: "utf8", env, timeout: 60_000 });
  assert.equal(badArgs.status, 2);
  assert.match(badArgs.stderr, /valid JSON/);
});

test("3. trajectory export compresses, redacts, summarizes, and supports summary/json formats", async () => {
  const root = path.join(scratch, "traj-repo");
  await fs.mkdir(root, { recursive: true });
  const logger = new TrajectoryLogger(root, "sess-traj-1");
  await logger.init();
  await logger.log({ source: "USER", type: "USER_INPUT", content: "Fix the build using Bearer supersecrettoken123456" });
  await logger.log({
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    content: "Running npm run build",
    thinking: "secret thinking with sk-proj-abcdef1234567890",
    tool_calls: [{ name: "execute", args: { command: "npm run build" } }],
    usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140, estimatedCost: 0.001 },
  });
  await logger.log({
    source: "TOOL",
    type: "TOOL_CALL",
    content: "npm run build",
    tool_calls: [{ name: "read_file", args: { file_path: "C:\\repo\\a.ts" } }],
    usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60, estimatedCost: 0.0005 },
  });
  await logger.log({ source: "SYSTEM", type: "ERROR", content: "verification failed", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: null } });

  const steps = await readSessionTrajectory(root, "sess-traj-1");
  assert.equal(steps.length, 4);
  const summary = summarizeTrajectory(steps);
  assert.equal(summary.steps, 4);
  assert.equal(summary.bySource.USER, 1);
  assert.equal(summary.byType.TOOL_CALL, 1);
  assert.equal(summary.errors, 1);
  assert.equal(summary.toolCalls, 2);
  assert.deepEqual(summary.toolHistogram, { execute: 1, read_file: 1 });
  assert.equal(summary.inputTokens, 160);
  assert.equal(summary.outputTokens, 55);
  assert.equal(summary.totalTokens, 215);
  assert.equal(summary.estimatedCost, 0.0015);
  assert.ok(summary.durationMs >= 0);

  // Default export: gzipped JSONL with secrets redacted
  const gz = await exportSessionTrajectory(root, "sess-traj-1");
  assert.equal(gz.filename, "session-sess-traj-1-trajectory.jsonl.gz");
  assert.equal(gz.mimeType, "application/gzip");
  assert.equal(gz.steps, 4);
  const lines = gunzipSync(gz.buffer).toString("utf8").trim().split("\n");
  assert.equal(lines.length, 4);
  const exported = lines.map((line) => JSON.parse(line));
  assert.equal(exported[0].type, "USER_INPUT");
  assert.doesNotMatch(JSON.stringify(exported), /supersecrettoken123456/);
  assert.doesNotMatch(JSON.stringify(exported), /sk-proj-abcdef1234567890/);
  assert.equal(exported[1].thinking, "secret thinking with [REDACTED_KEY]");

  // Thinking can be omitted; JSON format carries summary + steps
  const jsonExport = await exportSessionTrajectory(root, "sess-traj-1", { format: "json", includeThinking: false });
  assert.equal(jsonExport.filename, "session-sess-traj-1-trajectory.json");
  const parsed = JSON.parse(jsonExport.buffer.toString("utf8"));
  assert.equal(parsed.summary.steps, 4);
  assert.equal(parsed.steps[1].thinking, "[omitted]");

  // Summary-only format
  const summaryExport = await exportSessionTrajectory(root, "sess-traj-1", { format: "summary" });
  assert.equal(summaryExport.filename, "session-sess-traj-1-summary.json");
  const parsedSummary = JSON.parse(summaryExport.buffer.toString("utf8"));
  assert.equal(parsedSummary.summary.toolCalls, 2);
  assert.equal(parsedSummary.steps, undefined);

  // Missing sessions fail clearly
  await assert.rejects(() => exportSessionTrajectory(root, "sess-missing"), /No trajectory recorded/);
});

test("4. evaluateBatchChecks validates files, commands, response text, and blocks path escapes", async () => {
  const root = path.join(scratch, "checks-ws");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, "report.md"), "# Report\nStatus: READY\nCount: 42\n", "utf8");

  const checks = await evaluateBatchChecks(
    root,
    [
      { type: "path-exists", path: "report.md" },
      { type: "path-exists", path: "missing.txt" },
      { type: "file-contains", path: "report.md", text: "Status: READY" },
      { type: "file-contains", path: "report.md", text: "status: ready", caseInsensitive: true },
      { type: "file-matches", path: "report.md", pattern: "Count: \\d+" },
      { type: "command", command: 'node -e "console.log(\'batch-ok\')"', expectExit: 0, outputIncludes: "batch-ok" },
      { type: "command", command: 'node -e "process.exit(3)"', expectExit: 0 },
      { type: "response-contains", text: "all done" },
      { type: "response-matches", pattern: "done$" },
      { type: "path-exists", path: "../escape.txt" },
      { type: "unknown-kind" },
    ],
    { response: "Everything is all done" }
  );
  assert.deepEqual(
    checks.map((check) => check.passed),
    [true, false, true, true, true, true, false, true, true, false, false]
  );
  assert.match(checks[1].detail, /path not found/);
  assert.match(checks[6].detail, /exit 3/);
  assert.match(checks[9].detail, /escapes the evaluation workspace/);
  assert.match(checks[10].detail, /unknown check type/);

  const failingResponse = await evaluateBatchChecks(root, [{ type: "response-contains", text: "nope" }], { response: "hello" });
  assert.equal(failingResponse[0].passed, false);
});

test("5. eval-batch CLI validates its inputs and reports missing providers clearly", async () => {
  const script = path.resolve("scripts/eval-batch.mjs");
  const noArgs = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 30_000 });
  assert.equal(noArgs.status, 2);
  assert.match(noArgs.stderr, /--manifest/);

  const manifestPath = path.join(scratch, "cases.json");
  await fs.writeFile(manifestPath, JSON.stringify({ cases: [{ id: "c1", request: "do a thing" }] }), "utf8");
  const cleanEnv = { ...process.env, NEXUS_API_KEY: "", OPENAI_API_KEY: "", APPDATA: path.join(scratch, "empty-appdata") };
  const noProvider = spawnSync(process.execPath, [script, "--manifest", manifestPath], { encoding: "utf8", timeout: 60_000, env: cleanEnv });
  assert.equal(noProvider.status, 2);
  assert.match(noProvider.stderr, /No usable API key\/provider|No configured provider/);
});

test.after(async () => {
  await fs.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
});
