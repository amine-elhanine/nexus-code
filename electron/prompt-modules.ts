// Shared compact prompt modules and lightweight task-type classifiers used
// by agent-prompt.ts and notebook-rag.ts. Keeping task-specific syntax (charts,
// widgets, HTML visuals, code workflows) modular prevents dumping hundreds of
// irrelevant lines into every prompt while preserving exact syntax when needed.
import type { AgentMode, HomeTaskContract } from "./agent-types.js";
import type { TaskComplexity } from "./task-routing.js";

export type CodeTaskType =
  | "plan"
  | "qa_lookup"
  | "review_audit"
  | "new_project"
  | "bugfix"
  | "feature_edit";

export type HomeTaskType =
  | "greeting"
  | "edit_file"
  | "deliverable"
  | "interactive_widget"
  | "html_visual"
  | "chart_visual"
  | "research"
  | "chat_qa";

const WIDGET_INTENT_PATTERN =
  /\b(widget|calculator|converter|simulator|estimator|what[- ]if|interactive\s+tool|slider|amortization|mortgage|roi|compound\s+interest|grade\s+(?:needed|calculator)|budget\s+planner|threshold|sensitivity|rent\s+vs\.?\s+buy|break[- ]?even|cost\s+breakdown|compare\s+(?:loans?|plans?|pricing))\b/i;

const CALCULATOR_WIDGET_PRIORITY_PATTERN =
  /\b(calculator|converter|amortization|mortgage|roi|compound\s+interest|rent\s+vs\.?\s+buy|break[- ]?even|budget\s+planner|grade\s+(?:needed|calculator))\b/i;

const EXPLICIT_IN_CHAT_PATTERN =
  /\b(?:directly\s+in\s+(?:the\s+)?chat|right\s+(?:here\s+)?in\s+(?:the\s+)?chat|inline\s+in\s+(?:the\s+)?chat|in\s+the\s+chat)\b/i;

const HTML_VISUAL_INTENT_PATTERN =
  /\b(animation|animate|animated|simulation|simulate|physics|state\s+machine|step[- ]by[- ]step\s+(?:visual|diagram|explainer|walkthrough)|algorithm\s+(?:walkthrough|visual)|interactive\s+(?:3d|2d|diagram|visual|demo|canvas|svg|app|application|configurator|customi[sz]er|visuali[sz]er|playground|sandbox|prototype|showcase|studio|viewer|explorer|builder|editor|game|experience|ui|interface|dashboard|map|scene|model|simulation|simulator|animation|walkthrough)|(?:3d|webgl|canvas\s*2d|html5\s+canvas|shader|raytrac\w*|isometric)\s+(?:scene|model|viewer|configurator|customi[sz]er|visuali[sz]er|game|app|demo|studio|showroom|renderer|animation|simulation|sandbox|experience)|(?:configurator|customi[sz]er|playable\s+game|mini[- ]?game|arcade\s+game|visual\s+prototype|interactive\s+web\s+(?:app|page|tool))|visual\s+explainer|how\s+(?:does|do)\s+.{2,60}\s+work|explain\s+.{2,60}\s+visually)\b/i;

const HTML_VISUAL_3D_OR_SPATIAL_PATTERN =
  /\b(3d|webgl|canvas|shader|isometric|orbit|rotate\s+360|360|zoom|configurator|customi[sz]er|game|animation|simulation)\b/i;

const CHART_VISUAL_INTENT_PATTERN =
  /\b(chart|charts|graph|graphs|plot|plots|histogram|scatter|radar|pie|donut|bar\s+chart|line\s+chart|area\s+chart|mermaid|flowchart|sequence\s+diagram|timeline|visualize|visuali[sz]e|visual|diagram|trend|trends|forecast|breakdown|distribution|share|market\s+share|benchmark|versus|\bvs\.?\b)\b/i;

const REVIEW_AUDIT_PATTERN =
  /^\s*(?:review|audit|inspect|check|evaluate|analyze|analyse|critique|assess)\b/i;

const CODE_MUTATION_VERB_PATTERN =
  /\b(fix|implement|add|change|refactor|update|create|build|write|edit|modify|remove|delete|rename|migrate|patch|resolve|solve)\b/i;

const CODE_BUG_PATTERN =
  /\b(bug|error|exception|crash|failing|fails|failed|broken|doesn'?t\s+work|not\s+working|regression|issue|fix|debug|trace(?:back)?)\b/i;

export function isExplicitInChatRequest(text: string): boolean {
  return EXPLICIT_IN_CHAT_PATTERN.test(text || "");
}

export function wantsInteractiveWidget(text: string): boolean {
  return WIDGET_INTENT_PATTERN.test(text || "");
}

export function wantsHtmlVisual(text: string): boolean {
  const input = (text || "").trim();
  if (!input) return false;
  if (HTML_VISUAL_INTENT_PATTERN.test(input)) return true;
  // Also recognize explicit "3d ... rotate / zoom / customize" or "build ... directly in the chat"
  if (/\b(?:3d|webgl)\b/i.test(input) && /\b(?:create|build|make|design|render|rotate|zoom|interactive|show|view)\b/i.test(input)) {
    return true;
  }
  if (
    isExplicitInChatRequest(input) &&
    /\b(?:create|build|make|design|generate|develop|show)\b/i.test(input) &&
    !/\b(?:docx|xlsx|pptx?|pdf|csv|odt|ods|odp|tex)\b/i.test(input)
  ) {
    return true;
  }
  return false;
}

export function wantsChartOrDiagram(text: string): boolean {
  return CHART_VISUAL_INTENT_PATTERN.test(text || "");
}

export function classifyCodeTask(params: {
  request?: string;
  mode: AgentMode;
  isNewProject?: boolean;
  complexity?: TaskComplexity;
}): CodeTaskType {
  if (params.mode === "plan") return "plan";
  const text = (params.request || "").trim();
  if (params.isNewProject) return "new_project";
  if (text && REVIEW_AUDIT_PATTERN.test(text) && !CODE_MUTATION_VERB_PATTERN.test(text)) {
    return "review_audit";
  }
  if (params.complexity === "simple" && !CODE_MUTATION_VERB_PATTERN.test(text)) {
    return "qa_lookup";
  }
  if (text && CODE_BUG_PATTERN.test(text)) return "bugfix";
  return "feature_edit";
}

export function classifyHomeTask(params: {
  request?: string;
  contract?: HomeTaskContract | null;
  isGreeting?: boolean;
  isEdit?: boolean;
}): HomeTaskType {
  const text = (params.request || "").trim();
  if (params.isGreeting) return "greeting";
  if (params.isEdit) return "edit_file";
  if (params.contract?.expectsOutput && (params.contract.expectedFormats.length > 0)) {
    return "deliverable";
  }
  const hasHtmlIntent = wantsHtmlVisual(text);
  const isCalculatorWidget = CALCULATOR_WIDGET_PRIORITY_PATTERN.test(text) && !HTML_VISUAL_3D_OR_SPATIAL_PATTERN.test(text);
  if (hasHtmlIntent && !isCalculatorWidget) return "html_visual";
  if (wantsInteractiveWidget(text)) return "interactive_widget";
  if (hasHtmlIntent) return "html_visual";
  if (wantsChartOrDiagram(text)) return "chart_visual";
  if (params.contract?.needsResearch) return "research";
  return "chat_qa";
}

/** Compact native chart, diagram & media grammar (shared between Home and Notebook). */
export const COMPACT_CHART_GRAMMAR = `Inline visuals (enrich comparisons, trends, processes, hierarchies, timelines, entities, or architectures with native inline visuals instead of text-only walls or ASCII art; ground all values in sources; never save charts as .md files):
- Flows/timelines/hierarchies: \`\`\`mermaid (flowchart TD / sequenceDiagram / timeline / pie / xychart-beta)
- Bars (\`\`\`bar or \`\`\`hbar for long labels): one statement per line: title "..." / y-axis "..." / optional series "2024" "2025" & stacked true / bar "Label" 10 20
- Trends (\`\`\`line or \`\`\`area): title "..." / x-axis "..." / y-axis "..." / point "Jan" 120
- Shares (\`\`\`pie or \`\`\`donut): title "..." / slice "Name" 65
- Scatter/Radar: \`\`\`scatter (x-axis "L" min max, y-axis "L" min max, point "Name" x y) | \`\`\`radar (max 100, axis "Dim" 90)
- Interactive/Images/Video: use \`\`\`visual for self-contained HTML/CSS/JS explainers (start with <!-- title: ... -->), \`\`\`widget for live calculators/sliders, generate_image for bespoke illustrations (![Caption](file.png)), web_image_search for 2-4 exact entity photos, or web_video_search for 1-3 relevant videos.`;

/** Minimal visual grammar for small/local models on Home chat/research answers. */
export const COMPACT_VISUAL_GUIDE_SMALL = `Inline visuals (use when comparing numbers or explaining processes; never use ASCII art or save charts to .md files):
- Process/flow: \`\`\`mermaid (flowchart TD / sequenceDiagram / timeline)
- Data charts (one item per line): \`\`\`bar (bar "Label" 10) | \`\`\`line (point "Jan" 120) | \`\`\`pie (slice "Name" 65)
- Real photos/custom art: web_image_search or generate_image (embed ![Caption](file.png)).`;

/** Compact interactive calculator/simulator widget grammar (shared between Home and Notebook). */
export const COMPACT_WIDGET_GRAMMAR = `Interactive \`\`\`widget fence (ONE live mini-tool whose inputs recompute stats, gauges, tables & charts):
Example:
\`\`\`widget
title "Calculator"
input amount "Amount ($)" slider 100 10000 1000 step 100
input rate "Rate (%)" select 5 3 5 7
input bonus "Include bonus" toggle off
stat "Projected" formula "amount * (1 + rate/100) + bonus*50" prefix "$" decimals 2 warn-above 5000
gauge "Target %" formula "amount / 10000 * 100" max "100" suffix "%"
table "Comparison"
columns "Scenario" "Result"
row "Low" "amount * 1.03"
action ask "Explain sensitivity" text "Analyze results at amount={amount} and rate={rate}%."
\`\`\`
Grammar: 2-6 inputs (slider min max def [step n] | number def [min a] [max b] | select def opt1 opt2 | toggle on|off -> 1/0); 1-5 stat/gauge (optional prefix/suffix/decimals, when "<expr>", warn-above/bad-above/warn-below/bad-below n); 0-2 charts (chart bar|line|area|pie|donut "T", series "S", point "L" formula "<expr>"); 0-1 table; 0-2 actions (ask|copy). Single-line formulas <300 chars referencing INPUT names: + - * / % ^, and/or/not, min max abs round floor ceil sqrt pow ln log log2 exp clamp sign between sum avg trig if(c,a,b), pmt(r,n,pv), fv(r,n,pmt[,pv]), pi e.`;

/** Dedicated task directive for interactive in-chat HTML/WebGL/Canvas apps. */
export const HOME_HTML_VISUAL_TASK_GUIDE = `TASK (interactive in-chat visual application):
- Deliver ONE complete, zero-dependency interactive application directly in your chat reply inside a single \`\`\`visual fenced code block (start with \`<!-- title: Short Title -->\`).
- Do NOT write files to the workspace, call \`ls\`, \`write_todos\`, or use external CDNs/scripts/fonts/network fetches — Nexus renders \`\`\`visual live inside a sandboxed inline frame.
- Build immediately and cleanly in a single pass with a brief 1-2 sentence intro before the \`\`\`visual block.`;

/** Compact sandboxed HTML/CSS/JS visual explainer grammar. */
export const COMPACT_HTML_VISUAL_GRAMMAR = `Interactive \`\`\`visual fence (self-contained HTML/CSS/JS rendered live in chat):
- Self-contained HTML + <style> + <script> ONLY (NO external CDNs, <script src>, <link>, or fetch()).
- Start with <!-- title: Short Title -->; theme CSS vars available (--bg, --panel, --surface, --text, --muted, --border, --accent).
- Rendering craft:
  * For 3D / spatial scenes: use native WebGL (or WebGL2) with smooth procedural geometry, Phong/PBR specular + Fresnel environment reflections, multi-point studio/rim lighting, ground shadow/reflection plane, inertia orbit + zoom camera, and a clean Canvas 2D fallback if WebGL context creation fails.
  * For 2D animations, simulations, diagrams, or games: use DPR-scaled Canvas 2D or crisp SVG with smooth \`requestAnimationFrame\` motion and clean typography.
- Responsive & mobile-friendly layout:
  * NEVER set \`height: 100vh\` or \`height: 100%\` or \`overflow: hidden\` on \`html\`/\`body\`. Instead give the root container or stage an explicit responsive height (e.g. \`height: clamp(420px, 60vw, 580px)\` or \`aspect-ratio: 16/10; min-height: 420px\`), and handle both mouse/wheel and single-finger touch (\`pointerdown\`/\`pointermove\`/\`pointerup\` + pinch/zoom buttons) with \`touch-action: none\` on the canvas.
  * Keep controls sleek, compact, and unobtrusive (e.g. frosted glass HUD / collapsible or bottom-docked bar that wraps cleanly on narrow viewports).
- Execute vanilla JS directly at the bottom of \`<body>\` (do NOT rely only on \`window.onload\`), handle \`ResizeObserver\` + \`devicePixelRatio\`, and call \`window.nexusVisual?.resize?.()\` after layout toggles. Bridge: \`window.nexusVisual.ask(prompt)\`, \`saveState(obj)\`, \`getState()\`.`;

export type IntelligentUiIntents = {
  calculator: boolean;
  plot: boolean;
  compare: boolean;
  checklist: boolean;
  quiz: boolean;
  tabs: boolean;
  htmlVisual: boolean;
  chart: boolean;
};

const PLOT_INTENT_PATTERN =
  /\b(function|equation|parabola|sine|cosine|exponential|logarithm|derivative|integral|pendulum|wave|resonance|lens|ideal\s+gas|pv\s*=\s*nrt|kinematics|growth\s+curve|compound\s+interest|plot\s+y\s*=|y\s*=|f\(x\))\b/i;

const COMPARE_INTENT_PATTERN =
  /\b(compare|comparison|trade[- ]?offs?|pros\s+and\s+cons|differences?\s+between|which\s+(?:is\s+better|should\s+i\s+(?:choose|pick|use|buy))|\bvs\.?\b)\b/i;

const CHECKLIST_INTENT_PATTERN =
  /\b(checklist|step[- ]by[- ]step\s+plan|itinerary|roadmap|study\s+plan|action\s+plan|onboarding\s+steps|packing\s+list|todo\s+list|weekly\s+schedule)\b/i;

const QUIZ_INTENT_PATTERN =
  /\b(quiz(?:zes)?|test\s+my\s+knowledge|practice\s+questions?|flashcards?|study\s+cards?|multiple[- ]choice|self[- ]test)\b/i;

const TABS_INTENT_PATTERN =
  /\b(beginner\s+(?:and|vs)\s+advanced|overview\s+and\s+examples|multiple\s+perspectives|by\s+role|tiers?|by\s+framework|languages?)\b/i;

export function detectIntelligentUiIntents(text: string): IntelligentUiIntents {
  const input = text || "";
  return {
    calculator: wantsInteractiveWidget(input),
    plot: PLOT_INTENT_PATTERN.test(input),
    compare: COMPARE_INTENT_PATTERN.test(input),
    checklist: CHECKLIST_INTENT_PATTERN.test(input),
    quiz: QUIZ_INTENT_PATTERN.test(input),
    tabs: TABS_INTENT_PATTERN.test(input),
    htmlVisual: wantsHtmlVisual(input),
    chart: wantsChartOrDiagram(input),
  };
}

export function buildIntelligentUiPromptGuide(
  intents: IntelligentUiIntents,
  layoutVisuals: "auto" | "rich" | "simple" = "auto"
): string {
  if (layoutVisuals === "simple") {
    return `Layout preference (Simple Text): answer in clean, scannable Markdown prose and standard Markdown tables. Omit interactive widget or HTML visual blocks unless the user explicitly asks for one.`;
  }

  const lines: string[] = [
    `INTELLIGENT UI (prefer native \`\`\`widget blocks first — they stream progressively inside Nexus's native design system; use \`\`\`visual with \`window.nexusVisual.ask()\`/\`saveState()\` only for custom spatial/canvas/physics/SVG animations):`,
  ];

  if (intents.plot || layoutVisuals === "rich") {
    lines.push(
      `- Function plot inside \`\`\`widget: \`plot "Title" var x from 0 to 10 samples 40 x-axis "X" y-axis "Y"\` + \`curve "Curve" formula "rate * x^2"\` (combine with \`input ... slider\` for live math/physics/finance exploration).`
    );
  }
  if (intents.compare || layoutVisuals === "rich") {
    lines.push(
      `- Comparison matrix or clickable option cards inside \`\`\`widget: \`compare "Title"\` / \`col "Col A" "Col B"\` / \`item "Option" "Val A" "Val B" [winner]\`, OR \`card "Option" "Badge" "Summary" ask "Explore Option deeper"\`.`
    );
  }
  if (intents.checklist || layoutVisuals === "rich") {
    lines.push(
      `- Interactive checklist inside \`\`\`widget: \`checklist "Title"\` followed by \`check "Task label" [done|todo] ["Optional note"]\`.`
    );
  }
  if (intents.quiz || layoutVisuals === "rich") {
    lines.push(
      `- Interactive quiz / flashcards inside \`\`\`widget: \`quiz "Question"\` + \`choice "Label" [correct "Explanation"]\`, or \`flashcard "Front" "Back"\`.`
    );
  }
  if (intents.tabs || layoutVisuals === "rich") {
    lines.push(
      `- Tabbed sections & labeled selectors inside \`\`\`widget: \`tab "Tab Name" "Panel text"\` and \`input tier "Plan" select "Basic=10" "Pro=29"\`.`
    );
  }

  if (lines.length === 1) {
    lines.push(
      `- Native \`\`\`widget primitives you may include (at most 1 cohesive block when genuinely clearer than prose): \`compare\`/\`col\`/\`item\`, \`checklist\`/\`check\`, \`plot\`/\`curve\`, \`tab\`, \`quiz\`/\`choice\`, \`flashcard\`, \`card "T" "B" "Text" ask "Follow-up"\`, and live \`input\` sliders + formulas.`
    );
  }

  return lines.join("\n");
}

/** High-signal answering & visual craft standards for Home chat/research answers. */
export const HOME_ANSWER_CRAFT_GUIDE = `Answer craft & visual clarity (make answers clear, insightful, and scannable):
- Lead directly with the bottom-line answer or core intuition in 1-2 sentences before diving into details.
- Structure non-trivial answers cleanly: concise headings, bold lead-ins, Markdown tables for comparing 3+ options/tradeoffs, and concrete worked examples for technical or learning topics. Keep trivial questions crisp without filler or forced visuals.
- Choose AT MOST ONE proactive visual when it clarifies the concept better than prose alone:
  * Workflows, state machines, architectures, or timelines -> \`\`\`mermaid
  * Numeric comparisons, trends, or shares -> \`\`\`bar / \`\`\`hbar / \`\`\`line / \`\`\`area / \`\`\`donut / \`\`\`radar
  * Conceptual mechanism, anatomy, or step-by-step interactive explainer -> \`\`\`visual (self-contained HTML/CSS/SVG)
  * Decision calculators or "what-if" sensitivity -> \`\`\`widget
  * Bespoke illustrations or real-world entity photos -> \`generate_image\` or \`web_image_search\``;

/** Design-system craft guide for Home documents, courses, reports, and presentations. */
export const HOME_DELIVERABLE_CRAFT_GUIDE = `Deliverable craft (build publication-grade reports, courses, spreadsheets, and slide decks):
- Reports, Courses & Guides (PDF / DOCX): start with "# Title" + a 1-sentence subtitle paragraph, an Executive Summary or Learning Objectives callout (\`> Learning Objectives: ...\`), 2-4 headline metrics (\`> KPI: Label | Value | Context\`), deep well-paced sections with comparison tables, worked examples, semantic callouts (\`> Key Takeaway:\`, \`> Tip:\`, \`> Warning:\`), and charts/visuals (\`run_data_analysis\` saving \`.svg\`/\`.png\` or \`generate_image\`/\`web_image_search\` embedded as \`![Caption](file)\`).
- Presentations (PPTX): for capable runs, build a bespoke \`pptxgenjs\` generator script (see Presentation Craft Guide below) with custom backgrounds, embedded photos/diagrams, varied layouts, native charts, and presenter notes. When falling back to \`create_deliverable\`, vary slide layouts with \`## Section: <Title>\`, \`> KPI: Label | Value | Context\`, numbered steps (\`1. Step — explanation\`), tables, framed images (\`![Caption](image.png)\`), concise "<Lead> — <detail>" bullets (<=18 words each), and \`> Notes: ...\` speaker notes. Never leave placeholder text.`;

/** Bespoke pptxgenjs presentation craft guide for publication-grade Home slide decks. */
export const HOME_PPTX_CRAFT_GUIDE = `Presentation craft (bespoke pptxgenjs — publication-grade decks in ~2-5 minutes, never generic flat bullet templates):
- Fast 4-Phase Workflow (stay disciplined — avoid multi-round exploratory loops):
  1. Research & Visuals (1-2 parallel turns MAX): batch 2-3 \`web_search\` + 2 \`web_image_search\` calls in parallel, then at most 2-4 \`fetch_url\` calls in parallel. Stop researching as soon as core facts and 3-5 clean image URLs are ready; do NOT run long serial fetch/search chains and do NOT call \`view_image\` one-by-one on raw candidate photos.
  2. Single Asset Prep Script (1 turn): write ONE \`_pptx_assets/prep_assets.py\` (or Node script) and run it once via \`execute\` to (a) generate 2-3 restrained **1280×720 JPEG** backgrounds (\`quality=85\`, ~50-90 KB — NEVER multi-megabyte 1920×1080 PNGs!; dark base RGB 8-16 with subtle off-center glow \`amp 0.20-0.30\` cover / \`0.08-0.14\` content) and (b) download + validate 3-5 domain photos (\`size > 10 KB\`, printing \`filename WxH\`). Do NOT inspect/tweak backgrounds in repeated turns.
  3. Compact Modular \`build_deck.js\` (1 turn, 14-22 slides, ~300-500 lines): use preinstalled \`require("pptxgenjs")\` (\`NODE_PATH\` already resolves it — no \`npm install\`). ALWAYS set \`pres.layout = "LAYOUT_WIDE";\` (13.333" × 7.5" — NEVER \`LAYOUT_16x9\` when using 13.333" coordinates!). Write 6-8 concise reusable layout helpers (\`addCover\`, \`addSection\`, \`addRoadmap\`, \`addSplitVisual\`, \`addCards\`, \`addStats\`, \`addFlow\`, \`addTable\`, \`addClosing\`) and drive slides from compact data arrays so the entire script is ~15-22 KB instead of repetitive boilerplate.
  4. One-Shot Verification & Contact-Sheet QA (1-2 turns MAX): run \`node build_deck.js\`, then call \`inspect_artifact(file_path, render_preview: true)\` — it checks XML slide bounds/overflow, content, AND stitches all slides into 4×3 JPEG contact-sheet grids under \`.nexus/previews/\`. NEVER write custom \`_preview.ps1\`, \`shrink.py\`, \`sizes.py\`, or \`small.py\` scripts. Inspect the contact-sheet grid(s) in ONE \`view_image({ file_paths: [...] })\` call (NEVER inspect slides 2-at-a-time across multiple turns). Fix any real overlap/clipping once in \`build_deck.js\` if needed, then delete \`build_deck.js\` and \`_pptx_assets/\` so only the final \`.pptx\` remains.
- Art Direction & Layout Variety (never repeat identical bullet-list slides):
  * Mix layouts purposefully: Atmospheric Cover (tracked uppercase eyebrow, 40-52pt display title, concise subtitle, slide-count/duration metadata) -> Numbered Roadmap (\`I-VI\`) -> Atmospheric Section Dividers (large Roman numeral + thesis question + 1-line subtitle) -> Visual Splits / Full-Bleed Overlays (with subtle dark scrim behind text + short caption, \`sizing: { type: "contain" | "cover" }\`) -> 3-Column Concept Cards + Synthesis Callout -> 4-5 Stage Horizontal Process Flows (\`01-05\`) -> Minimal-Border Editorial Tables + Insight -> Big KPI Stat Strips (48-64pt values) -> Native \`slide.addChart(...)\` slides -> 3-Sentence Closing Takeaway + quiet \`Questions\` cue.
  * NEVER default to plain white bullet slides, NEVER add decorative vertical accent stripes/bars along slide edges or cards, and NEVER put accent underlines under titles.
- Typography, Hygiene & pptxgenjs Footguns:
  * Use Office-safe fonts (\`Calibri\`, \`Arial\`, \`Cambria\`, or \`Georgia\` with ~10% slack); strong hierarchy (32-44pt titles, 10-11pt tracked uppercase kickers via \`charSpacing\`, 13-15pt body, quiet 9-10pt footer with short deck title + zero-padded slide number \`04\` — omit noisy locale timestamps).
  * NEVER leak raw Markdown (\`*italic*\`, \`**bold**\`, \`#\`, \`code\` backticks) — use \`pptxgenjs\` rich-text run arrays (\`[{ text, options: { bold, italic, color } }]\`). Attach real presenter talking points via \`slide.addNotes("...")\` on EVERY slide.
  * 6-digit hex colors WITHOUT \`#\` (never 8-digit hex — use \`transparency: 0-100\` on fills/images and \`opacity: 0-1\` on shadows); pass fresh option/shadow objects per \`add*\` call; set \`isTextBox: true\` on \`addText\`, \`margin: 0\` when aligning text with shapes, \`rectRadius\` only on \`roundRect\`, and \`breakLine: true\` on every rich-text run item except the last.`;
