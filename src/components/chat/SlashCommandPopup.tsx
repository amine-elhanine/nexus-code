import React, { useEffect, useRef } from "react";
import {
  Sparkles, Terminal, FileText, CheckCircle2, GitBranch, RotateCcw,
  HelpCircle, ShieldCheck, Wrench, BookOpen, Code2, Cpu, Zap
} from "lucide-react";

export type SlashCommand = {
  command: string;
  name?: string;
  description: string;
  mode?: "plan" | "auto" | "ask" | "full";
  promptTemplate?: string;
  source?: "builtin" | "project";
  scope?: "all" | "home" | "code" | "notebook";
  icon?: React.ReactNode;
};

export const DEFAULT_SLASH_COMMANDS: SlashCommand[] = [
  { command: "/plan", name: "Plan", description: "Plan changes read-only & generate implementation plan", mode: "plan", scope: "code", icon: <FileText size={14} style={{ color: "var(--warning, #e5aa64)" }} /> },
  { command: "/auto", name: "Auto", description: "Autonomous end-to-end implementation with auto-repair", mode: "auto", scope: "code", icon: <Sparkles size={14} style={{ color: "var(--purple, #c084fc)" }} /> },
  { command: "/ask", name: "Ask", description: "Standard interactive coding assistance & verification", mode: "ask", scope: "code", icon: <CheckCircle2 size={14} style={{ color: "#60a5fa" }} /> },
  { command: "/full", name: "Full Access", description: "Run every command without approval prompts (destructive guardrails enforced)", mode: "full", scope: "code", icon: <Zap size={14} style={{ color: "var(--danger, #eb808a)" }} /> },
  { command: "/review", name: "Review", description: "Perform deep code & security review of active file/diff", mode: "ask", scope: "code", icon: <ShieldCheck size={14} style={{ color: "var(--success, #34d399)" }} /> },
  { command: "/test", name: "Test", description: "Run project verification and targeted unit tests", mode: "auto", scope: "code", icon: <Terminal size={14} style={{ color: "var(--success, #34d399)" }} /> },
  { command: "/refactor", name: "Refactor", description: "Refactor logic for cleanliness, speed & readability", mode: "auto", scope: "code", icon: <Wrench size={14} style={{ color: "#22d3ee" }} /> },
  { command: "/docs", name: "Docs", description: "Generate comprehensive docstrings and documentation", mode: "auto", scope: "code", icon: <BookOpen size={14} style={{ color: "#f472b6" }} /> },
  { command: "/security", name: "Security", description: "Audit workspace for security risks and vulnerabilities", mode: "ask", scope: "code", icon: <ShieldCheck size={14} style={{ color: "var(--danger, #eb808a)" }} /> },
  { command: "/diff", name: "Diff", description: "Inspect git diff of all changes in current workspace", scope: "code", icon: <GitBranch size={14} style={{ color: "#22d3ee" }} /> },
  { command: "/checkpoint", name: "Checkpoint", description: "Create or restore a workspace snapshot", scope: "code", icon: <RotateCcw size={14} style={{ color: "var(--orange, #e5aa64)" }} /> },
  { command: "/help", name: "Help", description: "Show available tools, commands, and agent capabilities", scope: "all", icon: <HelpCircle size={14} style={{ color: "var(--text-secondary, #94a3b8)" }} /> },
];

function getCommandIcon(cmd: SlashCommand): React.ReactNode {
  if (cmd.icon) return cmd.icon;
  if (cmd.source === "project") return <Cpu size={14} style={{ color: "var(--purple, #c084fc)" }} />;
  return <Sparkles size={14} style={{ color: "var(--purple, #c084fc)" }} />;
}

function matchesScope(cmd: SlashCommand, scope?: "home" | "code" | "notebook"): boolean {
  if (!scope) return true;
  const s = cmd.scope ?? "all";
  return s === "all" || s === scope;
}

export function filterSlashCommands(
  filter: string,
  customCommands: SlashCommand[] = [],
  defaults: SlashCommand[] = DEFAULT_SLASH_COMMANDS,
  scope?: "home" | "code" | "notebook"
): SlashCommand[] {
  const allCommands = defaults.filter((c) => matchesScope(c, scope));
  for (const cc of customCommands) {
    if (!matchesScope(cc, scope)) continue;
    const existingIdx = allCommands.findIndex((c) => c.command === cc.command);
    if (existingIdx >= 0) {
      allCommands[existingIdx] = { ...allCommands[existingIdx], ...cc };
    } else {
      allCommands.push(cc);
    }
  }

  const cleanQuery = filter.startsWith("/") ? filter.slice(1).toLowerCase().trim() : filter.toLowerCase().trim();
  if (!cleanQuery) return allCommands;

  return allCommands.filter((c) => {
    const cmdClean = c.command.startsWith("/") ? c.command.slice(1).toLowerCase() : c.command.toLowerCase();
    return (
      cmdClean.includes(cleanQuery) ||
      (c.name && c.name.toLowerCase().includes(cleanQuery)) ||
      c.description.toLowerCase().includes(cleanQuery)
    );
  });
}

interface SlashCommandPopupProps {
  filter: string;
  customCommands?: SlashCommand[];
  onSelect: (cmd: SlashCommand) => void;
  selectedIndex: number;
  /** Base list shown before customs. Defaults to the code-oriented list; Home/Notebook pass []. */
  defaults?: SlashCommand[];
  items?: SlashCommand[];
  scope?: "home" | "code" | "notebook";
}

export const SlashCommandPopup: React.FC<SlashCommandPopupProps> = ({
  filter,
  customCommands = [],
  onSelect,
  selectedIndex,
  defaults = DEFAULT_SLASH_COMMANDS,
  items,
  scope,
}) => {
  const filtered = items ?? filterSlashCommands(filter, customCommands, defaults, scope);

  const menuRef = useRef<HTMLDivElement | null>(null);
  // Keep the keyboard-highlighted item in view as the user arrows through
  // a list taller than the popup (block: nearest avoids yanking on tiny moves).
  useEffect(() => {
    menuRef.current
      ?.querySelector(".slash-command-item.selected")
      ?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex, filter]);

  if (!filtered.length) return null;

  return (
    <div className="slash-command-menu" ref={menuRef}>
      <div className="slash-command-header">Commands & Shortcuts</div>
      {filtered.map((item, index) => {
        const isSelected = index === ((selectedIndex % filtered.length) + filtered.length) % filtered.length;
        return (
          <div
            key={item.command}
            className={`slash-command-item ${isSelected ? "selected" : ""}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onSelect(item)}
          >
            <div className="slash-command-icon">{getCommandIcon(item)}</div>
            <div className="slash-command-details">
              <div className="slash-command-title-row">
                <span className="slash-command-name">{item.command}</span>
                {item.source === "project" && (
                  <span className="slash-project-badge">project</span>
                )}
                {item.mode && (
                  <span className="slash-mode-badge">{item.mode}</span>
                )}
              </div>
              <span className="slash-command-desc">{item.description}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
};
