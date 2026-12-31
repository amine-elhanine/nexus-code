// Desktop app connectors (Marketplace → Apps): detection, open commands,
// Obsidian vault helpers, and prompt context.
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { mkdirScratch } from "./helpers/scratch.mjs";
import {
  DESKTOP_APPS,
  appInstallCommand,
  buildConnectedAppsPrompt,
  buildDesktopOpenCommand,
  detectDesktopAppPath,
  detectObsidianVaults,
  expandCandidatePath,
  findAppIdForFile,
  getDesktopAppDefinition,
  listDesktopAppsStatus,
  listObsidianNotes,
  obsidianConfigFile,
  readObsidianNote,
  resolveDesktopAppId,
  searchObsidianNotes,
  writeObsidianNote,
} from "../dist-electron/desktop-apps-service.js";

let passed = 0;
let failed = 0;

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`  ✓ ${name}`);
      passed++;
    })
    .catch((error) => {
      console.error(`  ✗ ${name}`);
      console.error(error);
      failed++;
    });
}

await test("catalog defines the supported desktop apps and resolves aliases", () => {
  const ids = DESKTOP_APPS.map((app) => app.id);
  for (const expected of [
    "word",
    "excel",
    "powerpoint",
    "obsidian",
    "notion",
    "vscode",
    "zotero",
    "libreoffice",
    "pdf",
    "linkedin",
    "freecad",
    "blender",
    "gimp",
    "inkscape",
    "design",
    "slack",
    "discord",
    "github-desktop",
    "docker",
    "postman",
    "claude",
    "codex",
    "pi",
    "dsh",
    "gemini",
    "opencode",
    "aider",
    "copilot",
  ]) {
    assert.ok(ids.includes(expected), `missing ${expected}`);
  }
  assert.ok(!ids.includes("figma"), "external figma plugin should be removed");
  assert.equal(resolveDesktopAppId("powerpoint"), "powerpoint");
  assert.equal(resolveDesktopAppId("Design Studio"), "design");
  assert.equal(resolveDesktopAppId("PPT"), "powerpoint");
  assert.equal(resolveDesktopAppId("Microsoft Word"), "word");
  assert.equal(resolveDesktopAppId("Obsidian"), "obsidian");
  assert.equal(resolveDesktopAppId("Acrobat"), "pdf");
  assert.equal(resolveDesktopAppId("LinkedIn"), "linkedin");
  assert.equal(resolveDesktopAppId("FreeCAD"), "freecad");
  assert.equal(resolveDesktopAppId("Claude Code"), "claude");
  assert.equal(resolveDesktopAppId("OpenAI Codex"), "codex");
  assert.equal(resolveDesktopAppId("pi coding agent"), "pi");
  assert.equal(resolveDesktopAppId("DSH"), "dsh");
  assert.equal(resolveDesktopAppId("Gemini CLI"), "gemini");
  assert.equal(resolveDesktopAppId("OpenCode"), "opencode");
  assert.equal(resolveDesktopAppId("GitHub Copilot CLI"), "copilot");
  assert.equal(resolveDesktopAppId("nope"), null);
  assert.equal(resolveDesktopAppId(undefined), null);
});

await test("expandCandidatePath expands Windows env vars and skips missing vars", () => {
  const env = { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" };
  const expanded = expandCandidatePath("%ProgramFiles%/Microsoft Office/root/Office16/WINWORD.EXE", env, "win32");
  assert.equal(expanded.toLowerCase(), "c:\\program files\\microsoft office\\root\\office16\\winword.exe");
  assert.equal(expandCandidatePath("%MISSING_VAR%/x.exe", env, "win32"), null);
  assert.equal(expandCandidatePath("~/Applications/Obsidian.app", { HOME: "/home/user" }, "linux"), "/home/user/Applications/Obsidian.app");
});

await test("Windows detection finds Office via candidate paths", async () => {
  const def = getDesktopAppDefinition("word");
  const env = { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" };
  const expected = path.win32.normalize("C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE");
  const exists = (candidate) => path.win32.normalize(candidate).toLowerCase() === expected.toLowerCase();
  const found = await detectDesktopAppPath(def, { platform: "win32", env, exists });
  assert.equal(found.toLowerCase(), expected.toLowerCase());
});

await test("Windows detection falls back to App Paths registry", async () => {
  const def = getDesktopAppDefinition("excel");
  const env = { ProgramFiles: "C:\\PF" };
  const registryPath = "C:\\Custom\\Office\\EXCEL.EXE";
  let queried = 0;
  const found = await detectDesktopAppPath(def, {
    platform: "win32",
    env,
    exists: (candidate) => path.win32.normalize(candidate).toLowerCase() === path.win32.normalize(registryPath).toLowerCase(),
    readRegistry: async (key) => {
      queried++;
      if (/EXCEL\.EXE$/i.test(key)) return `"${registryPath}"`;
      return null;
    },
  });
  assert.equal(found.toLowerCase(), path.win32.normalize(registryPath).toLowerCase());
  assert.ok(queried > 0, "registry should have been queried");
});

await test("macOS detection checks app bundles and Linux resolves PATH commands", async () => {
  const ppt = getDesktopAppDefinition("powerpoint");
  const macPath = "/Applications/Microsoft PowerPoint.app";
  const macFound = await detectDesktopAppPath(ppt, {
    platform: "darwin",
    env: { HOME: "/Users/tester" },
    exists: (candidate) => candidate === macPath,
  });
  assert.equal(macFound, macPath);

  const obsidian = getDesktopAppDefinition("obsidian");
  const linuxFound = await detectDesktopAppPath(obsidian, {
    platform: "linux",
    env: { HOME: "/home/tester", PATH: "/usr/local/bin:/usr/bin" },
    exists: (candidate) => candidate === "/usr/bin/obsidian",
  });
  assert.equal(linuxFound, "/usr/bin/obsidian");
});

await test("listDesktopAppsStatus combines detection, connections and install commands", async () => {
  const env = { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" };
  const wordPath = path.win32.normalize("C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE");
  const exists = (candidate) => path.win32.normalize(candidate).toLowerCase() === wordPath.toLowerCase();
  const statuses = await listDesktopAppsStatus({
    platform: "win32",
    env,
    exists,
    connected: {
      word: { connected: true, connectedAt: "2026-12-23T00:00:00.000Z" },
      excel: { connected: true },
    },
  });
  const word = statuses.find((app) => app.id === "word");
  const excel = statuses.find((app) => app.id === "excel");
  const obsidian = statuses.find((app) => app.id === "obsidian");
  assert.equal(word.installed, true);
  assert.equal(word.connected, true);
  assert.equal(word.connectedAt, "2026-12-23T00:00:00.000Z");
  assert.equal(excel.installed, false);
  assert.equal(excel.connected, false, "not installed → cannot be connected");
  assert.ok(obsidian.installCommand.includes("winget install --id Obsidian.Obsidian"), obsidian.installCommand);
  assert.equal(appInstallCommand(getDesktopAppDefinition("obsidian"), "darwin"), "brew install --cask obsidian");
  assert.deepEqual(obsidian.vaults, [], "vault list is present for Obsidian");

  // Web apps and built-in workspaces are available even without a local install,
  // and can be connected immediately.
  const linkedin = statuses.find((app) => app.id === "linkedin");
  const pdf = statuses.find((app) => app.id === "pdf");
  assert.equal(linkedin.installed, true, "LinkedIn web app is always available");
  assert.equal(pdf.installed, true, "PDF workspace is built in");
  assert.equal(pdf.mcpServer?.id, "pdf");
  assert.ok(pdf.mcpServer.tools.includes("mcp__pdf__search") || pdf.mcpServer.tools.includes("search"));

  const webConnected = await listDesktopAppsStatus({
    platform: "win32",
    env,
    exists: () => false,
    connected: { linkedin: { connected: true }, pdf: { connected: true } },
  });
  assert.equal(webConnected.find((app) => app.id === "linkedin").connected, true);
  assert.equal(webConnected.find((app) => app.id === "pdf").connected, true);

  // CLI agents use explicit install commands rather than winget/brew.
  const claude = getDesktopAppDefinition("claude");
  assert.equal(appInstallCommand(claude, "win32"), "npm install -g @anthropic-ai/claude-code");
  assert.equal(appInstallCommand(claude, "darwin"), "npm install -g @anthropic-ai/claude-code");
  assert.equal(claude.launchInTerminal, true);
  assert.equal(claude.category, "AI Agents");
});

await test("findAppIdForFile matches only connected apps that open the extension", () => {
  const statuses = [
    { id: "word", installed: true, connected: true, opensFiles: true, extensions: [".docx", ".doc"] },
    { id: "powerpoint", installed: true, connected: false, opensFiles: true, extensions: [".pptx"] },
  ];
  assert.equal(findAppIdForFile(statuses, "/tmp/report.docx"), "word");
  assert.equal(findAppIdForFile(statuses, "/tmp/deck.pptx"), null, "powerpoint is not connected");
  assert.equal(findAppIdForFile(statuses, "/tmp/data.bin"), null);
});

await test("buildDesktopOpenCommand builds spawn / external commands", () => {
  const word = getDesktopAppDefinition("word");
  const wordCmd = buildDesktopOpenCommand(word, "C:\\Office\\WINWORD.EXE", { path: "C:\\docs\\report.docx" }, "win32");
  assert.equal(wordCmd.kind, "spawn");
  assert.equal(wordCmd.command, "C:\\Office\\WINWORD.EXE");
  assert.equal(wordCmd.args[0], path.resolve("C:\\docs\\report.docx"));

  const macCmd = buildDesktopOpenCommand(word, "/Applications/Microsoft Word.app", { path: "/tmp/a.docx" }, "darwin");
  assert.equal(macCmd.kind, "spawn");
  assert.equal(macCmd.command, "open");
  assert.deepEqual(macCmd.args, ["-a", "/Applications/Microsoft Word.app", path.resolve("/tmp/a.docx")]);

  const obsidian = getDesktopAppDefinition("obsidian");
  const obsCmd = buildDesktopOpenCommand(obsidian, "C:\\Obsidian\\Obsidian.exe", { path: "/tmp/note.md" }, "win32");
  assert.equal(obsCmd.kind, "external");
  assert.ok(obsCmd.url.startsWith("obsidian://open?path="));

  const urlCmd = buildDesktopOpenCommand(word, "C:\\Office\\WINWORD.EXE", { url: "https://example.com" }, "win32");
  assert.equal(urlCmd.kind, "external");
  assert.equal(urlCmd.url, "https://example.com");

  // Web app launches its URL when no local app is detected.
  const linkedin = getDesktopAppDefinition("linkedin");
  const linkedinCmd = buildDesktopOpenCommand(linkedin, "", {}, "win32");
  assert.equal(linkedinCmd.kind, "external");
  assert.equal(linkedinCmd.url, "https://www.linkedin.com/feed/");

  // Built-in PDF opens via the OS handler when no PDF app is installed, and via
  // the detected viewer when one is available.
  const pdf = getDesktopAppDefinition("pdf");
  const pdfDefault = buildDesktopOpenCommand(pdf, "", { path: "C:\\docs\\report.pdf" }, "win32");
  assert.equal(pdfDefault.kind, "system");
  assert.equal(pdfDefault.path, path.resolve("C:\\docs\\report.pdf"));
  const pdfViewer = buildDesktopOpenCommand(pdf, "C:\\SumatraPDF\\SumatraPDF.exe", { path: "C:\\docs\\report.pdf" }, "win32");
  assert.equal(pdfViewer.kind, "spawn");
  assert.equal(pdfViewer.command, "C:\\SumatraPDF\\SumatraPDF.exe");

  // CLI agents launch in a terminal at the requested working directory.
  const claude = getDesktopAppDefinition("claude");
  const claudeCmd = buildDesktopOpenCommand(claude, "C:\\npm\\claude.cmd", { cwd: "C:\\project" }, "win32");
  assert.equal(claudeCmd.kind, "terminal");
  assert.equal(claudeCmd.command, "C:\\npm\\claude.cmd");
  assert.equal(claudeCmd.cwd, "C:\\project");
});

await test("detectObsidianVaults reads obsidian.json and orders open/existing vaults first", async () => {
  const root = await mkdirScratch("nexus-apps-obsidian-");
  try {
    const vaultA = path.join(root, "VaultA");
    const vaultB = path.join(root, "VaultB");
    await fs.mkdir(vaultA, { recursive: true });
    await fs.mkdir(vaultB, { recursive: true });
    const configDir = path.join(root, "appdata", "obsidian");
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(configDir, "obsidian.json"),
      JSON.stringify({
        vaults: {
          a: { path: vaultA, ts: 100, open: false },
          b: { path: vaultB, ts: 200, open: true },
          missing: { path: path.join(root, "DoesNotExist"), ts: 300, open: false },
        },
      }),
      "utf8"
    );
    const env = { APPDATA: path.join(root, "appdata") };
    assert.equal(obsidianConfigFile("win32", env), path.join(configDir, "obsidian.json"));
    const vaults = await detectObsidianVaults("win32", env);
    assert.equal(vaults.length, 2);
    assert.equal(vaults[0], vaultB, "open vault comes first");
    assert.equal(vaults[1], vaultA);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

await test("Obsidian note list/search/read/write/append and path traversal guard", async () => {
  const root = await mkdirScratch("nexus-apps-notes-");
  try {
    const vault = path.join(root, "Vault");
    await fs.mkdir(path.join(vault, "Projects"), { recursive: true });
    await fs.writeFile(path.join(vault, "Welcome.md"), "# Welcome\n\nThis vault tracks Nexus project research.", "utf8");
    await fs.writeFile(path.join(vault, "Projects", "roadmap.md"), "# Roadmap\n\n- Ship marketplace apps\n- Connect Obsidian", "utf8");

    const listed = await listObsidianNotes([vault]);
    assert.equal(listed.length, 2);
    assert.ok(listed.some((note) => note.relativePath === "Projects/roadmap.md"));

    const hits = await searchObsidianNotes([vault], "roadmap");
    assert.equal(hits.length, 1);
    assert.ok(hits[0].snippet.includes("Ship marketplace apps"), hits[0].snippet);

    const contentHits = await searchObsidianNotes([vault], "marketplace");
    assert.equal(contentHits.length, 1);
    assert.equal(contentHits[0].relativePath, "Projects/roadmap.md");

    const read = await readObsidianNote([vault], "Welcome");
    assert.ok(read && read.content.startsWith("# Welcome"));
    assert.equal(read.relativePath, "Welcome.md");

    const created = await writeObsidianNote([vault], { title: "Meeting Notes", content: "# Meeting\n\nDecisions." });
    assert.equal(created.relativePath, "Meeting Notes.md");
    assert.equal(created.action, "created");

    const appended = await writeObsidianNote([vault], { path: "Meeting Notes.md", content: "- Follow up", mode: "append" });
    assert.equal(appended.action, "appended");
    const reread = await readObsidianNote([vault], "Meeting Notes.md");
    assert.ok(reread.content.includes("Decisions."));
    assert.ok(reread.content.includes("- Follow up"));

    await assert.rejects(() => writeObsidianNote([vault], { path: "../escape.md", content: "nope" }), /inside the Obsidian vault/);
    assert.equal(await readObsidianNote([vault], "../escape.md"), null, "traversal outside the vault resolves to null");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

await test("buildConnectedAppsPrompt summarizes only connected apps", () => {
  const base = {
    vendor: "v",
    category: "Office",
    downloadUrl: "https://example.com",
    opensFiles: true,
  };
  assert.equal(buildConnectedAppsPrompt([]), "");
  assert.equal(
    buildConnectedAppsPrompt([{ ...base, id: "word", name: "Microsoft Word", description: "", extensions: [".docx"], installed: true, connected: false }]),
    ""
  );
  const prompt = buildConnectedAppsPrompt([
    { ...base, id: "word", name: "Microsoft Word", description: "", extensions: [".docx"], installed: true, connected: true },
    { ...base, id: "obsidian", name: "Obsidian", description: "", extensions: [".md"], installed: true, connected: true, vaults: ["C:\\Vault"] },
  ]);
  assert.ok(prompt.includes("Connected Desktop Apps"));
  assert.ok(prompt.includes("open_in_app"));
  assert.ok(prompt.includes("Microsoft Word (id: word)"));
  assert.ok(prompt.includes("vaults: C:\\Vault"));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
