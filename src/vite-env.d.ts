/// <reference types="vite/client" />

type PlanItem = { content: string; status: "pending" | "in_progress" | "completed" };
type AgentUsage = { inputTokens: number; outputTokens: number; totalTokens: number; estimatedCost: number | null };
type AgentContextSnapshot = { usedTokens: number; contextWindow: number; compactionThreshold: number; estimated: boolean; providerId?: string; model?: string; breakdown?: AgentContextBreakdownEntry[] };
type AgentContextBreakdownEntry = { label: string; tokens: number };
type SubagentRole = string;
type SubagentStep = { toolName: string; summary?: string; timestamp: string };
type SubagentItem = { id: string; role: SubagentRole; task: string; status: "running" | "completed" | "failed"; steps: SubagentStep[]; output?: string; thinking?: string; usage?: AgentUsage };
type ArtifactStatus = "draft" | "pending_approval" | "approved" | "completed" | "rejected";
type ArtifactItem = { id: string; sessionId: string; name: string; filename: string; path: string; content: string; status: ArtifactStatus; userFacing: boolean; requestFeedback: boolean; createdAt: string; updatedAt: string };
type AgentEvent = { type: "status" | "tool" | "token" | "assistant" | "plan" | "error" | "usage" | "context" | "subagent" | "artifact" | "thinking" | "stream-reset"; sessionId: string; text: string; timestamp: string; items?: PlanItem[]; usage?: AgentUsage; context?: AgentContextSnapshot; subagent?: SubagentItem; artifact?: ArtifactItem; detail?: string };
type ProviderDefinition = { id: string; label: string; packageName: string; envKey: string; defaultBaseUrl?: string; models: string[]; modelEfforts?: Record<string, string[]> };
type ProviderConfig = { id: string; label: string; provider: string; apiKey: string; baseUrl?: string; models: string[]; modelEndpoints?: Partial<Record<string, ChatEndpointKind>>; modelEfforts?: Partial<Record<string, string[]>> };
type ChatEndpointKind = "chat" | "responses" | "messages";
type ChatAttachment = { url: string; name: string; mimeType: string; size: number };
type SessionRecord = { id: string; title: string; createdAt: string; updatedAt: string; memory: string; checkpointId?: string; checkpointIds?: string[]; usage?: AgentUsage; messages: Array<{ role: "user" | "assistant" | "event"; text: string; images?: string[]; attachments?: ChatAttachment[]; kind?: AgentEvent["type"]; createdAt: string; plan?: PlanItem[]; usage?: AgentUsage; context?: AgentContextSnapshot; subagent?: SubagentItem }>; model?: { providerId: string; model: string; effort?: string } };
type ProjectRecord = { id: string; name: string; root: string; createdAt: string; updatedAt: string; memory: string; sessions: SessionRecord[] };
type ActiveContext = { project: ProjectRecord; session: SessionRecord | null } | null;
type WorkspaceDiffFile = { path: string; directory: string; name: string; additions: number; deletions: number; status: string; patch: string };
type McpTransport = "stdio" | "http" | "sse";
type McpServerConfig = { id: string; name: string; enabled: boolean; transport: McpTransport; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> };
type McpTestResult = { ok: boolean; tools: string[]; error?: string };
type SkillInfo = { name: string; description: string; path: string; source: "global" | "project" | "system"; modes: string[] };
type TrajectoryStep = { step_index: number; timestamp: string; source: string; type: string; content: string; thinking?: string; tool_calls?: Array<{ name: string; args: any }>; usage?: AgentUsage };
type ScheduledJobRun = { id: string; trigger: "schedule" | "manual"; startedAt: string; finishedAt: string; durationMs: number; status: "success" | "failed" | "cancelled"; sessionId?: string; verification?: string; responsePreview?: string; error?: string };
type ScheduledJobRecord = { id: string; name: string; prompt: string; cron: string; enabled: boolean; target?: "home" | "code"; mode: "plan" | "ask" | "auto" | "full"; projectId?: string; projectRoot?: string; providerId?: string; model?: string; createdAt: string; updatedAt: string; nextRunAt?: string; lastRunAt?: string; lastStatus?: "success" | "failed" | "cancelled" | "running"; lastError?: string; lastSessionId?: string; runCount: number; runs: ScheduledJobRun[] };
type ScheduledJobInput = { name: string; prompt: string; cron: string; enabled?: boolean; target?: "home" | "code"; mode?: "plan" | "ask" | "auto" | "full"; projectId?: string; projectRoot?: string; providerId?: string; model?: string };
type ChannelConfigView = { id: string; kind: "telegram"; name: string; enabled: boolean; token: string; hasToken: boolean; allowedChatIds: string[]; agentMode?: "home" | "code"; sessionId?: string; projectId?: string; projectRoot?: string; mode: "plan" | "ask" | "auto" | "full"; providerId?: string; model?: string; createdAt: string; updatedAt: string };
type ChannelInput = { id?: string; kind: "telegram"; name: string; enabled?: boolean; token?: string; allowedChatIds?: string[]; agentMode?: "home" | "code"; sessionId?: string; projectId?: string; projectRoot?: string; mode?: "plan" | "ask" | "auto" | "full"; providerId?: string; model?: string };
type GatewayChannelStatusView = { id: string; kind: string; name: string; enabled: boolean; running: boolean; botUsername?: string; error?: string; allowedChats: number };
type GatewayStatusView = { channels: GatewayChannelStatusView[]; activeRuns: number };

type UpdaterState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "up-to-date"; version: string }
  | { status: "available"; version: string }
  | { status: "downloading"; version: string; percent: number }
  | { status: "downloaded"; version: string }
  | { status: "error"; message: string };

type DesktopAppMcpPluginView = { id: string; title: string; description: string; tools: string[] };
type DesktopAppStatusView = { id: string; name: string; vendor: string; description: string; category: string; extensions: string[]; installed: boolean; installedPath?: string; connected: boolean; connectedAt?: string; downloadUrl: string; installCommand?: string; opensFiles: boolean; vaults?: string[]; mcpServer?: DesktopAppMcpPluginView; modes?: string[] };
type AppResourceView = { id: string; appId: string; sessionId: string; name: string; originalPath: string; storedPath: string; imported: boolean; mode?: string; active?: boolean; size?: number; openedAt: string; updatedAt: string };
type AppResourceFileView = AppResourceView & { base64: string; mime: string; exists: boolean };
type ObsidianVaultNoteView = { vault: string; path: string; relativePath: string; title: string };
export interface NexusApi {
  listProjects: () => Promise<ProjectRecord[]>;
  selectProject: () => Promise<{ project: ProjectRecord; session: SessionRecord } | null>;
  createProject: (name: string, root: string) => Promise<{ project: ProjectRecord; session: SessionRecord }>;
  activateProject: (id: string) => Promise<{ project: ProjectRecord; session: SessionRecord }>;
  deleteProject: (id: string) => Promise<ProjectRecord[]>;
  getActive: () => Promise<ActiveContext>;
  listSessions: (projectId: string) => Promise<SessionRecord[]>;
  createSession: (projectId: string, title?: string) => Promise<SessionRecord>;
  activateSession: (projectId: string, sessionId: string) => Promise<SessionRecord>;
  deleteSession: (projectId: string, sessionId: string, options?: { deleteFiles?: boolean }) => Promise<ProjectRecord>;
  updateSession: (
    projectId: string,
    sessionId: string,
    // Mirrors SessionUpdateSchema: title/model only — messages/usage are
    // main-owned state, not writable from the renderer.
    patch: { title?: string; model?: { providerId?: string; model?: string; effort?: string } | undefined },
  ) => Promise<SessionRecord>;
  updateProjectMemory: (projectId: string, memory: string) => Promise<ProjectRecord>;
  updateProjectFacts: (projectId: string, facts: string) => Promise<ProjectRecord>;
  removeProjectFact: (projectId: string, fact: string) => Promise<ProjectRecord>;
  updateSessionMemory: (projectId: string, sessionId: string, memory: string) => Promise<SessionRecord>;
  listProviderDefinitions: () => Promise<ProviderDefinition[]>;
  listProviders: () => Promise<ProviderConfig[]>;
  createProvider: (input: { provider: string; label: string; apiKey: string; baseUrl?: string }) => Promise<ProviderConfig>;
  updateProviderMeta: (providerId: string, patch: { label?: string; baseUrl?: string }) => Promise<ProviderConfig>;
  updateProviderKey: (providerId: string, apiKey: string) => Promise<ProviderConfig>;
  setProviderEnabled: (providerId: string, enabled: boolean) => Promise<ProviderConfig>;
  addProviderModels: (providerId: string, models: string[], efforts?: Record<string, string[]>, asSupervisor?: boolean) => Promise<ProviderConfig>;
  updateProviderModel: (providerId: string, model: string, patch: { newName?: string; endpoint?: "" | string; efforts?: string[]; supervisor?: boolean }) => Promise<ProviderConfig>;
  detectProviderModelEfforts: (providerId: string, model: string) => Promise<string[]>;
  detectProviderModelContext: (providerId: string, model: string) => Promise<{ contextWindow: number; maxOutput?: number; tokenizer?: string; modality?: string }>;
  compactSession: (payload?: { sessionId?: string; projectId?: string }) => Promise<{ originalTokens: number; compactedTokens: number; freedTokens: number; contextWindow?: number; threshold?: number; notice?: string }>;
  truncateSession: (projectId: string, sessionId: string, fromIndex: number) => Promise<SessionRecord>;
  forkSession: (projectId: string, sessionId: string, fromIndex: number, newTitle?: string) => Promise<SessionRecord>;
  removeProviderModel: (providerId: string, model: string) => Promise<ProviderConfig>;
  removeProvider: (providerId: string) => Promise<ProviderConfig[]>;
  fetchProviderModels: (input: { providerId?: string; baseUrl?: string; apiKey?: string }) => Promise<string[] | { models: string[]; modelEfforts?: Record<string, string[]>; defaultEfforts?: Record<string, string> }>;
  listMcpServers: () => Promise<McpServerConfig[]>;
  saveMcpServer: (server: Partial<McpServerConfig> & { name: string; transport: McpTransport }) => Promise<McpServerConfig[]>;
  removeMcpServer: (serverId: string) => Promise<McpServerConfig[]>;
  testMcpServer: (server: Partial<McpServerConfig>) => Promise<McpTestResult>;
  exportSession: (sessionId: string) => Promise<string>;
  getHooksConfig: () => Promise<{ enabled: boolean }>;
  saveHooksConfig: (config: { enabled: boolean }) => Promise<{ enabled: boolean }>;
  getRulesConfig: () => Promise<{ enabled: boolean }>;
  saveRulesConfig: (config: { enabled: boolean }) => Promise<{ enabled: boolean }>;
  getSkillsConfig: () => Promise<{ enabled: boolean }>;
  pickSkillFile: () => Promise<string[]>;
  pickSkillFolder: () => Promise<string[]>;
  importSkill: (sourcePath: string, scope: "global" | "project") => Promise<SkillInfo | null>;
  saveSkillsConfig: (config: { enabled: boolean }) => Promise<{ enabled: boolean }>;
  listSkills: () => Promise<SkillInfo[]>;
  listHubSkills: () => Promise<Array<{ id: string; name: string; description: string; pluginId: string; pluginName: string; version?: string; author?: string; modes: string[]; installed: boolean; installedScope?: "global" | "project" }>>;
  installHubSkill: (input: { hubSkillId: string; scope?: "global" | "project" }) => Promise<SkillInfo>;
  installHubSkillFromUrl: (input: { url: string; scope?: "global" | "project" }) => Promise<SkillInfo>;
  scanMigration: () => Promise<{ homeDir: string; projectRoot: string; sources: Array<{ source: "claude" | "cursor" | "codex" | "openclaw"; label: string; detected: boolean; items: Array<{ id: string; source: string; kind: string; label: string; detail?: string; selectedByDefault: boolean; requiresProject?: boolean }> }> }>;
  applyMigration: (input: { source: "claude" | "cursor" | "codex" | "openclaw"; itemIds?: string[]; importKeys?: boolean }) => Promise<{ source: string; imported: Array<{ id: string; label: string; destination: string }>; skipped: Array<{ id: string; label: string; reason: string }>; memoryAdded: number; mcpAdded: number; keysAdded: number }>;
  readSkillContent: (skillPath: string) => Promise<string>;
  createSkill: (input: { name: string; description?: string; scope: "global" | "project"; content?: string; modes?: string[] }) => Promise<SkillInfo>;
  deleteSkill: (skillPath: string) => Promise<void>;
  setSkillModes: (skillPath: string, modes: string[]) => Promise<SkillInfo>;
  changeSkillScope: (skillPath: string, targetScope: "global" | "project") => Promise<SkillInfo>;
  openSkillsFolder: (scope: "global" | "project") => Promise<boolean>;
  onSkillsChanged?: (listener: () => void) => () => void;
  listMarketplacePlugins: () => Promise<Array<{ id: string; name: string; description?: string; version?: string; author?: string; source: string; capabilities?: string[]; modes?: string[]; installed?: boolean; installedVersion?: string }>>;
  listInstalledPlugins: () => Promise<Array<{ name: string; dir: string; manifest: { id?: string; version?: string; modes?: unknown } }>>;
  getPluginRegistry: () => Promise<{ registryUrl?: string; devRoot?: string; developerCatalog?: Array<{ id: string; name: string; description?: string; version?: string; author?: string; source: string; capabilities?: string[]; modes?: string[] }> }>;
  savePluginRegistry: (config: unknown) => Promise<unknown>;
  publishPlugin: () => Promise<unknown>;
  pickDevRoot: () => Promise<string | null>;
  removePublishedPlugin: (id: string) => Promise<void>;
  installPlugin: (entry: unknown) => Promise<unknown>;
  uninstallPlugin: (id: string) => Promise<void>;
  validatePluginManifest: (manifest: unknown) => Promise<{ ok: boolean; manifest?: Record<string, unknown>; errors?: Array<{ field: string; message: string }> }>;
  listExecutablePlugins: () => Promise<Array<{ id: string; dir: string; status: string; error?: string; capabilities: string[]; grantedPermissions: string[]; mcpServers?: Array<{ id: string; name?: string; description?: string; transport: "stdio" | "http" | "sse"; command?: string; url?: string }>; requiredSecrets?: Array<{ key: string; label?: string; description?: string; optional?: boolean }>; configuredSecrets?: Record<string, string>; manifest?: { id: string; name: string; version: string; apiVersion: string; description: string; capabilities: string[]; modes?: string[]; modesImplicit: boolean; permissions: string[]; ui: Array<{ slot: string; title: string; entry?: string }>; mcp?: Array<{ id: string; name?: string; description?: string; transport: string }> } }>>;
  enablePlugin: (id: string, approvedPermissions: string[], secrets?: Record<string, string>) => Promise<{ id: string; status: string; capabilities: string[] }>;
  disablePlugin: (id: string) => Promise<{ ok: boolean; removed: string[] }>;
  savePluginSecrets: (id: string, secrets: Record<string, string>) => Promise<{ ok: boolean; configuredSecrets: Record<string, string> }>;
  listPluginMcpServers: () => Promise<Array<{ id: string; pluginId: string; name: string; description: string; transport: "stdio" | "http" | "sse"; target: string; modes: string[] }>>;
  listCapabilities: (filter?: { kind?: string; mode?: string }) => Promise<Array<{ id: string; kind: string; owner: string; name: string; description: string; modes: string[]; permissions: string[]; registeredAt: string }>>;
  readPluginUi: (input: { pluginId: string; entry: string }) => Promise<{ title: string; slot: string; html: string }>;
  callPluginTool: (input: { pluginId: string; tool: string; args?: Record<string, unknown>; mode: string }) => Promise<{ ok: boolean; result?: unknown; error?: string; code?: string }>;
  getSettings: () => Promise<Record<string, unknown>>;
  saveSettings: (settings: unknown) => Promise<unknown>;
  getAppSettings: () => Promise<{ browserHeadless?: boolean; editPolicy?: "auto" | "ask"; homeLayoutVisuals?: "auto" | "rich" | "simple"; supervisorEnabled?: boolean; supervisorProviderId?: string; supervisorModel?: string; supervisorEffort?: string; supervisorTrigger?: "adaptive" | "always"; notebookRerankEnabled?: boolean; notebookRerankProviderId?: string; notebookRerankModel?: string; notebookVisionEnabled?: boolean; notebookVisionProviderId?: string; notebookVisionModel?: string; theme?: string; commandSandbox?: string; runInBackground?: boolean }>;
  getExecutionBackend: () => Promise<{ executionBackend: { kind: "local" | "docker" | "ssh"; dockerImage?: string; sshTarget?: string; sshPort?: number; sshRoot?: string }; platform?: string }>;
  saveExecutionBackend: (input: { kind: "local" | "docker" | "ssh"; dockerImage?: string; sshTarget?: string; sshPort?: number; sshRoot?: string }) => Promise<{ executionBackend: { kind: "local" | "docker" | "ssh"; dockerImage?: string; sshTarget?: string; sshPort?: number; sshRoot?: string } }>;
  getSearchConfig?: () => Promise<{ backend?: string; searxngBaseUrl?: string; hasTavilyKey?: boolean; hasBraveKey?: boolean; hasExaKey?: boolean }>;
  saveSearchConfig?: (input: { backend?: string; tavilyKey?: string | null; braveKey?: string | null; exaKey?: string | null; searxngBaseUrl?: string | null }) => Promise<unknown>;
  saveAppSettings: (settings: unknown) => Promise<unknown>;
  getNotebookParser: () => Promise<{ provider: "local" | "llamaparse"; enabled: boolean; apiKey: string; baseUrl: string; tier: string; version: string; timeoutSeconds: number }>;
  saveNotebookParser: (config: unknown) => Promise<unknown>;
  listWorkspace: () => Promise<string[]>;
  readFile: (file: string) => Promise<{ file: string; content: string; lines: number }>;
  readWorkspaceFileBase64: (file: string) => Promise<{ name: string; path: string; size: number; base64: string }>;
  getWorkspaceGitStatus: () => Promise<Array<{ path: string; code: string }>>;
  downloadWorkspaceFile: (file: string) => Promise<string | null>;
  readHead: (file: string) => Promise<string>;
  writeFile: (file: string, content: string) => Promise<{ file: string; content: string; lines: number }>;
  saveAttachment: (data: string, filename?: string) => Promise<{ fileName: string; filePath: string; url: string }>;
  readAttachment: (url: string) => Promise<{ base64: string; fileName: string; mimeType: string; size: number }>;
  getDiff: () => Promise<WorkspaceDiffFile[]>;
  revertFile: (file: string) => Promise<boolean>;
  revertHunk: (file: string, hunkHeader: string) => Promise<boolean>;
  revertAll: () => Promise<boolean>;
  stageFile: (file: string) => Promise<boolean>;
  unstageFile: (file: string) => Promise<boolean>;
  stageAll: () => Promise<boolean>;
  unstageAll: () => Promise<boolean>;
  stageHunk: (file: string, hunkHeader: string) => Promise<boolean>;
  commitChanges: (payload: { message: string; stageAllIfEmpty?: boolean }) => Promise<{ commitHash: string; branch: string; summary: string }>;
  listBranches: () => Promise<{ current: string; branches: string[] }>;
  checkoutBranch: (payload: { branch: string; createNew?: boolean }) => Promise<{ branch: string }>;
  steerAgent: (payload: { sessionId: string; projectId?: string; scope?: "code" | "home"; message: string }) => Promise<{ queued: boolean; activeRun: boolean; queueLength: number }>;
  restoreCheckpoint: (checkpointId: string) => Promise<boolean>;
  clearCheckpoints: () => Promise<boolean>;
  ensureRepo: () => Promise<{ alreadyRepo: boolean; initialized: boolean }>;
  getGit: () => Promise<{ isRepository: boolean; branch: string; status: string[]; aheadBehind: string }>;
  runCommand: (command: string) => Promise<string>;
  resolveCommandApproval: (id: string, decision: "once" | "session" | "deny") => Promise<boolean>;
  getPendingApprovals?: () => Promise<Array<{ id: string; runId?: string; command: string; cwd: string; reason: string; approvalKey?: string; createdAt: string }>>;
  getPendingUserQuestions?: () => Promise<Array<{ id: string; sessionId: string; questions: Array<{ header: string; question: string; options: string[] }> }>>;
  onCommandApprovalRequest: (listener: (request: { id: string; runId?: string; command: string; cwd: string; reason: string; approvalKey?: string; createdAt: string }) => void) => () => void;

  // Worktrees
  createWorktree: (sessionId: string) => Promise<{ worktreePath: string; branch: string; isNew: boolean }>;
  getWorktreeStatus: (sessionId: string) => Promise<{ isGit: boolean; worktree: { worktreePath: string; branch: string } | null }>;
  mergeWorktree: (sessionId: string, commitMessage?: string) => Promise<{ success: boolean; mergedBranch: string; error?: string }>;
  discardWorktree: (sessionId: string) => Promise<boolean>;
  getWorktreeDiff: (sessionId: string) => Promise<WorkspaceDiffFile[]>;

  // Artifacts
  listArtifacts: (sessionId: string) => Promise<ArtifactItem[]>;
  getArtifact: (sessionId: string, filename: string) => Promise<ArtifactItem | null>;
  updateArtifactStatus: (sessionId: string, filename: string, status: ArtifactStatus) => Promise<ArtifactItem | null>;

  // Project Rules
  getProjectRules: (projectId: string) => Promise<{ hasRules: boolean; ruleFiles: Array<{ filename: string; relativePath: string; content: string; source: string }>; combinedPromptSection: string }>;

  // Custom Slash Commands (optional area scope filter)
  listCustomCommands: (scope?: "home" | "code" | "notebook") => Promise<Array<{ command: string; name: string; description: string; mode?: "plan" | "auto" | "ask"; promptTemplate: string; source: "builtin" | "project"; filePath?: string; scope?: "all" | "home" | "code" | "notebook" }>>;

  // Background Daemons & Services
  listDaemons: () => Promise<Array<{ id: string; name: string; command: string; cwd: string; status: "running" | "stopped" | "crashed"; pid?: number; port?: number; startTime: string; logsCount: number }>>;
  startDaemon: (name: string, command: string, cwd?: string) => Promise<{ id: string; name: string; command: string; cwd: string; status: "running" | "stopped" | "crashed"; pid?: number; port?: number; startTime: string; logsCount: number }>;
  stopDaemon: (id: string) => Promise<boolean>;
  restartDaemon: (id: string) => Promise<boolean>;
  removeDaemon: (id: string) => Promise<boolean>;
  getDaemonLogs: (id: string) => Promise<string[]>;
  onDaemonLog: (listener: (payload: { id: string; data: string }) => void) => () => void;

  // Browser External Navigation
  openExternal: (url: string) => Promise<boolean>;

  // Desktop App Connectors (Marketplace → Apps)
  listDesktopApps: (force?: boolean) => Promise<DesktopAppStatusView[]>;
  connectDesktopApp: (id: string) => Promise<DesktopAppStatusView[]>;
  disconnectDesktopApp: (id: string) => Promise<DesktopAppStatusView[]>;
  openDesktopAppInstall: (id: string) => Promise<boolean>;
  launchDesktopApp: (id: string) => Promise<boolean>;
  setDesktopAppModes: (id: string, modes: string[]) => Promise<DesktopAppStatusView[]>;

  // App plugin sidebar workspaces (session-scoped opened documents)
  listAppResources: (sessionId: string) => Promise<AppResourceView[]>;
  pickAppResource: (appId: string, sessionId: string, mode?: string) => Promise<AppResourceView | null>;
  openAppResource: (input: { appId: string; sessionId: string; path: string; mode?: string }) => Promise<AppResourceView>;
  setActiveAppResource: (sessionId: string, appId: string, resourceId: string) => Promise<AppResourceView[]>;
  readAppResource: (sessionId: string, resourceId: string) => Promise<AppResourceFileView>;
  deleteAppResource: (sessionId: string, resourceId: string) => Promise<{ removed: AppResourceView; resources: AppResourceView[] }>;
  openAppResourceExternal: (sessionId: string, resourceId: string) => Promise<boolean>;
  listObsidianVaultNotes: () => Promise<ObsidianVaultNoteView[]>;
  onAppResourcesChanged: (listener: (payload: { sessionId?: string; appId?: string; resourceId?: string; mode?: string; openPanel?: boolean; reason?: string }) => void) => () => void;

  // Agent browser (headless toggle + activity from the agent's window)
  getBrowserHeadless: () => Promise<boolean>;
  setBrowserHeadless: (value: boolean) => Promise<boolean>;
  onBrowserAgentActivity: (listener: (payload: { url: string; timestamp: string; autoFollow?: boolean; forceFollow?: boolean; sessionId?: string; scope?: "home" | "code" }) => void) => () => void;
  // Agent browser bridge: main asks the hidden in-app webviews to act.
  onAgentBrowserRequest: (
    handler: (request: { id: string; scope?: string; kind: string; url?: string; js?: string; keyCode?: string }) => Promise<unknown>
  ) => () => void;

  // Interactive Terminal
  createTerminal: (id: string, cwd?: string, cols?: number, rows?: number) => Promise<boolean>;
  // In-app updates
  getUpdaterState: () => Promise<UpdaterState>;
  checkForUpdates: () => Promise<UpdaterState>;
  quitAndInstallUpdate: () => Promise<boolean>;
  getAppVersion: () => Promise<string>;
  onUpdaterStatus: (listener: (state: UpdaterState) => void) => () => void;
  writeTerminal: (id: string, data: string) => Promise<boolean>;
  killTerminal: (id: string) => Promise<boolean>;
  resizeTerminal: (id: string, cols: number, rows: number) => Promise<boolean>;
  onTerminalData: (listener: (payload: { id: string; data: string }) => void) => () => void;

  // Trajectories
  getTrajectory: (sessionId: string) => Promise<TrajectoryStep[]>;

  // Window Controls
  minimizeWindow: () => Promise<void>;
  maximizeWindow: () => Promise<boolean>;
  closeWindow: () => Promise<void>;
  isWindowMaximized: () => Promise<boolean>;
  onWindowMaximizeChange?: (listener: (isMax: boolean) => void) => () => void;

  // Home (isolated general assistant)
  getHome: () => Promise<{ project: ProjectRecord; root: string }>;
  listHomeSessions: () => Promise<SessionRecord[]>;
  createHomeSession: (title?: string) => Promise<SessionRecord>;
  activateHomeSession: (sessionId: string) => Promise<SessionRecord | null>;
  deleteHomeSession: (sessionId: string, options?: { deleteFiles?: boolean }) => Promise<{ success: boolean }>;
  updateHomeSession: (sessionId: string, patch: Partial<SessionRecord>) => Promise<SessionRecord>;
  runHomeAgent: (payload: { sessionId: string; request: string; images?: string[]; attachments?: ChatAttachment[]; providerId?: string; model?: string; effort?: string; toolMode?: "auto" | "search" | "research" | "canvas" | "image" | "data"; contextWindow?: number; maxOutput?: number }) => Promise<string>;
  cancelHomeAgent: (sessionId?: string) => Promise<boolean>;
  listHomeFiles: () => Promise<Array<{ path: string; name: string; size: number; modified: string }>>;
  listHomeSessionFiles: (sessionId: string) => Promise<Array<{ path: string; name: string; size: number; modified: string }>>;
  listHomeSessionFilesForDeletion: (sessionId: string) => Promise<Array<{ path: string; name: string; size: number; modified: string }>>;
  getHomeMemory: () => Promise<string>;
  updateHomeMemory: (memory: string) => Promise<string>;
  getHomeMemoryStructured: () => Promise<{ structure: { profile: string[]; preferences: string[]; facts: string[]; context: string[]; recentDeliverables: Array<{ date: string; summary: string; sessionId?: string }>; customNotes?: string } }>;
  removeHomeMemoryFact: (category: string, fact: string) => Promise<{ profile: string[]; preferences: string[]; facts: string[]; context: string[]; recentDeliverables: Array<{ date: string; summary: string; sessionId?: string }>; customNotes?: string }>;
  readHomeFile: (relativePath: string) => Promise<{ name: string; path: string; size: number; base64: string }>;
  writeHomeFile: (relativePath: string, content: string, sessionId?: string) => Promise<{ path: string; size: number; updatedAt: string }>;
  downloadHomeFile: (relativePath: string) => Promise<string | null>;
  openHomeFolder: () => Promise<void>;
  openHomeFile?: (relativePath: string) => Promise<boolean>;
  truncateHomeSession: (sessionId: string, fromIndex: number) => Promise<SessionRecord>;
  forkHomeSession: (sessionId: string, fromIndex: number, newTitle?: string) => Promise<SessionRecord>;
  switchHomeSessionBranch: (sessionId: string, forkIndex: number, targetIndex: number) => Promise<SessionRecord>;
  switchSessionBranch: (projectId: string, sessionId: string, forkIndex: number, targetIndex: number) => Promise<SessionRecord>;
  recordMessageFeedback: (payload: { scope: "home" | "code"; projectId?: string; sessionId: string; messageIndex: number; feedback: "up" | "down" | null }) => Promise<SessionRecord>;
  getArtifactVersions: (relativePath: string, scope?: "home" | "code") => Promise<{ filePath: string; currentVersion: number; versions: Array<{ version: number; updatedAt: string; sizeBytes: number; snapshotRelPath: string }> } | null>;
  readArtifactVersion: (relativePath: string, version: number, scope?: "home" | "code") => Promise<{ version: number; updatedAt: string; sizeBytes: number; base64: string; text?: string } | null>;
  restoreArtifactVersion: (relativePath: string, version: number, scope?: "home" | "code") => Promise<boolean>;
  snapshotArtifactVersion: (relativePath: string, scope?: "home" | "code") => Promise<{ version: number; updatedAt: string; sizeBytes: number; snapshotRelPath: string } | null>;
  transcribeAudio: (payload: { audioBase64: string; mimeType?: string; providerId?: string; language?: string }) => Promise<{ ok: boolean; text: string; provider?: string; fallbackWebSpeech?: boolean; error?: string }>;
  synthesizeSpeech: (payload: { text: string; providerId?: string; voice?: string }) => Promise<{ ok: boolean; audioBase64?: string; mimeType?: string; fallbackBrowserTts?: boolean; error?: string }>;

  listNotebooks: () => Promise<Array<{ id: string; name: string; description?: string; createdAt: string; updatedAt: string }>>;
  createNotebook: (name: string, description?: string) => Promise<{ id: string; name: string; description?: string; createdAt: string; updatedAt: string }>;
  renameNotebook: (notebookId: string, name: string, description?: string) => Promise<{ id: string; name: string; description?: string; createdAt: string; updatedAt: string }>;
  deleteNotebook: (notebookId: string) => Promise<Array<{ id: string; name: string; description?: string; createdAt: string; updatedAt: string }>>;
  notebookStats: (notebookId: string) => Promise<{ sources: number; readySources: number; chunks: number; embeddingModel: string | null; dims: number; entities: number; conversations: number; updatedAt: string | null }>;
  notebookSources: (notebookId: string) => Promise<Array<{ id: string; notebookId: string; filename: string; size: number; chars: number; chunks: number; status: string; error?: string; createdAt: string }>>;
  notebookPickFiles: (notebookId: string) => Promise<{ sources: Array<{ id: string; notebookId: string; filename: string; size: number; chars: number; chunks: number; status: string; error?: string; createdAt: string }>; failures: string[] }>;
  notebookUploadContent: (notebookId: string, filename: string, content: string) => Promise<Array<{ id: string; notebookId: string; filename: string; size: number; chars: number; chunks: number; status: string; error?: string; createdAt: string }>>;
  notebookUploadBase64: (notebookId: string, filename: string, base64: string) => Promise<Array<{ id: string; notebookId: string; filename: string; size: number; chars: number; chunks: number; status: string; error?: string; createdAt: string }>>;
  notebookImportYouTube: (notebookId: string, url: string) => Promise<Array<{ id: string; notebookId: string; filename: string; size: number; chars: number; chunks: number; status: string; error?: string; createdAt: string }>>;
  notebookImportWebsite: (notebookId: string, url: string) => Promise<Array<{ id: string; notebookId: string; filename: string; size: number; chars: number; chunks: number; status: string; error?: string; createdAt: string }>>;
  notebookDeleteSource: (notebookId: string, sourceId: string) => Promise<{ sources: Array<{ id: string; notebookId: string; filename: string; size: number; chars: number; chunks: number; status: string; error?: string; createdAt: string }> }>;
  notebookReindexSource: (notebookId: string, sourceId: string) => Promise<{ result: { chunks: number; embeddingModel: string; dims: number }; sources: Array<{ id: string; notebookId: string; filename: string; size: number; chars: number; chunks: number; status: string; error?: string; createdAt: string }> }>;
  notebookChats: (notebookId: string) => Promise<Array<{ id: string; notebookId: string; title: string; createdAt: string; updatedAt: string; messages: Array<{ role: "user" | "assistant"; text: string; createdAt: string; citations?: Array<{ index: number; sourceId: string; sourceName: string; chunkId: string; heading: string; excerpt: string; snippet: string; score: number }>; evaluation?: { groundedness: number; verdict: string; issues: string[] }; retrieval?: Array<{ chunkId: string; sourceName: string; score: number; methods: string[] }>; metadata?: { routing?: string; topScore?: number; refused?: boolean; fallbackModel?: boolean } }> }>>;
  notebookGenerationJobs: (notebookId?: string) => Promise<Array<{ id: string; notebookId: string; kind: "document" | "quiz" | "flashcards" | "mindmap" | "summary" | "audio"; status: "running" | "done" | "failed"; topic?: string; startedAt: string; endedAt?: string; error?: string }>>;
  notebookCreateChat: (notebookId: string, title?: string) => Promise<{ id: string; notebookId: string; title: string; createdAt: string; updatedAt: string; messages: Array<{ role: "user" | "assistant"; text: string; createdAt: string }> }>;
  notebookDeleteChat: (notebookId: string, chatId: string) => Promise<Array<{ id: string; notebookId: string; title: string; createdAt: string; updatedAt: string; messages: Array<{ role: "user" | "assistant"; text: string; createdAt: string }> }>>;
  notebookRetrieve: (notebookId: string, query: string, topK?: number, fileIds?: string[]) => Promise<{ results: Array<{ chunkId: string; sourceId: string; sourceName: string; headingPath: string[]; text: string; semantic: number; lexical: number; graphBoost: number; fused: number; final: number; methods: string[] }>; embeddingModel: string; dims: number }>;
  notebookAsk: (payload: { notebookId: string; chatId: string; question: string; fileIds?: string[]; providerId?: string; model?: string; effort?: string; topK?: number }) => Promise<{ result: { answer: string; sources: Array<{ index: number; sourceId: string; sourceName: string; chunkId: string; heading: string; excerpt: string; snippet: string; score: number }>; retrieval: Array<{ chunkId: string; sourceName: string; score: number; methods: string[] }>; metadata: { routing?: string; topScore?: number; refused?: boolean; fallbackModel?: boolean }; embeddingModel: string; dims: number }; chat: { id: string; notebookId: string; title: string; createdAt: string; updatedAt: string; messages: Array<{ role: "user" | "assistant"; text: string; createdAt: string }> } }>;
  notebookReindexAll: (notebookId: string) => Promise<{ result: { chunks: number; model: string; dims: number }; sources: Array<{ id: string; notebookId: string; filename: string; status: string }> }>;
  notebookOutline: (notebookId: string) => Promise<Array<{ fileId: string; filename: string; headings: Array<{ path: string[]; summary: string; chunkCount: number }>; sectionCount: number; chunkCount: number }>>;
  notebookDigest: (notebookId: string) => Promise<{ outline: string[]; topics: string[]; updatedAt: string } | null>;
  notebookSettings: (notebookId: string) => Promise<{ instructions: string; updatedAt: string }>;
  saveNotebookSettings: (notebookId: string, instructions: string) => Promise<{ instructions: string; updatedAt: string }>;
  notebookNotes: (notebookId: string) => Promise<Array<{ id: string; notebookId: string; title: string; content: string; citations: NotebookCitation[]; createdAt: string; updatedAt: string }>>;
  saveNotebookNote: (input: { id?: string; notebookId: string; title: string; content: string; citations: NotebookCitation[] }) => Promise<{ id: string; notebookId: string; title: string; content: string; citations: NotebookCitation[]; createdAt: string; updatedAt: string }>;
  deleteNotebookNote: (notebookId: string, noteId: string) => Promise<Array<{ id: string; notebookId: string; title: string; content: string; citations: NotebookCitation[]; createdAt: string; updatedAt: string }>>;
  notebookPassage: (notebookId: string, chunkId: string) => Promise<{ chunkId: string; sourceId: string; sourceName: string; headingPath: string[]; text: string; prevText: string | null; nextText: string | null; sectionSummary: string | null } | null>;
  notebookDocuments: (notebookId: string) => Promise<Array<{ id: string; notebookId: string; kind: "report" | "slides"; format: "docx" | "pdf" | "pptx" | "md"; title: string; filename: string; size: number; prompt: string; preview: string; citations: NotebookCitation[]; sectionCount: number; slideCount: number; engine?: "skill-agent" | "builtin"; createdAt: string; updatedAt: string }>>;
  notebookGenerateDocument: (payload: { notebookId: string; kind: "report" | "slides"; format: "docx" | "pdf" | "pptx"; prompt?: string; fileIds?: string[]; providerId?: string; model?: string }) => Promise<{ doc: { id: string; notebookId: string; kind: "report" | "slides"; format: "docx" | "pdf" | "pptx" | "md"; title: string; filename: string; size: number; prompt: string; preview: string; citations: NotebookCitation[]; sectionCount: number; slideCount: number; engine?: "skill-agent" | "builtin"; createdAt: string; updatedAt: string }; fallbackReason: string | null }>;
  notebookDeleteDocument: (notebookId: string, docId: string) => Promise<Array<{ id: string; notebookId: string; kind: "report" | "slides"; format: "docx" | "pdf" | "pptx" | "md"; title: string; filename: string; size: number; prompt: string; preview: string; citations: NotebookCitation[]; sectionCount: number; slideCount: number; engine?: "skill-agent" | "builtin"; createdAt: string; updatedAt: string }>>;
  notebookDownloadDocument: (notebookId: string, docId: string) => Promise<string | null>;
  notebookReadDocument: (notebookId: string, docId: string) => Promise<{ name: string; path: string; size: number; base64: string }>;
  getNotebookEmbedding: () => Promise<{ providerId: string; model: string }>;
  saveNotebookEmbedding: (config: { providerId: string; model: string }) => Promise<{ providerId: string; model: string }>;
  listEmbeddingProviders: () => Promise<Array<{ id: string; name: string; kind: string; baseUrl?: string; apiKey: string; models: string[] }>>;
  saveEmbeddingProvider: (provider: unknown) => Promise<Array<{ id: string; name: string; kind: string; baseUrl?: string; apiKey: string; models: string[] }>>;
  removeEmbeddingProvider: (providerId: string) => Promise<Array<{ id: string; name: string; kind: string; baseUrl?: string; apiKey: string; models: string[] }>>;
  testEmbeddingProvider: (input: { id?: string; kind: string; baseUrl?: string; apiKey?: string; model: string }) => Promise<{ dims: number }>;
  notebookAudioList: (notebookId: string) => Promise<Array<any>>;
  notebookAudioRead: (notebookId: string, audioId: string) => Promise<{ base64: string; mimeType: string } | null>;
  notebookAudioDownload: (notebookId: string, audioId: string) => Promise<string | null>;
  notebookAudioGenerate: (payload: { notebookId: string; topic?: string; fileIds?: string[]; providerId?: string; model?: string }) => Promise<{ audio: any; fallbackReason: string | null }>;
  notebookAudioDelete: (notebookId: string, audioId: string) => Promise<Array<any>>;

  listLearnedLessons: () => Promise<Array<{ id: string; category: "fact" | "lesson" | "preference" | "workflow"; summary: string; triggerPattern: string; fixSummary: string; evidence: { sessionId: string; failCommand?: string; failSnippet?: string; passCommand?: string; changedFiles: string[]; timestamp: string }; confidence: number; appliedCount: number; successCount: number; failureCount: number; status: "active" | "demoted"; lastUsedAt: string; createdAt: string; updatedAt: string }>>;
  deleteLearnedLesson: (lessonId: string) => Promise<Array<any>>;
  getTelemetrySummary: () => Promise<{ totalRuns: number; passedRuns: number; failedRuns: number; interruptedRuns: number; undoneRuns: number; totalRepairs: number; totalCost: number; totalTokens: number; avgDurationMs: number; avgToolCalls: number; passRate: number | null; recent: Array<any> }>;
  promoteDraftSkill: (skillPath: string) => Promise<{ name: string; description: string; path: string; source: "global" | "project" | "system"; modes: Array<"home" | "code" | "notebook">; status?: "draft" | "active" }>;
  getSkillStats: () => Promise<Array<{ name: string; appliedCount: number; successCount: number; failureCount: number; lastOutcome: "passed" | "failed" | "undone"; lastUsedAt: string; createdAt: string; updatedAt: string }>>;
  getMemoryStats: () => Promise<Array<{ id: string; preview: string; appliedCount: number; successCount: number; failureCount: number; lastOutcome: "passed" | "failed" | "undone"; lastUsedAt: string; createdAt: string; updatedAt: string }>>;
  getUserModel: () => Promise<{ model: { identity: string[]; preferences: string[]; communication: string[]; goals: string[]; workingAgreements: string[]; facts: string[] }; text: string; memoryItems: number; maxItems: number }>;
  exportTrajectory: (sessionId: string, format?: "jsonl.gz" | "json" | "json.gz" | "summary") => Promise<{ sessionId: string; filename: string; mimeType: string; buffer: Uint8Array; steps: number; summary: Record<string, unknown> }>;
  consolidateMemory: () => Promise<{ memory: string; merged: number; removed: number; before: number; after: number }>;
  listSkillPatchCandidates: () => Promise<Array<{ id: string; skillName: string; skillPath: string; description?: string; instructions: string; reason: string; evidence: { sessionId: string; request: string; failureSummary: string; timestamp: string }; status: "pending" | "applied" | "dismissed"; createdAt: string; updatedAt: string }>>;
  applySkillPatchCandidate: (id: string) => Promise<{ candidate: { id: string; skillName: string; status: string }; skill: { name: string; description: string; path: string } }>;
  dismissSkillPatchCandidate: (id: string) => Promise<Array<{ id: string; skillName: string; status: string }>>;
  registerVisualDocument?: (html: string) => Promise<{ id: string; url: string }>;
  unregisterVisualDocument?: (id: string) => Promise<boolean>;

  // Scheduled (cron) tasks
  listScheduledJobs: () => Promise<ScheduledJobRecord[]>;
  createScheduledJob: (input: ScheduledJobInput) => Promise<ScheduledJobRecord>;
  updateScheduledJob: (id: string, patch: Partial<ScheduledJobInput>) => Promise<ScheduledJobRecord>;
  deleteScheduledJob: (id: string) => Promise<boolean>;
  runScheduledJobNow: (id: string) => Promise<{ queued: boolean; runId: string }>;
  cancelScheduledJob: (id: string) => Promise<boolean>;
  describeCron: (cron: string) => Promise<{ valid: boolean; error?: string; description?: string; nextRunAt?: string | null }>;
  getBackgroundMode: () => Promise<boolean>;
  setBackgroundMode: (enabled: boolean) => Promise<boolean>;
  onScheduledJobsChanged: (listener: (jobs: ScheduledJobRecord[]) => void) => () => void;
  onSchedulerRunFinished: (listener: (payload: { jobId: string; run: ScheduledJobRun }) => void) => () => void;

  // Omnichannel gateway channels
  listChannels: () => Promise<ChannelConfigView[]>;
  saveChannel: (input: ChannelInput) => Promise<ChannelConfigView>;
  deleteChannel: (id: string) => Promise<boolean>;
  testChannel: (input: { id?: string; token?: string }) => Promise<{ ok: boolean; username?: string; error?: string }>;
  getGatewayStatus: () => Promise<GatewayStatusView>;
  onGatewayStatus: (listener: (status: GatewayStatusView) => void) => () => void;
  onGatewayRunFinished: (listener: (info: { channelId: string; channelName: string; chatId: string; result?: any; error?: string; cancelled?: boolean }) => void) => () => void;

  runAgent: (payload: { request: string; images?: string[]; attachments?: ChatAttachment[]; providerId?: string; model?: string; effort?: string; contextWindow?: number; maxOutput?: number; mode?: string; sessionId?: string; projectId?: string; useWorktree?: boolean }) => Promise<string>;
  cancelAgent: (sessionId?: string) => Promise<boolean>;
  getActiveAgentRuns?: () => Promise<Array<{ sessionId: string; startedAt: number }>>;
  resolveUserQuestion: (id: string, answers?: Record<string, string> | null, cancelled?: boolean) => Promise<boolean>;
  onUserQuestionRequest: (listener: (request: { id: string; sessionId: string; questions: Array<{ header: string; question: string; options: string[] }> }) => void) => () => void;
  onAgentEvent: (listener: (event: AgentEvent) => void) => () => void;
}

declare global {
  namespace JSX {
    interface IntrinsicElements {
      webview: any;
    }
  }
  interface Window {
    nexus: NexusApi;
  }
}
export {};
