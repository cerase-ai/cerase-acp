// Telegram through the one bot Cerase keeps for every company. The bot is on
// the relay, so this adapter holds no token and no Telegram id: the person is
// the route of their topic, and every call is an operation on it.
//
// The assistant with a bot of its own is telegram-adapter.ts; both draw
// notices and status lines with the same functions.

import type { ChatAdapter, DeliveryResult, OutgoingFile, StatusLine } from "./chat-adapter.js";
import type { AgentConfig } from "./config.js";
import type { Dispatcher } from "./dispatcher.js";
import {
  buildOversizeNotice,
  effectiveMaxMb,
  InboundTooLarge,
  ingestInboundAttachments,
  prependUploadMarker,
} from "./inbound-attachments.js";
import { makeLogger } from "./logger.js";
import { KEPT_MESSAGE_MAX_AGE_MS } from "./pending-messages.js";
import {
  type NoticeRef,
  type PlatformNotice,
  telegramClosedNoticeKeyboard,
  telegramClosedNoticeMessage,
  telegramNoticeMessages,
} from "./platform-notice.js";
import type { ChatMessage, RelayChats } from "./relay/chats.js";
import { RelayOpError } from "./relay/client.js";
import { messageStatusLine } from "./status-line.js";
import { TELEGRAM_MESSAGE_MAX_CHARS, telegramVisibleText, toTelegramHtml } from "./telegram-format.js";
import { detectLanguage } from "./turn-meta.js";
import { startTypingKeepalive } from "./typing-keepalive.js";

const logger = makeLogger("cerase-acp.telegram-relay");

const SEND_ATTEMPTS = 3;
const LONGEST_WAIT_MS = 60_000;
const CAPTION_LIMIT = 1024;
const MB = 1024 * 1024;

// A relay `invalid` rejects the arguments before sending and a Telegram 400 is
// mapped to `refused`: both prove the first message was not delivered.
const MARKUP_REFUSAL_CODES = new Set(["invalid", "refused"]);

const failed = (err: unknown): { ok: false; error: Error } => ({
  ok: false,
  error: err instanceof Error ? err : new Error(String(err)),
});

export function createTelegramRelayAdapter(agent: AgentConfig, dispatcher: Dispatcher, chats: RelayChats): ChatAdapter {
  let detach: (() => void) | undefined;
  const preparing = new Map<string, Promise<void>>();

  /** Send, waiting out the vendor's own limit, and answer the message's reference. */
  async function send(route: string, args: Record<string, unknown>): Promise<string | undefined> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const result = (await chats.op(route, "send", args)) as { message_refs?: unknown };
        const ref = Array.isArray(result.message_refs) ? result.message_refs[0] : undefined;
        return typeof ref === "string" ? ref : undefined;
      } catch (err) {
        const wait = err instanceof RelayOpError && err.code === "rate_limited" ? (err.retryAfterMs ?? 1000) : null;
        if (wait === null || wait > LONGEST_WAIT_MS || attempt === SEND_ATTEMPTS) throw err;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  async function fetchFile(route: string, ref: string, maxBytes = effectiveMaxMb("telegram") * MB): Promise<Buffer> {
    try {
      return await chats.download(route, ref, maxBytes);
    } catch (err) {
      if (err instanceof RelayOpError && err.code === "too_large") throw new InboundTooLarge(undefined);
      throw err;
    }
  }

  /** The text for the assistant, with the person's files in its workspace; empty when there is none. */
  async function prepare(message: ChatMessage): Promise<string> {
    const { route } = message;
    if (Date.now() - message.sentAt > KEPT_MESSAGE_MAX_AGE_MS) {
      const said = message.text || message.files.map((file) => file.name).join(", ");
      if (said) await dispatcher.tellKeptMessagesExpired(agent.id, route, [said]);
      return "";
    }
    const { stored, rejected } = await ingestInboundAttachments(
      `cerase-${agent.id}`,
      message.files.map((file) => ({ name: file.name, url: file.ref, sizeBytes: file.sizeBytes })),
      "telegram",
      { fetcher: (ref, _headers, maxBytes) => fetchFile(message.files[0]!.route, ref, maxBytes) },
    );
    const notice = buildOversizeNotice(rejected, "telegram", detectLanguage(message.text));
    if (notice) await dispatcher.sendSystemMessage(agent.id, route, notice);
    return prependUploadMarker(message.text, stored);
  }

  async function answer(route: string, text: string): Promise<void> {
    // Telegram shows a chat action for about 5 seconds.
    const stopTyping = startTypingKeepalive(
      { sendTyping: () => chats.op(route, "typing", {}) },
      { intervalMs: 4_000, maxTicks: 75 },
    );
    try {
      await dispatcher.handleMessage(agent.id, route, text);
    } finally {
      void stopTyping();
    }
  }

  return {
    agentId: agent.id,
    async start() {
      detach?.();
      detach = chats.attach(agent.id, (message) => {
        const threw = (err: unknown) => logger.error({ err, agentId: agent.id }, "telegram message handler threw");
        // One after the other, so a text does not overtake the file it is about.
        const { route } = message;
        const turn = (preparing.get(route) ?? Promise.resolve())
          .then(() => prepare(message))
          .then((text) => {
            // Not waited for: the next message may stop this turn.
            if (text) answer(route, text).catch(threw);
          })
          .catch(threw);
        preparing.set(route, turn);
        void turn.then(() => {
          if (preparing.get(route) === turn) preparing.delete(route);
        });
      });
    },
    async stop() {
      detach?.();
      detach = undefined;
    },
    ready: () => chats.connected(),
    makeSendTarget(route: string) {
      return async (chunk: string): Promise<DeliveryResult> => {
        const html = toTelegramHtml(chunk);
        if (telegramVisibleText(html).length > TELEGRAM_MESSAGE_MAX_CHARS) {
          try {
            await send(route, { text: chunk });
            return { ok: true };
          } catch (err) {
            return failed(err);
          }
        }
        try {
          await send(route, { text: html, html: true });
          return { ok: true };
        } catch (err) {
          if (!(err instanceof RelayOpError) || !MARKUP_REFUSAL_CODES.has(err.code)) return failed(err);
          try {
            await send(route, { text: chunk });
            return { ok: true };
          } catch (plainErr) {
            return failed(plainErr);
          }
        }
      };
    },
    statusLine(route: string): StatusLine {
      return messageStatusLine<string>(
        {
          post: async (text) => {
            const ref = await send(route, { text, silent: true });
            if (ref === undefined) throw new Error("telegram gave the status line no message");
            return ref;
          },
          edit: async (ref, text) => {
            await chats.op(route, "edit", { message_ref: ref, text });
          },
          remove: async (ref) => {
            await chats.op(route, "delete", { message_ref: ref });
          },
        },
        { agentId: agent.id, userId: route, channel: "telegram" },
      );
    },
    async sendNotice(route: string, notice: PlatformNotice): Promise<DeliveryResult> {
      try {
        const spelledOut = telegramNoticeMessages(notice, true);
        let last: string | undefined;
        for (const [i, message] of telegramNoticeMessages(notice).entries()) {
          if (!message.button) {
            last = await send(route, { text: message.html, html: true });
            continue;
          }
          const buttons = [{ text: message.button.label, url: message.button.url }];
          try {
            last = await send(route, { text: message.html, html: true, buttons });
          } catch (err) {
            // A button whose address Telegram or the relay will not open.
            if (!(err instanceof RelayOpError) || !["button_refused", "invalid"].includes(err.code)) throw err;
            last = await send(route, { text: spelledOut[i]!.html, html: true });
          }
        }
        return last === undefined ? { ok: true } : { ok: true, ref: { channel: "telegram", route, message: last } };
      } catch (err) {
        return failed(err);
      }
    },
    async closeNotice(ref: NoticeRef, notice: PlatformNotice, closed: string): Promise<DeliveryResult> {
      try {
        if (ref.channel !== "telegram" || !("route" in ref)) {
          throw new Error("this notice was not posted through the Cerase app");
        }
        await chats.op(ref.route, "edit", {
          message_ref: ref.message,
          text: telegramClosedNoticeMessage(notice, closed),
          html: true,
          buttons: telegramClosedNoticeKeyboard(notice, closed).flat(),
        });
        return { ok: true };
      } catch (err) {
        return failed(err);
      }
    },
    async sendFile(route: string, file: OutgoingFile): Promise<DeliveryResult> {
      try {
        const caption = file.caption;
        // A sentence longer than a caption holds goes ahead of the file.
        if (caption !== undefined && caption.length > CAPTION_LIMIT) await send(route, { text: caption });
        await chats.upload(route, {
          name: file.name,
          bytes: file.bytes,
          ...(caption !== undefined && caption.length <= CAPTION_LIMIT ? { caption } : {}),
        });
        return { ok: true };
      } catch (err) {
        if (err instanceof RelayOpError && err.code === "too_large") return { ...failed(err), linkInstead: true };
        return failed(err);
      }
    },
  };
}
