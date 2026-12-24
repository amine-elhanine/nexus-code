// Execution backends for agent shell commands (Phase 3 — Hermes parity):
// where the shell actually runs.
//
//   local  (default): on this machine, exactly as before (command-service).
//   docker          : inside a per-run container with the workspace bind-mounted
//                     and the container's cwd mapped to the workspace. Stateful
//                     across a run (installed packages survive between calls);
//                     the container is removed when the run ends.
//   ssh             : on a remote host (`ssh <target>`) where the workspace is
//                     assumed to exist at `sshRoot` (defaults to the local
//                     project root path). Commands are streamed over stdin to
//                     `sh -s` so arbitrary shell text needs no remote quoting.
//
// Permission classification, approval prompts, and path guards run in
// command-service BEFORE dispatch here — remote backends never bypass them.
// Host environment variables are NOT forwarded to docker/ssh (secrets stay on
// the host); container runs get the minimal non-interactive env flags instead.
//
// Every process spawn goes through an injectable `SpawnImpl` so unit tests can
// assert exact docker/ssh argv and lifecycle without needing the binaries.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";

export type ExecutionBackendKind = "local" | "docker" | "ssh";

export type ExecutionBackendConfig = {
  kind: ExecutionBackendKind;
  /** Docker image for kind === "docker" (default DEFAULT_DOCKER_IMAGE). */
  dockerImage?: string;
  /** SSH destination ("user@host") for kind === "ssh". */
  sshTarget?: string;
  /** SSH port (default 22). */
  sshPort?: number;
  /** Remote workspace directory for kind === "ssh" (defaults to the local project root). */
  sshRoot?: string;
};

export const DEFAULT_DOCKER_IMAGE = "node:22-bookworm";
export const DOCKER_WORKSPACE_PATH = "/workspace";

export type SpawnRunOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBuffer?: number;
  onOutput?: (chunk: string) => void;
  stdin?: string;
  signal?: AbortSignal;
  /** Run through the platform shell (needed for .cmd/.bat on Windows). */
  shell?: boolean;
};

export type SpawnResult = { stdout: string; stderr: string; exitCode: number };
export type SpawnImpl = (command: string, args: string[], options: SpawnRunOptions) => Promise<SpawnResult>;

export type ExecutionResult = SpawnResult;

/**
 * Normalizes untrusted settings into a safe, canonical backend config.
 * Unknown kinds fall back to local; invalid SSH ports are dropped.
 */
export function normalizeExecutionBackendConfig(raw: unknown): ExecutionBackendConfig {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const kind: ExecutionBackendKind = obj.kind === "docker" || obj.kind === "ssh" ? obj.kind : "local";
  if (kind === "local") return { kind };
  if (kind === "docker") {
    const image = String(obj.dockerImage || "").trim().slice(0, 200) || DEFAULT_DOCKER_IMAGE;
    return { kind, dockerImage: image };
  }
  const config: ExecutionBackendConfig = { kind };
  const target = String(obj.sshTarget || "").trim().slice(0, 200);
  if (target) config.sshTarget = target;
  const port = Number(obj.sshPort);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) config.sshPort = port;
  const sshRoot = String(obj.sshRoot || "").trim().slice(0, 500);
  if (sshRoot) config.sshRoot = sshRoot;
  return config;
}

/** Validates a normalized config before saving or dispatching. */
export function validateExecutionBackendConfig(config: ExecutionBackendConfig): { ok: boolean; error?: string } {
  if (config.kind === "docker") {
    if (!config.dockerImage || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(config.dockerImage)) {
      return { ok: false, error: "Docker image name contains invalid characters." };
    }
    return { ok: true };
  }
  if (config.kind === "ssh") {
    const target = config.sshTarget || "";
    if (!target) return { ok: false, error: "SSH target is required (for example user@host)." };
    // Reject shell metacharacters / whitespace: the target is passed as an
    // exec argv, never through a shell, but keep the surface strict anyway.
    if (!/^[A-Za-z0-9._@:-]+$/.test(target)) {
      return { ok: false, error: "SSH target may only contain letters, digits, '.', '_', '@', ':' and '-'." };
    }
    if (target.startsWith("-") || target.includes("..")) {
      return { ok: false, error: "SSH target is not a valid destination." };
    }
    if (config.sshRoot && /\0|\r|\n/.test(config.sshRoot)) {
      return { ok: false, error: "Remote workspace path contains invalid characters." };
    }
    return { ok: true };
  }
  return { ok: true };
}

function shellSingleQuote(value: string): string {
  return `'${String(value || "").replace(/'/g, `'\\''`)}'`;
}

export function dockerContainerName(projectRoot: string, runId: string = "default"): string {
  const digest = crypto
    .createHash("sha1")
    .update(`${path.resolve(projectRoot)}\u0000${String(runId || "default")}`)
    .digest("hex")
    .slice(0, 12);
  return `nexus-exec-${digest}`;
}

/** POSIX path inside the container where the workspace is mounted. */
export function containerWorkspacePath(projectRoot: string): string {
  if (process.platform === "win32") return DOCKER_WORKSPACE_PATH;
  return path.resolve(projectRoot).replace(/\\/g, "/");
}

/** Maps a local cwd (inside the workspace) to its container path. */
export function toContainerCwd(projectRoot: string, localCwd: string): string {
  const containerRoot = containerWorkspacePath(projectRoot);
  const root = path.resolve(projectRoot);
  const rel = path.relative(root, path.resolve(localCwd || root));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return containerRoot;
  return `${containerRoot}/${rel.split(path.sep).filter(Boolean).join("/")}`;
}

export function buildDockerCreateArgs(options: { name: string; image: string; root: string }): string[] {
  const hostRoot = path.resolve(options.root).replace(/\\/g, "/");
  const containerRoot = containerWorkspacePath(options.root);
  return [
    "run",
    "-d",
    "--name",
    options.name,
    "--label",
    "nexus.execution=1",
    "--label",
    `nexus.image=${options.image}`,
    "-v",
    `${hostRoot}:${containerRoot}`,
    "-w",
    containerRoot,
    "-e",
    "CI=true",
    "-e",
    "DEBIAN_FRONTEND=noninteractive",
    "-e",
    "NONINTERACTIVE=1",
    options.image,
    "sh",
    "-c",
    "trap : TERM INT; sleep infinity & wait",
  ];
}

export function buildDockerExecArgs(options: { name: string; cwd: string; command: string }): string[] {
  return ["exec", "-i", "-w", options.cwd, options.name, "sh", "-c", options.command];
}

export function buildSshArgs(options: { target: string; port?: number; remoteRoot: string }): string[] {
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "StrictHostKeyChecking=accept-new",
    ...(options.port ? ["-p", String(options.port)] : []),
    options.target,
    `cd ${shellSingleQuote(options.remoteRoot)} && sh -s`,
  ];
}

/** Default spawn: collects stdout/stderr with timeout, abort, and output streaming. */
export const spawnCollect: SpawnImpl = (command, args, options = {}) =>
  new Promise<SpawnResult>((resolve) => {
    if (options.signal?.aborted) {
      resolve({ stdout: "", stderr: "Command cancelled.", exitCode: 130 });
      return;
    }
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        ...(options.shell ? { shell: true } : {}),
      });
    } catch (error: any) {
      resolve({ stdout: "", stderr: `${command} failed to start: ${error?.message || error}`, exitCode: 127 });
      return;
    }
    const maxBuffer = options.maxBuffer ?? 8_000_000;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGKILL");
            } catch { /* ignore */ }
          }, options.timeoutMs)
        : null;
    const onAbort = () => {
      try {
        child.kill("SIGKILL");
      } catch { /* ignore */ }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const push = (chunk: Buffer | string) => {
      const text = chunk.toString();
      try {
        options.onOutput?.(text);
      } catch { /* output observers must not break the command */ }
      return text;
    };
    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = push(chunk);
      if (stdout.length < maxBuffer) stdout += text;
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = push(chunk);
      if (stderr.length < maxBuffer) stderr += text;
    });
    const finish = (exitCode: number, extraErr?: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout,
        stderr: [stderr, extraErr].filter(Boolean).join("\n"),
        exitCode,
      });
    };
    child.on("error", (error: any) => {
      finish(error?.code === "ENOENT" ? 127 : 1, `${command} failed: ${error?.message || error}`);
    });
    child.on("close", (code) => {
      if (timedOut) finish(124, `Command timed out after ${Math.round((options.timeoutMs || 0) / 1000)}s.`);
      else if (options.signal?.aborted) finish(130, "Command cancelled.");
      else finish(typeof code === "number" ? code : 1);
    });
    if (options.stdin !== undefined) {
      try {
        child.stdin?.write(options.stdin);
        child.stdin?.end();
      } catch { /* ignore */ }
    }
  });

// Per-run docker lifecycle state: runId → container name; and readiness cache
// keyed by container name → image it was created from.
const activeContainers = new Map<string, string>();
const readyContainers = new Map<string, string>();
const inflightEnsure = new Map<string, Promise<{ ok: boolean; error?: string }>>();

async function ensureDockerContainer(options: {
  name: string;
  image: string;
  root: string;
  spawnImpl: SpawnImpl;
  runKey: string;
}): Promise<{ ok: boolean; error?: string }> {
  const { name, image, root, spawnImpl, runKey } = options;
  const inspect = await spawnImpl(
    "docker",
    ["inspect", "-f", '{{.State.Running}}|{{index .Config.Labels "nexus.image"}}', name],
    { timeoutMs: 15_000 }
  );
  if (inspect.exitCode === 0) {
    const [running, existingImage] = inspect.stdout.trim().split("|");
    if (running === "true" && existingImage === image) {
      readyContainers.set(name, image);
      activeContainers.set(runKey, name);
      return { ok: true };
    }
  }
  // Stale/stopped/wrong-image container with the same run key: replace it.
  await spawnImpl("docker", ["rm", "-f", name], { timeoutMs: 20_000 }).catch(() => undefined);
  const created = await spawnImpl(
    "docker",
    buildDockerCreateArgs({ name, image, root }),
    { timeoutMs: 180_000 }
  );
  if (created.exitCode !== 0) {
    const detail = `${created.stderr || ""}\n${created.stdout || ""}`.trim().slice(0, 400);
    return {
      ok: false,
      error: `Docker backend could not start container from image "${image}". ${detail || "docker run failed"} (is Docker running and the image pullable?)`,
    };
  }
  readyContainers.set(name, image);
  activeContainers.set(runKey, name);
  return { ok: true };
}

async function execDocker(options: {
  config: ExecutionBackendConfig;
  projectRoot: string;
  cwd: string;
  runId?: string;
  shellCommand: string;
  timeoutMs: number;
  maxBuffer?: number;
  onOutput?: (chunk: string) => void;
  signal?: AbortSignal;
  spawnImpl: SpawnImpl;
}): Promise<ExecutionResult> {
  const image = options.config.dockerImage || DEFAULT_DOCKER_IMAGE;
  const runKey = options.runId || "default";
  const name = dockerContainerName(options.projectRoot, runKey);
  if (readyContainers.get(name) !== image) {
    let pending = inflightEnsure.get(name);
    if (!pending) {
      pending = ensureDockerContainer({ name, image, root: options.projectRoot, spawnImpl: options.spawnImpl, runKey });
      inflightEnsure.set(name, pending);
      pending.finally(() => {
        if (inflightEnsure.get(name) === pending) inflightEnsure.delete(name);
      });
    }
    const ensured = await pending;
    if (!ensured.ok) {
      return { stdout: "", stderr: ensured.error || "Docker backend unavailable.", exitCode: 1 };
    }
  }
  const containerCwd = toContainerCwd(options.projectRoot, options.cwd);
  return options.spawnImpl(
    "docker",
    buildDockerExecArgs({ name, cwd: containerCwd, command: options.shellCommand }),
    {
      timeoutMs: options.timeoutMs,
      maxBuffer: options.maxBuffer,
      onOutput: options.onOutput,
      signal: options.signal,
    }
  );
}

/**
 * Dispatches a wrapped POSIX shell command to the configured non-local
 * backend. Never rejects: spawn/connection failures come back as a non-zero
 * exitCode with an explanatory stderr.
 */
export async function runInExecutionBackend(
  shellCommand: string,
  options: {
    config: ExecutionBackendConfig;
    projectRoot: string;
    cwd: string;
    runId?: string;
    timeoutMs: number;
    maxBuffer?: number;
    onOutput?: (chunk: string) => void;
    signal?: AbortSignal;
    spawnImpl?: SpawnImpl;
  }
): Promise<ExecutionResult> {
  const config = normalizeExecutionBackendConfig(options.config);
  const spawnImpl = options.spawnImpl ?? spawnCollect;
  if (config.kind === "docker") {
    return execDocker({
      config,
      projectRoot: options.projectRoot,
      cwd: options.cwd,
      runId: options.runId,
      shellCommand,
      timeoutMs: options.timeoutMs,
      maxBuffer: options.maxBuffer,
      onOutput: options.onOutput,
      signal: options.signal ?? undefined,
      spawnImpl,
    });
  }
  if (config.kind === "ssh") {
    const validation = validateExecutionBackendConfig(config);
    if (!validation.ok) return { stdout: "", stderr: validation.error || "Invalid SSH backend configuration.", exitCode: 1 };
    const remoteRoot = config.sshRoot
      ? config.sshRoot.replace(/\\/g, "/")
      : path.resolve(options.projectRoot).replace(/\\/g, "/");
    const args = buildSshArgs({ target: config.sshTarget!, port: config.sshPort, remoteRoot });
    return spawnImpl("ssh", args, {
      timeoutMs: options.timeoutMs,
      maxBuffer: options.maxBuffer,
      onOutput: options.onOutput,
      stdin: `${shellCommand}\n`,
      signal: options.signal,
    });
  }
  return { stdout: "", stderr: "Local execution must use the local shell path.", exitCode: 1 };
}

/**
 * Removes the docker container owned by a finished run (best-effort). Called
 * from command-service.endCommandRun so containers never leak after a run.
 */
export async function disposeExecutionRun(
  runId: string = "default",
  options: { spawnImpl?: SpawnImpl } = {}
): Promise<void> {
  const key = runId || "default";
  const names = new Set<string>();
  for (const [runKey, name] of [...activeContainers.entries()]) {
    if (runKey !== key) continue;
    names.add(name);
    activeContainers.delete(runKey);
    readyContainers.delete(name);
  }
  for (const name of names) {
    await (options.spawnImpl ?? spawnCollect)("docker", ["rm", "-f", name], { timeoutMs: 20_000 }).catch(() => undefined);
  }
}
