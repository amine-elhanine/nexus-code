import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pluginCommandDirsWithModes } from "./plugins-service.js";
import { listCapabilities } from "./capability-registry.js";

export interface CustomSlashCommand {
  command: string;          // e.g. "/review"
  name: string;             // e.g. "Code Review"
  description: string;      // e.g. "Run an in-depth security and quality review"
  mode?: "plan" | "ask" | "auto" | "full";
  promptTemplate: string;   // Prompt text with optional placeholders
  source: "builtin" | "project";
  filePath?: string;
  /** Which assistant area may use the command. Absent = all areas. */
  scope?: CommandScope;
  /** Optional multi-mode list (e.g. ["home", "code"]) when declared via `modes:`. */
  scopes?: Array<Exclude<CommandScope, "all">>;
}

/** Assistant area a command may serve. Mirrors the system-skills folder convention. */
export type CommandScope = "all" | "home" | "code" | "notebook";
export const ALL_COMMAND_SCOPES: CommandScope[] = ["all", "home", "code", "notebook"];

/** Parses frontmatter/user input ("home,code", ["home","code"], "all", "") → distinct area list ([] = all). */
export function normalizeCommandScopes(value: unknown): Array<Exclude<CommandScope, "all">> {
  const parts = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const cleaned = parts.map((part) => String(part || "").trim().toLowerCase()).filter(Boolean);
  if (cleaned.includes("all") || cleaned.length === 0) return [];
  const valid = cleaned.filter((part): part is Exclude<CommandScope, "all"> =>
    part === "home" || part === "code" || part === "notebook");
  return [...new Set(valid)];
}

/** Normalizes frontmatter/user input ("home,code", ["home"], "all", "") → scope. "all" means every area. */
export function normalizeCommandScope(value: unknown): CommandScope {
  const scopes = normalizeCommandScopes(value);
  return scopes.length === 1 ? scopes[0] : scopes.length === 0 ? "all" : scopes[0];
}

/** True when the command may be used in the given area ("all" = every area). */
export function commandAppliesToScope(cmd: Pick<CustomSlashCommand, "scope" | "scopes">, scope: Exclude<CommandScope, "all">): boolean {
  if (Array.isArray(cmd.scopes) && cmd.scopes.length > 0) {
    return cmd.scopes.includes(scope);
  }
  const s = cmd.scope ?? "all";
  return s === "all" || s === scope;
}

export function systemCommandsDir() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "system-commands");
}

const MAX_COMMAND_FILE_BYTES = 100_000;
const MAX_COMMAND_PROMPT_CHARS = 20_000;
const VALID_COMMAND_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

async function isInsideProject(projectRoot: string, candidate: string): Promise<boolean> {
  try {
    const root = await fs.realpath(path.resolve(projectRoot));
    const actual = await fs.realpath(candidate);
    return actual === root || actual.startsWith(`${root}${path.sep}`);
  } catch {
    return false;
  }
}

export const BUILTIN_COMMANDS: CustomSlashCommand[] = [
  {
    command: "/plan",
    name: "Plan Mode",
    description: "Switch to Plan mode for multi-step reasoning before making edits",
    mode: "plan",
    promptTemplate: "Create an implementation plan for: {{input}}",
    source: "builtin",
  },
  {
    command: "/auto",
    name: "Auto Mode",
    description: "Autonomous end-to-end implementation and verification",
    mode: "auto",
    promptTemplate: "{{input}}",
    source: "builtin",
  },
  {
    command: "/ask",
    name: "Ask Mode",
    description: "Ask questions or investigate without making file modifications",
    mode: "ask",
    promptTemplate: "{{input}}",
    source: "builtin",
  },
  {
    command: "/full",
    name: "Full Access Mode",
    description: "Execute every command without approval prompts — destructive guardrails stay enforced",
    mode: "full",
    promptTemplate: "{{input}}",
    source: "builtin",
  },
  {
    command: "/review",
    name: "Code Review",
    description: "Perform an in-depth code review on active file or recent changes",
    mode: "ask",
    promptTemplate: "Review the code in {{activeFile}} and the current Git diff. Check for bugs, edge cases, performance bottlenecks, and security vulnerabilities.",
    source: "builtin",
  },
  {
    command: "/test",
    name: "Run Verification Tests",
    description: "Execute project tests and verify workspace integrity",
    mode: "auto",
    promptTemplate: "Run the project's test suite and verification commands. If any test fails, analyze the root cause and propose or apply fixes.",
    source: "builtin",
  },
  {
    command: "/refactor",
    name: "Refactor Code",
    description: "Refactor selected file or logic for readability and simplicity",
    mode: "auto",
    promptTemplate: "Refactor {{activeFile}} to improve readability, remove duplication, and enhance maintainability while preserving exact behavior.",
    source: "builtin",
  },
  {
    command: "/docs",
    name: "Generate Documentation",
    description: "Generate comprehensive docstrings, README, or API docs",
    mode: "auto",
    promptTemplate: "Generate clear, production-grade documentation and type docstrings for {{activeFile}}.",
    source: "builtin",
  },
  {
    command: "/security",
    name: "Security Audit",
    description: "Audit workspace for injection, auth, and dependency risks",
    mode: "ask",
    promptTemplate: "Perform a security audit of the workspace. Check for injection risks, unsanitized inputs, sensitive credential exposure, and unsafe dependencies.",
    source: "builtin",
  },
  {
    command: "/checkpoint",
    name: "Workspace Checkpoint",
    description: "Inspect checkpoint rollback status and git diff",
    mode: "ask",
    promptTemplate: "Inspect current workspace checkpoint and review all changes made in this session.",
    source: "builtin",
  },
  {
    command: "/tdd",
    name: "TDD Workflow",
    description: "Enforce Test-Driven Development (RED-GREEN-REFACTOR cycle with 80%+ coverage)",
    mode: "auto",
    promptTemplate: "Follow the TDD workflow for: {{input}}. 1) Write failing tests first (RED). 2) Run tests to confirm failure. 3) Implement minimal code to pass tests (GREEN). 4) Refactor for cleanliness and maintainability (REFACTOR). Verify 80%+ test coverage.",
    source: "builtin",
  },
  {
    command: "/quality-gate",
    name: "Quality Gate",
    description: "Run multi-tier quality checks: typecheck, lint, security audit, and test suite",
    mode: "auto",
    promptTemplate: "Run the full quality gate on the repository: 1) Run typecheck and syntax verification. 2) Run linting. 3) Check for hardcoded secrets and security issues. 4) Run the test suite. Report any failing checks and fix them.",
    source: "builtin",
  },
  {
    command: "/build-fix",
    name: "Build Fixer",
    description: "Diagnose and fix compiler errors, type errors, and bundler failures",
    mode: "auto",
    promptTemplate: "Diagnose and resolve build or compilation errors for the project. Run the build/check command, analyze failure logs, and incrementally fix compiler and type errors until the build succeeds.",
    source: "builtin",
  },
  {
    command: "/test-coverage",
    name: "Test Coverage",
    description: "Analyze test coverage for active files and add missing test cases",
    mode: "auto",
    promptTemplate: "Analyze test coverage for {{activeFile}} and the workspace. Identify untested edge cases, error conditions, and branches, and implement comprehensive tests.",
    source: "builtin",
  },
  {
    command: "/architect",
    name: "System Architecture",
    description: "Design modular architecture, component boundaries, and API contracts",
    mode: "plan",
    promptTemplate: "Design a modular architecture and blueprint for: {{input}}. Detail component boundaries, data contracts, state management, migration strategy, and technical trade-offs.",
    source: "builtin",
  },
  {
    command: "/goal",
    name: "Autonomous Goal",
    description: "Execute a goal autonomously from end to end until fully verified",
    mode: "auto",
    promptTemplate: "AUTONOMOUS GOAL MODE: Complete the following goal end to end without stopping early, narrating next steps, or leaving pending work. Plan multi-step work with write_todos, gather all needed facts/code context, implement or build the complete deliverable, verify everything passes, and save any useful reusable lessons or skills before concluding.\n\nGoal: {{input}}",
    source: "builtin",
    scope: "all",
  },
  {
    command: "/learn",
    name: "Self-Improve & Learn",
    description: "Reflect on recent work and save reusable lessons or skills",
    mode: "auto",
    promptTemplate: "SELF-IMPROVEMENT & MEMORY CONSOLIDATION: Review recent work, errors resolved, conventions, and workflows for: {{input}}. Save durable facts, preferences, or operational lessons into long-term memory (using project_memory or manage_memory with category 'lesson'/'fact'/'preference'), and synthesize or update a reusable SKILL.md via learn_skill if a repeatable multi-step workflow was discovered.",
    source: "builtin",
    scope: "all",
  },
  {
    command: "/research",
    name: "Deep Research",
    description: "Run multi-source web research with inline citations and visuals",
    mode: "auto",
    promptTemplate: "Run thorough web research on: {{input}}. Gather current facts from multiple authoritative sources using web_search and browser_inspect, synthesize clear findings with inline [Source](https://...) citations, and add an appropriate native chart or comparison table where helpful.",
    source: "builtin",
    scope: "home",
  },
  {
    command: "/report",
    name: "Generate Report",
    description: "Create a structured report or guide with executive summary and tables",
    mode: "auto",
    promptTemplate: "Create a thorough, publication-grade report or guide on: {{input}}. Start with an executive summary, include structured sections, comparison tables, concrete examples, and key takeaways. If the user named a file format (.pdf, .docx, .md), produce it via create_deliverable and verify the output.",
    source: "builtin",
    scope: "home",
  },
  {
    command: "/slides",
    name: "Create Presentation",
    description: "Build a varied-layout PowerPoint slide deck",
    mode: "auto",
    promptTemplate: "Create a polished PowerPoint presentation (.pptx) on: {{input}} using create_deliverable. Include a clear narrative arc, section divider slides, KPI highlight strips, comparison tables, process steps, verified web images where helpful, and presenter notes.",
    source: "builtin",
    scope: "home",
  },
  {
    command: "/visual",
    name: "Interactive Visual",
    description: "Explain a concept using a live widget, plot, or interactive visual",
    mode: "auto",
    promptTemplate: "Explain and illustrate: {{input}} using a clear native interactive ```widget (sliders, live formula stats, function plot, or comparison matrix) or a self-contained interactive ```visual explainer alongside a concise explanation.",
    source: "builtin",
    scope: "home",
  },
  {
    command: "/quiz",
    name: "Practice Quiz",
    description: "Build a self-grading interactive practice quiz and flashcards",
    mode: "auto",
    promptTemplate: "Create an interactive study check on: {{input}} inside a native ```widget block with quiz questions (`quiz` / `choice [correct \"Explanation\"]`) and flashcards (`flashcard \"Front\" \"Back\"`) tailored to the topic.",
    source: "builtin",
    scope: "home",
  },
];

// Hardcoded mode-switch and code-action commands only make sense in the Code
// area — Home/Notebook get their scoped system commands (and explicit "all" commands) instead.
BUILTIN_COMMANDS.forEach((c) => { if (!c.scope) c.scope = "code"; });

export async function discoverCustomCommands(projectRoot?: string, scope?: Exclude<CommandScope, "all">): Promise<CustomSlashCommand[]> {
  const commands = [...BUILTIN_COMMANDS];

  // Discover bundled system commands. Layout mirrors system-skills:
  // system-commands/{all,home,code,notebook}/<name>.md — the folder sets the
  // scope, an explicit `modes:` frontmatter key overrides it. Loose .md files
  // directly under system-commands/ stay scope "all" (backward compat).
  const sysDir = systemCommandsDir();
  const scopeFolders: Array<{ dir: string; scope: CommandScope }> = [
    { dir: "", scope: "all" },
    { dir: "all", scope: "all" },
    { dir: "home", scope: "home" },
    { dir: "code", scope: "code" },
    { dir: "notebook", scope: "notebook" },
  ];
  const pushSystemFile = async (filePath: string, fileName: string, folderScope: CommandScope) => {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const cmd = parseCommandFile(fileName, raw, filePath);
      if (cmd) {
        cmd.source = "builtin";
        // An explicit `modes:` frontmatter key overrides the folder scope.
        const parsed = parseCommandModes(raw);
        cmd.scope = parsed.explicit ? parsed.scope : folderScope;
        cmd.scopes = parsed.explicit ? parsed.scopes : [];
        const existingIdx = commands.findIndex((c) => c.command === cmd.command);
        if (existingIdx < 0) {
          commands.push(cmd);
        }
      }
    } catch { /* ignore unreadable system command */ }
  };
  for (const { dir, scope: folderScope } of scopeFolders) {
    const target = dir ? path.join(sysDir, dir) : sysDir;
    let entries;
    try {
      entries = await fs.readdir(target, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      // Top-level scan only takes files (subfolders are scanned as scopes);
      // scoped-folder scans only take files inside them.
      if (!entry.isFile() || !(entry.name.endsWith(".md") || entry.name.endsWith(".txt"))) continue;
      if (!dir && (ALL_COMMAND_SCOPES as string[]).includes(entry.name.replace(/\.(md|txt)$/i, "").toLowerCase())) continue;
      await pushSystemFile(path.join(target, entry.name), entry.name, dir ? folderScope : "all");
    }
  }

  if (projectRoot) {
    // Compat dirs FIRST so a native .nexus command with the same name wins
    // (later entries overwrite earlier ones on name collision).
    const customDirs = [
      path.join(projectRoot, ".claude", "commands"),
      path.join(projectRoot, ".agents", "commands"),
      path.join(projectRoot, ".nexus", "commands"),
    ];

    for (const customDir of customDirs) {
    try {
      if (!(await isInsideProject(projectRoot, customDir))) continue;
      const entries = await fs.readdir(customDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && (entry.name.endsWith(".md") || entry.name.endsWith(".txt"))) {
          const filePath = path.join(customDir, entry.name);
          try {
            const stat = await fs.stat(filePath);
            if (stat.size > MAX_COMMAND_FILE_BYTES || !(await isInsideProject(projectRoot, filePath))) continue;
            const raw = await fs.readFile(filePath, "utf8");
            const cmd = parseCommandFile(entry.name, raw, filePath);
            if (cmd) {
              // Replace builtin if exact name collision, else append
              const existingIdx = commands.findIndex((c) => c.command === cmd.command);
              if (existingIdx >= 0) {
                commands[existingIdx] = cmd;
              } else {
                commands.push(cmd);
              }
            }
          } catch {
            // Ignore unreadable custom command file
          }
        }
      }
    } catch {
      // directory doesn't exist
    }
  }
}

  // Discover plugin-contributed commands (.nexus/plugins/<name>/commands)
  try {
    const pluginDirs = await pluginCommandDirsWithModes(projectRoot).catch(() => []);
    for (const { dir, modes } of pluginDirs) {
      if (scope && modes.length > 0 && !modes.includes(scope as any)) continue;
      const subScopes: Array<{ subDir: string; folderScope: CommandScope }> = [
        { subDir: "", folderScope: modes.length === 1 ? (modes[0] as CommandScope) : "all" },
        { subDir: "all", folderScope: "all" },
        { subDir: "home", folderScope: "home" },
        { subDir: "code", folderScope: "code" },
        { subDir: "notebook", folderScope: "notebook" },
      ];
      for (const { subDir, folderScope } of subScopes) {
        const target = subDir ? path.join(dir, subDir) : dir;
        let entries;
        try {
          entries = await fs.readdir(target, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!entry.isFile() || !(entry.name.endsWith(".md") || entry.name.endsWith(".txt"))) continue;
          if (!subDir && (ALL_COMMAND_SCOPES as string[]).includes(entry.name.replace(/\.(md|txt)$/i, "").toLowerCase())) continue;
          const filePath = path.join(target, entry.name);
          try {
            const stat = await fs.stat(filePath);
            if (stat.size > MAX_COMMAND_FILE_BYTES) continue;
            const raw = await fs.readFile(filePath, "utf8");
            const cmd = parseCommandFile(entry.name, raw, filePath);
            if (cmd) {
              cmd.source = "project";
              const parsed = parseCommandModes(raw);
              cmd.scope = parsed.explicit ? parsed.scope : folderScope;
              cmd.scopes = parsed.explicit ? parsed.scopes : [];
              const existingIdx = commands.findIndex((c) => c.command === cmd.command);
              if (existingIdx >= 0) {
                commands[existingIdx] = cmd;
              } else {
                commands.push(cmd);
              }
            }
          } catch {
            // Ignore unreadable custom command file
          }
        }
      }
    }
  } catch {
    // Ignore error in plugin command discovery
  }

  // Merge dynamically registered plugin commands from capability registry
  try {
    const modeFilter =
      scope === "home" || scope === "code" || scope === "notebook"
        ? scope
        : undefined;
    const regCommands = listCapabilities({ kind: "command", mode: modeFilter });
    for (const record of regCommands) {
      const slash = record.name.startsWith("/") ? record.name : `/${record.name}`;
      const existingIdx = commands.findIndex((c) => c.command === slash);
      if (existingIdx >= 0) continue; // Never overwrite built-in or workspace/plugin .md commands
      const regData = record.data as { promptTemplate?: string } | undefined;
      const promptTemplate =
        typeof regData?.promptTemplate === "string" && regData.promptTemplate.trim()
          ? regData.promptTemplate
          : `${record.description || record.name}\n\n{{input}}`;
      const cmdScope: CommandScope = modeFilter
        ? modeFilter
        : record.modes && record.modes.length === 1
          ? (record.modes[0] as CommandScope)
          : "all";
      commands.push({
        command: slash,
        name: record.name,
        description: `[Plugin: ${record.owner}] ${record.description || record.name}`,
        promptTemplate,
        source: "project",
        scope: cmdScope,
      });
    }
  } catch {
    // Ignore error in capability registry lookup
  }

  return scope ? commands.filter((c) => commandAppliesToScope(c, scope)) : commands;
}

/** Parses the `modes:` frontmatter key (same convention as skills), reporting whether it was declared. */
export function parseCommandModes(content: string): { scope: CommandScope; scopes: Array<Exclude<CommandScope, "all">>; explicit: boolean } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { scope: "all", scopes: [], explicit: false };
  for (const line of match[1].split(/\r?\n/)) {
    const pair = line.match(/^\s*modes\s*:\s*(.*)$/i);
    if (pair) {
      const raw = pair[1].trim().replace(/^\[|\]$/g, "").replace(/["']/g, "");
      const scopes = normalizeCommandScopes(raw);
      return { scope: scopes.length === 1 ? scopes[0] : scopes.length === 0 ? "all" : scopes[0], scopes, explicit: true };
    }
  }
  return { scope: "all", scopes: [], explicit: false };
}

export function parseCommandFile(fileName: string, content: string, filePath: string): CustomSlashCommand | null {
  const baseName = fileName.replace(/\.(md|txt)$/i, "").toLowerCase();
  if (!VALID_COMMAND_NAME.test(baseName)) return null;
  const commandName = baseName.startsWith("/") ? baseName : `/${baseName}`;

  let name = baseName.charAt(0).toUpperCase() + baseName.slice(1);
  let description = `Custom command ${commandName}`;
  let mode: CustomSlashCommand["mode"] = "auto";
  let promptTemplate = content.trim();

  // Simple frontmatter parsing
  const frontmatterMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (frontmatterMatch) {
    const header = frontmatterMatch[1];
    promptTemplate = frontmatterMatch[2].trim();

    for (const line of header.split("\n")) {
      const [key, ...rest] = line.split(":");
      if (!key || !rest.length) continue;
      const val = rest.join(":").trim();
      const k = key.trim().toLowerCase();
      if (k === "name") name = val;
      if (k === "description" || k === "desc") description = val;
      if (k === "mode" && (val === "plan" || val === "ask" || val === "auto" || val === "full")) {
        mode = val;
      }
    }
  }

  if (!promptTemplate || promptTemplate.length > MAX_COMMAND_PROMPT_CHARS) return null;
  if (name.length > 120 || description.length > 500) return null;
  return {
    command: commandName,
    name,
    description,
    mode,
    promptTemplate,
    source: "project",
    filePath,
    scope: parseCommandModes(content).scope,
    scopes: parseCommandModes(content).scopes,
  };
}

export function substituteCommandPlaceholders(
  template: string,
  variables: {
    input?: string;
    activeFile?: string;
    gitBranch?: string;
    diffSummary?: string;
  }
): string {
  let result = template;
  result = result.replace(/\{\{input\}\}/gi, () => variables.input || "");
  // $ARGUMENTS is the Claude-Code convention several bundled commands were
  // written with — treat it as an alias of {{input}} so both styles expand.
  result = result.replace(/\$ARGUMENTS/g, () => variables.input || "");
  result = result.replace(/\{\{activeFile\}\}/gi, () => variables.activeFile || "the current workspace files");
  result = result.replace(/\{\{gitBranch\}\}/gi, () => variables.gitBranch || "main");
  result = result.replace(/\{\{diffSummary\}\}/gi, () => variables.diffSummary || "no current changes");
  return result.trim();
}

/**
 * Expands a leading slash command ("/name rest of line") into its full
 * prompt template. Unknown commands and plain text pass through untouched,
 * so the agent never sees a mangled request. `scope` filters which bundled/
 * project commands are eligible (same convention as the slash popup UI).
 */
export async function expandSlashCommand(
  request: string,
  projectRoot?: string,
  scope?: Exclude<CommandScope, "all">
): Promise<string> {
  const raw = (request || "").trimStart();
  const match = raw.match(/^\/([a-z0-9][a-z0-9_-]{0,31})\b[ \t]*([\s\S]*)$/i);
  if (!match) return request;
  const name = match[1].toLowerCase();
  const input = (match[2] || "").trim();
  let commands: CustomSlashCommand[];
  try {
    commands = await discoverCustomCommands(projectRoot, scope);
  } catch {
    return request;
  }
  const cmd = commands.find((c) => c.command === `/${name}`);
  if (!cmd || !cmd.promptTemplate) return request;
  return substituteCommandPlaceholders(cmd.promptTemplate, { input });
}
