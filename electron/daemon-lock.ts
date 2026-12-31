// Single-owner PID lockfile for gateway & scheduler daemons.
// Prevents the Electron desktop app and a standalone headless daemon from
// polling the same Telegram/Discord/Slack bot tokens or firing duplicate cron
// jobs simultaneously. Reclaims stale locks from dead PIDs automatically.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export type DaemonLockName = "gateway" | "scheduler";

export type DaemonLockInfo = {
  name: DaemonLockName;
  pid: number;
  owner: string;
  startedAt: string;
};

export type DaemonLockHandle = {
  lockPath: string;
  info: DaemonLockInfo;
  release: () => Promise<void>;
};

export type AcquireLockResult =
  | { acquired: true; handle: DaemonLockHandle }
  | { acquired: false; lockPath: string; holder: DaemonLockInfo | null };

function defaultLockDir(): string {
  const base = process.env.NEXUS_LOCK_DIR || path.join(os.homedir(), ".nexus", "locks");
  return path.resolve(base);
}

export function daemonLockPath(name: DaemonLockName, dir?: string): string {
  return path.join(dir ? path.resolve(dir) : defaultLockDir(), `${name}.lock.json`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the process exists under another user.
    return err?.code === "EPERM";
  }
}

export async function inspectDaemonLock(name: DaemonLockName, dir?: string): Promise<DaemonLockInfo | null> {
  const lockPath = daemonLockPath(name, dir);
  try {
    const raw = await fs.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as DaemonLockInfo;
    if (!parsed || typeof parsed.pid !== "number") return null;
    if (!isPidAlive(parsed.pid)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function acquireDaemonLock(
  name: DaemonLockName,
  options: { owner?: string; dir?: string } = {},
): Promise<AcquireLockResult> {
  const lockPath = daemonLockPath(name, options.dir);
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const info: DaemonLockInfo = {
    name,
    pid: process.pid,
    owner: options.owner || "nexus",
    startedAt: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const tmpPath = `${lockPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      const payload = JSON.stringify(info, null, 2);
      await fs.writeFile(tmpPath, payload, "utf8");
      try {
        await fs.link(tmpPath, lockPath);
      } catch (linkErr: any) {
        if (linkErr?.code === "EEXIST") throw linkErr;
        // Filesystem does not support hard links: fall back to exclusive open.
        const fh = await fs.open(lockPath, "wx");
        try {
          await fh.writeFile(payload, "utf8");
        } finally {
          await fh.close();
        }
      }
      const handle: DaemonLockHandle = {
        lockPath,
        info,
        release: async () => {
          try {
            const current = JSON.parse(await fs.readFile(lockPath, "utf8")) as DaemonLockInfo;
            if (current.pid === info.pid && current.startedAt === info.startedAt) {
              await fs.rm(lockPath, { force: true });
            }
          } catch { /* already gone */ }
        },
      };
      return { acquired: true, handle };
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      const existing = await inspectDaemonLock(name, options.dir);
      if (existing && existing.pid !== process.pid) {
        return { acquired: false, lockPath, holder: existing };
      }
      // Stale lock (dead PID or corrupted file): unlink and retry once.
      await fs.rm(lockPath, { force: true }).catch(() => undefined);
    } finally {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }
  return { acquired: false, lockPath, holder: await inspectDaemonLock(name, options.dir) };
}
