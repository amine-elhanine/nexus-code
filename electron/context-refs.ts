// Inline context references (@file:path, @folder:path, @diff, @staged, @url:https://...)
// (Phase 7 — Hermes CLI/chat context injection parity). Pure Node with
// safePath containment and SSRF-safe public URL fetching.

import { promises as fs } from "node:fs";
import path from "node:path";
import { safePath } from "./path-guard.js";
import { boundedExecFile } from "./shell-subprocess.js";
import { safePublicFetch } from "./net-guard.js";

const MAX_REF_CHARS = 12_000;
const MAX_TOTAL_CHARS = 32_000;
const MAX_URL_BYTES = 1_500_000;

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    return text.slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          const keep = Math.max(0, value.byteLength - (total - maxBytes));
          if (keep > 0) chunks.push(value.subarray(0, keep));
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  const merged = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

export type ExpandedContextRefs = {
  text: string;
  expanded: string[];
  warnings: string[];
};

const REF_PATTERN = /@(file:[^\s]+|folder:[^\s]+|url:https?:\/\/[^\s]+|diff\b|staged\b)/g;

export async function expandContextReferences(
  input: string,
  options: { projectRoot: string; allowUrl?: boolean; fetchImpl?: typeof safePublicFetch },
): Promise<ExpandedContextRefs> {
  const raw = String(input || "");
  const matches = [...raw.matchAll(REF_PATTERN)];
  if (!matches.length) return { text: raw, expanded: [], warnings: [] };

  const sections: string[] = [];
  const expanded: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  let totalChars = 0;

  for (const match of matches) {
    const rawToken = match[1];
    let token = rawToken;
    const prefixMatch = rawToken.match(/^(file:|folder:|url:)(.+)$/);
    if (prefixMatch) {
      const [, prefix, rawVal] = prefixMatch;
      const stripped =
        rawVal === "." || rawVal === "./" || rawVal === ".." || rawVal === "../"
          ? rawVal
          : rawVal.replace(/[.,;:!?)'"\]}>]+$/, "");
      token = stripped ? `${prefix}${stripped}` : "";
    }
    if (!token || seen.has(token)) continue;
    seen.add(token);
    if (totalChars >= MAX_TOTAL_CHARS) {
      warnings.push(`Skipped @${token}: context reference budget reached.`);
      continue;
    }

    try {
      let label = `@${token}`;
      let content = "";

      if (token === "diff" || token === "staged") {
        const args = token === "staged" ? ["diff", "--cached"] : ["diff"];
        const res = await boundedExecFile("git", args, { cwd: options.projectRoot, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
        content = String(res.stdout || "").trim() || "(no diff)";
      } else if (token.startsWith("file:")) {
        const rel = token.slice(5);
        const abs = await safePath(options.projectRoot, rel);
        content = await fs.readFile(abs, "utf8");
        label = `@file:${path.relative(options.projectRoot, abs) || rel}`;
      } else if (token.startsWith("folder:")) {
        const rel = token.slice(7);
        const abs = await safePath(options.projectRoot, rel);
        const entries = await fs.readdir(abs, { withFileTypes: true });
        content = entries
          .slice(0, 200)
          .map((e) => `${e.isDirectory() ? "d" : "f"} ${e.name}`)
          .join("\n") || "(empty directory)";
      } else if (token.startsWith("url:")) {
        if (options.allowUrl === false) {
          warnings.push(`Skipped @${token}: URL fetching disabled.`);
          continue;
        }
        const url = token.slice(4);
        const fetcher = options.fetchImpl ?? safePublicFetch;
        const res = await fetcher(url, { timeoutMs: 10_000 });
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          throw new Error(`HTTP ${res.status}`);
        }
        const contentType = String(res.headers?.get?.("content-type") || "").toLowerCase();
        if (
          contentType &&
          !/^(?:text\/|application\/(?:json|xml|xhtml\+xml|javascript|x-yaml|yaml))/i.test(contentType)
        ) {
          await res.body?.cancel?.().catch(() => {});
          throw new Error(`Unsupported binary content-type: ${contentType.split(";")[0]}`);
        }
        const contentLength = Number(res.headers?.get?.("content-length") || 0);
        if (Number.isFinite(contentLength) && contentLength > MAX_URL_BYTES) {
          await res.body?.cancel?.().catch(() => {});
          throw new Error(`Response too large (${contentLength} bytes)`);
        }
        const body = await readBoundedText(res, MAX_URL_BYTES);
        content = body.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      }

      if (content.length > MAX_REF_CHARS) {
        content = `${content.slice(0, MAX_REF_CHARS)}\n[…truncated…]`;
      }
      totalChars += content.length;
      sections.push(`### Context: ${label}\n\`\`\`\n${content}\n\`\`\``);
      expanded.push(label);
    } catch (err) {
      warnings.push(`Could not expand @${token}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!sections.length) return { text: raw, expanded, warnings };
  return {
    text: `${raw}\n\n## Attached Context References\n\n${sections.join("\n\n")}`,
    expanded,
    warnings,
  };
}
