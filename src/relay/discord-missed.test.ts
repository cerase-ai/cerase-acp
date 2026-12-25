// The Discord messages a session missed: read oldest first, delivered once,
// and recovered by the relay or by the box asking.

import { type KeyObject, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino, { type Logger } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type RelayApp, startRelay } from "./app.js";
import { RelayClient } from "./client.js";
import { discordIdAt, readMissed } from "./discord-missed.js";
import { makeMachineKey } from "./handshake.js";
import { Inbox } from "./inbox.js";
import type { EventFrame } from "./protocol.js";
import type { RelayTimings } from "./server.js";
import type { RelaySettings } from "./settings.js";
import { type Address, type Route, RouteStore } from "./store.js";
import { discordWorld, type World } from "./testing/discord-world.js";
import { startPostgres, type TestPostgres } from "./testing/postgres.js";
import { Vault } from "./vault.js";

const GUILD = "111111111111111111";
const CHANNEL_A = "222222222222222222";
const CHANNEL_B = "333333333333333333";
const CHANNEL_C = "444444444444444444";
const AUTHOR = "444444444444444444";
const CLIENT_ID = "123456789012345678";
const CLIENT_SECRET = "discord-client-secret-1234567890";
const TOKEN = `discord-bot-token-${"A".repeat(40)}`;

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
  };
}

function routeFor(address: Address, over: Partial<Route> = {}): Route {
  return {
    route: "route-1",
    machine: "box-1",
    person: "p-1",
    assistant: "a-1",
    language: "en",
    channel: "discord",
    address,
    ...over,
  };
}

async function unitWorld() {
  const world = await discordWorld({
    token: TOKEN,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    cleanups,
  });
  world.addChannel(GUILD, { id: CHANNEL_A });
  const address: Address = { channel: "discord", workspace: GUILD, chat: CHANNEL_A, topic: "" };
  return { world, address };
}

const cleanups: Array<() => Promise<void> | void> = [];

let pg: TestPostgres;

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
    await pg.query(`TRUNCATE TABLE ${names} RESTART IDENTITY CASCADE`);
  }
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  await emptyTables();
}, 30000);

describe("readMissed", () => {
  it("reads 250 messages over three pages oldest first, waiting for each delivery before the next", async () => {
    const { world, address } = await unitWorld();
    const base = Date.now() - 60 * 60 * 1000;
    const ids = Array.from({ length: 250 }, (_, index) => discordIdAt(base + index * 1000));
    for (const [index, id] of ids.entries()) {
      world.postMessage(CHANNEL_A, { id, content: `message ${index}` });
    }
    const route = routeFor(address);
    const delivered: string[] = [];
    let active = 0;
    let maxActive = 0;
    const read = readMissed({
      store: { routeAt: () => route },
      relay: {
        deliver: async (event) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          if (delivered.length === 0) await delay(20);
          delivered.push(event.vendor_id);
          active -= 1;
          return "acked";
        },
      },
      baseUrl: world.apiBase,
      token: world.token,
      log: silentLog,
    });
    expect(await read(address, "0")).toBe(250);
    expect(delivered).toEqual(ids);
    expect(new Set(delivered).size).toBe(250);
    expect(maxActive).toBe(1);
    expect(world.messageRequests).toHaveLength(3);
    expect(world.messageRequests.map((request) => request.limit)).toEqual(["100", "100", "100"]);
    expect(world.messageRequests[1]!.after).toBe(ids[99]);
    expect(world.messageRequests[2]!.after).toBe(ids[199]);
  });

  it("skips a bot, a webhook and a message of 48 hours ago, and does not deliver an answered message again", async () => {
    const { world, address } = await unitWorld();
    const now = Date.now();
    const old = discordIdAt(now - 48 * 60 * 60 * 1000);
    const first = discordIdAt(now - 2 * 60 * 60 * 1000);
    const second = discordIdAt(now - 60 * 60 * 1000);
    const third = discordIdAt(now - 30 * 60 * 1000);
    world.postMessage(CHANNEL_A, { id: old, content: "too old" });
    world.postMessage(CHANNEL_A, {
      id: discordIdAt(now - 3 * 60 * 60 * 1000),
      content: "bot",
      author: { id: AUTHOR, bot: true },
    });
    world.postMessage(CHANNEL_A, {
      id: discordIdAt(now - 2 * 60 * 60 * 1000 + 1),
      content: "hook",
      webhook_id: "555555555555555555",
    });
    world.postMessage(CHANNEL_A, { id: first, content: "first" });
    world.postMessage(CHANNEL_A, { id: second, content: "second" });

    const route = routeFor(address);
    const events: EventFrame[] = [];
    const read = readMissed({
      store: { routeAt: () => route },
      relay: {
        deliver: async (event) => {
          events.push(event);
          return "acked";
        },
      },
      baseUrl: world.apiBase,
      token: world.token,
      log: silentLog,
    });
    expect(await read(address, "0")).toBe(2);
    expect(events.map((event) => event.vendor_id)).toEqual([first, second]);
    expect(BigInt(world.messageRequests[0]!.after!)).toBeGreaterThan(BigInt(old));

    world.postMessage(CHANNEL_A, { id: third, content: "third" });
    events.length = 0;
    expect(await read(address, second)).toBe(1);
    expect(events.map((event) => event.vendor_id)).toEqual([third]);
  });

  it("waits for a 429 and continues the read", async () => {
    const { world, address } = await unitWorld();
    const id = discordIdAt(Date.now() - 60 * 60 * 1000);
    world.postMessage(CHANNEL_A, { id, content: "after a limit" });
    world.failNextMessages({ status: 429, retry_after: 0.05 });
    const route = routeFor(address);
    const events: EventFrame[] = [];
    const read = readMissed({
      store: { routeAt: () => route },
      relay: {
        deliver: async (event) => {
          events.push(event);
          return "acked";
        },
      },
      baseUrl: world.apiBase,
      token: world.token,
      log: silentLog,
    });
    const started = Date.now();
    expect(await read(address, "0")).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
    expect(world.messageRequests).toHaveLength(2);
    expect(events.map((event) => event.vendor_id)).toEqual([id]);
  });

  it("makes two reads of the same channel at the same time one", async () => {
    const { world, address } = await unitWorld();
    const id = discordIdAt(Date.now() - 60 * 60 * 1000);
    world.postMessage(CHANNEL_A, { id, content: "once" });
    const route = routeFor(address);
    const events: EventFrame[] = [];
    const read = readMissed({
      store: { routeAt: () => route },
      relay: {
        deliver: async (event) => {
          events.push(event);
          return "acked";
        },
      },
      baseUrl: world.apiBase,
      token: world.token,
      log: silentLog,
    });
    const first = read(address, "0");
    const second = read(address, "0");
    expect(second).toBe(first);
    expect(await Promise.all([first, second])).toEqual([1, 1]);
    expect(world.messageRequests).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  it("logs only the machine, channel, count and duration", async () => {
    const { world, address } = await unitWorld();
    const logs = captureLogs();
    const text = "PLANTED_DISCORD_MISSED_TEXT_7a3c";
    const id = discordIdAt(Date.now() - 60 * 60 * 1000);
    world.postMessage(CHANNEL_A, { id, content: text });
    const route = routeFor(address);
    const read = readMissed({
      store: { routeAt: () => route },
      relay: { deliver: async () => "acked" },
      baseUrl: world.apiBase,
      token: world.token,
      log: logs.log,
    });
    expect(await read(address, "0")).toBe(1);
    const lines = logs
      .raw()
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const missed = lines.find((line) => line.msg === "discord missed messages");
    expect(missed).toMatchObject({ machine: "box-1", channel: "discord", count: 1 });
    expect(typeof missed?.ms).toBe("number");
    expect(missed).not.toHaveProperty("route");
    expect(missed).not.toHaveProperty("chat");
    expect(missed).not.toHaveProperty("after");
    const raw = logs.raw();
    for (const planted of [text, id, GUILD, CHANNEL_A, AUTHOR, world.token]) {
      expect(raw).not.toContain(planted);
    }
  });
});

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

function appCredentials(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { token: TOKEN, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...over };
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

async function startWorld(): Promise<World> {
  return discordWorld({
    token: TOKEN,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    cleanups,
  });
}

async function startApp(options: {
  world: World;
  settings?: Partial<TestSettings>;
  log?: Logger;
}): Promise<{ app: RelayApp; settings: TestSettings; stop: () => Promise<void> }> {
  const settings = makeSettings(options.settings);
  const app = await startRelay({
    settings,
    timings: baseTimings,
    reloadMs: 100,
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
}): Promise<{ client: RelayClient; inbox: Inbox; stop: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "relay-discord-missed-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const inbox = await Inbox.open(dir);
  const client = new RelayClient({
    copies: options.apps.map(({ name, app }) => ({ name, url: `ws://127.0.0.1:${app.port}/box` })),
    keyId: options.keyId,
    privateKey: options.privateKey,
    inbox,
    onMessage: () => {},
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

async function putDiscordApp(app: RelayApp, token: string): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${app.adminPort}/channels/discord`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(appCredentials()),
  });
  expect(response.status).toBe(200);
}

describe("missed Discord messages end to end", () => {
  it("both copies stopped, three messages written, one copy back: three deliveries in order, each once", async () => {
    const world = await startWorld();
    world.addChannel(GUILD, { id: CHANNEL_A });
    const keys = makeKeys();
    const address: Address = { channel: "discord", workspace: GUILD, chat: CHANNEL_A, topic: "" };
    const setup = await setupBoxRoutes({ keys, machine: "box-m", keyId: "box-k", addresses: [address] });
    const route = setup.routes[0]!.route;

    const copyA = await startApp({ world, settings: { ...keys, copy: "a" } });
    const copyB = await startApp({ world, settings: { ...keys, copy: "b" } });
    await putDiscordApp(copyA.app, copyA.settings.adminToken);
    await waitFor(() => world.identifies === 2 && world.openConnections === 2, 3000, "both copies ready");

    await copyA.stop();
    await copyB.stop();
    await waitFor(() => world.openConnections === 0, 3000, "both copies stopped");

    const base = Date.now();
    const ids = Array.from({ length: 3 }, (_, index) => discordIdAt(base + index + 10));
    for (const [index, id] of ids.entries()) {
      world.postMessage(CHANNEL_A, { id, content: `missed ${index}` });
    }

    const restarted = await startApp({
      world,
      settings: {
        ...keys,
        copy: "a",
        port: copyA.app.port,
        adminPort: copyA.app.adminPort,
        adminToken: copyA.settings.adminToken,
      },
    });
    await waitFor(() => world.identifies === 3 && world.openConnections === 1, 3000, "one copy back");
    const box = await connectClient({
      apps: [{ name: "a", app: restarted.app }],
      keyId: "box-k",
      privateKey: setup.key.privateKey,
    });
    await waitFor(() => box.client.copyConnected().includes("a"), 3000, "box connected");
    await box.client.op(route, "missed", { after: "0" });
    await waitFor(() => box.inbox.next(route) !== null, 3000, "first delivery");
    await delay(100);

    const received: string[] = [];
    for (;;) {
      const event = box.inbox.next(route);
      if (event === null) break;
      received.push(String(event.vendor_id));
      await box.inbox.started(event);
    }
    expect(received).toEqual(ids);

    await box.client.op(route, "missed", { after: "0" });
    await delay(100);
    expect(box.inbox.next(route)).toBeNull();
  }, 30000);

  it("both copies re-identify and the box asks: three deliveries in order, each once", async () => {
    const world = await startWorld();
    world.addChannel(GUILD, { id: CHANNEL_A });
    const keys = makeKeys();
    const address: Address = { channel: "discord", workspace: GUILD, chat: CHANNEL_A, topic: "" };
    const setup = await setupBoxRoutes({ keys, machine: "box-m", keyId: "box-k", addresses: [address] });
    const route = setup.routes[0]!.route;

    const copyA = await startApp({ world, settings: { ...keys, copy: "a" } });
    const copyB = await startApp({ world, settings: { ...keys, copy: "b" } });
    await putDiscordApp(copyA.app, copyA.settings.adminToken);
    await waitFor(() => world.identifies === 2 && world.openConnections === 2, 3000, "both copies ready");
    const box = await connectClient({
      apps: [
        { name: "a", app: copyA.app },
        { name: "b", app: copyB.app },
      ],
      keyId: "box-k",
      privateKey: setup.key.privateKey,
    });
    await waitFor(() => box.client.copyConnected().sort().join(",") === "a,b", 3000, "box connected to both");

    world.cut(0, 4007);
    world.cut(0, 4007);
    await waitFor(() => world.openConnections === 0, 3000, "both sessions cut");
    await delay(20);
    const base = Date.now();
    const ids = Array.from({ length: 3 }, (_, index) => discordIdAt(base + index));
    for (const [index, id] of ids.entries()) {
      world.postMessage(CHANNEL_A, { id, content: `missed ${index}` });
    }

    await waitFor(() => world.identifies === 4 && world.openConnections === 2, 5000, "both re-identified");
    await waitFor(() => world.messageRequests.length >= 2, 5000, "both copies read missed");
    await box.client.op(route, "missed", { after: "0" });
    await waitFor(() => box.inbox.next(route) !== null, 3000, "deliveries");
    await delay(300);

    const received: string[] = [];
    for (;;) {
      const event = box.inbox.next(route);
      if (event === null) break;
      received.push(String(event.vendor_id));
      await box.inbox.started(event);
    }
    expect(received).toEqual(ids);
  }, 30000);

  it("a resumed session reads nothing", async () => {
    const world = await startWorld();
    world.addChannel(GUILD, { id: CHANNEL_A });
    const keys = makeKeys();
    const address: Address = { channel: "discord", workspace: GUILD, chat: CHANNEL_A, topic: "" };
    const setup = await setupBoxRoutes({ keys, machine: "box-m", keyId: "box-k", addresses: [address] });
    const route = setup.routes[0]!.route;

    const copy = await startApp({ world, settings: { ...keys, copy: "a" } });
    await putDiscordApp(copy.app, copy.settings.adminToken);
    await waitFor(() => world.identifies === 1 && world.openConnections === 1, 3000, "copy ready");
    await waitFor(() => world.heartbeats.length > 0, 3000, "gateway ready");
    const box = await connectClient({
      apps: [{ name: "a", app: copy.app }],
      keyId: "box-k",
      privateKey: setup.key.privateKey,
    });
    await waitFor(() => box.client.copyConnected().includes("a"), 3000, "box connected");

    world.cut(0, 4001);
    await waitFor(() => world.openConnections === 0, 3000, "session cut");
    world.postMessage(CHANNEL_A, { id: discordIdAt(Date.now() + 100), content: "while resuming" });
    await waitFor(() => world.resumes === 1 && world.openConnections === 1, 5000, "resumed");
    await waitFor(() => world.heartbeats.length > 1, 3000, "resumed ready");
    await delay(300);

    expect(world.messageRequests).toHaveLength(0);
    expect(box.inbox.next(route)).toBeNull();
  }, 30000);

  it("a new session reads only the channels with something new, and logs no content or ids", async () => {
    const world = await startWorld();
    world.addChannel(GUILD, { id: CHANNEL_A });
    world.addChannel(GUILD, { id: CHANNEL_B });
    world.addChannel(GUILD, { id: CHANNEL_C });
    world.postMessage(CHANNEL_B, { id: discordIdAt(Date.now() - 2 * 60 * 1000), content: "old on B" });
    const keys = makeKeys();
    const addressA: Address = { channel: "discord", workspace: GUILD, chat: CHANNEL_A, topic: "" };
    const addressB: Address = { channel: "discord", workspace: GUILD, chat: CHANNEL_B, topic: "" };
    const setup = await setupBoxRoutes({
      keys,
      machine: "box-m",
      keyId: "box-k",
      addresses: [addressA, addressB],
    });
    const routeA = setup.routes[0]!.route;
    const routeB = setup.routes[1]!.route;
    const logs = captureLogs();
    const copy = await startApp({ world, settings: { ...keys, copy: "a" }, log: logs.log });
    await putDiscordApp(copy.app, copy.settings.adminToken);
    await waitFor(() => world.identifies === 1 && world.openConnections === 1, 3000, "copy ready");
    await waitFor(() => world.heartbeats.length > 0, 3000, "gateway ready");
    const box = await connectClient({
      apps: [{ name: "a", app: copy.app }],
      keyId: "box-k",
      privateKey: setup.key.privateKey,
    });
    await waitFor(() => box.client.copyConnected().includes("a"), 3000, "box connected");

    world.cut(0, 4007);
    await waitFor(() => world.openConnections === 0, 3000, "session cut");
    await delay(20);
    const text = "PLANTED_DISCORD_NEW_SESSION_TEXT_5d2e";
    const newId = discordIdAt(Date.now());
    world.postMessage(CHANNEL_A, { id: newId, content: text });
    world.postMessage(CHANNEL_C, { id: discordIdAt(Date.now() + 1), content: "no route here" });
    await waitFor(() => world.identifies === 2 && world.openConnections === 1, 5000, "re-identified");
    await waitFor(() => box.inbox.next(routeA) !== null, 5000, "new message delivered");
    await delay(300);

    const event = box.inbox.next(routeA)!;
    expect(event.vendor_id).toBe(newId);
    expect(event.payload).toMatchObject({ text });
    expect(box.inbox.next(routeB)).toBeNull();
    expect(world.messageRequests.map((request) => request.channel)).toEqual([CHANNEL_A]);
    const raw = logs.raw();
    expect(raw.length).toBeGreaterThan(0);
    for (const planted of [text, newId, GUILD, CHANNEL_A, CHANNEL_B, CHANNEL_C, world.token]) {
      expect(raw).not.toContain(planted);
    }
  }, 30000);
});
