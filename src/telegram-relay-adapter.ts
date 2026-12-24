// Telegram through the one bot Cerase keeps for every company. The bot is on
// the relay, so this adapter holds no token and no Telegram id: the person is
// the route of their topic, and every call is an operation on it.
//
// The assistant with a bot of its own is telegram-adapter.ts; both draw
// notices and status lines with the same functions.

import type { ChatAdapter, DeliveryResult, OutgoingFile, StatusLine } from "./chat-adapter.js";
import type { AgentConfig } from "./config.js";
import type { Dispatcher } from "./dispatcher.js";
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
import { startTypingKeepalive } from "./typing-keepalive.js";

const logger = makeLogger("cerase-acp.telegram-relay");

const SEND_ATTEMPTS = 3;
const LONGEST_WAIT_MS = 60_000;

const failed = (err: unknown): { ok: false; error: Error } => ({
  ok: false,
  error: err instanceof Error ? err : new Error(String(err)),
});

export function createTelegramRelayAdapter(agent: AgentConfig, dispatcher: Dispatcher, chats: RelayChats): ChatAdapter {
  let detach: (() => void) | undefined;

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

  async function receive(message: ChatMessage): Promise<void> {
    const { route, text } = message;
    if (message.files.length > 0) {
      logger.warn({ agentId: agent.id, files: message.files.length }, "files on the Cerase app do not travel yet");
    }
    if (!text) return;
    if (Date.now() - message.sentAt > KEPT_MESSAGE_MAX_AGE_MS) {
      await dispatcher.tellKeptMessagesExpired(agent.id, route, [text]);
      return;
    }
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
        receive(message).catch((err: unknown) => {
          logger.error({ err, agentId: agent.id }, "telegram message handler threw");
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
        try {
          await send(route, { text: chunk });
          return { ok: true };
        } catch (err) {
          return failed(err);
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
    async sendFile(_route: string, _file: OutgoingFile): Promise<DeliveryResult> {
      return { ok: false, linkInstead: true, error: new Error("files on the Cerase app go as a link") };
    },
  };
}
