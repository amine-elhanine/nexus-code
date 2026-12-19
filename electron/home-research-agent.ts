// Home-mode research subagent: a context firewall for broad research phases.
//
// The Tokyo Ghoul failure class: a Home presentation run executed 51 web
// searches, 78 browser fetches and 38 image searches IN THE MAIN CONTEXT —
// 160+ tool results competing with the actual deliverable work for the
// context window. ZCode/OpenCode solve this with subagent context isolation:
// research runs in a FRESH context with read-only tools and only a bounded
// digest returns to the parent.
//
// This module gives Home runs a single `research` tool that spawns exactly
// that: fresh deep-agent, web/search/browse/read tools only (no write path
// exists — the tool set is the firewall), step- and time-bounded with graceful
// synthesis, returning a ≤2000-char digest. Events ride the existing
// SubagentItem channel so the UI renders it with live subagent steps.

import { z } from "zod";
import { tool, type AgentTool } from "./agentcore/tools.js";
import { userMsg, type ChatMessage } from "./agentcore/messages.js";
import type { ChatClient } from "./agentcore/llm/types.js";
import { runAgentLoop, StepBudgetExceededError } from "./agentcore/loop.js";
import type { ProviderConfig } from "./store.js";
import { getRunAbortSignal } from "./command-service.js";
import { StreamUsageTracker } from "./context-service.js";
import { createProgressTracker, withRateLimitRetry, errorSummary, sanitizeResumeCheckpoint } from "./rate-limit.js";
import { loopPreventionMiddleware } from "./loop-prevention.js";
import type { AgentUsage } from "./agent-types.js";
import { calculateAgentUsage, type SubagentEventHandler, type SubagentItem, type SubagentStep } from "./subagent-service.js";
import { toolCallSummary } from "./tool-describe.js";

export const HOME_RESEARCH_DIGEST_CAP = 2_000;
export const HOME_RESEARCH_MAX_STEPS = 12;
export const HOME_RESEARCH_TIMEOUT_MS = 180_000;
export const HOME_RESEARCH_MAX_CONCURRENT = 3;

const RESEARCH_SYSTEM_PROMPT = `You are a research specialist working inside a larger task. Your ONLY job is to answer the delegated research question thoroughly, quickly, and concisely using the web/search/browse/read tools available to you.

Rules:
- You cannot write, edit, or create anything. Research and report only.
- Stay focused and fast: batch independent \`web_search\` and \`fetch_url\` calls IN PARALLEL in the same turn. Run 1–2 broad searches, read at most 2–4 high-signal sources using \`fetch_url\` first (faster and cleaner Markdown), and reserve \`browser_inspect\` only for pages that fail static fetch or require JS rendering. Do not read the same source twice. Stop searching once the core facts are answered.
- Your FINAL response is a digest delivered back to the orchestrating agent. Structure it as:
  1. Direct answer / key findings (bullet points)
  2. Concrete specifics worth reusing (names, numbers, dates, file paths, exact quotes)
  3. Sources used (URLs)
- Keep the digest under ${HOME_RESEARCH_DIGEST_CAP} characters. Dense facts over prose. No preamble, no "I researched...".`;

export function createHomeResearchTool(options: {
  projectRoot: string;
  provider: ProviderConfig;
  modelName: string;
  getProvider?: () => ProviderConfig;
  getModelName?: () => string;
  reasoningEffort?: string;
  /** Read-only tool instances created for the parent run (search/browse). */
  researchTools: AgentTool[];
  onEvent?: SubagentEventHandler;
  onUsage?: (usage: AgentUsage) => void;
  isCancelled?: () => boolean;
  runId?: string;
  maxSteps?: number;
  timeoutMs?: number;
  clientOverride?: ChatClient;
}) {
  let active = 0;

  return tool(
    async ({ question }: { question: string }) => {
      if (active >= HOME_RESEARCH_MAX_CONCURRENT) {
        return "[Research failed: too many concurrent research delegations running. Wait for one to finish before starting another.]";
      }
      const trimmed = String(question || "").trim();
      if (!trimmed) return "[Research failed: the question is required.]";
      if (trimmed.length > 2_000) return "[Research failed: the question must be under 2,000 characters. Narrow it to one focused question.]";
      active++;
      const subagentId = `sub-research-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const subagentItem: SubagentItem = { id: subagentId, role: "researcher", task: trimmed, status: "running", steps: [] };
      options.onEvent?.({ type: "subagent_start", subagent: { ...subagentItem } });

      const parentSignal = options.runId ? getRunAbortSignal(options.runId) : undefined;
      const timeoutMs = options.timeoutMs ?? HOME_RESEARCH_TIMEOUT_MS;
      const stepBudget = options.maxSteps ?? HOME_RESEARCH_MAX_STEPS;
      const timeoutController = new AbortController();
      let timedOut = false;
      const timer =
        timeoutMs > 0 && Number.isFinite(timeoutMs)
          ? setTimeout(() => {
              timedOut = true;
              timeoutController.abort(new Error(`Research subagent timed out after ${Math.round(timeoutMs / 1000)}s`));
            }, timeoutMs)
          : undefined;
      const combinedSignal =
        parentSignal && typeof AbortSignal.any === "function"
          ? AbortSignal.any([parentSignal, timeoutController.signal])
          : parentSignal ?? timeoutController.signal;
      const onParentAbort = parentSignal && typeof AbortSignal.any !== "function"
        ? () => timeoutController.abort(parentSignal.reason)
        : undefined;
      if (onParentAbort && parentSignal) {
        if (parentSignal.aborted) timeoutController.abort(parentSignal.reason);
        else parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
      const activeSignal = typeof AbortSignal.any === "function" ? combinedSignal : timeoutController.signal;

      try {
        const activeProvider = options.getProvider ? options.getProvider() : options.provider;
        const activeModel = options.getModelName ? options.getModelName() : options.modelName;
        // Fast search/fetch gathering does not benefit from extended 32k thinking per turn;
        // step high/max down to medium while preserving explicit low/medium settings.
        const effectiveEffort =
          options.reasoningEffort && /^(high|max)$/i.test(options.reasoningEffort)
            ? "medium"
            : options.reasoningEffort;
        const client =
          options.clientOverride ??
          (await import("./providers.js").then((m) =>
            m.createChatModel(activeProvider, activeModel, { reasoningEffort: effectiveEffort })
          ));
        if (!client) {
          throw new Error("Failed to initialize research model client.");
        }

        const progress = createProgressTracker();
        const usage = new StreamUsageTracker();
        const isCancelled = () => Boolean(options.isCancelled?.() || parentSignal?.aborted);
        let messages: ChatMessage[] = [userMsg(trimmed)];
        let retryCount = 0;

        const microcompactResearchMessages = (msgs: ChatMessage[]) => {
          if (msgs.length <= 8) return;
          const keepTail = 4;
          for (let i = 1; i < msgs.length - keepTail; i++) {
            const m = msgs[i];
            if (m?.role === "tool" && typeof m.content === "string" && m.content.length > 1200) {
              m.content = `${m.content.slice(0, 1000)}\n[... earlier page content trimmed for speed (${m.content.length} chars) ...]`;
            }
          }
        };

        const consumeStream = async () => {
          retryCount++;
          messages = sanitizeResumeCheckpoint(messages) as ChatMessage[];
          microcompactResearchMessages(messages);
          progress.beginAttempt(messages.length);
          if (retryCount > 1 && messages.length > 1) {
            messages.push(
              userMsg(
                "[System Note: Stream resumed after temporary provider interruption. Continue gathering only essential missing facts, then synthesize the digest.]"
              )
            );
          }
          let lastThinkingEmitAt = 0;
          let finalText = "";
          for await (const event of runAgentLoop({
            client,
            system: RESEARCH_SYSTEM_PROMPT,
            messages,
            tools: options.researchTools,
            middleware: [loopPreventionMiddleware({ general: true })],
            stepBudget,
            signal: activeSignal,
            onEvent: (event) => {
              if (isCancelled()) throw new Error("Research subagent cancelled by user");
              if (event.type === "usage") {
                usage.noteUsage(event.usage);
              } else if (event.type === "thinking") {
                const THINKING_DISPLAY_CAP = 6_000;
                const combined = (subagentItem.thinking || "") + event.delta;
                subagentItem.thinking =
                  combined.length > THINKING_DISPLAY_CAP ? combined.slice(combined.length - THINKING_DISPLAY_CAP) : combined;
                const now = Date.now();
                if (now - lastThinkingEmitAt >= 300) {
                  lastThinkingEmitAt = now;
                  options.onEvent?.({ type: "subagent_step", subagent: { ...subagentItem } });
                }
              } else if (event.type === "tool_call") {
                const toolName = event.call?.name || "tool";
                const summary = toolCallSummary(event.call);
                const step: SubagentStep = {
                  toolName: summary ? `${toolName} · ${summary}` : toolName,
                  summary,
                  timestamp: new Date().toISOString(),
                };
                if (subagentItem.steps.length < 100) subagentItem.steps.push(step);
                options.onEvent?.({ type: "subagent_step", subagent: { ...subagentItem } });
              } else if (event.type === "tool_result") {
                progress.noteToolResult();
                microcompactResearchMessages(messages);
              } else if (event.type === "done") {
                finalText = event.answer;
              }
            },
          })) {
            if (isCancelled()) throw new Error("Research subagent cancelled by user");
            void event;
          }
          return finalText;
        };

        let answer = "";
        try {
          answer = await withRateLimitRetry(consumeStream, {
            maxAttempts: 3,
            baseDelayMs: 3_000,
            maxProgressResets: 2,
            signal: activeSignal,
            madeProgress: () => progress.madeProgress(),
            prepareAttempt: () => {
              if (isCancelled()) throw new Error("Research subagent cancelled by user");
            },
          });
        } catch (err) {
          if (isCancelled()) throw err;
          if (!(err instanceof StepBudgetExceededError) && !timedOut) {
            throw err;
          }
          // Bounded graceful fallback: synthesize a compact digest from the tool
          // findings already gathered instead of throwing away research progress.
          const gathered = sanitizeResumeCheckpoint(messages) as ChatMessage[];
          if (gathered.length > 1) {
            const synthController = new AbortController();
            const synthTimer = setTimeout(() => synthController.abort(new Error("Research synthesis timeout")), 30_000);
            const onSynthParentAbort = () => synthController.abort(parentSignal?.reason);
            if (parentSignal) parentSignal.addEventListener("abort", onSynthParentAbort, { once: true });
            try {
              const synth = await client.complete({
                system: RESEARCH_SYSTEM_PROMPT,
                messages: [
                  ...gathered,
                  userMsg(
                    `Research budget reached. Do NOT call any tools. Synthesize a concise, cited digest under ${HOME_RESEARCH_DIGEST_CAP} characters using ONLY the verified findings gathered above.`
                  ),
                ],
                signal: synthController.signal,
              });
              if (synth.usage) usage.noteUsage(synth.usage);
              if (synth.text?.trim()) {
                answer = synth.text;
              }
            } catch {
              // Fall back cleanly if synthesis fails or times out.
            } finally {
              clearTimeout(synthTimer);
              parentSignal?.removeEventListener("abort", onSynthParentAbort);
            }
          }
          if (!answer.trim()) {
            const reason = timedOut
              ? `Research subagent timed out after ${Math.round(timeoutMs / 1000)}s`
              : `Research subagent reached its ${stepBudget}-step budget`;
            if (gathered.length <= 1) throw new Error(reason);
          }
        }

        const digest = answer.trim().slice(0, HOME_RESEARCH_DIGEST_CAP);
        const truncated = answer.trim().length > HOME_RESEARCH_DIGEST_CAP;
        const settled = calculateAgentUsage(usage.inputTokens, usage.outputTokens, activeModel, usage.cacheReadTokens, usage.cacheCreationTokens);
        options.onUsage?.(settled);
        options.onEvent?.({ type: "subagent_finish", subagent: { ...subagentItem, status: "completed", output: digest } });
        return `[Research digest — use these findings; do not repeat the searches]${truncated ? " (truncated)" : ""}\n${digest || "(no findings returned — the sources may be unreachable; proceed from your own knowledge and say so in the deliverable)"}`;
      } catch (error) {
        options.onEvent?.({ type: "subagent_finish", subagent: { ...subagentItem, status: "failed", output: errorSummary(error) } });
        return `[Research failed: ${errorSummary(error)} — proceed from your own knowledge and mark uncertain claims as such.]`;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (onParentAbort && parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
        active--;
      }
    },
    {
      name: "research",
      description: `Delegate a focused research question to a fresh-context research subagent. It runs its own web searches, page reads and file reads in an isolated context and returns a compact digest (≤${HOME_RESEARCH_DIGEST_CAP} chars) with findings and sources. Use this INSTEAD of chaining many web_search/browser calls in the main conversation whenever the request needs broad research — it keeps the main context free for building the deliverable. One question per call; make it specific ("best free libraries for X with license names", not "tell me about X").`,
      schema: z.object({
        question: z.string().min(1).max(2_000).describe("One focused research question. Specific and self-contained — the subagent sees ONLY this question, not the conversation."),
      }),
    }
  );
}
