// Reads the Discord messages a gateway session missed, oldest first, and hands
// each one to its channel's box before asking for the next.

import type { Logger } from "pino";
import { makeLogger } from "../logger.js";
import { discordMessage } from "./discord.js";
import type { EventFrame } from "./protocol.js";
import { type DeliveryResult, VendorError } from "./server.js";
import type { Address, Route } from "./store.js";

const DISCORD_EPOCH_MS = 1420070400000n;
const MISSED_WINDOW_MS = 47 * 60 * 60 * 1000;
const PAGE_SIZE = 100;
const MAX_MESSAGES = 500;
const RATE_LIMIT_WAIT_MAX_MS = 30_000;
const RATE_LIMIT_ATTEMPTS_MAX = 20;
const REQUEST_TIMEOUT_MS = 10_000;
const ID_PATTERN = /^\d{1,20}$/;

export interface ReadMissedOptions {
  store: { routeAt(address: Address): Route | null };
  relay: { deliver(event: EventFrame): Promise<DeliveryResult> };
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  log?: Logger;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function idOf(value: unknown): string | null {
  return typeof value === "string" && ID_PATTERN.test(value) ? value : null;
}

/** The Discord id whose time is `ms`. */
export function discordIdAt(ms: number): string {
  const delta = BigInt(Math.trunc(ms)) - DISCORD_EPOCH_MS;
  return ((delta > 0n ? delta : 0n) << 22n).toString();
}

/** The time a Discord id holds, or null for anything that is not an id. */
export function discordIdTime(id: string): number | null {
  if (!ID_PATTERN.test(id)) return null;
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function failure(status: number): VendorError {
  if (status === 401 || status === 403) return new VendorError("refused");
  if (status >= 400 && status < 500) return new VendorError("refused");
  return new VendorError("vendor_unavailable");
}

function retryAfterMsOf(value: unknown, headers: Headers | undefined): number {
  if (isRecord(value) && typeof value.retry_after === "number" && Number.isFinite(value.retry_after)) {
    return Math.max(0, value.retry_after * 1000);
  }
  const header = headers?.get("retry-after");
  if (header !== null && header !== undefined) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  }
  return 1000;
}

/** Reads a channel's messages after an id, oldest first, up to 500. Concurrent reads of one channel share a result. */
export function readMissed(o: ReadMissedOptions): (address: Address, after: string) => Promise<number> {
  const fetcher = o.fetch ?? fetch;
  const root = o.baseUrl.replace(/\/+$/, "");
  const log = o.log ?? makeLogger("cerase-acp.relay.discord-missed");
  const running = new Map<string, Promise<number>>();

  async function page(channel: string, after: string): Promise<unknown[]> {
    const url = `${root}/channels/${encodeURIComponent(channel)}/messages?after=${after}&limit=${PAGE_SIZE}`;
    let waited = 0;
    let attempts = 0;
    for (;;) {
      let response: Response;
      try {
        response = await fetcher(url, {
          method: "GET",
          headers: { Authorization: `Bot ${o.token}` },
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch {
        throw new VendorError("vendor_unavailable");
      }
      if (response.status !== 429) {
        if (!response.ok) throw failure(response.status);
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          throw new VendorError("vendor_unavailable");
        }
        if (!Array.isArray(body)) throw new VendorError("vendor_unavailable");
        return body;
      }
      attempts += 1;
      let retryAfterMs = 1000;
      try {
        retryAfterMs = retryAfterMsOf(await response.json(), response.headers);
      } catch {
        retryAfterMs = retryAfterMsOf(null, response.headers);
      }
      const remaining = RATE_LIMIT_WAIT_MAX_MS - waited;
      if (remaining <= 0 || attempts > RATE_LIMIT_ATTEMPTS_MAX) {
        throw new VendorError("rate_limited", { retryAfterMs });
      }
      const wait = Math.min(retryAfterMs, remaining);
      if (wait > 0) await sleep(wait);
      waited += wait;
    }
  }

  async function read(address: Address, after: string): Promise<number> {
    if (!ID_PATTERN.test(after)) throw new VendorError("invalid");
    const started = Date.now();
    const floor = BigInt(discordIdAt(started - MISSED_WINDOW_MS));
    let cursor = BigInt(after);
    if (cursor < floor) cursor = floor;
    let machine = o.store.routeAt(address)?.machine ?? null;
    let count = 0;
    let readMessages = 0;
    try {
      for (;;) {
        const pageAfter = cursor;
        const items = await page(address.chat, pageAfter.toString());
        if (items.length === 0) break;
        const identified = items.flatMap((item) => {
          if (!isRecord(item)) return [];
          const id = idOf(item.id);
          if (id === null) return [];
          return [{ id, value: item }];
        });
        let highest = pageAfter;
        for (const entry of identified) {
          const id = BigInt(entry.id);
          if (id > highest) highest = id;
        }
        const ordered = identified
          .filter((entry) => BigInt(entry.id) > pageAfter)
          .sort((left, right) => {
            const l = BigInt(left.id);
            const r = BigInt(right.id);
            return l < r ? -1 : l > r ? 1 : 0;
          });
        for (const entry of ordered) {
          const message = discordMessage("MESSAGE_CREATE", { ...entry.value, guild_id: address.workspace });
          if (message === null) continue;
          const route = o.store.routeAt(message.address);
          if (route === null) continue;
          machine = route.machine;
          count += 1;
          try {
            await o.relay.deliver({ t: "event", route: route.route, ...message.frame });
          } catch {
            // A delivery that cannot reach its box is left for the box to ask for again.
          }
        }
        readMessages += items.length;
        if (highest <= pageAfter) break;
        cursor = highest;
        if (items.length < PAGE_SIZE || readMessages >= MAX_MESSAGES) break;
      }
      return count;
    } finally {
      log.info(
        { machine, channel: "discord", count, ms: Math.max(0, Date.now() - started) },
        "discord missed messages",
      );
    }
  }

  return (address, after) => {
    const key = JSON.stringify([address.channel, address.workspace, address.chat]);
    const existing = running.get(key);
    if (existing) return existing;
    const pending = read(address, after).finally(() => {
      if (running.get(key) === pending) running.delete(key);
    });
    running.set(key, pending);
    return pending;
  };
}
