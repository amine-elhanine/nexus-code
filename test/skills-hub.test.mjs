import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";

const scratch = await mkdirScratch("nexus-skills-hub-");
process.env.APPDATA = path.join(scratch, "appdata");
process.env.NEXUS_GLOBAL_SKILLS_DIR = path.join(scratch, "global-skills");
process.env.NEXUS_GLOBAL_PLUGINS_DIR = path.join(scratch, "global-plugins");

const {
  listHubSkills,
  installHubSkill,
  installHubSkillFromUrl,
} = await import("../dist-electron/skills-hub-service.js");
const { savePluginRegistryConfig } = await import("../dist-electron/store.js");
const { listSkills } = await import("../dist-electron/skills-service.js");
const JSZip = (await import("jszip")).default;

const pluginDir = path.join(scratch, "hub-plugin");
const projectRoot = path.join(scratch, "repo");

async function writeSkill(dir, body) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), body, "utf8");
}

await fs.mkdir(projectRoot, { recursive: true });
await fs.mkdir(pluginDir, { recursive: true });
await fs.writeFile(
  path.join(pluginDir, "manifest.json"),
  JSON.stringify({ id: "team-hub", name: "Team Hub", version: "2.1.0", author: "Ops", description: "Shared team playbooks" }),
  "utf8"
);
await writeSkill(
  path.join(pluginDir, "skills", "release-notes"),
  "---\nname: release-notes\ndescription: Draft release notes from merged PRs\nmodes: home, code\n---\n\n# Release Notes\n\n1. Collect PR titles.\n2. Summarize changes."
);
await writeSkill(
  path.join(pluginDir, "skills", "electron-verify"),
  "---\nname: electron-verify\ndescription: Verify Electron IPC wiring before shipping\nmodes: code\n---\n\n# Electron Verify\n\n1. Run npm run check.\n2. Run unit tests."
);
await savePluginRegistryConfig({
  developerCatalog: [
    { id: "team-hub", name: "Team Hub", source: pluginDir, version: "2.1.0", author: "Ops", description: "Shared team playbooks", capabilities: ["skills"] },
  ],
});

test("1. listHubSkills enumerates skills bundled in marketplace plugin sources", async () => {
  const entries = await listHubSkills(projectRoot);
  const names = entries.map((e) => e.name).sort();
  assert.deepEqual(names, ["electron-verify", "release-notes"]);
  const notes = entries.find((e) => e.name === "release-notes");
  assert.ok(notes);
  assert.equal(notes.pluginId, "team-hub");
  assert.equal(notes.pluginName, "Team Hub");
  assert.equal(notes.version, "2.1.0");
  assert.equal(notes.author, "Ops");
  assert.deepEqual(notes.modes, ["home", "code"]);
  assert.equal(notes.installed, false);
  assert.ok(notes.id.startsWith("team-hub:"));
});

test("2. installHubSkill installs into global and project scopes and tracks installed state", async () => {
  const entries = await listHubSkills(projectRoot);
  const notes = entries.find((e) => e.name === "release-notes");
  const verify = entries.find((e) => e.name === "electron-verify");

  const installedGlobal = await installHubSkill(projectRoot, { hubSkillId: notes.id, scope: "global" });
  assert.equal(installedGlobal.name, "release-notes");
  assert.equal(installedGlobal.source, "global");
  assert.deepEqual(installedGlobal.modes, ["home", "code"]);

  const installedProject = await installHubSkill(projectRoot, { hubSkillId: verify.id, scope: "project" });
  assert.equal(installedProject.name, "electron-verify");
  assert.equal(installedProject.source, "project");
  assert.deepEqual(installedProject.modes, ["code"]);

  const discovered = await listSkills(projectRoot);
  assert.ok(discovered.find((s) => s.name === "release-notes" && s.source === "global"));
  assert.ok(discovered.find((s) => s.name === "electron-verify" && s.source === "project"));

  // Re-listing now marks both as installed with their scopes
  const after = await listHubSkills(projectRoot);
  const notesAfter = after.find((e) => e.name === "release-notes");
  const verifyAfter = after.find((e) => e.name === "electron-verify");
  assert.equal(notesAfter.installed, true);
  assert.equal(notesAfter.installedScope, "global");
  assert.equal(verifyAfter.installed, true);
  assert.equal(verifyAfter.installedScope, "project");

  // Non-code-only skill cannot be project scoped (skills-service contract)
  await assert.rejects(() => installHubSkill(projectRoot, { hubSkillId: notes.id, scope: "project" }), /Code-mode-only/);

  // Unknown id is rejected
  await assert.rejects(() => installHubSkill(projectRoot, { hubSkillId: "nope:missing" }), /not found in the Skills Hub/);
});

test("3. installHubSkillFromUrl extracts a zip skill pack and imports it", async () => {
  const zip = new JSZip();
  zip.file("hub-url-skill/SKILL.md", "---\nname: url-pack-skill\ndescription: Installed from a shared zip archive\nmodes: home\n---\n\n# URL Pack\n\n1. Follow the archived steps.");
  zip.file("hub-url-skill/scripts/helper.txt", "helper resource");
  const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });

  const result = await installHubSkillFromUrl(projectRoot, {
    url: "https://example.com/packs/url-pack-skill.zip",
    scope: "global",
    fetchImpl: async () => new Response(zipBuffer, { status: 200 }),
  });
  assert.equal(result.name, "url-pack-skill");
  assert.equal(result.source, "global");
  const discovered = (await listSkills(projectRoot)).find((s) => s.name === "url-pack-skill");
  assert.ok(discovered);
  assert.equal(discovered.status, undefined);
  const raw = await fs.readFile(discovered.path, "utf8");
  assert.match(raw, /Follow the archived steps/);
});

test("4. installHubSkillFromUrl supports raw markdown URLs and rejects invalid/scheme/size cases", async () => {
  const md = "---\nname: raw-md-skill\ndescription: Installed from a raw markdown URL\n---\n\n# Raw Skill\n\n1. Do the thing.";
  const result = await installHubSkillFromUrl(projectRoot, {
    url: "https://example.com/skills/raw-md-skill.md",
    scope: "global",
    fetchImpl: async () => new Response(md, { status: 200 }),
  });
  assert.equal(result.name, "raw-md-skill");
  assert.ok((await listSkills(projectRoot)).find((s) => s.name === "raw-md-skill"));

  await assert.rejects(
    () => installHubSkillFromUrl(projectRoot, { url: "http://insecure.example.com/skill.zip", fetchImpl: async () => new Response("") }),
    /requires an https:\/\/ URL/
  );
  await assert.rejects(
    () => installHubSkillFromUrl(projectRoot, { url: "not a url", fetchImpl: async () => new Response("") }),
    /valid https:\/\/ URL/
  );
  await assert.rejects(
    () => installHubSkillFromUrl(projectRoot, { url: "https://example.com/missing.zip", fetchImpl: async () => new Response("", { status: 404 }) }),
    /Skill download failed \(404\)/
  );
  await assert.rejects(
    () => installHubSkillFromUrl(projectRoot, { url: "https://example.com/weird.bin", fetchImpl: async () => new Response(Buffer.from([1, 2, 3, 4, 5, 6])) }),
    /Unsupported skill URL/
  );
  await assert.rejects(
    () =>
      installHubSkillFromUrl(projectRoot, {
        url: "https://example.com/too-big.zip",
        fetchImpl: async () =>
          ({
            ok: true,
            status: 200,
            headers: { get: (name) => (String(name).toLowerCase() === "content-length" ? String(30 * 1024 * 1024) : null) },
            arrayBuffer: async () => new ArrayBuffer(0),
          }),
      }),
    /too large/
  );
});

test.after(async () => {
  await fs.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
});
