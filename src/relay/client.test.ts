// The box's relay client: one connection per copy, operations in order per
// route, events on disk before the ack, and reconnection after a cut.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, connect as connectSocket, createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { RelayClient, RelayOpError } from "./client.js";
import { makeMachineKey, verifyProof } from "./handshake.js";
import { Inbox } from "./inbox.js";
import { decode, encode } from "./protocol.js";
import { RelayServer, VendorError } from "./server.js";

const baseTimings = {
  handshakeMs: 300,
  pingMs: 3000,
  ackMs: 200,
  drainMs: 200,
  opMemoryMs: 60000,
  reconnectMinMs: 20,
  reconnectMaxMs: 80,
  stableMs: 100,
};

interface PerfRequest {
  machine: string;
  route: string;
  kind: string;
  args: Record<string, unknown>;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-client-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 2000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(5);
  }
}

function makeEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    t: "event",
    id: "event-1",
    channel: "telegram",
    route: "r1",
    vendor_id: "update-1",
    order: "1",
    sent_at: 1700000000000,
    payload: { text: "hello" },
    ...overrides,
  };
}

function makeDirectory(entries: Record<string, { machine: string; publicKey: unknown }>) {
  return {
    async publicKey(keyId: string) {
      const entry = entries[keyId];
      return entry ? { machine: entry.machine, publicKey: entry.publicKey as never } : null;
    },
  };
}

function makeRoutes(map: Record<string, string>) {
  return {
    machineOf(route: string): string | null {
      return map[route] ?? null;
    },
  };
}

async function startRelay(options: {
  copy?: string;
  port?: number;
  directory: ReturnType<typeof makeDirectory>;
  routes: ReturnType<typeof makeRoutes>;
  vendor: { perform(request: PerfRequest, signal: AbortSignal): Promise<unknown> };
  timings?: Partial<typeof baseTimings>;
  log?: pino.Logger;
}) {
  const httpServer = createServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  const server = new RelayServer({
    copy: options.copy ?? "a",
    directory: options.directory,
    routes: options.routes,
    vendor: options.vendor,
    timings: { ...baseTimings, ...options.timings },
    ...(options.log ? { log: options.log } : {}),
  });
  server.attach(httpServer, "/relay");
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port ?? 0, "127.0.0.1", () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  const port = (httpServer.address() as AddressInfo).port;
  let closed = false;
  return {
    server,
    httpServer,
    port,
    url: `ws://127.0.0.1:${port}/relay`,
    async close() {
      if (closed) return;
      closed = true;
      await server.stop();
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

function startProxy(targetPort: number) {
  const pairs = new Set<{ client: Socket; upstream: Socket }>();
  let connections = 0;
  const server = createNetServer((client) => {
    connections += 1;
    const upstream = connectSocket({ host: "127.0.0.1", port: targetPort });
    const pair = { client, upstream };
    pairs.add(pair);
    const destroy = () => {
      pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", destroy);
    upstream.on("error", destroy);
    client.on("close", destroy);
    upstream.on("close", destroy);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  return new Promise<{
    port: number;
    connections: number;
    cut(): void;
    close(): Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        port,
        get connections() {
          return connections;
        },
        cut() {
          for (const pair of [...pairs]) {
            pair.client.destroy();
            pair.upstream.destroy();
          }
          pairs.clear();
        },
        async close() {
          for (const pair of [...pairs]) {
            pair.client.destroy();
            pair.upstream.destroy();
          }
          pairs.clear();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

function startFreezableProxy(targetPort: number) {
  const pairs = new Set<{ client: Socket; upstream: Socket; frozen: boolean }>();
  let connections = 0;
  const server = createNetServer((client) => {
    connections += 1;
    const upstream = connectSocket({ host: "127.0.0.1", port: targetPort });
    const pair = { client, upstream, frozen: false };
    pairs.add(pair);
    const destroy = () => {
      pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", destroy);
    upstream.on("error", destroy);
    client.on("close", destroy);
    upstream.on("close", destroy);
    client.on("data", (chunk) => {
      if (!pair.frozen) upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      if (!pair.frozen) client.write(chunk);
    });
  });
  return new Promise<{
    port: number;
    connections: number;
    freeze(): void;
    close(): Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        port,
        get connections() {
          return connections;
        },
        freeze() {
          for (const pair of pairs) pair.frozen = true;
        },
        async close() {
          for (const pair of [...pairs]) {
            pair.client.destroy();
            pair.upstream.destroy();
          }
          pairs.clear();
          await new Promise<void>((done) => server.close(() => done()));
        },
      });
    });
  });
}

function inboxFile(): string {
  const files = readdirSync(dir).filter((name) => !name.startsWith("."));
  expect(files).toHaveLength(1);
  return join(dir, files[0]!);
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("RelayClient", () => {
  it("connects to every copy, reports them and closes them on stop", async () => {
    const key = makeMachineKey();
    const directory = makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } });
    const routes = makeRoutes({ r1: "m1" });
    const vendor = {
      async perform() {
        return { ok: true };
      },
    };
    const copyA = await startRelay({ copy: "a", directory, routes, vendor });
    const copyB = await startRelay({ copy: "b", directory, routes, vendor });
    cleanups.push(() => copyA.close());
    cleanups.push(() => copyB.close());

    const client = new RelayClient({
      copies: [
        { name: "a", url: copyA.url },
        { name: "b", url: copyB.url },
      ],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());

    await waitFor(() => client.copyConnected().sort().join(",") === "a,b", 2000, "both copies");
    expect(copyA.server.connected("m1")).toBe(true);
    expect(copyB.server.connected("m1")).toBe(true);

    await client.stop();
    await waitFor(
      () => client.copyConnected().length === 0 && !copyA.server.connected("m1") && !copyB.server.connected("m1"),
      2000,
      "stopped connections",
    );
  });

  it("refuses a challenge that names another copy", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      copy: "b",
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          return { ok: true };
        },
      },
    });
    cleanups.push(() => relay.close());

    const client = new RelayClient({
      copies: [{ name: "a", url: relay.url }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());

    await delay(180);
    expect(client.copyConnected()).toEqual([]);
    expect(relay.server.connected("m1")).toBe(false);
  });

  it("writes the event to the inbox file before the acknowledgement leaves", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          return { ok: true };
        },
      },
    });
    cleanups.push(() => relay.close());
    const inbox = await Inbox.open(dir);
    const client = new RelayClient({
      copies: [{ name: "a", url: relay.url }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox,
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "connected");

    const event = makeEvent({ payload: { text: "must be on disk" } });
    expect(await relay.server.deliver(event as never)).toBe("acked");

    const content = readFileSync(inboxFile(), "utf8");
    expect(content).toContain("event-1");
    expect(content).toContain("must be on disk");
    expect((inbox.next("r1") as Record<string, unknown> | null)?.id).toBe("event-1");
  });

  it("announces a new event once, acknowledges a duplicate and does not announce it again", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          return { ok: true };
        },
      },
    });
    cleanups.push(() => relay.close());
    const inbox = await Inbox.open(dir);
    const announced: string[] = [];
    const client = new RelayClient({
      copies: [{ name: "a", url: relay.url }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox,
      onMessage: (route) => announced.push(route),
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "connected");

    const event = makeEvent();
    expect(await relay.server.deliver(event as never)).toBe("acked");
    expect(await relay.server.deliver(event as never)).toBe("acked");
    expect(announced).toEqual(["r1"]);
    expect((inbox.next("r1") as Record<string, unknown> | null)?.id).toBe("event-1");
  });

  it("announces a message delivered by both copies once", async () => {
    const key = makeMachineKey();
    const directory = makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } });
    const routes = makeRoutes({ r1: "m1" });
    const vendor = {
      async perform() {
        return { ok: true };
      },
    };
    const copyA = await startRelay({ copy: "a", directory, routes, vendor });
    const copyB = await startRelay({ copy: "b", directory, routes, vendor });
    cleanups.push(() => copyA.close());
    cleanups.push(() => copyB.close());
    const inbox = await Inbox.open(dir);
    const announced: string[] = [];
    const client = new RelayClient({
      copies: [
        { name: "a", url: copyA.url },
        { name: "b", url: copyB.url },
      ],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox,
      onMessage: (route) => announced.push(route),
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().sort().join(",") === "a,b", 2000, "both copies");

    const event = makeEvent({ vendor_id: "same-update" });
    const results = await Promise.all([copyA.server.deliver(event as never), copyB.server.deliver(event as never)]);
    expect(results).toEqual(["acked", "acked"]);
    expect(announced).toEqual(["r1"]);
    expect((inbox.next("r1") as Record<string, unknown> | null)?.vendor_id).toBe("same-update");
  });

  it("finds an accepted message on reopening when the box stopped before started", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          return { ok: true };
        },
      },
    });
    cleanups.push(() => relay.close());
    const client = new RelayClient({
      copies: [{ name: "a", url: relay.url }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "connected");

    const event = makeEvent({ id: "before-crash", payload: { text: "still here" } });
    expect(await relay.server.deliver(event as never)).toBe("acked");
    await client.stop();

    const reopened = await Inbox.open(dir);
    const next = reopened.next("r1") as Record<string, unknown> | null;
    expect(next?.id).toBe("before-crash");
    expect(next?.payload).toEqual({ text: "still here" });
    expect(await reopened.accept(makeEvent({ id: "again" }) as never)).toBe("duplicate");
  });

  it("runs one operation at a time per route in the order asked, and routes in parallel", async () => {
    const key = makeMachineKey();
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1", r2: "m1" }),
      vendor: {
        async perform(request) {
          events.push(`start:${request.route}:${request.kind}`);
          if (request.route === "r1" && request.kind === "one") await firstGate;
          await delay(5);
          events.push(`end:${request.route}:${request.kind}`);
          return `${request.route}:${request.kind}`;
        },
      },
    });
    cleanups.push(() => relay.close());
    const client = new RelayClient({
      copies: [{ name: "a", url: relay.url }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "connected");

    const first = client.op("r1", "one", {});
    const second = client.op("r1", "two", {});
    const parallel = client.op("r2", "three", {});
    await waitFor(() => events.includes("start:r1:one") && events.includes("start:r2:three"), 2000, "parallel start");
    await delay(30);
    expect(events).not.toContain("start:r1:two");
    releaseFirst();
    expect(await Promise.all([first, second, parallel])).toEqual(["r1:one", "r1:two", "r2:three"]);
    expect(events.indexOf("end:r1:one")).toBeLessThan(events.indexOf("start:r1:two"));
  });

  it("rejects with RelayOpError carrying code and retry after, and with vendor_failed for any other error", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform(request) {
          if (request.kind === "rate") {
            throw new VendorError("rate_limited", { retryAfterMs: 1500, message: "slow down" });
          }
          throw new Error("PLANTED_VENDOR_SECRET");
        },
      },
    });
    cleanups.push(() => relay.close());
    const client = new RelayClient({
      copies: [{ name: "a", url: relay.url }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "connected");

    try {
      await client.op("r1", "rate", {});
      throw new Error("operation resolved");
    } catch (error) {
      expect(error).toBeInstanceOf(RelayOpError);
      const relayError = error as RelayOpError;
      expect(relayError.code).toBe("rate_limited");
      expect(relayError.retryAfterMs).toBe(1500);
    }

    try {
      await client.op("r1", "boom", {});
      throw new Error("operation resolved");
    } catch (error) {
      expect(error).toBeInstanceOf(RelayOpError);
      const relayError = error as RelayOpError;
      expect(relayError.code).toBe("vendor_failed");
      expect(String(relayError.message)).not.toContain("PLANTED_VENDOR_SECRET");
    }
  });

  it("sends an operation answered with closing to the other copy", async () => {
    const key = makeMachineKey();
    const directory = makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } });
    const routes = makeRoutes({ r1: "m1" });
    const callsA: PerfRequest[] = [];
    const callsB: PerfRequest[] = [];
    const copyA = await startRelay({
      copy: "a",
      directory,
      routes,
      vendor: {
        async perform(request) {
          callsA.push(request);
          return "from-a";
        },
      },
    });
    cleanups.push(() => copyA.close());
    const copyBFirst = await startRelay({
      copy: "b",
      directory,
      routes,
      vendor: {
        async perform(request) {
          callsB.push(request);
          return "from-b";
        },
      },
    });
    const portB = copyBFirst.port;
    await copyBFirst.close();

    const client = new RelayClient({
      copies: [
        { name: "a", url: copyA.url },
        { name: "b", url: `ws://127.0.0.1:${portB}/relay` },
      ],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "copy a");

    const drained = copyA.server.drain();
    const operation = client.op("r1", "send", { text: "move" });
    await delay(30);
    const copyB = await startRelay({
      copy: "b",
      port: portB,
      directory,
      routes,
      vendor: {
        async perform(request) {
          callsB.push(request);
          return "from-b";
        },
      },
    });
    cleanups.push(() => copyB.close());

    expect(await operation).toBe("from-b");
    expect(callsA).toHaveLength(0);
    expect(callsB).toHaveLength(1);
    await drained;
  });

  it("sends an operation again with the same id to the same copy after a connection cut, and the vendor is called once", async () => {
    const key = makeMachineKey();
    let calls = 0;
    let releaseVendor!: (result: string) => void;
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          calls += 1;
          return new Promise<string>((resolve) => {
            releaseVendor = resolve;
          });
        },
      },
    });
    cleanups.push(() => relay.close());
    const proxy = await startProxy(relay.port);
    cleanups.push(() => proxy.close());

    const client = new RelayClient({
      copies: [{ name: "a", url: `ws://127.0.0.1:${proxy.port}/relay` }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "connected");

    const operation = client.op("r1", "send", { text: "cut" });
    await waitFor(() => calls === 1, 2000, "vendor call");
    proxy.cut();
    await waitFor(() => !relay.server.connected("m1"), 2000, "server saw the cut");
    await waitFor(() => proxy.connections >= 2, 2000, "reconnect through the proxy");
    await waitFor(() => relay.server.connected("m1"), 2000, "reconnected box");
    await delay(80);

    releaseVendor("done-once");
    expect(await operation).toBe("done-once");
    expect(calls).toBe(1);
  });

  it("waits for a copy to come back when none is connected", async () => {
    const key = makeMachineKey();
    const directory = makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } });
    const routes = makeRoutes({ r1: "m1" });
    let calls = 0;
    const vendor = {
      async perform() {
        calls += 1;
        return "back";
      },
    };
    const probe = await startRelay({ directory, routes, vendor });
    const port = probe.port;
    await probe.close();

    const client = new RelayClient({
      copies: [{ name: "a", url: `ws://127.0.0.1:${port}/relay` }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());

    let settled = false;
    const operation = client.op("r1", "send", {}).then((result) => {
      settled = true;
      return result;
    });
    await delay(120);
    expect(settled).toBe(false);
    expect(calls).toBe(0);

    const relay = await startRelay({ port, directory, routes, vendor });
    cleanups.push(() => relay.close());
    expect(await operation).toBe("back");
    expect(calls).toBe(1);
  });

  it("reconnects to a copy that went away and came back on the same port", async () => {
    const key = makeMachineKey();
    const directory = makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } });
    const routes = makeRoutes({ r1: "m1" });
    const vendor = {
      async perform() {
        return { ok: true };
      },
    };
    const first = await startRelay({ directory, routes, vendor });
    const port = first.port;
    const client = new RelayClient({
      copies: [{ name: "a", url: first.url }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "connected");

    await first.close();
    await waitFor(() => !client.copyConnected().includes("a"), 2000, "disconnected");

    const second = await startRelay({ port, directory, routes, vendor });
    cleanups.push(() => second.close());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "reconnected");
    expect(second.server.connected("m1")).toBe(true);
  });

  it("logs neither a payload's text nor an operation's arguments", async () => {
    const key = makeMachineKey();
    const lines: string[] = [];
    const stream = {
      write(chunk: string) {
        lines.push(chunk);
      },
    };
    const log = pino({ level: "trace" }, stream);
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          return { ok: true };
        },
      },
      log,
    });
    cleanups.push(() => relay.close());

    const plantedEvent = "PLANTED_EVENT_TEXT_7c1f";
    const plantedArgs = "PLANTED_OP_ARG_7c1f";
    let operationDone!: () => void;
    const operationFinished = new Promise<void>((resolve) => {
      operationDone = resolve;
    });
    const inbox = await Inbox.open(dir);
    let client: RelayClient;
    client = new RelayClient({
      copies: [{ name: "a", url: relay.url }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox,
      onMessage: (route) => {
        void (async () => {
          const next = inbox.next(route) as Record<string, unknown> | null;
          if (!next) return;
          await inbox.started(next as never);
          await client.op(route, "send", { text: plantedArgs });
          operationDone();
        })();
      },
      timings: baseTimings,
      log,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "connected");

    expect(await relay.server.deliver(makeEvent({ payload: { text: plantedEvent } }) as never)).toBe("acked");
    await operationFinished;
    await delay(50);

    const allLogs = lines.join("");
    expect(allLogs.length).toBeGreaterThan(0);
    expect(allLogs).not.toContain(plantedEvent);
    expect(allLogs).not.toContain(plantedArgs);
  });

  it("refuses an operation that cannot be encoded or is over the frame limit and keeps the route moving", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform(request) {
          return request.kind;
        },
      },
    });
    cleanups.push(() => relay.close());
    const client = new RelayClient({
      copies: [{ name: "a", url: relay.url }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "connected");

    const tooLarge = await client.op("r1", "huge", { text: "x".repeat(300 * 1024) }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(tooLarge).toBeInstanceOf(RelayOpError);
    expect((tooLarge as RelayOpError).code).toBe("too_large");

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const invalid = await client.op("r1", "bad", circular).then(
      () => null,
      (error: unknown) => error,
    );
    expect(invalid).toBeInstanceOf(RelayOpError);
    expect((invalid as RelayOpError).code).toBe("invalid");

    expect(await client.op("r1", "ok", {})).toBe("ok");
  });

  it("terminates and reconnects when the relay stops sending traffic", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          return { ok: true };
        },
      },
      timings: { pingMs: 40 },
    });
    cleanups.push(() => relay.close());
    const proxy = await startFreezableProxy(relay.port);
    cleanups.push(() => proxy.close());
    const client = new RelayClient({
      copies: [{ name: "a", url: `ws://127.0.0.1:${proxy.port}/relay` }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: { ...baseTimings, pingMs: 40 },
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "connected");
    const before = proxy.connections;
    proxy.freeze();
    await waitFor(() => proxy.connections > before, 2000, "reconnected after silence");
    await waitFor(() => client.copyConnected().includes("a"), 2000, "ready again");
    expect(relay.server.connected("m1")).toBe(true);
  });

  it("terminates a socket whose send fails so the copy reconnects", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          return "after-send-fail";
        },
      },
    });
    cleanups.push(() => relay.close());
    const proxy = await startProxy(relay.port);
    cleanups.push(() => proxy.close());
    const client = new RelayClient({
      copies: [{ name: "a", url: `ws://127.0.0.1:${proxy.port}/relay` }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "connected");
    const internals = client as unknown as { copies: Array<{ ws?: WebSocket }> };
    const ws = internals.copies[0]?.ws;
    expect(ws).toBeDefined();
    (ws as unknown as { send: (data: string) => void }).send = () => {
      throw new Error("send failed");
    };
    const before = proxy.connections;
    expect(await client.op("r1", "send", {})).toBe("after-send-fail");
    expect(proxy.connections).toBeGreaterThan(before);
  });

  it("prefers the copy that took an operation after a cut so the vendor is called once", async () => {
    const key = makeMachineKey();
    const directory = makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } });
    const routes = makeRoutes({ r1: "m1" });
    let callsA = 0;
    let callsB = 0;
    let releaseA!: (result: string) => void;
    const copyA = await startRelay({
      copy: "a",
      directory,
      routes,
      vendor: {
        async perform() {
          callsA += 1;
          return new Promise<string>((resolve) => {
            releaseA = resolve;
          });
        },
      },
    });
    cleanups.push(() => copyA.close());
    const copyB = await startRelay({
      copy: "b",
      directory,
      routes,
      vendor: {
        async perform() {
          callsB += 1;
          return "from-b";
        },
      },
    });
    cleanups.push(() => copyB.close());
    const proxyA = await startProxy(copyA.port);
    cleanups.push(() => proxyA.close());
    const client = new RelayClient({
      copies: [
        { name: "a", url: `ws://127.0.0.1:${proxyA.port}/relay` },
        { name: "b", url: copyB.url },
      ],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: { ...baseTimings, sameCopyMs: 500 },
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().sort().join(",") === "a,b", 2000, "both copies");
    const operation = client.op("r1", "send", {});
    await waitFor(() => callsA === 1, 2000, "vendor A called");
    proxyA.cut();
    await waitFor(() => !copyA.server.connected("m1"), 2000, "A saw cut");
    await waitFor(() => copyA.server.connected("m1"), 2000, "A reconnected");
    releaseA("from-a");
    expect(await operation).toBe("from-a");
    expect(callsA).toBe(1);
    expect(callsB).toBe(0);
  });

  it("falls back to another copy when the copy that took the operation does not come back", async () => {
    const key = makeMachineKey();
    const directory = makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } });
    const routes = makeRoutes({ r1: "m1" });
    let callsA = 0;
    let callsB = 0;
    let releaseA!: (result: string) => void;
    const copyA = await startRelay({
      copy: "a",
      directory,
      routes,
      vendor: {
        async perform() {
          callsA += 1;
          return new Promise<string>((resolve) => {
            releaseA = resolve;
          });
        },
      },
    });
    cleanups.push(() => copyA.close());
    const copyB = await startRelay({
      copy: "b",
      directory,
      routes,
      vendor: {
        async perform() {
          callsB += 1;
          return "from-b";
        },
      },
    });
    cleanups.push(() => copyB.close());
    const proxyA = await startProxy(copyA.port);
    cleanups.push(() => proxyA.close());
    const client = new RelayClient({
      copies: [
        { name: "a", url: `ws://127.0.0.1:${proxyA.port}/relay` },
        { name: "b", url: copyB.url },
      ],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: { ...baseTimings, sameCopyMs: 80 },
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().sort().join(",") === "a,b", 2000, "both copies");
    const operation = client.op("r1", "send", {});
    await waitFor(() => callsA === 1, 2000, "vendor A called");
    await proxyA.close();
    expect(await operation).toBe("from-b");
    expect(callsA).toBe(1);
    expect(callsB).toBe(1);
    releaseA("late");
  });

  it("answers only the first challenge of a connection and none after ready", async () => {
    const key = makeMachineKey();
    const proofs: string[] = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const address = wss.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        const frame = decode(data.toString());
        if (frame.t === "hello") {
          ws.send(encode({ t: "challenge", nonce: "n1", copy: "a", version: 1 }));
          ws.send(encode({ t: "challenge", nonce: "n2", copy: "a", version: 1 }));
        } else if (frame.t === "proof") {
          proofs.push(frame.signature);
          if (proofs.length === 1) {
            ws.send(encode({ t: "ready", copy: "a" }));
            ws.send(encode({ t: "challenge", nonce: "n3", copy: "a", version: 1 }));
          }
        }
      });
    });
    cleanups.push(async () => {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });
    const client = new RelayClient({
      copies: [{ name: "a", url: `ws://127.0.0.1:${port}` }],
      keyId: "key-1",
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
      timings: baseTimings,
    });
    cleanups.push(async () => client.stop());
    await waitFor(() => client.copyConnected().includes("a"), 2000, "connected to fake relay");
    await delay(100);
    expect(proofs).toHaveLength(1);
    expect(
      verifyProof({
        publicKey: key.publicKey,
        signature: proofs[0]!,
        version: 1,
        copy: "a",
        nonce: "n1",
        keyId: "key-1",
      }),
    ).toBe(true);
  });
});
