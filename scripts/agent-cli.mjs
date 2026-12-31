#!/usr/bin/env node
// Nexus Agent CLI runner: executes tasks from the command line,
// supports interactive REPL mode (-i), session continuation (--session, --continue),
// session listing (--list-sessions), structured JSONL event streaming (--json),
// and direct tool RPC (`tool <name> --args '<json>'`).
//
// Usage:
//   node scripts/agent-cli.mjs --project . --mode auto --request "Fix the failing test"
//   node scripts/agent-cli.mjs --project . --interactive
//   node scripts/agent-cli.mjs --project . --continue --request "Continue with next step"
//   node scripts/agent-cli.mjs --project . --list-sessions
//   node scripts/agent-cli.mjs --project . --list-tools --json
//   node scripts/agent-cli.mjs tool read_file --project . --args '{"file_path":"/package.json"}' --json

import dns from "node:dns";
import net from "node:net";
import { parseArgs } from "node:util";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { selectConfiguredProvider } from "./provider-selection.mjs";

try { dns.setDefaultResultOrder("ipv4first"); } catch { /* ignore */ }
try { net.setDefaultAutoSelectFamilyAttemptTimeout?.(1500); } catch { /* ignore */ }
process.env.NEXUS_HEADLESS_CDP ??= "1";

const usage = () => {
  process.stderr.write(
    "Usage: nexus-agent --project <root> [--request <task>] [--interactive|-i] [--mode plan|ask|auto|full] [--session <id>] [--continue] [--list-sessions] [--json] [--without-assets skills,rules,agents,commands] [--provider <id|label>] [--model <name>] [--api-key <key>] [--base-url <url>]\n" +
    "       nexus-agent tool <name> [--args '<json object>'] [--project <root>] [--full-access] [--json]\n" +
    "       nexus-agent --list-tools [--project <root>] [--full-access] [--json]\n" +
    "       nexus-agent serve [--port 8787] [--host 127.0.0.1] [--project <root>]\n" +
    "       nexus-agent acp [--project <root>]\n" +
    "       nexus-agent mcp-serve [--project <root>]\n" +
    "       nexus-agent doctor | status\n" +
    "       nexus-agent gateway install|uninstall [--dry-run]\n" +
    "       nexus-agent scheduler install|uninstall [--dry-run]\n" +
    "       nexus-agent profile list|create|use|delete [name]\n"
  );
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    project: { type: "string", default: "." },
    mode: { type: "string", default: "auto" },
    request: { type: "string", short: "q" },
    provider: { type: "string" },
    model: { type: "string" },
    "api-key": { type: "string" },
    "base-url": { type: "string" },
    "task-kind": { type: "string", default: "code" },
    "without-assets": { type: "string", default: "" },
    interactive: { type: "boolean", short: "i", default: false },
    session: { type: "string" },
    continue: { type: "boolean", default: false },
    "list-sessions": { type: "boolean", default: false },
    worktree: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    "list-tools": { type: "boolean", default: false },
    tool: { type: "string" },
    args: { type: "string" },
    "full-access": { type: "boolean", default: false },
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "8787" },
    "dry-run": { type: "boolean", default: false },
  },
});

// Shared provider/model/key/baseUrl resolution for CLI, `serve`, and `acp`.
async function resolveProvider(options = {}) {
  const { requestedModel = "", exitOnError = true } = options;
  const fail = (message) => {
    if (exitOnError) {
      process.stderr.write(`${message}\n`);
      process.exit(3);
    }
    throw new Error(message);
  };
  const explicitKey = String(values["api-key"] || process.env.NEXUS_API_KEY || process.env.OPENAI_API_KEY || "");
  const modelFlag = String(requestedModel || values.model || process.env.NEXUS_MODEL || "");
  const baseUrlFlag = String(values["base-url"] || process.env.NEXUS_BASE_URL || "");

  let provider = null;
  if (values.provider || (!explicitKey && !baseUrlFlag)) {
    const { listProviders } = await import("../dist-electron/store.js");
    const all = await listProviders().catch(() => []);
    provider = selectConfiguredProvider(all, values.provider);
    if (values.provider && !provider) {
      fail(`No configured provider matches "${values.provider}".`);
    }
  }

  if (provider && explicitKey) provider = { ...provider, apiKey: explicitKey };
  if (provider && baseUrlFlag) provider = { ...provider, baseUrl: baseUrlFlag };
  if (!provider) {
    if (!explicitKey && !baseUrlFlag) {
      fail(
        "No usable API key: configure a provider in the Nexus app (plaintext keys work headless), pass --api-key, pass --base-url, or set NEXUS_API_KEY / OPENAI_API_KEY."
      );
    }
    provider = {
      id: "headless",
      label: "Headless",
      provider: process.env.NEXUS_PROVIDER_KIND || (baseUrlFlag && !explicitKey ? "custom" : "openai"),
      apiKey: explicitKey,
      baseUrl: baseUrlFlag || undefined,
      models: [],
    };
  }
  const model = modelFlag || provider.models?.[0] || process.env.OPENAI_MODEL || "gpt-4.1-mini";
  return { provider, model };
}

// ── Phase 7/8 subcommands: doctor, status, serve, acp, mcp-serve, daemon, profile ──
const subcmd = positionals[0] || "";
if (subcmd === "doctor" || subcmd === "status") {
  const { findChromeBinary } = await import("../dist-electron/browser-cdp.js");
  const { detectPythonRuntime } = await import("../dist-electron/data-sandbox-tool.js");
  const { inspectDaemonLock } = await import("../dist-electron/daemon-lock.js");
  const { listProviders, listChannels, listScheduledJobs } = await import("../dist-electron/store.js");
  const [chrome, python, gwLock, schedLock, providers, channels, jobs] = await Promise.all([
    Promise.resolve(findChromeBinary()),
    detectPythonRuntime().catch(() => ({ kind: "none" })),
    inspectDaemonLock("gateway").catch(() => null),
    inspectDaemonLock("scheduler").catch(() => null),
    listProviders().catch(() => []),
    listChannels().catch(() => []),
    listScheduledJobs().catch(() => []),
  ]);
  const report = {
    node: process.version,
    platform: process.platform,
    profile: process.env.NEXUS_PROFILE || "default",
    providers: providers.length,
    channels: channels.length,
    scheduledJobs: jobs.length,
    headlessChrome: chrome || "not found",
    python: python.kind,
    gatewayLock: gwLock ? `PID ${gwLock.pid} (${gwLock.owner})` : "free",
    schedulerLock: schedLock ? `PID ${schedLock.pid} (${schedLock.owner})` : "free",
  };
  if (values.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const [k, v] of Object.entries(report)) process.stdout.write(`${k}: ${v}\n`);
  }
  process.exit(0);
}

if (subcmd === "gateway" || subcmd === "scheduler") {
  const action = positionals[1] || "";
  if (action === "install" || action === "uninstall") {
    const { installDaemonService, uninstallDaemonService } = await import("../dist-electron/daemon-installer.js");
    const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const scriptPath = path.join(repoDir, "scripts", `${subcmd}-daemon.mjs`);
    const spec = { kind: subcmd, workingDir: path.resolve(String(values.project || ".")), scriptPath };
    const res = action === "install"
      ? await installDaemonService(spec, { dryRun: Boolean(values["dry-run"]) })
      : await uninstallDaemonService(spec, { dryRun: Boolean(values["dry-run"]) });
    process.stdout.write(`${values.json ? JSON.stringify(res, null, 2) : res.message}\n`);
    process.exit(res.ok ? 0 : 1);
  }
}

if (subcmd === "profile") {
  const { listProfiles, createProfile, switchProfile, deleteProfile } = await import("../dist-electron/profiles-service.js");
  const { appBaseUserData } = await import("../dist-electron/store.js").catch(() => ({ appBaseUserData: null }));
  const os = await import("node:os");
  const baseDir = typeof appBaseUserData === "function" ? appBaseUserData() : path.join(process.env.APPDATA || path.join(os.homedir(), ".nexus"), "nexus");
  const action = positionals[1] || "list";
  const name = positionals[2] || "";
  if (action === "list") {
    const res = await listProfiles(baseDir);
    if (values.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    else for (const p of res.profiles) process.stdout.write(`${p.id === res.activeProfile ? "* " : "  "}${p.id} — ${p.name}\n`);
    process.exit(0);
  }
  if (action === "create") {
    const created = await createProfile(baseDir, { name });
    process.stdout.write(`Created profile "${created.id}"\n`);
    process.exit(0);
  }
  if (action === "use") {
    await switchProfile(baseDir, name);
    process.stdout.write(`Active profile switched to "${name}"\n`);
    process.exit(0);
  }
  if (action === "delete") {
    const deleted = await deleteProfile(baseDir, name);
    if (!deleted) {
      process.stderr.write(`Profile "${name}" not found.\n`);
      process.exit(1);
    }
    process.stdout.write(`Deleted profile "${name}"\n`);
    process.exit(0);
  }
  process.stderr.write(`Unknown profile action "${action}". Expected list, create, use, or delete.\n`);
  process.exit(1);
}

if (subcmd === "mcp-serve") {
  const { runNexusMcpStdioServer } = await import("../dist-electron/server/mcp-server.js");
  await runNexusMcpStdioServer({ projectRoot: path.resolve(String(values.project || ".")) });
  await new Promise(() => {});
}

if (subcmd === "serve") {
  const { startApiServer } = await import("../dist-electron/server/api-server.js");
  const { runProjectAgent } = await import("../dist-electron/agent-service.js");
  const { getAgentBackend, endCommandRun } = await import("../dist-electron/command-service.js");
  const { listProviders } = await import("../dist-electron/store.js");
  const { ensureHomeDir } = await import("../dist-electron/home-service.js");
  const serveRoot = path.resolve(String(values.project || "."));
  const running = await startApiServer({
    host: String(values.host || "127.0.0.1"),
    port: Number(values.port || 8787),
    listModels: async () => (await listProviders().catch(() => [])).flatMap((p) => p.models || []),
    runner: async (input) => {
      const { provider, model } = await resolveProvider({ requestedModel: input.model, exitOnError: false });
      const root = input.mode === "code" ? (input.projectRoot || serveRoot) : await ensureHomeDir();
      const sid = input.sessionId || `api-${Date.now().toString(36)}`;
      const { backend } = await getAgentBackend({ id: "api", name: "api", root, createdAt: "", updatedAt: "", memory: "", sessions: [] }, { runId: sid, readOnly: false, fullAccess: Boolean(values["full-access"]) });
      try {
        const res = await runProjectAgent({
          projectRoot: root,
          telemetryRoot: root,
          sessionId: sid,
          request: input.request,
          settings: { provider, model, baseUrl: provider.baseUrl },
          memory: { projectMemory: "", sessionMemory: "" },
          history: input.history,
          mode: "auto",
          agentBackend: backend,
          taskKind: input.mode === "code" ? "code" : "general",
          skillsMode: input.mode === "code" ? "code" : "home",
          onEvent: (ev) => input.onEvent?.(ev),
          isCancelled: () => input.signal.aborted,
        });
        return { response: String(res.response || ""), usage: res.usage };
      } finally {
        endCommandRun(sid);
      }
    },
  });
  process.stderr.write(`[nexus-api] listening on ${running.url}\n`);
  await new Promise((resolve) => process.once("SIGINT", resolve));
  await running.close();
  process.exit(0);
}

if (subcmd === "acp") {
  const { AcpServer } = await import("../dist-electron/server/acp-server.js");
  const { runProjectAgent } = await import("../dist-electron/agent-service.js");
  const { getAgentBackend, endCommandRun } = await import("../dist-electron/command-service.js");
  const acp = new AcpServer({
    runner: async (input) => {
      const { provider, model } = await resolveProvider({ exitOnError: false });
      const { backend } = await getAgentBackend({ id: "acp", name: "acp", root: input.cwd, createdAt: "", updatedAt: "", memory: "", sessions: [] }, { runId: input.sessionId, readOnly: input.mode === "plan", fullAccess: input.mode === "full" });
      try {
        const res = await runProjectAgent({
          projectRoot: input.cwd,
          telemetryRoot: input.cwd,
          sessionId: input.sessionId,
          request: input.prompt,
          settings: { provider, model, baseUrl: provider.baseUrl },
          memory: { projectMemory: "", sessionMemory: "" },
          history: [],
          mode: input.mode,
          agentBackend: backend,
          taskKind: "code",
          skillsMode: "code",
          onEvent: (ev) => input.onEvent(ev),
          isCancelled: () => input.signal.aborted,
        });
        return { response: String(res.response || "") };
      } finally {
        endCommandRun(input.sessionId);
      }
    },
  });
  acp.start();
  await new Promise((resolve) => process.once("SIGINT", resolve));
  acp.stop();
  process.exit(0);
}

const { parseDisabledPromptAssets } = await import("../dist-electron/prompt-assets.js");
let disabledPromptAssets;
try {
  disabledPromptAssets = parseDisabledPromptAssets(values["without-assets"]);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(3);
}

// ── Tool RPC mode ───────────────────────────────────────────────────────────
// Invoke a builtin tool (filesystem, execute, memory, session_search) directly
// without an LLM turn: `nexus-agent tool <name> --args '<json>' --json`.
const toolRpcMode = values["list-tools"] || Boolean(values.tool) || positionals[0] === "tool";
if (toolRpcMode) {
  const { invokeToolRpc, listToolRpcTools } = await import("../dist-electron/tool-rpc.js");
  const rpcRoot = path.resolve(String(values.project || "."));
  try {
    if (values["list-tools"]) {
      const tools = await listToolRpcTools(rpcRoot, { fullAccess: Boolean(values["full-access"]) });
      if (values.json) {
        process.stdout.write(JSON.stringify({ ok: true, tools: tools.map((t) => ({ name: t.name, description: t.description })) }, null, 2) + "\n");
      } else {
        for (const tool of tools) process.stdout.write(`${tool.name}\t${tool.description}\n`);
      }
      process.exit(0);
    }
    const toolName = String(values.tool || positionals[1] || "").trim();
    if (!toolName) {
      process.stderr.write("Usage: nexus-agent tool <name> [--args '<json object>'] [--project <root>] [--json]\n");
      process.exit(2);
    }
    let toolArgs = {};
    if (values.args) {
      try {
        toolArgs = JSON.parse(String(values.args));
      } catch {
        process.stderr.write("--args must be valid JSON (a JSON object).\n");
        process.exit(2);
      }
      if (!toolArgs || typeof toolArgs !== "object" || Array.isArray(toolArgs)) {
        process.stderr.write("--args must be a JSON object.\n");
        process.exit(2);
      }
    }
    const res = await invokeToolRpc({
      projectRoot: rpcRoot,
      tool: toolName,
      args: toolArgs,
      fullAccess: Boolean(values["full-access"]),
    });
    if (values.json) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    else if (res.ok) process.stdout.write(`${res.result ?? ""}\n`);
    else process.stderr.write(`${res.error || "Tool call failed."}\n`);
    process.exit(res.ok ? 0 : 1);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (values.json) process.stdout.write(JSON.stringify({ ok: false, error: message }) + "\n");
    else process.stderr.write(`Tool RPC failed: ${message}\n`);
    process.exit(1);
  }
}

let activeMode = ["plan", "ask", "auto", "full"].includes(String(values.mode)) ? values.mode : "auto";
const taskKind = String(values["task-kind"] || "code");
if (!["code", "general"].includes(taskKind)) {
  process.stderr.write(`Unknown task kind "${taskKind}". Choose code or general.\n`);
  process.exit(3);
}

const baseProjectRoot = path.resolve(String(values.project));
let projectRoot = baseProjectRoot;

const { listProviders, listProjects, appendSessionMessages } = await import("../dist-electron/store.js");
const { getAgentBackend, endCommandRun } = await import("../dist-electron/command-service.js");
const { runProjectAgent } = await import("../dist-electron/agent-service.js");
const { isGitRepo, createSessionWorktree } = await import("../dist-electron/worktree-service.js");

if (values["list-sessions"]) {
  const projects = await listProjects().catch(() => []);
  const proj = projects.find((p) => path.resolve(p.root) === projectRoot) || projects[0];
  if (!proj || !proj.sessions || proj.sessions.length === 0) {
    process.stdout.write("No sessions found for this project.\n");
    process.exit(0);
  }
  process.stdout.write(`Sessions for ${proj.name} (${proj.root}):\n`);
  for (const s of proj.sessions) {
    process.stdout.write(`- [${s.id}] ${s.title || "Untitled"} (${new Date(s.updatedAt || s.createdAt).toLocaleString()})\n`);
  }
  process.exit(0);
}

if (!values.interactive && (!values.request || !String(values.request).trim())) {
  usage();
  process.exit(3);
}

let provider;
let activeModel;
try {
  ({ provider, model: activeModel } = await resolveProvider());
} catch (error) {
  process.stderr.write(`Provider setup failed: ${error?.message || error}\n`);
  process.exit(3);
}

// Find or register project record
const allProjects = await listProjects().catch(() => []);
let matchedProject = allProjects.find((p) => path.resolve(p.root) === projectRoot);
if (!matchedProject) {
  matchedProject = {
    id: "headless",
    name: path.basename(projectRoot),
    root: projectRoot,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    memory: "",
    sessions: [],
  };
}

let activeSession = null;
if (values.session && matchedProject.sessions?.length) {
  activeSession = matchedProject.sessions.find((s) => s.id === values.session || s.id.includes(values.session)) || null;
} else if (values.continue && matchedProject.sessions?.length) {
  activeSession = matchedProject.sessions[0];
}

let conversationHistory = [];
if (activeSession?.messages?.length) {
  conversationHistory = activeSession.messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => ({
      role: m.role,
      text: m.text,
    }));
}

let activeWorktreeBranch = null;
if (values.worktree && (await isGitRepo(baseProjectRoot).catch(() => false))) {
  try {
    const wtSid = activeSession?.id || `cli-${Date.now().toString(36)}`;
    const wt = await createSessionWorktree(baseProjectRoot, wtSid);
    projectRoot = wt.worktreePath;
    activeWorktreeBranch = wt.branch;
  } catch (err) {
    process.stderr.write(`Worktree setup skipped: ${err?.message || err}\n`);
  }
}

let backend;
async function refreshBackend() {
  ({ backend } = await getAgentBackend({ ...matchedProject, root: projectRoot }, {
    runId: activeSession?.id || "headless",
    readOnly: activeMode === "plan",
    fullAccess: activeMode === "full",
  }));
}
try {
  await refreshBackend();
} catch (error) {
  process.stderr.write(`Workspace setup failed: ${error?.message || error}\n`);
  process.exit(3);
}

let cancelled = false;
process.on("SIGINT", () => {
  if (cancelled) process.exit(130);
  cancelled = true;
  process.stderr.write("\nCancelling current run...\n");
  endCommandRun(activeSession?.id || "headless");
});
process.on("exit", () => endCommandRun(activeSession?.id || "headless"));

let lastStdoutEndedWithNewline = true;

async function executeTurn(userPrompt) {
  const { expandContextReferences } = await import("../dist-electron/context-refs.js");
  const expanded = await expandContextReferences(userPrompt, { projectRoot, allowUrl: true });
  if (expanded.expanded.length && !values.json) {
    process.stderr.write(`\x1b[90m[context] attached: ${expanded.expanded.join(", ")}\x1b[0m\n`);
  }
  const effectivePrompt = expanded.text;
  const userCreatedAt = new Date().toISOString();
  conversationHistory.push({ role: "user", text: effectivePrompt });
  cancelled = false;
  lastStdoutEndedWithNewline = true;

  const isJsonOutput = Boolean(values.json);
  let streamedTokens = false;

  const result = await runProjectAgent({
    projectRoot,
    telemetryRoot: baseProjectRoot,
    sessionId: activeSession?.id || "headless",
    request: effectivePrompt,
    settings: { provider, model: activeModel, baseUrl: provider.baseUrl },
    memory: { projectMemory: matchedProject.memory || "", sessionMemory: activeSession?.memory || "" },
    history: conversationHistory.slice(0, -1),
    mode: activeMode,
    agentBackend: backend,
    onEvent: (event) => {
      if (isJsonOutput) {
        process.stdout.write(`${JSON.stringify(event)}\n`);
      } else {
        if (event.type === "thinking" && event.text) {
          process.stderr.write(`\x1b[90m${event.text}\x1b[0m`);
        } else if (event.type === "tool") {
          process.stderr.write(`\n\x1b[36m⚙ ${event.text}\x1b[0m\n`);
        } else if (event.type === "token" && event.text) {
          streamedTokens = true;
          lastStdoutEndedWithNewline = event.text.endsWith("\n");
          process.stdout.write(event.text);
        } else if (event.type === "assistant" && event.text && !streamedTokens) {
          lastStdoutEndedWithNewline = event.text.endsWith("\n");
          process.stdout.write(event.text);
        }
      }
    },
    isCancelled: () => cancelled,
    taskKind,
    skillsMode: taskKind === "general" ? "home" : "code",
    disabledPromptAssets,
  });

  const assistantReply = String(result.response || "");
  conversationHistory.push({ role: "assistant", text: assistantReply });

  // Append only the new turn to the persistent session so original timestamps and event items remain intact
  if (matchedProject.id !== "headless" && activeSession) {
    try {
      await appendSessionMessages(matchedProject.id, activeSession.id, [
        { role: "user", text: userPrompt, createdAt: userCreatedAt },
        { role: "assistant", text: assistantReply, createdAt: new Date().toISOString(), usage: result.usage },
      ]);
    } catch { /* ignore update error in CLI */ }
  }

  return result;
}

if (values.interactive) {
  process.stderr.write(`\x1b[1m\x1b[34m=== Nexus Agent REPL ===\x1b[0m\n`);
  process.stderr.write(`Project: ${projectRoot}${activeWorktreeBranch ? ` (worktree: ${activeWorktreeBranch})` : ""}\n`);
  process.stderr.write(`Mode: ${activeMode} | Model: ${activeModel}\n`);
  if (activeSession) {
    process.stderr.write(`Resumed Session: ${activeSession.id} (${activeSession.title})\n`);
  }
  process.stderr.write(`Commands: /help, /status, /worktree, /mode <mode>, /model <name>, /diff, /clear, /quit\n\n`);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
    prompt: "\x1b[32mnexus > \x1b[0m",
  });

  // Wire interactive terminal approvals and ask_user prompts in REPL mode.
  const { setApprovalNotifier, resolveCommandApproval } = await import("../dist-electron/approval-service.js");
  const { setQuestionNotifier, resolveUserQuestion } = await import("../dist-electron/question-service.js");
  setApprovalNotifier((req) => {
    process.stderr.write(`\n\x1b[33m[APPROVAL NEEDED]\x1b[0m ${req.reason}\n  Command: ${req.command}\n`);
    rl.question("Allow? [y] once / [s] session / [N] deny: ", (ans) => {
      const a = ans.trim().toLowerCase();
      resolveCommandApproval(req.id, a === "s" ? "session" : a === "y" ? "once" : "deny");
    });
  });
  setQuestionNotifier((req) => {
    const q = req.questions[0];
    if (!q) { resolveUserQuestion(req.id, null); return; }
    process.stderr.write(`\n\x1b[36m[QUESTION]\x1b[0m ${q.header}: ${q.question}\n`);
    q.options.forEach((opt, idx) => process.stderr.write(`  ${idx + 1}. ${opt}\n`));
    rl.question("Answer (number or text, empty to skip): ", (ans) => {
      const trimmed = ans.trim();
      if (!trimmed) { resolveUserQuestion(req.id, null); return; }
      const n = Number(trimmed);
      const picked = Number.isInteger(n) && n >= 1 && n <= q.options.length ? q.options[n - 1] : trimmed;
      resolveUserQuestion(req.id, { [q.header]: picked });
    });
  });

  rl.prompt();

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      rl.prompt();
      return;
    }

    if (trimmed === "/quit" || trimmed === "/exit") {
      process.stderr.write("Goodbye.\n");
      process.exit(0);
    } else if (trimmed === "/help") {
      process.stderr.write("Available commands:\n");
      process.stderr.write("  /status         Show project root, worktree, mode, model & turn count\n");
      process.stderr.write("  /worktree       Create/switch into an isolated session git worktree\n");
      process.stderr.write("  /diff           Show current Git diff\n");
      process.stderr.write("  /mode <mode>    Switch mode (plan | ask | auto | full)\n");
      process.stderr.write("  /model <name>   Switch active model\n");
      process.stderr.write("  /session        Print current session ID\n");
      process.stderr.write("  /clear          Clear in-memory CLI conversation history\n");
      process.stderr.write("  /quit, /exit    Exit REPL\n");
      rl.prompt();
      return;
    } else if (trimmed === "/status") {
      process.stderr.write(`Root: ${projectRoot}\nMode: ${activeMode} | Model: ${activeModel} | Turns: ${conversationHistory.length / 2}${activeWorktreeBranch ? ` | Worktree: ${activeWorktreeBranch}` : ""}\n`);
      rl.prompt();
      return;
    } else if (trimmed === "/worktree") {
      try {
        const wtSid = activeSession?.id || `cli-${Date.now().toString(36)}`;
        const wt = await createSessionWorktree(baseProjectRoot, wtSid);
        projectRoot = wt.worktreePath;
        activeWorktreeBranch = wt.branch;
        await refreshBackend();
        process.stderr.write(`Switched to isolated worktree: ${wt.branch} (${wt.worktreePath})\n`);
      } catch (err) {
        process.stderr.write(`Worktree failed: ${err?.message || err}\n`);
      }
      rl.prompt();
      return;
    } else if (trimmed === "/clear") {
      conversationHistory = [];
      process.stderr.write("Cleared REPL conversation context.\n");
      rl.prompt();
      return;
    } else if (trimmed === "/diff") {
      const diffRes = await backend.execute("git status --short && git diff --stat").catch(() => null);
      process.stderr.write((diffRes?.output || "No changes.") + "\n");
      rl.prompt();
      return;
    } else if (trimmed.startsWith("/mode ")) {
      const nextMode = trimmed.slice(6).trim();
      if (["plan", "ask", "auto", "full"].includes(nextMode)) {
        activeMode = nextMode;
        await refreshBackend().catch(() => {});
        process.stderr.write(`Mode switched to: ${activeMode}\n`);
      } else {
        process.stderr.write("Valid modes: plan, ask, auto, full\n");
      }
      rl.prompt();
      return;
    } else if (trimmed.startsWith("/model ")) {
      activeModel = trimmed.slice(7).trim();
      process.stderr.write(`Model switched to: ${activeModel}\n`);
      rl.prompt();
      return;
    } else if (trimmed === "/session") {
      process.stderr.write(`Session ID: ${activeSession?.id || "None (ephemeral)"}\n`);
      rl.prompt();
      return;
    }

    try {
      const res = await executeTurn(trimmed);
      if (!values.json) {
        process.stderr.write(`\n\x1b[90m[verification: ${res.verification}]\x1b[0m\n\n`);
      }
    } catch (err) {
      process.stderr.write(`\nError: ${err?.message || err}\n\n`);
    }
    rl.prompt();
  });

  rl.on("close", () => {
    process.exit(0);
  });
} else {
  // One-shot execution
  let result = null;
  try {
    result = await executeTurn(String(values.request));
  } catch (error) {
    process.stderr.write(`Run failed: ${error?.message || error}\n`);
    process.exit(3);
  }

  process.stderr.write(
    `\n[verification: ${result.verification}] ${String(result.response || "").slice(0, 600)}${String(result.response || "").length > 600 ? "…" : ""}\n`
  );
  const prefix = !values.json && !lastStdoutEndedWithNewline ? "\n" : "";
  process.stdout.write(
    `${prefix}${JSON.stringify({ type: "result", response: result.response, verification: result.verification, usage: result.usage, disabledPromptAssets })}\n`
  );
  process.exit(result.verification === "passed" || result.verification === "none" ? 0 : result.verification === "interrupted" ? 2 : 1);
}
