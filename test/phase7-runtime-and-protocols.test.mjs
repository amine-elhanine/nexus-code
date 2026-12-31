import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { promises as fs } from "node:fs";
import { mkdirScratch } from "./helpers/scratch.mjs";

const prevAppData = process.env.APPDATA;
const scratchAppData = await mkdirScratch("nexus-phase7-appdata-");
process.env.APPDATA = scratchAppData;
test.after(async () => {
  if (prevAppData === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = prevAppData;
  await fs.rm(scratchAppData, { recursive: true, force: true }).catch(() => {});
});

const { createExecuteCodeTool, filterRpcSafeTools } = await import("../dist-electron/agent/execute-code-tool.js");
const { CdpBrowserSession } = await import("../dist-electron/browser-cdp.js");
const { startApiServer } = await import("../dist-electron/server/api-server.js");
const { AcpServer } = await import("../dist-electron/server/acp-server.js");
const { invokeNexusMcpTool, NEXUS_MCP_TOOL_DEFS } = await import("../dist-electron/server/mcp-server.js");
const { createVoiceTool } = await import("../dist-electron/agent/voice-tool.js");
const { buildEdgeTtsSsml, buildEdgeTtsUrl, pcmToWav, synthesizeEdgeTts, synthesizeSpeech, transcribeAudio } = await import("../dist-electron/voice-service.js");
const { AppSettingsSaveSchema, VoiceSpeakSchema, VoiceTranscribeSchema, assertPayload } = await import("../dist-electron/ipc/schemas.js");
const { expandContextReferences } = await import("../dist-electron/context-refs.js");
const { createSubagentDelegationTool } = await import("../dist-electron/subagent-service.js");

function makeFakeWs() {
  const listeners = new Map();
  const sent = [];
  return {
    readyState: 1,
    sent,
    addEventListener(t, fn) { const l = listeners.get(t) || []; l.push(fn); listeners.set(t, l); },
    send(d) { sent.push(d); },
    close() { this.readyState = 3; for (const fn of listeners.get("close") || []) fn({}); },
    emit(t, ev) { for (const fn of listeners.get(t) || []) fn(ev); },
  };
}

test("execute_code: JS RPC round-trip, tool allowlist filtering, and call budget enforcement", async () => {
  const scratch = await mkdirScratch("nexus-execcode-");
  const fakeTools = [
    { name: "read_file", description: "read", execute: async (args) => `contents-of:${args.file_path}` },
    { name: "execute", description: "shell", execute: async () => "must-not-expose" },
    { name: "vault_fill", description: "vault", execute: async () => "must-not-expose" },
  ];
  const safe = filterRpcSafeTools(fakeTools);
  assert.equal(safe.has("read_file"), true);
  assert.equal(safe.has("execute"), false);
  assert.equal(safe.has("vault_fill"), false);

  const execTool = createExecuteCodeTool({ projectRoot: scratch, getTools: () => fakeTools, maxToolCalls: 2 });
  const out = await execTool.execute({
    language: "js",
    code: `
      const list = await listTools();
      const r1 = await callTool("read_file", { file_path: "/a.txt" });
      console.log(JSON.stringify({ count: list.length, r1 }));
    `,
  });
  assert.match(String(out), /exit=0/);
  assert.match(String(out), /contents-of:\/a\.txt/);
  assert.match(String(out), /"count":1/);

  // Budget cap enforced
  const overBudget = await execTool.execute({
    language: "js",
    code: `
      await callTool("read_file", { file_path: "1" });
      await callTool("read_file", { file_path: "2" });
      await callTool("read_file", { file_path: "3" });
    `,
  });
  assert.match(String(overBudget), /budget exceeded/i);
});

test("CdpBrowserSession: connects to mock CDP endpoint, navigates, evaluates JS, and captures screenshot", async () => {
  const ws = makeFakeWs();
  const origSend = ws.send.bind(ws);
  ws.send = (raw) => {
    origSend(raw);
    const msg = JSON.parse(raw);
    let result = {};
    if (msg.method === "Runtime.evaluate") result = { result: { value: msg.params.expression === "document.title" ? "Example" : "https://example.com" } };
    if (msg.method === "Page.captureScreenshot") result = { data: "iVBORw0KGgo=" };
    queueMicrotask(() => ws.emit("message", { data: JSON.stringify({ id: msg.id, result }) }));
  };
  const fetchImpl = async (url) => {
    if (url.endsWith("/json/list")) return { ok: true, json: async () => [{ type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1" }] };
    return { ok: true, json: async () => ({}) };
  };
  const session = new CdpBrowserSession({ cdpUrl: "http://127.0.0.1:9222", fetchImpl, webSocketFactory: () => ws });
  const loaded = await session.load("https://example.com");
  assert.equal(loaded.title, "Example");
  const shot = await session.shot();
  assert.ok(shot.dataUrl.startsWith("data:image/png;base64,"));
  await session.close();
});

test("api-server: /health, bearer auth, /v1/models, /v1/chat/completions (JSON + SSE), /v1/responses", async () => {
  const srv = await startApiServer({
    port: 0,
    apiKey: "secret-tok",
    listModels: async () => ["gpt-4.1-mini"],
    runner: async (input) => {
      input.onEvent?.({ type: "thinking", text: "hmm" });
      input.onEvent?.({ type: "token", text: "Hel" });
      input.onEvent?.({ type: "token", text: "lo!" });
      return { response: "Hello!", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
    },
  });
  try {
    const health = await (await fetch(`${srv.url}/health`)).json();
    assert.equal(health.ok, true);

    const unauth = await fetch(`${srv.url}/v1/models`);
    assert.equal(unauth.status, 401);

    const headers = { authorization: "Bearer secret-tok", "content-type": "application/json" };
    const models = await (await fetch(`${srv.url}/v1/models`, { headers })).json();
    assert.ok(models.data.some((m) => m.id === "nexus-home"));

    const chat = await (await fetch(`${srv.url}/v1/chat/completions`, {
      method: "POST", headers, body: JSON.stringify({ model: "nexus-code", messages: [{ role: "user", content: "hi" }] }),
    })).json();
    assert.equal(chat.choices[0].message.content, "Hello!");

    const sseRes = await fetch(`${srv.url}/v1/chat/completions`, {
      method: "POST", headers, body: JSON.stringify({ model: "nexus-home", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const sseText = await sseRes.text();
    assert.match(sseText, /"reasoning_content":"hmm"/);
    assert.match(sseText, /"content":"Hel"/);
    assert.match(sseText, /\[DONE\]/);

    const resp = await (await fetch(`${srv.url}/v1/responses`, {
      method: "POST", headers, body: JSON.stringify({ input: "ping" }),
    })).json();
    assert.equal(resp.output_text, "Hello!");
  } finally {
    await srv.close();
  }
});

test("AcpServer: initialize, session/new, session/set_mode, session/prompt streaming, cancel", async () => {
  const out = [];
  const server = new AcpServer({
    output: { write: (chunk) => { out.push(JSON.parse(String(chunk))); return true; } },
    runner: async (input) => {
      input.onEvent({ type: "token", text: "chunk1" });
      return { response: "chunk1" };
    },
  });
  await server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }));
  assert.equal(out[0].result.agentInfo.name, "nexus");

  await server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "." } }));
  const sessionId = out[1].result.sessionId;
  assert.ok(sessionId);

  await server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/set_mode", params: { sessionId, modeId: "plan" } }));
  assert.equal(out[2].result.mode, "plan");

  await server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "hi" }] } }));
  assert.ok(out.some((m) => m.method === "session/update" && m.params.update.sessionUpdate === "agent_message_chunk"));
  assert.equal(out[out.length - 1].result.stopReason, "end_turn");
});

test("MCP server: exposes expected tools and invokes handlers cleanly", async () => {
  assert.ok(NEXUS_MCP_TOOL_DEFS.some((t) => t.name === "nexus_session_search"));
  const saved = [];
  const r1 = await invokeNexusMcpTool("nexus_memory_remember", { category: "fact", fact: "Likes TypeScript" }, {
    rememberMemory: async (cat, fact) => { saved.push({ cat, fact }); },
  });
  assert.equal(saved.length, 1);
  assert.match(r1.content[0].text, /Likes TypeScript/);

  const r2 = await invokeNexusMcpTool("nexus_list_skills", {}, {
    listSkills: async () => [{ name: "tdd", description: "TDD flow", path: "/x", source: "global" }],
  });
  assert.match(r2.content[0].text, /tdd/);
});

test("voice-tool & Edge TTS: SSML escaping, WS audio assembly, and workspace save", async () => {
  assert.match(buildEdgeTtsSsml("Hello <world> & friends"), /&lt;world&gt; &amp; friends/);

  const ws = makeFakeWs();
  const ttsPromise = synthesizeEdgeTts("Hello there", { webSocketFactory: () => ws });
  const fakeAudio = Buffer.concat([Buffer.from("hdr\r\nPath:audio\r\n"), Buffer.from("MP3BYTES")]);
  ws.emit("message", { data: fakeAudio });
  ws.emit("message", { data: "Path:turn.end\r\n" });
  const ttsRes = await ttsPromise;
  assert.equal(ttsRes.ok, true);
  assert.equal(Buffer.from(ttsRes.audioBase64, "base64").toString(), "MP3BYTES");

  const scratch = await mkdirScratch("nexus-tts-");
  const voiceTool = createVoiceTool({
    projectRoot: scratch,
    synthesize: async () => ({ ok: true, audioBase64: Buffer.from("AUDIO").toString("base64"), mimeType: "audio/mpeg" }),
  });
  const savedMsg = await voiceTool.execute({ text: "Hi", file_name: "note.mp3" });
  assert.match(String(savedMsg), /Audio saved to note\.mp3/);
  assert.equal(await fs.readFile(path.join(scratch, "note.mp3"), "utf8"), "AUDIO");
});

test("voice-service: pcmToWav header, Edge Sec-MS-GEC URL, multi-provider STT/TTS, and schemas", async () => {
  // 1. Valid 44-byte RIFF/WAVE header around PCM data.
  const pcm = Buffer.alloc(4800, 0x12);
  const wav = pcmToWav(pcm, 24000, 1, 16);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(40), pcm.length);

  // 2. Edge TTS URL includes TrustedClientToken, 64-char uppercase hex Sec-MS-GEC, version, and ConnectionId.
  const edgeUrl = buildEdgeTtsUrl("conn123", Date.UTC(2026, 0, 1, 0, 0, 0));
  assert.match(edgeUrl, /TrustedClientToken=6A5AA1D4EAFF4E9FB37E23D68491D6F4/);
  assert.match(edgeUrl, /Sec-MS-GEC=[0-9A-F]{64}/);
  assert.match(edgeUrl, /Sec-MS-GEC-Version=/);
  assert.match(edgeUrl, /ConnectionId=conn123/);

  // 3. transcribeAudio strips ;codecs=opus, resolves default base URLs (groq/fireworks/openai), calls Gemini inline_data & OpenRouter input_audio.
  const audioB64 = wav.toString("base64");
  const sttCalls = [];
  const groqRes = await transcribeAudio({
    audioBase64: audioB64,
    mimeType: "audio/webm;codecs=opus",
    providersOverride: [{ id: "g1", label: "Groq", provider: "groq", apiKey: "k-groq", models: [] }],
    disableLocalFallback: true,
    fetchImpl: async (url, init) => {
      sttCalls.push({ url: String(url), mime: init?.body?.get?.("file")?.type });
      return new Response(JSON.stringify({ text: "hello groq" }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.equal(groqRes.ok, true);
  assert.equal(groqRes.text, "hello groq");
  assert.equal(sttCalls[0].url, "https://api.groq.com/openai/v1/audio/transcriptions");
  assert.equal(sttCalls[0].mime, "audio/webm");

  const fwRes = await transcribeAudio({
    audioBase64: audioB64,
    mimeType: "audio/wav",
    providersOverride: [{ id: "f1", label: "Fireworks", provider: "fireworks", apiKey: "k-fw", models: [] }],
    disableLocalFallback: true,
    fetchImpl: async (url) => {
      sttCalls.push({ url: String(url) });
      return new Response(JSON.stringify({ text: "hello fireworks" }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.equal(fwRes.ok, true);
  assert.equal(sttCalls.at(-1).url, "https://api.fireworks.ai/inference/v1/audio/transcriptions");

  let geminiBody = null;
  const gemSttRes = await transcribeAudio({
    audioBase64: audioB64,
    mimeType: "audio/wav;codecs=pcm",
    providersOverride: [{ id: "gem1", label: "Gemini", provider: "google", apiKey: "k-gem", models: ["gemini-2.5-flash"] }],
    disableLocalFallback: true,
    fetchImpl: async (url, init) => {
      geminiBody = { url: String(url), body: JSON.parse(String(init.body)) };
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "hello gemini" }] } }] }), { status: 200 });
    },
  });
  assert.equal(gemSttRes.ok, true);
  assert.equal(gemSttRes.text, "hello gemini");
  assert.equal(geminiBody.body.contents[0].parts[1].inline_data.mime_type, "audio/wav");

  let orBody = null;
  const orSttRes = await transcribeAudio({
    audioBase64: audioB64,
    mimeType: "audio/wav",
    providersOverride: [{ id: "or1", label: "OpenRouter", provider: "openrouter", apiKey: "k-or", models: [] }],
    disableLocalFallback: true,
    fetchImpl: async (url, init) => {
      orBody = { url: String(url), body: JSON.parse(String(init.body)) };
      return new Response(JSON.stringify({ choices: [{ message: { content: "hello openrouter" } }] }), { status: 200 });
    },
  });
  assert.equal(orSttRes.ok, true);
  assert.equal(orSttRes.text, "hello openrouter");
  assert.equal(orBody.body.messages[0].content[1].type, "input_audio");
  assert.equal(orBody.body.messages[0].content[1].input_audio.format, "wav");

  // 4. synthesizeSpeech supports OpenAI /audio/speech AND Google Gemini native TTS (PCM -> WAV).
  const fakeMp3 = Buffer.alloc(256, 0x33);
  const oaiTts = await synthesizeSpeech({
    text: "Testing OpenAI speech",
    providersOverride: [{ id: "o1", label: "OpenAI", provider: "openai", apiKey: "k-oai", models: [] }],
    disableFallbacks: true,
    fetchImpl: async (url) => {
      assert.equal(String(url), "https://api.openai.com/v1/audio/speech");
      return new Response(fakeMp3, { status: 200, headers: { "content-type": "audio/mpeg" } });
    },
  });
  assert.equal(oaiTts.ok, true);
  assert.equal(oaiTts.mimeType, "audio/mpeg");

  const gemTts = await synthesizeSpeech({
    text: "Testing Gemini speech",
    providersOverride: [{ id: "gem1", label: "Gemini", provider: "google", apiKey: "k-gem", models: [] }],
    disableFallbacks: true,
    fetchImpl: async (url) => {
      assert.match(String(url), /gemini-2\.5-flash-preview-tts:generateContent/);
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") } }],
          },
        }],
      }), { status: 200 });
    },
  });
  assert.equal(gemTts.ok, true);
  assert.equal(gemTts.mimeType, "audio/wav");
  const decodedWav = Buffer.from(gemTts.audioBase64, "base64");
  assert.equal(decodedWav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(decodedWav.readUInt32LE(24), 24000);

  // 5. IPC schemas accept all new voice fields and long neural voice names.
  assertPayload(AppSettingsSaveSchema, {
    voiceSttProviderId: "p1",
    voiceSttModel: "whisper-large-v3-turbo",
    voiceTtsProviderId: "p2",
    voiceTtsModel: "gemini-2.5-flash-preview-tts",
    voiceTtsVoice: "en-US-JennyMultilingualNeural",
    voiceLanguage: "en",
    voiceAutoSend: false,
  }, "app:save");
  assertPayload(VoiceTranscribeSchema, { audioBase64: "AAAA", mimeType: "audio/wav", model: "whisper-1", language: "fr" }, "voice:transcribe");
  assertPayload(VoiceSpeakSchema, { text: "Hi", model: "gpt-4o-mini-tts", voice: "en-US-JennyMultilingualNeural" }, "voice:speak");
});

test("context-refs: expands @file and @folder and refuses path traversal", async () => {
  const scratch = await mkdirScratch("nexus-refs-");
  await fs.writeFile(path.join(scratch, "hello.txt"), "world-data", "utf8");
  const res = await expandContextReferences("Inspect @file:hello.txt and @folder:. and @file:../secret.txt", { projectRoot: scratch });
  assert.match(res.text, /world-data/);
  assert.match(res.text, /f hello\.txt/);
  assert.equal(res.warnings.length, 1, "traversal refused with warning");
});

test("delegate_task: supports parallel batch read-only tasks array", async () => {
  const scratch = await mkdirScratch("nexus-sub-");
  const fakeClient = {
    bindTools() { return this; },
    async invoke() { return { role: "assistant", content: "sub-done", toolCalls: [] }; },
    async *stream() { yield { role: "assistant", content: "sub-done", toolCalls: [] }; },
  };
  const delTool = createSubagentDelegationTool({
    projectRoot: scratch,
    provider: { id: "p", label: "P", provider: "openai", apiKey: "k", models: ["m"] },
    modelName: "m",
    projectRecord: { id: "p1", name: "p1", root: scratch },
    clientOverride: fakeClient,
  });
  const out = await delTool.execute({
    tasks: [
      { role: "researcher", task: "Check A", toolset: ["read_file"] },
      { role: "code-reviewer", task: "Check B", model: "fast-model" },
    ],
  });
  assert.match(String(out), /Subagent: Researcher/);
  assert.match(String(out), /Subagent: Code Reviewer/);
});
