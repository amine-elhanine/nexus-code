import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseWidget,
  computePlotSeries,
  plotToCsv,
} from "../src/utils/widget-blocks.ts";
import {
  splitTrailingUnclosedFence,
  stripIncompleteTrailingLine,
} from "../src/utils/streaming-blocks.ts";
import { buildVisualSrcDoc } from "../src/utils/html-visual.ts";

const {
  detectIntelligentUiIntents,
  buildIntelligentUiPromptGuide,
} = await import("../dist-electron/prompt-modules.js");
const { buildSystemPrompt } = await import("../dist-electron/agent-prompt.js");
const { AppSettingsSaveSchema, assertPayload } = await import("../dist-electron/ipc/schemas.js");

test("Widget DSL parses plot, curves, and evaluates dynamic slider parameters", () => {
  const spec = parseWidget(`
title "Quadratic & Growth Explorer"
input scale "Scale" slider 1 5 2
plot "Curves" var x from 0 to 4 samples 20 x-axis "Time" y-axis "Value"
curve "Quadratic" formula "scale * x^2"
curve "Linear" formula "scale * x + 1"
`);
  assert.ok(spec);
  assert.equal(spec.plots.length, 1);
  assert.equal(spec.plots[0].variable, "x");
  assert.equal(spec.plots[0].samples, 20);
  assert.equal(spec.plots[0].curves.length, 2);

  const series = computePlotSeries(spec.plots[0], { scale: 3 });
  assert.equal(series.length, 2);
  assert.equal(series[0].points.length, 20);
  assert.equal(series[0].points[0].y, 0);
  assert.equal(Math.round(series[0].points[19].y), 3 * 16);

  const csv = plotToCsv(spec.plots[0], { scale: 2 });
  assert.match(csv, /"Quadratic","Linear"/);
  assert.match(csv, /4,32,9/);
});

test("Widget DSL parses checklists, comparisons, tabs, quiz, flashcards, clickable cards, and labeled selects", () => {
  const spec = parseWidget(`
title "Cloud Tier Studio"
input tier "Plan" select "Starter=10" "Pro=29" "Team=79"
stat "Monthly" formula "tier" prefix "$" decimals 0
tab "Overview" "Compare pricing and latency across tiers."
tab "Caveats" "Prices exclude regional egress fees."
card "Starter" "Entry" "Best for prototypes" ask "Is tier={tier} enough for hobby use?"
checklist "Launch Checklist"
check "Enable backups" done "Automated daily snapshots"
check "Configure SSO" todo
compare "Vendor Matrix"
col "Price" "SLA"
item "Starter Plan" "$10/mo" "99.5%"
item "Pro Plan" "$29/mo" "99.95%" winner
quiz "Which tier includes 99.95% SLA?"
choice "Starter" "Only 99.5%."
choice "Pro" correct "Pro raises SLA to 99.95%."
flashcard "What does SLA stand for?" "Service Level Agreement"
`);
  assert.ok(spec);
  assert.deepEqual(spec.inputs[0].optionLabels, ["Starter", "Pro", "Team"]);
  assert.deepEqual(spec.inputs[0].options, [10, 29, 79]);
  assert.equal(spec.tabs.length, 2);
  assert.equal(spec.tabs[1].label, "Caveats");
  assert.equal(spec.cards[0].ask, "Is tier={tier} enough for hobby use?");
  assert.equal(spec.checklists.length, 1);
  assert.equal(spec.checklists[0].items.length, 2);
  assert.equal(spec.checklists[0].items[0].done, true);
  assert.equal(spec.checklists[0].items[1].done, false);
  assert.equal(spec.comparisons.length, 1);
  assert.equal(spec.comparisons[0].items[1].winner, true);
  assert.equal(spec.quiz.length, 1);
  assert.equal(spec.quiz[0].choices[1].correct, true);
  assert.equal(spec.quiz[0].choices[1].explanation, "Pro raises SLA to 99.95%.");
  assert.equal(spec.flashcards.length, 1);
  assert.equal(spec.flashcards[0].back, "Service Level Agreement");
});

test("Widget DSL maintains strict caps on standalone checklists & new primitives", () => {
  const lines = [
    ...Array.from({ length: 10 }, (_, i) => `tab "Tab ${i}" "Body ${i}"`),
    ...Array.from({ length: 15 }, (_, i) => `flashcard "F${i}" "B${i}"`),
    ...Array.from({ length: 20 }, (_, i) => `check "Task ${i}"`),
  ].join("\n");
  const spec = parseWidget(lines);
  assert.ok(spec);
  assert.equal(spec.tabs.length, 6);
  assert.equal(spec.flashcards.length, 12);
  assert.equal(spec.checklists[0].items.length, 16);
});

test("Streaming fence splitter handles unclosed Intelligent UI blocks and preserves normal code fences", () => {
  const streamWidget = "Here is a tool:\n\n```widget\ntitle \"Budget\"\ninput x \"X\" slider 0 10 5\nstat \"Partial";
  const splitW = splitTrailingUnclosedFence(streamWidget);
  assert.equal(splitW.closedPrefix, "Here is a tool:\n\n");
  assert.equal(splitW.openFence?.kind, "widget");
  const safeBody = stripIncompleteTrailingLine(splitW.openFence.body);
  assert.equal(safeBody, "title \"Budget\"\ninput x \"X\" slider 0 10 5\n");
  assert.ok(parseWidget(safeBody), "partial complete lines should parse into live widget");

  const streamVisual = "Intro text\n```visual\n<!-- title: Wave Sandbox -->\n<div>";
  const splitV = splitTrailingUnclosedFence(streamVisual);
  assert.equal(splitV.openFence?.kind, "visual");
  assert.equal(splitV.closedPrefix, "Intro text\n");

  const closedAll = "```widget\ntitle \"Done\"\ninput x \"X\" number 1\n```\nAfter.";
  assert.equal(splitTrailingUnclosedFence(closedAll).openFence, null);

  const regularCode = "Example:\n```typescript\nconst x = 1;";
  assert.equal(splitTrailingUnclosedFence(regularCode).openFence, null);
});

test("HtmlVisualBlock bridge exposes nexusVisual API, escapes state safely, and keeps strict CSP", () => {
  const doc = buildVisualSrcDoc("<div>Playground</div>", {
    token: "vis-tok",
    isLight: false,
    initialState: { note: "</script><script>alert(1)</script>", step: 3 },
  });
  assert.match(doc, /window,\s*"nexusVisual"/);
  assert.match(doc, /nexus-visual-ask/);
  assert.match(doc, /nexus-visual-state/);
  assert.match(doc, /default-src 'none'/);
  assert.doesNotMatch(doc, /<script>alert\(1\)<\/script>/);
  assert.match(doc, /\\u003c\/script\\u003e/);
});

test("Intent-aware Intelligent UI routing and Home Layout & Visuals setting validation", () => {
  const intents = detectIntelligentUiIntents("Compare Postgres vs SQLite and create a migration checklist with practice quiz");
  assert.equal(intents.compare, true);
  assert.equal(intents.checklist, true);
  assert.equal(intents.quiz, true);

  const autoGuide = buildIntelligentUiPromptGuide(intents, "auto");
  assert.match(autoGuide, /compare "Title"/);
  assert.match(autoGuide, /checklist "Title"/);
  assert.match(autoGuide, /quiz "Question"/);

  const simpleGuide = buildIntelligentUiPromptGuide(intents, "simple");
  assert.match(simpleGuide, /Simple Text/);

  const baseMemory = { projectMemory: "", sessionMemory: "" };
  const simplePrompt = buildSystemPrompt(
    "auto",
    "/home-ws",
    "OpenAI",
    "gpt-5",
    baseMemory,
    "",
    "moderate",
    false,
    "general",
    "",
    null,
    "",
    "",
    "",
    false,
    { request: "Explain recursion", layoutVisuals: "simple" }
  );
  assert.match(simplePrompt, /Layout preference \(Simple Text\)/);
  assert.doesNotMatch(simplePrompt, /Interactive ```visual fence/);

  const richPrompt = buildSystemPrompt(
    "auto",
    "/home-ws",
    "OpenAI",
    "gpt-5",
    baseMemory,
    "",
    "moderate",
    false,
    "general",
    "",
    null,
    "",
    "",
    "",
    false,
    { request: "Explain ideal gas law PV=nRT", layoutVisuals: "auto" }
  );
  assert.match(richPrompt, /plot "Title" var x/);

  assertPayload(AppSettingsSaveSchema, { homeLayoutVisuals: "rich" }, "app-settings:save");
  assertPayload(AppSettingsSaveSchema, { homeLayoutVisuals: "simple" }, "app-settings:save");
  assert.throws(() => assertPayload(AppSettingsSaveSchema, { homeLayoutVisuals: "invalid" }, "app-settings:save"));
});
