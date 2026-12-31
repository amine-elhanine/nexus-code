// Shared renderer audio capture helpers for voice dictation and Voice Mode.
// Downsamples recorded MediaRecorder blobs to 16 kHz mono 16-bit PCM WAV so
// every STT engine (OpenAI, Groq, Gemini, OpenRouter, Windows Speech) accepts
// the payload cleanly without codec-parameter mismatches.

const TARGET_SAMPLE_RATE = 16_000;

export function pickAudioMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      /* ignore unsupported probe */
    }
  }
  return "";
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const idx = dataUrl.indexOf(",");
      resolve(idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl);
    };
    reader.onerror = () => reject(reader.error || new Error("Failed to read audio blob."));
    reader.readAsDataURL(blob);
  });
}

function encodeMonoPcm16Wav(samples: Float32Array, sampleRate: number): Blob {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true);  // linear PCM
  view.setUint16(22, 1, true);  // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

function mixAndDownsampleTo16k(decoded: AudioBuffer): Float32Array {
  const channels = decoded.numberOfChannels;
  const srcLen = decoded.length;
  const mono = new Float32Array(srcLen);
  for (let c = 0; c < channels; c++) {
    const ch = decoded.getChannelData(c);
    for (let i = 0; i < srcLen; i++) mono[i] += ch[i];
  }
  if (channels > 1) {
    const inv = 1 / channels;
    for (let i = 0; i < srcLen; i++) mono[i] *= inv;
  }
  if (decoded.sampleRate === TARGET_SAMPLE_RATE) return mono;

  const ratio = decoded.sampleRate / TARGET_SAMPLE_RATE;
  const outLen = Math.max(1, Math.floor(srcLen / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcIdx = i * ratio;
    const left = Math.floor(srcIdx);
    const right = Math.min(srcLen - 1, left + 1);
    const frac = srcIdx - left;
    out[i] = mono[left] * (1 - frac) + mono[right] * frac;
  }
  return out;
}

export async function encodeAudioBlobForStt(blob: Blob): Promise<{ audioBase64: string; mimeType: string }> {
  const fallbackMime = String(blob.type || "audio/webm").split(";")[0].trim() || "audio/webm";
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx) {
      const ctx = new AudioCtx();
      try {
        const arrayBuf = await blob.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
        const pcm16k = mixAndDownsampleTo16k(decoded);
        const wavBlob = encodeMonoPcm16Wav(pcm16k, TARGET_SAMPLE_RATE);
        const audioBase64 = await blobToBase64(wavBlob);
        if (audioBase64) return { audioBase64, mimeType: "audio/wav" };
      } finally {
        await ctx.close().catch(() => {});
      }
    }
  } catch {
    /* fall through to raw blob with stripped MIME */
  }
  const audioBase64 = await blobToBase64(blob);
  return { audioBase64, mimeType: fallbackMime };
}
