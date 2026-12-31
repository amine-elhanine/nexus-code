// Shared record types for omnichannel gateway channels (Telegram first).
// Kept separate from store.ts / gateway-service.ts so both can import them
// without cycles.

export type ChannelKind = "telegram" | "discord" | "slack";
export type ChannelMode = "plan" | "ask" | "auto" | "full";
/** Assistant area a channel/chat talks to: "home" = general assistant
 *  (no code project required, the default); "code" = a local code workspace. */
export type ChannelAgentMode = "home" | "code";

export type ChannelConfig = {
  id: string;
  kind: ChannelKind;
  name: string;
  enabled: boolean;
  /** Bot token. Plaintext in memory (main/daemon only); encrypted at rest by
   *  store.ts using safeStorage. Never returned raw to the renderer. */
  token?: string;
  /** Optional App-level token (Slack Socket Mode `xapp-...`). Encrypted at rest. */
  appToken?: string;
  /** Chat/user IDs allowed to talk to this channel. Empty = nobody paired. */
  allowedChatIds: string[];
  /** Default assistant area for new chats ("home" unless a project is set). */
  agentMode?: ChannelAgentMode;
  /** Optional existing session (Home chat or project session) new chats start
   *  in; omitted = each chat starts a fresh conversation. */
  sessionId?: string;
  /** Code workspace for this channel (only used when agentMode is "code"). */
  projectId?: string;
  projectRoot?: string;
  /** Default execution mode for Code runs; /mode or per-chat override wins. */
  mode: ChannelMode;
  providerId?: string;
  model?: string;
  createdAt: string;
  updatedAt: string;
};

export type GatewayBinding = {
  channelId: string;
  chatId: string;
  agentMode?: ChannelAgentMode;
  projectId?: string;
  projectRoot?: string;
  /** Code-mode session bound to this chat. */
  sessionId?: string;
  /** Home-mode (general assistant) conversation bound to this chat. */
  homeSessionId?: string;
  mode?: ChannelMode;
  updatedAt: string;
};

export type GatewayBindings = Record<string, GatewayBinding>;

export const CHANNEL_LIMITS = {
  maxChannels: 20,
  maxAllowedChatIds: 200,
  maxName: 80,
  maxToken: 512,
  maxChatId: 128,
} as const;

export const CHANNEL_MODES: readonly ChannelMode[] = ["plan", "ask", "auto", "full"];
export const CHANNEL_AGENT_MODES: readonly ChannelAgentMode[] = ["home", "code"];

/** Resolve a channel's default assistant area with backward compatibility:
 *  old channels (saved before agentMode existed) had a required project → code. */
export function resolveChannelAgentMode(channel: Pick<ChannelConfig, "agentMode" | "projectId" | "projectRoot">): ChannelAgentMode {
  if (channel.agentMode === "home" || channel.agentMode === "code") return channel.agentMode;
  return channel.projectId || channel.projectRoot ? "code" : "home";
}

/** Stable key for a (channel, chat) pair in GatewayBindings. */
export function gatewayBindingKey(channelId: string, chatId: string): string {
  return `${channelId}|${chatId}`;
}

/** Renderer-facing view of a channel: token is masked, never raw. */
export type ChannelPublicView = Omit<ChannelConfig, "token" | "appToken"> & {
  hasToken: boolean;
  /** Always "********" when a token is stored, "" otherwise. */
  token: string;
  hasAppToken?: boolean;
  /** Always "********" when an app token is stored, "" otherwise. */
  appToken?: string;
};
