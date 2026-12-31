import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import JSZip from "jszip";
import { READ_ONLY_TOOLS, runAgentLoop } from "../dist-electron/agentcore/loop.js";
import { tool } from "../dist-electron/agentcore/tools.js";
import { userMsg } from "../dist-electron/agentcore/messages.js";
import { HOME_RESEARCH_MAX_CONCURRENT, createHomeResearchTool } from "../dist-electron/home-research-agent.js";
import { webSearchWithFallback, parseBingRssResponse, parseWikipediaSearchResponse, clearWebSearchCacheForTesting } from "../dist-electron/websearch-tool.js";
import { encodeMultilineWindowsCommand } from "../dist-electron/command-service.js";
import { createWebFetchTool, clearWebFetchCacheForTesting } from "../dist-electron/web-fetch-tool.js";
import { inspectDeliverable, clearDeliverableInspectionCacheForTesting } from "../dist-electron/deliverable-inspect.js";
import { loopPreventionMiddleware } from "../dist-electron/loop-prevention.js";
import { buildSystemPrompt } from "../dist-electron/agent-prompt.js";
import { z } from "zod";

let passed = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`PASS: ${name}`);
    })
    .catch((err) => {
      console.error(`FAIL: ${name}`);
      console.error(err);
      process.exitCode = 1;
    });
}

// 1. READ_ONLY_TOOLS includes "research" and createHomeResearchTool allows up to 3 concurrent delegations
await check("READ_ONLY_TOOLS includes research & 3 concurrent home research delegations succeed", async () => {
  assert.equal(READ_ONLY_TOOLS.has("research"), true);
  assert.equal(HOME_RESEARCH_MAX_CONCURRENT, 3);

  let inFlight = 0;
  let peakInFlight = 0;
  const mockClient = {
    providerId: "openai",
    label: "mock",
    model: "mock-model",
    async *stream() {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 40));
      inFlight--;
      yield { type: "done", text: "concise findings", toolCalls: [], stopReason: "stop" };
    },
    async complete() {
      return { text: "concise findings", toolCalls: [], stopReason: "stop" };
    },
  };

  const researchTool = createHomeResearchTool({
    projectRoot: process.cwd(),
    provider: { id: "openai", label: "Mock", type: "openai", baseUrl: "", apiKey: "k", models: ["mock-model"], enabled: true },
    modelName: "mock-model",
    researchTools: [],
    clientOverride: mockClient,
  });

  const p1 = researchTool.execute({ question: "Question 1" });
  const p2 = researchTool.execute({ question: "Question 2" });
  const p3 = researchTool.execute({ question: "Question 3" });
  const r4 = await researchTool.execute({ question: "Question 4 exceeds cap" });

  assert.match(r4, /too many concurrent research delegations/i);
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.match(r1, /concise findings/);
  assert.match(r2, /concise findings/);
  assert.match(r3, /concise findings/);
  assert.equal(peakInFlight, 3);
});

// 2. runAgentLoop caps inLoopContinuations at 3 total even when tool calls occur between nudges
await check("runAgentLoop inLoopContinuations stays capped across interleaved tool calls", async () => {
  let stepIdx = 0;
  let shouldContinueCalls = 0;
  const noopTool = tool(async () => "ok", {
    name: "read_file",
    description: "mock read",
    schema: z.object({ path: z.string() }),
  });
  const mockClient = {
    providerId: "openai",
    label: "mock",
    model: "mock-model",
    async *stream() {
      stepIdx++;
      if (stepIdx === 3) {
        // Interleave a tool call after 2 continuations — previously this reset inLoopContinuations to 0.
        yield {
          type: "done",
          text: "",
          toolCalls: [{ id: "t1", name: "read_file", args: { path: "a.txt" } }],
          stopReason: "tool",
        };
        return;
      }
      yield { type: "done", text: `draft-${stepIdx}`, toolCalls: [], stopReason: "stop" };
    },
    async complete() {
      return { text: "ok", toolCalls: [], stopReason: "stop" };
    },
  };

  const gen = runAgentLoop({
    client: mockClient,
    system: "sys",
    messages: [userMsg("go")],
    tools: [noopTool],
    stepBudget: 12,
    shouldContinue: () => {
      shouldContinueCalls++;
      return `Nudge #${shouldContinueCalls}`;
    },
  });
  let result;
  for (;;) {
    const next = await gen.next();
    if (next.done) {
      result = next.value;
      break;
    }
  }

  assert.equal(shouldContinueCalls, 3);
  assert.equal(result.answer, "draft-5");
});

// 3. webSearchWithFallback caches hits (5 min) and cools down failing backends (2 min)
await check("webSearchWithFallback caches search results & skips cooling-down failing backends", async () => {
  clearWebSearchCacheForTesting();
  const realFetch = globalThis.fetch;
  let tavilyCalls = 0;
  let searxCalls = 0;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("api.tavily.com")) {
      tavilyCalls++;
      return new Response("upstream error", { status: 500 });
    }
    if (u.includes("searx.local")) {
      searxCalls++;
      return new Response(
        JSON.stringify({
          results: [{ title: "Cached Hit", url: "https://example.com/a", content: "snippet" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  try {
    const cfg = { backend: "auto", tavilyKey: "tv-key", searxngBaseUrl: "https://searx.local" };
    const first = await webSearchWithFallback("nexus latency", 5, null, cfg);
    assert.equal(first.backend, "searxng");
    assert.equal(first.results.length, 1);
    assert.equal(tavilyCalls, 1);
    assert.equal(searxCalls, 1);

    // Identical query hits 5-minute result cache without hitting network.
    const cached = await webSearchWithFallback("nexus latency", 5, null, cfg);
    assert.equal(cached.results[0].title, "Cached Hit");
    assert.equal(tavilyCalls, 1);
    assert.equal(searxCalls, 1);

    // Different query skips Tavily completely during its 2-minute failure cooldown.
    const second = await webSearchWithFallback("different query", 5, null, cfg);
    assert.equal(second.backend, "searxng");
    assert.equal(tavilyCalls, 1, "Tavily should be skipped during cooldown");
    assert.equal(searxCalls, 2);
  } finally {
    globalThis.fetch = realFetch;
    clearWebSearchCacheForTesting();
  }
});

// 4. createWebFetchTool caches public fetched pages within TTL and bypasses cache for loopback
await check("createWebFetchTool caches public markdown responses and bypasses loopback", async () => {
  clearWebFetchCacheForTesting();
  let publicHits = 0;
  const html = "<html><head><title>Perf Doc</title></head><body><h1>Fast Page</h1><p>This article explains parallel batching and caching improvements in detail for reliable tests.</p></body></html>";
  const publicTool = createWebFetchTool({
    assertUrl: async () => {},
    fetchImpl: async () => {
      publicHits++;
      return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  const pub1 = await publicTool.execute({ url: "https://docs.example.test/article" });
  const pub2 = await publicTool.execute({ url: "https://docs.example.test/article" });
  assert.match(pub1, /Fast Page/);
  assert.equal(pub2, pub1);
  assert.equal(publicHits, 1, "Public pages should be cached within TTL");

  let serverHits = 0;
  const server = http.createServer((_req, res) => {
    serverHits++;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/article`;
  try {
    const fetchTool = createWebFetchTool();
    const out1 = await fetchTool.execute({ url });
    const out2 = await fetchTool.execute({ url });
    assert.match(out1, /Fast Page/);
    assert.equal(out2, out1);
    assert.equal(serverHits, 2, "Loopback URLs must bypass fetch cache");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    clearWebFetchCacheForTesting();
  }
});

// 5. inspectDeliverable extracts XLSX textSample and caches unchanged (mtimeMs, size)
await check("inspectDeliverable populates XLSX textSample and reuses mtime/size cache", async () => {
  clearDeliverableInspectionCacheForTesting();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-xlsx-inspect-"));
  try {
    const zip = new JSZip();
    zip.file(
      "xl/workbook.xml",
      `<workbook><sheets><sheet name="Forecast" sheetId="1" r:id="rId1"/></sheets></workbook>`
    );
    zip.file(
      "xl/sharedStrings.xml",
      `<sst><si><t>Quantum Revenue Forecast</t></si><si><t>Q1</t></si><si><t>Q2</t></si><si><t>Q3</t></si><si><t>Q4</t></si></sst>`
    );
    zip.file(
      "xl/worksheets/sheet1.xml",
      `<worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c></row>
        <row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>120</v></c></row>
        <row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3"><v>140</v></c></row>
        <row r="4"><c r="A4" t="s"><v>3</v></c><c r="B4"><v>165</v></c></row>
        <row r="5"><c r="A5" t="s"><v>4</v></c><c r="B5"><v>190</v></c></row>
      </sheetData></worksheet>`
    );
    const xlsxBuf = await zip.generateAsync({ type: "nodebuffer" });
    await fs.writeFile(path.join(tmpDir, "budget.xlsx"), xlsxBuf);

    const res1 = await inspectDeliverable(tmpDir, "budget.xlsx", "Create a Quantum Revenue Forecast spreadsheet");
    assert.equal(res1.ok, true);
    assert.equal(res1.metrics.kind, "xlsx");
    assert.match(res1.metrics.textSample, /Forecast/);
    assert.match(res1.metrics.textSample, /Quantum Revenue Forecast/);

    const res2 = await inspectDeliverable(tmpDir, "budget.xlsx", "Create a Quantum Revenue Forecast spreadsheet");
    assert.deepEqual(res2, res1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    clearDeliverableInspectionCacheForTesting();
  }
});

// 6. loopPreventionMiddleware treats create_deliverable as a modifying tool
await check("loopPreventionMiddleware treats create_deliverable as modifying for deliverable guard", async () => {
  const mw = loopPreventionMiddleware({
    general: true,
    outputRequired: true,
    checkDeliverableReady: async () => ({
      ready: true,
      files: ["report.docx"],
      summary: "3 paragraphs, ~400 words",
    }),
  });

  let blockedByDeliverableReady = false;
  for (let i = 1; i <= 3; i++) {
    const out = await mw.wrapToolCall(
      {
        call: { id: `cd${i}`, name: "create_deliverable", args: { path: `report_${i}.docx` } },
        tool: { name: "create_deliverable" },
        toolCallId: `cd${i}`,
      },
      async () => ({ content: "created", isError: false })
    );
    if (typeof out?.content === "string" && /DELIVERABLE ALREADY VERIFIED/.test(out.content)) {
      blockedByDeliverableReady = true;
    }
  }
  assert.equal(blockedByDeliverableReady, true);
});

// 7. Home system prompt guides parallel batching, fetch_url first, bespoke pptxgenjs for presentations, and create_deliverable for docs/compact
await check("buildSystemPrompt Home mode routes docs to create_deliverable and non-compact pptx to bespoke pptxgenjs", () => {
  const prompt = buildSystemPrompt(
    "auto",
    process.cwd(),
    "OpenAI",
    "gpt-5-mini",
    { identity: [], preferences: [], facts: [], lessons: [] },
    "",
    "complex",
    false,
    "general",
    "",
    { expectsOutput: true, needsResearch: true, expectedFormats: ["pptx"] },
    "",
    "",
    "",
    false,
    { request: "Create a presentation about fusion energy" }
  );
  assert.match(prompt, /batch independent read-only tool calls/i);
  assert.match(prompt, /fetch_url.*first/i);
  assert.match(prompt, /call `create_deliverable` directly/i);
  assert.match(prompt, /bespoke `pptxgenjs` generator script/i);
  assert.match(prompt, /Presentation craft/i);

  const compactPptxPrompt = buildSystemPrompt(
    "auto",
    process.cwd(),
    "Ollama",
    "qwen2.5:7b",
    { identity: [], preferences: [], facts: [], lessons: [] },
    "",
    "complex",
    false,
    "general",
    "",
    { expectsOutput: true, needsResearch: true, expectedFormats: ["pptx"] },
    "",
    "",
    "",
    false,
    { request: "Create a presentation about fusion energy", compact: true }
  );
  assert.match(compactPptxPrompt, /call `create_deliverable` directly/i);
  assert.doesNotMatch(compactPptxPrompt, /Presentation craft/i);
});

// 8. webSearchWithFallback fails over from DDG HTTP 202 to Bing RSS / Wikipedia & cools down DDG
await check("webSearchWithFallback fails over from DDG 202 to Bing RSS and parses Bing/Wikipedia responses", async () => {
  clearWebSearchCacheForTesting();
  const parsedBing = parseBingRssResponse(
    `<rss><channel><item><title><![CDATA[NVIDIA Q3 FY27 Earnings]]></title><link>https://nvidianews.nvidia.com/q3</link><description><![CDATA[Revenue hit <b>$115.8B</b>.]]></description></item></channel></rss>`,
    5
  );
  assert.equal(parsedBing.length, 1);
  assert.equal(parsedBing[0].url, "https://nvidianews.nvidia.com/q3");
  assert.match(parsedBing[0].snippet, /\$115\.8B/);

  const parsedWiki = parseWikipediaSearchResponse(
    { query: { search: [{ title: "Nvidia Corporation", snippet: "American <span>technology</span> company" }] } },
    5
  );
  assert.equal(parsedWiki[0].url, "https://en.wikipedia.org/wiki/Nvidia_Corporation");

  const realFetch = globalThis.fetch;
  let ddgCalls = 0;
  let bingCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("lite.duckduckgo.com")) {
      ddgCalls++;
      return new Response("bot challenge", { status: 202 });
    }
    if (u.includes("bing.com/search?format=rss")) {
      bingCalls++;
      return new Response(
        `<rss><channel><item><title>Blackwell Architecture</title><link>https://www.nvidia.com/blackwell</link><description>GPU architecture</description></item></channel></rss>`,
        { status: 200, headers: { "content-type": "application/xml" } }
      );
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };
  try {
    const r1 = await webSearchWithFallback("nvidia blackwell", 5, null, { backend: "auto" });
    assert.equal(r1.backend, "bing-rss");
    assert.equal(r1.results[0].url, "https://www.nvidia.com/blackwell");
    assert.equal(ddgCalls, 1);
    assert.equal(bingCalls, 1);

    // Subsequent query skips DDG during 5-min cooldown.
    const r2 = await webSearchWithFallback("nvidia rubin", 5, null, { backend: "auto" });
    assert.equal(r2.backend, "bing-rss");
    assert.equal(ddgCalls, 1, "DDG should stay cooled down after 202");
    assert.equal(bingCalls, 2);
  } finally {
    globalThis.fetch = realFetch;
    clearWebSearchCacheForTesting();
  }
});

// 9. encodeMultilineWindowsCommand rewrites multiline python -c and node -e safely
await check("encodeMultilineWindowsCommand encodes multiline python -c / node -e and ignores single-line commands", () => {
  assert.equal(encodeMultilineWindowsCommand('python -c "print(1)"'), null);

  const pyEncoded = encodeMultilineWindowsCommand('python -c "\nimport sys\nprint(2+2)\n"');
  assert.ok(pyEncoded);
  assert.match(pyEncoded, /^python -c "import base64; exec\(base64\.b64decode\('[A-Za-z0-9+/=]+'\)\.decode\('utf-8'\)\)"$/);
  assert.ok(!/[\r\n]/.test(pyEncoded));

  const nodeEncoded = encodeMultilineWindowsCommand("node -e '\nconst a = 3;\nconsole.log(a * 4);\n'");
  assert.ok(nodeEncoded);
  assert.match(nodeEncoded, /^node -e "eval\(Buffer\.from\('[A-Za-z0-9+/=]+','base64'\)\.toString\('utf8'\)\)"$/);
  assert.ok(!/[\r\n]/.test(nodeEncoded));
});

if (!process.exitCode) {
  console.log(`\nAll ${passed} Home latency optimization tests passed.`);
}
