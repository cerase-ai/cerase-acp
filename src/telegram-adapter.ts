// Telegram chat adapter: one bot per agent, private chats only, through
// telegraf over long polling, so the appliance exposes no webhook.
//
// start() resolves once Telegram has accepted the bot's token and rejects when
// Telegram refuses it, so the bridge reports the agent down and retries it.
// While a turn runs the typing action is refreshed every 4 s. The files a
// person sends (documents, photos, voice, audio and video) are fetched through
// getFileLink into the slot's workspace. A file the assistant attaches goes
// out as a document, up to Telegram's 50 MB cap; past it, or when Telegram
// answers the upload with a 413, the adapter asks the bridge to send a link
// instead.
//
// A platform notice is a quoted block under a bold heading, in Telegram's HTML,
// with its link in an inline URL button (platform-notice.ts). Telegram refuses
// a button whose address it will not open, a host it cannot resolve for one,
// and the notice is then sent again with the address spelled out.
//
// The turn's status line is a message of the bot's own, edited in place and
// deleted when the turn ends (turn-status.ts).
//
// Not handled: group chats and channels, slash commands, buttons other than
// the notice's link, and editing a message while the answer streams.
//
// Allowlist enforcement is the dispatcher's responsibility, as on every
// channel; this adapter hands it the user id and the text.

import type { Telegraf } from "telegraf";
import { extractTelegramFiles, type TelegramMessageLike } from "./channel-attachments.js";
import type { ChatAdapter, DeliveryResult, OutgoingFile, StatusLine } from "./chat-adapter.js";
import type { AgentConfig } from "./config.js";
import type { Dispatcher } from "./dispatcher.js";
import {
  buildOversizeNotice,
  effectiveMaxMb,
  ingestInboundAttachments,
  prependUploadMarker,
} from "./inbound-attachments.js";
import { makeLogger } from "./logger.js";
import {
  type NoticeRef,
  type PlatformNotice,
  telegramClosedNoticeKeyboard,
  telegramClosedNoticeMessage,
  telegramNoticeMessages,
} from "./platform-notice.js";
import { messageStatusLine } from "./status-line.js";
import { TELEGRAM_MESSAGE_MAX_CHARS, telegramVisibleText, toTelegramHtml } from "./telegram-format.js";
import { detectLanguage } from "./turn-meta.js";
import { startTypingKeepalive } from "./typing-keepalive.js";

const logger = makeLogger("cerase-acp.telegram");

/** Telegram refuses a bot's document past 50 MB, and answers the upload with a 413. */
const TELEGRAM_DOCUMENT_LIMIT_BYTES = 50 * 1024 * 1024;

/**
 * Telegram's refusal of an upload for its size, whether the SDK put the status
 * on the Error's own code or in the API answer it carries.
 */
function isDocumentTooLarge(err: unknown): boolean {
  const e = err as { code?: unknown; response?: { error_code?: unknown } } | null;
  return e?.code === 413 || e?.response?.error_code === 413;
}

/**
 * Telegram's refusal of a message for its button: a 400 whose description names
 * the button or its URL («BUTTON_URL_INVALID», «Wrong HTTP URL»). Any other
 * refusal is the send failing, and is reported as one.
 */
export function isButtonRefusal(err: unknown): boolean {
  const response = (err as { response?: { error_code?: unknown; description?: unknown } } | null)?.response;
  return (
    response?.error_code === 400 && typeof response.description === "string" && /button|url/i.test(response.description)
  );
}

/**
 * Telegram's refusal of a message's markup: a 400 whose description says it
 * cannot parse the entities. Any other refusal is the send failing.
 */
export function isMarkupRefusal(err: unknown): boolean {
  const e = err as {
    error_code?: unknown;
    description?: unknown;
    response?: { error_code?: unknown; description?: unknown };
  } | null;
  const code = e?.response?.error_code ?? e?.error_code;
  const description = e?.response?.description ?? e?.description;
  return code === 400 && typeof description === "string" && /can['’]t parse entities/i.test(description);
}

export function createTelegramAdapter(agent: AgentConfig, dispatcher: Dispatcher): ChatAdapter {
  if (!agent.bot_token) {
    throw new Error(
      `agent "${agent.id}" channel='telegram' has no bot_token (BotFather token) — caught at config load via superRefine`,
    );
  }

  // Lazy-loaded SDK client. Real Telegraf type — the default Context
  // generic is fine for the DM-only handlers below.
  let bot: Telegraf | undefined;
  let stopped = false;

  return {
    agentId: agent.id,
    async start() {
      // Lazy import: only pulled in when the bridge actually instantiates
      // a Telegram adapter. Avoids loading the telegraf dependency in
      // appliances configured solely for Discord / Slack / Workspace Chat.
      const { Telegraf } = await import("telegraf");
      bot = new Telegraf(agent.bot_token!);

      bot.on("text", async (ctx: { from?: { id: number }; chat?: { id: number }; message?: { text?: string } }) => {
        try {
          // 1:1 DMs only: chat.id === from.id is Telegram's "private
          // chat with this user" invariant. Reject everything else
          // (group chats, channels) so the bot stays scoped to the
          // ChatAdapter DM contract.
          if (!ctx.from || !ctx.chat || ctx.from.id !== ctx.chat.id) return;
          const userId = String(ctx.from.id);
          const text = ctx.message?.text ?? "";
          if (!text) return;
          // Telegram shows "typing…" ~5s per sendChatAction — keep it
          // alive for the duration of the turn, stopping on every exit
          // path.
          const chatId = ctx.chat.id;
          const stopTyping = startTypingKeepalive(
            { sendTyping: () => bot!.telegram.sendChatAction(chatId, "typing") },
            // Telegram displays a chat action for ~5s (Discord ~10s) —
            // tick inside that window so the indicator never flickers.
            { intervalMs: 4_000, maxTicks: 75 },
          );
          try {
            await dispatcher.handleMessage(agent.id, userId, text);
          } finally {
            stopTyping();
          }
        } catch (err) {
          logger.error({ err, agentId: agent.id }, "telegram text handler threw");
        }
      });

      // Inbound attachments. Telegram delivers media as separate
      // update types (document/photo/voice/audio/video), each carrying a
      // file_id we resolve to a download URL via getFileLink, then run through
      // the shared ingest + the [Uploaded files: …] marker the
      // message-attachment-receiver skill reads. The caption is the body text.
      const mediaHandler = async (ctx: {
        from?: { id: number };
        chat?: { id: number };
        message?: TelegramMessageLike & { caption?: string };
        telegram: { getFileLink(fileId: string): Promise<URL> };
      }) => {
        try {
          if (!ctx.from || !ctx.chat || ctx.from.id !== ctx.chat.id) return;
          const userId = String(ctx.from.id);
          const caption = ctx.message?.caption ?? "";
          const refs = extractTelegramFiles(ctx.message);
          const files: { name: string; url: string; sizeBytes?: number }[] = [];
          const capBytes = effectiveMaxMb("telegram") * 1024 * 1024;
          for (const ref of refs) {
            // Over the cap by the size Telegram reports: no link is asked for,
            // and the ingest refuses it from that size without a download.
            if (ref.sizeBytes !== undefined && ref.sizeBytes > capBytes) {
              files.push({ name: ref.name, url: "", sizeBytes: ref.sizeBytes });
              continue;
            }
            try {
              const link = await ctx.telegram.getFileLink(ref.fileId);
              files.push({ name: ref.name, url: link.href, sizeBytes: ref.sizeBytes });
            } catch (err) {
              logger.warn({ err, agentId: agent.id, fileId: ref.fileId }, "telegram getFileLink failed — skipped");
            }
          }
          const { stored, rejected } = await ingestInboundAttachments(`cerase-${agent.id}`, files, "telegram");
          const text = prependUploadMarker(caption, stored);
          // Notify before the empty-message
          // early-return, so an all-oversize/no-caption upload isn't silent.
          const notice = buildOversizeNotice(rejected, "telegram", detectLanguage(caption));
          if (notice) {
            await dispatcher.sendSystemMessage(agent.id, userId, notice);
          }
          if (!text) return; // nothing downloaded and no caption
          await dispatcher.handleMessage(agent.id, userId, text);
        } catch (err) {
          logger.error({ err, agentId: agent.id }, "telegram media handler threw");
        }
      };
      for (const kind of ["document", "photo", "voice", "audio", "video"] as const) {
        bot.on(kind, mediaHandler);
      }

      bot.catch((err: unknown) => {
        logger.error({ err, agentId: agent.id }, "telegraf reported error");
      });

      // Long polling, which needs no public webhook. launch() settles only
      // when polling ends, so start() waits for its onLaunch callback instead:
      // telegraf calls it once Telegram has answered getMe, which is where a
      // token Telegram refuses is rejected. A launch that rejects before that
      // rejects start(), so the bridge reports the channel down and retries it,
      // instead of counting a bot that never connected as started.
      const connecting = bot;
      await new Promise<void>((resolve, reject) => {
        let connected = false;
        connecting
          .launch({}, () => {
            connected = true;
            resolve();
          })
          .catch((err: unknown) => {
            if (!connected) {
              reject(err);
              return;
            }
            if (!stopped) {
              logger.error({ err, agentId: agent.id }, "telegraf polling stopped with an error");
            }
          });
      });
      logger.info({ agentId: agent.id }, "telegraf bot connected (long polling)");
    },
    async stop() {
      stopped = true;
      try {
        bot?.stop("SIGTERM");
      } catch (err) {
        logger.warn({ err, agentId: agent.id }, "error during telegram bot stop");
      }
    },
    // A message in the private chat, edited in place and deleted when the turn
    // ends, sent without a notification. The typing action the text handler
    // keeps up comes back at its next refresh.
    statusLine(userId: string): StatusLine {
      const telegram = () => {
        if (!bot) throw new Error(`telegram adapter for agent "${agent.id}" not started — no status line`);
        return bot.telegram;
      };
      return messageStatusLine<number>(
        {
          post: async (text) => (await telegram().sendMessage(userId, text, { disable_notification: true })).message_id,
          edit: async (messageId, text) => {
            await telegram().editMessageText(userId, messageId, undefined, text);
          },
          remove: async (messageId) => {
            await telegram().deleteMessage(userId, messageId);
          },
        },
        { agentId: agent.id, userId, channel: "telegram" },
      );
    },
    async sendNotice(userId: string, notice: PlatformNotice): Promise<DeliveryResult> {
      try {
        if (!bot) {
          throw new Error(`telegram adapter for agent "${agent.id}" not started — refusing to sendMessage`);
        }
        const telegram = bot.telegram;
        const plain = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };
        const messages = telegramNoticeMessages(notice);
        let last: { message_id?: number } | undefined;
        for (const [i, message] of messages.entries()) {
          if (!message.button) {
            last = await telegram.sendMessage(userId, message.html, plain);
            continue;
          }
          try {
            last = await telegram.sendMessage(userId, message.html, {
              ...plain,
              reply_markup: { inline_keyboard: [[{ text: message.button.label, url: message.button.url }]] },
            });
          } catch (err) {
            if (!isButtonRefusal(err)) throw err;
            logger.warn(
              { agentId: agent.id, reason: (err as Error).message },
              "telegram refused the notice's button; sent again with the address spelled out",
            );
            last = await telegram.sendMessage(userId, telegramNoticeMessages(notice, true)[i]!.html, plain);
          }
        }
        // The last message carries the button, or the address in its place.
        return typeof last?.message_id === "number"
          ? { ok: true, ref: { channel: "telegram", chatId: userId, messageId: last.message_id } }
          : { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    },
    async closeNotice(ref: NoticeRef, notice: PlatformNotice, closed: string): Promise<DeliveryResult> {
      // The message is written again as posted, its button reading how the
      // notice ended and still opening the page, which shows what was decided.
      try {
        if (ref.channel !== "telegram") throw new Error(`a ${ref.channel} notice cannot be closed on Telegram`);
        if (!("chatId" in ref)) throw new Error("this notice was posted by the Cerase bot");
        if (!bot) throw new Error(`telegram adapter for agent "${agent.id}" not started — refusing to edit`);
        await bot.telegram.editMessageText(
          ref.chatId,
          ref.messageId,
          undefined,
          telegramClosedNoticeMessage(notice, closed),
          {
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
            reply_markup: { inline_keyboard: telegramClosedNoticeKeyboard(notice, closed) },
          },
        );
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    },
    async sendFile(userId: string, file: OutgoingFile): Promise<DeliveryResult> {
      // Telegram caps a bot's document at 50 MB, and an over-limit upload is
      // refused with a 413. Both mean the channel cannot carry this one, not
      // that it was lost, so they ask the bridge for a link.
      if (file.bytes.length > TELEGRAM_DOCUMENT_LIMIT_BYTES) {
        return {
          ok: false,
          linkInstead: true,
          error: new Error("the file is over Telegram's 50 MB document limit"),
        };
      }
      try {
        if (!bot) {
          throw new Error(`telegram adapter for agent "${agent.id}" not started — refusing to sendDocument`);
        }
        // A caption rides on the document itself, so the sentence that
        // introduces the file and the file arrive as one message.
        await bot.telegram.sendDocument(
          userId,
          { source: file.bytes, filename: file.name },
          file.caption !== undefined ? { caption: file.caption } : undefined,
        );
        return { ok: true };
      } catch (err) {
        if (isDocumentTooLarge(err)) {
          return { ok: false, linkInstead: true, error: err instanceof Error ? err : new Error(String(err)) };
        }
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    },
    makeSendTarget(userId: string) {
      return async (chunk: string): Promise<DeliveryResult> => {
        // A sendMessage failure (or a "not started" state)
        // is returned as `{ ok: false }` rather than thrown, so the failure
        // travels up the SendQueue → Dispatcher → inject status truthfully.
        try {
          if (!bot) {
            throw new Error(`telegram adapter for agent "${agent.id}" not started — refusing to sendMessage`);
          }
          const html = toTelegramHtml(chunk);
          if (telegramVisibleText(html).length > TELEGRAM_MESSAGE_MAX_CHARS) {
            await bot.telegram.sendMessage(userId, chunk);
            return { ok: true };
          }
          try {
            await bot.telegram.sendMessage(userId, html, {
              parse_mode: "HTML",
              link_preview_options: { is_disabled: true },
            });
          } catch (err) {
            if (!isMarkupRefusal(err)) throw err;
            await bot.telegram.sendMessage(userId, chunk);
          }
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
        }
      };
    },
  };
}
