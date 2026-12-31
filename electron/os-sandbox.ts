// OS-level process sandboxing for agent-run shell commands (Phase 4.1).
//
// Defence-in-depth: the policy classifier (permissions.ts) already denies
// destructive command PATTERNS; this layer enforces workspace write
// containment at the OS boundary so even an unclassified command — or a
// shell escape inside an allowed one — cannot write outside the project
// root and temp dirs.
//
// Per platform, best available mechanism:
// - macOS: sandbox-exec with a profile allowing reads, writes scoped to the
//   project root + system temp, and explicit denies for ~/.ssh, ~/.aws and
//   other sensitive homes. (Deprecated by Apple but still enforced and the
//   only zero-dependency option.)
// - Linux: bubblewrap (bwrap) when present on PATH — / read-only bind,
//   project root + /tmp writable, /dev + /proc visible.
// - Windows: no OS sandbox primitive available without a driver; degrade to
//   environment scoping (TEMP/TMP redirected into the project) + process-tree
//   termination via taskkill /T /F on cancellation.
//
// Enablement is opt-in via AppSettings.commandSandbox ("off" | "auto" | "strict");
// "auto" activates the sandbox on macOS/Linux when the mechanism is
// available and leaves Windows on env scoping only. Never breaks a command:
// if the sandbox binary is missing or errors at spawn time, the command
// runs unsandboxed exactly as before (the policy layer still applies).

import path from "node:path";
import os from "node:os";
import { existsSync, mkdirSync } from "node:fs";

export type CommandSandboxMode = "off" | "auto" | "strict";

export type SandboxPlan =
  | { kind: "none"; reason: string }
  | { kind: "macos-exec"; argvPrefix: string[] }
  | { kind: "linux-bwrap"; argvPrefix: string[] }
  | { kind: "windows-env"; env: Record<string, string> };

function escapeSeatbeltLiteral(value: string): string {
  return String(value || "")
    .replace(/[\r\n\0]/g, "")
    .replace(/\\/g, "/")
    .replace(/"/g, '\\"');
}

export function sandboxProfile(projectRoot: string, tempDir: string, mode: CommandSandboxMode = "auto"): string {
  // Read everything except credential homes, write only the workspace + temp;
  // deny the classic credential homes explicitly. Seatbelt has no `(homedir ...)`
  // function, so expand HOME to concrete `(subpath ...)` literals.
  const safeRoot = escapeSeatbeltLiteral(projectRoot);
  const safeTmp = escapeSeatbeltLiteral(tempDir);
  const home = escapeSeatbeltLiteral(process.env.HOME || process.env.USERPROFILE || os.homedir() || "");
  const homeDenies = home
    ? `\n(deny file-write* (subpath "${home}/.ssh") (subpath "${home}/.aws") (subpath "${home}/.gnupg") (subpath "${home}/.config/gcloud") (subpath "${home}/.kube") (subpath "${home}/.docker") (subpath "${home}/.npmrc") (subpath "${home}/.pypirc") (subpath "${home}/.netrc"))\n(deny file-read* (subpath "${home}/.ssh") (subpath "${home}/.aws") (subpath "${home}/.gnupg") (subpath "${home}/.config/gcloud") (subpath "${home}/.kube") (subpath "${home}/.docker") (subpath "${home}/.npmrc") (subpath "${home}/.pypirc") (subpath "${home}/.netrc"))`
    : "";
  const netRule = mode === "strict" ? "(deny network*)" : "(allow network*)";
  return `(version 1)
(deny default)
(allow file-read*)
(allow file-write* (subpath "${safeRoot}") (subpath "${safeTmp}") (subpath "/private/tmp") (subpath "/var/folders"))
(allow process-exec)
(allow process-fork)
(allow sysctl-read)
(allow iokit-open)
${netRule}${homeDenies}`;
}

/** bwrap presence probe (cached per session — PATH rarely changes mid-run). */
let bwrapAvailable: boolean | null = null;
function hasBwrap(): boolean {
  if (bwrapAvailable !== null) return bwrapAvailable;
  try {
    const candidates = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap", "/snap/bin/bwrap"];
    bwrapAvailable = candidates.some((c) => existsSync(c));
  } catch {
    bwrapAvailable = false;
  }
  return bwrapAvailable;
}

/**
 * Builds the sandbox plan for a command execution. `platform`/`whichBwrap`
 * are injectable for tests. Windows has no userspace sandbox primitive: the
 * plan scopes TEMP/TMP (and package/git state in strict mode) into `.nexus/tmp`
 * inside the project workspace.
 */
export function planCommandSandbox(options: {
  projectRoot: string;
  mode: CommandSandboxMode;
  platform?: NodeJS.Platform;
  whichBwrap?: () => boolean;
}): SandboxPlan {
  const platform = options.platform ?? process.platform;
  if (options.mode !== "auto" && options.mode !== "strict") {
    return { kind: "none", reason: "sandbox disabled" };
  }
  const projectRoot = path.resolve(options.projectRoot);
  const tempDir = path.join(projectRoot, ".nexus", "tmp");
  if (existsSync(projectRoot)) {
    try { mkdirSync(tempDir, { recursive: true }); } catch { /* best effort */ }
  }
  if (platform === "darwin") {
    const profile = sandboxProfile(projectRoot, tempDir, options.mode);
    return { kind: "macos-exec", argvPrefix: ["sandbox-exec", "-p", profile] };
  }
  if (platform === "linux") {
    const which = options.whichBwrap ?? (() => hasBwrap());
    if (!which()) return { kind: "none", reason: "bwrap not installed" };
    const strictHomeOverlays: string[] = [];
    if (options.mode === "strict" && process.env.HOME) {
      for (const rel of [".ssh", ".gnupg", ".aws", ".kube"]) {
        const candidate = path.join(process.env.HOME, rel);
        if (existsSync(candidate)) strictHomeOverlays.push("--tmpfs", candidate);
      }
    }
    const argvPrefix = [
      "bwrap",
      "--die-with-parent",
      "--new-session",
      "--unshare-pid",
      ...(options.mode === "strict" ? ["--unshare-net"] : []),
      "--ro-bind", "/", "/",
      "--bind", projectRoot, projectRoot,
      "--dev-bind", "/dev", "/dev",
      "--proc", "/proc",
      "--tmpfs", "/tmp",
      "--tmpfs", "/run",
      "--bind", tempDir, tempDir,
      ...strictHomeOverlays,
    ];
    return { kind: "linux-bwrap", argvPrefix };
  }
  if (options.mode === "strict") {
    return {
      kind: "windows-env",
      env: {
        TEMP: tempDir,
        TMP: tempDir,
        TMPDIR: tempDir,
        NPM_CONFIG_TMP: tempDir,
        NPM_CONFIG_CACHE: path.join(tempDir, "npm-cache"),
        PIP_CACHE_DIR: path.join(tempDir, "pip-cache"),
        PYTHONPYCACHEPREFIX: path.join(tempDir, "pycache"),
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    };
  }
  return {
    kind: "windows-env",
    env: {
      TEMP: tempDir,
      TMP: tempDir,
      TMPDIR: tempDir,
      NPM_CONFIG_TMP: tempDir,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
    },
  };
}

/** Env additions for the plan (Windows env scoping; no-op elsewhere). */
export function sandboxEnvAdditions(plan: SandboxPlan): Record<string, string> {
  return plan.kind === "windows-env" ? plan.env : {};
}

/** argv prefix to insert before the shell invocation ([] when unsandboxed). */
export function sandboxArgvPrefix(plan: SandboxPlan): string[] {
  return plan.kind === "macos-exec" || plan.kind === "linux-bwrap" ? plan.argvPrefix : [];
}
