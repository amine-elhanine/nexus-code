// Headless Chrome DevTools Protocol (CDP) browser client (Phase 7).
// Enables Nexus CLI, gateway daemon, and scheduler daemon to drive browser
// tools without an Electron renderer <webview>, AND lets desktop users attach
// to their everyday Chrome/Edge profile via `browserCdpUrl` (`/browser connect`).
// Zero new dependencies: uses Node 24 global WebSocket + fetch.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MinimalWebSocket } from "./gateway/discord-adapter.js";

export type CdpKeyDescriptor = {
  key: string;
  code?: string;
  text?: string;
  windowsVirtualKeyCode?: number;
};

export function mapCdpKey(rawKey: string): CdpKeyDescriptor {
  const key = String(rawKey || "");
  switch (key) {
    case "Enter":
    case "Return":
      return { key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 };
    case "Tab":
      return { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 };
    case "Escape":
    case "Esc":
      return { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
    case "Backspace":
      return { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 };
    case "Delete":
      return { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 };
    case "Space":
    case " ":
      return { key: " ", code: "Space", text: " ", windowsVirtualKeyCode: 32 };
    case "Up":
    case "ArrowUp":
      return { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 };
    case "Down":
    case "ArrowDown":
      return { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 };
    case "Left":
    case "ArrowLeft":
      return { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 };
    case "Right":
    case "ArrowRight":
      return { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 };
    case "Home":
      return { key: "Home", code: "Home", windowsVirtualKeyCode: 36 };
    case "End":
      return { key: "End", code: "End", windowsVirtualKeyCode: 35 };
    case "PageUp":
      return { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 };
    case "PageDown":
      return { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 };
    default:
      if (key.length === 1) {
        return { key, text: key, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0) };
      }
      return { key };
  }
}

export type CdpFetchResponse = {
  ok?: boolean;
  status?: number;
  json?: () => Promise<unknown>;
};

export type CdpFetch = (url: string, init?: { method?: string }) => Promise<CdpFetchResponse>;

export type CdpSessionOptions = {
  /** Existing CDP HTTP endpoint, e.g. http://127.0.0.1:9222. If omitted, launches local headless Chrome. */
  cdpUrl?: string;
  chromePath?: string;
  fetchImpl?: CdpFetch;
  webSocketFactory?: (url: string) => MinimalWebSocket;
  spawnImpl?: typeof spawn;
  timeoutMs?: number;
};

export function findChromeBinary(): string | null {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      ]
    : process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/snap/bin/chromium",
        ];
  return candidates.find((p) => existsSync(p)) || null;
}

export class CdpBrowserSession {
  private readonly cdpUrlOverride?: string;
  private readonly chromePath?: string;
  private readonly fetchImpl: CdpFetch;
  private readonly wsFactory: (url: string) => MinimalWebSocket;
  private readonly spawnImpl: typeof spawn;
  private readonly timeoutMs: number;
  private proc: ChildProcess | null = null;
  private userDataDir: string | null = null;
  private httpBase: string | null = null;
  private ws: MinimalWebSocket | null = null;
  private seq = 0;
  private pending = new Map<number, { resolve: (val: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private eventWaiters = new Map<string, Set<() => void>>();
  private lastUrl = "";

  constructor(options: CdpSessionOptions = {}) {
    this.cdpUrlOverride = options.cdpUrl?.trim().replace(/\/+$/, "") || undefined;
    this.chromePath = options.chromePath;
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as CdpFetch);
    this.wsFactory = options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as MinimalWebSocket);
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  get currentUrl(): string {
    return this.lastUrl;
  }

  async ensureConnected(): Promise<void> {
    if (this.ws && this.ws.readyState === 1) return;
    const base = this.cdpUrlOverride || (await this.launchChrome());
    this.httpBase = base;
    const targets = (await (await this.fetchImpl(`${base}/json/list`, { method: "GET" })).json?.()) as Array<{ type?: string; webSocketDebuggerUrl?: string; url?: string }> | null;
    let target = Array.isArray(targets) ? targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) : undefined;
    if (!target) {
      const created = (await (await this.fetchImpl(`${base}/json/new?about:blank`, { method: "PUT" })).json?.()) as { webSocketDebuggerUrl?: string; url?: string } | null;
      if (created?.webSocketDebuggerUrl) target = created;
    }
    if (!target?.webSocketDebuggerUrl) {
      throw new Error(`CDP endpoint at ${base} exposed no debuggable page target.`);
    }
    const ws = this.wsFactory(target.webSocketDebuggerUrl);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket open timed out.")), 10_000);
      timer.unref?.();
      if (ws.readyState === 1) {
        clearTimeout(timer);
        resolve();
      } else {
        ws.addEventListener("open", () => { clearTimeout(timer); resolve(); });
        ws.addEventListener("error", (err: any) => { clearTimeout(timer); reject(new Error(String(err?.message || "CDP WS error"))); });
      }
      ws.addEventListener("message", (event: { data?: unknown }) => {
        try {
          const msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data ?? ""));
          if (typeof msg.id === "number") {
            const p = this.pending.get(msg.id);
            if (!p) return;
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error(msg.error.message || "CDP command failed"));
            else p.resolve(msg.result);
          } else if (typeof msg.method === "string") {
            const waiters = this.eventWaiters.get(msg.method);
            if (waiters) {
              this.eventWaiters.delete(msg.method);
              for (const wake of waiters) wake();
            }
          }
        } catch { /* ignore malformed CDP event */ }
      });
      ws.addEventListener("close", () => {
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error("CDP connection closed."));
          this.pending.delete(id);
        }
        this.ws = null;
      });
    });
    await this.send("Page.enable").catch(() => undefined);
    await this.send("Runtime.enable").catch(() => undefined);
  }

  private waitForEvent(method: string, timeoutMs = 5_000): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.eventWaiters.get(method)?.delete(wake);
        resolve(ok);
      };
      const wake = () => done(true);
      let set = this.eventWaiters.get(method);
      if (!set) {
        set = new Set();
        this.eventWaiters.set(method, set);
      }
      set.add(wake);
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
    });
  }

  private async launchChrome(): Promise<string> {
    if (this.httpBase && this.proc && this.proc.exitCode === null && !this.proc.killed) return this.httpBase;
    const bin = this.chromePath || findChromeBinary();
    if (!bin) {
      throw new Error("No Chrome/Edge/Chromium binary found for headless browsing. Install Chrome or set browserCdpUrl in Settings.");
    }
    const port = 9222 + Math.floor(Math.random() * 600);
    if (!this.userDataDir) {
      this.userDataDir = mkdtempSync(path.join(os.tmpdir(), "nexus-cdp-"));
    }
    const proc = this.spawnImpl(bin, [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${this.userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "about:blank",
    ], { stdio: "ignore", windowsHide: true });
    this.proc = proc;
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const res = await this.fetchImpl(`${base}/json/version`, { method: "GET" });
        if (res?.ok !== false && (!res?.status || res.status < 400)) return base;
      } catch { /* still booting */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    await this.close();
    throw new Error("Headless Chromium failed to expose CDP endpoint in time.");
  }

  async send(method: string, params?: Record<string, unknown>): Promise<any> {
    await this.ensureConnected();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${this.timeoutMs}ms.`));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws!.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async load(url: string): Promise<{ ok: true; url: string; title?: string }> {
    const loadWait = this.waitForEvent("Page.loadEventFired", 5_000);
    await this.send("Page.navigate", { url });
    this.lastUrl = url;
    await loadWait;
    await new Promise((r) => setTimeout(r, 150));
    const title = await this.eval<string>("document.title").catch(() => "");
    const actualUrl = await this.eval<string>("location.href").catch(() => url);
    this.lastUrl = actualUrl || url;
    return { ok: true, url: this.lastUrl, title };
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || res.exceptionDetails.exception?.description || "CDP script exception");
    }
    return res?.result?.value as T;
  }

  async back(): Promise<{ ok: true; url: string }> {
    await this.eval("history.back()");
    await new Promise((r) => setTimeout(r, 200));
    const actualUrl = await this.eval<string>("location.href").catch(() => this.lastUrl);
    this.lastUrl = actualUrl || this.lastUrl;
    return { ok: true, url: this.lastUrl };
  }

  async reload(): Promise<{ ok: true; url: string }> {
    await this.send("Page.reload", {});
    await new Promise((r) => setTimeout(r, 200));
    return { ok: true, url: this.lastUrl };
  }

  async press(keyCode: string): Promise<{ ok: true }> {
    const desc = mapCdpKey(keyCode);
    await this.send("Input.dispatchKeyEvent", {
      type: desc.text ? "keyDown" : "rawKeyDown",
      key: desc.key,
      ...(desc.code ? { code: desc.code } : {}),
      ...(desc.text ? { text: desc.text } : {}),
      ...(desc.windowsVirtualKeyCode ? { windowsVirtualKeyCode: desc.windowsVirtualKeyCode } : {}),
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: desc.key,
      ...(desc.code ? { code: desc.code } : {}),
      ...(desc.windowsVirtualKeyCode ? { windowsVirtualKeyCode: desc.windowsVirtualKeyCode } : {}),
    });
    return { ok: true };
  }

  async shot(): Promise<{ ok: true; dataUrl: string; url: string }> {
    const res = await this.send("Page.captureScreenshot", { format: "png" });
    return { ok: true, dataUrl: `data:image/png;base64,${res?.data || ""}`, url: this.lastUrl };
  }

  async close(): Promise<void> {
    try { this.ws?.close(1000, "close"); } catch { /* ignore */ }
    this.ws = null;
    this.eventWaiters.clear();
    if (this.proc) {
      const pid = this.proc.pid;
      if (process.platform === "win32" && pid) {
        try {
          spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        } catch { /* ignore */ }
      }
      try { this.proc.kill(); } catch { /* ignore */ }
      this.proc = null;
    }
    if (this.userDataDir) {
      try { rmSync(this.userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
      this.userDataDir = null;
    }
    this.httpBase = null;
  }
}
