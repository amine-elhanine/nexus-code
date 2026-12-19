import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirScratch } from "./helpers/scratch.mjs";

const execFileAsync = promisify(execFile);

const { createWebFetchTool, htmlToCleanMarkdown } = await import("../dist-electron/web-fetch-tool.js");
const { createBackgroundTools } = await import("../dist-electron/agent/background-jobs.js");
const { createCodeIntelligenceTools, pickRuntimeCodeTools } = await import("../dist-electron/code-tools.js");
const { createEditTools, createViewImageTool } = await import("../dist-electron/edit-tools.js");
const { runAgentLoop } = await import("../dist-electron/agentcore/loop.js");
const { userMsg } = await import("../dist-electron/agentcore/messages.js");

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("htmlToCleanMarkdown strips chrome and renders semantic Markdown cleanly", () => {
  const html = `
    <html>
      <head><title>Nexus Docs &amp; Guide</title><style>.x{color:red}</style></head>
      <body>
        <nav><a href="/nav">Menu</a></nav>
        <article>
          <h1>Main Heading</h1>
          <p>Read the <a href="https://example.com/docs">API guide</a> carefully.</p>
          <ul><li>Fast fetch</li><li>Clean output</li></ul>
          <pre><code>npm run check</code></pre>
        </article>
        <footer>Copyright 2026</footer>
        <script>alert("xss")</script>
      </body>
    </html>
  `;
  const { title, markdown } = htmlToCleanMarkdown(html);
  assert.equal(title, "Nexus Docs & Guide");
  assert.match(markdown, /^# Main Heading/m);
  assert.match(markdown, /\[API guide\]\(https:\/\/example\.com\/docs\)/);
  assert.match(markdown, /- Fast fetch/);
  assert.match(markdown, /npm run check/);
  assert.doesNotMatch(markdown, /Menu|Copyright|alert|color:red/);
});

test("fetch_url extracts local test server HTML as Markdown and blocks private SSRF IPs", async () => {
  const fetchTool = createWebFetchTool();
  const ssrfBlocked = await fetchTool.execute({ url: "http://169.254.169.254/latest/meta-data" });
  assert.match(String(ssrfBlocked), /Failed to fetch|private|refused|blocked/i);

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<html><head><title>Article Title</title></head><body><main><h2>Release Notes</h2><p>Version 2.0 shipped.</p></main></body></html>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const out = await fetchTool.execute({ url: `http://127.0.0.1:${port}/post` });
    assert.match(String(out), /Title: Article Title/);
    assert.match(String(out), /## Release Notes/);
    assert.match(String(out), /Version 2\.0 shipped\./);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("stop_background_job terminates a running background process cleanly", async () => {
  const scratch = await mkdirScratch("nexus-bg-stop-");
  try {
    const [runBackground, jobStatus, stopBackground] = createBackgroundTools({
      projectRoot: scratch,
      runId: "test-bg-stop-run",
      requireApproval: false,
    });
    const started = await runBackground.execute({
      command: `node -e "setTimeout(() => console.log('done'), 20000)"`,
    });
    assert.match(String(started), /Background job bg_1 started/);

    const statusBefore = await jobStatus.execute({ jobId: "bg_1" });
    assert.match(String(statusBefore), /still running/);

    const stopped = await stopBackground.execute({ jobId: "bg_1" });
    assert.match(String(stopped), /Stopped background job bg_1/);

    const statusAfter = await jobStatus.execute({ jobId: "bg_1" });
    assert.match(String(statusAfter), /stopped by agent/);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test("createCodeIntelligenceTools exposes get_symbol_outline and git_status_diff in readOnly mode", async () => {
  const scratch = await mkdirScratch("nexus-code-tools-");
  try {
    await fs.writeFile(path.join(scratch, "demo.ts"), "export function greetUser(name: string) {\n  return `Hi ${name}`;\n}\n", "utf8");
    await execFileAsync("git", ["init"], { cwd: scratch });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: scratch });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: scratch });
    await execFileAsync("git", ["add", "demo.ts"], { cwd: scratch });
    await execFileAsync("git", ["commit", "-m", "initial commit"], { cwd: scratch });
    await fs.appendFile(path.join(scratch, "demo.ts"), "\nexport const VERSION = 2;\n", "utf8");

    const roTools = createCodeIntelligenceTools(scratch, { readOnly: true });
    const names = roTools.map((t) => t.name);
    assert.ok(names.includes("get_symbol_outline"));
    assert.ok(names.includes("git_status_diff"));
    assert.ok(!names.includes("lsp_rename"));

    const corePicked = pickRuntimeCodeTools(roTools, "simple").map((t) => t.name);
    assert.ok(corePicked.includes("get_symbol_outline"));
    assert.ok(corePicked.includes("git_status_diff"));

    const outlineTool = roTools.find((t) => t.name === "get_symbol_outline");
    const outline = await outlineTool.execute({ filePath: "demo.ts" });
    assert.match(String(outline), /greetUser/);

    const gitTool = roTools.find((t) => t.name === "git_status_diff");
    const statusOut = await gitTool.execute({ action: "status" });
    assert.match(String(statusOut), /demo\.ts/);
    const diffOut = await gitTool.execute({ action: "diff", filePath: "demo.ts" });
    assert.match(String(diffOut), /VERSION = 2/);
    const logOut = await gitTool.execute({ action: "log", maxEntries: 5 });
    assert.match(String(logOut), /initial commit/);

    const escaped = await gitTool.execute({ action: "diff", filePath: "../../outside.txt" });
    assert.match(String(escaped), /git_status_diff unavailable|escapes|outside/i);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test("view_image loads workspace images and runAgentLoop injects multimodal userMsg cleanly", async () => {
  const scratch = await mkdirScratch("nexus-view-image-");
  try {
    const imgPath = path.join(scratch, "preview.png");
    await fs.writeFile(imgPath, Buffer.from(TINY_PNG_BASE64, "base64"));

    const pendingImages = [];
    const viewTool = createViewImageTool(scratch, (img) => pendingImages.push(img));

    const badExt = path.join(scratch, "notes.txt");
    await fs.writeFile(badExt, "hello", "utf8");
    const rejectedExt = await viewTool.execute({ file_path: "notes.txt" });
    assert.match(String(rejectedExt), /Unsupported image extension/);

    let callTurn = 0;
    let sawImageOnSecondTurn = false;
    let answer = "";

    const mockClient = {
      providerId: "mock",
      label: "Mock",
      model: "mock-vision",
      async *stream({ messages }) {
        callTurn++;
        if (callTurn === 1) {
          yield {
            type: "done",
            text: "",
            toolCalls: [{ id: "tc_1", name: "view_image", args: { file_path: "preview.png" } }],
            stopReason: "tool",
          };
          return;
        }
        sawImageOnSecondTurn = messages.some(
          (m) =>
            m.role === "user" &&
            Array.isArray(m.content) &&
            m.content.some((blk) => blk.type === "image" && String(blk.url).startsWith("data:image/png;base64,"))
        );
        yield { type: "text", delta: "Image looks crisp." };
        yield { type: "done", text: "Image looks crisp.", toolCalls: [], stopReason: "stop" };
      },
      async complete() {
        return { text: "", toolCalls: [], stopReason: "stop" };
      },
    };

    for await (const _ev of runAgentLoop({
      client: mockClient,
      messages: [userMsg("Inspect preview.png")],
      tools: [viewTool],
      consumePendingImages: () => pendingImages.splice(0, pendingImages.length),
      onEvent: (ev) => {
        if (ev.type === "done") answer = ev.answer;
      },
    })) {
      // drained via onEvent
    }

    assert.equal(callTurn, 2);
    assert.equal(sawImageOnSecondTurn, true);
    assert.equal(answer, "Image looks crisp.");
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test("view_image supports file_paths batching and runAgentLoop evicts stale image payloads after turn 2", async () => {
  const scratch = await mkdirScratch("nexus-view-image-evict-");
  try {
    await fs.writeFile(path.join(scratch, "grid-1.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
    await fs.writeFile(path.join(scratch, "grid-2.png"), Buffer.from(TINY_PNG_BASE64, "base64"));

    const pendingImages = [];
    const viewTool = createViewImageTool(scratch, (img) => pendingImages.push(img));
    const noopTool = createEditTools(scratch, {})[0];
    let callTurn = 0;
    let turn2ImageCount = 0;
    let turn3ImageCount = 0;

    const countImagesInMessages = (msgs) =>
      msgs.reduce((sum, m) => {
        if (!Array.isArray(m?.content)) return sum;
        return sum + m.content.filter((blk) => blk?.type === "image" || blk?.type === "image_url").length;
      }, 0);

    const mockClient = {
      providerId: "mock",
      label: "Mock",
      model: "mock-vision",
      async *stream({ messages }) {
        callTurn++;
        if (callTurn === 1) {
          yield {
            type: "done",
            text: "",
            toolCalls: [{ id: "tc_batch", name: "view_image", args: { file_paths: ["grid-1.png", "grid-2.png"] } }],
            stopReason: "tool",
          };
          return;
        }
        if (callTurn === 2) {
          turn2ImageCount = countImagesInMessages(messages);
          yield {
            type: "done",
            text: "",
            toolCalls: [{ id: "tc_next", name: noopTool.name, args: { file_path: "note.txt", content: "checked" } }],
            stopReason: "tool",
          };
          return;
        }
        turn3ImageCount = countImagesInMessages(messages);
        yield { type: "done", text: "Done after visual check.", toolCalls: [], stopReason: "stop" };
      },
      async complete() {
        return { text: "", toolCalls: [], stopReason: "stop" };
      },
    };

    for await (const _ev of runAgentLoop({
      client: mockClient,
      messages: [userMsg("Inspect both grids")],
      tools: [viewTool, noopTool],
      consumePendingImages: () => pendingImages.splice(0, pendingImages.length),
    })) {
      // drain
    }

    assert.equal(callTurn, 3);
    assert.equal(turn2ImageCount, 2, "turn 2 must see both batched images");
    assert.equal(turn3ImageCount, 0, "turn 3 must evict stale image payloads once turn 2 responded");
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test("import_attached_image and import_attachment enforce beforeEdit gate before writing", async () => {
  const scratch = await mkdirScratch("nexus-import-gate-");
  try {
    const imgUrl = `data:image/png;base64,${TINY_PNG_BASE64}`;
    const docUrl = `data:text/plain;base64,${Buffer.from("hello").toString("base64")}`;
    const tools = createEditTools(scratch, {
      attachedImages: [imgUrl],
      attachedFiles: [docUrl],
      beforeEdit: async ({ tool }) => `Denied ${tool}`,
    });
    const importImg = tools.find((t) => t.name === "import_attached_image");
    const importFile = tools.find((t) => t.name === "import_attachment");
    assert.ok(importImg && importFile);

    const imgRes = await importImg.execute({ index: 0, targetPath: "out.png" });
    assert.match(String(imgRes), /Denied import_attached_image/);
    await assert.rejects(() => fs.access(path.join(scratch, "out.png")));

    const fileRes = await importFile.execute({ index: 0, targetPath: "doc.txt" });
    assert.match(String(fileRes), /Denied import_attachment/);
    await assert.rejects(() => fs.access(path.join(scratch, "doc.txt")));
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test("runAgentLoop runs newly added read-only tools (fetch_url, git_status_diff) in parallel", async () => {
  let active = 0;
  let peak = 0;
  const makeRoTool = (name) => ({
    name,
    description: name,
    parameters: { type: "object", properties: {} },
    execute: async () => {
      active++;
      if (active > peak) peak = active;
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return `${name}-ok`;
    },
  });

  let turn = 0;
  const client = {
    providerId: "mock",
    label: "Mock",
    model: "mock",
    async *stream() {
      turn++;
      if (turn === 1) {
        yield {
          type: "done",
          text: "",
          toolCalls: [
            { id: "c1", name: "fetch_url", args: {} },
            { id: "c2", name: "git_status_diff", args: {} },
          ],
          stopReason: "tool",
        };
        return;
      }
      yield { type: "done", text: "done", toolCalls: [], stopReason: "stop" };
    },
    async complete() {
      return { text: "", toolCalls: [], stopReason: "stop" };
    },
  };

  for await (const _ev of runAgentLoop({
    client,
    messages: [userMsg("check web and git")],
    tools: [makeRoTool("fetch_url"), makeRoTool("git_status_diff")],
  })) {
    // drained
  }
  assert.equal(peak, 2);
});
