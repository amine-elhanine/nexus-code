import React, { useEffect, useRef, useState } from "react";
import { Clock } from "lucide-react";
import { formatElapsedDuration, toTimestampMs } from "../../utils/timer.js";

/**
 * Live or completed task duration badge.
 * Ticks every second while `running` is true, and locks to `finishedAt - startedAt` when complete.
 */
export function TaskTimerBadge({
  startedAt,
  finishedAt,
  running,
  variant = "inline",
  title,
}: {
  startedAt?: number | string | null;
  finishedAt?: number | string | null;
  running: boolean;
  variant?: "composer" | "inline";
  title?: string;
}) {
  const explicitStartMs = toTimestampMs(startedAt);
  const explicitEndMs = toTimestampMs(finishedAt);
  const fallbackStartRef = useRef<number>(Date.now());
  const wasRunningRef = useRef(false);

  if (running && !wasRunningRef.current) {
    fallbackStartRef.current = Date.now();
  }
  wasRunningRef.current = running;

  const effectiveStartMs = explicitStartMs ?? (running ? fallbackStartRef.current : null);

  const [elapsedSeconds, setElapsedSeconds] = useState<number>(() => {
    if (effectiveStartMs === null) return 0;
    const endMs = running ? Date.now() : (explicitEndMs ?? Date.now());
    return Math.max(0, Math.floor((endMs - effectiveStartMs) / 1000));
  });

  useEffect(() => {
    if (!running || effectiveStartMs === null) return;
    const sync = () => {
      const next = Math.max(0, Math.floor((Date.now() - effectiveStartMs) / 1000));
      setElapsedSeconds((prev) => (prev === next ? prev : next));
    };
    sync();
    const timer = window.setInterval(sync, 250);
    return () => window.clearInterval(timer);
  }, [running, effectiveStartMs]);

  if (running) {
    const label = formatElapsedDuration(elapsedSeconds * 1000);
    return (
      <span
        className={`task-timer-pill variant-${variant} is-running`}
        title={title || "Elapsed time since request was sent"}
        aria-label={`Elapsed time ${label}`}
      >
        {variant === "composer" ? (
          <span className="task-timer-dot" />
        ) : (
          <Clock size={11} className="task-timer-icon" />
        )}
        <span className="task-timer-value">{label}</span>
      </span>
    );
  }

  if (explicitStartMs === null || explicitEndMs === null || explicitEndMs < explicitStartMs) {
    return null;
  }

  const finalLabel = formatElapsedDuration(Math.max(1000, explicitEndMs - explicitStartMs));
  return (
    <span
      className={`task-timer-pill variant-${variant}`}
      title={title || "Total task duration"}
      aria-label={`Elapsed time ${finalLabel}`}
    >
      <Clock size={11} className="task-timer-icon" />
      <span className="task-timer-value">{finalLabel}</span>
    </span>
  );
}
