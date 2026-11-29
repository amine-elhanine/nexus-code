import React, { useEffect, useRef, useState, useCallback } from "react";
import { Mic, MicOff, Volume2, VolumeX, X, Radio, Loader2, Send } from "lucide-react";

type VoicePhase = "listening" | "transcribing" | "thinking" | "speaking" | "paused";

export interface VoiceModeOverlayProps {
  open: boolean;
  onClose: () => void;
  running: boolean;
  latestAssistantText: string;
  latestUserText?: string;
  selectedProviderId?: string;
  onSendTranscript: (text: string) => void;
}

export const VoiceModeOverlay: React.FC<VoiceModeOverlayProps> = ({
  open,
  onClose,
  running,
  latestAssistantText,
  selectedProviderId,
  onSendTranscript,
}) => {
  const api = window.nexus;
  const [phase, setPhase] = useState<VoicePhase>("listening");
  const [muted, setMuted] = useState(false);
  const [speakerMuted, setSpeakerMuted] = useState(false);
  const [level, setLevel] = useState(0);
  const [caption, setCaption] = useState("Listening… speak naturally");
  const [errorNote, setErrorNote] = useState("");
  const [manualText, setManualText] = useState("");

  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const rafRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const playbackAudioRef = useRef<HTMLAudioElement | null>(null);
  const wasRunningRef = useRef(false);
  const activeRef = useRef(true);
  const lastSpokenTextRef = useRef(latestAssistantText);

  const stopRecordingTracks = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    try {
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        recorderRef.current.stop();
      }
    } catch { /* ignore */ }
    recorderRef.current = null;
    try {
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
    } catch { /* ignore */ }
    mediaStreamRef.current = null;
    try {
      void audioCtxRef.current?.close();
    } catch { /* ignore */ }
    audioCtxRef.current = null;
  }, []);

  const stopPlayback = useCallback(() => {
    try {
      if (playbackAudioRef.current) {
        playbackAudioRef.current.pause();
        playbackAudioRef.current = null;
      }
    } catch { /* ignore */ }
    try {
      window.speechSynthesis?.cancel();
    } catch { /* ignore */ }
  }, []);

  const speakResponse = useCallback(async (text: string) => {
    if (!activeRef.current || !text.trim() || speakerMuted) {
      setPhase(muted ? "paused" : "listening");
      return;
    }
    setPhase("speaking");
    setCaption(text.slice(0, 180) + (text.length > 180 ? "…" : ""));
    try {
      const tts = await api?.synthesizeSpeech?.({ text, providerId: selectedProviderId });
      if (!activeRef.current) return;
      if (tts?.ok && tts.audioBase64) {
        const audio = new Audio(`data:${tts.mimeType || "audio/mpeg"};base64,${tts.audioBase64}`);
        playbackAudioRef.current = audio;
        audio.onended = () => {
          playbackAudioRef.current = null;
          if (activeRef.current) setPhase(muted ? "paused" : "listening");
        };
        audio.onerror = () => {
          playbackAudioRef.current = null;
          if (activeRef.current) setPhase(muted ? "paused" : "listening");
        };
        await audio.play().catch(() => {
          if (activeRef.current) setPhase(muted ? "paused" : "listening");
        });
        return;
      }
    } catch { /* fall back to Web Speech API */ }

    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        const utter = new SpeechSynthesisUtterance(text.replace(/[#`*[\]]/g, " ").slice(0, 1600));
        utter.onend = () => {
          if (activeRef.current) setPhase(muted ? "paused" : "listening");
        };
        utter.onerror = () => {
          if (activeRef.current) setPhase(muted ? "paused" : "listening");
        };
        window.speechSynthesis.speak(utter);
        return;
      } catch { /* ignore */ }
    }
    setPhase(muted ? "paused" : "listening");
  }, [api, muted, selectedProviderId, speakerMuted]);

  const startListening = useCallback(async () => {
    if (!activeRef.current || muted || running) return;
    setErrorNote("");
    setCaption("Listening… speak naturally");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!activeRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      mediaStreamRef.current = stream;
      chunksRef.current = [];
      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;

      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const actx = new AudioCtx();
      audioCtxRef.current = actx;
      const source = actx.createMediaStreamSource(stream);
      const analyser = actx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);

      let heardSpeech = false;
      let silenceStartedAt = 0;

      const tick = () => {
        if (!activeRef.current || recorderRef.current !== recorder) return;
        analyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / data.length);
        setLevel(Math.min(1, rms * 5));
        const now = performance.now();
        if (rms > 0.035) {
          heardSpeech = true;
          silenceStartedAt = 0;
        } else if (heardSpeech) {
          if (!silenceStartedAt) silenceStartedAt = now;
          else if (now - silenceStartedAt > 1400 && recorder.state === "recording") {
            recorder.stop();
            return;
          }
        }
        rafRef.current = requestAnimationFrame(tick);
      };

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onstop = async () => {
        stopRecordingTracks();
        setLevel(0);
        if (!activeRef.current || !chunksRef.current.length || !heardSpeech) return;
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || "audio/webm" });
        chunksRef.current = [];
        setPhase("transcribing");
        setCaption("Transcribing…");
        try {
          const buf = await blob.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let binary = "";
          for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
          const b64 = btoa(binary);
          const res = await api?.transcribeAudio?.({
            audioBase64: b64,
            mimeType: blob.type || "audio/webm",
            providerId: selectedProviderId,
          });
          if (!activeRef.current) return;
          if (res?.ok && res.text.trim()) {
            setCaption(`"${res.text.trim()}"`);
            setPhase("thinking");
            onSendTranscript(res.text.trim());
            return;
          }
          setErrorNote(res?.error || "Configure an OpenAI, Groq, or Gemini key for voice transcription, or type below.");
          setPhase("paused");
        } catch (err) {
          if (!activeRef.current) return;
          setErrorNote(err instanceof Error ? err.message : "Voice transcription failed.");
          setPhase("paused");
        }
      };

      recorder.start(250);
      rafRef.current = requestAnimationFrame(tick);
    } catch (err) {
      setErrorNote(err instanceof Error ? err.message : "Microphone unavailable.");
      setPhase("paused");
    }
  }, [api, muted, onSendTranscript, running, selectedProviderId, stopRecordingTracks]);

  useEffect(() => {
    activeRef.current = open;
    if (!open) {
      stopRecordingTracks();
      stopPlayback();
      return;
    }
    lastSpokenTextRef.current = latestAssistantText;
    setPhase(muted ? "paused" : "listening");
    return () => {
      activeRef.current = false;
      stopRecordingTracks();
      stopPlayback();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (phase === "listening" && !muted && !running) {
      void startListening();
    } else if (phase !== "listening") {
      stopRecordingTracks();
    }
  }, [open, phase, muted, running]);

  useEffect(() => {
    if (!open) return;
    if (running) {
      wasRunningRef.current = true;
      setPhase("thinking");
      setCaption("Nexus is thinking…");
    } else if (wasRunningRef.current) {
      wasRunningRef.current = false;
      if (latestAssistantText && latestAssistantText !== lastSpokenTextRef.current) {
        lastSpokenTextRef.current = latestAssistantText;
        void speakResponse(latestAssistantText);
      } else {
        setPhase(muted ? "paused" : "listening");
      }
    }
  }, [open, running, latestAssistantText, muted, speakResponse]);

  if (!open) return null;

  return (
    <div className="voice-mode-overlay" role="dialog" aria-label="Voice Conversation Mode">
      <div className="voice-mode-card">
        <div className="voice-mode-header">
          <div className="voice-mode-badge">
            <Radio size={14} />
            <span>Voice Mode</span>
          </div>
          <button
            type="button"
            className="btn btn-icon-sm btn-ghost"
            onClick={() => {
              stopRecordingTracks();
              stopPlayback();
              onClose();
            }}
            title="Exit Voice Mode"
          >
            <X size={16} />
          </button>
        </div>

        <div className="voice-mode-orb-wrap">
          <div
            className={`voice-mode-orb phase-${phase}`}
            style={{ transform: `scale(${1 + level * 0.28})` }}
            onClick={() => {
              if (phase === "speaking") {
                stopPlayback();
                setPhase(muted ? "paused" : "listening");
              } else if (phase === "listening" && recorderRef.current?.state === "recording") {
                recorderRef.current.stop();
              } else if (phase === "paused") {
                setMuted(false);
                setPhase("listening");
              }
            }}
            title={phase === "speaking" ? "Tap to interrupt" : "Tap to send / resume"}
          >
            {phase === "transcribing" || phase === "thinking" ? (
              <Loader2 size={30} className="spin" />
            ) : phase === "speaking" ? (
              <Volume2 size={30} />
            ) : (
              <Mic size={30} />
            )}
          </div>
          <div className="voice-mode-status-label">
            {phase === "listening" && "Listening…"}
            {phase === "transcribing" && "Transcribing…"}
            {phase === "thinking" && "Thinking…"}
            {phase === "speaking" && "Speaking (tap orb to interrupt)"}
            {phase === "paused" && "Paused"}
          </div>
          <p className="voice-mode-caption">{caption}</p>
          {errorNote && <p className="voice-mode-error">{errorNote}</p>}
        </div>

        <form
          className="voice-mode-fallback-form"
          onSubmit={(e) => {
            e.preventDefault();
            const q = manualText.trim();
            if (!q || running) return;
            setManualText("");
            stopRecordingTracks();
            setPhase("thinking");
            onSendTranscript(q);
          }}
        >
          <input
            type="text"
            value={manualText}
            onChange={(e) => setManualText(e.target.value)}
            placeholder="Or type a turn into Voice Mode…"
          />
          <button type="submit" disabled={!manualText.trim() || running} title="Send turn">
            <Send size={13} />
          </button>
        </form>

        <div className="voice-mode-controls">
          <button
            type="button"
            className={`voice-ctrl-btn ${muted ? "muted" : ""}`}
            onClick={() => {
              const nextMuted = !muted;
              setMuted(nextMuted);
              if (nextMuted) {
                stopRecordingTracks();
                if (phase === "listening") setPhase("paused");
              } else if (phase === "paused") {
                setPhase("listening");
              }
            }}
          >
            {muted ? <MicOff size={16} /> : <Mic size={16} />}
            <span>{muted ? "Unmute Mic" : "Mute Mic"}</span>
          </button>
          <button
            type="button"
            className={`voice-ctrl-btn ${speakerMuted ? "muted" : ""}`}
            onClick={() => {
              const nextSpk = !speakerMuted;
              setSpeakerMuted(nextSpk);
              if (nextSpk) stopPlayback();
            }}
          >
            {speakerMuted ? <VolumeX size={16} /> : <Volume2 size={16} />}
            <span>{speakerMuted ? "Speaker Off" : "Speaker On"}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
