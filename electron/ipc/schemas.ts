// Zod schemas for renderer→main IPC payloads at the trust boundary.
//
// The renderer is NOT trusted: it is sandboxed, but a compromised renderer
// (XSS, malicious webview content) can call any exposed channel. These
// schemas fail closed with a clear error on malformed payloads instead of
// letting bad types/sizes reach stores, services, or providers.
//
// Design rules:
// - Validate-and-throw only: handlers keep forwarding the ORIGINAL payload,
//   so valid calls behave byte-for-byte as before (no silent field stripping).
// - Narrow, not exhaustive: shape/type/size/enum checks that mirror what the
//   services already assume; no opinionated business rules here (services own
//   those, e.g. path containment in project-tools, permission gates).
// - Trusted internal main→main calls are NOT routed through these schemas.

import { z } from "zod";

/** Throw a clear fail-closed error when the payload does not match the schema. */
export function assertPayload(
  schema: { safeParse(input: unknown): { success: boolean; error?: { issues?: Array<{ message: string; path?: unknown[] }> } } },
  input: unknown,
  label: string,
): void {
  const parsed = schema.safeParse(input);
  if (parsed.success) return;
  const issues = parsed.error?.issues ?? [];
  const detail = issues
    .slice(0, 5)
    .map((issue) => `${issue.path?.length ? issue.path.join(".") + ": " : ""}${issue.message}`)
    .join("; ");
  throw new Error(`Invalid ${label} payload: ${detail || "schema mismatch"}`);
}

/** Same contract, returning a boolean for callers that prefer look-before-run. */
export function payloadMatches(schema: Parameters<typeof assertPayload>[0], input: unknown): boolean {
  return schema.safeParse(input).success;
}

const NonEmptyString = z.string().min(1).max(4_000);
// Renderer-sent identifiers (session/project/provider/notebook/chat ids).
const IdString = z.string().min(1).max(200);
// OPTIONAL model-selection fields (providerId/model/effort) the renderer
// populates straight from possibly-empty session/model state — "" arrives on
// the wire as a legitimate "unset" (observed live: effort: "" on home:run).
// Only size-bounded here; services treat "" as absent.
const OptionalId = z.string().max(200).optional();
const OptionalModel = z.string().max(200).optional();
const OptionalEffort = z.string().max(40).optional();

// ---------------------------------------------------------------- providers

export const ProviderCreateSchema = z.looseObject({
  provider: NonEmptyString,
  label: NonEmptyString,
  apiKey: z.string().max(4_096),
  baseUrl: z.string().max(2_048).optional(),
  models: z.array(NonEmptyString).max(500).optional(),
});

export const ProviderUpdateMetaSchema = z.looseObject({
  label: z.string().max(200).optional(),
  baseUrl: z.string().max(2_048).optional(),
});

export const ProviderUpdateKeySchema = z.tuple([IdString, z.string().max(4_096)]);

export const ProviderSetEnabledSchema = z.tuple([IdString, z.boolean()]);

export const ProviderModelsAddSchema = z.tuple([
  IdString,
  z.array(NonEmptyString).min(1).max(2_000),
  z.record(z.string(), z.array(NonEmptyString)).optional(),
  z.boolean().optional(),
]);

export const ProviderModelsUpdateSchema = z.tuple([
  IdString,
  NonEmptyString,
  z.looseObject({
    newName: z.string().max(200).optional(),
    endpoint: z.enum(["", "chat", "responses", "messages"]).optional(),
    efforts: z.array(NonEmptyString).max(20).optional(),
    supervisor: z.boolean().optional(),
  }),
]);

export const ProviderModelDetectSchema = z.tuple([IdString, NonEmptyString]);

export const ProviderModelsRemoveSchema = z.tuple([IdString, NonEmptyString]);

export const ProviderRemoveSchema = z.tuple([IdString]);

export const ProviderFetchModelsSchema = z.looseObject({
  providerId: OptionalId,
  baseUrl: z.string().max(2_048).optional(),
  apiKey: z.string().max(4_096).optional(),
});

// ---------------------------------------------------------------------- MCP

export const McpSaveSchema = z.looseObject({
  id: IdString.optional(),
  name: NonEmptyString,
  enabled: z.boolean(),
  transport: z.enum(["stdio", "http", "sse"]),
  command: z.string().max(1_024).optional(),
  args: z.array(z.string().max(4_096)).max(100).optional(),
  env: z.record(z.string(), z.string().max(16_384)).optional(),
  url: z.string().max(2_048).optional(),
  headers: z.record(z.string(), z.string().max(16_384)).optional(),
});

export const McpTestSchema = McpSaveSchema.omit({ enabled: true });

export const McpRemoveSchema = z.tuple([IdString]);

export const DesktopAppMcpConfigPayloadSchema = z.looseObject({
  appId: IdString,
  presetId: z.string().max(80).optional(),
  fieldValues: z.record(z.string(), z.string().max(16_384)).optional(),
  transport: z.enum(["stdio", "http", "sse"]).optional(),
  command: z.string().max(1_024).optional(),
  args: z.array(z.string().max(4_096)).max(100).optional(),
  url: z.string().max(2_048).optional(),
  env: z.record(z.string(), z.string().max(16_384)).optional(),
  headers: z.record(z.string(), z.string().max(16_384)).optional(),
  enabled: z.boolean().optional(),
});

// ------------------------------------------------------------------- skills

export const SkillCreateSchema = z.looseObject({
  name: z.string().min(1).max(120),
  description: z.string().max(1_000).optional(),
  scope: z.enum(["global", "project"]),
  content: z.string().max(1_000_000).optional(),
  modes: z.array(z.string().max(40)).max(10).optional(),
});

export const SkillSetModesSchema = z.looseObject({
  skillPath: z.string().min(1).max(1_024),
  modes: z.array(z.string().max(40)).max(10),
});

export const SkillChangeScopeSchema = z.looseObject({
  skillPath: z.string().min(1).max(1_024),
  targetScope: z.enum(["global", "project"]),
});

// ---------------------------------------------------------------- notebook

const FileIds = z.array(IdString).max(200).optional();
const ModelOverrides = {
  providerId: OptionalId,
  model: OptionalModel,
};

export const NotebookDocumentGenerateSchema = z.looseObject({
  notebookId: IdString,
  kind: z.enum(["report", "slides"]),
  format: z.enum(["docx", "pdf", "pptx"]),
  prompt: z.string().max(20_000).optional(),
  fileIds: FileIds,
  ...ModelOverrides,
});

export const NotebookGeneratePayloadSchema = z.looseObject({
  notebookId: IdString,
  topic: z.string().max(500).optional(),
  count: z.number().int().min(1).max(50).optional(),
  fileIds: FileIds,
  ...ModelOverrides,
});

export const NotebookMindmapGenerateSchema = z.looseObject({
  notebookId: IdString,
  topic: z.string().max(500).optional(),
  maxNodes: z.number().int().min(3).max(100).optional(),
  fileIds: FileIds,
  ...ModelOverrides,
});

export const NotebookSummaryGenerateSchema = z.looseObject({
  notebookId: IdString,
  topic: z.string().max(500).optional(),
  length: z.enum(["brief", "standard", "detailed"]).optional(),
  fileIds: FileIds,
  ...ModelOverrides,
});

export const NotebookAskSchema = z.looseObject({
  notebookId: IdString,
  chatId: IdString,
  question: z.string().min(1).max(20_000),
  fileIds: FileIds,
  effort: OptionalEffort,
  topK: z.number().int().min(1).max(50).optional(),
  ...ModelOverrides,
});

export const NotebookEmbeddingProviderSchema = z.looseObject({
  id: IdString.optional(),
  name: NonEmptyString,
  kind: z.enum(["openai", "ollama", "gemini", "cohere"]),
  baseUrl: z.string().max(2_048).optional(),
  apiKey: z.string().max(4_096).optional().default(""),
  models: z.array(z.string().max(200)).max(500).optional().default([]),
  dims: z.number().int().min(1).max(10_000).optional(),
});

export const NotebookEmbeddingSaveSchema = z.looseObject({
  providerId: IdString,
  model: NonEmptyString,
});

// -------------------------------------------------------------- attachments

// 25 MB attachment cap (see attachments:save) → base64 is at most ~33.4M chars;
// allow 34M so byte-exact caps reproduce the original "too large" error path.
export const AttachmentSaveSchema = z.looseObject({
  data: z.string().min(1).max(34_000_000),
  filename: z.string().max(255).optional(),
});

// ------------------------------------------------------------ agent runs

const RunAttachments = z.array(z.looseObject({
  url: z.string().min(1).max(2_048),
  name: z.string().max(255).optional(),
  mimeType: z.string().max(200).optional(),
  size: z.number().int().min(0).optional(),
})).max(20).optional();

export const AgentRunSchema = z.looseObject({
  request: z.string().min(0).max(400_000),
  images: z.array(z.string().max(2_048)).max(10).optional(),
  attachments: RunAttachments,
  providerId: OptionalId,
  model: OptionalModel,
  effort: OptionalEffort,
  contextWindow: z.number().int().min(1_000).max(100_000_000).optional(),
  maxOutput: z.number().int().min(16).max(1_000_000).optional(),
  mode: z.enum(["plan", "ask", "auto", "full"]).optional(),
  sessionId: IdString.optional(),
  projectId: IdString.optional(),
  useWorktree: z.boolean().optional(),
});

export const AgentSteerSchema = z.looseObject({
  sessionId: IdString,
  projectId: OptionalId,
  scope: z.enum(["code", "home"]).optional(),
  message: z.string().min(1).max(40_000),
});

export const HomeRunSchema = z.looseObject({
  sessionId: IdString,
  request: z.string().min(0).max(400_000),
  images: z.array(z.string().max(2_048)).max(10).optional(),
  attachments: RunAttachments,
  providerId: OptionalId,
  model: OptionalModel,
  effort: OptionalEffort,
  toolMode: z.enum(["auto", "search", "research", "canvas", "image", "data"]).optional(),
  contextWindow: z.number().int().min(1_000).max(100_000_000).optional(),
  maxOutput: z.number().int().min(16).max(1_000_000).optional(),
});

export const HomeWriteFileSchema = z.looseObject({
  relPath: NonEmptyString,
  content: z.string().max(5_000_000),
  sessionId: OptionalId,
});

export const VoiceTranscribeSchema = z.looseObject({
  audioBase64: z.string().min(1).max(34_000_000),
  mimeType: z.string().max(100).optional(),
  providerId: OptionalId,
  model: z.string().max(120).optional(),
  language: z.string().max(24).optional(),
});

export const VoiceSpeakSchema = z.looseObject({
  text: z.string().min(1).max(20_000),
  providerId: OptionalId,
  model: z.string().max(120).optional(),
  voice: z.string().max(80).optional(),
});

// --------------------------------------------------------------- settings

/** Records of secrets must round-trip through masking; model fields stay free. */
export const AgentSettingsSaveSchema = z.looseObject({
  provider: z.record(z.string(), z.unknown()).optional(),
  model: z.string().max(200).optional(),
  apiKey: z.string().max(4_096).optional(),
  baseUrl: z.string().max(2_048).optional(),
  effort: z.string().max(40).optional(),
  reasoningEffort: z.string().max(40).optional(),
  contextWindow: z.number().int().min(0).max(100_000_000).optional(),
  maxOutput: z.number().int().min(0).max(1_000_000).optional(),
}).loose();

export const AppSettingsSaveSchema = z.object({
  browserHeadless: z.boolean().optional(),
  editPolicy: z.enum(["auto", "ask"]).optional(),
  homeLayoutVisuals: z.enum(["auto", "rich", "simple"]).optional(),
  supervisorEnabled: z.boolean().optional(),
  supervisorProviderId: z.string().max(120).optional(),
  supervisorModel: z.string().max(200).optional(),
  supervisorEffort: z.string().max(40).optional(),
  supervisorTrigger: z.enum(["adaptive", "always"]).optional(),
  notebookRerankEnabled: z.boolean().optional(),
  notebookRerankProviderId: IdString.optional(),
  notebookRerankModel: NonEmptyString.optional(),
  notebookVisionEnabled: z.boolean().optional(),
  notebookVisionProviderId: IdString.optional(),
  notebookVisionModel: NonEmptyString.optional(),
  theme: z.string().max(40).optional(),
  runInBackground: z.boolean().optional(),
  browserCdpUrl: z.string().max(300).optional(),
  apiServerEnabled: z.boolean().optional(),
  apiServerPort: z.number().int().min(1024).max(65535).optional(),
  approvalMode: z.enum(["manual", "smart"]).optional(),
  defaultProviderId: z.string().max(120).optional(),
  defaultModel: z.string().max(200).optional(),
  defaultEffort: z.string().max(40).optional(),
  voiceSttProviderId: z.string().max(120).optional(),
  voiceSttModel: z.string().max(120).optional(),
  voiceTtsProviderId: z.string().max(120).optional(),
  voiceTtsModel: z.string().max(120).optional(),
  voiceTtsVoice: z.string().max(80).optional(),
  voiceLanguage: z.string().max(24).optional(),
  voiceAutoSend: z.boolean().optional(),
  memoryProvider: z.object({
    kind: z.enum(["builtin", "honcho", "mem0"]),
    baseUrl: z.string().max(300).optional(),
    apiKey: z.string().max(512).optional(),
    workspaceId: z.string().max(120).optional(),
    userId: z.string().max(120).optional(),
  }).strict().optional(),
  executionBackend: z.object({
    kind: z.enum(["local", "docker", "ssh", "singularity", "modal", "daytona"]),
    dockerImage: z.string().max(200).optional(),
    dockerHardened: z.boolean().optional(),
    dockerMemory: z.string().max(40).optional(),
    dockerCpus: z.string().max(20).optional(),
    dockerPidsLimit: z.number().int().min(16).max(65536).optional(),
    dockerNetwork: z.enum(["bridge", "none"]).optional(),
    dockerReadOnlyRoot: z.boolean().optional(),
    sshTarget: z.string().max(200).optional(),
    sshPort: z.number().int().min(1).max(65535).optional(),
    sshRoot: z.string().max(500).optional(),
    sshRemoteFiles: z.boolean().optional(),
    singularityImage: z.string().max(300).optional(),
    modalApp: z.string().max(200).optional(),
    daytonaWorkspace: z.string().max(200).optional(),
  }).strict().optional(),
}).strict();

export const SandboxConfigSaveSchema = z.object({
  commandSandbox: z.enum(["off", "auto", "strict"]),
}).strict();

export const ExecutionBackendSaveSchema = z.object({
  kind: z.enum(["local", "docker", "ssh", "singularity", "modal", "daytona"]),
  dockerImage: z.string().max(200).optional(),
  dockerHardened: z.boolean().optional(),
  dockerMemory: z.string().max(40).optional(),
  dockerCpus: z.string().max(20).optional(),
  dockerPidsLimit: z.number().int().min(16).max(65536).optional(),
  dockerNetwork: z.enum(["bridge", "none"]).optional(),
  dockerReadOnlyRoot: z.boolean().optional(),
  sshTarget: z.string().max(200).optional(),
  sshPort: z.number().int().min(1).max(65535).optional(),
  sshRoot: z.string().max(500).optional(),
  sshRemoteFiles: z.boolean().optional(),
  singularityImage: z.string().max(300).optional(),
  modalApp: z.string().max(200).optional(),
  daytonaWorkspace: z.string().max(200).optional(),
}).strict();

export const EmbeddingProviderUpsertSchema = NotebookEmbeddingProviderSchema;

// ------------------------------------------------------------- config toggles

export const ConfigToggleSchema = z.looseObject({ enabled: z.boolean() });

// -------------------------------------------------------------- workspace

// Relative workspace path (safePath in project-tools owns containment; this
// only bounds type/size before it gets there).
const WorkspacePath = z.string().min(1).max(2_048);

export const WorkspaceReadSchema = z.tuple([WorkspacePath]);
export const WorkspaceWriteSchema = z.tuple([WorkspacePath, z.string().max(20_000_000)]);
export const WorkspaceCommandSchema = z.tuple([z.string().min(1).max(16_000)]);
export const WorkspaceRevertHunkSchema = z.tuple([WorkspacePath, z.string().min(1).max(1_000)]);
export const WorkspaceGitStageSchema = z.tuple([WorkspacePath]);
export const WorkspaceGitCommitSchema = z.looseObject({
  message: z.string().min(1).max(4_000),
  stageAllIfEmpty: z.boolean().optional(),
});
export const WorkspaceGitCheckoutSchema = z.looseObject({
  branch: z.string().min(1).max(200).regex(/^[a-zA-Z0-9._/-]+$/),
  createNew: z.boolean().optional(),
});
export const WorktreeMergeSchema = z.tuple([IdString, z.string().max(2_000).optional()]);
export const ArtifactUpdateStatusSchema = z.tuple([
  IdString,
  z.string().min(1).max(255),
  z.enum(["draft", "pending_approval", "approved", "completed", "rejected"]),
]);

// ------------------------------------------------------------------- skills

export const SkillsImportSchema = z.looseObject({
  sourcePath: z.string().min(1).max(2_048),
  scope: z.enum(["global", "project"]),
});

// ---------------------------------------------------------------- notebook

export const NotebookParserSaveSchema = z.looseObject({
  provider: z.enum(["local", "llamaparse"]).optional(),
  enabled: z.boolean().optional(),
  apiKey: z.string().max(4_096).optional(),
  baseUrl: z.string().max(2_048).optional(),
  tier: z.enum(["fast", "cost_effective", "agentic", "agentic_plus"]).optional(),
  version: z.string().max(40).optional(),
  timeoutSeconds: z.number().int().min(1).max(600).optional(),
});

// Single attachment URL (attachments:read).
export const AttachmentReadSchema = z.tuple([z.string().min(1).max(2_048)]);

// --------------------------------------------------------------- run cancel

// Cancel may be called without a session id (cancels all pending approvals).
export const AgentCancelSchema = z.tuple([IdString.optional()]);

// ------------------------------------------------------------ session update

// session:update patch — what the renderer may legitimately write on a session
// record. Deliberately STRICT: messages/usage/checkpointIds are main-owned
// state (compaction, run bookkeeping) and a compromised renderer must not be
// able to overwrite them through this channel. Title/model are the only
// renderer-driven fields today.
export const SessionUpdateSchema = z.object({
  title: z.string().max(300).optional(),
  model: z.object({
    providerId: OptionalId,
    model: OptionalModel,
    effort: OptionalEffort,
  }).optional(),
}).strict();

// home:sessions:update patch — the Home-lane mirror of SessionUpdateSchema.
// Deliberately STRICT: the renderer legitimately sends only {title} (rename)
// and {memory} (session-memory reset/roll-forward) — see useHomeController.
// messages/usage/model are main-owned (home:run persists them, usage is
// recomputed server-side) and a compromised renderer must not be able to
// overwrite a Home transcript wholesale through this channel.
export const HomeSessionUpdateSchema = z.object({
  title: z.string().max(300).optional(),
  memory: z.string().max(100_000).optional(),
}).strict();

// --------------------------------------------------------- terminal & daemons

export const TerminalCreateSchema = z.looseObject({
  id: IdString,
  cwd: z.string().max(2_048).optional(),
  cols: z.number().int().min(10).max(500).optional(),
  rows: z.number().int().min(4).max(200).optional(),
});

export const TerminalWriteSchema = z.looseObject({
  id: IdString,
  data: z.string().max(65_536),
});

export const TerminalResizeSchema = z.looseObject({
  id: IdString,
  cols: z.number().int().min(10).max(500).optional(),
  rows: z.number().int().min(4).max(200).optional(),
});

export const TerminalIdSchema = z.tuple([IdString]);

export const DaemonStartSchema = z.looseObject({
  name: z.string().min(1).max(200),
  command: z.string().min(1).max(4_000),
  cwd: z.string().max(2_048).optional(),
});

export const DaemonIdSchema = z.tuple([IdString]);

export const SelfImproveLessonDeleteSchema = z.object({
  lessonId: IdString,
}).strict();

export const SelfImproveSkillPromoteSchema = z.object({
  skillPath: z.string().min(1).max(2_048),
}).strict();

export const SelfImproveSkillCandidateSchema = z.object({
  id: z.string().min(1).max(120),
}).strict();

export const SkillsHubInstallSchema = z.object({
  hubSkillId: z.string().min(1).max(200),
  scope: z.enum(["global", "project"]).optional(),
}).strict();

export const SkillsHubInstallUrlSchema = z.object({
  url: z.string().min(8).max(2048),
  scope: z.enum(["global", "project"]).optional(),
  force: z.boolean().optional(),
}).strict();

export const MigrationApplySchema = z.object({
  source: z.enum(["claude", "cursor", "codex", "openclaw"]),
  itemIds: z.array(z.string().min(1).max(200)).max(200).optional(),
  importKeys: z.boolean().optional(),
}).strict();

export const TrajectoryExportSchema = z.object({
  sessionId: z.string().min(1).max(200),
  format: z.enum(["jsonl.gz", "json", "json.gz", "summary"]).optional(),
}).strict();

export const VisualRegisterSchema = z.string().min(1).max(512_000);
export const VisualPreviewRegisterSchema = z.object({
  scope: z.enum(["code", "home"]),
  filePath: z.string().trim().min(1).max(1024),
  html: z.string().max(2 * 1024 * 1024).optional(),
}).strict();
export const VisualUnregisterSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

// ------------------------------------------------------------ scheduled jobs

const ScheduledJobModeSchema = z.enum(["plan", "ask", "auto", "full"]);
const ScheduledJobDeliverToSchema = z.object({
  channelId: IdString,
  chatId: z.string().trim().min(1).max(128),
}).strict();

export const ScheduledJobCreateSchema = z.looseObject({
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(20_000),
  cron: z.string().trim().max(120).optional(),
  timezone: z.string().trim().max(80).optional(),
  oneShot: z.boolean().optional(),
  runAt: z.string().trim().max(80).optional(),
  deliverTo: ScheduledJobDeliverToSchema.optional(),
  skills: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
  enabled: z.boolean().optional(),
  target: z.enum(["home", "code"]).optional(),
  mode: ScheduledJobModeSchema.optional(),
  projectId: OptionalId,
  projectRoot: z.string().max(2_048).optional(),
  providerId: OptionalId,
  model: OptionalModel,
});

export const ScheduledJobUpdateSchema = z.tuple([
  IdString,
  z.looseObject({
    name: z.string().trim().min(1).max(120).optional(),
    prompt: z.string().trim().min(1).max(20_000).optional(),
    cron: z.string().trim().max(120).optional(),
    timezone: z.string().trim().max(80).optional(),
    oneShot: z.boolean().optional(),
    runAt: z.string().trim().max(80).optional(),
    deliverTo: ScheduledJobDeliverToSchema.optional(),
    skills: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
    enabled: z.boolean().optional(),
    target: z.enum(["home", "code"]).optional(),
    mode: ScheduledJobModeSchema.optional(),
    projectId: OptionalId,
    projectRoot: z.string().max(2_048).optional(),
    providerId: OptionalId,
    model: OptionalModel,
  }),
]);

export const ScheduledJobIdSchema = z.tuple([IdString]);
export const CronDescribeSchema = z.tuple([z.string().max(120)]);
export const BackgroundModeSchema = z.boolean();

// ---------------------------------------------------------- gateway channels

export const ChannelSaveSchema = z.looseObject({
  id: IdString.optional(),
  kind: z.enum(["telegram", "discord", "slack"]),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().optional(),
  token: z.string().max(512).optional(),
  appToken: z.string().max(512).optional(),
  allowedChatIds: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
  agentMode: z.enum(["home", "code"]).optional(),
  sessionId: OptionalId,
  projectId: OptionalId,
  projectRoot: z.string().max(2_048).optional(),
  mode: z.enum(["plan", "ask", "auto", "full"]).optional(),
  providerId: OptionalId,
  model: OptionalModel,
});

export const ChannelIdSchema = z.tuple([IdString]);

export const ChannelTestSchema = z.looseObject({
  id: OptionalId,
  kind: z.enum(["telegram", "discord", "slack"]).optional(),
  token: z.string().max(512).optional(),
  appToken: z.string().max(512).optional(),
});

// ---------------------------------------------------------------- vault

// Vault payloads are deliberately strict: unknown keys are rejected fail-closed
// before they reach the secret store. Service-side validation still owns
// origin normalization, field limits, and all crypto.
export const VaultInitializeSchema = z.strictObject({
  passphrase: z.string().max(256).optional(),
});

export const VaultUnlockSchema = z.strictObject({
  passphrase: z.string().max(256).optional(),
});

export const VaultSetPassphraseSchema = z.strictObject({
  passphrase: z.string().min(8).max(256),
});

export const VaultEntryTypeSchema = z.enum(["login", "card", "api_key", "identity"]);

export const VaultEntryInputSchema = z.strictObject({
  type: VaultEntryTypeSchema,
  name: z.string().trim().min(1).max(160),
  origins: z.array(z.string().max(2_048)).max(20),
  fields: z.record(z.string().max(64), z.string().max(16_384)),
  notes: z.string().max(20_000).optional(),
  favorite: z.boolean().optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
});

export const VaultListEntriesSchema = z.strictObject({
  type: VaultEntryTypeSchema.optional(),
});

export const VaultEntryIdSchema = z.tuple([IdString]);

export const VaultUpdateEntrySchema = z.strictObject({
  id: IdString,
  entry: VaultEntryInputSchema,
});

export const VaultSettingsPatchSchema = z.strictObject({
  autoLockMinutes: z.number().int().min(1).max(120).optional(),
  requireConfirmation: z.enum(["once_per_session", "every_fill"]).optional(),
  allowUnattended: z.boolean().optional(),
  allowedOrigins: z.array(z.string().max(2_048)).max(100).optional(),
});

export const VaultAuditQuerySchema = z.strictObject({
  limit: z.number().int().min(1).max(500).optional(),
});

export const VaultResolveFillSchema = z.strictObject({
  id: IdString,
  decision: z.enum(["allow_once", "allow_session", "deny"]),
});

export const VaultCancelUnlockSchema = z.strictObject({
  id: IdString,
});

export const HandoffResolveSchema = z.strictObject({
  id: IdString,
  decision: z.enum(["done", "cancel"]),
});

// -------------------------------------------- Phase 7 boundary validation schemas

export const SearchConfigSaveSchema = z.looseObject({
  backend: z.enum(["auto", "tavily", "brave", "exa", "searxng", "ddg"]).optional(),
  tavilyKey: z.string().max(4_096).nullable().optional(),
  braveKey: z.string().max(4_096).nullable().optional(),
  exaKey: z.string().max(4_096).nullable().optional(),
  searxngBaseUrl: z.string().max(2_048).nullable().optional(),
});

export const CommandApprovalSchema = z.strictObject({
  id: IdString,
  decision: z.enum(["once", "session", "deny"]),
});

export const QuestionResolveSchema = z.strictObject({
  id: IdString,
  answers: z.record(z.string().max(200), z.string().max(20_000)).nullable().optional(),
  cancelled: z.boolean().optional(),
});

export const SessionFeedbackSchema = z.strictObject({
  scope: z.enum(["home", "code"]),
  projectId: OptionalId,
  sessionId: IdString,
  messageIndex: z.number().int().min(0).max(100_000),
  feedback: z.enum(["up", "down"]).nullable(),
});
