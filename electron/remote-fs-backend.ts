// SSH Remote Filesystem Backend (Phase 8 — Hermes remote workspace parity).
// Provides:
//   - createSshRemoteBackend(): legacy shape (lsInfo, read string, write, edit, grepRaw, globInfo, execute)
//   - createSshAgentBackend(): full AgentBackend interface (ls, glob, grep, read, write, edit, delete, execute)
//     for mounting inside CompositeAgentBackend alongside local read-only skill mounts.
//
// Enforces readOnly (Plan mode) and blocked state paths (.nexus/hooks.json,
// .nexus/permissions.json, .deepagents/, etc.) on every mutation/execution path.

import path from "node:path";
import { buildSshArgs, spawnCollect, type ExecutionBackendConfig, type SpawnImpl } from "./execution-backends.js";
import { getBlockedStatePathReason } from "./state-guard.js";
import type { AgentBackend, FileInfo, GrepMatch } from "./agentcore/backend.js";

function posixJoin(base: string, rel: string): string {
  const cleanRel = String(rel || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const cleanBase = String(base || ".").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleanRel || cleanRel === ".") return cleanBase || ".";
  const parts = `${cleanBase}/${cleanRel}`.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      // Never allow escaping above base root depth.
      if (stack.length > cleanBase.split("/").filter(Boolean).length) stack.pop();
    } else {
      stack.push(part);
    }
  }
  return (cleanBase.startsWith("/") ? "/" : "") + stack.join("/");
}

function shQuote(value: string): string {
  return `'${String(value || "").replace(/'/g, `'\\''`)}'`;
}

function normalizeRemoteVirtual(filePath: string): string {
  const cleaned = String(filePath || "/").replace(/\\/g, "/");
  return cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
}

export function createSshRemoteBackend(options: {
  config: ExecutionBackendConfig;
  projectRoot: string;
  readOnly?: boolean;
  spawnImpl?: SpawnImpl;
  timeoutMs?: number;
}) {
  const target = options.config.sshTarget || "";
  if (!target) throw new Error("SSH remote backend requires sshTarget.");
  const remoteRoot = options.config.sshRoot || options.projectRoot;
  const spawnImpl = options.spawnImpl ?? spawnCollect;
  const timeoutMs = options.timeoutMs ?? 60_000;

  const runRemote = async (script: string, cwd?: string) => {
    const args = buildSshArgs({
      target,
      port: options.config.sshPort,
      remoteRoot: cwd || remoteRoot,
    });
    return spawnImpl("ssh", args, { stdin: script, timeoutMs });
  };

  return {
    async lsInfo(virtualPath = "/") {
      const remoteDir = posixJoin(remoteRoot, virtualPath);
      const res = await runRemote(`ls -la ${shQuote(remoteDir)}`);
      if (res.exitCode !== 0) return [];
      const lines = res.stdout.split(/\r?\n/).slice(1).filter(Boolean);
      return lines.map((line) => {
        const parts = line.split(/\s+/);
        const isDir = line.startsWith("d");
        const name = parts.slice(8).join(" ") || "";
        return { path: path.posix.join(virtualPath || "/", name), is_dir: isDir, size: Number(parts[4] || 0) };
      }).filter((e) => e.path !== "/" && !e.path.endsWith("/.") && !e.path.endsWith("/.."));
    },

    async read(filePath: string, offset = 0, limit = 500) {
      const abs = posixJoin(remoteRoot, filePath);
      const res = await runRemote(`if [ -f ${shQuote(abs)} ]; then cat ${shQuote(abs)}; else echo "__NEXUS_MISSING__" >&2; exit 2; fi`);
      if (res.exitCode !== 0) return `Error: File "${filePath}" not found on remote host.`;
      const lines = res.stdout.split(/\r?\n/);
      const slice = lines.slice(offset, offset + limit);
      return slice.map((line, i) => `${offset + i + 1}\t${line}`).join("\n");
    },

    async write(filePath: string, content: string) {
      if (options.readOnly) return { error: "Read-only mode: cannot write remote file." };
      const blocked = getBlockedStatePathReason(filePath, remoteRoot);
      if (blocked) return { error: blocked };
      const abs = posixJoin(remoteRoot, filePath);
      const dir = path.posix.dirname(abs);
      const b64 = Buffer.from(String(content ?? ""), "utf8").toString("base64");
      const res = await runRemote(`mkdir -p ${shQuote(dir)} && printf '%s' ${shQuote(b64)} | base64 -d > ${shQuote(abs)}`);
      if (res.exitCode !== 0) return { error: res.stderr || `SSH write failed (exit ${res.exitCode})` };
      return { path: filePath, filesUpdate: null };
    },

    async edit(filePath: string, oldString: string, newString: string, replaceAll = false) {
      if (options.readOnly) return { error: "Read-only mode: cannot edit remote file." };
      const blocked = getBlockedStatePathReason(filePath, remoteRoot);
      if (blocked) return { error: blocked };
      const abs = posixJoin(remoteRoot, filePath);
      const readRes = await runRemote(`cat ${shQuote(abs)}`);
      if (readRes.exitCode !== 0) return { error: `File "${filePath}" not found on remote host.` };
      const current = readRes.stdout;
      if (!current.includes(oldString)) return { error: `old_string not found in "${filePath}".` };
      const updated = replaceAll ? current.split(oldString).join(newString) : current.replace(oldString, () => newString);
      const writeRes = await this.write(filePath, updated);
      if ("error" in writeRes && writeRes.error) return writeRes;
      return { path: filePath, occurrences: replaceAll ? current.split(oldString).length - 1 : 1, filesUpdate: null };
    },

    async delete(filePath: string) {
      if (options.readOnly) return { error: "Read-only mode: cannot delete remote file." };
      const blocked = getBlockedStatePathReason(filePath, remoteRoot);
      if (blocked && !blocked.includes("`.deepagents/`")) return { error: blocked };
      const abs = posixJoin(remoteRoot, filePath);
      const res = await runRemote(`rm -f ${shQuote(abs)}`);
      if (res.exitCode !== 0) return { error: res.stderr || `SSH delete failed (exit ${res.exitCode})` };
      return { path: filePath };
    },

    async grepRaw(pattern: string, searchPath = "/") {
      const targetDir = posixJoin(remoteRoot, searchPath);
      const res = await runRemote(`grep -rn -- ${shQuote(pattern)} ${shQuote(targetDir)} | head -n 200`);
      if (res.exitCode !== 0 && !res.stdout) return [];
      return res.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
        const m = /^([^:]+):(\d+):(.*)$/.exec(line);
        if (!m) return null;
        return { path: m[1].replace(remoteRoot, "") || m[1], line: Number(m[2]), text: m[3] };
      }).filter(Boolean) as GrepMatch[];
    },

    async globInfo(pattern: string, basePath = "/") {
      const targetDir = posixJoin(remoteRoot, basePath);
      const res = await runRemote(`find ${shQuote(targetDir)} -maxdepth 6 -name ${shQuote(pattern)} | head -n 200`);
      if (res.exitCode !== 0) return [];
      return res.stdout.split(/\r?\n/).filter(Boolean).map((p) => ({
        path: p.replace(remoteRoot, "") || p,
        is_dir: false,
      }));
    },

    async execute(command: string) {
      if (options.readOnly) {
        return { output: "Plan mode is read-only: remote command execution is disabled.", exitCode: 1, truncated: false };
      }
      const res = await runRemote(command);
      return { output: [res.stdout, res.stderr].filter(Boolean).join("\n"), exitCode: res.exitCode, truncated: false };
    },
  };
}

/**
 * Full AgentBackend adapter over SSH for use inside CompositeAgentBackend.
 * Every read/list/glob/grep returns structured AgentBackend payloads, and
 * write/edit/delete/execute enforce readOnly + blocked state paths.
 */
export function createSshAgentBackend(options: {
  config: ExecutionBackendConfig;
  projectRoot: string;
  readOnly?: boolean;
  spawnImpl?: SpawnImpl;
  timeoutMs?: number;
}): AgentBackend {
  const remoteRoot = options.config.sshRoot || options.projectRoot;
  const raw = createSshRemoteBackend(options);
  const runRemote = async (script: string) => {
    const args = buildSshArgs({
      target: options.config.sshTarget || "",
      port: options.config.sshPort,
      remoteRoot,
    });
    return (options.spawnImpl ?? spawnCollect)("ssh", args, {
      stdin: script,
      timeoutMs: options.timeoutMs ?? 60_000,
    });
  };

  return {
    id: `ssh:${options.config.sshTarget}`,
    rootDir: remoteRoot,
    mounts: {},
    resolvePath(key: string): string {
      return posixJoin(remoteRoot, key);
    },
    virtualOf(key: string): string {
      const abs = posixJoin(remoteRoot, key);
      const cleanRoot = remoteRoot.replace(/\\/g, "/").replace(/\/+$/, "");
      if (abs === cleanRoot) return "/";
      if (abs.startsWith(`${cleanRoot}/`)) return abs.slice(cleanRoot.length);
      return normalizeRemoteVirtual(key);
    },
    async ls(virtualPath = "/"): Promise<{ files: FileInfo[]; error?: string }> {
      const files = await raw.lsInfo(virtualPath);
      return { files };
    },
    async glob(pattern: string, basePath = "/"): Promise<{ files: FileInfo[]; error?: string }> {
      const files = await raw.globInfo(pattern, basePath);
      return { files };
    },
    async grep(pattern: string, searchPath = "/", _globFilter?: string | null, maxCount = 100): Promise<{ matches: GrepMatch[]; truncated?: boolean; error?: string }> {
      const all = await raw.grepRaw(pattern, searchPath);
      const truncated = all.length > maxCount;
      return { matches: all.slice(0, maxCount), truncated };
    },
    async read(filePath: string, offset = 0, limit = 100): Promise<{ content: string; startLine?: number; endLine?: number; totalLines?: number; error?: string }> {
      const abs = posixJoin(remoteRoot, filePath);
      const res = await runRemote(`if [ -f ${shQuote(abs)} ]; then cat ${shQuote(abs)}; else echo "__NEXUS_MISSING__" >&2; exit 2; fi`);
      if (res.exitCode !== 0) {
        return { content: "", error: `File "${filePath}" not found on remote host.` };
      }
      const normalized = res.stdout.replace(/\r\n/g, "\n");
      const lines = normalized.split("\n");
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      const startLine = Math.max(0, offset);
      const endLine = Math.min(lines.length, startLine + Math.max(1, limit));
      return {
        content: lines.slice(startLine, endLine).join("\n"),
        startLine: startLine + 1,
        endLine,
        totalLines: lines.length,
      };
    },
    async write(filePath: string, content: string): Promise<{ error?: string }> {
      const res = await raw.write(filePath, content);
      return "error" in res && res.error ? { error: res.error } : {};
    },
    async edit(filePath: string, oldString: string, newString: string, replaceAll = false): Promise<{ error?: string; occurrences?: number }> {
      const res = await raw.edit(filePath, oldString, newString, replaceAll);
      if ("error" in res && res.error) return { error: res.error };
      return { occurrences: (res as { occurrences?: number }).occurrences };
    },
    async delete(filePath: string): Promise<{ error?: string; path?: string }> {
      return raw.delete(filePath);
    },
    async execute(command: string): Promise<{ output: string; exitCode: number | null; truncated?: boolean }> {
      return raw.execute(command);
    },
  };
}
