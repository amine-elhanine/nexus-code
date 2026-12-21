// Channel adapter contract shared by the gateway service and channel
// implementations (Telegram today; future Discord/Slack adapters or plugins).
// Pure types + small helpers — no Node/Electron imports.

export type IncomingChannelMessage = {
  channelId: string;
  chatId: string;
  userId?: string;
  username?: string;
  text: string;
  messageId?: string;
};

export type IncomingChannelCallback = {
  channelId: string;
  chatId: string;
  userId?: string;
  username?: string;
  callbackId: string;
  data: string;
  messageId?: string;
};

export type OutgoingKeyboardButton = {
  label: string;
  /** Opaque payload echoed back in a callback. Keep ≤ 64 bytes for Telegram. */
  data: string;
};

export type OutgoingChannelMessage = {
  text: string;
  keyboard?: OutgoingKeyboardButton[][];
  replyToMessageId?: string;
};

export type ChannelHandlers = {
  onMessage: (message: IncomingChannelMessage) => void | Promise<void>;
  onCallback?: (callback: IncomingChannelCallback) => void | Promise<void>;
};

export interface ChannelAdapter {
  readonly id: string;
  readonly kind: string;
  start(handlers: ChannelHandlers): Promise<void>;
  stop(): Promise<void>;
  send(chatId: string, message: OutgoingChannelMessage): Promise<string | undefined>;
  /** Edit a previously sent message; returns false when editing is not possible. */
  edit?(chatId: string, messageId: string, message: OutgoingChannelMessage): Promise<boolean>;
  answerCallback?(callbackId: string, text?: string): Promise<void>;
  /** Bot username/handle when the platform exposes one (e.g. Telegram getMe). */
  readonly botUsername?: string;
  /** Most recent transport error, cleared on a successful poll. */
  readonly lastError?: string;
}

/** Split a long reply into platform-sized chunks without cutting words when possible. */
export function splitMessageText(text: string, maxChars = 4000): string[] {
  const value = String(text ?? "");
  if (value.length <= maxChars) return [value];
  const chunks: string[] = [];
  let remaining = value;
  while (remaining.length > maxChars) {
    let cut = remaining.lastIndexOf("\n", maxChars);
    if (cut < Math.floor(maxChars * 0.5)) {
      const space = remaining.lastIndexOf(" ", maxChars);
      cut = space > 0 ? space : maxChars;
    }
    const chunk = remaining.slice(0, cut);
    chunks.push(chunk);
    remaining = remaining.slice(cut).replace(/^\n/, "");
  }
  if (remaining.length > 0 || chunks.length === 0) chunks.push(remaining);
  return chunks;
}
