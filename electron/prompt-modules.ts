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

const HTML_VISUAL_INTENT_PATTERN =
  /\b(animation|animate|animated|simulation|simulate|physics|state\s+machine|step[- ]by[- ]step\s+(?:visual|diagram|explainer|walkthrough)|algorithm\s+(?:walkthrough|visual)|interactive\s+(?:diagram|visual|demo|canvas|svg)|visual\s+explainer|how\s+(?:does|do)\s+.{2,60}\s+work|explain\s+.{2,60}\s+visually)\b/i;

const CHART_VISUAL_INTENT_PATTERN =
  /\b(chart|charts|graph|graphs|plot|plots|histogram|scatter|radar|pie|donut|bar\s+chart|line\s+chart|area\s+chart|mermaid|flowchart|sequence\s+diagram|timeline|visualize|visuali[sz]e|visual|diagram|trend|trends|forecast|breakdown|distribution|share|market\s+share|benchmark|versus|\bvs\.?\b)\b/i;

const REVIEW_AUDIT_PATTERN =
  /^\s*(?:review|audit|inspect|check|evaluate|analyze|analyse|critique|assess)\b/i;

const CODE_MUTATION_VERB_PATTERN =
  /\b(fix|implement|add|change|refactor|update|create|build|write|edit|modify|remove|delete|rename|migrate|patch|resolve|solve)\b/i;

const CODE_BUG_PATTERN =
  /\b(bug|error|exception|crash|failing|fails|failed|broken|doesn'?t\s+work|not\s+working|regression|issue|fix|debug|trace(?:back)?)\b/i;

export function wantsInteractiveWidget(text: string): boolean {
  return WIDGET_INTENT_PATTERN.test(text || "");
}

export function wantsHtmlVisual(text: string): boolean {
  return HTML_VISUAL_INTENT_PATTERN.test(text || "");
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
  if (wantsInteractiveWidget(text)) return "interactive_widget";
  if (wantsHtmlVisual(text)) return "html_visual";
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

/** Compact sandboxed HTML/CSS/JS visual explainer grammar. */
export const COMPACT_HTML_VISUAL_GRAMMAR = `Interactive \`\`\`visual fence (for custom animations, simulations, step-by-step algorithm/SVG/Canvas explainers):
- Self-contained HTML + <style> + <script> ONLY (NO external CDNs, <script src>, <link>, or fetch()).
- Start with <!-- title: Short Title -->; use theme CSS vars (--bg, --panel, --surface, --text, --muted, --border, --accent).
- Adaptive sizing rules: size to content height naturally (NEVER set 100vh/height:100% or overflow:hidden on html/body); use width: 100% and responsive SVG/canvas scaling so every control fits cleanly without scrolling.
- Initialize scripts immediately at the bottom of <body> (do NOT rely only on window.onload), attach addEventListener cleanly, and call window.nexusVisual?.resize?.() after dynamic toggles if needed.
- Interactive bridge available: \`window.nexusVisual.ask("follow-up")\`, \`window.nexusVisual.saveState(obj)\`, and \`window.nexusVisual.getState()\`.`;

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
- Presentations (PPTX): vary slide layouts across the deck instead of repeating identical bullet lists:
  * Use "## Section: <Title>" for clean dark section-divider slides between major chapters.
  * Use "> KPI: Label | Value | Context" (2-4 lines) for metric highlight strips.
  * Use numbered steps ("1. Step — explanation") for horizontal process/timeline slides.
  * Mix comparison tables, framed images ("![Caption](image.png)"), concise "<Lead> — <detail>" bullets (<=18 words each), and presenter talking points in "> Notes: ...". Never leave placeholder text.`;
