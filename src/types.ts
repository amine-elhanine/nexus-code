export type PlanItem = { content: string; status: "pending" | "in_progress" | "completed" };
export type SupervisorTrigger = "adaptive" | "always";
export type SupervisorConfig = {
  enabled: boolean;
  providerId: string;
  model: string;
  effort?: string;
  trigger: SupervisorTrigger;
};
export type AgentUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCost: number | null;
  /** Prompt-cache totals for the run (provider-reported when available). */
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  supervisorTokens?: number;
  supervisorCost?: number | null;
  supervisorModel?: string;
};
export type AgentContextBreakdownEntry = { label: string; tokens: number };
export type AgentContextSnapshot = { usedTokens: number; contextWindow: number; compactionThreshold: number; estimated: boolean; /** Provider/model the snapshot was computed for (differs from the session model after a failover swap). */ providerId?: string; model?: string; breakdown?: AgentContextBreakdownEntry[]; /** Run-cumulative exact input + cache-hit tokens for the hover-card cache rate. */ cacheInputTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number };
/** Renderer-facing context meter snapshot: the last persisted AgentContextSnapshot
 *  flattened onto the usage shape the model/context line components consume. */
export type AgentContextUsageSnapshot = AgentUsage & { contextWindow?: number; compactionThreshold?: number; usedTokens?: number; providerId?: string; model?: string; breakdown?: AgentContextBreakdownEntry[]; cacheInputTokens?: number };
export function formatCost(cost: number | null | undefined): string {
  return cost == null ? "—" : `~$${cost.toFixed(4)}`;
}
export type SubagentRole = string;
export type SubagentStep = { toolName: string; summary?: string; timestamp: string };
export type SubagentItem = { id: string; role: SubagentRole; task: string; status: "running" | "completed" | "failed"; steps: SubagentStep[]; output?: string; thinking?: string; usage?: AgentUsage };
export type ArtifactStatus = "draft" | "pending_approval" | "approved" | "completed" | "rejected";
export type ArtifactItem = { id: string; sessionId: string; name: string; filename: string; path: string; content: string; status: ArtifactStatus; userFacing: boolean; requestFeedback: boolean; createdAt: string; updatedAt: string };
export type AgentEvent = { type: "status" | "tool" | "token" | "assistant" | "plan" | "error" | "usage" | "context" | "subagent" | "artifact" | "thinking" | "stream-reset"; sessionId: string; text: string; timestamp: string; items?: PlanItem[]; usage?: AgentUsage; context?: AgentContextSnapshot; subagent?: SubagentItem; artifact?: ArtifactItem; detail?: string };
export type ProviderDefinition = { id: string; label: string; packageName: string; envKey: string; defaultBaseUrl?: string; models: string[]; modelEfforts?: Record<string, string[]> };
export type ProviderConfig = { id: string; label: string; provider: string; apiKey: string; baseUrl?: string; models: string[]; supervisorModels?: string[]; modelEndpoints?: Partial<Record<string, ChatEndpointKind>>; modelEfforts?: Partial<Record<string, string[]>>; modelContextWindows?: Partial<Record<string, number>>; modelMaxOutputs?: Partial<Record<string, number>>; /** Disabled connections stay configured but disappear from the session model pickers. */ enabled?: boolean; keyNeedsReentry?: boolean; keyNeedsReentryReason?: "cross-machine" | "vault-unavailable" };
export type ChatEndpointKind = "chat" | "responses" | "messages";
export type HomeToolMode = "auto" | "search" | "research" | "canvas" | "image" | "data";
export type SessionBranchVariant = { id: string; createdAt: string; messages: SessionRecord["messages"] };
export type SessionBranchGroup = { allVariants: SessionBranchVariant[]; activeIdx: number };
export type SessionRecord = { id: string; title: string; createdAt: string; updatedAt: string; memory: string; checkpointId?: string; checkpointIds?: string[]; usage?: AgentUsage; branches?: Record<string, SessionBranchGroup>; messages: Array<{ role: "user" | "assistant" | "event"; text: string; images?: string[]; kind?: AgentEvent["type"]; createdAt: string; plan?: PlanItem[]; usage?: AgentUsage; context?: AgentContextSnapshot; subagent?: SubagentItem; artifact?: ArtifactItem; userFeedback?: "up" | "down" }>; model?: { providerId: string; model: string; effort?: string } };
export type ChatAttachment = { url: string; name: string; mimeType: string; size: number };
export type ProjectRecord = { id: string; name: string; root: string; createdAt: string; updatedAt: string; memory: string; facts?: string; sessions: SessionRecord[] };
export type AppView = "chat" | "files" | "diff" | "terminal" | "browser" | "memory";
export type ChatItem = { role: "user" | "assistant" | "event"; text: string; images?: string[]; attachments?: ChatAttachment[]; kind?: AgentEvent["type"]; createdAt: string; plan?: PlanItem[]; usage?: AgentUsage; context?: AgentContextSnapshot; subagent?: SubagentItem; artifact?: ArtifactItem; detail?: string; userFeedback?: "up" | "down" };
export type FileEntry = { path: string; kind: "file" | "folder" };
export type WorkspaceDiffFile = { path: string; directory: string; name: string; additions: number; deletions: number; status: string; staged?: boolean; patch: string };
export type DiffSide = { number?: number; text: string };
export type SplitDiffRow = { kind: "context" | "change" | "added" | "deleted" | "hunk"; old?: DiffSide; new?: DiffSide; text?: string };
export type NotebookMeta = { id: string; name: string; description?: string; createdAt: string; updatedAt: string };
export type NotebookSourceStatus = "uploaded" | "parsing" | "chunking" | "indexing" | "ready" | "failed";
export type NotebookSource = { id: string; notebookId: string; filename: string; size: number; chars: number; chunks: number; status: NotebookSourceStatus; parser?: string; fingerprint?: string; pageCount?: number; error?: string; createdAt: string; updatedAt: string };
export type NotebookCitation = { index: number; sourceId: string; sourceName: string; chunkId: string; heading: string; excerpt: string; snippet: string; score: number; verified?: boolean; page?: number };
/** New shape: structural citation coverage. Legacy shape: the old 1-10 score.
 *  Old messages persist in chats.json, so both must render. */
export type NotebookEvaluation =
  | { citationCoverage: number; verdict: "grounded" | "partial" | "ungrounded"; issues: string[] }
  | { groundedness: number; verdict: "grounded" | "partial" | "ungrounded"; issues: string[] };
export type NotebookMessageMetadata = { routing?: string; topScore?: number; refused?: boolean; fallbackModel?: boolean };
export type NotebookAgentStep = { id: string; name: string; title: string; detail?: string; status: "running" | "completed" | "failed" };
export type NotebookChatMessage = { id?: string; role: "user" | "assistant"; text: string; createdAt: string; citations?: NotebookCitation[]; evaluation?: NotebookEvaluation; retrieval?: Array<{ chunkId: string; sourceName: string; score: number; methods: string[] }>; metadata?: NotebookMessageMetadata; steps?: NotebookAgentStep[] };
export type NotebookChat = { id: string; notebookId: string; title: string; createdAt: string; updatedAt: string; messages: NotebookChatMessage[] };
export type NotebookSettings = { instructions: string; updatedAt: string };
export type NotebookNote = { id: string; notebookId: string; title: string; content: string; citations: NotebookCitation[]; createdAt: string; updatedAt: string };
export type NotebookStats = { sources: number; readySources: number; chunks: number; sections: number; embeddingModel: string | null; dims: number; entities: number; conversations: number; digest: { topics: string[]; updatedAt: string } | null; updatedAt: string | null };
export type NotebookEmbeddingConfig = { providerId: string; model: string };
export type EmbeddingEndpointKind = "openai" | "ollama" | "gemini" | "cohere";
export type EmbeddingProviderConfig = { id: string; name: string; kind: EmbeddingEndpointKind; baseUrl?: string; apiKey: string; models: string[] };
export type NotebookRagAnswer = { answer: string; sources: NotebookCitation[]; retrieval: Array<{ chunkId: string; sourceName: string; score: number; methods: string[] }>; metadata: NotebookMessageMetadata; embeddingModel: string; dims: number };
export type NotebookPassage = { chunkId: string; sourceId: string; sourceName: string; headingPath: string[]; text: string; prevText: string | null; nextText: string | null; sectionSummary: string | null; page?: number };
export type NotebookDocumentKind = "report" | "slides";
export type NotebookDocumentFormat = "docx" | "pdf" | "pptx" | "md" | "xlsx";
export type NotebookDocument = { id: string; notebookId: string; kind: NotebookDocumentKind; format: NotebookDocumentFormat; title: string; filename: string; size: number; prompt: string; preview: string; citations: NotebookCitation[]; sectionCount: number; slideCount: number; engine?: "skill-agent" | "builtin"; createdAt: string; updatedAt: string };
export type NotebookQuizType = "mcq" | "truefalse" | "mixed";
export type NotebookQuizQuestion = { id: string; type: "mcq" | "boolean"; question: string; options?: string[]; correctIndex?: number; correctBoolean?: boolean; explanation: string; citations: NotebookCitation[] };
export type NotebookQuiz = { id: string; notebookId: string; title: string; topic: string; quizType: NotebookQuizType; questionCount: number; questions: NotebookQuizQuestion[]; citations: NotebookCitation[]; createdAt: string; updatedAt: string };
export type NotebookFlashcard = { id: string; front: string; back: string; citations: NotebookCitation[] };
export type NotebookFlashcardSet = { id: string; notebookId: string; title: string; topic: string; cardCount: number; cards: NotebookFlashcard[]; citations: NotebookCitation[]; createdAt: string; updatedAt: string };
export type NotebookMindmapNode = { id: string; label: string; detail: string; citations: NotebookCitation[]; children: NotebookMindmapNode[] };
export type NotebookMindmap = { id: string; notebookId: string; title: string; topic: string; nodeCount: number; roots: NotebookMindmapNode[]; citations: NotebookCitation[]; createdAt: string; updatedAt: string };
export type NotebookSummaryLength = "brief" | "standard" | "detailed";
export type NotebookSummarySection = { heading: string; body: string; keyPoints: string[] };
export type NotebookSummary = { id: string; notebookId: string; title: string; topic: string; length: NotebookSummaryLength; overview: string; sections: NotebookSummarySection[]; takeaways: string[]; citations: NotebookCitation[]; createdAt: string; updatedAt: string };
export type McpTransport = "stdio" | "http" | "sse";
export type McpServerConfig = { id: string; name: string; enabled: boolean; transport: McpTransport; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> };
export type McpTestResult = { ok: boolean; tools: string[]; error?: string };
export type SkillInfo = { name: string; description: string; path: string; source: "global" | "project" | "system"; modes: string[] };
export type ConfirmDialogState = {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
};
export type TrajectoryStep = { step_index: number; timestamp: string; source: string; type: string; content: string; thinking?: string; tool_calls?: Array<{ name: string; args: any }>; usage?: AgentUsage };
export type UpdaterState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "up-to-date"; version: string }
  | { status: "available"; version: string }
  | { status: "downloading"; version: string; percent: number }
  | { status: "downloaded"; version: string }
  | { status: "error"; message: string };

export type AudioOverviewTurn = {
  speaker: "Alex" | "Sam";
  text: string;
  citations: NotebookCitation[];
};

export type AudioOverviewChapter = {
  title: string;
  turnIndex: number;
};

export type NotebookAudioOverview = {
  id: string;
  notebookId: string;
  title: string;
  topic: string;
  durationMinutes: number;
  chapters: AudioOverviewChapter[];
  turns: AudioOverviewTurn[];
  citations: NotebookCitation[];
  createdAt: string;
  updatedAt: string;
  /** Synthesized neural episode (present when a TTS-capable provider was configured). */
  audioFilename?: string;
  audioMimeType?: string;
  /** Cumulative start offset per turn in ms — drives transcript highlighting. */
  turnTimestampsMs?: number[];
  audioModel?: string;
};

export type ArtifactVersionEntry = {
  version: number;
  updatedAt: string;
  sizeBytes: number;
  snapshotRelPath: string;
};

export type ArtifactVersionManifest = {
  filePath: string;
  currentVersion: number;
  versions: ArtifactVersionEntry[];
};
