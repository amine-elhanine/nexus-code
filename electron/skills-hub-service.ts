// Skills Hub (Phase 4 — Hermes parity): browse and install shared skills over
// the existing Plugin Marketplace registry + skill-archive extractor.
//
// Two install paths:
//   - catalog install: skills bundled inside a marketplace plugin folder
//     (`<plugin>/skills/<name>/SKILL.md`, or a bundle-root SKILL.md). Only
//     sources already present in the user's marketplace catalog/devRoot can
//     be installed — a renderer can never point this at an arbitrary folder.
//   - URL install: an https:// skill archive (.zip via skill-archive, or a
//     raw .md). Downloads go through the SSRF-safe public fetch guard and are
//     size-capped like plugin bundles.
//
// The hub is read-only over the registry: publishing a skill is just pointing
// the marketplace at a plugin folder (existing `publishLocalPlugin` flow).

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { listMarketplace } from "./plugins-service.js";
import { importSkill, listSkills, normalizeSkillModes, type SkillInfo, type SkillMode } from "./skills-service.js";
import { extractSkillArchive } from "./skill-archive.js";
import { safePublicFetch } from "./net-guard.js";

const MAX_HUB_SKILL_BYTES = 25 * 1024 * 1024;

export interface HubSkillEntry {
  /** Stable id: "<pluginId>:<folder-slug>". */
  id: string;
  name: string;
  description: string;
  pluginId: string;
  pluginName: string;
  version?: string;
  author?: string;
  modes: SkillMode[];
  installed: boolean;
  installedScope?: "global" | "project";
  /** Absolute path of the skill folder inside the plugin bundle (main process only). */
  sourcePath: string;
}

function parseSkillFrontmatter(content: string): { name?: string; description?: string; modes?: SkillMode[] } {
  const match = String(content || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const fields: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = line.match(/^([A-Za-z_-]+)\s*:\s*(.*)$/);
    if (!pair) continue;
    fields[pair[1].trim().toLowerCase()] = pair[2].trim().replace(/^["']|["']$/g, "");
  }
  return {
    name: fields.name || undefined,
    description: fields.description || undefined,
    modes: fields.modes !== undefined ? normalizeSkillModes(fields.modes) : undefined,
  };
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function skillMdExists(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(path.join(dir, "SKILL.md"))).isFile();
  } catch {
    return false;
  }
}

/**
 * Lists skills available from marketplace plugin sources alongside whether
 * each one is already installed in the user's skill libraries.
 */
export async function listHubSkills(projectRoot?: string | null): Promise<HubSkillEntry[]> {
  const root = projectRoot || "";
  let marketplace: Awaited<ReturnType<typeof listMarketplace>> = [];
  try {
    marketplace = await listMarketplace(root || undefined);
  } catch {
    marketplace = [];
  }
  const installed = await listSkills(root || undefined).catch(() => [] as SkillInfo[]);
  const installedByName = new Map(installed.map((skill) => [skill.name.toLowerCase(), skill]));

  const entries: HubSkillEntry[] = [];
  const seen = new Set<string>();
  for (const plugin of marketplace) {
    // Remote https bundles are installed as whole plugins, not enumerated.
    if (!plugin.source || /^https?:\/\//i.test(plugin.source)) continue;
    const pluginDir = path.resolve(plugin.source);
    if (!(await isDirectory(pluginDir))) continue;

    const candidates: Array<{ dir: string; slug: string }> = [];
    const skillsRoot = path.join(pluginDir, "skills");
    let children: import("node:fs").Dirent[] = [];
    try {
      children = (await fs.readdir(skillsRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    } catch {
      children = [];
    }
    for (const child of children) {
      const dir = path.join(skillsRoot, child.name);
      if (await skillMdExists(dir)) candidates.push({ dir, slug: child.name });
    }
    if (!candidates.length && (await skillMdExists(pluginDir))) {
      candidates.push({ dir: pluginDir, slug: path.basename(pluginDir) });
    }

    for (const candidate of candidates) {
      const raw = await fs.readFile(path.join(candidate.dir, "SKILL.md"), "utf8").catch(() => "");
      if (!raw.trim()) continue;
      const meta = parseSkillFrontmatter(raw);
      const name = meta.name || candidate.slug;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const installedSkill = installedByName.get(key);
      entries.push({
        id: `${plugin.id}:${candidate.slug}`,
        name,
        description: meta.description || plugin.description || "",
        pluginId: plugin.id,
        pluginName: plugin.name,
        version: plugin.version || undefined,
        author: plugin.author || undefined,
        modes: meta.modes ?? [],
        installed: Boolean(installedSkill),
        installedScope:
          installedSkill && installedSkill.source !== "system"
            ? (installedSkill.source as "global" | "project")
            : undefined,
        sourcePath: candidate.dir,
      });
    }
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

function isInsideDir(child: string, parent: string): boolean {
  const resolvedChild = path.resolve(child);
  const resolvedParent = path.resolve(parent);
  const childCmp = process.platform === "win32" ? resolvedChild.toLowerCase() : resolvedChild;
  const parentCmp = process.platform === "win32" ? resolvedParent.toLowerCase() : resolvedParent;
  return childCmp.startsWith(`${parentCmp}${path.sep}`);
}

/**
 * Installs a catalog skill into the global or project skills library. The
 * source must belong to a current marketplace listing — never an arbitrary
 * path supplied by the caller.
 */
export async function installHubSkill(
  projectRoot: string | null | undefined,
  input: { hubSkillId: string; scope?: "global" | "project" }
): Promise<SkillInfo> {
  const scope = input.scope === "project" ? "project" : "global";
  const root = projectRoot || "";
  if (scope === "project" && !root) {
    throw new Error("Choose an open project workspace to install a project-scoped skill.");
  }
  const entry = (await listHubSkills(root || null)).find((candidate) => candidate.id === input.hubSkillId);
  if (!entry) {
    throw new Error("Skill not found in the Skills Hub catalog. Refresh the marketplace registry and try again.");
  }
  const listing = (await listMarketplace(root || undefined)).find((plugin) => plugin.id === entry.pluginId);
  if (!listing || !listing.source || /^https?:\/\//i.test(listing.source)) {
    throw new Error("The skill source is not an authorized marketplace bundle.");
  }
  const pluginDir = path.resolve(listing.source);
  if (!isInsideDir(entry.sourcePath, pluginDir) && path.resolve(entry.sourcePath) !== pluginDir) {
    throw new Error("The skill source is not an authorized marketplace bundle.");
  }
  return importSkill(root, entry.sourcePath, scope);
}

async function readResponseBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  const headerLength = Number(response.headers?.get?.("content-length") || 0);
  if (Number.isFinite(headerLength) && headerLength > maxBytes) {
    throw new Error(`Skill archive too large (${headerLength} bytes, max ${Math.round(maxBytes / 1024 / 1024)} MB).`);
  }
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  if (buffer.byteLength > maxBytes) {
    throw new Error(`Skill archive too large (${buffer.byteLength} bytes, max ${Math.round(maxBytes / 1024 / 1024)} MB).`);
  }
  return buffer;
}

/**
 * Installs a skill from an https:// URL: a .zip skill pack (extracted via
 * skill-archive) or a raw markdown skill file. Uses the SSRF-safe public
 * fetch guard so private/intranet hosts are refused.
 */
export async function installHubSkillFromUrl(
  projectRoot: string | null | undefined,
  input: {
    url: string;
    scope?: "global" | "project";
    /** Test seam: replaces the network fetch. */
    fetchImpl?: (url: string, options: { timeoutMs: number }) => Promise<Response>;
  }
): Promise<SkillInfo> {
  const scope = input.scope === "project" ? "project" : "global";
  const root = projectRoot || "";
  if (scope === "project" && !root) {
    throw new Error("Choose an open project workspace to install a project-scoped skill.");
  }
  const rawUrl = String(input.url || "").trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error("Enter a valid https:// URL to a skill archive (.zip) or SKILL.md file.");
  }
  if (parsedUrl.protocol !== "https:") {
    throw new Error("Skills Hub install requires an https:// URL.");
  }

  const fetchImpl = input.fetchImpl ?? ((url: string, options: { timeoutMs: number }) => safePublicFetch(url, { timeoutMs: options.timeoutMs }));
  const response = await fetchImpl(parsedUrl.toString(), { timeoutMs: 30_000 });
  if (!response || !response.ok) {
    throw new Error(`Skill download failed (${response?.status ?? "no response"}).`);
  }
  const buffer = await readResponseBuffer(response, MAX_HUB_SKILL_BYTES);
  if (!buffer.length) throw new Error("Skill download was empty.");

  const looksLikeZip = parsedUrl.pathname.toLowerCase().endsWith(".zip") || (buffer[0] === 0x50 && buffer[1] === 0x4b);
  if (looksLikeZip) {
    const extracted = await extractSkillArchive(buffer);
    try {
      return await importSkill(root, extracted.dir, scope);
    } finally {
      await extracted.cleanup();
    }
  }
  // Raw markdown skill file
  const text = buffer.toString("utf8");
  if (/\.(?:md|markdown|txt)$/i.test(parsedUrl.pathname) || /^---\r?\n/.test(text) || text.trim().startsWith("#")) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-hub-skill-"));
    try {
      const fileName = path.basename(parsedUrl.pathname) || "SKILL.md";
      const tmpFile = path.join(tmpDir, /\.(md|markdown|txt)$/i.test(fileName) ? fileName : "SKILL.md");
      await fs.writeFile(tmpFile, text, "utf8");
      return await importSkill(root, tmpFile, scope);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  throw new Error("Unsupported skill URL: expected a .zip archive or a markdown SKILL.md file.");
}
