import assert from "node:assert/strict";
import { renderMarkdown } from "../src/markdown.ts";

console.log("=== Markdown & Math Parsing Tests ===");

// 1. Programming identifiers in backticks must remain inline <code>, never KaTeX
const testCasesCode = [
  "create_agent",
  "create_deep_agent",
  "get_weather",
  "model_name",
  "my_custom_variable",
  "requirements.txt",
  "--output_dir",
  "test_fn(x, y)",
];

for (const code of testCasesCode) {
  const rendered = renderMarkdown(`Using \`${code}\` in the project`);
  assert.ok(
    rendered.includes(`<code>${code}</code>`),
    `Expected "${code}" to be rendered as <code>${code}</code>, but got: ${rendered}`
  );
  assert.ok(
    !rendered.includes("katex"),
    `Expected "${code}" NOT to contain katex markup, but got: ${rendered}`
  );
  console.log(`  ✓ \`${code}\` correctly rendered as <code>`);
}

// 2. Headings with code snippets containing underscores
const headingMd = "## Deep Agent Creation (using `create_deep_agent`)";
const renderedHeading = renderMarkdown(headingMd);
assert.ok(
  renderedHeading.includes("<h2>Deep Agent Creation (using <code>create_deep_agent</code>)</h2>"),
  `Heading did not render expected HTML, got: ${renderedHeading}`
);
assert.ok(
  !renderedHeading.includes("katex"),
  `Heading should not contain KaTeX math, got: ${renderedHeading}`
);
console.log("  ✓ Headings with inline code containing underscores render cleanly as <h2>...<code>");

// 3. Genuine math expressions must still render with KaTeX
const testCasesMath = [
  "\\frac{1}{2}",
  "\\sum_{i=1}^N x_i",
  "\\sigma(W x + b)",
  "e^{-x}",
  "ReLU(W x + b)",
  "x_{ij} = y_{ij}",
];

for (const math of testCasesMath) {
  const rendered = renderMarkdown(`Equation: \`${math}\``);
  assert.ok(
    rendered.includes("katex"),
    `Expected math formula "${math}" to render as KaTeX, got: ${rendered}`
  );
  console.log(`  ✓ Genuine math \`${math}\` rendered as KaTeX`);
}

// 4. Standard $...$ and $$...$$ math syntax still works
const dollarMath = renderMarkdown("The loss is $\\mathcal{L}(y, \\hat{y})$ here.");
assert.ok(dollarMath.includes("katex"), "Dollar delimited math should render as KaTeX");
console.log("  ✓ Dollar math $...$ renders as KaTeX");

// 5. Image rendering
const imgMd = "Here is the result: ![Market Performance](chart_market_performance.png)";
const renderedImg = renderMarkdown(imgMd);
assert.ok(
  renderedImg.includes('<img src="chart_market_performance.png" alt="Market Performance" class="md-image" loading="lazy" />'),
  `Expected markdown image tag, got: ${renderedImg}`
);
console.log("  ✓ Markdown image renders correctly as <img> tag");

// 6. Image alongside regular web link
const mixedMd = "![Evidence](chart.png) and see [Documentation](https://example.com/docs)";
const renderedMixed = renderMarkdown(mixedMd);
assert.ok(
  renderedMixed.includes('<img src="chart.png" alt="Evidence" class="md-image" loading="lazy" />'),
  `Expected image in mixed text, got: ${renderedMixed}`
);
assert.ok(
  renderedMixed.includes('<a href="https://example.com/docs" target="_blank" rel="noreferrer">Documentation</a>'),
  `Expected link in mixed text, got: ${renderedMixed}`
);
console.log("  ✓ Image and web link coexist without syntax conflict");

// 7. Unsafe schemes
const unsafeMd = "![Malicious](javascript:alert(1))";
const renderedUnsafe = renderMarkdown(unsafeMd);
assert.ok(
  !renderedUnsafe.includes("javascript:"),
  `javascript: scheme must be neutralized, got: ${renderedUnsafe}`
);
console.log("  ✓ javascript: URL in image is neutralized");

// 8. C5: Code/KaTeX placeholders cannot break out of HTML attributes
const attrBreakoutSrc = renderMarkdown("![x](`\\alpha`)");
assert.ok(
  !attrBreakoutSrc.includes("<img") && !attrBreakoutSrc.includes("src="),
  `placeholder in image src must be rejected, got: ${attrBreakoutSrc}`
);
const attrBreakoutAlt = renderMarkdown("![`\\alpha`](https://example.com/img.png)");
assert.ok(
  !attrBreakoutAlt.includes('alt="<span') && !attrBreakoutAlt.includes("katex"),
  `placeholder in image alt must not expand KaTeX HTML inside attribute, got: ${attrBreakoutAlt}`
);
console.log("  ✓ Code/KaTeX placeholder attribute breakout blocked");

// 9. C5: Backtick math with comparison operators is unescaped before KaTeX
const ineqMath = renderMarkdown("Condition: `x^2 > 0`");
assert.ok(ineqMath.includes("katex"), `Expected KaTeX for backtick inequality, got: ${ineqMath}`);
assert.ok(ineqMath.includes('<span class="mrel">&gt;</span>'), `Expected real relational '>' in KaTeX output, got: ${ineqMath}`);
assert.ok(!ineqMath.includes("&amp;gt;") && !ineqMath.includes(">gt;<"), `Expected no double-escaped 'gt;' in KaTeX output, got: ${ineqMath}`);
console.log("  ✓ Backtick math with '>' unescapes properly before KaTeX");

// 10. C20: Safe #fragment links (e.g. Notebook inline citations) render as same-page anchors without target="_blank"
const citeMd = "According to the report [S1](#cite-S1) and [docs](https://example.com/a).";
const renderedCite = renderMarkdown(citeMd);
assert.ok(
  renderedCite.includes('<a href="#cite-S1" class="md-anchor-link">S1</a>'),
  `Expected citation anchor link, got: ${renderedCite}`
);
assert.ok(
  !renderedCite.includes('href="#cite-S1" target="_blank"'),
  `Fragment anchor must not open in a new tab, got: ${renderedCite}`
);
console.log("  ✓ Safe #fragment citation links render cleanly without target='_blank'");

console.log("\nAll markdown & math rendering tests passed successfully!");
