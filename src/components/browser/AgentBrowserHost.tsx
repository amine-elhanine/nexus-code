import React, { useEffect, useRef, useState } from "react";
import { CHROME_DESKTOP_UA } from "./ua.js";
import { buildFillScript, validFillPlan } from "../../../electron/vault/vault-autofill-script.js";

type BridgeRequest = { id: string; scope?: string; kind: string; url?: string; js?: string; keyCode?: string; plan?: unknown };
type BridgeReply = { ok: boolean; url?: string; title?: string; value?: unknown; dataUrl?: string; width?: number; height?: number; error?: string };

type HandoffRequest = {
  id: string;
  sessionId?: string;
  scope: "home" | "code";
  kind: string;
  label: string;
  detail?: string;
  origin?: string;
  url?: string;
  createdAt: string;
};

// Minimal webview surface this host needs (full API lives on the real
// element; only called members are declared).
type AgentWebview = {
  loadURL: (url: string) => Promise<void>;
  executeJavaScript: (code: string) => Promise<unknown>;
  goBack: () => void;
  reload: () => void;
  canGoBack: () => boolean;
  getURL: () => string;
  sendInputEvent: (event: { type: string; keyCode?: string }) => void;
  capturePage: () => Promise<{ toDataURL: () => string; getSize: () => { width: number; height: number } }>;
  addEventListener: (type: string, listener: (event?: { errorDescription?: string; url?: string }) => void) => void;
  removeEventListener: (type: string, listener: (event?: never) => void) => void;
};

const SETTLE_MS = 600;

// Always-mounted, offscreen-positioned (never display:none — backgrounded
// webviews throttle timers/loads) twin webviews that execute the agent's
// browsing ops — one per browser, fully separate sessions:
// persist:browser-home and persist:browser-code share NOTHING (cookies,
// storage, cache, logins). Same partitions as the visible sidebar browsers,
// so the agent and the user always meet in the same jar.
//
// During a human handoff (2FA/CAPTCHA/Cloudflare), the matching webview is
// surfaced in-place as the takeover surface — same session, same DOM.
export const AgentBrowserHost: React.FC = () => {
  const homeRef = useRef<AgentWebview | null>(null);
  const codeRef = useRef<AgentWebview | null>(null);
  const [takeover, setTakeover] = useState<HandoffRequest | null>(null);

  useEffect(() => {
    const api = (window.nexus) as unknown as {
      onHandoffRequest?: (handler: (request: HandoffRequest) => void) => () => void;
      onHandoffResolved?: (handler: (payload: { id: string; decision: string }) => void) => () => void;
      getPendingHandoffs?: () => Promise<HandoffRequest[]>;
    };
    if (typeof api.onHandoffRequest !== "function") return undefined;
    const refreshPending = () => {
      void api.getPendingHandoffs?.().then((list) => {
        if (Array.isArray(list) && list.length) setTakeover((current) => current || list[0]);
      }).catch(() => {});
    };
    const offRequest = api.onHandoffRequest((request) => {
      if (!request || typeof request.id !== "string") return;
      setTakeover(request);
    });
    const offResolved = api.onHandoffResolved?.((payload) => {
      setTakeover((current) => (current && current.id === payload?.id ? null : current));
      refreshPending();
    });
    refreshPending();
    return () => {
      offRequest?.();
      offResolved?.();
    };
  }, []);

  useEffect(() => {
    const api = (window.nexus) as unknown as {
      onAgentBrowserRequest?: (handler: (req: BridgeRequest) => Promise<BridgeReply>) => () => void;
    };
    if (typeof api.onAgentBrowserRequest !== "function") return undefined;

    function waitFor(wv: AgentWebview, okEvents: string[], timeoutMs: number): Promise<void> {
      return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          cleanup();
          resolve(); // Resolve on timeout: allow inspecting partial content instead of failing
        }, timeoutMs);
        const cleanup = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          for (const ev of okEvents) wv.removeEventListener(ev, onOk as never);
          wv.removeEventListener("did-fail-load", onFail as never);
          wv.removeEventListener("dom-ready", onOk as never);
        };
        const onOk = () => {
          cleanup();
          resolve();
        };
        const onFail = (event?: { errorDescription?: string; isMainFrame?: boolean; errorCode?: number }) => {
          // Ignore subframe and asset failures (ads, analytics, tracking pixels, etc.)
          if (event && event.isMainFrame === false) return;
          // Ignore aborted requests (redirects)
          if (event && (event.errorCode === -3 || event.errorCode === -301)) return;
          cleanup();
          resolve();
        };
        for (const ev of okEvents) wv.addEventListener(ev, onOk);
        wv.addEventListener("dom-ready", onOk);
        wv.addEventListener("did-fail-load", onFail);
      });
    }

    const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    return api.onAgentBrowserRequest(async (req): Promise<BridgeReply> => {
      const scope = req.scope === "home" ? "home" : "code";
      const wv = (scope === "home" ? homeRef : codeRef).current;
      if (!wv) return { ok: false, error: "Agent webview is not mounted yet." };
      try {
        switch (req.kind) {
          case "load": {
            if (!req.url) return { ok: false, error: "No URL to load." };
            const gate = waitFor(wv, ["did-finish-load", "dom-ready"], 12000);
            try {
              void wv.loadURL(req.url).catch(() => {});
            } catch { /* proceed to gate */ }
            await gate;
            await settle();
            let title = "";
            let currentUrl = req.url;
            try {
              currentUrl = wv.getURL() || req.url;
              title = String(await wv.executeJavaScript("document.title || ''"));
            } catch { /* title is best-effort */ }
            return { ok: true, url: currentUrl, title };
          }
          case "eval": {
            const value = await wv.executeJavaScript(req.js || "null");
            return { ok: true, value: value ?? null };
          }
          case "vault_fill": {
            const plan = validFillPlan(req.plan);
            if (!plan) return { ok: false, error: "Invalid autofill plan." };
            const value = await wv.executeJavaScript(buildFillScript(plan));
            return { ok: true, value: value ?? null, url: wv.getURL() };
          }
          case "back": {
            if (!wv.canGoBack()) return { ok: false, error: "No back history in the agent browser." };
            const gate = waitFor(wv, ["did-finish-load", "did-navigate-in-page"], 12000);
            wv.goBack();
            await gate;
            await settle();
            return { ok: true, url: wv.getURL() };
          }
          case "reload": {
            const gate = waitFor(wv, ["did-finish-load", "did-navigate-in-page"], 12000);
            wv.reload();
            try {
              await gate;
            } catch { /* proceed even if the event never fires */ }
            await settle();
            return { ok: true, url: wv.getURL() };
          }
          case "press": {
            wv.sendInputEvent({ type: "keyDown", keyCode: req.keyCode });
            wv.sendInputEvent({ type: "keyUp", keyCode: req.keyCode });
            await new Promise((resolve) => setTimeout(resolve, 400));
            return { ok: true, url: wv.getURL() };
          }
          case "shot": {
            const image = await wv.capturePage();
            const size = image.getSize();
            return { ok: true, dataUrl: image.toDataURL(), width: size.width, height: size.height };
          }
          default:
            return { ok: false, error: `Unknown agent browser op "${req.kind}".` };
        }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    });
  }, []);

  const resolveTakeover = (decision: "done" | "cancel") => {
    const id = takeover?.id;
    if (!id) return;
    const api = (window.nexus) as unknown as { resolveHandoff?: (id: string, decision: "done" | "cancel") => Promise<boolean> };
    void Promise.resolve(api.resolveHandoff?.(id, decision)).catch(() => {}).finally(() => {
      setTakeover((current) => (current && current.id === id ? null : current));
    });
  };

  return (
    <>
      {takeover && <div className="agent-takeover-backdrop" />}
      {takeover && (
        <div className="agent-takeover-bar" role="dialog" aria-label="Human verification required">
          <div className="agent-takeover-copy">
            <strong>{takeover.label}</strong>
            <span>
              {takeover.detail || "Complete the verification in the panel below, then click Done."}
              {takeover.origin ? ` · ${takeover.origin}` : ""}
            </span>
          </div>
          <div className="agent-takeover-actions">
            <button type="button" className="btn-secondary" onClick={() => resolveTakeover("cancel")}>
              Cancel
            </button>
            <button type="button" className="btn-primary" onClick={() => resolveTakeover("done")}>
              Done — continue agent
            </button>
          </div>
        </div>
      )}
      <div
        className={`agent-webview-host${takeover ? " agent-webview-host--takeover" : ""}${takeover ? ` agent-webview-host--takeover-${takeover.scope}` : ""}`}
        aria-hidden={takeover ? undefined : "true"}
      >
        <div className={`agent-webview-slot${takeover?.scope === "home" ? " is-takeover" : ""}`}>
          <webview
            ref={homeRef as never}
            src="about:blank"
            useragent={CHROME_DESKTOP_UA}
            partition="persist:browser-home"
            webpreferences="contextIsolation=yes"
            tabIndex={takeover?.scope === "home" ? 0 : -1}
          />
        </div>
        <div className={`agent-webview-slot${takeover?.scope === "code" ? " is-takeover" : ""}`}>
          <webview
            ref={codeRef as never}
            src="about:blank"
            useragent={CHROME_DESKTOP_UA}
            partition="persist:browser-code"
            webpreferences="contextIsolation=yes"
            tabIndex={takeover?.scope === "code" ? 0 : -1}
          />
        </div>
      </div>
    </>
  );
};
