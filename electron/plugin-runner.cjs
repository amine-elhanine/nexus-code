// Out-of-process plugin runner (plain Node with --permission, no Electron).
//
// Launched by the host as:
//   <node> --permission --allow-fs-read=<runnerDir> --allow-fs-read=<pluginDir> plugin-runner.cjs
// with ELECTRON_RUN_AS_NODE=1 when spawned from Electron (process.execPath
// is the Electron binary there; the env flag makes it behave as plain Node).
//
// Protocol: newline-delimited JSON over stdio.
//   Host -> Runner (requests, one per line):
//     { "id": 1, "method": "activate", "params": { "entry": "/abs/file.js", "timeoutMs": 5000 } }
//     { "id": 2, "method": "call-tool", "params": { "tool": "greet", "args": {...}, "mode": "home", "timeoutMs": 30000 } }
//     { "id": 3, "method": "call-event", "params": { "event": "tool:before", "payload": {...}, "timeoutMs": 5000 } }
//     { "id": 4, "method": "call-context-provider", "params": { "name": "ctx", "mode": "code", "timeoutMs": 5000 } }
//     { "id": 5, "method": "shutdown" }
//   Runner -> Host (responses AND host capability requests):
//     { "id": 1, "ok": true, "result": { "tools": [...], "commands": [...], "subscriptions": [...], "logs": [...] } }
//     { "hostCallId": 1, "op": "storage.get", "params": { "key": "k" } }
//   Host -> Runner (host capability replies):
//     { "hostReplyId": 1, "ok": true, "result": ... }
//
// Security (honest model):
// - node:vm hides Node globals (require/process/fetch/Electron) and exposes
//   only a frozen `nexus` SDK surface.
// - Node 24 `--permission` restricts the child process OS-wide so even a
//   vm prototype-chain escape cannot read outside the runner/plugin dirs,
//   write files anywhere, or spawn child processes (`ERR_ACCESS_DENIED`).
// - Secret-shaped env vars are scrubbed before spawn (child-env.ts).
// - Host capability calls (`storage`, `fetch`, `workspace`, `config`) cross the
//   NDJSON bridge into the host where `requirePermission`, `safePath`,
//   secret-dotfile blocking, and `safePublicFetch` SSRF guards run.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Harden the out-of-process runner against vm prototype escapes reaching raw
// network APIs: Node 24 --permission restricts fs/child_process, not sockets,
// so all plugin network traffic must go through the host capability bridge.
for (const netGlobal of ["fetch", "WebSocket", "XMLHttpRequest", "EventSource"]) {
  try {
    Object.defineProperty(globalThis, netGlobal, {
      value: undefined,
      writable: false,
      configurable: false,
    });
  } catch {
    try { delete globalThis[netGlobal]; } catch { /* read-only global */ }
  }
}

const MAX_ENTRY_BYTES = 256 * 1024;
const MAX_SCHEMA_BYTES = 16 * 1024;
const HOST_CALL_TIMEOUT_MS = 30 * 1000;

let context = null;
let moduleBox = null;
let sdkState = null;
let nextHostCallId = 1;
const hostPending = new Map();

function resetSdkState() {
  sdkState = { tools: [], commands: [], subscriptions: [], contextProviders: [], logs: [] };
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function callHost(op, params) {
  const hostCallId = nextHostCallId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      hostPending.delete(hostCallId);
      reject(new Error(`host call "${op}" timed out after ${HOST_CALL_TIMEOUT_MS}ms`));
    }, HOST_CALL_TIMEOUT_MS);
    hostPending.set(hostCallId, { resolve, reject, timer });
    send({ hostCallId, op, params: params || {} });
  });
}

function sanitizeParameters(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  try {
    const serialized = JSON.stringify(raw);
    if (!serialized || serialized.length > MAX_SCHEMA_BYTES) return undefined;
    const parsed = JSON.parse(serialized);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function makeNexus() {
  return Object.freeze({
    registerTool(def) {
      if (!def || typeof def !== "object" || Array.isArray(def)) {
        throw new Error("registerTool requires a definition object");
      }
      const name = String(def.name || "").trim();
      if (!name) throw new Error("registerTool requires a name");
      const parameters = sanitizeParameters(def.parameters);
      sdkState.tools.push({
        def: {
          name,
          description: String(def.description || "").slice(0, 500),
          ...(parameters ? { parameters } : {}),
          modes: Array.isArray(def.modes) ? def.modes.slice(0, 3) : undefined,
          permissions: Array.isArray(def.permissions) ? def.permissions.slice(0, 12) : undefined,
          requiresApproval: def.requiresApproval,
          timeoutMs: def.timeoutMs,
        },
        handler: typeof def.handler === "function" || typeof def.execute === "function"
          ? (def.handler || def.execute)
          : null,
      });
    },
    registerCommand(def) {
      if (!def || typeof def !== "object" || Array.isArray(def)) {
        throw new Error("registerCommand requires a definition object");
      }
      const name = String(def.name || "").trim();
      if (!name) throw new Error("registerCommand requires a name");
      const promptTemplate = typeof def.promptTemplate === "string" && def.promptTemplate.trim()
        ? def.promptTemplate.slice(0, 4000)
        : undefined;
      sdkState.commands.push({
        name,
        description: String(def.description || "").slice(0, 500),
        ...(promptTemplate ? { promptTemplate } : {}),
        modes: Array.isArray(def.modes) ? def.modes.slice(0, 3) : undefined,
      });
    },
    registerContextProvider(def, handler) {
      if (!def || typeof def !== "object" || Array.isArray(def)) {
        throw new Error("registerContextProvider requires a definition object");
      }
      const name = String(def.name || "").trim();
      if (!name) throw new Error("registerContextProvider requires a name");
      sdkState.contextProviders.push({
        def: {
          name,
          description: String(def.description || "").slice(0, 500),
          modes: Array.isArray(def.modes) ? def.modes.slice(0, 3) : undefined,
        },
        handler: typeof handler === "function" ? handler : (typeof def.handler === "function" ? def.handler : null),
      });
    },
    on(event, handler) {
      const evt = String(event || "").trim();
      sdkState.subscriptions.push({
        event: evt,
        handler: typeof handler === "function" ? handler : null,
      });
    },
    log(message) {
      sdkState.logs.push(String(message).slice(0, 2000));
      if (sdkState.logs.length > 50) sdkState.logs.shift();
    },
    storage: Object.freeze({
      get(key) {
        return callHost("storage.get", { key: String(key || "") });
      },
      set(key, value) {
        return callHost("storage.set", { key: String(key || ""), value });
      },
      delete(key) {
        return callHost("storage.delete", { key: String(key || "") });
      },
      list() {
        return callHost("storage.list", {});
      },
    }),
    fetch(url, init) {
      return callHost("network.fetch", {
        url: String(url || ""),
        ...(init && typeof init === "object" ? {
          method: typeof init.method === "string" ? init.method : undefined,
          headers: init.headers && typeof init.headers === "object" ? init.headers : undefined,
          body: typeof init.body === "string" ? init.body : undefined,
          timeoutMs: typeof init.timeoutMs === "number" ? init.timeoutMs : undefined,
        } : {}),
      });
    },
    workspace: Object.freeze({
      readFile(relPath) {
        return callHost("workspace.readFile", { path: String(relPath || "") });
      },
      listFiles(relDir) {
        return callHost("workspace.listFiles", { dir: relDir ? String(relDir) : "." });
      },
    }),
    config: Object.freeze({
      get(key) {
        return callHost("config.get", { key: String(key || "") });
      },
    }),
  });
}

function createVmContext() {
  moduleBox = { exports: {} };
  const sandbox = {
    nexus: makeNexus(),
    console: Object.freeze({
      log: (...args) => {
        sdkState.logs.push(args.map(String).join(" ").slice(0, 2000));
        if (sdkState.logs.length > 50) sdkState.logs.shift();
      },
    }),
    module: moduleBox,
    exports: moduleBox.exports,
    setTimeout,
    clearTimeout,
  };
  context = vm.createContext(sandbox, { name: "nexus-plugin-runner" });
}

async function handleActivate(params) {
  const entry = String((params && params.entry) || "");
  const timeoutMs = Math.min(Math.max(Number((params && params.timeoutMs) || 5000), 1000), 30000);
  if (!entry || !path.isAbsolute(entry)) {
    throw new Error("activate requires an absolute entry path");
  }
  const stat = await fs.promises.stat(entry).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error("entry is not a file");
  if (stat.size > MAX_ENTRY_BYTES) throw new Error(`entry exceeds ${MAX_ENTRY_BYTES} bytes`);
  const source = await fs.promises.readFile(entry, "utf8");

  resetSdkState();
  createVmContext();
  const script = new vm.Script(`"use strict";\n${source}\n//# sourceURL=nexus-plugin-entry.js`, {
    filename: "nexus-plugin-entry.js",
  });
  // vm timeout is a backstop; the host enforces the real deadline by killing us.
  script.runInContext(context, { timeout: timeoutMs, displayErrors: true });

  // Support CommonJS factory exports (`module.exports = (nexus) => ...` or `exports.default = (nexus) => ...`)
  const invokeExport = new vm.Script(
    '"use strict"; if (typeof module.exports === "function") { module.exports(nexus); } else if (module.exports && typeof module.exports.default === "function") { module.exports.default(nexus); }',
    { filename: "nexus-plugin-export-bootstrap.js" }
  );
  invokeExport.runInContext(context, { timeout: timeoutMs, displayErrors: true });

  return {
    tools: sdkState.tools.map((t) => ({ ...t.def, hasHandler: t.handler !== null })),
    commands: sdkState.commands,
    subscriptions: sdkState.subscriptions.map((s) => ({ event: s.event })),
    contextProviders: sdkState.contextProviders.map((cp) => ({ ...cp.def, hasHandler: cp.handler !== null })),
    logs: sdkState.logs.slice(),
  };
}

async function handleCallTool(params) {
  const toolName = String((params && params.tool) || "");
  const args = (params && params.args) || {};
  const timeoutMs = Math.min(Math.max(Number((params && params.timeoutMs) || 30000), 1000), 120000);
  const entry = sdkState.tools.find((t) => t.def.name === toolName);
  if (!entry) throw new Error(`unknown tool "${toolName}"`);
  if (typeof entry.handler !== "function") {
    throw new Error(`tool "${toolName}" has no executable handler in this build`);
  }
  const callPromise = Promise.resolve().then(() =>
    entry.handler(args, { mode: String((params && params.mode) || "home") })
  );
  let timer = null;
  try {
    return {
      output: await Promise.race([
        callPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`tool "${toolName}" timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function handleCallEvent(params) {
  const event = String((params && params.event) || "");
  const payload = (params && params.payload) || {};
  const timeoutMs = Math.min(Math.max(Number((params && params.timeoutMs) || 5000), 500), 30000);
  const matching = sdkState.subscriptions.filter((s) => s.event === event && typeof s.handler === "function");
  if (matching.length === 0) {
    return { verdict: "abstain" };
  }
  for (const sub of matching) {
    let timer = null;
    try {
      const outcome = await Promise.race([
        Promise.resolve().then(() => sub.handler(payload)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`event "${event}" timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
      if (outcome === "deny" || (outcome && typeof outcome === "object" && outcome.verdict === "deny")) {
        return {
          verdict: "deny",
          reason: typeof outcome === "object" && outcome.reason ? String(outcome.reason) : undefined,
        };
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return { verdict: "allow" };
}

async function handleCallContextProvider(params) {
  const name = String((params && params.name) || "");
  const timeoutMs = Math.min(Math.max(Number((params && params.timeoutMs) || 5000), 500), 30000);
  const provider = sdkState.contextProviders.find((cp) => cp.def.name === name);
  if (!provider) throw new Error(`unknown context provider "${name}"`);
  if (typeof provider.handler !== "function") throw new Error(`context provider "${name}" has no executable handler`);
  let timer = null;
  try {
    const text = await Promise.race([
      Promise.resolve().then(() => provider.handler({
        mode: String((params && params.mode) || "code"),
        projectRoot: params && params.projectRoot ? String(params.projectRoot) : undefined,
      })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`context provider "${name}" timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    return { text: typeof text === "string" ? text : (text ? JSON.stringify(text) : "") };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function dispatch(message) {
  if (message && typeof message.hostReplyId === "number") {
    const pending = hostPending.get(message.hostReplyId);
    if (pending) {
      hostPending.delete(message.hostReplyId);
      clearTimeout(pending.timer);
      if (message.ok === true) pending.resolve(message.result);
      else pending.reject(new Error(typeof message.error === "string" ? message.error : "host capability call failed"));
    }
    return;
  }
  const { id, method, params } = message || {};
  if (typeof id !== "number" || typeof method !== "string") {
    send({ id: typeof id === "number" ? id : 0, ok: false, error: "malformed request" });
    return;
  }
  try {
    if (method === "activate") {
      send({ id, ok: true, result: await handleActivate(params) });
    } else if (method === "call-tool") {
      send({ id, ok: true, result: await handleCallTool(params) });
    } else if (method === "call-event") {
      send({ id, ok: true, result: await handleCallEvent(params) });
    } else if (method === "call-context-provider") {
      send({ id, ok: true, result: await handleCallContextProvider(params) });
    } else if (method === "shutdown") {
      send({ id, ok: true, result: {} });
      process.exit(0);
    } else {
      send({ id, ok: false, error: `unknown method "${method}"` });
    }
  } catch (error) {
    send({ id, ok: false, error: error instanceof Error ? error.message.slice(0, 2000) : String(error).slice(0, 2000) });
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message = null;
    try {
      message = JSON.parse(line);
    } catch {
      send({ id: 0, ok: false, error: "malformed JSON" });
      continue;
    }
    void dispatch(message);
  }
});
process.stdin.on("end", () => process.exit(0));
// A broken pipe (host died) must not keep a plugin process alive.
process.stdout.on("error", () => process.exit(1));
