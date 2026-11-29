import { mkdirScratch } from "./helpers/scratch.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  substituteCommandPlaceholders,
  expandSlashCommand,
  discoverCustomCommands,
} from "../dist-electron/custom-commands-service.js";

test("placeholders: {{input}} and $ARGUMENTS both expand", () => {
  assert.equal(substituteCommandPlaceholders("Do it to: {{input}}", { input: "the auth module" }), "Do it to: the auth module");
  assert.equal(substituteCommandPlaceholders("Input: $ARGUMENTS", { input: "PR 42" }), "Input: PR 42");
  // Missing input degrades to an empty string, never the literal placeholder.
  assert.equal(substituteCommandPlaceholders("Input: $ARGUMENTS", {}), "Input:");
  assert.equal(substituteCommandPlaceholders("Review {{activeFile}}", { activeFile: "src/app.ts" }), "Review src/app.ts");
});

test("expandSlashCommand: installed plugin command expands with input", async () => {
  const tmp = await mkdirScratch("nexus-cmd-");
  try {
    const cmdDir = path.join(tmp, ".nexus", "plugins", "code-review", "commands");
    await fs.mkdir(cmdDir, { recursive: true });
    await fs.writeFile(
      path.join(cmdDir, "code-review.md"),
      "---\nname: Code Review\n---\nRun code review on: {{input}}"
    );
    const expanded = await expandSlashCommand("/code-review PR 42", tmp);
    assert.ok(expanded.includes("Run code review on: PR 42"), "should expand to the plugin command template");
    assert.ok(!expanded.includes("{{input}}"), "placeholder must not survive expansion");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("expandSlashCommand: builtin command with {{input}}", async () => {
  const expanded = await expandSlashCommand("/tdd write a stack");
  assert.ok(expanded.includes("TDD"), "should expand to the TDD template");
  assert.ok(expanded.includes("write a stack"), "input injected at {{input}}");
});

test("expandSlashCommand: no input expands to the bare template", async () => {
  const expanded = await expandSlashCommand("/quality-gate");
  assert.ok(expanded.length > 20, "template body present");
  assert.ok(!expanded.includes("{{input}}") && !expanded.includes("$ARGUMENTS"), "no placeholder survives");
});

test("expandSlashCommand: unknown command passes through untouched", async () => {
  const req = "/definitely-not-a-real-command fix the thing";
  assert.equal(await expandSlashCommand(req), req);
});

test("expandSlashCommand: plain text and non-command slashes pass through", async () => {
  assert.equal(await expandSlashCommand("fix the auth bug"), "fix the auth bug");
  assert.equal(await expandSlashCommand("100 / 2 = ?"), "100 / 2 = ?");
  assert.equal(await expandSlashCommand("see /usr/bin/env for details"), "see /usr/bin/env for details");
});

test("expandSlashCommand: multiline input is captured in full", async () => {
  const expanded = await expandSlashCommand("/tdd first line\nsecond line");
  assert.ok(expanded.includes("first line"), "first input line present");
  assert.ok(expanded.includes("second line"), "second input line present");
});

test("evaluation project-command cases expand in their declared assistant scope", async (t) => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const evalCases = JSON.parse(await fs.readFile(path.join(repoRoot, "evals", "cases.json"), "utf8"));
  const commandCases = evalCases.filter((item) => item.requireCommandExpansion);
  assert.deepEqual(commandCases.map((item) => item.id).sort(), [
    "code-project-command-expansion",
    "code-project-command-log-prefix",
    "code-project-command-slugify",
    "home-project-command-expansion",
    "home-project-command-standup",
  ]);

  for (const benchmark of commandCases) {
    const projectRoot = await mkdirScratch("nexus-command-eval-");
    t.after(async () => fs.rm(projectRoot, { recursive: true, force: true }));
    for (const [relative, content] of Object.entries(benchmark.files)) {
      const target = path.join(projectRoot, relative);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, "utf8");
    }
    const scope = benchmark.taskKind === "general" ? "home" : "code";
    const expanded = await expandSlashCommand(benchmark.request, projectRoot, scope);
    assert.ok(!expanded.startsWith("/"), `${benchmark.id} must resolve its project command`);
    assert.ok(!expanded.includes("{{input}}"), `${benchmark.id} must substitute command input`);
    assert.match(expanded, /eval\.test\.mjs|service-facts\.md/);
    const wrongScope = scope === "home" ? "code" : "home";
    assert.equal(await expandSlashCommand(benchmark.request, projectRoot, wrongScope), benchmark.request, "project command must stay scoped to its declared mode");
  }
});

test("command scoping keeps Code-only commands out of Home & Notebook", async () => {
  const codeOnly = [
    "/plan", "/auto", "/ask", "/full", "/review", "/test", "/refactor",
    "/docs", "/security", "/checkpoint", "/tdd", "/quality-gate",
    "/build-fix", "/test-coverage", "/architect",
  ];
  const homeOnly = ["/research", "/report", "/slides", "/visual", "/quiz"];

  const homeCommands = (await discoverCustomCommands(undefined, "home")).map((c) => c.command);
  const codeCommands = (await discoverCustomCommands(undefined, "code")).map((c) => c.command);
  const notebookCommands = (await discoverCustomCommands(undefined, "notebook")).map((c) => c.command);

  for (const cmd of codeOnly) {
    assert.ok(!homeCommands.includes(cmd), `Home must not expose Code-only command ${cmd}`);
    assert.ok(!notebookCommands.includes(cmd), `Notebook must not expose Code-only command ${cmd}`);
    assert.ok(codeCommands.includes(cmd), `Code must expose ${cmd}`);
  }
  for (const cmd of homeOnly) {
    assert.ok(homeCommands.includes(cmd), `Home must expose ${cmd}`);
    assert.ok(!codeCommands.includes(cmd), `Code must not expose Home-only command ${cmd}`);
    assert.ok(!notebookCommands.includes(cmd), `Notebook must not expose Home-only command ${cmd}`);
  }
  assert.ok(homeCommands.includes("/goal") && homeCommands.includes("/learn"));
  assert.ok(codeCommands.includes("/goal") && codeCommands.includes("/learn"));
  assert.ok(notebookCommands.includes("/goal") && notebookCommands.includes("/learn"));

  assert.equal(await expandSlashCommand("/tdd stack", undefined, "home"), "/tdd stack");
  assert.equal(await expandSlashCommand("/review auth.ts", undefined, "home"), "/review auth.ts");

  const homeResearch = await expandSlashCommand("/research AI trends", undefined, "home");
  assert.ok(homeResearch.includes("AI trends") && !homeResearch.startsWith("/research"));
  assert.equal(await expandSlashCommand("/research AI trends", undefined, "code"), "/research AI trends");
});
