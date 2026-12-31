// Agent tool for proactive omnichannel delivery (`send_message`) — sends
// text, workspace files/images, or synthesized voice bubbles to paired chats
// on connected Telegram/Discord/Slack channels. Strictly enforces channel
// allowlists and workspace path containment (`safePath`).

import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { tool, type AgentTool } from "../agentcore/tools.js";
import { getActiveGatewayService, type GatewayService } from "../gateway/gateway-service.js";
import type { OutgoingChannelAttachment } from "../gateway/types.js";
import { safePath } from "../path-guard.js";
import { synthesizeSpeech } from "../voice-service.js";

const MAX_SEND_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export function guessChannelAttachmentMime(filePath: string): { mimeType: string; kind: OutgoingChannelAttachment["kind"] } {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return { mimeType: "image/png", kind: "photo" };
  if (ext === ".jpg" || ext === ".jpeg") return { mimeType: "image/jpeg", kind: "photo" };
  if (ext === ".webp") return { mimeType: "image/webp", kind: "photo" };
  if (ext === ".gif") return { mimeType: "image/gif", kind: "photo" };
  // Telegram rejects SVG in sendPhoto; send it as a document so it arrives intact.
  if (ext === ".svg") return { mimeType: "image/svg+xml", kind: "document" };
  if (ext === ".ogg" || ext === ".opus") return { mimeType: "audio/ogg", kind: "voice" };
  if (ext === ".mp3") return { mimeType: "audio/mpeg", kind: "audio" };
  if (ext === ".wav") return { mimeType: "audio/wav", kind: "audio" };
  if (ext === ".mp4") return { mimeType: "video/mp4", kind: "document" };
  if (ext === ".pdf") return { mimeType: "application/pdf", kind: "document" };
  if (ext === ".txt") return { mimeType: "text/plain", kind: "document" };
  if (ext === ".md" || ext === ".markdown") return { mimeType: "text/markdown", kind: "document" };
  if (ext === ".csv") return { mimeType: "text/csv", kind: "document" };
  if (ext === ".json") return { mimeType: "application/json", kind: "document" };
  if (ext === ".html" || ext === ".htm") return { mimeType: "text/html", kind: "document" };
  if (ext === ".zip") return { mimeType: "application/zip", kind: "document" };
  if (ext === ".docx") return { mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", kind: "document" };
  if (ext === ".xlsx") return { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", kind: "document" };
  if (ext === ".pptx") return { mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", kind: "document" };
  return { mimeType: "application/octet-stream", kind: "document" };
}

export type GatewayToolsOptions = {
  projectRoot: string;
  defaultChannelId?: string;
  defaultChatId?: string;
  onFileSent?: (absPath: string) => void;
  getGateway?: () => GatewayService | null;
  synthesize?: typeof synthesizeSpeech;
};

export function createGatewayTools(options: GatewayToolsOptions): AgentTool[] {
  const sendMessage = tool(
    async (args: {
      text: string;
      channel_id?: string;
      chat_id?: string;
      attachment_paths?: string[];
      voice?: boolean;
    }) => {
      const gateway = options.getGateway ? options.getGateway() : getActiveGatewayService();
      if (!gateway) {
        return "No active gateway service is running. Connect a Telegram/Discord/Slack channel in Settings → Channels or start the gateway daemon.";
      }
      const channels = gateway.listPublicChannels();
      if (!channels.length) {
        return "No gateway channels are configured. Add a channel in Settings → Channels.";
      }
      let channelId = args.channel_id?.trim() || options.defaultChannelId?.trim() || "";
      let chatId = args.chat_id?.trim() || options.defaultChatId?.trim() || "";
      if (!channelId) {
        const running = channels.filter((c) => c.running);
        if (running.length === 1 && running[0].allowedChatIds.length === 1) {
          channelId = running[0].id;
          chatId = chatId || running[0].allowedChatIds[0];
        } else {
          const listing = channels
            .map((c) => `- ${c.id} (${c.name}, ${c.kind}, ${c.running ? "running" : "stopped"}, chats: ${c.allowedChatIds.join(", ") || "none"})`)
            .join("\n");
          return `Please specify channel_id and chat_id. Available channels:\n${listing}`;
        }
      }
      if (!chatId) {
        const ch = channels.find((c) => c.id === channelId);
        if (ch && ch.allowedChatIds.length === 1) chatId = ch.allowedChatIds[0];
        else return `Please specify chat_id for channel "${channelId}". Allowed chats: ${ch?.allowedChatIds.join(", ") || "none"}.`;
      }

      const attachments: OutgoingChannelAttachment[] = [];
      const sentAbsPaths: string[] = [];
      for (const rawPath of args.attachment_paths || []) {
        try {
          const abs = await safePath(options.projectRoot, rawPath);
          const stat = await fs.stat(abs);
          if (!stat.isFile()) return `Attachment "${rawPath}" is not a regular file.`;
          if (stat.size > MAX_SEND_ATTACHMENT_BYTES) {
            return `Attachment "${rawPath}" exceeds the 20 MB limit.`;
          }
          const buffer = await fs.readFile(abs);
          const { mimeType, kind } = guessChannelAttachmentMime(abs);
          attachments.push({ kind, filename: path.basename(abs), mimeType, buffer });
          sentAbsPaths.push(abs);
        } catch (err) {
          return `Attachment "${rawPath}" rejected: ${err instanceof Error ? err.message : String(err)}`;
        }
      }

      if (args.voice) {
        const ttsFn = options.synthesize ?? synthesizeSpeech;
        const tts = await ttsFn({ text: args.text });
        if (tts.ok && tts.audioBase64) {
          const buf = Buffer.from(tts.audioBase64, "base64");
          attachments.push({
            kind: "audio",
            filename: "reply.mp3",
            mimeType: tts.mimeType || "audio/mpeg",
            buffer: buf,
          });
        }
      }

      const res = await gateway.deliverToChannel(channelId, chatId, {
        text: args.text,
        format: "markdown",
        ...(attachments.length ? { attachments } : {}),
      });
      if (!res.ok) return `Failed to send message: ${res.error || "unknown error"}`;
      for (const abs of sentAbsPaths) {
        try {
          options.onFileSent?.(abs);
        } catch { /* best effort */ }
      }
      return `Message sent to ${channelId}:${chatId}${attachments.length ? ` with ${attachments.length} attachment(s)` : ""}${res.messageId ? ` (id: ${res.messageId})` : ""}.`;
    },
    {
      name: "send_message",
      description:
        "Proactively send a message, workspace file/image, or synthesized voice note to an allowlisted chat on a connected Telegram, Discord, or Slack channel. Never bypasses the channel allowlist.",
      schema: z.object({
        text: z.string().min(1).max(8_000).describe("Message text to send."),
        channel_id: z.string().optional().describe("Target channel ID (optional if only one running channel with one chat exists)."),
        chat_id: z.string().optional().describe("Target allowlisted chat/user ID."),
        attachment_paths: z.array(z.string()).max(5).optional().describe("Optional workspace-relative paths to attach (images, PDFs, Office docs, audio)."),
        voice: z.boolean().optional().describe("If true, also synthesize the text as spoken audio and attach it."),
      }),
    },
  );
  return [sendMessage];
}
