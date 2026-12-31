import { normalizeVirtualPath } from "./path-utils.js";

/**
 * Nexus state lives only in `.nexus/`. The DeepAgents stack behind us is also
 * used by other frameworks whose convention is `.deepagents/` — nothing in
 * Nexus creates that folder, but the model sometimes invents it from prior
 * knowledge of that convention. These helpers hard-block every agent write
 * path that could materialize it, pointing the model back to `.nexus/`.
 */
export const LEGACY_STATE_DIR = ".deepagents";

export const LEGACY_STATE_REJECTION =
  "Blocked: do not create or write into `.deepagents/`. Nexus stores project state, skills, and telemetry under `.nexus/` only. Use `.nexus/` (e.g. `.nexus/skills/<name>/SKILL.md`) instead.";

export const PROTECTED_NEXUS_STATE_REJECTION =
  "Blocked: direct file edits to trust-sensitive `.nexus/` configuration directories (`hooks.json`, `verification.json`, `permissions.json`, `package-manager.json`, `plugins/`, `rules/`, `skills/`) are disabled. Use dedicated tools (`learn_skill`) or Nexus Settings.";

const PROTECTED_NEXUS_FILES = new Set([
  ".nexus/hooks.json",
  ".nexus/verification.json",
  ".nexus/permissions.json",
  ".nexus/package-manager.json",
]);

const PROTECTED_NEXUS_PREFIXES = [
  ".nexus/plugins/",
  ".nexus/rules/",
  ".nexus/skills/",
];

function normalizedRelStatePath(rawPath: string, projectRoot?: string): string {
  const normalized = (projectRoot ? normalizeVirtualPath(rawPath, projectRoot) : String(rawPath || ""))
    .replace(/\\/g, "/")
    .trim();
  return normalized.replace(/^[a-z]:\//i, "").replace(/^\/+/, "").toLowerCase();
}

/** True when the requested virtual path points at (or into) `.deepagents/`. */
export function isLegacyStatePath(rawPath: string, projectRoot?: string): boolean {
  const stripped = normalizedRelStatePath(rawPath, projectRoot);
  return stripped === LEGACY_STATE_DIR || stripped.startsWith(`${LEGACY_STATE_DIR}/`);
}

/**
 * True when the requested path targets a trust-sensitive `.nexus/` executable
 * config, plugin, rule, or skill directory that must not be silently mutated
 * by untrusted/prompt-injected file edits.
 */
export function isProtectedNexusStatePath(rawPath: string, projectRoot?: string): boolean {
  const stripped = normalizedRelStatePath(rawPath, projectRoot);
  if (PROTECTED_NEXUS_FILES.has(stripped)) return true;
  for (const prefix of PROTECTED_NEXUS_PREFIXES) {
    const dir = prefix.slice(0, -1);
    if (stripped === dir || stripped.startsWith(prefix)) return true;
  }
  return false;
}

const PROTECTED_INSTRUCTION_FILES = new Set([
  "agents.md",
  "claude.md",
  "soul.md",
  ".nexus/memory.md",
  ".nexus/soul.md",
]);

/**
 * True when a path targets an agent instruction/identity file (AGENTS.md,
 * CLAUDE.md, SOUL.md, .nexus/MEMORY.md, .nexus/skills/**) that should always
 * require explicit user confirmation before edits (prompt-injection defense).
 */
export function isProtectedInstructionPath(rawPath: string, projectRoot?: string): boolean {
  const stripped = normalizedRelStatePath(rawPath, projectRoot);
  if (PROTECTED_INSTRUCTION_FILES.has(stripped)) return true;
  if (stripped === ".nexus/skills" || stripped.startsWith(".nexus/skills/")) return true;
  return false;
}

export function getBlockedStatePathReason(rawPath: string, projectRoot?: string): string | null {
  if (isLegacyStatePath(rawPath, projectRoot)) return LEGACY_STATE_REJECTION;
  if (isProtectedNexusStatePath(rawPath, projectRoot)) return PROTECTED_NEXUS_STATE_REJECTION;
  return null;
}

/**
 * Wrap an agent backend's mutating methods so any attempt to write into
 * `.deepagents/` fails with an explanatory error instead of touching disk.
 * Deleting inside `.deepagents` stays allowed: removing legacy leftovers is fine.
 */
export function guardAgainstLegacyStateDir(backend: any, projectRoot?: string): void {
  if (!backend || typeof backend !== "object") return;
  for (const action of ["write", "edit"] as const) {
    const original = backend[action]?.bind(backend);
    if (typeof original !== "function") continue;
    backend[action] = async (filePath: string, ...rest: any[]) => {
      if (isLegacyStatePath(filePath, projectRoot)) throw new Error(LEGACY_STATE_REJECTION);
      return original(filePath, ...rest);
    };
  }
}
