// In-loop programmatic tool calling (`execute_code` — Phase 7, Hermes parity).
// Runs a JS (Node/ELECTRON_RUN_AS_NODE=1) or Python script in a bounded child
// process connected to an ephemeral authenticated loopback HTTP JSON-RPC server
// exposing a safe allowlist of the active run's tools. This lets the agent batch
// 10-20 reads/searches/web lookups into a single LLM turn without flooding the
// context window with bulky intermediate outputs.

import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { z } from "zod";
import { tool, type AgentTool } from "../agentcore/tools.js";
import { scrubSecretEnv } from "../child-env.js";
import { detectPythonRuntime } from "../data-sandbox-tool.js";
import { planCommandSandbox, sandboxEnvAdditions } from "../os-sandbox.js";
import { boundedExecFile } from "../shell-subprocess.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_CHARS = 16_000;
const MAX_TOOL_CALLS_PER_EXEC = 25;

// Explicit read-only allowlist for programmatic RPC calls from execute_code.
// Prevents recursion, shell escapes, mutating/MCP/plugin/vault probing, and external spam.
const ALLOWED_RPC_TOOLS = new Set([
  "read_file",
  "read_file_range",
  "ls",
  "glob",
  "grep",
  "grep_search",
  "list_files",
  "find_files",
  "search_files",
  "read_symbol",
  "repo_map",
  "git_status",
  "git_diff",
  "git_log",
  "lsp_definition",
  "lsp_references",
  "lsp_hover",
  "lsp_diagnostics",
  "lsp_symbols",
  "web_search",
  "fetch_url",
  "web_fetch",
  "search_sessions",
  "session_search",
  "read_memory",
  "recall_memory",
  "list_skills",
  "read_skill",
  "inspect_deliverable",
  "inspect_artifact",
  "notebook_retrieve",
  "inspect_notebook_outline",
  "read_notebook_passage",
  "search_notebook_sources",
]);

export function filterRpcSafeTools(tools: AgentTool[], allowedToolNames?: ReadonlySet<string>): Map<string, AgentTool> {
  const allow = allowedToolNames ?? ALLOWED_RPC_TOOLS;
  const safe = new Map<string, AgentTool>();
  for (const t of tools) {
    if (!t?.name || !allow.has(t.name)) continue;
    safe.set(t.name, t);
  }
  return safe;
}

function truncateOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const head = text.slice(0, Math.floor(MAX_OUTPUT_CHARS * 0.65));
  const tail = text.slice(-Math.floor(MAX_OUTPUT_CHARS * 0.25));
  return `${head}\n\n[…truncated ${text.length - head.length - tail.length} chars…]\n\n${tail}`;
}

async function startToolRpcServer(
  safeTools: Map<string, AgentTool>,
  maxCalls: number,
  invokeTool?: (target: AgentTool, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
  signal?: AbortSignal,
): Promise<{ url: string; token: string; getCallCount: () => number; close: () => Promise<void> }> {
  const token = crypto.randomBytes(24).toString("hex");
  let callCount = 0;

  const server = http.createServer(async (req, res) => {
    const auth = req.headers["x-nexus-token"];
    if (auth !== token) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Forbidden" }));
      return;
    }
    if (req.method === "GET" && req.url === "/tools") {
      const list = [...safeTools.values()].map((t) => ({ name: t.name, description: t.description }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, tools: list }));
      return;
    }
    if (req.method === "POST" && req.url === "/call") {
      let body = "";
      for await (const chunk of req) {
        body += chunk.toString();
        if (body.length > 2_000_000) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Payload too large" }));
          return;
        }
      }
      let parsed: { name?: string; args?: Record<string, unknown> } = {};
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid JSON" }));
        return;
      }
      const name = String(parsed.name || "").trim();
      const target = safeTools.get(name);
      if (!target) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: `Tool "${name}" is not available via RPC.` }));
        return;
      }
      if (callCount >= maxCalls) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: `RPC call budget exceeded (max ${maxCalls} calls per execute_code).` }));
        return;
      }
      callCount++;
      try {
        if (signal?.aborted) {
          res.writeHead(499, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Run cancelled" }));
          return;
        }
        const args = parsed.args ?? {};
        const result = invokeTool
          ? await invokeTool(target, args, signal)
          : await target.execute(args);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: typeof result === "string" ? result : JSON.stringify(result) }));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    getCallCount: () => callCount,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function buildJsHarness(userCode: string, rpcUrl: string, rpcToken: string, workDir: string): string {
  return `
const __RPC_URL = ${JSON.stringify(rpcUrl)};
const __RPC_TOKEN = ${JSON.stringify(rpcToken)};
const WORKSPACE_ROOT = ${JSON.stringify(workDir)};
async function listTools() {
  const res = await fetch(__RPC_URL + "/tools", { headers: { "x-nexus-token": __RPC_TOKEN } });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "listTools failed");
  return data.tools;
}
async function callTool(name, args = {}) {
  const res = await fetch(__RPC_URL + "/call", {
    method: "POST",
    headers: { "content-type": "application/json", "x-nexus-token": __RPC_TOKEN },
    body: JSON.stringify({ name, args }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "callTool failed");
  return data.result;
}
(async () => {
${userCode}
})().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
`;
}

function buildPythonBridgeSource(): string {
  return `import json, os, urllib.request, urllib.error

_RPC_URL = os.environ.get("NEXUS_RPC_URL", "")
_RPC_TOKEN = os.environ.get("NEXUS_RPC_TOKEN", "")

def list_tools():
    req = urllib.request.Request(_RPC_URL + "/tools", headers={"x-nexus-token": _RPC_TOKEN})
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if not data.get("ok"):
        raise RuntimeError(data.get("error") or "list_tools failed")
    return data["tools"]

def call_tool(name, args=None):
    payload = json.dumps({"name": name, "args": args or {}}).encode("utf-8")
    req = urllib.request.Request(
        _RPC_URL + "/call",
        data=payload,
        headers={"content-type": "application/json", "x-nexus-token": _RPC_TOKEN},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"call_tool HTTP {e.code}: {body}")
    if not data.get("ok"):
        raise RuntimeError(data.get("error") or "call_tool failed")
    return data.get("result")
`;
}

export type ExecuteCodeOptions = {
  projectRoot: string;
  getTools: () => AgentTool[];
  allowedToolNames?: ReadonlySet<string>;
  invokeTool?: (target: AgentTool, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  maxToolCalls?: number;
  timeoutMs?: number;
  beforeEdit?: (info: { tool: string; files: string[] }) => Promise<string | null>;
  signal?: AbortSignal;
};

export function createExecuteCodeTool(options: ExecuteCodeOptions): AgentTool {
  const maxToolCalls = options.maxToolCalls ?? MAX_TOOL_CALLS_PER_EXEC;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return tool(
    async ({ code, language }: { code: string; language?: "js" | "python" }) => {
      if (options.signal?.aborted) {
        return "[execute_code] cancelled before execution.";
      }
      if (options.beforeEdit) {
        const denied = await options.beforeEdit({ tool: "execute_code", files: [] });
        if (denied) return denied;
      }
      const lang = language === "python" ? "python" : "js";
      const safeTools = filterRpcSafeTools(options.getTools(), options.allowedToolNames);
      const rpc = await startToolRpcServer(safeTools, maxToolCalls, options.invokeTool, options.signal);
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-execcode-"));
      try {
        const sandboxPlan = planCommandSandbox({ projectRoot: options.projectRoot, mode: "auto" });
        const env: NodeJS.ProcessEnv = {
          ...scrubSecretEnv(),
          ...sandboxEnvAdditions(sandboxPlan),
          NEXUS_RPC_URL: rpc.url,
          NEXUS_RPC_TOKEN: rpc.token,
        };

        let bin = process.execPath;
        let args: string[] = [];

        if (lang === "js") {
          const scriptPath = path.join(tmpDir, "run.mjs");
          await fs.writeFile(scriptPath, buildJsHarness(code, rpc.url, rpc.token, options.projectRoot), "utf8");
          env.ELECTRON_RUN_AS_NODE = "1";
          args = [scriptPath];
        } else {
          const py = await detectPythonRuntime();
          if (py.kind === "none") {
            return "Python 3 is not installed on this machine. Use language='js' (zero-config Node.js) instead.";
          }
          await fs.writeFile(path.join(tmpDir, "nexus_tools.py"), buildPythonBridgeSource(), "utf8");
          const scriptPath = path.join(tmpDir, "run.py");
          await fs.writeFile(scriptPath, code, "utf8");
          env.PYTHONPATH = env.PYTHONPATH ? `${tmpDir}${path.delimiter}${env.PYTHONPATH}` : tmpDir;
          if (py.kind === "uv") {
            bin = py.bin;
            args = ["run", "--no-project", "python", scriptPath];
          } else {
            bin = py.bin;
            args = [...py.prefixArgs, scriptPath];
          }
        }

        let stdout = "";
        let stderr = "";
        let exitCode = 0;
        try {
          const res = await boundedExecFile(bin, args, {
            cwd: options.projectRoot,
            env,
            timeout: timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
            signal: options.signal,
          });
          stdout = String(res.stdout || "");
          stderr = String(res.stderr || "");
        } catch (err: any) {
          stdout = String(err?.stdout || "");
          stderr = String(err?.stderr || err?.message || "");
          exitCode = typeof err?.code === "number" ? err.code : 1;
        }

        const header = `[execute_code:${lang}] exit=${exitCode} · rpc_calls=${rpc.getCallCount()}/${maxToolCalls}`;
        const parts = [header];
        if (stdout.trim()) parts.push(truncateOutput(stdout.trim()));
        if (stderr.trim()) parts.push(`[stderr]\n${truncateOutput(stderr.trim())}`);
        if (!stdout.trim() && !stderr.trim()) parts.push("(no output)");
        return parts.join("\n\n");
      } finally {
        await rpc.close().catch(() => undefined);
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    {
      name: "execute_code",
      description:
        "Execute a JavaScript ('js', default, zero-config) or Python ('python') script that can programmatically invoke Nexus read/search/web/memory tools over a local RPC bridge in a single turn. In JS, call `await callTool(name, args)` and `await listTools()`. In Python, `from nexus_tools import call_tool, list_tools`. Print only the concise final summary you need.",
      schema: z.object({
        code: z.string().min(1).max(32_000).describe("Script source code (JS runs inside an async IIFE; Python runs as a module with nexus_tools on PYTHONPATH)."),
        language: z.enum(["js", "python"]).optional().describe("Runtime language: 'js' (default) or 'python'."),
      }),
    },
  );
}
