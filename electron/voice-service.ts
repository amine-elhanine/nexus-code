// Voice transcription (STT) & speech synthesis (TTS) service for Home mode
// dictation and conversational Voice Mode. Uses configured OpenAI-compatible or
// Google Gemini providers, and signals graceful browser Web Speech fallback when
// no audio-capable provider is configured.

import { listProviders, type ProviderConfig } from "./store.js";

const STT_FAMILIES = new Set(["openai", "groq", "custom", "azure", "fireworks", "together", "opencode-zen"]);
const TTS_FAMILIES = new Set(["openai", "custom", "azure", "opencode-zen", "together", "fireworks"]);
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const VOICE_TIMEOUT_MS = 60_000;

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

function orderProviders(providers: ProviderConfig[], preferredId?: string): ProviderConfig[] {
  return [...providers]
    .filter((p) => p.enabled !== false && Boolean(p.apiKey))
    .sort((a, b) => {
      const score = (p: ProviderConfig) => {
        if (preferredId && p.id === preferredId) return 10;
        if (p.provider === "openai") return 5;
        if (p.provider === "groq") return 4;
        if (p.provider === "google") return 3;
        if (p.provider === "custom") return 2;
        return 1;
      };
      return score(b) - score(a);
    });
}

function resolveOpenAiBase(p: ProviderConfig): string {
  const raw = String(p.baseUrl || "").trim().replace(/\/+$/, "");
  if (raw) return raw;
  if (p.provider === "openai") return "https://api.openai.com/v1";
  if (p.provider === "groq") return "https://api.groq.com/openai/v1";
  return "";
}

function audioExtensionForMime(mimeType?: string): string {
  const m = String(mimeType || "").toLowerCase();
  if (m.includes("wav")) return "wav";
  if (m.includes("mp4") || m.includes("m4a")) return "m4a";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  return "webm";
}

export async function transcribeAudio(options: {
  audioBase64: string;
  mimeType?: string;
  providerId?: string;
  language?: string;
}): Promise<{ ok: boolean; text: string; provider?: string; fallbackWebSpeech?: boolean; error?: string }> {
  const b64 = String(options.audioBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!b64) {
    return { ok: false, text: "", fallbackWebSpeech: true, error: "Empty audio payload." };
  }
  const bytes = Buffer.from(b64, "base64");
  if (!bytes.length || bytes.length > MAX_AUDIO_BYTES) {
    return { ok: false, text: "", fallbackWebSpeech: false, error: `Audio payload size invalid (${bytes.length} bytes).` };
  }

  const providers = await listProviders().catch(() => [] as ProviderConfig[]);
  const ordered = orderProviders(providers, options.providerId);
  let lastError = "";

  for (const p of ordered) {
    if (STT_FAMILIES.has(p.provider)) {
      const base = resolveOpenAiBase(p);
      if (!base) continue;
      const models = p.provider === "groq"
        ? ["whisper-large-v3-turbo", "whisper-large-v3"]
        : ["gpt-4o-mini-transcribe", "whisper-1"];
      const ext = audioExtensionForMime(options.mimeType);
      const mime = options.mimeType || "audio/webm";

      for (const model of models) {
        try {
          const form = new FormData();
          const blob = new Blob([bytes], { type: mime });
          form.append("file", blob, `dictation.${ext}`);
          form.append("model", model);
          if (options.language) form.append("language", options.language);

          const res = await fetch(`${base}/audio/transcriptions`, {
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
          if (text) return { ok: true, text, provider: p.label };
        } catch (err) {
          lastError = `${p.label}: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
    } else if (p.provider === "google") {
      try {
        const mime = (options.mimeType || "audio/webm").split(";")[0].trim();
        const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent`;
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": p.apiKey,
          },
          body: JSON.stringify({
            contents: [{
              role: "user",
              parts: [
                { text: "Transcribe this spoken audio verbatim. Output ONLY the transcribed text without quotes or commentary." },
                { inline_data: { mime_type: mime, data: b64 } },
              ],
            }],
          }),
          signal: AbortSignal.timeout(VOICE_TIMEOUT_MS),
        });
        if (!res.ok) {
          const msg = await res.text().catch(() => "");
          lastError = `Gemini STT HTTP ${res.status} ${msg.slice(0, 120)}`;
          continue;
        }
        const json = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        const text = String(json?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
        if (text) return { ok: true, text, provider: p.label };
      } catch (err) {
        lastError = `Gemini STT: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  return {
    ok: false,
    text: "",
    fallbackWebSpeech: true,
    error: lastError || "No audio transcription provider configured.",
  };
}

export async function synthesizeSpeech(options: {
  text: string;
  providerId?: string;
  voice?: string;
}): Promise<{ ok: boolean; audioBase64?: string; mimeType?: string; fallbackBrowserTts?: boolean; error?: string }> {
  const spoken = cleanTextForSpeech(options.text);
  if (!spoken) {
    return { ok: false, fallbackBrowserTts: true, error: "Nothing to speak." };
  }

  const providers = await listProviders().catch(() => [] as ProviderConfig[]);
  const ordered = orderProviders(providers, options.providerId).filter((p) => TTS_FAMILIES.has(p.provider));
  const voice = options.voice || "nova";
  let lastError = "";

  for (const p of ordered) {
    const base = resolveOpenAiBase(p);
    if (!base) continue;
    for (const model of ["gpt-4o-mini-tts", "tts-1"]) {
      try {
        const res = await fetch(`${base}/audio/speech`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${p.apiKey}`,
          },
          body: JSON.stringify({
            model,
            voice,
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
        };
      } catch (err) {
        lastError = `${p.label}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  return {
    ok: false,
    fallbackBrowserTts: true,
    error: lastError || "No TTS provider available; use browser speech synthesis.",
  };
}
