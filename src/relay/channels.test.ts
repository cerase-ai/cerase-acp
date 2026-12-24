// Channels on the relay: sealed credentials in the store, the administration
// port that sets them, the public Telegram hook, and the wiring into the relay.

import { createHmac, type KeyObject, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino, { type Logger } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type RelayApp, startRelay } from "./app.js";
import { RelayClient } from "./client.js";
import type { ChannelApi } from "./guard.js";
import { makeMachineKey } from "./handshake.js";
import { Inbox } from "./inbox.js";
import type { RelayTimings } from "./server.js";
import type { RelaySettings } from "./settings.js";
import { type Address, type Route, RouteStore } from "./store.js";
import { startPostgres, type TestPostgres } from "./testing/postgres.js";
import { Vault } from "./vault.js";

const USERNAME = "ada_prova_bot";
const CHAT_ID = "918273645501";
const CHAT_ID_NUM = Number(CHAT_ID);
const TOPIC = "77";
const TOPIC_NUM = Number(TOPIC);
const UPDATE_TEXT = "PLANTED_UPDATE_TEXT_5a6b";
const REPLY_TEXT = "PLANTED_REPLY_TEXT_7c8d";
const TELEGRAM_TOKEN = `${123456789}:${"A".repeat(35)}`;
const ENGLISH_NOTICE =
  "Your assistant can't be reached right now. Please write again later: this message was not delivered.";

const silentLog = pino({ level: "silent" }, { write() {} });

const baseTimings: Partial<RelayTimings> = {
  handshakeMs: 500,
  pingMs: 5000,
  ackMs: 200,
  drainMs: 300,
  opMemoryMs: 60000,
  reconnectMinMs: 15,
  reconnectMaxMs: 60,
  stableMs: 100,
};

type TestSettings = RelaySettings & { publicUrl: string | null };

interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
  headers: IncomingHttpHeaders;
}

interface FakeTelegram {
  baseUrl: string;
  requests: RecordedRequest[];
  respond: (request: RecordedRequest, response: ServerResponse) => void | Promise<void>;
  close(): Promise<void>;
}

function defaultTelegramAnswer(request: RecordedRequest, response: ServerResponse): void {
  response.writeHead(200, { "content-type": "application/json" });
  if (request.path.endsWith("/getMe")) {
    response.end(JSON.stringify({ ok: true, result: { username: USERNAME, has_topics_enabled: true } }));
    return;
  }
  if (request.path.endsWith("/sendMessage")) {
    response.end(JSON.stringify({ ok: true, result: { message_id: 4242 } }));
    return;
  }
  response.end(JSON.stringify({ ok: true, result: true }));
}

async function startFakeTelegram(): Promise<FakeTelegram> {
  const requests: RecordedRequest[] = [];
  let responder: (request: RecordedRequest, response: ServerResponse) => void | Promise<void> = defaultTelegramAnswer;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    if (raw.length > 0) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = {};
      }
    }
    const recorded: RecordedRequest = {
      method: request.method ?? "",
      path: request.url ?? "",
      body,
      headers: request.headers,
    };
    requests.push(recorded);
    try {
      await responder(recorded, response);
    } catch {
      if (!response.writableEnded && !response.destroyed) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: false, error_code: 500, description: "fake responder failed" }));
      }
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  let closed = false;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    get respond() {
      return responder;
    },
    set respond(value) {
      responder = value;
    },
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      server.closeIdleConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(5);
  }
}

function formsOf(value: string | Buffer): string[] {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  const forms = new Set<string>();
  if (typeof value === "string") forms.add(value);
  for (const encoding of ["base64", "base64url", "hex"] as const) {
    const encoded = bytes.toString(encoding);
    forms.add(encoded);
    forms.add(encoded.replace(/=+$/, ""));
  }
  forms.add(bytes.toString("hex").toUpperCase());
  return [...forms].filter((form) => form.length >= 12);
}

function leaksIn(text: string, values: Array<{ label: string; value: string | Buffer }>): string[] {
  const leaks = new Set<string>();
  for (const { label, value } of values) {
    for (const form of formsOf(value)) {
      if (text.includes(form)) leaks.add(label);
    }
  }
  return [...leaks];
}

function captureLogs() {
  const chunks: string[] = [];
  const log = pino(
    { level: "trace" },
    {
      write(chunk: string) {
        chunks.push(chunk);
      },
    },
  );
  return {
    log,
    raw(): string {
      return chunks.join("");
    },
    lines(): Record<string, unknown>[] {
      return chunks
        .join("")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
}

function makeKeys(): { lookupKey: Buffer; sealKey: Buffer } {
  const lookupKey = randomBytes(32);
  let sealKey = randomBytes(32);
  while (sealKey.equals(lookupKey)) sealKey = randomBytes(32);
  return { lookupKey, sealKey };
}

function makeVault(keys?: { lookupKey: Buffer; sealKey: Buffer }): Vault {
  const actual = keys ?? makeKeys();
  return new Vault({ lookupKey: actual.lookupKey, sealKey: actual.sealKey });
}

function makeSettings(overrides: Partial<TestSettings> = {}): TestSettings {
  return {
    copy: "a",
    port: 0,
    adminPort: 0,
    adminToken: randomBytes(24).toString("base64url"),
    databaseUrl: pg.url,
    publicUrl: "https://relay.example.org",
    ...makeKeys(),
    ...overrides,
  };
}

function makeInbox(): Promise<Inbox> {
  const dir = mkdtempSync(join(tmpdir(), "relay-channels-inbox-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  return Inbox.open(dir);
}

async function connectClient(options: {
  app: RelayApp;
  copy?: string;
  keyId: string;
  privateKey: KeyObject;
  onMessage?: (route: string) => unknown;
}): Promise<{ client: RelayClient; inbox: Inbox; stop: () => Promise<void> }> {
  const inbox = await makeInbox();
  const copy = options.copy ?? "a";
  const client = new RelayClient({
    copies: [{ name: copy, url: `ws://127.0.0.1:${options.app.port}/box` }],
    keyId: options.keyId,
    privateKey: options.privateKey,
    inbox,
    onMessage: options.onMessage ?? (() => {}),
    timings: baseTimings,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await client.stop();
  };
  cleanups.push(stop);
  return { client, inbox, stop };
}

function publicHttpUrl(app: RelayApp, path: string): string {
  return `http://127.0.0.1:${app.port}${path}`;
}

function adminHttpUrl(app: RelayApp, path: string): string {
  return `http://127.0.0.1:${app.adminPort}${path}`;
}

function authHeaders(token: string | null, json = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (json) headers["Content-Type"] = "application/json";
  return headers;
}

async function adminGet(app: RelayApp, token: string | null, path: string): Promise<Response> {
  return fetch(adminHttpUrl(app, path), { method: "GET", headers: authHeaders(token) });
}

async function adminPut(app: RelayApp, token: string | null, path: string, body: unknown): Promise<Response> {
  return fetch(adminHttpUrl(app, path), {
    method: "PUT",
    headers: authHeaders(token, true),
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function adminDelete(app: RelayApp, token: string | null, path: string): Promise<Response> {
  return fetch(adminHttpUrl(app, path), { method: "DELETE", headers: authHeaders(token) });
}

async function expectEmpty(response: Response, status: number): Promise<void> {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  expect(text).toBe("");
}

async function expectJson(response: Response, status: number): Promise<unknown> {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  return JSON.parse(text);
}

function lastSetWebhook(fake: FakeTelegram): RecordedRequest | undefined {
  return fake.requests.filter((request) => request.path.endsWith("/setWebhook")).at(-1);
}

async function configureTelegram(
  app: RelayApp,
  adminToken: string,
  fake: FakeTelegram,
  token = TELEGRAM_TOKEN,
): Promise<{ status: number; body: Record<string, unknown>; text: string; secret: string }> {
  const response = await adminPut(app, adminToken, "/channels/telegram", { token });
  const text = await response.text();
  const parsed: unknown = text.length > 0 ? JSON.parse(text) : {};
  const body =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  const setWebhook = lastSetWebhook(fake);
  const secret = typeof setWebhook?.body.secret_token === "string" ? setWebhook.body.secret_token : "";
  return { status: response.status, body, text, secret };
}

function makeUpdate(
  options: { updateId?: number; chatId?: number; topicId?: number | null; text?: string } = {},
): Record<string, unknown> {
  const chatId = options.chatId ?? CHAT_ID_NUM;
  const topicId = options.topicId === undefined ? TOPIC_NUM : options.topicId;
  const message: Record<string, unknown> = {
    message_id: 9001,
    date: 1700000000,
    chat: { id: chatId, type: "private" },
    from: { id: chatId },
    text: options.text ?? UPDATE_TEXT,
  };
  if (topicId !== null) {
    message.is_topic_message = true;
    message.message_thread_id = topicId;
  }
  return { update_id: options.updateId ?? 7001, message };
}

async function postHook(app: RelayApp, secretHeader: string | undefined, body: string): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (secretHeader !== undefined) headers["x-telegram-bot-api-secret-token"] = secretHeader;
  return fetch(publicHttpUrl(app, "/hooks/telegram"), { method: "POST", headers, body });
}

let pg: TestPostgres;
const cleanups: Array<() => Promise<void>> = [];

beforeAll(async () => {
  pg = await startPostgres();
}, 30000);

afterAll(async () => {
  await pg.close();
}, 30000);

async function emptyTables(): Promise<void> {
  const tables = await pg.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'schema_version'
       ORDER BY table_name`,
  );
  if (tables.length > 0) {
    const names = tables.map((row) => `"public"."${row.table_name.replace(/"/g, '""')}"`).join(", ");
    for (let attempt = 0; ; attempt += 1) {
      try {
        await pg.query(`TRUNCATE TABLE ${names} RESTART IDENTITY CASCADE`);
        break;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if ((code === "40P01" || code === "55P03") && attempt < 3) {
          await delay(25);
          continue;
        }
        throw error;
      }
    }
  }
}

afterEach(async () => {
  try {
    while (cleanups.length > 0) await cleanups.pop()!();
  } finally {
    await emptyTables();
  }
}, 30000);

async function startFake(): Promise<FakeTelegram> {
  const fake = await startFakeTelegram();
  cleanups.push(() => fake.close());
  return fake;
}

async function startApp(
  options: {
    settings?: Partial<TestSettings>;
    timings?: Partial<RelayTimings>;
    reloadMs?: number;
    log?: Logger;
    telegramBaseUrl?: string;
    apis?: Record<string, ChannelApi>;
  } = {},
): Promise<{ app: RelayApp; settings: TestSettings; stop: () => Promise<void> }> {
  const settings = makeSettings(options.settings);
  const app = await startRelay({
    settings,
    timings: { ...baseTimings, ...options.timings },
    ...(options.reloadMs !== undefined ? { reloadMs: options.reloadMs } : {}),
    ...(options.log ? { log: options.log } : {}),
    ...(options.telegramBaseUrl !== undefined ? { telegramBaseUrl: options.telegramBaseUrl } : {}),
    ...(options.apis !== undefined ? { apis: options.apis } : {}),
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await app.stop();
  };
  cleanups.push(stop);
  return { app, settings, stop };
}

async function setupBoxRoutes(options: {
  keys: { lookupKey: Buffer; sealKey: Buffer };
  machine: string;
  keyId: string;
  addresses: Address[];
}): Promise<{ key: ReturnType<typeof makeMachineKey>; routes: Route[] }> {
  const store = await RouteStore.open({
    databaseUrl: pg.url,
    vault: makeVault(options.keys),
    reloadMs: 100,
    log: silentLog,
  });
  try {
    await store.addMachine({ machine: options.machine, company: "co" });
    const key = makeMachineKey();
    await store.addKey({ machine: options.machine, keyId: options.keyId, publicKey: key.publicKey });
    const routes: Route[] = [];
    for (const [index, address] of options.addresses.entries()) {
      routes.push(
        await store.addRoute({
          machine: options.machine,
          person: `person-${index}`,
          assistant: "bot",
          language: "en",
          address,
        }),
      );
    }
    return { key, routes };
  } finally {
    await store.close();
  }
}

async function runChannelSync(options: {
  prefix: string;
  reloadMs: number;
  blockNotifications: boolean;
}): Promise<void> {
  const vault = makeVault();
  const proxy = await pg.proxy({ blockNotifications: options.blockNotifications });
  const store1 = await RouteStore.open({
    databaseUrl: pg.url,
    vault,
    reloadMs: options.reloadMs,
    log: silentLog,
  });
  const store2 = await RouteStore.open({
    databaseUrl: proxy.url,
    vault,
    reloadMs: options.reloadMs,
    log: silentLog,
  });
  cleanups.push(async () => {
    await store1.close();
    await store2.close();
    await proxy.close();
  });
  const credentials = {
    token: `PLANTED_${options.prefix}_TOKEN_1a2b`,
    secret: `PLANTED_${options.prefix}_SECRET_3c4d`,
    bot: `${options.prefix}_bot`,
  };
  await store1.setChannel("telegram", credentials);
  await waitFor(() => store2.channel("telegram") !== null, 2000, `${options.prefix} channel reached the other store`);
  expect(store2.channel("telegram")).toEqual(credentials);
  await store1.dropChannel("telegram");
  await waitFor(() => store2.channel("telegram") === null, 2000, `${options.prefix} drop reached the other store`);
  if (options.blockNotifications) expect(proxy.droppedNotifications).toBeGreaterThan(0);
}

describe("relay channels store", () => {
  it("creates the channels table in migration 2 and seals credentials with the channel context", async () => {
    const vault = makeVault();
    const store = await RouteStore.open({ databaseUrl: pg.url, vault, reloadMs: 100, log: silentLog });
    cleanups.push(() => store.close());

    const versions = await pg.query<{ version: number }>("SELECT version FROM schema_version ORDER BY version");
    expect(versions.map((row) => row.version)).toEqual([1, 2, 3, 4]);
    const columns = await pg.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'channels' ORDER BY ordinal_position`,
    );
    expect(columns.map((row) => row.column_name)).toEqual(["channel", "seal"]);
    const primaryKey = await pg.query<{ column_name: string }>(
      `SELECT kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
       WHERE tc.table_schema = 'public' AND tc.table_name = 'channels' AND tc.constraint_type = 'PRIMARY KEY'
       ORDER BY kcu.ordinal_position`,
    );
    expect(primaryKey.map((row) => row.column_name)).toEqual(["channel"]);

    const credentials = {
      token: "PLANTED_CHANNEL_TOKEN_1a2b",
      secret: "PLANTED_CHANNEL_SECRET_3c4d",
      bot: "ada_bot",
    };
    await store.setChannel("telegram", credentials);
    expect(store.channel("telegram")).toEqual(credentials);

    const rows = await pg.query<{ channel: string; seal: string }>("SELECT channel, seal FROM channels");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.channel).toBe("telegram");
    expect(rows[0]!.seal).not.toContain(credentials.token);
    expect(rows[0]!.seal).not.toContain(credentials.secret);
    expect(vault.unseal(rows[0]!.seal, ["channels", "telegram"])).toBe(JSON.stringify(credentials));
    expect(vault.unseal(rows[0]!.seal, ["channels", "slack"])).toBeNull();

    const next = {
      token: "PLANTED_CHANNEL_TOKEN_2b3c",
      secret: "PLANTED_CHANNEL_SECRET_4d5e",
      bot: "second_bot",
    };
    await store.setChannel("telegram", next);
    expect(store.channel("telegram")).toEqual(next);
    const afterRows = await pg.query<{ seal: string }>("SELECT seal FROM channels");
    expect(afterRows).toHaveLength(1);
    expect(vault.unseal(afterRows[0]!.seal, ["channels", "telegram"])).toBe(JSON.stringify(next));
  });

  it("returns a copy of the stored credentials and drops a channel without error when absent", async () => {
    const store = await RouteStore.open({
      databaseUrl: pg.url,
      vault: makeVault(),
      reloadMs: 100,
      log: silentLog,
    });
    cleanups.push(() => store.close());
    expect(store.channel("telegram")).toBeNull();

    const credentials = { token: "PLANTED_COPY_TOKEN_1a2b", secret: "PLANTED_COPY_SECRET_3c4d" };
    await store.setChannel("telegram", credentials);
    const copy = store.channel("telegram");
    expect(copy).toEqual(credentials);
    copy!.token = "changed";
    copy!.extra = "planted";
    expect(store.channel("telegram")).toEqual(credentials);

    await store.dropChannel("telegram");
    expect(store.channel("telegram")).toBeNull();
    await expect(store.dropChannel("telegram")).resolves.toBeUndefined();
    await expect(store.dropChannel("never-there")).resolves.toBeUndefined();
  });

  it("syncs a set and a drop to another copy through notifications", async () => {
    await runChannelSync({ prefix: "notify", reloadMs: 60000, blockNotifications: false });
  }, 15000);

  it("syncs a set and a drop to another copy through the periodic reload", async () => {
    await runChannelSync({ prefix: "reload", reloadMs: 100, blockNotifications: true });
  }, 15000);

  it("skips a channel row its seal key cannot open and logs the count", async () => {
    const writer = await RouteStore.open({
      databaseUrl: pg.url,
      vault: makeVault(),
      reloadMs: 100,
      log: silentLog,
    });
    await writer.setChannel("telegram", {
      token: "PLANTED_ROW_TOKEN_1a2b",
      secret: "PLANTED_ROW_SECRET_3c4d",
    });
    await writer.close();

    const lines: string[] = [];
    const log = pino({ level: "trace" }, { write: (line: string) => void lines.push(line) });
    const reader = await RouteStore.open({ databaseUrl: pg.url, vault: makeVault(), reloadMs: 100, log });
    cleanups.push(() => reader.close());
    expect(reader.channel("telegram")).toBeNull();
    const countLine = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => typeof entry.unopened === "number" && entry.unopened > 0);
    expect(countLine).toBeDefined();
    expect(typeof countLine!.level).toBe("number");
    expect(countLine!.level as number).toBeGreaterThanOrEqual(40);
  });

  it("answers channel reads from memory while Postgres is stopped", async () => {
    const proxy = await pg.proxy();
    const store = await RouteStore.open({
      databaseUrl: proxy.url,
      vault: makeVault(),
      reloadMs: 100,
      log: silentLog,
    });
    cleanups.push(async () => {
      await proxy.start().catch(() => {});
      await store.close();
    });
    const credentials = { token: "PLANTED_MEMORY_TOKEN_1a2b", secret: "PLANTED_MEMORY_SECRET_3c4d" };
    await store.setChannel("telegram", credentials);
    await proxy.stop();
    await delay(100);
    expect(store.channel("telegram")).toEqual(credentials);
    const copy = store.channel("telegram")!;
    copy.token = "changed";
    expect(store.channel("telegram")).toEqual(credentials);
    await expect(store.setChannel("slack", { token: "PLANTED_MEMORY_TOKEN_2b3c" })).rejects.toMatchObject({
      code: "unavailable",
    });
  }, 15000);
});

describe("relay channels administration port", () => {
  it("says the bot has no topics when Telegram refuses to switch them on", async () => {
    const fake = await startFake();
    fake.respond = (request, response) => {
      const refused = request.path.endsWith("/setMySettings");
      response.writeHead(refused ? 400 : 200, { "content-type": "application/json" });
      response.end(
        JSON.stringify(refused ? { ok: false, error_code: 400 } : { ok: true, result: { username: USERNAME } }),
      );
    };
    const { app, settings } = await startApp({ telegramBaseUrl: fake.baseUrl });
    const configured = await configureTelegram(app, settings.adminToken, fake);
    expect(configured.status, configured.text).toBe(200);
    expect(configured.body).toEqual({ channel: "telegram", bot: USERNAME, topics: false });
  });

  it("refuses every channel administration call without the right bearer token and changes nothing", async () => {
    const fake = await startFake();
    const { app, settings } = await startApp({ telegramBaseUrl: fake.baseUrl });
    const token = settings.adminToken;
    const wrongSameLength = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    const badTokens: Array<string | null> = [null, wrongSameLength, token.slice(0, -1), `${token}x`];
    const requests: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "GET", path: "/channels" },
      { method: "GET", path: "/channels/telegram/usage" },
      { method: "PUT", path: "/channels/telegram", body: { token: TELEGRAM_TOKEN } },
      { method: "DELETE", path: "/channels/telegram" },
      { method: "PUT", path: "/channels/slack", body: { token: TELEGRAM_TOKEN } },
      { method: "DELETE", path: "/channels/slack" },
    ];
    for (const badToken of badTokens) {
      for (const request of requests) {
        let response: Response;
        if (request.method === "GET") response = await adminGet(app, badToken, request.path);
        else if (request.method === "DELETE") response = await adminDelete(app, badToken, request.path);
        else response = await adminPut(app, badToken, request.path, request.body);
        expect(await expectJson(response, 401)).toEqual({ error: "unauthorized" });
      }
    }
    expect(fake.requests).toHaveLength(0);
    expect(await expectJson(await adminGet(app, token, "/channels"), 200)).toEqual([]);
  });

  it("refuses an invalid token, another key, a non-object or an oversized body and stores nothing", async () => {
    const fake = await startFake();
    const { app, settings } = await startApp({ telegramBaseUrl: fake.baseUrl });
    const token = settings.adminToken;
    const valid = TELEGRAM_TOKEN;
    const badTokens: unknown[] = [
      `1234:${"A".repeat(35)}`,
      `${"1".repeat(21)}:${"A".repeat(35)}`,
      `${123456789}:${"A".repeat(29)}`,
      `${123456789}:${"A".repeat(101)}`,
      `${123456789}:${"A".repeat(29)}.`,
      `${123456789}:${"A".repeat(29)}+`,
      `${123456789}:${"A".repeat(29)} `,
      `123456789${"A".repeat(35)}`,
      `abcdefghi:${"A".repeat(35)}`,
      `${123456789}:${"A".repeat(29)}:`,
      "",
      `${123456789}:`,
      123,
      null,
      undefined,
    ];
    for (const badToken of badTokens) {
      const response = await adminPut(app, token, "/channels/telegram", { token: badToken });
      expect(await expectJson(response, 400)).toEqual({ error: "invalid" });
    }
    expect(await expectJson(await adminPut(app, token, "/channels/telegram", {}), 400)).toEqual({
      error: "invalid",
    });
    for (const body of [
      { token: valid, secret: "x" },
      { token: valid, extra: true },
      { token: valid, bot: "x" },
      { token: valid, url: "https://relay.example.org/hooks/telegram" },
    ]) {
      expect(await expectJson(await adminPut(app, token, "/channels/telegram", body), 400)).toEqual({
        error: "invalid",
      });
    }
    for (const body of ["not json", "[]", "null", '"string"']) {
      expect(await expectJson(await adminPut(app, token, "/channels/telegram", body), 400)).toEqual({
        error: "invalid",
      });
    }
    const oversized = JSON.stringify({ token: valid, padding: "x".repeat(70 * 1024) });
    expect(await expectJson(await adminPut(app, token, "/channels/telegram", oversized), 413)).toEqual({
      error: "too_large",
    });
    expect(fake.requests).toHaveLength(0);
    expect(await expectJson(await adminGet(app, token, "/channels"), 200)).toEqual([]);
  });

  it("answers 409 no_public_url after the token check when the relay has no public url", async () => {
    const fake = await startFake();
    const { app, settings } = await startApp({ settings: { publicUrl: null }, telegramBaseUrl: fake.baseUrl });
    const token = settings.adminToken;
    expect(await expectJson(await adminPut(app, token, "/channels/telegram", { token: "bad" }), 400)).toEqual({
      error: "invalid",
    });
    const response = await adminPut(app, token, "/channels/telegram", { token: TELEGRAM_TOKEN });
    expect(await expectJson(response, 409)).toEqual({ error: "no_public_url" });
    expect(fake.requests).toHaveLength(0);
    expect(await expectJson(await adminGet(app, token, "/channels"), 200)).toEqual([]);
  });

  it("maps getMe refusals to 400 refused and unavailable to 502 without storing anything", async () => {
    const fake = await startFake();
    const { app, settings } = await startApp({ telegramBaseUrl: fake.baseUrl });
    const token = settings.adminToken;
    const cases: Array<{ status: number; body: unknown; expectedStatus: number; expectedError: string }> = [
      {
        status: 401,
        body: { ok: false, error_code: 401, description: "Unauthorized" },
        expectedStatus: 400,
        expectedError: "refused",
      },
      {
        status: 404,
        body: { ok: false, error_code: 404, description: "Not Found" },
        expectedStatus: 400,
        expectedError: "refused",
      },
      {
        status: 400,
        body: { ok: false, error_code: 400, description: "Bad Request" },
        expectedStatus: 502,
        expectedError: "vendor_unavailable",
      },
      {
        status: 500,
        body: { ok: false, error_code: 500, description: "Server Error" },
        expectedStatus: 502,
        expectedError: "vendor_unavailable",
      },
      {
        status: 200,
        body: { ok: false, error_code: 400, description: "Bad Request" },
        expectedStatus: 502,
        expectedError: "vendor_unavailable",
      },
    ];
    for (const item of cases) {
      fake.respond = (_request, response) => {
        response.writeHead(item.status, { "content-type": "application/json" });
        response.end(JSON.stringify(item.body));
      };
      const response = await adminPut(app, token, "/channels/telegram", { token: TELEGRAM_TOKEN });
      const text = await response.text();
      expect(response.status, text).toBe(item.expectedStatus);
      expect(JSON.parse(text)).toEqual({ error: item.expectedError });
      expect(text).not.toContain(TELEGRAM_TOKEN);
    }
    expect(fake.requests.filter((request) => request.path.endsWith("/setWebhook"))).toHaveLength(0);
    expect(await expectJson(await adminGet(app, token, "/channels"), 200)).toEqual([]);
  });

  it("creates a 32-byte secret, reuses it for the same token and rotates it for a new token", async () => {
    const fake = await startFake();
    const { app, settings } = await startApp({ telegramBaseUrl: fake.baseUrl });
    const adminToken = settings.adminToken;
    const firstToken = `12345:${"A".repeat(30)}`;
    const secondToken = `${"1".repeat(20)}:${"B".repeat(100)}`;

    const first = await configureTelegram(app, adminToken, fake, firstToken);
    expect(first.status, first.text).toBe(200);
    expect(first.body).toEqual({ channel: "telegram", bot: USERNAME, topics: true });
    expect(Object.keys(first.body).sort()).toEqual(["bot", "channel", "topics"]);
    const setWebhooks = () => fake.requests.filter((request) => request.path.endsWith("/setWebhook"));
    expect(setWebhooks()).toHaveLength(1);
    const firstWebhook = setWebhooks()[0]!.body;
    expect(firstWebhook.url).toBe("https://relay.example.org/hooks/telegram");
    expect(firstWebhook.max_connections).toBe(100);
    expect(firstWebhook.allowed_updates).toEqual(["message", "callback_query"]);
    expect(first.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const listResponse = await adminGet(app, adminToken, "/channels");
    const listText = await expectJson(listResponse, 200).then((value) => JSON.stringify(value));
    expect(JSON.parse(listText)).toEqual([{ channel: "telegram", bot: USERNAME }]);
    expect(listText).not.toContain(firstToken);
    expect(listText).not.toContain(first.secret);

    const second = await configureTelegram(app, adminToken, fake, firstToken);
    expect(second.status, second.text).toBe(200);
    expect(setWebhooks()).toHaveLength(2);
    expect(setWebhooks()[1]!.body.secret_token).toBe(first.secret);

    fake.respond = (request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      if (request.path.endsWith("/getMe")) {
        response.end(JSON.stringify({ ok: true, result: { username: "second_bot", has_topics_enabled: false } }));
        return;
      }
      response.end(JSON.stringify({ ok: true, result: true }));
    };
    const third = await configureTelegram(app, adminToken, fake, secondToken);
    expect(third.status, third.text).toBe(200);
    expect(third.body).toEqual({ channel: "telegram", bot: "second_bot", topics: true });
    expect(fake.requests.filter((request) => request.path.endsWith("/setMySettings")).map((r) => r.body)).toEqual([
      { has_topics_enabled: true, allows_users_to_create_topics: false, can_join_groups: false },
    ]);
    expect(setWebhooks()).toHaveLength(3);
    const thirdSecret = setWebhooks()[2]!.body.secret_token;
    expect(typeof thirdSecret).toBe("string");
    expect(thirdSecret).not.toBe(first.secret);
    expect(thirdSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const store = await RouteStore.open({
      databaseUrl: settings.databaseUrl,
      vault: makeVault(settings),
      reloadMs: 100,
      log: silentLog,
    });
    try {
      expect(store.channel("telegram")).toEqual({
        token: secondToken,
        secret: thirdSecret,
        bot: "second_bot",
      });
    } finally {
      await store.close();
    }
  });

  it("answers 503 unavailable and sets no webhook when the store cannot save", async () => {
    const proxy = await pg.proxy();
    const fake = await startFake();
    const { app, settings } = await startApp({
      settings: { databaseUrl: proxy.url },
      telegramBaseUrl: fake.baseUrl,
    });
    cleanups.push(async () => {
      await proxy.start().catch(() => {});
    });
    await proxy.stop();
    const response = await adminPut(app, settings.adminToken, "/channels/telegram", {
      token: TELEGRAM_TOKEN,
    });
    const text = await response.text();
    expect(response.status, text).toBe(503);
    expect(JSON.parse(text)).toEqual({ error: "unavailable" });
    expect(fake.requests.some((request) => request.path.endsWith("/getMe"))).toBe(true);
    expect(fake.requests.filter((request) => request.path.endsWith("/setWebhook"))).toHaveLength(0);
    expect(await expectJson(await adminGet(app, settings.adminToken, "/channels"), 200)).toEqual([]);
  }, 15000);

  it("keeps the credentials when setWebhook fails and completes on the same request again", async () => {
    const fake = await startFake();
    let setWebhookStatus = 500;
    fake.respond = (request, response) => {
      response.writeHead(request.path.endsWith("/setWebhook") ? setWebhookStatus : 200, {
        "content-type": "application/json",
      });
      if (request.path.endsWith("/getMe")) {
        response.end(JSON.stringify({ ok: true, result: { username: USERNAME, has_topics_enabled: true } }));
        return;
      }
      if (request.path.endsWith("/setWebhook") && setWebhookStatus !== 200) {
        response.end(
          JSON.stringify({
            ok: false,
            error_code: setWebhookStatus,
            description: "PLANTED_SETWEBHOOK_ERROR",
          }),
        );
        return;
      }
      response.end(JSON.stringify({ ok: true, result: true }));
    };
    const { app, settings } = await startApp({ telegramBaseUrl: fake.baseUrl });
    const adminToken = settings.adminToken;
    const setWebhooks = () => fake.requests.filter((request) => request.path.endsWith("/setWebhook"));

    const first = await adminPut(app, adminToken, "/channels/telegram", { token: TELEGRAM_TOKEN });
    expect(await expectJson(first, 502)).toEqual({ error: "vendor_unavailable" });
    expect(await expectJson(await adminGet(app, adminToken, "/channels"), 200)).toEqual([
      { channel: "telegram", bot: USERNAME },
    ]);
    expect(setWebhooks()).toHaveLength(1);
    const secret = setWebhooks()[0]!.body.secret_token;
    expect(typeof secret).toBe("string");

    setWebhookStatus = 401;
    const second = await adminPut(app, adminToken, "/channels/telegram", { token: TELEGRAM_TOKEN });
    expect(await expectJson(second, 502)).toEqual({ error: "vendor_unavailable" });
    expect(setWebhooks()).toHaveLength(2);
    expect(setWebhooks()[1]!.body.secret_token).toBe(secret);

    setWebhookStatus = 200;
    const third = await adminPut(app, adminToken, "/channels/telegram", { token: TELEGRAM_TOKEN });
    expect(await expectJson(third, 200)).toEqual({ channel: "telegram", bot: USERNAME, topics: true });
    expect(setWebhooks()).toHaveLength(3);
    expect(setWebhooks()[2]!.body.secret_token).toBe(secret);
    expect(setWebhooks()[2]!.body.url).toBe("https://relay.example.org/hooks/telegram");
  });

  it("answers 404 unknown_channel for an absent delete and for any other channel name", async () => {
    const fake = await startFake();
    const { app, settings } = await startApp({ telegramBaseUrl: fake.baseUrl });
    const adminToken = settings.adminToken;
    expect(await expectJson(await adminDelete(app, adminToken, "/channels/telegram"), 404)).toEqual({
      error: "unknown_channel",
    });
    for (const path of ["/channels/discord", "/channels/whatsapp"]) {
      expect(await expectJson(await adminPut(app, adminToken, path, { token: TELEGRAM_TOKEN }), 404)).toEqual({
        error: "unknown_channel",
      });
      expect(await expectJson(await adminDelete(app, adminToken, path), 404)).toEqual({
        error: "unknown_channel",
      });
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("deletes the channel, calls deleteWebhook and logs and ignores a deleteWebhook failure", async () => {
    const fake = await startFake();
    const logs = captureLogs();
    let deleteStatus = 500;
    fake.respond = (request, response) => {
      response.writeHead(request.path.endsWith("/deleteWebhook") ? deleteStatus : 200, {
        "content-type": "application/json",
      });
      if (request.path.endsWith("/getMe")) {
        response.end(JSON.stringify({ ok: true, result: { username: USERNAME, has_topics_enabled: true } }));
        return;
      }
      if (request.path.endsWith("/deleteWebhook") && deleteStatus !== 200) {
        response.end(JSON.stringify({ ok: false, error_code: deleteStatus, description: "PLANTED_DELETE_ERROR" }));
        return;
      }
      response.end(JSON.stringify({ ok: true, result: true }));
    };
    const { app, settings } = await startApp({ telegramBaseUrl: fake.baseUrl, log: logs.log });
    const adminToken = settings.adminToken;
    const configured = await configureTelegram(app, adminToken, fake);
    expect(configured.status, configured.text).toBe(200);

    const deleted = await adminDelete(app, adminToken, "/channels/telegram");
    await expectEmpty(deleted, 204);
    const deleteWebhooks = () => fake.requests.filter((request) => request.path.endsWith("/deleteWebhook"));
    expect(deleteWebhooks()).toHaveLength(1);
    expect(deleteWebhooks()[0]!.path).toBe(`/bot${TELEGRAM_TOKEN}/deleteWebhook`);
    expect(deleteWebhooks()[0]!.body).toEqual({});
    expect(await expectJson(await adminGet(app, adminToken, "/channels"), 200)).toEqual([]);
    await waitFor(
      () => logs.lines().some((line) => typeof line.level === "number" && line.level >= 40),
      1000,
      "deleteWebhook failure log",
    );
    expect(logs.raw()).not.toContain(TELEGRAM_TOKEN);
    expect(logs.raw()).not.toContain(configured.secret);

    deleteStatus = 200;
    const again = await configureTelegram(app, adminToken, fake);
    expect(again.status, again.text).toBe(200);
    await expectEmpty(await adminDelete(app, adminToken, "/channels/telegram"), 204);
    expect(deleteWebhooks()).toHaveLength(2);
    expect(deleteWebhooks()[1]!.body).toEqual({});
    expect(await expectJson(await adminGet(app, adminToken, "/channels"), 200)).toEqual([]);
  });
});

describe("relay telegram public hook", () => {
  it("answers 401 before parsing the body for a wrong or missing secret", async () => {
    const fake = await startFake();
    const { app, settings } = await startApp({ telegramBaseUrl: fake.baseUrl });
    const configured = await configureTelegram(app, settings.adminToken, fake);
    expect(configured.status, configured.text).toBe(200);
    const validUpdate = JSON.stringify(makeUpdate());
    const bodies = [validUpdate, "not json", "[]", "null", "", "x".repeat(300 * 1024)];
    for (const header of [undefined, "", "wrong", `${configured.secret}x`]) {
      for (const body of bodies) {
        await expectEmpty(await postHook(app, header, body), 401);
      }
    }
  });

  it("answers 200 with an empty body for a body that is not a JSON object or has no route", async () => {
    const fake = await startFake();
    const { app, settings } = await startApp({ telegramBaseUrl: fake.baseUrl });
    const configured = await configureTelegram(app, settings.adminToken, fake);
    expect(configured.status, configured.text).toBe(200);
    for (const body of ["not json", "[]", "null", '"string"', "42", ""]) {
      await expectEmpty(await postHook(app, configured.secret, body), 200);
    }
    await expectEmpty(await postHook(app, configured.secret, JSON.stringify(makeUpdate({ chatId: 111222333 }))), 200);
  });

  it("answers 200 and warns with the size limit only for a body over 256 KB", async () => {
    const fake = await startFake();
    const logs = captureLogs();
    const { app, settings } = await startApp({ telegramBaseUrl: fake.baseUrl, log: logs.log });
    const configured = await configureTelegram(app, settings.adminToken, fake);
    expect(configured.status, configured.text).toBe(200);
    const marker = "PLANTED_OVERSIZED_BODY_9f3a";
    const body = JSON.stringify({
      update_id: 7001,
      message: {
        message_id: 9001,
        date: 1700000000,
        chat: { id: CHAT_ID_NUM, type: "private" },
        from: { id: CHAT_ID_NUM },
        text: `${marker}${"x".repeat(300 * 1024)}`,
      },
    });
    await expectEmpty(await postHook(app, configured.secret, body), 200);
    await waitFor(() => logs.lines().some((line) => line.level === 40), 1000, "telegram webhook size warning");
    const warningText = logs
      .lines()
      .filter((line) => line.level === 40)
      .map((line) => JSON.stringify(line))
      .join("\n");
    expect(warningText).toMatch(/262144|256/);
    for (const value of [marker, CHAT_ID, TELEGRAM_TOKEN, configured.secret]) {
      expect(warningText).not.toContain(value);
    }
  });

  it("answers 404 for any other method on the hook path and 503 while draining", async () => {
    const fake = await startFake();
    const { app, settings } = await startApp({ telegramBaseUrl: fake.baseUrl });
    const configured = await configureTelegram(app, settings.adminToken, fake);
    expect(configured.status, configured.text).toBe(200);
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const response = await fetch(publicHttpUrl(app, "/hooks/telegram"), { method });
      await expectEmpty(response, 404);
    }
    const draining = app.drain();
    await expectEmpty(await postHook(app, configured.secret, JSON.stringify(makeUpdate())), 503);
    await draining;
  });
});

describe("relay telegram wiring", () => {
  it("lets the apis given by the caller win over the telegram api", async () => {
    const fake = await startFake();
    const keys = makeKeys();
    const address: Address = { channel: "telegram", workspace: "", chat: CHAT_ID, topic: TOPIC };
    const setup = await setupBoxRoutes({
      keys,
      machine: "custom-m",
      keyId: "custom-k",
      addresses: [address],
    });
    const calls: Array<{ address: Address; kind: string; args: Record<string, unknown> }> = [];
    const customApi: ChannelApi = {
      async perform(request) {
        calls.push({ address: { ...request.address }, kind: request.kind, args: { ...request.args } });
        return { result: { custom: true }, messages: ["custom-1"] };
      },
    };
    const { app, settings } = await startApp({
      settings: keys,
      telegramBaseUrl: fake.baseUrl,
      apis: { telegram: customApi },
    });
    const { client } = await connectClient({
      app,
      copy: settings.copy,
      keyId: "custom-k",
      privateKey: setup.key.privateKey,
    });
    await waitFor(() => client.copyConnected().includes("a"), 3000, "custom api box connected");
    const configured = await configureTelegram(app, settings.adminToken, fake);
    expect(configured.status, configured.text).toBe(200);

    await client.op(setup.routes[0]!.route, "send", { text: "through the custom api" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.kind).toBe("send");
    expect(calls[0]!.args).toEqual({ text: "through the custom api" });
    expect(calls[0]!.address).toEqual(address);
    expect(fake.requests.filter((request) => request.path.endsWith("/sendMessage"))).toHaveLength(0);
  });

  it("sends the unreachable notice through the same api to the route address with a 10 second timeout", async () => {
    const fake = await startFake();
    const keys = makeKeys();
    const address: Address = { channel: "telegram", workspace: "", chat: CHAT_ID, topic: TOPIC };
    await setupBoxRoutes({ keys, machine: "notice-m", keyId: "notice-k", addresses: [address] });
    const { app, settings } = await startApp({ settings: keys, telegramBaseUrl: fake.baseUrl });
    const configured = await configureTelegram(app, settings.adminToken, fake);
    expect(configured.status, configured.text).toBe(200);

    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 120_001);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    try {
      await expectEmpty(await postHook(app, configured.secret, JSON.stringify(makeUpdate())), 200);
      await waitFor(
        () => fake.requests.some((request) => request.path.endsWith("/sendMessage")),
        2000,
        "notice sendMessage",
      );
      const notice = fake.requests.find((request) => request.path.endsWith("/sendMessage"))!;
      expect(notice.path).toBe(`/bot${TELEGRAM_TOKEN}/sendMessage`);
      expect(String(notice.body.chat_id)).toBe(CHAT_ID);
      expect(notice.body.message_thread_id).toBe(TOPIC_NUM);
      expect(notice.body.text).toBe(ENGLISH_NOTICE);
      expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    } finally {
      clock.mockRestore();
      timeoutSpy.mockRestore();
    }
  });

  it("serializes calls in one chat and orders queued calls by priority", async () => {
    const fake = await startFake();
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    fake.respond = async (request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      if (request.path.endsWith("/getMe")) {
        response.end(JSON.stringify({ ok: true, result: { username: USERNAME, has_topics_enabled: true } }));
        return;
      }
      if (request.path.endsWith("/sendMessage") && request.body.text === "slow") {
        await slowGate;
        response.end(JSON.stringify({ ok: true, result: { message_id: 4242 } }));
        return;
      }
      if (request.path.endsWith("/editMessageText")) {
        response.end(JSON.stringify({ ok: true, result: true }));
        return;
      }
      if (request.path.endsWith("/sendMessage")) {
        response.end(JSON.stringify({ ok: true, result: { message_id: 4242 } }));
        return;
      }
      if (request.path.endsWith("/sendChatAction")) {
        response.end(JSON.stringify({ ok: true, result: true }));
        return;
      }
      response.end(JSON.stringify({ ok: true, result: true }));
    };
    const keys = makeKeys();
    const topics = ["1", "2", "3", "4", "5"];
    const addresses: Address[] = topics.map((topic) => ({
      channel: "telegram",
      workspace: "",
      chat: CHAT_ID,
      topic,
    }));
    const setup = await setupBoxRoutes({
      keys,
      machine: "pace-m",
      keyId: "pace-k",
      addresses,
    });
    const { app, settings } = await startApp({ settings: keys, telegramBaseUrl: fake.baseUrl });
    const { client } = await connectClient({
      app,
      copy: settings.copy,
      keyId: "pace-k",
      privateKey: setup.key.privateKey,
    });
    await waitFor(() => client.copyConnected().includes("a"), 3000, "paced box connected");
    const configured = await configureTelegram(app, settings.adminToken, fake);
    expect(configured.status, configured.text).toBe(200);
    const [routeA, routeB, routeC, routeD, routeE] = setup.routes as [Route, Route, Route, Route, Route];

    const pre = (await client.op(routeC.route, "send", { text: "pre" })) as { message_refs?: string[] };
    const messageRef = pre.message_refs?.[0];
    expect(typeof messageRef).toBe("string");

    const slow = client.op(routeA.route, "send", { text: "slow" });
    await waitFor(
      () => fake.requests.some((request) => request.path.endsWith("/sendMessage") && request.body.text === "slow"),
      2000,
      "slow send reached the fake",
    );
    const beforeQueued = fake.requests.length;
    const typing = client.op(routeB.route, "typing", {});
    const edit = client.op(routeC.route, "edit", { message_ref: messageRef!, text: "edited" });
    const silent = client.op(routeE.route, "send", { text: "silent", silent: true });
    const answer = client.op(routeD.route, "send", { text: "answer" });
    await delay(100);
    expect(fake.requests.length).toBe(beforeQueued);
    releaseSlow();
    await Promise.all([slow, typing, edit, silent, answer]);

    const afterSlow = fake.requests.slice(beforeQueued);
    const order = afterSlow.map((request) => {
      if (request.path.endsWith("/sendChatAction")) return "typing";
      if (request.path.endsWith("/editMessageText")) return `edit:${String(request.body.text)}`;
      if (request.path.endsWith("/sendMessage")) return `send:${String(request.body.text)}`;
      return request.path;
    });
    expect(order).toEqual(["send:answer", "edit:edited", "send:silent", "typing"]);
  }, 15000);

  it("paces calls at 25 per second shared at half", async () => {
    const fake = await startFake();
    const keys = makeKeys();
    const addresses: Address[] = Array.from({ length: 15 }, (_, index) => ({
      channel: "telegram",
      workspace: "",
      chat: String(918273645600 + index),
      topic: "",
    }));
    const setup = await setupBoxRoutes({
      keys,
      machine: "rate-m",
      keyId: "rate-k",
      addresses,
    });
    const { app, settings } = await startApp({ settings: keys, telegramBaseUrl: fake.baseUrl });
    const { client } = await connectClient({
      app,
      copy: settings.copy,
      keyId: "rate-k",
      privateKey: setup.key.privateKey,
    });
    await waitFor(() => client.copyConnected().includes("a"), 3000, "rate box connected");
    const configured = await configureTelegram(app, settings.adminToken, fake);
    expect(configured.status, configured.text).toBe(200);

    const started = Date.now();
    await Promise.all(setup.routes.map((route) => client.op(route.route, "send", { text: "burst" })));
    expect(await expectJson(await adminGet(app, settings.adminToken, "/channels/telegram/usage"), 200)).toMatchObject({
      limit_per_second: 12.5,
      calls: setup.routes.length,
      limited: 0,
      refused: 0,
    });
    expect(await expectJson(await adminGet(app, settings.adminToken, "/channels/slack/usage"), 404)).toEqual({
      error: "unknown_channel",
    });
    const elapsed = Date.now() - started;
    expect(fake.requests.filter((request) => request.path.endsWith("/sendMessage"))).toHaveLength(15);
    expect(elapsed).toBeGreaterThanOrEqual(800);
  }, 15000);

  it("uses credentials set on one relay app from the other app within a second", async () => {
    const fake = await startFake();
    const keys = makeKeys();
    const address: Address = { channel: "telegram", workspace: "", chat: CHAT_ID, topic: TOPIC };
    const setup = await setupBoxRoutes({
      keys,
      machine: "sync-app-m",
      keyId: "sync-app-k",
      addresses: [address],
    });
    const copyA = await startApp({
      settings: { ...keys, copy: "a" },
      reloadMs: 60000,
      telegramBaseUrl: fake.baseUrl,
    });
    const copyB = await startApp({
      settings: { ...keys, copy: "b" },
      reloadMs: 60000,
      telegramBaseUrl: fake.baseUrl,
    });
    const { client } = await connectClient({
      app: copyB.app,
      copy: "b",
      keyId: "sync-app-k",
      privateKey: setup.key.privateKey,
    });
    await waitFor(() => client.copyConnected().includes("b"), 3000, "box connected to copy b");

    const put = await adminPut(copyA.app, copyA.settings.adminToken, "/channels/telegram", {
      token: TELEGRAM_TOKEN,
    });
    expect(await expectJson(put, 200)).toEqual({ channel: "telegram", bot: USERNAME, topics: true });

    await waitFor(
      async () => {
        const response = await adminGet(copyB.app, copyB.settings.adminToken, "/channels");
        const text = await response.text();
        if (response.status !== 200) return false;
        const body = JSON.parse(text) as unknown;
        return Array.isArray(body) && body.some((entry) => (entry as { channel?: string }).channel === "telegram");
      },
      1000,
      "credentials reached the other relay app within a second",
    );

    await client.op(setup.routes[0]!.route, "send", { text: REPLY_TEXT });
    const send = fake.requests.find((request) => request.path === `/bot${TELEGRAM_TOKEN}/sendMessage`);
    expect(send).toBeDefined();
    expect(String(send!.body.chat_id)).toBe(CHAT_ID);
    expect(send!.body.message_thread_id).toBe(TOPIC_NUM);
    expect(send!.body.text).toBe(REPLY_TEXT);
  }, 15000);
});

describe("relay telegram end to end", () => {
  it("delivers a hook update to the box and sends the box's reply to Telegram without leaking secrets", async () => {
    const fake = await startFake();
    const logs = captureLogs();
    const keys = makeKeys();
    const address: Address = { channel: "telegram", workspace: "", chat: CHAT_ID, topic: TOPIC };
    const setup = await setupBoxRoutes({
      keys,
      machine: "e2e-m",
      keyId: "e2e-k",
      addresses: [address],
    });
    const route = setup.routes[0]!;
    const { app, settings } = await startApp({
      settings: { ...keys, publicUrl: "https://relay.example.org" },
      telegramBaseUrl: fake.baseUrl,
      log: logs.log,
      reloadMs: 100,
    });
    const announced: string[] = [];
    const { client, inbox } = await connectClient({
      app,
      copy: settings.copy,
      keyId: "e2e-k",
      privateKey: setup.key.privateKey,
      onMessage: (routeId) => {
        announced.push(routeId);
      },
    });
    await waitFor(() => client.copyConnected().includes("a"), 3000, "e2e box connected");

    const configured = await configureTelegram(app, settings.adminToken, fake);
    expect(configured.status, configured.text).toBe(200);
    expect(configured.body).toEqual({ channel: "telegram", bot: USERNAME, topics: true });
    const setWebhook = lastSetWebhook(fake);
    expect(setWebhook).toBeDefined();
    expect(setWebhook!.path).toBe(`/bot${TELEGRAM_TOKEN}/setWebhook`);
    expect(setWebhook!.body.url).toBe("https://relay.example.org/hooks/telegram");
    expect(setWebhook!.body.max_connections).toBe(100);
    expect(setWebhook!.body.allowed_updates).toEqual(["message", "callback_query"]);
    expect(configured.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const channelsResponse = await adminGet(app, settings.adminToken, "/channels");
    const channelsText = await expectJson(channelsResponse, 200).then((value) => JSON.stringify(value));
    expect(JSON.parse(channelsText)).toEqual([{ channel: "telegram", bot: USERNAME }]);
    expect(channelsText).not.toContain(TELEGRAM_TOKEN);
    expect(channelsText).not.toContain(configured.secret);

    await expectEmpty(await postHook(app, "wrong-secret", JSON.stringify(makeUpdate({ updateId: 7000 }))), 401);
    expect(inbox.next(route.route)).toBeNull();

    await expectEmpty(await postHook(app, configured.secret, JSON.stringify(makeUpdate({ updateId: 7001 }))), 200);
    const stored = inbox.next(route.route);
    expect(stored).not.toBeNull();
    expect(stored!.id).toBe("tg-7001");
    expect(stored!.channel).toBe("telegram");
    expect(stored!.route).toBe(route.route);
    expect((stored!.payload as { text?: string }).text).toBe(UPDATE_TEXT);
    await waitFor(() => announced.includes(route.route), 2000, "box announced the event route");

    await client.op(route.route, "send", { text: REPLY_TEXT });
    const send = fake.requests.find((request) => request.path === `/bot${TELEGRAM_TOKEN}/sendMessage`);
    expect(send).toBeDefined();
    expect(send!.method).toBe("POST");
    expect(String(send!.body.chat_id)).toBe(CHAT_ID);
    expect(send!.body.message_thread_id).toBe(TOPIC_NUM);
    expect(send!.body.text).toBe(REPLY_TEXT);

    const rows = await pg.query<{ row: string }>("SELECT row_to_json(c)::text AS row FROM channels c");
    expect(rows.length).toBeGreaterThan(0);
    const dump = rows.map((row) => row.row).join("\n");
    expect(
      leaksIn(dump, [
        { label: "token", value: TELEGRAM_TOKEN },
        { label: "secret", value: configured.secret },
      ]),
    ).toEqual([]);

    expect(logs.raw().length).toBeGreaterThan(0);
    expect(
      leaksIn(logs.raw(), [
        { label: "token", value: TELEGRAM_TOKEN },
        { label: "secret", value: configured.secret },
        { label: "chat id", value: CHAT_ID },
        { label: "update text", value: UPDATE_TEXT },
        { label: "reply text", value: REPLY_TEXT },
        { label: "admin token", value: settings.adminToken },
      ]),
    ).toEqual([]);
  }, 20000);
});

describe("the Slack hook", () => {
  const SLACK_SECRET = "PLANTED_SLACK_SIGNING_SECRET_9e8f";
  const SLACK_ADDRESS: Address = { channel: "slack", workspace: "T0123ABCD", chat: "G0987WXYZ", topic: "" };

  function slackMessage(text: string): string {
    return JSON.stringify({
      type: "event_callback",
      team_id: SLACK_ADDRESS.workspace,
      event_id: "Ev0PV52K21",
      event: { type: "message", channel: SLACK_ADDRESS.chat, user: "U1", text, ts: "1797999990.000200" },
    });
  }

  function postSlack(app: RelayApp, body: string, secret = SLACK_SECRET, method = "POST"): Promise<Response> {
    const timestamp = String(Math.floor(Date.now() / 1000));
    return fetch(publicHttpUrl(app, "/hooks/slack"), {
      method,
      headers: {
        "Content-Type": "application/json",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`,
      },
      ...(method === "POST" ? { body } : {}),
    });
  }

  it("keeps a signed message on its box once, whichever times Slack sends it", async () => {
    const keys = makeKeys();
    const box = await setupBoxRoutes({ keys, machine: "box-1", keyId: "key-1", addresses: [SLACK_ADDRESS] });
    const store = await RouteStore.open({ databaseUrl: pg.url, vault: makeVault(keys), reloadMs: 100, log: silentLog });
    await store.setChannel("slack", { signing_secret: SLACK_SECRET });
    await store.close();
    const { app } = await startApp({ settings: keys });
    const { client, inbox } = await connectClient({ app, keyId: "key-1", privateKey: box.key.privateKey });
    await vi.waitFor(() => expect(client.copyConnected()).toHaveLength(1), { timeout: 3000 });

    const body = slackMessage("a che ora parte?");
    await expectEmpty(await postSlack(app, body, "another-secret"), 401);
    expect(inbox.routesWaiting()).toEqual([]);
    await expectEmpty(await postSlack(app, body), 200);
    await expectEmpty(await postSlack(app, body), 200);

    const route = box.routes[0]!.route;
    const kept = inbox.next(route);
    expect(kept?.payload).toMatchObject({ text: "a che ora parte?", sender: "U1" });
    await inbox.started(kept!);
    expect(inbox.next(route)).toBeNull();

    expect(
      await expectJson(await postSlack(app, JSON.stringify({ type: "url_verification", challenge: "3eZbrw1aB" })), 200),
    ).toEqual({ challenge: "3eZbrw1aB" });
    await expectEmpty(await postSlack(app, slackMessage("x".repeat(300 * 1024))), 413);
    await expectEmpty(await postSlack(app, "", SLACK_SECRET, "GET"), 404);

    const draining = app.drain();
    await expectEmpty(await postSlack(app, body), 503);
    await draining;
  }, 20000);

  it("refuses every Slack request while the relay has no Slack app", async () => {
    const { app } = await startApp();
    await expectEmpty(await postSlack(app, slackMessage("ciao")), 401);
  });
});
