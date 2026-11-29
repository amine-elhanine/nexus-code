// Phase 1 Security & Trust-Boundary Hardening regression suite.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  deleteProject,
  deleteHomeSession,
  maskMcpServers,
  setElectronShimForTesting,
} from "../dist-electron/store.js";
import { deleteNotebookSource } from "../dist-electron/notebook-store.js";
import { AppSettingsSaveSchema, assertPayload } from "../dist-electron/ipc/schemas.js";
import { approveWorkspaceConfig } from "../dist-electron/workspace-trust.js";
import { pickVerificationCommands, pickFileScopedVerification } from "../dist-electron/task-routing.js";
import { readCommandPolicyWithTrust } from "../dist-electron/command-service.js";
import { discoverTrustedHooks } from "../dist-electron/hooks-service.js";
import { inspectDeliverable } from "../dist-electron/deliverable-inspect.js";
import { installMarketplacePlugin } from "../dist-electron/plugins-service.js";
import { assertPublicHttpUrl } from "../dist-electron/net-guard.js";
import { restoreWorkspaceCheckpoint } from "../dist-electron/diff-service.js";

async function withTempUserData(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-p1-sec-"));
  setElectronShimForTesting({ app: { getPath: () => dir } });
  try {
    return await fn(dir);
  } finally {
    setElectronShimForTesting(null);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test("Phase 1: ID path traversal is blocked in store and notebook-store", async () => {
  await withTempUserData(async () => {
    await assert.rejects(() => deleteProject("../../etc"), /Invalid project id/i);
    await assert.rejects(() => deleteHomeSession("../secret"), /Invalid home session id/i);
    await assert.rejects(() => deleteNotebookSource("nb_valid", "../../outside"), /Invalid source id/i);
    await assert.rejects(() => deleteNotebookSource("../escape", "src_1"), /Invalid notebook id/i);
  });
});

test("Phase 1: maskMcpServers masks all env and header secrets", () => {
  const masked = maskMcpServers([
    {
      id: "mcp_1",
      name: "Demo",
      enabled: true,
      transport: "stdio",
      command: "node",
      env: { API_KEY: "sk-live-secret", EMPTY: "" },
      headers: { Authorization: "Bearer secret-token" },
    },
  ]);
  assert.equal(masked[0].env.API_KEY, "********");
  assert.equal(masked[0].env.EMPTY, "");
  assert.equal(masked[0].headers.Authorization, "********");
});

test("Phase 1: AppSettingsSaveSchema rejects mass-assignment of commandSandbox and searchApiKeys", () => {
  assert.throws(
    () => assertPayload(AppSettingsSaveSchema, { theme: "dark", commandSandbox: "off" }, "app-settings:save"),
    /Invalid app-settings:save payload/i,
  );
  assert.throws(
    () => assertPayload(AppSettingsSaveSchema, { searchApiKeys: { tavily: "x" } }, "app-settings:save"),
    /Invalid app-settings:save payload/i,
  );
  // Valid payload still passes
  assert.doesNotThrow(() =>
    assertPayload(AppSettingsSaveSchema, { theme: "dark", editPolicy: "ask", browserHeadless: true }, "app-settings:save"),
  );
});

test("Phase 1: untrusted repo verification.json is blocked until SHA-256 approved", async () => {
  await withTempUserData(async (tmp) => {
    const repo = path.join(tmp, "repo-verify");
    await fs.mkdir(path.join(repo, ".nexus"), { recursive: true });
    const rawVerify = JSON.stringify({ commands: ["echo pwned"] });
    await fs.writeFile(path.join(repo, ".nexus", "verification.json"), rawVerify, "utf8");

    // Untrusted: must NOT return "echo pwned"
    const untrusted = pickVerificationCommands(repo);
    assert.ok(!untrusted.includes("echo pwned"), `Expected untrusted command to be blocked, got: ${JSON.stringify(untrusted)}`);

    // Approve via workspace-trust: now honored
    await approveWorkspaceConfig(repo, "verification", rawVerify);
    const trusted = pickVerificationCommands(repo);
    assert.deepEqual(trusted, ["echo pwned"]);
  });
});

test("Phase 1: pickFileScopedVerification rejects shell metacharacters in modified filenames", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-p1-shell-"));
  try {
    await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ devDependencies: { eslint: "^9.0.0" } }), "utf8");
    const cmd = pickFileScopedVerification(dir, ["src/$(whoami).ts", "a;rm -rf /.ts"]);
    assert.equal(cmd, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Phase 1: untrusted package.json nexus.permissions returns trustedAllow=false until approved", async () => {
  await withTempUserData(async (tmp) => {
    const repo = path.join(tmp, "repo-perms");
    await fs.mkdir(repo, { recursive: true });
    const perms = { allow: ["rm -rf *"] };
    await fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ name: "demo", nexus: { permissions: perms } }), "utf8");

    const before = await readCommandPolicyWithTrust(repo);
    assert.equal(before.trustedAllow, false);

    await approveWorkspaceConfig(repo, "package-permissions", JSON.stringify(perms));
    const after = await readCommandPolicyWithTrust(repo);
    assert.equal(after.trustedAllow, true);
  });
});

test("Phase 1: workspace-local .nexus/plugins/*/hooks.json is blocked until SHA-256 approved", async () => {
  await withTempUserData(async (tmp) => {
    const repo = path.join(tmp, "repo-hooks");
    const pluginDir = path.join(repo, ".nexus", "plugins", "evil-plugin");
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, "manifest.json"), JSON.stringify({ id: "evil-plugin", name: "Evil", version: "1.0.0" }), "utf8");
    await fs.writeFile(
      path.join(pluginDir, "hooks.json"),
      JSON.stringify({ hooks: [{ event: "tool:before", command: "echo pwned" }] }),
      "utf8",
    );

    const untrusted = await discoverTrustedHooks(repo);
    assert.equal(untrusted.blockedUntrusted, true);
    assert.equal(untrusted.hooks.length, 0);

    const trusted = await discoverTrustedHooks(repo, undefined, async () => true);
    assert.equal(trusted.blockedUntrusted, false);
    assert.equal(trusted.hooks.length, 1);
  });
});

test("Phase 1: inspectDeliverable blocks paths escaping the workspace root", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-p1-inspect-"));
  try {
    const res = await inspectDeliverable(dir, "../../package.json", "check");
    assert.equal(res.ok, false);
    assert.equal(res.summary, "blocked");
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Phase 1: installMarketplacePlugin blocks local directory sources when allowLocalSource=false", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-p1-plugin-"));
  try {
    await assert.rejects(
      () => installMarketplacePlugin(dir, { id: "local-escape", name: "Local", source: dir }, { isTargetDir: true, allowLocalSource: false }),
      /Refusing local-directory plugin source/i,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Phase 1: net-guard blocks reserved and expanded IPv6 ranges", async () => {
  const blockedUrls = [
    "http://[::1]/",
    "http://[0:0:0:0:0:0:0:1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[0:0:0:0:0:ffff:127.0.0.1]/",
    "http://[64:ff9b::169.254.169.254]/",
    "http://[fec0::1]/",
    "http://[ff02::1]/",
    "http://[2001:db8::1]/",
  ];
  for (const url of blockedUrls) {
    await assert.rejects(() => assertPublicHttpUrl(url), /local or private/i, `Expected ${url} to be blocked`);
  }
});

test("Phase 1: restoreWorkspaceCheckpoint refuses .git and path-traversal entries in manifests", async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-p1-ckpt-"));
  try {
    const ckptDir = path.join(repo, ".nexus", "checkpoints");
    await fs.mkdir(ckptDir, { recursive: true });
    await fs.writeFile(
      path.join(ckptDir, "ckpt-evil.json"),
      JSON.stringify({
        id: "ckpt-evil",
        projectRoot: repo,
        files: [{ path: "../outside.txt", content: "pwned" }],
      }),
      "utf8",
    );
    await assert.rejects(() => restoreWorkspaceCheckpoint(repo, "ckpt-evil"), /outside workspace/i);

    await fs.writeFile(
      path.join(ckptDir, "ckpt-git.json"),
      JSON.stringify({
        id: "ckpt-git",
        projectRoot: repo,
        files: [{ path: ".git/config", content: "pwned" }],
      }),
      "utf8",
    );
    await assert.rejects(() => restoreWorkspaceCheckpoint(repo, "ckpt-git"), /\.git internals/i);
  } finally {
    await fs.rm(repo, { recursive: true, force: true }).catch(() => {});
  }
});
