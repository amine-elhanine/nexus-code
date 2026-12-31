// Smart LLM-assisted command approval classifier (Phase 8 — Hermes
// `approvals.mode = smart` parity). Evaluates ambiguous commands that static
// rules marked "ask", returning allow | deny | escalate. Any timeout, error,
// or malformed JSON response FAILS CLOSED to "escalate" (human prompt).
// Never called for hardcoded "deny" commands — those stay unconditionally blocked.

export type SmartApprovalDecision = {
  decision: "allow" | "deny" | "escalate";
  risk: "low" | "medium" | "high";
  rationale: string;
};

export type SmartClassifierFn = (input: {
  command: string;
  cwd: string;
  reason: string;
}) => Promise<SmartApprovalDecision>;

let registeredClassifier: SmartClassifierFn | null = null;

export function setSmartApprovalClassifier(fn: SmartClassifierFn | null): void {
  registeredClassifier = fn;
}

export function getSmartApprovalClassifier(): SmartClassifierFn | null {
  return registeredClassifier;
}

export function parseSmartApprovalResponse(raw: string): SmartApprovalDecision {
  const fallback: SmartApprovalDecision = {
    decision: "escalate",
    risk: "high",
    rationale: "Could not parse classifier response; escalating to user.",
  };
  const match = String(raw || "").match(/\{[\s\S]*\}/);
  if (!match) return fallback;
  try {
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;
    const decision = parsed.decision === "allow" || parsed.decision === "deny" || parsed.decision === "escalate"
      ? parsed.decision
      : "escalate";
    const risk = parsed.risk === "low" || parsed.risk === "medium" || parsed.risk === "high"
      ? parsed.risk
      : "medium";
    const rationale = String(parsed.rationale || "").trim().slice(0, 240) || "No rationale provided.";
    return { decision, risk, rationale };
  } catch {
    return fallback;
  }
}

export async function classifyCommandRisk(input: {
  command: string;
  cwd: string;
  reason: string;
  invokeLlm: (prompt: string) => Promise<string>;
  timeoutMs?: number;
}): Promise<SmartApprovalDecision> {
  const prompt = [
    "You are a security classifier for shell commands in a developer workspace.",
    "Evaluate the command below and respond with JSON ONLY:",
    '{"decision":"allow"|"deny"|"escalate","risk":"low"|"medium"|"high","rationale":"short reason"}',
    "Rules:",
    "- Use 'allow' ONLY for clearly benign, scoped, reversible commands (e.g. installing a known dev package, read-only checks).",
    "- Use 'deny' for clearly malicious, destructive, or credential-exfiltrating commands.",
    "- Use 'escalate' whenever uncertain, destructive, modifying remote state (git push/publish), or running untrusted remote code.",
    "",
    `CWD: ${input.cwd}`,
    `Trigger reason: ${input.reason}`,
    `Command: ${input.command.slice(0, 2000)}`,
  ].join("\n");

  const timeoutMs = input.timeoutMs ?? 5_000;
  try {
    const raw = await Promise.race([
      input.invokeLlm(prompt),
      new Promise<never>((_, reject) => {
        const t = setTimeout(() => reject(new Error("smart approval timeout")), timeoutMs);
        t.unref?.();
      }),
    ]);
    return parseSmartApprovalResponse(raw);
  } catch {
    return {
      decision: "escalate",
      risk: "high",
      rationale: "Smart approval classifier unavailable or timed out; escalating to user.",
    };
  }
}
