// Phase 6 verification: frontend state controllers, view/browser isolation,
// modals/artifact/fullscreen/CSS tokens, CLI/evals, and bundled plugin manifests.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validatePluginManifest } from "../dist-electron/plugin-manifest.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFile(path.join(root, rel), "utf8");

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS ${passed}. ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}:`, err instanceof Error ? err.message : String(err));
  }
}

console.log("=== Phase 6 Frontend & CLI Fixes Tests (Workstreams 1-8) ===");

await check("useHomeController removes render-time ref clobber, clears live state on submit/stop, guards activateHomeSession", async () => {
  const src = await read("src/state/useHomeController.ts");
  assert.doesNotMatch(src, /liveEventsRef\.current\s*=\s*liveEvents;/);
  assert.match(src, /const\s+\{\s*\[sessionId\]:\s*_droppedEvents,\s*\.\.\.restEvents\s*\}\s*=\s*liveEventsRef\.current;/);
  assert.match(src, /delete thinkingAccRef\.current\[sessionId\];/);
  assert.match(src, /api\.activateHomeSession\(bucket\)\.then[\s\S]*?\.catch\(\(\) => \{\}\)/);
  assert.match(src, /const stopAgent = useCallback\(async \(\) => \{[\s\S]*?setRunningSessionIds[\s\S]*?clearRunStartedAt\(active\.id\)[\s\S]*?delete thinkingAccRef\.current\[active\.id\]/);
  assert.match(src, /try \{\s*await api\.cancelHomeAgent\(active\.id\);\s*\} catch/);
});

await check("useAppController guards post-run/reconcile/model updates and clears background terminal badges", async () => {
  const src = await read("src/state/useAppController.ts");
  assert.match(src, /const runProjectId = activeProject\.id;/);
  assert.match(src, /if \(!fresh \|\| activeProjectRef\.current\?\.id !== projectId\) return;/);
  assert.match(src, /if \(!isCodeSession\) \{[\s\S]*?event\.type === "assistant" \|\| event\.type === "error"[\s\S]*?setRunningSessionIds/);
  assert.match(src, /const targetProjectId = activeProject\.id;\s*const targetSessionId = activeSession\.id;/);
  assert.match(src, /setActiveSession\(\(curr\) => \(curr && curr\.id === targetSessionId \? updated : curr\)\);/);
  assert.match(src, /api\.updateSession\(targetProjectId, targetSessionId, \{ model: modelPayload \}\)\.then[\s\S]*?\.catch\(\(\) => \{\}\)/);
});

await check("useNotebookController keys ensuringChatRef by notebookId, filters onAgentEvent, guards stale updates, avoids askInflight leak", async () => {
  const src = await read("src/state/useNotebookController.ts");
  assert.match(src, /const activeNotebookIdRef = useRef<string \| null>\(null\);/);
  assert.match(src, /const chatsRef = useRef<NotebookChat\[\]>\(\[\]\);/);
  assert.match(src, /ensuringChatRef = useRef<Map<string, Promise<NotebookChat \| null>>>\(new Map\(\)\);/);
  assert.match(src, /if \(!isKnownChat && !isKnownGenRun\) return;/);
  assert.match(src, /try \{\s*askInflight\.start\(chatIdForGuard\);/);
  assert.match(src, /setActiveChat\(chat\);\s*\}[\s\S]*?const optimisticUserMsg/);
  assert.match(src, /if \(activeNotebookIdRef\.current !== targetNotebookId\) return;/);
});

await check("HomeView, AgentView, NotebookView, and App fix slash index bounds and compact wiring", async () => {
  const home = await read("src/views/HomeView.tsx");
  const agent = await read("src/views/AgentView.tsx");
  const nb = await read("src/views/NotebookView.tsx");
  const app = await read("src/App.tsx");
  assert.match(home, /const cmd = matchingCommands\[slashIndex\] \?\? matchingCommands\[0\];\s*if \(cmd\) handleSlashSelect\(cmd\);/);
  assert.match(home, /setSlashQuery\(slashMatch\[1\]\);\s*setSlashIndex\(0\);/);
  assert.match(agent, /canCompact\?: boolean;/);
  assert.match(agent, /await onCompacted\?\.\(\);/);
  assert.match(agent, /\{canCompact !== false && \(/);
  assert.match(agent, /onCompacted=\{onRefreshActiveSession\}/);
  assert.match(home, /onCompacted=\{onRefreshActiveSession\}/);
  assert.match(app, /onRefreshActiveSession=\{refreshActiveSession\}/);
  assert.match(nb, /canCompact=\{false\}/);
});

await check("Browser activity is strictly scoped and SidebarBrowser resets blank tab and moves onTitleChange to effect", async () => {
  const app = await read("src/App.tsx");
  const home = await read("src/views/HomeView.tsx");
  const sb = await read("src/components/browser/SidebarBrowser.tsx");
  assert.match(app, /if \(payload\.scope && payload\.scope !== "code"\) return;/);
  assert.match(app, /if \(payload\.autoFollow === false\) return;/);
  assert.match(home, /if \(payload\.scope && payload\.scope !== "home"\) return;/);
  assert.match(sb, /if \(payload\.scope && payload\.scope !== currentScope\) return;/);
  assert.match(sb, /if \(payload\.autoFollow === false\) return;/);
  assert.match(sb, /const nextUrl = remembered \|\| "about:blank";/);
  assert.match(sb, /function patchTab\(tId: string, patch: Partial<SideTab>\) \{\s*setTabs\(\(prev\) => prev\.map/);
  assert.match(sb, /onTitleChangeRef\.current\?\.\(activeTab\.title, activeTab\.url\);/);
});

await check("SettingsModal includes migration, shows Runtime & Workspace in all modes, renders embTestNote/embTestError", async () => {
  const src = await read("src/modals/SettingsModal.tsx");
  assert.match(src, /"shortcuts",\s*"storage",\s*"migration"/);
  assert.match(src, /\{ id: "workspace", label: "Runtime & Workspace"/);
  assert.doesNotMatch(src, /\{ id: "workspace"[^\n]*hidden: area !== "home"/);
  assert.match(src, /\{embTestNote && <div/);
  assert.match(src, /\{embTestError && <div/);
  assert.match(src, /\{area === "home" && \(\s*<div className="setting-card">\s*<button className="setting-nav-row" onClick=\{\(\) => void api\.openHomeFolder\(\)\}>/);
});

await check("ScheduledJobsModal skips cron validation for oneShot; ArtifactCard routes by scope; VisualFullscreen guards interactive targets & outer stage", async () => {
  const sched = await read("src/components/scheduler/ScheduledJobsModal.tsx");
  const art = await read("src/components/chat/ArtifactCard.tsx");
  const msg = await read("src/components/chat/ChatMessageItem.tsx");
  const vf = await read("src/components/common/VisualFullscreen.tsx");
  const tokens = await read("src/styles/01-tokens.css");
  const themes = await read("src/styles/themes.css");

  assert.match(sched, /if \(oneShot\) \{\s*setCronInfo\(null\);\s*return;\s*\}/);
  assert.match(sched, /disabled=\{saving \|\| Boolean\(!oneShot && cronInfo && !cronInfo\.valid\)\}/);
  assert.match(art, /scope\?: "home" \| "code";/);
  assert.match(art, /if \(scope === "code"\)/);
  assert.equal((msg.match(/scope=\{artifactScope\}/g) || []).length, 4);
  assert.match(vf, /function isInteractiveTarget\(target: EventTarget \| null\)/);
  assert.match(vf, /if \(event\.key !== "Escape" && isInteractiveTarget\(event\.target\)\) return;/);
  assert.match(vf, /if \(event\.button !== 0 \|\| isInteractiveTarget\(event\.target\)\) return;/);
  assert.match(vf, /className="visual-fullscreen-content"/);

  for (const name of ["--diff-add-bg", "--diff-add-text", "--diff-del-bg", "--diff-del-text", "--danger-bg", "--success-bg"]) {
    assert.ok(tokens.includes(`${name}:`), `01-tokens.css defines ${name}`);
    assert.ok(themes.includes(`${name}:`), `themes.css defines ${name}`);
  }
});

await check("eval-agent passes --json; agent-cli shares resolveProvider, resolves daemon scriptPath, and prepends newline", async () => {
  const evalSrc = await read("scripts/eval-agent.mjs");
  const cliSrc = await read("scripts/agent-cli.mjs");
  assert.match(evalSrc, /'--task-kind', benchmark\.taskKind \|\| 'code', '--json'/);
  assert.match(cliSrc, /import \{ fileURLToPath \} from "node:url";/);
  assert.match(cliSrc, /scriptPath = path\.join\(repoDir, "scripts", `\$\{subcmd\}-daemon\.mjs`\);/);
  assert.match(cliSrc, /resolveProvider\(\{ requestedModel: input\.model, exitOnError: false \}\)/);
  assert.match(cliSrc, /resolveProvider\(\{ exitOnError: false \}\)/);
  assert.match(cliSrc, /const prefix = !values\.json && !lastStdoutEndedWithNewline \? "\\n" : "";/);
});

await check("docx, xlsx, and flox-environments plugin manifests pass strict validation (<= 500 char description)", async () => {
  for (const plugin of ["docx", "xlsx", "flox-environments"]) {
    const raw = JSON.parse(await read(`plugins/skills/${plugin}/manifest.json`));
    assert.ok(raw.description.length <= 500, `${plugin} description length ${raw.description.length} > 500`);
    const res = validatePluginManifest(raw);
    assert.equal(res.ok, true, `${plugin} manifest invalid: ${JSON.stringify(res.errors)}`);
  }
});

console.log(`\nPhase 6 results: ${passed}/${passed + failed} passed`);
if (failed > 0) process.exit(1);
