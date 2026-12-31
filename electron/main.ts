// Electron main process: app lifecycle, window/security setup, service
// bootstrap, and IPC route registration. All per-domain handlers live in
// ./ipc/*-routes modules (see ipc/context.ts for the shared contract they
// receive). IPC channel names and payloads are unchanged from the previous
// monolithic registration and are exercised by test/renderer-security and
// test/ipc-adversarial.

import { app, BrowserWindow, ipcMain, shell, session, protocol, net, Notification, Tray, Menu, nativeImage } from "electron";
import dns from "node:dns";
import nodeNet from "node:net";
import path from "node:path";

// Prefer IPv4 on dual-stack hosts (Windows + undici Happy Eyeballs 250ms default
// can stall/ETIMEDOUT on unreachable IPv6 routes like api.telegram.org).
try { dns.setDefaultResultOrder("ipv4first"); } catch { /* ignore */ }
try { nodeNet.setDefaultAutoSelectFamilyAttemptTimeout?.(1500); } catch { /* ignore */ }
import { existsSync, promises as fs } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setApprovalNotifier, cancelCommandApprovals } from "./approval-service.js";
import { getAppSettings, listScheduledJobs, saveScheduledJobs, listChannels, getGatewayBindings, saveGatewayBindings } from "./store.js";
import { cancelCommandRun } from "./command-service.js";
import { ScheduledJobsService, setActiveScheduledJobsService } from "./scheduled-jobs-service.js";
import { createScheduledJobExecutor } from "./scheduled-runner.js";
import { registerSchedulerRoutes } from "./ipc/scheduler-routes.js";
import { GatewayService, setActiveGatewayService } from "./gateway/gateway-service.js";
import { createGatewayRunner } from "./gateway/gateway-runner.js";
import { registerChannelRoutes } from "./ipc/channel-routes.js";
import { acquireDaemonLock, type DaemonLockHandle } from "./daemon-lock.js";
import { onNotebookJobProgress, recoverInterruptedJobs } from "./notebook-jobs.js";
import { recoverInterruptedGenerationJobs } from "./notebook-generation-jobs.js";
import { terminalService } from "./terminal-service.js";
import { daemonService } from "./daemon-service.js";
import { agentBrowserService } from "./browser-service.js";
import { updaterService } from "./updater-service.js";
import { stopAllPluginProcesses } from "./plugin-process-host.js";
import { setActiveWorkspaceRootProvider } from "./plugin-host-bridge.js";
import { hydratePersistedPlugins } from "./plugin-lifecycle.js";
import { shutdownMcp } from "./agentcore/mcp.js";
import { ensureHomeDir } from "./home-service.js";
import { attachmentFileName } from "./attachment-utils.js";
import { ensureBuiltinToolCatalog } from "./agent/builtin-tool-catalog.js";
import { handleVisualProtocolRequest } from "./visual-sandbox.js";
import type { AgentEvent, AgentSettings } from "./agent-service.js";
import type { MainIpcContext } from "./ipc/context.js";
import { registerWindowRoutes } from "./ipc/window-routes.js";
import { registerUserQuestionRoutes } from "./ipc/user-questions.js";
import { registerHomeRoutes } from "./ipc/home-routes.js";
import { registerHomeRunRoutes } from "./ipc/home-run-routes.js";
import { registerNotebookRoutes } from "./ipc/notebook-routes.js";
import { registerProjectRoutes, registerProjectExtraRoutes } from "./ipc/project-routes.js";
import { registerProviderRoutes } from "./ipc/provider-routes.js";
import { registerSkillsRoutes } from "./ipc/skills-routes.js";
import { registerPluginRoutes } from "./ipc/plugin-routes.js";
import { registerMigrationRoutes } from "./ipc/migration-routes.js";
import { registerDesktopAppsRoutes } from "./ipc/desktop-apps-routes.js";
import { registerAppPluginsRoutes } from "./ipc/app-plugins-routes.js";
import { registerSettingsRoutes } from "./ipc/settings-routes.js";
import { registerWorkspaceRoutes, syncWorkspaceWatcher, stopWorkspaceWatcher } from "./ipc/workspace-routes.js";
import { registerTerminalRoutes } from "./ipc/terminal-routes.js";
import { registerBrowserRoutes } from "./ipc/browser-routes.js";
import { registerVaultRoutes } from "./ipc/vault-routes.js";
import { registerAgentRoutes } from "./ipc/agent-routes.js";
import { registerProfileRoutes } from "./ipc/profile-routes.js";
import { startApiServer, type RunningApiServer } from "./server/api-server.js";
import { vaultService } from "./vault/vault-service.js";
import { cancelPendingVaultConfirmations, clearVaultSessionGrants } from "./vault/vault-confirmation.js";
import { cancelPendingHandoffs } from "./vault/handoff-service.js";
import { cancelPendingUserQuestions } from "./ipc/user-questions.js";
import { clearSteeringQueue } from "./agent/steering-queue.js";

protocol.registerSchemesAsPrivileged([
  { scheme: "nexus-attachment", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: "nexus-visual", privileges: { standard: true, secure: true, supportFetchAPI: false } },
]);

// Prevent ERR_HTTP2_PROTOCOL_ERROR across webviews for sites with broken HTTP/2 framing/LiteSpeed/Cloudflare
app.commandLine.appendSwitch("disable-http2");

// Windows taskbar/alt-tab identity: without an explicit AppUserModelID an
// unpackaged Electron window is grouped under electron.exe and Windows shows
// the Electron atom icon instead of the app icon. The id matches the Windows
// installer shortcut (build.win) so installed and dev runs share the identity.
if (process.platform === "win32") {
  app.setAppUserModelId("com.nexus.app");
}

// Single instance: two app instances would concurrently rewrite
// nexus-state.json and double-bind daemons/terminals/pty hosts.
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
  process.exit(0);
} else {
  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Register the built-in tool catalog once at startup: the capability registry
// then has a single inventory of first-party tools (metadata only; execution
// pipelines are unchanged — see agent/builtin-tool-catalog.ts).
ensureBuiltinToolCatalog();
let mainWindow: BrowserWindow | null = null;
function safeSend(channel: string, ...args: unknown[]): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args);
  }
}
let activeProjectId: string | null = null;
let activeSessionId: string | null = null;
let activeProjectRoot: string | null = null;
let settings: AgentSettings = { model: process.env.OPENAI_MODEL || "gpt-4.1-mini", baseUrl: process.env.OPENAI_BASE_URL || "" };
const activeRunSessions = new Set<string>();
const activeRunStartedAt = new Map<string, number>();
// Phase 0 background runtime: keep the scheduler alive in the system tray
// after the window is closed. Off by default (closing the window still quits).
let backgroundMode = false;
let isQuitting = false;
let tray: Tray | null = null;
let scheduledJobsService: ScheduledJobsService | null = null;
let gatewayService: GatewayService | null = null;

function ensureTray() {
  if (tray) return;
  try {
    const iconPath = getAppIcon();
    if (!iconPath) return;
    const image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) return;
    const trayImage = image.resize({ width: 16, height: 16 });
    tray = new Tray(trayImage);
    tray.setToolTip("Nexus — scheduled tasks can run while the window is closed");
    tray.setContextMenu(Menu.buildFromTemplate([
      {
        label: "Open Nexus",
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      { type: "separator" },
      { label: "Quit Nexus", click: () => { isQuitting = true; app.quit(); } },
    ]));
    tray.on("click", () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    });
  } catch {
    tray = null;
  }
}

const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function getAppIcon(): string | undefined {
  const candidates = [
    // Windows renders multi-size .ico assets best on the taskbar / alt-tab /
    // tray; prefer it when present, then fall back to the PNG icon.
    ...(process.platform === "win32"
      ? [
          path.join(__dirname, "../public/icon.ico"),
          path.join(__dirname, "../build/icon.ico"),
          path.join(process.cwd(), "public/icon.ico"),
          path.join(process.cwd(), "build/icon.ico"),
        ]
      : []),
    path.join(__dirname, "../public/icon.png"),
    path.join(__dirname, "../build/icon.png"),
    path.join(process.cwd(), "public/icon.png"),
    path.join(process.cwd(), "build/icon.png"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return undefined;
}

/** True only when running from source (`npm run dev`) — never in a packaged build. */
function isDevMode(): boolean {
  if (app.isPackaged) return false;
  return process.argv.includes("--dev") || Boolean(process.env.VITE_DEV_SERVER_URL);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1540,
    height: 960,
    minWidth: 860,
    minHeight: 720,
    backgroundColor: "#080a0f",
    title: "Nexus",
    frame: false,
    icon: getAppIcon(),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      // Chromium renderer sandbox is ON by default. The preload runs with
      // contextBridge/ipcRenderer only (verified by test/renderer-security
      // canary: sandboxed renderer + real preload bundle). The env escape
      // hatch is for local diagnosis only and must never ship disabled —
      // it is honored only when the dev flag (--dev) is also present, so a
      // packaged build can never silently run with the sandbox off.
      sandbox:
        process.env.NEXUS_SANDBOX === "0" && isDevMode()
          ? false
          : true,
      webviewTag: true,
      // Required for the built-in Chromium PDF viewer: the Home and Notebook
      // file previews render generated PDFs in an <iframe src="blob:…">.
      plugins: true,
    },
  });
  mainWindow.on("maximize", () => { safeSend("window:maximize-change", true); });
  mainWindow.on("unmaximize", () => { safeSend("window:maximize-change", false); });

  const devMode = isDevMode();
  if (devMode) void mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL || "http://127.0.0.1:5173");
  else void mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  // A top-level navigation away from the app shell is never legitimate —
  // renderer XSS must not be able to pivot the window to an attacker page.
  // The initial loadURL/loadFile does not fire this; user/link navigations do.
  // file:// is restricted to the app's own shell document: any other local
  // HTML file would otherwise load with this window's plugins: capability.
  const appShellUrl = pathToFileURL(path.join(__dirname, "../dist/index.html")).href;
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const allowed =
      url === appShellUrl ||
      url.startsWith(appShellUrl + "#") ||
      (devMode && (url.startsWith("devtools://") || /^https?:\/\/127\.0\.0\.1:5173(?:\/|$)/.test(url)));
    if (!allowed) event.preventDefault();
  });
  // Any <webview> that attaches must be a plain content surface: strip the
  // host preload and node access so a compromised renderer cannot grant a
  // guest (or itself through the guest) Electron/node capabilities. The
  // browser views are declared without preload, so this changes nothing for
  // them — it closes the door on renderer-injected webview attributes.
  mainWindow.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    webPreferences.plugins = false;
    const src = String(params?.src || "").trim();
    if (src && !/^(?:https?:|about:blank)/i.test(src)) {
      event.preventDefault();
    }
  });
  mainWindow.on("closed", () => { mainWindow = null; });
  mainWindow.on("close", (event) => {
    // Background mode: closing the window hides it to the tray so scheduled
    // tasks keep firing. An explicit quit (tray menu / app.quit) still exits.
    if (!backgroundMode || isQuitting) return;
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  });
  setApprovalNotifier((request) => {
    // Chat-owned runs are answered with inline buttons by the gateway; the
    // desktop approval modal only handles runs initiated in the app.
    if (gatewayService?.ownsRun(request.runId)) return;
    safeSend("command:approval-request", request);
  });
  onNotebookJobProgress((progress) => safeSend("notebook:progress", progress));
}

// Agent events are tagged with the session they belong to, so the renderer can
// route them to the right transcript even while several runs are live.
function emit(event: AgentEvent) {
  safeSend("agent:event", event);
}
// Token/thinking deltas used to cross the process boundary one IPC message
// per chunk — tens of thousands of tiny sends (each cloning its payload) on
// a long fast answer, with no way for the renderer to apply backpressure.
// Buffer them per session and flush every ~40ms; any non-stream event is
// sent immediately AFTER a flush so the renderer's ordering contract (tool /
// status events close the speculative text burst) is preserved. The run-tail
// events (assistant/usage/error) flush the buffer, so nothing is ever lost.
const STREAM_FLUSH_MS = 40;
type StreamBuffer = { tokens: string[]; thinking: string[]; timer: ReturnType<typeof setTimeout> | undefined };
const streamBuffers = new Map<string, StreamBuffer>();
function flushStreamBuffer(sessionId: string, buf: StreamBuffer) {
  if (buf.timer) { clearTimeout(buf.timer); buf.timer = undefined; }
  streamBuffers.delete(sessionId);
  const now = new Date().toISOString();
  if (buf.tokens.length) emit({ type: "token", text: buf.tokens.join(""), sessionId, timestamp: now });
  if (buf.thinking.length) emit({ type: "thinking", text: buf.thinking.join(""), sessionId, timestamp: now });
}
function emitFor(sessionId: string, event: Omit<AgentEvent, "sessionId" | "timestamp">) {
  if (event.type === "token" || event.type === "thinking") {
    let buf = streamBuffers.get(sessionId);
    if (!buf) {
      buf = { tokens: [], thinking: [], timer: undefined };
      streamBuffers.set(sessionId, buf);
    }
    if (event.type === "token") buf.tokens.push(event.text ?? "");
    else buf.thinking.push(event.text ?? "");
    if (!buf.timer) {
      buf.timer = setTimeout(() => flushStreamBuffer(sessionId, buf as StreamBuffer), STREAM_FLUSH_MS);
    }
    return;
  }
  const buf = streamBuffers.get(sessionId);
  if (buf && (buf.tokens.length || buf.thinking.length)) flushStreamBuffer(sessionId, buf);
  emit({ ...event, sessionId, timestamp: new Date().toISOString() });
}
function requireRoot() { if (!activeProjectRoot) throw new Error("Select or create a project first."); return activeProjectRoot; }

const ipcContext: MainIpcContext = {
  window: () => mainWindow,
  active: () => ({ projectId: activeProjectId, sessionId: activeSessionId, projectRoot: activeProjectRoot }),
  setActive: (next) => {
    const prevRoot = activeProjectRoot;
    const prevSessionId = activeSessionId;
    if ("projectId" in next) activeProjectId = next.projectId ?? null;
    if ("sessionId" in next) activeSessionId = next.sessionId ?? null;
    if ("projectRoot" in next) activeProjectRoot = next.projectRoot ?? null;
    if (activeProjectRoot !== prevRoot || activeSessionId !== prevSessionId) {
      void syncWorkspaceWatcher(ipcContext).catch(() => {});
    }
  },
  requireRoot,
  settings: {
    get: () => settings,
    set: (next) => { settings = next; },
  },
  activeRunSessions,
  activeRunStartedAt,
  // Assigned by registerUserQuestionRoutes below, before any agent route can
  // invoke it (runs cannot start before registration finishes).
  askUserBlocking: () => { throw new Error("ask_user bridge is not ready yet."); },
  emit,
  emitFor,
};

let schedulerLock: DaemonLockHandle | null = null;
let gatewayLock: DaemonLockHandle | null = null;
let apiServer: RunningApiServer | null = null;

app.whenReady().then(async () => {
  // Set standard Chrome desktop User-Agent to avoid webview blocks
  session.defaultSession.setUserAgent(CHROME_UA);

  // Grant microphone access ONLY to the app's own renderer (exact appShellUrl
  // or local Vite dev server in dev mode). External origins and webviews stay denied.
  const appShellUrl = pathToFileURL(path.join(__dirname, "../dist/index.html")).href;
  const devServerOrigin = (() => {
    try {
      return process.env.VITE_DEV_SERVER_URL ? new URL(process.env.VITE_DEV_SERVER_URL).origin : "";
    } catch {
      return "";
    }
  })();
  const isTrustedAppOrigin = (rawUrl?: string, fallbackUrl?: string): boolean => {
    const target = rawUrl === "file://" && fallbackUrl ? fallbackUrl : (rawUrl || fallbackUrl || "");
    if (!target) return false;
    if (target === appShellUrl || target.startsWith(`${appShellUrl}#`) || target.startsWith(`${appShellUrl}?`)) {
      return true;
    }
    if (!isDevMode()) return false;
    try {
      const u = new URL(target);
      if (devServerOrigin && u.origin === devServerOrigin) return true;
      if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost") && u.port === "5173") {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };
  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const perm = String(permission);
    if (perm !== "media" && perm !== "audioCapture") return false;
    return isTrustedAppOrigin(requestingOrigin, webContents?.getURL());
  });
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const perm = String(permission);
    if (perm !== "media" && perm !== "audioCapture") {
      callback(false);
      return;
    }
    const reqUrl = (details as { requestingUrl?: string })?.requestingUrl;
    callback(isTrustedAppOrigin(reqUrl, webContents?.getURL()));
  });

  // Window + approval/question routes (askUserBlocking is wired into ctx here)
  registerWindowRoutes(ipcContext);
  ipcContext.askUserBlocking = registerUserQuestionRoutes(ipcContext, {
    isGatewayOwnedRun: (sessionId) => Boolean(gatewayService?.ownsRun(sessionId)),
  });

  // Two fully separate browser sessions — Home and Code share nothing
  // (cookies, storage, cache, logins). Each mode's visible tabs and the
  // agent's hidden webview for that mode all live in the same partition.
  for (const partition of ["persist:browser-home", "persist:browser-code"]) {
    const browserSession = session.fromPartition(partition);
    browserSession.setUserAgent(CHROME_UA);
  }

  protocol.handle("nexus-visual", (request) => handleVisualProtocolRequest(request));

  protocol.handle("nexus-attachment", async (request) => {
    try {
      const fileName = attachmentFileName(request.url);
      if (!fileName) return new Response("Invalid attachment URL.", { status: 400 });
      const filePath = path.join(app.getPath("userData"), "attachments", fileName);
      await fs.access(filePath);
      return net.fetch(pathToFileURL(filePath).href);
    } catch {
      // Missing file (stale transcript reference, cleaned folder, …) must
      // render as a broken image — never as an uncaught main-process error.
      return new Response("Attachment not found.", { status: 404 });
    }
  });

  // Home area bootstrap: ensure fixed ~/Documents/Nexus folder exists.
  try {
    await ensureHomeDir();
  } catch { /* lazy fallback in home:get */ }

  // Notebook recovery: files stuck mid-ingestion reset to `uploaded` and
  // re-queue. Re-running converges by design (stable IDs + replace writes).
  void recoverInterruptedJobs()
    .then((requeued) => {
      if (requeued) console.log(`[notebook] recovered ${requeued} interrupted ingestion job(s).`);
    })
    .catch(() => { /* best effort */ });
  // Generation job table: "running" records can only mean the app died or
  // restarted mid-job — mark them failed so the history stays honest.
  void recoverInterruptedGenerationJobs()
    .then((recovered) => {
      if (recovered) console.log(`[notebook] marked ${recovered} interrupted generation job(s) as failed.`);
    })
    .catch(() => { /* best effort */ });

  // Domain IPC routes (channel names / payloads identical to before).
  registerHomeRoutes(ipcContext);
  registerNotebookRoutes(ipcContext);
  registerProjectRoutes(ipcContext);
  registerProjectExtraRoutes(ipcContext);
  registerProviderRoutes(ipcContext);
  registerSkillsRoutes(ipcContext);
  registerPluginRoutes(ipcContext);
  registerMigrationRoutes(ipcContext);
  registerDesktopAppsRoutes(ipcContext);
  registerAppPluginsRoutes(ipcContext);
  setActiveWorkspaceRootProvider(() => ipcContext.active().projectRoot || undefined);
  void hydratePersistedPlugins(app.getVersion()).catch(() => undefined);
  let apiServerPort: number | null = null;
  let apiServerSyncChain: Promise<void> = Promise.resolve();
  const syncApiServer = (cfg: { apiServerEnabled?: boolean; apiServerPort?: number }) => {
    const run = apiServerSyncChain.then(async () => {
      const enabled = Boolean(cfg.apiServerEnabled);
      const port = Number(cfg.apiServerPort) || 8787;
      if (!enabled) {
        if (apiServer) {
          const prev = apiServer;
          apiServer = null;
          apiServerPort = null;
          await prev.close().catch(() => undefined);
        }
        return;
      }
      if (apiServer && apiServerPort === port) return;
      if (apiServer) {
        const prev = apiServer;
        apiServer = null;
        apiServerPort = null;
        await prev.close().catch(() => undefined);
      }
      const srv = await startApiServer({
        host: "127.0.0.1",
        port,
        version: app.getVersion(),
        listModels: async () => {
          const { listProviders } = await import("./store.js");
          const providers = await listProviders().catch(() => []);
          return [...new Set(providers.filter((p) => p.enabled !== false).flatMap((p) => p.models || []))];
        },
        runner: async (input) => {
          const { listProviders, getAppSettings: readAppSettings } = await import("./store.js");
          const { runProjectAgent } = await import("./agent-service.js");
          const { getAgentBackend, endCommandRun } = await import("./command-service.js");
          const [providers, currentSettings] = await Promise.all([
            listProviders().catch(() => []),
            readAppSettings().catch(() => ({} as { defaultProviderId?: string; defaultModel?: string; defaultEffort?: string })),
          ]);
          const enabledProviders = providers.filter((p) => p.enabled !== false);
          const requested = (input.model || "").trim();
          const isVirtualModel = !requested || requested === "nexus-home" || requested === "nexus-code";
          let provider = isVirtualModel ? undefined : enabledProviders.find((p) => (p.models || []).includes(requested));
          let model = provider ? requested : "";
          let effort: string | undefined;
          if (!provider && currentSettings.defaultProviderId) {
            const defProv = enabledProviders.find((p) => p.id === currentSettings.defaultProviderId);
            if (defProv) {
              provider = defProv;
              model = currentSettings.defaultModel && (defProv.models || []).includes(currentSettings.defaultModel)
                ? currentSettings.defaultModel
                : (defProv.models?.[0] || "");
              effort = currentSettings.defaultEffort || undefined;
            }
          }
          if (!provider) {
            provider = enabledProviders[0];
            model = provider?.models?.[0] || "gpt-4.1-mini";
          }
          if (!provider) throw new Error("No enabled provider configured in Nexus.");
          const root = input.mode === "code" ? (input.projectRoot || activeProjectRoot || await ensureHomeDir()) : await ensureHomeDir();
          const sid = input.sessionId || `api-${Date.now().toString(36)}`;
          const { backend } = await getAgentBackend({ id: "api", name: "api", root, createdAt: "", updatedAt: "", memory: "", sessions: [] }, { runId: sid, readOnly: false });
          try {
            const res = await runProjectAgent({
              projectRoot: root,
              telemetryRoot: root,
              sessionId: sid,
              request: input.request,
              settings: { provider, model: model || "gpt-4.1-mini", baseUrl: provider.baseUrl, ...(effort ? { effort } : {}) },
              memory: { projectMemory: "", sessionMemory: "" },
              history: input.history,
              mode: "auto",
              agentBackend: backend,
              taskKind: input.mode === "code" ? "code" : "general",
              skillsMode: input.mode === "code" ? "code" : "home",
              onEvent: (ev) => input.onEvent?.(ev),
              isCancelled: () => input.signal.aborted,
            });
            return { response: String(res.response || ""), usage: res.usage };
          } finally {
            endCommandRun(sid);
          }
        },
      });
      apiServer = srv;
      apiServerPort = port;
      console.log(`[api-server] listening on ${srv.url}`);
    }).catch((err) => console.error("[api-server] sync failed:", err));
    apiServerSyncChain = run;
    return run;
  };
  registerSettingsRoutes(ipcContext, {
    onAppSettingsSaved: (saved) => syncApiServer(saved),
  });
  registerWorkspaceRoutes(ipcContext);
  registerTerminalRoutes(ipcContext);
  registerBrowserRoutes(ipcContext);
  registerVaultRoutes(ipcContext);
  registerProfileRoutes(ipcContext);
  registerAgentRoutes(ipcContext);
  registerHomeRunRoutes(ipcContext);

  // Scheduled (cron) tasks: persistent jobs + unattended executor. The same
  // service runs headless in scripts/scheduler-daemon.mjs.
  scheduledJobsService = new ScheduledJobsService({
    store: { load: listScheduledJobs, save: saveScheduledJobs },
    executor: createScheduledJobExecutor(),
    cancelActiveRun: (sessionId) => {
      cancelCommandRun(sessionId);
      cancelCommandApprovals(sessionId);
      cancelPendingUserQuestions(sessionId);
      vaultService.cancelUnlockRequests(sessionId);
      cancelPendingVaultConfirmations(sessionId);
      clearVaultSessionGrants(sessionId);
      cancelPendingHandoffs(sessionId);
      clearSteeringQueue(sessionId);
    },
    onChanged: (jobs) => {
      safeSend("scheduler:changed", jobs);
    },
    onRunFinished: (job, run) => {
      const body = run.status === "success"
        ? (run.responsePreview || "Run finished.")
        : (run.error || "Run failed.");
      try {
        if (Notification.isSupported()) {
          new Notification({
            title: `Scheduled task: ${job.name} — ${run.status}`,
            body: String(body).slice(0, 240),
          }).show();
        }
      } catch { /* notifications are best-effort */ }
      safeSend("scheduler:run-finished", { jobId: job.id, run });
    },
    onDeliver: async (job, run, response) => {
      if (!job.deliverTo || !gatewayService) return;
      const prefix = run.status === "success"
        ? `⏰ Scheduled task "${job.name}" completed:\n\n`
        : `⏰ Scheduled task "${job.name}" ${run.status}:\n\n`;
      const res = await gatewayService.deliverToChannel(job.deliverTo.channelId, job.deliverTo.chatId, {
        text: `${prefix}${response}`,
      });
      if (!res.ok) console.error(`[scheduler] channel delivery failed for "${job.name}":`, res.error);
    },
    onEvent: (_jobId, sessionId, event) => {
      if (sessionId && event && typeof event === "object") {
        emitFor(sessionId, event as Omit<AgentEvent, "sessionId" | "timestamp">);
      }
    },
  });
  setActiveScheduledJobsService(scheduledJobsService);
  registerSchedulerRoutes(ipcContext, scheduledJobsService, {
    onBackgroundModeChanged: (enabled) => {
      backgroundMode = enabled;
      if (enabled) {
        ensureTray();
      } else {
        tray?.destroy();
        tray = null;
      }
    },
  });

  // Omnichannel gateway: chat platforms (Telegram) talk to the same agent
  // runtime through persistent per-chat session bindings.
  gatewayService = new GatewayService({
    store: { loadBindings: getGatewayBindings, saveBindings: saveGatewayBindings },
    runner: createGatewayRunner(),
    cancelRun: (sessionId) => {
      cancelCommandRun(sessionId);
      cancelCommandApprovals(sessionId);
      cancelPendingUserQuestions(sessionId);
      vaultService.cancelUnlockRequests(sessionId);
      cancelPendingVaultConfirmations(sessionId);
      clearVaultSessionGrants(sessionId);
      cancelPendingHandoffs(sessionId);
      clearSteeringQueue(sessionId);
    },
    logger: (message) => console.log(message),
    onChanged: (status) => {
      safeSend("gateway:status", status);
    },
    onRunFinished: (info) => {
      safeSend("gateway:run-finished", info);
      try {
        if (Notification.isSupported()) {
          const body = info.error ? info.error : info.cancelled ? "Run cancelled." : (info.result?.response || "Run finished.");
          new Notification({
            title: `Channel: ${info.channelName} — ${info.cancelled ? "cancelled" : info.error ? "failed" : "done"}`,
            body: String(body).slice(0, 240),
          }).show();
        }
      } catch { /* notifications are best-effort */ }
    },
  });
  registerChannelRoutes(ipcContext, gatewayService);
  setActiveGatewayService(gatewayService);
  void acquireDaemonLock("gateway", { owner: "desktop" })
    .then(async (lock) => {
      if (!lock.acquired) {
        console.warn(`[gateway] another gateway process (PID ${lock.holder?.pid ?? "unknown"}) owns the lock; skipping desktop polling to prevent conflicts.`);
        return;
      }
      gatewayLock = lock.handle;
      const channels = await listChannels();
      await gatewayService?.reload(channels);
    })
    .catch((error) => console.error("[gateway] failed to start:", error));

  backgroundMode = (await getAppSettings().catch(() => ({})) as { runInBackground?: boolean }).runInBackground === true;
  if (backgroundMode) ensureTray();

  // Optional OpenAI-compatible HTTP API server (loopback only by default).
  const initialAppSettings = await getAppSettings().catch(() => ({}) as { apiServerEnabled?: boolean; apiServerPort?: number });
  if (initialAppSettings.apiServerEnabled) {
    void syncApiServer(initialAppSettings);
  }

  app.on("web-contents-created", (_event, contents) => {
    if (contents.getType() !== "webview") return;
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
    contents.on("will-navigate", (navEvent, url) => {
      const target = String(url || "").trim();
      if (!/^(?:https?:|about:blank)/i.test(target)) {
        navEvent.preventDefault();
      }
    });
  });

  createWindow();
  void acquireDaemonLock("scheduler", { owner: "desktop" })
    .then(async (lock) => {
      if (!lock.acquired) {
        console.warn(`[scheduler] another scheduler process (PID ${lock.holder?.pid ?? "unknown"}) owns the lock; skipping desktop cron loop.`);
        return;
      }
      schedulerLock = lock.handle;
      await scheduledJobsService?.start();
    })
    .catch((error) => console.error("[scheduler] failed to start:", error));
  // Silent startup update check (packaged builds only — dev runs report
  // up-to-date locally). Delayed so it never slows down launch.
  if (app.isPackaged) {
    setTimeout(() => {
      void updaterService.check(true).catch(() => {});
    }, 15000);
  }
  app.on("activate", () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
      return;
    }
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
// Async child-process shutdown. before-quit cannot await (the process exits
// once the handler returns), which previously let the app quit before daemon
// kills landed on Windows and never stopped plugin runners or MCP stdio
// servers at all. will-quit supports preventDefault: hold quit, stop every
// child-process owner, then re-enter quit. The shutdownDone guard makes the
// second pass fall through.
let shutdownChildrenDone = false;
app.on("before-quit", () => { isQuitting = true; });
app.on("will-quit", (event) => {
  if (shutdownChildrenDone) return;
  event.preventDefault();
  isQuitting = true;
  void (async () => {
    try {
      scheduledJobsService?.stop({ cancelRunning: true });
      if (scheduledJobsService) {
        // Give in-flight scheduled runs a brief window to record their
        // cancelled state before quitting, but never block exit on a stuck run.
        await Promise.race([
          scheduledJobsService.waitForIdle().catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
      }
      if (gatewayService) {
        const gateway = gatewayService;
        await Promise.race([
          (async () => {
            await gateway.stop({ cancelRunning: true }).catch(() => undefined);
            await gateway.waitForIdle().catch(() => undefined);
          })(),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
      }
      await Promise.allSettled([
        daemonService.stopAllDaemons(),
        stopAllPluginProcesses(),
        shutdownMcp(),
        vaultService.lock("shutdown"),
        gatewayLock?.release(),
        schedulerLock?.release(),
        apiServer?.close(),
      ]);
    } catch { /* allSettled never rejects; belt for listener errors */ }
    terminalService.killAll();
    agentBrowserService.destroy();
    stopWorkspaceWatcher();
    shutdownChildrenDone = true;
    app.quit();
  })();
});
app.on("window-all-closed", () => {
  if (backgroundMode) return;
  if (process.platform !== "darwin") app.quit();
});
