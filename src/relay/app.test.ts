// The relay's process: settings, its public HTTP and WebSocket server, and its
// administration server on another port, all against a real Postgres.

import { generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino, { type Logger } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { type RelayApp, startRelay } from "./app.js";
import { RelayClient } from "./client.js";
import { makeMachineKey, signProof } from "./handshake.js";
import { Inbox } from "./inbox.js";
import { decode, encode, SUPPORTED_VERSIONS } from "./protocol.js";
import type { RelayTimings } from "./server.js";
import type { RelaySettings } from "./settings.js";
import { RouteStore } from "./store.js";
import { startPostgres, type TestPostgres } from "./testing/postgres.js";
import { Vault } from "./vault.js";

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

interface MachineEntry {
  machine: string;
  company: string;
  connected: boolean;
  lastSeen: number | null;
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

function pemOf(key: ReturnType<typeof makeMachineKey>): string {
  const exported = key.publicKey.export({ type: "spki", format: "pem" });
  return typeof exported === "string" ? exported : exported.toString("utf8");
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

let pg: TestPostgres;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  pg = await startPostgres();
}, 30000);

afterEach(async () => {
  try {
    while (cleanups.length > 0) await cleanups.pop()!();
  } finally {
    await pg.close();
  }
}, 30000);

function makeSettings(overrides: Partial<RelaySettings> = {}): RelaySettings {
  const lookupKey = randomBytes(32);
  let sealKey = randomBytes(32);
  while (sealKey.equals(lookupKey)) sealKey = randomBytes(32);
  return {
    copy: "a",
    port: 0,
    adminPort: 0,
    adminToken: randomBytes(24).toString("base64url"),
    databaseUrl: pg.url,
    lookupKey,
    sealKey,
    ...overrides,
  };
}

async function startApp(
  options: { settings?: Partial<RelaySettings>; timings?: Partial<RelayTimings>; reloadMs?: number; log?: Logger } = {},
): Promise<{ app: RelayApp; settings: RelaySettings; stop: () => Promise<void> }> {
  const settings = makeSettings(options.settings);
  const app = await startRelay({
    settings,
    apis: {},
    timings: { ...baseTimings, ...options.timings },
    ...(options.reloadMs !== undefined ? { reloadMs: options.reloadMs } : {}),
    ...(options.log ? { log: options.log } : {}),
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

async function makeInbox(): Promise<Inbox> {
  const dir = mkdtempSync(join(tmpdir(), "relay-app-inbox-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  return Inbox.open(dir);
}

async function connectClient(options: {
  app: RelayApp;
  copy?: string;
  keyId: string;
  privateKey: KeyObject;
}): Promise<{ client: RelayClient; stop: () => Promise<void> }> {
  const inbox = await makeInbox();
  const copy = options.copy ?? "a";
  const client = new RelayClient({
    copies: [{ name: copy, url: `ws://127.0.0.1:${options.app.port}/box` }],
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
  return { client, stop };
}

function publicUrl(app: RelayApp, path: string): string {
  return `http://127.0.0.1:${app.port}${path}`;
}

function adminUrl(app: RelayApp, path: string): string {
  return `http://127.0.0.1:${app.adminPort}${path}`;
}

async function expectStatus(response: Response, expected: number | number[]): Promise<void> {
  const statuses = Array.isArray(expected) ? expected : [expected];
  if (!statuses.includes(response.status)) {
    throw new Error(`expected status ${statuses.join(" or ")}, got ${response.status}: ${await response.text()}`);
  }
  await response.text();
}

function authHeaders(token: string | null, json = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (json) headers["Content-Type"] = "application/json";
  return headers;
}

async function adminGet(app: RelayApp, token: string | null, path: string): Promise<Response> {
  return fetch(adminUrl(app, path), { method: "GET", headers: authHeaders(token) });
}

async function adminPost(app: RelayApp, token: string | null, path: string, body: unknown): Promise<Response> {
  return fetch(adminUrl(app, path), {
    method: "POST",
    headers: authHeaders(token, true),
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function adminDelete(app: RelayApp, token: string | null, path: string): Promise<Response> {
  return fetch(adminUrl(app, path), { method: "DELETE", headers: authHeaders(token) });
}

async function addMachine(app: RelayApp, token: string, machine: string, company = "co"): Promise<Response> {
  return adminPost(app, token, "/machines", { machine, company });
}

async function addKey(
  app: RelayApp,
  token: string,
  machine: string,
  keyId: string,
  key: ReturnType<typeof makeMachineKey>,
): Promise<Response> {
  return adminPost(app, token, `/machines/${encodeURIComponent(machine)}/keys`, {
    keyId,
    publicKey: pemOf(key),
  });
}

async function listMachines(app: RelayApp, token: string): Promise<MachineEntry[]> {
  const response = await adminGet(app, token, "/machines");
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(Array.isArray(body)).toBe(true);
  return body as MachineEntry[];
}

function rawText(data: WebSocket.RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

async function attemptKey(app: RelayApp, keyId: string, privateKey: KeyObject): Promise<number> {
  const ws = new WebSocket(`ws://127.0.0.1:${app.port}/box`);
  let closeCode: number | undefined;
  ws.on("error", () => {});
  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    try {
      const frame = decode(rawText(data));
      if (frame.t !== "challenge") return;
      const signature = signProof({
        privateKey,
        version: frame.version,
        copy: frame.copy,
        nonce: frame.nonce,
        keyId,
      });
      ws.send(encode({ t: "proof", signature }));
    } catch {
      // A malformed frame is not part of this check.
    }
  });
  ws.on("close", (code) => {
    closeCode = code;
  });
  cleanups.push(async () => {
    try {
      ws.terminate();
    } catch {
      // The socket is already gone.
    }
  });
  await waitFor(() => ws.readyState === WebSocket.OPEN, 3000, "raw websocket open");
  ws.send(encode({ t: "hello", versions: [...SUPPORTED_VERSIONS], key_id: keyId }));
  await waitFor(() => closeCode !== undefined, 3000, "relay closes the rejected key");
  return closeCode!;
}

describe("relay app", () => {
  it("answers healthz while running and with Postgres stopped, 503 after drain, and 404 elsewhere", async () => {
    const proxy = await pg.proxy();
    const { app, stop } = await startApp({ settings: { databaseUrl: proxy.url } });
    cleanups.push(async () => {
      await proxy.start().catch(() => {});
    });

    const health = await fetch(publicUrl(app, "/healthz"));
    expect(health.status).toBe(200);
    await health.text();

    await proxy.stop();
    const healthWithoutPostgres = await fetch(publicUrl(app, "/healthz"));
    expect(healthWithoutPostgres.status).toBe(200);
    await healthWithoutPostgres.text();

    const missing = await fetch(publicUrl(app, "/anything-else"));
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("");

    const adminOnPublic = await fetch(publicUrl(app, "/machines"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ machine: "public-m", company: "co" }),
    });
    expect(adminOnPublic.status).toBe(404);
    await adminOnPublic.text();

    const draining = app.drain();
    const closing = await fetch(publicUrl(app, "/healthz"));
    expect(closing.status).toBe(503);
    await closing.text();
    await draining;

    await proxy.start().catch(() => {});
    await stop();
  }, 15000);

  it("lets a registered box client connect to the WebSocket path /box", async () => {
    const { app, settings } = await startApp();
    const key = makeMachineKey();
    await expectStatus(await addMachine(app, settings.adminToken, "box-m1"), 201);
    await expectStatus(await addKey(app, settings.adminToken, "box-m1", "box-k1", key), 201);

    const { client } = await connectClient({
      app,
      copy: settings.copy,
      keyId: "box-k1",
      privateKey: key.privateKey,
    });
    await waitFor(() => client.copyConnected().includes(settings.copy), 3000, "box ready on /box");
  });

  it("refuses every administration path without the right bearer token and changes nothing", async () => {
    const { app, settings } = await startApp();
    const token = settings.adminToken;
    const key = makeMachineKey();
    const otherKey = makeMachineKey();
    await expectStatus(await addMachine(app, token, "auth-m1", "original"), 201);
    await expectStatus(await addKey(app, token, "auth-m1", "auth-k1", key), 201);

    const wrongSameLength = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    const badTokens: Array<string | null> = [null, wrongSameLength, token.slice(0, -1), `${token}x`];
    const requests: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "GET", path: "/machines" },
      { method: "POST", path: "/machines", body: { machine: "intruder", company: "evil" } },
      {
        method: "POST",
        path: "/machines/auth-m1/keys",
        body: { keyId: "intruder-key", publicKey: pemOf(otherKey) },
      },
      { method: "DELETE", path: "/machines/auth-m1/keys/auth-k1" },
      { method: "DELETE", path: "/machines/auth-m1" },
      { method: "POST", path: "/machines", body: { machine: "auth-m1", company: "changed" } },
    ];
    for (const badToken of badTokens) {
      for (const request of requests) {
        let response: Response;
        if (request.method === "GET") response = await adminGet(app, badToken, request.path);
        else if (request.method === "DELETE") response = await adminDelete(app, badToken, request.path);
        else response = await adminPost(app, badToken, request.path, request.body);
        expect(response.status).toBe(401);
        await response.text();
      }
    }

    const machines = await listMachines(app, token);
    expect(machines.map((entry) => [entry.machine, entry.company])).toEqual([["auth-m1", "original"]]);
    const { client } = await connectClient({ app, keyId: "auth-k1", privateKey: key.privateKey });
    await waitFor(() => client.copyConnected().includes("a"), 3000, "the original key still connects");
  });

  it("manages machines and keys and disconnects deleted keys and machines", async () => {
    const { app, settings } = await startApp();
    const token = settings.adminToken;
    const key1 = makeMachineKey();
    const key2 = makeMachineKey();
    const key3 = makeMachineKey();

    await expectStatus(await adminPost(app, token, "/machines", { machine: "life-m1", company: "co" }), 201);
    await expectStatus(await adminPost(app, token, "/machines", { machine: "life-m1", company: "co" }), [200, 201]);
    const machines = await listMachines(app, token);
    expect(machines.filter((entry) => entry.machine === "life-m1")).toHaveLength(1);

    await expectStatus(await addKey(app, token, "life-m1", "life-k1", key1), 201);
    await expectStatus(await addKey(app, token, "life-m1", "life-k2", key2), 201);
    await expectStatus(await addKey(app, token, "life-m1", "life-k3", key3), 201);
    await expectStatus(await addKey(app, token, "life-unknown", "life-unknown-key", key1), 404);
    await expectStatus(
      await adminPost(app, token, "/machines/life-m1/keys", { keyId: "life-bad", publicKey: "not a key" }),
      400,
    );
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsaPem = rsa.publicKey.export({ type: "spki", format: "pem" });
    await expectStatus(
      await adminPost(app, token, "/machines/life-m1/keys", {
        keyId: "life-rsa",
        publicKey: typeof rsaPem === "string" ? rsaPem : rsaPem.toString("utf8"),
      }),
      400,
    );

    const first = await connectClient({ app, keyId: "life-k1", privateKey: key1.privateKey });
    await waitFor(() => first.client.copyConnected().includes("a"), 3000, "key1 connected");

    await expectStatus(await adminDelete(app, token, "/machines/life-m1/keys/life-k2"), 204);
    expect(first.client.copyConnected()).toContain("a");
    expect(await attemptKey(app, "life-k2", key2.privateKey)).toBe(4401);
    expect(first.client.copyConnected()).toContain("a");

    await expectStatus(await adminDelete(app, token, "/machines/life-m1/keys/life-k1"), 204);
    await waitFor(() => !first.client.copyConnected().includes("a"), 3000, "key1 disconnected");

    const second = await connectClient({ app, keyId: "life-k3", privateKey: key3.privateKey });
    await waitFor(() => second.client.copyConnected().includes("a"), 3000, "key3 connected");

    await expectStatus(await adminDelete(app, token, "/machines/life-m1"), 204);
    await waitFor(() => !second.client.copyConnected().includes("a"), 3000, "deleted machine disconnected its box");
    expect(await attemptKey(app, "life-k3", key3.privateKey)).toBe(4401);
  });

  it("lists machines with only machine, company, connected and lastSeen and no key, chat or route", async () => {
    const { app, settings } = await startApp();
    const token = settings.adminToken;
    const key = makeMachineKey();
    const keyId = "list-k1";
    const machine = "list-m1";
    await expectStatus(await addMachine(app, token, machine, "co"), 201);
    await expectStatus(await addKey(app, token, machine, keyId, key), 201);

    const plantedChat = "PLANTED_CHAT_ID_9f3a";
    const plantedWorkspace = "PLANTED_WORKSPACE_ID_4c7b";
    const plantedTopic = "PLANTED_TOPIC_ID_2d8e";
    const store = await RouteStore.open({
      databaseUrl: settings.databaseUrl,
      vault: new Vault({ lookupKey: settings.lookupKey, sealKey: settings.sealKey }),
      reloadMs: 100,
    });
    cleanups.push(() => store.close());
    const route = await store.addRoute({
      machine,
      person: "alice",
      assistant: "bot",
      language: "en",
      address: { channel: "telegram", workspace: plantedWorkspace, chat: plantedChat, topic: plantedTopic },
    });

    const beforeResponse = await adminGet(app, token, "/machines");
    expect(beforeResponse.status).toBe(200);
    const beforeText = await beforeResponse.text();
    const beforeList = JSON.parse(beforeText) as Array<Record<string, unknown>>;
    expect(beforeList).toHaveLength(1);
    const entry = beforeList[0]!;
    expect(Object.keys(entry).sort()).toEqual(["company", "connected", "lastSeen", "machine"]);
    expect(entry.machine).toBe(machine);
    expect(entry.company).toBe("co");
    expect(entry.connected).toBe(false);
    expect(entry.lastSeen === null || typeof entry.lastSeen === "number").toBe(true);

    const { client } = await connectClient({ app, keyId, privateKey: key.privateKey });
    await waitFor(() => client.copyConnected().includes("a"), 3000, "listed machine connected");
    await waitFor(
      async () => {
        const list = await listMachines(app, token);
        const found = list.find((item) => item.machine === machine);
        return found?.connected === true && typeof found.lastSeen === "number";
      },
      3000,
      "list shows connected and lastSeen",
    );

    const afterResponse = await adminGet(app, token, "/machines");
    expect(afterResponse.status).toBe(200);
    const afterText = await afterResponse.text();
    const pem = pemOf(key);
    const pemBody = pem
      .split("\n")
      .filter((line) => !line.startsWith("-----"))
      .join("");
    const forbidden = [
      plantedChat,
      plantedWorkspace,
      plantedTopic,
      route.route,
      keyId,
      "BEGIN PUBLIC KEY",
      pemBody.slice(0, 32),
    ];
    for (const value of forbidden) expect(afterText).not.toContain(value);
  });

  it("rejects a malformed, non-object, incomplete or oversized body and keeps serving", async () => {
    const { app, settings } = await startApp();
    const token = settings.adminToken;
    const cases: Array<{ name: string; body: string }> = [
      { name: "not json", body: "this is not json" },
      { name: "an array", body: JSON.stringify(["machine", "company"]) },
      { name: "null", body: "null" },
      { name: "missing field", body: JSON.stringify({ machine: "missing-company" }) },
      { name: "oversized", body: JSON.stringify({ machine: "big-m", company: "x".repeat(65 * 1024) }) },
    ];
    for (const item of cases) {
      const response = await adminPost(app, token, "/machines", item.body);
      expect([400, 413], item.name).toContain(response.status);
      await response.text();
    }

    await expectStatus(await adminPost(app, token, "/machines", { machine: "after-bad", company: "co" }), 201);
    const list = await listMachines(app, token);
    expect(list.map((entry) => entry.machine)).toEqual(["after-bad"]);
  });

  it("answers 503 unavailable for writes, keeps GET /machines and lets a registered box connect while Postgres is stopped", async () => {
    const proxy = await pg.proxy();
    const { app, settings } = await startApp({ settings: { databaseUrl: proxy.url } });
    const token = settings.adminToken;
    const key = makeMachineKey();
    await expectStatus(await addMachine(app, token, "cut-m1", "co"), 201);
    await expectStatus(await addKey(app, token, "cut-m1", "cut-k1", key), 201);
    cleanups.push(async () => {
      await proxy.start().catch(() => {});
    });

    await proxy.stop();
    const write = await adminPost(app, token, "/machines", { machine: "cut-m2", company: "co" });
    expect(write.status).toBe(503);
    expect(await write.json()).toEqual({ error: "unavailable" });

    const listResponse = await adminGet(app, token, "/machines");
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as MachineEntry[];
    expect(list.map((entry) => entry.machine)).toContain("cut-m1");

    const { client } = await connectClient({ app, keyId: "cut-k1", privateKey: key.privateKey });
    await waitFor(() => client.copyConnected().includes("a"), 3000, "registered box connects with Postgres down");
  });

  it("syncs a machine added through one copy to the other within the reload time and disconnects it when removed", async () => {
    const proxyB = await pg.proxy({ blockNotifications: true });
    cleanups.push(() => proxyB.close());
    const lookupKey = randomBytes(32);
    let sealKey = randomBytes(32);
    while (sealKey.equals(lookupKey)) sealKey = randomBytes(32);

    const copyA = await startApp({ settings: { copy: "a", lookupKey, sealKey }, reloadMs: 100 });
    const copyB = await startApp({
      settings: { copy: "b", databaseUrl: proxyB.url, lookupKey, sealKey },
      reloadMs: 100,
    });

    const key = makeMachineKey();
    await expectStatus(await addMachine(copyA.app, copyA.settings.adminToken, "sync-m1", "co"), 201);
    await expectStatus(await addKey(copyA.app, copyA.settings.adminToken, "sync-m1", "sync-k1", key), 201);

    const { client } = await connectClient({
      app: copyB.app,
      copy: "b",
      keyId: "sync-k1",
      privateKey: key.privateKey,
    });
    await waitFor(() => client.copyConnected().includes("b"), 4000, "box connects to copy b after reload");

    await expectStatus(await adminDelete(copyA.app, copyA.settings.adminToken, "/machines/sync-m1"), 204);
    await waitFor(
      async () => {
        const list = await listMachines(copyB.app, copyB.settings.adminToken);
        return !list.some((entry) => entry.machine === "sync-m1") && !client.copyConnected().includes("b");
      },
      4000,
      "removed machine forgotten and disconnected on copy b",
    );
  });

  it("frees both ports on stop so a second app can start on the same ports", async () => {
    const first = await startApp();
    const publicPort = first.app.port;
    const adminPort = first.app.adminPort;
    await first.stop();

    const second = await startApp({ settings: { port: publicPort, adminPort } });
    expect(second.app.port).toBe(publicPort);
    expect(second.app.adminPort).toBe(adminPort);
    const health = await fetch(publicUrl(second.app, "/healthz"));
    expect(health.status).toBe(200);
    await health.text();
    const list = await listMachines(second.app, second.settings.adminToken);
    expect(list).toEqual([]);
  });

  it("never logs the admin token, a key or the database password", async () => {
    const logLines: string[] = [];
    const log = pino(
      { level: "trace" },
      {
        write(line: string): void {
          logLines.push(line);
        },
      },
    );
    const token = "PLANTED_ADMIN_TOKEN_0123456789abcdefghijklmnop";
    const key = makeMachineKey();
    const keyId = "log-k1";
    const machine = "log-m1";
    const { app, settings } = await startApp({ settings: { adminToken: token }, log });
    const dbPassword = decodeURIComponent(new URL(settings.databaseUrl).password);

    await expectStatus(await addMachine(app, token, machine, "co"), 201);
    await expectStatus(await addKey(app, token, machine, keyId, key), 201);
    const { client } = await connectClient({ app, keyId, privateKey: key.privateKey });
    await waitFor(() => client.copyConnected().includes("a"), 3000, "logged box connected");

    await expectStatus(
      await adminPost(app, token, `/machines/${machine}/keys`, { keyId: "bad", publicKey: "not a key" }),
      400,
    );
    await expectStatus(await adminPost(app, null, "/machines", { machine: "nope", company: "co" }), 401);
    await expectStatus(await adminDelete(app, token, `/machines/${machine}`), 204);
    await waitFor(() => !client.copyConnected().includes("a"), 3000, "logged box disconnected");

    const secrets: Array<{ label: string; value: string | Buffer }> = [
      { label: "admin token", value: token },
      { label: "database password", value: dbPassword },
      { label: "lookup key", value: settings.lookupKey },
      { label: "seal key", value: settings.sealKey },
      { label: "public key pem", value: pemOf(key) },
      { label: "public key der", value: key.publicKey.export({ type: "spki", format: "der" }) as Buffer },
      { label: "private key pem", value: key.privateKey.export({ type: "pkcs8", format: "pem" }) as string },
    ];
    expect(leaksIn(logLines.join("\n"), secrets)).toEqual([]);
    expect(logLines.length).toBeGreaterThan(0);
  });
});
