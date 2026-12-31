import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAppSettings, saveAppSettings } from "./store.js";
import type { BrowserActInput, BrowserCallMeta } from "./browser-tool.js";
import { isRunUnattended } from "./approval-service.js";
import { vaultService } from "./vault/vault-service.js";
import { isSecretFieldName } from "./vault/secret-fields.js";
import { parseVaultFillReply } from "./vault/vault-autofill.js";
import { detectChallenge, CHALLENGE_SIGNALS_SCRIPT } from "./vault/challenge-detectors.js";
import { requestHandoff } from "./vault/handoff-service.js";
import { CdpBrowserSession } from "./browser-cdp.js";
import type { PageChallengeSignals, VaultFillPlan, VaultFillResult } from "./vault/vault-types.js";

// Deterministic guard: browser_act fill/type must never be used to enter
// secrets (passwords, OTPs, card data, API keys). Only the vault_fill path may
// touch those fields, and it never exposes values to the model. Field-name
// classification is shared with the vault (isSecretFieldName) so both sides
// agree; this small pattern covers OTP/2FA/bearer terms on selector targets.
const SENSITIVE_NAME_RE = /(?:^|[^a-z0-9])(one[-_ ]?time(?:[-_ ]?code)?|otp|2fa|mfa|totp|bearer)(?:$|[^a-z0-9])/i;

export type ActFieldDescriptor = {
  tag?: string;
  type?: string;
  name?: string;
  id?: string;
  autocomplete?: string;
  placeholder?: string;
  ariaLabel?: string;
  secretAttr?: boolean;
};

export function looksLikeSensitiveField(target: string, descriptor?: ActFieldDescriptor | null): boolean {
  if (target && (isSecretFieldName(String(target)) || SENSITIVE_NAME_RE.test(String(target)))) return true;
  if (!descriptor) return false;
  if (descriptor.secretAttr === true) return true;
  const tag = String(descriptor.tag || "").toLowerCase();
  const type = String(descriptor.type || "").toLowerCase();
  const autocomplete = String(descriptor.autocomplete || "").toLowerCase();
  if (type === "password") return true;
  if (/^(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|cc-name)$/.test(autocomplete)) return true;
  if (SFIELD_CHECK(
    descriptor.name,
    descriptor.id,
    descriptor.placeholder,
    descriptor.ariaLabel
  )) return true;
  if (tag === "input" && (type === "password" || type === "hidden")) return true;
  return false;
}

function SFIELD_CHECK(...values: Array<string | undefined>): boolean {
  return values.some((value) => value && (isSecretFieldName(String(value)) || SENSITIVE_NAME_RE.test(String(value))));
}

export type AgentBrowserActivity = { url: string; timestamp: string; autoFollow: boolean; forceFollow?: boolean; sessionId?: string; scope: "home" | "code" };

// Requests the renderer part executes on the hidden agent webviews (see
// AgentBrowserHost): one webview per browser — persist:browser-home and
// persist:browser-code are fully separate sessions (cookies, storage, cache).
// The agent never touches a window of its own: everything it "sees" is the
// matching built-in Browser tab's session, which can mirror navigations live
// (Watching) or stay put while the agent works invisibly (Headless).
export type BrowserScope = "home" | "code";

export type AgentBrowserOp =
  | { kind: "load"; url: string }
  | { kind: "eval"; js: string }
  | { kind: "back" }
  | { kind: "reload" }
  | { kind: "press"; keyCode: string }
  | { kind: "shot" }
  | { kind: "vault_fill"; plan: VaultFillPlan };

export type AgentBrowserReply =
  | { ok: true; url?: string; title?: string; value?: unknown; dataUrl?: string; width?: number; height?: number }
  | { ok: false; error: string };

export type AgentBrowserRequest = { id: string; scope: BrowserScope } & AgentBrowserOp;
export type AgentBrowserResponse = { id: string; reply: AgentBrowserReply };

type PendingEntry = { resolve: (reply: AgentBrowserReply) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

// Client side of the main→renderer browser bridge. Serializes concurrent
// callers (parallel sessions share the two hidden webviews) and times out
// when the renderer is gone instead of hanging tool calls forever.
class AgentBrowserService {
  private sender: ((msg: AgentBrowserRequest) => void) | null = null;
  private pending = new Map<string, PendingEntry>();
  private queue: Promise<unknown> = Promise.resolve();
  private seq = 0;
  private headless = true;
  private settingsLoaded = false;
  private lastUrls = new Map<BrowserScope, string>();
  private vaultProtectedOrigins = new Map<BrowserScope, Set<string>>();
  private cdpSessions = new Map<string, CdpBrowserSession>();
  onActivity: ((activity: AgentBrowserActivity) => void) | null = null;

  private markVaultProtectedOrigin(scope: BrowserScope, rawOrigin: string | undefined): void {
    if (!rawOrigin) return;
    try {
      const parsed = new URL(rawOrigin);
      if (parsed.protocol !== "https:") return;
      let set = this.vaultProtectedOrigins.get(scope);
      if (!set) {
        set = new Set<string>();
        this.vaultProtectedOrigins.set(scope, set);
      }
      set.add(parsed.origin);
    } catch {
      /* ignore invalid origin */
    }
  }

  private isVaultProtectedPage(scope: BrowserScope): boolean {
    const rawUrl = this.getLastUrl(scope);
    if (!rawUrl) return false;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "https:") return false;
      const origin = parsed.origin;
      if (this.vaultProtectedOrigins.get(scope)?.has(origin)) return true;
      return vaultService.hasEntryForOrigin(origin);
    } catch {
      return false;
    }
  }

  // Last known URL per browser scope: home and code webviews are fully
  // separate sessions, so a fallback/page URL must never leak between them.
  private getLastUrl(scope: BrowserScope): string {
    return this.lastUrls.get(scope) || "";
  }

  private setLastUrl(scope: BrowserScope, url: string): void {
    if (url) this.lastUrls.set(scope, url);
  }

  setSender(sender: ((msg: AgentBrowserRequest) => void) | null) {
    this.sender = sender;
  }

  handleReply(payload: { id: string; reply: AgentBrowserReply }) {
    const entry = this.pending.get(payload?.id);
    if (!entry) return;
    this.pending.delete(payload.id);
    clearTimeout(entry.timer);
    entry.resolve(payload.reply);
  }

  private async ensureSettings(): Promise<void> {
    try {
      const settings = await getAppSettings();
      this.headless = settings.browserHeadless !== false;
    } catch {
      this.headless = true;
    }
  }

  async isHeadless(): Promise<boolean> {
    await this.ensureSettings();
    return this.headless;
  }

  async setHeadless(value: boolean): Promise<boolean> {
    await this.ensureSettings();
    this.headless = value !== false;
    try {
      await saveAppSettings({ browserHeadless: this.headless });
    } catch { /* in-memory fallback */ }
    return this.headless;
  }

  // One in-flight bridge call at a time; concurrent sessions queue instead of
  // interleaving load/eval sequences on the shared webviews.
  // Falls back to headless CDP when no Electron renderer window is mounted
  // (CLI/gateway/scheduler) OR when `appSettings.browserCdpUrl` is configured.
  private async requestViaCdp(op: AgentBrowserOp, scope: BrowserScope, cdpUrl?: string): Promise<AgentBrowserReply> {
    const key = `${scope}:${cdpUrl || "auto"}`;
    let session = this.cdpSessions.get(key);
    if (!session) {
      for (const [existingKey, existingSession] of [...this.cdpSessions.entries()]) {
        if (existingKey.startsWith(`${scope}:`)) {
          this.cdpSessions.delete(existingKey);
          void existingSession.close().catch(() => {});
        }
      }
      session = new CdpBrowserSession({ cdpUrl });
      this.cdpSessions.set(key, session);
    }
    try {
      if (op.kind === "load") return await session.load(op.url);
      if (op.kind === "eval") return { ok: true, url: session.currentUrl, value: await session.eval(op.js) };
      if (op.kind === "back") return await session.back();
      if (op.kind === "reload") return await session.reload();
      if (op.kind === "press") { await session.press(op.keyCode); return { ok: true, url: session.currentUrl }; }
      if (op.kind === "shot") return await session.shot();
      return { ok: false, error: `Operation "${op.kind}" requires the desktop app window.` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private request(op: AgentBrowserOp, scope: BrowserScope, timeoutMs = 30000): Promise<AgentBrowserReply> {
    const run = async (): Promise<AgentBrowserReply> => {
      const appSettings = await getAppSettings().catch(() => ({} as { browserCdpUrl?: string }));
      const cdpUrl = appSettings?.browserCdpUrl?.trim() || process.env.NEXUS_BROWSER_CDP_URL?.trim() || undefined;
      const isVaultFill = op.kind === "vault_fill";
      const allowHeadlessAutoCdp = !this.sender && !isVaultFill && process.env.NEXUS_HEADLESS_CDP === "1";
      const useExplicitCdp = Boolean(cdpUrl) && !isVaultFill;
      if (useExplicitCdp || allowHeadlessAutoCdp) {
        return await this.requestViaCdp(op, scope, cdpUrl);
      }
      const sender = this.sender;
      if (!sender) {
        throw new Error(
          isVaultFill
            ? 'Operation "vault_fill" requires the desktop app window.'
            : "Agent browser is not available (app window not ready yet)."
        );
      }
      const id = `ab-${Date.now().toString(36)}-${this.seq++}`;
      return new Promise<AgentBrowserReply>((resolve, reject) => {
        const entry = {} as PendingEntry;
        const timer = setTimeout(() => {
          this.pending.delete(id);
          entry.reject(new Error("Agent browser did not respond in time."));
        }, timeoutMs);
        entry.timer = timer;
        entry.resolve = (reply) => {
          clearTimeout(timer);
          resolve(reply);
        };
        entry.reject = (error) => {
          clearTimeout(timer);
          reject(error);
        };
        this.pending.set(id, entry);
        try {
          sender({ id, scope, ...op });
        } catch (error) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    };
    const chained = this.queue.then(run, run);
    this.queue = chained.then(
      () => undefined,
      () => undefined
    );
    return chained;
  }

  private async evalJs<T>(js: string, scope: BrowserScope): Promise<T> {
    const reply = await this.request({ kind: "eval", js }, scope);
    if (!reply.ok) throw new Error(reply.error || "Page script failed.");
    return reply.value as T;
  }

  // Reports activity for the built-in tab follow banner. autoFollow navigates
  // the visible tab along — only ever true for fresh navigations, never for
  // clicks/fills (re-navigating would wipe the agent's in-page state).
  // sessionId tags the originating run and scope tags the browser, so each
  // sidebar only ever mirrors its own mode + chat — never another's.
  private report(url: string | null, autoFollow: boolean, sessionId: string | undefined, scope: BrowserScope, forceFollow = false) {
    if (!url) return;
    try {
      this.onActivity?.({ url, timestamp: new Date().toISOString(), autoFollow, forceFollow, sessionId, scope });
    } catch { /* listener is best-effort */ }
  }

  private scopeOf(meta?: BrowserCallMeta): BrowserScope {
    return meta?.scope || "code";
  }

  private normalizeUrl(raw: string): string {
    let target = (raw || "").trim();
    if (!target) throw new Error("Empty URL.");
    // The agent webview shares the app session: only http(s) may load —
    // no file://, no custom schemes.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target) && !/^https?:\/\//i.test(target)) {
      throw new Error(`Only http(s) URLs are allowed in the agent browser (got "${target.slice(0, 80)}").`);
    }
    if (!/^https?:\/\//i.test(target)) target = `http://${target}`;
    return new URL(target).toString();
  }

  private static readonly RESOLVE_FN = [
    "function __resolve(target){",
    "if(!target) throw new Error('No target given. Snapshot first, then use a ref like e3.');",
    "var el=null;",
    "try{el=document.querySelector('[data-nexus-ref=\"'+target+'\"]');}catch(e){el=null;}",
    "if(el) return el;",
    "try{el=document.querySelector(target);}catch(e){el=null;}",
    "if(el) return el;",
    "var needle=String(target).trim().toLowerCase();",
    "var cands=Array.prototype.slice.call(document.querySelectorAll('a,button,input,select,textarea,[role]'));",
    "for(var i=0;i<cands.length;i++){var c=cands[i];",
    "var label=((c.innerText||'')+' '+(c.getAttribute('aria-label')||'')+' '+(c.getAttribute('value')||'')+' '+(c.getAttribute('placeholder')||'')).trim().toLowerCase();",
    "if(label&&label.indexOf(needle)!==-1) return c;}",
    "throw new Error('No element matches \"'+target+'\". Snapshot first and use a ref (e.g. e3).');",
    "}",
  ].join("\n");

  private static readonly SNAPSHOT_SCRIPT = [
    "(function(){",
    "var els=Array.prototype.slice.call(document.querySelectorAll('a[href],button,input,select,textarea,[role=\"button\"],[role=\"link\"],[role=\"textbox\"],[role=\"checkbox\"],[role=\"radio\"],[role=\"switch\"],[role=\"tab\"],[role=\"menuitem\"],[tabindex]'));",
    "var out=[];var n=0;",
    "for(var i=0;i<els.length;i++){var el=els[i];",
    "var r=el.getBoundingClientRect();var tag=el.tagName;",
    "if(tag!=='INPUT'&&tag!=='SELECT'&&tag!=='TEXTAREA'&&(r.width===0||r.height===0)) continue;",
    "var vis='visible';try{vis=getComputedStyle(el).visibility;}catch(e){/* element detached or invalid styling; treat as default visible */}",
    "if(vis==='hidden') continue;",
    "n++;var ref='e'+n;el.setAttribute('data-nexus-ref',ref);",
    "var isField=(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT');",
    "var rawVal=isField?'':(el.getAttribute('value')||'');",
    "var text=((el.innerText||'')+' '+(el.getAttribute('aria-label')||'')+' '+(el.getAttribute('placeholder')||'')+' '+rawVal+' '+(el.getAttribute('alt')||'')).replace(/\\s+/g,' ').trim().slice(0,80);",
    "var item={ref:ref,tag:tag.toLowerCase(),text:text};",
    "var t=(el.getAttribute('type')||'').toLowerCase();if(t)item.type=t;",
    "var role=el.getAttribute('role')||'';if(role)item.role=role;",
    "if(tag==='A')item.href=(el.getAttribute('href')||'').slice(0,120);",
    "out.push(item);if(out.length>=100)break;}",
    "return{url:location.href,title:document.title||'No title',count:out.length,elements:out};",
    "})()",
  ].join("\n");

  // Chromium does not serialize page-side throw messages across
  // executeJavaScript (generic "Script failed to execute" only), so page
  // scripts catch and return {ok:false,error} — this rethrows with the real
  // message ("No element matches e999…", "No option matches …"). Anything
  // without ok:false passes through untouched.
  private static pageTry(body: string): string {
    return `(function(){try{${body}}catch(e){return{ok:false,error:String((e&&e.message)||e)};}})()`;
  }

  private static unwrap<T>(res: T, what: string): T {
    if (res && typeof res === "object" && (res as { ok?: unknown }).ok === false) {
      throw new Error(String((res as { error?: unknown }).error || `${what} failed in the page.`));
    }
    return res;
  }

  private formatSnapshot(snap: { url: string; title: string; count: number; elements: Array<{ ref: string; tag: string; type?: string; role?: string; text: string; href?: string }> }): string {
    const head = `Snapshot of ${snap.url} — "${snap.title}" (${snap.count} interactive element${snap.count === 1 ? "" : "s"}):`;
    if (!snap.elements.length) return `${head}\n(no interactive elements — use text to read the page)`;
    const rows = snap.elements.slice(0, 40).map((e) => {
      const kind = e.role || (e.type ? `${e.tag}[${e.type}]` : e.tag);
      const extra = e.href ? ` -> ${e.href}` : "";
      return `[${e.ref}] ${kind} "${e.text}"${extra}`;
    });
    const more = snap.count > 40 ? `\n…${snap.count - 40} more (refine with text or a narrower page)` : "";
    return `${head}\n${rows.join("\n")}${more}\nRefs expire after navigation or DOM changes — snapshot again if a ref goes missing.`;
  }

  private async snapshotNow(scope: BrowserScope): Promise<string> {
    const snap = AgentBrowserService.unwrap(
      await this.evalJs<{ url: string; title: string; count: number; elements: Array<{ ref: string; tag: string; type?: string; role?: string; text: string; href?: string }> }>(
        AgentBrowserService.pageTry(`return (${AgentBrowserService.SNAPSHOT_SCRIPT});`),
        scope
      ),
      "snapshot"
    );
    return vaultService.redactSecrets(this.formatSnapshot(snap));
  }

  // Inspect the resolved target's metadata (never its value) before letting
  // browser_act fill/type into it. Returns null when the target cannot resolve
  // yet so the normal fill error path stays intact.
  private async describeActTarget(scope: BrowserScope, target: string): Promise<ActFieldDescriptor | null> {
    const script = `${AgentBrowserService.RESOLVE_FN}\n${AgentBrowserService.pageTry(
      `var el=__resolve(${JSON.stringify(target)});` +
        `var secretAttr=false;try{secretAttr=el.getAttribute('data-nexus-secret')==='1'||!!(el.closest&&el.closest('[data-nexus-secret="1"]'));}catch(e){}` +
        `return{tag:String(el.tagName||''),type:String(el.getAttribute('type')||''),name:String(el.getAttribute('name')||''),id:String(el.getAttribute('id')||''),autocomplete:String(el.getAttribute('autocomplete')||''),placeholder:String(el.getAttribute('placeholder')||''),ariaLabel:String(el.getAttribute('aria-label')||''),secretAttr:secretAttr};`
    )}`;
    try {
      const res = await this.evalJs<ActFieldDescriptor & { ok?: boolean }>(script, scope);
      if (!res || (res as { ok?: boolean }).ok === false) return null;
      return res;
    } catch {
      return null;
    }
  }

  private async assertSafeActTarget(scope: BrowserScope, target: string, action: "fill" | "type"): Promise<void> {
    if (looksLikeSensitiveField(target)) {
      throw new Error(
        `${action} refused: that target looks like a sensitive field (password/OTP/card/token/secret). Use vault_list_entries + vault_fill so the vault fills it without exposing the value to the model.`
      );
    }
    const descriptor = await this.describeActTarget(scope, target);
    if (descriptor && looksLikeSensitiveField("", descriptor)) {
      throw new Error(
        `${action} refused: that field is sensitive (${descriptor.type || descriptor.name || descriptor.autocomplete || "protected field"}). Use vault_list_entries + vault_fill instead; never handle secret values directly.`
      );
    }
  }

  async currentPage(meta?: BrowserCallMeta): Promise<{ url: string; origin: string; secure: boolean; title: string; reachable: boolean }> {
    const scope = this.scopeOf(meta);
    try {
      const res = await this.evalJs<{ url?: string; title?: string }>(
        AgentBrowserService.pageTry(`return{url:String(location.href||''),title:String(document.title||'')};`),
        scope
      );
      const unwrapped = AgentBrowserService.unwrap(res, "page-info");
      const url = String(unwrapped?.url || "");
      let origin = "";
      let secure = false;
      try {
        const parsed = new URL(url);
        origin = parsed.origin;
        secure = parsed.protocol === "https:";
      } catch { /* about:blank etc. */ }
      return { url, origin, secure, title: String(unwrapped?.title || ""), reachable: Boolean(url) };
    } catch {
      const fallback = this.getLastUrl(scope);
      let origin = "";
      let secure = false;
      try {
        const parsed = new URL(fallback);
        origin = parsed.origin;
        secure = parsed.protocol === "https:";
      } catch { /* no page */ }
      return { url: "", origin, secure, title: "", reachable: false };
    }
  }

  /** Deterministic challenge detection + human takeover gate. */
  async handleChallenge(scope: BrowserScope, meta?: BrowserCallMeta): Promise<string | null> {
    let signals: Partial<PageChallengeSignals> | null = null;
    try {
      signals = await this.evalJs<Partial<PageChallengeSignals>>(CHALLENGE_SIGNALS_SCRIPT, scope);
    } catch {
      return null;
    }
    const detection = detectChallenge(signals);
    if (!detection) return null;
    const pageUrl = String(signals?.url || this.getLastUrl(scope) || "");
    let origin: string | undefined;
    try {
      origin = new URL(pageUrl).origin;
    } catch { /* ignore */ }
    const unattended = Boolean(meta?.sessionId && isRunUnattended(meta.sessionId));
    void vaultService
      .recordAuditEvent({
        action: "handoff",
        outcome: unattended ? "denied" : "info",
        origin,
        sessionId: meta?.sessionId,
        detail: `${detection.kind}${unattended ? " (unattended)" : ""}`,
      })
      .catch(() => {});
    const result = await requestHandoff({
      sessionId: meta?.sessionId,
      scope,
      kind: detection.kind,
      label: detection.label,
      detail: detection.detail,
      origin,
      url: pageUrl,
      unattended,
    });
    if (result.status === "needs_human") {
      return `needs_human: ${detection.label} detected (${detection.kind}). Human verification is required before continuing. ${result.message}`;
    }
    if (result.status === "completed") {
      let after: Partial<PageChallengeSignals> | null = null;
      try {
        after = await this.evalJs<Partial<PageChallengeSignals>>(CHALLENGE_SIGNALS_SCRIPT, scope);
      } catch { /* probe is best effort */ }
      const still = detectChallenge(after);
      if (still) {
        return `Human takeover was marked done, but ${still.label} still appears on the page. Ask the user to finish it or call browser_handoff again.`;
      }
      return `Human takeover completed (${detection.label}). Continue the task from the current browser state.`;
    }
    if (result.status === "timeout") {
      return `needs_human: ${detection.label} — human takeover timed out. Report that the user must complete this verification.`;
    }
    return `${detection.label}: human takeover was cancelled. Do not retry the blocked step; report what you were doing.`;
  }

  async vaultFill(plan: VaultFillPlan, meta?: BrowserCallMeta): Promise<VaultFillResult> {
    await this.ensureSettings();
    const scope = this.scopeOf(meta);
    let reply: AgentBrowserReply;
    try {
      reply = await this.request({ kind: "vault_fill", plan }, scope, 30000);
    } catch (error) {
      return { ok: false, code: "script_error", filled: [], error: error instanceof Error ? error.message : "Autofill bridge failed." };
    }
    if (!reply.ok) {
      return { ok: false, code: "script_error", filled: [], error: reply.error || "Autofill bridge failed." };
    }
    const result = parseVaultFillReply((reply as { value?: unknown }).value);
    if (result.ok) {
      this.markVaultProtectedOrigin(scope, plan.origin);
      this.markVaultProtectedOrigin(scope, result.origin);
      const url = result.url || this.getLastUrl(scope) || "";
      if (url) {
        try {
          this.setLastUrl(scope, url);
          this.report(url, !this.headless && Boolean(meta?.openInBrowser), meta?.sessionId, scope);
        } catch { /* reporting is best effort */ }
      }
    }
    return result;
  }

  // Lightweight visit: loads the URL in the agent webview (activity + follow
  // banner included) without extracting a report. When headless and not
  // explicitly opening in the visible pane, skip loading into the shared
  // browser queue so web_search mirrors never stall real browser_inspect calls.
  async visit(rawUrl: string, meta?: BrowserCallMeta): Promise<string> {
    await this.ensureSettings();
    const scope = this.scopeOf(meta);
    const targetUrl = this.normalizeUrl(rawUrl);
    this.setLastUrl(scope, targetUrl);
    if (this.headless && !meta?.openInBrowser) {
      return this.getLastUrl(scope);
    }
    this.report(targetUrl, !this.headless, meta?.sessionId, scope);
    try {
      const loaded = await this.request({ kind: "load", url: targetUrl }, scope, 20000);
      if (loaded.ok) {
        this.setLastUrl(scope, loaded.url || targetUrl);
        this.report(this.getLastUrl(scope), !this.headless, meta?.sessionId, scope);
      }
    } catch { /* best effort */ }
    return this.getLastUrl(scope);
  }

  // Rendered page inspection with JavaScript executed (dev-server hydration
  // included — the renderer settles before replying).
  async inspect(rawUrl: string, meta?: BrowserCallMeta): Promise<string> {
    await this.ensureSettings();
    const scope = this.scopeOf(meta);
    const targetUrl = this.normalizeUrl(rawUrl);
    this.setLastUrl(scope, targetUrl);
    this.report(targetUrl, !this.headless, meta?.sessionId, scope);
    const startTime = Date.now();
    const loaded = await this.request({ kind: "load", url: targetUrl }, scope, 20000);
    if (!loaded.ok) throw new Error(loaded.error || `Could not load ${targetUrl}.`);
    this.setLastUrl(scope, loaded.url || targetUrl);
    this.report(this.getLastUrl(scope), !this.headless, meta?.sessionId, scope);
    const challengeGate = await this.handleChallenge(scope, meta);

    const data = AgentBrowserService.unwrap(
      await this.evalJs<{ title: string; headings: string[]; buttons: string[]; links: string[]; inputs: string[]; text: string }>(
        AgentBrowserService.pageTry(`return (function(){
      var textOf=function(el){return(el.innerText||el.textContent||"").trim();};
      var title=document.title||"No title";
      var headings=Array.prototype.slice.call(document.querySelectorAll("h1,h2,h3")).map(function(el){return el.tagName+": "+textOf(el);}).filter(Boolean).slice(0,15);
      var buttons=Array.prototype.slice.call(document.querySelectorAll("button")).map(textOf).filter(Boolean).slice(0,15);
      var links=Array.prototype.slice.call(document.querySelectorAll("a[href]")).map(function(a){var t=textOf(a);var href=a.getAttribute("href")||"";return t&&href.indexOf("javascript:")!==0?t+" -> "+href:"";}).filter(Boolean).slice(0,15);
      var inputs=Array.prototype.slice.call(document.querySelectorAll("input")).map(function(el){return 'input[type="'+(el.getAttribute("type")||"text")+'"] name="'+(el.getAttribute("name")||"")+'" placeholder="'+(el.getAttribute("placeholder")||"")+'"';}).slice(0,10);
      var text=(document.body?document.body.innerText:"").split("\\n").map(function(l){return l.trim();}).filter(Boolean).join("\\n").slice(0,3000);
      return{title:title,headings:headings,buttons:buttons,links:links,inputs:inputs,text:text};})();`),
        scope
      ),
      "inspect"
    );

    const durationMs = Date.now() - startTime;
    let report = `=== Page Inspection (rendered): ${targetUrl} ===\n`;
    report += `Page Title: "${data.title || "No title"}" (${durationMs}ms)\n\n`;
    if (data.headings.length > 0) {
      report += `Headings Structure:\n${data.headings.map((h) => `  • ${h}`).join("\n")}\n\n`;
    }
    if (data.buttons.length > 0) {
      report += `Interactive Buttons:\n${data.buttons.map((b) => `  [Button: "${b}"]`).join("\n")}\n\n`;
    }
    if (data.inputs.length > 0) {
      report += `Form Inputs:\n${data.inputs.map((i) => `  <${i}>`).join("\n")}\n\n`;
    }
    if (data.links.length > 0) {
      report += `Navigation Links:\n${data.links.map((l) => `  • ${l}`).join("\n")}\n\n`;
    }
    report += `Visible Page Text Content (Excerpt):\n----------------------------------------\n${data.text}\n----------------------------------------`;
    if (challengeGate) report += `\n\nHuman verification: ${challengeGate}`;
    return vaultService.redactSecrets(report);
  }

  // Text interaction with the loaded page: snapshot/click/fill/type/press/
  // scroll/navigate/back/reload/text/screenshot. Throws friendly errors; the
  // browser_act tool converts them to model-readable strings (never throws).
  // projectRoot scopes screenshot output (.nexus/browser/); without it shots
  // fall back to the OS temp dir.
  async act(input: BrowserActInput, projectRoot?: string, meta?: BrowserCallMeta): Promise<string> {
    await this.ensureSettings();
    const action = input?.action;
    if (!action) throw new Error("No action given. Use snapshot, click, fill, type, press, scroll, navigate, back, reload, text, or screenshot.");
    if ((action === "click" || action === "fill" || action === "type") && !input.target) {
      throw new Error(`${action} needs a target (snapshot first, then use a ref like e3).`);
    }
    if ((action === "fill" || action === "type") && input.value == null) throw new Error(`${action} needs a value.`);
    if (action === "press" && !(input.key || "").trim()) throw new Error("press needs a key (Enter, Escape, Tab, ArrowUp, …).");
    if (action === "navigate" && !input.url) throw new Error("navigate needs a url.");
    const scope = this.scopeOf(meta);
    if (action === "fill" || action === "type") {
      await this.assertSafeActTarget(scope, String(input.target || ""), action);
    }

    switch (action) {
      case "snapshot": {
        const gate = await this.handleChallenge(scope, meta);
        const snap = await this.snapshotNow(scope);
        return gate ? `${gate}\n${snap}` : snap;
      }
      case "navigate": {
        const targetUrl = this.normalizeUrl(input.url || "");
        this.setLastUrl(scope, targetUrl);
        this.report(this.getLastUrl(scope), !this.headless || Boolean(meta?.openInBrowser), meta?.sessionId, scope, Boolean(meta?.openInBrowser));
        const loaded = await this.request({ kind: "load", url: targetUrl }, scope, 20000);
        if (!loaded.ok) throw new Error(loaded.error || `Could not load ${targetUrl}.`);
        this.setLastUrl(scope, loaded.url || targetUrl);
        this.report(this.getLastUrl(scope), !this.headless || Boolean(meta?.openInBrowser), meta?.sessionId, scope, Boolean(meta?.openInBrowser));
        const gate = await this.handleChallenge(scope, meta);
        const snap = await this.snapshotNow(scope);
        return vaultService.redactSecrets(`Navigated to ${targetUrl}.\n${snap}${gate ? `\n${gate}` : ""}`);
      }
      case "click": {
        const res = AgentBrowserService.unwrap(
          await this.evalJs<{ ok: boolean; error?: string; tag: string; text: string }>(
            `${AgentBrowserService.RESOLVE_FN}\n${AgentBrowserService.pageTry(`var el=__resolve(${JSON.stringify(input.target)});try{el.scrollIntoView({block:'center'});}catch(e){/* scrollIntoView unsupported or blocked */ }el.click();return{ok:true,tag:el.tagName.toLowerCase(),text:(el.innerText||'').trim().slice(0,80)};`)}`
            ,
            scope
          ),
          "click"
        );
        this.report(this.getLastUrl(scope), !this.headless, meta?.sessionId, scope);
        const gate = await this.handleChallenge(scope, meta);
        return vaultService.redactSecrets(`Clicked <${res.tag}> "${res.text}". Snapshot again to see what changed.${gate ? `\n${gate}` : ""}`);
      }
      case "fill": {
        const res = AgentBrowserService.unwrap(
          await this.evalJs<{ ok: boolean; error?: string; tag?: string; selected?: string; checked?: boolean }>(
            `${AgentBrowserService.RESOLVE_FN}\n${AgentBrowserService.pageTry(
              `var el=__resolve(${JSON.stringify(input.target)});var value=${JSON.stringify(input.value)};var tag=el.tagName;` +
                `if(tag==='SELECT'){var opts=el.options;var hit=-1;for(var i=0;i<opts.length;i++){if(opts[i].text===value||opts[i].value===value){hit=i;break;}}` +
                `if(hit===-1)throw new Error('No option matches "'+value+'".');el.selectedIndex=hit;el.dispatchEvent(new Event('change',{bubbles:true}));return{ok:true,selected:opts[hit].text};}` +
                `if(tag==='INPUT'&&(el.type==='checkbox'||el.type==='radio')){var want=/^(true|1|yes|on|check)/i.test(value);if(el.checked!==want)el.click();return{ok:true,checked:el.checked};}` +
                `if(el.isContentEditable){el.focus();el.textContent=value;el.dispatchEvent(new Event('input',{bubbles:true}));return{ok:true};}` +
                `var proto=tag==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;var desc=Object.getOwnPropertyDescriptor(proto,'value');` +
                `el.focus();if(desc&&desc.set)desc.set.call(el,value);else el.value=value;` +
                `el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return{ok:true,tag:tag.toLowerCase()};`
            )}`,
            scope
          ),
          "fill"
        );
        this.report(this.getLastUrl(scope), !this.headless, meta?.sessionId, scope);
        const gate = await this.handleChallenge(scope, meta);
        const suffix = gate ? `\n${gate}` : "";
        if (res.selected != null) return vaultService.redactSecrets(`Selected "${res.selected}".${suffix}`);
        if (res.checked != null) return vaultService.redactSecrets(`Checkbox is now ${res.checked ? "checked" : "unchecked"}.${suffix}`);
        return vaultService.redactSecrets(`Filled <${res.tag || "field"}>.${suffix}`);
      }
      case "type": {
        AgentBrowserService.unwrap(
          await this.evalJs<{ ok: boolean; error?: string }>(
            `${AgentBrowserService.RESOLVE_FN}\n${AgentBrowserService.pageTry(
              `var el=__resolve(${JSON.stringify(input.target)});el.focus();var ok=false;` +
                `try{ok=document.execCommand('insertText',false,${JSON.stringify(input.value)});}catch(e){ok=false;}` +
                `if(!ok&&'value' in el){el.value=(el.value||'')+${JSON.stringify(input.value)};el.dispatchEvent(new Event('input',{bubbles:true}));}` +
                `return{ok:true};`
            )}`,
            scope
          ),
          "type"
        );
        this.report(this.getLastUrl(scope), !this.headless, meta?.sessionId, scope);
        const gate = await this.handleChallenge(scope, meta);
        return `Typed into the field (appended).${gate ? `\n${gate}` : ""}`;
      }
      case "press": {
        const key = (input.key || "").trim();
        const alias: Record<string, string> = {
          enter: "Enter", return: "Enter", esc: "Escape", escape: "Escape",
          space: "Space", tab: "Tab", up: "Up", down: "Down", left: "Left", right: "Right",
          backspace: "Backspace", delete: "Delete", home: "Home", end: "End",
          pageup: "PageUp", pagedown: "PageDown",
        };
        const keyCode = alias[key.toLowerCase()] || (/^f\d{1,2}$/i.test(key) ? key.toUpperCase() : key);
        const pressed = await this.request({ kind: "press", keyCode }, scope);
        if (!pressed.ok) throw new Error(pressed.error || "Key press failed.");
        this.report(this.getLastUrl(scope), !this.headless, meta?.sessionId, scope);
        const gate = await this.handleChallenge(scope, meta);
        return `Pressed ${keyCode}. Snapshot again to see what changed.${gate ? `\n${gate}` : ""}`;
      }
      case "scroll": {
        const direction = input.direction || "down";
        if (input.target) {
          AgentBrowserService.unwrap(
            await this.evalJs<{ ok: boolean; error?: string }>(
              `${AgentBrowserService.RESOLVE_FN}\n${AgentBrowserService.pageTry(`var el=__resolve(${JSON.stringify(input.target)});try{el.scrollIntoView({block:'center'});}catch(e){/* scrollIntoView unsupported or blocked */ }return{ok:true};`)}`,
              scope
            ),
            "scroll"
          );
          return "Scrolled to the element.";
        }
        const dy = direction === "top" ? "top" : direction === "bottom" ? "bottom" : direction === "up" ? -600 : 600;
        await this.evalJs<{ ok: boolean; y: number }>(
          AgentBrowserService.pageTry(
            `(function(){if(${JSON.stringify(dy)}==='top'){window.scrollTo(0,0);}else if(${JSON.stringify(dy)}==='bottom'){window.scrollTo(0,document.body?document.body.scrollHeight:0);}else{window.scrollBy(0,${typeof dy === "number" ? dy : 600});}return{ok:true,y:window.scrollY};})()`
          ),
          scope
        );
        return `Scrolled ${direction}.`;
      }
      case "back": {
        const went = await this.request({ kind: "back" }, scope, 15000);
        if (!went.ok) throw new Error(went.error || "Could not go back.");
        this.report(this.getLastUrl(scope), !this.headless, meta?.sessionId, scope);
        const gate = await this.handleChallenge(scope, meta);
        return `Went back. Snapshot again to see the page.${gate ? `\n${gate}` : ""}`;
      }
      case "reload": {
        const reloaded = await this.request({ kind: "reload" }, scope, 20000);
        if (!reloaded.ok) throw new Error(reloaded.error || "Could not reload.");
        this.report(this.getLastUrl(scope), !this.headless, meta?.sessionId, scope);
        const gate = await this.handleChallenge(scope, meta);
        return `Reloaded. Snapshot again to see the page.${gate ? `\n${gate}` : ""}`;
      }
      case "text": {
        const gate = await this.handleChallenge(scope, meta);
        const res = AgentBrowserService.unwrap(
          await this.evalJs<{ text: string }>(
            AgentBrowserService.pageTry(`return{text:(document.body?document.body.innerText:'').slice(0,4000)};`),
            scope
          ),
          "text"
        );
        const safeText = vaultService.redactSecrets(res.text);
        return `Rendered text of ${this.getLastUrl(scope) || "the page"}:\n----------------------------------------\n${safeText}\n----------------------------------------${gate ? `\n${gate}` : ""}`;
      }
      case "screenshot": {
        const challengeGate = await this.handleChallenge(scope, meta);
        const vaultProtected = this.isVaultProtectedPage(scope);
        // Mask all input/textarea/contenteditable/vault-filled text before
        // capturing pixels so saved credentials (or typed secrets) can never
        // appear in a shot.
        const maskCss =
          'input,textarea,[contenteditable="true"],[data-nexus-secret="1"]{-webkit-text-security:disc !important;}' +
          (vaultProtected
            ? 'select{color:transparent !important;text-shadow:none !important;}'
            : 'select[data-nexus-secret="1"],select[data-nexus-vault-filled="1"]{color:transparent !important;text-shadow:none !important;}');
        const MASK_SCRIPT = `(function(){try{var s=document.getElementById('__nexus_shot_mask');if(!s){s=document.createElement('style');s.id='__nexus_shot_mask';s.textContent=${JSON.stringify(maskCss)};document.documentElement.appendChild(s);}return true;}catch(e){return false;}})()`;
        const UNMASK_SCRIPT = `(function(){try{var s=document.getElementById('__nexus_shot_mask');if(s&&s.parentNode)s.parentNode.removeChild(s);return true;}catch(e){return false;}})()`;
        let masked = false;
        try {
          await this.evalJs(MASK_SCRIPT, scope).then(() => { masked = true; }).catch(() => { masked = false; });
          const shot = await this.request({ kind: "shot" }, scope, 20000);
          if (!shot.ok) throw new Error(shot.error || "Screenshot failed.");
          if (!shot.dataUrl) throw new Error("Screenshot came back empty.");
          const base64 = shot.dataUrl.includes(",") ? shot.dataUrl.split(",")[1] : shot.dataUrl;
          const shotDir = projectRoot ? path.join(path.resolve(projectRoot), ".nexus", "browser") : path.join(os.tmpdir(), "nexus-browser");
          const file = `${vaultProtected ? "vault-shot" : "shot"}-${Date.now().toString(36)}.png`;
          await fs.mkdir(shotDir, { recursive: true });
          await fs.writeFile(path.join(shotDir, file), Buffer.from(base64, "base64"));
          const where = projectRoot ? `.nexus/browser/${file}` : path.join(shotDir, file);
          const dims = shot.width && shot.height ? ` (${shot.width}x${shot.height})` : "";
          // P1 vision-lite: pixels go to the user (Browser tab Watching mode),
          // structure goes to the agent in the same return so it can verify
          // without seeing the image.
          let context = "";
          try {
            const res = await this.evalJs<{ text: string; title: string }>(
              AgentBrowserService.pageTry(`return{title:document.title||'',text:(document.body?document.body.innerText:'').slice(0,1500)};`),
              scope
            );
            const unwrapped = AgentBrowserService.unwrap(res, "screenshot-context");
            if (unwrapped?.text) context = `\nPage: "${vaultService.redactSecrets(unwrapped.title || this.getLastUrl(scope) || "")}"\nRendered text excerpt:\n${vaultService.redactSecrets(unwrapped.text)}`;
          } catch { /* screenshot still succeeds without context */ }
          const vaultNote = vaultProtected
            ? "\nVault-protected screenshot: viewable by the user only (refused in view_image so saved credentials never enter visual model context)."
            : "";
          return vaultService.redactSecrets(
            `Screenshot saved to ${where}${dims} (open it in the Browser tab / file preview to verify pixels).` +
              `${vaultNote}` +
              `${context}\nNote: use snapshot/text for element-level checks; treat the text excerpt above as the agent-visible state at screenshot time.` +
              `${challengeGate ? `\n${challengeGate}` : ""}`
          );
        } finally {
          if (masked) {
            try { await this.evalJs(UNMASK_SCRIPT, scope); } catch { /* best effort */ }
          }
        }
      }
      default:
        throw new Error(`Unknown browser action "${action}". Use snapshot, click, fill, type, press, scroll, navigate, back, reload, text, or screenshot.`);
    }
  }

  destroy(): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Agent browser is shutting down."));
    }
    this.pending.clear();
    for (const session of this.cdpSessions.values()) {
      void session.close().catch(() => {});
    }
    this.cdpSessions.clear();
    this.sender = null;
  }
}

export const agentBrowserService = new AgentBrowserService();



