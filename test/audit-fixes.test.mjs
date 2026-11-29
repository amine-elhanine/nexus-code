import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { WorkspaceBackend } from "../dist-electron/agentcore/backend.js";
import { buildAnthropicRequestBody, createAnthropicClient } from "../dist-electron/agentcore/llm/anthropic.js";
import { createChatClient } from "../dist-electron/agentcore/llm/factory.js";
import { createOpenAICompatClient, isReasoningModel } from "../dist-electron/agentcore/llm/openai-compat.js";
import { createCodeIntelligenceTools } from "../dist-electron/code-tools.js";
import { planCommandSandbox, sandboxArgvPrefix, sandboxProfile } from "../dist-electron/os-sandbox.js";
import { classifyCommand } from "../dist-electron/permissions.js";
import { createSkillFilesTool } from "../dist-electron/skills-service.js";
import { calculateAgentUsage } from "../dist-electron/subagent-service.js";
import { readSessionTrajectory, TrajectoryLogger } from "../dist-electron/trajectory-service.js";
import { cleanTextForSpeech } from "../dist-electron/voice-service.js";
import { listSessionWorktrees } from "../dist-electron/worktree-service.js";

const execFileAsync = promisify(execFile);

function makeSseResponse(events) {
  const payload = events.map((e) => (typeof e === "string" ? e : `data: ${JSON.stringify(e)}\n\n`)).join("");
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("Audit fixes: factory + anthropic plumb defaultReasoningEffort & sum cache input tokens", async () => {
  const anthropicBody = buildAnthropicRequestBody(
    {
      model: "claude-sonnet-4-5",
      messages: [{ role: "user", content: "hi" }],
    },
    {
      apiKey: "test-key",
      model: "claude-sonnet-4-5",
      defaultReasoningEffort: "high",
    }
  );
  assert.ok(anthropicBody.thinking, "expected thinking config when defaultReasoningEffort='high'");
  assert.equal(anthropicBody.thinking.type, "enabled");

  const realFetch = globalThis.fetch;
  const capturedBodies = [];
  globalThis.fetch = async (_url, init) => {
    capturedBodies.push(JSON.parse(String(init?.body || "{}")));
    return makeSseResponse([
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 800,
            cache_creation_input_tokens: 200,
          },
        },
      })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "ok" },
      })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 15 },
      })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ]);
  };

  try {
    const anthropicViaFactory = await createChatClient(
      { id: "anthropic", provider: "anthropic", apiKey: "sk-ant-test" },
      "claude-sonnet-4-5",
      { reasoningEffort: "medium" }
    );
    const res = await anthropicViaFactory.complete({
      messages: [{ role: "user", content: "hello" }],
    });
    assert.ok(capturedBodies[0]?.thinking, "factory reasoningEffort should reach anthropic request body");
    assert.equal(res.usage?.inputTokens, 1100);
    assert.equal(res.usage?.cacheReadTokens, 800);
    assert.equal(res.usage?.cacheCreationTokens, 200);
    assert.equal(res.usage?.outputTokens, 15);
  } finally {
    globalThis.fetch = realFetch;
  }

  // Also test createAnthropicClient directly
  globalThis.fetch = async () =>
    makeSseResponse([
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: { usage: { input_tokens: 50, cache_read_input_tokens: 450 } },
      })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 5 },
      })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ]);
  try {
    const client = createAnthropicClient({ apiKey: "sk-ant-test", model: "claude-sonnet-4-5" });
    const res = await client.complete({ messages: [{ role: "user", content: "x" }] });
    assert.equal(res.usage?.inputTokens, 500);
    assert.equal(res.usage?.cacheReadTokens, 450);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Audit fixes: openai-compat reasoning models, prompt_cache_key & /responses reasoning round-trip", async () => {
  assert.equal(isReasoningModel("o3"), true);
  assert.equal(isReasoningModel("o4-mini"), true);
  assert.equal(isReasoningModel("gpt-5"), true);
  assert.equal(isReasoningModel("gpt-5.2-codex"), true);
  assert.equal(isReasoningModel("gpt-4o"), false);

  const realFetch = globalThis.fetch;
  const bodies = [];

  globalThis.fetch = async () =>
    makeSseResponse([
      {
        choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }],
      },
      {
        choices: [],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      },
      "data: [DONE]\n\n",
    ]);

  try {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      bodies.push({ url: String(url), body: JSON.parse(String(init?.body || "{}")) });
      return origFetch(url, init);
    };

    const chatClient = createOpenAICompatClient({
      providerId: "openai",
      label: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-5",
      protocol: "chat",
      defaultReasoningEffort: "high",
    });

    await chatClient.complete({
      messages: [{ role: "user", content: "solve" }],
      maxOutputTokens: 2048,
      temperature: 0.7,
    });

    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].body.temperature, undefined, "reasoning model must omit temperature on /chat/completions");
    assert.equal(bodies[0].body.max_completion_tokens, 2048);
    assert.equal(bodies[0].body.max_tokens, undefined);
    assert.equal(bodies[0].body.reasoning_effort, "high");
  } finally {
    globalThis.fetch = realFetch;
  }

  // /responses prompt_cache_key & encrypted/reasoning item round-trip
  bodies.length = 0;
  let callIdx = 0;
  globalThis.fetch = async (url, init) => {
    bodies.push({ url: String(url), body: JSON.parse(String(init?.body || "{}")) });
    callIdx++;
    if (callIdx === 1) {
      return makeSseResponse([
        `event: response.output_item.done\ndata: ${JSON.stringify({
          type: "response.output_item.done",
          item: {
            id: "rs_123",
            type: "reasoning",
            encrypted_content: "enc_abc",
            summary: [{ type: "summary_text", text: "thought" }],
          },
        })}\n\n`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({
          type: "response.output_text.delta",
          delta: "checking",
        })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            status: "completed",
            usage: { input_tokens: 100, output_tokens: 12 },
          },
        })}\n\n`,
      ]);
    }
    return makeSseResponse([
      `event: response.output_text.delta\ndata: ${JSON.stringify({
        type: "response.output_text.delta",
        delta: "final",
      })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: { status: "completed", usage: { input_tokens: 50, output_tokens: 4 } },
      })}\n\n`,
    ]);
  };

  try {
    const respClient = createOpenAICompatClient({
      providerId: "openai",
      label: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      model: "gpt-5",
      protocol: "responses",
    });

    const first = await respClient.complete({
      runId: "run_cache_42",
      messages: [{ role: "user", content: "step 1" }],
    });
    assert.equal(bodies[0].body.prompt_cache_key, "nexus:gpt-5:run_cache_42");
    assert.ok(Array.isArray(first.providerMeta?.openaiReasoningItems));
    assert.equal(first.providerMeta.openaiReasoningItems[0].id, "rs_123");

    await respClient.complete({
      runId: "run_cache_42",
      messages: [
        { role: "user", content: "step 1" },
        { role: "assistant", content: first.text, providerMeta: first.providerMeta },
        { role: "user", content: "step 2" },
      ],
    });
    const secondInput = bodies[1].body.input;
    assert.ok(
      secondInput.some((item) => item?.type === "reasoning" && item?.id === "rs_123" && item?.encrypted_content === "enc_abc"),
      "reasoning item should round-trip in /responses input"
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Audit fixes: calculateAgentUsage cache-aware pricing and modern models", () => {
  // claude-sonnet-4-5: in = $3/1M, out = $15/1M
  // inputTokens=1000 includes 800 cacheRead + 100 cacheCreation + 100 uncached
  // Cost = (100 * 3 + 800 * 3 * 0.1 + 100 * 3 * 1.25 + 500 * 15) / 1e6
  //      = (300 + 240 + 375 + 7500) / 1e6 = 0.008415 -> 0.0084 (.toFixed(4))
  const usage = calculateAgentUsage(1000, 500, "claude-sonnet-4-5", 800, 100);
  assert.equal(usage.estimatedCost, 0.0084);

  const gpt5Usage = calculateAgentUsage(1_000_000, 100_000, "gpt-5", 0, 0);
  assert.ok(gpt5Usage.estimatedCost > 0, "gpt-5 should have non-zero pricing");

  const gemUsage = calculateAgentUsage(1_000_000, 100_000, "gemini-2.5-pro", 0, 0);
  assert.ok(gemUsage.estimatedCost > 0, "gemini-2.5-pro should have non-zero pricing");
});

test("Audit fixes: WorkspaceBackend.resolvePath blocks symlink escapes & skill materializer blocks protected paths", async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-audit-sec-"));
  const ws = path.join(base, "ws");
  const outside = path.join(base, "outside");
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, "secret.txt"), "top-secret", "utf8");

  try {
    let symlinkCreated = false;
    try {
      await fs.symlink(outside, path.join(ws, "escape-link"), "dir");
      symlinkCreated = true;
    } catch (err) {
      if (err?.code === "EPERM" || err?.code === "EACCES") {
        t.diagnostic("Skipping symlink escape assertion on host without symlink privileges");
      } else {
        throw err;
      }
    }

    if (symlinkCreated) {
      const backend = new WorkspaceBackend({ rootDir: ws });
      assert.throws(() => backend.resolvePath("/escape-link/secret.txt"), /escapes workspace|symlink/i);
    }

    // Skill materializer should refuse .nexus/plugins, .git, and allow valid relative paths
    const skillDir = path.join(base, "skill-src");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: demo\ndescription: demo\n---\nbody\n", "utf8");
    const tool = createSkillFilesTool(
      [
        {
          name: "demo",
          description: "demo",
          path: path.join(skillDir, "SKILL.md"),
          source: "project",
          dirPath: skillDir,
          hasScripts: false,
          hasAssets: false,
        },
      ],
      ws
    );

    const r1 = await tool.execute({ skill: "demo", dest: ".nexus/plugins/hijack" });
    assert.match(String(r1), /blocked|protected|\.nexus/i);

    const r2 = await tool.execute({ skill: "demo", dest: ".git/hooks" });
    assert.match(String(r2), /blocked|protected|\.git/i);

    const r3 = await tool.execute({ skill: "demo", dest: "vendor/demo" });
    assert.match(String(r3), /vendor\/demo\/SKILL\.md/);
  } finally {
    await fs.rm(base, { recursive: true, force: true }).catch(() => {});
  }
});

test("Audit fixes: os-sandbox Seatbelt and bwrap hardening", () => {
  const autoProfile = sandboxProfile("/tmp/proj\"quote\\slash", "/tmp/t", "auto");
  assert.match(autoProfile, /\.aws/);
  assert.match(autoProfile, /\.kube/);
  assert.match(autoProfile, /\(allow network\*\)/);
  assert.ok(autoProfile.includes('"/tmp/proj\\"quote/slash"'), "must normalize slashes and escape quotes");

  const strictProfile = sandboxProfile("/tmp/proj", "/tmp/t", "strict");
  assert.match(strictProfile, /\(deny network\*\)/);
  assert.doesNotMatch(strictProfile, /\(allow network\*\)/);

  const linuxPlan = planCommandSandbox({
    projectRoot: "/tmp/proj",
    mode: "strict",
    platform: "linux",
    whichBwrap: () => true,
  });
  assert.equal(linuxPlan.kind, "linux-bwrap");
  const argv = sandboxArgvPrefix(linuxPlan);
  assert.ok(argv.includes("--die-with-parent"));
  assert.ok(argv.includes("--new-session"));
  assert.ok(argv.includes("--unshare-pid"));
  assert.ok(argv.includes("--unshare-net"));
});

test("Audit fixes: permissions unwraps subshells with policy, catches rm -r -f /, base64 pipe, and inline rmSync", () => {
  assert.equal(classifyCommand('sh -c "npm run secret-task"', { deny: ["npm run secret-task"] }), "deny");
  assert.equal(classifyCommand('pwsh -Command "npm run secret-task"', { deny: ["npm run secret-task"] }), "deny");
  assert.equal(classifyCommand("rm -r -f /"), "deny");
  assert.equal(classifyCommand("rm -rf /Users/alice"), "deny");
  assert.notEqual(classifyCommand("echo ZWNobyBoaQ== | base64 -d | sh"), "allow");
  assert.equal(classifyCommand(`node -e "require('fs').rmSync('dist', { recursive: true })"`), "ask");
});

test("Audit fixes: trajectory logger redacts secrets & tolerates bad JSONL lines", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-audit-traj-"));
  try {
    const logger = new TrajectoryLogger(dir, "sess_1");
    await logger.init();
    await logger.log({
      type: "tool_call",
      tool_calls: [{ name: "http", args: { token: "sk-proj-1234567890abcdef1234567890" } }],
      content: "Authorization: Bearer super_secret_token_999",
    });

    const transcriptFile = path.join(dir, ".nexus", "trajectories", "sess_1", "transcript.jsonl");
    const raw = await fs.readFile(transcriptFile, "utf8");
    assert.doesNotMatch(raw, /1234567890abcdef/);
    assert.doesNotMatch(raw, /super_secret_token_999/);

    await fs.appendFile(transcriptFile, "{corrupt json line\n", "utf8");
    const steps = await readSessionTrajectory(dir, "sess_1");
    assert.equal(steps.length, 1);
    assert.equal(steps[0].type, "tool_call");
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("Audit fixes: voice markdown cleanup preserves intra-word hyphens", () => {
  const out = cleanTextForSpeech("Use real-time end-to-end state-of-the-art telemetry.");
  assert.equal(out, "Use real-time end-to-end state-of-the-art telemetry.");
});

test("Audit fixes: worktree listSessionWorktrees handles CRLF git output & code-tools scoped grep_search", async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-audit-wt-"));
  try {
    await execFileAsync("git", ["init"], { cwd: repo });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repo });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repo });

    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.mkdir(path.join(repo, "docs"), { recursive: true });
    await fs.writeFile(path.join(repo, "src", "app.ts"), "export const magicNeedle = 'a[0]';\n", "utf8");
    await fs.writeFile(path.join(repo, "docs", "note.ts"), "export const magicNeedle = 'a[0]';\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });

    // Create a linked worktree under .nexus/worktrees with nexus/session-* branch naming
    const wtDir = path.join(repo, ".nexus", "worktrees", "session-crlf");
    await fs.mkdir(path.dirname(wtDir), { recursive: true });
    await execFileAsync("git", ["worktree", "add", "-b", "nexus/session-crlf", wtDir], { cwd: repo });

    const worktrees = await listSessionWorktrees(repo);
    assert.ok(worktrees.some((w) => w.sessionId === "crlf"), "expected session-crlf worktree to be detected");

    // Verify grep_search respects pathPrefix and escapes regex literals when isRegex=false
    const tools = createCodeIntelligenceTools(repo, { readOnly: true });
    const grepTool = tools.find((t) => t.name === "grep_search");
    assert.ok(grepTool, "expected grep_search tool");

    const scopedRes = String(await grepTool.execute({ query: "magicNeedle", pathPrefix: "src" }));
    assert.match(scopedRes, /app\.ts/);
    assert.doesNotMatch(scopedRes, /note\.ts/);

    const escapedRes = String(await grepTool.execute({ query: "a[0]", isRegex: false }));
    assert.match(escapedRes, /app\.ts/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true }).catch(() => {});
  }
});
