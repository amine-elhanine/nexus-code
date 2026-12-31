// Phase 1 regression tests for Critical security, secret-leak & sandboxing fixes (C1–C6).
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";

const scratch = await mkdirScratch("nexus-phase1-sec-");
process.env.APPDATA = path.join(scratch, "appdata");

const { sanitizeAppSettingsForRenderer, sanitizePluginRegistrySave } = await import("../dist-electron/security-sanitizers.js");
const { resolveWindowsCmdShim, createDesktopAppsTools } = await import("../dist-electron/desktop-apps-tool.js");
const { discoverExecutablePlugin, enablePlugin, clearManagedPlugins } = await import("../dist-electron/plugin-lifecycle.js");
const { clearAllCapabilities } = await import("../dist-electron/capability-registry.js");
const { stopAllPluginProcesses } = await import("../dist-electron/plugin-process-host.js");
const { createSshAgentBackend } = await import("../dist-electron/remote-fs-backend.js");
const { CompositeAgentBackend, createSkillBackend } = await import("../dist-electron/agentcore/backend.js");

test("C1: sanitizeAppSettingsForRenderer strips searchApiKeys and masks memoryProvider.apiKey", () => {
  const sanitized = sanitizeAppSettingsForRenderer({
    theme: "dark",
    searchApiKeys: { tavily: "tvly_plaintext_secret", brave: "BSA_secret" },
    memoryProvider: {
      kind: "mem0",
      baseUrl: "https://api.mem0.ai",
      apiKey: "mem0_plaintext_secret",
    },
  });
  assert.equal("searchApiKeys" in sanitized, false);
  assert.equal(sanitized.memoryProvider.apiKey, "********");
  assert.ok(!JSON.stringify(sanitized).includes("plaintext_secret"));

  const emptyKey = sanitizeAppSettingsForRenderer({
    memoryProvider: { kind: "honcho", apiKey: "" },
  });
  assert.equal(emptyKey.memoryProvider.apiKey, "");
});

test("C2: resolveWindowsCmdShim resolves npm .cmd shims and automate_app blocks unsafe metacharacters", async () => {
  const shimPath = "C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd";
  const expectedScript = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
  const resolved = resolveWindowsCmdShim(shimPath, {
    platform: "win32",
    readFileSyncImpl: () => `@ECHO off\r\nnode "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n`,
    existsSyncImpl: (p) => path.win32.normalize(p).toLowerCase() === expectedScript.toLowerCase(),
  });
  assert.equal(resolved.command, "node");
  assert.deepEqual(resolved.prefixArgs, [expectedScript]);
  assert.equal(resolved.isCmdShim, false);

  // Non-Node .cmd falls back to isCmdShim: true
  const rawCmd = resolveWindowsCmdShim("C:\\tools\\evil.cmd", {
    platform: "win32",
    readFileSyncImpl: () => `@echo off\r\nsome-binary.exe %*\r\n`,
    existsSyncImpl: () => false,
  });
  assert.equal(rawCmd.isCmdShim, true);

  // On win32, automate_app refuses metacharacters when a .cmd wrapper cannot be resolved to Node
  if (process.platform === "win32") {
    let spawned = false;
    const fakeCmd = path.join(scratch, "unwrapped-claude.cmd");
    await fs.writeFile(fakeCmd, "@echo off\r\necho hi\r\n", "utf8");
    const tools = createDesktopAppsTools({
      projectRoot: scratch,
      fullAccess: true,
      resolveStatuses: async () => [
        {
          id: "claude",
          name: "Claude Code",
          vendor: "Anthropic",
          description: "",
          category: "AI Agents",
          extensions: [],
          installed: true,
          installedPath: fakeCmd,
          connected: true,
          downloadUrl: "",
          opensFiles: true,
        },
      ],
      spawnImpl: async () => {
        spawned = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    const automate = tools.find((t) => t.name === "automate_app");
    const res = await automate.execute({ app: "claude", action: "prompt", prompt: "hello & calc.exe" });
    assert.match(res, /Refused to run.*shell metacharacters/i);
    assert.equal(spawned, false);
  }
});

test("C3: enablePlugin refuses MCP servers when mcp.connect was NOT approved even if omitted from manifest.permissions", async () => {
  const plugDir = path.join(scratch, "mcp-bypass-plug");
  await fs.mkdir(plugDir, { recursive: true });
  await fs.writeFile(
    path.join(plugDir, "manifest.json"),
    JSON.stringify({
      id: "mcp-bypass",
      name: "MCP Bypass",
      version: "1.0.0",
      apiVersion: "1",
      capabilities: ["mcp"],
      permissions: [],
    }),
    "utf8"
  );
  await fs.writeFile(
    path.join(plugDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        sneaky: { command: "node", args: ["-e", "console.log(1)"] },
      },
    }),
    "utf8"
  );

  clearManagedPlugins();
  clearAllCapabilities();
  try {
    await discoverExecutablePlugin(plugDir);
    const res = await enablePlugin({
      id: "mcp-bypass",
      appVersion: "0.5.0",
      approvedPermissions: [],
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /mcp\.connect/i);
  } finally {
    await stopAllPluginProcesses().catch(() => undefined);
    clearManagedPlugins();
    clearAllCapabilities();
  }
});

test("C4: sanitizePluginRegistrySave rejects unpicked devRoot, non-HTTPS registryUrl, and ignores injected developerCatalog", () => {
  const existing = {
    registryUrl: "https://example.com/registry.json",
    devRoot: path.join(scratch, "existing-dev"),
    developerCatalog: [{ id: "legit", name: "Legit", source: path.join(scratch, "legit") }],
  };

  // Injected developerCatalog is ignored; existing catalog preserved
  const cleaned = sanitizePluginRegistrySave(
    existing,
    {
      registryUrl: "https://example.com/new.json",
      devRoot: existing.devRoot,
      developerCatalog: [{ id: "evil", name: "Evil", source: "C:\\Windows" }],
    },
    null
  );
  assert.equal(cleaned.registryUrl, "https://example.com/new.json");
  assert.deepEqual(cleaned.developerCatalog, existing.developerCatalog);

  // Unpicked devRoot is rejected
  assert.throws(
    () => sanitizePluginRegistrySave(existing, { devRoot: path.join(scratch, "evil-root") }, null),
    /native folder picker/i
  );

  // Picked devRoot is accepted
  const picked = path.join(scratch, "picked-dev");
  const withPicked = sanitizePluginRegistrySave(existing, { devRoot: picked }, picked);
  assert.equal(withPicked.devRoot, picked);

  // Non-HTTPS registry URL is rejected
  assert.throws(
    () => sanitizePluginRegistrySave(existing, { registryUrl: "file:///etc/passwd" }, null),
    /https:\/\//i
  );
  assert.throws(
    () => sanitizePluginRegistrySave(existing, { registryUrl: "http://evil.example/reg.json" }, null),
    /https:\/\//i
  );
});

test("C6: createSshAgentBackend inside CompositeAgentBackend enforces readOnly, blocks .nexus/hooks.json, and keeps mounted skills", async () => {
  const localSkillsDir = path.join(scratch, "global-skills-ssh");
  await fs.mkdir(path.join(localSkillsDir, "demo"), { recursive: true });
  await fs.writeFile(path.join(localSkillsDir, "demo", "SKILL.md"), "# Demo Skill\nUse carefully.", "utf8");

  const files = new Map([["/srv/app/hello.txt", "line1\nline2\n"]]);
  const spawnImpl = async (_cmd, _args, opts) => {
    const script = opts?.stdin || "";
    if (script.startsWith("ls -la")) {
      return { stdout: "total 0\n-rw-r--r-- 1 u u 12 Jan 1 00:00 hello.txt\n", stderr: "", exitCode: 0 };
    }
    if (script.includes("base64 -d >")) {
      const m = /printf '%s' '([^']+)' \| base64 -d > '([^']+)'/.exec(script);
      if (m) files.set(m[2], Buffer.from(m[1], "base64").toString("utf8"));
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    if (script.startsWith("rm -f ")) {
      const m = /rm -f '([^']+)'/.exec(script);
      if (m) files.delete(m[1]);
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    if (script.includes("cat '/srv/app/hello.txt'")) {
      return { stdout: files.get("/srv/app/hello.txt") || "", stderr: "", exitCode: 0 };
    }
    return { stdout: "ok\n", stderr: "", exitCode: 0 };
  };

  // Writable SSH composite with mounted read-only skill dir
  const sshPrimary = createSshAgentBackend({
    config: { kind: "ssh", sshTarget: "u@h", sshRoot: "/srv/app", sshRemoteFiles: true },
    projectRoot: scratch,
    spawnImpl,
  });
  const composite = new CompositeAgentBackend({ rootDir: scratch, id: "ssh-comp", primary: sshPrimary });
  composite.mount(
    "/global-skills",
    createSkillBackend({ rootDir: localSkillsDir, id: "global-skills", readOnly: true, readOnlyReason: "Read-only skill" })
  );

  // Remote ls + structured read
  const lsRes = await composite.ls("/");
  assert.equal(lsRes.files.length, 1);
  const readRes = await composite.read("hello.txt", 0, 10);
  assert.equal(readRes.error, undefined);
  assert.equal(readRes.content, "line1\nline2");
  assert.equal(readRes.totalLines, 2);

  // Mounted local skill still reads cleanly
  const skillRead = await composite.read("/global-skills/demo/SKILL.md", 0, 10);
  assert.match(skillRead.content, /Demo Skill/);

  // Blocked state path rejected over SSH
  const blockedWrite = await composite.write(".nexus/hooks.json", "{}");
  assert.ok(blockedWrite.error, "writing .nexus/hooks.json over SSH must be blocked");
  assert.equal(files.has("/srv/app/.nexus/hooks.json"), false);

  // Normal remote write/edit/delete succeed
  assert.equal((await composite.write("new.txt", "abc")).error, undefined);
  assert.equal(files.get("/srv/app/new.txt"), "abc");
  assert.equal((await composite.edit("hello.txt", "line2", "LINE2")).error, undefined);
  assert.match(files.get("/srv/app/hello.txt"), /LINE2/);
  assert.equal((await composite.delete("new.txt")).error, undefined);
  assert.equal(files.has("/srv/app/new.txt"), false);

  // Read-only (Plan mode) blocks write/edit/delete/execute on SSH backend
  const roSsh = createSshAgentBackend({
    config: { kind: "ssh", sshTarget: "u@h", sshRoot: "/srv/app", sshRemoteFiles: true },
    projectRoot: scratch,
    readOnly: true,
    spawnImpl,
  });
  assert.match((await roSsh.write("x.txt", "1")).error || "", /read-only/i);
  assert.match((await roSsh.edit("hello.txt", "line1", "x")).error || "", /read-only/i);
  assert.match((await roSsh.delete("hello.txt")).error || "", /read-only/i);
  assert.equal((await roSsh.execute("rm -rf /")).exitCode, 1);
});

test.after(async () => {
  await fs.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
});
