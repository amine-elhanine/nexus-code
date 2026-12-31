// Omnichannel gateway channel IPC routes: CRUD for channel configs (Telegram
// bot token stored encrypted; renderer only ever sees a masked token), token
// validation, and live gateway status. Relay adapters are owned by the
// GatewayService, which is reloaded asynchronously after config changes.

import { ipcMain } from "electron";
import { isMaskedSecret, listChannels, saveChannels } from "../store.js";
import { uid } from "../uid.js";
import { CHANNEL_LIMITS, type ChannelConfig } from "../channel-types.js";
import { testTelegramToken } from "../gateway/telegram-adapter.js";
import { testDiscordToken } from "../gateway/discord-adapter.js";
import { testSlackToken } from "../gateway/slack-adapter.js";
import type { GatewayService } from "../gateway/gateway-service.js";
import type { MainIpcContext } from "./context.js";
import { assertPayload, ChannelIdSchema, ChannelSaveSchema, ChannelTestSchema } from "./schemas.js";

function maskChannel(channel: ChannelConfig) {
  const { token, appToken, ...rest } = channel;
  return {
    ...rest,
    hasToken: Boolean(token),
    token: token ? "********" : "",
    hasAppToken: Boolean(appToken),
    appToken: appToken ? "********" : "",
  };
}

export function registerChannelRoutes(
  _ctx: MainIpcContext,
  gatewayService: GatewayService,
): void {
  ipcMain.handle("channels:list", async () => {
    const channels = await listChannels();
    return channels.map(maskChannel);
  });

  ipcMain.handle("channels:save", async (_event, payload) => {
    assertPayload(ChannelSaveSchema, payload, "channels:save");
    const existing = await listChannels();
    const index = payload.id ? existing.findIndex((channel) => channel.id === payload.id) : -1;
    if (payload.id && index < 0) throw new Error(`Channel "${payload.id}" not found.`);
    const current = index >= 0 ? existing[index] : null;
    if (!current && existing.length >= CHANNEL_LIMITS.maxChannels) {
      throw new Error(`Channel limit reached (${CHANNEL_LIMITS.maxChannels}). Delete one before adding another.`);
    }

    const kind = (payload.kind === "discord" || payload.kind === "slack" ? payload.kind : "telegram") as ChannelConfig["kind"];
    let token = "";
    let appToken = "";
    if (current) {
      const incoming = payload.token;
      if (incoming === undefined || isMaskedSecret(incoming)) token = current.token || "";
      else token = String(incoming).trim();
      const incomingApp = payload.appToken;
      if (incomingApp === undefined || isMaskedSecret(incomingApp)) appToken = current.appToken || "";
      else appToken = String(incomingApp).trim();
    } else {
      token = String(payload.token || "").trim();
      appToken = String(payload.appToken || "").trim();
    }
    if (!token) throw new Error(`A ${kind === "slack" ? "Slack bot token (xoxb-...)" : kind === "discord" ? "Discord bot token" : "Telegram bot token"} is required.`);
    if (kind === "slack" && !appToken) throw new Error("Slack Socket Mode requires an app-level token (xapp-...).");

    const rawAllowed = payload.allowedChatIds !== undefined ? payload.allowedChatIds : (current?.allowedChatIds ?? []);
    const allowedChatIds = [...new Set((rawAllowed as unknown[]).map((value) => String(value ?? "").trim()).filter(Boolean))];
    if (allowedChatIds.length > CHANNEL_LIMITS.maxAllowedChatIds) {
      throw new Error(`Too many allowed chat IDs (max ${CHANNEL_LIMITS.maxAllowedChatIds}).`);
    }

    const projectId = payload.projectId !== undefined
      ? (String(payload.projectId || "").trim() || undefined)
      : current?.projectId;
    const projectRoot = payload.projectRoot !== undefined
      ? (String(payload.projectRoot || "").trim() || undefined)
      : current?.projectRoot;

    const pickOptional = (incoming: unknown, previous: string | undefined): string | undefined => {
      if (incoming === undefined) return previous;
      const value = String(incoming ?? "").trim();
      return value || undefined;
    };

    // Assistant area: explicit from UI, else keep the stored one, else derive
    // (legacy channels with a workspace were Code; new channels default Home).
    const agentMode = payload.agentMode === "home" || payload.agentMode === "code"
      ? payload.agentMode
      : (current?.agentMode ?? (projectId || projectRoot ? "code" : "home"));
    if (agentMode === "code" && !projectId && !projectRoot) {
      throw new Error("Choose a workspace (project) for a Code channel — or switch it to Home (general assistant).");
    }
    const sessionId = pickOptional(payload.sessionId, current?.sessionId);

    const now = new Date().toISOString();
    const next: ChannelConfig = {
      id: current?.id ?? uid("channel"),
      kind,
      name: String(payload.name || "").trim().slice(0, CHANNEL_LIMITS.maxName),
      enabled: payload.enabled !== undefined ? Boolean(payload.enabled) : (current?.enabled ?? true),
      token,
      ...(appToken ? { appToken } : {}),
      allowedChatIds,
      agentMode,
      ...(sessionId ? { sessionId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(projectRoot ? { projectRoot } : {}),
      mode: payload.mode ?? current?.mode ?? "auto",
      ...(pickOptional(payload.providerId, current?.providerId) ? { providerId: pickOptional(payload.providerId, current?.providerId) } : {}),
      ...(pickOptional(payload.model, current?.model) ? { model: pickOptional(payload.model, current?.model) } : {}),
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
    };
    const nextList = index >= 0 ? existing.map((channel, idx) => (idx === index ? next : channel)) : [...existing, next];
    await saveChannels(nextList);
    const fresh = await listChannels();
    void gatewayService.reload(fresh).catch((error) => {
      console.error("[gateway] reload failed:", error instanceof Error ? error.message : String(error));
    });
    return maskChannel(next);
  });

  ipcMain.handle("channels:delete", async (_event, id: string) => {
    assertPayload(ChannelIdSchema, [id], "channels:delete");
    const existing = await listChannels();
    const nextList = existing.filter((channel) => channel.id !== id);
    if (nextList.length === existing.length) return false;
    await saveChannels(nextList);
    const fresh = await listChannels();
    void gatewayService.reload(fresh).catch((error) => {
      console.error("[gateway] reload failed:", error instanceof Error ? error.message : String(error));
    });
    return true;
  });

  ipcMain.handle("channels:test", async (_event, payload) => {
    assertPayload(ChannelTestSchema, payload, "channels:test");
    const id = typeof payload?.id === "string" ? payload.id.trim() : "";
    const existing = id ? (await listChannels()).find((channel) => channel.id === id) : undefined;
    const kind = payload?.kind || existing?.kind || "telegram";
    let token = typeof payload?.token === "string" ? payload.token.trim() : "";
    let appToken = typeof payload?.appToken === "string" ? payload.appToken.trim() : "";
    if ((!token || isMaskedSecret(token)) && existing) token = existing.token || "";
    if ((!appToken || isMaskedSecret(appToken)) && existing) appToken = existing.appToken || "";
    if (!token) return { ok: false, error: "Enter a bot token first." };
    if (kind === "discord") return await testDiscordToken(token);
    if (kind === "slack") return await testSlackToken(token, appToken || undefined);
    return await testTelegramToken(token);
  });

  ipcMain.handle("channels:status", () => gatewayService.status());
}
