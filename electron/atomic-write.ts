import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Atomic file write: temp file in the destination directory + rename, so a
 * crash mid-write can never leave a truncated JSON/journal behind. The rename
 * is atomic within a directory on Windows and POSIX alike.
 */
export async function writeFileAtomic(
  file: string,
  data: string | Uint8Array,
  options?: { mode?: number },
): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    await fs.writeFile(tmp, data, options?.mode !== undefined ? { mode: options.mode } : undefined);
  } catch (error) {
    try { await fs.unlink(tmp); } catch { /* temp already gone */ }
    throw error;
  }
  // Windows can transiently refuse to replace a destination file that another
  // process (antivirus/indexer, a reader in the same instant) has open. Retry
  // the rename briefly before failing — the temp file stays intact meanwhile.
  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await fs.rename(tmp, file);
      return;
    } catch (error: any) {
      lastError = error;
      const code = String(error?.code || "");
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code)) break;
      await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
    }
  }
  try { await fs.unlink(tmp); } catch { /* temp already gone */ }
  throw lastError;
}

/**
 * Serializes read-modify-write cycles per absolute file path: concurrent
 * callers queue instead of racing a stale snapshot over the newer content.
 */
const fileLocks = new Map<string, Promise<unknown>>();

export function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(file);
  const previous = fileLocks.get(key) || Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined).finally(() => {
    if (fileLocks.get(key) === tail) fileLocks.delete(key);
  });
  fileLocks.set(key, tail);
  return run;
}
