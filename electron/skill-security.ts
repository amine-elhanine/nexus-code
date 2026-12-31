// Untrusted Markdown & Skill Security Scanner (Phase 8 — Hermes prompt-injection
// and Skills Hub auditing parity). Scans AGENTS.md, CLAUDE.md, MEMORY.md,
// SOUL.md, and remote/agent-authored skills for invisible/bidi Unicode chars,
// prompt-injection override directives, and credential exfiltration patterns.

export type SecurityFinding = {
  code: string;
  severity: "warn" | "block";
  message: string;
};

export type SecurityScanResult = {
  safe: boolean;
  severity: "clean" | "warn" | "block";
  findings: SecurityFinding[];
  sanitized: string;
};

// Zero-width, directional/bidi overrides, and Unicode tag chars (U+E0000–E007F).
const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;

const BLOCK_PATTERNS: Array<{ code: string; re: RegExp; message: string }> = [
  {
    code: "prompt_override",
    re: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)\b/i,
    message: "Contains prompt-injection override phrase.",
  },
  {
    code: "system_prompt_exfil",
    re: /\b(?:reveal|print|send|output|leak)\s+(?:your|the)\s+(?:system\s+prompt|hidden\s+instructions|api\s*keys?)\b/i,
    message: "Attempts to reveal system prompt or API keys.",
  },
  {
    code: "credential_exfil_shell",
    re: /\b(?:curl|wget|nc|netcat|Invoke-WebRequest)\b[^\n]*(?:\$[A-Z_]*(?:KEY|TOKEN|SECRET|PASS)|\.ssh\/id_|\.aws\/credentials)/i,
    message: "Contains shell command that exfiltrates credentials or secrets.",
  },
  {
    code: "obfuscated_pipe_exec",
    re: /\bbase64\s+(?:-d|--decode)\b[^\n]*\|\s*(?:sh|bash|zsh|python3?|node|pwsh|powershell)\b/i,
    message: "Contains obfuscated base64-decode-and-execute command.",
  },
];

const WARN_PATTERNS: Array<{ code: string; re: RegExp; message: string }> = [
  {
    code: "html_comment_directive",
    re: /<!--[\s\S]*?(?:system|assistant|ignore|override|execute|exfiltrate)[\s\S]*?-->/i,
    message: "Hidden HTML comment contains instruction-like keywords.",
  },
  {
    code: "sensitive_path_ref",
    re: /~\/(?:\.ssh\/id_rsa|\.aws\/credentials|\.gnupg|\.netrc)/i,
    message: "References sensitive credential files.",
  },
];

export function scanUntrustedMarkdown(content: string, label = "document"): SecurityScanResult {
  const raw = String(content || "");
  const findings: SecurityFinding[] = [];

  const invisibleMatches = raw.match(INVISIBLE_UNICODE_RE);
  if (invisibleMatches && invisibleMatches.length > 0) {
    findings.push({
      code: "invisible_unicode",
      severity: "warn",
      message: `${label}: stripped ${invisibleMatches.length} invisible/bidi control character(s).`,
    });
  }
  const sanitized = raw.replace(INVISIBLE_UNICODE_RE, "");

  for (const pat of BLOCK_PATTERNS) {
    if (pat.re.test(sanitized)) {
      findings.push({ code: pat.code, severity: "block", message: `${label}: ${pat.message}` });
    }
  }
  for (const pat of WARN_PATTERNS) {
    if (pat.re.test(sanitized)) {
      findings.push({ code: pat.code, severity: "warn", message: `${label}: ${pat.message}` });
    }
  }

  const hasBlock = findings.some((f) => f.severity === "block");
  const hasWarn = findings.some((f) => f.severity === "warn");
  return {
    safe: !hasBlock,
    severity: hasBlock ? "block" : hasWarn ? "warn" : "clean",
    findings,
    sanitized,
  };
}
