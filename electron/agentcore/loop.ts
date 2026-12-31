// The agent loop — the self-built replacement for deepagents' createDeepAgent.
// A plain ReAct cycle: stream a model call, forward token/thinking deltas,
// execute the requested tools through the middleware chain, append results,
// repeat until the model answers or the step budget is exhausted.
//
// Semantics preserved from the deepagents runtime:
// - messages[] is mutated IN PLACE (assistant + tool messages appended), so
//   callers keep one authoritative transcript exactly like the old
//   `runMessages` closure state — resume, compaction and checkpointing keep
//   working against the same array reference.
// - Tool results are string content (adapter layers guarantee provider-safe
//   wire shapes).
// - Skills listed via `skills` are appended to the system prompt as a
//   progressive-disclosure section (the deepagents SkillsMiddleware shape).
// - write_todos tool available for plan tracking (todoListMiddleware parity).
import type { ChatClient, ChatRequest } from "./llm/types.js";
import type { ChatMessage, ToolCall } from "./messages.js";
import { assistantMsg, toolMsg, userMsg } from "./messages.js";
import type { AgentTool } from "./tools.js";
import { runToolMiddleware, type AgentMiddleware, type ToolCallRequest } from "./middleware.js";
import { normalizeArgAliases } from "../loop-prevention.js";

/** The run consumed its step budget without a final answer — resumable, not fatal. */
export class StepBudgetExceededError extends Error {
  readonly isHardPause: boolean;
  readonly reason?: string;
  constructor(stepBudget: number, isHardPause = false, reason?: string) {
    super(reason ? `Step budget paused: ${reason}` : `Step budget exhausted after ${stepBudget} model steps`);
    this.name = "StepBudgetExceededError";
    this.isHardPause = isHardPause;
    this.reason = reason;
  }
}

/**
 * Raised when a reasoning model repeatedly exhausts max output tokens on
 * internal thinking with zero visible text or tool calls even after budget
 * escalation and reasoning-effort step-down.
 */
export class EmptyReasoningExhaustedError extends Error {
  readonly maxOutputTokens?: number;
  readonly attempts: number;
  constructor(attempts: number, maxOutputTokens?: number) {
    const limitLabel = maxOutputTokens ? `${maxOutputTokens} output tokens` : "the max output token limit";
    super(
      `Model spent all ${limitLabel} on internal reasoning without producing a visible response or tool call after ${attempts} attempt${attempts === 1 ? "" : "s"}. Lower reasoning effort (e.g. Medium or Low) or raise Max Output tokens in Settings → Providers and retry.`
    );
    this.name = "EmptyReasoningExhaustedError";
    this.attempts = attempts;
    this.maxOutputTokens = maxOutputTokens;
  }
}

export function stepDownReasoningEffort(effort?: string): string | undefined {
  const norm = (effort || "").trim().toLowerCase();
  if (!norm) return "low";
  if (norm === "max" || norm === "xhigh") return "high";
  if (norm === "high") return "medium";
  if (norm === "medium") return "low";
  if (norm === "low" || norm === "none") return "none";
  return "low";
}

export function hasUnclosedTripleBacktickFence(text: string): boolean {
  if (!text || !text.includes("```")) return false;
  let openLen = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    if (openLen === 0) {
      const m = /^[ ]{0,3}(`{3,})[^`]*$/.exec(rawLine);
      if (m) openLen = m[1].length;
    } else {
      const m = /^[ ]{0,3}(`{3,})\s*$/.exec(rawLine);
      if (m && m[1].length >= openLen) openLen = 0;
    }
  }
  return openLen > 0;
}

export type AgentLoopEvent =
  | { type: "token"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "tool_result"; call: ToolCall; result: string; isError: boolean }
  | { type: "usage"; usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheCreationTokens?: number } }
  | { type: "step"; messages: ChatMessage[]; isFinal?: boolean }
  | { type: "done"; messages: ChatMessage[]; answer: string; toolCallCount: number; stopReason: "stop" | "tool" | "length" };

export interface SkillListing {
  name: string;
  description: string;
  path: string;
}

export interface RunAgentLoopOptions {
  client: ChatClient;
  system?: string;
  /** The conversation. Mutated in place — assistant and tool messages append here. */
  messages: ChatMessage[];
  tools: AgentTool[];
  middleware?: AgentMiddleware[];
  /** Optional max MODEL invocations for this loop segment (omitted / <= 0 / Infinity = unbounded until complete). */
  stepBudget?: number;
  signal?: AbortSignal;
  onEvent?: (event: AgentLoopEvent) => void;
  /** Virtual skill listings appended to the system prompt (deepagents parity). */
  skills?: SkillListing[];
  temperature?: number;
  maxOutputTokens?: number;
  /** Upper bound for automatic output-token escalation after empty reasoning `length` cutoffs. */
  maxOutputCeiling?: number;
  reasoningEffort?: string;
  /** Optional status callback for mid-loop adaptations (e.g. reasoning effort step-down). */
  onStatus?: (text: string) => void;
  /** Strip hallucinated host/project-root prefixes from path args. */
  normalizeArgs?: (call: ToolCall) => void;
  runId?: string;
  /** Optional in-loop continuation hook: when the model stops without tool calls,
   *  returning a non-empty string injects it as a steering note and continues the loop. */
  shouldContinue?: (info: { text: string; stopReason: "stop" | "tool" | "length"; toolCallCount: number; messages: ChatMessage[] }) => string | null;
  /** Optional hook drained after each tool turn to inject freshly loaded images as multimodal user content. */
  consumePendingImages?: () => Array<{ path: string; dataUrl: string }>;
  /** Optional FIFO live user steering queue drained safely after tool results or before loop exit. */
  consumeSteeringMessages?: () => string[];
}

const SKILL_READ_LINE_LIMIT = 250;

/** deepagents SkillsMiddleware parity: progressive-disclosure skills section. */
export function buildSkillsSection(skills: SkillListing[] | undefined, sourcePaths?: string[]): string {
  if (!skills || skills.length === 0) return "";
  const locations = sourcePaths?.length
    ? `Skill locations: ${sourcePaths.map((s) => `\`${s}\``).join(", ")}`
    : "Skill locations are shown per skill below.";
  const list = skills.map((skill) => `- **${skill.name}**: ${skill.description}\n  → Read \`${skill.path}\` for full instructions`).join("\n");
  return `

## Skills System

You have access to a skills library that provides specialized capabilities and domain knowledge.

${locations}

**Available Skills:**

${list}

**How to Use Skills (Progressive Disclosure):**

1. **Recognize when a skill applies**: Check if the user's task matches any skill's description.
2. **Read the skill's full instructions**: Use \`read_file\` on the path shown above. Pass \`limit=${SKILL_READ_LINE_LIMIT}\` since the default of 100 lines is too small for most skill files.
3. **Follow the skill's instructions**: SKILL.md contains step-by-step workflows, best practices, and examples. Never browse skill folders to discover skills — read the listed path directly.

When the user's request matches a skill's domain, read that skill BEFORE producing the deliverable.`;
}

/** write_todos: the todoListMiddleware parity tool. Plan items ride the
 *  tool_call event — the run extracts PlanItems from args (planItemsFromArgs). */
export function createTodoTool(): AgentTool {
  const state = { items: [] as Array<{ content: string; status: string }> };
  return {
    name: "write_todos",
    description:
      "Create or update your working plan for this task. Call this before starting complex work, and update it as items complete — mark items in_progress while working and completed when done. Do not finish the task with pending items.",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "The full todo list (replaces the previous list)",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "One concrete step" },
              status: { type: "string", enum: ["pending", "in_progress", "completed"], description: "Current status of this step" },
            },
            required: ["content", "status"],
          },
        },
      },
      required: ["items"],
    },
    execute: async (args: { items?: Array<{ content: string; status: string }> }) => {
      const items = Array.isArray(args?.items) ? args.items.filter((i) => i?.content) : [];
      state.items = items;
      if (!items.length) return "Todo list cleared.";
      const done = items.filter((i) => i.status === "completed").length;
      return `Todo list updated (${done}/${items.length} completed):\n${items.map((i) => `- [${i.status === "completed" ? "x" : i.status === "in_progress" ? "~" : " "}] ${i.content} (${i.status})`).join("\n")}`;
    },
  };
}

/** Normalizes assistant text from streamed deltas. */
function normalizeToolArgs(call: ToolCall, normalizeArgs?: (call: ToolCall) => void): void {
  if (!call.args || typeof call.args !== "object") call.args = {};
  // Alias mapping delegated to the shared implementation (loop-prevention) —
  // the private copy here had drifted from the middleware's version.
  normalizeArgAliases(call);
  normalizeArgs?.(call);
}

export const READ_ONLY_TOOLS = new Set([
  "read_file",
  "read_file_range",
  "ls",
  "glob",
  "grep",
  "grep_search",
  "get_symbol_outline",
  "find_symbol_definition",
  "find_symbol_references",
  "get_diagnostics",
  "git_status_diff",
  "view_image",
  "research",
  "web_search",
  "web_image_search",
  "web_video_search",
  "fetch_url",
  "browser_inspect",
  "browser_fetch_api",
  "search_notebook_sources",
  "inspect_notebook_outline",
  "read_notebook_passage",
]);
const PARALLEL_TOOL_CONCURRENCY = 4;
const READ_ONLY_SUBAGENT_ROLES = new Set([
  "research", "researcher", "explorer", "code-explorer", "code-architect", "architect",
  "code-reviewer", "security-reviewer", "docs-lookup", "comment-analyzer",
  "database-reviewer", "a11y-architect", "agent-evaluator",
]);
function isParallelReadCall(call: ToolCall): boolean {
  if (READ_ONLY_TOOLS.has(call.name)) return true;
  if (call.name === "delegate_task") {
    const role = String((call.args as Record<string, unknown> | undefined)?.role ?? "").trim().toLowerCase();
    return READ_ONLY_SUBAGENT_ROLES.has(role);
  }
  return false;
}

export const VISUAL_INSPECTION_PREFIX = "[Loaded image(s) for visual inspection:";

/**
 * Evicts stale multimodal image payloads from earlier `view_image` turns once
 * the assistant has already responded after inspecting them, keeping only a
 * compact text stub so subsequent API calls don't re-upload megabytes of base64.
 */
export function evictStaleInspectionImages(messages: ChatMessage[]): number {
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx <= 0) return 0;
  let evicted = 0;
  for (let i = 0; i < lastAssistantIdx; i++) {
    const msg = messages[i];
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue;
    const textPart = msg.content.find(
      (part: any) => part?.type === "text" && typeof part.text === "string" && part.text.startsWith(VISUAL_INSPECTION_PREFIX)
    ) as { type: "text"; text: string } | undefined;
    const hasImages = msg.content.some((part: any) => part?.type === "image" || part?.type === "image_url");
    if (!textPart || !hasImages) continue;
    const pathsMatch = textPart.text.match(/^\[Loaded image\(s\) for visual inspection:\s*([^\]]+)\]/);
    const paths = pathsMatch?.[1]?.trim() || "images";
    messages[i] = {
      ...msg,
      content: `[Visual inspection completed — image payload cleared to keep turns fast: ${paths}]`,
    };
    evicted++;
  }
  return evicted;
}

export async function* runAgentLoop(options: RunAgentLoopOptions): AsyncGenerator<AgentLoopEvent, { messages: ChatMessage[]; answer: string; stopReason?: "stop" | "tool" | "length" }, unknown> {
  const { client, messages, tools, middleware = [], stepBudget, signal, onEvent } = options;
  if (signal?.aborted) throw new Error("Run cancelled");
  const maxSteps = typeof stepBudget === "number" && Number.isFinite(stepBudget) && stepBudget > 0 ? stepBudget : Infinity;
  const toolByName = new Map(tools.map((t) => [t.name, t]));
  let toolCallCount = 0;
  let answer = "";
  let lengthContinuations = 0;
  let inLoopContinuations = 0;
  let emptyLengthStreak = 0;
  let totalEmptyLengthHits = 0;
  let effectiveMaxOutputTokens = options.maxOutputTokens;
  let effectiveReasoningEffort = options.reasoningEffort;
  let stitchedPrefix = "";
  const EMPTY_LENGTH_NOTE_PREFIX = "[System Note: Reasoning output limit reached";

  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) throw new Error("Run cancelled");
    evictStaleInspectionImages(messages);

    const request: ChatRequest = {
      messages,
      system: options.system,
      tools: tools.length ? tools : undefined,
      temperature: options.temperature ?? 0.1,
      maxOutputTokens: effectiveMaxOutputTokens,
      reasoningEffort: effectiveReasoningEffort,
      runId: options.runId,
      signal,
    };

    let text = "";
    const argsBuffers = new Map<string, { name: string; json: string }>();
    let pendingCalls: ToolCall[] = [];
    let usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheCreationTokens?: number } | undefined;
    let stopReason: "stop" | "tool" | "length" = "stop";
    let providerMeta: Record<string, unknown> | undefined;

    for await (const event of client.stream(request)) {
      if (signal?.aborted) throw new Error("Run cancelled");
      if (event.type === "text") {
        text += event.delta;
        onEvent?.({ type: "token", delta: event.delta });
      } else if (event.type === "thinking") {
        onEvent?.({ type: "thinking", delta: event.delta });
      } else if (event.type === "tool_call") {
        const existing = argsBuffers.get(event.id) ?? { name: event.name, json: "" };
        if (event.name && !existing.name) existing.name = event.name;
        existing.json += event.argsDelta;
        argsBuffers.set(event.id, existing);
        // Emit once the args parse (or on stream end) — below.
      } else if (event.type === "done") {
        usage = event.usage;
        stopReason = event.stopReason;
        providerMeta = event.providerMeta;
        if (event.toolCalls?.length && typeof event.text === "string") text = event.text;
        else if (event.text && !text) text = event.text;
        pendingCalls = event.toolCalls;
      }
    }

    if (usage) onEvent?.({ type: "usage", usage });

    // Finalize tool calls: parse accumulated argument JSON.
    const calls: ToolCall[] = pendingCalls.length
      ? pendingCalls
      : [...argsBuffers.entries()].map(([id, buf]) => {
          let args: unknown = {};
          try { args = buf.json ? JSON.parse(buf.json) : {}; } catch { args = { _raw: buf.json }; }
          return { id, name: buf.name || "tool", args };
        });

    const assistant = assistantMsg(text || "", calls.length ? calls : undefined);
    (assistant as any).stopReason = stopReason;
    if (usage) (assistant as any).usage = usage;
    if (providerMeta) (assistant as any).providerMeta = providerMeta;
    messages.push(assistant);

    if (!calls.length) {
      if (stopReason === "length" && !text.trim()) {
        // Never leave empty assistant turns or stacked retry notes in history.
        messages.pop();
        emptyLengthStreak++;
        totalEmptyLengthHits++;
        if (emptyLengthStreak > 2 || totalEmptyLengthHits > 4 || step + 1 >= maxSteps) {
          throw new EmptyReasoningExhaustedError(totalEmptyLengthHits, effectiveMaxOutputTokens);
        }
        const prevMaxOut = effectiveMaxOutputTokens;
        const ceiling = options.maxOutputCeiling ?? 65_536;
        const nextMaxOut = Math.min(ceiling, Math.max((effectiveMaxOutputTokens ?? 8_192) * 2, 16_384));
        const nextEffort = stepDownReasoningEffort(effectiveReasoningEffort);
        effectiveMaxOutputTokens = nextMaxOut;
        effectiveReasoningEffort = nextEffort;
        options.onStatus?.(
          `Reasoning exhausted output tokens (${prevMaxOut ?? "default"} max) — retrying with ${nextMaxOut} max output & ${nextEffort ?? "low"} effort…`
        );
        const lastMsg = messages[messages.length - 1];
        if (lastMsg?.role === "user" && typeof lastMsg.content === "string" && lastMsg.content.startsWith(EMPTY_LENGTH_NOTE_PREFIX)) {
          messages.pop();
        }
        onEvent?.({ type: "step", messages: [...messages] });
        messages.push(
          userMsg(
            `${EMPTY_LENGTH_NOTE_PREFIX}: keep internal reasoning brief and emit your complete visible response or next tool call immediately.]`
          )
        );
        continue;
      }

      emptyLengthStreak = 0;

      if (stopReason === "length" && step + 1 < maxSteps && lengthContinuations < 4) {
        lengthContinuations++;
        const continuingFence = Boolean(stitchedPrefix || hasUnclosedTripleBacktickFence(text));
        if (continuingFence) {
          const restartedMidBlock = Boolean(stitchedPrefix) && /^\s*`{3,}[^\n]*\r?\n/.test(text);
          stitchedPrefix = restartedMidBlock ? text : `${stitchedPrefix}${text}`;
        }
        onEvent?.({ type: "step", messages: [...messages] });
        messages.push(
          userMsg(
            continuingFence
              ? "[System Note: Your previous response hit the max output token limit (`length`) mid-block. Continue IMMEDIATELY from the exact character where you stopped (do NOT repeat earlier lines or re-open an already-started fence) and finish the remaining response.]"
              : "[System Note: Your previous response hit the max output token limit (`length`) before finishing or emitting complete tool calls. Continue immediately from where output stopped — emit your next tool call or finish the remaining response without repeating earlier text.]"
          )
        );
        continue;
      }

      if (stitchedPrefix) {
        const restartedFence = /^\s*`{3,}[^\n]*\r?\n/.test(text) && !hasUnclosedTripleBacktickFence(text);
        const combined = restartedFence ? text : `${stitchedPrefix}${text}`;
        const lastIdx = messages.length - 1;
        if (lastIdx >= 0 && messages[lastIdx] === assistant) {
          messages[lastIdx] = { ...assistant, content: combined };
        } else {
          assistant.content = combined;
        }
        text = combined;
        stitchedPrefix = "";
      }

      if (options.shouldContinue && step + 1 < maxSteps && inLoopContinuations < 3) {
        const nudge = options.shouldContinue({ text, stopReason, toolCallCount, messages });
        if (nudge) {
          inLoopContinuations++;
          onEvent?.({ type: "step", messages: [...messages] });
          messages.push(userMsg(nudge));
          continue;
        }
      }
      const steeredAtEnd = options.consumeSteeringMessages?.() ?? [];
      if (steeredAtEnd.length > 0 && step + 1 < maxSteps) {
        onEvent?.({ type: "step", messages: [...messages] });
        messages.push(
          userMsg(`[Live User Steering — incorporate immediately and continue]:\n${steeredAtEnd.join("\n\n")}`)
        );
        continue;
      }
      answer = text;
      onEvent?.({ type: "step", messages: [...messages], isFinal: true });
      onEvent?.({ type: "done", messages: [...messages], answer, toolCallCount, stopReason });
      return { messages, answer, stopReason };
    }
    lengthContinuations = 0;
    emptyLengthStreak = 0;
    stitchedPrefix = "";

    // Partition calls into contiguous runs: read-only runs execute concurrently
    // (bounded concurrency) while mutating calls run strictly one-by-one, and
    // tool_result / messages push always preserve the exact original call order.
    let idx = 0;
    while (idx < calls.length) {
      if (signal?.aborted) throw new Error("Run cancelled");
      const firstReadOnly = isParallelReadCall(calls[idx]);
      if (firstReadOnly && idx + 1 < calls.length && isParallelReadCall(calls[idx + 1])) {
        const batch: ToolCall[] = [];
        while (idx < calls.length && isParallelReadCall(calls[idx])) {
          batch.push(calls[idx]);
          idx++;
        }
        const results = new Array<{ content: string; isError: boolean }>(batch.length);
        for (const call of batch) {
          normalizeToolArgs(call, options.normalizeArgs);
          toolCallCount++;
          onEvent?.({ type: "tool_call", call });
        }
        let cursor = 0;
        const worker = async () => {
          while (cursor < batch.length) {
            const slot = cursor++;
            const call = batch[slot];
            if (signal?.aborted) throw new Error("Run cancelled");
            const tool = toolByName.get(call.name);
            const request2: ToolCallRequest = { call, tool, toolCallId: call.id, runId: options.runId };
            if (!tool) {
              results[slot] = {
                content: `Error: unknown tool '${call.name}'. Available tools: ${[...toolByName.keys()].join(", ") || "(none)"}. Use one of the listed tools exactly as named.`,
                isError: true,
              };
            } else {
              try {
                results[slot] = await runToolMiddleware(middleware, request2, async (req) => {
                  return await tool.execute(req.call.args, { signal, runId: options.runId });
                });
              } catch (error: any) {
                results[slot] = { content: `Tool execution error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
              }
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(PARALLEL_TOOL_CONCURRENCY, batch.length) }, () => worker()),
        );
        for (let b = 0; b < batch.length; b++) {
          const call = batch[b];
          const result = results[b];
          messages.push(toolMsg(call.id, result.content, call.name, result.isError));
          onEvent?.({ type: "tool_result", call, result: result.content, isError: result.isError });
        }
        continue;
      }

      const call = calls[idx++];
      normalizeToolArgs(call, options.normalizeArgs);
      toolCallCount++;
      const tool = toolByName.get(call.name);
      onEvent?.({ type: "tool_call", call });
      const request2: ToolCallRequest = { call, tool, toolCallId: call.id, runId: options.runId };
      let result: { content: string; isError: boolean };
      if (!tool) {
        result = {
          content: `Error: unknown tool '${call.name}'. Available tools: ${[...toolByName.keys()].join(", ") || "(none)"}. Use one of the listed tools exactly as named.`,
          isError: true,
        };
      } else {
        try {
          result = await runToolMiddleware(middleware, request2, async (req) => {
            const out = await tool.execute(req.call.args, { signal, runId: options.runId });
            return out;
          });
        } catch (error: any) {
          result = { content: `Tool execution error: ${error instanceof Error ? error.message : String(error)}`, isError: true };
        }
      }
      messages.push(toolMsg(call.id, result.content, call.name, result.isError));
      onEvent?.({ type: "tool_result", call, result: result.content, isError: result.isError });
    }
    const pendingImages = options.consumePendingImages?.();
    if (pendingImages && pendingImages.length > 0) {
      messages.push(
        userMsg([
          { type: "text", text: `[Loaded image(s) for visual inspection: ${pendingImages.map((img) => img.path).join(", ")}]` },
          ...pendingImages.map((img) => ({ type: "image" as const, url: img.dataUrl })),
        ])
      );
    }
    const steeredAfterTools = options.consumeSteeringMessages?.() ?? [];
    if (steeredAfterTools.length > 0) {
      messages.push(
        userMsg(`[Live User Steering — incorporate immediately without restarting completed work]:\n${steeredAfterTools.join("\n\n")}`)
      );
    }
    onEvent?.({ type: "step", messages: [...messages] });
  }

  if (Number.isFinite(maxSteps)) {
    throw new StepBudgetExceededError(maxSteps);
  }
  return { messages, answer, stopReason: "stop" };
}
