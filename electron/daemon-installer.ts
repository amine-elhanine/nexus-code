// OS background service installer for Nexus gateway and scheduler daemons.
// Pure-Node generators produce systemd user units (Linux), launchd plists
// (macOS), and Windows Scheduled Task arguments (schtasks). Dry-run mode
// supports deterministic unit tests without mutating the host OS.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export type DaemonServiceKind = "gateway" | "scheduler";

export type DaemonInstallSpec = {
  kind: DaemonServiceKind;
  nodePath?: string;
  scriptPath?: string;
  workingDir?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string>;
};

export function daemonServiceLabel(kind: DaemonServiceKind): string {
  return `com.nexus.${kind}`;
}

export function daemonWindowsTaskName(kind: DaemonServiceKind): string {
  return `Nexus-${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;
}

function resolveDaemonEnv(spec: DaemonInstallSpec): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(spec.env || {})) {
    if (/^[A-Z0-9_]+$/i.test(k) && !/[\r\n]/.test(v)) env[k] = v;
  }
  const nodePath = spec.nodePath || process.execPath;
  if (/\b(electron|nexus)(\.exe)?$/i.test(path.basename(nodePath)) && env.ELECTRON_RUN_AS_NODE === undefined) {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  return env;
}

export function renderSystemdUnit(spec: DaemonInstallSpec): string {
  const nodePath = spec.nodePath || process.execPath;
  const cwd = spec.workingDir || process.cwd();
  const scriptPath = spec.scriptPath || path.join(cwd, "scripts", `${spec.kind}-daemon.mjs`);
  const envLines = Object.entries(resolveDaemonEnv(spec))
    .map(([k, v]) => `Environment="${k}=${v.replace(/"/g, '\\"')}"`);
  return [
    "[Unit]",
    `Description=Nexus ${spec.kind} daemon`,
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory="${cwd.replace(/"/g, '\\"')}"`,
    `ExecStart="${nodePath}" "${scriptPath}"`,
    "Restart=on-failure",
    "RestartSec=10",
    ...envLines,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function escapeXml(value: string): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderLaunchdPlist(spec: DaemonInstallSpec): string {
  const nodePath = spec.nodePath || process.execPath;
  const cwd = spec.workingDir || process.cwd();
  const home = spec.homeDir || os.homedir();
  const scriptPath = spec.scriptPath || path.join(cwd, "scripts", `${spec.kind}-daemon.mjs`);
  const label = daemonServiceLabel(spec.kind);
  const logDir = path.join(home, ".nexus", "logs");
  const envEntries = Object.entries(resolveDaemonEnv(spec))
    .map(([k, v]) => `    <key>${escapeXml(k)}</key><string>${escapeXml(v)}</string>`);
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key><string>${escapeXml(label)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    `    <string>${escapeXml(nodePath)}</string>`,
    `    <string>${escapeXml(scriptPath)}</string>`,
    `  </array>`,
    `  <key>WorkingDirectory</key><string>${escapeXml(cwd)}</string>`,
    `  <key>RunAtLoad</key><true/>`,
    `  <key>KeepAlive</key><true/>`,
    `  <key>StandardOutPath</key><string>${escapeXml(path.join(logDir, `${spec.kind}.out.log`))}</string>`,
    `  <key>StandardErrorPath</key><string>${escapeXml(path.join(logDir, `${spec.kind}.err.log`))}</string>`,
    ...(envEntries.length ? [`  <key>EnvironmentVariables</key>`, `  <dict>`, ...envEntries, `  </dict>`] : []),
    `</dict>`,
    `</plist>`,
    "",
  ].join("\n");
}

export function renderWindowsTaskArgs(spec: DaemonInstallSpec): { command: string; args: string[]; taskName: string } {
  const nodePath = spec.nodePath || process.execPath;
  const cwd = spec.workingDir || process.cwd();
  const scriptPath = spec.scriptPath || path.join(cwd, "scripts", `${spec.kind}-daemon.mjs`);
  const taskName = daemonWindowsTaskName(spec.kind);
  const action = `"${nodePath}" "${scriptPath}"`;
  return {
    taskName,
    command: "schtasks",
    args: ["/Create", "/TN", taskName, "/TR", action, "/SC", "ONLOGON", "/F"],
  };
}

export function daemonServiceFilePath(spec: DaemonInstallSpec): string {
  const platform = spec.platform ?? process.platform;
  const home = spec.homeDir || os.homedir();
  if (platform === "darwin") return path.join(home, "Library", "LaunchAgents", `${daemonServiceLabel(spec.kind)}.plist`);
  if (platform === "linux") return path.join(home, ".config", "systemd", "user", `nexus-${spec.kind}.service`);
  return path.join(home, ".nexus", "daemons", `run-${spec.kind}.cmd`);
}

export async function installDaemonService(
  spec: DaemonInstallSpec,
  options: { dryRun?: boolean } = {},
): Promise<{ ok: boolean; platform: NodeJS.Platform; filePath: string; content: string; command?: string; message: string }> {
  const platform = spec.platform ?? process.platform;
  const filePath = daemonServiceFilePath(spec);

  if (platform === "linux") {
    const content = renderSystemdUnit(spec);
    if (options.dryRun) {
      return { ok: true, platform, filePath, content, command: `systemctl --user enable --now nexus-${spec.kind}.service`, message: "Dry run generated systemd user unit." };
    }
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, "utf8");
    const reload = spawnSync("systemctl", ["--user", "daemon-reload"], { encoding: "utf8" });
    const enable = spawnSync("systemctl", ["--user", "enable", "--now", `nexus-${spec.kind}.service`], { encoding: "utf8" });
    const ok = reload.status === 0 && enable.status === 0;
    return {
      ok,
      platform,
      filePath,
      content,
      message: ok ? `Installed and started nexus-${spec.kind}.service.` : `Wrote ${filePath}. Run: systemctl --user enable --now nexus-${spec.kind}.service`,
    };
  }

  if (platform === "darwin") {
    const content = renderLaunchdPlist(spec);
    if (options.dryRun) {
      return { ok: true, platform, filePath, content, command: `launchctl load -w "${filePath}"`, message: "Dry run generated launchd plist." };
    }
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.mkdir(path.join(spec.homeDir || os.homedir(), ".nexus", "logs"), { recursive: true });
    await fs.writeFile(filePath, content, "utf8");
    const res = spawnSync("launchctl", ["load", "-w", filePath], { encoding: "utf8" });
    return {
      ok: res.status === 0,
      platform,
      filePath,
      content,
      message: res.status === 0 ? `Loaded ${daemonServiceLabel(spec.kind)}.` : `Wrote ${filePath}. Run: launchctl load -w "${filePath}"`,
    };
  }

  const task = renderWindowsTaskArgs(spec);
  const nodePath = spec.nodePath || process.execPath;
  const cwd = spec.workingDir || process.cwd();
  const scriptPath = spec.scriptPath || path.join(cwd, "scripts", `${spec.kind}-daemon.mjs`);
  const envLines = Object.entries(resolveDaemonEnv(spec))
    .filter(([, v]) => !/["\r\n]/.test(v))
    .map(([k, v]) => `set "${k}=${v.replace(/%/g, "%%")}"`);
  const content = [`@echo off`, `cd /d "${cwd}"`, ...envLines, `"${nodePath}" "${scriptPath}"`, ""].join("\r\n");
  if (options.dryRun) {
    return { ok: true, platform, filePath, content, command: `${task.command} ${task.args.join(" ")}`, message: `Dry run generated Windows task ${task.taskName}.` };
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
  const res = spawnSync("schtasks", ["/Create", "/TN", task.taskName, "/TR", `"${filePath}"`, "/SC", "ONLOGON", "/F"], { encoding: "utf8", windowsHide: true });
  return {
    ok: res.status === 0,
    platform,
    filePath,
    content,
    message: res.status === 0 ? `Registered Windows scheduled task ${task.taskName}.` : `Wrote ${filePath}. Failed to register task: ${(res.stderr || res.stdout || "").trim()}`,
  };
}

export async function uninstallDaemonService(
  spec: DaemonInstallSpec,
  options: { dryRun?: boolean } = {},
): Promise<{ ok: boolean; message: string }> {
  const platform = spec.platform ?? process.platform;
  const filePath = daemonServiceFilePath(spec);
  if (options.dryRun) return { ok: true, message: `Dry run: would uninstall ${spec.kind} daemon (${filePath}).` };

  if (platform === "linux") {
    spawnSync("systemctl", ["--user", "disable", "--now", `nexus-${spec.kind}.service`], { encoding: "utf8" });
    await fs.rm(filePath, { force: true }).catch(() => undefined);
    spawnSync("systemctl", ["--user", "daemon-reload"], { encoding: "utf8" });
    return { ok: true, message: `Removed nexus-${spec.kind}.service.` };
  }
  if (platform === "darwin") {
    spawnSync("launchctl", ["unload", "-w", filePath], { encoding: "utf8" });
    await fs.rm(filePath, { force: true }).catch(() => undefined);
    return { ok: true, message: `Unloaded ${daemonServiceLabel(spec.kind)}.` };
  }
  const taskName = daemonWindowsTaskName(spec.kind);
  spawnSync("schtasks", ["/Delete", "/TN", taskName, "/F"], { encoding: "utf8", windowsHide: true });
  await fs.rm(filePath, { force: true }).catch(() => undefined);
  return { ok: true, message: `Removed Windows task ${taskName}.` };
}
