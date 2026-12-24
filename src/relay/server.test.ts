// The relay server: routing events, refusing foreign operations, remembering
// operation ids, draining for a deploy and keeping connections alive.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { connect as connectSocket, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { makeMachineKey, signProof } from "./handshake.js";
import { encode } from "./protocol.js";
import { RelayServer, VendorError } from "./server.js";

const baseTimings = {
  handshakeMs: 300,
  pingMs: 5000,
  ackMs: 100,
  drainMs: 300,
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

type RelayPriority = "answer" | "status" | "typing";

interface RelayPacerConfig {
  callsPerSecond: number;
  share(): number;
  maxWaitingPerMachine: number;
  chatOf(request: PerfRequest): string;
  priorityOf(request: PerfRequest): RelayPriority;
}

function makePacerConfig(overrides: Partial<RelayPacerConfig> = {}): RelayPacerConfig {
  return {
    callsPerSecond: 25,
    share: () => 1,
    maxWaitingPerMachine: 200,
    chatOf: (request) => String(request.args.chat ?? "default"),
    priorityOf: () => "answer",
    ...overrides,
  };
}

class RawBox {
  readonly frames: Array<Record<string, unknown>> = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private waiters: Array<{
    resolve: (frame: Record<string, unknown>) => void;
    reject: (error: Error) => void;
  }> = [];

  constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(frame);
      else this.frames.push(frame);
    });
    this.closed = new Promise((resolve) => {
      ws.on("close", (code, reason) => {
        while (this.waiters.length > 0) this.waiters.shift()!.reject(new Error("connection closed"));
        resolve({ code, reason: reason.toString() });
      });
    });
  }

  send(frame: Record<string, unknown>): void {
    this.ws.send(encode(frame as Parameters<typeof encode>[0]));
  }

  next(timeoutMs = 2000): Promise<Record<string, unknown>> {
    const queued = this.frames.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (frame: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(frame);
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("timed out waiting for a frame"));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  close(): void {
    this.ws.close();
  }
}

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

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

async function nextMatching(
  box: RawBox,
  predicate: (frame: Record<string, unknown>) => boolean,
  timeoutMs = 2000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("timed out waiting for a matching frame");
    const frame = await box.next(remaining);
    if (predicate(frame)) return frame;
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

async function openBox(url: string, options?: { autoPong?: boolean }): Promise<RawBox> {
  const ws = options ? new WebSocket(url, options) : new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out opening websocket")), 1000);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return new RawBox(ws);
}

async function openSilentSocket(port: number): Promise<{ socket: Socket; closed: Promise<void> }> {
  const socket = connectSocket({ host: "127.0.0.1", port });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const key = Buffer.from("0123456789abcdef").toString("base64");
  socket.write(
    `GET /relay HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );
  await new Promise<void>((resolve, reject) => {
    let received = "";
    const onData = (chunk: Buffer) => {
      received += chunk.toString("latin1");
      if (received.includes("\r\n\r\n")) {
        socket.off("data", onData);
        resolve();
      }
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });
  const closed = new Promise<void>((resolve) => {
    if (socket.destroyed) resolve();
    else socket.once("close", () => resolve());
  });
  return { socket, closed };
}

async function connectBox(
  relay: { url: string },
  key: ReturnType<typeof makeMachineKey>,
  keyId = "key-1",
): Promise<RawBox> {
  const box = await openBox(relay.url);
  box.send({ t: "hello", versions: [1], key_id: keyId });
  const challenge = await box.next();
  box.send({
    t: "proof",
    signature: signProof({
      privateKey: key.privateKey,
      version: challenge.version as number,
      copy: challenge.copy as string,
      nonce: challenge.nonce as string,
      keyId,
    }),
  });
  const ready = await box.next();
  expect(ready.t).toBe("ready");
  return box;
}

async function startRelay(options: {
  copy?: string;
  directory: ReturnType<typeof makeDirectory>;
  routes: ReturnType<typeof makeRoutes>;
  vendor: { perform(request: PerfRequest, signal: AbortSignal): Promise<unknown> };
  timings?: Partial<typeof baseTimings>;
  pacer?: RelayPacerConfig;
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
    pacer: options.pacer,
  });
  server.attach(httpServer, "/relay");
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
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

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("RelayServer", () => {
  it("delivers an event to the machine on its route and resolves acked after its ack", async () => {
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
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());

    const message = makeEvent();
    const delivery = relay.server.deliver(message as never);
    const frame = await box.next();
    expect(frame).toMatchObject(message);
    box.send({ t: "ack", id: "event-1" });
    expect(await delivery).toBe("acked");
  });

  it("answers unrouted for an unknown route, unreachable for a missing machine and timeout without an ack", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          return { ok: true };
        },
      },
      timings: { ackMs: 60 },
    });
    cleanups.push(() => relay.close());

    expect(await relay.server.deliver(makeEvent({ route: "missing" }) as never)).toBe("unrouted");
    expect(await relay.server.deliver(makeEvent() as never)).toBe("unreachable");

    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());
    expect(await relay.server.deliver(makeEvent() as never)).toBe("timeout");
  });

  it("reports whether a machine is connected and when it was last seen", async () => {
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

    expect(relay.server.connected("m1")).toBe(false);
    expect(relay.server.lastSeen("m1")).toBeNull();

    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());
    expect(relay.server.connected("m1")).toBe(true);
    const seen = relay.server.lastSeen("m1");
    expect(typeof seen).toBe("number");

    box.close();
    await waitFor(() => !relay.server.connected("m1"), 2000, "disconnect");
    expect(relay.server.lastSeen("m1")).toBeGreaterThanOrEqual(seen as number);
  });

  it("refuses an operation on another machine's route and on a missing route alike, without calling the vendor", async () => {
    const key1 = makeMachineKey();
    const key2 = makeMachineKey();
    const calls: PerfRequest[] = [];
    const relay = await startRelay({
      directory: makeDirectory({
        "key-1": { machine: "m1", publicKey: key1.publicKey },
        "key-2": { machine: "m2", publicKey: key2.publicKey },
      }),
      routes: makeRoutes({ r1: "m1", r2: "m2" }),
      vendor: {
        async perform(request) {
          calls.push(request);
          return { ok: true };
        },
      },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key1);
    cleanups.push(async () => box.close());

    box.send({ t: "op", id: uuid(1), route: "r2", kind: "send", args: { text: "foreign" } });
    const foreign = await box.next();
    box.send({ t: "op", id: uuid(2), route: "missing", kind: "send", args: { text: "nowhere" } });
    const missing = await box.next();

    expect(calls).toHaveLength(0);
    expect(foreign.t).toBe("done");
    expect(missing.t).toBe("done");
    expect(foreign.id).toBe(uuid(1));
    expect(missing.id).toBe(uuid(2));
    expect(foreign.ok).toBe(false);
    expect(missing.ok).toBe(false);
    expect((foreign.error as Record<string, unknown>).code).toBe("route_refused");
    expect(foreign.error).toEqual(missing.error);
  });

  it("sends accepted just before calling the vendor and returns the vendor's result", async () => {
    const key = makeMachineKey();
    const calls: Array<{ request: PerfRequest; signal: AbortSignal }> = [];
    let releaseAccepted!: () => void;
    const acceptedSeen = new Promise<void>((resolve) => {
      releaseAccepted = resolve;
    });
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform(request, signal) {
          calls.push({ request, signal });
          await Promise.race([
            acceptedSeen,
            delay(500).then(() => {
              throw new Error("vendor called before accepted");
            }),
          ]);
          return { message_id: 42 };
        },
      },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());

    box.send({ t: "op", id: uuid(1), route: "r1", kind: "send", args: { text: "hi" } });
    const accepted = await box.next();
    expect(accepted).toEqual({ t: "accepted", id: uuid(1) });
    releaseAccepted();
    const done = await box.next();
    expect(done).toEqual({ t: "done", id: uuid(1), ok: true, result: { message_id: 42 } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.request).toEqual({ machine: "m1", route: "r1", kind: "send", args: { text: "hi" } });
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("turns a VendorError into its code, retry after and message, and any other error into vendor_failed", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform(request) {
          if (request.kind === "rate") {
            throw new VendorError("rate_limited", { retryAfterMs: 1500, message: "slow down" });
          }
          if (request.kind === "plain") throw new VendorError("forbidden");
          throw new Error("PLANTED_BOOM_SECRET");
        },
      },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());

    async function run(id: number, kind: string): Promise<Record<string, unknown>> {
      box.send({ t: "op", id: uuid(id), route: "r1", kind, args: {} });
      expect((await box.next()).t).toBe("accepted");
      return box.next();
    }

    const rate = await run(1, "rate");
    expect(rate.ok).toBe(false);
    expect(rate.error).toEqual({ code: "rate_limited", retry_after_ms: 1500, message: "slow down" });

    const plain = await run(2, "plain");
    expect(plain.ok).toBe(false);
    expect(plain.error).toEqual({ code: "forbidden" });

    const boom = await run(3, "boom");
    expect(boom.ok).toBe(false);
    expect(boom.error).toEqual({ code: "vendor_failed" });
    expect(JSON.stringify(boom)).not.toContain("PLANTED_BOOM_SECRET");
  });

  it("closes with 4400 for an oversized, invalid, binary, unknown or incomplete frame, and ignores extra fields", async () => {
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

    const badFrames: Array<{ name: string; send: (box: RawBox) => void }> = [
      {
        name: "oversized",
        send: (box) => box.ws.send("x".repeat(256 * 1024 + 1)),
      },
      {
        name: "invalid json",
        send: (box) => box.ws.send("{not json"),
      },
      {
        name: "binary",
        send: (box) => box.ws.send(Buffer.from([1, 2, 3]), { binary: true }),
      },
      {
        name: "unknown t",
        send: (box) => box.ws.send(JSON.stringify({ t: "PLANTED_UNKNOWN_T" })),
      },
      {
        name: "missing field",
        send: (box) => box.ws.send(JSON.stringify({ t: "ack" })),
      },
    ];

    for (const { send } of badFrames) {
      const box = await connectBox(relay, key);
      send(box);
      expect((await box.closed).code).toBe(4400);
      await waitFor(() => !relay.server.connected("m1"), 2000, "disconnect after bad frame");
    }

    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());
    box.send({
      t: "op",
      id: uuid(1),
      route: "r1",
      kind: "send",
      args: {},
      extra: "ignored",
    });
    expect(await box.next()).toEqual({ t: "accepted", id: uuid(1) });
    expect(await box.next()).toEqual({ t: "done", id: uuid(1), ok: true, result: { ok: true } });
  });

  it("calls the vendor once for a repeated operation id and returns the same done, also while it is under way", async () => {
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
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());

    box.send({ t: "op", id: uuid(1), route: "r1", kind: "send", args: { n: 1 } });
    expect(await box.next()).toEqual({ t: "accepted", id: uuid(1) });
    await waitFor(() => calls === 1, 1000, "vendor call");

    box.send({ t: "op", id: uuid(1), route: "r1", kind: "send", args: { n: 2 } });
    await delay(50);
    expect(calls).toBe(1);
    releaseVendor("once");

    const firstDone = await box.next();
    const secondDone = await box.next();
    expect(firstDone).toEqual({ t: "done", id: uuid(1), ok: true, result: "once" });
    expect(secondDone).toEqual({ t: "done", id: uuid(1), ok: true, result: "once" });

    box.send({ t: "op", id: uuid(1), route: "r1", kind: "send", args: { n: 3 } });
    expect(await box.next()).toEqual({ t: "done", id: uuid(1), ok: true, result: "once" });
    expect(calls).toBe(1);
  });

  it("forgets an operation id after the operation memory time", async () => {
    const key = makeMachineKey();
    let calls = 0;
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform(request) {
          calls += 1;
          return request.kind;
        },
      },
      timings: { opMemoryMs: 50 },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());

    box.send({ t: "op", id: uuid(1), route: "r1", kind: "first", args: {} });
    expect(await box.next()).toEqual({ t: "accepted", id: uuid(1) });
    expect(await box.next()).toEqual({ t: "done", id: uuid(1), ok: true, result: "first" });

    await delay(120);
    box.send({ t: "op", id: uuid(1), route: "r1", kind: "second", args: {} });
    expect(await box.next()).toEqual({ t: "accepted", id: uuid(1) });
    expect(await box.next()).toEqual({ t: "done", id: uuid(1), ok: true, result: "second" });
    expect(calls).toBe(2);
  });

  it("keeps at most 10,000 operation ids per machine and forgets the oldest finished first", async () => {
    const key = makeMachineKey();
    let calls = 0;
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform(request) {
          calls += 1;
          return request.args.n;
        },
      },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());

    const total = 10001;
    for (let i = 0; i < total; i += 1) {
      box.send({ t: "op", id: uuid(i), route: "r1", kind: "send", args: { n: i } });
    }
    let dones = 0;
    while (dones < total) {
      const frame = await box.next(10000);
      if (frame.t === "done") dones += 1;
    }
    expect(calls).toBe(total);

    box.send({ t: "op", id: uuid(0), route: "r1", kind: "send", args: { n: 999999 } });
    expect(await box.next()).toEqual({ t: "accepted", id: uuid(0) });
    expect(await box.next()).toEqual({ t: "done", id: uuid(0), ok: true, result: 999999 });
    expect(calls).toBe(total + 1);

    box.send({ t: "op", id: uuid(total - 1), route: "r1", kind: "send", args: { n: 888888 } });
    expect(await box.next()).toEqual({
      t: "done",
      id: uuid(total - 1),
      ok: true,
      result: total - 1,
    });
    expect(calls).toBe(total + 1);
  }, 30000);

  it("sends closing, refuses new operations with closing and no accepted, waits for open calls, then closes with 1001", async () => {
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
      timings: { drainMs: 300 },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());

    box.send({ t: "op", id: uuid(1), route: "r1", kind: "send", args: {} });
    expect(await box.next()).toEqual({ t: "accepted", id: uuid(1) });
    await waitFor(() => calls === 1, 1000, "vendor call");

    const drained = relay.server.drain();
    expect(await box.next()).toEqual({ t: "closing" });

    box.send({ t: "op", id: uuid(2), route: "r1", kind: "send", args: {} });
    expect(await box.next()).toEqual({
      t: "done",
      id: uuid(2),
      ok: false,
      error: { code: "closing" },
    });

    releaseVendor("finished");
    expect(await box.next()).toEqual({ t: "done", id: uuid(1), ok: true, result: "finished" });
    expect((await box.closed).code).toBe(1001);
    await drained;
  });

  it("stops waiting for open calls after the drain time and closes with 1001", async () => {
    const key = makeMachineKey();
    let calls = 0;
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          calls += 1;
          return new Promise(() => {});
        },
      },
      timings: { drainMs: 60 },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());

    box.send({ t: "op", id: uuid(1), route: "r1", kind: "send", args: {} });
    expect(await box.next()).toEqual({ t: "accepted", id: uuid(1) });
    await waitFor(() => calls === 1, 1000, "vendor call");

    const startedAt = Date.now();
    const drained = relay.server.drain();
    expect(await box.next()).toEqual({ t: "closing" });
    await drained;
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(40);
    expect((await box.closed).code).toBe(1001);
  });

  it("pings every ping time and closes a connection that leaves two pings unanswered", async () => {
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

    const box = await openBox(relay.url, { autoPong: false });
    cleanups.push(async () => box.close());
    const pings: number[] = [];
    box.ws.on("ping", () => pings.push(Date.now()));
    box.send({ t: "hello", versions: [1], key_id: "key-1" });
    const challenge = await box.next();
    box.send({
      t: "proof",
      signature: signProof({
        privateKey: key.privateKey,
        version: challenge.version as number,
        copy: challenge.copy as string,
        nonce: challenge.nonce as string,
        keyId: "key-1",
      }),
    });
    expect((await box.next()).t).toBe("ready");

    await box.closed;
    expect(pings.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps a connection alive while it answers pings", async () => {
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
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());
    const pings: number[] = [];
    box.ws.on("ping", () => pings.push(Date.now()));

    await delay(180);
    expect(box.ws.readyState).toBe(WebSocket.OPEN);
    expect(pings.length).toBeGreaterThanOrEqual(2);
  });

  it("forgets a finished operation after opMemoryMs", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          return "ok";
        },
      },
      timings: { opMemoryMs: 50 },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());
    box.send({ t: "op", id: uuid(1), route: "r1", kind: "send", args: {} });
    expect(await box.next()).toEqual({ t: "accepted", id: uuid(1) });
    expect(await box.next()).toEqual({ t: "done", id: uuid(1), ok: true, result: "ok" });
    expect(relay.server.remembered("m1")).toBe(1);
    await waitFor(() => relay.server.remembered("m1") === 0, 2000, "op memory swept");
  });

  it("answers known operation ids with their own done while draining and only new ids with closing", async () => {
    const key = makeMachineKey();
    let calls = 0;
    let releaseSlow!: (result: string) => void;
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform(request) {
          calls += 1;
          if (request.kind === "quick") return "quick";
          return new Promise<string>((resolve) => {
            releaseSlow = resolve;
          });
        },
      },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());

    box.send({ t: "op", id: uuid(1), route: "r1", kind: "quick", args: {} });
    expect(await box.next()).toEqual({ t: "accepted", id: uuid(1) });
    expect(await box.next()).toEqual({ t: "done", id: uuid(1), ok: true, result: "quick" });

    box.send({ t: "op", id: uuid(3), route: "r1", kind: "slow", args: {} });
    expect(await box.next()).toEqual({ t: "accepted", id: uuid(3) });
    await waitFor(() => calls === 2, 1000, "slow vendor call");

    const drained = relay.server.drain();
    expect(await box.next()).toEqual({ t: "closing" });

    box.send({ t: "op", id: uuid(1), route: "r1", kind: "quick", args: {} });
    expect(await box.next()).toEqual({ t: "done", id: uuid(1), ok: true, result: "quick" });

    box.send({ t: "op", id: uuid(3), route: "r1", kind: "slow", args: {} });
    box.send({ t: "op", id: uuid(2), route: "r1", kind: "quick", args: {} });
    expect(await box.next()).toEqual({ t: "done", id: uuid(2), ok: false, error: { code: "closing" } });

    releaseSlow("slow");
    const done3a = await box.next();
    const done3b = await box.next();
    expect(done3a).toEqual({ t: "done", id: uuid(3), ok: true, result: "slow" });
    expect(done3b).toEqual(done3a);
    expect((await box.closed).code).toBe(1001);
    await drained;
  });

  it("resolves every waiter for the same event id with the same outcome", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          return { ok: true };
        },
      },
      timings: { ackMs: 60 },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());

    const first = relay.server.deliver(makeEvent({ id: "same-ack" }) as never);
    const second = relay.server.deliver(makeEvent({ id: "same-ack" }) as never);
    expect(await box.next()).toMatchObject({ t: "event", id: "same-ack" });
    expect(await box.next()).toMatchObject({ t: "event", id: "same-ack" });
    box.send({ t: "ack", id: "same-ack" });
    expect(await Promise.all([first, second])).toEqual(["acked", "acked"]);

    const third = relay.server.deliver(makeEvent({ id: "same-timeout" }) as never);
    const fourth = relay.server.deliver(makeEvent({ id: "same-timeout" }) as never);
    expect(await box.next()).toMatchObject({ t: "event", id: "same-timeout" });
    expect(await box.next()).toMatchObject({ t: "event", id: "same-timeout" });
    expect(await Promise.all([third, fourth])).toEqual(["timeout", "timeout"]);
  });

  it("answers unreachable for deliver and 503 for a new upgrade while draining", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          return { ok: true };
        },
      },
      timings: { drainMs: 50 },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());
    const drained = relay.server.drain();
    expect(await box.next()).toEqual({ t: "closing" });
    expect(await relay.server.deliver(makeEvent() as never)).toBe("unreachable");
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(relay.url);
      ws.on("unexpected-response", (_request, response) => {
        resolve(response.statusCode ?? 0);
        ws.terminate();
      });
      ws.on("open", () => {
        resolve(101);
        ws.terminate();
      });
      ws.on("error", () => {});
    });
    expect(status).toBe(503);
    await drained;
  });

  it("terminates a peer that does not answer the close frame within one second", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({}),
      vendor: {
        async perform() {
          return { ok: true };
        },
      },
      timings: { handshakeMs: 5000, drainMs: 50 },
    });
    cleanups.push(() => relay.close());
    const silent = await openSilentSocket(relay.port);
    cleanups.push(async () => {
      silent.socket.destroy();
    });
    const startedAt = Date.now();
    await relay.server.drain();
    expect(Date.now() - startedAt).toBeLessThan(1500);
    await silent.closed;
  });

  it("turns an unserialisable or oversized vendor result into vendor_failed", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform(request) {
          if (request.kind === "bigint") return 1n;
          if (request.kind === "circular") {
            const value: Record<string, unknown> = {};
            value.self = value;
            return value;
          }
          if (request.kind === "huge") return "x".repeat(300 * 1024);
          return { ok: true };
        },
      },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());
    async function run(id: number, kind: string): Promise<Record<string, unknown>> {
      box.send({ t: "op", id: uuid(id), route: "r1", kind, args: {} });
      expect(await box.next()).toEqual({ t: "accepted", id: uuid(id) });
      return box.next();
    }
    expect(await run(1, "bigint")).toEqual({
      t: "done",
      id: uuid(1),
      ok: false,
      error: { code: "vendor_failed" },
    });
    expect(await run(2, "circular")).toEqual({
      t: "done",
      id: uuid(2),
      ok: false,
      error: { code: "vendor_failed" },
    });
    expect(await run(3, "huge")).toEqual({
      t: "done",
      id: uuid(3),
      ok: false,
      error: { code: "vendor_failed" },
    });
  });

  it("closes a machine's connection with 4401 on disconnect and leaves other machines connected", async () => {
    const key1 = makeMachineKey();
    const key2 = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({
        "key-1": { machine: "m1", publicKey: key1.publicKey },
        "key-2": { machine: "m2", publicKey: key2.publicKey },
      }),
      routes: makeRoutes({ r1: "m1", r2: "m2" }),
      vendor: {
        async perform() {
          return { ok: true };
        },
      },
    });
    cleanups.push(() => relay.close());
    const box1 = await connectBox(relay, key1, "key-1");
    cleanups.push(async () => box1.close());
    const box2 = await connectBox(relay, key2, "key-2");
    cleanups.push(async () => box2.close());

    relay.server.disconnect("missing");
    relay.server.disconnect("m1");
    expect((await box1.closed).code).toBe(4401);
    await waitFor(() => !relay.server.connected("m1"), 2000, "m1 disconnected");
    expect(relay.server.connected("m2")).toBe(true);
    expect(box2.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("closes a machine's connection on disconnect with a key id only when it used that key", async () => {
    const key1 = makeMachineKey();
    const key2 = makeMachineKey();
    const relay = await startRelay({
      directory: makeDirectory({
        "key-1": { machine: "m1", publicKey: key1.publicKey },
        "key-2": { machine: "m1", publicKey: key2.publicKey },
      }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform() {
          return { ok: true };
        },
      },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key1, "key-1");
    cleanups.push(async () => box.close());

    relay.server.disconnect("m1", "key-2");
    await delay(50);
    expect(relay.server.connected("m1")).toBe(true);
    expect(box.ws.readyState).toBe(WebSocket.OPEN);

    relay.server.disconnect("m1", "key-1");
    expect((await box.closed).code).toBe(4401);
    await waitFor(() => !relay.server.connected("m1"), 2000, "m1 disconnected with its key");
  });

  it("paces operations across machines, keeps 200 waiting per machine and answers the rest busy", async () => {
    const keyA = makeMachineKey();
    const keyB = makeMachineKey();
    const calls: PerfRequest[] = [];
    const relay = await startRelay({
      directory: makeDirectory({
        "key-a": { machine: "m1", publicKey: keyA.publicKey },
        "key-b": { machine: "m2", publicKey: keyB.publicKey },
      }),
      routes: makeRoutes({ r1: "m1", r2: "m2" }),
      vendor: {
        async perform(request) {
          calls.push(request);
          // The first operation of machine A never settles, so A keeps exactly
          // one running call and 200 waiting ones while B is served.
          if (request.machine === "m1") return new Promise(() => {});
          return { n: request.args.n };
        },
      },
      pacer: makePacerConfig(),
    });
    cleanups.push(() => relay.close());
    const boxA = await connectBox(relay, keyA, "key-a");
    cleanups.push(async () => boxA.close());
    const boxB = await connectBox(relay, keyB, "key-b");
    cleanups.push(async () => boxB.close());

    for (let index = 0; index < 1000; index += 1) {
      boxA.send({
        t: "op",
        id: uuid(index + 1),
        route: "r1",
        kind: "send",
        args: { chat: "a-chat", n: index },
      });
    }
    const sentBAt = Date.now();
    boxB.send({
      t: "op",
      id: uuid(5000),
      route: "r2",
      kind: "send",
      args: { chat: "b-chat", n: 5000 },
    });
    const doneB = await nextMatching(boxB, (frame) => frame.t === "done" && frame.id === uuid(5000), 2000);
    expect(Date.now() - sentBAt).toBeLessThan(2000);
    expect(doneB).toEqual({ t: "done", id: uuid(5000), ok: true, result: { n: 5000 } });

    const busyA: Record<string, unknown>[] = [];
    while (busyA.length < 799) {
      const frame = await boxA.next(2000);
      if (frame.t === "done" && (frame.error as Record<string, unknown> | undefined)?.code === "busy") {
        busyA.push(frame);
      }
    }
    for (const frame of busyA) {
      expect(frame.ok).toBe(false);
      expect(frame.error).toEqual({ code: "busy" });
    }
    // 1 running + 200 waiting are kept; the 799 overflow calls are busy and not remembered.
    expect(calls.filter((request) => request.machine === "m1")).toHaveLength(1);
    expect(relay.server.remembered("m1")).toBe(201);
  }, 15000);

  it("does not remember an operation answered busy, so the same id is performed later", async () => {
    const key = makeMachineKey();
    const calls: PerfRequest[] = [];
    let releaseBlock!: (result: string) => void;
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform(request) {
          calls.push(request);
          if (request.kind === "block") {
            return new Promise<string>((resolve) => {
              releaseBlock = resolve;
            });
          }
          return request.kind;
        },
      },
      pacer: makePacerConfig({ maxWaitingPerMachine: 1 }),
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());

    box.send({ t: "op", id: uuid(1), route: "r1", kind: "block", args: { chat: "c1" } });
    await waitFor(() => calls.length === 1, 1000, "blocking vendor call");
    box.send({ t: "op", id: uuid(2), route: "r1", kind: "wait", args: { chat: "c1" } });
    box.send({ t: "op", id: uuid(3), route: "r1", kind: "busy", args: { chat: "c1" } });
    const busy = await nextMatching(box, (frame) => frame.t === "done" && frame.id === uuid(3), 2000);
    expect(busy).toEqual({ t: "done", id: uuid(3), ok: false, error: { code: "busy" } });

    releaseBlock("blocked");
    const waited = await nextMatching(box, (frame) => frame.t === "done" && frame.id === uuid(2), 2000);
    expect(waited).toEqual({ t: "done", id: uuid(2), ok: true, result: "wait" });

    box.send({ t: "op", id: uuid(3), route: "r1", kind: "again", args: { chat: "c1" } });
    const again = await nextMatching(box, (frame) => frame.t === "done" && frame.id === uuid(3), 2000);
    expect(again).toEqual({ t: "done", id: uuid(3), ok: true, result: "again" });
    expect(calls.filter((request) => request.kind === "again")).toHaveLength(1);
  });

  it("drains started operations and answers waiting ones closing without remembering them", async () => {
    const key = makeMachineKey();
    const calls: PerfRequest[] = [];
    let releaseSlow!: (result: string) => void;
    const relay = await startRelay({
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: {
        async perform(request) {
          calls.push(request);
          if (request.kind === "slow") {
            return new Promise<string>((resolve) => {
              releaseSlow = resolve;
            });
          }
          return request.kind;
        },
      },
      pacer: makePacerConfig(),
      timings: { drainMs: 1000 },
    });
    cleanups.push(() => relay.close());
    const box = await connectBox(relay, key);
    cleanups.push(async () => box.close());

    box.send({ t: "op", id: uuid(1), route: "r1", kind: "slow", args: { chat: "c1" } });
    await waitFor(() => calls.length === 1, 1000, "slow vendor call");
    box.send({ t: "op", id: uuid(2), route: "r1", kind: "quick", args: { chat: "c1" } });
    box.send({ t: "op", id: uuid(3), route: "r1", kind: "quick", args: { chat: "c1" } });
    await delay(50);

    const drained = relay.server.drain();
    const seen: Record<string, unknown>[] = [];
    while (
      !seen.some((frame) => frame.t === "closing") ||
      !seen.some((frame) => frame.t === "done" && frame.id === uuid(2)) ||
      !seen.some((frame) => frame.t === "done" && frame.id === uuid(3))
    ) {
      seen.push(await box.next(2000));
    }
    expect(seen.find((frame) => frame.t === "closing")).toEqual({ t: "closing" });
    expect(seen.find((frame) => frame.t === "done" && frame.id === uuid(2))).toEqual({
      t: "done",
      id: uuid(2),
      ok: false,
      error: { code: "closing" },
    });
    expect(seen.find((frame) => frame.t === "done" && frame.id === uuid(3))).toEqual({
      t: "done",
      id: uuid(3),
      ok: false,
      error: { code: "closing" },
    });
    expect(calls).toHaveLength(1);

    releaseSlow("finished");
    const done1 = await nextMatching(box, (frame) => frame.t === "done" && frame.id === uuid(1), 2000);
    expect(done1).toEqual({ t: "done", id: uuid(1), ok: true, result: "finished" });
    expect((await box.closed).code).toBe(1001);
    await drained;
    expect(calls).toHaveLength(1);
    // Only the operation that started is remembered as done.
    expect(relay.server.remembered("m1")).toBe(1);
  });
});
