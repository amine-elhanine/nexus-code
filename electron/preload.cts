import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";

type PlanItem = { content: string; status: "pending" | "in_progress" | "completed" };
type AgentEvent = { type: "status" | "tool" | "token" | "assistant" | "plan" | "error" | "usage" | "subagent" | "artifact" | "thinking" | "context" | "stream-reset"; text: string; timestamp: string; items?: PlanItem[]; artifact?: any };
// Mirrors the server-side session:update patch contract (schemas.ts
// SessionUpdateSchema): title/model only — messages/usage/checkpoints are
// main-owned state and cannot be written from the renderer.
type SessionPatch = { title?: string; model?: { providerId?: string; model?: string; effort?: string } | undefined };
const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);
const subscribe = <T,>(channel: string, listener: (payload: T) => void) => {
  const handler = (_event: IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

const nexusApi = {
  listProjects: () => invoke("projects:list"),
  listProjectsSummary: () => invoke("projects:listSummary"),
  selectProject: () => invoke("project:select"),
  createProject: (name: string, root: string) => invoke("project:create", { name, root }),
  activateProject: (id: string) => invoke("project:activate", id),
  deleteProject: (id: string) => invoke("project:delete", id),
  openProjectFolder: (projectId: string) => invoke("project:openFolder", projectId),
  getActive: () => invoke("project:get-active"),
  listSessions: (projectId: string) => invoke("sessions:list", projectId),
  createSession: (projectId: string, title?: string) => invoke("session:create", projectId, title),
  activateSession: (projectId: string, sessionId: string) => invoke("session:activate", projectId, sessionId),
  deleteSession: (projectId: string, sessionId: string, options?: { deleteFiles?: boolean }) => invoke("session:delete", projectId, sessionId, options),
  updateSession: (projectId: string, sessionId: string, patch: SessionPatch) => invoke("session:update", projectId, sessionId, patch),
  updateProjectMemory: (projectId: string, memory: string) => invoke("memory:project:update", projectId, memory),
  updateProjectFacts: (projectId: string, facts: string) => invoke("memory:project:facts:update", projectId, facts),
  removeProjectFact: (projectId: string, fact: string) => invoke("memory:project:fact:remove", projectId, fact),
  updateSessionMemory: (projectId: string, sessionId: string, memory: string) => invoke("memory:session:update", projectId, sessionId, memory),
  listProviderDefinitions: () => invoke("providers:definitions"),
  listProviders: () => invoke("providers:list"),
  createProvider: (input: { provider: string; label: string; apiKey: string; baseUrl?: string }) => invoke("provider:create", input),
  updateProviderMeta: (providerId: string, patch: { label?: string; baseUrl?: string }) => invoke("provider:updateMeta", providerId, patch),
  updateProviderKey: (providerId: string, apiKey: string) => invoke("provider:updateKey", providerId, apiKey),
  setProviderEnabled: (providerId: string, enabled: boolean) => invoke("provider:setEnabled", providerId, enabled),
  addProviderModels: (providerId: string, models: string[], efforts?: Record<string, string[]>, asSupervisor?: boolean) => invoke("provider:models:add", providerId, models, efforts, asSupervisor),
  updateProviderModel: (providerId: string, model: string, patch: { newName?: string; endpoint?: "" | string; efforts?: string[]; supervisor?: boolean }) => invoke("provider:models:update", providerId, model, patch),
  detectProviderModelEfforts: (providerId: string, model: string) => invoke("provider:model:detect-efforts", providerId, model),
  detectProviderModelContext: (providerId: string, model: string) => invoke("provider:model:detect-context", providerId, model),
  compactSession: (payload?: { sessionId?: string; projectId?: string }) => invoke("session:compact", payload),
  truncateSession: (projectId: string, sessionId: string, fromIndex: number) => invoke("agent:session:truncate", projectId, sessionId, fromIndex),
  forkSession: (projectId: string, sessionId: string, fromIndex: number, newTitle?: string) => invoke("agent:session:fork", projectId, sessionId, fromIndex, newTitle),
  switchSessionBranch: (projectId: string, sessionId: string, forkIndex: number, targetIndex: number) => invoke("agent:session:switchBranch", projectId, sessionId, forkIndex, targetIndex),
  recordMessageFeedback: (payload: { scope: "home" | "code"; projectId?: string; sessionId: string; messageIndex: number; feedback: "up" | "down" | null }) => invoke("session:feedback", payload),
  removeProviderModel: (providerId: string, model: string) => invoke("provider:models:remove", providerId, model),
  removeProvider: (providerId: string) => invoke("provider:remove", providerId),
  fetchProviderModels: (input: { providerId?: string; baseUrl?: string; apiKey?: string }) => invoke("providers:fetch-models", input),
  listMcpServers: () => invoke("mcp:list"),
  saveMcpServer: (server: unknown) => invoke("mcp:save", server),
  removeMcpServer: (serverId: string) => invoke("mcp:remove", serverId),
  testMcpServer: (server: unknown) => invoke("mcp:test", server),
  exportSession: (sessionId: string) => invoke("sessions:export", sessionId),
  getHooksConfig: () => invoke("hooks:config:get"),
  saveHooksConfig: (config: unknown) => invoke("hooks:config:save", config),
  getRulesConfig: () => invoke("rules:config:get"),
  saveRulesConfig: (config: unknown) => invoke("rules:config:save", config),
  getSkillsConfig: () => invoke("skills:config:get"),
  pickSkillFile: () => invoke("skills:pick-file"),
  pickSkillFolder: () => invoke("skills:pick-folder"),
  importSkill: (sourcePath: string, scope: "global" | "project") => invoke("skills:import", { sourcePath, scope }),
  saveSkillsConfig: (config: unknown) => invoke("skills:config:save", config),
  listSkills: () => invoke("skills:list"),
  listHubSkills: () => invoke("skills:hub:list"),
  installHubSkill: (input: { hubSkillId: string; scope?: "global" | "project" }) => invoke("skills:hub:install", input),
  installHubSkillFromUrl: (input: { url: string; scope?: "global" | "project"; force?: boolean }) => invoke("skills:hub:install-url", input),
  searchRemoteHubSkills: (query: string) => invoke("skills:hub:search", query),
  scanMigration: () => invoke("migration:scan"),
  applyMigration: (input: { source: "claude" | "cursor" | "codex" | "openclaw"; itemIds?: string[]; importKeys?: boolean }) => invoke("migration:apply", input),
  readSkillContent: (skillPath: string) => invoke("skills:read", skillPath),
  createSkill: (input: unknown) => invoke("skills:create", input),
  deleteSkill: (skillPath: string) => invoke("skills:delete", skillPath),
  setSkillModes: (skillPath: string, modes: string[]) => invoke("skills:set-modes", { skillPath, modes }),
  changeSkillScope: (skillPath: string, targetScope: "global" | "project") => invoke("skills:change-scope", { skillPath, targetScope }),
  openSkillsFolder: (scope: "global" | "project") => invoke("skills:open-folder", scope),
  onSkillsChanged: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on("skills:changed", handler);
    return () => ipcRenderer.removeListener("skills:changed", handler);
  },
  // Desktop app connectors (Marketplace → Apps)
  listDesktopApps: (force?: boolean) => invoke("desktop-apps:list", force),
  connectDesktopApp: (id: string) => invoke("desktop-apps:connect", id),
  disconnectDesktopApp: (id: string) => invoke("desktop-apps:disconnect", id),
  openDesktopAppInstall: (id: string) => invoke("desktop-apps:open-install", id),
  launchDesktopApp: (id: string) => invoke("desktop-apps:launch", id),
  setDesktopAppModes: (id: string, modes: string[]) => invoke("desktop-apps:set-modes", id, modes),
  getDesktopAppMcpConfig: (appId: string) => invoke("desktop-apps:get-mcp-config", appId),
  saveDesktopAppMcpConfig: (payload: unknown) => invoke("desktop-apps:save-mcp-config", payload),
  testDesktopAppMcpConfig: (payload: unknown) => invoke("desktop-apps:test-mcp-config", payload),
  // App plugin sidebar workspaces (documents opened per session)
  listAppResources: (sessionId: string) => invoke("app-resources:list", sessionId),
  pickAppResource: (appId: string, sessionId: string, mode?: string) => invoke("app-resources:pick", appId, sessionId, mode),
  openAppResource: (input: { appId: string; sessionId: string; path: string; mode?: string }) => invoke("app-resources:open", input),
  setActiveAppResource: (sessionId: string, appId: string, resourceId: string) => invoke("app-resources:set-active", sessionId, appId, resourceId),
  readAppResource: (sessionId: string, resourceId: string) => invoke("app-resources:read", sessionId, resourceId),
  createDesignResource: (sessionId: string, name?: string, mode?: string) => invoke("app-resources:create-design", sessionId, name, mode),
  writeAppResource: (sessionId: string, resourceId: string, content: string) => invoke("app-resources:write", sessionId, resourceId, content),
  deleteAppResource: (sessionId: string, resourceId: string) => invoke("app-resources:delete", sessionId, resourceId),
  openAppResourceExternal: (sessionId: string, resourceId: string) => invoke("app-resources:open-external", sessionId, resourceId),
  listObsidianVaultNotes: () => invoke("app-resources:vault-notes"),
  onAppResourcesChanged: (listener: (payload: { sessionId?: string; appId?: string; resourceId?: string; mode?: string; openPanel?: boolean; reason?: string }) => void) => {
    const handler = (_event: unknown, payload: unknown) => listener((payload || {}) as { sessionId?: string; appId?: string; resourceId?: string; mode?: string; openPanel?: boolean; reason?: string });
    ipcRenderer.on("app-resources:changed", handler);
    return () => ipcRenderer.removeListener("app-resources:changed", handler);
  },
  // Plugin Marketplace
  listMarketplacePlugins: () => invoke("plugins:marketplace:list"),
  listInstalledPlugins: () => invoke("plugins:installed:list"),
  getPluginRegistry: () => invoke("plugins:registry:get"),
  savePluginRegistry: (config: unknown) => invoke("plugins:registry:save", config),
  publishPlugin: () => invoke("plugins:developer:pick-and-publish"),
  pickDevRoot: () => invoke("plugins:devroot:pick"),
  removePublishedPlugin: (id: string) => invoke("plugins:developer:remove", id),
  installPlugin: (entry: unknown) => invoke("plugins:install", entry),
  uninstallPlugin: (id: string) => invoke("plugins:uninstall", id),
  validatePluginManifest: (manifest: unknown) => invoke("plugins:validate-manifest", manifest),
  listExecutablePlugins: () => invoke("plugins:executable:status"),
  enablePlugin: (id: string, approvedPermissions: string[], secrets?: Record<string, string>) => invoke("plugins:enable", id, approvedPermissions, secrets),
  disablePlugin: (id: string) => invoke("plugins:disable", id),
  savePluginSecrets: (id: string, secrets: Record<string, string>) => invoke("plugins:secrets:save", id, secrets),
  listPluginMcpServers: () => invoke("plugins:mcp:list"),
  listCapabilities: (filter?: { kind?: string; mode?: string }) => invoke("capabilities:list", filter ?? {}),
  readPluginUi: (input: { pluginId: string; entry: string }) => invoke("plugins:read-ui", input),
  callPluginTool: (input: { pluginId: string; tool: string; args?: Record<string, unknown>; mode: string }) => invoke("plugins:call-tool", input),
  getSettings: () => invoke("settings:get"),
  saveSettings: (settings: unknown) => invoke("settings:save", settings),
  getAppSettings: () => invoke("app-settings:get"),
  getSandboxConfig: () => invoke("sandbox-config:get"),
  saveSandboxConfig: (input: { commandSandbox: "off" | "auto" | "strict" }) => invoke("sandbox-config:save", input),
  getExecutionBackend: () => invoke("execution-backend:get"),
  saveExecutionBackend: (input: Record<string, unknown>) => invoke("execution-backend:save", input),
  getSearchConfig: () => invoke("search-config:get"),
  saveSearchConfig: (input: unknown) => invoke("search-config:save", input),
  saveAppSettings: (settings: unknown) => invoke("app-settings:save", settings),
  getNotebookParser: () => invoke("notebook:parser:get"),
  saveNotebookParser: (config: unknown) => invoke("notebook:parser:save", config),
  listWorkspace: () => invoke("workspace:list"),
  watchWorkspace: () => invoke("workspace:watch"),
  onWorkspaceChanged: (listener: (payload: { root: string; reason: "fs" | "root-changed"; paths: string[]; timestamp: number }) => void) => subscribe("workspace:changed", listener),
  readFile: (file: string) => invoke("workspace:read", file),
  getWorkspaceGitStatus: () => invoke("workspace:gitStatus"),
  readWorkspaceFileBase64: (file: string) => invoke("workspace:readBase64", file),
  downloadWorkspaceFile: (file: string) => invoke("workspace:downloadFile", file),
  openWorkspaceFile: (file: string) => invoke("workspace:openFile", file),
  readHead: (file: string) => invoke("workspace:readHead", file),
  writeFile: (file: string, content: string) => invoke("workspace:write", file, content),
  saveAttachment: (data: string, filename?: string) => invoke("attachments:save", { data, filename }),
  readAttachment: (url: string) => invoke("attachments:read", url),
  getDiff: () => invoke("workspace:diff"),
  revertFile: (file: string) => invoke("workspace:revert-file", file),
  revertHunk: (file: string, hunkHeader: string) => invoke("workspace:revert-hunk", file, hunkHeader),
  revertAll: () => invoke("workspace:revert-all"),
  stageFile: (file: string) => invoke("workspace:stage-file", file),
  unstageFile: (file: string) => invoke("workspace:unstage-file", file),
  stageAll: () => invoke("workspace:stage-all"),
  unstageAll: () => invoke("workspace:unstage-all"),
  stageHunk: (file: string, hunkHeader: string) => invoke("workspace:stage-hunk", file, hunkHeader),
  commitChanges: (payload: { message: string; stageAllIfEmpty?: boolean }) => invoke("workspace:commit", payload),
  listBranches: () => invoke("workspace:branches"),
  checkoutBranch: (payload: { branch: string; createNew?: boolean }) => invoke("workspace:checkout", payload),
  steerAgent: (payload: { sessionId: string; projectId?: string; scope?: "code" | "home"; message: string }) => invoke("agent:steer", payload),
  restoreCheckpoint: (checkpointId: string) => invoke("checkpoint:restore", checkpointId),
  clearCheckpoints: () => invoke("checkpoint:clear"),
  ensureRepo: () => invoke("project:ensure-repo"),
  getGit: () => invoke("workspace:git"),
  runCommand: (command: string) => invoke("workspace:command", command),

  // Worktrees
  createWorktree: (sessionId: string) => invoke("worktree:create", sessionId),
  getWorktreeStatus: (sessionId: string) => invoke("worktree:status", sessionId),
  mergeWorktree: (sessionId: string, commitMessage?: string) => invoke("worktree:merge", sessionId, commitMessage),
  abortWorktreeMerge: (sessionId?: string) => invoke("worktree:abort-merge", sessionId),
  discardWorktree: (sessionId: string) => invoke("worktree:discard", sessionId),
  getWorktreeDiff: (sessionId: string) => invoke("worktree:diff", sessionId),

  // Artifacts
  listArtifacts: (sessionId: string) => invoke("artifacts:list", sessionId),
  getArtifact: (sessionId: string, filename: string) => invoke("artifacts:get", sessionId, filename),
  updateArtifactStatus: (sessionId: string, filename: string, status: string) => invoke("artifacts:update-status", sessionId, filename, status),

  // Project Rules
  getProjectRules: (projectId: string) => invoke("project:getRules", projectId),

  // Custom Slash Commands
  listCustomCommands: (scope?: "home" | "code" | "notebook") => invoke("commands:listCustom", scope),

  // Background Daemons & Services
  listDaemons: () => invoke("daemons:list"),
  startDaemon: (name: string, command: string, cwd?: string) => invoke("daemons:start", { name, command, cwd }),
  stopDaemon: (id: string) => invoke("daemons:stop", id),
  restartDaemon: (id: string) => invoke("daemons:restart", id),
  removeDaemon: (id: string) => invoke("daemons:remove", id),
  getDaemonLogs: (id: string) => invoke("daemons:logs", id),
  onDaemonLog: (listener: (payload: { id: string; data: string }) => void) => {
    const handler = (_event: IpcRendererEvent, payload: { id: string; data: string }) => listener(payload);
    ipcRenderer.on("daemon:log", handler);
    return () => ipcRenderer.removeListener("daemon:log", handler);
  },

  // Browser External Navigation
  openExternal: (url: string) => invoke("browser:openExternal", url),

  // Agent browser (headless toggle + activity from the agent's window)
  getBrowserHeadless: () => invoke("browser:headless:get"),
  setBrowserHeadless: (value: boolean) => invoke("browser:headless:set", value),
  onBrowserAgentActivity: (listener: (payload: { url: string; timestamp: string; autoFollow?: boolean; forceFollow?: boolean; sessionId?: string; scope?: "home" | "code" }) => void) => {
    const handler = (_event: IpcRendererEvent, payload: { url: string; timestamp: string; autoFollow?: boolean; forceFollow?: boolean; sessionId?: string; scope?: "home" | "code" }) => listener(payload);
    ipcRenderer.on("browser:agent-activity", handler);
    return () => ipcRenderer.removeListener("browser:agent-activity", handler);
  },

  // Agent browser bridge: the main process asks the hidden in-app webview to
  // load pages / run scripts / press keys / screenshot, and awaits the reply.
  // The agent never owns a window — it drives the built-in browser session.
  onAgentBrowserRequest: (handler: (request: { id: string; scope?: string; kind: string; url?: string; js?: string; keyCode?: string; plan?: unknown }) => Promise<unknown>) => {
    const listener = (_event: IpcRendererEvent, request: { id: string; scope?: string; kind: string; url?: string; js?: string; keyCode?: string; plan?: unknown }) => {
      void Promise.resolve()
        .then(() => handler(request))
        .then(
          (reply) => ipcRenderer.send("browser:agent-reply", { id: request.id, reply }),
          (error) => ipcRenderer.send("browser:agent-reply", { id: request.id, reply: { ok: false, error: error instanceof Error ? error.message : String(error) } })
        );
    };
    ipcRenderer.on("browser:agent-request", listener);
    return () => ipcRenderer.removeListener("browser:agent-request", listener);
  },

  // Secure Vault (secrets stay in main; renderer only manages entries and
  // answers metadata-only prompts)
  vaultStatus: () => invoke("vault:status"),
  vaultInitialize: (payload: { passphrase?: string }) => invoke("vault:initialize", payload),
  vaultUnlock: (payload: { passphrase?: string }) => invoke("vault:unlock", payload),
  vaultSetPassphrase: (payload: { passphrase: string }) => invoke("vault:set-passphrase", payload),
  vaultLock: () => invoke("vault:lock"),
  vaultListEntries: (payload?: { type?: string }) => invoke("vault:list-entries", payload ?? {}),
  vaultGetEntry: (id: string) => invoke("vault:get-entry", id),
  vaultCreateEntry: (entry: unknown) => invoke("vault:create-entry", entry),
  vaultUpdateEntry: (payload: { id: string; entry: unknown }) => invoke("vault:update-entry", payload),
  vaultDeleteEntry: (id: string) => invoke("vault:delete-entry", id),
  vaultSetSettings: (patch: unknown) => invoke("vault:set-settings", patch),
  vaultGetAudit: (payload?: { limit?: number }) => invoke("vault:get-audit", payload ?? {}),
  vaultResolveFill: (id: string, decision: "allow_once" | "allow_session" | "deny") => invoke("vault:resolve-fill", { id, decision }),
  vaultCancelUnlock: (id: string) => invoke("vault:cancel-unlock", { id }),
  vaultPending: () => invoke("vault:pending"),
  vaultExportBackup: () => invoke("vault:export-backup"),
  vaultImportBackup: () => invoke("vault:import-backup"),
  onVaultStatus: (listener: (status: any) => void) => subscribe("vault:status", listener),
  onVaultUnlockRequest: (listener: (request: any) => void) => subscribe("vault:unlock-request", listener),
  onVaultUnlockResolved: (listener: (payload: { id: string; sessionId?: string; unlocked: boolean }) => void) => subscribe("vault:unlock-resolved", listener),
  onVaultFillConfirmation: (listener: (request: any) => void) => subscribe("vault:fill-confirmation", listener),
  onVaultFillConfirmationResolved: (listener: (payload: { id: string }) => void) => subscribe("vault:fill-confirmation-resolved", listener),

  // Human takeover handoffs (2FA/CAPTCHA/Cloudflare/email-phone verification)
  getPendingHandoffs: () => invoke("handoff:pending"),
  resolveHandoff: (id: string, decision: "done" | "cancel") => invoke("handoff:resolve", { id, decision }),
  onHandoffRequest: (listener: (request: any) => void) => subscribe("handoff:request", listener),
  onHandoffResolved: (listener: (payload: { id: string; decision: string }) => void) => subscribe("handoff:resolved", listener),

  // Interactive Terminal
  createTerminal: (id: string, cwd?: string, cols?: number, rows?: number) => invoke("terminal:create", { id, cwd, cols, rows }),
  // In-app updates
  getUpdaterState: () => invoke("updater:getState"),
  checkForUpdates: () => invoke("updater:check"),
  quitAndInstallUpdate: () => invoke("updater:quit-and-install"),
  getAppVersion: () => invoke("app:getVersion"),
  onUpdaterStatus: (listener: (state: { status: string; version?: string; percent?: number; message?: string }) => void) => {
    const handler = (_event: IpcRendererEvent, state: { status: string; version?: string; percent?: number; message?: string }) => listener(state);
    ipcRenderer.on("updater:status", handler);
    return () => ipcRenderer.removeListener("updater:status", handler);
  },
  writeTerminal: (id: string, data: string) => invoke("terminal:write", { id, data }),
  killTerminal: (id: string) => invoke("terminal:kill", id),
  resizeTerminal: (id: string, cols: number, rows: number) => invoke("terminal:resize", { id, cols, rows }),
  onTerminalData: (listener: (payload: { id: string; data: string }) => void) => {
    const handler = (_event: IpcRendererEvent, payload: { id: string; data: string }) => listener(payload);
    ipcRenderer.on("terminal:data", handler);
    return () => ipcRenderer.removeListener("terminal:data", handler);
  },

  // Trajectories
  getTrajectory: (sessionId: string) => invoke("trajectory:get", sessionId),
  exportTrajectory: (sessionId: string, format?: "jsonl.gz" | "json" | "json.gz" | "summary") => invoke("trajectory:export", { sessionId, format }),

  // Window controls
  minimizeWindow: () => invoke("window:minimize"),
  maximizeWindow: () => invoke("window:maximize"),
  closeWindow: () => invoke("window:close"),
  isWindowMaximized: () => invoke("window:isMaximized"),
  onWindowMaximizeChange: (listener: (isMax: boolean) => void) => {
    const handler = (_event: IpcRendererEvent, isMax: boolean) => listener(isMax);
    ipcRenderer.on("window:maximize-change", handler);
    return () => ipcRenderer.removeListener("window:maximize-change", handler);
  },

  // Home (isolated general assistant)
  getHome: () => invoke("home:get"),
  listHomeSessions: () => invoke("home:sessions:list"),
  createHomeSession: (title?: string) => invoke("home:sessions:create", title),
  activateHomeSession: (sessionId: string) => invoke("home:sessions:activate", sessionId),
  deleteHomeSession: (sessionId: string, options?: { deleteFiles?: boolean }) => invoke("home:sessions:delete", sessionId, options),
  updateHomeSession: (sessionId: string, patch: unknown) => invoke("home:sessions:update", sessionId, patch),
  runHomeAgent: (payload: { sessionId: string; request: string; images?: string[]; attachments?: any[]; providerId?: string; model?: string; effort?: string; toolMode?: "auto" | "search" | "research" | "canvas" | "image" | "data"; contextWindow?: number; maxOutput?: number }) => invoke("home:run", payload),
  cancelHomeAgent: (sessionId?: string) => invoke("home:cancel", sessionId),
  listHomeFiles: () => invoke("home:files"),
  listHomeSessionFiles: (sessionId: string) => invoke("home:sessionFiles", sessionId),
  listHomeSessionFilesForDeletion: (sessionId: string) => invoke("home:sessionFiles:forDeletion", sessionId),
  getHomeMemory: () => invoke("home:memory:get"),
  updateHomeMemory: (memory: string) => invoke("home:memory:update", memory),
  getHomeMemoryStructured: () => invoke("home:memory:structured"),
  removeHomeMemoryFact: (category: string, fact: string) => invoke("home:memory:fact:remove", { category, fact }),
  readHomeFile: (relativePath: string) => invoke("home:readFile", relativePath),
  writeHomeFile: (relativePath: string, content: string, sessionId?: string) => invoke("home:writeFile", { relPath: relativePath, content, sessionId }),
  downloadHomeFile: (relativePath: string) => invoke("home:download", relativePath),
  openHomeFolder: () => invoke("home:openFolder"),
  openHomeFile: (relativePath: string) => invoke("home:openFile", relativePath),
  truncateHomeSession: (sessionId: string, fromIndex: number) => invoke("home:session:truncate", sessionId, fromIndex),
  forkHomeSession: (sessionId: string, fromIndex: number, newTitle?: string) => invoke("home:session:fork", sessionId, fromIndex, newTitle),
  switchHomeSessionBranch: (sessionId: string, forkIndex: number, targetIndex: number) => invoke("home:session:switchBranch", sessionId, forkIndex, targetIndex),
  getArtifactVersions: (relativePath: string, scope?: "home" | "code") => invoke("home:artifact:versions", relativePath, scope),
  readArtifactVersion: (relativePath: string, version: number, scope?: "home" | "code") => invoke("home:artifact:readVersion", relativePath, version, scope),
  restoreArtifactVersion: (relativePath: string, version: number, scope?: "home" | "code") => invoke("home:artifact:restoreVersion", relativePath, version, scope),
  snapshotArtifactVersion: (relativePath: string, scope?: "home" | "code") => invoke("home:artifact:snapshot", relativePath, scope),
  getVoiceStatus: () => invoke("voice:status"),
  transcribeAudio: (payload: { audioBase64: string; mimeType?: string; providerId?: string; model?: string; language?: string }) => invoke("voice:transcribe", payload),
  synthesizeSpeech: (payload: { text: string; providerId?: string; model?: string; voice?: string }) => invoke("voice:speak", payload),

  // Notebook (isolated agentic RAG per notebook)
  listNotebooks: () => invoke("notebook:list"),
  createNotebook: (name: string, description?: string) => invoke("notebook:create", name, description),
  renameNotebook: (notebookId: string, name: string, description?: string) => invoke("notebook:rename", notebookId, name, description),
  deleteNotebook: (notebookId: string) => invoke("notebook:delete", notebookId),
  notebookStats: (notebookId: string) => invoke("notebook:stats", notebookId),
  notebookSources: (notebookId: string) => invoke("notebook:sources", notebookId),
  notebookPickFiles: (notebookId: string) => invoke("notebook:pickFiles", notebookId),
  notebookUploadContent: (notebookId: string, filename: string, content: string) => invoke("notebook:uploadContent", notebookId, filename, content),
  notebookUploadBase64: (notebookId: string, filename: string, base64: string) => invoke("notebook:uploadBase64", notebookId, filename, base64),
  notebookImportYouTube: (notebookId: string, url: string) => invoke("notebook:importYouTube", notebookId, url),
  notebookImportWebsite: (notebookId: string, url: string) => invoke("notebook:importWebsite", notebookId, url),
  notebookDeleteSource: (notebookId: string, sourceId: string) => invoke("notebook:deleteSource", notebookId, sourceId),
  notebookReindexSource: (notebookId: string, sourceId: string) => invoke("notebook:reindexSource", notebookId, sourceId),
  notebookReindexAll: (notebookId: string) => invoke("notebook:reindexAll", notebookId),
  notebookOutline: (notebookId: string) => invoke("notebook:outline", notebookId),
  notebookDigest: (notebookId: string) => invoke("notebook:digest", notebookId),
  notebookSettings: (notebookId: string) => invoke("notebook:settings:get", notebookId),
  saveNotebookSettings: (notebookId: string, instructions: string) => invoke("notebook:settings:save", notebookId, instructions),
  notebookNotes: (notebookId: string) => invoke("notebook:notes:list", notebookId),
  saveNotebookNote: (input: unknown) => invoke("notebook:notes:save", input),
  deleteNotebookNote: (notebookId: string, noteId: string) => invoke("notebook:notes:delete", notebookId, noteId),
  notebookPassage: (notebookId: string, chunkId: string) => invoke("notebook:passage", notebookId, chunkId),
  notebookDocuments: (notebookId: string) => invoke("notebook:documents:list", notebookId),
  notebookGenerateDocument: (payload: { notebookId: string; kind: "report" | "slides"; format: "docx" | "pdf" | "pptx"; prompt?: string; fileIds?: string[]; providerId?: string; model?: string }) => invoke("notebook:document:generate", payload),
  notebookDeleteDocument: (notebookId: string, docId: string) => invoke("notebook:document:delete", notebookId, docId),
  notebookDownloadDocument: (notebookId: string, docId: string) => invoke("notebook:document:download", notebookId, docId),
  notebookReadDocument: (notebookId: string, docId: string) => invoke("notebook:document:read", notebookId, docId),
  notebookQuizzes: (notebookId: string) => invoke("notebook:quizzes:list", notebookId),
  notebookGenerateQuiz: (payload: { notebookId: string; topic?: string; count?: number; quizType?: "mcq" | "truefalse" | "mixed"; fileIds?: string[]; providerId?: string; model?: string }) => invoke("notebook:quiz:generate", payload),
  notebookDeleteQuiz: (notebookId: string, quizId: string) => invoke("notebook:quiz:delete", notebookId, quizId),
  notebookFlashcards: (notebookId: string) => invoke("notebook:flashcards:list", notebookId),
  notebookGenerateFlashcards: (payload: { notebookId: string; topic?: string; count?: number; fileIds?: string[]; providerId?: string; model?: string }) => invoke("notebook:flashcards:generate", payload),
  notebookDeleteFlashcards: (notebookId: string, setId: string) => invoke("notebook:flashcards:delete", notebookId, setId),
  notebookMindmaps: (notebookId: string) => invoke("notebook:mindmaps:list", notebookId),
  notebookGenerateMindmap: (payload: { notebookId: string; topic?: string; maxNodes?: number; fileIds?: string[]; providerId?: string; model?: string }) => invoke("notebook:mindmaps:generate", payload),
  notebookDeleteMindmap: (notebookId: string, mapId: string) => invoke("notebook:mindmaps:delete", notebookId, mapId),
  notebookSummaries: (notebookId: string) => invoke("notebook:summaries:list", notebookId),
  notebookGenerateSummary: (payload: { notebookId: string; topic?: string; length?: "brief" | "standard" | "detailed"; fileIds?: string[]; providerId?: string; model?: string }) => invoke("notebook:summaries:generate", payload),
  notebookDeleteSummary: (notebookId: string, summaryId: string) => invoke("notebook:summaries:delete", notebookId, summaryId),
  notebookChats: (notebookId: string) => invoke("notebook:chats", notebookId),
  notebookGenerationJobs: (notebookId?: string) => invoke("notebook:generation-jobs:list", notebookId),
  notebookCreateChat: (notebookId: string, title?: string) => invoke("notebook:createChat", notebookId, title),
  notebookDeleteChat: (notebookId: string, chatId: string) => invoke("notebook:deleteChat", notebookId, chatId),
  notebookRetrieve: (notebookId: string, query: string, topK?: number, fileIds?: string[]) => invoke("notebook:retrieve", notebookId, query, topK, fileIds),
  notebookAsk: (payload: { notebookId: string; chatId: string; question: string; fileIds?: string[]; providerId?: string; model?: string; effort?: string; topK?: number }) => invoke("notebook:ask", payload),
  getNotebookEmbedding: () => invoke("notebook:embedding:get"),
  saveNotebookEmbedding: (config: { providerId: string; model: string }) => invoke("notebook:embedding:save", config),
  listEmbeddingProviders: () => invoke("notebook:embedding-providers:list"),
  saveEmbeddingProvider: (provider: unknown) => invoke("notebook:embedding-provider:save", provider),
  removeEmbeddingProvider: (providerId: string) => invoke("notebook:embedding-provider:remove", providerId),
  testEmbeddingProvider: (input: { id?: string; kind: string; baseUrl?: string; apiKey?: string; model: string }) => invoke("notebook:embedding-provider:test", input),
  notebookAudioList: (notebookId: string) => invoke("notebook:audio:list", notebookId),
  notebookAudioGenerate: (payload: { notebookId: string; topic?: string; fileIds?: string[]; providerId?: string; model?: string }) => invoke("notebook:audio:generate", payload),
  notebookAudioDelete: (notebookId: string, audioId: string) => invoke("notebook:audio:delete", notebookId, audioId),
  notebookAudioRead: (notebookId: string, audioId: string) => invoke("notebook:audio:read", notebookId, audioId),
  notebookAudioDownload: (notebookId: string, audioId: string) => invoke("notebook:audio:download", notebookId, audioId),

  listLearnedLessons: () => invoke("self-improve:lessons:list"),
  deleteLearnedLesson: (lessonId: string) => invoke("self-improve:lessons:delete", { lessonId }),
  getTelemetrySummary: () => invoke("self-improve:telemetry:summary"),
  promoteDraftSkill: (skillPath: string) => invoke("self-improve:skills:promote", { skillPath }),
  getSkillStats: () => invoke("self-improve:skills:stats"),
  getMemoryStats: () => invoke("self-improve:memory:stats"),
  getUserModel: () => invoke("self-improve:user-model:get"),
  consolidateMemory: () => invoke("self-improve:memory:consolidate"),
  listSkillPatchCandidates: () => invoke("self-improve:skill-candidates:list"),
  applySkillPatchCandidate: (id: string) => invoke("self-improve:skill-candidates:apply", { id }),
  dismissSkillPatchCandidate: (id: string) => invoke("self-improve:skill-candidates:dismiss", { id }),
  registerVisualDocument: (html: string) => invoke("visual:register", html),
  registerVisualPreview: (payload: { scope: "code" | "home"; filePath: string; html?: string }) => invoke("visual:registerPreview", payload),
  unregisterVisualDocument: (id: string) => invoke("visual:unregister", id),

  // Scheduled (cron) tasks
  listScheduledJobs: () => invoke("scheduler:list"),
  createScheduledJob: (input: Record<string, unknown>) => invoke("scheduler:create", input),
  updateScheduledJob: (id: string, patch: Record<string, unknown>) => invoke("scheduler:update", id, patch),
  deleteScheduledJob: (id: string) => invoke("scheduler:delete", id),
  runScheduledJobNow: (id: string) => invoke("scheduler:run-now", id),
  cancelScheduledJob: (id: string) => invoke("scheduler:cancel", id),
  describeCron: (cron: string) => invoke("scheduler:describe-cron", cron),
  getBackgroundMode: () => invoke("scheduler:background:get"),
  setBackgroundMode: (enabled: boolean) => invoke("scheduler:background:set", enabled),
  onScheduledJobsChanged: (listener: (jobs: unknown[]) => void) => {
    const handler = (_event: IpcRendererEvent, jobs: unknown[]) => listener(jobs);
    ipcRenderer.on("scheduler:changed", handler);
    return () => ipcRenderer.removeListener("scheduler:changed", handler);
  },
  onSchedulerRunFinished: (listener: (payload: { jobId: string; run: any }) => void) => {
    const handler = (_event: IpcRendererEvent, payload: { jobId: string; run: any }) => listener(payload);
    ipcRenderer.on("scheduler:run-finished", handler);
    return () => ipcRenderer.removeListener("scheduler:run-finished", handler);
  },

  // Omnichannel gateway channels
  listChannels: () => invoke("channels:list"),
  saveChannel: (payload: Record<string, unknown>) => invoke("channels:save", payload),
  deleteChannel: (id: string) => invoke("channels:delete", id),
  // Profiles & Persona (Phase 8)
  listProfiles: () => invoke("profiles:list"),
  createProfile: (input: { name: string; id?: string; description?: string }) => invoke("profiles:create", input),
  switchProfile: (id: string) => invoke("profiles:switch", id),
  deleteProfile: (id: string) => invoke("profiles:delete", id),
  getPersona: () => invoke("persona:get"),
  setPersona: (id: string) => invoke("persona:set", id),
  saveSoulFile: (content: string) => invoke("persona:save-soul", content),

  testChannel: (payload: { id?: string; kind?: "telegram" | "discord" | "slack"; token?: string; appToken?: string }) => invoke("channels:test", payload),
  getGatewayStatus: () => invoke("channels:status"),
  onGatewayStatus: (listener: (status: any) => void) => {
    const handler = (_event: IpcRendererEvent, status: any) => listener(status);
    ipcRenderer.on("gateway:status", handler);
    return () => ipcRenderer.removeListener("gateway:status", handler);
  },
  onGatewayRunFinished: (listener: (info: any) => void) => {
    const handler = (_event: IpcRendererEvent, info: any) => listener(info);
    ipcRenderer.on("gateway:run-finished", handler);
    return () => ipcRenderer.removeListener("gateway:run-finished", handler);
  },

  runAgent: (payload: { request: string; images?: string[]; attachments?: Array<{ url: string; name: string; mimeType: string; size: number }>; providerId?: string; model?: string; effort?: string; contextWindow?: number; maxOutput?: number; mode?: string; sessionId?: string; projectId?: string }) => invoke("agent:run", payload),
  cancelAgent: (sessionId?: string) => invoke("agent:cancel", sessionId),
  getActiveAgentRuns: () => invoke("agent:active-runs"),
  resolveCommandApproval: (id: string, decision: "once" | "session" | "deny") => invoke("command:approval", { id, decision }),
  getPendingApprovals: () => invoke("approvals:pending"),
  resolveUserQuestion: (id: string, answers?: Record<string, string> | null, cancelled?: boolean) => invoke("question:resolve", { id, answers, cancelled }),
  getPendingUserQuestions: () => invoke("question:pending"),
  onUserQuestionRequest: (listener: (request: { id: string; sessionId: string; questions: Array<{ header: string; question: string; options: string[] }> }) => void) => {
    const handler = (_event: IpcRendererEvent, request: { id: string; sessionId: string; questions: Array<{ header: string; question: string; options: string[] }> }) => listener(request);
    ipcRenderer.on("question:request", handler);
    return () => ipcRenderer.removeListener("question:request", handler);
  },
  onCommandApprovalRequest: (listener: (request: { id: string; runId?: string; command: string; cwd: string; reason: string; approvalKey?: string; createdAt: string }) => void) => {
    const handler = (_event: IpcRendererEvent, request: { id: string; runId?: string; command: string; cwd: string; reason: string; approvalKey?: string; createdAt: string }) => listener(request);
    ipcRenderer.on("command:approval-request", handler);
    return () => ipcRenderer.removeListener("command:approval-request", handler);
  },
  onAgentEvent: (listener: (event: AgentEvent) => void) => {
    const handler = (_event: IpcRendererEvent, payload: AgentEvent) => listener(payload);
    ipcRenderer.on("agent:event", handler);
    return () => ipcRenderer.removeListener("agent:event", handler);
  },
  onNotebookJobProgress: (listener: (progress: { notebookId: string; sourceId: string; status: string; chunks?: number; error?: string; detail?: string }) => void) => {
    const handler = (_event: IpcRendererEvent, payload: { notebookId: string; sourceId: string; status: string; chunks?: number; error?: string; detail?: string }) => listener(payload);
    ipcRenderer.on("notebook:progress", handler);
    return () => ipcRenderer.removeListener("notebook:progress", handler);
  },
};

contextBridge.exposeInMainWorld("nexus", nexusApi);
