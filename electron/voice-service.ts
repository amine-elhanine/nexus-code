// Voice transcription (STT) & speech synthesis (TTS) service for Home mode
// dictation and conversational Voice Mode. Supports OpenAI, Groq, Fireworks,
// Together, Mistral, OpenRouter, Azure/Custom OpenAI-compatible, Google Gemini
// (both STT and native TTS), ElevenLabs, Edge TTS (with Sec-MS-GEC), Piper,
// and local OS offline speech fallbacks (Windows System.Speech, macOS say,
// Linux espeak-ng/espeak).

import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { getAppSettings, listProviders, type ProviderConfig } from "./store.js";
import { getProviderDefinition } from "./providers.js";
import type { MinimalWebSocket } from "./gateway/discord-adapter.js";

const EDGE_TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_DEFAULT_VOICE = "en-US-AriaNeural";
const EDGE_SEC_MS_GEC_VERSION = "1-130.0.2849.68";
const WIN_EPOCH_OFFSET_SEC = 11_644_473_600;

function escapeSsml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Build a valid 44-byte RIFF/WAVE header around raw signed 16-bit PCM bytes. */
export function pcmToWav(pcm: Buffer, sampleRate = 24000, channels = 1, bitsPerSample = 16): Buffer {
  const safeRate = Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(sampleRate) : 24000;
  const safeChannels = Number.isFinite(channels) && channels > 0 ? Math.round(channels) : 1;
  const safeBits = bitsPerSample === 8 || bitsPerSample === 16 || bitsPerSample === 32 ? bitsPerSample : 16;
  const blockAlign = (safeChannels * safeBits) / 8;
  const byteRate = safeRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20);  // PCM audio format
  header.writeUInt16LE(safeChannels, 22);
  header.writeUInt32LE(safeRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(safeBits, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Compute the Edge Read Aloud Sec-MS-GEC token (SHA-256 of 5-min rounded Windows filetime ticks + token). */
export function computeEdgeSecMsGec(nowMs = Date.now()): string {
  const unixSec = Math.floor(nowMs / 1000) + WIN_EPOCH_OFFSET_SEC;
  const roundedTicks = (unixSec - (unixSec % 300)) * 1e7;
  return crypto
    .createHash("sha256")
    .update(roundedTicks.toFixed(0) + EDGE_TRUSTED_CLIENT_TOKEN, "ascii")
    .digest("hex")
    .toUpperCase();
}

/** Build the Edge Read Aloud WebSocket URL including Sec-MS-GEC parameters. */
export function buildEdgeTtsUrl(connId: string, nowMs = Date.now()): string {
  const gec = computeEdgeSecMsGec(nowMs);
  return `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${EDGE_TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}&ConnectionId=${encodeURIComponent(connId)}`;
}

/** Build the Edge TTS SSML frame (exported for unit tests). */
export function buildEdgeTtsSsml(text: string, voice = EDGE_DEFAULT_VOICE): string {
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='${escapeSsml(voice)}'><prosody pitch='+0Hz' rate='+0%' volume='+0%'>${escapeSsml(text)}</prosody></voice></speak>`;
}

/** Extract the audio payload from an Edge TTS binary WebSocket frame. */
export function extractEdgeTtsAudioChunk(buf: Buffer): Buffer | null {
  // Real Microsoft Edge TTS binary frames start with a 2-byte big-endian uint16 header length.
  if (buf.length >= 2) {
    const headerLen = buf.readUInt16BE(0);
    if (headerLen > 0 && 2 + headerLen <= buf.length) {
      const header = buf.subarray(2, 2 + headerLen);
      if (header.includes(Buffer.from("Path:audio"))) {
        return buf.subarray(2 + headerLen);
      }
    }
  }
  // Fallback for raw mock buffers without a 2-byte uint16 prefix.
  const marker = Buffer.from("Path:audio\r\n");
  const idx = buf.indexOf(marker);
  if (idx >= 0) return buf.subarray(idx + marker.length);
  return null;
}

/** Zero-key neural speech synthesis via Microsoft Edge Read Aloud WebSocket. */
export async function synthesizeEdgeTts(
  text: string,
  options: { voice?: string; webSocketFactory?: (url: string) => MinimalWebSocket; timeoutMs?: number } = {},
): Promise<{ ok: boolean; audioBase64?: string; mimeType?: string; provider?: string; error?: string }> {
  const spoken = cleanTextForSpeech(text);
  if (!spoken) return { ok: false, error: "Nothing to speak." };
  const voice = options.voice?.includes("Neural") ? options.voice : EDGE_DEFAULT_VOICE;
  const connId = crypto.randomUUID().replace(/-/g, "");
  const url = buildEdgeTtsUrl(connId);
  const wsFactory = options.webSocketFactory ?? ((u) => new WebSocket(u) as unknown as MinimalWebSocket);
  const timeoutMs = options.timeoutMs ?? 8_000;

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (result: { ok: boolean; audioBase64?: string; mimeType?: string; provider?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(1000, "done"); } catch { /* ignore */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: "Edge TTS timed out." }), timeoutMs);
    timer.unref?.();

    let ws: MinimalWebSocket;
    try {
      ws = wsFactory(url);
      try { (ws as any).binaryType = "arraybuffer"; } catch { /* mock ws */ }
    } catch (err) {
      clearTimeout(timer);
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    let pendingBinary = 0;
    let turnEnded = false;
    const maybeFinishTurn = () => {
      if (!turnEnded || pendingBinary > 0) return;
      if (chunks.length) {
        finish({ ok: true, audioBase64: Buffer.concat(chunks).toString("base64"), mimeType: "audio/mpeg", provider: "Edge TTS" });
      } else {
        finish({ ok: false, error: "Edge TTS returned empty audio." });
      }
    };
    const appendBinaryFrame = (buf: Buffer) => {
      const audio = extractEdgeTtsAudioChunk(buf);
      if (audio && audio.length > 0) chunks.push(audio);
    };

    const sendPayload = () => {
      const ts = new Date().toISOString();
      ws.send(
        `X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
        JSON.stringify({ context: { synthesis: { audio: { metadataoptions: { sentenceBoundaryEnabled: "false", wordBoundaryEnabled: "false" }, outputFormat: "audio-24khz-48kbitrate-mono-mp3" } } } }),
      );
      const reqId = crypto.randomUUID().replace(/-/g, "");
      ws.send(
        `X-RequestId:${reqId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}\r\nPath:ssml\r\n\r\n${buildEdgeTtsSsml(spoken, voice)}`,
      );
    };

    if (ws.readyState === 1) sendPayload();
    else ws.addEventListener("open", sendPayload);

    ws.addEventListener("message", (event: { data?: unknown }) => {
      try {
        const data = event.data;
        if (typeof data === "string") {
          if (data.includes("Path:turn.end")) {
            turnEnded = true;
            maybeFinishTurn();
          }
          return;
        }
        if (Buffer.isBuffer(data)) {
          appendBinaryFrame(data);
        } else if (data instanceof ArrayBuffer) {
          appendBinaryFrame(Buffer.from(data));
        } else if (ArrayBuffer.isView(data)) {
          appendBinaryFrame(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
        } else if (typeof (data as Blob)?.arrayBuffer === "function") {
          pendingBinary += 1;
          void (data as Blob).arrayBuffer()
            .then((ab) => appendBinaryFrame(Buffer.from(ab)))
            .catch((err) => finish({ ok: false, error: err instanceof Error ? err.message : String(err) }))
            .finally(() => {
              pendingBinary = Math.max(0, pendingBinary - 1);
              maybeFinishTurn();
            });
        }
      } catch (err) {
        finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
    ws.addEventListener("error", (err: any) => {
      finish({ ok: false, error: String(err?.message || "Edge TTS WebSocket error") });
    });
    ws.addEventListener("close", () => {
      if (!settled) {
        if (chunks.length) {
          finish({ ok: true, audioBase64: Buffer.concat(chunks).toString("base64"), mimeType: "audio/mpeg", provider: "Edge TTS" });
        } else {
          finish({ ok: false, error: "Edge TTS closed without audio." });
        }
      }
    });
  });
}

async function synthesizePiperLocal(text: string): Promise<{ ok: boolean; audioBase64?: string; mimeType?: string; provider?: string; error?: string }> {
  const model = process.env.PIPER_MODEL || "";
  if (!model) return { ok: false, error: "PIPER_MODEL not configured." };
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const done = (r: { ok: boolean; audioBase64?: string; mimeType?: string; provider?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    try {
      const proc = spawn("piper", ["--model", model, "--output_file", "-"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } done({ ok: false, error: "Piper timed out." }); }, 20_000);
      timer.unref?.();
      proc.stdin.on("error", () => {});
      proc.stdout.on("data", (c: Buffer) => chunks.push(c));
      proc.on("error", (err) => { clearTimeout(timer); done({ ok: false, error: err.message }); });
      proc.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0 && chunks.length) {
          done({ ok: true, audioBase64: Buffer.concat(chunks).toString("base64"), mimeType: "audio/wav", provider: "Piper" });
        } else {
          done({ ok: false, error: `Piper exited with code ${code}` });
        }
      });
      proc.stdin.end(text);
    } catch (err) {
      done({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/** Local offline OS TTS fallback (Windows System.Speech, macOS say, Linux espeak-ng/espeak). */
async function synthesizeLocalOsTts(
  text: string
): Promise<{ ok: boolean; audioBase64?: string; mimeType?: string; provider?: string; error?: string }> {
  const spoken = cleanTextForSpeech(text);
  if (!spoken) return { ok: false, error: "Nothing to speak." };

  if (process.platform === "win32") {
    const tmpPath = path.join(os.tmpdir(), `nexus-tts-${crypto.randomUUID()}.wav`);
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      "[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
      "Add-Type -AssemblyName System.Speech",
      "$text = [Console]::In.ReadToEnd()",
      "if (-not $text) { exit 2 }",
      "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
      "try {",
      "  $s.SetOutputToWaveFile($env:NEXUS_TTS_OUT)",
      "  $s.Speak($text)",
      "} finally { $s.Dispose() }",
    ].join("; ");
    try {
      await new Promise<void>((resolve, reject) => {
        const proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
          stdio: ["pipe", "ignore", "pipe"],
          windowsHide: true,
          env: { ...process.env, NEXUS_TTS_OUT: tmpPath },
        });
        let stderr = "";
        const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } reject(new Error("Windows Speech timed out.")); }, 20_000);
        timer.unref?.();
        proc.stdin.on("error", () => {});
        proc.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
        proc.on("error", (err) => { clearTimeout(timer); reject(err); });
        proc.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(stderr.trim().slice(0, 160) || `Windows Speech exited with code ${code}`));
        });
        proc.stdin.end(spoken, "utf8");
      });
      const buf = await fs.readFile(tmpPath);
      if (buf.length > 44) {
        return { ok: true, audioBase64: buf.toString("base64"), mimeType: "audio/wav", provider: "Windows Speech" };
      }
      return { ok: false, error: "Windows Speech produced empty audio." };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  if (process.platform === "darwin") {
    const tmpPath = path.join(os.tmpdir(), `nexus-tts-${crypto.randomUUID()}.wav`);
    try {
      await new Promise<void>((resolve, reject) => {
        const proc = spawn("say", ["-o", tmpPath, "--data-format=LEI16@22050", "-f", "-"], {
          stdio: ["pipe", "ignore", "pipe"],
        });
        let stderr = "";
        const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } reject(new Error("macOS say timed out.")); }, 20_000);
        timer.unref?.();
        proc.stdin.on("error", () => {});
        proc.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
        proc.on("error", (err) => { clearTimeout(timer); reject(err); });
        proc.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(stderr.trim().slice(0, 160) || `say exited with code ${code}`));
        });
        proc.stdin.end(spoken, "utf8");
      });
      const buf = await fs.readFile(tmpPath);
      if (buf.length > 44) {
        return { ok: true, audioBase64: buf.toString("base64"), mimeType: "audio/wav", provider: "macOS Speech" };
      }
      return { ok: false, error: "macOS say produced empty audio." };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  if (process.platform === "linux") {
    for (const cmd of ["espeak-ng", "espeak"]) {
      const res = await new Promise<{ ok: boolean; audioBase64?: string; mimeType?: string; provider?: string; error?: string }>((resolve) => {
        const chunks: Buffer[] = [];
        let settled = false;
        const done = (r: { ok: boolean; audioBase64?: string; mimeType?: string; provider?: string; error?: string }) => {
          if (settled) return;
          settled = true;
          resolve(r);
        };
        try {
          const proc = spawn(cmd, ["--stdout"], { stdio: ["pipe", "pipe", "ignore"] });
          const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } done({ ok: false, error: `${cmd} timed out.` }); }, 20_000);
          timer.unref?.();
          proc.stdin.on("error", () => {});
          proc.stdout.on("data", (c: Buffer) => chunks.push(c));
          proc.on("error", (err) => { clearTimeout(timer); done({ ok: false, error: err.message }); });
          proc.on("close", (code) => {
            clearTimeout(timer);
            if (code === 0 && chunks.length) {
              done({ ok: true, audioBase64: Buffer.concat(chunks).toString("base64"), mimeType: "audio/wav", provider: cmd });
            } else {
              done({ ok: false, error: `${cmd} exited with code ${code}` });
            }
          });
          proc.stdin.end(spoken, "utf8");
        } catch (err) {
          done({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      });
      if (res.ok) return res;
    }
    return { ok: false, error: "No local OS TTS binary (espeak-ng/espeak) found." };
  }

  return { ok: false, error: "Local OS TTS is not available on this platform." };
}

/** Windows System.Speech offline STT fallback for WAV input (env-var path, bounded EOF loop). */
async function transcribeWindowsLocalWav(
  wavBytes: Buffer,
  language?: string
): Promise<{ ok: boolean; text: string; provider?: string; error?: string }> {
  if (process.platform !== "win32") {
    return { ok: false, text: "", error: "Local OS STT is only supported on Windows." };
  }
  const tmpPath = path.join(os.tmpdir(), `nexus-stt-${crypto.randomUUID()}.wav`);
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Speech",
    "$r = $null",
    "if ($env:NEXUS_STT_LANG) {",
    "  try { $r = New-Object System.Speech.Recognition.SpeechRecognitionEngine([System.Globalization.CultureInfo]::GetCultureInfo($env:NEXUS_STT_LANG)) } catch { $r = $null }",
    "}",
    "if ($null -eq $r) { $r = New-Object System.Speech.Recognition.SpeechRecognitionEngine }",
    "try {",
    "  $r.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))",
    "  $r.SetInputToWaveFile($env:NEXUS_STT_WAV)",
    "  $parts = @()",
    "  for ($i = 0; $i -lt 50; $i++) {",
    "    try { $res = $r.Recognize() } catch { break }",
    "    if ($null -eq $res) { break }",
    "    if ($res.Text) { $parts += $res.Text }",
    "  }",
    "  [Console]::Out.Write(($parts -join ' '))",
    "} finally { $r.Dispose() }",
  ].join("; ");
  try {
    await fs.writeFile(tmpPath, wavBytes);
    const env: NodeJS.ProcessEnv = { ...process.env, NEXUS_STT_WAV: tmpPath };
    if (language) env.NEXUS_STT_LANG = language;
    const text = await new Promise<string>((resolve, reject) => {
      const proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
        stdio: ["ignore", "pipe", "pipe"],
        env,
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } reject(new Error("Windows Speech recognition timed out.")); }, 20_000);
      timer.unref?.();
      proc.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
      proc.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
      proc.on("error", (err) => { clearTimeout(timer); reject(err); });
      proc.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout.trim());
        else reject(new Error(stderr.trim().slice(0, 160) || `Windows STT exited with code ${code}`));
      });
    });
    if (text) return { ok: true, text, provider: "Windows Speech" };
    return { ok: false, text: "", error: "Windows Speech did not recognize any words." };
  } catch (err) {
    return { ok: false, text: "", error: err instanceof Error ? err.message : String(err) };
  } finally {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
  }
}

const NATIVE_STT_FAMILIES = new Set(["openai", "groq", "fireworks", "together", "mistral", "azure", "custom"]);
const NATIVE_TTS_FAMILIES = new Set(["openai", "azure", "custom"]);
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const VOICE_TIMEOUT_MS = 60_000;

const GEMINI_DEFAULT_VOICE = "Kore";
const GEMINI_KNOWN_VOICES = new Set([
  "Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede",
  "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba",
  "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar",
  "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi",
  "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat",
]);

/** Strips markdown formatting, code fences, URLs, and citation markers for crisp spoken TTS. */
export function cleanTextForSpeech(markdown: string): string {
  return String(markdown || "")
    .replace(/```[\s\S]*?```/g, " Code block omitted. ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s*\[S\d+\]/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*>]\s+/gm, " ")
    .replace(/[*_~`]+/g, "")
    .replace(/\|+/g, ", ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 4000);
}

function defaultSttModelsFor(provider: string): string[] {
  if (provider === "groq") return ["whisper-large-v3-turbo", "whisper-large-v3"];
  if (provider === "fireworks") return ["whisper-v3-turbo", "whisper-v3"];
  if (provider === "together") return ["openai/whisper-large-v3"];
  if (provider === "mistral") return ["voxtral-mini-latest"];
  if (provider === "google") return ["gemini-2.5-flash", "gemini-2.0-flash"];
  if (provider === "openrouter") return ["google/gemini-2.5-flash", "openai/gpt-4o-audio-preview"];
  return ["gpt-4o-mini-transcribe", "whisper-1"];
}

function defaultTtsModelsFor(provider: string): string[] {
  if (provider === "google") return ["gemini-2.5-flash-preview-tts", "gemini-2.5-pro-preview-tts"];
  return ["gpt-4o-mini-tts", "tts-1"];
}

function orderSttProviders(providers: ProviderConfig[], explicitId?: string, sessionId?: string): ProviderConfig[] {
  const rank = (p: ProviderConfig) => {
    if (explicitId && p.id === explicitId) return 100;
    if (sessionId && p.id === sessionId) return 50;
    if (p.provider === "openai") return 20;
    if (p.provider === "groq") return 19;
    if (p.provider === "google") return 18;
    if (p.provider === "fireworks") return 16;
    if (p.provider === "together") return 15;
    if (p.provider === "mistral") return 14;
    if (p.provider === "openrouter") return 13;
    if (p.provider === "azure") return 12;
    if (p.provider === "custom") return 10;
    return 0;
  };
  return [...providers]
    .filter((p) => {
      if (p.enabled === false || !p.apiKey) return false;
      if (explicitId && p.id === explicitId) return true;
      return NATIVE_STT_FAMILIES.has(p.provider) || p.provider === "google" || p.provider === "openrouter";
    })
    .sort((a, b) => rank(b) - rank(a));
}

function orderTtsProviders(providers: ProviderConfig[], explicitId?: string, sessionId?: string): ProviderConfig[] {
  const rank = (p: ProviderConfig) => {
    if (explicitId && p.id === explicitId) return 100;
    if (sessionId && p.id === sessionId) return 50;
    if (p.provider === "openai") return 20;
    if (p.provider === "google") return 18;
    if (p.provider === "azure") return 15;
    if (p.provider === "custom") return 10;
    return 0;
  };
  return [...providers]
    .filter((p) => {
      if (p.enabled === false || !p.apiKey) return false;
      if (explicitId && p.id === explicitId) return true;
      return NATIVE_TTS_FAMILIES.has(p.provider) || p.provider === "google";
    })
    .sort((a, b) => rank(b) - rank(a));
}

export function resolveOpenAiBase(p: ProviderConfig): string {
  const raw = String(p.baseUrl || "").trim().replace(/\/+$/, "");
  if (raw) return raw;
  return getProviderDefinition(p.provider)?.defaultBaseUrl?.replace(/\/+$/, "") || "";
}

function audioExtensionForMime(mimeType?: string): string {
  const m = String(mimeType || "").toLowerCase();
  if (m.includes("wav")) return "wav";
  if (m.includes("mp4") || m.includes("m4a")) return "m4a";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  return "webm";
}

function uniqueModels(override: string | undefined, defaults: string[]): string[] {
  const out: string[] = [];
  if (override && override.trim()) out.push(override.trim());
  for (const m of defaults) {
    if (m && !out.includes(m)) out.push(m);
  }
  return out;
}

/** Metadata-only summary of configured voice engines and saved voice preferences (never exposes API keys). */
export async function getVoiceStatus() {
  const [providers, settings] = await Promise.all([
    listProviders().catch(() => [] as ProviderConfig[]),
    getAppSettings().catch(() => ({} as Awaited<ReturnType<typeof getAppSettings>>)),
  ]);
  const enabled = providers.filter((p) => p.enabled !== false && Boolean(p.apiKey));
  const sttProviders = orderSttProviders(enabled, settings.voiceSttProviderId).map((p) => ({
    id: p.id,
    label: p.label,
    provider: p.provider,
    defaultModel: defaultSttModelsFor(p.provider)[0] || "whisper-1",
  }));
  const ttsProviders = orderTtsProviders(enabled, settings.voiceTtsProviderId).map((p) => ({
    id: p.id,
    label: p.label,
    provider: p.provider,
    defaultModel: defaultTtsModelsFor(p.provider)[0] || "tts-1",
  }));
  return {
    sttProviders,
    ttsProviders,
    hasLocalOsTts: process.platform === "win32" || process.platform === "darwin" || process.platform === "linux",
    hasLocalOsStt: process.platform === "win32",
    settings: {
      voiceSttProviderId: settings.voiceSttProviderId,
      voiceSttModel: settings.voiceSttModel,
      voiceTtsProviderId: settings.voiceTtsProviderId,
      voiceTtsModel: settings.voiceTtsModel,
      voiceTtsVoice: settings.voiceTtsVoice,
      voiceLanguage: settings.voiceLanguage,
      voiceAutoSend: settings.voiceAutoSend,
    },
  };
}

export async function transcribeAudio(options: {
  audioBase64: string;
  mimeType?: string;
  providerId?: string;
  model?: string;
  language?: string;
  /** Optional test hooks (never exposed over IPC). */
  providersOverride?: ProviderConfig[];
  fetchImpl?: typeof fetch;
  disableLocalFallback?: boolean;
}): Promise<{ ok: boolean; text: string; provider?: string; model?: string; fallbackWebSpeech?: boolean; error?: string }> {
  const b64 = String(options.audioBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!b64) {
    return { ok: false, text: "", fallbackWebSpeech: true, error: "Empty audio payload." };
  }
  const bytes = Buffer.from(b64, "base64");
  if (!bytes.length || bytes.length > MAX_AUDIO_BYTES) {
    return { ok: false, text: "", fallbackWebSpeech: false, error: `Audio payload size invalid (${bytes.length} bytes).` };
  }

  const appSettings = options.providersOverride
    ? {}
    : await getAppSettings().catch(() => ({} as Awaited<ReturnType<typeof getAppSettings>>));
  const explicitProviderId = appSettings.voiceSttProviderId?.trim() || undefined;
  const preferredModel = (options.model || appSettings.voiceSttModel || "").trim() || undefined;
  const language = (options.language || appSettings.voiceLanguage || "").trim() || undefined;

  const baseMime = String(options.mimeType || "audio/webm").split(";")[0].trim() || "audio/webm";
  const ext = audioExtensionForMime(baseMime);

  const providers = options.providersOverride ?? (await listProviders().catch(() => [] as ProviderConfig[]));
  const ordered = orderSttProviders(providers, explicitProviderId, options.providerId);
  const fetchFn = options.fetchImpl ?? fetch;
  let lastError = "";

  for (const p of ordered) {
    const isExplicit = Boolean(explicitProviderId && p.id === explicitProviderId) || Boolean(options.model && p.id === options.providerId);
    const overrideModel = isExplicit ? preferredModel : undefined;

    if (p.provider === "google") {
      const base = resolveOpenAiBase(p) || "https://generativelanguage.googleapis.com/v1beta";
      const extraGemini = (p.models || []).filter((m) => /gemini/i.test(m) && !/tts|embedding|imagen/i.test(m)).slice(0, 1);
      const models = uniqueModels(overrideModel, [...defaultSttModelsFor("google"), ...extraGemini]);
      const langHint = language ? ` Language hint: ${language}.` : "";
      for (const model of models) {
        try {
          const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
          const res = await fetchFn(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-goog-api-key": p.apiKey,
            },
            body: JSON.stringify({
              contents: [{
                role: "user",
                parts: [
                  { text: `Transcribe this spoken audio verbatim. Output ONLY the transcribed text without quotes or commentary.${langHint}` },
                  { inline_data: { mime_type: baseMime, data: b64 } },
                ],
              }],
            }),
            signal: AbortSignal.timeout(VOICE_TIMEOUT_MS),
          });
          if (!res.ok) {
            const msg = await res.text().catch(() => "");
            lastError = `Gemini STT ${model}: HTTP ${res.status} ${msg.slice(0, 120)}`;
            continue;
          }
          const json = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
          const text = String(json?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
          if (text) return { ok: true, text, provider: p.label, model };
        } catch (err) {
          lastError = `Gemini STT: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      continue;
    }

    if (p.provider === "openrouter") {
      if (ext !== "wav" && ext !== "mp3") {
        lastError = lastError || "OpenRouter STT requires WAV or MP3 audio.";
        continue;
      }
      const base = resolveOpenAiBase(p) || "https://openrouter.ai/api/v1";
      const models = uniqueModels(overrideModel, defaultSttModelsFor("openrouter"));
      const langHint = language ? ` Language hint: ${language}.` : "";
      for (const model of models) {
        try {
          const res = await fetchFn(`${base}/chat/completions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${p.apiKey}`,
            },
            body: JSON.stringify({
              model,
              messages: [{
                role: "user",
                content: [
                  { type: "text", text: `Transcribe this spoken audio verbatim. Output ONLY the transcribed text without quotes or commentary.${langHint}` },
                  { type: "input_audio", input_audio: { data: b64, format: ext === "mp3" ? "mp3" : "wav" } },
                ],
              }],
            }),
            signal: AbortSignal.timeout(VOICE_TIMEOUT_MS),
          });
          if (!res.ok) {
            const msg = await res.text().catch(() => "");
            lastError = `${p.label} ${model}: HTTP ${res.status} ${msg.slice(0, 120)}`;
            continue;
          }
          const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
          const text = String(json?.choices?.[0]?.message?.content || "").trim();
          if (text) return { ok: true, text, provider: p.label, model };
        } catch (err) {
          lastError = `${p.label}: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      continue;
    }

    const base = resolveOpenAiBase(p);
    if (!base) continue;
    const models = uniqueModels(overrideModel, defaultSttModelsFor(p.provider));
    for (const model of models) {
      try {
        const form = new FormData();
        const blob = new Blob([bytes], { type: baseMime });
        form.append("file", blob, `dictation.${ext}`);
        form.append("model", model);
        if (language) form.append("language", language);

        const res = await fetchFn(`${base}/audio/transcriptions`, {
          method: "POST",
          headers: { authorization: `Bearer ${p.apiKey}` },
          body: form,
          signal: AbortSignal.timeout(VOICE_TIMEOUT_MS),
        });
        if (!res.ok) {
          const msg = await res.text().catch(() => "");
          lastError = `${p.label} ${model}: HTTP ${res.status} ${msg.slice(0, 120)}`;
          continue;
        }
        const json = (await res.json()) as { text?: string };
        const text = String(json?.text || "").trim();
        if (text) return { ok: true, text, provider: p.label, model };
      } catch (err) {
        lastError = `${p.label}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  // Local offline Windows SAPI fallback for WAV payloads when cloud STT is unavailable.
  if (!options.disableLocalFallback && baseMime.includes("wav") && process.platform === "win32") {
    const local = await transcribeWindowsLocalWav(bytes, language);
    if (local.ok && local.text.trim()) {
      return { ok: true, text: local.text.trim(), provider: local.provider, model: "sapi-local" };
    }
    if (local.error && !lastError) lastError = local.error;
  }

  return {
    ok: false,
    text: "",
    fallbackWebSpeech: true,
    error: lastError || "No audio transcription provider configured. Add an OpenAI, Groq, or Gemini key in Settings → Providers.",
  };
}

function parsePcmSampleRate(mimeType: string): number {
  const m = mimeType.match(/rate=(\d{4,6})/i);
  const parsed = m ? Number(m[1]) : 24000;
  return Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96000 ? parsed : 24000;
}

export async function synthesizeSpeech(options: {
  text: string;
  providerId?: string;
  model?: string;
  voice?: string;
  /** Optional test hooks (never exposed over IPC). */
  providersOverride?: ProviderConfig[];
  fetchImpl?: typeof fetch;
  disableFallbacks?: boolean;
}): Promise<{ ok: boolean; audioBase64?: string; mimeType?: string; provider?: string; fallbackBrowserTts?: boolean; error?: string }> {
  const spoken = cleanTextForSpeech(options.text);
  if (!spoken) {
    return { ok: false, fallbackBrowserTts: true, error: "Nothing to speak." };
  }

  const appSettings = options.providersOverride
    ? {}
    : await getAppSettings().catch(() => ({} as Awaited<ReturnType<typeof getAppSettings>>));
  const explicitProviderId = appSettings.voiceTtsProviderId?.trim() || undefined;
  const preferredModel = (options.model || appSettings.voiceTtsModel || "").trim() || undefined;
  const rawVoice = (options.voice || appSettings.voiceTtsVoice || "").trim() || undefined;

  const providers = options.providersOverride ?? (await listProviders().catch(() => [] as ProviderConfig[]));
  const ordered = orderTtsProviders(providers, explicitProviderId, options.providerId);
  const fetchFn = options.fetchImpl ?? fetch;
  let lastError = "";

  for (const p of ordered) {
    const isExplicit = Boolean(explicitProviderId && p.id === explicitProviderId) || Boolean(options.model && p.id === options.providerId);
    const overrideModel = isExplicit ? preferredModel : undefined;

    if (p.provider === "google") {
      const base = resolveOpenAiBase(p) || "https://generativelanguage.googleapis.com/v1beta";
      const models = uniqueModels(overrideModel, defaultTtsModelsFor("google"));
      const geminiVoice = rawVoice && GEMINI_KNOWN_VOICES.has(rawVoice) ? rawVoice : GEMINI_DEFAULT_VOICE;
      for (const model of models) {
        try {
          const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
          const res = await fetchFn(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-goog-api-key": p.apiKey,
            },
            body: JSON.stringify({
              contents: [{ parts: [{ text: spoken }] }],
              generationConfig: {
                responseModalities: ["AUDIO"],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: geminiVoice },
                  },
                },
              },
            }),
            signal: AbortSignal.timeout(VOICE_TIMEOUT_MS),
          });
          if (!res.ok) {
            const msg = await res.text().catch(() => "");
            lastError = `Gemini TTS ${model}: HTTP ${res.status} ${msg.slice(0, 120)}`;
            continue;
          }
          const json = (await res.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> } }>;
          };
          const inline = json?.candidates?.[0]?.content?.parts?.find((part) => part?.inlineData?.data)?.inlineData;
          if (!inline?.data) {
            lastError = `Gemini TTS ${model}: empty audio response`;
            continue;
          }
          const rawMime = String(inline.mimeType || "audio/L16;codec=pcm;rate=24000");
          const audioBuf = Buffer.from(inline.data, "base64");
          if (/^audio\/(l16|pcm)/i.test(rawMime)) {
            const wav = pcmToWav(audioBuf, parsePcmSampleRate(rawMime), 1, 16);
            return {
              ok: true,
              audioBase64: wav.toString("base64"),
              mimeType: "audio/wav",
              provider: p.label,
            };
          }
          return {
            ok: true,
            audioBase64: inline.data,
            mimeType: rawMime.split(";")[0].trim() || "audio/wav",
            provider: p.label,
          };
        } catch (err) {
          lastError = `Gemini TTS: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      continue;
    }

    const base = resolveOpenAiBase(p);
    if (!base) continue;
    const openaiVoice = rawVoice && !/Neural$/i.test(rawVoice) && !GEMINI_KNOWN_VOICES.has(rawVoice) ? rawVoice : "nova";
    const models = uniqueModels(overrideModel, defaultTtsModelsFor(p.provider));
    for (const model of models) {
      try {
        const res = await fetchFn(`${base}/audio/speech`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${p.apiKey}`,
          },
          body: JSON.stringify({
            model,
            voice: openaiVoice,
            input: spoken,
            response_format: "mp3",
          }),
          signal: AbortSignal.timeout(VOICE_TIMEOUT_MS),
        });
        if (!res.ok) {
          const msg = await res.text().catch(() => "");
          lastError = `${p.label} ${model}: HTTP ${res.status} ${msg.slice(0, 120)}`;
          continue;
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 100) continue;
        return {
          ok: true,
          audioBase64: buf.toString("base64"),
          mimeType: "audio/mpeg",
          provider: p.label,
        };
      } catch (err) {
        lastError = `${p.label}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  if (options.disableFallbacks) {
    return {
      ok: false,
      fallbackBrowserTts: true,
      error: lastError || "No TTS provider available.",
    };
  }

  // ElevenLabs (when ELEVENLABS_API_KEY is present)
  const elevenKey = process.env.ELEVENLABS_API_KEY?.trim();
  if (elevenKey) {
    try {
      const voiceId = process.env.ELEVENLABS_VOICE_ID?.trim() || "21m00Tcm4TlvDq8ikWAM";
      const res = await fetchFn(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
        method: "POST",
        headers: { "content-type": "application/json", "xi-api-key": elevenKey },
        body: JSON.stringify({ text: spoken, model_id: "eleven_multilingual_v2" }),
        signal: AbortSignal.timeout(VOICE_TIMEOUT_MS),
      });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 100) return { ok: true, audioBase64: buf.toString("base64"), mimeType: "audio/mpeg", provider: "ElevenLabs" };
      } else {
        lastError = `ElevenLabs HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = `ElevenLabs: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // Zero-key Edge TTS neural fallback (fails fast in 8s if unreachable)
  const edge = await synthesizeEdgeTts(spoken, { voice: rawVoice, timeoutMs: 8_000 });
  if (edge.ok && edge.audioBase64) return { ok: true, audioBase64: edge.audioBase64, mimeType: edge.mimeType, provider: edge.provider || "Edge TTS" };
  if (edge.error) lastError = lastError || edge.error;

  // Local offline Piper CLI fallback (when PIPER_MODEL is set)
  const piper = await synthesizePiperLocal(spoken);
  if (piper.ok && piper.audioBase64) return { ok: true, audioBase64: piper.audioBase64, mimeType: piper.mimeType, provider: piper.provider || "Piper" };

  // Local offline OS TTS fallback (Windows System.Speech, macOS say, Linux espeak)
  const osTts = await synthesizeLocalOsTts(spoken);
  if (osTts.ok && osTts.audioBase64) return { ok: true, audioBase64: osTts.audioBase64, mimeType: osTts.mimeType, provider: osTts.provider };
  if (osTts.error) lastError = lastError || osTts.error;

  return {
    ok: false,
    fallbackBrowserTts: true,
    error: lastError || "No TTS provider available; use browser speech synthesis.",
  };
}
