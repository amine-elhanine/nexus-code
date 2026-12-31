// Tests for pure-Node Telegram Markdown -> HTML formatter, plain-text stripper,
// caption formatter, and fence-aware chunk splitter.
import test from "node:test";
import assert from "node:assert/strict";
import {
  escapeTelegramHtml,
  formatTelegramCaption,
  markdownToTelegramHtml,
  splitTelegramMarkdown,
  stripMarkdownToPlain,
  telegramRenderedLength,
} from "../dist-electron/gateway/telegram-format.js";

test("escapeTelegramHtml escapes &, <, >", () => {
  assert.equal(escapeTelegramHtml('<div a="1">&x</div>'), '&lt;div a="1"&gt;&amp;x&lt;/div&gt;');
});

test("markdownToTelegramHtml converts common Markdown constructs cleanly without mangling snake_case or code", () => {
  const md = [
    "# Main Title",
    "",
    "Here is **bold**, *italic*, ***both***, ~~old~~, __strong__, and _emphasis_.",
    "Identifiers like my_var_name and mcp__design__add_frame stay intact.",
    "",
    "Inline code: `const x = a < b && c > d;`",
    "",
    "```ts",
    'const html = `<div class="a">&</div>`;',
    "```",
    "",
    "> Quote line 1",
    "> Quote line 2",
    "",
    "- First item",
    "* Second item",
    "---",
    "Links: [Nexus](https://example.com/docs?a=1&b=2) and [local file](report.pdf)",
    "Images: ![Chart](https://example.com/chart.png) and ![Local](chart.png)",
  ].join("\n");

  const html = markdownToTelegramHtml(md);

  assert.match(html, /<b>Main Title<\/b>/);
  assert.doesNotMatch(html, /^# Main Title/m);
  assert.match(html, /<b>bold<\/b>/);
  assert.match(html, /<i>italic<\/i>/);
  assert.match(html, /<b><i>both<\/i><\/b>/);
  assert.match(html, /<s>old<\/s>/);
  assert.match(html, /<b>strong<\/b>/);
  assert.match(html, /<i>emphasis<\/i>/);

  // Snake_case and double-underscore identifiers outside code must stay literal
  assert.ok(html.includes("my_var_name"), "snake_case must not be italicized");
  assert.ok(html.includes("mcp__design__add_frame"), "double-underscore identifier must not be bolded");

  // Inline code and fenced code block escaped verbatim
  assert.ok(html.includes("<code>const x = a &lt; b &amp;&amp; c &gt; d;</code>"));
  assert.ok(html.includes('<pre><code class="language-ts">const html = `&lt;div class="a"&gt;&amp;&lt;/div&gt;`;</code></pre>'));

  // Blockquote merged
  assert.ok(html.includes("<blockquote>Quote line 1\nQuote line 2</blockquote>"));

  // List bullets + HR
  assert.ok(html.includes("• First item"));
  assert.ok(html.includes("• Second item"));
  assert.ok(html.includes("──────────"));

  // Links & images
  assert.ok(html.includes('<a href="https://example.com/docs?a=1&amp;b=2">Nexus</a>'));
  assert.ok(html.includes("<b>local file</b>"));
  assert.ok(html.includes('<a href="https://example.com/chart.png">🖼 Chart</a>'));
  assert.ok(html.includes("📎 Local"));
});

test("markdownToTelegramHtml renders narrow tables as <pre> and wide tables as bulleted lines", () => {
  const narrow = [
    "| Name | Score |",
    "| --- | --- |",
    "| Alice | 95 |",
    "| Bob | 88 |",
  ].join("\n");
  const narrowHtml = markdownToTelegramHtml(narrow);
  assert.match(narrowHtml, /<pre>[\s\S]*Alice[\s\S]*95[\s\S]*<\/pre>/);
  assert.doesNotMatch(narrowHtml, /\| --- \|/);

  const wide = [
    "| Service Component Name | Current Production Status Description | Latency Target |",
    "| --- | --- | --- |",
    "| Telegram Gateway Worker | Healthy and actively polling Bot API | Under 250ms |",
  ].join("\n");
  const wideHtml = markdownToTelegramHtml(wide);
  assert.doesNotMatch(wideHtml, /^<pre>/);
  assert.match(wideHtml, /• <b>Service Component Name:<\/b> Telegram Gateway Worker/);
  assert.match(wideHtml, /<b>Latency Target:<\/b> Under 250ms/);
});

test("stripMarkdownToPlain removes raw Markdown syntax cleanly", () => {
  const md = [
    "### Summary",
    "**Bold** and *italic* with `code` and ~~strike~~.",
    "Keep my_var_name unchanged.",
    "- Item one",
    "See [Docs](https://example.com/docs) and ![Pic](pic.png).",
    "```js",
    "console.log(1);",
    "```",
  ].join("\n");
  const plain = stripMarkdownToPlain(md);
  assert.doesNotMatch(plain, /^###/m);
  assert.doesNotMatch(plain, /\*\*|~~|```|`/);
  assert.ok(plain.includes("Summary"));
  assert.ok(plain.includes("Bold and italic with code and strike."));
  assert.ok(plain.includes("my_var_name"));
  assert.ok(plain.includes("• Item one"));
  assert.ok(plain.includes("Docs (https://example.com/docs)"));
  assert.ok(plain.includes("console.log(1);"));
});

test("splitTelegramMarkdown splits 10k+ answers safely without dropping content and reopens code fences", () => {
  const codeLines = Array.from({ length: 180 }, (_, i) => `const line_${i} = "value_${i}_abcdefghijklmnopqrstuvwxyz";`);
  const md = [
    "## Long Report",
    ...Array.from({ length: 60 }, (_, i) => `Paragraph ${i}: **important** note with a [link](https://example.com/${i}).`),
    "",
    "```typescript",
    ...codeLines,
    "```",
    "",
    "### Conclusion",
    "Final marker SENTINEL_END_OK.",
  ].join("\n\n");

  const chunks = splitTelegramMarkdown(md, 3500);
  assert.ok(chunks.length >= 3, `expected >=3 chunks, got ${chunks.length}`);

  for (const [idx, chunk] of chunks.entries()) {
    const html = markdownToTelegramHtml(chunk);
    const renderedLen = telegramRenderedLength(html);
    assert.ok(renderedLen <= 4096, `chunk ${idx} rendered length ${renderedLen} exceeds 4096`);
    // Every chunk must have balanced code fences
    const fenceCount = (chunk.match(/^```/gm) || []).length;
    assert.equal(fenceCount % 2, 0, `chunk ${idx} has unbalanced code fences (${fenceCount})`);
  }

  const combined = chunks.join("\n");
  assert.ok(combined.includes("Paragraph 0:"));
  assert.ok(combined.includes("Paragraph 59:"));
  assert.ok(combined.includes("line_0"));
  assert.ok(combined.includes("line_179"));
  assert.ok(combined.includes("SENTINEL_END_OK"));
});

test("formatTelegramCaption respects the 1024-char Telegram caption limit", () => {
  const short = formatTelegramCaption("**Hello** caption", "markdown");
  assert.equal(short.parseMode, "HTML");
  assert.equal(short.caption, "<b>Hello</b> caption");

  const huge = formatTelegramCaption("**Note:** " + "x".repeat(1500), "markdown");
  assert.ok(telegramRenderedLength(huge.caption) <= 1024);
  assert.ok(huge.plainFallback.length <= 1024);
});
