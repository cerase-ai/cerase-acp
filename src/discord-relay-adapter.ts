// Discord through the one app Cerase keeps for every company. What a person
// writes comes from the relay, and the answers go from here to the assistant's
// private channel with that channel's webhook, under its own name. The
// assistant with a Discord bot of its own is discord-adapter.ts.

import { type APIMessage, Routes, WebhookClient } from "discord.js";
import type { ChatAdapter, DeliveryResult, OutgoingFile, StatusLine } from "./chat-adapter.js";
import type { AgentConfig } from "./config.js";
import type { Dispatcher } from "./dispatcher.js";
import { buildOversizeNotice, ingestInboundAttachments, prependUploadMarker } from "./inbound-attachments.js";
import { makeLogger } from "./logger.js";
import { KEPT_MESSAGE_MAX_AGE_MS } from "./pending-messages.js";
import {
  discordClosedComponents,
  discordNoticeMessages,
  type NoticeRef,
  type PlatformNotice,
} from "./platform-notice.js";
import type { ChatMessage, RelayChats } from "./relay/chats.js";
import { chunkForDiscord } from "./send-queue.js";
import { messageStatusLine } from "./status-line.js";
import { detectLanguage } from "./turn-meta.js";

const logger = makeLogger("cerase-acp.discord-relay");

/** How far apart two edits of one status line are kept. */
const STATUS_EDIT_GAP_MS = 2_000;

/** The exact hosts whose Discord files are downloaded. */
const DISCORD_FILE_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

/** Whether Discord hosts this file; the address of another is never fetched. */
function isDiscordFile(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "https:" && DISCORD_FILE_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

type SanitizedError = Error & { code?: number | string; status?: number };
const sanitizedErrors = new WeakSet<Error>();

/**
 * A Discord client error carries the request URL, which holds the webhook
 * token. Return a new Error with the code and message, without the URL or the
 * token in its text.
 */
function sanitizeError(err: unknown, token: string): SanitizedError {
  if (err instanceof Error && sanitizedErrors.has(err)) return err as SanitizedError;
  const source = (typeof err === "object" && err !== null ? err : {}) as {
    code?: unknown;
    status?: unknown;
    message?: unknown;
  };
  const code = typeof source.code === "number" || typeof source.code === "string" ? source.code : undefined;
  const status = typeof source.status === "number" ? source.status : undefined;
  const raw = typeof source.message === "string" ? source.message : String(err);
  let message = token === "" ? raw : raw.split(token).join("[redacted]");
  if (code !== undefined) message = `Discord API error ${code}: ${message}`;
  else if (status !== undefined) message = `Discord HTTP ${status}: ${message}`;
  const out = new Error(message) as SanitizedError;
  if (code !== undefined) out.code = code;
  if (status !== undefined) out.status = status;
  sanitizedErrors.add(out);
  return out;
}

export function createDiscordRelayAdapter(
  agent: AgentConfig,
  dispatcher: Dispatcher,
  chats: RelayChats,
  o: { apiUrl?: string } = {},
): ChatAdapter {
  const { discord } = agent;
  if (!discord) {
    throw new Error(`agent "${agent.id}" is on the Cerase app of Discord without its channel's webhook`);
  }
  const token = discord.webhook_token;
  const api = o.apiUrl?.replace(/\/+$/, "");
  const webhook = new WebhookClient({ id: discord.webhook_id, token }, { rest: { ...(api ? { api } : {}) } });
  const author = { username: discord.name, ...(discord.icon_url ? { avatarURL: discord.icon_url } : {}) };
  const noMentions = { allowedMentions: { parse: [] } };
  let detach: (() => void) | undefined;
  let preparing: Promise<void> = Promise.resolve();

  async function call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw sanitizeError(err, token);
    }
  }

  const failed = (err: unknown): { ok: false; error: Error; retryable?: false } => {
    const error = sanitizeError(err, token);
    const result: { ok: false; error: Error; retryable?: false } = { ok: false, error };
    // A webhook that no longer exists or a channel that is gone will not come
    // back on its own; the failure is final rather than worth retrying.
    if (error.code === 10015 || error.code === 10003) result.retryable = false;
    return result;
  };

  /** The text for the assistant, with the person's files in its workspace; empty when there is none. */
  async function prepare(message: ChatMessage): Promise<string> {
    const { route } = message;
    // Anybody invited to the channel can write in it.
    if (message.sender === undefined || !discord!.people.includes(message.sender)) {
      logger.info({ agentId: agent.id }, "a message from somebody this assistant takes no orders from was not read");
      return "";
    }
    const text = message.text;
    if (Date.now() - message.sentAt > KEPT_MESSAGE_MAX_AGE_MS) {
      const said = text || message.files.map((file) => file.name).join(", ");
      if (said) await dispatcher.tellKeptMessagesExpired(agent.id, route, [said]);
      return "";
    }
    const { stored, rejected } = await ingestInboundAttachments(
      `cerase-${agent.id}`,
      message.files
        .filter((file) => isDiscordFile(file.ref))
        .map((file) => ({ name: file.name, url: file.ref, sizeBytes: file.sizeBytes })),
      "discord",
    );
    const notice = buildOversizeNotice(rejected, "discord", detectLanguage(text));
    if (notice) await dispatcher.sendSystemMessage(agent.id, route, notice);
    return prependUploadMarker(text, stored);
  }

  return {
    agentId: agent.id,
    // Discord caps a message's content at 2000 characters, so a file's caption
    // may be that long before the text has to go as a message of its own.
    captionLimit: 2000,
    async start() {
      detach?.();
      detach = undefined;
      // A deleted webhook keeps the assistant from showing as connected.
      await call(() => webhook.rest.get(Routes.webhook(discord.webhook_id, token), { auth: false }));
      detach = chats.attach(agent.id, (message) => {
        const threw = (err: unknown) => logger.error({ err, agentId: agent.id }, "discord message handler threw");
        // One after the other, so a text does not overtake the file it is about.
        preparing = preparing
          .then(() => prepare(message))
          .then((text) => {
            // Not waited for: the next message may stop this turn.
            if (text) dispatcher.handleMessage(agent.id, message.route, text).catch(threw);
          })
          .catch(threw);
      });
    },
    async stop() {
      detach?.();
      detach = undefined;
    },
    ready: () => detach !== undefined && chats.connected(),
    makeSendTarget(_userId: string) {
      return async (chunk: string): Promise<DeliveryResult> => {
        try {
          for (const part of chunkForDiscord(chunk)) {
            await call(() => webhook.send({ content: part, ...author, ...noMentions }));
          }
          return { ok: true };
        } catch (err) {
          return failed(err);
        }
      };
    },
    statusLine(userId: string): StatusLine {
      let lastEditAt: number | undefined;
      return messageStatusLine<{ messageId: string }>(
        {
          post: async (text) => {
            lastEditAt = undefined;
            const posted = await call(() =>
              webhook.send({
                content: text,
                flags: "SuppressNotifications",
                ...author,
                ...noMentions,
              }),
            );
            if (!posted?.id) throw new Error("Discord named no message for the status line");
            return { messageId: posted.id };
          },
          edit: async (message, text) => {
            const now = Date.now();
            if (lastEditAt !== undefined && now - lastEditAt < STATUS_EDIT_GAP_MS) return;
            lastEditAt = now;
            await call(() =>
              webhook.editMessage(message.messageId, {
                content: text,
                ...noMentions,
              }),
            );
          },
          remove: async (message) => {
            await call(() => webhook.deleteMessage(message.messageId));
          },
        },
        { agentId: agent.id, userId, channel: "discord" },
      );
    },
    async sendNotice(_userId: string, notice: PlatformNotice): Promise<DeliveryResult> {
      try {
        let last: APIMessage | undefined;
        for (const message of discordNoticeMessages(notice)) {
          last = await call(() => webhook.send({ ...message, ...author, ...noMentions }));
        }
        const channelId = last?.channel_id ?? discord.channel;
        return last?.id ? { ok: true, ref: { channel: "discord", channelId, messageId: last.id } } : { ok: true };
      } catch (err) {
        return failed(err);
      }
    },
    async closeNotice(ref: NoticeRef, notice: PlatformNotice, closed: string): Promise<DeliveryResult> {
      try {
        if (ref.channel !== "discord") throw new Error(`a ${ref.channel} notice cannot be closed on Discord`);
        if (ref.channelId !== discord.channel) {
          throw new Error(`a notice in channel ${ref.channelId} does not belong to this assistant`);
        }
        await call(() =>
          webhook.editMessage(ref.messageId, {
            components: discordClosedComponents(notice, closed),
            ...noMentions,
          }),
        );
        return { ok: true };
      } catch (err) {
        return failed(err);
      }
    },
    async sendFile(_userId: string, file: OutgoingFile): Promise<DeliveryResult> {
      try {
        await call(() =>
          webhook.send({
            content: file.caption,
            files: [{ attachment: file.bytes, name: file.name }],
            ...author,
            ...noMentions,
          }),
        );
        return { ok: true };
      } catch (err) {
        const error = sanitizeError(err, token);
        if (error.code === 40005 || error.status === 413) return { ...failed(error), linkInstead: true };
        return failed(error);
      }
    },
  };
}
