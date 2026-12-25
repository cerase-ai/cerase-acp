// What an assistant writes on Slack, whoever's app it writes with: its own
// (slack-adapter.ts) or the one Cerase keeps for every company
// (slack-relay-adapter.ts). The two differ in where a message is posted and
// under which name.

import type { webApi } from "@slack/bolt";
import type { ChatAdapter, DeliveryResult, OutgoingFile, StatusLine } from "./chat-adapter.js";
import { type NoticeRef, type PlatformNotice, slackNoticeMessage } from "./platform-notice.js";
import { messageStatusLine } from "./status-line.js";
import { toChatText } from "./workspace-chat-format.js";

/**
 * The refusals that mean this file cannot be uploaded by this app: a token
 * without `files:write` (`missing_scope`, `not_allowed_token_type`) and a file
 * past the workspace's cap (`file_too_large`). Each asks for a link instead.
 */
const LINK_INSTEAD_CODES = new Set(["missing_scope", "not_allowed_token_type", "file_too_large"]);

/** The Slack Web API error code an Error carries, when it is one the API named. */
function slackRefusalCode(err: unknown): string | undefined {
  const data = (err as { data?: { error?: unknown } } | null)?.data;
  return typeof data?.error === "string" ? data.error : undefined;
}

const failed = (err: unknown): { ok: false; error: Error } => ({
  ok: false,
  error: err instanceof Error ? err : new Error(String(err)),
});

type SlackChat = Required<
  Pick<ChatAdapter, "makeSendTarget" | "statusLine" | "sendNotice" | "closeNotice" | "sendFile">
>;

export function slackChat(o: {
  agentId: string;
  /** The app's client; throws while the adapter has not started. */
  client: () => webApi.WebClient;
  /** Where a message to this person is posted: a user id, which Slack takes for their direct message, or a channel. */
  postTo: (userId: string) => string;
  /** The conversation a file to this person is uploaded to. */
  uploadTo: (userId: string) => Promise<string>;
  /** The name and portrait a message carries in place of the app's. */
  author?: { username: string; icon_url?: string };
  /** Whether a status line may be edited now. Absent, it always may. */
  mayEditStatus?: () => boolean;
}): SlackChat {
  return {
    // Every method returns a refusal, or a "not started" state, as
    // `{ ok: false }` rather than throwing, so it travels up the SendQueue →
    // Dispatcher → inject status truthfully.
    makeSendTarget(userId: string) {
      return async (chunk: string): Promise<DeliveryResult> => {
        try {
          // Slack reads Markdown in markdown_text and refuses it beside text.
          // No unfurl: a link in an answer often opens something only its person
          // may see, and Slack's card would show the sign-in page it was given.
          await o.client().chat.postMessage({
            channel: o.postTo(userId),
            markdown_text: chunk,
            unfurl_links: false,
            unfurl_media: false,
            ...o.author,
          });
          return { ok: true };
        } catch (err) {
          return failed(err);
        }
      };
    },
    // One message, edited with chat.update and deleted with chat.delete when
    // the turn ends. Both name the conversation Slack answered the post with,
    // which in a direct message is not the user id the post was sent to.
    statusLine(userId: string): StatusLine {
      return messageStatusLine<{ channel: string; ts: string }>(
        {
          post: async (text) => {
            const posted = await o.client().chat.postMessage({ channel: o.postTo(userId), text, ...o.author });
            if (!posted.channel || !posted.ts) throw new Error("Slack named no message for the status line");
            return { channel: posted.channel, ts: posted.ts };
          },
          edit: async (message, text) => {
            if (o.mayEditStatus && !o.mayEditStatus()) return;
            await o.client().chat.update({ channel: message.channel, ts: message.ts, text });
          },
          remove: async (message) => {
            await o.client().chat.delete({ channel: message.channel, ts: message.ts });
          },
        },
        { agentId: o.agentId, userId, channel: "slack" },
      );
    },
    async sendNotice(userId: string, notice: PlatformNotice): Promise<DeliveryResult> {
      try {
        const chat = o.client().chat;
        const { text, blocks } = slackNoticeMessage(notice);
        // `text` is the notice spelled out, which is what a notification shows.
        // No unfurl: the button is the link, and a preview card under it would
        // be a second box saying the same thing.
        // The blocks are built SDK-free in platform-notice.ts, in Block Kit's
        // own JSON, so they are typed here as the call takes them.
        const post = chat.postMessage.bind(chat);
        const posted = (await post({
          channel: o.postTo(userId),
          text,
          blocks,
          unfurl_links: false,
          unfurl_media: false,
          ...o.author,
        } as unknown as Parameters<typeof post>[0])) as { channel?: string; ts?: string } | undefined;
        // The conversation Slack answers with, not the user id it was sent
        // to: an edit names the conversation the message is in.
        return posted?.channel && posted.ts
          ? { ok: true, ref: { channel: "slack", channelId: posted.channel, ts: posted.ts } }
          : { ok: true };
      } catch (err) {
        return failed(err);
      }
    },
    async closeNotice(ref: NoticeRef, notice: PlatformNotice, closed: string): Promise<DeliveryResult> {
      // Slack draws no button that cannot be pressed: the blocks are sent again
      // with how the notice ended in the button's place.
      try {
        if (ref.channel !== "slack") throw new Error(`a ${ref.channel} notice cannot be closed on Slack`);
        const chat = o.client().chat;
        const { text, blocks } = slackNoticeMessage(notice, closed);
        const update = chat.update.bind(chat);
        await update({ channel: ref.channelId, ts: ref.ts, text, blocks } as unknown as Parameters<typeof update>[0]);
        return { ok: true };
      } catch (err) {
        return failed(err);
      }
    },
    async sendFile(userId: string, file: OutgoingFile): Promise<DeliveryResult> {
      try {
        const files = o.client().files;
        // A comment rides on the upload, so the sentence that introduces the
        // file and the file arrive as one message.
        await files.uploadV2({
          channel_id: await o.uploadTo(userId),
          file: file.bytes,
          filename: file.name,
          // initial_comment takes Slack's own markup, not Markdown.
          ...(file.caption !== undefined ? { initial_comment: toChatText(file.caption) } : {}),
        });
        return { ok: true };
      } catch (err) {
        const code = slackRefusalCode(err);
        if (code !== undefined && LINK_INSTEAD_CODES.has(code)) return { ...failed(err), linkInstead: true };
        return failed(err);
      }
    },
  };
}
