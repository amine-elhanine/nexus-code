// Host side of the out-of-process plugin runner.
//
// One child process per executable plugin. The child runs
// dist-electron/plugin-runner.cjs under plain Node semantics with Node 24's
// permission model (`--permission --allow-fs-read=...`, and
// ELECTRON_RUN_AS_NODE=1 when spawned from Electron). Narrow NDJSON-RPC only:
// activate / call-tool / call-event / call-context-provider / shutdown, plus
// host-mediated capability RPC calls (`storage.*`, `network.fetch`,
// `workspace.*`, `config.get`).
//
// Guarantees:
// - OS-enforced filesystem/spawn confinement via Node 24 `--permission` so
//   even a vm escape cannot read outside pluginDir/runnerDir or spawn shells.
// - Activation + every tool/event/context call has a host-side timeout; expiry
//   rejects the call AND kills the child process so sync loops cannot wedge.
// - Stdout buffer capped at 4MB (OOM protection).
// - Windows process-tree kill (`taskkill /T /F`) on shutdown/timeout.
// - Entry path must resolve inside the plugin dir (traversal rejected).
// - The child never inherits secret-shaped env vars (scrubSecretEnv).

import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { scrubSecretEnv } from "./child-env.js";

const MAX_RUNNER_BUFFER_BYTES = 4 * 1024 * 1024; // 4MB stdout buffer cap

export type PluginHostBridge = (op: string, params: Record<string, unknown>) => Promise<unknown>;

export type RunnerToolDef = {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
  modes?: string[];
  permissions?: string[];
  requiresApproval?: boolean;
  timeoutMs?: number;
  hasHandler: boolean;
};

export type RunnerCommandDef = {
  name: string;
  description: string;
  promptTemplate?: string;
  modes?: string[];
};

export type RunnerContextProviderDef = {
  name: string;
  description?: string;
  modes?: string[];
  hasHandler: boolean;
};

export type RunnerActivation = {
  tools: RunnerToolDef[];
  commands: RunnerCommandDef[];
  subscriptions: Array<{ event: string }>;
  contextProviders?: RunnerContextProviderDef[];
  logs: string[];
};

type PendingCall = {
  resolve: (value: never) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
};

function buildAllowFsReadArgs(runnerPath: string, pluginDir: string): string[] {
  const candidates = new Set<string>();
  const addWithRealpath = (p: string) => {
    const resolved = path.resolve(p);
    candidates.add(resolved);
    try {
      candidates.add(realpathSync(resolved));
    } catch { /* missing path — resolved copy still added */ }
  };

  const resolvedRunner = path.resolve(runnerPath);
  addWithRealpath(path.dirname(resolvedRunner));
  addWithRealpath(pluginDir);

  // Packaged Electron apps load dist-electron inside app.asar; grant read access
  // to the archive root as well so Electron's asar fs hooks can open runner scripts.
  const asarMatch = /^(.*?\.asar)(?:[\\/]|$)/i.exec(resolvedRunner);
  if (asarMatch && asarMatch[1]) {
    addWithRealpath(asarMatch[1]);
  }

  return [...candidates].map((dir) => `--allow-fs-read=${dir}`);
}

export class PluginProcess {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private buffer = "";
  private exited = false;
  private exitError: Error | null = null;

  constructor(
    readonly pluginId: string,
    readonly pluginDir: string,
    private runnerPath: string,
    private hostBridge?: PluginHostBridge,
    private onTerminated?: () => void,
  ) {}

  get alive(): boolean {
    return this.child !== null && !this.exited && this.child.exitCode === null && this.child.signalCode === null;
  }

  spawn(): void {
    if (this.child && !this.exited) throw new Error(`runner for "${this.pluginId}" already running`);
    this.exited = false;
    this.exitError = null;
    this.buffer = "";
    const allowFsArgs = buildAllowFsReadArgs(this.runnerPath, this.pluginDir);
    const child = spawn(
      process.execPath,
      ["--permission", ...allowFsArgs, this.runnerPath],
      {
        cwd: path.resolve(this.pluginDir),
        // Same env policy as terminals/daemons: everything the user environment
        // offers EXCEPT secret-shaped variables. plugin-runner.cjs is the least
        // trusted code path in the app — never hand it the raw process.env.
        env: { ...scrubSecretEnv(), ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["pipe", "pipe", "inherit"],
        windowsHide: true,
      },
    );
    this.child = child;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onData(chunk));
    child.on("error", (error) => this.onExit(new Error(`runner spawn failed: ${error.message}`)));
    child.on("exit", (code, signal) => {
      this.onExit(new Error(`runner exited (code=${code ?? "?"} signal=${signal ?? "none"})`));
    });
  }

  private sendHostReply(hostReplyId: number, payload: { ok: true; result: unknown } | { ok: false; error: string }): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || this.exited) return;
    try {
      stdin.write(`${JSON.stringify({ hostReplyId, ...payload })}\n`);
    } catch { /* child closing */ }
  }

  private async handleHostCall(hostCallId: number, op: string, params: Record<string, unknown>): Promise<void> {
    if (!this.hostBridge) {
      this.sendHostReply(hostCallId, { ok: false, error: `Host bridge unavailable for "${op}".` });
      return;
    }
    try {
      const result = await this.hostBridge(op, params);
      this.sendHostReply(hostCallId, { ok: true, result });
    } catch (error) {
      this.sendHostReply(hostCallId, {
        ok: false,
        error: error instanceof Error ? error.message.slice(0, 1000) : String(error).slice(0, 1000),
      });
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_RUNNER_BUFFER_BYTES) {
      this.buffer = "";
      this.onExit(new Error("runner stdout buffer exceeded 4MB limit"));
      this.kill();
      return;
    }
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: { id?: unknown; ok?: unknown; result?: never; error?: unknown; hostCallId?: unknown; op?: unknown; params?: unknown };
      try {
        message = JSON.parse(line);
      } catch {
        continue; // runner only speaks JSON; ignore stray lines defensively
      }
      if (typeof message.hostCallId === "number" && typeof message.op === "string") {
        const params =
          message.params && typeof message.params === "object" && !Array.isArray(message.params)
            ? (message.params as Record<string, unknown>)
            : {};
        void this.handleHostCall(message.hostCallId, message.op, params);
        continue;
      }
      if (typeof message.id !== "number") continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok === true) pending.resolve(message.result as never);
      else pending.reject(new Error(typeof message.error === "string" ? message.error : "runner call failed"));
    }
  }

  private onExit(error: Error): void {
    if (this.exited) return;
    this.exited = true;
    this.exitError = error;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${pending.method} failed: ${error.message}`));
    }
    this.pending.clear();
    try {
      this.onTerminated?.();
    } catch { /* ignore */ }
  }

  private request<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    options: { killOnTimeout?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (options.signal?.aborted) {
      return Promise.reject(new Error(`${method} aborted`));
    }
    if (!this.child || this.exited) {
      return Promise.reject(new Error(`${method} failed: runner is not running${this.exitError ? ` (${this.exitError.message})` : ""}`));
    }
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed) {
      return Promise.reject(new Error(`${method} failed: runner stdin is closed`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let onAbort: (() => void) | null = null;
      const cleanupAbort = () => {
        if (onAbort && options.signal) options.signal.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        cleanupAbort();
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
        if (options.killOnTimeout) {
          this.kill();
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: ((value: never) => { cleanupAbort(); resolve(value); }) as (value: never) => void,
        reject: (err: Error) => { cleanupAbort(); reject(err); },
        timer,
        method,
      });
      if (options.signal) {
        onAbort = () => {
          this.pending.delete(id);
          clearTimeout(timer);
          cleanupAbort();
          reject(new Error(`${method} aborted`));
          if (options.killOnTimeout) this.kill();
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      stdin.write(`${JSON.stringify({ id, method, params })}\n`, (error) => {
        if (error) {
          cleanupAbort();
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new Error(`${method} failed: ${error.message}`));
        }
      });
    });
  }

  /** Load the entry in the child. Kills the child when activation hangs. */
  async activate(entryAbs: string, timeoutMs = 5_000): Promise<RunnerActivation> {
    const bounded = Math.min(Math.max(timeoutMs, 1_000), 30_000);
    try {
      return await this.request<RunnerActivation>(
        "activate",
        { entry: entryAbs, timeoutMs: bounded },
        bounded + 2_000,
        { killOnTimeout: true },
      );
    } catch (error) {
      this.kill();
      throw error;
    }
  }

  callTool(tool: string, args: Record<string, unknown>, mode: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<unknown> {
    const bounded = Math.min(Math.max(timeoutMs, 1_000), 120_000);
    return this.request<{ output: unknown }>(
      "call-tool",
      { tool, args, mode, timeoutMs: bounded },
      bounded + 2_000,
      { killOnTimeout: true, signal },
    ).then((result) => result.output);
  }

  callEvent(event: string, payload: Record<string, unknown>, timeoutMs = 5_000): Promise<{ verdict: "allow" | "deny" | "abstain"; reason?: string }> {
    const bounded = Math.min(Math.max(timeoutMs, 500), 30_000);
    return this.request<{ verdict: "allow" | "deny" | "abstain"; reason?: string }>(
      "call-event",
      { event, payload, timeoutMs: bounded },
      bounded + 2_000,
      { killOnTimeout: true },
    );
  }

  callContextProvider(name: string, context: { mode: string; projectRoot?: string }, timeoutMs = 5_000): Promise<string> {
    const bounded = Math.min(Math.max(timeoutMs, 500), 30_000);
    return this.request<{ text: string }>(
      "call-context-provider",
      { name, ...context, timeoutMs: bounded },
      bounded + 2_000,
      { killOnTimeout: true },
    ).then((result) => result.text ?? "");
  }

  async shutdown(timeoutMs = 3_000): Promise<void> {
    if (!this.child || this.exited) return;
    try {
      await this.request("shutdown", {}, timeoutMs);
    } catch {
      // Best effort — kill below covers it.
    }
    this.kill();
  }

  kill(): void {
    const child = this.child;
    const pid = child?.pid;
    this.child = null;
    this.onExit(new Error("runner disposed"));
    if (!child) return;
    try {
      if (process.platform === "win32" && pid) {
        spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).unref();
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
}

const processes = new Map<string, PluginProcess>();

export function runnerScriptPath(): string {
  // dist-electron/plugin-runner.cjs in production; electron/ source in dev
  // when tests run before packaging. Prefer the compiled-side copy.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, "plugin-runner.cjs"), path.resolve("dist-electron/plugin-runner.cjs")];
  // The spawn call will surface ENOENT clearly if neither exists.
  return candidates[0] as string;
}

/** Resolve + containment-check the entry inside the plugin dir. */
export function resolvePluginEntry(pluginDir: string, entry: string): string {
  const root = path.resolve(pluginDir);
  const normalized = entry.replace(/\\/g, "/");
  const resolved = path.resolve(root, normalized);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error("entry escapes plugin directory");
  }
  return resolved;
}

/** Spawn + activate a plugin process. Caller owns disposal on failure. */
export async function startPluginProcess(
  pluginId: string,
  pluginDir: string,
  entry: string,
  options: { activationTimeoutMs?: number; hostBridge?: PluginHostBridge } = {},
): Promise<{ process: PluginProcess; activation: RunnerActivation }> {
  const id = pluginId.toLowerCase();
  if (processes.has(id)) throw new Error(`plugin "${pluginId}" already has a running process`);
  const entryAbs = resolvePluginEntry(pluginDir, entry);
  const proc = new PluginProcess(id, pluginDir, runnerScriptPath(), options.hostBridge, () => {
    if (processes.get(id) === proc) processes.delete(id);
  });
  processes.set(id, proc);
  try {
    proc.spawn();
    const activation = await proc.activate(entryAbs, options.activationTimeoutMs ?? 5_000);
    return { process: proc, activation };
  } catch (error) {
    if (processes.get(id) === proc) processes.delete(id);
    try {
      proc.kill();
    } catch {
      // Ignore.
    }
    throw error;
  }
}

export function getPluginProcess(pluginId: string): PluginProcess | undefined {
  return processes.get(pluginId.toLowerCase());
}

/** Terminate + forget a plugin process. Safe to call when absent. */
export async function stopPluginProcess(pluginId: string): Promise<boolean> {
  const id = pluginId.toLowerCase();
  const proc = processes.get(id);
  if (!proc) return false;
  processes.delete(id);
  try {
    await proc.shutdown();
  } catch {
    try {
      proc.kill();
    } catch {
      // Ignore.
    }
  }
  return true;
}

/** Test/maintenance helper: stop everything. */
export async function stopAllPluginProcesses(): Promise<void> {
  const ids = [...processes.keys()];
  for (const id of ids) {
    await stopPluginProcess(id).catch(() => undefined);
  }
}
