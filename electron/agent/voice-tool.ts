// Agent `text_to_speech` tool (Phase 7 — Hermes TTS parity): synthesizes
// spoken audio (OpenAI / ElevenLabs / Gemini / zero-key Edge TTS / Piper) and
// saves it into the workspace via `safePath`.

import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { tool, type AgentTool } from "../agentcore/tools.js";
import { safePath } from "../path-guard.js";
import { synthesizeSpeech } from "../voice-service.js";

function sanitizeAudioName(raw: string): string {
  const base = path.basename(String(raw || "speech.mp3").replace(/\\/g, "/")).replace(/[<>:"|?*\0]/g, "").trim() || "speech.mp3";
  return /\.(mp3|wav|ogg)$/i.test(base) ? base : `${base}.mp3`;
}

export function createVoiceTool(options: {
  projectRoot: string;
  beforeEdit?: (info: { tool: string; files: string[] }) => Promise<string | null>;
  synthesize?: typeof synthesizeSpeech;
}): AgentTool {
  return tool(
    async ({ text, file_name, voice }: { text: string; file_name?: string; voice?: string }) => {
      const targetName = sanitizeAudioName(file_name || `speech-${Date.now()}.mp3`);
      if (options.beforeEdit) {
        const denied = await options.beforeEdit({ tool: "text_to_speech", files: [targetName] });
        if (denied) return denied;
      }
      const ttsFn = options.synthesize ?? synthesizeSpeech;
      const result = await ttsFn({ text, voice });
      if (!result.ok || !result.audioBase64) {
        return `text_to_speech failed: ${result.error || "no TTS engine available"}`;
      }
      const abs = await safePath(options.projectRoot, targetName);
      const buf = Buffer.from(result.audioBase64, "base64");
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, buf);
      return `Audio saved to ${targetName} (${Math.round(buf.byteLength / 1024)} KB, ${result.mimeType || "audio/mpeg"}).`;
    },
    {
      name: "text_to_speech",
      description:
        "Synthesize spoken audio from text and save it as an MP3/WAV file in the workspace. Uses configured OpenAI/ElevenLabs/Gemini TTS or falls back automatically to zero-key Edge TTS / local Piper.",
      schema: z.object({
        text: z.string().min(1).max(4_000).describe("Text to convert into speech (markdown is cleaned automatically)."),
        file_name: z.string().max(120).optional().describe("Output filename inside the workspace (e.g. 'briefing.mp3')."),
        voice: z.string().max(80).optional().describe("Optional voice name (e.g. 'nova', 'en-US-AriaNeural')."),
      }),
    },
  );
}
