// Multi-profile isolation (Phase 8 — Hermes `hermes profile` parity).
// Pure filesystem module over `baseUserData` with zero dependency on store.ts
// (avoids circular imports). `"default"` maps to `baseUserData` directly so
// existing installations require zero migration. Named profiles live under
// `<baseUserData>/profiles/<slug>/` with their own state, memory, skills,
// channels, and scheduled jobs.

import { promises as fs, existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type ProfileInfo = {
  id: string;
  name: string;
  description?: string;
  createdAt: string;
};

export type ProfilesRegistry = {
  activeProfile: string;
  profiles: ProfileInfo[];
};

const REGISTRY_FILE = "profiles.json";

function slugifyProfileId(raw: string): string {
  const slug = String(raw || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug;
}

function defaultRegistry(): ProfilesRegistry {
  return {
    activeProfile: "default",
    profiles: [{ id: "default", name: "Default", description: "Primary Nexus workspace profile", createdAt: new Date(0).toISOString() }],
  };
}

export function profilesRegistryPath(baseUserData: string): string {
  return path.join(path.resolve(baseUserData), REGISTRY_FILE);
}

export function profileDirFor(baseUserData: string, profileId: string): string {
  const base = path.resolve(baseUserData);
  const slug = slugifyProfileId(profileId);
  if (!slug || slug === "default") return base;
  return path.join(base, "profiles", slug);
}

/** Synchronous profile directory resolver (safe for store.ts `statePath()`). */
export function resolveActiveProfileDir(baseUserData: string): string {
  const base = path.resolve(baseUserData);
  const envProfile = slugifyProfileId(process.env.NEXUS_PROFILE || "");
  if (envProfile) return profileDirFor(base, envProfile);
  try {
    const regPath = profilesRegistryPath(base);
    if (!existsSync(regPath)) return base;
    const raw = JSON.parse(readFileSync(regPath, "utf8")) as Partial<ProfilesRegistry>;
    const active = slugifyProfileId(String(raw.activeProfile || "default"));
    return profileDirFor(base, active || "default");
  } catch {
    return base;
  }
}

export async function listProfiles(baseUserData: string): Promise<ProfilesRegistry> {
  const regPath = profilesRegistryPath(baseUserData);
  try {
    const raw = JSON.parse(await fs.readFile(regPath, "utf8")) as Partial<ProfilesRegistry>;
    const profiles = Array.isArray(raw.profiles) && raw.profiles.length > 0
      ? raw.profiles.filter((p) => p && typeof p.id === "string" && typeof p.name === "string")
      : defaultRegistry().profiles;
    if (!profiles.some((p) => p.id === "default")) {
      profiles.unshift(defaultRegistry().profiles[0]);
    }
    const active = profiles.some((p) => p.id === raw.activeProfile) ? String(raw.activeProfile) : "default";
    return { activeProfile: active, profiles };
  } catch {
    return defaultRegistry();
  }
}

async function saveRegistry(baseUserData: string, registry: ProfilesRegistry): Promise<void> {
  const regPath = profilesRegistryPath(baseUserData);
  await fs.mkdir(path.dirname(regPath), { recursive: true });
  await fs.writeFile(regPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
}

export async function createProfile(
  baseUserData: string,
  input: { name: string; id?: string; description?: string },
): Promise<ProfileInfo> {
  const name = String(input.name || "").trim();
  if (!name) throw new Error("Profile name is required.");
  const id = slugifyProfileId(input.id || name);
  if (!id || id === "default") throw new Error(`Invalid profile id "${input.id || name}".`);
  const reg = await listProfiles(baseUserData);
  if (reg.profiles.some((p) => p.id === id)) {
    throw new Error(`Profile "${id}" already exists.`);
  }
  const info: ProfileInfo = {
    id,
    name: name.slice(0, 64),
    ...(input.description?.trim() ? { description: input.description.trim().slice(0, 200) } : {}),
    createdAt: new Date().toISOString(),
  };
  await fs.mkdir(profileDirFor(baseUserData, id), { recursive: true });
  reg.profiles.push(info);
  await saveRegistry(baseUserData, reg);
  return info;
}

export async function switchProfile(baseUserData: string, profileId: string): Promise<ProfilesRegistry> {
  const id = slugifyProfileId(profileId) || "default";
  const reg = await listProfiles(baseUserData);
  if (!reg.profiles.some((p) => p.id === id)) {
    throw new Error(`Profile "${id}" not found.`);
  }
  reg.activeProfile = id;
  await fs.mkdir(profileDirFor(baseUserData, id), { recursive: true });
  await saveRegistry(baseUserData, reg);
  return reg;
}

export async function deleteProfile(baseUserData: string, profileId: string): Promise<boolean> {
  const id = slugifyProfileId(profileId);
  if (!id || id === "default") throw new Error("Cannot delete the default profile.");
  const reg = await listProfiles(baseUserData);
  if (reg.activeProfile === id) throw new Error("Cannot delete the currently active profile. Switch profiles first.");
  const next = reg.profiles.filter((p) => p.id !== id);
  if (next.length === reg.profiles.length) return false;
  reg.profiles = next;
  await saveRegistry(baseUserData, reg);
  await fs.rm(profileDirFor(baseUserData, id), { recursive: true, force: true }).catch(() => undefined);
  return true;
}
