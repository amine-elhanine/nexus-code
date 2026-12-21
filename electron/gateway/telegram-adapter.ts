// Telegram Bot API channel adapter — zero dependencies, uses the global fetch
// (Node 24 / Electron) with long polling (getUpdates), so it needs no public
// webhook URL and works behind NAT. Handlers receive messages + inline-button
// callbacks; outbound messages support inline keyboards for approvals.
//
// Injectable fetch + poll timings keep this unit-testable without network.

import type {
  ChannelAdapter,
  ChannelHandlers,
  IncomingChannelCallback,
  IncomingChannelMessage,
  OutgoingChannelMessage,
  OutgoingKeyboardButton,
} from "./types.js";

export type TelegramFetchResponse = {
  ok?: boolean;
  status?: number;
  json?: () => Promise<unknown>;
};

export type TelegramFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<TelegramFetchResponse>;

export type TelegramAdapterOptions = {
  id: string;
  token: string;
  apiBase?: string;
  fetchImpl?: TelegramFetch;
  /** getUpdates long-poll timeout in seconds (default 25). */
  pollTimeoutSec?: number;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  logger?: (message: string) => void;
};

const DEFAULT_API_BASE = "https://api.telegram.org";
const MAX_CALLBACK_DATA_BYTES = 64;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toKeyboard(keyboard?: OutgoingKeyboardButton[][]): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } | undefined {
  if (!keyboard || keyboard.length === 0) return undefined;
  const rows = keyboard
    .filter((row) => Array.isArray(row) && row.length > 0)
    .map((row) => row.map((button) => {
      const data = String(button.data ?? "");
      if (Buffer.byteLength(data, "utf8") > MAX_CALLBACK_DATA_BYTES) {
        throw new Error(`Telegram callback_data exceeds ${MAX_CALLBACK_DATA_BYTES} bytes.`);
      }
      return { text: String(button.label ?? ""), callback_data: data };
    }));
  return rows.length ? { inline_keyboard: rows } : undefined;
}

function parseReplyTo(value?: string): number | undefined {
  if (!value) return undefined;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : undefined;
}

export class TelegramAdapter implements ChannelAdapter {
  readonly id: string;
  readonly kind = "telegram";
  private readonly token: string;
  private readonly apiBase: string;
  private readonly fetchImpl: TelegramFetch;
  private readonly pollTimeoutSec: number;
  private readonly initialRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly logger?: (message: string) => void;
  private handlers: ChannelHandlers | null = null;
  private stopController: AbortController | null = null;
  private pollPromise: Promise<void> | null = null;
  private running = false;
  private offset = 0;
  private retryDelayMs: number;
  private _botUsername?: string;
  private _lastError?: string;

  constructor(options: TelegramAdapterOptions) {
    this.id = String(options.id || "").trim();
    if (!this.id) throw new Error("Telegram adapter requires a channel id.");
    this.token = String(options.token || "").trim();
    if (!this.token) throw new Error("Telegram adapter requires a bot token.");
    this.apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as TelegramFetch);
    if (!this.fetchImpl) throw new Error("No fetch implementation available for the Telegram adapter.");
    const rawPollTimeout = options.pollTimeoutSec === undefined ? 25 : Number(options.pollTimeoutSec);
    this.pollTimeoutSec = Number.isFinite(rawPollTimeout) ? Math.max(0, Math.min(60, rawPollTimeout)) : 25;
    const rawRetry = options.retryDelayMs === undefined ? 2000 : Number(options.retryDelayMs);
    this.initialRetryDelayMs = Number.isFinite(rawRetry) ? Math.max(1, rawRetry) : 2000;
    const rawMaxRetry = options.maxRetryDelayMs === undefined ? 30_000 : Number(options.maxRetryDelayMs);
    this.maxRetryDelayMs = Number.isFinite(rawMaxRetry) ? Math.max(this.initialRetryDelayMs, rawMaxRetry) : 30_000;
    this.retryDelayMs = this.initialRetryDelayMs;
    this.logger = options.logger;
  }

  get botUsername(): string | undefined {
    return this._botUsername;
  }

  get lastError(): string | undefined {
    return this._lastError;
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(handlers: ChannelHandlers): Promise<void> {
    if (this.running) return;
    this.handlers = handlers;
    this.stopController = new AbortController();
    try {
      // Validate the token eagerly so configuration errors surface immediately.
      const me = await this.callApi("getMe", {}, { timeoutMs: 10_000 });
      const username = (me as { result?: { username?: unknown } } | null)?.result?.username;
      this._botUsername = typeof username === "string" ? username : undefined;
    } catch (error) {
      this.stopController?.abort();
      this.stopController = null;
      this._lastError = errorMessage(error);
      throw error;
    }
    this.running = true;
    this._lastError = undefined;
    this.pollPromise = this.pollLoop().catch((error) => {
      this._lastError = errorMessage(error);
      this.logger?.(`[telegram:${this.id}] poll loop stopped: ${errorMessage(error)}`);
    });
  }

  async stop(): Promise<void> {
    const wasRunning = this.running;
    this.running = false;
    this.stopController?.abort();
    this.pollPromise = null;
    this.stopController = null;
    this.handlers = null;
    if (wasRunning) {
      // Let the aborted poll settle (bounded) so tests/daemons observe a clean stop.
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 50);
        timer.unref?.();
      });
    }
  }

  async send(chatId: string, message: OutgoingChannelMessage): Promise<string | undefined> {
    const payload: Record<string, unknown> = {
      chat_id: String(chatId),
      text: String(message.text ?? ""),
    };
    const replyTo = parseReplyTo(message.replyToMessageId);
    if (replyTo !== undefined) payload.reply_to_message_id = replyTo;
    const markup = toKeyboard(message.keyboard);
    if (markup) payload.reply_markup = markup;
    const body = await this.callApi("sendMessage", payload, { timeoutMs: 20_000 });
    const id = (body as { result?: { message_id?: unknown } } | null)?.result?.message_id;
    return id !== undefined && id !== null ? String(id) : undefined;
  }

  async edit(chatId: string, messageId: string, message: OutgoingChannelMessage): Promise<boolean> {
    const numericId = parseReplyTo(messageId);
    if (numericId === undefined) return false;
    const payload: Record<string, unknown> = {
      chat_id: String(chatId),
      message_id: numericId,
      text: String(message.text ?? ""),
    };
    const markup = toKeyboard(message.keyboard);
    if (markup) payload.reply_markup = markup;
    try {
      await this.callApi("editMessageText", payload, { timeoutMs: 20_000 });
      return true;
    } catch (error) {
      if (/message is not modified/i.test(errorMessage(error))) return true;
      this._lastError = errorMessage(error);
      return false;
    }
  }

  async answerCallback(callbackId: string, text?: string): Promise<void> {
    const payload: Record<string, unknown> = { callback_query_id: String(callbackId) };
    if (text) payload.text = String(text).slice(0, 200);
    try {
      await this.callApi("answerCallbackQuery", payload, { timeoutMs: 15_000 });
    } catch (error) {
      this.logger?.(`[telegram:${this.id}] answerCallbackQuery failed: ${errorMessage(error)}`);
    }
  }

  private async callApi(
    method: string,
    payload: Record<string, unknown>,
    options: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    const controller = new AbortController();
    const stopSignal = this.stopController?.signal;
    const onAbort = () => controller.abort();
    if (stopSignal) {
      if (stopSignal.aborted) controller.abort();
      else stopSignal.addEventListener("abort", onAbort, { once: true });
    }
    const timeout = options.timeoutMs
      ? setTimeout(() => controller.abort(), options.timeoutMs)
      : undefined;
    timeout?.unref?.();
    try {
      const response = await this.fetchImpl(`${this.apiBase}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload ?? {}),
        signal: controller.signal,
      });
      let body: unknown = null;
      try {
        body = response?.json ? await response.json() : null;
      } catch {
        body = null;
      }
      const apiOk = (body as { ok?: unknown } | null)?.ok;
      if (response?.ok === false || apiOk === false || (response?.status !== undefined && response.status >= 400)) {
        const description = (body as { description?: unknown } | null)?.description;
        throw new Error(`${method}: ${typeof description === "string" && description ? description : `HTTP ${response?.status ?? "error"}`}`);
      }
      return body;
    } finally {
      if (timeout) clearTimeout(timeout);
      stopSignal?.removeEventListener("abort", onAbort);
    }
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      try {
        const startedAt = Date.now();
        const body = await this.callApi(
          "getUpdates",
          { offset: this.offset, timeout: this.pollTimeoutSec, allowed_updates: ["message", "edited_message", "callback_query"] },
          { timeoutMs: (this.pollTimeoutSec + 15) * 1000 },
        );
        const updates = Array.isArray((body as { result?: unknown } | null)?.result)
          ? ((body as { result: unknown[] }).result)
          : [];
        for (const update of updates) {
          if (!this.running) break;
          await this.handleUpdate(update as Record<string, any>);
        }
        this.retryDelayMs = this.initialRetryDelayMs;
        this._lastError = undefined;
        // A server answering getUpdates instantly (fake/test transports, or a
        // proxy that ignores the long-poll timeout) must never spin the event
        // loop: yield briefly when an empty poll returned faster than 25ms.
        if (updates.length === 0) {
          const elapsed = Date.now() - startedAt;
          if (elapsed < 25) await this.sleep(25 - elapsed);
        }
      } catch (error) {
        if (!this.running) break;
        this._lastError = errorMessage(error);
        this.logger?.(`[telegram:${this.id}] poll failed: ${this._lastError}`);
        await this.sleep(this.retryDelayMs);
        this.retryDelayMs = Math.min(this.retryDelayMs * 2, this.maxRetryDelayMs);
      }
    }
  }

  private async handleUpdate(update: Record<string, any>): Promise<void> {
    const updateId = typeof update?.update_id === "number" ? update.update_id : null;
    if (updateId !== null) this.offset = Math.max(this.offset, updateId + 1);
    const handlers = this.handlers;
    if (!handlers) return;

    if (update?.message || update?.edited_message) {
      const message = update.message ?? update.edited_message;
      const chatId = String(message?.chat?.id ?? "").trim();
      if (!chatId) return;
      const text = typeof message.text === "string"
        ? message.text
        : typeof message.caption === "string"
          ? message.caption
          : "";
      const incoming: IncomingChannelMessage = {
        channelId: this.id,
        chatId,
        userId: message.from?.id !== undefined ? String(message.from.id) : undefined,
        username: typeof message.from?.username === "string" ? message.from.username : undefined,
        text,
        messageId: message.message_id !== undefined ? String(message.message_id) : undefined,
      };
      try {
        await handlers.onMessage(incoming);
      } catch (error) {
        // A handler bug must not tear down the poll loop and drop later updates.
        this.logger?.(`[telegram:${this.id}] message handler failed: ${errorMessage(error)}`);
      }
      return;
    }

    if (update?.callback_query) {
      const query = update.callback_query;
      const callbackId = String(query?.id ?? "");
      const chatId = String(query?.message?.chat?.id ?? "").trim();
      if (!chatId) {
        if (callbackId) await this.answerCallback(callbackId, "This action is no longer available.").catch(() => undefined);
        return;
      }
      const callback: IncomingChannelCallback = {
        channelId: this.id,
        chatId,
        userId: query.from?.id !== undefined ? String(query.from.id) : undefined,
        username: typeof query.from?.username === "string" ? query.from.username : undefined,
        callbackId,
        data: typeof query.data === "string" ? query.data : "",
        messageId: query.message?.message_id !== undefined ? String(query.message.message_id) : undefined,
      };
      if (handlers.onCallback) {
        try {
          await handlers.onCallback(callback);
        } catch (error) {
          this.logger?.(`[telegram:${this.id}] callback handler failed: ${errorMessage(error)}`);
        }
      } else if (callbackId) {
        await this.answerCallback(callbackId).catch(() => undefined);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (!this.running) return resolve();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (timer) clearTimeout(timer);
        this.stopController?.signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => finish();
      timer = setTimeout(finish, Math.max(1, ms));
      timer.unref?.();
      this.stopController?.signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export function createTelegramAdapter(options: TelegramAdapterOptions): TelegramAdapter {
  return new TelegramAdapter(options);
}

/** Validate a bot token via getMe (used by the Settings/Channels "Test" action). */
export async function testTelegramToken(
  token: string,
  options: { apiBase?: string; fetchImpl?: TelegramFetch } = {},
): Promise<{ ok: true; username?: string } | { ok: false; error: string }> {
  const trimmed = String(token || "").trim();
  if (!trimmed) return { ok: false, error: "Bot token is required." };
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as TelegramFetch);
  const apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  timeout.unref?.();
  try {
    const response = await fetchImpl(`${apiBase}/bot${trimmed}/getMe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: controller.signal,
    });
    type MeBody = { ok?: boolean; description?: string; result?: { username?: string } };
    let body: MeBody | null = null;
    try {
      body = ((await response.json?.()) ?? null) as MeBody | null;
    } catch {
      body = null;
    }
    if (response?.ok === false || body?.ok === false || (response?.status !== undefined && response.status >= 400)) {
      return { ok: false, error: body?.description || `HTTP ${response?.status ?? "error"}` };
    }
    return { ok: true, username: body?.result?.username };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    clearTimeout(timeout);
  }
}
