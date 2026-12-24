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

import { parseArgs } from "node:util";
import path from "node:path";
import readline from "node:readline";
import { selectConfiguredProvider } from "./provider-selection.mjs";

const usage = () => {
  process.stderr.write(
    "Usage: nexus-agent --project <root> [--request <task>] [--interactive|-i] [--mode plan|ask|auto|full] [--session <id>] [--continue] [--list-sessions] [--json] [--without-assets skills,rules,agents,commands] [--provider <id|label>] [--model <name>] [--api-key <key>] [--base-url <url>]\n" +
    "       nexus-agent tool <name> [--args '<json object>'] [--project <root>] [--full-access] [--json]\n" +
    "       nexus-agent --list-tools [--project <root>] [--full-access] [--json]\n"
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
  },
});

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

async function resolveProvider() {
  const explicitKey = String(values["api-key"] || process.env.NEXUS_API_KEY || process.env.OPENAI_API_KEY || "");
  const modelFlag = String(values.model || process.env.NEXUS_MODEL || "");
  const baseUrlFlag = String(values["base-url"] || process.env.NEXUS_BASE_URL || "");

  let provider = null;
  if (values.provider || !explicitKey) {
    const all = await listProviders().catch(() => []);
    provider = selectConfiguredProvider(all, values.provider);
    if (values.provider && !provider) {
      process.stderr.write(`No configured provider matches "${values.provider}".\n`);
      process.exit(3);
    }
  }

  if (provider && explicitKey) provider = { ...provider, apiKey: explicitKey };
  if (!provider) {
    if (!explicitKey) {
      process.stderr.write(
        "No usable API key: configure a provider in the Nexus app (plaintext keys work headless), pass --api-key, or set NEXUS_API_KEY / OPENAI_API_KEY.\n"
      );
      process.exit(3);
    }
    provider = {
      id: "headless",
      label: "Headless",
      provider: process.env.NEXUS_PROVIDER_KIND || "openai",
      apiKey: explicitKey,
      baseUrl: baseUrlFlag || undefined,
      models: [],
    };
  }
  const model = modelFlag || provider.models?.[0] || process.env.OPENAI_MODEL || "gpt-4.1-mini";
  return { provider, model };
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

async function executeTurn(userPrompt) {
  const userCreatedAt = new Date().toISOString();
  conversationHistory.push({ role: "user", text: userPrompt });
  cancelled = false;

  const isJsonOutput = Boolean(values.json);
  let streamedTokens = false;

  const result = await runProjectAgent({
    projectRoot,
    telemetryRoot: baseProjectRoot,
    sessionId: activeSession?.id || "headless",
    request: userPrompt,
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
          process.stdout.write(event.text);
        } else if (event.type === "assistant" && event.text && !streamedTokens) {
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
  process.stdout.write(
    `${JSON.stringify({ type: "result", response: result.response, verification: result.verification, usage: result.usage, disabledPromptAssets })}\n`
  );
  process.exit(result.verification === "passed" || result.verification === "none" ? 0 : result.verification === "interrupted" ? 2 : 1);
}
