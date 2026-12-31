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

export type ExecutionBackendKind = "local" | "docker" | "ssh" | "singularity" | "modal" | "daytona";

export type ExecutionBackendConfig = {
  kind: ExecutionBackendKind;
  /** Docker image for kind === "docker" (default DEFAULT_DOCKER_IMAGE). */
  dockerImage?: string;
  /** Apply container hardening flags (--cap-drop=ALL, no-new-privileges, limits). Default true. */
  dockerHardened?: boolean;
  dockerMemory?: string;
  dockerCpus?: string;
  dockerPidsLimit?: number;
  dockerNetwork?: "bridge" | "none";
  dockerReadOnlyRoot?: boolean;
  /** SSH destination ("user@host") for kind === "ssh". */
  sshTarget?: string;
  /** SSH port (default 22). */
  sshPort?: number;
  /** Remote workspace directory for kind === "ssh" (defaults to the local project root). */
  sshRoot?: string;
  /** Route file read/write/edit/grep/glob over SSH too. */
  sshRemoteFiles?: boolean;
  /** Singularity/Apptainer image path or docker:// URI. */
  singularityImage?: string;
  /** Modal app/sandbox name. */
  modalApp?: string;
  /** Daytona workspace identifier. */
  daytonaWorkspace?: string;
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
  const validKinds = new Set(["local", "docker", "ssh", "singularity", "modal", "daytona"]);
  const kind = (validKinds.has(String(obj.kind)) ? String(obj.kind) : "local") as ExecutionBackendKind;
  if (kind === "local") return { kind };
  if (kind === "docker") {
    const image = String(obj.dockerImage || "").trim().slice(0, 200) || DEFAULT_DOCKER_IMAGE;
    const out: ExecutionBackendConfig = { kind, dockerImage: image };
    if (typeof obj.dockerHardened === "boolean") out.dockerHardened = obj.dockerHardened;
    const mem = String(obj.dockerMemory || "").trim().slice(0, 40);
    if (mem) out.dockerMemory = mem;
    const cpus = String(obj.dockerCpus || "").trim().slice(0, 20);
    if (cpus) out.dockerCpus = cpus;
    const pids = Number(obj.dockerPidsLimit);
    if (Number.isInteger(pids) && pids >= 16 && pids <= 65536) out.dockerPidsLimit = pids;
    if (obj.dockerNetwork === "bridge" || obj.dockerNetwork === "none") out.dockerNetwork = obj.dockerNetwork;
    if (typeof obj.dockerReadOnlyRoot === "boolean") out.dockerReadOnlyRoot = obj.dockerReadOnlyRoot;
    return out;
  }
  if (kind === "singularity") {
    const out: ExecutionBackendConfig = { kind };
    const img = String(obj.singularityImage || "").trim().slice(0, 300);
    if (img) out.singularityImage = img;
    return out;
  }
  if (kind === "modal") {
    const out: ExecutionBackendConfig = { kind };
    const app = String(obj.modalApp || "").trim().slice(0, 200);
    if (app) out.modalApp = app;
    return out;
  }
  if (kind === "daytona") {
    const out: ExecutionBackendConfig = { kind };
    const ws = String(obj.daytonaWorkspace || "").trim().slice(0, 200);
    if (ws) out.daytonaWorkspace = ws;
    return out;
  }
  const config: ExecutionBackendConfig = { kind };
  const target = String(obj.sshTarget || "").trim().slice(0, 200);
  if (target) config.sshTarget = target;
  const port = Number(obj.sshPort);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) config.sshPort = port;
  const sshRoot = String(obj.sshRoot || "").trim().slice(0, 500);
  if (sshRoot) config.sshRoot = sshRoot;
  if (typeof obj.sshRemoteFiles === "boolean") config.sshRemoteFiles = obj.sshRemoteFiles;
  return config;
}

/** Validates a normalized config before saving or dispatching. */
export function validateExecutionBackendConfig(config: ExecutionBackendConfig): { ok: boolean; error?: string } {
  if (config.kind === "docker") {
    if (!config.dockerImage || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(config.dockerImage)) {
      return { ok: false, error: "Docker image name contains invalid characters." };
    }
    if (config.dockerMemory && !/^\d+[bkmgBKMG]?$/.test(config.dockerMemory)) {
      return { ok: false, error: "Docker memory limit must look like '2g' or '512m'." };
    }
    if (config.dockerCpus && !/^\d+(?:\.\d+)?$/.test(config.dockerCpus)) {
      return { ok: false, error: "Docker CPU limit must be a positive number (e.g. '2' or '1.5')." };
    }
    return { ok: true };
  }
  if (config.kind === "singularity") {
    if (!config.singularityImage || /[\0\r\n;&|`$]/.test(config.singularityImage)) {
      return { ok: false, error: "Singularity image path or URI is required and must not contain shell metacharacters." };
    }
    return { ok: true };
  }
  if (config.kind === "modal") {
    if (config.modalApp && !/^[A-Za-z0-9._-]+$/.test(config.modalApp)) {
      return { ok: false, error: "Modal app name contains invalid characters." };
    }
    return { ok: true };
  }
  if (config.kind === "daytona") {
    if (!config.daytonaWorkspace || !/^[A-Za-z0-9._-]+$/.test(config.daytonaWorkspace)) {
      return { ok: false, error: "Daytona workspace name is required and may only contain letters, digits, '.', '_', '-'." };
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

export function buildDockerCreateArgs(options: {
  name: string;
  image: string;
  root: string;
  hardened?: boolean;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  network?: "bridge" | "none";
  readOnlyRoot?: boolean;
}): string[] {
  const hostRoot = path.resolve(options.root).replace(/\\/g, "/");
  const containerRoot = containerWorkspacePath(options.root);
  const hardeningFlags = options.hardened === false
    ? []
    : [
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit", String(options.pidsLimit ?? 256),
        "--memory", options.memory || "2g",
        "--cpus", options.cpus || "2",
        ...(options.network === "none" ? ["--network=none"] : []),
        ...(options.readOnlyRoot ? ["--read-only", "--tmpfs", "/tmp:rw,size=512m"] : []),
      ];
  return [
    "run",
    "-d",
    "--name",
    options.name,
    ...hardeningFlags,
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

export function buildSingularityExecArgs(options: { image: string; root: string; cwd: string; command: string }): string[] {
  const hostRoot = path.resolve(options.root).replace(/\\/g, "/");
  const cwd = path.resolve(options.cwd).replace(/\\/g, "/");
  return ["exec", "--containall", "--bind", `${hostRoot}:${hostRoot}`, "--pwd", cwd, options.image, "sh", "-c", options.command];
}

export function buildModalExecArgs(options: { app?: string; command: string }): string[] {
  return ["shell", ...(options.app ? ["--app", options.app] : []), "-c", options.command];
}

export function buildDaytonaExecArgs(options: { workspace: string; command: string }): string[] {
  return ["exec", options.workspace, "--", "sh", "-c", options.command];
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
    const killTree = () => {
      try {
        if (process.platform === "win32" && child.pid) {
          const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          killer.on?.("error", () => {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
          });
          killer.unref?.();
        } else {
          child.kill("SIGKILL");
        }
      } catch { /* ignore */ }
    };
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree();
          }, options.timeoutMs)
        : null;
    const onAbort = () => {
      killTree();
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

// Per-run docker lifecycle state: runId → set of container names; and readiness cache
// keyed by container name → image it was created from.
const activeContainers = new Map<string, Set<string>>();
const readyContainers = new Map<string, string>();
const inflightEnsure = new Map<string, Promise<{ ok: boolean; error?: string }>>();

function trackActiveContainer(runKey: string, name: string): void {
  let set = activeContainers.get(runKey);
  if (!set) {
    set = new Set<string>();
    activeContainers.set(runKey, set);
  }
  set.add(name);
}

async function ensureDockerContainer(options: {
  name: string;
  image: string;
  root: string;
  spawnImpl: SpawnImpl;
  runKey: string;
  config?: ExecutionBackendConfig;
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
      trackActiveContainer(runKey, name);
      return { ok: true };
    }
  }
  // Stale/stopped/wrong-image container with the same run key: replace it.
  await spawnImpl("docker", ["rm", "-f", name], { timeoutMs: 20_000 }).catch(() => undefined);
  const created = await spawnImpl(
    "docker",
    buildDockerCreateArgs({
      name,
      image,
      root,
      hardened: options.config?.dockerHardened,
      memory: options.config?.dockerMemory,
      cpus: options.config?.dockerCpus,
      pidsLimit: options.config?.dockerPidsLimit,
      network: options.config?.dockerNetwork,
      readOnlyRoot: options.config?.dockerReadOnlyRoot,
    }),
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
  trackActiveContainer(runKey, name);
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
      pending = ensureDockerContainer({ name, image, root: options.projectRoot, spawnImpl: options.spawnImpl, runKey, config: options.config });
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
  if (config.kind === "singularity") {
    const validation = validateExecutionBackendConfig(config);
    if (!validation.ok) return { stdout: "", stderr: validation.error || "Invalid Singularity config.", exitCode: 1 };
    const args = buildSingularityExecArgs({ image: config.singularityImage!, root: options.projectRoot, cwd: options.cwd, command: shellCommand });
    return spawnImpl("singularity", args, { timeoutMs: options.timeoutMs, maxBuffer: options.maxBuffer, onOutput: options.onOutput, signal: options.signal });
  }
  if (config.kind === "modal") {
    const validation = validateExecutionBackendConfig(config);
    if (!validation.ok) return { stdout: "", stderr: validation.error || "Invalid Modal config.", exitCode: 1 };
    const args = buildModalExecArgs({ app: config.modalApp, command: shellCommand });
    return spawnImpl("modal", args, { timeoutMs: options.timeoutMs, maxBuffer: options.maxBuffer, onOutput: options.onOutput, signal: options.signal });
  }
  if (config.kind === "daytona") {
    const validation = validateExecutionBackendConfig(config);
    if (!validation.ok) return { stdout: "", stderr: validation.error || "Invalid Daytona config.", exitCode: 1 };
    const args = buildDaytonaExecArgs({ workspace: config.daytonaWorkspace!, command: shellCommand });
    return spawnImpl("daytona", args, { timeoutMs: options.timeoutMs, maxBuffer: options.maxBuffer, onOutput: options.onOutput, signal: options.signal });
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
  const tracked = activeContainers.get(key);
  if (tracked) {
    for (const name of tracked) {
      names.add(name);
      readyContainers.delete(name);
    }
    activeContainers.delete(key);
  }
  for (const name of names) {
    await (options.spawnImpl ?? spawnCollect)("docker", ["rm", "-f", name], { timeoutMs: 20_000 }).catch(() => undefined);
  }
}
