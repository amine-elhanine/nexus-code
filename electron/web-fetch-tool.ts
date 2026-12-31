// Clean, SSRF-guarded URL reader returning structured Markdown for LLM consumption.
// Keeps full Playwright/webview rendering (`browser_inspect` / `browser_act`) for
// interactive or JS-heavy SPAs while giving research runs a fast, low-noise reader.
import { z } from "zod";
import { tool, type AgentTool } from "./agentcore/tools.js";
import { decodeHtmlEntities } from "./html-text.js";
import { assertPublicHttpUrl } from "./net-guard.js";

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MARKDOWN_CHARS = 12_000;
const FETCH_CACHE_TTL_MS = 5 * 60_000;
const FETCH_CACHE_MAX = 80;
const fetchResultCache = new Map<string, { expiresAt: number; output: string }>();

export function clearWebFetchCacheForTesting(): void {
  fetchResultCache.clear();
}

function isLoopbackHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function stripNoiseBlocks(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "")
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, "")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, "")
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, "")
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, "")
    .replace(/<aside\b[^>]*>[\s\S]*?<\/aside>/gi, "");
}

function stripTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, " "))
    .replace(/[ \t]+/g, " ")
    .trim();
}

/**
 * Converts HTML into clean, concise Markdown suitable for LLM research extraction,
 * stripping navigation chrome, scripts, styles, and excessive whitespace.
 */
export function htmlToCleanMarkdown(html: string): { title: string; markdown: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]) : "";

  let region = stripNoiseBlocks(html);
  // Prefer primary semantic container (<article> or <main>) when substantial.
  const articleMatch = region.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  const mainMatch = region.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const focused = articleMatch?.[1] || mainMatch?.[1] || "";
  if (stripTags(focused).length >= 300) {
    region = focused;
  }

  let md = region;
  // Preformatted code blocks first so internal whitespace/newlines survive.
  md = md.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
    return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : "";
  });
  md = md.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    return code ? `\`${code}\`` : "";
  });
  // Headings h1..h6
  md = md.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level, inner) => {
    const text = stripTags(inner);
    return text ? `\n\n${"#".repeat(Number(level))} ${text}\n\n` : "";
  });
  // Links
  md = md.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => {
    const label = stripTags(inner);
    const cleanHref = String(href || "").trim();
    if (!label) return "";
    if (!cleanHref || /^(?:javascript|data|vbscript):/i.test(cleanHref) || cleanHref.startsWith("#")) {
      return label;
    }
    return `[${label}](${cleanHref})`;
  });
  // Blockquotes, list items, breaks, horizontal rules, table cells/rows, paragraphs
  md = md.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner) => {
    const text = stripTags(inner);
    return text ? `\n\n> ${text}\n\n` : "";
  });
  md = md.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => {
    const text = stripTags(inner);
    return text ? `\n- ${text}` : "";
  });
  md = md.replace(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi, (_m, inner) => {
    const cell = stripTags(inner).replace(/\|/g, "\\|");
    return `| ${cell} `;
  });
  md = md.replace(/<\/tr>/gi, "|\n");
  md = md.replace(/<hr\b[^>]*\/?>/gi, "\n\n---\n\n");
  md = md.replace(/<br\s*\/?>/gi, "\n");
  md = md.replace(/<\/?(?:p|div|section|header|ul|ol|table|thead|tbody|dl|dt|dd)\b[^>]*>/gi, "\n\n");

  md = md.replace(/<[^>]+>/g, "");
  md = decodeHtmlEntities(md);

  const lines = md
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t]+/g, " ").trimEnd());

  const collapsed: string[] = [];
  let blankStreak = 0;
  for (const line of lines) {
    if (!line.trim()) {
      blankStreak++;
      if (blankStreak <= 1 && collapsed.length > 0) collapsed.push("");
    } else {
      blankStreak = 0;
      collapsed.push(line.trim());
    }
  }
  const clean = collapsed.join("\n").trim();
  return { title, markdown: clean };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<{ text: string; truncatedBytes: boolean }> {
  if (!response.body) {
    const raw = await response.text();
    const truncatedBytes = Buffer.byteLength(raw, "utf8") > maxBytes;
    return { text: truncatedBytes ? Buffer.from(raw, "utf8").subarray(0, maxBytes).toString("utf8") : raw, truncatedBytes };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncatedBytes = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const keep = maxBytes - total;
        if (keep > 0) chunks.push(value.subarray(0, keep));
        total = maxBytes;
        truncatedBytes = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try { await reader.cancel().catch(() => {}); } catch { /* ignore */ }
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return { text: Buffer.concat(chunks, total).toString("utf8"), truncatedBytes };
}

export function createWebFetchTool(opts?: {
  beforeRead?: (toolName: string) => string | null;
  assertUrl?: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
}): AgentTool {
  const assertUrl = opts?.assertUrl ?? assertPublicHttpUrl;
  const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
  return tool(
    async ({ url, maxChars }: { url: string; maxChars?: number }) => {
      const guard = opts?.beforeRead?.("fetch_url");
      if (guard) return guard;

      let current: URL;
      try {
        const raw = String(url || "").trim();
        const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
        current = new URL(normalized);
      } catch {
        return `Invalid URL: "${url}". Provide a valid http:// or https:// URL.`;
      }

      const cap = Math.min(Math.max(maxChars ?? MAX_MARKDOWN_CHARS, 500), 24_000);
      const initialLoopback = isLoopbackHostname(current.hostname);
      const cacheKey = `${current.toString()}::${cap}`;
      if (!initialLoopback) {
        const cached = fetchResultCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
          return cached.output;
        }
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

      try {
        const initialOrigin = current.origin;
        let response: Response | null = null;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
          if (!isLoopbackHostname(current.hostname)) {
            await assertUrl(current.toString());
          } else if (hop > 0 && !initialLoopback) {
            throw new Error("Redirect from a public host to a loopback address is refused.");
          }
          const headers: Record<string, string> = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 Nexus/1.0",
            Accept: "text/html,application/xhtml+xml,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.5",
          };
          if (current.origin !== initialOrigin) {
            delete (headers as any).authorization;
            delete (headers as any).cookie;
          }
          const res = await fetchImpl(current.toString(), {
            method: "GET",
            headers,
            redirect: "manual",
            signal: controller.signal,
          });
          if (res.status < 300 || res.status >= 400) {
            response = res;
            break;
          }
          const loc = res.headers.get("location");
          if (!loc) {
            response = res;
            break;
          }
          await res.body?.cancel().catch(() => {});
          current = new URL(loc, current);
          if (hop === MAX_REDIRECTS) {
            throw new Error(`Too many redirects (>${MAX_REDIRECTS}) following ${url}`);
          }
        }
        if (!response) return `Failed to fetch ${url}: empty response.`;
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return `HTTP ${response.status} ${response.statusText} fetching ${current.toString()}. If this page requires interactive auth or JS, use browser_inspect.`;
        }

        const contentType = (response.headers.get("content-type") || "").toLowerCase();
        const { text: rawText, truncatedBytes } = await readBoundedText(response, MAX_RESPONSE_BYTES);

        let headerTitle = "";
        let bodyText = "";
        if (contentType.includes("text/html") || contentType.includes("application/xhtml") || (!contentType && /<html|<body|<article/i.test(rawText.slice(0, 1000)))) {
          const parsed = htmlToCleanMarkdown(rawText);
          headerTitle = parsed.title;
          bodyText = parsed.markdown;
          if (!bodyText || bodyText.length < 80) {
            bodyText = `${bodyText ? `${bodyText}\n\n` : ""}[Page returned minimal static text — it may be JS-rendered; use browser_inspect("${current.toString()}") if full rendered DOM is needed.]`;
          }
        } else if (contentType.includes("application/json")) {
          bodyText = `\`\`\`json\n${rawText.trim()}\n\`\`\``;
        } else {
          bodyText = rawText.trim();
        }

        const sliced = bodyText.length > cap ? `${bodyText.slice(0, cap)}\n\n[Truncated at ${cap} characters${truncatedBytes ? " (response capped at 2MB)" : ""}]` : bodyText;
        const lines = [
          `URL: ${current.toString()}`,
          ...(headerTitle ? [`Title: ${headerTitle}`] : []),
          `Content-Type: ${contentType || "unknown"}`,
          "",
          sliced || "(empty content)",
        ];
        const output = lines.join("\n");
        if (!initialLoopback && !isLoopbackHostname(current.hostname)) {
          if (fetchResultCache.size >= FETCH_CACHE_MAX) {
            const oldest = fetchResultCache.keys().next().value;
            if (oldest) fetchResultCache.delete(oldest);
          }
          fetchResultCache.set(cacheKey, { expiresAt: Date.now() + FETCH_CACHE_TTL_MS, output });
        }
        return output;
      } catch (error: any) {
        if (error?.name === "AbortError") {
          return `Failed to fetch ${url}: timed out after ${Math.round(FETCH_TIMEOUT_MS / 1000)}s.`;
        }
        return `Failed to fetch ${url}: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        clearTimeout(timeoutId);
      }
    },
    {
      name: "fetch_url",
      description:
        "Fetch a web page, documentation article, JSON endpoint, or raw text URL and convert HTML directly into clean Markdown (strips scripts, nav/footer chrome, and ads). Faster and cleaner than browser_inspect for reading articles/docs; use browser_inspect only for live localhost apps or JS-rendered pages.",
      schema: z.object({
        url: z.string().min(1).max(2_048).describe("The public http(s) or localhost URL to fetch and read"),
        maxChars: z.number().int().min(500).max(24_000).optional().describe("Optional output character limit (default 12000)"),
      }),
    }
  );
}
