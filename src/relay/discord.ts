// What Discord sends the relay: turns a gateway dispatch into an event for the
// box of the channel it was written in, and checks a stored Discord app.

import type { Logger } from "pino";
import { makeLogger } from "../logger.js";
import type { EventFrame } from "./protocol.js";
import type { DeliveryResult } from "./server.js";
import type { Address, Route } from "./store.js";

const DEFAULT_API_BASE = "https://discord.com/api/v10";
const CHECK_TIMEOUT_MS = 10_000;
const ID_PATTERN = /^\d{1,20}$/;
const MESSAGE_CONTENT_FLAGS = (1 << 18) | (1 << 19);
const DISCORD_EPOCH_MS = 1420070400000n;
const CHECK_FAILED = "discord application check failed";

export type DiscordAppCheck = "refused" | "no_message_content" | { bot: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function idOf(value: unknown): string | null {
  return typeof value === "string" && ID_PATTERN.test(value) ? value : null;
}

function filesOf(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((file: unknown) => {
    if (!isRecord(file)) return [];
    const url = text(file.url);
    if (url === null) return [];
    return [
      {
        kind: "file",
        url,
        ...(typeof file.filename === "string" ? { name: file.filename } : {}),
        ...(typeof file.content_type === "string" ? { mime: file.content_type } : {}),
        ...(typeof file.size === "number" ? { size: file.size } : {}),
      },
    ];
  });
}

/** A person's message, or null for everything else Discord reports. */
export function discordMessage(
  type: string,
  data: unknown,
): { address: Address; frame: Omit<EventFrame, "t" | "route"> } | null {
  if (type !== "MESSAGE_CREATE" || !isRecord(data)) return null;
  const author = data.author;
  if (!isRecord(author)) return null;
  if (author.bot === true) return null;
  if (data.webhook_id !== undefined) return null;
  const kind = data.type === undefined ? 0 : data.type;
  if (kind !== 0 && kind !== 19) return null;
  const guild = idOf(data.guild_id);
  const chat = idOf(data.channel_id);
  const id = idOf(data.id);
  const sender = idOf(author.id);
  if (guild === null || chat === null || id === null || sender === null) return null;
  const said = typeof data.content === "string" ? data.content : "";
  const files = filesOf(data.attachments);
  if (said.length === 0 && files.length === 0) return null;
  return {
    address: { channel: "discord", workspace: guild, chat, topic: "" },
    frame: {
      id: `dc-${id}`,
      channel: "discord",
      vendor_id: id,
      order: id,
      sent_at: Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS),
      payload: { type: "message", text: said, files, sender, message_id: id },
    },
  };
}

/** The gateway dispatch handler: hands each message to its route's box and logs the outcome. */
export function discordInbound(o: {
  store: { routeAt(address: Address): Route | null };
  relay: { deliver(event: EventFrame): Promise<DeliveryResult> };
  log?: Logger;
}): (type: string, data: Record<string, unknown>) => void {
  const log = o.log ?? makeLogger("cerase-acp.relay.discord");
  return (type, data) => {
    try {
      const message = discordMessage(type, data);
      if (message === null) return;
      const route = o.store.routeAt(message.address);
      if (route === null) return;
      const started = Date.now();
      void (async () => {
        let result: DeliveryResult;
        try {
          result = await o.relay.deliver({ t: "event", route: route.route, ...message.frame });
        } catch {
          result = "unreachable";
        }
        log.info(
          { machine: route.machine, channel: "discord", result, ms: Math.max(0, Date.now() - started) },
          "discord event",
        );
      })().catch(() => {});
    } catch {
      // A dispatch handler never throws back into the gateway session.
    }
  };
}

async function requestJson(fetcher: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(CHECK_FAILED));
    }, CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([fetcher(url, { ...init, signal: controller.signal }), timeout]);
  } catch {
    throw new Error(CHECK_FAILED);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Whether Discord recognises the app, can read message content and issues a client-credentials token. */
export async function checkDiscordApp(
  app: { token: string; clientId: string; clientSecret: string },
  base = DEFAULT_API_BASE,
  fetcher: typeof fetch = fetch,
): Promise<DiscordAppCheck> {
  const root = base.replace(/\/$/, "");
  const first = await requestJson(fetcher, `${root}/applications/@me`, {
    method: "GET",
    headers: { Authorization: `Bot ${app.token}` },
  });
  if (first.status === 401) return "refused";
  if (first.status !== 200) throw new Error(CHECK_FAILED);
  let application: unknown;
  try {
    application = await first.json();
  } catch {
    throw new Error(CHECK_FAILED);
  }
  if (!isRecord(application)) throw new Error(CHECK_FAILED);
  if (application.id !== app.clientId) return "refused";
  const flags = typeof application.flags === "number" ? application.flags : 0;
  if ((flags & MESSAGE_CONTENT_FLAGS) === 0) return "no_message_content";

  const basic = Buffer.from(`${app.clientId}:${app.clientSecret}`, "utf8").toString("base64");
  const second = await requestJson(fetcher, `${root}/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "client_credentials", scope: "identify" }).toString(),
  });
  if (second.status === 400 || second.status === 401) return "refused";
  if (!second.ok) throw new Error(CHECK_FAILED);
  const bot = isRecord(application.bot) ? text(application.bot.username) : null;
  const name = bot ?? text(application.name);
  if (name === null) throw new Error(CHECK_FAILED);
  return { bot: name };
}
