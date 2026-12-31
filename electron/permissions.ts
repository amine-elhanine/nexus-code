/**
 * Minimal opencode-style bash permission scaffolding.
 * - deny: destructive / privilege-escalation patterns (never run). This is a
 *   backstop against catastrophic agent mistakes, not a sandbox: it blocks
 *   wiping disks/home dirs, killing the machine, and seizing accounts — never
 *   legitimate workflows.
 * - ask: requires an explicit user approval before execution.
 * - allow: everything else.
 *
 * Risky download-and-execute commands are not hard-denied: they require an
 * explicit approval. Ordinary downloads, `reg query`, and
 * service/task-scheduler management remain available without approval.
 */

const DENY_PATTERNS: RegExp[] = [
  // --- disk / filesystem destruction ---
  /\brm\s+.*(?:-rf|-fr|--recursive\s+--force|--force\s+--recursive|-r\s+-f|-f\s+-r)\s+\/(?:\s|$)/i, // rm -rf / (including split/long flags)
  /\brm\s+.*--no-preserve-root/i,
  /\brm\s+[^;|&]*(?:-(?=[a-zA-Z]*[rR])(?=[a-zA-Z]*[fF])[a-zA-Z]+|-r\s+-f|-f\s+-r)[^;|&]*\s+~(\/|$|\s)/i, // rm -rf ~ (any -rf/-fr/-r -f)
  /\brm\s+[^;|&]*(?:-(?=[a-zA-Z]*[rR])(?=[a-zA-Z]*[fF])[a-zA-Z]+|-r\s+-f|-f\s+-r)[^;|&]*\s+\$HOME(\/|$|\s)/i, // rm -rf $HOME
  /\brm\s+[^;|&]*-(?=[a-zA-Z]*[rR])(?=[a-zA-Z]*[fF])[a-zA-Z]+[^;|&]*\s+["']?\$\{HOME\}(?:[\\/]|["']|$|\s)/i, // rm -rf ${HOME}
  /\brm\s+[^;|&]*-(?=[a-zA-Z]*[rR])(?=[a-zA-Z]*[fF])[a-zA-Z]+[^;|&]*\s+["']?(?:\$(?:WINDIR|SYSTEMROOT|PROGRAMDATA|PROGRAMFILES(?:_X86)?)|\$\{(?:WINDIR|SYSTEMROOT|PROGRAMDATA|PROGRAMFILES(?:_X86)?)\})(?:[\\/]|["']|$|\s)/i, // rm -rf system-directory environment variables
  /\brm\s+[^;|&]*(?:-(?=[a-zA-Z]*[rR])(?=[a-zA-Z]*[fF])[a-zA-Z]+|-r\s+-f|-f\s+-r)[^;|&]*\s+\/(?:home|Users)\/[^;|&\s]*/i, // rm -rf /home/… or /Users/…
  /\brm\s+[^;|&]*-(?=[a-zA-Z]*[rR])(?=[a-zA-Z]*[fF])[a-zA-Z]+[^;|&]*\s+\/root(\/|$|\s)/i, // rm -rf /root
  /\bmkfs(\.\w+)?\b/i, // mkfs, mkfs.ext4, …
  /\bdd\b\s+.*of=\/dev\//i,
  /\bchmod\s+[^;|&]*-R[^;|&]*\s+\/(?:\s|$)/i, // chmod -R … /
  /\bchown\s+[^;|&]*-R[^;|&]*\s+\/(?:\s|$)/i, // chown -R … /
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/, // fork bomb
  // --- machine / boot destruction (both shells) ---
  /\bshutdown\b|\breboot\b|\bhalt\b|\bpoweroff\b/i,
  /\bformat\s+[a-z]:/i,
  /\bdiskpart\b/i,
  /\bvssadmin\s+delete\s+shadows/i, // shadow-copy wipe (ransomware pattern)
  /\bwmic\s+shadowcopy\s+delete/i,
  /\bbcdedit\b/i, // boot config edits
  // --- Windows recursive deletes of roots/profiles ---
  /\b(?:rd|rmdir)\b[^;|&]*\/s\b[^;|&]*[a-z]:\\?(\s|$)/i, // rd /s /q C:\ (cmd.exe)
  /\bdel\b[^;|&]*\/s[^;|&]*[a-z]:\\[^;|&\s]*/i, // del /s … C:\…
  /\b(?:del|erase|rmdir|rd)\b[^;|&]*\/s\b[^;|&]*(?:[a-z]:\\(?:windows|program files(?: \(x86\))?|programdata)(?:\\|[\s"';&|]|$)|%(?:windir|systemroot|programfiles(?:\(x86\))?|programdata)%|%systemdrive%\\(?:windows|program files(?: \(x86\))?|programdata)(?:\\|[\s"';&|]|$))/i, // cmd recursive deletion of Windows system directories
  /\b(?:Remove-Item|ri)\b[^;|&]*-(?:recurse|r\w*)\b[^;|&]*(?:[a-z]:\\(?:windows|program files(?: \(x86\))?|programdata)(?:\\|[\s"';&|]|$)|%(?:windir|systemroot|programfiles(?:\(x86\))?|programdata)%|%systemdrive%\\(?:windows|program files(?: \(x86\))?|programdata)(?:\\|[\s"';&|]|$)|\$env:(?:windir|systemroot|programdata|programfiles(?:\(x86\))?))(?:[\\/]|["']|$|\s)/i, // PowerShell recursive deletion of Windows system directories
  /\b(?:del|erase|rmdir|rd)\b[^;|&]*\/s\b[^;|&]*(?:%USERPROFILE%|%HOMEDRIVE%%HOMEPATH%|%HOMEPATH%)(?:[\\/]|["']|$|\s)/i, // cmd recursive delete of the current user's profile
  /\b(?:Remove-Item|ri)\b[^;|&]*-(?:recurse|r\w*)\b[^;|&]*(?:%USERPROFILE%|%HOMEDRIVE%%HOMEPATH%|%HOMEPATH%)(?:[\\/]|["']|$|\s)/i, // PowerShell with cmd-style environment expansion
  /\b(?:Remove-Item|ri|rmdir|rd)\b[^;|&]*-(?:recurse|r\w*)\b[^;|&]*\s+(~|\$HOME|\$env:USERPROFILE)([\s"'\\/]|$)/i, // PowerShell Remove-Item aliases and abbreviated -Recurse
  /\b(?:Remove-Item|ri|rmdir|rd)\b[^;|&]*-(?:recurse|r\w*)\b[^;|&]*\s+[a-z]:\\?(?:\s|["']|$)/i, // PowerShell recursive deletion of a drive root
  // Recursive deletion through a relative parent path can escape the selected
  // workspace even though the shell starts inside it (this app is not an OS sandbox).
  /\b(?:rm|del|erase|Remove-Item|ri)\b[^;|&\n]*(?:--recursive|-(?:[a-z]*r[a-z]*|recurse|recursive)\b|\/s\b)[^;|&\n]*(?:^|[\s"'=\\/])\.\.(?:[\\/]|[\s"';&|]|$)/im,
  /\b(?:rmdir|rd)\b[^;|&\n]*(?:^|[\s"'=\\/])\.\.(?:[\\/]|[\s"';&|]|$)/im,
  /\breg\s+delete\b/i, // registry deletes (query stays allowed)
  // Nexus state lives only in .nexus/ — the agent must never create or write
  // the legacy .deepagents folder (shell-level backstop; backend writes are
  // guarded in state-guard.ts).
  /(^|[^a-z0-9_.-])\.deepagents\b/i,
  // --- account seizure / privilege escalation ---
  /takeown|icacls.*\/grant/i,
  /\bnet\s+user\b[^;|&]*\/add/i,
  /\bnet\s+localgroup\b[^;|&]*\/add/i,
];

const REMOTE_CODE_PIPE_PATTERN =
  /\b(?:(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n|]*|base64\s+(?:-d|--decode)\b[^\n|]*)(?:\|\s*)(?:sh|bash|zsh|dash|fish|python(?:3(?:\.\d+)?)?|perl|ruby|node|pwsh|powershell|iex|invoke-expression)\b/i;
const DOWNLOAD_THEN_RUN_PATTERN =
  /\b(?:curl|wget)\b[^\n]*(?:&&|;|\|\|)\s*(?:(?:\.\/|\.\\)[^\s;&|]+|(?:sh|bash|zsh|python(?:3(?:\.\d+)?)?|perl|ruby|node|pwsh|powershell)\b)/i;
const POWERSHELL_DYNAMIC_EXEC_PATTERN =
  /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*-(?:e|enc|encodedcommand)\s+|\b(?:invoke-expression|iex)\b/i;
const WINDOWS_DOWNLOAD_PATTERN =
  /\bstart-bitstransfer\b|\bbitsadmin\b[^\n]*\/(?:transfer|addfile)\b|\bcertutil\b[^\n]*-urlcache\b/i;
const HTTP_MUTATION_PATTERN =
  /\b(?:curl|wget)\b[^\n]*(?:--(?:request|method)(?:=|\s+)(?:POST|PUT|PATCH|DELETE)\b|-X\s*(?:POST|PUT|PATCH|DELETE)\b|--(?:data(?:-[a-z]+)?|post-data|post-file|upload-file|form)(?:=|\s+))/i;
const CURL_SHORT_MUTATION_PATTERN = /\bcurl\b[^\n]*(?:\s-d\S*|\s-F\S*|\s-T\S*)/;

export type CommandPermission = "allow" | "ask" | "deny";
export type CommandPolicy = { allow?: string[]; ask?: string[]; deny?: string[] };
export type ParsedShellCommands = { statements: string[]; subshells: string[]; redirects: string[] };

const PROTECTED_NEXUS_SHELL_RE =
  /(?:^|[^a-zA-Z0-9_.-])\.nexus[\\/](?:hooks\.json|permissions\.json|verification\.json|package-manager\.json|plugins|rules|skills)(?:[\\/\s"';&|)]|$)/i;
const FILE_MUTATOR_CMD_RE =
  /^\s*(?:tee|cp|mv|rm|del|erase|touch|mkdir|set-content|sc|add-content|ac|out-file|copy-item|cpi|move-item|mi|remove-item|ri|rename-item|ren)\b/i;

function targetsProtectedNexusPath(segment: string): boolean {
  return PROTECTED_NEXUS_SHELL_RE.test(segment || "");
}

function unquoteShellArg(raw: string): string {
  const s = (raw || "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Character-by-character shell scanner that splits compound pipelines/chains
 * (`&&`, `||`, `;`, `|`, `&`, newlines), extracts `$(...)` and backtick
 * subshells, and captures output redirection targets without breaking inside quotes.
 */
export function tokenizeShellStatements(command: string): ParsedShellCommands {
  const statements: string[] = [];
  const subshells: string[] = [];
  const redirects: string[] = [];
  const src = String(command || "");

  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escape = false;

  const pushStatement = () => {
    const trimmed = cur.trim();
    if (trimmed) statements.push(trimmed);
    cur = "";
  };

  const readBalancedParen = (startIdx: number): { inner: string; endIdx: number } => {
    let depth = 1;
    let i = startIdx;
    let inner = "";
    let sQuote = false;
    let dQuote = false;
    let esc = false;
    while (i < src.length && depth > 0) {
      const c = src[i];
      if (esc) {
        inner += c;
        esc = false;
        i++;
        continue;
      }
      if (c === "\\" && !sQuote) {
        esc = true;
        inner += c;
        i++;
        continue;
      }
      if (c === "'" && !dQuote) {
        sQuote = !sQuote;
        inner += c;
        i++;
        continue;
      }
      if (c === '"' && !sQuote) {
        dQuote = !dQuote;
        inner += c;
        i++;
        continue;
      }
      if (!sQuote && !dQuote) {
        if (c === "(") depth++;
        else if (c === ")") {
          depth--;
          if (depth === 0) return { inner, endIdx: i };
        }
      }
      inner += c;
      i++;
    }
    return { inner, endIdx: src.length - 1 };
  };

  const readBacktick = (startIdx: number): { inner: string; endIdx: number } => {
    let i = startIdx;
    let inner = "";
    let esc = false;
    while (i < src.length) {
      const c = src[i];
      if (esc) {
        inner += c;
        esc = false;
        i++;
        continue;
      }
      if (c === "\\") {
        esc = true;
        inner += c;
        i++;
        continue;
      }
      if (c === "`") return { inner, endIdx: i };
      inner += c;
      i++;
    }
    return { inner, endIdx: src.length - 1 };
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1] ?? "";

    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      const looksLikeWinPathBeforeQuote =
        inDouble && next === '"' && (process.platform === "win32" || /(?:^|[\s"'=])[A-Za-z]:\\/.test(cur));
      const winNonQuoteBackslash = process.platform === "win32" && !inDouble;
      if (looksLikeWinPathBeforeQuote || winNonQuoteBackslash) {
        cur += ch;
        continue;
      }
      escape = true;
      cur += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }

    if (!inSingle) {
      if (ch === "$" && next === "(") {
        const { inner, endIdx } = readBalancedParen(i + 2);
        if (inner.trim()) subshells.push(inner.trim());
        cur += `$(${inner})`;
        i = endIdx;
        continue;
      }
      if (ch === "`") {
        const { inner, endIdx } = readBacktick(i + 1);
        if (inner.trim()) subshells.push(inner.trim());
        cur += `\`${inner}\``;
        i = endIdx;
        continue;
      }
    }

    if (!inSingle && !inDouble) {
      // Output redirection target extraction (`>`, `>>`, `1>`, `2>`, `&>`)
      if ((ch === ">" || ((ch === "1" || ch === "2" || ch === "&") && next === ">"))) {
        let rIdx = ch === ">" ? i + 1 : i + 2;
        if (src[rIdx] === ">") rIdx++;
        while (rIdx < src.length && /\s/.test(src[rIdx])) rIdx++;
        let target = "";
        let tQuote = "";
        while (rIdx < src.length) {
          const rc = src[rIdx];
          if (!tQuote && (rc === '"' || rc === "'")) {
            tQuote = rc;
            rIdx++;
            continue;
          }
          if (tQuote && rc === tQuote) {
            tQuote = "";
            rIdx++;
            break;
          }
          if (!tQuote && /[\s;&|\r\n]/.test(rc)) break;
          target += rc;
          rIdx++;
        }
        if (target.trim()) redirects.push(target.trim());
      }

      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        pushStatement();
        i++;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === "\r") {
        pushStatement();
        continue;
      }
    }

    cur += ch;
  }
  pushStatement();
  return { statements, subshells, redirects };
}

function matchesPolicy(command: string, patterns: unknown): boolean {
  if (!Array.isArray(patterns)) return false;
  return patterns.some((pattern) => {
    if (typeof pattern !== "string" || !pattern.trim()) return false;
    const escaped = pattern.trim().replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp(`^${escaped}$`, "i").test(command);
  });
}

function classifyUnitHardDenyOrAsk(unit: string, depth: number, policy: CommandPolicy = {}): CommandPermission {
  const s = (unit || "").trim();
  if (!s) return "allow";
  if (DENY_PATTERNS.some((re) => re.test(s))) return "deny";
  if (FILE_MUTATOR_CMD_RE.test(s) && targetsProtectedNexusPath(s)) return "deny";

  if (depth < 4) {
    // Unwrap `sh -c '...'`, `bash -lc "..."`, `pwsh -Command "..."`, `cmd /c "..."`
    const shMatch =
      s.match(/^\s*(?:env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:sh|bash|zsh|dash|ksh)\s+(?:-[a-zA-Z]+\s+)*-c\s+([\s\S]+)$/i) ||
      s.match(/^\s*(?:pwsh|powershell)(?:\.exe)?\s+(?:-[a-zA-Z]+\s+)*-(?:c|command)\s+([\s\S]+)$/i) ||
      s.match(/^\s*cmd(?:\.exe)?\s+(?:\/[a-zA-Z0-9:]+\s+)*\/(?:c|k)\s+([\s\S]+)$/i);
    if (shMatch?.[1]) {
      const inner = unquoteShellArg(shMatch[1]);
      if (inner && inner !== s) {
        const innerPerm = classifyCommand(inner, policy, { depth: depth + 1 });
        if (innerPerm !== "allow") return innerPerm;
      }
    }

    // Inspect inline script execution (`node -e`, `python -c`, `ruby -e`, etc.)
    const inlineMatch = s.match(/^\s*(?:node|python(?:3(?:\.\d+)?)?|ruby|perl|bun|deno)(?:\.exe)?\s+(?:-[a-zA-Z0-9_-]+\s+)*-(?:e|c|p)\s+([\s\S]+)$/i);
    if (inlineMatch?.[1]) {
      const codeBody = unquoteShellArg(inlineMatch[1]);
      if (/(^|[^a-z0-9_.-])\.deepagents\b/i.test(codeBody) || targetsProtectedNexusPath(codeBody)) {
        return "deny";
      }
      if (/\b(?:fetch\s*\(|http\.request\b|https\.request\b|urllib\.request\b|requests\.(?:post|put|patch|delete)\b|child_process\b|execSync\b|spawnSync\b|execFile\s*\(|subprocess\.(?:run|Popen|call|check_output)\b|os\.system\b|WebSocket\b|rmSync\b|unlinkSync\b|rmdirSync\b|shutil\.rmtree\b|os\.remove\b)/.test(codeBody)) {
        return "ask";
      }
    }
  }

  if (/\bgit\b[^|&;\n]*\b(?:push|reset|clean|rebase)\b/i.test(s) ||
      /\b(?:npm|pnpm|yarn|pip|pip3|cargo|poetry|uv)\s+(?:i|ci|install|add|remove|uninstall|rm|un)\b/i.test(s) ||
      /\bgo\s+get\b/i.test(s) ||
      /\bmvn\s+(?:dependency|install)\b/i.test(s) ||
      /\bdotnet\s+(?:add|remove|restore)\b/i.test(s) ||
      REMOTE_CODE_PIPE_PATTERN.test(s) ||
      DOWNLOAD_THEN_RUN_PATTERN.test(s) ||
      POWERSHELL_DYNAMIC_EXEC_PATTERN.test(s) ||
      isWindowsDownloadCommand(s) ||
      isHttpMutationCommand(s) ||
      /\b(?:Invoke-WebRequest|iwr|irm)\b/i.test(s)) return "ask";

  return "allow";
}

export function classifyCommand(command: string, policy: CommandPolicy = {}, options: { trustedAllow?: boolean; /** Full Access mode: every non-denied command runs WITHOUT the approval prompt. The built-in destructive deny list and user deny rules still apply — they are guardrails, not consent gates. */ fullAccess?: boolean; depth?: number } = {}): CommandPermission {
  const cmd = (command || "").trim();
  if (!cmd) return "deny";

  const depth = options.depth ?? 0;
  const parsed = tokenizeShellStatements(cmd);
  const allUnits = [cmd, ...parsed.statements, ...parsed.subshells];

  // Hard deny pass across full command, parsed statements, subshells, and redirect targets
  if (parsed.redirects.some((r) => targetsProtectedNexusPath(r))) return "deny";
  for (const unit of allUnits) {
    if (DENY_PATTERNS.some((re) => re.test(unit))) return "deny";
    if (matchesPolicy(unit, policy.deny)) return "deny";
    if (FILE_MUTATOR_CMD_RE.test(unit) && targetsProtectedNexusPath(unit)) return "deny";
  }
  if (depth < 4) {
    for (const unit of [...parsed.statements, ...parsed.subshells]) {
      const subVerdict = classifyUnitHardDenyOrAsk(unit, depth, policy);
      if (subVerdict === "deny") return "deny";
    }
  }

  // Full Access mode: skip ALL ask gates (user policy ask rules, installs,
  // git push, download-and-execute, HTTP mutations) — only the deny
  // guardrails above remain.
  if (options.fullAccess) return "allow";

  if (allUnits.some((unit) => matchesPolicy(unit, policy.ask))) return "ask";

  // An UNTRUSTED allow list (`.nexus/permissions.json` lives inside the
  // workspace, so the agent itself can write it) must never switch off the
  // built-in consent gates — a tampered file would durably auto-approve git
  // push / installs / download-and-execute on every later run. Only a
  // user-authored package.json policy (trustedAllow) can bless those.
  if (options.trustedAllow !== false && matchesPolicy(cmd, policy.allow)) return "allow";

  for (const unit of allUnits) {
    if (options.trustedAllow !== false && matchesPolicy(unit, policy.allow)) continue;
    if (classifyUnitHardDenyOrAsk(unit, depth, policy) === "ask") return "ask";
  }
  return "allow";
}

export function isHttpMutationCommand(command: string): boolean {
  const cmd = command || "";
  return HTTP_MUTATION_PATTERN.test(cmd) || CURL_SHORT_MUTATION_PATTERN.test(cmd);
}

export function isWindowsDownloadCommand(command: string): boolean {
  return WINDOWS_DOWNLOAD_PATTERN.test(command || "");
}

export function isDeniedCommand(command: string): boolean {
  return classifyCommand(command) === "deny";
}
