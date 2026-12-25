// The route store: one database shared by copies, everything a message needs
// in memory, no chat, topic, workspace, code or key where it can be read, and
// reads that keep working while Postgres is away.

import { type KeyObject, randomBytes } from "node:crypto";
import pino from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { makeMachineKey } from "./handshake.js";
import { type Address, RouteStore, StoreError } from "./store.js";
import { startPostgres, type TestPostgres } from "./testing/postgres.js";
import { Vault } from "./vault.js";

const logLines: string[] = [];
const logStream = {
  write(message: string): void {
    logLines.push(message);
  },
};
const testLog = pino({ name: "relay-store-test", level: "trace" }, logStream);

const capturedErrors: string[] = [];
const secrets: Array<{ label: string; value: string | Buffer }> = [];

function rememberSecret(label: string, value: string | Buffer): void {
  secrets.push({ label, value });
}

function rememberCode(code: string): void {
  rememberSecret("link code", code);
  rememberSecret("link code bytes", Buffer.from(code, "base64url"));
}

function rememberAddress(address: Address): void {
  rememberSecret("workspace id", address.workspace);
  rememberSecret("chat id", address.chat);
  rememberSecret("topic id", address.topic);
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(5);
  }
}

function makeVault(): Vault {
  return new Vault({ lookupKey: randomBytes(32), sealKey: randomBytes(32) });
}

function keyFingerprint(key: KeyObject): string {
  return key.export({ type: "spki", format: "der" }).toString("base64");
}

async function captureStoreError(promise: Promise<unknown>): Promise<StoreError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(StoreError);
    const storeError = error as StoreError;
    capturedErrors.push(storeError.message);
    return storeError;
  }
  throw new Error("expected a StoreError");
}

async function addKey(store: RouteStore, machine: string, keyId: string, key: ReturnType<typeof makeMachineKey>) {
  rememberSecret("key id", keyId);
  rememberSecret("public key der", key.publicKey.export({ type: "spki", format: "der" }) as Buffer);
  rememberSecret("public key pem", key.publicKey.export({ type: "spki", format: "pem" }) as string);
  await store.addKey({ machine, keyId, publicKey: key.publicKey });
}

function address(prefix: string, topic: string): Address {
  return {
    channel: "telegram",
    workspace: `${prefix}-workspace`,
    chat: `${prefix}-chat`,
    topic,
  };
}

async function expireLinkCodes(pg: TestPostgres, minutes: number): Promise<void> {
  const columns = await pg.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'link_codes'
       AND data_type IN ('timestamp with time zone', 'timestamp without time zone')`,
  );
  for (const { column_name } of columns) {
    const column = `"${column_name.replace(/"/g, '""')}"`;
    await pg.query(
      `UPDATE "link_codes" SET ${column} = now() - ($1 || ' minutes')::interval WHERE ${column} IS NOT NULL`,
      [String(minutes)],
    );
  }
}

let pg: TestPostgres;
const cleanups: Array<() => Promise<void>> = [];

beforeAll(async () => {
  pg = await startPostgres();
}, 30000);

afterAll(async () => {
  await pg.close();
}, 30000);

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("RouteStore", () => {
  it("lets two stores open an empty database at once and both work", async () => {
    const vault = makeVault();
    const [first, second] = await Promise.all([
      RouteStore.open({ databaseUrl: pg.url, vault, reloadMs: 100, log: testLog }),
      RouteStore.open({ databaseUrl: pg.url, vault, reloadMs: 100, log: testLog }),
    ]);
    cleanups.push(async () => {
      await first.close();
      await second.close();
    });

    await Promise.all([
      first.addMachine({ machine: "open-m1", company: "co" }),
      second.addMachine({ machine: "open-m2", company: "co" }),
    ]);
    await waitFor(
      () => first.company("open-m2") === "co" && second.company("open-m1") === "co",
      2000,
      "both stores see both machines",
    );

    const key = makeMachineKey();
    await addKey(first, "open-m1", "open-k1", key);
    const addr = address("open", "open-topic");
    rememberAddress(addr);
    const route = await first.addRoute({
      machine: "open-m1",
      person: "alice",
      assistant: "bot",
      language: "en",
      address: addr,
    });
    await waitFor(
      async () => second.get(route.route) !== null && (await second.publicKey("open-k1")) !== null,
      2000,
      "second store sees the route and key",
    );
  }, 15000);

  it("keeps no workspace, chat, topic or link code readable in any row of any table", async () => {
    const store = await RouteStore.open({ databaseUrl: pg.url, vault: makeVault(), reloadMs: 100, log: testLog });
    cleanups.push(() => store.close());
    const workspace = "PLANTED_WORKSPACE_ID_1_9f3a";
    const chat = "PLANTED_CHAT_ID_1_4c7b";
    const topic = "PLANTED_TOPIC_ID_1_2d8e";
    const planted: Address = { channel: "telegram", workspace, chat, topic };
    rememberAddress(planted);

    await store.addMachine({ machine: "leak-m1", company: "co" });
    await addKey(store, "leak-m1", "leak-k1", makeMachineKey());
    await store.bindWorkspace({ channel: "telegram", workspace, machine: "leak-m1" });
    await store.addRoute({
      machine: "leak-m1",
      person: "alice",
      assistant: "bot",
      language: "en",
      address: planted,
    });
    const { link, code } = await store.startLink({
      machine: "leak-m1",
      person: "alice",
      channel: "telegram",
      language: "en",
    });
    await store.openLink("telegram", code, chat);
    await store.answerLink("telegram", link, chat, "PLANTED_ACCOUNT_NAME_1a2b");
    rememberCode(code);

    const rows = await pg.allRowsAsText();
    expect(rows.length).toBeGreaterThan(0);
    const local = [
      { label: "workspace id", value: workspace },
      { label: "chat id", value: chat },
      { label: "topic id", value: topic },
      { label: "account name", value: "PLANTED_ACCOUNT_NAME_1a2b" },
      { label: "link code", value: code },
      { label: "link code bytes", value: Buffer.from(code, "base64url") },
    ];
    expect(leaksIn(rows.join("\n"), local)).toEqual([]);
  });

  it("keeps reads in memory while Postgres is cut, rejects writes with unavailable, then reconnects", async () => {
    const proxy1 = await pg.proxy();
    const proxy2 = await pg.proxy();
    const vault = makeVault();
    const store1 = await RouteStore.open({ databaseUrl: proxy1.url, vault, reloadMs: 150, log: testLog });
    const store2 = await RouteStore.open({ databaseUrl: proxy2.url, vault, reloadMs: 150, log: testLog });
    cleanups.push(async () => {
      await proxy1.start().catch(() => {});
      await store1.close();
      await store2.close();
      await proxy1.close();
      await proxy2.close();
    });

    const key = makeMachineKey();
    await store1.addMachine({ machine: "cut-m1", company: "co" });
    await addKey(store1, "cut-m1", "cut-k1", key);
    const addr = address("cut", "cut-topic");
    rememberAddress(addr);
    const route = await store1.addRoute({
      machine: "cut-m1",
      person: "alice",
      assistant: "bot",
      language: "en",
      address: addr,
    });
    await waitFor(
      () => store2.company("cut-m1") === "co" && store2.get(route.route) !== null,
      2000,
      "store2 sees the setup",
    );

    const beforeRoute = store1.routeAt(addr);
    const beforeGet = store1.get(route.route);
    const beforeKey = await store1.publicKey("cut-k1");
    expect(beforeRoute).not.toBeNull();
    expect(beforeGet).not.toBeNull();
    expect(beforeKey?.machine).toBe("cut-m1");
    const fingerprint = keyFingerprint(beforeKey!.publicKey);

    await proxy1.stop();
    await delay(100);
    expect(store1.routeAt(addr)).toEqual(beforeRoute);
    expect(store1.get(route.route)).toEqual(beforeGet);
    expect(store1.machineOf(route.route)).toBe("cut-m1");
    const stillKey = await store1.publicKey("cut-k1");
    expect(stillKey?.machine).toBe("cut-m1");
    expect(keyFingerprint(stillKey!.publicKey)).toBe(fingerprint);

    const started = Date.now();
    const writeError = await captureStoreError(store1.addMachine({ machine: "cut-m-new", company: "co" }));
    expect(writeError.code).toBe("unavailable");
    expect(Date.now() - started).toBeLessThan(3000);

    await store2.addMachine({ machine: "cut-m2", company: "other" });
    expect(store1.company("cut-m2")).toBeNull();

    await proxy1.start();
    await waitFor(() => store1.company("cut-m2") === "other", 6000, "store1 reloads after reconnect");
    await store1.addMachine({ machine: "cut-m3", company: "third" });
    expect(store1.company("cut-m3")).toBe("third");
    await waitFor(() => store2.company("cut-m3") === "third", 2000, "store2 sees store1's write");
  }, 15000);

  it("syncs an added route, a removed route, a dropped key and a removed machine through notifications", async () => {
    await runSyncChanges({ prefix: "notify", reloadMs: 60000, blockNotifications: false });
  }, 15000);

  it("syncs an added route, a removed route, a dropped key and a removed machine through the periodic reload", async () => {
    await runSyncChanges({ prefix: "reload", reloadMs: 100, blockNotifications: true });
  }, 15000);

  it("tells both copies when a channel is set, changed or dropped and stays quiet on an unchanged reload", async () => {
    const vault = makeVault();
    const store1 = await RouteStore.open({ databaseUrl: pg.url, vault, reloadMs: 100, log: testLog });
    const store2 = await RouteStore.open({ databaseUrl: pg.url, vault, reloadMs: 100, log: testLog });
    cleanups.push(async () => {
      await store1.close();
      await store2.close();
    });
    const events1: Array<[string, Record<string, string> | null]> = [];
    const events2: Array<[string, Record<string, string> | null]> = [];
    store1.onChannelChanged((channel, credentials) => events1.push([channel, credentials]));
    store2.onChannelChanged((channel, credentials) => events2.push([channel, credentials]));

    const first = { token: "PLANTED_HOOK_TOKEN_1a2b", bot: "one" };
    await store1.setChannel("discord", first);
    await waitFor(() => events1.length === 1 && events2.length === 1, 2000, "first channel change on both copies");
    expect(events1).toEqual([["discord", first]]);
    expect(events2).toEqual([["discord", first]]);
    events1[0]![1]!.token = "changed";
    expect(store1.channel("discord")).toEqual(first);

    await store1.setChannel("discord", { ...first });
    await delay(150);
    expect(events1).toHaveLength(1);
    expect(events2).toHaveLength(1);

    const second = { token: "PLANTED_HOOK_TOKEN_2b3c", bot: "two" };
    await store1.setChannel("discord", second);
    await waitFor(() => events1.length === 2 && events2.length === 2, 2000, "changed channel on both copies");
    expect(events1[1]).toEqual(["discord", second]);
    expect(events2[1]).toEqual(["discord", second]);

    await store1.dropChannel("discord");
    await waitFor(() => events1.length === 3 && events2.length === 3, 2000, "dropped channel on both copies");
    expect(events1[2]).toEqual(["discord", null]);
    expect(events2[2]).toEqual(["discord", null]);
  }, 15000);

  it("gives two machines in one chat with different topics their own routes and keeps them apart", async () => {
    const store = await RouteStore.open({ databaseUrl: pg.url, vault: makeVault(), reloadMs: 100, log: testLog });
    cleanups.push(() => store.close());
    await store.addMachine({ machine: "addr-m1", company: "co" });
    await store.addMachine({ machine: "addr-m2", company: "co" });
    const firstAddr: Address = {
      channel: "telegram",
      workspace: "addr-workspace",
      chat: "addr-chat",
      topic: "addr-topic-a",
    };
    const secondAddr: Address = {
      channel: "telegram",
      workspace: "addr-workspace",
      chat: "addr-chat",
      topic: "addr-topic-b",
    };
    rememberAddress(firstAddr);
    rememberAddress(secondAddr);

    const first = await store.addRoute({
      machine: "addr-m1",
      person: "alice",
      assistant: "bot",
      language: "en",
      address: firstAddr,
    });
    const second = await store.addRoute({
      machine: "addr-m2",
      person: "bob",
      assistant: "bot",
      language: "en",
      address: secondAddr,
    });
    expect(first.route).not.toBe(second.route);
    expect(store.routeAt(firstAddr)?.route).toBe(first.route);
    expect(store.routeAt(secondAddr)?.route).toBe(second.route);
    expect(store.get(first.route)?.machine).toBe("addr-m1");
    expect(store.get(second.route)?.machine).toBe("addr-m2");
    expect(store.machineOf(first.route)).toBe("addr-m1");
    expect(store.machineOf(second.route)).toBe("addr-m2");

    const taken = await captureStoreError(
      store.addRoute({
        machine: "addr-m2",
        person: "bob",
        assistant: "bot",
        language: "en",
        address: firstAddr,
      }),
    );
    expect(taken.code).toBe("taken");
    expect(taken.message).not.toContain(firstAddr.workspace);
    expect(taken.message).not.toContain(firstAddr.chat);
    expect(taken.message).not.toContain(firstAddr.topic);

    const unknown = await captureStoreError(store.removeRoute("addr-m2", first.route));
    expect(unknown.code).toBe("unknown_route");
    expect(store.get(first.route)).not.toBeNull();

    await store.removeRoute("addr-m1", first.route);
    expect(store.get(first.route)).toBeNull();
    expect(store.routeAt(firstAddr)).toBeNull();
    expect(store.get(second.route)).not.toBeNull();
  });

  it("binds a workspace to one machine at a time", async () => {
    const store = await RouteStore.open({ databaseUrl: pg.url, vault: makeVault(), reloadMs: 100, log: testLog });
    cleanups.push(() => store.close());
    await store.addMachine({ machine: "bind-m1", company: "co" });
    await store.addMachine({ machine: "bind-m2", company: "co" });
    const workspace = "bind-workspace";
    rememberSecret("workspace id", workspace);

    await store.bindWorkspace({ channel: "telegram", workspace, machine: "bind-m1" });
    await store.bindWorkspace({ channel: "telegram", workspace, machine: "bind-m1" });
    const taken = await captureStoreError(store.bindWorkspace({ channel: "telegram", workspace, machine: "bind-m2" }));
    expect(taken.code).toBe("taken");
    expect(taken.message).not.toContain(workspace);
  });

  it("uses a link code once, only on its channel and only within ten minutes, and once under twenty uses", async () => {
    const store = await RouteStore.open({ databaseUrl: pg.url, vault: makeVault(), reloadMs: 100, log: testLog });
    cleanups.push(() => store.close());
    await store.addMachine({ machine: "code-m1", company: "co" });

    const start = async () => {
      const started = await store.startLink({
        machine: "code-m1",
        person: "alice",
        channel: "telegram",
        language: "en",
      });
      rememberCode(started.code);
      return started;
    };
    const first = await start();
    expect(first.code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await store.openLink("slack", first.code, "chat-1")).toBeNull();
    const opened = { link: first.link, company: "co", language: "en" };
    expect(await store.openLink("telegram", first.code, "chat-1")).toEqual(opened);
    expect(await store.openLink("telegram", first.code, "chat-1")).toEqual(opened);
    expect(await store.openLink("telegram", first.code, "chat-2")).toBeNull();

    const expiring = await start();
    await expireLinkCodes(pg, 11);
    expect(await store.openLink("telegram", expiring.code, "chat-1")).toBeNull();

    const burst = await start();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) => store.openLink("telegram", burst.code, `chat-${index}`)),
    );
    expect(results.filter((result) => result !== null)).toHaveLength(1);
  });

  it("refuses a key id that another machine holds, and counts in the log the routes its keys cannot open", async () => {
    const url = pg.url;
    const vault = new Vault({ lookupKey: randomBytes(32), sealKey: randomBytes(32) });
    const store = await RouteStore.open({ databaseUrl: url, vault, log: testLog });
    const key = makeMachineKey();
    await store.addMachine({ machine: "holder", company: "co" });
    await store.addMachine({ machine: "taker", company: "co" });
    await store.addKey({ machine: "holder", keyId: "held-key", publicKey: key.publicKey });
    await expect(
      store.addKey({ machine: "taker", keyId: "held-key", publicKey: makeMachineKey().publicKey }),
    ).rejects.toMatchObject({ code: "taken" });
    expect((await store.publicKey("held-key"))?.machine).toBe("holder");
    await store.addRoute({
      machine: "holder",
      person: "alice",
      assistant: "bot",
      language: "en",
      address: { channel: "telegram", workspace: "", chat: randomBytes(12).toString("hex"), topic: "" },
    });
    await store.close();

    const lines: string[] = [];
    const log = pino({ level: "trace" }, { write: (line: string) => void lines.push(line) });
    const other = await RouteStore.open({
      databaseUrl: url,
      vault: new Vault({ lookupKey: randomBytes(32), sealKey: randomBytes(32) }),
      log,
    });
    await other.close();
    const warning = lines.map((line) => JSON.parse(line)).find((entry) => typeof entry.unopened === "number");
    expect(warning?.unopened).toBeGreaterThan(0);
    expect(warning?.level).toBe(50);
  }, 15000);

  it("removes every row of a machine and tells both stores through onRemoved", async () => {
    const proxy1 = await pg.proxy();
    const proxy2 = await pg.proxy();
    const vault = makeVault();
    const store1 = await RouteStore.open({ databaseUrl: proxy1.url, vault, reloadMs: 100, log: testLog });
    const store2 = await RouteStore.open({ databaseUrl: proxy2.url, vault, reloadMs: 100, log: testLog });
    cleanups.push(async () => {
      await store1.close();
      await store2.close();
      await proxy1.close();
      await proxy2.close();
    });

    const key1 = makeMachineKey();
    const key2 = makeMachineKey();
    await store1.addMachine({ machine: "remove-m1", company: "co" });
    await store1.addMachine({ machine: "remove-m2", company: "co" });
    await addKey(store1, "remove-m1", "remove-k1", key1);
    await addKey(store1, "remove-m2", "remove-k2", key2);
    const addr1 = address("remove-one", "remove-topic-1");
    const addr2 = address("remove-two", "remove-topic-2");
    rememberAddress(addr1);
    rememberAddress(addr2);
    await store1.bindWorkspace({ channel: "telegram", workspace: addr1.workspace, machine: "remove-m1" });
    await store1.bindWorkspace({ channel: "telegram", workspace: addr2.workspace, machine: "remove-m2" });
    const route1 = await store1.addRoute({
      machine: "remove-m1",
      person: "alice",
      assistant: "bot",
      language: "en",
      address: addr1,
    });
    const route2 = await store1.addRoute({
      machine: "remove-m2",
      person: "bob",
      assistant: "bot",
      language: "en",
      address: addr2,
    });
    const { code: code1 } = await store1.startLink({
      machine: "remove-m1",
      person: "alice",
      channel: "telegram",
      language: "en",
    });
    const { code: code2 } = await store1.startLink({
      machine: "remove-m2",
      person: "bob",
      channel: "telegram",
      language: "en",
    });
    rememberCode(code1);
    rememberCode(code2);

    await waitFor(
      () =>
        store2.company("remove-m1") === "co" &&
        store2.company("remove-m2") === "co" &&
        store2.get(route1.route) !== null &&
        store2.get(route2.route) !== null,
      2000,
      "store2 sees the setup",
    );

    const removed1: Array<[string, string | null]> = [];
    const removed2: Array<[string, string | null]> = [];
    store1.onRemoved((machine, keyId) => removed1.push([machine, keyId]));
    store2.onRemoved((machine, keyId) => removed2.push([machine, keyId]));

    await store1.removeMachine("remove-m1");
    await waitFor(
      () =>
        removed1.some(([machine, keyId]) => machine === "remove-m1" && keyId === null) &&
        removed2.some(([machine, keyId]) => machine === "remove-m1" && keyId === null),
      2000,
      "onRemoved in both stores",
    );
    await waitFor(
      () =>
        store2.company("remove-m1") === null &&
        store2.get(route1.route) === null &&
        store2.company("remove-m2") === "co",
      2000,
      "store2 forgets the removed machine",
    );

    const rows = await pg.allRowsAsText();
    expect(
      leaksIn(rows.join("\n"), [
        { label: "machine", value: "remove-m1" },
        { label: "key", value: "remove-k1" },
        { label: "route", value: route1.route },
      ]),
    ).toEqual([]);
    expect(store1.company("remove-m2")).toBe("co");
    expect(store1.get(route2.route)?.route).toBe(route2.route);
    expect((await store1.publicKey("remove-k2"))?.machine).toBe("remove-m2");
  }, 15000);

  it("keeps every planted id, code and key out of the captured logs and errors", () => {
    expect(secrets.length).toBeGreaterThan(0);
    expect(leaksIn([...logLines, ...capturedErrors].join("\n"), secrets)).toEqual([]);
  });
});

async function runSyncChanges(options: {
  prefix: string;
  reloadMs: number;
  blockNotifications: boolean;
}): Promise<void> {
  const vault = makeVault();
  const store2Proxy = await pg.proxy({ blockNotifications: options.blockNotifications });
  const store1 = await RouteStore.open({
    databaseUrl: pg.url,
    vault,
    reloadMs: options.reloadMs,
    log: testLog,
  });
  const store2 = await RouteStore.open({
    databaseUrl: store2Proxy.url,
    vault,
    reloadMs: options.reloadMs,
    log: testLog,
  });
  cleanups.push(async () => {
    await store1.close();
    await store2.close();
    await store2Proxy.close();
  });

  const prefix = options.prefix;
  const machineA = `${prefix}-ma`;
  const machineB = `${prefix}-mb`;
  const machineC = `${prefix}-mc`;
  const keyA = `${prefix}-ka`;
  const keyB = `${prefix}-kb`;
  await store1.addMachine({ machine: machineA, company: "co" });
  await store1.addMachine({ machine: machineB, company: "co" });
  await store1.addMachine({ machine: machineC, company: "co" });
  await addKey(store1, machineA, keyA, makeMachineKey());
  await addKey(store1, machineB, keyB, makeMachineKey());

  const addrA = address(`${prefix}-a`, `${prefix}-topic-a`);
  const addrB = address(`${prefix}-b`, `${prefix}-topic-b`);
  const addrC = address(`${prefix}-c`, `${prefix}-topic-c`);
  rememberAddress(addrA);
  rememberAddress(addrB);
  rememberAddress(addrC);
  const routeA = await store1.addRoute({
    machine: machineA,
    person: "alice",
    assistant: "bot",
    language: "en",
    address: addrA,
  });
  const routeB = await store1.addRoute({
    machine: machineB,
    person: "bob",
    assistant: "bot",
    language: "en",
    address: addrB,
  });

  await waitFor(
    async () =>
      store2.company(machineA) === "co" &&
      store2.company(machineB) === "co" &&
      store2.company(machineC) === "co" &&
      store2.get(routeA.route) !== null &&
      store2.get(routeB.route) !== null &&
      (await store2.publicKey(keyB)) !== null,
    2000,
    "setup synced to store2",
  );

  const routeC = await store1.addRoute({
    machine: machineC,
    person: "carol",
    assistant: "bot",
    language: "en",
    address: addrC,
  });
  await waitFor(() => store2.get(routeC.route) !== null, 2000, "added route reached store2");

  await store1.removeRoute(machineA, routeA.route);
  await waitFor(
    () => store2.get(routeA.route) === null && store2.routeAt(addrA) === null,
    2000,
    "removed route reached store2",
  );

  await store1.dropKey(keyB);
  await waitFor(async () => (await store2.publicKey(keyB)) === null, 2000, "dropped key reached store2");

  await store1.removeMachine(machineB);
  await waitFor(
    () => store2.company(machineB) === null && store2.get(routeB.route) === null,
    2000,
    "removed machine reached store2",
  );

  if (options.blockNotifications) {
    expect(store2Proxy.droppedNotifications).toBeGreaterThan(0);
  }
}
