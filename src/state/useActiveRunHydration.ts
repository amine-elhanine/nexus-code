import { useEffect, useRef } from "react";

export type ActiveAgentRun = { sessionId: string; startedAt: number };

type ActiveRunApi = { getActiveAgentRuns?: () => Promise<ActiveAgentRun[]> };

/**
 * Reattach running-session state to main-process runs after a renderer
 * reload (dev refresh, Ctrl+R, crash recovery). The main process keeps agent
 * runs alive across a page reload, but the reloaded page starts with empty
 * React state — without rehydration it looks idle while the backend run slot
 * is still held (the next submit then fails with "An agent run is already in
 * progress in this session") and the pending prompt/stop controls are lost.
 *
 * Runs that finished between page load and the hydration call (their final
 * event may have fired before our listener attached) are pruned by a second
 * query shortly afterwards.
 */
export function useActiveRunHydration(
  api: unknown,
  handlers: {
    markRunning: (runs: ActiveAgentRun[]) => void;
    pruneRunning: (sessionIds: string[]) => void;
  }
): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const getter = (api as ActiveRunApi | null | undefined)?.getActiveAgentRuns;
    if (typeof getter !== "function") return;

    const query = (): Promise<ActiveAgentRun[]> =>
      getter().then((runs) =>
        Array.isArray(runs)
          ? runs.filter((run): run is ActiveAgentRun => Boolean(run && typeof run.sessionId === "string"))
          : []
      );

    void query()
      .then((runs) => {
        if (cancelled || !runs.length) return;
        handlersRef.current.markRunning(runs);
        const hydratedIds = runs.map((run) => run.sessionId);
        timer = window.setTimeout(() => {
          if (cancelled) return;
          void query()
            .then((fresh) => {
              if (cancelled) return;
              const activeIds = new Set(fresh.map((run) => run.sessionId));
              const stale = hydratedIds.filter((id) => !activeIds.has(id));
              if (stale.length) handlersRef.current.pruneRunning(stale);
            })
            .catch(() => {});
        }, 2500);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [api]);
}
