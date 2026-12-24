import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";

const scratch = await mkdirScratch("nexus-migration-");
process.env.APPDATA = path.join(scratch, "appdata");
process.env.NEXUS_GLOBAL_SKILLS_DIR = path.join(scratch, "global-skills");
process.env.NEXUS_GLOBAL_PLUGINS_DIR = path.join(scratch, "global-plugins");

const { scanMigration, applyMigration } = await import("../dist-electron/migration-service.js");
const { getHomeMemory, listMcpServers, listProviders, getPluginRegistryConfig } = await import("../dist-electron/store.js");
const { listSkills } = await import("../dist-electron/skills-service.js");

const homeDir = path.join(scratch, "home");
const projectRoot = path.join(scratch, "repo");

async function writeFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

// ── Fixtures ────────────────────────────────────────────────────────────────
// Claude Code
await writeFile(path.join(homeDir, ".claude", "CLAUDE.md"), "# Global rules\nAlways prefer small commits.");
await writeFile(path.join(projectRoot, "CLAUDE.md"), "Project rules: use pnpm for installs.");
await writeFile(
  path.join(homeDir, ".claude", "skills", "brief-writer", "SKILL.md"),
  "---\nname: brief-writer\ndescription: Write short executive briefs\n---\n\n# Brief Writer\n\n1. Keep it under one page."
);
await writeFile(
  path.join(projectRoot, ".claude", "skills", "local-helper", "SKILL.md"),
  "---\nname: local-helper\ndescription: Helper for this repository\n---\n\n# Local Helper\n\n1. Run repo checks."
);
await writeFile(path.join(homeDir, ".claude", "commands", "ship.md"), "Ship the release and tag it.");
await writeFile(path.join(projectRoot, ".claude", "commands", "review.md"), "Review the staged diff carefully.");
await writeFile(
  path.join(projectRoot, ".mcp.json"),
  JSON.stringify({ mcpServers: { files: { command: "npx", args: ["-y", "mcp-files"] } } })
);
await writeFile(
  path.join(homeDir, ".claude.json"),
  JSON.stringify({
    mcpServers: { remote: { url: "https://mcp.example.com/mcp", type: "sse" } },
    projects: {
      [projectRoot]: { mcpServers: { "proj-mcp": { command: "node", args: ["s.js"], env: { TOKEN: "tok" } } } },
    },
  })
);
await writeFile(path.join(homeDir, ".claude", "MEMORY.md"), "- User prefers morning deploys\n- Works in a monorepo");
await writeFile(
  path.join(homeDir, ".claude", "settings.json"),
  JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-test-key-1234567890", ANTHROPIC_BASE_URL: "https://api.anthropic.com" } })
);

// Cursor
await writeFile(path.join(projectRoot, ".cursorrules"), "Always use tabs for indentation.");
await writeFile(path.join(projectRoot, ".cursor", "rules", "style.mdc"), "Prefer functional components.");
await writeFile(
  path.join(projectRoot, ".cursor", "mcp.json"),
  JSON.stringify({ mcpServers: { "cursor-srv": { command: "docker", args: ["run", "img"] } } })
);

// Codex CLI
await writeFile(path.join(homeDir, ".codex", "AGENTS.md"), "Global Codex instructions: keep answers terse.");
await writeFile(path.join(homeDir, ".codex", "prompts", "refactor.md"), "Refactor the target module safely.");
await writeFile(path.join(homeDir, ".codex", "memory.md"), "- Prefers concise commit messages");
await writeFile(
  path.join(homeDir, ".codex", "config.toml"),
  [
    "[mcp_servers.codex-docs]",
    'command = "npx"',
    'args = ["-y", "@example/docs-mcp"]',
    'env = { API_TOKEN = "abc" }',
    "",
    "[model_providers.custom]",
    'api_key = "sk-codex-test-key-123456"',
    'base_url = "https://llm.example.com/v1"',
  ].join("\n")
);

// OpenClaw
await writeFile(
  path.join(homeDir, ".openclaw", "config.json"),
  JSON.stringify({
    mcpServers: { claw: { url: "https://claw.example.com/sse", type: "sse" } },
    instructions: "Be helpful and direct.",
    apiKeys: { OPENAI_API_KEY: "sk-openclaw-test-123456" },
  })
);
await writeFile(
  path.join(homeDir, ".openclaw", "skills", "claw-skill", "SKILL.md"),
  "---\nname: claw-skill\ndescription: A skill from OpenClaw\n---\n\n# Claw Skill\n\n1. Do the claw workflow."
);
await writeFile(path.join(homeDir, ".openclaw", "commands", "daily.md"), "Run the daily standup summary.");
await writeFile(path.join(homeDir, ".openclaw", "rules", "house.md"), "House rule: never force push.");
await writeFile(path.join(homeDir, ".openclaw", "memory.md"), "- Likes bullet summaries");
await writeFile(path.join(projectRoot, ".openclaw", "rules", "proj.md"), "Project OpenClaw rule.");

test("1. scanMigration detects all four sources without leaking secret values", async () => {
  const scan = await scanMigration({ projectRoot, homeDir });
  assert.equal(scan.homeDir, path.resolve(homeDir));
  assert.equal(scan.projectRoot, path.resolve(projectRoot));
  assert.equal(scan.sources.length, 4);
  for (const source of scan.sources) {
    assert.equal(source.detected, true, `${source.source} should be detected`);
  }
  const serialized = JSON.stringify(scan);
  assert.ok(!serialized.includes("sk-ant-test-key"), "Claude key value must never appear in scan output");
  assert.ok(!serialized.includes("sk-codex-test-key"), "Codex key value must never appear");
  assert.ok(!serialized.includes("sk-openclaw-test-key"), "OpenClaw key value must never appear");
  assert.ok(!serialized.includes(projectRoot), "filesystem paths must not be sent to the renderer");

  const claude = scan.sources.find((s) => s.source === "claude");
  const kinds = new Set(claude.items.map((item) => item.kind));
  for (const kind of ["instructions", "skills", "commands", "mcp", "memory", "provider-keys"]) {
    assert.ok(kinds.has(kind), `claude scan includes ${kind}`);
  }
  const claudeMcp = claude.items.filter((item) => item.kind === "mcp");
  assert.deepEqual(new Set(claudeMcp.map((item) => item.label)), new Set(["MCP server: files", "MCP server: remote", "MCP server: proj-mcp"]));
  assert.equal(claude.items.find((item) => item.id === "claude:provider-keys").selectedByDefault, false);

  const codex = scan.sources.find((s) => s.source === "codex");
  const codexMcp = codex.items.find((item) => item.kind === "mcp");
  assert.match(codexMcp.detail, /stdio: npx -y @example\/docs-mcp/);
  const cursor = scan.sources.find((s) => s.source === "cursor");
  assert.ok(cursor.items.some((item) => item.label === "Project .cursorrules"));
  const openclaw = scan.sources.find((s) => s.source === "openclaw");
  assert.ok(openclaw.items.some((item) => item.id === "openclaw:mcp:claw"));
  assert.ok(openclaw.items.some((item) => item.label === "Skill: claw-skill"));
});

test("2. applyMigration imports Claude rules, skills, commands, MCP, memory — keys stay opt-in", async () => {
  const result = await applyMigration({ projectRoot, homeDir, source: "claude" });
  assert.equal(result.mcpAdded, 3);
  assert.ok(result.memoryAdded >= 2, "memory notes imported into Home memory");
  assert.equal(result.keysAdded, 0);
  assert.ok(result.skipped.some((entry) => entry.id === "claude:provider-keys" && /opt-in/.test(entry.reason)));
  assert.equal((await listProviders()).filter((p) => p.provider === "anthropic" && p.apiKey).length, 0, "no key imported without opt-in");

  // Global instructions appended to ~/.nexus/AGENTS.md
  const globalAgents = await fs.readFile(path.join(homeDir, ".nexus", "AGENTS.md"), "utf8");
  assert.match(globalAgents, /Always prefer small commits/);
  // Project instructions/rules imported into .nexus/rules/
  const rules = await fs.readdir(path.join(projectRoot, ".nexus", "rules"));
  assert.ok(rules.includes("imported-claude-claude.md"));
  // Commands imported into .nexus/commands/
  const commands = await fs.readdir(path.join(projectRoot, ".nexus", "commands"));
  assert.ok(commands.includes("ship.md") && commands.includes("review.md"));
  // Skills imported into global + project libraries
  const skills = await listSkills(projectRoot);
  assert.ok(skills.find((s) => s.name === "brief-writer" && s.source === "global"));
  assert.ok(skills.find((s) => s.name === "local-helper" && s.source === "project"));
  // MCP servers registered in the store
  const servers = await listMcpServers();
  assert.deepEqual(new Set(servers.map((s) => s.name)), new Set(["files", "remote", "proj-mcp"]));
  const remote = servers.find((s) => s.name === "remote");
  assert.equal(remote.transport, "sse");
  assert.equal(remote.url, "https://mcp.example.com/mcp");
  const projMcp = servers.find((s) => s.name === "proj-mcp");
  assert.deepEqual(projMcp.env, { TOKEN: "tok" });
  // Memory imported into Home memory
  const homeMemory = await getHomeMemory();
  assert.match(homeMemory, /User prefers morning deploys/);
  assert.match(homeMemory, /Works in a monorepo/);

  // Re-running skips existing destinations/items instead of duplicating
  const again = await applyMigration({ projectRoot, homeDir, source: "claude" });
  assert.equal(again.mcpAdded, 0);
  assert.ok(again.skipped.some((entry) => /already exists|already imported|already present/.test(entry.reason)));

  // Provider keys import only when explicitly opted in
  const keysOnly = await applyMigration({ projectRoot, homeDir, source: "claude", itemIds: ["claude:provider-keys"], importKeys: true });
  assert.equal(keysOnly.keysAdded, 1);
  const providers = await listProviders();
  const anthropic = providers.find((p) => p.provider === "anthropic" && p.apiKey === "sk-ant-test-key-1234567890");
  assert.ok(anthropic, "key imported into a new Anthropic provider");
  assert.equal(anthropic.baseUrl, "https://api.anthropic.com");
  assert.ok(anthropic.models.includes("claude-sonnet-4-5") || anthropic.models.length > 0, "catalog models seeded");
  // A second import does not create a duplicate provider
  const keysAgain = await applyMigration({ projectRoot, homeDir, source: "claude", itemIds: ["claude:provider-keys"], importKeys: true });
  assert.equal(keysAgain.keysAdded, 0);
});

test("3. applyMigration imports Cursor rules and MCP servers", async () => {
  const result = await applyMigration({ projectRoot, homeDir, source: "cursor" });
  assert.equal(result.mcpAdded, 1);
  const ruleFiles = await fs.readdir(path.join(projectRoot, ".nexus", "rules"));
  assert.ok(ruleFiles.includes("imported-cursor-cursorrules.md"));
  assert.ok(ruleFiles.includes("imported-cursor-style.md"));
  const rulesContent = await fs.readFile(path.join(projectRoot, ".nexus", "rules", "imported-cursor-cursorrules.md"), "utf8");
  assert.match(rulesContent, /Always use tabs/);
  assert.match(rulesContent, /<!-- Imported from Cursor/);
  assert.ok((await listMcpServers()).some((s) => s.name === "cursor-srv"));
});

test("4. applyMigration imports Codex TOML MCP servers, prompts, memory, and opt-in provider keys", async () => {
  const result = await applyMigration({ projectRoot, homeDir, source: "codex", importKeys: true });
  assert.equal(result.mcpAdded, 1);
  assert.equal(result.keysAdded, 1);
  assert.ok(result.memoryAdded >= 1);
  const codexMcp = (await listMcpServers()).find((s) => s.name === "codex-docs");
  assert.ok(codexMcp);
  assert.equal(codexMcp.command, "npx");
  assert.deepEqual(codexMcp.args, ["-y", "@example/docs-mcp"]);
  assert.deepEqual(codexMcp.env, { API_TOKEN: "abc" });
  assert.ok((await fs.readdir(path.join(projectRoot, ".nexus", "commands"))).includes("refactor.md"));
  const globalAgents = await fs.readFile(path.join(homeDir, ".nexus", "AGENTS.md"), "utf8");
  assert.match(globalAgents, /Global Codex instructions/);
  const codexProvider = (await listProviders()).find((p) => p.apiKey === "sk-codex-test-key-123456");
  assert.ok(codexProvider);
  assert.equal(codexProvider.provider, "openai");
  assert.equal(codexProvider.baseUrl, "https://llm.example.com/v1");
  assert.match(await getHomeMemory(), /Prefers concise commit messages/);
});

test("5. applyMigration imports OpenClaw assets and honors itemIds selection", async () => {
  // Explicitly select only the OpenClaw skill item
  const skillOnly = await applyMigration({
    projectRoot,
    homeDir,
    source: "openclaw",
    itemIds: ["openclaw:skills:global-claw-skill"],
  });
  assert.equal(skillOnly.imported.length, 1);
  assert.match(skillOnly.imported[0].destination, /skill "claw-skill"/);
  assert.equal(skillOnly.mcpAdded, 0);
  assert.equal(skillOnly.memoryAdded, 0);
  assert.ok((await listSkills(projectRoot)).some((s) => s.name === "claw-skill" && s.source === "global"));

  // Full default import
  const full = await applyMigration({ projectRoot, homeDir, source: "openclaw" });
  assert.equal(full.mcpAdded, 1);
  assert.ok(full.memoryAdded >= 1);
  assert.ok(full.imported.some((entry) => /\.nexus\/commands\/daily\.md/.test(entry.destination)));
  assert.ok(full.imported.some((entry) => /AGENTS\.md/.test(entry.destination)));
  assert.ok(full.imported.some((entry) => /imported-openclaw-proj\.md/.test(entry.destination)));
  assert.ok(full.skipped.some((entry) => entry.id === "openclaw:provider-keys"));
  const claw = (await listMcpServers()).find((s) => s.name === "claw");
  assert.ok(claw);
  assert.equal(claw.transport, "sse");
  assert.equal(claw.url, "https://claw.example.com/sse");
  const globalAgents = await fs.readFile(path.join(homeDir, ".nexus", "AGENTS.md"), "utf8");
  assert.match(globalAgents, /Be helpful and direct/);
  assert.match(globalAgents, /House rule: never force push/);
  assert.match(await getHomeMemory(), /Likes bullet summaries/);
});

test("6. applyMigration rejects unknown sources and requires a project for project-scoped items", async () => {
  await assert.rejects(() => applyMigration({ projectRoot, homeDir, source: "bogus" }), /Unknown migration source/);
  // Without a project, commands/rules are skipped with a clear reason, not thrown
  const result = await applyMigration({ projectRoot: "", homeDir, source: "claude", itemIds: ["claude:commands:project-review", "claude:instructions:project-claude-md"] });
  assert.equal(result.imported.length, 0);
  assert.ok(result.skipped.every((entry) => /requires an open project workspace|can only be imported/.test(entry.reason)));
});

test.after(async () => {
  await fs.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
});
