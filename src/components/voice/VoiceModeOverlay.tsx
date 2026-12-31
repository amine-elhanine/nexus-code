import React, { useEffect, useRef, useState, useCallback } from "react";
import { Mic, MicOff, Volume2, VolumeX, X, Radio, Loader2, Send } from "lucide-react";
import { encodeAudioBlobForStt, pickAudioMimeType } from "../../utils/audio-capture.js";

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

const VAD_RMS_THRESHOLD = 0.015;
const VAD_SILENCE_MS = 1300;
const VAD_MIN_RECORD_MS = 350;
const TURN_WATCHDOG_MS = 4000;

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
  const [autoSend, setAutoSend] = useState(true);
  const [engineBadge, setEngineBadge] = useState("");
  const [level, setLevel] = useState(0);
  const [caption, setCaption] = useState("Listening… speak naturally");
  const [errorNote, setErrorNote] = useState("");
  const [manualText, setManualText] = useState("");
  const [listenNonce, setListenNonce] = useState(0);

  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const rafRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const playbackAudioRef = useRef<HTMLAudioElement | null>(null);
  const watchdogTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeRef = useRef(false);
  const listenGenRef = useRef(0);
  const cancelRecordingRef = useRef(false);
  const forceSubmitRef = useRef(false);
  const autoSendRef = useRef(true);
  const mutedRef = useRef(false);
  const speakerMutedRef = useRef(false);

  const pendingTurnRef = useRef(false);
  const wasRunningRef = useRef(false);
  const baselineAssistantTextRef = useRef(latestAssistantText);

  useEffect(() => { autoSendRef.current = autoSend; }, [autoSend]);
  useEffect(() => { mutedRef.current = muted; }, [muted]);
  useEffect(() => { speakerMutedRef.current = speakerMuted; }, [speakerMuted]);

  const clearWatchdog = useCallback(() => {
    if (watchdogTimerRef.current) {
      clearTimeout(watchdogTimerRef.current);
      watchdogTimerRef.current = null;
    }
  }, []);

  const stopRecordingTracks = useCallback((cancel = false) => {
    if (cancel) cancelRecordingRef.current = true;
    listenGenRef.current++;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== "inactive") {
      try { rec.stop(); } catch { /* ignore */ }
    }
    if (cancel) {
      chunksRef.current = [];
    }
    try {
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
    } catch { /* ignore */ }
    mediaStreamRef.current = null;
    try {
      void audioCtxRef.current?.close();
    } catch { /* ignore */ }
    audioCtxRef.current = null;
    setLevel(0);
  }, []);

  const stopPlayback = useCallback(() => {
    try {
      if (playbackAudioRef.current) {
        playbackAudioRef.current.pause();
        playbackAudioRef.current.src = "";
        playbackAudioRef.current = null;
      }
    } catch { /* ignore */ }
    try {
      window.speechSynthesis?.cancel();
    } catch { /* ignore */ }
  }, []);

  const speakResponse = useCallback(async (text: string) => {
    if (!activeRef.current || !text.trim() || speakerMutedRef.current) {
      if (activeRef.current) setPhase(mutedRef.current ? "paused" : "listening");
      return;
    }
    stopPlayback();
    setPhase("speaking");
    setCaption(text.slice(0, 180) + (text.length > 180 ? "…" : ""));
    try {
      const tts = await api?.synthesizeSpeech?.({ text, providerId: selectedProviderId || undefined });
      if (!activeRef.current) return;
      if (tts?.ok && tts.audioBase64) {
        const audio = new Audio(`data:${tts.mimeType || "audio/mpeg"};base64,${tts.audioBase64}`);
        playbackAudioRef.current = audio;
        audio.onended = () => {
          playbackAudioRef.current = null;
          if (activeRef.current) setPhase(mutedRef.current ? "paused" : "listening");
        };
        audio.onerror = () => {
          playbackAudioRef.current = null;
          if (activeRef.current) setPhase(mutedRef.current ? "paused" : "listening");
        };
        await audio.play().catch(() => {
          playbackAudioRef.current = null;
          if (activeRef.current) setPhase(mutedRef.current ? "paused" : "listening");
        });
        return;
      }
    } catch { /* fall back to Web Speech API */ }

    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(text.replace(/[#`*[\]]/g, " ").slice(0, 1600));
        utter.onend = () => {
          if (activeRef.current) setPhase(mutedRef.current ? "paused" : "listening");
        };
        utter.onerror = () => {
          if (activeRef.current) setPhase(mutedRef.current ? "paused" : "listening");
        };
        window.speechSynthesis.speak(utter);
        return;
      } catch { /* ignore */ }
    }
    if (activeRef.current) setPhase(mutedRef.current ? "paused" : "listening");
  }, [api, selectedProviderId, stopPlayback]);

  const submitTurn = useCallback((transcript: string) => {
    const clean = transcript.trim();
    if (!clean) return;
    baselineAssistantTextRef.current = latestAssistantText;
    pendingTurnRef.current = true;
    setCaption(`"${clean}"`);
    setPhase("thinking");
    clearWatchdog();
    watchdogTimerRef.current = setTimeout(() => {
      if (activeRef.current && pendingTurnRef.current && !wasRunningRef.current) {
        pendingTurnRef.current = false;
        setErrorNote("No response started from the assistant. Check your provider settings or try again.");
        setPhase("paused");
      }
    }, TURN_WATCHDOG_MS);
    onSendTranscript(clean);
  }, [clearWatchdog, latestAssistantText, onSendTranscript]);

  const startListening = useCallback(async () => {
    if (!activeRef.current || mutedRef.current || running) return;
    const myGen = ++listenGenRef.current;
    cancelRecordingRef.current = false;
    forceSubmitRef.current = false;
    setErrorNote("");
    setCaption(autoSendRef.current ? "Listening… speak naturally (tap orb to send)" : "Listening… tap orb when finished");

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setErrorNote("Microphone recording is unavailable in this environment.");
      setPhase("paused");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!activeRef.current || listenGenRef.current !== myGen) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      mediaStreamRef.current = stream;
      chunksRef.current = [];
      const chosenMime = pickAudioMimeType();
      const recorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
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
      const startedAt = performance.now();

      const tick = () => {
        if (!activeRef.current || recorderRef.current !== recorder) return;
        analyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / data.length);
        setLevel(Math.min(1, rms * 6));
        const now = performance.now();
        if (rms > VAD_RMS_THRESHOLD) {
          heardSpeech = true;
          silenceStartedAt = 0;
        } else if (autoSendRef.current && heardSpeech && now - startedAt >= VAD_MIN_RECORD_MS) {
          if (!silenceStartedAt) silenceStartedAt = now;
          else if (now - silenceStartedAt > VAD_SILENCE_MS && recorder.state === "recording") {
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
        const wasCancelled = cancelRecordingRef.current;
        const wasForced = forceSubmitRef.current;
        const recorded = chunksRef.current;
        chunksRef.current = [];
        forceSubmitRef.current = false;
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        try {
          mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
        } catch { /* ignore */ }
        mediaStreamRef.current = null;
        try {
          void audioCtxRef.current?.close();
        } catch { /* ignore */ }
        audioCtxRef.current = null;
        recorderRef.current = null;
        setLevel(0);

        if (!activeRef.current || wasCancelled) return;
        if (!recorded.length || (!heardSpeech && !wasForced)) {
          if (mutedRef.current) {
            setPhase("paused");
          } else {
            setPhase("listening");
            setListenNonce((n) => n + 1);
          }
          return;
        }

        setPhase("transcribing");
        setCaption("Transcribing…");
        try {
          const blob = new Blob(recorded, { type: recorder.mimeType || chosenMime || "audio/webm" });
          const { audioBase64, mimeType } = await encodeAudioBlobForStt(blob);
          if (!activeRef.current) return;
          if (!audioBase64) {
            setErrorNote("Captured audio was empty. Speak clearly and try again.");
            setPhase("paused");
            return;
          }
          const res = await api?.transcribeAudio?.({
            audioBase64,
            mimeType,
            providerId: selectedProviderId || undefined,
          });
          if (!activeRef.current) return;
          if (res?.ok && res.text.trim()) {
            submitTurn(res.text.trim());
            return;
          }
          setErrorNote(res?.error || "Configure an STT provider in Settings → Voice & Audio, or type below.");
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
      if (!activeRef.current || listenGenRef.current !== myGen) return;
      const name = (err as { name?: string })?.name || "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        setErrorNote("Microphone permission denied. Allow mic access in OS Privacy settings.");
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        setErrorNote("No microphone detected.");
      } else {
        setErrorNote(err instanceof Error ? err.message : "Microphone unavailable.");
      }
      setPhase("paused");
    }
  }, [api, running, selectedProviderId, submitTurn]);

  useEffect(() => {
    activeRef.current = open;
    if (!open) {
      clearWatchdog();
      pendingTurnRef.current = false;
      wasRunningRef.current = false;
      stopRecordingTracks(true);
      stopPlayback();
      return;
    }
    baselineAssistantTextRef.current = latestAssistantText;
    pendingTurnRef.current = false;
    wasRunningRef.current = running;
    setErrorNote("");
    setPhase(mutedRef.current ? "paused" : running ? "thinking" : "listening");

    void api?.getVoiceStatus?.().then((status) => {
      if (!activeRef.current || !status) return;
      if (typeof status.settings?.voiceAutoSend === "boolean") {
        setAutoSend(status.settings.voiceAutoSend);
      }
      const sttLabel = status.settings?.voiceSttProviderId
        ? (status.sttProviders.find((p) => p.id === status.settings.voiceSttProviderId)?.label || "Custom")
        : (status.sttProviders[0]?.label || (status.hasLocalOsStt ? "Windows Speech" : "None"));
      const ttsLabel = status.settings?.voiceTtsProviderId
        ? (status.ttsProviders.find((p) => p.id === status.settings.voiceTtsProviderId)?.label || "Custom")
        : (status.ttsProviders[0]?.label || (status.hasLocalOsTts ? "OS Speech" : "Browser"));
      setEngineBadge(`STT: ${sttLabel} · TTS: ${ttsLabel}`);
    }).catch(() => {});

    return () => {
      activeRef.current = false;
      clearWatchdog();
      stopRecordingTracks(true);
      stopPlayback();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (phase === "listening" && !muted && !running) {
      void startListening();
    } else if (phase !== "listening") {
      stopRecordingTracks(phase === "paused" || phase === "speaking" || phase === "thinking");
    }
  }, [open, phase, muted, running, listenNonce]);

  useEffect(() => {
    if (!open) return;
    if (running) {
      clearWatchdog();
      wasRunningRef.current = true;
      setPhase("thinking");
      setCaption("Nexus is thinking…");
      return;
    }
    if (wasRunningRef.current) {
      wasRunningRef.current = false;
      clearWatchdog();
      if (latestAssistantText && latestAssistantText !== baselineAssistantTextRef.current) {
        pendingTurnRef.current = false;
        baselineAssistantTextRef.current = latestAssistantText;
        void speakResponse(latestAssistantText);
      } else if (!pendingTurnRef.current) {
        setPhase(mutedRef.current ? "paused" : "listening");
      }
    } else if (pendingTurnRef.current && latestAssistantText && latestAssistantText !== baselineAssistantTextRef.current) {
      clearWatchdog();
      pendingTurnRef.current = false;
      baselineAssistantTextRef.current = latestAssistantText;
      void speakResponse(latestAssistantText);
    }
  }, [open, running, latestAssistantText, clearWatchdog, speakResponse]);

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
              clearWatchdog();
              stopRecordingTracks(true);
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
                forceSubmitRef.current = true;
                cancelRecordingRef.current = false;
                try { recorderRef.current.stop(); } catch { /* ignore */ }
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
          {engineBadge && <p className="voice-mode-engine-note">{engineBadge}</p>}
          {errorNote && <p className="voice-mode-error">{errorNote}</p>}
        </div>

        <form
          className="voice-mode-fallback-form"
          onSubmit={(e) => {
            e.preventDefault();
            const q = manualText.trim();
            if (!q || running) return;
            setManualText("");
            stopRecordingTracks(true);
            submitTurn(q);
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

        <label className="voice-mode-autosend">
          <input
            type="checkbox"
            checked={autoSend}
            onChange={(e) => {
              const next = e.target.checked;
              setAutoSend(next);
              void api?.saveAppSettings?.({ voiceAutoSend: next }).catch(() => {});
            }}
          />
          <span>Auto-send on silence</span>
        </label>

        <div className="voice-mode-controls">
          <button
            type="button"
            className={`voice-ctrl-btn ${muted ? "muted" : ""}`}
            onClick={() => {
              const nextMuted = !muted;
              setMuted(nextMuted);
              if (nextMuted) {
                stopRecordingTracks(true);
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
              if (nextSpk) {
                stopPlayback();
                if (phase === "speaking") setPhase(muted ? "paused" : "listening");
              }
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
