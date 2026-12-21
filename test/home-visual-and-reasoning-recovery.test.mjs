import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildVisualSrcDoc,
  isCanvasOr3dVisual,
  isStandaloneInteractiveHtml,
} from "../src/utils/html-visual.ts";

const { resolveModelMaxOutput } = await import("../dist-electron/providers.js");
const { prepareContextBudget } = await import("../dist-electron/agent/context-budget.js");
const {
  EmptyReasoningExhaustedError,
  hasUnclosedTripleBacktickFence,
  runAgentLoop,
  stepDownReasoningEffort,
} = await import("../dist-electron/agentcore/loop.js");
const { userMsg } = await import("../dist-electron/agentcore/messages.js");
const { isTransientError } = await import("../dist-electron/rate-limit.js");
const { detectIncompleteAgentTurn } = await import("../dist-electron/agent/completion-guard.js");
const {
  classifyHomeTask,
  isExplicitInChatRequest,
  wantsHtmlVisual,
} = await import("../dist-electron/prompt-modules.js");
const { buildSystemPrompt, inferHomeTaskContract } = await import("../dist-electron/agent-prompt.js");
const { responseHasVisualBlocks } = await import("../dist-electron/agent/verify-home.js");

test("resolveModelMaxOutput resolves modern reasoning and large models while respecting overrides", () => {
  assert.equal(resolveModelMaxOutput("nvidia", "mistralai/mistral-large-4-1t-a52b"), 32_768);
  assert.equal(resolveModelMaxOutput("nvidia", "nvidia/nemotron-3.5-super-vl"), 943_718);
  assert.equal(resolveModelMaxOutput("openai", "gpt-5.5"), 65_536);
  assert.equal(resolveModelMaxOutput("anthropic", "claude-opus-4-6"), 64_000);
  assert.equal(resolveModelMaxOutput("google", "gemini-3.7-pro"), 65_536);
  assert.equal(resolveModelMaxOutput("opencode-zen", "deepseek-v4-pro"), 393_216);

  const overridden = resolveModelMaxOutput("nvidia", "mistralai/mistral-large-4-1t-a52b", {
    id: "nvidia",
    label: "NVIDIA",
    provider: "custom",
    models: ["mistralai/mistral-large-4-1t-a52b"],
    modelMaxOutputs: { "mistralai/mistral-large-4-1t-a52b": 48_000 },
  });
  assert.equal(overridden, 48_000);
});

test("prepareContextBudget gives >=64k models 16384 default outputReserve and scales up to 65536", async () => {
  const base = {
    systemPromptText: "system",
    mcpTools: [],
    pluginTools: [],
    boundTools: [],
    mountedSkillCatalog: [],
    metaContextInputs: [],
    history: [],
    isSimple: false,
    llm: { complete: async () => ({ text: "" }) },
    isGeneral: true,
    emit: () => {},
    onEvent: () => {},
  };

  const largeDefault = await prepareContextBudget({ ...base, modelContextWindow: 128_000 });
  assert.equal(largeDefault.outputReserve, 16_384);

  const largeExplicit = await prepareContextBudget({
    ...base,
    modelContextWindow: 128_000,
    modelMaxOutput: 65_536,
  });
  assert.equal(largeExplicit.outputReserve, 64_000);

  const megaExplicit = await prepareContextBudget({
    ...base,
    modelContextWindow: 200_000,
    modelMaxOutput: 65_536,
  });
  assert.equal(megaExplicit.outputReserve, 65_536);
});

test("runAgentLoop recovers from empty reasoning length truncation by escalating maxOutput and stepping down effort", async () => {
  const seenRequests = [];
  const statuses = [];
  let attempt = 0;

  const mockClient = {
    providerId: "nvidia",
    label: "NVIDIA",
    model: "mistral-large-4",
    async *stream(req) {
      attempt++;
      seenRequests.push({
        maxOutputTokens: req.maxOutputTokens,
        reasoningEffort: req.reasoningEffort,
        msgCount: req.messages.length,
      });
      if (attempt === 1) {
        yield { type: "thinking", delta: "internal reasoning..." };
        yield { type: "done", text: "", toolCalls: [], stopReason: "length" };
        return;
      }
      yield { type: "text", delta: "Recovered interactive output." };
      yield { type: "done", text: "Recovered interactive output.", toolCalls: [], stopReason: "stop" };
    },
  };

  const messages = [userMsg("build a 3d viewer")];
  const gen = runAgentLoop({
    client: mockClient,
    system: "sys",
    messages,
    tools: [],
    maxOutputTokens: 8_192,
    maxOutputCeiling: 65_536,
    reasoningEffort: "high",
    onStatus: (text) => statuses.push(text),
  });

  let result;
  for (;;) {
    const step = await gen.next();
    if (step.done) {
      result = step.value;
      break;
    }
  }

  assert.equal(attempt, 2);
  assert.equal(seenRequests[0].maxOutputTokens, 8_192);
  assert.equal(seenRequests[0].reasoningEffort, "high");
  assert.equal(seenRequests[1].maxOutputTokens, 16_384);
  assert.equal(seenRequests[1].reasoningEffort, "medium");
  assert.equal(result.answer, "Recovered interactive output.");
  assert.equal(statuses.length, 1);
  assert.match(statuses[0], /16384.*medium/);
  // Empty assistant turn was popped so history never retains blank assistant messages.
  assert.equal(messages.some((m) => m.role === "assistant" && m.content === ""), false);
});

test("runAgentLoop throws EmptyReasoningExhaustedError instead of looping 15x on persistent empty length hits", async () => {
  let calls = 0;
  const mockClient = {
    async *stream() {
      calls++;
      yield { type: "thinking", delta: "still thinking..." };
      yield { type: "done", text: "", toolCalls: [], stopReason: "length" };
    },
  };

  const gen = runAgentLoop({
    client: mockClient,
    messages: [userMsg("go")],
    tools: [],
    maxOutputTokens: 8_192,
    reasoningEffort: "high",
  });

  await assert.rejects(async () => {
    for (;;) {
      const step = await gen.next();
      if (step.done) break;
    }
  }, (err) => {
    assert.equal(err instanceof EmptyReasoningExhaustedError, true);
    assert.equal(isTransientError(err), false);
    return true;
  });

  assert.equal(calls, 3);
  assert.equal(stepDownReasoningEffort("xhigh"), "high");
  assert.equal(stepDownReasoningEffort("high"), "medium");
  assert.equal(stepDownReasoningEffort("medium"), "low");
  assert.equal(stepDownReasoningEffort("low"), "none");
  assert.equal(stepDownReasoningEffort("none"), "none");
});

test("runAgentLoop stitches partial unclosed ```visual fence across length continuations", async () => {
  let calls = 0;
  const mockClient = {
    async *stream() {
      calls++;
      if (calls === 1) {
        const part1 = "Here it is:\n\n```visual\n<!-- title: Demo -->\n<div id=\"app\">";
        yield { type: "text", delta: part1 };
        yield { type: "done", text: part1, toolCalls: [], stopReason: "length" };
        return;
      }
      const part2 = "Ready</div>\n```";
      yield { type: "text", delta: part2 };
      yield { type: "done", text: part2, toolCalls: [], stopReason: "stop" };
    },
  };

  assert.equal(hasUnclosedTripleBacktickFence("```visual\n<div>"), true);
  assert.equal(hasUnclosedTripleBacktickFence("```visual\n<div>\n```"), false);

  const gen = runAgentLoop({
    client: mockClient,
    messages: [userMsg("make visual")],
    tools: [],
  });
  let result;
  for (;;) {
    const step = await gen.next();
    if (step.done) {
      result = step.value;
      break;
    }
  }
  assert.equal(calls, 2);
  assert.equal(result.answer, "Here it is:\n\n```visual\n<!-- title: Demo -->\n<div id=\"app\">Ready</div>\n```");
});

test("detectIncompleteAgentTurn ignores empty-content length stopReason", () => {
  const decision = detectIncompleteAgentTurn({
    response: "",
    stopReason: "length",
    mode: "auto",
    isGeneral: true,
    expectsChanges: false,
    expectsOutput: false,
    changedFilesCount: 0,
    createdDeliverable: false,
    planItems: null,
    toolCallCount: 0,
    continuationsUsed: 0,
    maxContinuations: 8,
  });
  assert.equal(decision.incomplete, false);
});

test("wantsHtmlVisual, classifyHomeTask, and buildSystemPrompt route diverse interactive in-chat apps cleanly", () => {
  const carPrompt =
    "create a realistic, interactive 3d supercar configurator directly in the chat, no external dependency. let me rotate the car 360, zoom in, change the paint colors, customise wheels and toggle headlights.";
  assert.equal(isExplicitInChatRequest(carPrompt), true);
  assert.equal(wantsHtmlVisual(carPrompt), true);
  assert.equal(
    classifyHomeTask({
      request: carPrompt,
      contract: inferHomeTaskContract(carPrompt),
    }),
    "html_visual"
  );

  const gamePrompt = "Build an interactive 2D space shooter playable game directly in the chat";
  assert.equal(classifyHomeTask({ request: gamePrompt, contract: inferHomeTaskContract(gamePrompt) }), "html_visual");

  const calcPrompt = "Build a mortgage calculator with sliders for loan amount and interest rate";
  assert.equal(classifyHomeTask({ request: calcPrompt, contract: inferHomeTaskContract(calcPrompt) }), "interactive_widget");

  const pdfPrompt = "Create a PDF report on solar storage";
  assert.equal(classifyHomeTask({ request: pdfPrompt, contract: inferHomeTaskContract(pdfPrompt) }), "deliverable");

  const greetPrompt = "hi";
  assert.equal(classifyHomeTask({ request: greetPrompt, contract: inferHomeTaskContract(greetPrompt), isGreeting: true }), "greeting");

  const sysPrompt = buildSystemPrompt(
    "auto",
    "/home",
    "NVIDIA",
    "mistral-large-4",
    { projectMemory: "", sessionMemory: "" },
    "",
    "simple",
    false,
    "general",
    "",
    inferHomeTaskContract(carPrompt),
    "researcher: research things",
    "",
    "",
    false,
    { request: carPrompt }
  );
  assert.match(sysPrompt, /TASK \(interactive in-chat visual application\)/);
  assert.match(sysPrompt, /Interactive ```visual fence/);
  assert.doesNotMatch(sysPrompt, /prefer native ```widget blocks first/);
  assert.doesNotMatch(sysPrompt, /SPECIALIST SUBAGENTS/);
});

test("isStandaloneInteractiveHtml, buildVisualSrcDoc, and responseHasVisualBlocks handle standalone HTML apps safely", () => {
  const htmlApp = `<!doctype html>
<html>
<head><style>body { padding: 0; margin: 0; }</style></head>
<body>
  <canvas id="c"></canvas>
  <script>
    const c = document.getElementById("c");
    const marker = "<!-- keep script comment literal -->";
    window.addEventListener("pointerdown", () => {});
    requestAnimationFrame(() => {});
    ${"// padding ".repeat(25)}
  </script>
</body>
</html>`;

  assert.equal(isStandaloneInteractiveHtml(htmlApp), true);
  assert.equal(isCanvasOr3dVisual(htmlApp), true);
  assert.equal(isStandaloneInteractiveHtml("<div>hello</div>"), false);

  const withEvilComment = `<!-- <head> -->\n${htmlApp}`;
  const doc = buildVisualSrcDoc(withEvilComment, { token: "tok-1", isLight: false });
  assert.match(doc, /<!-- keep script comment literal -->/);
  assert.match(doc, /:where\(body\)\s*\{\s*padding:\s*14px/);
  assert.match(doc, /document\.querySelector\("canvas"\)/);

  assert.equal(responseHasVisualBlocks(`Here is your app:\n\n\`\`\`html\n${htmlApp}\n\`\`\``), true);
  assert.equal(responseHasVisualBlocks("```html\n<p>Snippet</p>\n```"), false);
});
