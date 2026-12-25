// Slack through the one app Cerase keeps for every company. What a person
// writes comes from the relay, and the answers go from here to Slack with the
// workspace's token, which every assistant of the company shares. An assistant
// has a private channel of its own and posts there under its own name.
//
// The assistant with a Slack app of its own is slack-adapter.ts; both write
// with the same functions (slack-chat.ts).

import { isSlackFile } from "./channel-attachments.js";
import type { ChatAdapter } from "./chat-adapter.js";
import type { AgentConfig } from "./config.js";
import type { Dispatcher } from "./dispatcher.js";
import { buildOversizeNotice, ingestInboundAttachments, prependUploadMarker } from "./inbound-attachments.js";
import { makeLogger } from "./logger.js";
import { KEPT_MESSAGE_MAX_AGE_MS } from "./pending-messages.js";
import type { ChatMessage, RelayChats } from "./relay/chats.js";
import { slackChat } from "./slack-chat.js";
import { readSlackText } from "./slack-text.js";
import { slackWorkspace } from "./slack-workspace.js";
import { detectLanguage } from "./turn-meta.js";

const logger = makeLogger("cerase-acp.slack-relay");

export function createSlackRelayAdapter(
  agent: AgentConfig,
  dispatcher: Dispatcher,
  chats: RelayChats,
  o: { apiUrl?: string } = {},
): ChatAdapter {
  const { bot_token: token, slack } = agent;
  if (!token || !slack) {
    throw new Error(`agent "${agent.id}" is on the Cerase app of Slack without its workspace's token or its channel`);
  }
  const workspace = slackWorkspace(token, o);
  let detach: (() => void) | undefined;
  let preparing: Promise<void> = Promise.resolve();

  /** The text for the assistant, with the person's files in its workspace; empty when there is none. */
  async function prepare(message: ChatMessage): Promise<string> {
    const { route } = message;
    // Anybody invited to the channel can write in it.
    if (message.sender === undefined || !slack!.people.includes(message.sender)) {
      logger.info({ agentId: agent.id }, "a message from somebody this assistant takes no orders from was not read");
      return "";
    }
    const text = readSlackText(message.text);
    if (Date.now() - message.sentAt > KEPT_MESSAGE_MAX_AGE_MS) {
      const said = text || message.files.map((file) => file.name).join(", ");
      if (said) await dispatcher.tellKeptMessagesExpired(agent.id, route, [said]);
      return "";
    }
    const { stored, rejected } = await ingestInboundAttachments(
      `cerase-${agent.id}`,
      message.files
        .filter((file) => isSlackFile(file.ref))
        .map((file) => ({ name: file.name, url: file.ref, sizeBytes: file.sizeBytes })),
      "slack",
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const notice = buildOversizeNotice(rejected, "slack", detectLanguage(text));
    if (notice) await dispatcher.sendSystemMessage(agent.id, route, notice);
    return prependUploadMarker(text, stored);
  }

  return {
    agentId: agent.id,
    async start() {
      detach?.();
      detach = undefined;
      // A refused token keeps the assistant from showing as connected.
      await workspace.client.auth.test();
      detach = chats.attach(agent.id, (message) => {
        const threw = (err: unknown) => logger.error({ err, agentId: agent.id }, "slack message handler threw");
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
    ...slackChat({
      agentId: agent.id,
      client: () => workspace.client,
      postTo: () => slack.channel,
      uploadTo: async () => slack.channel,
      author: { username: slack.name, ...(slack.icon_url ? { icon_url: slack.icon_url } : {}) },
      mayEditStatus: () => workspace.takeStatusEdit(),
    }),
  };
}
