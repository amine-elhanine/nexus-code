import React, { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, RefreshCw, Globe, X, MessageSquare, Play, Plus, Bot } from "lucide-react";
import { CHROME_DESKTOP_UA } from "./ua.js";

type MiniWebview = {
  loadURL: (url: string) => Promise<void>;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  getURL: () => string;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  addEventListener: (type: string, listener: (event?: { url?: string; title?: string }) => void) => void;
  removeEventListener: (type: string, listener: (event?: never) => void) => void;
};

type DaemonServer = { id: string; name: string; port: number; url: string; command: string };

type SideTab = {
  id: string;
  title: string;
  url: string;
  inputUrl: string;
  loading: boolean;
  isAgent: boolean;
};

const AGENT_TAB_ID = "agent-tab";
const NEW_TAB_URL = "https://www.google.com";
const MAX_USER_TABS = 7;

// Per-browser persisted state, keyed by scope ("home" | "code"). React
// reuses same-type components at the same tree position across renders —
// without this (plus distinct keys), switching areas would keep ONE shared
// tab state instead of two independent browsers.
type PersistedBrowser = { tabs: SideTab[]; activeTabId: string };
const browsersByScope: Record<string, PersistedBrowser> = {};
const mirroredByScope: Record<string, string | null> = {};
// Last agent-viewed URL per session & scope: feeding
// the agent tab on mount, even if the sidebar wasn't mounted when navigation began.
const lastAgentUrlBySession: Record<string, string> = {};
const lastAgentUrlByScope: Record<string, string> = {};

if (typeof window !== "undefined") {
  const api = (window as unknown as { nexus?: { onBrowserAgentActivity?: (cb: (payload: { url: string; sessionId?: string; scope?: "home" | "code" }) => void) => void } }).nexus;
  if (typeof api?.onBrowserAgentActivity === "function") {
    api.onBrowserAgentActivity((payload) => {
      if (!payload?.url) return;
      if (payload.sessionId) lastAgentUrlBySession[payload.sessionId] = payload.url;
      if (payload.scope) lastAgentUrlByScope[payload.scope] = payload.url;
    });
  }
}

function resolveMiniUrl(input: string): string {
  const query = input.trim();
  if (!query) return NEW_TAB_URL;
  if (/^https?:\/\//i.test(query)) return query;
  if (/^localhost(:\d+)?(\/.*)?$/i.test(query) || /^127\.0\.0\.1(:\d+)?(\/.*)?$/i.test(query)) {
    return `http://${query}`;
  }
  const isDomain = /^([a-z0-9]+(-[a-z0-9]+)*\.)+[a-z]{2,}(:\d+)?(\/.*)?$/i.test(query);
  if (isDomain && !query.includes(" ")) return `https://${query}`;
  return `https://www.google.com/search?q=${encodeURIComponent(query)}`;
}

function shortHost(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
      return `localhost:${parsed.port || "80"}`;
    }
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return url.slice(0, 24);
  }
}

function titleFor(url: string, isAgent: boolean): string {
  if (isAgent) return url === "about:blank" ? "Agent" : `Agent: ${shortHost(url)}`;
  return shortHost(url);
}

// Tabbed mini browser for the sidebar. The pinned Agent tab belongs to the
// agent: its navigations land there and never touch your tabs. In Watching
// mode the view flips to the agent tab automatically; otherwise a Follow
// banner offers it. Every tab keeps its own mounted webview (agent included),
// so switching tabs never reloads pages and the agent keeps working while
// you browse elsewhere.
export const SidebarBrowser: React.FC<{
  sessionId?: string | null;
  /** Which browser this is: separate partitions, separate jars. */
  browserScope: "home" | "code";
  projectRoot?: string;
  files?: Array<{ path: string; kind: "file" | "folder" }>;
  onSendToAgent?: (prompt: string) => void;
  onAgentNavigate?: () => void;
  initialUrl?: string;
  hideTabBar?: boolean;
  isAgentOnly?: boolean;
  tabId?: string;
  onTitleChange?: (title: string, url: string) => void;
}> = ({
  sessionId,
  browserScope,
  projectRoot,
  files = [],
  onSendToAgent,
  onAgentNavigate,
  initialUrl,
  hideTabBar = false,
  isAgentOnly = false,
  tabId,
  onTitleChange,
}) => {
  const makeTab = (id: string, url: string, isAgent: boolean): SideTab => ({
    id,
    title: titleFor(url, isAgent),
    url,
    inputUrl: url,
    loading: false,
    isAgent,
  });

  const firstUserTabId = useRef(tabId || `tab-${Date.now()}`).current;
  const sessionKey = sessionId || "none";
  const initialAgentUrl = initialUrl || lastAgentUrlBySession[sessionKey] || lastAgentUrlByScope[browserScope];
  const [tabs, setTabs] = useState<SideTab[]>(() => {
    if (hideTabBar) {
      if (isAgentOnly) {
        return [makeTab(AGENT_TAB_ID, initialAgentUrl || "about:blank", true)];
      }
      return [makeTab(firstUserTabId, initialUrl || NEW_TAB_URL, false)];
    }
    const saved = browsersByScope[browserScope];
    if (saved) {
      if (initialAgentUrl) {
        return saved.tabs.map((t) =>
          t.isAgent ? { ...t, url: initialAgentUrl, inputUrl: initialAgentUrl, title: titleFor(initialAgentUrl, true) } : t
        );
      }
      return saved.tabs;
    }
    return [
      makeTab(AGENT_TAB_ID, initialAgentUrl || "about:blank", true),
      makeTab(firstUserTabId, NEW_TAB_URL, false),
    ];
  });
  const [activeTabId, setActiveTabId] = useState<string>(() => {
    if (hideTabBar) {
      return isAgentOnly ? AGENT_TAB_ID : firstUserTabId;
    }
    if (initialAgentUrl) return AGENT_TAB_ID;
    const saved = browsersByScope[browserScope];
    if (saved && saved.tabs.some((t) => t.id === saved.activeTabId)) return saved.activeTabId;
    return firstUserTabId;
  });
  // Remount epoch per tab: only user/agent-initiated navigations remount the
  // webview (fresh src). Event-driven syncs (link clicks, SPA navs, titles)
  // update state WITHOUT remounting, or pages would reload in a loop.
  const [navEpoch, setNavEpoch] = useState<Record<string, number>>({});
  const [headless, setHeadless] = useState(true);
  const [agentBanner, setAgentBanner] = useState<string | null>(null);
  const [servers, setServers] = useState<DaemonServer[]>([]);
  const [startingServer, setStartingServer] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const webviews = useRef<Record<string, MiniWebview | null>>({});

  const headlessRef = useRef(true);
  const sessionIdRef = useRef(sessionId);
  const browserScopeRef = useRef(browserScope);
  const hideTabBarRef = useRef(hideTabBar);
  const isAgentOnlyRef = useRef(isAgentOnly);
  const onTitleChangeRef = useRef(onTitleChange);
  const onAgentNavigateRef = useRef<(() => void) | undefined>(undefined);
  headlessRef.current = headless;
  sessionIdRef.current = sessionId;
  browserScopeRef.current = browserScope;
  hideTabBarRef.current = hideTabBar;
  isAgentOnlyRef.current = isAgentOnly;
  onTitleChangeRef.current = onTitleChange;
  onAgentNavigateRef.current = onAgentNavigate;

  // Persist this browser's tabs so a trip to the other mode (which unmounts
  // this instance) restores them on return — per scope, never shared.
  useEffect(() => {
    if (!hideTabBar) {
      browsersByScope[browserScope] = { tabs, activeTabId };
    }
  }, [hideTabBar, browserScope, tabs, activeTabId]);

  const activeTab = tabs.find((t) => t.id === activeTabId) || tabs[0];
  const lastReportedTitleRef = useRef<string>("");

  useEffect(() => {
    if (!activeTab) return;
    const key = `${activeTab.id}\0${activeTab.title}\0${activeTab.url}`;
    if (lastReportedTitleRef.current === key) return;
    lastReportedTitleRef.current = key;
    onTitleChangeRef.current?.(activeTab.title, activeTab.url);
  }, [activeTab?.id, activeTab?.title, activeTab?.url]);

  function patchTab(tId: string, patch: Partial<SideTab>) {
    setTabs((prev) => prev.map((t) => (t.id === tId ? { ...t, ...patch } : t)));
  }

  function bumpEpoch(tId: string) {
    setNavEpoch((prev) => ({ ...prev, [tId]: (prev[tId] || 0) + 1 }));
  }

  function navigateTab(tId: string, raw: string) {
    const finalUrl = resolveMiniUrl(raw);
    bumpEpoch(tId);
    if (tId === AGENT_TAB_ID) {
      // User took the wheel on the agent tab — next agent load re-syncs it.
      mirroredByScope[browserScope] = null;
    }
    const nextTitle = titleFor(finalUrl, tId === AGENT_TAB_ID);
    patchTab(tId, { url: finalUrl, inputUrl: finalUrl, title: nextTitle, loading: true });
    onTitleChange?.(nextTitle, finalUrl);
  }

  function newTab() {
    const userTabs = tabs.filter((t) => !t.isAgent).length;
    if (userTabs >= MAX_USER_TABS) return;
    const tab = makeTab(`tab-${Date.now()}`, NEW_TAB_URL, false);
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.id);
  }

  function closeTab(tabId: string) {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab || tab.isAgent) return; // agent tab is pinned
    const rest = tabs.filter((t) => t.id !== tabId);
    setTabs(rest);
    if (activeTabId === tabId && rest.length) {
      setActiveTabId(rest[rest.length - 1].id);
    }
    delete webviews.current[tabId];
  }

  function goActive(delta: -1 | 1) {
    const wv = webviews.current[activeTab.id];
    if (!wv) return;
    if (delta === -1 && wv.canGoBack()) wv.goBack();
    else if (delta === 1 && wv.canGoForward()) wv.goForward();
  }

  function reloadActive() {
    webviews.current[activeTab.id]?.reload();
  }

  async function startDevServer() {
    const api = window.nexus as unknown as {
      startDaemon?: (name: string, command: string, cwd?: string) => Promise<{ id: string }>;
      listDaemons?: () => Promise<Array<{ id: string; status: string; port?: number }>>;
    };
    if (typeof api.startDaemon !== "function") return;
    setStartingServer(true);
    setStartError(null);
    try {
      const packageFiles = files.filter((file) => file.kind === "file" && /(^|\/)package\.json$/i.test(file.path));
      const rootPackage = packageFiles.find((file) => file.path === "package.json");
      const packagePath = rootPackage?.path || packageFiles.sort((a, b) => a.path.split("/").length - b.path.split("/").length)[0]?.path;
      const lastSlash = packagePath ? packagePath.lastIndexOf("/") : -1;
      const packageDir = lastSlash > 0 ? packagePath!.slice(0, lastSlash) : "";
      const command = packageDir
        ? `npm --prefix "${packageDir}" run dev`
        : "npm run dev";
      const created = await api.startDaemon("Dev Server", command, projectRoot || "");
      // startDaemon resolves as soon as the process is spawned — the server
      // itself takes seconds to bind a port (or crash). Waiting here keeps
      // the button honest ("Starting…" until it's actually up) instead of
      // flashing back to "Run project" with no idea what happened.
      const pollDeadline = Date.now() + 20000;
      while (Date.now() < pollDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 700));
        const daemon = await api
          .listDaemons?.()
          .then((list) => (list || []).find((d) => d.id === created?.id))
          .catch(() => undefined);
        if (!daemon || daemon.status === "crashed" || daemon.status === "stopped") {
          setStartError("Dev server failed to start — check its logs in Services.");
          return;
        }
        if (daemon.port) return; // chip appears via the servers poll
      }
      // Still no port after 20s: leave it running (slow builds exist) but stop
      // pretending the click is in flight — the chip will appear on its own.
      setStartError("Still starting… if it never appears, check the Services dialog.");
    } catch { /* error surfaces in Services dialog */ }
    finally {
      setStartingServer(false);
    }
  }

  // Daemons + headless preference + agent activity subscription.
  useEffect(() => {
    const api = window.nexus as unknown as {
      listDaemons?: () => Promise<Array<{ id: string; name: string; status: string; port?: number; command: string }>>;
      getBrowserHeadless?: () => Promise<boolean>;
      onBrowserAgentActivity?: (listener: (payload: { url: string; timestamp: string; autoFollow?: boolean; forceFollow?: boolean; sessionId?: string; scope?: "home" | "code" }) => void) => () => void;
    };
    const loadServers = () => {
      if (typeof api.listDaemons !== "function") return;
      api
        .listDaemons()
        .then((daemons) =>
          setServers(
            (daemons || [])
              .filter((d) => d.status === "running" && d.port)
              .map((d) => ({ id: d.id, name: d.name, port: d.port!, url: `http://localhost:${d.port}`, command: d.command }))
          )
        )
        .catch(() => {});
    };
    void loadServers();
    const interval = setInterval(loadServers, 5000);
    if (typeof api.getBrowserHeadless === "function") {
      api.getBrowserHeadless().then((value) => {
        setHeadless(value);
        headlessRef.current = value;
      }).catch(() => {});
    }
    let unsubscribe: (() => void) | undefined;
    if (typeof api.onBrowserAgentActivity === "function") {
      unsubscribe = api.onBrowserAgentActivity((payload) => {
        if (!payload?.url) return;
        const currentScope = browserScopeRef.current;
        if (payload.scope && payload.scope !== currentScope) return;
        // Foreign sessions never touch this browser: each chat owns its
        // agent page, so a background run from another chat/area is ignored
        // here (its own sidebar mirrors it when mounted).
        if (payload.sessionId && sessionIdRef.current && payload.sessionId !== sessionIdRef.current) return;
        lastAgentUrlBySession[sessionIdRef.current || "none"] = payload.url;
        // Dedicated user tabs are never touched by agent browsing
        if (hideTabBarRef.current && !isAgentOnlyRef.current) return;
        // Only page loads mirror into the agent tab — clicks/fills/etc. show
        // in the chat transcript; remounting on those would just flash.
        if (payload.autoFollow === false) return;
        if (mirroredByScope[currentScope] !== payload.url) {
          mirroredByScope[currentScope] = payload.url;
          bumpEpoch(AGENT_TAB_ID);
          setTabs((prev) =>
            prev.map((t) =>
              t.isAgent ? { ...t, url: payload.url, inputUrl: payload.url, title: titleFor(payload.url, true), loading: true } : t
            )
          );
          onTitleChangeRef.current?.(shortHost(payload.url), payload.url);
        }
        if (payload.forceFollow || !headlessRef.current) {
          // Watching mode follows all agent browsing. Explicit preview requests
          // also open the Browser pane even when headless browsing is enabled.
          setActiveTabId(AGENT_TAB_ID);
          onAgentNavigateRef.current?.();
        } else {
          setAgentBanner(payload.url);
        }
      });
    }
    return () => {
      clearInterval(interval);
      unsubscribe?.();
    };
  }, []);

  // Switching chats swaps the agent tab to that chat's own agent page (or a
  // blank tab for chats the agent never browsed in) — never another chat's.
  useEffect(() => {
    const remembered = lastAgentUrlBySession[sessionKey];
    const nextUrl = remembered || "about:blank";
    mirroredByScope[browserScope] = remembered || null;
    bumpEpoch(AGENT_TAB_ID);
    setTabs((prev) =>
      prev.map((t) =>
        t.isAgent
          ? {
              ...t,
              url: nextUrl,
              inputUrl: nextUrl === "about:blank" ? "" : nextUrl,
              title: titleFor(nextUrl, true),
              loading: Boolean(remembered),
            }
          : t
      )
    );
    setAgentBanner(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);

  // When initialUrl is provided from agent activity, synchronize and flip to the agent tab immediately
  useEffect(() => {
    if (!initialUrl) return;
    if (hideTabBar && !isAgentOnly) return;
    mirroredByScope[browserScope] = initialUrl;
    lastAgentUrlBySession[sessionKey] = initialUrl;
    lastAgentUrlByScope[browserScope] = initialUrl;
    bumpEpoch(AGENT_TAB_ID);
    setTabs((prev) =>
      prev.map((t) =>
        t.isAgent ? { ...t, url: initialUrl, inputUrl: initialUrl, title: titleFor(initialUrl, true), loading: true } : t
      )
    );
    setActiveTabId(AGENT_TAB_ID);
    onTitleChange?.(shortHost(initialUrl), initialUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialUrl]);

  return (
    <div className="side-browser">
      {!hideTabBar && (
        <div className="side-browser-tabs" role="tablist" aria-label="Browser tabs">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={tab.id === activeTabId}
              className={`side-tab${tab.id === activeTabId ? " active" : ""}${tab.isAgent ? " agent" : ""}`}
              onClick={() => {
                setActiveTabId(tab.id);
                if (tab.isAgent) setAgentBanner(null);
              }}
              title={tab.isAgent ? `Agent tab — ${tab.url}` : tab.url}
            >
              {tab.isAgent ? <Bot size={11} /> : <Globe size={11} />}
              <span>{tab.title}</span>
              {!tab.isAgent && tabs.length > 1 && (
                <i
                  className="side-tab-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(tab.id);
                  }}
                  title="Close tab"
                >
                  <X size={10} />
                </i>
              )}
            </button>
          ))}
          <button
            type="button"
            className="side-tab-new"
            onClick={newTab}
            disabled={tabs.filter((t) => !t.isAgent).length >= MAX_USER_TABS}
            title="New tab"
          >
            <Plus size={12} />
          </button>
        </div>
      )}

      {!hideTabBar && agentBanner && activeTabId !== AGENT_TAB_ID && (
        <div className="browser-agent-banner">
          <span className="status-dot running" style={{ width: 6, height: 6 }} />
          <span>Agent: {shortHost(agentBanner)}</span>
          <button
            type="button"
            className="browser-btn highlight"
            onClick={() => {
              setActiveTabId(AGENT_TAB_ID);
              setAgentBanner(null);
              onAgentNavigateRef.current?.();
            }}
            title={`See what the agent is doing at ${agentBanner}`}
          >
            <span>Follow</span>
          </button>
          <button type="button" className="browser-btn icon-only" onClick={() => setAgentBanner(null)} title="Dismiss">
            <X size={11} />
          </button>
        </div>
      )}

      <form
        className="side-browser-bar"
        onSubmit={(e) => {
          e.preventDefault();
          if (isAgentOnly) return;
          navigateTab(activeTab.id, activeTab.inputUrl);
        }}
      >
        <button
          type="button"
          className="browser-btn icon-only"
          onClick={() => goActive(-1)}
          title="Back"
          disabled={isAgentOnly}
        >
          <ArrowLeft size={13} />
        </button>
        <button
          type="button"
          className="browser-btn icon-only"
          onClick={() => goActive(1)}
          title="Forward"
          disabled={isAgentOnly}
        >
          <ArrowRight size={13} />
        </button>
        <button
          type="button"
          className="browser-btn icon-only"
          onClick={reloadActive}
          title="Reload"
        >
          <RefreshCw size={13} className={activeTab.loading ? "spin" : ""} />
        </button>

        {isAgentOnly ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              flex: 1,
              padding: "4px 10px",
              fontSize: "0.78rem",
              color: "var(--text-secondary)",
              background: "var(--bg-app)",
              borderRadius: "var(--radius-full, 9999px)",
              border: "1px solid var(--border-default)",
              minWidth: 0,
            }}
          >
            <Bot size={13} style={{ color: "var(--accent-code, #38bdf8)", flexShrink: 0 }} />
            <span
              style={{
                flex: 1,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                fontFamily: "var(--font-mono, monospace)",
                fontSize: "0.75rem",
              }}
              title={activeTab.url}
            >
              {activeTab.url || "about:blank"}
            </span>
            <span
              className="badge"
              style={{
                fontSize: "0.65rem",
                padding: "1px 6px",
                flexShrink: 0,
                background: "rgba(56, 189, 248, 0.12)",
                color: "var(--accent-code, #38bdf8)",
                border: "1px solid rgba(56, 189, 248, 0.25)",
              }}
            >
              Agent Controlled
            </span>
          </div>
        ) : (
          <>
            {onSendToAgent && (
              <button
                type="button"
                className="browser-btn icon-only"
                onClick={() =>
                  onSendToAgent(
                    `Inspect and test the running web page at ${activeTab.url} (${activeTab.title}). Verify layout, check console errors or unexpected visual bugs, and validate features.`
                  )
                }
                title="Ask the agent about this page"
              >
                <MessageSquare size={13} />
              </button>
            )}
            <input
              type="text"
              value={activeTab.inputUrl}
              onChange={(e) => patchTab(activeTab.id, { inputUrl: e.target.value })}
              placeholder="Search or enter address"
              spellCheck={false}
            />
          </>
        )}
      </form>

      {!isAgentOnly && (
        servers.length > 0 ? (
          <div className="side-browser-servers">
            {servers.map((srv) => (
              <button key={srv.id} type="button" className="bookmark-chip server-chip" onClick={() => navigateTab(activeTab.id, srv.url)} title={srv.command}>
                <span className="status-dot running" style={{ width: 6, height: 6 }} />
                <span>:{srv.port}</span>
              </button>
            ))}
          </div>
        ) : (
          projectRoot && (
            <div className="side-browser-servers">
              <button
                type="button"
                className="bookmark-chip server-chip"
                onClick={() => void startDevServer()}
                disabled={startingServer}
                title="Start npm run dev as a background service"
              >
                <Play size={11} />
                <span>{startingServer ? "Starting…" : "Run project"}</span>
              </button>
              {startError && <span className="browser-start-error">{startError}</span>}
            </div>
          )
        )
      )}

      <div className="side-browser-view">
        {tabs.map((tab) => (
          <SideTabWebview
            key={`${tab.id}-${navEpoch[tab.id] || 0}`}
            tab={tab}
            visible={tab.id === activeTabId}
            partition={browserScope === "home" ? "persist:browser-home" : "persist:browser-code"}
            registerRef={(el) => {
              webviews.current[tab.id] = el;
            }}
            onEvent={(patch) => patchTab(tab.id, patch)}
          />
        ))}
      </div>
    </div>
  );
};

// One mounted webview per tab (CSS-hidden when inactive): pages keep their
// state, the agent tab keeps working while you browse elsewhere, and
// did-navigate events keep each tab's address bar truthful.
//
// Critical: the webview's committed `src` is captured ONCE per mount
// (explicit user/agent navigations remount via the nav-epoch key above).
// Event-synced URLs (link clicks, SPA pushState, title updates) only update
// React state for the address bar — they are NEVER fed back into `src`.
// Feeding them back makes the webview re-navigate to the page it just
// reached, which reloads forever.
function SideTabWebview({
  tab,
  visible,
  partition,
  registerRef,
  onEvent,
}: {
  tab: SideTab;
  visible: boolean;
  partition: string;
  registerRef: (el: MiniWebview | null) => void;
  onEvent: (patch: Partial<SideTab>) => void;
}) {
  const ref = useRef<MiniWebview | null>(null);
  // Committed on mount only — epoch bumps remount for explicit navigations.
  const committedSrc = useRef(tab.url);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const isAgentRef = useRef(tab.isAgent);
  isAgentRef.current = tab.isAgent;
  // Last URL/title already synced to state — skips no-op updates so a chatty
  // page (title flips, same-document navs) can't cause a render/reload storm.
  const lastSynced = useRef<{ url: string; title: string }>({ url: tab.url, title: tab.title });

  useEffect(() => {
    registerRef(ref.current);
    return () => {
      try {
        if (ref.current && typeof (ref.current as unknown as { blur?: () => void }).blur === "function") {
          (ref.current as unknown as { blur: () => void }).blur();
        }
      } catch {
        // ignore
      }
      registerRef(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync state from the live page: link clicks, JS navigations, titles.
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const emit = (patch: Partial<SideTab>) => onEventRef.current(patch);
    const onStart = () => emit({ loading: true });
    const onStop = () => emit({ loading: false });
    const onNav = (event?: { url?: string; title?: string }) => {
      let currentUrl: string | undefined;
      try {
        currentUrl = el.getURL?.() || event?.url;
      } catch {
        currentUrl = event?.url;
      }
      if (currentUrl) {
        const nextTitle = event?.title || titleFor(currentUrl, isAgentRef.current);
        const prev = lastSynced.current;
        if (prev.url === currentUrl && prev.title === nextTitle) return;
        lastSynced.current = { url: currentUrl, title: nextTitle };
        emit({ loading: false, url: currentUrl, inputUrl: currentUrl, title: nextTitle });
      } else if (event?.title) {
        if (lastSynced.current.title === event.title) return;
        lastSynced.current = { url: lastSynced.current.url, title: event.title };
        emit({ loading: false, title: event.title });
      } else {
        emit({ loading: false });
      }
    };
    el.addEventListener("did-start-loading", onStart);
    el.addEventListener("did-stop-loading", onStop);
    el.addEventListener("did-fail-load", onStop);
    el.addEventListener("did-navigate", onNav);
    el.addEventListener("did-navigate-in-page", onNav);
    el.addEventListener("page-title-updated", onNav as never);
    return () => {
      el.removeEventListener("did-start-loading", onStart as never);
      el.removeEventListener("did-stop-loading", onStop as never);
      el.removeEventListener("did-fail-load", onStop as never);
      el.removeEventListener("did-navigate", onNav as never);
      el.removeEventListener("did-navigate-in-page", onNav as never);
      el.removeEventListener("page-title-updated", onNav as never);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id]);

  // Remounts (epoch bumps from user/agent navigations) arrive with a fresh
  // src on first render — no sync-back needed afterwards.
  if (typeof window === "undefined" || (!window.nexus)) {
    return (
      <div className="empty-pane" style={{ display: visible ? undefined : "none" }}>
        <Globe size={16} />
        <span>Browser unavailable.</span>
      </div>
    );
  }

  return (
    <webview
      ref={ref as never}
      src={committedSrc.current}
      useragent={CHROME_DESKTOP_UA}
      className={`browser-iframe ${visible ? "active" : "inactive"}`}
      partition={partition}
      tabIndex={visible ? undefined : -1}
      webpreferences="contextIsolation=yes"
      style={
        visible
          ? { flex: 1, width: "100%", height: "100%", display: "flex" }
          : {
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              height: "100%",
              visibility: "hidden",
              pointerEvents: "none",
              zIndex: -1,
            }
      }
    />
  );
}


