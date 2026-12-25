// «Collega Telegram»: the machine asks for a one-use code, the person opens it
// in the chat and answers there, and the machine finishes once they have
// recognised the account in their own console. A stranger's code links nobody,
// because the console shows whose account answered.

import type { Logger } from "pino";
import {
  DISCORD_API,
  type DiscordApp,
  discordChannel,
  discordCreateChannel,
  discordCreateWebhook,
  discordDeleteChannel,
  discordDeleteWebhook,
  discordLeaveGuild,
  discordMember,
  discordRenameChannel,
  discordWebhook,
} from "./discord-install.js";
import { VendorError } from "./server.js";
import { type Address, type Route, StoreError } from "./store.js";

const ANSWER_PATTERN = /^link:([A-Za-z0-9_-]{24}):(yes|no)$/;
const START_PATTERN = /^\/start(?:@\w+)?(?:\s+(\S+))?\s*$/;
const MAX_REFERENCE = 128;
const REPLY_INTERVAL_MS = 30_000;

const TEXTS = {
  it: {
    question: (company: string) =>
      `${company} vuole collegare questo account Telegram a Cerase. Se l'hai chiesto tu, premi «Collega».`,
    yes: "Collega",
    no: "Non sono io",
    answered: "Quasi fatto: torna su Cerase e conferma che questo account è il tuo.",
    refused: "Annullato: questo account non è stato collegato.",
    invalid: "Questo collegamento è scaduto o è già stato usato. Apri Cerase e premi di nuovo «Collega Telegram».",
    begin: "Per parlare qui con i tuoi assistenti, apri Cerase e premi «Collega Telegram».",
  },
  en: {
    question: (company: string) =>
      `${company} wants to link this Telegram account to Cerase. If you asked for it, press “Link”.`,
    yes: "Link",
    no: "It wasn't me",
    answered: "Almost done: go back to Cerase and confirm that this account is yours.",
    refused: "Cancelled: this account was not linked.",
    invalid: "This link has expired or was already used. Open Cerase and press “Link Telegram” again.",
    begin: "To talk to your assistants here, open Cerase and press “Link Telegram”.",
  },
};

export type LinkState = "waiting" | "opened" | "answered" | "gone";

export interface LinkStore {
  startLink(l: {
    machine: string;
    person: string;
    channel: string;
    language: string;
  }): Promise<{ link: string; code: string; expiresAt: number }>;
  openLink(
    channel: string,
    code: string,
    chat: string,
  ): Promise<{ link: string; company: string; language: string } | null>;
  answerLink(channel: string, link: string, chat: string, name: string): Promise<{ language: string } | null>;
  refuseLink(channel: string, link: string, chat: string): Promise<{ language: string } | null>;
  linkState(machine: string, link: string): Promise<{ state: LinkState; name?: string }>;
  finishLink(machine: string, link: string): Promise<string>;
  finishWorkspace(machine: string, link: string): Promise<Record<string, string> | null>;
  workspaceMachine(channel: string, workspace: string): Promise<string | null>;
  addRoute(route: {
    machine: string;
    person: string;
    assistant: string;
    language: string;
    address: Address;
  }): Promise<{ route: string }>;
  get(route: string): Route | null;
  removeRoute(machine: string, route: string): Promise<void>;
  leaveWorkspace(machine: string, channel: string, workspace: string): Promise<void>;
  dropLink(machine: string, link: string): Promise<void>;
}

function textsFor(language: unknown): (typeof TEXTS)["it"] {
  return typeof language === "string" && language.toLowerCase().startsWith("it") ? TEXTS.it : TEXTS.en;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reference(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_REFERENCE) {
    throw new VendorError("invalid");
  }
  return value;
}

function channelName(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new VendorError("invalid");
  return value.toLowerCase().replaceAll(" ", "-").slice(0, 100);
}

/** The machine's side: every `link.*`, `channel.*`, `route.*` and `workspace.*` operation, which names no route to act on. */
export function linkOperations(o: {
  store: LinkStore;
  bot: () => string | null;
  /** The address of the page that links a Slack workspace, or null while the relay has no Slack app. */
  slackPage?: () => string | null;
  /** The address of the page that links a Discord server or account, or null while the relay has no Discord app. */
  discordPage?: () => string | null;
  discord?: () => DiscordApp | null;
  discordBaseUrl?: string;
  log?: Logger;
}): (request: { machine: string; kind: string; args: Record<string, unknown> }) => Promise<unknown> {
  return async ({ machine, kind, args }) => {
    try {
      switch (kind) {
        case "link.start": {
          const person = reference(args.person);
          const language = reference(args.language);
          if (args.channel === "slack") {
            const page = o.slackPage?.() ?? null;
            if (page === null) throw new VendorError("not_configured");
            const started = await o.store.startLink({ machine, person, channel: "slack", language });
            return { link: started.link, url: `${page}?code=${started.code}`, expires_at: started.expiresAt };
          }
          if (args.channel === "discord") {
            const subject = args.subject;
            if (subject !== "server" && subject !== "person") throw new VendorError("invalid");
            const page = o.discordPage?.() ?? null;
            if (page === null) throw new VendorError("not_configured");
            const channel = subject === "server" ? "discord" : "discord-person";
            const started = await o.store.startLink({ machine, person, channel, language });
            return {
              link: started.link,
              url: `${page}?code=${started.code}&subject=${subject}`,
              expires_at: started.expiresAt,
            };
          }
          if (args.channel !== "telegram") throw new VendorError("invalid");
          const bot = o.bot();
          if (bot === null) throw new VendorError("not_configured");
          const started = await o.store.startLink({ machine, person, channel: "telegram", language });
          return {
            link: started.link,
            url: `https://t.me/${bot}?start=${started.code}`,
            expires_at: started.expiresAt,
          };
        }
        case "link.state":
          return await o.store.linkState(machine, reference(args.link));
        case "link.finish": {
          const link = reference(args.link);
          return (await o.store.finishWorkspace(machine, link)) ?? { route: await o.store.finishLink(machine, link) };
        }
        case "link.drop":
          await o.store.dropLink(machine, reference(args.link));
          return {};
        case "channel.open": {
          if (args.channel !== "discord") throw new VendorError("invalid");
          const workspace = reference(args.workspace);
          const user = reference(args.user);
          const name = channelName(args.name);
          const person = reference(args.person);
          const assistant = reference(args.assistant);
          const language = reference(args.language);
          if ((await o.store.workspaceMachine("discord", workspace)) !== machine) {
            throw new VendorError("route_refused");
          }
          const app = o.discord?.() ?? null;
          if (app === null) throw new VendorError("not_configured");
          const baseUrl = o.discordBaseUrl ?? DISCORD_API;
          if (!(await discordMember(baseUrl, app.token, workspace, user))) {
            throw new VendorError("not_a_member");
          }
          const chat = await discordCreateChannel({
            baseUrl,
            botToken: app.token,
            guild: workspace,
            name,
            userId: user,
            botId: app.clientId,
          });
          let webhook: { id: string; token: string };
          try {
            webhook = await discordCreateWebhook({
              baseUrl,
              botToken: app.token,
              channel: chat,
              name: "Cerase",
            });
          } catch (error) {
            await discordDeleteChannel(baseUrl, app.token, chat).catch(() => {});
            throw error;
          }
          try {
            const added = await o.store.addRoute({
              machine,
              person,
              assistant,
              language,
              address: { channel: "discord", workspace, chat, topic: "" },
            });
            return { route: added.route, chat, webhook };
          } catch (error) {
            await discordDeleteChannel(baseUrl, app.token, chat).catch(() => {});
            throw error;
          }
        }
        case "channel.rename": {
          if (args.channel !== "discord") throw new VendorError("invalid");
          const routeId = reference(args.route);
          const name = channelName(args.name);
          const route = o.store.get(routeId);
          if (route === null || route.machine !== machine || route.channel !== "discord") {
            throw new VendorError("route_refused");
          }
          const app = o.discord?.() ?? null;
          if (app === null) throw new VendorError("not_configured");
          const renamed = await discordRenameChannel(
            o.discordBaseUrl ?? DISCORD_API,
            app.token,
            route.address.chat,
            name,
          );
          if (renamed === "not_found") {
            await o.store.removeRoute(machine, routeId);
            throw new VendorError("route_refused");
          }
          if (renamed === "missing_access") throw new VendorError("refused");
          return {};
        }
        case "channel.close": {
          if (args.channel !== "discord") throw new VendorError("invalid");
          const routeId = reference(args.route);
          const webhook = reference(args.webhook_id);
          const route = o.store.get(routeId);
          if (route === null) return {};
          if (route.machine !== machine || route.channel !== "discord") {
            throw new VendorError("route_refused");
          }
          const app = o.discord?.() ?? null;
          if (app === null) throw new VendorError("not_configured");
          const baseUrl = o.discordBaseUrl ?? DISCORD_API;
          const found = await discordWebhook(baseUrl, app.token, webhook);
          if (found !== null) {
            if (found.channel_id !== route.address.chat) throw new VendorError("route_refused");
            await discordDeleteWebhook(baseUrl, app.token, webhook);
          }
          const channel = await discordChannel(baseUrl, app.token, route.address.chat);
          if (channel !== null) {
            const prefix = route.language.toLowerCase().startsWith("it") ? "chiuso-" : "closed-";
            await discordRenameChannel(
              baseUrl,
              app.token,
              route.address.chat,
              `${prefix}${channel.name}`.slice(0, 100),
            );
          }
          await o.store.removeRoute(machine, routeId);
          return {};
        }
        case "route.add": {
          // A channel the box made in its own workspace: on Slack the box holds the token that makes channels.
          if (args.channel !== "slack") throw new VendorError("invalid");
          const workspace = reference(args.workspace);
          const asked = {
            machine,
            person: reference(args.person),
            assistant: reference(args.assistant),
            language: reference(args.language),
            address: { channel: "slack", workspace, chat: reference(args.chat), topic: "" },
          };
          if ((await o.store.workspaceMachine("slack", workspace)) !== machine) throw new VendorError("route_refused");
          return { route: (await o.store.addRoute(asked)).route };
        }
        case "route.drop":
          await o.store.removeRoute(machine, reference(args.route));
          return {};
        case "workspace.leave": {
          if (args.channel !== "slack" && args.channel !== "discord") throw new VendorError("invalid");
          const workspace = reference(args.workspace);
          if (args.channel === "slack") {
            await o.store.leaveWorkspace(machine, "slack", workspace);
            return {};
          }
          await o.store.leaveWorkspace(machine, "discord", workspace);
          const app = o.discord?.() ?? null;
          if (app === null) {
            o.log?.warn({ channel: "discord", code: "not_configured" }, "discord bot did not leave server");
            return {};
          }
          try {
            await discordLeaveGuild(o.discordBaseUrl ?? DISCORD_API, app.token, workspace);
          } catch (error) {
            const code = error instanceof VendorError ? error.code : "unknown";
            o.log?.warn({ channel: "discord", code }, "discord bot did not leave server");
          }
          return {};
        }
        default:
          throw new VendorError("unknown_kind");
      }
    } catch (error) {
      if (error instanceof StoreError) {
        throw new VendorError(error.code === "unknown_route" ? "route_refused" : error.code);
      }
      throw error;
    }
  };
}

/** The chat's side: `/start` and the two buttons. Null when the update is about neither. */
export function telegramLinking(o: {
  store: LinkStore;
  linked: (chat: string) => boolean;
  call: (method: string, body: Record<string, unknown>) => Promise<unknown>;
  log: Logger;
  now?: () => number;
}): { handle(update: Record<string, unknown>): Promise<number | null> } {
  const now = o.now ?? (() => Date.now());
  const lastReply = new Map<string, number>();

  /** Strangers can write to the bot, so one chat gets one of these answers every 30 seconds. */
  async function replyOnceInAWhile(chat: string, text: string): Promise<void> {
    const at = now();
    for (const [key, sent] of lastReply) if (at - sent >= REPLY_INTERVAL_MS) lastReply.delete(key);
    if (lastReply.has(chat)) return;
    lastReply.set(chat, at);
    await o.call("sendMessage", { chat_id: chat, text }).catch(() => lastReply.delete(chat));
  }

  async function opened(chat: string, code: string, language: unknown): Promise<number> {
    const link = await o.store.openLink("telegram", code, chat);
    if (link === null) {
      await replyOnceInAWhile(chat, textsFor(language).invalid);
      return 200;
    }
    const texts = textsFor(link.language);
    await o.call("sendMessage", {
      chat_id: chat,
      text: texts.question(link.company),
      reply_markup: {
        inline_keyboard: [
          [{ text: texts.yes, callback_data: `link:${link.link}:yes` }],
          [{ text: texts.no, callback_data: `link:${link.link}:no` }],
        ],
      },
    });
    return 200;
  }

  async function pressed(query: Record<string, unknown>): Promise<number> {
    const message = query.message;
    const from = query.from;
    if (!isRecord(message) || !isRecord(from) || !isRecord(message.chat)) return 200;
    if (typeof from.id !== "number" || message.chat.id !== from.id) return 200;
    const answer = typeof query.data === "string" ? ANSWER_PATTERN.exec(query.data) : null;
    if (!answer) return 200;
    const chat = String(from.id);
    const link = answer[1]!;
    const said =
      answer[2] === "yes"
        ? await o.store.answerLink("telegram", link, chat, accountName(from))
        : await o.store.refuseLink("telegram", link, chat);
    const texts = textsFor(said?.language ?? from.language_code);
    const text = said === null ? texts.invalid : answer[2] === "yes" ? texts.answered : texts.refused;
    // The answer is stored: a failure here leaves old buttons on screen and loses nothing.
    await Promise.allSettled([
      o.call("answerCallbackQuery", { callback_query_id: query.id }),
      o.call("editMessageText", { chat_id: chat, message_id: message.message_id, text }),
    ]);
    return 200;
  }

  async function handle(update: Record<string, unknown>): Promise<number | null> {
    try {
      if (isRecord(update.callback_query)) return await pressed(update.callback_query);
      const message = update.message;
      if (!isRecord(message) || !isRecord(message.chat) || !isRecord(message.from)) return null;
      if (message.chat.type !== "private" || message.chat.id !== message.from.id) return null;
      const start = typeof message.text === "string" ? START_PATTERN.exec(message.text) : null;
      if (!start) return null;
      const chat = String(message.chat.id);
      if (start[1] !== undefined) return await opened(chat, start[1], message.from.language_code);
      if (!o.linked(chat)) await replyOnceInAWhile(chat, textsFor(message.from.language_code).begin);
      return 200;
    } catch (error) {
      // Telegram delivers the update again after a 503, and every step can be repeated.
      const code = error instanceof VendorError || error instanceof StoreError ? error.code : "unknown";
      o.log.warn({ channel: "telegram", code }, "telegram link step failed");
      return error instanceof VendorError && error.code !== "vendor_unavailable" ? 200 : 503;
    }
  }

  return { handle };
}

function accountName(from: Record<string, unknown>): string {
  const names = [from.first_name, from.last_name].filter((part): part is string => typeof part === "string");
  const username = typeof from.username === "string" ? `(@${from.username})` : "";
  return [...names, username]
    .filter((part) => part.length > 0)
    .join(" ")
    .slice(0, MAX_REFERENCE);
}
