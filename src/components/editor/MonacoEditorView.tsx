import React, { useState, useRef, useEffect } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import {
  FileCode2, Save, X, Code2, WrapText, Map
} from "lucide-react";
import "../../utils/monaco-setup.js";
import { getStoredThemeId, isThemeLight } from "../../state/theme.js";
import { fileIcon } from "../../utils/format.js";

interface MonacoEditorViewProps {
  activeFile: string;
  openFiles: string[];
  setActiveFile: (file: string) => void;
  setOpenFiles: React.Dispatch<React.SetStateAction<string[]>>;
  content: string;
  setContent: (content: string) => void;
  dirty: boolean;
  dirtyFiles?: Record<string, boolean>;
  save: () => void;
  onSelectFile?: (filePath: string) => void;
  onCloseFile?: (filePath: string) => void;
  leadingControl?: React.ReactNode;
  revealLocation?: { path: string; line: number; column?: number; nonce: number } | null;
}

function detectLanguage(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "ts":
    case "tsx":
    case "cts":
    case "mts":
      return "typescript";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return "javascript";
    case "json":
      return "json";
    case "py":
      return "python";
    case "rs":
      return "rust";
    case "go":
      return "go";
    case "html":
    case "htm":
      return "html";
    case "css":
    case "scss":
    case "less":
      return "css";
    case "md":
    case "markdown":
      return "markdown";
    case "sql":
      return "sql";
    case "yml":
    case "yaml":
      return "yaml";
    case "sh":
    case "bash":
    case "ps1":
      return "shell";
    case "xml":
    case "svg":
      return "xml";
    case "c":
    case "h":
    case "cpp":
    case "hpp":
      return "cpp";
    default:
      return "plaintext";
  }
}

export const MonacoEditorView: React.FC<MonacoEditorViewProps> = ({
  activeFile,
  openFiles,
  setActiveFile,
  setOpenFiles: _setOpenFiles,
  content,
  setContent,
  dirty,
  dirtyFiles,
  save,
  onSelectFile,
  onCloseFile,
  leadingControl,
  revealLocation,
}) => {
  const [wordWrap, setWordWrap] = useState<"on" | "off">("on");
  const [minimap, setMinimap] = useState(false);
  const [isLight, setIsLight] = useState(() => isThemeLight(getStoredThemeId()));
  const editorRef = useRef<any>(null);
  const monacoRef = useRef<any>(null);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  // Ctrl+S is registered once at mount; a plain closure would capture the
  // FIRST render's save/fileContent and silently write stale buffer content.
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  }, [save]);

  useEffect(() => {
    if (!revealLocation || !editorRef.current || revealLocation.path !== activeFile) return;
    const editor = editorRef.current;
    const lineNumber = Math.max(1, Number(revealLocation.line) || 1);
    const column = Math.max(1, Number(revealLocation.column) || 1);
    try {
      editor.revealLineInCenter(lineNumber);
      editor.setPosition({ lineNumber, column });
      editor.focus();
    } catch { /* ignore if model still initializing */ }
  }, [revealLocation, activeFile]);

  useEffect(() => {
    const onThemeChange = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string; isLight?: boolean }>).detail;
      const nextLight = typeof detail?.isLight === "boolean" ? detail.isLight : isThemeLight(getStoredThemeId());
      setIsLight(nextLight);
      monacoRef.current?.editor?.setTheme(nextLight ? "nexus-light" : "nexus-dark");
    };
    window.addEventListener("nexus-theme-change", onThemeChange);
    return () => window.removeEventListener("nexus-theme-change", onThemeChange);
  }, []);

  const language = detectLanguage(activeFile);

  const handleEditorDidMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;

    // Define custom dark theme matching Nexus aesthetics
    monaco.editor.defineTheme("nexus-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "6272a4", fontStyle: "italic" },
        { token: "keyword", foreground: "ff79c6" },
        { token: "string", foreground: "f1fa8c" },
        { token: "number", foreground: "bd93f9" },
        { token: "type", foreground: "8be9fd" },
        { token: "function", foreground: "50fa7b" },
      ],
      colors: {
        "editor.background": "#0b0c16",
        "editor.foreground": "#e2e8f0",
        "editor.lineHighlightBackground": "#17182b",
        "editorLineNumber.foreground": "#4a4c68",
        "editorLineNumber.activeForeground": "#a78bfa",
        "editorIndentGuide.background": "#1e2038",
        "editorIndentGuide.activeBackground": "#3b3e66",
        "editorCursor.foreground": "#a78bfa",
        "editor.selectionBackground": "#3f3b6d",
      },
    });

    monaco.editor.defineTheme("nexus-light", {
      base: "vs",
      inherit: true,
      rules: [
        { token: "comment", foreground: "64748b", fontStyle: "italic" },
        { token: "keyword", foreground: "7c3aed" },
        { token: "string", foreground: "047857" },
        { token: "number", foreground: "b45309" },
        { token: "type", foreground: "0369a1" },
        { token: "function", foreground: "1d4ed8" },
      ],
      colors: {
        "editor.background": "#f8fafc",
        "editor.foreground": "#0f172a",
        "editor.lineHighlightBackground": "#f1f5f9",
        "editorLineNumber.foreground": "#94a3b8",
        "editorLineNumber.activeForeground": "#6d28d9",
        "editorIndentGuide.background": "#e2e8f0",
        "editorIndentGuide.activeBackground": "#cbd5e1",
        "editorCursor.foreground": "#6d28d9",
        "editor.selectionBackground": "#ddd6fe",
      },
    });

    monaco.editor.setTheme(isThemeLight(getStoredThemeId()) ? "nexus-light" : "nexus-dark");

    // Add Ctrl+S / Cmd+S save hotkey
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      saveRef.current();
    });
  };

  const handleTabsWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY !== 0 && tabsScrollRef.current) {
      tabsScrollRef.current.scrollLeft += e.deltaY;
    }
  };

  const renderOpenTabsBar = () => {
    if (openFiles.length === 0 && !leadingControl) return null;
    return (
      <div className="monaco-open-tabs-bar">
        {leadingControl && <div className="monaco-open-tabs-leading">{leadingControl}</div>}
        <div
          className="monaco-open-tabs-scroll"
          ref={tabsScrollRef}
          onWheel={handleTabsWheel}
        >
          {openFiles.map((filePath) => {
            const base = filePath.split("/").pop() || filePath;
            const isActive = filePath === activeFile;
            const isTabDirty = Boolean(dirtyFiles?.[filePath] || (isActive && dirty));
            return (
              <div
                key={filePath}
                role="button"
                tabIndex={0}
                className={`monaco-open-tab ${isActive ? "active" : ""}`}
                onClick={() => (onSelectFile ? onSelectFile(filePath) : setActiveFile(filePath))}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (onSelectFile) onSelectFile(filePath);
                    else setActiveFile(filePath);
                  }
                }}
                title={filePath}
              >
                <span className="monaco-open-tab-icon">{fileIcon(base) || <FileCode2 size={12} />}</span>
                <span className="monaco-open-tab-name">{base}</span>
                {isTabDirty && (
                  <span className="monaco-dirty-dot" title="Unsaved changes">●</span>
                )}
                {onCloseFile && (
                  <button
                    type="button"
                    className="monaco-open-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseFile(filePath);
                    }}
                    title={`Close ${base}`}
                    aria-label={`Close ${base}`}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  if (!activeFile) {
    return (
      <div className="monaco-editor-container">
        {renderOpenTabsBar()}
        <div className="monaco-empty-state">
          <Code2 size={32} className="monaco-empty-icon" />
          <h3>No file open</h3>
          <p>Select a file from the explorer to view or edit code.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="monaco-editor-container">
      {renderOpenTabsBar()}

      {/* Compact active file breadcrumb + toolbar */}
      <div className="monaco-tab-bar">
        <div className="monaco-breadcrumb" title={activeFile}>
          <FileCode2 size={12} className="monaco-tab-icon" />
          <span className="monaco-tab-title">{activeFile}</span>
          {dirty && <span className="monaco-dirty-dot" title="Unsaved changes">●</span>}
        </div>

        {/* Editor Toolbar Actions */}
        <div className="monaco-toolbar">
          <span className="monaco-lang-badge">{language}</span>
          <button
            className={`monaco-tool-btn ${wordWrap === "on" ? "active" : ""}`}
            onClick={() => setWordWrap((w) => (w === "on" ? "off" : "on"))}
            title="Toggle word wrap"
          >
            <WrapText size={13} />
          </button>
          <button
            className={`monaco-tool-btn ${minimap ? "active" : ""}`}
            onClick={() => setMinimap((m) => !m)}
            title="Toggle minimap"
          >
            <Map size={13} />
          </button>
          <button
            className={`monaco-save-btn ${dirty ? "dirty" : ""}`}
            onClick={save}
            disabled={!dirty}
            title="Save file (Ctrl+S)"
          >
            <Save size={13} />
            <span>Save</span>
          </button>
        </div>
      </div>

      {/* Monaco Instance — `path` gives each open file its own model, so
          switching tabs swaps buffers instead of pushing one file's text into
          the previous file's model (the stale/blank content bug). */}
      <div className="monaco-editor-wrapper">
        <Editor
          height="100%"
          path={activeFile}
          language={language}
          value={content}
          theme={isLight ? "nexus-light" : "nexus-dark"}
          onChange={(value) => setContent(value || "")}
          onMount={handleEditorDidMount}
          options={{
            fontSize: 13,
            lineHeight: 20,
            fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
            wordWrap,
            minimap: { enabled: minimap },
            scrollBeyondLastLine: false,
            smoothScrolling: true,
            cursorBlinking: "smooth",
            cursorSmoothCaretAnimation: "on",
            renderLineHighlight: "all",
            padding: { top: 12, bottom: 12 },
            tabSize: 2,
            insertSpaces: true,
            formatOnPaste: true,
            automaticLayout: true,
          }}
        />
      </div>
    </div>
  );
};
