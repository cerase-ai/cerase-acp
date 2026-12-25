// The relay's process: settings, its public HTTP and WebSocket server, and its
// administration server on another port.

import { createHash, createPublicKey, type KeyObject, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Pool } from "pg";
import type { Logger } from "pino";
import { makeLogger } from "../logger.js";
import { checkDiscordApp, discordInbound } from "./discord.js";
import { discordGateway } from "./discord-gateway.js";
import { DISCORD_API, DISCORD_LINK_PATH, type DiscordApp, discordInstall } from "./discord-install.js";
import { discordIdAt, discordIdTime, readMissed } from "./discord-missed.js";
import { fileTransfers } from "./files.js";
import { type ChannelApi, guardedVendor } from "./guard.js";
import { linkOperations, telegramLinking } from "./linking.js";
import { RelayServer, type RelayTimings, VendorError } from "./server.js";
import type { RelaySettings } from "./settings.js";
import { slackWebhook } from "./slack.js";
import { SLACK_LINK_PATH, type SlackApp, slackAppIsKnown, slackInstall } from "./slack-install.js";
import { type Address, RouteStore, StoreError } from "./store.js";
import { secretMatches, telegramAdmin, telegramApi, telegramWebhook } from "./telegram.js";
import { Vault } from "./vault.js";

export interface RelayApp {
  readonly port: number;
  readonly adminPort: number;
  drain(): Promise<void>;
  stop(): Promise<void>;
}

export interface StartRelayOptions {
  settings: RelaySettings;
  apis?: Record<string, ChannelApi>;
  timings?: Partial<RelayTimings>;
  reloadMs?: number;
  log?: Logger;
  telegramBaseUrl?: string;
  slackBaseUrl?: string;
  discordBaseUrl?: string;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_HOOK_BODY_BYTES = 256 * 1024;
const HTTP_TIMEOUT_MS = 10_000;
const FILE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_RELOAD_MS = 20_000;
const ADMIN_PREFIX = "Bearer ";
const TELEGRAM_TOKEN_PATTERN = /^[0-9]{5,20}:[A-Za-z0-9_-]{30,100}$/;
const SLACK_APP_PATTERNS: Record<string, RegExp> = {
  client_id: /^[0-9]{5,20}\.[0-9]{5,20}$/,
  client_secret: /^[0-9a-f]{32}$/,
  signing_secret: /^[0-9a-f]{32}$/,
};
const DISCORD_APP_PATTERNS: Record<string, RegExp> = {
  token: /^[A-Za-z0-9_.-]{50,120}$/,
  client_id: /^\d{17,20}$/,
  client_secret: /^[A-Za-z0-9_-]{20,64}$/,
};
const DISCORD_INTENTS = 1 | 512 | 32768;
const PACER_CALLS_PER_SECOND = 25;
const PACER_SHARE = 0.5;
const PACER_MAX_WAITING = 200;

class BodyTooLargeError extends Error {
  constructor() {
    super("body too large");
    this.name = "BodyTooLargeError";
  }
}

class BadBodyError extends Error {
  constructor() {
    super("bad body");
    this.name = "BadBodyError";
  }
}

type BodyRead = { ok: true; value: Record<string, unknown> } | { ok: false; status: 400 | 413 };

function safeErrorName(error: unknown): string {
  if (error instanceof Error) {
    const name = error.name;
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(name)) return name;
  }
  return "unknown";
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text, "utf8"),
    "Cache-Control": "no-store",
  });
  res.end(text);
}

function sendEmpty(res: ServerResponse, status: number): void {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status);
  res.end();
}

function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = req.headers["content-length"];
    if (typeof declared === "string") {
      const length = Number(declared);
      if (Number.isFinite(length) && length > maxBytes) {
        req.resume();
        reject(new BodyTooLargeError());
        return;
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    function finish(settle: () => void): void {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      settle();
    }

    function onData(chunk: Buffer | string): void {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        chunks.length = 0;
        req.off("data", onData);
        req.resume();
        finish(() => reject(new BodyTooLargeError()));
        return;
      }
      chunks.push(buf);
    }

    function onEnd(): void {
      finish(() => resolve(Buffer.concat(chunks)));
    }

    function onError(): void {
      finish(() => reject(new BadBodyError()));
    }

    function onAborted(): void {
      finish(() => reject(new BadBodyError()));
    }

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function parseJsonObject(body: Buffer): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

async function readJsonObject(req: IncomingMessage): Promise<BodyRead> {
  let body: Buffer;
  try {
    body = await readBody(req);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return { ok: false, status: 413 };
    return { ok: false, status: 400 };
  }
  const value = parseJsonObject(body);
  if (value === null) return { ok: false, status: 400 };
  return { ok: true, value };
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  return value;
}

function storeErrorAnswer(error: unknown): { status: number; error: string } | null {
  if (!(error instanceof StoreError)) return null;
  switch (error.code) {
    case "unavailable":
      return { status: 503, error: "unavailable" };
    case "unknown_machine":
      return { status: 404, error: "unknown_machine" };
    case "unknown_route":
      return { status: 404, error: "unknown_route" };
    case "taken":
      return { status: 409, error: "taken" };
    case "invalid_link":
      return { status: 400, error: "invalid_link" };
  }
  return null;
}

function listenServer(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port);
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function addressPort(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server has no port");
  return address.port;
}

export async function startRelay(options: StartRelayOptions): Promise<RelayApp> {
  const { settings } = options;
  const log = options.log ?? makeLogger("cerase-acp.relay");
  const reloadMs = options.reloadMs ?? DEFAULT_RELOAD_MS;
  const vault = new Vault({ lookupKey: settings.lookupKey, sealKey: settings.sealKey });
  const store = await RouteStore.open({
    databaseUrl: settings.databaseUrl,
    vault,
    reloadMs,
    log,
  });

  let pool: Pool | undefined;
  let relay: RelayServer | undefined;
  let publicServer: Server | undefined;
  let adminServer: Server | undefined;
  let refreshTimer: NodeJS.Timeout | undefined;
  let stopDiscordOnFailure: (() => Promise<void>) | undefined;

  try {
    const adminPool = new Pool({
      connectionString: settings.databaseUrl,
      connectionTimeoutMillis: 1000,
      statement_timeout: 1500,
      query_timeout: 1500,
      max: 2,
    });
    pool = adminPool;
    adminPool.on("error", (error) => {
      log.warn({ error: safeErrorName(error) }, "relay admin pool error");
    });

    const machines = new Map<string, { machine: string; company: string }>();
    let cacheVersion = 0;
    let refreshRunning = false;
    let stopped = false;
    let draining = false;
    let drainPromise: Promise<void> | undefined;
    let stopping: Promise<void> | undefined;

    async function refreshMachines(): Promise<void> {
      if (refreshRunning || stopped) return;
      refreshRunning = true;
      try {
        const version = cacheVersion;
        const result = await adminPool.query<{ machine: string; company: string }>(
          "SELECT machine, company FROM machines",
        );
        if (stopped || version !== cacheVersion) return;
        const next = new Map<string, { machine: string; company: string }>();
        for (const row of result.rows) next.set(row.machine, { machine: row.machine, company: row.company });
        machines.clear();
        for (const entry of next.values()) machines.set(entry.machine, entry);
      } catch (error) {
        log.warn({ error: safeErrorName(error) }, "relay machine list refresh failed");
      } finally {
        refreshRunning = false;
      }
    }

    await refreshMachines();

    const expectedTokenDigest = createHash("sha256").update(settings.adminToken, "utf8").digest();
    const telegramToken = (): string | null => {
      const channel = store.channel("telegram");
      return channel !== null && typeof channel.token === "string" ? channel.token : null;
    };
    const defaultTelegramApi = telegramApi({
      token: telegramToken,
      ...(options.telegramBaseUrl !== undefined ? { baseUrl: options.telegramBaseUrl } : {}),
    });
    const apis: Record<string, ChannelApi> = { telegram: defaultTelegramApi, ...(options.apis ?? {}) };
    const slackApp = (): SlackApp | null => {
      const found = store.channel("slack");
      return found?.client_id && found.client_secret
        ? { clientId: found.client_id, clientSecret: found.client_secret }
        : null;
    };
    const discordApp = (): DiscordApp | null => {
      const found = store.channel("discord");
      return found?.token && found.client_id && found.client_secret
        ? { clientId: found.client_id, clientSecret: found.client_secret, token: found.token }
        : null;
    };
    const currentRelay = new RelayServer({
      copy: settings.copy,
      directory: store,
      routes: store,
      vendor: guardedVendor({
        store,
        vault,
        apis,
        link: linkOperations({
          store,
          bot: () => store.channel("telegram")?.bot ?? null,
          slackPage: () =>
            slackApp() === null || !settings.publicUrl ? null : `${settings.publicUrl}${SLACK_LINK_PATH}`,
          discordPage: () =>
            discordApp() === null || !settings.publicUrl ? null : `${settings.publicUrl}${DISCORD_LINK_PATH}`,
          discord: discordApp,
          discordBaseUrl: options.discordBaseUrl,
          log,
        }),
      }),
      timings: options.timings,
      pacer: {
        callsPerSecond: PACER_CALLS_PER_SECOND,
        share: () => PACER_SHARE,
        maxWaitingPerMachine: PACER_MAX_WAITING,
        chatOf: (request) => {
          const route = store.get(request.route);
          return route ? `${route.address.channel}\u0000${route.address.chat}` : request.route;
        },
        priorityOf: (request) => {
          if (request.kind === "typing") return "typing";
          if (request.kind === "file.send") return "answer";
          if (request.kind === "send" && request.args.silent !== true) return "answer";
          return "status";
        },
      },
      log,
    });
    relay = currentRelay;

    let discordMissed: { token: string; read: ReturnType<typeof readMissed> } | null = null;
    let missedFetchChain: Promise<void> = Promise.resolve();
    let missedFetchNextAt = 0;
    const missedFetch: typeof fetch = (input, init) => {
      const run = missedFetchChain.then(async () => {
        const wait = missedFetchNextAt - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        missedFetchNextAt = Date.now() + 250;
        return fetch(input, init);
      });
      missedFetchChain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    };
    function missedReader(token: string): ReturnType<typeof readMissed> {
      if (discordMissed === null || discordMissed.token !== token) {
        discordMissed = {
          token,
          read: readMissed({
            store: { routeAt: (address) => store.routeAt(address) },
            relay: { deliver: (event) => currentRelay.deliver(event) },
            baseUrl: options.discordBaseUrl ?? DISCORD_API,
            token,
            fetch: missedFetch,
            log,
          }),
        };
      }
      return discordMissed.read;
    }
    if (!Object.hasOwn(apis, "discord")) {
      apis.discord = {
        async perform({ address, kind, args }, signal) {
          if (signal.aborted) throw new VendorError("vendor_unavailable");
          if (kind !== "missed") throw new VendorError("unknown_kind");
          const after = args.after;
          if (typeof after !== "string" || !/^\d{1,20}$/.test(after)) throw new VendorError("invalid");
          const token = store.channel("discord")?.token;
          if (typeof token !== "string" || token.length === 0) throw new VendorError("not_configured");
          const count = await missedReader(token)(address, after);
          return { result: { count } };
        },
      };
    }
    const webhook = telegramWebhook({
      secret: () => {
        const channel = store.channel("telegram");
        return channel !== null && typeof channel.secret === "string" ? channel.secret : null;
      },
      store: { routeAt: (address) => store.routeAt(address) },
      vault,
      relay: {
        deliver: (event) => currentRelay.deliver(event),
        lastSeen: (machine) => currentRelay.lastSeen(machine),
      },
      notify: async (route, text) => {
        const api = apis[route.channel];
        if (!api) throw new VendorError("unknown_channel");
        const signal = AbortSignal.timeout(10_000);
        await api.perform({ address: route.address, kind: "send", args: { text } }, signal);
      },
      linking: telegramLinking({
        store,
        linked: (chat) => store.hasChat("telegram", chat),
        call: (method, body) => {
          const token = store.channel("telegram")?.token;
          if (token === undefined) throw new VendorError("not_configured");
          return telegramAdmin({
            token,
            ...(options.telegramBaseUrl !== undefined ? { baseUrl: options.telegramBaseUrl } : {}),
          }).call(method, body);
        },
        log,
      }),
      log,
    });

    const slack = slackWebhook({
      signingSecret: () => store.channel("slack")?.signing_secret ?? null,
      store: { routeAt: (address) => store.routeAt(address) },
      relay: {
        deliver: (event) => currentRelay.deliver(event),
        lastSeen: (machine) => currentRelay.lastSeen(machine),
      },
      log,
    });

    const slackPages = slackInstall({
      store,
      app: slackApp,
      publicUrl: settings.publicUrl ?? null,
      baseUrl: options.slackBaseUrl,
      log,
    });

    const discordPages = discordInstall({
      store,
      app: discordApp,
      publicUrl: settings.publicUrl ?? null,
      baseUrl: options.discordBaseUrl,
      log,
    });

    let discordSession: { token: string; gateway: ReturnType<typeof discordGateway> } | null = null;
    let discordSync: Promise<void> = Promise.resolve();
    let missedQueue: Promise<void> = Promise.resolve();

    function queueMissed(address: Address, after: string, token: string): void {
      const read = missedReader(token);
      missedQueue = missedQueue
        .then(async () => {
          await read(address, after);
        })
        .catch((error: unknown) => {
          const code = error instanceof VendorError ? error.code : "unknown";
          log.warn({ channel: "discord", code }, "discord missed read failed");
        });
    }

    function stopDiscordSession(): Promise<void> {
      const session = discordSession;
      discordSession = null;
      if (session === null) return Promise.resolve();
      return session.gateway.stop().catch(() => {});
    }
    stopDiscordOnFailure = stopDiscordSession;

    function syncDiscordGateway(): Promise<void> {
      discordSync = discordSync
        .then(async () => {
          if (stopped) return;
          const credentials = store.channel("discord");
          const token =
            credentials !== null && typeof credentials.token === "string" && credentials.token.length > 0
              ? credentials.token
              : null;
          if (draining || token === null) {
            await stopDiscordSession();
            return;
          }
          if (discordSession !== null && discordSession.token === token) return;
          await stopDiscordSession();
          if (stopped || draining) return;
          const inbound = discordInbound({
            store: { routeAt: (address) => store.routeAt(address) },
            relay: { deliver: (event) => currentRelay.deliver(event) },
            log,
          });
          let gateway: ReturnType<typeof discordGateway> | null = null;
          gateway = discordGateway({
            token,
            intents: DISCORD_INTENTS,
            onDispatch: (type, data) => {
              inbound(type, data);
              if (type !== "GUILD_CREATE") return;
              const since = gateway?.missedSince() ?? null;
              if (since === null) return;
              const guild = typeof data.id === "string" ? data.id : null;
              if (guild === null) return;
              const channels = Array.isArray(data.channels) ? data.channels : [];
              for (const item of channels) {
                if (typeof item !== "object" || item === null) continue;
                const channel = item as Record<string, unknown>;
                const chat = typeof channel.id === "string" ? channel.id : null;
                const last = typeof channel.last_message_id === "string" ? channel.last_message_id : null;
                if (chat === null || last === null) continue;
                const at = discordIdTime(last);
                if (at === null || at <= since) continue;
                const address: Address = { channel: "discord", workspace: guild, chat, topic: "" };
                if (store.routeAt(address) === null) continue;
                queueMissed(address, discordIdAt(since), token);
              }
            },
            ...(options.discordBaseUrl !== undefined ? { apiBase: options.discordBaseUrl } : {}),
            log,
          });
          discordSession = { token, gateway };
          gateway.start();
        })
        .catch(() => {});
      return discordSync;
    }

    store.onChannelChanged((channel) => {
      if (channel === "discord") void syncDiscordGateway();
    });
    await syncDiscordGateway();

    store.onRemoved((machine, keyId) => {
      if (keyId === null) {
        cacheVersion += 1;
        machines.delete(machine);
      }
      currentRelay.disconnect(machine, keyId ?? undefined);
    });

    const files = fileTransfers({
      vault,
      store,
      token: telegramToken,
      baseUrl: options.telegramBaseUrl,
      log,
    });

    async function handlePublic(req: IncomingMessage, res: ServerResponse): Promise<void> {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://localhost");
      } catch {
        req.resume();
        sendJson(res, 400, { error: "invalid" });
        return;
      }
      const { pathname } = url;
      if (pathname === "/healthz") {
        if (req.method !== "GET") req.resume();
        if (draining) sendJson(res, 503, { status: "draining" });
        else sendJson(res, 200, { status: "ok" });
        return;
      }
      if (pathname === "/files") {
        if (draining) {
          res.setHeader("connection", "close");
          sendJson(res, 503, { error: "busy" });
          return;
        }
        await files.handle(req, res);
        return;
      }
      // Only a file may take longer than this to arrive.
      const late = setTimeout(() => req.destroy(), HTTP_TIMEOUT_MS);
      req.once("close", () => clearTimeout(late));
      if (pathname === "/hooks/slack" && req.method === "POST") {
        if (draining) {
          req.resume();
          sendEmpty(res, 503);
          return;
        }
        let body: Buffer;
        try {
          body = await readBody(req, MAX_HOOK_BODY_BYTES);
        } catch (error) {
          sendEmpty(res, error instanceof BodyTooLargeError ? 413 : 400);
          return;
        }
        const header = (name: string): string | undefined => {
          const value = req.headers[name];
          return typeof value === "string" ? value : undefined;
        };
        const answer = await slack.handle({
          signature: header("x-slack-signature"),
          timestamp: header("x-slack-request-timestamp"),
          contentType: header("content-type"),
          body,
        });
        if (answer.body) sendJson(res, answer.status, answer.body);
        else sendEmpty(res, answer.status);
        return;
      }
      if (pathname === "/hooks/telegram") {
        if (req.method !== "POST") {
          req.resume();
          sendEmpty(res, 404);
          return;
        }
        if (draining) {
          req.resume();
          sendEmpty(res, 503);
          return;
        }
        const header = req.headers["x-telegram-bot-api-secret-token"];
        const provided = typeof header === "string" ? header : undefined;
        const configured = store.channel("telegram");
        const expected = configured !== null && typeof configured.secret === "string" ? configured.secret : null;
        if (!secretMatches(expected, provided)) {
          req.resume();
          sendEmpty(res, 401);
          return;
        }
        let body: Buffer;
        try {
          body = await readBody(req, MAX_HOOK_BODY_BYTES);
        } catch (error) {
          if (error instanceof BodyTooLargeError) {
            log.warn({ limit: MAX_HOOK_BODY_BYTES }, "telegram webhook body exceeds 256 KiB");
          }
          sendEmpty(res, 200);
          return;
        }
        const update = parseJsonObject(body);
        if (update === null) {
          sendEmpty(res, 200);
          return;
        }
        const status = await webhook.handle(provided, update);
        sendEmpty(res, status);
        return;
      }
      req.resume();
      let page = null;
      if (req.method === "GET") {
        page = await slackPages.handle(pathname, url.searchParams, req.headers.cookie);
        if (page === null) page = await discordPages.handle(pathname, url.searchParams, req.headers.cookie);
      }
      if (page === null) {
        sendEmpty(res, 404);
        return;
      }
      res.writeHead(page.status, page.headers);
      res.end(page.html);
    }

    async function handleDiscordApp(method: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (method === "DELETE") {
        const known = store.channel("discord") !== null;
        if (known) await store.dropChannel("discord");
        if (known) sendEmpty(res, 204);
        else sendJson(res, 404, { error: "unknown_channel" });
        return;
      }
      const read = await readJsonObject(req);
      if (!read.ok) {
        sendJson(res, read.status, { error: read.status === 413 ? "too_large" : "invalid" });
        return;
      }
      const names = Object.keys(DISCORD_APP_PATTERNS);
      const given = Object.entries(read.value).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === "string" && (DISCORD_APP_PATTERNS[entry[0]]?.test(entry[1]) ?? false),
      );
      if (given.length !== names.length || Object.keys(read.value).length !== names.length) {
        sendJson(res, 400, { error: "invalid" });
        return;
      }
      if (!settings.publicUrl) {
        sendJson(res, 409, { error: "no_public_url" });
        return;
      }
      const app = Object.fromEntries(given);
      let checked: Awaited<ReturnType<typeof checkDiscordApp>>;
      try {
        checked = await checkDiscordApp(
          { token: app.token!, clientId: app.client_id!, clientSecret: app.client_secret! },
          options.discordBaseUrl,
        );
      } catch {
        sendJson(res, 502, { error: "vendor_unavailable" });
        return;
      }
      if (checked === "refused") {
        sendJson(res, 400, { error: "refused" });
        return;
      }
      if (checked === "no_message_content") {
        sendJson(res, 400, { error: "no_message_content" });
        return;
      }
      await store.setChannel("discord", {
        token: app.token!,
        client_id: app.client_id!,
        client_secret: app.client_secret!,
        bot: checked.bot,
      });
      sendJson(res, 200, { channel: "discord", bot: checked.bot });
    }

    async function handleSlackApp(method: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (method === "DELETE") {
        const known = store.channel("slack") !== null;
        if (known) await store.dropChannel("slack");
        if (known) sendEmpty(res, 204);
        else sendJson(res, 404, { error: "unknown_channel" });
        return;
      }
      const read = await readJsonObject(req);
      if (!read.ok) {
        sendJson(res, read.status, { error: read.status === 413 ? "too_large" : "invalid" });
        return;
      }
      const names = Object.keys(SLACK_APP_PATTERNS);
      const given = Object.entries(read.value).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === "string" && (SLACK_APP_PATTERNS[entry[0]]?.test(entry[1]) ?? false),
      );
      if (given.length !== names.length || Object.keys(read.value).length !== names.length) {
        sendJson(res, 400, { error: "invalid" });
        return;
      }
      if (!settings.publicUrl) {
        sendJson(res, 409, { error: "no_public_url" });
        return;
      }
      const app = Object.fromEntries(given);
      try {
        const known = await slackAppIsKnown(
          { clientId: app.client_id!, clientSecret: app.client_secret! },
          settings.publicUrl,
          options.slackBaseUrl,
        );
        if (!known) {
          sendJson(res, 400, { error: "refused" });
          return;
        }
      } catch {
        sendJson(res, 502, { error: "vendor_unavailable" });
        return;
      }
      await store.setChannel("slack", app);
      sendJson(res, 200, { channel: "slack" });
    }

    async function handleAdmin(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const header = req.headers.authorization;
      let token = "";
      if (typeof header === "string" && header.startsWith(ADMIN_PREFIX)) {
        token = header.slice(ADMIN_PREFIX.length);
      }
      const providedDigest = createHash("sha256").update(token, "utf8").digest();
      if (!timingSafeEqual(providedDigest, expectedTokenDigest)) {
        req.resume();
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      let pathname: string;
      try {
        pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      } catch {
        req.resume();
        sendJson(res, 400, { error: "invalid" });
        return;
      }
      let segments: string[];
      try {
        segments = pathname
          .split("/")
          .slice(1)
          .map((segment) => decodeURIComponent(segment));
      } catch {
        req.resume();
        sendJson(res, 400, { error: "invalid" });
        return;
      }
      const method = req.method ?? "";

      if (segments.length === 1 && segments[0] === "machines") {
        if (method === "GET") {
          const list = [...machines.values()]
            .sort((left, right) => left.machine.localeCompare(right.machine))
            .map((entry) => ({
              machine: entry.machine,
              company: entry.company,
              connected: currentRelay.connected(entry.machine),
              lastSeen: currentRelay.lastSeen(entry.machine),
            }));
          sendJson(res, 200, list);
          return;
        }
        if (method === "POST") {
          const read = await readJsonObject(req);
          if (!read.ok) {
            sendJson(res, read.status, { error: read.status === 413 ? "too_large" : "invalid" });
            return;
          }
          const machine = nonEmptyString(read.value.machine);
          const company = nonEmptyString(read.value.company);
          if (machine === null || company === null) {
            sendJson(res, 400, { error: "invalid" });
            return;
          }
          try {
            await store.addMachine({ machine, company });
          } catch (error) {
            const answer = storeErrorAnswer(error);
            if (!answer) throw error;
            sendJson(res, answer.status, { error: answer.error });
            return;
          }
          cacheVersion += 1;
          machines.set(machine, { machine, company });
          sendEmpty(res, 201);
          return;
        }
      }

      if (segments.length === 2 && segments[0] === "machines") {
        const machine = segments[1]!;
        if (machine.length > 0 && method === "DELETE") {
          if (store.company(machine) === null) {
            sendJson(res, 404, { error: "unknown_machine" });
            return;
          }
          try {
            await store.removeMachine(machine);
          } catch (error) {
            const answer = storeErrorAnswer(error);
            if (!answer) throw error;
            sendJson(res, answer.status, { error: answer.error });
            return;
          }
          cacheVersion += 1;
          machines.delete(machine);
          sendEmpty(res, 204);
          return;
        }
      }

      if (segments.length === 3 && segments[0] === "machines" && segments[2] === "keys") {
        const machine = segments[1]!;
        if (machine.length > 0 && method === "POST") {
          const read = await readJsonObject(req);
          if (!read.ok) {
            sendJson(res, read.status, { error: read.status === 413 ? "too_large" : "invalid" });
            return;
          }
          const keyId = nonEmptyString(read.value.keyId);
          const publicKeyText = nonEmptyString(read.value.publicKey);
          if (keyId === null || publicKeyText === null) {
            sendJson(res, 400, { error: "invalid" });
            return;
          }
          let publicKey: KeyObject;
          try {
            publicKey = createPublicKey(publicKeyText);
          } catch {
            sendJson(res, 400, { error: "invalid" });
            return;
          }
          if (publicKey.asymmetricKeyType !== "ed25519") {
            sendJson(res, 400, { error: "invalid" });
            return;
          }
          try {
            await store.addKey({ machine, keyId, publicKey });
          } catch (error) {
            const answer = storeErrorAnswer(error);
            if (!answer) throw error;
            sendJson(res, answer.status, { error: answer.error });
            return;
          }
          sendEmpty(res, 201);
          return;
        }
      }

      if (segments.length === 4 && segments[0] === "machines" && segments[2] === "keys") {
        const machine = segments[1]!;
        const keyId = segments[3]!;
        if (machine.length > 0 && keyId.length > 0 && method === "DELETE") {
          const entry = await store.publicKey(keyId);
          if (!entry || entry.machine !== machine) {
            sendJson(res, 404, { error: "unknown_key" });
            return;
          }
          try {
            await store.dropKey(keyId);
          } catch (error) {
            const answer = storeErrorAnswer(error);
            if (!answer) throw error;
            sendJson(res, answer.status, { error: answer.error });
            return;
          }
          sendEmpty(res, 204);
          return;
        }
      }

      if (segments.length === 1 && segments[0] === "channels") {
        if (method === "GET") {
          const list: Array<Record<string, string>> = [];
          const telegram = store.channel("telegram");
          if (telegram !== null) {
            const entry: Record<string, string> = { channel: "telegram" };
            if (typeof telegram.bot === "string") entry.bot = telegram.bot;
            list.push(entry);
          }
          if (store.channel("slack") !== null) list.push({ channel: "slack" });
          const discord = store.channel("discord");
          if (discord !== null) {
            const state = discordSession?.gateway.state() ?? null;
            const entry: Record<string, string> = {
              channel: "discord",
              status: state?.status ?? "stopped",
            };
            if (typeof discord.bot === "string") entry.bot = discord.bot;
            if (state?.reason) entry.reason = state.reason;
            list.push(entry);
          }
          sendJson(res, 200, list);
          return;
        }
        req.resume();
        sendJson(res, 404, { error: "not_found" });
        return;
      }

      if (segments.length === 3 && segments[0] === "channels" && segments[2] === "usage" && method === "GET") {
        // One pacer serves every channel, and Telegram is the only one so far.
        if (segments[1] !== "telegram") sendJson(res, 404, { error: "unknown_channel" });
        else sendJson(res, 200, currentRelay.usage());
        return;
      }

      if (segments.length === 2 && segments[0] === "channels") {
        const channel = segments[1]!;
        if (channel === "slack" && (method === "PUT" || method === "DELETE")) {
          try {
            await handleSlackApp(method, req, res);
          } catch (error) {
            const answer = storeErrorAnswer(error);
            if (!answer) throw error;
            sendJson(res, answer.status, { error: answer.error });
          }
          return;
        }
        if (channel === "discord" && (method === "PUT" || method === "DELETE")) {
          try {
            await handleDiscordApp(method, req, res);
          } catch (error) {
            const answer = storeErrorAnswer(error);
            if (!answer) throw error;
            sendJson(res, answer.status, { error: answer.error });
          }
          return;
        }
        if (channel !== "telegram") {
          req.resume();
          sendJson(res, 404, { error: "unknown_channel" });
          return;
        }
        const telegramBase = options.telegramBaseUrl !== undefined ? { baseUrl: options.telegramBaseUrl } : {};
        if (method === "PUT") {
          const read = await readJsonObject(req);
          if (!read.ok) {
            sendJson(res, read.status, { error: read.status === 413 ? "too_large" : "invalid" });
            return;
          }
          const keys = Object.keys(read.value);
          const token = read.value.token;
          if (
            keys.length !== 1 ||
            keys[0] !== "token" ||
            typeof token !== "string" ||
            !TELEGRAM_TOKEN_PATTERN.test(token)
          ) {
            sendJson(res, 400, { error: "invalid" });
            return;
          }
          const publicUrl = settings.publicUrl ?? null;
          if (publicUrl === null) {
            sendJson(res, 409, { error: "no_public_url" });
            return;
          }
          const admin = telegramAdmin({ token, ...telegramBase });
          let me: { username: string; topics: boolean };
          try {
            me = await admin.me();
            // A topic for each assistant is how the bot works, so nobody has to switch it on at @BotFather.
            if (!me.topics) me = { ...me, topics: await admin.enableTopics() };
          } catch (error) {
            if (error instanceof VendorError && error.code === "refused") {
              sendJson(res, 400, { error: "refused" });
            } else {
              sendJson(res, 502, { error: "vendor_unavailable" });
            }
            return;
          }
          const existing = store.channel("telegram");
          const secret =
            existing !== null &&
            existing.token === token &&
            typeof existing.secret === "string" &&
            existing.secret.length > 0
              ? existing.secret
              : randomBytes(32).toString("base64url");
          try {
            await store.setChannel("telegram", { token, secret, bot: me.username });
          } catch {
            sendJson(res, 503, { error: "unavailable" });
            return;
          }
          try {
            await admin.setWebhook(`${publicUrl}/hooks/telegram`, secret);
          } catch {
            sendJson(res, 502, { error: "vendor_unavailable" });
            return;
          }
          sendJson(res, 200, { channel: "telegram", bot: me.username, topics: me.topics });
          return;
        }
        if (method === "DELETE") {
          const existing = store.channel("telegram");
          if (existing === null) {
            sendJson(res, 404, { error: "unknown_channel" });
            return;
          }
          const token = typeof existing.token === "string" ? existing.token : null;
          try {
            await store.dropChannel("telegram");
          } catch {
            sendJson(res, 503, { error: "unavailable" });
            return;
          }
          if (token !== null && token.length > 0) {
            const admin = telegramAdmin({ token, ...telegramBase });
            try {
              await admin.deleteWebhook();
            } catch (error) {
              const code = error instanceof VendorError ? error.code : safeErrorName(error);
              log.warn({ channel: "telegram", code }, "telegram deleteWebhook failed");
            }
          }
          sendEmpty(res, 204);
          return;
        }
        req.resume();
        sendJson(res, 404, { error: "not_found" });
        return;
      }

      req.resume();
      sendJson(res, 404, { error: "not_found" });
    }

    const publicHttp = createServer((req, res) => {
      void handlePublic(req, res).catch((error: unknown) => {
        log.error({ error: safeErrorName(error) }, "relay public request failed");
        if (!res.headersSent) sendJson(res, 500, { error: "internal" });
        else if (!res.writableEnded) res.end();
      });
    });
    publicServer = publicHttp;
    const adminHttp = createServer((req, res) => {
      void handleAdmin(req, res).catch((error: unknown) => {
        log.error({ error: safeErrorName(error) }, "relay admin request failed");
        if (!res.headersSent) sendJson(res, 500, { error: "internal" });
        else if (!res.writableEnded) res.end();
      });
    });
    adminServer = adminHttp;

    publicHttp.requestTimeout = FILE_TIMEOUT_MS;
    publicHttp.headersTimeout = HTTP_TIMEOUT_MS;
    adminHttp.requestTimeout = HTTP_TIMEOUT_MS;
    adminHttp.headersTimeout = HTTP_TIMEOUT_MS;

    adminHttp.on("upgrade", (_request, socket) => {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    });

    currentRelay.attach(publicHttp, "/box");
    await listenServer(publicHttp, settings.port);
    const port = addressPort(publicHttp);
    await listenServer(adminHttp, settings.adminPort);
    const adminPort = addressPort(adminHttp);

    refreshTimer = setInterval(
      () => {
        void refreshMachines();
      },
      Math.max(1, reloadMs),
    );
    log.info({ copy: settings.copy, port, adminPort }, "relay app started");

    return {
      port,
      adminPort,
      drain(): Promise<void> {
        if (!drainPromise) {
          draining = true;
          drainPromise = Promise.all([currentRelay.drain(), stopDiscordSession()]).then(() => undefined);
        }
        return drainPromise;
      },
      stop(): Promise<void> {
        if (stopping) return stopping;
        stopped = true;
        if (refreshTimer) {
          clearInterval(refreshTimer);
          refreshTimer = undefined;
        }
        stopping = (async () => {
          await discordSync;
          await stopDiscordSession();
          await currentRelay.stop();
          await closeServer(publicHttp);
          await closeServer(adminHttp);
          try {
            await adminPool.end();
          } catch {
            // The pool is already closed.
          }
          await store.close();
        })();
        return stopping;
      },
    };
  } catch (error) {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = undefined;
    }
    if (stopDiscordOnFailure) await stopDiscordOnFailure().catch(() => {});
    if (relay) await relay.stop().catch(() => {});
    if (publicServer) await closeServer(publicServer);
    if (adminServer) await closeServer(adminServer);
    if (pool) await pool.end().catch(() => {});
    await store.close().catch(() => {});
    throw error;
  }
}
