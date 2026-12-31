import { tool } from "./agentcore/tools.js";
import { z } from "zod";
import { decodeHtmlEntities } from "./html-text.js";
import { assertPublicHttpUrl } from "./net-guard.js";
import { vaultService } from "./vault/vault-service.js";

function cleanHtmlToText(html: string): string {
  // Strip script and style blocks
  let text = html.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "");
  text = text.replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "");
  // Replace tags with space or newline
  text = text.replace(/<(?:p|div|h[1-6]|li|tr)[^>]*>/gi, "\n");
  text = text.replace(/<br\s*[\/]?>/gi, "\n");
  text = text.replace(/<[^>]+>/g, " ");
  // Decode HTML entities (named + numeric, shared superset)
  text = decodeHtmlEntities(text);
  // Collapse whitespace
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

function extractHeadingsAndControls(html: string) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim() : "No title";

  const headings: string[] = [];
  const headingRegex = /<(h[1-3])[^>]*>([\s\S]*?)<\/\1>/gi;
  let hMatch: RegExpExecArray | null;
  while ((hMatch = headingRegex.exec(html)) !== null && headings.length < 15) {
    const text = hMatch[2].replace(/<[^>]+>/g, "").trim();
    if (text) headings.push(`${hMatch[1].toUpperCase()}: ${text}`);
  }

  const buttons: string[] = [];
  const buttonRegex = /<button[^>]*>([\s\S]*?)<\/button>/gi;
  let bMatch: RegExpExecArray | null;
  while ((bMatch = buttonRegex.exec(html)) !== null && buttons.length < 15) {
    const text = bMatch[1].replace(/<[^>]+>/g, "").trim();
    if (text) buttons.push(text);
  }

  const links: string[] = [];
  const linkRegex = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let lMatch: RegExpExecArray | null;
  while ((lMatch = linkRegex.exec(html)) !== null && links.length < 15) {
    const href = lMatch[1];
    const text = lMatch[2].replace(/<[^>]+>/g, "").trim();
    if (text && !href.startsWith("javascript:")) links.push(`${text} -> ${href}`);
  }

  const inputs: string[] = [];
  const inputRegex = /<input\s+[^>]*>/gi;
  let iMatch: RegExpExecArray | null;
  while ((iMatch = inputRegex.exec(html)) !== null && inputs.length < 10) {
    const tag = iMatch[0];
    const nameMatch = tag.match(/name=["']([^"']+)["']/i);
    const typeMatch = tag.match(/type=["']([^"']+)["']/i);
    const placeholderMatch = tag.match(/placeholder=["']([^"']+)["']/i);
    inputs.push(`input[type="${typeMatch ? typeMatch[1] : "text"}"] name="${nameMatch ? nameMatch[1] : ""}" placeholder="${placeholderMatch ? placeholderMatch[1] : ""}"`);
  }

  return { title, headings, buttons, links, inputs };
}

export type RenderedInspect = (url: string) => Promise<string>;

// Text-interaction actions the agent can perform in its own Chromium window
// (snapshot refs like e3 ground clicks/fills — the Playwright-CLI pattern).
export type BrowserActAction =
  | "snapshot"
  | "click"
  | "fill"
  | "type"
  | "press"
  | "scroll"
  | "navigate"
  | "back"
  | "reload"
  | "text"
  | "screenshot";

export type BrowserActInput = {
  action: BrowserActAction;
  /** Ref (e3), CSS selector, or visible text of the target element. */
  target?: string;
  /** Text for fill/type. */
  value?: string;
  /** URL for navigate. */
  url?: string;
  /** Open the built-in Browser pane and follow this navigation immediately. */
  openInBrowser?: boolean;
  /** Key name for press (Enter, Escape, Tab, ArrowUp, …). */
  key?: string;
  /** Scroll direction. */
  direction?: "up" | "down" | "top" | "bottom";
  /** Optional batch of up to 10 sequential actions to execute in a single turn. */
  steps?: Array<Omit<BrowserActInput, "steps">>;
};

export type AgentBrowser = {
  inspect: RenderedInspect;
  act: (input: BrowserActInput) => Promise<string>;
};

// Origin tagging so visible agent tabs only mirror their OWN session's run.
// Parallel sessions share the hidden actor webviews (one per mode), but each
// sidebar filters activity by sessionId and ignores foreign runs.
export type BrowserCallMeta = {
  sessionId?: string;
  /** Which browser the run belongs to: home runs use the home partition. */
  scope?: "home" | "code";
  /** Explicit user intent to surface this navigation even in headless mode. */
  openInBrowser?: boolean;
};

export function createBrowserTools(_projectRoot?: string, opts?: { renderedInspect?: RenderedInspect; agentBrowser?: AgentBrowser; beforeRead?: (toolName: string) => string | null }) {
  const renderedInspect = opts?.renderedInspect ?? opts?.agentBrowser?.inspect;
  // fetch follows redirects transparently, which would let a loopback URL
  // 302-hop straight to an external host. Redirects are handled manually and
  // every hop re-checked against the same policy.
  const MAX_REDIRECTS = 5;

  const isLoopbackHostname = (rawHost: string): boolean => {
    const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  };

  const fetchWithRedirectControl = async (targetUrl: string, init: RequestInit): Promise<Response> => {
    const initial = new URL(targetUrl);
    const initialIsLoopback = isLoopbackHostname(initial.hostname);
    let current = initial;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isLoopbackHostname(current.hostname)) {
        await assertPublicHttpUrl(current.toString());
      } else if (hop > 0 && !initialIsLoopback) {
        throw new Error("Redirect from a public host to a loopback address is refused.");
      }
      const headers = new Headers(init.headers);
      if (current.origin !== initial.origin) {
        headers.delete("authorization");
        headers.delete("cookie");
      }
      const response = await fetch(current.toString(), { ...init, headers, redirect: "manual" });
      const status = response.status;
      if (status < 300 || status >= 400) return response;
      const location = response.headers.get("location");
      if (!location) return response;
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return response;
      }
      await response.body?.cancel().catch(() => {});
      current = next;
    }
    throw new Error(`Too many redirects (>${MAX_REDIRECTS}) following ${targetUrl}`);
  };

  const normalizeUrl = (raw: string) => {
    let target = raw.trim();
    if (!target.startsWith("http://") && !target.startsWith("https://")) {
      target = `http://${target}`;
    }
    return new URL(target).toString();
  };

  const browserInspectTool = tool(
    async ({ url }: { url: string }) => {
      const guard = opts?.beforeRead?.("browser_inspect");
      if (guard) return guard;
      // Validate URL target before touching Chromium or Node fetch so rendered
      // browser inspection cannot bypass SSRF checks toward link-local/LAN IPs.
      let safeUrl: string;
      try {
        safeUrl = normalizeUrl(url);
        const parsed = new URL(safeUrl);
        if (!isLoopbackHostname(parsed.hostname)) {
          await assertPublicHttpUrl(safeUrl);
        }
      } catch (err: any) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/Could not resolve/i.test(msg)) {
          return `Failed to inspect ${url}: ${msg}`;
        }
        return `URL blocked: ${msg}`;
      }
      // Prefer the rendered agent window (real Chromium with JS) when one is
      // wired in; fall back to plain fetch if it fails or isn't available
      // (e.g. tests, which never pass a renderer).
      if (renderedInspect) {
        try {
          return await renderedInspect(safeUrl);
        } catch {
          // fall through to fetch below
        }
      }
      try {
        const targetUrl = safeUrl;

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);
        try {
          const startTime = Date.now();
          const response = await fetchWithRedirectControl(targetUrl, {
            signal: controller.signal,
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 Nexus/1.0",
              Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
          });

          const durationMs = Date.now() - startTime;
          const contentType = response.headers.get("content-type") || "";
          const rawBody = (await response.text()).slice(0, 2_000_000);

          if (contentType.includes("application/json")) {
            return vaultService.redactSecrets(`[HTTP ${response.status} ${response.statusText} (${durationMs}ms)]\nContent-Type: ${contentType}\n\nJSON Body:\n${rawBody.slice(0, 4000)}`);
          }

          const { title, headings, buttons, links, inputs } = extractHeadingsAndControls(rawBody);
          const textContent = cleanHtmlToText(rawBody).slice(0, 3000);

          let report = `=== Page Inspection: ${targetUrl} ===\n`;
          report += `Status: ${response.status} ${response.statusText} (${durationMs}ms)\n`;
          report += `Page Title: "${title}"\n\n`;

          if (headings.length > 0) {
            report += `Headings Structure:\n${headings.map((h) => `  • ${h}`).join("\n")}\n\n`;
          }
          if (buttons.length > 0) {
            report += `Interactive Buttons:\n${buttons.map((b) => `  [Button: "${b}"]`).join("\n")}\n\n`;
          }
          if (inputs.length > 0) {
            report += `Form Inputs:\n${inputs.map((i) => `  <${i}>`).join("\n")}\n\n`;
          }
          if (links.length > 0) {
            report += `Navigation Links:\n${links.map((l) => `  • ${l}`).join("\n")}\n\n`;
          }

          report += `Visible Page Text Content (Excerpt):\n----------------------------------------\n${textContent}\n----------------------------------------`;
          return vaultService.redactSecrets(report);
        } finally {
          clearTimeout(timeoutId);
        }
      } catch (error: any) {
        if (error.name === "AbortError") {
          return `Failed to inspect ${url}: Request timed out after 10 seconds. Verify the server is running on that port.`;
        }
        return vaultService.redactSecrets(`Failed to inspect ${url}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    {
      name: "browser_inspect",
      description: "Inspects a local or remote web page (e.g. 'http://localhost:3000' or 'http://127.0.0.1:5173'). Extracts page title, headings, interactive buttons, form inputs, links, and readable text to verify UI state and web apps.",
      schema: z.object({
        url: z.string().describe("The URL to inspect (e.g. 'http://localhost:3000', 'http://127.0.0.1:8080/api/health')"),
      }),
    }
  );

  const browserFetchApiTool = tool(
    async ({ url, method = "GET", headers = {}, body }: { url: string; method?: string; headers?: Record<string, string>; body?: string }) => {
      const guard = opts?.beforeRead?.("browser_fetch_api");
      if (guard) return guard;
      const requested = (method || "GET").toUpperCase();
      // Network policy: browser-side fetches are READ-ONLY (GET/HEAD), mirroring
      // the shell rule that ordinary reads run without approval while network
      // writes require one. Shell mutations go through command approval;
      // out-of-band mutation fetches from a tool are refused.
      if (requested !== "GET" && requested !== "HEAD") {
        return `API Request to ${url} refused: only GET/HEAD are allowed from the browser API tool. HTTP writes must go through the terminal command with user approval.`;
      }
      try {
        const targetUrl = normalizeUrl(url);

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);
        try {
          const startTime = Date.now();
          const response = await fetchWithRedirectControl(targetUrl, {
            method: requested,
            headers: {
              "User-Agent": "Nexus-Agent/1.0",
              ...headers,
            },
            body: body && requested !== "GET" && requested !== "HEAD" ? body : undefined,
            signal: controller.signal,
          });

          const durationMs = Date.now() - startTime;
          const resText = (await response.text()).slice(0, 2_000_000);

          return vaultService.redactSecrets(
            `[HTTP ${response.status} ${response.statusText} (${durationMs}ms)]\nHeaders: ${JSON.stringify(Object.fromEntries(response.headers.entries()), null, 2)}\n\nResponse Body:\n${resText.slice(0, 4000)}`
          );
        } finally {
          clearTimeout(timeoutId);
        }
      } catch (error: any) {
        return vaultService.redactSecrets(`API Request to ${url} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    {
      name: "browser_fetch_api",
      description: "Sends a read-only HTTP request (GET/HEAD) to test web APIs, backend endpoints, or healthchecks, returning response status, latency, headers, and body. For POST/PUT/DELETE/PATCH requests use the terminal command instead.",
      schema: z.object({
        url: z.string().describe("API endpoint URL to request"),
        method: z.enum(["GET", "HEAD"]).default("GET").describe("HTTP method (read-only: GET or HEAD; mutations go through the terminal)"),
        headers: z.record(z.string(), z.string()).optional().describe("Optional request headers"),
        body: z.string().optional().describe("Not used for GET/HEAD requests"),
      }),
    }
  );

  // Appended last: existing callers index [inspect, fetch] positionally.
  const extraTools = [];
  if (opts?.agentBrowser) {
    const agentBrowser = opts.agentBrowser;
    extraTools.push(
      tool(
        async (input: BrowserActInput) => {
          const runOne = async (step: BrowserActInput): Promise<string> => {
            const action = String(step?.action || "").trim().toLowerCase();
            if (action === "navigate") {
              const rawUrl = String(step?.url || "").trim();
              if (!rawUrl) return "Browser action failed: navigate requires a URL.";
              let targetUrl: string;
              let parsed: URL;
              try {
                targetUrl = normalizeUrl(rawUrl);
                parsed = new URL(targetUrl);
              } catch {
                return `Browser action failed: invalid URL "${rawUrl}".`;
              }
              if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                return `Browser action failed: unsupported protocol "${parsed.protocol}". Only http(s) URLs are allowed.`;
              }
              if (!isLoopbackHostname(parsed.hostname)) {
                try {
                  await assertPublicHttpUrl(targetUrl);
                } catch (err) {
                  return `Browser action failed: ${err instanceof Error ? err.message : String(err)}`;
                }
              }
              step = { ...step, url: targetUrl };
            }
            if (action === "navigate" || action === "text") {
              const guard = opts?.beforeRead?.("browser_act");
              if (guard) return guard;
            }
            try {
              return await agentBrowser.act(step);
            } catch (error: any) {
              return `Browser action failed: ${error instanceof Error ? error.message : String(error)}`;
            }
          };

          if (Array.isArray(input.steps) && input.steps.length > 0) {
            const first = input.steps[0];
            const hasTopLevelParams =
              input.url !== undefined ||
              input.target !== undefined ||
              input.value !== undefined ||
              input.key !== undefined ||
              input.direction !== undefined;
            const topDiffersFromFirst =
              Boolean(input.action) &&
              (hasTopLevelParams || String(input.action).toLowerCase() !== String(first?.action || "").toLowerCase());
            const queue: BrowserActInput[] = topDiffersFromFirst
              ? [{ action: input.action, target: input.target, value: input.value, url: input.url, openInBrowser: input.openInBrowser, key: input.key, direction: input.direction }, ...input.steps.slice(0, 9)]
              : input.steps.slice(0, 10);
            const results: string[] = [];
            for (let i = 0; i < queue.length; i++) {
              const out = await runOne(queue[i]);
              results.push(`[Step ${i + 1}: ${queue[i].action}] ${out}`);
              if (out.startsWith("Browser action failed:") || out.includes("needs_human")) break;
            }
            return results.join("\n\n");
          }
          return await runOne(input);
        },
        {
          name: "browser_act",
          description:
            "Drives the built-in browser (or headless CDP fallback when no window is attached). Workflow: snapshot first to get element refs (e3, e7…), then click/fill/type against refs. Supports single actions OR a `steps` array (up to 10 sequential actions in one turn). Actions: snapshot, click, fill, type, press, scroll, navigate, back, reload, text, screenshot. Set openInBrowser=true when the user asked to see a running project. Refs expire after navigation or DOM changes.",
          schema: z.object({
            action: z
              .enum(["snapshot", "click", "fill", "type", "press", "scroll", "navigate", "back", "reload", "text", "screenshot"])
              .describe("The interaction to perform (or first step when steps is provided)"),
            target: z.string().optional().describe("Element ref (e3), CSS selector, or visible text for click/fill/type/scroll"),
            value: z.string().optional().describe("Text for fill/type"),
            url: z.string().optional().describe("URL for navigate"),
            openInBrowser: z.boolean().optional().describe("Open/follow this page in the built-in Browser pane, even when headless mode is on; use when the user asks to see a running local app."),
            key: z.string().optional().describe("Key name for press (Enter, Escape, Tab, ArrowUp, ArrowDown, ArrowLeft, ArrowRight)"),
            direction: z.enum(["up", "down", "top", "bottom"]).optional().describe("Scroll direction"),
            steps: z.array(z.object({
              action: z.enum(["snapshot", "click", "fill", "type", "press", "scroll", "navigate", "back", "reload", "text", "screenshot"]),
              target: z.string().optional(),
              value: z.string().optional(),
              url: z.string().optional(),
              openInBrowser: z.boolean().optional(),
              key: z.string().optional(),
              direction: z.enum(["up", "down", "top", "bottom"]).optional(),
            })).max(10).optional().describe("Optional batch of up to 10 sequential browser actions to run in a single turn (stops on error or needs_human)."),
          }),
        }
      )
    );
  }

  return [browserInspectTool, browserFetchApiTool, ...extraTools];
}
