// Discord on the relay: what a gateway dispatch becomes, which box gets it,
// the stored app and its gateway session on each copy.

import { type KeyObject, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino, { type Logger } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type RelayApp, startRelay } from "./app.js";
import { RelayClient } from "./client.js";
import { checkDiscordApp, discordInbound, discordMessage } from "./discord.js";
import { makeMachineKey } from "./handshake.js";
import { Inbox } from "./inbox.js";
import type { EventFrame } from "./protocol.js";
import type { DeliveryResult, RelayTimings } from "./server.js";
import type { RelaySettings } from "./settings.js";
import { type Address, type Route, RouteStore } from "./store.js";
import { discordWorld, type World } from "./testing/discord-world.js";
import { startPostgres, type TestPostgres } from "./testing/postgres.js";
import { Vault } from "./vault.js";

const GUILD = "111111111111111111";
const CHANNEL_A = "222222222222222222";
const CHANNEL_B = "333333333333333333";
const UNKNOWN_CHANNEL = "999999999999999999";
const AUTHOR = "444444444444444444";
const WEBHOOK = "555555555555555555";
const MESSAGE_ID = "1234567890123456789";
const CLIENT_ID = "123456789012345678";
const CLIENT_SECRET = "discord-client-secret-1234567890";
const TOKEN = `discord-bot-token-${"A".repeat(40)}`;
const TOKEN_2 = `discord-bot-token-${"B".repeat(40)}`;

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

function message(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    guild_id: GUILD,
    channel_id: CHANNEL_A,
    id: MESSAGE_ID,
    type: 0,
    content: "ciao",
    author: { id: AUTHOR, bot: false },
    ...over,
  };
}

function appCredentials(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { token: TOKEN, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...over };
}

let pg: TestPostgres;
const cleanups: Array<() => Promise<void> | void> = [];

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
  vi.useRealTimers();
  try {
    while (cleanups.length > 0) await cleanups.pop()!();
  } finally {
    await emptyTables();
  }
}, 30000);

async function startWorld(options: Parameters<typeof discordWorld>[0] = {}): Promise<World> {
  const world = await discordWorld({
    token: TOKEN,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    cleanups,
    ...options,
  });
  return world;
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

async function startApp(options: {
  world: World;
  settings?: Partial<TestSettings>;
  timings?: Partial<RelayTimings>;
  reloadMs?: number;
  log?: Logger;
}): Promise<{ app: RelayApp; settings: TestSettings; stop: () => Promise<void> }> {
  const settings = makeSettings(options.settings);
  const app = await startRelay({
    settings,
    timings: { ...baseTimings, ...options.timings },
    ...(options.reloadMs !== undefined ? { reloadMs: options.reloadMs } : {}),
    ...(options.log ? { log: options.log } : {}),
    discordBaseUrl: options.world.apiBase,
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

async function connectClient(options: {
  apps: Array<{ name: string; app: RelayApp }>;
  keyId: string;
  privateKey: KeyObject;
  onMessage?: (route: string) => unknown;
}): Promise<{ client: RelayClient; inbox: Inbox; stop: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "relay-discord-inbox-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const inbox = await Inbox.open(dir);
  const client = new RelayClient({
    copies: options.apps.map(({ name, app }) => ({ name, url: `ws://127.0.0.1:${app.port}/box` })),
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

function authHeaders(token: string | null, json = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (json) headers["Content-Type"] = "application/json";
  return headers;
}

function adminHttpUrl(app: RelayApp, path: string): string {
  return `http://127.0.0.1:${app.adminPort}${path}`;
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

async function discordEntry(app: RelayApp, token: string): Promise<Record<string, unknown> | null> {
  const list = await expectJson(await adminGet(app, token, "/channels"), 200);
  if (!Array.isArray(list)) return null;
  const found = list.find((entry) => (entry as { channel?: string }).channel === "discord");
  return found ? (found as Record<string, unknown>) : null;
}

async function failedCheck(
  world: World,
  overrides: Partial<{ token: string; clientId: string; clientSecret: string }> = {},
): Promise<string> {
  try {
    await checkDiscordApp(
      {
        token: world.token,
        clientId: world.clientId,
        clientSecret: world.clientSecret,
        ...overrides,
      },
      world.apiBase,
    );
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  }
  throw new Error("expected checkDiscordApp to throw");
}

describe("discordMessage", () => {
  it("turns a person's MESSAGE_CREATE into the box's event with a snowflake time", () => {
    const result = discordMessage("MESSAGE_CREATE", message());
    expect(result).toEqual({
      address: { channel: "discord", workspace: GUILD, chat: CHANNEL_A, topic: "" },
      frame: {
        id: `dc-${MESSAGE_ID}`,
        channel: "discord",
        vendor_id: MESSAGE_ID,
        order: MESSAGE_ID,
        sent_at: Number((BigInt(MESSAGE_ID) >> 22n) + 1420070400000n),
        payload: { type: "message", text: "ciao", files: [], sender: AUTHOR, message_id: MESSAGE_ID },
      },
    });
    expect(discordMessage("MESSAGE_CREATE", message({ type: 19 }))).not.toBeNull();
    expect(discordMessage("MESSAGE_CREATE", message({ type: undefined }))).not.toBeNull();
    expect(discordMessage("MESSAGE_CREATE", message({ author: { id: AUTHOR } }))).not.toBeNull();
    expect(discordMessage("MESSAGE_CREATE", message({ author: { id: AUTHOR, bot: false } }))).not.toBeNull();
  });

  it("drops everything that is not a person's plain or reply message", () => {
    for (const [type, data] of [
      ["MESSAGE_UPDATE", message()],
      ["READY", message()],
      ["MESSAGE_CREATE", null],
      ["MESSAGE_CREATE", []],
      ["MESSAGE_CREATE", message({ type: 1 })],
      ["MESSAGE_CREATE", message({ type: 20 })],
      ["MESSAGE_CREATE", message({ guild_id: undefined })],
      ["MESSAGE_CREATE", message({ channel_id: undefined })],
      ["MESSAGE_CREATE", message({ id: undefined })],
      ["MESSAGE_CREATE", message({ author: undefined })],
      ["MESSAGE_CREATE", message({ author: { bot: false } })],
      ["MESSAGE_CREATE", message({ guild_id: "not-digits" })],
      ["MESSAGE_CREATE", message({ guild_id: "1".repeat(21) })],
      ["MESSAGE_CREATE", message({ channel_id: "" })],
      ["MESSAGE_CREATE", message({ id: "1".repeat(21) })],
      ["MESSAGE_CREATE", message({ author: { id: "12ab", bot: false } })],
      ["MESSAGE_CREATE", message({ author: { id: AUTHOR, bot: true } })],
      ["MESSAGE_CREATE", message({ webhook_id: WEBHOOK })],
      ["MESSAGE_CREATE", message({ content: "" })],
      ["MESSAGE_CREATE", message({ content: undefined })],
      ["MESSAGE_CREATE", message({ content: "", attachments: [] })],
    ] as Array<[string, unknown]>) {
      expect(discordMessage(type, data), `${type} ${JSON.stringify(data)}`).toBeNull();
    }
  });

  it("maps attachments to files and keeps only the fields that are present", () => {
    const result = discordMessage(
      "MESSAGE_CREATE",
      message({
        content: "",
        attachments: [
          {
            url: "https://cdn.discordapp.com/a.pdf",
            filename: "a.pdf",
            content_type: "application/pdf",
            size: 2048,
          },
          { url: "https://cdn.discordapp.com/b.png", filename: "b.png" },
          { filename: "no-url.pdf" },
          null,
        ],
      }),
    );
    expect(result?.frame.payload).toMatchObject({
      text: "",
      files: [
        {
          kind: "file",
          url: "https://cdn.discordapp.com/a.pdf",
          name: "a.pdf",
          mime: "application/pdf",
          size: 2048,
        },
        { kind: "file", url: "https://cdn.discordapp.com/b.png", name: "b.png" },
      ],
    });
    const files = result?.frame.payload.files as Array<Record<string, unknown>>;
    expect(files).toHaveLength(2);
    expect(files[1]).not.toHaveProperty("mime");
    expect(files[1]).not.toHaveProperty("size");
  });
});

describe("discordInbound", () => {
  const route: Route = {
    route: "route-1",
    machine: "box-1",
    person: "p-1",
    assistant: "a-1",
    language: "en",
    channel: "discord",
    address: { channel: "discord", workspace: GUILD, chat: CHANNEL_A, topic: "" },
  };

  it("hands a message to its box and logs only the machine, result and time", async () => {
    const events: EventFrame[] = [];
    const lines: string[] = [];
    const handle = discordInbound({
      store: {
        routeAt: (address) =>
          address.channel === "discord" && address.workspace === GUILD && address.chat === CHANNEL_A ? route : null,
      },
      relay: {
        deliver(event) {
          events.push(event);
          return Promise.resolve("acked");
        },
      },
      log: pino({ level: "trace" }, { write: (line: string) => void lines.push(line) }),
    });
    const text = "PLANTED_DISCORD_TEXT_9a7c";
    const data = message({ content: text });
    handle("MESSAGE_CREATE", data);
    await waitFor(() => events.length === 1 && lines.length === 1, 2000, "event and log line");
    expect(events[0]).toEqual({
      t: "event",
      route: "route-1",
      ...discordMessage("MESSAGE_CREATE", data)!.frame,
    });
    const line = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(line).toMatchObject({ machine: "box-1", channel: "discord", result: "acked" });
    expect(typeof line.ms).toBe("number");
    expect(lines[0]).toContain("discord event");
    const all = lines.join("");
    for (const planted of [text, GUILD, CHANNEL_A, AUTHOR, TOKEN, CLIENT_SECRET]) {
      expect(all).not.toContain(planted);
    }
  });

  it("logs a failed or rejected delivery without throwing or rejecting unhandled", async () => {
    const lines: string[] = [];
    const log = pino({ level: "trace" }, { write: (line: string) => void lines.push(line) });
    let result: DeliveryResult = "unreachable";
    const unreachable = discordInbound({
      store: { routeAt: () => route },
      relay: { deliver: () => Promise.resolve(result) },
      log,
    });
    unreachable("MESSAGE_CREATE", message({ id: "1000000000000000001" }));
    await waitFor(() => lines.length === 1, 2000, "unreachable log line");
    expect(JSON.parse(lines[0]!)).toMatchObject({ machine: "box-1", result: "unreachable" });

    result = "timeout";
    unreachable("MESSAGE_CREATE", message({ id: "1000000000000000002" }));
    await waitFor(() => lines.length === 2, 2000, "timeout log line");
    expect(JSON.parse(lines[1]!)).toMatchObject({ result: "timeout" });

    const rejecting = discordInbound({
      store: { routeAt: () => route },
      relay: { deliver: () => Promise.reject(new Error("planted failure")) },
      log,
    });
    expect(() => rejecting("MESSAGE_CREATE", message({ id: "1000000000000000003" }))).not.toThrow();
    await waitFor(() => lines.length === 3, 2000, "rejected delivery log line");
    expect(JSON.parse(lines[2]!)).toMatchObject({ machine: "box-1", result: "unreachable" });
    await delay(20);
  });

  it("sends nothing for an unknown channel, a bot, a webhook, another dispatch or a broken store", async () => {
    const events: EventFrame[] = [];
    const lines: string[] = [];
    const handle = discordInbound({
      store: { routeAt: (address) => (address.chat === CHANNEL_A ? route : null) },
      relay: {
        deliver(event) {
          events.push(event);
          return Promise.resolve("acked");
        },
      },
      log: pino({ level: "trace" }, { write: (line: string) => void lines.push(line) }),
    });
    handle("MESSAGE_CREATE", message({ channel_id: UNKNOWN_CHANNEL }));
    handle("MESSAGE_CREATE", message({ author: { id: AUTHOR, bot: true } }));
    handle("MESSAGE_CREATE", message({ webhook_id: WEBHOOK }));
    handle("MESSAGE_UPDATE", message());
    handle("MESSAGE_CREATE", message({ content: "" }));
    expect(() => handle("MESSAGE_CREATE", null as never)).not.toThrow();
    await delay(30);
    expect(events).toEqual([]);
    expect(lines).toEqual([]);

    const broken = discordInbound({
      store: {
        routeAt() {
          throw new Error("store broke");
        },
      },
      relay: { deliver: () => Promise.resolve("acked") },
      log: pino({ level: "silent" }, { write() {} }),
    });
    expect(() => broken("MESSAGE_CREATE", message())).not.toThrow();
  });
});

describe("checkDiscordApp", () => {
  it("reads the application with the bot token, checks message content and exchanges client credentials", async () => {
    const world = await startWorld({ application: { name: "Cerase App", botUsername: "cerase_bot" } });
    const checked = await checkDiscordApp(
      { token: world.token, clientId: world.clientId, clientSecret: world.clientSecret },
      world.apiBase,
    );
    expect(checked).toEqual({ bot: "cerase_bot" });
    expect(world.applicationRequests).toHaveLength(1);
    expect(world.applicationRequests[0]?.url).toContain("/applications/@me");
    expect(world.applicationRequests[0]?.authorization).toBe(`Bot ${world.token}`);
    expect(world.tokenRequests).toHaveLength(1);
    expect(world.tokenRequests[0]?.url).toContain("/oauth2/token");
    expect(world.tokenRequests[0]?.authorization).toBe(
      `Basic ${Buffer.from(`${world.clientId}:${world.clientSecret}`, "utf8").toString("base64")}`,
    );
    expect(world.tokenRequests[0]?.contentType).toContain("application/x-www-form-urlencoded");
    const form = new URLSearchParams(world.tokenRequests[0]!.body);
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(form.get("scope")).toBe("identify");

    world.setApplication({ botUsername: null, name: "Fallback App" });
    expect(
      await checkDiscordApp(
        { token: world.token, clientId: world.clientId, clientSecret: world.clientSecret },
        world.apiBase,
      ),
    ).toEqual({ bot: "Fallback App" });
  });

  it("accepts either message content flag and refuses an application without one", async () => {
    const world = await startWorld();
    const app = { token: world.token, clientId: world.clientId, clientSecret: world.clientSecret };
    for (const flags of [1 << 18, 1 << 19, (1 << 18) | (1 << 19)]) {
      world.setApplication({ flags });
      expect(await checkDiscordApp(app, world.apiBase)).toEqual({ bot: "cerase_bot" });
    }
    for (const flags of [0, 1 << 17, (1 << 20) | (1 << 21)]) {
      world.setApplication({ flags });
      const before = world.tokenRequests.length;
      expect(await checkDiscordApp(app, world.apiBase)).toBe("no_message_content");
      expect(world.tokenRequests.length).toBe(before);
    }
  });

  it("answers refused for a wrong bot token, a mismatched id and a refused token exchange", async () => {
    const world = await startWorld();
    const app = { token: world.token, clientId: world.clientId, clientSecret: world.clientSecret };
    expect(await checkDiscordApp({ ...app, token: "wrong-token" }, world.apiBase)).toBe("refused");
    world.failNextApplication(401);
    expect(await checkDiscordApp(app, world.apiBase)).toBe("refused");
    world.setApplication({ id: "999999999999999999" });
    const before = world.tokenRequests.length;
    expect(await checkDiscordApp(app, world.apiBase)).toBe("refused");
    expect(world.tokenRequests.length).toBe(before);
    world.setApplication({ id: world.clientId });
    world.failNextToken(400);
    expect(await checkDiscordApp(app, world.apiBase)).toBe("refused");
    world.failNextToken(401);
    expect(await checkDiscordApp(app, world.apiBase)).toBe("refused");
    expect(await checkDiscordApp({ ...app, clientSecret: "wrong-client-secret-12345" }, world.apiBase)).toBe("refused");
  });

  it("throws an error without any secret on another status or a network failure", async () => {
    const world = await startWorld();
    for (const status of [500, 403, 404]) {
      world.failNextApplication(status);
      const text = await failedCheck(world);
      expect(text).not.toContain(world.token);
      expect(text).not.toContain(world.clientSecret);
    }
    world.failNextApplication("network");
    expect(await failedCheck(world)).not.toContain(world.token);
    world.failNextToken(500);
    expect(await failedCheck(world)).not.toContain(world.clientSecret);
    world.failNextToken("network");
    expect(await failedCheck(world)).not.toContain(world.clientSecret);
  });

  it("throws after ten seconds when Discord does not answer", async () => {
    vi.useFakeTimers();
    const fetcher: typeof fetch = () => new Promise<Response>(() => {});
    const check = checkDiscordApp(
      { token: TOKEN, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      "http://127.0.0.1:1",
      fetcher,
    );
    const assertion = expect(check).rejects.toThrow("discord application check failed");
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  });
});

describe("relay Discord channel administration", () => {
  it("refuses invalid bodies, a missing public url, vendor refusals and unavailable answers without storing", async () => {
    const world = await startWorld();
    const logs = captureLogs();
    const { app, settings } = await startApp({ world, log: logs.log });
    const admin = settings.adminToken;
    const valid = appCredentials();
    const badBodies: unknown[] = [
      appCredentials({ token: "short" }),
      appCredentials({ token: `${TOKEN}!` }),
      appCredentials({ token: "x".repeat(121) }),
      appCredentials({ client_id: "1234567890123456" }),
      appCredentials({ client_id: "123456789012345678901" }),
      appCredentials({ client_id: "12345678901234567a" }),
      appCredentials({ client_secret: "short" }),
      appCredentials({ client_secret: `${CLIENT_SECRET}!` }),
      appCredentials({ client_secret: "x".repeat(65) }),
      appCredentials({ extra: "x" }),
      { token: TOKEN, client_id: CLIENT_ID },
      { token: TOKEN, client_secret: CLIENT_SECRET },
      { client_id: CLIENT_ID, client_secret: CLIENT_SECRET },
      { ...valid, bot: "x" },
      "not json",
      "[]",
      "null",
      '"string"',
    ];
    for (const body of badBodies) {
      expect(await expectJson(await adminPut(app, admin, "/channels/discord", body), 400)).toEqual({
        error: "invalid",
      });
    }
    const oversized = JSON.stringify({ ...valid, padding: "x".repeat(70 * 1024) });
    expect(await expectJson(await adminPut(app, admin, "/channels/discord", oversized), 413)).toEqual({
      error: "too_large",
    });
    expect(world.applicationRequests).toHaveLength(0);

    world.failNextApplication(401);
    expect(await expectJson(await adminPut(app, admin, "/channels/discord", valid), 400)).toEqual({
      error: "refused",
    });
    world.setApplication({ id: "999999999999999999" });
    expect(await expectJson(await adminPut(app, admin, "/channels/discord", valid), 400)).toEqual({
      error: "refused",
    });
    world.setApplication({ id: world.clientId, flags: 0 });
    expect(await expectJson(await adminPut(app, admin, "/channels/discord", valid), 400)).toEqual({
      error: "no_message_content",
    });
    world.setApplication({ flags: 1 << 18 });
    world.failNextApplication(500);
    expect(await expectJson(await adminPut(app, admin, "/channels/discord", valid), 502)).toEqual({
      error: "vendor_unavailable",
    });
    world.failNextApplication("network");
    expect(await expectJson(await adminPut(app, admin, "/channels/discord", valid), 502)).toEqual({
      error: "vendor_unavailable",
    });
    world.failNextToken(400);
    expect(await expectJson(await adminPut(app, admin, "/channels/discord", valid), 400)).toEqual({
      error: "refused",
    });
    world.failNextToken(401);
    expect(await expectJson(await adminPut(app, admin, "/channels/discord", valid), 400)).toEqual({
      error: "refused",
    });
    world.failNextToken(500);
    expect(await expectJson(await adminPut(app, admin, "/channels/discord", valid), 502)).toEqual({
      error: "vendor_unavailable",
    });
    expect(await expectJson(await adminGet(app, admin, "/channels"), 200)).toEqual([]);
    expect(logs.raw()).not.toContain(TOKEN);
    expect(logs.raw()).not.toContain(CLIENT_SECRET);

    const noUrl = await startApp({ world, settings: { publicUrl: null } });
    const before = world.applicationRequests.length;
    expect(
      await expectJson(await adminPut(noUrl.app, noUrl.settings.adminToken, "/channels/discord", valid), 409),
    ).toEqual({ error: "no_public_url" });
    expect(world.applicationRequests.length).toBe(before);
    expect(await expectJson(await adminGet(noUrl.app, noUrl.settings.adminToken, "/channels"), 200)).toEqual([]);
  }, 15000);

  it("stores the app, starts the gateway, lists its state and stops it on delete", async () => {
    const world = await startWorld();
    const keys = makeKeys();
    const { app, settings } = await startApp({ world, settings: keys, reloadMs: 100 });
    const admin = settings.adminToken;
    expect(await expectJson(await adminDelete(app, admin, "/channels/discord"), 404)).toEqual({
      error: "unknown_channel",
    });
    expect(await expectJson(await adminPut(app, admin, "/channels/discord", appCredentials()), 200)).toEqual({
      channel: "discord",
      bot: "cerase_bot",
    });
    await waitFor(async () => (await discordEntry(app, admin))?.status === "ready", 3000, "gateway ready");
    const entry = await discordEntry(app, admin);
    expect(entry).toMatchObject({ channel: "discord", bot: "cerase_bot", status: "ready" });
    expect(entry).not.toHaveProperty("reason");
    expect(await expectJson(await adminGet(app, admin, "/channels"), 200)).not.toContain(TOKEN);
    expect(JSON.stringify(await expectJson(await adminGet(app, admin, "/channels"), 200))).not.toContain(CLIENT_SECRET);

    const store = await RouteStore.open({
      databaseUrl: pg.url,
      vault: makeVault(keys),
      reloadMs: 100,
      log: silentLog,
    });
    try {
      expect(store.channel("discord")).toEqual({
        token: TOKEN,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        bot: "cerase_bot",
      });
    } finally {
      await store.close();
    }

    await expectEmpty(await adminDelete(app, admin, "/channels/discord"), 204);
    await waitFor(() => world.openConnections === 0, 3000, "gateway stopped");
    expect(await expectJson(await adminGet(app, admin, "/channels"), 200)).toEqual([]);
    expect(await expectJson(await adminDelete(app, admin, "/channels/discord"), 404)).toEqual({
      error: "unknown_channel",
    });
  }, 15000);

  it("starts a gateway at boot when the channel is already stored and reports its refusal reason", async () => {
    const world = await startWorld();
    const keys = makeKeys();
    const store = await RouteStore.open({
      databaseUrl: pg.url,
      vault: makeVault(keys),
      reloadMs: 100,
      log: silentLog,
    });
    try {
      await store.setChannel("discord", {
        token: TOKEN,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        bot: "cerase_bot",
      });
    } finally {
      await store.close();
    }
    const { app, settings } = await startApp({ world, settings: keys, reloadMs: 100 });
    await waitFor(async () => (await discordEntry(app, settings.adminToken))?.status === "ready", 3000, "boot ready");
    expect(world.identifies).toBe(1);
    expect(world.openConnections).toBe(1);

    const refusedWorld = await startWorld();
    const refusedKeys = makeKeys();
    const refusedStore = await RouteStore.open({
      databaseUrl: pg.url,
      vault: makeVault(refusedKeys),
      reloadMs: 100,
      log: silentLog,
    });
    try {
      await refusedStore.setChannel("discord", {
        token: TOKEN_2,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        bot: "cerase_bot",
      });
    } finally {
      await refusedStore.close();
    }
    const refusedApp = await startApp({ world: refusedWorld, settings: refusedKeys, reloadMs: 100 });
    await waitFor(
      async () => (await discordEntry(refusedApp.app, refusedApp.settings.adminToken))?.status === "refused",
      3000,
      "boot refused",
    );
    const entry = await discordEntry(refusedApp.app, refusedApp.settings.adminToken);
    expect(entry?.status).toBe("refused");
    expect(typeof entry?.reason).toBe("string");
    expect(entry?.reason).toContain("4004");
    expect(JSON.stringify(entry)).not.toContain(TOKEN_2);
  }, 15000);

  it("replaces the gateway when the token changes on either copy and stops it when the channel is removed", async () => {
    const world = await startWorld();
    const keys = makeKeys();
    const copyA = await startApp({ world, settings: { ...keys, copy: "a" }, reloadMs: 60000 });
    const copyB = await startApp({ world, settings: { ...keys, copy: "b" }, reloadMs: 60000 });
    expect(
      await expectJson(
        await adminPut(copyA.app, copyA.settings.adminToken, "/channels/discord", appCredentials()),
        200,
      ),
    ).toEqual({ channel: "discord", bot: "cerase_bot" });
    await waitFor(() => world.identifies === 2 && world.openConnections === 2, 3000, "both copies hold a session");

    world.setToken(TOKEN_2);
    expect(
      await expectJson(
        await adminPut(copyA.app, copyA.settings.adminToken, "/channels/discord", appCredentials({ token: TOKEN_2 })),
        200,
      ),
    ).toEqual({ channel: "discord", bot: "cerase_bot" });
    await waitFor(
      () => world.identifies === 4 && world.openConnections === 2,
      3000,
      "both copies replaced their session",
    );
    expect(world.identifyPayloads.map((payload) => payload.token)).toEqual([TOKEN, TOKEN, TOKEN_2, TOKEN_2]);

    await expectEmpty(await adminDelete(copyB.app, copyB.settings.adminToken, "/channels/discord"), 204);
    await waitFor(() => world.openConnections === 0, 3000, "both copies stopped their session");
    await waitFor(
      async () =>
        (await discordEntry(copyA.app, copyA.settings.adminToken)) === null &&
        (await discordEntry(copyB.app, copyB.settings.adminToken)) === null,
      3000,
      "both lists forgot discord",
    );
  }, 15000);

  it("closes this copy's session when draining starts while the other copy keeps its own", async () => {
    const world = await startWorld();
    const keys = makeKeys();
    const copyA = await startApp({ world, settings: { ...keys, copy: "a" }, reloadMs: 60000 });
    const copyB = await startApp({ world, settings: { ...keys, copy: "b" }, reloadMs: 60000 });
    expect(
      await expectJson(
        await adminPut(copyA.app, copyA.settings.adminToken, "/channels/discord", appCredentials()),
        200,
      ),
    ).toEqual({ channel: "discord", bot: "cerase_bot" });
    await waitFor(() => world.identifies === 2 && world.openConnections === 2, 3000, "both copies hold a session");
    const draining = copyA.app.drain();
    await waitFor(() => world.openConnections === 1, 2000, "draining copy closed its session");
    await draining;
    await waitFor(
      async () => (await discordEntry(copyA.app, copyA.settings.adminToken))?.status === "stopped",
      2000,
      "draining copy reports stopped",
    );
    expect((await discordEntry(copyB.app, copyB.settings.adminToken))?.status).toBe("ready");
    expect(world.openConnections).toBe(1);
  }, 15000);
});

describe("relay Discord end to end", () => {
  it("hands each channel's message only to that machine and ignores unknown, bot and webhook messages", async () => {
    const world = await startWorld();
    const keys = makeKeys();
    const addressA: Address = { channel: "discord", workspace: GUILD, chat: CHANNEL_A, topic: "" };
    const addressB: Address = { channel: "discord", workspace: GUILD, chat: CHANNEL_B, topic: "" };
    const setupA = await setupBoxRoutes({ keys, machine: "machine-a", keyId: "key-a", addresses: [addressA] });
    const setupB = await setupBoxRoutes({ keys, machine: "machine-b", keyId: "key-b", addresses: [addressB] });
    const { app, settings } = await startApp({ world, settings: keys, reloadMs: 100 });
    expect(
      await expectJson(await adminPut(app, settings.adminToken, "/channels/discord", appCredentials()), 200),
    ).toEqual({ channel: "discord", bot: "cerase_bot" });
    await waitFor(
      async () => (await discordEntry(app, settings.adminToken))?.status === "ready",
      3000,
      "gateway ready",
    );

    const boxA = await connectClient({
      apps: [{ name: "a", app }],
      keyId: "key-a",
      privateKey: setupA.key.privateKey,
    });
    const boxB = await connectClient({
      apps: [{ name: "a", app }],
      keyId: "key-b",
      privateKey: setupB.key.privateKey,
    });
    await waitFor(
      () => boxA.client.copyConnected().includes("a") && boxB.client.copyConnected().includes("a"),
      3000,
      "both boxes connected",
    );
    const routeA = setupA.routes[0]!.route;
    const routeB = setupB.routes[0]!.route;
    const idA = "1000000000000000001";
    const idB = "1000000000000000002";
    world.sendDispatch("MESSAGE_CREATE", message({ id: idA, channel_id: CHANNEL_A, content: "for A" }));
    world.sendDispatch("MESSAGE_CREATE", message({ id: idB, channel_id: CHANNEL_B, content: "for B" }));
    world.sendDispatch(
      "MESSAGE_CREATE",
      message({ id: "1000000000000000003", channel_id: UNKNOWN_CHANNEL, content: "nobody" }),
    );
    world.sendDispatch(
      "MESSAGE_CREATE",
      message({ id: "1000000000000000004", channel_id: CHANNEL_A, content: "bot", author: { id: AUTHOR, bot: true } }),
    );
    world.sendDispatch(
      "MESSAGE_CREATE",
      message({ id: "1000000000000000005", channel_id: CHANNEL_A, content: "hook", webhook_id: WEBHOOK }),
    );
    await waitFor(
      () => boxA.inbox.next(routeA) !== null && boxB.inbox.next(routeB) !== null,
      3000,
      "each box got its message",
    );
    await delay(100);
    const keptA = boxA.inbox.next(routeA)!;
    const keptB = boxB.inbox.next(routeB)!;
    expect(keptA.payload).toMatchObject({ text: "for A", sender: AUTHOR, message_id: idA });
    expect(keptB.payload).toMatchObject({ text: "for B", sender: AUTHOR, message_id: idB });
    await boxA.inbox.started(keptA);
    await boxB.inbox.started(keptB);
    expect(boxA.inbox.next(routeA)).toBeNull();
    expect(boxB.inbox.next(routeB)).toBeNull();
    expect(boxA.inbox.routesWaiting()).toEqual([]);
    expect(boxB.inbox.routesWaiting()).toEqual([]);
  }, 20000);

  it("delivers ten messages each once while one copy is stopped and started again", async () => {
    const world = await startWorld();
    const keys = makeKeys();
    const address: Address = { channel: "discord", workspace: GUILD, chat: CHANNEL_A, topic: "" };
    const setup = await setupBoxRoutes({ keys, machine: "box-m", keyId: "box-k", addresses: [address] });
    const route = setup.routes[0]!.route;
    const copyA = await startApp({ world, settings: { ...keys, copy: "a" }, reloadMs: 100 });
    const copyB = await startApp({ world, settings: { ...keys, copy: "b" }, reloadMs: 100 });
    expect(
      await expectJson(
        await adminPut(copyA.app, copyA.settings.adminToken, "/channels/discord", appCredentials()),
        200,
      ),
    ).toEqual({ channel: "discord", bot: "cerase_bot" });
    await waitFor(() => world.identifies === 2 && world.openConnections === 2, 3000, "both copies hold a session");

    let announced = 0;
    const box = await connectClient({
      apps: [
        { name: "a", app: copyA.app },
        { name: "b", app: copyB.app },
      ],
      keyId: "box-k",
      privateKey: setup.key.privateKey,
      onMessage: () => {
        announced += 1;
      },
    });
    await waitFor(() => box.client.copyConnected().sort().join(",") === "a,b", 3000, "box connected to both");

    const ids = Array.from({ length: 10 }, (_, index) => String(1000000000000000100n + BigInt(index)));
    const send = (index: number): void => {
      world.sendDispatch("MESSAGE_CREATE", message({ id: ids[index], content: `message ${index}` }));
    };
    for (let index = 0; index < 3; index += 1) send(index);
    await waitFor(() => announced === 3, 3000, "first three messages");

    const port = copyA.app.port;
    const adminPort = copyA.app.adminPort;
    await copyA.stop();
    await waitFor(
      () => world.openConnections === 1 && box.client.copyConnected().join(",") === "b",
      3000,
      "copy a stopped",
    );
    for (let index = 3; index < 6; index += 1) send(index);
    await waitFor(() => announced === 6, 3000, "three messages while one copy is stopped");

    const restarted = await startApp({
      world,
      settings: {
        ...keys,
        copy: "a",
        port,
        adminPort,
        adminToken: copyA.settings.adminToken,
      },
      reloadMs: 100,
    });
    await waitFor(
      () => world.identifies === 3 && world.openConnections === 2,
      3000,
      "restarted copy started its gateway at boot",
    );
    await waitFor(() => box.client.copyConnected().sort().join(",") === "a,b", 3000, "box reconnected to both");
    for (let index = 6; index < 10; index += 1) send(index);
    await waitFor(() => announced === 10, 4000, "all ten messages");

    const received: string[] = [];
    for (;;) {
      const event = box.inbox.next(route);
      if (event === null) break;
      received.push(String(event.vendor_id));
      await box.inbox.started(event);
    }
    expect(received.sort()).toEqual([...ids].sort());
    await delay(100);
    expect(announced).toBe(10);
    expect(restarted.app.port).toBe(port);
  }, 30000);

  it("keeps the token, client secret, message text and Discord ids out of the logs", async () => {
    const world = await startWorld();
    const logs = captureLogs();
    const keys = makeKeys();
    const address: Address = { channel: "discord", workspace: GUILD, chat: CHANNEL_A, topic: "" };
    const setup = await setupBoxRoutes({ keys, machine: "leak-m", keyId: "leak-k", addresses: [address] });
    const { app, settings } = await startApp({
      world,
      settings: keys,
      log: logs.log,
      reloadMs: 100,
    });
    expect(
      await expectJson(await adminPut(app, settings.adminToken, "/channels/discord", appCredentials()), 200),
    ).toEqual({ channel: "discord", bot: "cerase_bot" });
    await waitFor(
      async () => (await discordEntry(app, settings.adminToken))?.status === "ready",
      3000,
      "gateway ready",
    );
    const box = await connectClient({
      apps: [{ name: "a", app }],
      keyId: "leak-k",
      privateKey: setup.key.privateKey,
    });
    await waitFor(() => box.client.copyConnected().includes("a"), 3000, "box connected");
    const text = "PLANTED_DISCORD_MESSAGE_TEXT_8f2a";
    world.sendDispatch("MESSAGE_CREATE", message({ id: MESSAGE_ID, content: text }));
    await waitFor(() => box.inbox.next(setup.routes[0]!.route) !== null, 3000, "message reached box");

    expect(logs.raw().length).toBeGreaterThan(0);
    expect(
      leaksIn(logs.raw(), [
        { label: "token", value: TOKEN },
        { label: "client secret", value: CLIENT_SECRET },
        { label: "message text", value: text },
        { label: "guild id", value: GUILD },
        { label: "channel id", value: CHANNEL_A },
        { label: "author id", value: AUTHOR },
      ]),
    ).toEqual([]);
  }, 20000);
});
