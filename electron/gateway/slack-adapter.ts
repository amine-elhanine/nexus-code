// Slack Socket Mode channel adapter — zero dependencies, uses Node 24 global
// WebSocket + fetch. Requires Bot Token (`xoxb-...`) and App-Level Token
// (`xapp-...` with `connections:write`). Supports inbound text + files,
// Block Kit action buttons for approvals/ask_user, and external file uploads.

import type {
  ChannelAdapter,
  ChannelHandlers,
  IncomingChannelAttachment,
  IncomingChannelCallback,
  IncomingChannelMessage,
  OutgoingChannelMessage,
  OutgoingKeyboardButton,
} from "./types.js";
import type { MinimalWebSocket } from "./discord-adapter.js";

export type SlackFetchResponse = {
  ok?: boolean;
  status?: number;
  json?: () => Promise<unknown>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
};

export type SlackFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array },
) => Promise<SlackFetchResponse>;

export type SlackAdapterOptions = {
  id: string;
  token: string;
  appToken: string;
  apiBase?: string;
  fetchImpl?: SlackFetch;
  webSocketFactory?: (url: string) => MinimalWebSocket;
  logger?: (message: string) => void;
};

const DEFAULT_API_BASE = "https://slack.com/api";
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toBlocks(text: string, keyboard?: OutgoingKeyboardButton[][]): Array<Record<string, unknown>> | undefined {
  if (!keyboard || keyboard.length === 0) return undefined;
  const blocks: Array<Record<string, unknown>> = [
    { type: "section", text: { type: "mrkdwn", text: String(text || " ").slice(0, 3000) } },
  ];
  keyboard.forEach((row, rowIdx) => {
    const valid = row.filter((btn) => btn && btn.label && btn.data);
    if (!valid.length) return;
    blocks.push({
      type: "actions",
      block_id: `nexus_actions_${rowIdx}`,
      elements: valid.slice(0, 5).map((btn, btnIdx) => ({
        type: "button",
        text: { type: "plain_text", text: String(btn.label).slice(0, 75) },
        action_id: `nexus_btn_${rowIdx}_${btnIdx}`,
        value: String(btn.data).slice(0, 2000),
      })),
    });
  });
  return blocks;
}

function classifySlackKind(mimeType?: string, filename?: string): IncomingChannelAttachment["kind"] {
  const mime = String(mimeType || "").toLowerCase();
  const name = String(filename || "").toLowerCase();
  if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(name)) return "image";
  if (mime.startsWith("audio/") || /\.(ogg|opus|mp3|wav|m4a|webm)$/i.test(name)) return "audio";
  return "file";
}

export class SlackAdapter implements ChannelAdapter {
  readonly id: string;
  readonly kind = "slack";
  private readonly token: string;
  private readonly appToken: string;
  private readonly apiBase: string;
  private readonly fetchImpl: SlackFetch;
  private readonly wsFactory: (url: string) => MinimalWebSocket;
  private readonly logger?: (message: string) => void;
  private handlers: ChannelHandlers | null = null;
  private ws: MinimalWebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private botUserId?: string;
  private _botUsername?: string;
  private _lastError?: string;
  private retryDelayMs = 2000;

  constructor(options: SlackAdapterOptions) {
    this.id = String(options.id || "").trim();
    if (!this.id) throw new Error("Slack adapter requires a channel id.");
    this.token = String(options.token || "").trim();
    if (!this.token) throw new Error("Slack adapter requires a bot token (xoxb-...).");
    this.appToken = String(options.appToken || "").trim();
    if (!this.appToken) throw new Error("Slack Socket Mode requires an app-level token (xapp-...).");
    this.apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as SlackFetch);
    this.wsFactory = options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as MinimalWebSocket);
    this.logger = options.logger;
  }

  get botUsername(): string | undefined { return this._botUsername; }
  get lastError(): string | undefined { return this._lastError; }

  async start(handlers: ChannelHandlers): Promise<void> {
    if (this.running) return;
    this.handlers = handlers;
    try {
      const auth = (await this.callApi("auth.test", {}, this.token)) as { user_id?: string; user?: string; bot_id?: string };
      this.botUserId = auth?.user_id;
      this._botUsername = auth?.user;
    } catch (error) {
      this._lastError = errorMessage(error);
      throw error;
    }
    this.running = true;
    this._lastError = undefined;
    await this.connectSocket();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    try { this.ws?.close(1000, "shutdown"); } catch { /* ignore */ }
    this.ws = null;
    this.handlers = null;
  }

  async send(chatId: string, message: OutgoingChannelMessage): Promise<string | undefined> {
    const blocks = toBlocks(message.text, message.keyboard);
    const payload: Record<string, unknown> = {
      channel: String(chatId),
      text: String(message.text ?? ""),
      ...(blocks ? { blocks } : {}),
      ...(message.replyToMessageId ? { thread_ts: message.replyToMessageId } : {}),
    };
    const res = (await this.callApi("chat.postMessage", payload, this.token)) as { ts?: string };
    if (message.attachments?.length) {
      for (const att of message.attachments) {
        try {
          const uploadRes = await this.fetchImpl(`${this.apiBase}/files.getUploadURLExternal`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${this.token}`,
              "content-type": "application/x-www-form-urlencoded; charset=utf-8",
            },
            body: new URLSearchParams({
              filename: att.filename,
              length: String(att.buffer.byteLength),
            }).toString(),
          });
          const uploadInfo = (await uploadRes?.json?.().catch(() => null)) as { ok?: boolean; error?: string; upload_url?: string; file_id?: string } | null;
          if (uploadRes?.ok === false || uploadInfo?.ok === false || (uploadRes?.status !== undefined && uploadRes.status >= 400)) {
            throw new Error(`Slack files.getUploadURLExternal: ${uploadInfo?.error || `HTTP ${uploadRes?.status ?? "error"}`}`);
          }
          if (uploadInfo?.upload_url && uploadInfo?.file_id) {
            await this.fetchImpl(uploadInfo.upload_url, {
              method: "POST",
              headers: { "content-type": att.mimeType || "application/octet-stream" },
              body: new Uint8Array(att.buffer),
            });
            await this.callApi("files.completeUploadExternal", {
              files: [{ id: uploadInfo.file_id, title: att.caption || att.filename }],
              channel_id: String(chatId),
            }, this.token);
          }
        } catch (err) {
          this.logger?.(`[slack:${this.id}] file upload failed: ${errorMessage(err)}`);
        }
      }
    }
    return res?.ts ? String(res.ts) : undefined;
  }

  async edit(chatId: string, messageId: string, message: OutgoingChannelMessage): Promise<boolean> {
    const blocks = toBlocks(message.text, message.keyboard);
    try {
      await this.callApi("chat.update", {
        channel: String(chatId),
        ts: String(messageId),
        text: String(message.text ?? ""),
        ...(blocks ? { blocks } : { blocks: [] }),
      }, this.token);
      return true;
    } catch (err) {
      this._lastError = errorMessage(err);
      return false;
    }
  }

  async answerCallback(_callbackId: string, _text?: string): Promise<void> {
    // Slack Socket Mode acknowledges interactive payloads via envelope_id.
  }

  private async callApi(method: string, body: Record<string, unknown>, bearer: string): Promise<unknown> {
    const res = await this.fetchImpl(`${this.apiBase}/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
    });
    const json = (await res?.json?.().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (res?.ok === false || json?.ok === false || (res?.status !== undefined && res.status >= 400)) {
      throw new Error(`Slack ${method}: ${json?.error || `HTTP ${res?.status ?? "error"}`}`);
    }
    return json;
  }

  private async connectSocket(): Promise<void> {
    if (!this.running) return;
    try {
      const opened = (await this.callApi("apps.connections.open", {}, this.appToken)) as { url?: string };
      if (!this.running) return;
      if (!opened?.url) throw new Error("Slack apps.connections.open did not return a WSS URL.");
      const ws = this.wsFactory(opened.url);
      this.ws = ws;
      ws.addEventListener("message", (event: { data?: unknown }) => {
        try {
          const raw = typeof event.data === "string" ? event.data : String(event.data ?? "");
          const env = JSON.parse(raw) as { envelope_id?: string; type?: string; payload?: any };
          if (env.envelope_id) {
            try { ws.send(JSON.stringify({ envelope_id: env.envelope_id })); } catch { /* ignore */ }
          }
          void this.handleEnvelope(env);
        } catch (err) {
          this.logger?.(`[slack:${this.id}] socket parse error: ${errorMessage(err)}`);
        }
      });
      ws.addEventListener("close", () => {
        if (!this.running) return;
        this.reconnectTimer = setTimeout(() => {
          this.retryDelayMs = Math.min(this.retryDelayMs * 2, 30_000);
          void this.connectSocket();
        }, this.retryDelayMs);
        this.reconnectTimer.unref?.();
      });
      ws.addEventListener("error", (err: any) => {
        this._lastError = errorMessage(err?.message || "Slack Socket Mode error");
      });
      this.retryDelayMs = 2000;
    } catch (err) {
      this._lastError = errorMessage(err);
      if (this.running) {
        this.reconnectTimer = setTimeout(() => {
          this.retryDelayMs = Math.min(this.retryDelayMs * 2, 30_000);
          void this.connectSocket();
        }, this.retryDelayMs);
        this.reconnectTimer.unref?.();
      }
    }
  }

  private async handleEnvelope(env: { envelope_id?: string; type?: string; payload?: any }): Promise<void> {
    if (env.type === "disconnect") {
      try { this.ws?.close(1000, "slack disconnect"); } catch { /* ignore */ }
      return;
    }
    const handlers = this.handlers;
    if (!handlers) return;

    if (env.type === "events_api" && env.payload?.event) {
      const ev = env.payload.event;
      if (ev.type !== "message" || ev.bot_id) return;
      if (ev.subtype && ev.subtype !== "file_share") return;
      if (this.botUserId && ev.user === this.botUserId) return;
      const chatId = String(ev.channel || "").trim();
      if (!chatId) return;
      const attachments = await this.downloadFiles(Array.isArray(ev.files) ? ev.files : []);
      const incoming: IncomingChannelMessage = {
        channelId: this.id,
        chatId,
        userId: typeof ev.user === "string" ? ev.user : undefined,
        text: String(ev.text || ""),
        messageId: typeof ev.ts === "string" ? ev.ts : undefined,
        ...(attachments.length ? { attachments } : {}),
      };
      try {
        await handlers.onMessage(incoming);
      } catch (err) {
        this.logger?.(`[slack:${this.id}] message handler failed: ${errorMessage(err)}`);
      }
      return;
    }

    if (env.type === "interactive" && env.payload?.type === "block_actions" && handlers.onCallback) {
      const action = Array.isArray(env.payload.actions) ? env.payload.actions[0] : null;
      const chatId = String(env.payload.channel?.id || env.payload.container?.channel_id || "").trim();
      if (!action || !chatId) return;
      const callback: IncomingChannelCallback = {
        channelId: this.id,
        chatId,
        userId: env.payload.user?.id,
        username: env.payload.user?.username || env.payload.user?.name,
        callbackId: String(env.envelope_id || env.payload.trigger_id || ""),
        data: String(action.value || ""),
        messageId: env.payload.message?.ts ? String(env.payload.message.ts) : undefined,
      };
      try {
        await handlers.onCallback(callback);
      } catch (err) {
        this.logger?.(`[slack:${this.id}] callback handler failed: ${errorMessage(err)}`);
      }
    }
  }

  private async downloadFiles(files: any[]): Promise<IncomingChannelAttachment[]> {
    const out: IncomingChannelAttachment[] = [];
    for (const file of files.slice(0, 5)) {
      const url = typeof file?.url_private_download === "string" ? file.url_private_download : "";
      const size = Number(file?.size || 0);
      if (!url || size > MAX_ATTACHMENT_BYTES) continue;
      const filename = typeof file?.name === "string" ? file.name : "file";
      const mimeType = typeof file?.mimetype === "string" ? file.mimetype : "application/octet-stream";
      const kind = classifySlackKind(mimeType, filename);
      try {
        const res = await this.fetchImpl(url, {
          method: "GET",
          headers: { authorization: `Bearer ${this.token}` },
        });
        if (res?.ok === false || !res?.arrayBuffer) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > MAX_ATTACHMENT_BYTES) continue;
        out.push({ kind, filename, mimeType, dataBase64: buf.toString("base64"), size: buf.byteLength, url });
      } catch { /* skip unreadable file */ }
    }
    return out;
  }
}

export function createSlackAdapter(options: SlackAdapterOptions): SlackAdapter {
  return new SlackAdapter(options);
}

export async function testSlackToken(
  token: string,
  appToken?: string,
  options: { apiBase?: string; fetchImpl?: SlackFetch } = {},
): Promise<{ ok: true; username?: string } | { ok: false; error: string }> {
  const bot = String(token || "").trim();
  if (!bot) return { ok: false, error: "Slack bot token (xoxb-...) is required." };
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as SlackFetch);
  const apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
  try {
    const res = await fetchImpl(`${apiBase}/auth.test`, {
      method: "POST",
      headers: { authorization: `Bearer ${bot}`, "content-type": "application/json" },
      body: "{}",
    });
    const body = (await res?.json?.().catch(() => null)) as { ok?: boolean; user?: string; error?: string } | null;
    if (res?.ok === false || body?.ok === false) {
      return { ok: false, error: body?.error || `HTTP ${res?.status ?? "error"}` };
    }
    if (appToken?.trim()) {
      const appRes = await fetchImpl(`${apiBase}/apps.connections.open`, {
        method: "POST",
        headers: { authorization: `Bearer ${appToken.trim()}`, "content-type": "application/json" },
        body: "{}",
      });
      const appBody = (await appRes?.json?.().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (appRes?.ok === false || appBody?.ok === false) {
        return { ok: false, error: `App token check failed: ${appBody?.error || `HTTP ${appRes?.status ?? "error"}`}` };
      }
    }
    return { ok: true, username: body?.user };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}
