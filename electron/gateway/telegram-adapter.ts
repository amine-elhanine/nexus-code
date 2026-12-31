// Telegram Bot API channel adapter — zero dependencies, uses the global fetch
// (Node 24 / Electron) with long polling (getUpdates), so it needs no public
// webhook URL and works behind NAT. Handlers receive messages + inline-button
// callbacks; outbound messages support inline keyboards for approvals.
//
// Injectable fetch + poll timings keep this unit-testable without network.

import { createRequire } from "node:module";
import {
  formatTelegramCaption,
  markdownToTelegramHtml,
  splitTelegramMarkdown,
  stripMarkdownToPlain,
  telegramRenderedLength,
  type TelegramTextFormat,
} from "./telegram-format.js";
import type {
  ChannelAdapter,
  ChannelHandlers,
  IncomingChannelAttachment,
  IncomingChannelCallback,
  IncomingChannelMessage,
  OutgoingChannelAttachment,
  OutgoingChannelMessage,
  OutgoingKeyboardButton,
} from "./types.js";

const electronRequire = createRequire(import.meta.url);

/**
 * Resolve the default fetch implementation for Telegram:
 * - Inside Electron (when app is ready), use Chromium's `net.fetch` (native
 *   HTTP/2, OS proxy/TLS stack, far fewer ECONNRESET drops on long polls).
 * - In plain Node (daemons, CLI, unit tests), fall back to `globalThis.fetch`.
 */
function resolveDefaultTelegramFetch(): { fetchImpl: TelegramFetch; isElectronNet: boolean } {
  try {
    const mod = electronRequire("electron") as {
      app?: { isReady?: () => boolean };
      net?: { fetch?: TelegramFetch };
    } | unknown;
    if (
      mod
      && typeof mod === "object"
      && typeof (mod as { net?: { fetch?: unknown } }).net?.fetch === "function"
      && (mod as { app?: { isReady?: () => boolean } }).app?.isReady?.() !== false
    ) {
      const electronNet = (mod as { net: { fetch: TelegramFetch } }).net;
      return {
        fetchImpl: (url, init) => electronNet.fetch(url, init),
        isElectronNet: true,
      };
    }
  } catch {
    /* plain Node fallback */
  }
  return { fetchImpl: globalThis.fetch as unknown as TelegramFetch, isElectronNet: false };
}

export type TelegramFetchResponse = {
  ok?: boolean;
  status?: number;
  json?: () => Promise<unknown>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
};

export type TelegramFetch = (
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string | FormData; signal?: AbortSignal },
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
  if (!(error instanceof Error)) return String(error);
  const base = error.message || error.name || "Error";
  const cause = (error as { cause?: unknown }).cause as
    | { code?: unknown; message?: unknown; errors?: Array<{ code?: unknown; address?: unknown }> }
    | undefined;
  if (cause && /^fetch failed$/i.test(base)) {
    const aggCodes = Array.isArray(cause.errors)
      ? [...new Set(cause.errors.map((e) => String(e?.code || "")).filter(Boolean))].join(", ")
      : "";
    const detail = aggCodes || (cause.code ? String(cause.code) : "") || (cause.message ? String(cause.message) : "");
    if (detail) return `${base} (${detail})`;
  }
  return base;
}

type TelegramApiError = Error & {
  status?: number;
  retryAfterSec?: number;
};

function makeTelegramApiError(message: string, status?: number, retryAfterSec?: number): TelegramApiError {
  const err = new Error(message) as TelegramApiError;
  if (status !== undefined) err.status = status;
  if (retryAfterSec !== undefined && Number.isFinite(retryAfterSec) && retryAfterSec >= 0) {
    err.retryAfterSec = retryAfterSec;
  }
  return err;
}

function isTelegramEntityParseError(error: unknown): boolean {
  const msg = errorMessage(error);
  return /can't parse entities|unsupported start tag|unclosed start tag|can't find end of the entity/i.test(msg);
}

function isTelegramPhotoFallbackError(error: unknown): boolean {
  const msg = errorMessage(error);
  return /PHOTO_INVALID_DIMENSIONS|PHOTO_EXT_INVALID|IMAGE_PROCESS_FAILED|wrong file identifier|file is too big|bad request/i.test(msg);
}

function isRetryableApiError(error: unknown): boolean {
  if (isTransientNetworkError(error)) return true;
  const status = (error as TelegramApiError | null)?.status;
  if (status === 429) return true;
  if (status !== undefined && status >= 500) return true;
  const msg = errorMessage(error);
  return /too many requests|retry after/i.test(msg);
}

function prepareFormattedText(
  text: string,
  format?: TelegramTextFormat,
): { text: string; parseMode?: "HTML"; plainFallback: string } {
  const raw = String(text ?? "");
  if (format === "markdown") {
    return {
      text: markdownToTelegramHtml(raw),
      parseMode: "HTML",
      plainFallback: stripMarkdownToPlain(raw),
    };
  }
  if (format === "html") {
    return {
      text: raw,
      parseMode: "HTML",
      plainFallback: stripMarkdownToPlain(raw),
    };
  }
  return { text: raw, parseMode: undefined, plainFallback: raw };
}

function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message || "";
  if (error.name === "AbortError") return true;
  if (/^getMe:\s/i.test(msg)) return false; // Telegram API error (e.g. Unauthorized)
  if (/^fetch failed$/i.test(msg)) return true;
  if (/(ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EAI_AGAIN|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|socket hang up)/i.test(msg)) return true;
  const cause = (error as { cause?: unknown }).cause as { code?: unknown; errors?: Array<{ code?: unknown }> } | undefined;
  if (cause?.code && /(ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EAI_AGAIN|EHOSTUNREACH)/i.test(String(cause.code))) return true;
  if (Array.isArray(cause?.errors) && cause.errors.length > 0) return true;
  return false;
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
  private readonly isElectronNet: boolean;
  private readonly customFetch: boolean;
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
    if (options.fetchImpl) {
      this.fetchImpl = options.fetchImpl;
      this.isElectronNet = false;
      this.customFetch = true;
    } else {
      const resolved = resolveDefaultTelegramFetch();
      this.fetchImpl = resolved.fetchImpl;
      this.isElectronNet = resolved.isElectronNet;
      this.customFetch = false;
    }
    if (!this.fetchImpl) throw new Error("No fetch implementation available for the Telegram adapter.");
    const rawPollTimeout = options.pollTimeoutSec === undefined ? 15 : Number(options.pollTimeoutSec);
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
    const maxAttempts = 3;
    const retryWaitMs = Math.min(500, this.initialRetryDelayMs);
    let lastErr: unknown;
    let me: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        // Validate the token eagerly so configuration errors surface immediately.
        me = await this.callApi("getMe", {}, { timeoutMs: 10_000 });
        lastErr = undefined;
        break;
      } catch (error) {
        lastErr = error;
        const canRetry =
          attempt < maxAttempts
          && isTransientNetworkError(error)
          && !this.stopController?.signal.aborted;
        if (!canRetry) break;
        await this.sleep(retryWaitMs, true);
        if (this.stopController?.signal.aborted) break;
      }
    }
    if (lastErr !== undefined) {
      this.stopController?.abort();
      this.stopController = null;
      this._lastError = errorMessage(lastErr);
      throw lastErr;
    }
    const username = (me as { result?: { username?: unknown } } | null)?.result?.username;
    this._botUsername = typeof username === "string" ? username : undefined;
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
    const replyTo = parseReplyTo(message.replyToMessageId);
    const markup = toKeyboard(message.keyboard);

    if (message.attachments?.length) {
      let lastId: string | undefined;
      for (const att of message.attachments) {
        lastId = await this.sendAttachment(chatId, att, replyTo, message.format);
      }
      if (String(message.text ?? "").trim()) {
        return await this.send(chatId, { ...message, attachments: undefined });
      }
      return lastId;
    }

    const rawText = String(message.text ?? "");
    const shouldSplit = message.format === "markdown"
      ? (rawText.length > 4000 || telegramRenderedLength(markdownToTelegramHtml(rawText)) > 4000)
      : false;

    if (shouldSplit) {
      const chunks = splitTelegramMarkdown(rawText, 3500);
      let lastId: string | undefined;
      for (let i = 0; i < chunks.length; i++) {
        if (i > 0) {
          const paceMs = Math.min(80, this.initialRetryDelayMs);
          if (paceMs > 0) await this.sleep(paceMs, true);
        }
        lastId = await this.sendSingleTextMessage(
          chatId,
          chunks[i],
          message.format,
          i === 0 ? replyTo : undefined,
          i === chunks.length - 1 ? markup : undefined,
        );
      }
      return lastId;
    }

    return await this.sendSingleTextMessage(chatId, rawText, message.format, replyTo, markup);
  }

  private async sendSingleTextMessage(
    chatId: string,
    rawText: string,
    format: TelegramTextFormat | undefined,
    replyTo: number | undefined,
    markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } | undefined,
  ): Promise<string | undefined> {
    const prepared = prepareFormattedText(rawText, format);
    const payload: Record<string, unknown> = {
      chat_id: String(chatId),
      text: prepared.text,
    };
    if (prepared.parseMode) payload.parse_mode = prepared.parseMode;
    if (replyTo !== undefined) payload.reply_to_message_id = replyTo;
    if (markup) payload.reply_markup = markup;

    try {
      const body = await this.callApiWithRetry("sendMessage", payload, { timeoutMs: 20_000 });
      const id = (body as { result?: { message_id?: unknown } } | null)?.result?.message_id;
      return id !== undefined && id !== null ? String(id) : undefined;
    } catch (error) {
      if (prepared.parseMode && isTelegramEntityParseError(error)) {
        const fallbackPayload: Record<string, unknown> = {
          chat_id: String(chatId),
          text: prepared.plainFallback,
        };
        if (replyTo !== undefined) fallbackPayload.reply_to_message_id = replyTo;
        if (markup) fallbackPayload.reply_markup = markup;
        const body = await this.callApiWithRetry("sendMessage", fallbackPayload, { timeoutMs: 20_000 });
        const id = (body as { result?: { message_id?: unknown } } | null)?.result?.message_id;
        return id !== undefined && id !== null ? String(id) : undefined;
      }
      throw error;
    }
  }

  private async sendAttachment(
    chatId: string,
    att: OutgoingChannelAttachment,
    replyTo?: number,
    format?: TelegramTextFormat,
  ): Promise<string | undefined> {
    const methodMap: Record<OutgoingChannelAttachment["kind"], { method: string; field: string }> = {
      photo: { method: "sendPhoto", field: "photo" },
      voice: { method: "sendVoice", field: "voice" },
      audio: { method: "sendAudio", field: "audio" },
      document: { method: "sendDocument", field: "document" },
    };
    const isTooLargeOrSvg =
      att.kind === "photo"
      && (att.buffer.byteLength > 9.5 * 1024 * 1024 || att.mimeType.toLowerCase() === "image/svg+xml");
    const spec = isTooLargeOrSvg ? methodMap.document : (methodMap[att.kind] || methodMap.document);

    try {
      return await this.uploadAttachment(chatId, att, spec, replyTo, format);
    } catch (error) {
      if (spec.method === "sendPhoto" && isTelegramPhotoFallbackError(error)) {
        this.logger?.(`[telegram:${this.id}] sendPhoto failed (${errorMessage(error)}), falling back to sendDocument`);
        return await this.uploadAttachment(chatId, att, methodMap.document, replyTo, format);
      }
      throw error;
    }
  }

  private async uploadAttachment(
    chatId: string,
    att: OutgoingChannelAttachment,
    spec: { method: string; field: string },
    replyTo?: number,
    format?: TelegramTextFormat,
  ): Promise<string | undefined> {
    const captionSpec = att.caption ? formatTelegramCaption(att.caption, format) : undefined;

    const doUpload = async (useHtmlCaption: boolean): Promise<string | undefined> => {
      const maxAttempts = 3;
      let lastErr: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const form = new FormData();
        form.append("chat_id", String(chatId));
        if (replyTo !== undefined) form.append("reply_to_message_id", String(replyTo));
        if (captionSpec && captionSpec.caption) {
          form.append("caption", useHtmlCaption ? captionSpec.caption : captionSpec.plainFallback);
          if (useHtmlCaption && captionSpec.parseMode) form.append("parse_mode", captionSpec.parseMode);
        }
        form.append(spec.field, new Blob([new Uint8Array(att.buffer)], { type: att.mimeType }), att.filename);
        const { signal, cleanup } = this.createLinkedSignal(60_000);
        try {
          const response = await this.fetchImpl(`${this.apiBase}/bot${this.token}/${spec.method}`, {
            method: "POST",
            body: form,
            signal,
          });
          const body = (await response?.json?.().catch(() => null)) as {
            ok?: boolean;
            description?: string;
            parameters?: { retry_after?: number };
            result?: { message_id?: unknown };
          } | null;
          if (response?.ok === false || body?.ok === false || (response?.status !== undefined && response.status >= 400)) {
            throw makeTelegramApiError(
              `${spec.method}: ${body?.description || `HTTP ${response?.status ?? "error"}`}`,
              response?.status,
              body?.parameters?.retry_after,
            );
          }
          const id = body?.result?.message_id;
          return id !== undefined && id !== null ? String(id) : undefined;
        } catch (error) {
          lastErr = error;
          if (attempt < maxAttempts && isRetryableApiError(error)) {
            const retryAfter = (error as TelegramApiError).retryAfterSec;
            const waitMs = retryAfter !== undefined
              ? Math.min(retryAfter * 1000, 15_000)
              : Math.min(this.initialRetryDelayMs * attempt, 4_000);
            await this.sleep(Math.max(1, waitMs), true);
            continue;
          }
          throw error;
        } finally {
          cleanup();
        }
      }
      throw lastErr;
    };

    try {
      return await doUpload(Boolean(captionSpec?.parseMode));
    } catch (error) {
      if (captionSpec?.parseMode && isTelegramEntityParseError(error)) {
        return await doUpload(false);
      }
      throw error;
    }
  }

  async edit(chatId: string, messageId: string, message: OutgoingChannelMessage): Promise<boolean> {
    const numericId = parseReplyTo(messageId);
    if (numericId === undefined) return false;
    const prepared = prepareFormattedText(message.text, message.format);
    const payload: Record<string, unknown> = {
      chat_id: String(chatId),
      message_id: numericId,
      text: prepared.text,
    };
    if (prepared.parseMode) payload.parse_mode = prepared.parseMode;
    const markup = toKeyboard(message.keyboard);
    if (markup) payload.reply_markup = markup;
    try {
      await this.callApiWithRetry("editMessageText", payload, { timeoutMs: 20_000 });
      return true;
    } catch (error) {
      if (/message is not modified/i.test(errorMessage(error))) return true;
      if (prepared.parseMode && isTelegramEntityParseError(error)) {
        const fallbackPayload: Record<string, unknown> = {
          chat_id: String(chatId),
          message_id: numericId,
          text: prepared.plainFallback,
        };
        if (markup) fallbackPayload.reply_markup = markup;
        try {
          await this.callApiWithRetry("editMessageText", fallbackPayload, { timeoutMs: 20_000 });
          return true;
        } catch (fallbackErr) {
          if (/message is not modified/i.test(errorMessage(fallbackErr))) return true;
          this._lastError = errorMessage(fallbackErr);
          return false;
        }
      }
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
      const headers: Record<string, string> = { "content-type": "application/json" };
      // Plain-Node undici can reuse a half-closed keep-alive socket on long
      // polls and hit ECONNRESET. Never send Connection: close to Chromium
      // net.fetch (HTTP/2 rejects hop-by-hop Connection headers).
      if (!this.isElectronNet && !this.customFetch && method === "getUpdates") {
        headers.connection = "close";
      }
      const response = await this.fetchImpl(`${this.apiBase}/bot${this.token}/${method}`, {
        method: "POST",
        headers,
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
        const retryAfter = (body as { parameters?: { retry_after?: number } } | null)?.parameters?.retry_after;
        throw makeTelegramApiError(
          `${method}: ${typeof description === "string" && description ? description : `HTTP ${response?.status ?? "error"}`}`,
          response?.status,
          retryAfter,
        );
      }
      return body;
    } finally {
      if (timeout) clearTimeout(timeout);
      stopSignal?.removeEventListener("abort", onAbort);
    }
  }

  private async callApiWithRetry(
    method: string,
    payload: Record<string, unknown>,
    options: { timeoutMs?: number; maxAttempts?: number } = {},
  ): Promise<unknown> {
    const maxAttempts = options.maxAttempts ?? 3;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.callApi(method, payload, options);
      } catch (error) {
        lastErr = error;
        if (attempt < maxAttempts && isRetryableApiError(error)) {
          const retryAfter = (error as TelegramApiError).retryAfterSec;
          const waitMs = retryAfter !== undefined
            ? Math.min(retryAfter * 1000, 15_000)
            : Math.min(this.initialRetryDelayMs * attempt, 4_000);
          await this.sleep(Math.max(1, waitMs), true);
          continue;
        }
        throw error;
      }
    }
    throw lastErr;
  }

  private async pollLoop(): Promise<void> {
    let consecutiveTransientErrors = 0;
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
        consecutiveTransientErrors = 0;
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
        if (isTransientNetworkError(error)) {
          consecutiveTransientErrors += 1;
          if (consecutiveTransientErrors === 1) {
            await this.sleep(Math.min(400, this.initialRetryDelayMs));
            continue;
          }
          this._lastError = errorMessage(error);
          this.logger?.(`[telegram:${this.id}] poll failed: ${this._lastError}`);
          await this.sleep(this.retryDelayMs);
          this.retryDelayMs = Math.min(this.retryDelayMs * 2, this.maxRetryDelayMs);
          continue;
        }
        consecutiveTransientErrors = 0;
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
      const attachments = await this.extractAttachments(message);
      const incoming: IncomingChannelMessage = {
        channelId: this.id,
        chatId,
        userId: message.from?.id !== undefined ? String(message.from.id) : undefined,
        username: typeof message.from?.username === "string" ? message.from.username : undefined,
        text,
        messageId: message.message_id !== undefined ? String(message.message_id) : undefined,
        ...(attachments.length ? { attachments } : {}),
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

  private async extractAttachments(message: Record<string, any>): Promise<IncomingChannelAttachment[]> {
    const MAX_BYTES = 20 * 1024 * 1024;
    const candidates: Array<{ fileId: string; kind: IncomingChannelAttachment["kind"]; filename?: string; mimeType?: string; size?: number }> = [];
    if (Array.isArray(message.photo) && message.photo.length > 0) {
      const largest = message.photo[message.photo.length - 1];
      if (largest?.file_id) candidates.push({ fileId: String(largest.file_id), kind: "image", filename: "photo.jpg", mimeType: "image/jpeg", size: Number(largest.file_size || 0) });
    }
    if (message.voice?.file_id) {
      candidates.push({ fileId: String(message.voice.file_id), kind: "voice", filename: "voice.ogg", mimeType: String(message.voice.mime_type || "audio/ogg"), size: Number(message.voice.file_size || 0) });
    }
    if (message.audio?.file_id) {
      candidates.push({ fileId: String(message.audio.file_id), kind: "audio", filename: String(message.audio.file_name || "audio.mp3"), mimeType: String(message.audio.mime_type || "audio/mpeg"), size: Number(message.audio.file_size || 0) });
    }
    if (message.document?.file_id) {
      const mime = String(message.document.mime_type || "application/octet-stream");
      const kind: IncomingChannelAttachment["kind"] = mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "audio" : "file";
      candidates.push({ fileId: String(message.document.file_id), kind, filename: String(message.document.file_name || "file"), mimeType: mime, size: Number(message.document.file_size || 0) });
    }
    if (message.video?.file_id) {
      candidates.push({
        fileId: String(message.video.file_id),
        kind: "file",
        filename: String(message.video.file_name || "video.mp4"),
        mimeType: String(message.video.mime_type || "video/mp4"),
        size: Number(message.video.file_size || 0),
      });
    }
    const out: IncomingChannelAttachment[] = [];
    for (const c of candidates) {
      if (c.size && c.size > MAX_BYTES) {
        out.push({
          kind: c.kind,
          filename: c.filename,
          mimeType: c.mimeType,
          size: c.size,
          skippedReason: "exceeds Telegram's 20 MB bot download limit",
        });
        continue;
      }
      try {
        const info = (await this.callApi("getFile", { file_id: c.fileId }, { timeoutMs: 15_000 })) as { result?: { file_path?: string } } | null;
        const filePath = info?.result?.file_path;
        if (!filePath) continue;
        const { signal, cleanup } = this.createLinkedSignal(60_000);
        try {
          const res = await this.fetchImpl(`${this.apiBase}/file/bot${this.token}/${filePath}`, { method: "GET", signal });
          if (res?.ok === false || !res?.arrayBuffer) continue;
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.byteLength > MAX_BYTES) {
            out.push({
              kind: c.kind,
              filename: c.filename,
              mimeType: c.mimeType,
              size: buf.byteLength,
              skippedReason: "exceeds Telegram's 20 MB bot download limit",
            });
            continue;
          }
          out.push({ kind: c.kind, filename: c.filename, mimeType: c.mimeType, dataBase64: buf.toString("base64"), size: buf.byteLength });
        } finally {
          cleanup();
        }
      } catch (err) {
        this.logger?.(`[telegram:${this.id}] failed to download attachment: ${errorMessage(err)}`);
      }
    }
    return out;
  }

  private createLinkedSignal(timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController();
    const stopSignal = this.stopController?.signal;
    const onStop = () => controller.abort();
    if (stopSignal?.aborted) controller.abort();
    else stopSignal?.addEventListener("abort", onStop, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer);
        stopSignal?.removeEventListener("abort", onStop);
      },
    };
  }

  private sleep(ms: number, ignoreRunning = false): Promise<void> {
    return new Promise((resolve) => {
      if (!ignoreRunning && !this.running) return resolve();
      if (this.stopController?.signal.aborted) return resolve();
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
  const fetchImpl = options.fetchImpl ?? resolveDefaultTelegramFetch().fetchImpl;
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
