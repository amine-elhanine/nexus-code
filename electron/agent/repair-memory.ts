// Diagnostic-Driven Repair Memory: tracks normalized failure signatures across
// build/test/tool repairs and triggers an explicit strategy pivot when the same
// error recurs after attempted fixes.

import crypto from "node:crypto";

export type RepairAttempt = {
  signature: string;
  summary: string;
  count: number;
  lastSeenAt: string;
};

export class DiagnosticRepairMemory {
  private readonly counts = new Map<string, RepairAttempt>();

  normalizeSignature(errorText: string): string {
    const cleaned = String(errorText || "")
      .replace(/[A-Za-z]:\\[^\s:'"]+/g, "<path>")
      .replace(/\/[^\s:'"]+/g, "<path>")
      .replace(/:\d+:\d+/g, ":<line>:<col>")
      .replace(/line \d+/gi, "line <n>")
      .replace(/\b\d{4,}\b/g, "<num>")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase()
      .slice(0, 400);
    return crypto.createHash("sha256").update(cleaned).digest("hex").slice(0, 16);
  }

  recordFailure(errorText: string): {
    signature: string;
    attempts: number;
    pivotDirective: string | null;
  } {
    const signature = this.normalizeSignature(errorText);
    const existing = this.counts.get(signature);
    const count = (existing?.count ?? 0) + 1;
    this.counts.set(signature, {
      signature,
      summary: String(errorText || "").trim().slice(0, 240),
      count,
      lastSeenAt: new Date().toISOString(),
    });
    const pivotDirective = count >= 2
      ? `[Repair Pivot (${count}x same diagnostic ${signature})]: Your previous fix did NOT resolve this root cause. Do NOT repeat the same patch or command — step back, read the underlying definitions/callers (or spawn a read-only researcher/debugger subagent), diagnose why the invariant failed, and take a genuinely different approach.`
      : null;
    return { signature, attempts: count, pivotDirective };
  }

  clear(): void {
    this.counts.clear();
  }

  entries(): RepairAttempt[] {
    return [...this.counts.values()];
  }
}
