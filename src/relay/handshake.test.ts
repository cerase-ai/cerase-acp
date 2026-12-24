// Who a box is, and how it proves it: an Ed25519 key, a signed challenge,
// and refusals that do not tell an unknown key from a bad signature.

import { verify as cryptoVerify } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { makeMachineKey, signProof, verifyProof } from "./handshake.js";
import { encode } from "./protocol.js";
import { RelayServer } from "./server.js";

const baseTimings = {
  handshakeMs: 80,
  pingMs: 5000,
  ackMs: 500,
  drainMs: 200,
  opMemoryMs: 60000,
  reconnectMinMs: 20,
  reconnectMaxMs: 80,
  stableMs: 100,
};

class RawBox {
  readonly frames: Array<Record<string, unknown>> = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private waiters: Array<(frame: Record<string, unknown>) => void> = [];

  constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.frames.push(frame);
    });
    this.closed = new Promise((resolve) => {
      ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
  }

  send(frame: Record<string, unknown>): void {
    this.ws.send(encode(frame as Parameters<typeof encode>[0]));
  }

  next(timeoutMs = 5000): Promise<Record<string, unknown>> {
    const queued = this.frames.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for a frame")), timeoutMs);
      this.waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  close(): void {
    this.ws.close();
  }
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

function makeVendor() {
  const calls: unknown[] = [];
  return {
    calls,
    async perform(request: unknown) {
      calls.push(request);
      return { ok: true };
    },
  };
}

async function startRelay(options: {
  copy: string;
  directory: ReturnType<typeof makeDirectory>;
  routes: ReturnType<typeof makeRoutes>;
  vendor: ReturnType<typeof makeVendor>;
  timings?: Partial<typeof baseTimings>;
}) {
  const httpServer = createServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  const server = new RelayServer({
    copy: options.copy,
    directory: options.directory,
    routes: options.routes,
    vendor: options.vendor,
    timings: { ...baseTimings, ...options.timings },
  });
  server.attach(httpServer, "/relay");
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as AddressInfo).port;
  return {
    server,
    httpServer,
    port,
    url: `ws://127.0.0.1:${port}/relay`,
    async close() {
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

describe("handshake", () => {
  it("makes an Ed25519 key pair and signs the exact text the relay expects", () => {
    const key = makeMachineKey();
    expect(key.publicKey.asymmetricKeyType).toBe("ed25519");
    expect(key.privateKey.asymmetricKeyType).toBe("ed25519");

    const fields = { version: 1, copy: "a", nonce: "nonce-1", keyId: "key-1" };
    const signature = signProof({ privateKey: key.privateKey, ...fields });
    expect(signature).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(signature).not.toContain("=");

    const text = `cerase-relay\n${fields.version}\n${fields.copy}\n${fields.nonce}\n${fields.keyId}`;
    expect(cryptoVerify(null, Buffer.from(text, "utf8"), key.publicKey, Buffer.from(signature, "base64url"))).toBe(
      true,
    );
    expect(verifyProof({ publicKey: key.publicKey, signature, ...fields })).toBe(true);
  });

  it("refuses a proof with the wrong signature, copy, version, nonce, key id or key", () => {
    const key = makeMachineKey();
    const other = makeMachineKey();
    const fields = { version: 1, copy: "a", nonce: "nonce-1", keyId: "key-1" };
    const signature = signProof({ privateKey: key.privateKey, ...fields });

    expect(
      verifyProof({
        publicKey: key.publicKey,
        signature: Buffer.alloc(64, 7).toString("base64url"),
        ...fields,
      }),
    ).toBe(false);
    expect(verifyProof({ publicKey: key.publicKey, signature, ...fields, copy: "b" })).toBe(false);
    expect(verifyProof({ publicKey: key.publicKey, signature, ...fields, version: 2 })).toBe(false);
    expect(verifyProof({ publicKey: key.publicKey, signature, ...fields, nonce: "nonce-2" })).toBe(false);
    expect(verifyProof({ publicKey: key.publicKey, signature, ...fields, keyId: "key-2" })).toBe(false);
    expect(verifyProof({ publicKey: other.publicKey, signature, ...fields })).toBe(false);
  });

  it("sends a 32-byte base64url nonce, the copy and the highest common version", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      copy: "a",
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor: makeVendor(),
    });
    cleanups.push(() => relay.close());

    const box = await openBox(relay.url);
    cleanups.push(async () => box.close());
    box.send({ t: "hello", versions: [1, 99], key_id: "key-1" });
    const challenge = await box.next();
    expect(challenge.t).toBe("challenge");
    expect(challenge.copy).toBe("a");
    expect(challenge.version).toBe(1);
    expect(typeof challenge.nonce).toBe("string");
    expect(Buffer.from(challenge.nonce as string, "base64url")).toHaveLength(32);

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
    const ready = await box.next();
    expect(ready).toEqual({ t: "ready", copy: "a" });
  });

  it("closes with 4406 when no protocol version is common", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      copy: "a",
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({}),
      vendor: makeVendor(),
    });
    cleanups.push(() => relay.close());

    const box = await openBox(relay.url);
    cleanups.push(async () => box.close());
    box.send({ t: "hello", versions: [99], key_id: "key-1" });
    expect((await box.closed).code).toBe(4406);
  });

  it("closes with 4401 for a wrong signature and for an unknown key after the same steps", async () => {
    const key = makeMachineKey();
    const other = makeMachineKey();
    const relay = await startRelay({
      copy: "a",
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({}),
      vendor: makeVendor(),
    });
    cleanups.push(() => relay.close());

    const unknown = await openBox(relay.url);
    cleanups.push(async () => unknown.close());
    unknown.send({ t: "hello", versions: [1], key_id: "unknown-key" });
    const unknownChallenge = await unknown.next();
    unknown.send({ t: "proof", signature: Buffer.alloc(64, 3).toString("base64url") });
    const unknownClose = await unknown.closed;

    const bad = await openBox(relay.url);
    cleanups.push(async () => bad.close());
    bad.send({ t: "hello", versions: [1], key_id: "key-1" });
    const badChallenge = await bad.next();
    bad.send({
      t: "proof",
      signature: signProof({
        privateKey: other.privateKey,
        version: badChallenge.version as number,
        copy: badChallenge.copy as string,
        nonce: badChallenge.nonce as string,
        keyId: "key-1",
      }),
    });
    const badClose = await bad.closed;

    expect(unknownChallenge.t).toBe("challenge");
    expect(badChallenge.t).toBe("challenge");
    expect(unknownClose.code).toBe(4401);
    expect(badClose.code).toBe(4401);
    expect(unknownClose.reason).toBe(badClose.reason);
  });

  it("refuses a proof recorded on copy A when it is presented to copy B", async () => {
    const key = makeMachineKey();
    const directory = makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } });
    const routes = makeRoutes({});
    const vendor = makeVendor();
    const copyA = await startRelay({ copy: "a", directory, routes, vendor });
    const copyB = await startRelay({ copy: "b", directory, routes, vendor });
    cleanups.push(() => copyA.close());
    cleanups.push(() => copyB.close());

    const boxA = await openBox(copyA.url);
    cleanups.push(async () => boxA.close());
    boxA.send({ t: "hello", versions: [1], key_id: "key-1" });
    const challengeA = await boxA.next();
    const proofA = signProof({
      privateKey: key.privateKey,
      version: challengeA.version as number,
      copy: challengeA.copy as string,
      nonce: challengeA.nonce as string,
      keyId: "key-1",
    });
    boxA.send({ t: "proof", signature: proofA });
    expect((await boxA.next()).t).toBe("ready");

    const boxB = await openBox(copyB.url);
    cleanups.push(async () => boxB.close());
    boxB.send({ t: "hello", versions: [1], key_id: "key-1" });
    const challengeB = await boxB.next();
    expect(challengeB.t).toBe("challenge");
    boxB.send({ t: "proof", signature: proofA });
    expect((await boxB.closed).code).toBe(4401);
  });

  it("does not accept a nonce twice", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      copy: "a",
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({}),
      vendor: makeVendor(),
    });
    cleanups.push(() => relay.close());

    const first = await openBox(relay.url);
    cleanups.push(async () => first.close());
    first.send({ t: "hello", versions: [1], key_id: "key-1" });
    const challenge1 = await first.next();
    const proof1 = signProof({
      privateKey: key.privateKey,
      version: challenge1.version as number,
      copy: challenge1.copy as string,
      nonce: challenge1.nonce as string,
      keyId: "key-1",
    });
    first.send({ t: "proof", signature: proof1 });
    expect((await first.next()).t).toBe("ready");
    first.close();
    await first.closed;

    const second = await openBox(relay.url);
    cleanups.push(async () => second.close());
    second.send({ t: "hello", versions: [1], key_id: "key-1" });
    const challenge2 = await second.next();
    expect(challenge2.nonce).not.toBe(challenge1.nonce);
    second.send({ t: "proof", signature: proof1 });
    expect((await second.closed).code).toBe(4401);
  });

  it("closes with 4408 when no proof arrives within the handshake time", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      copy: "a",
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({}),
      vendor: makeVendor(),
      timings: { handshakeMs: 60 },
    });
    cleanups.push(() => relay.close());

    const box = await openBox(relay.url);
    cleanups.push(async () => box.close());
    box.send({ t: "hello", versions: [1], key_id: "key-1" });
    expect((await box.next()).t).toBe("challenge");
    expect((await box.closed).code).toBe(4408);
  });

  it("reads no frame but hello and proof before ready", async () => {
    const key = makeMachineKey();
    const vendor = makeVendor();
    const relay = await startRelay({
      copy: "a",
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({ r1: "m1" }),
      vendor,
    });
    cleanups.push(() => relay.close());

    const box = await openBox(relay.url);
    cleanups.push(async () => box.close());
    box.send({ t: "hello", versions: [1], key_id: "key-1" });
    const challenge = await box.next();
    expect(challenge.t).toBe("challenge");

    box.send({
      t: "op",
      id: "00000000-0000-4000-8000-000000000001",
      route: "r1",
      kind: "send",
      args: { text: "too early" },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(vendor.calls).toHaveLength(0);
    expect(box.frames.filter((frame) => frame.t === "accepted" || frame.t === "done")).toHaveLength(0);

    if (box.ws.readyState === WebSocket.OPEN) {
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
    }
  });

  it("closes the first connection with 4409 when the same machine connects again", async () => {
    const key = makeMachineKey();
    const relay = await startRelay({
      copy: "a",
      directory: makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } }),
      routes: makeRoutes({}),
      vendor: makeVendor(),
    });
    cleanups.push(() => relay.close());

    async function connect() {
      const box = await openBox(relay.url);
      cleanups.push(async () => box.close());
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
      return box;
    }

    const first = await connect();
    const second = await connect();
    expect((await first.closed).code).toBe(4409);
    expect(second.ws.readyState).toBe(WebSocket.OPEN);
  });
});
