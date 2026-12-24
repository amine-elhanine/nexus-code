import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";

const {
  DEFAULT_DOCKER_IMAGE,
  buildDockerCreateArgs,
  buildDockerExecArgs,
  buildSshArgs,
  containerWorkspacePath,
  disposeExecutionRun,
  dockerContainerName,
  normalizeExecutionBackendConfig,
  runInExecutionBackend,
  toContainerCwd,
  validateExecutionBackendConfig,
} = await import("../dist-electron/execution-backends.js");

test("1. normalizeExecutionBackendConfig canonicalizes raw settings and rejects bad values", () => {
  assert.deepEqual(normalizeExecutionBackendConfig(undefined), { kind: "local" });
  assert.deepEqual(normalizeExecutionBackendConfig({ kind: "weird" }), { kind: "local" });
  assert.deepEqual(normalizeExecutionBackendConfig({ kind: "docker" }), { kind: "docker", dockerImage: DEFAULT_DOCKER_IMAGE });
  assert.deepEqual(
    normalizeExecutionBackendConfig({ kind: "docker", dockerImage: "  ubuntu:24.04  " }),
    { kind: "docker", dockerImage: "ubuntu:24.04" }
  );
  assert.deepEqual(
    normalizeExecutionBackendConfig({ kind: "ssh", sshTarget: " me@host ", sshPort: 2222, sshRoot: "/srv/app" }),
    { kind: "ssh", sshTarget: "me@host", sshPort: 2222, sshRoot: "/srv/app" }
  );
  // Out-of-range port is dropped; extra fields ignored
  const ssh = normalizeExecutionBackendConfig({ kind: "ssh", sshTarget: "host", sshPort: 99999, evil: true });
  assert.deepEqual(ssh, { kind: "ssh", sshTarget: "host" });
});

test("2. validateExecutionBackendConfig enforces safe docker images and SSH targets", () => {
  assert.equal(validateExecutionBackendConfig({ kind: "local" }).ok, true);
  assert.equal(validateExecutionBackendConfig({ kind: "docker", dockerImage: "node:22-bookworm" }).ok, true);
  assert.equal(validateExecutionBackendConfig({ kind: "docker", dockerImage: "bad; image" }).ok, false);
  assert.equal(validateExecutionBackendConfig({ kind: "ssh" }).ok, false);
  assert.equal(validateExecutionBackendConfig({ kind: "ssh", sshTarget: "user@host" }).ok, true);
  assert.equal(validateExecutionBackendConfig({ kind: "ssh", sshTarget: "user@host; rm -rf /" }).ok, false);
  assert.equal(validateExecutionBackendConfig({ kind: "ssh", sshTarget: "-oProxyCommand=x" }).ok, false);
  assert.equal(validateExecutionBackendConfig({ kind: "ssh", sshTarget: "user@host", sshRoot: "/srv\nx" }).ok, false);
});

test("3. docker/ssh argv builders produce the expected commands", async () => {
  const root = path.resolve("/tmp/nexus-demo");
  const createArgs = buildDockerCreateArgs({ name: "nexus-exec-abc", image: "node:22-bookworm", root });
  assert.equal(createArgs[0], "run");
  assert.ok(createArgs.includes("--name") && createArgs.includes("nexus-exec-abc"));
  assert.ok(createArgs.includes(`nexus.image=node:22-bookworm`));
  const mount = createArgs[createArgs.indexOf("-v") + 1];
  assert.ok(mount.endsWith(`:${containerWorkspacePath(root)}`));
  assert.equal(createArgs[createArgs.length - 1], "trap : TERM INT; sleep infinity & wait");

  const execArgs = buildDockerExecArgs({ name: "nexus-exec-abc", cwd: "/workspace", command: "npm test" });
  assert.deepEqual(execArgs, ["exec", "-i", "-w", "/workspace", "nexus-exec-abc", "sh", "-c", "npm test"]);

  const sshArgs = buildSshArgs({ target: "me@host", port: 2222, remoteRoot: "/srv/app's" });
  assert.ok(sshArgs.includes("BatchMode=yes"));
  assert.ok(sshArgs.includes("StrictHostKeyChecking=accept-new"));
  assert.equal(sshArgs[sshArgs.indexOf("-p") + 1], "2222");
  assert.equal(sshArgs[sshArgs.length - 2], "me@host");
  assert.equal(sshArgs[sshArgs.length - 1], `cd '/srv/app'\\''s' && sh -s`);

  // Container cwd mapping stays inside the workspace
  assert.equal(toContainerCwd(root, root), containerWorkspacePath(root));
  assert.equal(toContainerCwd(root, path.join(root, "src", "app")), `${containerWorkspacePath(root)}/src/app`);
  assert.equal(toContainerCwd(root, path.dirname(root)), containerWorkspacePath(root));
});

test("4. docker backend creates one container per run, reuses it, and removes it on dispose", async () => {
  const scratch = await mkdirScratch("nexus-exec-docker-");
  const calls = [];
  let inspectSucceeds = false;
  const spawnImpl = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (args[0] === "inspect") {
      return inspectSucceeds
        ? { stdout: `true|node:22-bookworm\n`, stderr: "", exitCode: 0 }
        : { stdout: "", stderr: "No such object", exitCode: 1 };
    }
    if (args[0] === "run") return { stdout: "container-id\n", stderr: "", exitCode: 0 };
    if (args[0] === "rm") return { stdout: "", stderr: "", exitCode: 0 };
    if (args[0] === "exec") return { stdout: "ok\n", stderr: "", exitCode: 0 };
    return { stdout: "", stderr: "", exitCode: 1 };
  };
  const config = { kind: "docker", dockerImage: "node:22-bookworm" };
  const runId = "run-docker-1";

  try {
    const first = await runInExecutionBackend("echo ok", {
      config,
      projectRoot: scratch,
      cwd: scratch,
      runId,
      timeoutMs: 5000,
      spawnImpl,
    });
    assert.deepEqual(first, { stdout: "ok\n", stderr: "", exitCode: 0 });
    // inspect (fail) → rm stale attempt → run → exec
    assert.deepEqual(calls.map((c) => c.args[0]), ["inspect", "rm", "run", "exec"]);

    // Second command in the same run: the container is cached as ready → exec only
    calls.length = 0;
    await runInExecutionBackend("echo ok", {
      config,
      projectRoot: scratch,
      cwd: scratch,
      runId,
      timeoutMs: 5000,
      spawnImpl,
    });
    assert.deepEqual(calls.map((c) => c.args[0]), ["exec"]);

    // Dispose removes the container and clears the readiness cache
    calls.length = 0;
    await disposeExecutionRun(runId, { spawnImpl });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args.slice(0, 2), ["rm", "-f"]);

    // With inspect reporting a running container built from the same image,
    // the next run reuses it without re-creating
    inspectSucceeds = true;
    calls.length = 0;
    await runInExecutionBackend("echo ok", {
      config,
      projectRoot: scratch,
      cwd: scratch,
      runId,
      timeoutMs: 5000,
      spawnImpl,
    });
    assert.deepEqual(calls.map((c) => c.args[0]), ["inspect", "exec"]);
  } finally {
    await disposeExecutionRun(runId, { spawnImpl });
  }
});

test("5. docker backend surfaces container startup failures instead of falling back locally", async () => {
  const scratch = await mkdirScratch("nexus-exec-docker-fail-");
  const calls = [];
  const spawnImpl = async (cmd, args) => {
    calls.push(args[0]);
    if (args[0] === "inspect") return { stdout: "", stderr: "No such object", exitCode: 1 };
    if (args[0] === "rm") return { stdout: "", stderr: "", exitCode: 0 };
    if (args[0] === "run") return { stdout: "", stderr: "Cannot connect to the Docker daemon", exitCode: 1 };
    return { stdout: "", stderr: "", exitCode: 0 };
  };
  const res = await runInExecutionBackend("echo hi", {
    config: { kind: "docker", dockerImage: "node:22-bookworm" },
    projectRoot: scratch,
    cwd: scratch,
    runId: "run-docker-fail",
    timeoutMs: 5000,
    spawnImpl,
  });
  assert.equal(res.exitCode, 1);
  assert.match(res.stderr, /Docker backend could not start container/);
  assert.match(res.stderr, /Cannot connect to the Docker daemon/);
  assert.ok(!calls.includes("exec"), "never silently executes locally after docker failure");
});

test("6. ssh backend streams the wrapped command over stdin to the remote sh", async () => {
  const scratch = await mkdirScratch("nexus-exec-ssh-");
  const calls = [];
  const spawnImpl = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { stdout: "hello\n", stderr: "", exitCode: 0 };
  };
  const res = await runInExecutionBackend("{ echo hi; }; __ex=$?; echo SENTINEL; pwd; exit $__ex", {
    config: { kind: "ssh", sshTarget: "dev@server", sshPort: 2200, sshRoot: "/srv/work" },
    projectRoot: scratch,
    cwd: scratch,
    runId: "run-ssh-1",
    timeoutMs: 8000,
    spawnImpl,
  });
  assert.deepEqual(res, { stdout: "hello\n", stderr: "", exitCode: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "ssh");
  assert.equal(calls[0].args[0], "-o");
  assert.equal(calls[0].args[calls[0].args.indexOf("-p") + 1], "2200");
  assert.equal(calls[0].args[calls[0].args.length - 2], "dev@server");
  assert.match(calls[0].args[calls[0].args.length - 1], /cd '\/srv\/work' && sh -s/);
  assert.match(calls[0].opts.stdin, /echo hi/);

  // Missing target fails fast with a clear error
  const bad = await runInExecutionBackend("echo hi", {
    config: { kind: "ssh" },
    projectRoot: scratch,
    cwd: scratch,
    timeoutMs: 2000,
    spawnImpl,
  });
  assert.equal(bad.exitCode, 1);
  assert.match(bad.stderr, /SSH target is required/);
});

test("7. container names are stable per workspace + run and differ across runs", () => {
  const a = dockerContainerName("/repo/a", "run-1");
  const b = dockerContainerName("/repo/a", "run-1");
  const c = dockerContainerName("/repo/a", "run-2");
  const d = dockerContainerName("/repo/b", "run-1");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.match(a, /^nexus-exec-[a-f0-9]{12}$/);
});
