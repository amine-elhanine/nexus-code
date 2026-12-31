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

import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { listMarketplace } from "./plugins-service.js";
import { globalSkillsDir, importSkill, listSkills, normalizeSkillModes, projectSkillsDir, type SkillInfo, type SkillMode } from "./skills-service.js";
import { extractSkillArchive } from "./skill-archive.js";
import { safePublicFetch } from "./net-guard.js";
import { scanUntrustedMarkdown, type SecurityScanResult } from "./skill-security.js";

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
    force?: boolean;
    /** Test seam: replaces the network fetch. */
    fetchImpl?: (url: string, options: { timeoutMs: number }) => Promise<Response>;
  }
): Promise<SkillInfo & { scan?: SecurityScanResult }> {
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

  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  const recordLock = async (skill: SkillInfo, scanSeverity: string) => {
    try {
      const targetRoot = scope === "global" ? globalSkillsDir() : projectSkillsDir(root);
      const lockPath = path.join(targetRoot, "skills-lock.json");
      let lock: Record<string, unknown> = {};
      try { lock = JSON.parse(await fs.readFile(lockPath, "utf8")); } catch { lock = {}; }
      lock[skill.name] = { source: parsedUrl.toString(), sha256, installedAt: new Date().toISOString(), scanSeverity };
      await fs.mkdir(targetRoot, { recursive: true });
      await fs.writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
    } catch { /* lockfile is best-effort */ }
  };

  const looksLikeZip = parsedUrl.pathname.toLowerCase().endsWith(".zip") || (buffer[0] === 0x50 && buffer[1] === 0x4b);
  if (looksLikeZip) {
    const extracted = await extractSkillArchive(buffer);
    try {
      const findSkillEntry = async (dir: string): Promise<string | null> => {
        const direct = path.join(dir, "SKILL.md");
        if (await fs.stat(direct).then((s) => s.isFile()).catch(() => false)) return direct;
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const e of entries) {
          if (e.isDirectory()) {
            const nested = path.join(dir, e.name, "SKILL.md");
            if (await fs.stat(nested).then((s) => s.isFile()).catch(() => false)) return nested;
          }
        }
        const mdFile = entries.find((e) => e.isFile() && /\.(?:md|markdown)$/i.test(e.name));
        return mdFile ? path.join(dir, mdFile.name) : null;
      };
      const entryFile = await findSkillEntry(extracted.dir);
      const skillMd = entryFile ? await fs.readFile(entryFile, "utf8").catch(() => "") : "";
      const scan = scanUntrustedMarkdown(skillMd, parsedUrl.toString());
      if (scan.severity === "block" && !input.force) {
        throw new Error(`Skill blocked by security scan: ${scan.findings.map((f) => f.message).join(" | ")}`);
      }
      if (entryFile && scan.sanitized !== skillMd) {
        await fs.writeFile(entryFile, scan.sanitized, "utf8");
      }
      const installed = await importSkill(root, extracted.dir, scope);
      await recordLock(installed, scan.severity);
      return { ...installed, scan };
    } finally {
      await extracted.cleanup();
    }
  }
  // Raw markdown skill file
  const text = buffer.toString("utf8");
  if (/\.(?:md|markdown|txt)$/i.test(parsedUrl.pathname) || /^---\r?\n/.test(text) || text.trim().startsWith("#")) {
    const scan = scanUntrustedMarkdown(text, parsedUrl.toString());
    if (scan.severity === "block" && !input.force) {
      throw new Error(`Skill blocked by security scan: ${scan.findings.map((f) => f.message).join(" | ")}`);
    }
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-hub-skill-"));
    try {
      const fileName = path.basename(parsedUrl.pathname) || "SKILL.md";
      const tmpFile = path.join(tmpDir, /\.(md|markdown|txt)$/i.test(fileName) ? fileName : "SKILL.md");
      await fs.writeFile(tmpFile, scan.sanitized, "utf8");
      const installed = await importSkill(root, tmpFile, scope);
      await recordLock(installed, scan.severity);
      return { ...installed, scan };
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  throw new Error("Unsupported skill URL: expected a .zip archive or a markdown SKILL.md file.");
}

export interface RemoteHubSkillResult {
  id: string;
  name: string;
  description: string;
  version?: string;
  author?: string;
  sourceUrl: string;
  registryUrl: string;
}

/**
 * Search remote JSON skill registries (e.g. agentskills.io-compatible feeds)
 * through the SSRF-safe public fetch guard.
 */
export async function searchRemoteHubSkills(
  query: string,
  options: {
    registryUrls?: string[];
    fetchImpl?: (url: string, options: { timeoutMs: number }) => Promise<Response>;
  } = {},
): Promise<RemoteHubSkillResult[]> {
  const needle = String(query || "").trim().toLowerCase();
  const urls = options.registryUrls?.length
    ? options.registryUrls
    : ["https://raw.githubusercontent.com/amine-elhanine/nexus-code/main/registry.json"];
  const fetchImpl = options.fetchImpl ?? ((url: string, opts: { timeoutMs: number }) => safePublicFetch(url, { timeoutMs: opts.timeoutMs }));
  const out: RemoteHubSkillResult[] = [];
  for (const regUrl of urls) {
    try {
      const res = await fetchImpl(regUrl, { timeoutMs: 10_000 });
      if (!res?.ok) continue;
      const json = (await res.json()) as { plugins?: any[]; skills?: any[] } | any[];
      const items = Array.isArray(json) ? json : [...(json.skills || []), ...(json.plugins || [])];
      for (const item of items) {
        const name = String(item?.name || item?.id || "").trim();
        const desc = String(item?.description || "").trim();
        const sourceUrl = String(item?.source || item?.url || "").trim();
        if (!name || !/^https:\/\//i.test(sourceUrl)) continue;
        if (needle && !name.toLowerCase().includes(needle) && !desc.toLowerCase().includes(needle)) continue;
        out.push({
          id: String(item?.id || name),
          name,
          description: desc,
          version: item?.version ? String(item.version) : undefined,
          author: item?.author ? String(item.author) : undefined,
          sourceUrl,
          registryUrl: regUrl,
        });
      }
    } catch { /* skip unreachable registry */ }
  }
  return out.slice(0, 50);
}
