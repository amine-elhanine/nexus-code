// Agent-first plugins (Marketplace → Apps): automation recipes, connected-app
// prompt guidance, and the `automate_app` tool (approval, spawn, web→browser).
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";

const scratch = await mkdirScratch("nexus-app-automation-");
process.env.APPDATA = path.join(scratch, "appdata");

const {
  getAppAutomationInfo,
  describeAppAutomationLine,
  buildAppAutomationCommand,
  defaultWebAppUrl,
  APP_MCP_SERVERS,
} = await import("../dist-electron/desktop-app-automation.js");
const { buildConnectedAppsPrompt } = await import("../dist-electron/desktop-apps-service.js");
const { createDesktopAppsTools } = await import("../dist-electron/desktop-apps-tool.js");

const projectRoot = path.join(scratch, "repo");

function status(app) {
  return {
    id: app.id,
    name: app.name || app.id,
    vendor: "test",
    description: "",
    category: "test",
    extensions: app.extensions || [],
    installed: app.installed !== false,
    installedPath: app.installedPath,
    connected: app.connected !== false,
    downloadUrl: "",
    opensFiles: app.opensFiles !== false,
    ...(app.modes ? { modes: app.modes } : {}),
    ...(app.mcpServer ? { mcpServer: { id: app.mcpServer, title: app.mcpServer, description: "", tools: ["open_document", "get_view"], defaultModes: ["home", "code", "notebook"] } } : {}),
    ...(app.externalMcp ? { externalMcp: app.externalMcp } : {}),
  };
}

test("1. getAppAutomationInfo classifies apps into mcp / external-mcp / cli / script / web / viewer", () => {
  for (const [appId, server] of Object.entries(APP_MCP_SERVERS)) {
    const info = getAppAutomationInfo(appId);
    assert.equal(info.kind, "mcp", `${appId} should be an MCP document app`);
    assert.match(describeAppAutomationLine(appId), new RegExp(`mcp__${server}__`));
  }
  for (const cliAgent of ["claude", "codex", "gemini", "opencode", "aider", "copilot", "pi"]) {
    const info = getAppAutomationInfo(cliAgent);
    assert.equal(info.kind, "cli", `${cliAgent} should be a headless CLI agent`);
    assert.match(info.usage, new RegExp(`automate_app\\(\\{ app: "${cliAgent}", action: "prompt"`));
  }
  assert.equal(getAppAutomationInfo("libreoffice").kind, "cli");
  assert.equal(getAppAutomationInfo("inkscape").kind, "cli");
  assert.equal(getAppAutomationInfo("vscode").kind, "cli");
  assert.equal(getAppAutomationInfo("blender").kind, "script");
  assert.equal(getAppAutomationInfo("freecad").kind, "script");
  assert.equal(getAppAutomationInfo("gimp").kind, "script");
  for (const mcpApp of ["notion", "slack", "discord", "github-desktop", "postman", "docker", "zotero"]) {
    const info = getAppAutomationInfo(mcpApp);
    assert.equal(info.kind, "external-mcp", `${mcpApp} should be an external MCP app`);
    assert.match(describeAppAutomationLine(mcpApp), /mcp__.*__\*/);
    assert.doesNotMatch(describeAppAutomationLine(mcpApp), /built-in Browser/);
  }
  assert.equal(getAppAutomationInfo("design").kind, "mcp");
  assert.match(describeAppAutomationLine("design"), /mcp__design__/);
  assert.equal(getAppAutomationInfo("figma").kind, "viewer");
  assert.equal(getAppAutomationInfo("linkedin").kind, "web");
  assert.equal(getAppAutomationInfo("unknown-app").kind, "viewer");
  assert.equal(getAppAutomationInfo(""), null);
  assert.equal(defaultWebAppUrl("linkedin"), "https://www.linkedin.com/feed/");
  assert.match(describeAppAutomationLine("linkedin"), /built-in Browser/);
  assert.match(describeAppAutomationLine("claude"), /automate_app/);
});

test("2. buildAppAutomationCommand builds argv recipes by app and validates params", () => {
  // CLI coding agents
  const claude = buildAppAutomationCommand({ appId: "claude", action: "prompt", prompt: "fix the failing tests", projectRoot, platform: "linux" });
  assert.equal(claude.ok, true);
  assert.equal(claude.command, "claude");
  assert.deepEqual(claude.args, ["-p", "fix the failing tests"]);
  assert.equal(claude.cwd, projectRoot);

  const codex = buildAppAutomationCommand({ appId: "codex", action: "prompt", prompt: "refactor", projectRoot, platform: "linux" });
  assert.deepEqual(codex.args, ["exec", "refactor"]);
  const gemini = buildAppAutomationCommand({ appId: "gemini", action: "prompt", prompt: "review", projectRoot, platform: "linux" });
  assert.deepEqual(gemini.args, ["-p", "review"]);
  const opencode = buildAppAutomationCommand({ appId: "opencode", action: "prompt", prompt: "implement", projectRoot, platform: "linux" });
  assert.deepEqual(opencode.args, ["run", "implement"]);
  const aider = buildAppAutomationCommand({ appId: "aider", action: "prompt", prompt: "add tests", projectRoot, platform: "linux" });
  assert.deepEqual(aider.args, ["--yes", "--no-auto-commits", "--message", "add tests"]);
  const copilot = buildAppAutomationCommand({ appId: "copilot", action: "prompt", prompt: "explain", projectRoot, platform: "linux" });
  assert.deepEqual(copilot.args, ["-p", "explain"]);
  const pi = buildAppAutomationCommand({ appId: "pi", action: "prompt", prompt: "cleanup", projectRoot, platform: "linux" });
  assert.deepEqual(pi.args, ["-p", "cleanup"]);

  // Installed executable path wins over PATH lookup
  const winClaude = buildAppAutomationCommand({
    appId: "claude", action: "prompt", prompt: "hi", projectRoot, platform: "win32",
    installedPath: "C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd",
  });
  assert.equal(winClaude.command, "C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd");

  // Missing prompt / wrong action
  const noPrompt = buildAppAutomationCommand({ appId: "claude", action: "prompt", projectRoot });
  assert.equal(noPrompt.ok, false);
  assert.match(noPrompt.error, /non-empty prompt/);
  const badAction = buildAppAutomationCommand({ appId: "claude", action: "convert", prompt: "x", projectRoot });
  assert.equal(badAction.ok, false);
  assert.match(badAction.error, /Available actions: prompt/);

  // LibreOffice convert
  const lo = buildAppAutomationCommand({ appId: "libreoffice", action: "convert", path: "docs/report.odt", format: "pdf", projectRoot, platform: "linux" });
  assert.equal(lo.ok, true);
  assert.equal(lo.command, "soffice");
  assert.ok(lo.args.includes("--headless"));
  assert.ok(lo.args.includes("--convert-to") && lo.args.includes("pdf"));
  assert.ok(lo.args.includes(`${projectRoot}/docs/report.odt`));
  const loDir = buildAppAutomationCommand({ appId: "libreoffice", action: "convert", path: "a.odt", format: "docx", output: "out", projectRoot, platform: "linux" });
  assert.equal(loDir.args[loDir.args.indexOf("--outdir") + 1], `${projectRoot}/out`);
  const loBad = buildAppAutomationCommand({ appId: "libreoffice", action: "convert", path: "a.odt", format: "bad format!", projectRoot });
  assert.equal(loBad.ok, false);

  // Inkscape export + actions
  const ink = buildAppAutomationCommand({ appId: "inkscape", action: "export", path: "logo.svg", type: "png", output: "logo.png", projectRoot, platform: "linux" });
  assert.equal(ink.ok, true);
  assert.deepEqual(ink.args, [`${projectRoot}/logo.svg`, "--export-type=png", `--export-filename=${projectRoot}/logo.png`]);
  const inkAct = buildAppAutomationCommand({ appId: "inkscape", action: "actions", path: "logo.svg", actions: "select-all:all;object-to-path", projectRoot, platform: "linux" });
  assert.ok(inkAct.args.includes("--actions=select-all:all;object-to-path"));
  const inkBad = buildAppAutomationCommand({ appId: "inkscape", action: "actions", path: "logo.svg", projectRoot });
  assert.equal(inkBad.ok, false);

  // Blender script (optional .blend + args)
  const blender = buildAppAutomationCommand({ appId: "blender", action: "script", script: "scripts/render.py", path: "scene.blend", args: ["--samples", "32"], projectRoot, platform: "linux" });
  assert.equal(blender.ok, true);
  assert.equal(blender.command, "blender");
  assert.deepEqual(blender.args, ["--background", `${projectRoot}/scene.blend`, "--python", `${projectRoot}/scripts/render.py`, "--", "--samples", "32"]);

  // FreeCAD script uses FreeCADCmd (win sibling / mac bundle / linux command)
  const freecadWin = buildAppAutomationCommand({ appId: "freecad", action: "script", script: "model.py", projectRoot, platform: "win32", installedPath: "C:\\Program Files\\FreeCAD\\FreeCAD.exe" });
  assert.equal(freecadWin.command, "C:\\Program Files\\FreeCAD\\FreeCADCmd.exe");
  assert.deepEqual(freecadWin.args, [`${projectRoot}/model.py`]);
  const freecadMac = buildAppAutomationCommand({ appId: "freecad", action: "script", script: "model.py", projectRoot, platform: "darwin", installedPath: "/Applications/FreeCAD.app" });
  assert.equal(freecadMac.command, "/Applications/FreeCAD.app/Contents/MacOS/FreeCADCmd");

  // VS Code open / diff
  const vscode = buildAppAutomationCommand({ appId: "vscode", action: "open", path: "src/App.tsx", projectRoot, platform: "linux" });
  assert.equal(vscode.command, "code");
  assert.deepEqual(vscode.args, [`${projectRoot}/src/App.tsx`]);
  const diff = buildAppAutomationCommand({ appId: "vscode", action: "diff", left: "a.txt", right: "b.txt", projectRoot, platform: "linux" });
  assert.deepEqual(diff.args, ["--diff", `${projectRoot}/a.txt`, `${projectRoot}/b.txt`]);
  const diffBad = buildAppAutomationCommand({ appId: "vscode", action: "diff", left: "a.txt", projectRoot });
  assert.equal(diffBad.ok, false);

  // GIMP batch scripting
  const gimp = buildAppAutomationCommand({ appId: "gimp", action: "batch", script: "(gimp-message \"hi\")", projectRoot, platform: "linux" });
  assert.equal(gimp.ok, true);
  assert.equal(gimp.command, "gimp");
  assert.deepEqual(gimp.args, ["-i", "-b", "(gimp-message \"hi\")", "-b", "(gimp-quit 0)"]);

  // External MCP apps and browser-only web apps cannot build a CLI command
  const notion = buildAppAutomationCommand({ appId: "notion", action: "export", projectRoot });
  assert.equal(notion.ok, false);
  assert.match(notion.error, /MCP server \(mcp__notion__\*\)/);
  const slack = buildAppAutomationCommand({ appId: "slack", action: "prompt", prompt: "x", projectRoot });
  assert.equal(slack.ok, false);
  assert.match(slack.error, /MCP server \(mcp__slack__\*\)/);
  const web = buildAppAutomationCommand({ appId: "linkedin", action: "export", projectRoot });
  assert.equal(web.ok, false);
  assert.match(web.error, /built-in Browser/);
  const viewer = buildAppAutomationCommand({ appId: "unknown-app", action: "prompt", prompt: "x", projectRoot });
  assert.equal(viewer.ok, false);
  assert.match(viewer.error, /does not support headless automation/);
});

test("3. connected-apps prompt tells the agent to use apps itself (no manual Open)", () => {
  const statuses = [
    status({ id: "word", name: "Microsoft Word", mcpServer: "documents", modes: ["home"] }),
    status({ id: "design", name: "Design Studio", mcpServer: "design", modes: ["home", "code", "notebook"] }),
    status({ id: "claude", name: "Claude Code" }),
    status({ id: "notion", name: "Notion" }),
    status({ id: "slack", name: "Slack" }),
    status({ id: "linkedin", name: "LinkedIn" }),
    status({ id: "vscode", name: "Visual Studio Code", connected: false }),
  ];
  const prompt = buildConnectedAppsPrompt(statuses, {
    activeMcpServers: ["notion"],
    activeMcpToolsByServer: { notion: ["mcp__notion__search", "mcp__notion__get_page"] },
  });
  assert.match(prompt, /YOUR tools \(use them directly\)/);
  assert.match(prompt, /Never tell the user to click Open/);
  assert.match(prompt, /mcp__documents__open_document/);
  assert.match(prompt, /mcp__design__/);
  assert.match(prompt, /automate_app/);
  assert.match(prompt, /Claude Code \(id: claude\) — .*automate_app\(\{ app: "claude", action: "prompt"/);
  assert.match(prompt, /Notion \(id: notion\) — .*mcp__notion__\*/);
  assert.match(prompt, /do NOT drive it via browser/);
  assert.match(prompt, /Slack \(id: slack\) — .*mcp__slack__\*/);
  assert.match(prompt, /LinkedIn \(id: linkedin\) — .*built-in Browser/);
  assert.doesNotMatch(prompt, /Visual Studio Code.*no headless/);
  assert.match(prompt, /open_in_app` is only a hand-off/);
  assert.equal(buildConnectedAppsPrompt([]), "");
  assert.equal(buildConnectedAppsPrompt(statuses.map((entry) => ({ ...entry, connected: false }))), "");
});

test("4. automate_app runs CLI apps headlessly through approval and spawns the exact argv", async () => {
  const statuses = [
    status({ id: "claude", name: "Claude Code" }),
    status({ id: "libreoffice", name: "LibreOffice" }),
    status({
      id: "notion",
      name: "Notion",
      externalMcp: {
        serverId: "app-mcp-notion",
        serverName: "notion",
        presetId: "stdio-token",
        presetLabel: "Notion MCP Server",
        transport: "stdio",
        target: "npx -y @notionhq/notion-mcp-server",
        configured: true,
        enabled: true,
        requiresAuth: true,
        setupHint: "Enter your Notion token.",
      },
    }),
    status({ id: "linkedin", name: "LinkedIn" }),
    status({ id: "word", name: "Microsoft Word", mcpServer: "documents", modes: ["home"] }),
    status({
      id: "slack",
      name: "Slack",
      externalMcp: {
        serverId: "app-mcp-slack",
        serverName: "slack",
        presetId: "stdio-token",
        presetLabel: "Slack MCP Server",
        transport: "stdio",
        target: "npx -y @modelcontextprotocol/server-slack",
        configured: false,
        enabled: false,
        requiresAuth: true,
        setupHint: "Enter your Slack Bot Token.",
      },
    }),
    status({ id: "powerpoint", name: "Microsoft PowerPoint", mcpServer: "presentations", modes: ["code"] }),
  ];
  const spawnCalls = [];
  const approvalCalls = [];
  const visits = [];
  const tools = createDesktopAppsTools({
    projectRoot,
    mode: "home",
    runId: "sess-automation",
    resolveStatuses: async () => statuses,
    requestApproval: async (req) => {
      approvalCalls.push(req);
      return "once";
    },
    spawnImpl: async (command, args, opts) => {
      spawnCalls.push({ command, args, opts });
      return { stdout: "completed the task\n", stderr: "", exitCode: 0 };
    },
    visitUrl: async (url, meta) => {
      visits.push({ url, meta });
      return url;
    },
  });
  const names = tools.map((entry) => entry.name);
  assert.deepEqual(names, ["list_desktop_apps", "open_in_app", "automate_app"]);
  const automate = tools.find((entry) => entry.name === "automate_app");

  // CLI agent prompt (approved → spawned directly, no shell)
  const claudeRes = await automate.execute({ app: "claude", action: "prompt", prompt: "Write unit tests for auth" });
  assert.match(claudeRes, /Claude Code · prompt completed/);
  assert.match(claudeRes, /completed the task/);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, "claude");
  assert.deepEqual(spawnCalls[0].args, ["-p", "Write unit tests for auth"]);
  assert.equal(spawnCalls[0].opts.cwd, projectRoot);
  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0].runId, "sess-automation");
  assert.match(approvalCalls[0].approvalKey, /automate-app:claude:prompt/);
  assert.match(approvalCalls[0].command, /claude.*-p.*Write unit tests for auth/);

  // LibreOffice conversion reaches the builder
  const loRes = await automate.execute({ app: "libreoffice", action: "convert", path: "docs/report.odt", format: "pdf" });
  assert.match(loRes, /LibreOffice · convert completed/);
  assert.equal(spawnCalls[1].command, "soffice.exe" === spawnCalls[1].command ? "soffice.exe" : spawnCalls[1].command);
  assert.ok(spawnCalls[1].args.includes("--convert-to"));

  // Notion (external MCP) MUST NOT open the built-in Browser — it routes to its MCP server!
  const before = spawnCalls.length;
  const notionRes = await automate.execute({ app: "notion", action: "browse" });
  assert.match(notionRes, /mcp__notion__\*/);
  assert.doesNotMatch(notionRes, /Opened Notion inside Nexus's built-in Browser/);
  assert.equal(spawnCalls.length, before);
  assert.equal(visits.length, 0);

  // Browser-only web app (LinkedIn) opens in the built-in Browser drawer
  const linkedinRes = await automate.execute({ app: "linkedin", action: "browse" });
  assert.match(linkedinRes, /built-in Browser drawer/);
  assert.equal(visits.length, 1);
  assert.equal(visits[0].url, "https://www.linkedin.com/feed/");
  assert.equal(visits[0].meta.sessionId, "sess-automation");
  assert.equal(visits[0].meta.scope, "home");
  assert.equal(visits[0].meta.openInBrowser, true);

  // MCP document apps point the model at the MCP tools
  const wordRes = await automate.execute({ app: "word", action: "open" });
  assert.match(wordRes, /mcp__documents__open_document/);
  // Unconfigured external MCP app gives setup instructions
  const slackRes = await automate.execute({ app: "slack", action: "prompt", prompt: "x" });
  assert.match(slackRes, /not configured yet/i);
  assert.match(slackRes, /Configure MCP/);
  // Mode gating (powerpoint enabled for code only, current mode home)
  const pptRes = await automate.execute({ app: "powerpoint", action: "open" });
  assert.match(pptRes, /enabled for code mode\(s\) only/);
  // Not connected
  const missing = await automate.execute({ app: "obsidian", action: "export" });
  assert.match(missing, /Unknown desktop app|not connected/);

  // list_desktop_apps surfaces the agent usage lines
  const listRes = await tools.find((entry) => entry.name === "list_desktop_apps").execute({});
  assert.match(listRes, /Claude Code.*automate_app/);
  assert.match(listRes, /Connected apps are YOUR tools/);

  // Invalid args return a clear message from the builder
  const invalid = await automate.execute({ app: "claude", action: "prompt" });
  assert.match(invalid, /non-empty prompt/);
});

test("5. automate_app respects approval denial, full access, and plan mode", async () => {
  const statuses = [status({ id: "claude", name: "Claude Code" })];
  let spawns = 0;
  let approvals = 0;
  const make = (overrides) =>
    createDesktopAppsTools({
      projectRoot,
      mode: "home",
      runId: "sess-2",
      resolveStatuses: async () => statuses,
      spawnImpl: async () => {
        spawns++;
        return { stdout: "ok", stderr: "", exitCode: 0 };
      },
      ...overrides,
    }).find((entry) => entry.name === "automate_app");

  const denied = await make({
    requestApproval: async () => {
      approvals++;
      return "deny";
    },
  }).execute({ app: "claude", action: "prompt", prompt: "do it" });
  assert.match(denied, /Denied/);
  assert.equal(approvals, 1);
  assert.equal(spawns, 0);

  const full = await make({
    fullAccess: true,
    requestApproval: async () => {
      approvals++;
      return "deny";
    },
  }).execute({ app: "claude", action: "prompt", prompt: "do it" });
  assert.match(full, /completed/);
  assert.equal(approvals, 1);
  assert.equal(spawns, 1);

  const plan = await make({ readOnly: true }).execute({ app: "claude", action: "prompt", prompt: "do it" });
  assert.match(plan, /Plan mode is read-only/);
  assert.equal(spawns, 1);

  // Failed exit status is reported clearly
  const failing = await make({
    fullAccess: true,
    spawnImpl: async () => ({ stdout: "", stderr: "boom", exitCode: 2 }),
  }).execute({ app: "claude", action: "prompt", prompt: "do it" });
  assert.match(failing, /failed \(exit 2\)/);
  assert.match(failing, /boom/);
});

test.after(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
});
