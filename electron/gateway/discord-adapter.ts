// Discord Bot API channel adapter — zero dependencies, uses Node 24 global
// WebSocket (Gateway v10) + fetch (REST v10).
// Supports inbound text + attachments (images, audio, files), outbound chunked
// text, Action Row buttons for approvals/ask_user, multipart file uploads, and
// interaction callback ACKs.

import type {
  ChannelAdapter,
  ChannelHandlers,
  IncomingChannelAttachment,
  IncomingChannelCallback,
  IncomingChannelMessage,
  OutgoingChannelMessage,
  OutgoingKeyboardButton,
} from "./types.js";

export type DiscordFetchResponse = {
  ok?: boolean;
  status?: number;
  headers?: { get?: (name: string) => string | null };
  json?: () => Promise<unknown>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
};

export type DiscordFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string | FormData; signal?: AbortSignal },
) => Promise<DiscordFetchResponse>;

export type MinimalWebSocket = {
  addEventListener: (type: string, listener: (event: any) => void) => void;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  readyState: number;
};

export type DiscordAdapterOptions = {
  id: string;
  token: string;
  apiBase?: string;
  gatewayUrl?: string;
  fetchImpl?: DiscordFetch;
  webSocketFactory?: (url: string) => MinimalWebSocket;
  logger?: (message: string) => void;
};

const DEFAULT_API_BASE = "https://discord.com/api/v10";
const DEFAULT_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
// GUILDS (1) | GUILD_MESSAGES (512) | DIRECT_MESSAGES (4096) | MESSAGE_CONTENT (32768)
const DISCORD_INTENTS = 1 | 512 | 4096 | 32768;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toComponents(keyboard?: OutgoingKeyboardButton[][]): Array<Record<string, unknown>> | undefined {
  if (!keyboard || keyboard.length === 0) return undefined;
  const rows: Array<Record<string, unknown>> = [];
  for (const row of keyboard) {
    if (!Array.isArray(row) || row.length === 0) continue;
    for (let i = 0; i < row.length && rows.length < 5; i += 5) {
      const slice = row.slice(i, i + 5);
      rows.push({
        type: 1, // Action Row
        components: slice.map((button) => ({
          type: 2, // Button
          style: 2, // Secondary
          label: String(button.label ?? "").slice(0, 80),
          custom_id: String(button.data ?? "").slice(0, 100),
        })),
      });
    }
    if (rows.length >= 5) break;
  }
  return rows.length ? rows : undefined;
}

function classifyAttachmentKind(mimeType?: string, filename?: string): IncomingChannelAttachment["kind"] {
  const mime = String(mimeType || "").toLowerCase();
  const name = String(filename || "").toLowerCase();
  if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(name)) return "image";
  if (mime.startsWith("audio/") || /\.(ogg|opus|mp3|wav|m4a|webm)$/i.test(name)) return "audio";
  return "file";
}

export class DiscordAdapter implements ChannelAdapter {
  readonly id: string;
  readonly kind = "discord";
  private readonly token: string;
  private readonly apiBase: string;
  private readonly gatewayUrl: string;
  private readonly fetchImpl: DiscordFetch;
  private readonly wsFactory: (url: string) => MinimalWebSocket;
  private readonly logger?: (message: string) => void;
  private handlers: ChannelHandlers | null = null;
  private ws: MinimalWebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private seq: number | null = null;
  private running = false;
  private botUserId?: string;
  private _botUsername?: string;
  private _lastError?: string;
  private retryDelayMs = 2000;

  constructor(options: DiscordAdapterOptions) {
    this.id = String(options.id || "").trim();
    if (!this.id) throw new Error("Discord adapter requires a channel id.");
    this.token = String(options.token || "").trim();
    if (!this.token) throw new Error("Discord adapter requires a bot token.");
    this.apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
    this.gatewayUrl = options.gatewayUrl || DEFAULT_GATEWAY_URL;
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as DiscordFetch);
    this.wsFactory = options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as MinimalWebSocket);
    this.logger = options.logger;
  }

  get botUsername(): string | undefined { return this._botUsername; }
  get lastError(): string | undefined { return this._lastError; }

  async start(handlers: ChannelHandlers): Promise<void> {
    if (this.running) return;
    this.handlers = handlers;
    try {
      const me = (await this.callApi("GET", "/users/@me")) as { id?: string; username?: string } | null;
      this.botUserId = me?.id;
      this._botUsername = me?.username;
    } catch (error) {
      this._lastError = errorMessage(error);
      throw error;
    }
    this.running = true;
    this._lastError = undefined;
    this.connectGateway();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    try { this.ws?.close(1000, "shutdown"); } catch { /* ignore */ }
    this.ws = null;
    this.handlers = null;
  }

  async send(chatId: string, message: OutgoingChannelMessage): Promise<string | undefined> {
    const payload: Record<string, unknown> = {
      content: String(message.text ?? "").slice(0, 2000),
    };
    const components = toComponents(message.keyboard);
    if (components) payload.components = components;
    if (message.replyToMessageId) {
      payload.message_reference = { message_id: String(message.replyToMessageId), fail_if_not_exists: false };
    }
    if (message.attachments?.length) {
      const form = new FormData();
      form.append("payload_json", JSON.stringify(payload));
      message.attachments.forEach((att, idx) => {
        const blob = new Blob([new Uint8Array(att.buffer)], { type: att.mimeType });
        form.append(`files[${idx}]`, blob, att.filename);
      });
      const res = (await this.callApi("POST", `/channels/${encodeURIComponent(chatId)}/messages`, form)) as { id?: string } | null;
      return res?.id ? String(res.id) : undefined;
    }
    const res = (await this.callApi("POST", `/channels/${encodeURIComponent(chatId)}/messages`, payload)) as { id?: string } | null;
    return res?.id ? String(res.id) : undefined;
  }

  async edit(chatId: string, messageId: string, message: OutgoingChannelMessage): Promise<boolean> {
    const payload: Record<string, unknown> = {
      content: String(message.text ?? "").slice(0, 2000),
    };
    const components = toComponents(message.keyboard);
    if (components) payload.components = components;
    else payload.components = [];
    try {
      await this.callApi("PATCH", `/channels/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`, payload);
      return true;
    } catch (error) {
      this._lastError = errorMessage(error);
      return false;
    }
  }

  async answerCallback(
    callbackId: string,
    text?: string,
    meta?: { interactionId?: string; interactionToken?: string },
  ): Promise<void> {
    const interactionId = meta?.interactionId || callbackId;
    const interactionToken = meta?.interactionToken;
    if (!interactionId || !interactionToken) return;
    try {
      const body = text
        ? { type: 4, data: { content: String(text).slice(0, 200), flags: 64 } }
        : { type: 6 };
      await this.callApi("POST", `/interactions/${encodeURIComponent(interactionId)}/${encodeURIComponent(interactionToken)}/callback`, body);
    } catch (error) {
      this.logger?.(`[discord:${this.id}] answerCallback failed: ${errorMessage(error)}`);
    }
  }

  private async callApi(method: string, route: string, body?: Record<string, unknown> | FormData): Promise<unknown> {
    const headers: Record<string, string> = { authorization: `Bot ${this.token}` };
    let serialized: string | FormData | undefined;
    if (body instanceof FormData) {
      serialized = body;
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      serialized = JSON.stringify(body);
    }
    const res = await this.fetchImpl(`${this.apiBase}${route}`, {
      method,
      headers,
      body: serialized,
    });
    let json: unknown = null;
    try { json = res?.json ? await res.json() : null; } catch { json = null; }
    if (res?.ok === false || (res?.status !== undefined && res.status >= 400)) {
      const msg = (json as { message?: string } | null)?.message || `HTTP ${res?.status ?? "error"}`;
      throw new Error(`Discord ${method} ${route}: ${msg}`);
    }
    return json;
  }

  private connectGateway(): void {
    if (!this.running) return;
    try {
      const ws = this.wsFactory(this.gatewayUrl);
      this.ws = ws;
      ws.addEventListener("message", (event: { data?: unknown }) => {
        try {
          const raw = typeof event.data === "string" ? event.data : String(event.data ?? "");
          const payload = JSON.parse(raw) as { op: number; t?: string | null; s?: number | null; d?: any };
          if (typeof payload.s === "number") this.seq = payload.s;
          void this.handleGatewayPayload(ws, payload);
        } catch (err) {
          this.logger?.(`[discord:${this.id}] gateway parse error: ${errorMessage(err)}`);
        }
      });
      ws.addEventListener("close", () => {
        if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
        if (!this.running) return;
        this.reconnectTimer = setTimeout(() => {
          this.retryDelayMs = Math.min(this.retryDelayMs * 2, 30_000);
          this.connectGateway();
        }, this.retryDelayMs);
        this.reconnectTimer.unref?.();
      });
      ws.addEventListener("error", (err: any) => {
        this._lastError = errorMessage(err?.message || "Discord WebSocket error");
      });
    } catch (err) {
      this._lastError = errorMessage(err);
      if (this.running) {
        this.reconnectTimer = setTimeout(() => {
          this.retryDelayMs = Math.min(this.retryDelayMs * 2, 30_000);
          this.connectGateway();
        }, this.retryDelayMs);
        this.reconnectTimer.unref?.();
      }
    }
  }

  private async handleGatewayPayload(
    ws: MinimalWebSocket,
    payload: { op: number; t?: string | null; s?: number | null; d?: any },
  ): Promise<void> {
    if (payload.op === 1) {
      // Immediate heartbeat request from Discord
      try { ws.send(JSON.stringify({ op: 1, d: this.seq })); } catch { /* ignore */ }
      return;
    }
    if (payload.op === 7) {
      // Reconnect request
      try { ws.close(4000, "reconnect"); } catch { /* ignore */ }
      return;
    }
    if (payload.op === 9) {
      // Invalid Session
      this.seq = null;
      try { ws.close(4000, "invalid session"); } catch { /* ignore */ }
      return;
    }
    if (payload.op === 10) {
      // HELLO
      const interval = Math.max(5_000, Number(payload.d?.heartbeat_interval || 41_250));
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        try { ws.send(JSON.stringify({ op: 1, d: this.seq })); } catch { /* ignore */ }
      }, interval);
      this.heartbeatTimer.unref?.();
      ws.send(JSON.stringify({
        op: 2,
        d: {
          token: this.token,
          intents: DISCORD_INTENTS,
          properties: { os: process.platform, browser: "nexus", device: "nexus" },
        },
      }));
      return;
    }
    if (payload.op !== 0) return;

    if (payload.t === "READY") {
      this.retryDelayMs = 2000;
      this._lastError = undefined;
      if (payload.d?.user?.id) this.botUserId = String(payload.d.user.id);
      if (payload.d?.user?.username) this._botUsername = String(payload.d.user.username);
      return;
    }

    const handlers = this.handlers;
    if (!handlers) return;

    if (payload.t === "MESSAGE_CREATE") {
      const msg = payload.d;
      if (!msg || msg.author?.bot || (this.botUserId && String(msg.author?.id) === this.botUserId)) return;
      const chatId = String(msg.channel_id || "").trim();
      if (!chatId) return;
      const attachments = await this.downloadAttachments(Array.isArray(msg.attachments) ? msg.attachments : []);
      const incoming: IncomingChannelMessage = {
        channelId: this.id,
        chatId,
        userId: msg.author?.id !== undefined ? String(msg.author.id) : undefined,
        username: typeof msg.author?.username === "string" ? msg.author.username : undefined,
        text: String(msg.content || ""),
        messageId: msg.id !== undefined ? String(msg.id) : undefined,
        ...(attachments.length ? { attachments } : {}),
      };
      try {
        await handlers.onMessage(incoming);
      } catch (err) {
        this.logger?.(`[discord:${this.id}] message handler failed: ${errorMessage(err)}`);
      }
      return;
    }

    if (payload.t === "INTERACTION_CREATE" && payload.d?.type === 3) {
      const inter = payload.d;
      const chatId = String(inter.channel_id || inter.message?.channel_id || "").trim();
      if (!chatId || !handlers.onCallback) return;
      const callback: IncomingChannelCallback = {
        channelId: this.id,
        chatId,
        userId: inter.member?.user?.id || inter.user?.id,
        username: inter.member?.user?.username || inter.user?.username,
        callbackId: String(inter.id || ""),
        interactionId: String(inter.id || ""),
        interactionToken: String(inter.token || ""),
        data: String(inter.data?.custom_id || ""),
        messageId: inter.message?.id ? String(inter.message.id) : undefined,
      };
      try {
        await handlers.onCallback(callback);
      } catch (err) {
        this.logger?.(`[discord:${this.id}] callback handler failed: ${errorMessage(err)}`);
      }
    }
  }

  private async downloadAttachments(rawList: any[]): Promise<IncomingChannelAttachment[]> {
    const out: IncomingChannelAttachment[] = [];
    for (const item of rawList.slice(0, 5)) {
      const url = typeof item?.url === "string" ? item.url : "";
      const size = Number(item?.size || 0);
      if (!url || size > MAX_ATTACHMENT_BYTES) continue;
      const filename = typeof item?.filename === "string" ? item.filename : "attachment";
      const mimeType = typeof item?.content_type === "string" ? item.content_type : "application/octet-stream";
      const kind = classifyAttachmentKind(mimeType, filename);
      try {
        const res = await this.fetchImpl(url, { method: "GET" });
        if (res?.ok === false || !res?.arrayBuffer) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > MAX_ATTACHMENT_BYTES) continue;
        out.push({ kind, filename, mimeType, dataBase64: buf.toString("base64"), size: buf.byteLength, url });
      } catch { /* skip unreadable attachment */ }
    }
    return out;
  }
}

export function createDiscordAdapter(options: DiscordAdapterOptions): DiscordAdapter {
  return new DiscordAdapter(options);
}

export async function testDiscordToken(
  token: string,
  options: { apiBase?: string; fetchImpl?: DiscordFetch } = {},
): Promise<{ ok: true; username?: string } | { ok: false; error: string }> {
  const trimmed = String(token || "").trim();
  if (!trimmed) return { ok: false, error: "Discord bot token is required." };
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as DiscordFetch);
  const apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
  try {
    const res = await fetchImpl(`${apiBase}/users/@me`, {
      method: "GET",
      headers: { authorization: `Bot ${trimmed}` },
    });
    const body = (await res?.json?.().catch(() => null)) as { username?: string; message?: string } | null;
    if (res?.ok === false || (res?.status !== undefined && res.status >= 400)) {
      return { ok: false, error: body?.message || `HTTP ${res?.status ?? "error"}` };
    }
    return { ok: true, username: body?.username };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}
