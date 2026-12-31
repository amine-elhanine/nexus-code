import { existsSync, readFileSync, readdirSync, promises as fsPromises } from "node:fs";
import path from "node:path";
import {
  assistantMsg, userMsg, toolMsg, systemMsg,
  textOf, textJoined, toolCallsOf, toolCallIdOf,
  reviveMessages, type ChatMessage, type ToolCall,
} from "./agentcore/messages.js";
import { runAgentLoop, buildSkillsSection, createTodoTool, StepBudgetExceededError, EmptyReasoningExhaustedError, type AgentLoopEvent, type SkillListing } from "./agentcore/loop.js";
import { CompositeAgentBackend, createSkillBackend, type AgentBackend } from "./agentcore/backend.js";
import { createFilesystemTools } from "./agentcore/builtin-file-tools.js";
import type { ChatClient } from "./agentcore/llm/types.js";
import type { AgentMiddleware } from "./agentcore/middleware.js";
import { runToolMiddleware } from "./agentcore/middleware.js";
import { normalizeToolCallArgs } from "./loop-prevention.js";
import { createChatModel, getProviderDefinition, resolveModelContextWindow, resolveModelMaxOutput, formatContextWindow, formatTokenCount } from "./providers.js";
import { compactToolsForSmallModel, isCompactModelProfile, resolveOllamaContextWindow } from "./model-profile.js";
import { createCodeIntelligenceTools, pickRuntimeCodeTools } from "./code-tools.js";
import { createEditTools, createQuestionTool, createViewImageTool } from "./edit-tools.js";
import { createBrowserTools } from "./browser-tool.js";
import { createVaultTools, createVaultRedactionMiddleware } from "./vault/vault-tools.js";
import { createScheduleTools } from "./agent/schedule-tools.js";
import { createGatewayTools } from "./agent/gateway-tools.js";
import { createExecuteCodeTool } from "./agent/execute-code-tool.js";
import { createVoiceTool } from "./agent/voice-tool.js";
import { createDesktopAppsTools } from "./desktop-apps-tool.js";
import { createAppPluginMcpTools } from "./app-plugins-mcp.js";
import { buildOpenResourcesPrompt, listAppResources } from "./app-resources-service.js";
import { appAllowsMode, buildConnectedAppsPrompt, listDesktopAppsStatus } from "./desktop-apps-service.js";
import { createWebFetchTool } from "./web-fetch-tool.js";
import { agentBrowserService } from "./browser-service.js";
import { getRepoMapSection } from "./repo-map-service.js";
import { getProjectIndexSection } from "./project-index-service.js";
import { createWebImageSearchTools, createWebSearchTools, createWebVideoSearchTools } from "./websearch-tool.js";
import { chunkThinking } from "./thinking-chunk.js";
import { discoverAllRules, discoverProjectRules } from "./rules-service.js";
import { discoverProjectInstructions } from "./project-instructions.js";
import { expandSlashCommand } from "./custom-commands-service.js";
import { createSubagentDelegationTool, executeSubagentTask, buildSubagentCatalog, type SubagentItem } from "./subagent-service.js";
import { getWorkspaceDiffFiles } from "./diff-service.js";
import { getMcpTools } from "./mcp-service.js";
import { getAppPluginModes, getConnectedApps, getHooksConfig, getHomeMemory, getRulesConfig, getSkillsConfig, listMcpServers, listProviders } from "./store.js";
import { promptMatchesEnabledMcp } from "./app-mcp-presets.js";
import { createHooksMiddleware, dispatchHooks, discoverTrustedHooks } from "./hooks-service.js";
import { GLOBAL_SKILLS_ROUTE, PLUGIN_SKILLS_ROUTE, PROJECT_SKILLS_DIR, SKILL_SOURCE_PRIORITY, SYSTEM_SKILLS_ROUTE, buildSkillMounts, createSkillFilesTool, filterSkillsByMcp, formatSkillNote, globalSkillsDir, listSkills, listSystemSkills, recommendSkills, selectSkills, skillAppliesToMode, skillDirVirtualPath, systemSkillsDir, type SkillInfo, type SkillMode, type SkillSelection } from "./skills-service.js";
import { globalPluginsDir } from "./plugins-service.js";
import { createPluginAgentTools } from "./tool-executor.js";
import { collectDynamicPluginContext } from "./plugin-lifecycle.js";
import { listCapabilities } from "./capability-registry.js";
import type { PluginMode } from "./plugin-manifest.js";
import { computeCompactionThreshold, compactHistory, compactHistoryWithModel, estimateTokens, estimateMessagesTokens, estimateMessageTokens, estimateToolSchemaTokens, isContextWindowError, trimRunMessages, trimRunMessagesWithRecoveryBrief } from "./context-service.js";
import { microcompactToolResults, shrinkToBudget, shrinkWithBrief } from "./agent/compaction.js";
import { createTaskGraphTools } from "./agent/task-graph.js";
import { createJournalSaver } from "./agent/journal-queue.js";
import { saveArtifact, type ArtifactItem } from "./artifacts-service.js";
import { TrajectoryLogger } from "./trajectory-service.js";
import { withRateLimitRetry, createProgressTracker, sanitizeResumeCheckpoint, errorSummary, isRateLimitError } from "./rate-limit.js";
import { RunCancelledError, getRunAbortSignal } from "./command-service.js";
import { requestCommandApproval } from "./approval-service.js";
import { createHomeMemoryTool, addMemoryFact, removeMemoryFactWithCount, replaceMemoryFactWithCount, applyMemoryCandidates, selectRelevantHomeMemory, parseCandidateFacts, capMemoryItems, shouldExtractMemory, MAX_HOME_MEMORY_ITEMS, type MemoryCandidate } from "./home-memory-service.js";
import { detectIncompleteAgentTurn } from "./agent/completion-guard.js";
import {
  buildCompactionMemoryFlushPrompt,
  buildSelfImprovementExtractionPrompt,
  buildSkillCandidatePrompt,
  buildSkillPatchPrompt,
  createLearnSkillTool,
  createSkillManageTool,
  deriveDeterministicLessons,
  extractMemoryFacts,
  extractProofOfFixLesson,
  findLoadedSkillInfo,
  loadLessons,
  loadMemoryStats,
  parseSkillCandidate,
  parseSkillPatch,
  recordLessonOutcome,
  recordMemoryOutcome,
  recordSkillOutcome,
  saveAutoSkillCandidate,
  selectApplicableLessonsSemantic,
  selectRelevantHomeMemorySemantic,
  shouldExtractCodeMemory,
  shouldProposeSkillCandidate,
  upsertProofOfFixLesson,
  upsertSkillPatchCandidate,
} from "./agent/self-improvement.js";
import { buildUserModel, formatUserModel } from "./user-model.js";
import { buildPersonaPromptSection } from "./persona-service.js";
import { createMemoryProvider } from "./memory-provider.js";
import { activeProfileDir, getAppSettings } from "./store.js";
import { isProtectedInstructionPath } from "./state-guard.js";
import { recordRunOutcome } from "./agent/run-telemetry.js";
import { createSessionSearchTool } from "./session-search.js";
import { buildHomeTaskContextSummary, createHomeTaskJournal, finishHomeTaskJournal, isHomeTaskContinuation, loadHomeTaskJournal, recordHomeTaskAction, saveHomeTaskJournal, updateHomeTaskContextSummary, type HomeTaskJournal, type HomeTaskPhase } from "./home-task-service.js";
import { validateHomeArtifactContract, selectHomeArtifactCandidates, createArtifactValidationCache } from "./home-artifact-service.js";
import { createInspectArtifactTool, inspectDeliverables, planItemEvidence, type DeliverableInspection } from "./deliverable-inspect.js";
import { buildFailoverChain, type FailoverTarget } from "./agent/provider-failover.js";
import { createHomeResearchTool } from "./home-research-agent.js";
import { createDeliverableTool } from "./home-deliverables.js";
import { createDataSandboxTool } from "./data-sandbox-tool.js";
import { createImageGenTool } from "./image-gen-tool.js";
import { createBackgroundTools } from "./agent/background-jobs.js";
import { decideHomeVerification, responseHasVisualBlocks, hasChartFences, matchChartFences } from "./agent/verify-home.js";
import { createVerifyNode } from "./agent/verify-node.js";
import { createSupervisorOrchestrator, shouldActivateSupervisor } from "./agent/supervisor-orchestrator.js";
import { buildCodeTaskContextSummary, codeVerificationOutcome, createCodeTaskJournal, finishCodeTaskJournal, inferCodeTaskContract, loadCodeTaskJournal, parseBlockingReviewFindings, recordCodeTaskAction, recordCodeTaskPlan, saveCodeTaskJournal, shouldRunCodeReview, updateCodeTaskContextSummary, type CodeTaskContract, type CodeTaskJournal, type CodeTaskPhase } from "./code-task-service.js";
import type { ProviderConfig } from "./store.js";

import type { AgentContextBreakdownEntry, AgentEvent, AgentMemoryContext, AgentMode, AgentSettings, AgentTaskKind, AgentUsage, AttachmentDoc, HistoryInput, HomeTaskContract, PlanItem, RunProfile, SupervisorRunConfig } from "./agent-types.js";
import type { TaskComplexity } from "./task-routing.js";
import { buildSystemPrompt, homeRequestNamesFileFormat, inferHomeOutputFormats, inferHomeTaskContract, isHomeEditRequest, isIdentityOrGreeting } from "./agent-prompt.js";
import { classifyHomeTask, isExplicitInChatRequest } from "./prompt-modules.js";
import { DoomLoopError, RESEARCH_BUDGET_BASE, RESEARCH_BUDGET_WITH_RESEARCH, loopPreventionMiddleware, normalizeArgAliases, resolveResearchBudget } from "./loop-prevention.js";
import { buildVerificationBatch, classifyTaskComplexity, detectPackageManager, findTargetedTests, isContinueRequest, isNewProjectTask, isWebTask, pickAffectedPackageCommands, pickFileScopedVerification, pickVerificationCommands, readPackageJsonCached, shouldSkipMcpForTask } from "./task-routing.js";
import { describeToolCall, extractGithubLogin, extractSkillNameFromPath, loadedSkillNamesFromMessages, toolCallSummary, toolResultExcerpt } from "./tool-describe.js";
import { saveLastRunCheckpoint, summarizeCompletedSteps } from "./run-checkpoint.js";
import type { AgentPromptAsset } from "./prompt-assets.js";
import { extractDiagnosticFeedback, VERIFY_OUTPUT_CAP, HISTORY_CHAR_CAP, textFromMessage, chunkText, tail, compactTablesForMemory, truncateOnLines, firstMeaningfulLine, flattenToolMessageContent } from "./agent/message-utils.js";
import { planItemsFromArgs, buildToolContextBlock } from "./agent/tool-context.js";
import { UsageAccumulator } from "./agent/usage.js";
import { AgentContextRelaunch, MODE_LIMITS, SIMPLE_TASK_LIMIT, HOME_DELIVERABLE_LIMIT, MAX_AGENT_ERROR_RECOVERIES, MAX_BUDGET_EXTENSIONS, MAX_CONTINUATIONS, MAX_REPAIRS, isRecursionLimitError } from "./agent/loop-limits.js";
import { cleanupHomeScratchFiles } from "./agent/home-files.js";
import { snapshotHomeFiles, findFreshHomeFiles, SCRATCH_SCRIPT_PATTERN, type HomeFileSnapshot } from "./agent/home-files.js";
import { appendEntryLog, PROJECT_MEMORY_RUN_LOG_CAP, SESSION_MEMORY_ENTRY_CAP, SESSION_MEMORY_CHAR_CAP } from "./agent/memory-log.js";
import { computeOutputReserve, prepareContextBudget } from "./agent/context-budget.js";
import { AutonomyBudget, defaultAutonomyBudgetOptions } from "./agent/autonomy-budget.js";
import { formatTaskGraphSummary, loadTaskGraph, saveTaskGraph } from "./agent/task-graph.js";
import { DiagnosticRepairMemory } from "./agent/repair-memory.js";
import { drainSteeringMessages } from "./agent/steering-queue.js";

// Backward-compatible re-exports: main.ts and tests import these from
// agent-service; the implementations now live in the focused modules above.
export type { AgentMode, PlanItem, AgentTurn, HistoryEventItem, HistoryInput, AgentSettings, AgentUsage, AgentEvent, AgentMemoryContext, AgentTaskKind, HomeTaskContract, AttachmentDoc } from "./agent-types.js";
export { inferHomeTaskContract, inferHomeOutputFormats, homeRequestNamesFileFormat, isIdentityOrGreeting, isHomeEditRequest } from "./agent-prompt.js";
export { DoomLoopError, RESEARCH_BUDGET_BASE, RESEARCH_BUDGET_WITH_RESEARCH, resolveResearchBudget, normalizeToolCallArgs, loopPreventionMiddleware } from "./loop-prevention.js";
export type { PackageManagerName, PackageManager, TaskComplexity } from "./task-routing.js";
export { detectPackageManager, pickVerificationCommand, pickVerificationCommands, pickAffectedPackageCommands, pickFileScopedVerification, findTargetedTests, buildVerificationBatch, classifyTaskComplexity, shouldSkipMcpForTask, isWebTask, isProjectRunRequest, isNewProjectTask, isContinueRequest } from "./task-routing.js";
export { extractSkillNameFromPath, loadedSkillNamesFromMessages, describeToolCall, extractGithubLogin, toolResultExcerpt } from "./tool-describe.js";
export type { TaskLedger, RunCheckpoint } from "./run-checkpoint.js";
export { getLastRunCheckpoint, saveLastRunCheckpoint, persistLastRunCheckpoint, loadLastRunCheckpoint, clearLastRunCheckpoint, summarizeCompletedSteps } from "./run-checkpoint.js";
export { extractDiagnosticFeedback } from "./agent/message-utils.js";
export { buildToolContextBlock } from "./agent/tool-context.js";
export { MAX_REPAIRS } from "./agent/loop-limits.js";
export { appendEntryLog, PROJECT_MEMORY_RUN_LOG_CAP, SESSION_MEMORY_ENTRY_CAP, SESSION_MEMORY_CHAR_CAP } from "./agent/memory-log.js";

export { RunCancelledError };

// Usage accounting for streamed runs was extracted to ./agent/usage.ts.

// Project facts are agent-recorded and deduped, but unbounded counts would
// still creep up over months of use (eviction handled by capMemoryItems).
const MAX_PROJECT_MEMORY_ITEMS = 50;


export async function runProjectAgent(options: {
  projectRoot: string;
  telemetryRoot?: string;
  sessionId?: string;
  request: string;
  images?: string[];
  attachments?: string[];
  attachmentDocs?: AttachmentDoc[];
  importableAttachments?: string[];
  settings: AgentSettings;
  memory: AgentMemoryContext;
  history: HistoryInput[];
  mode: AgentMode;
  agentBackend: unknown;
  onEvent: (event: AgentEvent) => void;
  isCancelled: () => boolean;
  resumeMessages?: any[] | null;
  resumePlanItems?: PlanItem[] | null;
  resumeNote?: string | null;
  /** Final usedTokens from the session's previous run: seeds the meter before
   * the provider reports exact tokens, so the bar never drops back to the
   * text-only estimate on a new request. */
  previousContextTokens?: number | null;
  taskKind?: AgentTaskKind;
  /** Structured Home composer tool mode ("auto" | "search" | "research" | "canvas" | "image" | "data"). */
  toolMode?: "auto" | "search" | "research" | "canvas" | "image" | "data";
  /** "ask" gates every file mutation (backend + apply_patch + skill files) behind approval UI. */
  editPolicy?: "auto" | "ask";
  /** Home Intelligent UI layout preference ("auto" | "rich" | "simple"). */
  layoutVisuals?: "auto" | "rich" | "simple";
  /** Optional Supervisor (Orchestrator) model configuration for multi-model planning, course-correction, and review. */
  supervisor?: SupervisorRunConfig;
  /** Agent mode for skill scoping ("home" | "code" | "notebook"). Omit = all skills eligible. */
  skillsMode?: SkillMode;
  /** Callback when the agent updates shared Home long-term memory via manage_memory. */
  onHomeMemoryUpdate?: (mutate: (current: string) => string) => void | Promise<unknown>;
  /** Callback when the agent records durable facts via project_memory (Code runs). */
  onProjectMemoryUpdate?: (mutate: (current: string) => string) => void | Promise<unknown>;
  /** Blocking clarifying-question handler: return the user's answers or null to best-guess. */
  onUserQuestion?: (questions: Array<{ header: string; question: string; options: string[] }>) => Promise<string | null>;
  /**
   * Home runs only: receive extracted long-term-memory candidates OFF the
   * run's critical path. When provided, the post-run extraction LLM call
   * (up to ~20s) is detached — the run returns immediately after the answer
   * is complete and the callback applies candidates in the background.
   * Without it, extraction stays inline and candidates are returned in the
   * result payload (headless/eval behavior).
   */
  onMemoryCandidates?: (candidates: MemoryCandidate[]) => Promise<void>;
  /**
   * Host-provided full-text search over past conversations. When supplied, the
   * `session_search` tool is bound so the model can recall earlier chats that
   * are not in the current context.
   */
  searchSessionHistory?: (query: string, limit?: number) => Promise<string>;
  /** Optional messaging-gateway context when the run originates from Telegram/Discord/Slack. */
  gatewayContext?: {
    channelId: string;
    chatId: string;
    kind: string;
    onFileSent?: (absPath: string) => void;
  };
  /** Controlled evaluation only: omit selected prompt assets from this run. */
  disabledPromptAssets?: AgentPromptAsset[];
}) {
  const { projectRoot, telemetryRoot, sessionId, request: rawRequest, images, attachments, attachmentDocs, importableAttachments, settings, memory, history, agentBackend, onEvent, isCancelled, onHomeMemoryUpdate, onProjectMemoryUpdate, onUserQuestion, onMemoryCandidates } = options;
  // Full Access mode runs every non-denied command without approval prompts.
  // Behaviorally it IS Auto (verify loop, walkthrough artifact, auto-repair),
  // so the mode is normalized for all the generic branches below — only the
  // recursion budget and the system prompt distinguish it.
  const requestedMode = options.mode;
  const fullAccess = requestedMode === "full";
  const mode: AgentMode = fullAccess ? "auto" : requestedMode;
  const { resumeMessages, resumePlanItems, resumeNote, skillsMode, previousContextTokens } = options;
  const disabledAssets = new Set(options.disabledPromptAssets || []);
  const assetsEnabled = (asset: AgentPromptAsset) => !disabledAssets.has(asset);
  const taskKind: AgentTaskKind = options.taskKind ?? "code";
  const isGeneral = taskKind === "general";
  // ── RunProfile (Phase 1 + deep migration): EVERY mode-difference decision in
  // one declarative object — tool binding, scope naming, contract inference,
  // journals, verify/supervisor regimes, retry/budget shapes. A third profile
  // (notebook) becomes data, and the lanes can never disagree about scope
  // naming, tool availability, or regime selection again.
  const profile: RunProfile = isGeneral
    ? {
        scope: "home",
        skillsMode: "home",
        codeIntelligence: false,
        browser: true,
        webImageSearch: true,
        webVideoSearch: true,
        subagents: true,
        homeDeliverables: true,
        sharedMemoryTool: true,
        applyPatch: false,
        projectInstructions: true,
        contract: "home",
        journal: "home",
        verify: "home",
        failover: true,
        retry: "home",
        budget: "home",
        memory: "home",
      }
    : {
        scope: "code",
        skillsMode: "code",
        codeIntelligence: true,
        // Browser is demand-gated for Code (web-flavored tasks only, see
        // wantsBrowser below); Home always carries it. The gate at the
        // binding site is `wantsBrowser || profile.browser`.
        browser: false,
        webImageSearch: false,
        webVideoSearch: false,
        subagents: true,
        homeDeliverables: true,
        sharedMemoryTool: false,
        applyPatch: true,
        projectInstructions: true,
        contract: "code",
        journal: "code",
        verify: "code",
        failover: true,
        retry: "code",
        budget: "code",
        memory: "project",
      };
  // Slash-command expansion: "/review 123" becomes the command's full prompt
  // template with "123" as its input. Single choke point for every run path
  // (Code IPC, Home IPC, headless CLI). Unknown commands and plain text pass
  // through untouched.
  const request = assetsEnabled("commands")
    ? await expandSlashCommand(rawRequest || "", projectRoot, profile.skillsMode).catch(() => rawRequest || "")
    : rawRequest || "";
  // Contract inference — regime selected by the profile (deep migration).
  const homeTaskContract = profile.contract === "home" ? inferHomeTaskContract(request) : null;
  const homeTaskContinuation = profile.contract === "home" && isHomeTaskContinuation(request);
  const codeTaskContract = profile.contract === "code" ? inferCodeTaskContract(request) : null;
  const targetTelemetryRoot = telemetryRoot || projectRoot;
  const runStartedAt = Date.now();
  const signal = sessionId ? getRunAbortSignal(sessionId) : undefined;
  const emit = (type: AgentEvent["type"], text: string, items?: PlanItem[], usage?: AgentUsage, subagent?: SubagentItem, artifact?: ArtifactItem, detail?: string, context?: AgentEvent["context"]) => {
    if (text || items?.length || usage || subagent || artifact || context) onEvent({ type, sessionId: sessionId || "", text, timestamp: new Date().toISOString(), items, usage, subagent, artifact, detail, context });
  };
  if (request !== (rawRequest || "")) {
    const cmdName = (rawRequest || "").trimStart().slice(1).split(/\s/, 1)[0];
    emit("status", `Expanded slash command /${cmdName} into its full prompt template`);
  }

  const trajectory = sessionId ? new TrajectoryLogger(targetTelemetryRoot, sessionId) : null;
  if (trajectory) {
    await trajectory.init();
    await trajectory.log({ source: "USER", type: "USER_INPUT", content: request });
  }

  // `let` because mid-run provider failover re-points these at the swap
  // target — pricing (usage.finalize) and any subagent created after the
  // swap must use the live provider, not the dead one.
  let provider = settings.provider ?? {
    id: "default",
    label: "OpenAI",
    provider: "openai",
    apiKey: settings.apiKey || process.env.OPENAI_API_KEY || "",
    baseUrl: settings.baseUrl,
    models: [settings.model || process.env.OPENAI_MODEL || "gpt-4.1-mini"],
  };
  let modelName = settings.model || provider.models[0] || "";
  if (!modelName) {
    emit("error", "No model selected for this session. Configure a provider and model first.");
    throw new Error("Missing model");
  }
  if (!provider.apiKey && provider.provider !== "ollama" && provider.provider !== "custom") {
    // Mirror createChatModel's env fallback (providers.ts): a provider with
    // an empty stored key but the provider's env var set (OPENAI_API_KEY,
    // ANTHROPIC_API_KEY, …) is fully usable — aborting here rejected runs
    // that were about to succeed.
    const envKey = getProviderDefinition(provider.provider).envKey;
    if (envKey && process.env[envKey]) {
      provider = { ...provider, apiKey: process.env[envKey] };
    } else {
      emit("error", `No API key configured for ${provider.label}. Add it in Providers.`);
      throw new Error("Missing model API key");
    }
  }
  if (!agentBackend) {
    emit("error", "No workspace backend is available for this project.");
    throw new Error("Missing workspace backend");
  }
  const isGreetingRun = profile.contract === "home" && isIdentityOrGreeting(request);
  const rawEffort = settings.effort || settings.reasoningEffort;
  const effort = isGreetingRun && rawEffort && rawEffort.toLowerCase() !== "none" ? "low" : rawEffort;
  emit("status", `Starting agent · ${provider.label} / ${modelName}${effort ? ` (${effort} effort)` : ""} · ${mode} mode`);
  let llm: ChatClient = await createChatModel(provider, modelName, { reasoningEffort: effort });

  // Mid-run provider failover (Home only): when the active provider exhausts
  // its rate-limit retry budget mid-run, the run swaps to the next configured
  // provider instead of pausing. The checkpointed transcript is
  // provider-agnostic, so only the chat model changes. Ordered by provider
  // list; providers without a usable key are skipped.
  const failoverChain: FailoverTarget[] = profile.failover
    ? await listProviders().then((all) => buildFailoverChain(provider, all)).catch(() => [])
    : [];
  let failoverIndex = 0;

  // An MCP stdio server that never answers must not wedge the run: bound
  // the whole setup fetch, MCP included, so a dead server degrades to
  // "continuing without MCP" instead of an eternal spinner.
  const withSetupTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms)),
    ]);
  // Fast-path routing: simple tasks get fewer tools, no todo planning and
  // no subagent delegation so one lookup cannot fan out into 10+ steps.
  // Classified BEFORE the parallel setup: the rules loader needs it to skip
  // the bundled standards corpus on trivial tasks.
  const complexity = classifyTaskComplexity(request);
  const forceWorkspaceToolsForMode = profile.scope === "home" && (options.toolMode === "canvas" || options.toolMode === "image" || options.toolMode === "data");
  const homeEditReq = profile.contract === "home" && isHomeEditRequest(request);
  const homeTaskType = profile.contract === "home"
    ? classifyHomeTask({ request, contract: homeTaskContract, isGreeting: isGreetingRun, isEdit: homeEditReq })
    : null;
  // A "continue" that resumes prior tool state is never a simple task: it
  // needs the full budget, todo tracking and delegation to finish the job.
  const hasResume = Boolean((resumeMessages && resumeMessages.length) || resumeNote);
  const isInChatVisualLane =
    !options.gatewayContext &&
    profile.contract === "home" &&
    !isGreetingRun &&
    !homeEditReq &&
    !homeTaskContinuation &&
    !hasResume &&
    !homeRequestNamesFileFormat(request) &&
    !forceWorkspaceToolsForMode &&
    !(attachments?.length) &&
    !(attachmentDocs?.length) &&
    options.toolMode !== "search" &&
    options.toolMode !== "research" &&
    (homeTaskType === "html_visual" || homeTaskType === "interactive_widget" || homeTaskType === "chart_visual" || isExplicitInChatRequest(request));
  const isInChatNoResearchVisual = isInChatVisualLane && !homeTaskContract?.needsResearch;

  // Home is a presentation-oriented agent. A substantive question needs room
  // to research, collect visual evidence, and compose the full answer rather
  // than being routed through the text-only quick-lookup path. Greetings,
  // acknowledgements, and zero-tool in-chat visual apps remain lightweight.
  const homeNeedsVisualResponse = profile.contract === "home" && Boolean(request.trim()) &&
    !/^(?:hi|hello|hey|thanks?|thank you|ok(?:ay)?|yes|no|good morning|good evening|who are you|what are you|what can you do|what do you do|help|what are your capabilities|introduce yourself)[!.\s]*$/i.test(request.trim());
  let effectiveComplexity: TaskComplexity = isInChatNoResearchVisual
    ? "simple"
    : hasResume || (profile.contract === "home" ? Boolean(
        (homeTaskContract?.expectsOutput && homeRequestNamesFileFormat(request)) ||
        homeTaskContract?.needsResearch ||
        /\b(chart|charts|graph|graphs|diagram|diagrams|plot|plots|visual|visuals|visualization|analyze|analysis|dataset|csv|compare|benchmark|deep\s+research)\b/i.test(request)
      ) : false) ? "complex" : complexity;
  let isSimple = effectiveComplexity === "simple";
  const isNewProject = isNewProjectTask(request);
  const activePluginMode: PluginMode = (skillsMode as PluginMode) || profile.skillsMode;
  const hasPluginMcp = listCapabilities({ kind: "mcp", mode: activePluginMode }).length > 0;
  const allMcpServers = await listMcpServers().catch(() => []);
  const enabledMcpServers = allMcpServers.filter((server) => server.enabled);
  const promptWithResume = `${request} ${resumeNote || ""}`;
  const matchesEnabledMcp = promptMatchesEnabledMcp(promptWithResume, enabledMcpServers);
  const externalServicePattern = /\b(github|repository|repositories|issue|pull request|\bprs?\b|slack|notion|jira|linear|drive|gmail|calendar|mcp|database|postgres|sqlite|external|figma|discord|docker|postman|zotero|blender)\b/i;
  const homeNeedsExternalMcp =
    hasPluginMcp ||
    matchesEnabledMcp ||
    externalServicePattern.test(promptWithResume);
  const skipMcpSetup =
    (shouldSkipMcpForTask(request) && !matchesEnabledMcp) ||
    isGreetingRun ||
    isInChatNoResearchVisual ||
    (profile.scope === "home" && !homeNeedsExternalMcp) ||
    (taskKind === "code" && !hasPluginMcp && !matchesEnabledMcp && !/\b(github|repository|repositories|issue|pull request|slack|notion|web search|latest|research|external|figma|discord|docker|postman|zotero|blender|linear|mcp)\b/i.test(promptWithResume));
  // Setup I/O (MCP servers, project rules, skills config, repo map) is
  // independent — fetch in parallel instead of serially.
  const [mcpResult, rulesResult, skillsConfig, repoMapSection, projectInstructions] = await Promise.all([
    (skipMcpSetup
      ? Promise.resolve({ tools: [], serverNames: [], warnings: undefined })
      : withSetupTimeout(getMcpTools({ mode: activePluginMode }), 20000, "MCP servers")).then(
      (r) => ({ ok: true as const, tools: r.tools, serverNames: r.serverNames, warnings: r.warnings }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
    // Rules loading: Home runs skip rules entirely; Code runs honor the
    // user-facing toggle, and simple tasks get only the project's own rules —
    // the bundled standards corpus is for real engineering work, not lookups.
    // Rules are a Code-mode asset: Home scope skips them entirely (the
    // standards corpus is for engineering work, not everyday chat).
    (profile.scope === "home" || !assetsEnabled("rules")
      ? Promise.resolve({ hasRules: false, ruleFiles: [], combinedPromptSection: "" })
      : getRulesConfig()
          .then((config) => (config.enabled === false || effectiveComplexity === "simple"
            ? discoverProjectRules(projectRoot)
            : discoverAllRules(projectRoot, activePluginMode)))
          .catch(() => ({ hasRules: false, ruleFiles: [], combinedPromptSection: "" }))),
    getSkillsConfig().then((config) => ({ ...config, enabled: config.enabled && assetsEnabled("skills") })),
    // Code runs get a symbol-outline map so the model orients without
    // re-listing the tree every task. Home/doc runs skip it (a documents
    // folder has no useful symbols). Simple runs skip it too: question-shaped
    // and one-file tasks orient with read/grep directly, and the repo map +
    // project index ride EVERY model call of the run as prompt payload.
    // Never fails the run.
    (profile.scope === "home" || effectiveComplexity === "simple"
      ? Promise.resolve("")
      : (async () => {
          const mapSection = await getRepoMapSection(projectRoot, request).catch(() => "");
          if (mapSection && mapSection.trim()) return mapSection;
          return await getProjectIndexSection(projectRoot, request).catch(() => "");
        })()),
    // AGENTS.md / CLAUDE.md (project + ~/.nexus global): the user's own
    // instruction file loads for every Code run regardless of the rules
    // toggle or task complexity — it is project memory, not the standards
    // corpus. Never fails the run.
    (!profile.projectInstructions || !assetsEnabled("rules") ? Promise.resolve({ files: [], section: "" }) : discoverProjectInstructions(projectRoot).catch(() => ({ files: [], section: "" }))),
  ]);

  // Avoid double-injecting project AGENTS.md / CLAUDE.md when both rules-service
  // and project-instructions loaded them for the same run.
  if (rulesResult.combinedPromptSection && projectInstructions.files.length > 0) {
    const loadedNames = new Set(projectInstructions.files.map((f) => f.name.toLowerCase()));
    if (loadedNames.has("agents.md") || loadedNames.has("claude.md")) {
      rulesResult.combinedPromptSection = rulesResult.combinedPromptSection
        .replace(/### \[Project Rule: (?:AGENTS|CLAUDE)\.md\]\n[\s\S]*?(?=\n### \[|\n## |$)/gi, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      rulesResult.ruleFiles = rulesResult.ruleFiles.filter((rf) => !loadedNames.has(rf.filename.toLowerCase()));
      rulesResult.hasRules = rulesResult.ruleFiles.length > 0;
    }
  }

  let mcpTools: any[] = [];
  if (mcpResult.ok) {
    mcpTools = mcpResult.tools;
    // Per-server isolation: name the servers that could not be reached so
    // the user knows which tools are missing instead of losing them silently.
    for (const warning of mcpResult.warnings || []) {
      emit("status", `MCP server unreachable — its tools are disabled for this run (${warning})`);
    }
    if (mcpResult.tools.length) {
      // Name the bound tools so the model (and the user in the activity feed)
      // can see exactly which MCP capabilities this run has. Capped: a server
      // with dozens of tools must not bloat every future prompt via history.
      const names = mcpResult.tools.map((t: any) => t?.name).filter((n: unknown): n is string => typeof n === "string" && Boolean(n));
      const shown = names.slice(0, 15).join(", ");
      const extra = names.length > shown.split(", ").length ? ` (+${names.length - 15} more)` : "";
      emit("status", `Connected to MCP · ${mcpResult.tools.length} tool${mcpResult.tools.length === 1 ? "" : "s"} from ${mcpResult.serverNames.join(", ")}: ${shown}${extra}`);
    }
  } else {
    emit("error", `MCP servers could not be reached, continuing without them: ${mcpResult.error instanceof Error ? mcpResult.error.message : String(mcpResult.error)}`);
  }
  // Plan mode is a hard read-only boundary. MCP tools are user-defined and
  // may mutate files or external systems, so none can be safely exposed while
  // the agent is only supposed to investigate and plan.
  if (mode === "plan") mcpTools = [];
  // Pure document builds run on local skills + write_file/execute: binding
  // dozens of unrelated MCP tools only bloats context and destabilizes slow
  // endpoints. Research-flavored builds keep MCP (see shouldSkipMcpForTask).
  else if (shouldSkipMcpForTask(request) && mcpTools.length) {
    mcpTools = [];
    emit("status", "Skipping MCP tools for document build — local skills suffice.");
  }
  // GitHub identity pre-resolution: a token-backed GitHub MCP server already
  // identifies the user, so the model must never ask for a username. Call the
  // server's get_me tool once (read-only) and hand the login to the run as
  // fact. Gated on GitHub-flavored requests so unrelated runs pay nothing.
  // Advisory only — any failure degrades to the old behavior.
  // Started as a detached promise here and awaited only at prompt assembly:
  // it used to add its full latency (up to 15s) serially to setup, but it is
  // independent of skill scanning / tool assembly, which now overlap it.
  let identityNote: string | null = null;
  // Note: "repositories" must match — repos?\b alone fails on it ("repos"
  // is followed by "i", not a word boundary), hence the repositor alternative.
  const identityNotePromise: Promise<string | null> =
    /github|repositor|\brepos?\b|pull request|\bprs?\b|issues?|gists?/i.test(request)
      ? (async () => {
          const meTool = mcpTools.find((t: any) => typeof t?.name === "string" && /^(?:mcp__.+__)?get_me$/i.test(t.name));
          if (!meTool || typeof meTool.execute !== "function") return null;
          try {
            const raw = await withSetupTimeout(Promise.resolve(meTool.execute({})), 15000, "GitHub identity");
            const login = extractGithubLogin(raw);
            if (login) {
              emit("status", `GitHub identity · ${login}`);
              return `[Authenticated GitHub user (resolved via the GitHub MCP get_me tool — do NOT ask the user for their username): ${login}]`;
            }
          } catch { /* identity stays unknown; model falls back to tools */ }
          return null;
        })()
      : Promise.resolve(null);
  if (rulesResult.hasRules && profile.scope === "code") {
    emit("status", `Loaded ${rulesResult.ruleFiles.length} project rule file${rulesResult.ruleFiles.length === 1 ? "" : "s"} (${rulesResult.ruleFiles.map((r) => r.filename).join(", ")})`);
  }
  if (projectInstructions.files.length && profile.scope === "code") {
    emit("status", `Loaded project instructions (${projectInstructions.files.map((f) => f.name).join(", ")})`);
  }

  let codeJournal: CodeTaskJournal | null = null;
  // Serialized journal persistence via the shared machine (journal-queue.ts)
  // — the two lanes' private write chains were shape-identical.
  const saveCodeJournal = createJournalSaver<CodeTaskJournal>({
    gate: () => profile.journal === "code" && Boolean(sessionId),
    save: (journal) => saveCodeTaskJournal(projectRoot, journal),
  });
  const queueCodeJournalWrite = (next: CodeTaskJournal) => {
    codeJournal = updateCodeTaskContextSummary(next);
    saveCodeJournal(codeJournal);
  };
  const runCommand = async (command: string) => {
    try {
      const result = await Promise.resolve((agentBackend as any)?.execute?.(command));
      if (profile.journal === "code" && codeJournal?.phase === "verification") {
        const exitCode = Number((result as any)?.exitCode);
        queueCodeJournalWrite(recordCodeTaskAction(codeJournal, {
          tool: "verification",
          summary: `${exitCode === 0 ? "Passed" : (result as any)?.approvalDenied ? "Approval denied" : "Failed"}: ${command}`,
          result: String((result as any)?.output ?? "").slice(-700) || undefined,
          progressed: exitCode === 0,
          phase: "verification",
          verification: { command, passed: exitCode === 0, output: String((result as any)?.output ?? "").slice(-1200) || undefined },
        }));
      }
      return result;
    } catch (error) {
      const result = { output: error instanceof Error ? error.message : String(error), exitCode: 1, truncated: false };
      if (profile.journal === "code" && codeJournal?.phase === "verification") {
        queueCodeJournalWrite(recordCodeTaskAction(codeJournal, {
          tool: "verification",
          summary: `Failed: ${command}`,
          result: result.output.slice(-700),
          progressed: false,
          phase: "verification",
          verification: { command, passed: false, output: result.output.slice(-1200) },
        }));
      }
      return result;
    }
  };

  const skills = skillsConfig.enabled ? [PROJECT_SKILLS_DIR, GLOBAL_SKILLS_ROUTE, SYSTEM_SKILLS_ROUTE, PLUGIN_SKILLS_ROUTE] : [];
  let globalSkillsBackend: AgentBackend | null = null;
  let systemBackend: AgentBackend | null = null;
  let pluginSkillsBackend: AgentBackend | null = null;
  if (skills.length) {
    globalSkillsBackend = createSkillBackend({
      rootDir: globalSkillsDir(),
      id: "global-skills",
      readOnly: mode === "plan",
      readOnlyReason: `Plan mode is read-only: skill writes disabled`,
    });
    // Bundled system skills: always read-only, in every mode including auto.
    try {
      systemBackend = createSkillBackend({
        rootDir: systemSkillsDir(),
        id: "system-skills",
        readOnly: true,
        readOnlyReason: "System skills are read-only",
      });
    } catch { /* no system skills shipped */ }
    // Global marketplace plugin skills: mounted read-only under /plugin-skills.
    try {
      pluginSkillsBackend = createSkillBackend({
        rootDir: globalPluginsDir(),
        id: "plugin-skills",
        readOnly: true,
        readOnlyReason: "Plugin skills are read-only",
      });
    } catch { /* no global plugins installed */ }
  }
  let compositeBackend: AgentBackend = agentBackend as AgentBackend;
  if (skills.length) {
    // Mount skill routes onto the run backend itself instead of building a
    // fresh composite: getAgentBackend installs the run's policy gates (plan-mode
    // read-only stubs, command-approval execute wiring, edit-approval gate, LSP
    // post-edit diagnostics) as instance methods on that exact object, so a
    // replacement composite would silently drop every gate — plan mode would
    // become writable and the execute tool would lose its approval pipeline.
    if (agentBackend instanceof CompositeAgentBackend) {
      for (const [prefix, mountBackend] of Object.entries(buildSkillMounts(globalSkillsBackend, systemBackend, pluginSkillsBackend))) {
        agentBackend.mount(prefix, mountBackend);
      }
    } else {
      const composite = new CompositeAgentBackend({
        rootDir: projectRoot,
        id: `workspace-composite-${sessionId || "run"}`,
        primary: agentBackend as AgentBackend,
      });
      for (const [prefix, mountBackend] of Object.entries(buildSkillMounts(globalSkillsBackend, systemBackend, pluginSkillsBackend))) {
        composite.mount(prefix, mountBackend);
      }
      compositeBackend = composite;
    }
  }

  // Skill catalog: tell the agent about every skill installed for this mode,
  // best match first, and let it read the one that fits. Keyword matching
  // only orders the list — it never decides what the agent gets to see,
  // because "generate me a presentation" shares almost no tokens with a
  // pptx skill's description while being exactly that skill's job. Models —
  // especially small ones — also skip catalogs, so the System Note repeats
  // the same list with read paths and marks the likely matches READ FIRST.
  // Per-skill mode scoping applies throughout: only skills enabled for this
  // run's mode are advertised, and skills scoped to other modes are
  // explicitly off-limits.
  let skillNote: string | null = null;
  let eligibleSkillCatalog: SkillInfo[] = [];
  let mountedSkillCatalog: SkillInfo[] = [];
  const skillListings: SkillListing[] = [];
  if (skillsConfig.enabled && !isGreetingRun && !isInChatNoResearchVisual) {
    try {
      const [projectAndGlobal, sysSkills] = await Promise.all([
        listSkills(projectRoot),
        listSystemSkills().catch(() => [] as SkillInfo[]),
      ]);
      const fullCatalog = [...projectAndGlobal, ...sysSkills];
      const modeEligible = skillsMode ? fullCatalog.filter((s) => skillAppliesToMode(s, skillsMode)) : fullCatalog;
      // MCP-dependent skills stay mounted and materializable, but drop out of
      // the shortlist when their server isn't connected (REQUIRED_MCP_SKILLS).
      const selection = selectSkills(modeEligible, request);
      eligibleSkillCatalog = selection.catalog;
      // The framework lists every directory passed in `skills` and skips
      // malformed frontmatter per file (it never throws), so mounting the
      // whole eligible catalog is safe — and it is what puts the full list in
      // the system message instead of only the lexical matches.
      mountedSkillCatalog = selection.catalog;
      for (const skill of mountedSkillCatalog) skillListings.push({ name: skill.name, description: skill.description, path: skillDirVirtualPath(skill) });
      const offLimits = skillsMode ? fullCatalog.filter((s) => !skillAppliesToMode(s, skillsMode)) : [];
      const forced = selection.forced || [];
      const forcedNames = new Set(forced.map((s) => s.name.toLowerCase()));
      const suppressDocSkillRecs = profile.homeDeliverables && !isHomeEditRequest(request);
      const recs = recommendSkills(filterSkillsByMcp(selection.catalog, mcpResult.ok ? mcpResult.serverNames : []), request, 3)
        .filter((s) => !(suppressDocSkillRecs && /^(docx|pdf|xlsx)$/i.test(s.name)));
      const combinedRecommended = [
        ...forced,
        ...recs.filter((s) => !forcedNames.has(s.name.toLowerCase())),
      ].slice(0, Math.max(forced.length, 3));
      const selectionForNote: SkillSelection = {
        catalog: selection.catalog,
        recommended: combinedRecommended,
        forced: selection.forced,
      };
      // In Home mode, avoid re-injecting the entire unrecommended skill catalog
      // into the user prompt unless a skill is explicitly recommended or forced
      // (loopSystemPrompt already mounts the full skill listing via buildSkillsSection).
      const shouldAttachSkillNote =
        skillsMode !== "home" || combinedRecommended.length > 0 || forced.length > 0;
      skillNote = shouldAttachSkillNote
        ? formatSkillNote(selectionForNote, {
            modeLabel: skillsMode,
            offLimits,
            offLimitsSystemCount: offLimits.length - offLimits.filter((s) => s.source !== "system").length,
          }) || null
        : null;
    } catch { /* skills are advisory — never fail a run */ }
  }
  // Framework skill loading is scoped to eligible skills only: the mounted
  // parent directories would expose every skill to the model regardless of
  // mode, so pass direct per-skill paths instead. Sources are ordered
  // project < global < system so the framework's "(higher priority)" marker
  // keeps meaning "later wins". skillDirVirtualPath is backend-safe:
  // global/system resolve through the composite mounts, project through the
  // workspace backend.
  const skillDirs = mountedSkillCatalog
    .slice()
    .sort((a, b) => SKILL_SOURCE_PRIORITY[b.source] - SKILL_SOURCE_PRIORITY[a.source])
    .map(skillDirVirtualPath);

  // Project hooks (.nexus/hooks.json) behind a global toggle AND workspace
  // content-hash trust approval so cloned repos cannot silently run shell hooks.
  const hookDiscovery = (await getHooksConfig().catch(() => ({ enabled: true }))).enabled
    ? await discoverTrustedHooks(projectRoot, skillsMode, async ({ commands, hash }) => {
        const preview = commands.slice(0, 3).join("; ") + (commands.length > 3 ? ` (+${commands.length - 3} more)` : "");
        const decision = await requestCommandApproval({
          runId: sessionId,
          approvalKey: `project-hooks:${hash}`,
          command: `.nexus/hooks.json: ${preview}`,
          cwd: projectRoot,
          reason: "This workspace defines shell hooks in .nexus/hooks.json. Allow only if you trust this repository.",
        });
        return decision !== "deny";
      }).catch(() => ({ hooks: [], blockedUntrusted: false }))
    : { hooks: [], blockedUntrusted: false };
  const hooks = hookDiscovery.hooks;
  if (hookDiscovery.blockedUntrusted) {
    emit("status", "Skipped untrusted workspace hooks in .nexus/hooks.json");
  }
  const hooksMiddleware = createHooksMiddleware({ projectRoot, hooks, runId: sessionId });

  const wantsBrowser = isWebTask(request);
  // Adaptive research budget: tasks that need the latest docs/facts get room
  // to browse (20), produce-from-local-context tasks get a tight budget (8)
  // so the agent switches to creating. Non-deliverable tasks are unbudgeted.
  // Enforced SOLELY by loopPreventionMiddleware (isResearchTool covers
  // web_search, web_image_search, and the browser tools): the old
  // beforeSearch/beforeRead closure counted the same calls a second time,
  // halving the effective budget and duplicating the intervention message.
  // Home general runs always get the browser + free web search: research is
  // core to that mode, not an edge case.
  // Edit-approval gate (opt-in via AppSettings.editPolicy or the run options):
  // applied at all three mutation paths — backend write/edit/delete (see
  // getAgentBackend), apply_patch, and materialize_skill_files. Full Access
  // mode never asks: mutations run like any other command (guardrail deny
  // lists still apply).
  // Protected instruction/identity files (AGENTS.md, CLAUDE.md, SOUL.md,
  // .nexus/MEMORY.md, .nexus/skills/**) always ask for confirmation even in
  // Auto mode (unless Full Access is explicitly enabled).
  const editGate = !fullAccess
    ? async (info: { tool: string; files: string[] }) => {
        const hitsProtected = info.files.some((f) => isProtectedInstructionPath(f, projectRoot));
        if (options.editPolicy !== "ask" && !hitsProtected) return null;
        const decision = await requestCommandApproval({
          runId: sessionId,
          approvalKey: hitsProtected ? "protected-instruction-edit" : "file-edit",
          command: `${info.tool} ${info.files.slice(0, 5).join(", ")}${info.files.length > 5 ? ` (+${info.files.length - 5} more)` : ""}`,
          cwd: projectRoot,
          reason: hitsProtected
            ? "Protected instruction or skill file edit requires explicit approval (prompt-injection defense)."
            : "Edit approval is on: file changes wait for your confirmation.",
        });
        return decision === "deny"
          ? `Edit denied by the user: ${info.tool} on ${info.files.join(", ")} was not approved. Do not retry the same change; explain what you intended instead.`
          : null;
      }
    : undefined;
  const allCodeTools = profile.codeIntelligence ? createCodeIntelligenceTools(projectRoot, { readOnly: mode === "plan", beforeEdit: editGate }) : [];
  const browserTools = wantsBrowser || profile.browser
    ? createBrowserTools(projectRoot, {
        agentBrowser: {
          inspect: (url) => agentBrowserService.inspect(url, { sessionId, scope: profile.scope }),
          act: (input) => agentBrowserService.act(input, projectRoot, { sessionId, scope: profile.scope, openInBrowser: input.openInBrowser }),
        },
      })
    : [];

  // Browser actions and non-GET API calls can mutate external state. Plan mode
  // may inspect pages, but must not click, fill, navigate, or send requests.
  const safeBrowserTools = mode === "plan"
    ? browserTools.filter((candidate: any) => candidate?.name === "browser_inspect")
    : browserTools;
  const webFetchTools = wantsBrowser || profile.browser ? [createWebFetchTool()] : [];
  // Home general runs always get the browser tools; code runs get them for
  // web-flavored tasks. Web search rides along everywhere (cheap, one tool):
  // researching unfamiliar or recently-released libraries beats hallucinating
  // their APIs. Every search is mirrored into the built-in browser.
  const webSearchTools = createWebSearchTools({
    // Mirror every search into the built-in browser so it is visible there
    // (Watching follows it live, otherwise the follow banner shows it).
    // Fire-and-forget: results come from the search API, never the mirror.
    onSearch: (_query, url) => {
      void agentBrowserService.visit(url, { sessionId, scope: profile.scope }).catch(() => {});
    },
  });
  // Home can search for illustrative image results and embed selected ones
  // in its Markdown response. Image lookups are charged to the same research
  // cap by loopPreventionMiddleware (isResearchTool).
  const webImageSearchTools = profile.webImageSearch
    ? createWebImageSearchTools({
        onSearch: (_query, url) => {
          void agentBrowserService.visit(url, { sessionId, scope: profile.scope }).catch(() => {});
        },
      })
    : [];
  const webVideoSearchTools = profile.webVideoSearch ? createWebVideoSearchTools({}) : [];
  const usage = new UsageAccumulator();
  let recursionLimit = isSimple
    ? SIMPLE_TASK_LIMIT
    : (profile.contract === "home" && homeTaskContract?.expectsOutput)
      ? HOME_DELIVERABLE_LIMIT
      : MODE_LIMITS[fullAccess ? "full" : mode];
  // `read_file` already paginates line ranges with offset/limit, so drop the
  // redundant `read_file_range` duplicate when binding runtime tools.
  const codeTools = pickRuntimeCodeTools(allCodeTools, effectiveComplexity).filter((t: any) => t?.name !== "read_file_range");
  // The backend is also read-only in Plan mode, but keep the invariant at the
  // tool-registration boundary too: custom tools must not bypass the backend.
  // importableAttachments covers every file type (images + docs); the legacy
  // attachedImages alias keeps image imports working for older callers.
  const editTools = mode === "plan" ? [] : createEditTools(projectRoot, { attachedImages: attachments, attachedFiles: importableAttachments ?? attachments, beforeEdit: editGate }).filter((t: any) => profile.applyPatch || t?.name !== "apply_patch");
  // Skill helper scripts run through the workspace: plan mode stays read-only.
  const skillFilesTools = mode === "plan" || !skillsConfig.enabled ? [] : [createSkillFilesTool(eligibleSkillCatalog, projectRoot, { beforeEdit: editGate })];
  // Secure Vault + human handoff tools: metadata-only vault listing, exact-
  // origin deterministic vault_fill, and browser_handoff for 2FA/CAPTCHA/
  // Cloudflare/email-phone checks. Never exposed in plan mode (no mutations).
  const vaultTools = mode === "plan" ? [] : createVaultTools({ sessionId, scope: profile.scope });
  const questionTool = createQuestionTool(async (questions) => {
    emit("status", `Clarifying questions: ${questions.map((q) => q.header).join(", ")}`);
    if (trajectory) {
      void trajectory.log({ source: "MODEL", type: "STATUS", content: questions.map((q) => `${q.header}: ${q.question}`).join("\n") });
    }
    if (onUserQuestion) {
      try {
        return await onUserQuestion(questions);
      } catch {
        return null;
      }
    }
    return null;
  });
  let codePlanReady = Boolean(resumePlanItems?.length);
  // Plan phase gate for complex work applies to BOTH modes: Code change
  // requests, and Home requests whose contract expects an observable output
  // (document, dataset, multi-part deliverable). Chat-shaped Home questions
  // (research, explanations) are exempt — no todo plan needed there.
  let initialHomeFiles: HomeFileSnapshot = new Map();
  // Memoizes jszip/pdf-parse validation results per (path, size, mtime) for
  // the three Home validation sites below (loop gate, verify node,
  // recursion short-circuit) so a deliverable is fully parsed at most once
  // per (re)write instead of on every modify tool call.
  const homeArtifactCache = profile.contract === "home" ? createArtifactValidationCache(projectRoot) : null;
  if (profile.contract === "home") {
    try {
      initialHomeFiles = await snapshotHomeFiles(projectRoot);
    } catch { /* baseline is best effort */ }
  }

  // Plan phase gate for complex work: Code changes require a plan gate.
  // Home tasks require a plan gate ONLY when multiple deliverables are expected.
  // Single-deliverable Home tasks (e.g. 1 pptx/docx deck) should generate directly without forcing multi-phase todos.
  const requiresPlanGate =
    mode !== "plan" &&
    effectiveComplexity === "complex" &&
    Boolean(
      profile.contract === "home"
        ? (homeTaskContract?.expectsOutput && (homeTaskContract?.expectedFormats?.length ?? 0) > 1)
        : codeTaskContract?.expectsChanges
    );
  const beforeCodeModify = () => requiresPlanGate && !codePlanReady
    ? "[PHASE GATE] This is a complex request and no execution plan exists yet. Create a concrete todo plan with write_todos first, then implement the first item. Do not produce the deliverable before the plan is recorded."
    : null;

  const checkDeliverableReady = async () => {
    if (profile.contract !== "home" || !homeTaskContract?.expectsOutput || !homeArtifactCache) return null;
    const currentFresh = await findFreshHomeFiles(projectRoot, initialHomeFiles, runStartMs);
    if (!currentFresh.length) return null;
    const contract = await homeArtifactCache.contract(currentFresh, homeTaskContract?.expectedFormats);
    if (!contract.valid) return null;
    const validPaths = contract.checks.filter((c) => c.valid).map((c) => c.path);
    const inspections = validPaths.length ? await inspectDeliverables(projectRoot, validPaths, request) : [];
    if (inspections.some((i) => !i.ok)) return null;
    return {
      ready: true,
      files: currentFresh,
      summary: `verified format(s): ${(homeTaskContract?.expectedFormats || []).join(", ") || "document"}`,
    };
  };
  const subagentTool = createSubagentDelegationTool({
    projectRoot,
    provider,
    modelName,
    getProvider: () => provider,
    getModelName: () => modelName,
    projectRecord: { id: "current", name: "current", root: projectRoot },
    mcpTools,
    skills: skillDirs,
    skillListings,
    skillsBackend: compositeBackend,
    fullAccess,
    reasoningEffort: effort,
    mode: activePluginMode,
    extraTools: profile.contract === "home" ? [...webSearchTools, ...webFetchTools] : undefined,
    onEvent: (subEvent) => {
      if (subEvent.type === "subagent_finish" && subEvent.subagent.usage) {
        if (subEvent.subagent.model && subEvent.subagent.model !== modelName) {
          usage.addModelUsage(subEvent.subagent.usage, "subagent", subEvent.subagent.model);
        } else {
          usage.addSubagent(subEvent.subagent.usage);
        }
      }
      const statusLabel = subEvent.subagent.status === "failed" ? "failed" : "completed";
      emit("subagent", subEvent.type === "subagent_start" ? `Delegated task to ${subEvent.subagent.role} subagent` : subEvent.type === "subagent_finish" ? `Subagent [${subEvent.subagent.role}] ${statusLabel}` : `Subagent working...`, undefined, undefined, subEvent.subagent);
    },
    isCancelled,
    runId: sessionId,
  });

  // Home research firewall (G2): one `research` tool that runs broad research
  // in a fresh-context read-only subagent and returns a bounded digest, so
  // dozens of search results never flood the main conversation (the Tokyo
  // Ghoul failure class). Bound for non-simple Home runs only.
  const homeResearchTool =
    profile.contract === "home" && !isSimple && effectiveComplexity !== "simple"
      ? [
          createHomeResearchTool({
            projectRoot,
            provider,
            modelName,
            getProvider: () => provider,
            getModelName: () => modelName,
            reasoningEffort: effort,
            researchTools: [...webSearchTools, ...webFetchTools, ...webImageSearchTools, ...webVideoSearchTools, ...safeBrowserTools.filter((candidate: any) => candidate?.name === "browser_inspect")],
            onEvent: (subEvent) => {
              usage.addSubagent(subEvent.subagent.usage);
              const statusLabel = subEvent.subagent.status === "failed" ? "failed" : "completed";
              emit("subagent", subEvent.type === "subagent_start" ? "Delegated research to a fresh-context subagent" : subEvent.type === "subagent_finish" ? `Research subagent ${statusLabel}` : "Research subagent working...", undefined, undefined, subEvent.subagent);
            },
            onUsage: (subUsage) => usage.addSubagent(subUsage),
            isCancelled,
            runId: sessionId,
          }),
        ]
      : [];

  let latestHomeMemory = memory.projectMemory || "";
  let latestProjectFacts = memory.facts || "";

  const homeMemoryTool = profile.sharedMemoryTool
    ? [
        createHomeMemoryTool({
          maxItems: MAX_HOME_MEMORY_ITEMS,
          // The mutate callback re-reads the shared memory inside the store's
          // serialized mutation queue — a run-start snapshot wholesale-
          // replaced by a parallel chat would erase this chat's facts.
          onRemember: async (category, fact) => {
            if (onHomeMemoryUpdate) {
              await onHomeMemoryUpdate((current) => {
                latestHomeMemory = capMemoryItems(addMemoryFact(current, category, fact), MAX_HOME_MEMORY_ITEMS);
                return latestHomeMemory;
              });
            } else {
              latestHomeMemory = capMemoryItems(addMemoryFact(latestHomeMemory, category, fact), MAX_HOME_MEMORY_ITEMS);
            }
            emit("status", `Saved to long-term memory: ${fact}`);
          },
          onForget: async (query) => {
            let removed = 0;
            if (onHomeMemoryUpdate) {
              await onHomeMemoryUpdate((current) => {
                const { memory: updated, removed: count } = removeMemoryFactWithCount(current, query);
                removed = count;
                latestHomeMemory = updated;
                return updated;
              });
            } else {
              const { memory: updated, removed: count } = removeMemoryFactWithCount(latestHomeMemory, query);
              removed = count;
              latestHomeMemory = updated;
            }
            emit("status", removed ? `Removed from long-term memory: ${query}` : `No long-term memory item matched "${query}".`);
            return removed;
          },
          onReplace: async (query, replacement, category) => {
            let replaced = 0;
            if (onHomeMemoryUpdate) {
              await onHomeMemoryUpdate((current) => {
                const res = replaceMemoryFactWithCount(current, query, replacement, category);
                replaced = res.replaced;
                latestHomeMemory = res.memory;
                return res.memory;
              });
            } else {
              const res = replaceMemoryFactWithCount(latestHomeMemory, query, replacement, category);
              replaced = res.replaced;
              latestHomeMemory = res.memory;
            }
            emit("status", replaced ? `Updated long-term memory: ${replacement}` : `No long-term memory item matched "${query}".`);
            return replaced;
          },
          onRead: async () => {
            try {
              const fresh = await getHomeMemory();
              if (typeof fresh === "string" && fresh.trim()) {
                latestHomeMemory = fresh;
                return fresh;
              }
            } catch { /* fallback to in-run snapshot */ }
            return latestHomeMemory;
          },
        }),
      ]
    : [];

  // Code-mode durable memory (Claude-Code auto-memory parity): the model can
  // explicitly record facts future tasks should know — working build/test
  // commands, conventions, gotchas, decisions — instead of relying only on
  // the automatic work log. Writes go through the store's serialized
  // project-facts queue; the user sees and can forget every entry in the
  // Memory tab.
  const projectMemoryTool =
    profile.memory === "project" && onProjectMemoryUpdate
      ? [
          createHomeMemoryTool({
            name: "project_memory",
            maxItems: MAX_PROJECT_MEMORY_ITEMS,
            description:
              "Manage durable project memory for THIS repository (survives across sessions and tasks). Call this tool to search/list past memory or record something future tasks should know: build/test/lint commands that actually work, the user's stated conventions or preferences, architectural decisions and their reasons, environment gotchas (e.g. 'integration tests need DATABASE_URL set'), or self-improved lessons learned from debugging ('lesson'). Category: 'fact' for project truths, 'lesson' for pitfalls/fixes/patterns, 'context' for ongoing goals/decisions, 'preference' for the user's coding preferences, 'profile' for the user's role in the project. Do NOT record transient task details, file listings, tool output, or anything already evident from the code. Prefer action='replace' over remember+forget when updating existing wording, and watch the reported memory usage when the store is near full. For action='forget'/'replace', pass the item's EXACT current wording — paraphrases do not match.",
            onRemember: async (category, fact) => {
              await onProjectMemoryUpdate((current) => {
                latestProjectFacts = capMemoryItems(addMemoryFact(current, category, fact), MAX_PROJECT_MEMORY_ITEMS);
                return latestProjectFacts;
              });
              emit("status", `Saved to project memory: ${fact}`);
            },
            onForget: async (query) => {
              let removed = 0;
              await onProjectMemoryUpdate((current) => {
                const { memory: updated, removed: count } = removeMemoryFactWithCount(current, query);
                removed = count;
                latestProjectFacts = updated;
                return updated;
              });
              emit("status", removed ? `Removed from project memory: ${query}` : `No project memory item matched "${query}".`);
              return removed;
            },
            onReplace: async (query, replacement, category) => {
              let replaced = 0;
              await onProjectMemoryUpdate((current) => {
                const res = replaceMemoryFactWithCount(current, query, replacement, category);
                replaced = res.replaced;
                latestProjectFacts = res.replaced ? capMemoryItems(res.memory, MAX_PROJECT_MEMORY_ITEMS) : res.memory;
                return latestProjectFacts;
              });
              emit("status", replaced ? `Updated project memory: ${replacement}` : `No project memory item matched "${query}".`);
              return replaced;
            },
            onRead: async () => latestProjectFacts,
          }),
        ]
      : [];

  // Plan mode is strictly read-only: never bind plugin tools, image generation,
  // or write-capable delegation tools that could mutate workspace/external state.
  const pluginTools = mode === "plan" ? [] : createPluginAgentTools({
    mode: activePluginMode,
    runId: sessionId,
    projectRoot,
    signal,
    requestApproval: async (summary: string) => {
      const decision = await requestCommandApproval({
        runId: sessionId,
        approvalKey: `plugin-tool:${summary}`,
        command: summary,
        cwd: projectRoot,
        reason: `A plugin requested execution of sensitive tool: ${summary}`,
      });
      return decision !== "deny";
    },
  });

  if (pluginTools.length > 0) {
    const names = pluginTools.map((t: any) => t?.name).filter(Boolean);
    const shown = names.slice(0, 10).join(", ");
    const extra = names.length > 10 ? ` (+${names.length - 10} more)` : "";
    emit("status", `Loaded ${pluginTools.length} plugin tool${pluginTools.length === 1 ? "" : "s"}: ${shown}${extra}`);
  }

  const dynamicPluginContext = await collectDynamicPluginContext({
    mode: activePluginMode,
    projectRoot,
  }).catch(() => "");
  // Connected desktop apps (Marketplace → Apps): inject their capabilities
  // into the prompt and expose the app tools/MCP servers when any is connected.
  const connectedAppStatuses = await listDesktopAppsStatus({
    connected: await getConnectedApps().catch(() => ({})),
    appPluginModes: await getAppPluginModes().catch(() => ({})),
    mcpServers: allMcpServers,
  }).catch(() => []);
  const appAllowedInCurrentMode = (app: (typeof connectedAppStatuses)[number]) =>
    !app.mcpServer || appAllowsMode(app.modes, activePluginMode);
  const connectedAppIds = connectedAppStatuses
    .filter((app) => app.connected && appAllowedInCurrentMode(app))
    .map((app) => app.id);
  const modeVisibleAppStatuses = connectedAppStatuses.map((app) => ({
    ...app,
    connected: app.connected && appAllowedInCurrentMode(app),
  }));
  const appResourceSessionId = sessionId || "default";
  const openAppResources = (await listAppResources(appResourceSessionId).catch(() => []))
    .filter((record) => connectedAppIds.includes(record.appId));
  const activeMcpToolsByServer: Record<string, string[]> = {};
  for (const tool of mcpTools) {
    const name = typeof tool?.name === "string" ? tool.name : "";
    const match = /^mcp__([^_](?:.*?)?)__(.+)$/.exec(name);
    if (!match) continue;
    const serverKey = match[1].toLowerCase();
    if (!activeMcpToolsByServer[serverKey]) activeMcpToolsByServer[serverKey] = [];
    activeMcpToolsByServer[serverKey].push(name);
  }
  const connectedAppsContext = [
    buildConnectedAppsPrompt(modeVisibleAppStatuses, {
      activeMcpServers: mcpResult.ok ? mcpResult.serverNames : [],
      activeMcpToolsByServer,
      mcpWarnings: mcpResult.ok ? mcpResult.warnings : undefined,
    }),
    buildOpenResourcesPrompt(openAppResources, modeVisibleAppStatuses),
  ].filter(Boolean).join("\n\n");
  const personaSection = await buildPersonaPromptSection(activeProfileDir(), projectRoot).catch(() => "");
  const runAppSettings = await getAppSettings().catch(() => ({} as { memoryProvider?: { kind: "builtin" | "honcho" | "mem0"; baseUrl?: string; apiKey?: string; workspaceId?: string; userId?: string } }));
  const memoryProvider = createMemoryProvider(runAppSettings.memoryProvider, { profileDir: activeProfileDir() });
  const externalMemoryContext = await memoryProvider
    .prefetch({ query: request, sessionId, mode: profile.contract === "home" ? "home" : "code" })
    .catch(() => "");
  const externalMemorySection = externalMemoryContext.trim()
    ? `\n\n## External Memory (${memoryProvider.name})\n${externalMemoryContext.trim()}`
    : "";
  const dynamicContextForPrompt = [dynamicPluginContext, connectedAppsContext, personaSection, externalMemorySection].filter(Boolean).join("\n\n");

  // Resolve model window + compact-model profile BEFORE prompt & tool assembly
  // so small/local models get compact schemas, concise prompts, and tighter caps
  // while large frontier models keep full breadth untouched.
  const modelBasename = (modelName || "").includes("/") ? modelName.split("/").pop()! : (modelName || "");
  const explicitWindow =
    settings.contextWindow ??
    provider.modelContextWindows?.[modelName] ??
    provider.modelContextWindows?.[modelBasename];
  let modelContextWindow = explicitWindow ?? resolveModelContextWindow(provider.id, modelName, provider);
  if (explicitWindow == null && provider.provider === "ollama") {
    const probed = await resolveOllamaContextWindow(provider.baseUrl, modelName).catch(() => null);
    if (probed) modelContextWindow = probed;
  }
  const modelMaxOutput =
    settings.maxOutput ??
    provider.modelMaxOutputs?.[modelName] ??
    provider.modelMaxOutputs?.[modelBasename] ??
    resolveModelMaxOutput(provider.id, modelName, provider);
  const compactModel = isCompactModelProfile({
    provider: provider.provider,
    baseUrl: provider.baseUrl,
    modelName,
    contextWindow: modelContextWindow,
  });
  if (compactModel) {
    emit("status", `Compact model profile (${modelName} · ${formatContextWindow(modelContextWindow)} ctx) — streamlined prompt & tool schemas`);
  }

  // Hoisted so the context breakdown can measure the meta-context share (the
  // memory/rules/repo-map sections embedded inside the system prompt).
  const codeFactsBudget = compactModel ? 1200 : 3500;
  let appliedLessonIds: string[] = [];
  let lessonsPromptSection = "";
  if (profile.memory === "project" && mode !== "plan" && targetTelemetryRoot) {
    try {
      const storedLessons = await loadLessons(targetTelemetryRoot);
      const applicable = await selectApplicableLessonsSemantic(storedLessons, request, 5);
      if (applicable.length > 0) {
        appliedLessonIds = applicable.map((l) => l.id);
        lessonsPromptSection =
          "\n\n## Proven Repo Lessons (Auto-Verified)\n" +
          applicable.map((l) => `- ${l.summary} (${Math.round(l.confidence * 100)}% confidence)`).join("\n");
      }
    } catch { /* lesson recall is best-effort */ }
  }
  const baseFacts =
    profile.memory === "project" && memory.facts && memory.facts.length > codeFactsBudget
      ? selectRelevantHomeMemory(memory.facts, request, codeFactsBudget) || memory.facts
      : memory.facts;
  const enrichedFacts = lessonsPromptSection ? `${baseFacts ? `${baseFacts}${lessonsPromptSection}` : lessonsPromptSection.trim()}` : baseFacts;
  const selectedHomeMemory =
    profile.memory === "home" && memory.projectMemory
      ? await selectRelevantHomeMemorySemantic(memory.projectMemory, request, compactModel ? 1500 : 4000)
      : "";
  // Structured local user model (usage-ranked view of Home memory) injected
  // into Home prompts (and compactly into Code mode too).
  let userModelText = "";
  const userModelSource = profile.memory === "home" ? memory.projectMemory : await getHomeMemory().catch(() => "");
  if (userModelSource) {
    try {
      const memoryStats = targetTelemetryRoot ? await loadMemoryStats(targetTelemetryRoot) : [];
      userModelText = formatUserModel(
        buildUserModel(userModelSource, { stats: memoryStats }),
        profile.memory === "home" ? (compactModel ? 700 : 1400) : 600
      );
    } catch {
      userModelText = "";
    }
  }
  const promptMemory: AgentMemoryContext =
    profile.memory === "home" && memory.projectMemory
      ? {
          projectMemory: selectedHomeMemory,
          sessionMemory: memory.sessionMemory,
          facts: enrichedFacts,
          ...(userModelText ? { userModel: userModelText } : {}),
        }
      : {
          ...memory,
          facts: enrichedFacts,
          ...(userModelText ? { userModel: userModelText } : {}),
        };
  // Memory bullets actually injected into this run's prompt → stable ids for
  // outcome tracking (closed loop: run result updates each fact's pass/fail).
  const appliedMemoryFacts = extractMemoryFacts(
    profile.memory === "home" ? selectedHomeMemory : baseFacts || ""
  ).slice(0, 60);
  const appliedMemoryIds = appliedMemoryFacts.map((fact) => fact.id);
  // Full role catalog only where delegate_task is actually bound — simple
  // runs drop the tool.
  const subagentCatalogText = !compactModel && assetsEnabled("agents") && profile.subagents && effectiveComplexity !== "simple" ? buildSubagentCatalog(projectRoot, 90, activePluginMode) : "";
  const hasGithubMcp = mcpTools.some((t: any) => typeof t?.name === "string" && /^(?:mcp__.+__)?get_me$/i.test(t.name));
  const systemPromptText = buildSystemPrompt(
    mode,
    projectRoot,
    provider.label,
    modelName,
    promptMemory,
    rulesResult.combinedPromptSection,
    effectiveComplexity,
    isNewProject,
    taskKind,
    repoMapSection,
    homeTaskContract,
    subagentCatalogText,
    projectInstructions.section,
    dynamicContextForPrompt,
    fullAccess,
    {
      request,
      hasGithubMcp,
      includeBrowser: wantsBrowser || profile.browser,
      compact: compactModel,
      layoutVisuals: options.layoutVisuals,
    }
  );

  // Background execution (G4): long builds/installs/dev-servers start without
  // blocking the turn; the model collects results via job_status. Same
  // policy/approval pipeline as the foreground execute tool. Not in plan mode
  // (read-only).
  const pinnedPolicy = (agentBackend as any)?.pinnedCommandPolicy;
  const backgroundTools = mode === "plan"
    ? []
    : createBackgroundTools({
        projectRoot,
        runId: sessionId,
        fullAccess,
        ...(pinnedPolicy ? { policy: pinnedPolicy.policy, policyTrusted: pinnedPolicy.trustedAllow } : {}),
      });

  // Deterministic deliverable engine (Home): standard document formats render
  // from the model's Markdown CONTENT — no model-authored Python, no pip, no
  // one-shot script risk. Small models write content, not code.
  const isHomeChatOnly =
    profile.scope === "home" &&
    ((!homeTaskContract?.expectsOutput && !homeTaskContinuation && !forceWorkspaceToolsForMode) || isInChatVisualLane);
  const homeDeliverableTool =
    profile.homeDeliverables && mode !== "plan" && !isGreetingRun && !isHomeChatOnly && (profile.contract === "home" || !compactModel)
      ? [createDeliverableTool({
          projectRoot,
          request,
          runId: sessionId,
          beforeEdit: editGate ? (info) => editGate(info) : undefined,
          onArtifact: (art) => {
            emit("artifact", `Generated deliverable ${art.filename}`, undefined, undefined, undefined, art);
          },
        })]
      : [];
  const inspectArtifactTool =
    mode === "plan" || compactModel
      ? []
      : [createInspectArtifactTool({ projectRoot, request: profile.contract === "home" ? request : "" })];
  // Neural image generation (OpenAI/Imagen) — bound only when the run's
  // provider can actually serve an image endpoint (never in read-only Plan mode).
  const imageGenTool = (() => {
    if (mode === "plan" || profile.scope !== "home") return [];
    try {
      const genTool = createImageGenTool({
        projectRoot,
        provider,
        runId: sessionId,
        beforeEdit: editGate ? (info) => editGate(info) : undefined,
        onArtifact: (art) => {
          emit("artifact", `Generated image ${art.filename}`, undefined, undefined, undefined, art);
        },
      });
      return genTool ? [genTool] : [];
    } catch {
      return [];
    }
  })();
  const learnSkillTool =
    mode === "plan" || compactModel
      ? []
      : [
          createLearnSkillTool({
            projectRoot,
            taskKind: profile.contract === "home" ? "general" : "code",
            beforeEdit: editGate ? (info) => editGate(info) : undefined,
            onLearned: ({ skill, updated }) => {
              emit("status", `${updated ? "Updated" : "Learned"} reusable skill: ${skill.name} (${skill.source})`);
            },
          }),
          createSkillManageTool({
            projectRoot,
            taskKind: profile.contract === "home" ? "general" : "code",
            beforeEdit: editGate ? (info) => editGate(info) : undefined,
          }),
        ];
  const sessionSearchTool =
    compactModel || !options.searchSessionHistory
      ? []
      : [createSessionSearchTool({ search: options.searchSessionHistory })];
  const writeMemoryTools = mode === "plan" ? [] : [...homeMemoryTool, ...projectMemoryTool];
  const pendingViewImages: Array<{ path: string; dataUrl: string }> = [];
  const viewImageTool = compactModel
    ? []
    : [createViewImageTool(projectRoot, (img) => pendingViewImages.push({ path: img.path, dataUrl: img.dataUrl }))];
  const dataSandboxTool =
    mode === "plan" || compactModel
      ? []
      : [createDataSandboxTool({
          projectRoot,
          beforeEdit: editGate ? (info) => editGate(info) : undefined,
          onArtifact: (art) => {
            emit("artifact", `Generated analysis output ${art.filename}`, undefined, undefined, undefined, art);
          },
        })];
  const desktopAppTools = connectedAppStatuses.some((app) => app.connected)
    ? [
        ...createDesktopAppsTools({
          projectRoot,
          readOnly: mode === "plan",
          mode: activePluginMode,
          runId: sessionId,
          fullAccess,
          beforeEdit: editGate ? (info) => editGate(info) : undefined,
        }),
        ...createAppPluginMcpTools({
          projectRoot,
          sessionId: appResourceSessionId,
          mode: activePluginMode,
          readOnly: mode === "plan",
          beforeEdit: editGate ? (info) => editGate(info) : undefined,
          connectedAppIds,
        }),
      ]
    : [];
  const gatewayContext = options.gatewayContext;
  const alwaysOnTools = mode === "plan" || compactModel
    ? (mode !== "plan" && gatewayContext
        ? createGatewayTools({
            projectRoot,
            defaultChannelId: gatewayContext.channelId,
            defaultChatId: gatewayContext.chatId,
            onFileSent: gatewayContext.onFileSent,
          })
        : [])
    : [
        ...createScheduleTools({
          defaultTarget: profile.contract === "home" ? "home" : "code",
          defaultProjectRoot: profile.contract === "code" ? projectRoot : undefined,
        }),
        ...createGatewayTools({
          projectRoot,
          ...(gatewayContext ? {
            defaultChannelId: gatewayContext.channelId,
            defaultChatId: gatewayContext.chatId,
            onFileSent: gatewayContext.onFileSent,
          } : {}),
        }),
        createVoiceTool({ projectRoot, beforeEdit: editGate ? (info) => editGate(info) : undefined }),
      ];
  const executeCodePool: any[] = [];
  let executeCodeMiddlewares: AgentMiddleware[] = [];
  const executeCodeTool = mode === "plan" || compactModel
    ? []
    : [createExecuteCodeTool({
        projectRoot,
        getTools: () => executeCodePool,
        invokeTool: async (target, rawArgs, rpcSignal) => {
          if (rpcSignal?.aborted) throw rpcSignal.reason instanceof Error ? rpcSignal.reason : new Error("Tool execution cancelled.");
          const call = { id: `rpc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`, name: target.name, args: rawArgs };
          return runToolMiddleware(
            executeCodeMiddlewares,
            { call, tool: target, toolCallId: call.id, runId: sessionId },
            async (req) => {
              if (rpcSignal?.aborted) throw rpcSignal.reason instanceof Error ? rpcSignal.reason : new Error("Tool execution cancelled.");
              return (req.tool ?? target).execute(req.call.args);
            }
          );
        },
        beforeEdit: editGate ? (info) => editGate(info) : undefined,
        signal,
      })];
  const builtinTools = [...codeTools, ...editTools, ...skillFilesTools, questionTool, ...safeBrowserTools, ...vaultTools, ...webFetchTools, ...webSearchTools, ...webImageSearchTools, ...webVideoSearchTools, ...homeResearchTool, ...writeMemoryTools, ...learnSkillTool, ...sessionSearchTool, ...backgroundTools, ...alwaysOnTools, ...executeCodeTool, ...homeDeliverableTool, ...inspectArtifactTool, ...imageGenTool, ...viewImageTool, ...dataSandboxTool, ...desktopAppTools];
  if (homeDeliverableTool.length) {
    emit("status", "Loaded create_deliverable · deterministic docx/pptx/xlsx/pdf/tex rendering from Markdown content");
  }
  // Agent-core filesystem tools over the composite backend (deepagents
  // built-ins port) + todo planning (todoListMiddleware parity): available
  // whenever the request isn't a greeting (small models still filter via compactToolsForSmallModel).
  const hasGrepSearch = codeTools.some((t: any) => t?.name === "grep_search");
  const filesystemTools = createFilesystemTools(compositeBackend, { compactMode: compactModel })
    .filter((t: any) => !(hasGrepSearch && t?.name === "grep"));
  const todoTools = isGreetingRun || isInChatNoResearchVisual ? [] : [createTodoTool()];
  const promptSkills = isGreetingRun || isInChatNoResearchVisual ? [] : (compactModel ? skillListings.slice(0, 5) : skillListings);
  const promptSkillCatalog = isGreetingRun || isInChatNoResearchVisual ? [] : (compactModel ? mountedSkillCatalog.slice(0, 5) : mountedSkillCatalog);
  const toolModeDirective = (() => {
    const tm = profile.scope === "home" ? options.toolMode : undefined;
    if (!tm || tm === "auto") return "";
    const rules: Record<string, string> = {
      search: "[User-Selected Tool Mode: Web Search] Use `web_search` (and `fetch_url` on key results) to ground the response in live, cited web sources.",
      research: "[User-Selected Tool Mode: Deep Research] Run `deep_research` or multi-step `web_search` + `fetch_url` queries across diverse sources and deliver a thorough cited synthesis.",
      canvas: "[User-Selected Tool Mode: Canvas Document] Write a complete, well-structured workspace document (`.md` for interactive co-editing/reports, or `create_deliverable` when a specific binary format like `.docx`/`.pptx`/`.pdf`/`.xlsx` is requested) so it opens directly in Canvas.",
      image: "[User-Selected Tool Mode: Create Image] Use `generate_image` (or author a detailed `.svg` file if no raster image generator backend is configured) and save the image in the workspace.",
      data: "[User-Selected Tool Mode: Data Analysis] Use `run_data_analysis` (JavaScript or Python sandbox) to compute exact metrics, transform tables, and generate SVG/PNG charts before summarizing results.",
    };
    return rules[tm] ? `\n\n${rules[tm]}` : "";
  })();
  const gatewayDirective = gatewayContext
    ? `\n\n[Messaging Channel Context: ${gatewayContext.kind}] You are replying inside a messaging app (${gatewayContext.kind}), NOT the desktop UI. Write clean, concise, well-structured responses — do NOT emit \`nexus-widget\` blocks or raw HTML UI widgets. Any generated images or deliverable files you save to the workspace are automatically sent to the user as attachments, and you can also call \`send_message({ text, attachment_paths })\` to deliver any workspace image or file immediately.`
    : "";
  const loopSystemPrompt = `${systemPromptText}${buildSkillsSection(promptSkills, promptSkills.length && skills.length ? [PROJECT_SKILLS_DIR, GLOBAL_SKILLS_ROUTE, SYSTEM_SKILLS_ROUTE] : undefined)}${toolModeDirective}${gatewayDirective}`;
  const HOME_CHAT_HIDDEN_TOOLS = new Set([
    "execute",
    "run_background",
    "job_status",
    "stop_background_job",
    "delete",
    "glob",
    "grep",
    "apply_patch",
    "create_deliverable",
    "inspect_artifact",
    "learn_skill",
    "materialize_skill_files",
    "plan_goal_milestones",
    "update_milestone_status",
  ]);
  const wantsMemoryInVisual = /\b(remember|memory|save\s+(?:this|my)\s+(?:preference|fact))\b/i.test(request);
  const rawBoundTools = isGreetingRun
    ? [...homeMemoryTool]
    : isInChatNoResearchVisual
      ? (wantsMemoryInVisual ? [...homeMemoryTool] : [])
      : isInChatVisualLane && homeTaskContract?.needsResearch
        ? [...webSearchTools, ...webFetchTools, ...webImageSearchTools, ...homeMemoryTool]
        : [
            ...filesystemTools,
            ...builtinTools,
            ...(mode !== "plan" && assetsEnabled("agents") && !isSimple && !compactModel ? [subagentTool] : []),
            ...todoTools,
            ...(sessionId && mode !== "plan" && !isSimple && !isGreetingRun ? createTaskGraphTools(projectRoot, sessionId) : []),
            ...(mode === "plan" ? [] : mcpTools),
            ...pluginTools,
          ].filter((t: any) => !isHomeChatOnly || !HOME_CHAT_HIDDEN_TOOLS.has(t?.name));
  const boundTools = compactModel
    ? compactToolsForSmallModel(rawBoundTools, { taskKind, isSimple, requiresPlanGate })
    : rawBoundTools;
  executeCodePool.push(...boundTools);

  // Agent construction is a closure so mid-run provider failover can rebuild
  // the graph around a new chat model — everything else (backend, tools,
  // prompt) is provider-independent and shared.
  // Agent middleware (agentcore contract): loop prevention rides wrapToolCall;
  // tool-argument normalization runs inside the loop via normalizeArgs; the
  // todo plan is a plain write_todos tool (todoListMiddleware parity); hooks
  // enforcement rides wrapToolCall too.
  const agentMiddlewares: AgentMiddleware[] = [
    createVaultRedactionMiddleware(),
    loopPreventionMiddleware({
      general: profile.contract === "home",
      outputRequired: Boolean(homeTaskContract?.expectsOutput),
      needsResearch: homeTaskContract?.needsResearch,
      autonomous: true,
      beforeModify: beforeCodeModify,
      checkDeliverableReady,
      hasPendingPlan: () => Boolean(lastPlanItems?.some((p) => p.status !== "completed")),
    }),
    ...(hooksMiddleware ? [hooksMiddleware] : []),
  ];
  executeCodeMiddlewares = agentMiddlewares;

  // Context budget + auto-compaction: computed in agent/context-budget.ts
  // (extracted verbatim; no behavior change). All downstream budget/breakdown
  // consumers use the destructured values below.
  const contextBudget = await prepareContextBudget({
    modelContextWindow,
    modelMaxOutput,
    systemPromptText,
    mcpTools,
    pluginTools,
    boundTools,
    mountedSkillCatalog: promptSkillCatalog,
    metaContextInputs: [
      promptMemory.projectMemory,
      promptMemory.sessionMemory,
      promptMemory.facts,
      rulesResult.combinedPromptSection,
      repoMapSection,
      projectInstructions.section,
      subagentCatalogText,
      dynamicPluginContext,
      connectedAppsContext,
    ],
    history,
    isSimple,
    llm,
    isGeneral: profile.contract === "home",
    compactModel,
    emit,
    onEvent: (e) => onEvent({
      type: "status",
      sessionId: e.sessionId,
      text: e.text,
      timestamp: new Date().toISOString(),
      usage: { inputTokens: e.usage.inputTokens, outputTokens: e.usage.outputTokens, totalTokens: e.usage.totalTokens, estimatedCost: null },
    }),
    onBeforeCompaction: (flushedHistory) => {
      // History is about to be compacted: flush durable facts from the older
      // turns into long-term memory in the background so they survive the
      // summary. Best-effort — never blocks or fails the run.
      if (mode === "plan" || !flushedHistory?.length) return;
      void (async () => {
        try {
          const transcript = flushedHistory
            .filter((t) => t.role === "user" || t.role === "assistant")
            .slice(-24)
            .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${String(t.text || "").slice(0, 1200)}`)
            .join("\n")
            .slice(0, 8000);
          if (transcript.length < 120) return;
          const flushPrompt = buildCompactionMemoryFlushPrompt({
            taskKind: profile.contract === "home" ? "general" : "code",
            transcript,
            existingMemory: profile.memory === "home" ? latestHomeMemory : latestProjectFacts,
          });
          const raw: string = await Promise.race([
            llm.complete({ messages: [userMsg(flushPrompt)], temperature: 0.1 }).then((r) => r.text),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("memory flush timeout")), 20000)),
          ]);
          const candidates = parseCandidateFacts(raw);
          if (!candidates.length) return;
          if (profile.memory === "home") {
            let applied: string[] = [];
            if (onHomeMemoryUpdate) {
              await onHomeMemoryUpdate((current) => {
                const res = applyMemoryCandidates(current, candidates, { maxItems: MAX_HOME_MEMORY_ITEMS, limit: 4 });
                applied = res.applied;
                latestHomeMemory = res.memory;
                return res.memory;
              });
            } else {
              const res = applyMemoryCandidates(latestHomeMemory, candidates, { maxItems: MAX_HOME_MEMORY_ITEMS, limit: 4 });
              applied = res.applied;
              latestHomeMemory = res.memory;
            }
            if (applied.length) emit("status", `Memory flushed before compaction: ${applied.join("; ").slice(0, 200)}`);
          } else if (profile.memory === "project" && onProjectMemoryUpdate) {
            let applied: string[] = [];
            await onProjectMemoryUpdate((current) => {
              const res = applyMemoryCandidates(current, candidates, { maxItems: MAX_PROJECT_MEMORY_ITEMS, limit: 4 });
              applied = res.applied;
              latestProjectFacts = res.memory;
              return latestProjectFacts;
            });
            if (applied.length) emit("status", `Memory flushed before compaction: ${applied.join("; ").slice(0, 200)}`);
          }
        } catch { /* pre-compaction memory flush is best-effort */ }
      })();
    },
    sessionId,
  });
  const { compactedHistory, promptOverheadTokens } = contextBudget;
  let { compactionThreshold, outputReserve } = contextBudget;
  const { systemPromptTokens, mcpToolsTokens, pluginToolsTokens, systemToolsTokens, skillsTokens, metaContextTokens } = contextBudget;
  const { targetBudget, estimatedHistoryTokens, historyBudget, projectedHistoryTokens } = contextBudget;
  const priorMessages: ChatMessage[] = compactedHistory.map((turn) =>
    turn.role === "assistant"
      ? assistantMsg(tail(turn.text, HISTORY_CHAR_CAP))
      : userMsg(tail(turn.text, HISTORY_CHAR_CAP))
  );

  const imageNote = attachments?.length
    ? `[Attached image context: ${attachments.length} image${attachments.length === 1 ? " is" : "s are"} available, numbered ${attachments.map((_, index) => index).join(", ")}. Treat them as reference material by default. If the requested deliverable needs the actual image file in the project, use import_attached_image with the appropriate index and destination; otherwise do not copy them.]`
    : null;
  // Document attachments arrive pre-extracted (main.ts via notebook parsers):
  // inline them as a context block so the model reads PDFs/Office/TeX without
  // needing a tool round-trip. Import stays opt-in via import_attachment.
  const docNote = attachmentDocs?.length
    ? attachmentDocs.map((doc, index) =>
        `[Attached file ${index + 1}/${attachmentDocs.length}: ${doc.name} (${doc.mimeType || "unknown type"})${doc.truncated ? " — truncated to fit context" : ""}]\n${doc.text}`
      ).join("\n\n")
    : null;
  const importNote = (attachmentDocs?.length || attachments?.length)
    ? `[Attachment imports: ${(attachmentDocs?.length || 0) + (attachments?.length || 0)} file(s) available via import_attachment (index 0..${(attachmentDocs?.length || 0) + (attachments?.length || 0) - 1}: ${[...(attachmentDocs || []).map((d) => d.name), ...(attachments || []).map((_, i) => `image-${i}`)].join(", ")}). Only import when the deliverable needs the actual file in the project; reference content above is already in context.]`
    : null;
  let homeRecoveryContext = "";
  if (profile.contract === "home" && sessionId && homeTaskContinuation) {
    const priorHomeTask = await loadHomeTaskJournal(projectRoot, sessionId);
    if (priorHomeTask && priorHomeTask.status !== "completed") {
      homeRecoveryContext = priorHomeTask.contextSummary || buildHomeTaskContextSummary(priorHomeTask);
    }
  }
  // GitHub identity note resolved here (fire-and-forget until now) so its
  // latency overlapped skill scanning and tool assembly instead of adding to
  // setup serially.
  identityNote = await identityNotePromise;
  const supervisorActive = shouldActivateSupervisor({
    config: options.supervisor,
    mode,
    taskKind,
    effectiveComplexity,
    isSimple,
    expectsDeliverable: Boolean(homeTaskContract?.expectsOutput),
  });
  const supervisorOrchestrator =
    supervisorActive && options.supervisor
      ? createSupervisorOrchestrator({
          config: options.supervisor,
          usage,
          emit: (type, text, items) => emit(type, text, items),
          signal,
          isCancelled,
        })
      : null;

  let supervisorBlueprintText = "";
  let supervisorInitialTodos: PlanItem[] = [];
  if (supervisorOrchestrator && !hasResume) {
    emit("status", `Supervisor Mode active · Orchestrator: ${options.supervisor!.modelName} → Worker: ${modelName}`);
    const plan = await supervisorOrchestrator.planTask({
      request,
      taskKind,
      repoMap: repoMapSection,
      deliverableExpectation: homeTaskContract?.expectedFormats?.length
        ? `Expected format(s): ${homeTaskContract.expectedFormats.join(", ")}`
        : undefined,
      memorySummary: promptMemory.facts || promptMemory.projectMemory,
    });
    if (plan.used && plan.blueprint) {
      supervisorBlueprintText = `[SUPERVISOR EXECUTION BLUEPRINT — ${options.supervisor!.modelName}]\n${plan.blueprint}`;
      supervisorInitialTodos = plan.initialTodos;
    }
  }

  const requestText = [request, supervisorBlueprintText, homeRecoveryContext, identityNote, resumeNote, skillNote, imageNote, docNote, importNote].filter(Boolean).join("\n\n");
  let initialHumanMessage: ChatMessage;
  if (images && images.length > 0) {
    const contentParts: any[] = [{ type: "text", text: requestText }];
    for (const img of images) {
      contentParts.push({ type: "image", url: img });
    }
    initialHumanMessage = userMsg(contentParts);
  } else {
    initialHumanMessage = userMsg(requestText);
  }

  const estimatedFallbackInputTokens = Math.max(
    1,
    Math.round(
      (priorMessages.reduce((sum, m) => sum + (typeof m.content === "string" ? m.content.length : 0), 0) + request.length + 1500) / 4
    )
  );

  let runMessages: ChatMessage[] = [...priorMessages, initialHumanMessage];
  // Same-session tool memory (OpenCode/Pi-style): when this run starts
  // WITHOUT a full checkpoint behind it, fold the session's recent tool
  // activity (calls + truncated results, plans, errors) into a context block
  // so the model reuses prior reads instead of re-reading the same files.
  // Resume runs skip this — their checkpoint already carries full tool
  // messages and the block would only duplicate them.
  if (!resumeMessages?.length) {
    const toolContext = buildToolContextBlock(history);
    if (toolContext) runMessages = [...priorMessages, userMsg(toolContext), initialHumanMessage];
  }
  // Cross-run resume: seed the conversation with the previous run's full
  // tool history so "continue" proceeds instead of restarting. Prune any
  // trailing unanswered tool calls the same way mid-stream retries do.
  if (resumeMessages && resumeMessages.length) {
    const clean = sanitizeResumeCheckpoint([...resumeMessages]);
    runMessages = [...clean, initialHumanMessage] as ChatMessage[];
    if (hasResume) emit("status", `Resuming prior run · ${clean.length} checkpointed message(s) restored`);
  }
  const savedTaskGraph = sessionId ? await loadTaskGraph(projectRoot, sessionId).catch(() => null) : null;
  if (savedTaskGraph && savedTaskGraph.milestones.length > 0 && hasResume) {
    const graphText = formatTaskGraphSummary(savedTaskGraph);
    if (graphText) runMessages.push(userMsg(`[Durable Goal Task Graph Restored]\n${graphText}`));
  }

  let contextMessageBudget = Math.max(1500, compactionThreshold - promptOverheadTokens - outputReserve);
  const autonomyBudget = new AutonomyBudget(defaultAutonomyBudgetOptions(requestedMode));
  const repairMemory = new DiagnosticRepairMemory();
  // Composition of the outgoing prompt payload, largest category first with
  // Messages pinned last (even at 0) — the hover-card breakdown. Shares are
  // computed against the row total in the renderer.
  // Per-run token-estimate memo: LangGraph emits the FULL message array on
  // every superstep ("values" mode), and the meter + relaunch projection
  // re-estimated every message each time — O(n) per superstep, O(n²) per run.
  // Message objects are immutable and reused across supersteps, so a WeakMap
  // estimate makes the repeated scans O(n) total. A recreated object simply
  // misses the cache and is estimated as before.
  const messageTokensMemo = new WeakMap<object, { content: unknown; tokens: number }>();
  const estimateMessageTokensMemo = (message: any): number => {
    if (message && typeof message === "object") {
      const hit = messageTokensMemo.get(message);
      if (hit && hit.content === message.content) return hit.tokens;
      const tokens = estimateMessageTokens(message);
      messageTokensMemo.set(message, { content: message.content, tokens });
      return tokens;
    }
    return estimateMessageTokens(message);
  };
  const estimateMessagesTokensMemo = (messages: any[]): number =>
    (messages || []).reduce((sum, m) => sum + estimateMessageTokensMemo(m), 0);
  const contextBreakdown = (messages: any[]): AgentContextBreakdownEntry[] => {
    const rows = [
      { label: "System tools", tokens: systemToolsTokens },
      ...(mcpTools.length ? [{ label: "MCP tools", tokens: mcpToolsTokens }] : []),
      ...(pluginTools.length ? [{ label: "Plugin tools", tokens: pluginToolsTokens }] : []),
      { label: "System prompt", tokens: Math.max(0, systemPromptTokens - metaContextTokens) },
      ...(mountedSkillCatalog.length ? [{ label: "Skills", tokens: skillsTokens }] : []),
      ...(metaContextTokens > 0 ? [{ label: "Meta context", tokens: metaContextTokens }] : []),
    ].filter((row) => row.tokens > 0);
    rows.sort((a, b) => b.tokens - a.tokens);
    rows.push({ label: "Messages", tokens: estimateMessagesTokensMemo(messages) });
    return rows;
  };
  const currentContext = (messages: any[]) => {
    const estimatedTokens = promptOverheadTokens + estimateMessagesTokensMemo(messages);
    // Keep the session's context meter on the same retained-context scale the
    // automatic trigger uses (no output reserve on either side), so compaction
    // fires exactly when the meter reads the threshold. Exact provider input
    // belongs to this invocation only, while the next user request will also
    // restore prior history.
    const exactInputTokens = usage.hasObservedInputTokens ? usage.observedInputTokens : 0;
    // Carry the session's previous run's final context: the text-only estimate
    // misses large tool-result payloads, so without this the meter visibly
    // drops on every new request until the provider reports exact tokens.
    const carriedTokens = previousContextTokens && previousContextTokens > 0 ? previousContextTokens : 0;
    // Run-cumulative cache accounting for the hover card: hit rate =
    // cacheRead / cacheInput (provider-reported; absent when unsupported).
    const runInputTokens = usage.cumulativeInputTokens;
    const cacheReadTokens = usage.cacheReadTokens;
    const cacheCreationTokens = usage.cacheCreationTokens;
    const withCache = runInputTokens > 0 && (cacheReadTokens > 0 || cacheCreationTokens > 0);
    return {
      usedTokens: Math.max(estimatedTokens, exactInputTokens, carriedTokens),
      contextWindow: modelContextWindow,
      compactionThreshold,
      estimated: exactInputTokens <= 0,
      // Stamp the active model: after a mid-run failover these are the failover
      // target's provider/model, so the renderer can tell the snapshot's window
      // apart from the session's selected model when hydrating after relaunch.
      providerId: provider.id,
      model: modelName,
      breakdown: contextBreakdown(messages),
      ...(withCache ? {
        cacheInputTokens: runInputTokens,
        cacheReadTokens,
        cacheCreationTokens,
      } : {}),
    };
  };
  const emitContext = (messages: any[], compacted = false) => {
    const snapshot = currentContext(messages);
    if (compacted) snapshot.usedTokens = Math.max(estimateMessagesTokensMemo(messages), Math.min(snapshot.usedTokens, compactionThreshold));
    emit("context", "", undefined, undefined, undefined, undefined, undefined, snapshot);
  };
  if (!isSimple && runMessages.length > 0) {
    const initialTokens = estimateMessagesTokensMemo(runMessages);
    if (promptOverheadTokens + initialTokens >= compactionThreshold) {
      const pct = Math.round(((promptOverheadTokens + initialTokens) / Math.max(1, modelContextWindow)) * 100);
      emit("status", `Context near limit at start (~${pct}% of ${formatContextWindow(modelContextWindow)}) — condensing earlier context…`);
      if (contextMessageBudget <= 1500) {
        throw new Error(
          `Model context window (${formatContextWindow(modelContextWindow)}) is too small for this run even after compaction — the system prompt plus output reserve need more headroom. Pick a model with a larger context window or increase the context limit in Settings → Providers.`
        );
      }
      runMessages = shrinkToBudget(runMessages, contextMessageBudget).messages;
      const afterTokens = estimateMessagesTokensMemo(runMessages);
      const freedTokens = Math.max(0, initialTokens - afterTokens);
      emit("status", `Context condensed: ~${formatTokenCount(initialTokens)} → ~${formatTokenCount(afterTokens)} tokens (${formatTokenCount(freedTokens)} freed)`);
    }
  }
  emitContext(runMessages, estimatedHistoryTokens >= compactionThreshold);
  let lastPlanItems: PlanItem[] | null = resumePlanItems ?? (supervisorInitialTodos.length > 0 ? supervisorInitialTodos : null);
  if (hasResume && resumePlanItems && resumePlanItems.length > 0) {
    emit("plan", "Resumed working plan", resumePlanItems);
  } else if (!hasResume && supervisorInitialTodos.length > 0) {
    codePlanReady = true;
    emit("plan", `Supervisor execution plan (${options.supervisor!.modelName})`, supervisorInitialTodos);
  }
  let retryCount = 0;
  let lastCheckpointSaveMs = 0;
  let unaccountedOutputChars = 0;
  // Doom-loop tracker: consecutive identical tool-call signatures.
  let lastToolSig: string | null = null;
  let toolRepeatCount = 0;
  // Generic Home supervisor signals. These do not classify the task; they
  // detect whether the run is making observable progress toward its contract.
  let homeReadOnlyStreak = 0;
  let homeActionRepeatCount = 0;
  let homeLastActionSig: string | null = null;
  let lastActiveToolName: string | null = null;
  let lastActiveToolSkill: string | null = null;
  const activeToolCalls = new Map<string, { name: string; skill: string | null }>();
  // Latest workspace diff, filled by verify and reused for the walkthrough
  // artifact so a run doesn't pay for the same git diff twice.
  let lastDiffFiles: any[] | null = null;
  // Diff baseline captured BEFORE the agent works. Verify/repair must only
  // cover files THIS run changed: after an interrupted run leaves broken
  // edits behind, a follow-up question ("what does X do?") would otherwise
  // see the stale dirty diff, fail typecheck on the OLD breakage, and go
  // into repair mode on the previous task instead of answering.
  const runStartMs = Date.now();
  let homeJournal: HomeTaskJournal | null = null;
  const saveHomeJournal = createJournalSaver<HomeTaskJournal>({
    gate: () => profile.journal === "home",
    save: (journal) => saveHomeTaskJournal(projectRoot, journal),
  });
  const queueHomeJournalWrite = (next: HomeTaskJournal) => {
    homeJournal = updateHomeTaskContextSummary(next);
    saveHomeJournal(homeJournal);
  };
  if (profile.journal === "home" && sessionId && homeTaskContract) {
    const previous = homeTaskContinuation ? await loadHomeTaskJournal(projectRoot, sessionId) : null;
    homeJournal = previous && previous.status !== "completed"
      ? { ...previous, status: "active", completedAt: undefined }
      : createHomeTaskJournal({
          sessionId,
          goal: request,
          expectsOutput: homeTaskContract.expectsOutput,
          needsResearch: homeTaskContract.needsResearch,
        });
    if (previous && previous.status !== "completed") {
      homeJournal = {
        ...homeJournal,
        goal: previous.goal,
        expectsOutput: previous.expectsOutput || homeTaskContract.expectsOutput,
        needsResearch: previous.needsResearch || homeTaskContract.needsResearch,
      };
    }
    queueHomeJournalWrite(homeJournal);
  }
  if (profile.journal === "code" && sessionId) {
    const previous = hasResume ? await loadCodeTaskJournal(projectRoot, sessionId) : null;
    queueCodeJournalWrite(createCodeTaskJournal({ sessionId, goal: request, mode, resume: previous }));
  }
  // Terminal journal states must be written however the run ends:
  // cancel/doom/step-budget → interrupted, unexpected crash → failed,
  // repairs exhausted with failing verification → blocked (finish site).
  const finishRunJournals = async (status: "interrupted" | "failed" | "blocked" | "completed") => {
    if (homeJournal) {
      homeJournal = finishHomeTaskJournal(homeJournal, status, status === "completed" ? "complete" : "blocked");
      queueHomeJournalWrite(homeJournal);
    }
    if (codeJournal) {
      codeJournal = finishCodeTaskJournal(codeJournal, status);
      queueCodeJournalWrite(codeJournal);
    }
    await Promise.all([saveHomeJournal.flush(), saveCodeJournal.flush()]).catch(() => undefined);
  };
  const diffFingerprint = (d: { path: string; additions: number; deletions: number }) => `${d.additions}/${d.deletions}`;
  const initialDiff = new Map<string, string>();
  if (profile.journal === "code") {
    try {
      const before = await getWorkspaceDiffFiles(projectRoot);
      for (const d of before) initialDiff.set(d.path, diffFingerprint(d));
    } catch { /* baseline is best-effort; verify falls back to full diff */ }
  } else if (!initialHomeFiles.size) {
    try {
      initialHomeFiles = await snapshotHomeFiles(projectRoot);
    } catch { /* baseline is best-effort */ }
  }

  // Provider rate limits (especially free tiers) surface as 429 errors, and long
  // streams occasionally die on dropped connections or server overload. A
  // bounded retry with exponential backoff rides those out instead of losing
  // completed work; only transient errors are retried. The attempt counter
  // tracks failures WITHOUT progress: when an attempt completed supersteps
  // before dying, the next failure is treated as a fresh incident and the
  // countdown starts over. Mid-stream failures keep the checkpoint they
  // reached, so each retry resumes instead of restarting the task.
  const progress = createProgressTracker();
  let toolCallCount = 0;
  let sawMutatingTool = false;
  let lastStopReason: "stop" | "tool" | "length" = "stop";
  const withAgentRetry = <T>(operation: () => Promise<T>): Promise<T> =>
    withRateLimitRetry(operation, {
      // A Home research run must not spend several retry windows replaying the
      // same long browse sequence. Preserve the checkpoint and surface a
      // resumable failure quickly instead of silently consuming 20+ minutes.
      maxAttempts: profile.retry === "home" ? 3 : undefined,
      maxProgressResets: profile.retry === "home" ? 0 : undefined,
      baseDelayMs: profile.retry === "home" ? 3_000 : undefined,
      signal,
      prepareAttempt: () => {
        if (isCancelled() || signal?.aborted) throw new RunCancelledError();
      },
      madeProgress: () => progress.madeProgress(),
      onRetry: ({ delayMs, attempt, maxAttempts, kind, reason, reset }) => {
        const status = reset
          ? `Recovered from a mid-run error (${reason}) — resuming from checkpoint in ${Math.round(delayMs / 1000)}s (attempt ${attempt} of ${maxAttempts})`
          : `${kind === "rate-limit" ? "Rate limited by the provider" : "Connection problem — stream interrupted"} (${reason}) · retrying in ${Math.round(delayMs / 1000)}s (attempt ${attempt} of ${maxAttempts})`;
        emit("status", status);
      },
    });

  const consumeStream = async () => {
    retryCount++;
    // A mid-stream retry legitimately re-issues the pruned trailing tool
    // call, so the doom-loop signature must not accumulate across attempts.
    lastToolSig = null;
    toolRepeatCount = 0;
    progress.beginAttempt(runMessages.length);

    // Provider-safety boundary: tool results must be string-content on the
    // wire (see flattenToolMessageContent). Runs once per stream attempt, so
    // legacy tool messages from resumes AND failovers are all normalized
    // before the provider ever sees them. (Fresh loop results are
    // string-only by construction.)
    const wireMessages = flattenToolMessageContent(runMessages);
    if (wireMessages.flattened > 0) {
      runMessages = wireMessages.messages;
      if (retryCount === 1) {
        emit("status", `Normalized ${wireMessages.flattened} structured tool result(s) to plain text${wireMessages.omittedImages ? ` (${wireMessages.omittedImages} inline image(s) referenced by path instead)` : ""} for provider compatibility`);
      }
    }
    if (
      (retryCount > 1 && runMessages.length > priorMessages.length + 1) ||
      (hasResume && retryCount === 1 && runMessages.length > priorMessages.length + 1)
    ) {
      const planNotice = lastPlanItems && lastPlanItems.length > 0
        ? `\nCurrent working plan status:\n${lastPlanItems.map((p) => `- [${p.status === "completed" ? "x" : " "}] ${p.content} (${p.status})`).join("\n")}`
        : "";
      const ledger = summarizeCompletedSteps(runMessages);
      const ledgerNotice = ledger.length
        ? `\nSteps already DONE (never repeat these — their results are above):\n${ledger.map((s) => `- ${s}`).join("\n")}`
        : "";
      const resumedSkills = loadedSkillNamesFromMessages(runMessages);
      const skillsNotice = resumedSkills.length
        ? `\nSkills already loaded this run (do NOT re-read any SKILL.md — act on the instructions above): ${resumedSkills.join(", ")}`
        : "";
      const resumeNotice = `[System Note: Stream was resumed after pause/interruption. All preceding tool executions and results are recorded above and already complete.${planNotice}${ledgerNotice}${skillsNotice}\n\nIMPORTANT: Do NOT restart from the beginning, do NOT re-create the todo list from scratch, and do NOT repeat already completed tool actions. If builds and code are in place, mark remaining in-progress todos completed and output your final response immediately.]`;
      // The notice must actually reach the model: the loop mutates
      // `runMessages` in place and callers checkpoint/summarize from that same
      // array, so the notice is appended rather than streamed as a detached
      // copy (an earlier version built `[...runMessages, notice]` and void'd
      // it, silently dropping all resume steering).
      runMessages.push(userMsg(resumeNotice));
    }

    // Autonomous execution: no artificial step counting cutoff inside the ReAct
    // loop. The agent runs until the task completes, the user cancels, or the
    // doom-loop circuit breaker trips on identical repeated calls.
    const stepBudget = Infinity;
    let sawToolCalls = false;
    let finalAnswer = "";

    for await (const event of runAgentLoop({
      client: llm,
      system: loopSystemPrompt,
      messages: runMessages,
      tools: boundTools,
      middleware: agentMiddlewares,
      stepBudget,
      maxOutputTokens: outputReserve,
      maxOutputCeiling: Math.min(65_536, Math.max(outputReserve, Math.floor(modelContextWindow * 0.5))),
      reasoningEffort: effort,
      onStatus: (text) => emit("status", text),
      signal,
      runId: sessionId,
      normalizeArgs: (call) => normalizeToolCallArgs(call, projectRoot),
      consumePendingImages: pendingViewImages.length || viewImageTool.length
        ? () => pendingViewImages.splice(0, pendingViewImages.length)
        : undefined,
      consumeSteeringMessages: sessionId
        ? () => {
            const items = drainSteeringMessages(sessionId);
            if (items.length) emit("status", `Applied ${items.length} live steering note${items.length > 1 ? "s" : ""}`);
            return items;
          }
        : undefined,
      shouldContinue:
        mode === "plan" || isGreetingRun
          ? undefined
          : ({ text, stopReason, toolCallCount: loopTools }) => {
              const decision = detectIncompleteAgentTurn({
                response: text,
                stopReason,
                mode,
                isGeneral: profile.contract === "home",
                expectsChanges: Boolean(codeTaskContract?.expectsChanges),
                expectsOutput: Boolean(homeTaskContract?.expectsOutput),
                changedFilesCount: sawMutatingTool ? 1 : 0,
                createdDeliverable: sawMutatingTool && profile.contract === "home",
                planItems: lastPlanItems,
                toolCallCount: loopTools,
                continuationsUsed: 0,
                maxContinuations: MAX_CONTINUATIONS[mode] ?? 8,
              });
              return decision.incomplete ? decision.nudge : null;
            },
      onEvent: (event: AgentLoopEvent) => {
        if (isCancelled() || signal?.aborted) throw new RunCancelledError();
        if (event.type === "token") {
          // Counted only as a fallback; finalize ignores it when the
          // provider reported exact output usage.
          unaccountedOutputChars += event.delta.length;
          emit("token", event.delta);
        } else if (event.type === "thinking") {
          emit("thinking", event.delta);
        } else if (event.type === "usage") {
          usage.noteUsage(event.usage);
          autonomyBudget.updateCost(usage.finalize(modelName).estimatedCost);
        } else if (event.type === "tool_call") {
          handleToolCallEvent(event.call);
        } else if (event.type === "tool_result") {
          sawToolCalls = true;
          handleToolResultEvent(event.call, event.result, event.isError);
        } else if (event.type === "step") {
          emitContext(event.messages);
          // Mid-run context pressure (Claude-Code-style): the run only grows,
          // so when EITHER the provider-reported input of the last model call
          // OR the projected next request crosses the threshold, the next call
          // is expected to fail. Stop at this consistent step boundary,
          // condense, and relaunch — tool results already committed are kept.
          if (!event.isFinal && event.messages.length > 2) {
            const projectedTokens = promptOverheadTokens + estimateMessagesTokensMemo(event.messages);
            const measuredTokens = usage.observedInputTokens;
            if (measuredTokens >= compactionThreshold || projectedTokens >= compactionThreshold) {
              throw new AgentContextRelaunch(
                `measured ${formatTokenCount(measuredTokens)}, projected ${formatTokenCount(projectedTokens)} >= threshold ${formatTokenCount(compactionThreshold)}`
              );
            }
          }
        } else if (event.type === "done") {
          finalAnswer = event.answer;
          lastStopReason = event.stopReason ?? "stop";
          emitContext(event.messages);
        }
      },
    })) {
      void event;
    }

    // Silent SSE failure (seen with OpenRouter): the provider can return an
    // error payload INSIDE a 200 response and the stream simply ends — no
    // exception, and the final answer carries neither text nor tool calls.
    // That must never be fabricated into a canned "success": raise it as a
    // transient "empty response" error so withAgentRetry re-attempts the
    // stream, and if retries exhaust, the run fails honestly instead.
    if (!finalAnswer && sawToolCalls) {
      // The model did the tool work but its final turn arrived without text
      // (gateway dialect or a silent stream cut). Recover the last non-empty
      // assistant message from the transcript before giving up — the answer
      // often exists there even when the done event carried none.
      for (let i = runMessages.length - 1; i >= 0; i--) {
        const m = runMessages[i];
        if (m?.role !== "assistant") continue;
        const recovered = textJoined(m).trim();
        if (recovered) { finalAnswer = recovered; break; }
      }
    }
    if (!finalAnswer) {
      if (lastStopReason === "length") {
        throw new EmptyReasoningExhaustedError(1, outputReserve);
      }
      // Honest failure (retried by withAgentRetry, checkpoint preserved) —
      // never fabricate a canned "completed" response over missing output.
      throw new Error(`Provider returned an empty response (silent stream failure): the final model message has no text${sawToolCalls ? " after tool execution" : " and no tool calls"} after ${runMessages.length} messages.`);
    }
    return finalAnswer;
  };

function formatCallArgsDetail(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, any>;
  if (name === "execute" || name === "run_command" || name === "run_background") {
    const cmd = a.command || a.cmd || a.CommandLine || "";
    return cmd ? `$ ${cmd}` : "";
  }
  if (name === "read_file" || name === "read_file_range") {
    const p = a.file_path || a.filePath || a.file || a.path || "";
    const parts: string[] = [];
    if (a.start_line != null) parts.push(`lines ${a.start_line}-${a.end_line || ""}`);
    if (a.offset != null || a.limit != null) parts.push(`offset=${a.offset ?? 0}, limit=${a.limit ?? ""}`);
    const range = parts.length ? ` (${parts.join("; ")})` : "";
    return p ? `Path: ${p}${range}` : "";
  }
  if (name === "write_file") {
    const p = a.file_path || a.filePath || a.file || a.path || "";
    const content = typeof a.content === "string" ? a.content : "";
    return p ? (content ? `Path: ${p}\n\n[Content]:\n${content.slice(0, 3000)}` : `Path: ${p}`) : "";
  }
  if (name === "edit_file") {
    const p = a.file_path || a.filePath || a.file || a.path || "";
    const targetText = a.target ?? a.old_string ?? a.oldString ?? "";
    const replacementText = a.replacement ?? a.new_string ?? a.newString ?? "";
    let str = p ? `Path: ${p}` : "";
    if (targetText) str += `\n\n[Target to replace]:\n${targetText}`;
    if (replacementText) str += `\n\n[Replacement]:\n${replacementText}`;
    return str;
  }
  if (name.includes("browser") || name.includes("search")) {
    const q = a.query || a.url || a.action || "";
    return q ? `Target: ${q}` : "";
  }
  try {
    return JSON.stringify(a, null, 2).slice(0, 3000);
  } catch {
    return "";
  }
}

  // Per-event handling for tool calls/results (single emission now — the old
  // seenToolCallIds/seenToolResultIds dedup sets existed for LangGraph
  // superstep replays, which the self-built loop does not emit).
  const handleToolCallEvent = (call: ToolCall) => {
    toolCallCount++;
    const name = call?.name || "tool";
    lastActiveToolName = name;
    let detectedSkill: string | null = null;
    if (name === "read_file" || name === "read_file_range") {
      const filePath = String((call?.args as any)?.file_path || (call?.args as any)?.filePath || (call?.args as any)?.file || (call?.args as any)?.path || "");
      detectedSkill = extractSkillNameFromPath(filePath);
    }
    lastActiveToolSkill = detectedSkill;
    if (call?.id) {
      activeToolCalls.set(call.id, { name, skill: detectedSkill });
    }
    if (/todo|plan/i.test(name)) {
      const items = planItemsFromArgs(call.args);
      if (items) {
        lastPlanItems = items;
        codePlanReady = items.length > 0;
        if (profile.journal === "code" && codeJournal) queueCodeJournalWrite(recordCodeTaskPlan(codeJournal, items));
        if (sessionId && mode !== "plan" && items.length > 0) {
          void (async () => {
            const existing = await loadTaskGraph(projectRoot, sessionId).catch(() => null);
            const prevById = new Map((existing?.milestones ?? []).map((m) => [m.id, m]));
            const prevByTitle = new Map((existing?.milestones ?? []).map((m) => [m.title.trim().toLowerCase(), m]));
            await saveTaskGraph(projectRoot, {
              sessionId,
              goal: existing?.goal || request.slice(0, 200),
              createdAt: existing?.createdAt || savedTaskGraph?.createdAt || new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              milestones: items.map((item, idx) => {
                const id = `m${idx + 1}`;
                const prev = prevByTitle.get(item.content.trim().toLowerCase()) ?? prevById.get(id);
                return {
                  ...(prev ? {
                    dependsOn: prev.dependsOn,
                    files: prev.files,
                    verifyCriteria: prev.verifyCriteria,
                    notes: prev.notes,
                  } : {}),
                  id,
                  title: item.content,
                  status: item.status === "completed" ? "verified" : item.status === "in_progress" ? "in_progress" : "pending",
                };
              }),
            });
          })().catch(() => {});
        }
        emit("plan", "Working plan", items);
      }
      return;
    }
    if (name === "update_milestone_status" && lastPlanItems && lastPlanItems.length > 0) {
      const mId = String((call.args as any)?.id || "").trim();
      const rawStatus = String((call.args as any)?.status || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
      const idx = /^m(\d+)$/i.test(mId) ? parseInt(mId.slice(1), 10) - 1 : -1;
      if (idx >= 0 && idx < lastPlanItems.length && rawStatus) {
        const mappedStatus: PlanItem["status"] =
          rawStatus === "done" || rawStatus === "verified" || rawStatus === "completed"
            ? "completed"
            : rawStatus === "in_progress"
            ? "in_progress"
            : "pending";
        lastPlanItems = lastPlanItems.map((item, i) => (i === idx ? { ...item, status: mappedStatus } : item));
        if (profile.journal === "code" && codeJournal) queueCodeJournalWrite(recordCodeTaskPlan(codeJournal, lastPlanItems));
        emit("plan", "Working plan", lastPlanItems);
      }
    }
    const summary = toolCallSummary(call);
    const isSkillRead = summary.startsWith("Consulting skill: ");
    const desc = isSkillRead ? summary : (summary ? `${name} · ${summary}` : name);
    // Doom-loop breaker (opencode DOOM_LOOP_THRESHOLD): the same
    // tool with identical args 6x in a row is stuck, not working.
    // loopPreventionMiddleware intercepts and steers at repetition 2 & 3,
    // so 6x acts as the final safety circuit breaker if model persists.
    const rawArgsClone = { ...((call?.args as any) || {}) };
    const aliasNormalized = { name, args: rawArgsClone };
    normalizeArgAliases(aliasNormalized);
    const normalizedCallArgs = (aliasNormalized.args as Record<string, any>) || rawArgsClone;
    if (typeof normalizedCallArgs.file_path === "string") {
      normalizedCallArgs.file_path = normalizedCallArgs.file_path.replace(/\\/g, "/").replace(/^\/+/, "");
    }
    const sig = `${name}:${JSON.stringify(normalizedCallArgs).slice(0, 500)}`;
    if (sig === lastToolSig) {
      toolRepeatCount++;
    } else {
      lastToolSig = sig;
      toolRepeatCount = 1;
    }
    if (toolRepeatCount >= 6) {
      throw new DoomLoopError(name, summary || "identical arguments");
    }
    if (profile.contract === "home") {
      const readOnlyAction = /search|browser|fetch|inspect|read|skill|outline|passage|list/i.test(name);
      if (sig === homeLastActionSig) homeActionRepeatCount++;
      else {
        homeLastActionSig = sig;
        homeActionRepeatCount = 1;
      }
      homeReadOnlyStreak = readOnlyAction ? homeReadOnlyStreak + 1 : 0;
      if (homeReadOnlyStreak === 7 && homeTaskContract?.expectsOutput) {
        emit("status", "Supervisor · research/read-only streak detected; the next action must advance the requested result");
      }
      if (homeActionRepeatCount === 3 && homeTaskContract?.expectsOutput) {
        emit("status", "Supervisor · the same action is repeating; change approach or produce an intermediate result");
      }
    }
    const callArgsDetail = formatCallArgsDetail(name, call.args);
    emit("tool", desc, undefined, undefined, undefined, undefined, callArgsDetail || undefined);
    if (trajectory) {
      void trajectory.log({ source: "TOOL", type: "TOOL_CALL", content: desc, tool_calls: [{ name, args: call.args }] });
    }
  };

  const handleToolResultEvent = (call: ToolCall, result: string, isError: boolean) => {
    const callMeta = call?.id ? activeToolCalls.get(call.id) : undefined;
    if (call?.id) activeToolCalls.delete(call.id);
    const name = call?.name || callMeta?.name || lastActiveToolName || "tool";
    const resolvedSkill = callMeta ? callMeta.skill : lastActiveToolSkill;
    if (!isError && /^(write_file|edit_file|apply_patch|execute|create_deliverable|delete)$/i.test(name)) {
      sawMutatingTool = true;
    }
    const rawResult = typeof result === "string" ? result : (result ? JSON.stringify(result, null, 2) : "");
    const excerpt = isError
      ? (rawResult || "Tool returned an error")
      : (rawResult ? toolResultExcerpt(rawResult, 8000) : "Completed with no output");
    const callSummary = formatCallArgsDetail(name, call?.args);
    const detailCombined = callSummary
      ? `${callSummary}\n\n${isError ? "[Error Output]:" : "[Output]:"}\n${excerpt}`
      : excerpt;
    const doneLabel = resolvedSkill
      ? `Skill loaded: ${resolvedSkill} ✓`
      : `${name} ✓`;
    emit("tool", doneLabel, undefined, undefined, undefined, undefined, detailCombined);
    if (profile.journal === "home" && homeJournal) {
      const toolName = String(name || "tool");
      const phase: HomeTaskPhase = /search|browser|fetch|inspect|read|skill/i.test(toolName)
        ? "research"
        : /write|edit|execute|delete|patch|create/i.test(toolName)
          ? "execution"
          : /list|stat|validate|check|test/i.test(toolName)
            ? "validation"
            : homeJournal.phase;
      const readOnlyAction = /search|browser|fetch|inspect|read|skill|outline|passage|list/i.test(toolName);
      const next = recordHomeTaskAction(homeJournal, {
        tool: toolName,
        summary: doneLabel,
        result: excerpt || undefined,
        progressed: !readOnlyAction || homeReadOnlyStreak < 7,
        phase,
      });
      queueHomeJournalWrite(next);
    }
    if (profile.journal === "code" && codeJournal) {
      const toolName = String(name || "tool");
      const phase: CodeTaskPhase = /test|check|diagnostic|lint|build|verify|format/i.test(toolName)
        ? "verification"
        : /write|edit|execute|delete|patch|create|move/i.test(toolName)
          ? "implementation"
          : codeJournal.phase === "verification" || codeJournal.phase === "review"
            ? codeJournal.phase
            : "planning";
      const readOnlyAction = !/write|edit|execute|delete|patch|create|move|test|check|diagnostic|lint|build|verify|format/i.test(toolName);
      queueCodeJournalWrite(recordCodeTaskAction(codeJournal, {
        tool: toolName,
        summary: doneLabel,
        result: excerpt || undefined,
        progressed: !readOnlyAction,
        phase,
      }));
    }
    progress.noteToolResult();
    if (isError && rawResult) {
      const repairHint = repairMemory.recordFailure(`${name}: ${rawResult}`);
      if (repairHint.pivotDirective) {
        emit("status", repairHint.pivotDirective);
      }
    }
    autonomyBudget.recordStep({
      toolName: name,
      argsHash: callSummary.slice(0, 120),
      madeProgress: !isError,
    });
    const budgetCheck = autonomyBudget.check();
    if (budgetCheck.status === "soft_warn" && budgetCheck.reason) {
      emit("status", budgetCheck.reason);
    } else if (budgetCheck.status === "pause") {
      if (budgetCheck.reason) emit("status", budgetCheck.reason);
      throw new StepBudgetExceededError(autonomyBudget.snapshot().stepsUsed, true, budgetCheck.reason);
    }
    if (sessionId) {
      const now = Date.now();
      if (now - lastCheckpointSaveMs > 2000) {
        lastCheckpointSaveMs = now;
        saveLastRunCheckpoint(sessionId, { messages: sanitizeResumeCheckpoint(runMessages) as ChatMessage[], planItems: lastPlanItems }, targetTelemetryRoot);
      }
    }
    if (trajectory) {
      void trajectory.log({ source: "TOOL", type: "TOOL_RESULT", content: `${name || "tool"} finished` });
    }
  };


  const streamDeepAgent = async (extra: ChatMessage[]) => {
    if (extra.length > 0) {
      runMessages = [...runMessages, ...extra];
    }
    // Context-window recovery loop. Context-length errors are not transient —
    // the provider would reject the same payload forever — so instead of
    // propagating them (or wastefully retrying via rate-limit backoff) the
    // transcript is condensed and the stream relaunched with the condensation
    // note. Real usage data from the previous attempt (AgentContextRelaunch)
    // is the preferred trigger; message-shaped provider errors are the
    // fallback for providers that never report usage mid-stream.
    let relaunches = 0;
    // Self-healing error recovery (automated "continue"): when an attempt
    // still fails after the transient-error backoff machinery is exhausted —
    // a provider 400, a deserialization error, repeated stream termination —
    // feed the error back into the run as a system note and continue from the
    // last complete superstep. The agent corrects itself instead of pausing
    // the run and waiting for the user to type "continue". Bounded so a
    // hard-broken provider cannot burn API spend forever; the checkpointed
    // pause remains the honest terminal state after these passes.
    let errorRecoveries = 0;
    for (;;) {
      // L0 microcompaction at every attempt boundary: stale tool RESULTS are
      // the bulk of a long transcript (the Tokyo Ghoul failure class). Clearing
      // them before each stream attempt keeps the retry/resume/continue payload
      // small without losing any recent context — the newest user turns keep
      // verbatim results, older ones become bounded stubs (ZCode-style).
      const preAttemptTokens = estimateMessagesTokensMemo(runMessages);
      if (preAttemptTokens > contextMessageBudget * 0.5) {
        const micro = microcompactToolResults(runMessages);
        if (micro.cleared > 0) {
          runMessages = micro.messages;
          emit("status", `Microcompacted ${micro.cleared} old tool result(s) — ~${formatTokenCount(Math.round(micro.charsFreed / 3.8))} tokens freed from the attempt payload`);
          if (trajectory) await trajectory.log({ source: "SYSTEM", type: "STATUS", content: `Microcompact: ${micro.cleared} tool results cleared, ~${micro.charsFreed} chars freed` }).catch(() => {});
        }
      }
      try {
        return await withAgentRetry(consumeStream);
      } catch (error: any) {
        if (error instanceof EmptyReasoningExhaustedError || error?.name === "EmptyReasoningExhaustedError") {
          throw error;
        }
        const cancelled = error instanceof RunCancelledError || error?.name === "AbortError" || isCancelled() || signal?.aborted;
        if (cancelled) throw error;
        const relaunchRequested = error instanceof AgentContextRelaunch || isContextWindowError(error);
        // Mid-run provider failover (Home): withAgentRetry only throws a
        // rate-limit/overload error after its retry budget is exhausted, so
        // reaching here means the provider is persistently failing. Swap to
        // the next configured provider and resume from the transcript instead
        // of pausing the whole run. Context-window errors are excluded — they
        // are the condensation path's job and switching providers won't help
        // if the failure is payload size.
        if (profile.failover && !relaunchRequested && !isRecursionLimitError(error) && isRateLimitError(error) && failoverIndex < failoverChain.length) {
          const target = failoverChain[failoverIndex];
          failoverIndex++; // consumed whether or not the swap succeeds
          emit("status", `${provider.label} keeps failing after retries (${errorSummary(error).slice(0, 120)}) — failing over to ${target.config.label} / ${target.model}…`);
          if (trajectory) await trajectory.log({ source: "SYSTEM", type: "STATUS", content: `Provider failover ${failoverIndex}/${failoverChain.length}: ${provider.label} -> ${target.config.label} / ${target.model}` }).catch(() => {});
          let swapped = false;
          try {
            const nextClient = await createChatModel(target.config, target.model, { reasoningEffort: effort });
            llm = nextClient;
            // Re-point the run's provider/model at the swap target too:
            // final usage is priced against this config, and subagents
            // spawned after the swap (verify node, delegation) read it.
            provider = target.config;
            modelName = target.model;
            // Recompute context window & compaction headroom for the failover model.
            const nextBasename = (modelName || "").includes("/") ? modelName.split("/").pop()! : (modelName || "");
            const nextWindow =
              provider.modelContextWindows?.[modelName] ??
              provider.modelContextWindows?.[nextBasename] ??
              resolveModelContextWindow(provider.id, modelName, provider);
            const nextMaxOutput =
              settings.maxOutput ??
              provider.modelMaxOutputs?.[modelName] ??
              provider.modelMaxOutputs?.[nextBasename] ??
              resolveModelMaxOutput(provider.id, modelName, provider);
            modelContextWindow = nextWindow;
            outputReserve = computeOutputReserve(nextWindow, nextMaxOutput, compactModel);
            compactionThreshold = computeCompactionThreshold(nextWindow, nextMaxOutput);
            contextMessageBudget = Math.max(1500, compactionThreshold - promptOverheadTokens - outputReserve);
            swapped = true;
          } catch (swapError) {
            // Swap failed (bad key, dead base URL): fall through to the
            // generic recovery pass on the original provider; the next
            // rate-limit failure will try the next candidate in the chain.
            emit("status", `Failover to ${target.config.label} failed (${errorSummary(swapError).slice(0, 120)}) — continuing recovery on the original provider`);
          }
          if (swapped) {
            runMessages = [
              ...sanitizeResumeCheckpoint(runMessages),
              userMsg(
                `[System Note: The previous model provider kept failing (${errorSummary(error)}). The run switched to ${target.config.label} / ${target.model}. All tool executions and results above are complete — continue the task from where it stopped. Do NOT restart from the beginning, do NOT re-create the todo list, and do NOT repeat already completed tool actions.]`
              ),
            ];
            continue;
          }
        }
        if (!relaunchRequested || runMessages.length <= 2) {
          // Recursion-limit errors are handled by the outer budget-extension
          // loop (bounded, with its own partial-result path) — never recover
          // them here. Beyond that: automated self-correction passes.
          const maxErrorRecoveries = profile.retry === "home" ? 1 : MAX_AGENT_ERROR_RECOVERIES;
          if (!isRecursionLimitError(error) && errorRecoveries < maxErrorRecoveries) {
            errorRecoveries++;
            emit(
              "status",
              `Hit an error (${errorSummary(error)}) — recovering automatically and continuing (recovery ${errorRecoveries} of ${maxErrorRecoveries})…`
            );
            if (trajectory) await trajectory.log({ source: "SYSTEM", type: "STATUS", content: `Auto-recovery ${errorRecoveries}/${maxErrorRecoveries}: ${errorSummary(error)}` });
            // Brief, abort-aware backoff before re-invoking the stream.
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve();
              }, 3_000);
              const onAbort = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                reject(new RunCancelledError());
              };
              if (signal) signal.addEventListener("abort", onAbort, { once: true });
            });
            runMessages = [
              ...sanitizeResumeCheckpoint(runMessages),
              userMsg(
                `[System Note: The previous attempt failed with: ${errorSummary(error)}. Continue the task from where it stopped — do not repeat completed steps or re-read files you already inspected. If one specific tool call, image payload or file caused the failure, take a different approach to achieve the same goal.]`
              ),
            ];
            continue;
          }
          throw error;
        }
        if (relaunches >= 3) {
          throw new Error(
            `Context window exhausted after ${relaunches} condensation passes. The current task leaves too little room for the model to keep working — try a model with a larger context window.`
          );
        }
        relaunches++;
        const preTokens = estimateMessagesTokensMemo(runMessages);
        if (contextMessageBudget <= 1500) {
          throw new Error(
            `Model context window (${formatContextWindow(modelContextWindow)}) is too small for this run even after context condensation — the system prompt plus output reserve need more headroom. Pick a model with a larger context window or adjust the context limit in Settings → Providers.`
          );
        }
        emit(
          "status",
          `Context window reached${error instanceof AgentContextRelaunch ? "" : ` (${error?.message?.slice(0, 120) || "provider reported an over-limit payload"})`} — condensing earlier context and resuming…`
        );
        // Graduated degradation (shrink ladder): microcompact old tool
        // results first, then boundary-trim, then clip/drop tool outputs —
        // each level only runs if the previous one didn't free enough room.
        const liveTaskGraph = sessionId ? await loadTaskGraph(projectRoot, sessionId).catch(() => null) : null;
        const graphBrief = liveTaskGraph ? formatTaskGraphSummary(liveTaskGraph) : "";
        let compactLevel = "trim";
        if (profile.journal === "home" && homeJournal) {
          // Keep the task ledger in context after transcript condensation. It
          // is runtime-generated from completed tool results and bounded, so
          // the model can continue without trusting an earlier assistant claim.
          const summaryText = [updateHomeTaskContextSummary(homeJournal).contextSummary, graphBrief].filter(Boolean).join("\n\n");
          const shrunk = shrinkWithBrief(
            runMessages,
            contextMessageBudget,
            summaryText,
          );
          runMessages = shrunk.messages;
          compactLevel = shrunk.level;
        } else if (profile.journal === "code" && codeJournal) {
          await saveCodeJournal.flush();
          const summaryText = [buildCodeTaskContextSummary(codeJournal), graphBrief].filter(Boolean).join("\n\n");
          const shrunk = shrinkWithBrief(
            runMessages,
            contextMessageBudget,
            summaryText,
          );
          runMessages = shrunk.messages;
          compactLevel = shrunk.level;
        } else {
          const shrunk = graphBrief
            ? shrinkWithBrief(runMessages, contextMessageBudget, graphBrief)
            : shrinkToBudget(runMessages, contextMessageBudget);
          runMessages = shrunk.messages;
          compactLevel = shrunk.level;
        }
        // Reset live context-size watermark after condensation so the relaunched
        // loop measures the condensed prompt instead of re-tripping immediately.
        usage.resetObservedContext();
        const condensedTokens = estimateMessagesTokensMemo(runMessages);
        emit("status", `Condensed via ${compactLevel} — freeing the deepest tier that fit the budget`);
        emitContext(runMessages);
        const nextProjected = promptOverheadTokens + condensedTokens;
        if (nextProjected >= compactionThreshold) {
          throw new Error(
            `Context condensation could not free enough room (projected ~${formatTokenCount(nextProjected)} of ${formatContextWindow(modelContextWindow)} tokens). Use a model with a larger context window.`
          );
        }
        emit("status", `Context condensed: ~${formatTokenCount(preTokens)} → ~${formatTokenCount(condensedTokens)} tokens — resuming the run from the condensed checkpoint`);
        continue;
      }
    }
  };

  // Single-loop (opencode-style): the old "brief" node was a wasted superstep.
  // Context prep is a plain status emit before the graph runs.
  const briefMsg = `Preparing context · ${history.length} prior turn${history.length === 1 ? "" : "s"} · ${mode} mode · ${effectiveComplexity}${hasResume ? " · resumed" : ""}`;
  emit("status", briefMsg);
  if (trajectory) await trajectory.log({ source: "SYSTEM", type: "STATUS", content: briefMsg });

  const startOutcome = await dispatchHooks(projectRoot, hooks, "run:start", { request, mode, projectRoot, runId: sessionId }).catch(() => null);
  if (startOutcome && !startOutcome.ok) {
    emit("status", `run:start hook failed (exit ${startOutcome.exitCode ?? "timeout"}): ${startOutcome.output.slice(0, 200)}`);
  }

  let codeReviewsDone = 0;
  let supervisorRepairs = 0;
  let supervisorContinuations = 0;
  // Supervisor nodes as plain functions (the old 2-node StateGraph had no
  // checkpointer and only wired deep_agent -> verify -> deep_agent, so a
  // while-loop is a 1:1 replacement).
  const runDeepAgentNode = async (verifyFeedback: string, isContinuation = false): Promise<string> => {
    if (isCancelled() || signal?.aborted) throw new RunCancelledError();
    const extra = verifyFeedback ? [userMsg(verifyFeedback)] : [];
    emit(
      "status",
      verifyFeedback
        ? isContinuation
          ? `Continuing unfinished work (step ${supervisorContinuations})…`
          : `Self-healing repair in progress (attempt ${supervisorRepairs})`
        : "Agent is working on the task",
    );
    lastStopReason = "stop";
    const answer = await streamDeepAgent(extra);
    return answer;
  };
  // The verification phase as an extracted, testable module (agent/verify-node.ts).
  // The deps object carries the exact closures the inline version captured;
  // mutated run state goes through getters so the node never sees a snapshot.
  const runVerifyNode = createVerifyNode({
    isCancelled, signal, emit, runCommand, usage,
    isGeneral: profile.verify === "home", mode, request, projectRoot, sessionId, runStartMs,
    homeTaskContract, codeTaskContract, homeArtifactCache, initialDiff, diffFingerprint,
    provider, modelName, getProvider: () => provider, getModelName: () => modelName, skillDirs, skillListings,
    agentsEnabled: assetsEnabled("agents"),
    queueCodeJournalWrite,
    getIsSimple: () => isSimple,
    getCodeJournal: () => codeJournal,
    getHomeJournal: () => homeJournal,
    getInitialHomeFiles: () => initialHomeFiles,
    getRunMessages: () => runMessages,
    getLastPlanItems: () => lastPlanItems,
    getHomeReadOnlyStreak: () => homeReadOnlyStreak,
    getCompositeBackend: () => compositeBackend,
    getCodeReviewsDone: () => codeReviewsDone,
    bumpCodeReviewsDone: () => { codeReviewsDone++; },
    assignDiffFiles: (files) => { lastDiffFiles = files; },
    getContinuationsUsed: () => supervisorContinuations,
    getMaxContinuations: () => MAX_CONTINUATIONS[mode] ?? 8,
    getToolCallCount: () => toolCallCount,
    getLastStopReason: () => lastStopReason,
    supervisor: supervisorOrchestrator
      ? {
          modelName: supervisorOrchestrator.config.modelName,
          reviewCodeDiff: (inp) => supervisorOrchestrator.reviewCodeDiff(inp),
          reviewHomeOutcome: (inp) => supervisorOrchestrator.reviewHomeOutcome(inp),
        }
      : undefined,
  });

  const runSupervisor = async (initialFeedback = ""): Promise<{ response: string; verification: string }> => {
    supervisorRepairs = 0;
    supervisorContinuations = 0;
    let answer = await runDeepAgentNode(initialFeedback);
    if (mode === "plan") return { response: answer, verification: "none" };
    for (;;) {
      if (isCancelled() || signal?.aborted) throw new RunCancelledError();
      const verdict = (await runVerifyNode(answer, supervisorRepairs)) as { verification?: string; repairs?: number; continued?: boolean; verifyFeedback?: string };
      if (verdict?.verifyFeedback) {
        if (verdict.continued) {
          supervisorContinuations++;
          answer = await runDeepAgentNode(verdict.verifyFeedback, true);
        } else {
          supervisorRepairs = Number(verdict.repairs ?? supervisorRepairs + 1);
          const diagHint = repairMemory.recordFailure(verdict.verifyFeedback);
          const supervisorHint =
            supervisorOrchestrator && supervisorRepairs >= 1
              ? await supervisorOrchestrator.unstickWorker({
                  request,
                  taskKind,
                  failureSummary: verdict.verifyFeedback,
                  workerAnswer: answer,
                })
              : null;
          const feedbackParts = [verdict.verifyFeedback, supervisorHint, diagHint.pivotDirective].filter(Boolean);
          answer = await runDeepAgentNode(feedbackParts.join("\n\n"), false);
        }
        continue;
      }
      return { response: answer, verification: String(verdict?.verification ?? "none") };
    }
  };

  // The outer graph only has 2 nodes, but LangGraph's default invoke limit
  // is 25 — pass an explicit budget and turn a limit hit into a resumable
  // partial result instead of a hard GraphRecursionError.
  // The old LangGraph invoke limit (outerLimit) is gone — budget enforcement
  // now happens inside runAgentLoop (StepBudgetExceededError), which
  // isRecursionLimitError recognizes.
  let outerLimit = recursionLimit;
  let result: any;
  // Budget exhaustion is a pause, not a stop: a run that was making progress
  // auto-resumes from the furthest complete superstep with a fresh budget
  // until the task finishes. Bounded by MAX_BUDGET_EXTENSIONS so a wandering
  // model cannot burn API spend forever; the doom-loop breaker and a user
  // cancel still stop the run immediately.
  const maxBudgetExtensions = profile.budget === "home" ? MAX_BUDGET_EXTENSIONS.home : MAX_BUDGET_EXTENSIONS.code;
  let budgetExtensions = 0;
  // G9: one user-sanctioned extra extension via the structured question UI,
  // asked exactly once when the automatic budget is exhausted.
  let budgetAskUsed = false;
  try {
    result = await runSupervisor();
  } catch (error) {
    let runError: unknown = error;
    // Failed/cancelled runs still burned provider tokens (streamed chunks,
    // subagent totals). Finalize the accumulator and stash it on the thrown
    // error so IPC callers can persist it — otherwise session totals only
    // ever grow on successful runs.
    const attachFailureUsage = (err: unknown): unknown => {
      if (err && typeof err === "object" && !(err as { usage?: unknown }).usage) {
        try {
          const fallbackOutput = unaccountedOutputChars > 0 ? Math.max(1, estimateTokens("x".repeat(unaccountedOutputChars))) : 0;
          (err as { usage?: unknown }).usage = usage.finalize(modelName, estimatedFallbackInputTokens, fallbackOutput);
        } catch { /* usage must never break the error path */ }
      }
      return err;
    };
    // One-shot wrap-up for the deliverable-ready short-circuit: if the wrap-up
    // invoke itself hits the recursion limit, fall back to the canned response
    // instead of looping wrap-up → limit → wrap-up forever.
    let wrapUpUsed = false;
    for (;;) {
      const isCancel = runError instanceof RunCancelledError || (runError as any)?.name === "AbortError" || isCancelled() || signal?.aborted;
      if (isCancel) {
        saveLastRunCheckpoint(sessionId, { messages: sanitizeResumeCheckpoint(runMessages), planItems: lastPlanItems }, targetTelemetryRoot);
        await finishRunJournals("interrupted");
        throw attachFailureUsage(new RunCancelledError());
      }
      const isDoom = runError instanceof DoomLoopError || (runError as any)?.name === "DoomLoopError";
      const isHardPause = (runError instanceof StepBudgetExceededError && runError.isHardPause) || Boolean((runError as any)?.isHardPause);
      const isBudget = isRecursionLimitError(runError);
      if (result !== undefined || !isBudget || isDoom) break;
      if (isHardPause) budgetExtensions = maxBudgetExtensions;

      // Deliverable-ready short-circuit on recursion limit:
      // If the requested deliverable already exists on disk, passes artifact contract validation,
      // AND no todo items remain pending, complete cleanly instead of endless QA tweaking.
      const hasPendingPlanNow = Boolean(lastPlanItems?.some((p) => p.status !== "completed"));
      if (profile.contract === "home" && homeTaskContract?.expectsOutput && !hasPendingPlanNow) {
        try {
          const fresh = await findFreshHomeFiles(projectRoot, initialHomeFiles, runStartMs);
          if (fresh.length > 0) {
            const contract = await homeArtifactCache!.contract(fresh, homeTaskContract?.expectedFormats);
            const validPaths = contract.checks.filter((c) => c.valid).map((c) => c.path);
            const inspections = validPaths.length ? await inspectDeliverables(projectRoot, validPaths, request) : [];
            if (contract.valid && inspections.every((i) => i.ok)) {
              emit("status", "Deliverable verified on disk — completing run without unnecessary budget extension.");
              // The contract only knows THAT files exist — not whether they
              // answer the request. Never fabricate the final response here:
              // the canned file list once announced unrelated leftovers
              // ("generate_ml_course.py…") as "the requested deliverable".
              // Ask the model to wrap up through the graph instead, so the
              // answer is honest and the verify node still gates it.
              if (!wrapUpUsed) {
                wrapUpUsed = true;
                emit("status", "Asking the agent to wrap up and summarize the verified deliverable…");
                try {
                  result = await runSupervisor("[System Note: Your step budget was reached, but your deliverable has been verified complete on disk. Do NOT continue working and do NOT run any more tools. Produce your final user-facing response NOW: answer the original request directly and briefly state what was created and where.]");
                  if (!String((result as any)?.response || "").trim()) throw new Error("empty wrap-up response");
                } catch { /* fall through to the canned response below */ }
              }
              // Scratch helpers are deleted either way; the canned fallback
              // must not list files that no longer exist.
              await cleanupHomeScratchFiles(projectRoot, fresh).catch(() => {});
              if (!result || !String((result as any)?.response || "").trim()) {
                const kept = fresh.filter((file) => !SCRATCH_SCRIPT_PATTERN.test(path.basename(file)));
                result = {
                  verification: "passed",
                  response: `I have generated and verified the requested deliverable: ${(kept.length ? kept : fresh).join(", ")}.`,
                };
              }
              break;
            }
          }
        } catch { /* best effort */ }
      }

      if (budgetExtensions >= maxBudgetExtensions) {
        // G9/G13: instead of silently pausing at the hard cap, ask once —
        // the user can sanction another extension or take over. Unavailable
        // bridge or dismiss = the checkpointed pause (previous behavior).
        if (!budgetAskUsed && onUserQuestion) {
          budgetAskUsed = true;
          saveLastRunCheckpoint(sessionId, { messages: sanitizeResumeCheckpoint(runMessages), planItems: lastPlanItems }, targetTelemetryRoot);
          emit("status", "Step budget exhausted — asking how to proceed…");
          const answer = await onUserQuestion([{
            header: "Step budget",
            question: `This run has used its step budget and was auto-extended ${maxBudgetExtensions}× (${toolCallCount} tool calls so far). How should I proceed?`,
            options: ["Extend the budget again and continue", "Stop here (progress is checkpointed)"],
          }]).catch(() => null);
          if (!answer || !/extend/i.test(answer)) break;
          emit("status", "Budget extended by user — continuing…");
        } else {
          break;
        }
      }
      budgetExtensions++;
      if (effectiveComplexity === "simple") {
        effectiveComplexity = "complex";
        isSimple = false;
      }
      // Delta extension instead of a full budget reset: the old reset restored
      // the complete mode limit every time, so a run at 149/150 auto steps
      // could wander for up to 4×150 before pausing. A consumed budget earns
      // a bounded continuation window; the deliverable-ready short-circuit
      // and the user-ask path still cover genuinely larger remaining work.
      recursionLimit = profile.budget === "home" ? 60 : 80;
      outerLimit = Math.max(recursionLimit, 50);
      autonomyBudget.extend({ extraSteps: recursionLimit, extraCostUsd: 2.0, resetNoProgress: true });
      const resumed = sanitizeResumeCheckpoint(runMessages);
      saveLastRunCheckpoint(sessionId, { messages: resumed, planItems: lastPlanItems }, targetTelemetryRoot);
      emit("status", `Step budget reached — extending automatically (${budgetExtensions}/${maxBudgetExtensions}) and continuing from where the run stopped…`);
      if (trajectory) await trajectory.log({ source: "SYSTEM", type: "STATUS", content: `Recursion limit hit at ${outerLimit}; auto-extended budget ${budgetExtensions}/${maxBudgetExtensions}.` });
      // The model must not have to infer that it should continue: the pruned
      // checkpoint can end on a tool result, so say it explicitly.
      runMessages = [...resumed, userMsg("[System Note: The step budget was extended automatically. All preceding tool actions are complete. Continue the task directly from where it stopped — do not repeat completed steps or re-read files you already inspected.]")];
      try {
        result = await runSupervisor();
      } catch (retryError) {
        runError = retryError;
      }
    }
    if (result === undefined) {
      const retryIsDoom = runError instanceof DoomLoopError || (runError as any)?.name === "DoomLoopError";
      if (!isRecursionLimitError(runError) && !retryIsDoom) {
        // Unexpected run failure: still checkpoint so "continue" resumes THIS
        // task instead of a stale one, and record the journals as failed.
        saveLastRunCheckpoint(sessionId, { messages: sanitizeResumeCheckpoint(runMessages), planItems: lastPlanItems }, targetTelemetryRoot);
        await finishRunJournals("failed");
        throw attachFailureUsage(runError);
      }
      saveLastRunCheckpoint(sessionId, { messages: sanitizeResumeCheckpoint(runMessages), planItems: lastPlanItems }, targetTelemetryRoot);
      await finishRunJournals("interrupted");
      const planSummary = lastPlanItems?.length
        ? `\n\nWorking plan so far:\n${lastPlanItems.map((p) => `- [${p.status === "completed" ? "x" : " "}] ${p.content} (${p.status})`).join("\n")}`
        : "";
      const doomTool = retryIsDoom ? (runError as DoomLoopError).toolName || "tool" : null;
      const hardPauseReason =
        runError instanceof StepBudgetExceededError && runError.isHardPause && runError.reason
          ? runError.reason
          : null;
      const budgetNote = budgetExtensions > 0
        ? ` I extended the step budget ${budgetExtensions} time${budgetExtensions === 1 ? "" : "s"} automatically before pausing.`
        : "";
      const partial = retryIsDoom
        ? `I got stuck repeating the same ${doomTool} call without making progress, so I stopped instead of looping forever. Progress is checkpointed — say "continue" and I will resume with a different approach.${planSummary}`
        : hardPauseReason
          ? `I paused because ${hardPauseReason} Progress is checkpointed — say "continue" and I will resume from where I stopped instead of restarting.${planSummary}`
          : `I paused because this run used its entire step budget${budgetNote}. Progress is checkpointed — say "continue" and I will resume from where I stopped instead of restarting.${planSummary}`;
      emit(
        "error",
        retryIsDoom
          ? `Stuck repeating ${doomTool} — stopped to avoid an infinite loop after ${toolCallCount} tool calls. Say "continue" to resume differently.`
          : hardPauseReason
            ? `Run paused: ${hardPauseReason} (${toolCallCount} tool calls). Progress saved — say "continue" to resume.`
            : `Step budget exhausted after ${budgetExtensions} automatic extension${budgetExtensions === 1 ? "" : "s"} (${outerLimit} graph steps; ${toolCallCount} tool calls). Progress saved — say "continue" to resume.`,
      );
      if (trajectory) await trajectory.log({ source: "SYSTEM", type: "STATUS", content: retryIsDoom ? `Doom-loop breaker fired on ${doomTool}; checkpoint saved for resume.` : `Recursion limit hit at ${outerLimit} after ${budgetExtensions} extensions; checkpoint saved for resume.` });
      const partialUsage = usage.finalize(modelName, estimatedFallbackInputTokens, 0);
      void dispatchHooks(projectRoot, hooks, "run:end", { request, mode, projectRoot, runId: sessionId, verification: "interrupted" }).catch(() => undefined);
      return {
        response: partial,
        verification: "interrupted",
        memoryEntry: `Task: ${tail(request, 200)} | Result: ${retryIsDoom ? `interrupted in a repeated-${doomTool} loop` : "interrupted at step budget"}; resumable via continue. (Details in chat transcript.)`,
        usage: partialUsage,
        artifact: undefined,
        projectMemoryLogEntry: `Interrupted work (${new Date().toISOString().slice(0, 10)}): ${tail(request, 200)}`,
        memoryCandidates: [] as MemoryCandidate[],
        interrupted: true as const,
      };
    }
  }
  // The sentinel is routing information for the verifier, never user-facing
  // content: strip it before the response reaches transcript, memory, or artifacts.
  if (result?.response) {
    result.response = String(result.response).replace(/\s*\[\[answer-in-chat\]\]\s*$/i, "");
  }
  // Never let final prose override an unmet Home output contract. A failed
  // run can still be resumed, but it must be reported as incomplete.
  const homeFreshFiles = profile.contract === "home"
    ? await findFreshHomeFiles(projectRoot, initialHomeFiles, runStartMs)
    : [];

  // Ensure visual charts and graph images are in the chat response:
  // 1) If the model placed charts inside an unrequested .md file instead of the response, extract and embed them.
  // 2) If the model generated fresh image files (e.g. via python matplotlib chart_*.png) that are not embedded in chat,
  //    embed them directly with descriptive titles so the user sees the visual evidence alongside the answers.
  if (profile.contract === "home" && result?.response) {
    let hasVisualBlocks =
      /```(?:bar|hbar|line|area|pie|donut|scatter|radar|mermaid)\b/i.test(result.response) ||
      /!\[[^\]]*\]\([^)]+\.(png|jpe?g|svg|webp|gif)\)/i.test(result.response);
    const requestWantsVisuals = /\b(chart|charts|graph|graphs|diagram|diagrams|plot|plots|visual|visuals|visualization)\b/i.test(request);
    if (!homeRequestNamesFileFormat(request) || requestWantsVisuals) {
      for (let i = homeFreshFiles.length - 1; i >= 0; i--) {
        const file = homeFreshFiles[i];
        if (/\.(md|markdown|txt)$/i.test(file)) {
          try {
            const content = await fsPromises.readFile(path.join(projectRoot, file), "utf8");
            const chartMatches = content.match(/```(?:bar|hbar|line|area|pie|donut|scatter|radar|mermaid)[\s\S]*?```/gi);
            if (chartMatches?.length) {
              if (!hasVisualBlocks) {
                result.response = `${result.response.trim()}\n\n${chartMatches.join("\n\n")}`;
                hasVisualBlocks = true;
              }
              if (!homeRequestNamesFileFormat(request)) {
                await fsPromises.unlink(path.join(projectRoot, file)).catch(() => {});
                homeFreshFiles.splice(i, 1);
              }
            }
          } catch { /* best effort */ }
        }
      }

      // Check for fresh image files produced during the run (e.g. chart_*.png, plot.svg, etc.)
      const freshImages = homeFreshFiles.filter((f) => /\.(png|jpe?g|svg|webp|gif)$/i.test(f));
      if (freshImages.length > 0) {
        const unreferencedImages: string[] = [];
        for (const img of freshImages) {
          const basename = path.basename(img);
          const isEmbedded =
            result.response.includes(`](${img})`) ||
            result.response.includes(`](${basename})`) ||
            result.response.includes(`](./${basename})`) ||
            result.response.includes(`](/${basename})`);
          if (!isEmbedded) {
            unreferencedImages.push(img);
          }
        }

        if (unreferencedImages.length > 0) {
          const imageEmbeds = unreferencedImages.map((img) => {
            const base = path.basename(img);
            const rawName = base.replace(/\.[^/.]+$/, "");
            const cleanTitle = rawName.replace(/[_-]+/g, " ").replace(/^(chart|plot|graph)\s+/i, "").trim();
            const title = cleanTitle
              ? cleanTitle.split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ") + " Chart"
              : "Visual Evidence";
            return `![${title}](${img})`;
          }).join("\n\n");

          result.response = `${result.response.trim()}\n\n### Visual Evidence & Charts\n\n${imageEmbeds}`;
          hasVisualBlocks = true;
        }
      }
    }
    if (hasVisualBlocks && !homeRequestNamesFileFormat(request) && result.verification === "failed") {
      result.verification = "none";
    }
  }

  const homeArtifactContract = homeArtifactCache
    ? await homeArtifactCache.contract(homeFreshFiles, homeTaskContract?.expectedFormats)
    : await validateHomeArtifactContract(projectRoot, homeFreshFiles, homeTaskContract?.expectedFormats);
  const homeInvalidArtifacts = homeArtifactContract.invalidArtifacts;
  const homeMissingFormats = homeArtifactContract.missingFormats;
  if (profile.verify === "home" && homeTaskContract?.expectsOutput && result?.verification === "failed") {
    const freshFiles = homeFreshFiles;
    if (freshFiles.length === 0 || homeInvalidArtifacts.length > 0 || homeMissingFormats.length > 0) {
      const details = [
        ...(freshFiles.length === 0 ? ["no new workspace artifact was created"] : []),
        ...homeInvalidArtifacts.map((check) => `${check.path} (${check.error || "invalid"})`),
        ...(homeMissingFormats.length ? [`missing requested format${homeMissingFormats.length > 1 ? "s" : ""}: ${homeMissingFormats.map((format) => `.${format}`).join(", ")}`] : []),
      ];
      const detail = `Output validation failed: ${details.join("; ")}.`;
      result.response = `I could not complete the requested output in this run. ${detail} The work is checkpointed; say "continue" to resume from the last completed step.`;
      emit("error", `Home task incomplete · ${detail}`);
    }
  }
  if (homeJournal) {
    const journalWithOutputs = homeFreshFiles.length
      ? recordHomeTaskAction(homeJournal, {
          tool: "workspace",
          summary: `Detected ${homeFreshFiles.length} output file${homeFreshFiles.length === 1 ? "" : "s"}`,
          progressed: true,
          phase: "validation",
          outputs: homeFreshFiles,
        })
      : homeJournal;
    const status = result?.verification === "failed"
      ? "blocked"
      : result?.verification === "interrupted"
        ? "interrupted"
        : "completed";
    queueHomeJournalWrite(finishHomeTaskJournal(journalWithOutputs, status, status === "completed" ? "complete" : "blocked"));
    await saveHomeJournal.flush();
  }
  if (codeJournal) {
    // Repairs exhausted with verification still failing = blocked on human
    // input, not a crash. Hard failures write "failed" via finishRunJournals.
    queueCodeJournalWrite(finishCodeTaskJournal(codeJournal, result?.verification === "failed" ? "blocked" : "completed"));
    await saveCodeJournal.flush();
  }
  if (lastPlanItems && lastPlanItems.length > 0) {
    const hasPending = lastPlanItems.some((p) => p.status === "pending");
    const hasIncomplete = lastPlanItems.some((p) => p.status !== "completed");
    if (hasIncomplete) {
      if (result?.verification === "failed" || result?.verification === "interrupted" || hasPending) {
        // Honest completion stance: never fabricate completion when verification failed/interrupted
        // OR when explicit pending plan items were never reached.
        emit("plan", result?.verification === "failed" ? "Plan incomplete — verification failed" : result?.verification === "interrupted" ? "Plan incomplete — run interrupted" : "Plan incomplete", lastPlanItems);
      } else {
        lastPlanItems = lastPlanItems.map((p) => ({ ...p, status: "completed" as const }));
        emit("plan", "Plan completed", lastPlanItems);
      }
    }
  }
  // Checkpoint the completed run so a follow-up "continue" can build on the
  // full tool history, not just the text transcript.
  const ledgerFiles = (lastDiffFiles || []).map((entry: any) => String(entry?.path || entry?.file || "")).filter(Boolean);
  saveLastRunCheckpoint(sessionId, {
    messages: sanitizeResumeCheckpoint(runMessages),
    planItems: lastPlanItems,
    ledger: {
      updatedAt: new Date().toISOString(),
      planItems: lastPlanItems,
      completedSteps: summarizeCompletedSteps(runMessages),
      lastDiagnostics: [String(result?.response || "")].filter((text) => /error|failed|blocked|verification/i.test(text)).slice(-4),
      changedFiles: ledgerFiles,
      verification: result?.verification === "passed" || result?.verification === "failed" || result?.verification === "interrupted" ? result.verification : "none",
    },
  }, targetTelemetryRoot);
  // When no provider reported usage metadata, fall back to character-based
  // estimates for the streamed text so token counts are never zero.
  const fallbackOutputTokens = unaccountedOutputChars > 0 ? Math.max(1, estimateTokens("x".repeat(unaccountedOutputChars))) : 0;
  const finalUsage = usage.finalize(modelName, estimatedFallbackInputTokens, fallbackOutputTokens);
  const finalContext = currentContext(runMessages);
  emit("assistant", result.response, undefined, finalUsage, undefined, undefined, undefined, finalContext);
  emit("usage", `Token usage · ${finalUsage.totalTokens} tokens${finalUsage.estimatedCost == null ? "" : ` (~$${finalUsage.estimatedCost})`}`, undefined, finalUsage);

  if (profile.scope === "home" && result?.verification !== "failed") {
    await cleanupHomeScratchFiles(projectRoot, homeFreshFiles).catch(() => {});
  }
  const hookEvent = result?.verification === "failed" ? "verify:fail" : "run:end";
  void dispatchHooks(projectRoot, hooks, hookEvent, {
    request, mode, projectRoot, runId: sessionId,
    verification: result?.verification ?? "none",
    response: tail(String(result?.response ?? ""), 2000),
  }).catch(() => undefined);

  if (trajectory) {
    await trajectory.log({ source: "MODEL", type: "PLANNER_RESPONSE", content: result.response, usage: finalUsage });
  }

  // Automatic Artifact Generation:
  // In Plan mode -> save implementation_plan.md
  // In Auto mode with file changes -> save walkthrough.md
  let artifact: ArtifactItem | undefined;
  if (sessionId) {
    try {
      if (mode === "plan") {
        artifact = await saveArtifact(targetTelemetryRoot, sessionId, "implementation_plan.md", result.response, {
          status: "pending_approval",
          requestFeedback: true,
          name: "Implementation Plan",
        });
        emit("artifact", `Generated Implementation Plan`, undefined, undefined, undefined, artifact);
      } else if (mode === "auto" && profile.contract !== "home") {
        const diffFiles = lastDiffFiles ?? await getWorkspaceDiffFiles(projectRoot);
        if (diffFiles.length > 0) {
          const changedSummary = `### Files Modified (${diffFiles.length})\n` + diffFiles.map((d) => `- \`${d.path}\` (+${d.additions} / -${d.deletions})`).join("\n");
          const walkthroughContent = `# Walkthrough - ${request.slice(0, 60)}\n\n## Changes Summary\n${changedSummary}\n\n## Verification\nStatus: **${result.verification}**\n\n## Outcome\n${result.response}`;
          artifact = await saveArtifact(targetTelemetryRoot, sessionId, "walkthrough.md", walkthroughContent, {
            status: "completed",
            requestFeedback: false,
            name: "Walkthrough Report",
          });
          emit("artifact", `Generated Walkthrough Report`, undefined, undefined, undefined, artifact);
        }
      } else if (profile.contract === "home" && homeFreshFiles && homeFreshFiles.length > 0) {
        for (const file of homeFreshFiles) {
          const ext = path.extname(file).toLowerCase();
          if ([".pptx", ".xlsx", ".docx", ".pdf", ".png", ".jpg", ".jpeg", ".svg", ".webp", ".csv", ".txt", ".md"].includes(ext)) {
            const fileName = path.basename(file);
            const deliverableArtifact: ArtifactItem = {
              id: `${sessionId}_${fileName}`,
              sessionId,
              name: fileName,
              filename: fileName,
              path: file,
              content: "",
              status: "completed",
              userFacing: true,
              requestFeedback: false,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            if (!artifact) artifact = deliverableArtifact;
            emit("artifact", `Generated deliverable ${fileName}`, undefined, undefined, undefined, deliverableArtifact);
          }
        }
      }
    } catch { /* ignore artifact save errors */ }
  }

  // Self-improving reflection & semantic memory extraction (Home + Code):
  // 1. Deterministic lessons (zero LLM cost): verified working check commands
  //    and self-healed failure patterns from the run journal.
  // 2. LLM candidate extraction: proposes durable profile/preference/fact/lesson
  //    items, detached in the background when running through IPC so UI return
  //    latency is unaffected.
  let memoryCandidates: MemoryCandidate[] = [];
  const deterministicLessons =
    mode !== "plan"
      ? deriveDeterministicLessons({
          taskKind: profile.contract === "home" ? "general" : "code",
          supervisorRepairs,
          verification: String(result?.verification || "none"),
          codeJournal,
          homeJournal,
          existingMemory: profile.memory === "home" ? latestHomeMemory : latestProjectFacts,
        })
      : [];

  if (profile.memory === "project" && mode !== "plan" && onProjectMemoryUpdate && deterministicLessons.length > 0) {
    try {
      await onProjectMemoryUpdate((current) => {
        let next = current;
        for (const cand of deterministicLessons) {
          next = capMemoryItems(addMemoryFact(next, cand.category, cand.fact), MAX_PROJECT_MEMORY_ITEMS);
        }
        latestProjectFacts = next;
        return next;
      });
    } catch { /* deterministic lesson persistence is best-effort */ }
  }

  const changedFilesList = (lastDiffFiles || [])
    .map((entry: any) => String(entry?.path || entry?.file || ""))
    .filter(Boolean);
  const verificationOutcome: "passed" | "failed" | "interrupted" | "none" =
    result?.verification === "passed" || result?.verification === "failed" || result?.verification === "interrupted"
      ? result.verification
      : "none";
  const codeJournalTyped = codeJournal as CodeTaskJournal | null;
  const changedFilesCount =
    changedFilesList.length || codeJournalTyped?.changedFiles?.length || homeFreshFiles?.length || 0;
  const loadedSkills = loadedSkillNamesFromMessages(runMessages).slice(0, 12);

  // Closed-loop run telemetry & Proof-of-Fix lesson feedback:
  try {
    let totalLearned = deterministicLessons.length;
    const proofLesson =
      mode !== "plan" && targetTelemetryRoot
        ? extractProofOfFixLesson({
            sessionId: sessionId || "",
            taskKind: profile.contract === "home" ? "general" : "code",
            request,
            verification: verificationOutcome,
            repairs: supervisorRepairs,
            changedFiles: changedFilesList,
            codeJournal,
            homeJournal,
          })
        : null;
    if (proofLesson && targetTelemetryRoot) {
      await upsertProofOfFixLesson(targetTelemetryRoot, proofLesson);
      totalLearned++;
    }
    if (appliedLessonIds.length > 0 && targetTelemetryRoot && (verificationOutcome === "passed" || verificationOutcome === "failed")) {
      await recordLessonOutcome(targetTelemetryRoot, appliedLessonIds, verificationOutcome);
    }
    if (loadedSkills.length > 0 && targetTelemetryRoot && (verificationOutcome === "passed" || verificationOutcome === "failed")) {
      await recordSkillOutcome(targetTelemetryRoot, loadedSkills, verificationOutcome);
    }
    if (appliedMemoryFacts.length > 0 && targetTelemetryRoot && (verificationOutcome === "passed" || verificationOutcome === "failed")) {
      await recordMemoryOutcome(targetTelemetryRoot, appliedMemoryFacts, verificationOutcome);
    }
    if (targetTelemetryRoot) {
      await recordRunOutcome(targetTelemetryRoot, {
        sessionId: sessionId || "",
        mode,
        taskKind: profile.contract === "home" ? "general" : "code",
        model: modelName,
        provider: provider.label || provider.provider || "unknown",
        verification: verificationOutcome,
        repairs: supervisorRepairs,
        toolCalls: toolCallCount,
        inputTokens: finalUsage.inputTokens,
        outputTokens: finalUsage.outputTokens,
        totalTokens: finalUsage.totalTokens,
        estimatedCost: finalUsage.estimatedCost,
        durationMs: Math.max(0, Date.now() - runStartedAt),
        changedFilesCount,
        lessonsExtracted: totalLearned,
        lessonsApplied: appliedLessonIds,
        skillsLoaded: loadedSkills,
        factsApplied: appliedMemoryIds,
        requestSummary: request,
      });
    }
  } catch { /* telemetry & Proof-of-Fix persistence is best-effort */ }

  const extractMemoryCandidates = async (taskKindForExtract: "code" | "general"): Promise<MemoryCandidate[]> => {
    const responseText = String(result.response || "");
    const requestText = String(request || "").trim();
    if (taskKindForExtract === "general") {
      if (!shouldExtractMemory(requestText, responseText)) return [];
    } else {
      const changedCount = (lastDiffFiles || []).length;
      if (!shouldExtractCodeMemory(requestText, responseText, { repairs: supervisorRepairs, changedFilesCount: changedCount, toolCallCount })) {
        return [];
      }
    }
    const extractPrompt = buildSelfImprovementExtractionPrompt({
      taskKind: taskKindForExtract,
      request: requestText,
      response: responseText,
      repairs: supervisorRepairs,
      existingMemory: profile.memory === "home" ? latestHomeMemory : latestProjectFacts,
    });
    const raw: string = await Promise.race([
      llm.complete({ messages: [userMsg(extractPrompt)], temperature: 0.1 }).then((r) => r.text),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("memory extract timeout")), 20000)),
    ]);
    return parseCandidateFacts(raw);
  };

  if (profile.memory === "home" && mode !== "plan" && onMemoryCandidates) {
    const runIdForLog = sessionId;
    void extractMemoryCandidates("general")
      .then((candidates) => {
        const merged = [...deterministicLessons, ...candidates];
        return merged.length ? onMemoryCandidates(merged) : undefined;
      })
      .catch((error) => {
        if (runIdForLog) trajectory?.log({ source: "SYSTEM", type: "STATUS", content: `Background memory extraction skipped: ${error instanceof Error ? error.message : String(error)}` }).catch(() => {});
      });
  } else if (profile.memory === "home" && mode !== "plan") {
    try {
      memoryCandidates = [...deterministicLessons, ...(await extractMemoryCandidates("general"))];
    } catch {
      memoryCandidates = [...deterministicLessons];
    }
  } else if (profile.memory === "project" && mode !== "plan" && onProjectMemoryUpdate) {
    const runIdForLog = sessionId;
    void extractMemoryCandidates("code")
      .then(async (candidates) => {
        if (!candidates.length) return;
        let applied: string[] = [];
        await onProjectMemoryUpdate((current) => {
          const res = applyMemoryCandidates(current, candidates, { maxItems: MAX_PROJECT_MEMORY_ITEMS, limit: 4 });
          applied = res.applied;
          latestProjectFacts = res.memory;
          return latestProjectFacts;
        });
        if (applied.length) {
          emit("status", `Self-improved project memory: ${applied.join("; ").slice(0, 220)}`);
        }
      })
      .catch((error) => {
        if (runIdForLog) trajectory?.log({ source: "SYSTEM", type: "STATUS", content: `Background Code memory extraction skipped: ${error instanceof Error ? error.message : String(error)}` }).catch(() => {});
      });
  }

  // Closed-loop skill learning: complex successful runs propose a draft
  // SKILL.md for explicit human promotion; failed runs that loaded a skill
  // propose a reviewable patch. Detached — never blocks the run — and neither
  // path can activate a skill or overwrite an existing one.
  if (mode !== "plan" && !compactModel && skillsConfig.enabled && targetTelemetryRoot) {
    const requestText = String(request || "").trim();
    const responseText = String(result.response || "");
    const skillTaskKind: "code" | "general" = profile.contract === "home" ? "general" : "code";
    const reflectWithLlm = async (prompt: string): Promise<string> =>
      Promise.race([
        llm.complete({ messages: [userMsg(prompt)], temperature: 0.1 }).then((r) => r.text),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("skill reflection timeout")), 25000)),
      ]);
    const runSkillMode: SkillMode =
      skillsMode === "home" || skillsMode === "notebook" ? skillsMode : profile.skillsMode;
    const skillModesForRun: SkillMode[] = [runSkillMode];
    const scopeForRun: "global" | "project" = skillTaskKind === "general" || !projectRoot ? "global" : "project";

    if (
      shouldProposeSkillCandidate({
        taskKind: skillTaskKind,
        verification: verificationOutcome,
        repairs: supervisorRepairs,
        toolCalls: toolCallCount,
        changedFilesCount,
        request: requestText,
        response: responseText,
      })
    ) {
      const runIdForLog = sessionId;
      void (async () => {
        try {
          const raw = await reflectWithLlm(
            buildSkillCandidatePrompt({
              taskKind: skillTaskKind,
              request: requestText,
              response: responseText,
              repairs: supervisorRepairs,
              toolCalls: toolCallCount,
              changedFiles: changedFilesList,
            })
          );
          const candidate = parseSkillCandidate(raw);
          if (!candidate) return;
          const saved = await saveAutoSkillCandidate({
            projectRoot,
            scope: scopeForRun,
            modes: skillModesForRun,
            candidate,
          });
          if (saved) {
            emit("status", `Draft skill candidate saved: ${saved.skill.name} — review and promote in Settings → Insights`);
          }
        } catch (error) {
          if (runIdForLog) trajectory?.log({ source: "SYSTEM", type: "STATUS", content: `Background skill proposal skipped: ${error instanceof Error ? error.message : String(error)}` }).catch(() => {});
        }
      })();
    }

    if (verificationOutcome === "failed" && loadedSkills.length > 0) {
      const runIdForLog = sessionId;
      void (async () => {
        try {
          const failCheck = codeJournalTyped?.verification?.find((v) => !v.passed);
          const failureSummary = [failCheck?.output, failCheck?.command, responseText]
            .filter(Boolean)
            .join(" · ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 600);
          for (const skillName of loadedSkills.slice(0, 2)) {
            const info = await findLoadedSkillInfo(projectRoot, skillName);
            if (!info) continue;
            const skillContent = await fsPromises.readFile(info.path, "utf8").catch(() => "");
            if (!skillContent) continue;
            const raw = await reflectWithLlm(
              buildSkillPatchPrompt({
                skillName: info.name,
                skillContent,
                request: requestText,
                response: responseText,
                failureSummary,
              })
            );
            const patch = parseSkillPatch(raw);
            if (!patch) continue;
            const candidate = await upsertSkillPatchCandidate(targetTelemetryRoot, {
              skillName: info.name,
              skillPath: info.path,
              description: patch.description,
              instructions: patch.instructions,
              reason: failureSummary.slice(0, 300),
              sessionId: sessionId || "",
              request: requestText,
              failureSummary,
            });
            if (candidate) {
              emit("status", `Draft skill patch pending: ${candidate.skillName} — review in Settings → Insights`);
            }
          }
        } catch (error) {
          if (runIdForLog) trajectory?.log({ source: "SYSTEM", type: "STATUS", content: `Background skill patch proposal skipped: ${error instanceof Error ? error.message : String(error)}` }).catch(() => {});
        }
      })();
    }
  }

  void memoryProvider
    .syncTurn({
      userMessage: String(request || ""),
      assistantMessage: String(result.response || ""),
      sessionId,
      mode: profile.contract === "home" ? "home" : "code",
    })
    .catch(() => undefined);

  return {
    // Session memory is a compact pointer, NOT a transcript copy: the full
    // answer lives in chat history. Tables/lists are never duplicated here.
    response: result.response as string,
    context: finalContext,
    verification: (result.verification as string) || "none",
    memoryEntry: `Task: ${tail(request, 200)} | Result: ${firstMeaningfulLine(result.response as string, 160)} | Verification: ${(result.verification as string) || "none"} (details in chat transcript)`,
    usage: finalUsage,
    artifact,
    projectMemoryLogEntry: `Recent work (${new Date().toISOString().slice(0, 10)}): ${tail(request, 200)} → ${firstMeaningfulLine(result.response as string, 200)}`,
    memoryCandidates,
  };
}
