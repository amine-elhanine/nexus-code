import React, { useEffect, useMemo, useRef, useState } from "react";
import { Terminal as XTerminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { Plus, Search, Sparkles, X, ChevronUp, ChevronDown } from "lucide-react";
import { getStoredThemeId, isThemeLight } from "../../state/theme.js";

const DARK_XTERM_THEME = {
  background: "#080811",
  foreground: "#d1d5db",
  cursor: "#a78bfa",
  cursorAccent: "#080811",
  selectionBackground: "#3e3870",
  black: "#1e1e2e",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#facc15",
  blue: "#60a5fa",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#e2e8f0",
  brightBlack: "#4b5563",
  brightRed: "#ef4444",
  brightGreen: "#22c55e",
  brightYellow: "#eab308",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#06b0d4",
  brightWhite: "#f8fafc",
};

const LIGHT_XTERM_THEME = {
  background: "#f8fafc",
  foreground: "#0f172a",
  cursor: "#6d28d9",
  cursorAccent: "#f8fafc",
  selectionBackground: "#ddd6fe",
  black: "#0f172a",
  red: "#dc2626",
  green: "#16a34a",
  yellow: "#ca8a04",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0891b2",
  white: "#475569",
  brightBlack: "#64748b",
  brightRed: "#ef4444",
  brightGreen: "#22c55e",
  brightYellow: "#eab308",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#06b6d4",
  brightWhite: "#f8fafc",
};

interface XTermViewProps {
  projectRoot?: string;
  /** Workspace file entries (`path` with `/` separators); powers file:line:col jump links. */
  files?: Array<{ path: string; kind: "file" | "folder" }>;
  isVisible?: boolean;
  onOpenFileAtLine?: (filePath: string, line: number, column?: number) => void;
  onFixInAgent?: (terminalSelection: string) => void;
}

type TerminalTab = { id: string; title: string };

const FILE_LINE_REGEX = /([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]{1,8})(?::(\d+)(?::(\d+))?|\((\d+),(\d+)\))/g;

function resolveWorkspaceMatch(
  rawPath: string,
  filePaths: Set<string>,
  projectRoot?: string
): string | null {
  let clean = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (projectRoot) {
    const normRoot = projectRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    if (clean.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
      clean = clean.slice(normRoot.length + 1);
    }
  }
  if (filePaths.has(clean)) return clean;
  // Suffix match when compiler outputs shortened path
  const suffix = `/${clean}`;
  for (const candidate of filePaths) {
    if (candidate === clean || candidate.endsWith(suffix)) return candidate;
  }
  return null;
}

const SingleTerminalPane: React.FC<{
  terminalId: string;
  projectRoot?: string;
  isActive: boolean;
  filesRef: React.MutableRefObject<Set<string>>;
  onOpenFileAtLineRef: React.MutableRefObject<((p: string, line: number, col?: number) => void) | undefined>;
  onSelectionChange: (selected: string) => void;
  onToggleSearch: () => void;
  onDataArrived?: () => void;
  registerHandle: (id: string, handle: { term: XTerminal; fit: () => void } | null) => void;
}> = ({
  terminalId,
  projectRoot,
  isActive,
  filesRef,
  onOpenFileAtLineRef,
  onSelectionChange,
  onToggleSearch,
  onDataArrived,
  registerHandle,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const onDataArrivedRef = useRef(onDataArrived);
  const onToggleSearchRef = useRef(onToggleSearch);
  const onSelectionChangeRef = useRef(onSelectionChange);
  onDataArrivedRef.current = onDataArrived;
  onToggleSearchRef.current = onToggleSearch;
  onSelectionChangeRef.current = onSelectionChange;

  useEffect(() => {
    if (!containerRef.current) return;

    const term = new XTerminal({
      cursorBlink: true,
      fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
      fontSize: 13,
      lineHeight: 1.25,
      theme: isThemeLight(getStoredThemeId()) ? LIGHT_XTERM_THEME : DARK_XTERM_THEME,
    });

    const onThemeChange = (event: Event) => {
      const detail = (event as CustomEvent<{ isLight?: boolean }>).detail;
      const light = typeof detail?.isLight === "boolean" ? detail.isLight : isThemeLight(getStoredThemeId());
      term.options.theme = light ? LIGHT_XTERM_THEME : DARK_XTERM_THEME;
    };
    window.addEventListener("nexus-theme-change", onThemeChange);

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(containerRef.current);
    fitAddon.fit();

    term.attachCustomKeyEventHandler((event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c" && term.hasSelection()) {
        void navigator.clipboard?.writeText(term.getSelection());
        term.clearSelection();
        return false;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        onToggleSearchRef.current();
        return false;
      }
      return true;
    });

    const selectionDisp = term.onSelectionChange(() => {
      onSelectionChangeRef.current(term.getSelection());
    });

    const linkDisp = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const line = term.buffer.active.getLine(bufferLineNumber - 1);
        if (!line) {
          callback(undefined);
          return;
        }
        const text = line.translateToString(true);
        const links: Array<{
          range: { start: { x: number; y: number }; end: { x: number; y: number } };
          text: string;
          activate: () => void;
        }> = [];
        FILE_LINE_REGEX.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = FILE_LINE_REGEX.exec(text)) !== null) {
          const matchedPath = resolveWorkspaceMatch(m[1], filesRef.current, projectRoot);
          if (!matchedPath) continue;
          const lineNum = Number(m[2] || m[4] || 1);
          const colNum = Number(m[3] || m[5] || 1);
          const startX = m.index + 1;
          const endX = m.index + m[0].length;
          links.push({
            range: {
              start: { x: startX, y: bufferLineNumber },
              end: { x: endX, y: bufferLineNumber },
            },
            text: m[0],
            activate: () => {
              onOpenFileAtLineRef.current?.(matchedPath, lineNum, colNum);
            },
          });
        }
        callback(links.length ? links : undefined);
      },
    });

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const api = window.nexus;
    const fitAndResize = () => {
      try {
        if (!containerRef.current || containerRef.current.clientWidth === 0 || containerRef.current.clientHeight === 0) {
          return;
        }
        fitAddon.fit();
        api?.resizeTerminal?.(terminalId, term.cols, term.rows);
      } catch { /* ignore */ }
    };

    registerHandle(terminalId, { term, fit: fitAndResize });

    void api?.createTerminal?.(terminalId, projectRoot, term.cols, term.rows);
    const cleanupListener = api?.onTerminalData?.(({ id, data }: { id: string; data: string }) => {
      if (id === terminalId) {
        term.write(data);
        onDataArrivedRef.current?.();
      }
    }) ?? (() => {});

    term.onData((data) => {
      void api?.writeTerminal?.(terminalId, data);
    });

    window.addEventListener("resize", fitAndResize);
    const observer = new ResizeObserver(() => fitAndResize());
    observer.observe(containerRef.current);

    return () => {
      registerHandle(terminalId, null);
      window.removeEventListener("nexus-theme-change", onThemeChange);
      selectionDisp.dispose();
      linkDisp.dispose();
      observer.disconnect();
      window.removeEventListener("resize", fitAndResize);
      cleanupListener();
      void api?.killTerminal?.(terminalId);
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
  }, [projectRoot, terminalId]);

  useEffect(() => {
    if (isActive && termRef.current && containerRef.current && containerRef.current.clientWidth > 0) {
      try {
        fitAddonRef.current?.fit();
        termRef.current.focus();
      } catch { /* ignore */ }
    }
  }, [isActive]);

  return (
    <div
      className="xterm-container"
      ref={containerRef}
      style={{ display: isActive ? "block" : "none" }}
    />
  );
};

export const XTermView: React.FC<XTermViewProps> = ({
  projectRoot,
  files = [],
  isVisible = true,
  onOpenFileAtLine,
  onFixInAgent,
}) => {
  const rootSlug = useMemo(
    () => (projectRoot ? projectRoot.replace(/[^a-zA-Z0-9_-]/g, "_") : "default"),
    [projectRoot]
  );

  const [tabs, setTabs] = useState<TerminalTab[]>(() => [{ id: `term-${rootSlug}-1`, title: "Shell 1" }]);
  const [activeTabId, setActiveTabId] = useState<string>(() => `term-${rootSlug}-1`);
  const nextCounterRef = useRef(2);
  const [selectionByTab, setSelectionByTab] = useState<Record<string, string>>({});
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [matchIdx, setMatchIdx] = useState(0);
  const [outputRevision, setOutputRevision] = useState(0);
  const handlesRef = useRef<Map<string, { term: XTerminal; fit: () => void }>>(new Map());

  const filePathSet = useMemo(
    () => new Set(files.filter((f) => f.kind === "file").map((f) => f.path)),
    [files]
  );
  const filesRef = useRef(filePathSet);
  filesRef.current = filePathSet;
  const onOpenFileRef = useRef(onOpenFileAtLine);
  onOpenFileRef.current = onOpenFileAtLine;

  useEffect(() => {
    const firstId = `term-${rootSlug}-1`;
    nextCounterRef.current = 2;
    setTabs([{ id: firstId, title: "Shell 1" }]);
    setActiveTabId(firstId);
    setSelectionByTab({});
  }, [rootSlug]);

  useEffect(() => {
    if (isVisible) {
      const h = handlesRef.current.get(activeTabId);
      h?.fit();
    }
  }, [isVisible, activeTabId]);

  const activeSelection = (selectionByTab[activeTabId] || "").trim();

  const addTab = () => {
    const n = nextCounterRef.current++;
    const id = `term-${rootSlug}-${n}`;
    setTabs((prev) => [...prev, { id, title: `Shell ${n}` }]);
    setActiveTabId(id);
  };

  const closeTab = (id: string) => {
    if (tabs.length <= 1) return;
    const filtered = tabs.filter((t) => t.id !== id);
    if (filtered.length === tabs.length) return;
    setTabs(filtered);
    if (activeTabId === id) {
      setActiveTabId(filtered[filtered.length - 1].id);
    }
  };

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const handle = handlesRef.current.get(activeTabId);
    if (!q || !handle) return [];
    const buf = handle.term.buffer.active;
    const found: Array<{ row: number; col: number }> = [];
    for (let r = 0; r < buf.length; r++) {
      const line = buf.getLine(r)?.translateToString(true);
      if (!line) continue;
      const lower = line.toLowerCase();
      let from = 0;
      while (from < lower.length) {
        const idx = lower.indexOf(q, from);
        if (idx < 0) break;
        found.push({ row: r, col: idx });
        from = idx + Math.max(1, q.length);
      }
    }
    return found;
  }, [searchQuery, activeTabId, searchOpen, outputRevision]);

  const jumpToMatch = (idx: number) => {
    const handle = handlesRef.current.get(activeTabId);
    if (!handle || !searchMatches.length) return;
    const norm = ((idx % searchMatches.length) + searchMatches.length) % searchMatches.length;
    setMatchIdx(norm);
    const m = searchMatches[norm];
    handle.term.scrollToLine(m.row);
    handle.term.select(m.col, m.row, searchQuery.trim().length);
  };

  return (
    <div className="xterm-view-wrapper">
      <div className="xterm-toolbar">
        <div className="xterm-tabs">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              role="button"
              tabIndex={0}
              className={`xterm-tab ${tab.id === activeTabId ? "active" : ""}`}
              onClick={() => setActiveTabId(tab.id)}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") setActiveTabId(tab.id); }}
            >
              <span>{tab.title}</span>
              {tabs.length > 1 && (
                <button
                  type="button"
                  className="xterm-tab-close"
                  onClick={(e) => { e.stopPropagation(); closeTab(tab.id); }}
                  title={`Close ${tab.title}`}
                >
                  <X size={10} />
                </button>
              )}
            </div>
          ))}
          <button type="button" className="xterm-tool-btn" onClick={addTab} title="New shell tab">
            <Plus size={12} />
          </button>
        </div>

        <div className="xterm-actions">
          {activeSelection && onFixInAgent && (
            <button
              type="button"
              className="xterm-fix-btn"
              onClick={() => onFixInAgent(activeSelection)}
              title="Send selected terminal error/output to Coding Agent"
            >
              <Sparkles size={11} />
              <span>Fix in Agent</span>
            </button>
          )}
          <button
            type="button"
            className={`xterm-tool-btn ${searchOpen ? "active" : ""}`}
            onClick={() => setSearchOpen((o) => !o)}
            title="Search terminal output (Ctrl+F)"
          >
            <Search size={12} />
          </button>
        </div>
      </div>

      {searchOpen && (
        <div className="xterm-search-bar">
          <input
            className="input xterm-search-input"
            placeholder="Find in terminal…"
            value={searchQuery}
            onChange={(e) => { setSearchQuery(e.target.value); setMatchIdx(0); }}
            onKeyDown={(e) => {
              if (e.key === "Enter") jumpToMatch(e.shiftKey ? matchIdx - 1 : matchIdx + 1);
              else if (e.key === "Escape") setSearchOpen(false);
            }}
            autoFocus
          />
          <span className="xterm-search-count">
            {searchMatches.length ? `${Math.min(matchIdx + 1, searchMatches.length)}/${searchMatches.length}` : "0"}
          </span>
          <button type="button" className="xterm-tool-btn" onClick={() => jumpToMatch(matchIdx - 1)} title="Previous">
            <ChevronUp size={12} />
          </button>
          <button type="button" className="xterm-tool-btn" onClick={() => jumpToMatch(matchIdx + 1)} title="Next">
            <ChevronDown size={12} />
          </button>
          <button type="button" className="xterm-tool-btn" onClick={() => setSearchOpen(false)} title="Close search">
            <X size={12} />
          </button>
        </div>
      )}

      <div className="xterm-panes-host">
        {tabs.map((tab) => (
          <SingleTerminalPane
            key={tab.id}
            terminalId={tab.id}
            projectRoot={projectRoot}
            isActive={isVisible && tab.id === activeTabId}
            filesRef={filesRef}
            onOpenFileAtLineRef={onOpenFileRef}
            onToggleSearch={() => setSearchOpen((o) => !o)}
            onDataArrived={() => {
              if (searchOpen) setOutputRevision((n) => n + 1);
            }}
            onSelectionChange={(sel) =>
              setSelectionByTab((prev) => (prev[tab.id] === sel ? prev : { ...prev, [tab.id]: sel }))
            }
            registerHandle={(id, h) => {
              if (h) handlesRef.current.set(id, h);
              else handlesRef.current.delete(id);
            }}
          />
        ))}
      </div>
    </div>
  );
};
