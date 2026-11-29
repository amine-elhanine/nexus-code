// Per-session FIFO live user steering queue for mid-run guidance injection.
// Enables users to steer an active agent turn without cancelling or losing
// current progress or tool state.

const MAX_QUEUE_LENGTH = 20;
const steeringQueues = new Map<string, string[]>();

/** Enqueue a live steering note for an active session. Returns new queue size. */
export function enqueueSteeringMessage(sessionId: string, message: string): number {
  const clean = String(message || "").trim();
  if (!sessionId || !clean) return 0;
  const existing = steeringQueues.get(sessionId) ?? [];
  if (existing.length >= MAX_QUEUE_LENGTH) {
    existing.shift();
  }
  existing.push(clean);
  steeringQueues.set(sessionId, existing);
  return existing.length;
}

/** Drain and return all queued steering notes for a session in FIFO order. */
export function drainSteeringMessages(sessionId: string): string[] {
  if (!sessionId) return [];
  const existing = steeringQueues.get(sessionId);
  if (!existing || existing.length === 0) return [];
  steeringQueues.delete(sessionId);
  return existing;
}

/** Number of pending steering notes queued for a session. */
export function peekSteeringCount(sessionId: string): number {
  return steeringQueues.get(sessionId)?.length ?? 0;
}

/** Clear all queued steering notes for a session (e.g. on cancellation). */
export function clearSteeringQueue(sessionId: string): void {
  if (!sessionId) return;
  steeringQueues.delete(sessionId);
}
