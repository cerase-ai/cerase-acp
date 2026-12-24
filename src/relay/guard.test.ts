// The guard between the relay and the channel apis: a machine acts only on
// its own routes, only with refs sealed for that machine and route, and the
// answer carries refs instead of the vendor's ids.

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { RelayClient, RelayOpError } from "./client.js";
import { type ChannelApi, eventRefs, guardedVendor } from "./guard.js";
import { makeMachineKey } from "./handshake.js";
import { Inbox } from "./inbox.js";
import { RelayServer } from "./server.js";
import { type Address, RouteStore } from "./store.js";
import { startPostgres, type TestPostgres } from "./testing/postgres.js";
import { Vault } from "./vault.js";

const timings = {
  handshakeMs: 300,
  pingMs: 5000,
  ackMs: 200,
  drainMs: 300,
  opMemoryMs: 60000,
  reconnectMinMs: 15,
  reconnectMaxMs: 60,
  stableMs: 100,
};

const FORBIDDEN_KEYS = [
  "chat",
  "chat_id",
  "topic",
  "message_thread_id",
  "workspace",
  "channel",
  "message_id",
  "file_id",
];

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

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RelayOpError);
    return (error as RelayOpError).code;
  }
  throw new Error("expected the operation to be refused");
}

async function startRelay(vendor: ReturnType<typeof guardedVendor>, directory: RouteStore, routes: RouteStore) {
  const httpServer = createServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  const server = new RelayServer({ copy: "a", directory, routes, vendor, timings });
  server.attach(httpServer, "/relay");
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as AddressInfo).port;
  let closed = false;
  return {
    server,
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

describe("guardedVendor", () => {
  it("keeps two machines in one chat apart, refuses foreign refs and ids, and returns only refs", async () => {
    const vault = new Vault({ lookupKey: randomBytes(32), sealKey: randomBytes(32) });
    const store = await RouteStore.open({ databaseUrl: pg.url, vault, reloadMs: 100 });
    const key1 = makeMachineKey();
    const key2 = makeMachineKey();
    await store.addMachine({ machine: "guard-m1", company: "co" });
    await store.addMachine({ machine: "guard-m2", company: "co" });
    await store.addKey({ machine: "guard-m1", keyId: "guard-k1", publicKey: key1.publicKey });
    await store.addKey({ machine: "guard-m2", keyId: "guard-k2", publicKey: key2.publicKey });
    const address1: Address = {
      channel: "telegram",
      workspace: "guard-workspace",
      chat: "guard-chat",
      topic: "guard-topic-1",
    };
    const address2: Address = {
      channel: "telegram",
      workspace: "guard-workspace",
      chat: "guard-chat",
      topic: "guard-topic-2",
    };
    const route1 = await store.addRoute({
      machine: "guard-m1",
      person: "alice",
      assistant: "bot",
      language: "en",
      address: address1,
    });
    const route2 = await store.addRoute({
      machine: "guard-m2",
      person: "bob",
      assistant: "bot",
      language: "en",
      address: address2,
    });

    const vendorMessage = "VENDOR_MESSAGE_ID_7f3a";
    const vendorFile = "VENDOR_FILE_ID_4c7b";
    const calls: Array<{ address: Address; kind: string; args: Record<string, unknown> }> = [];
    const api: ChannelApi = {
      async perform(request) {
        calls.push({
          address: request.address,
          kind: request.kind,
          args: structuredClone(request.args),
        });
        return {
          result: {
            ok: true,
            message_id: vendorMessage,
            nested: { file_id: vendorFile },
          },
          messages: [vendorMessage],
          files: [vendorFile],
        };
      },
    };
    const relay = await startRelay(guardedVendor({ store, vault, apis: { telegram: api } }), store, store);

    const dir1 = mkdtempSync(join(tmpdir(), "guard-inbox-1-"));
    const dir2 = mkdtempSync(join(tmpdir(), "guard-inbox-2-"));
    const inbox1 = await Inbox.open(dir1);
    const inbox2 = await Inbox.open(dir2);
    const client1 = new RelayClient({
      copies: [{ name: "a", url: relay.url }],
      keyId: "guard-k1",
      privateKey: key1.privateKey,
      inbox: inbox1,
      onMessage: () => {},
      timings,
    });
    const client2 = new RelayClient({
      copies: [{ name: "a", url: relay.url }],
      keyId: "guard-k2",
      privateKey: key2.privateKey,
      inbox: inbox2,
      onMessage: () => {},
      timings,
    });
    cleanups.push(async () => rmSync(dir1, { recursive: true, force: true }));
    cleanups.push(async () => rmSync(dir2, { recursive: true, force: true }));
    cleanups.push(() => store.close());
    cleanups.push(() => relay.close());
    cleanups.push(() => client2.stop());
    cleanups.push(() => client1.stop());

    await waitFor(
      () => client1.copyConnected().includes("a") && client2.copyConnected().includes("a"),
      3000,
      "both clients connected",
    );

    const refs = eventRefs({ vault, route: route1 });
    const messageRef = refs.message(vendorMessage);
    const fileRef = refs.file(vendorFile);

    expect(await refusal(client2.op(route1.route, "send", { text: "foreign" }))).toBe("route_refused");
    expect(calls).toHaveLength(0);

    expect(await refusal(client2.op(route2.route, "edit", { message_ref: messageRef, text: "hijack" }))).toBe(
      "ref_refused",
    );
    expect(calls).toHaveLength(0);

    expect(await refusal(client2.op(route2.route, "read_file", { file_ref: fileRef }))).toBe("ref_refused");
    expect(calls).toHaveLength(0);

    expect(await refusal(client1.op(route1.route, "edit", { message_ref: fileRef, text: "wrong kind" }))).toBe(
      "ref_refused",
    );
    expect(calls).toHaveLength(0);

    for (const key of FORBIDDEN_KEYS) {
      expect(await refusal(client1.op(route1.route, "send", { [key]: "PLANTED_ARG_ID" }))).toBe("invalid");
      expect(await refusal(client1.op(route1.route, "send", { outer: [{ inner: { [key]: "PLANTED_ARG_ID" } }] }))).toBe(
        "invalid",
      );
    }
    expect(calls).toHaveLength(0);

    const result = (await client1.op(route1.route, "edit", {
      message_ref: messageRef,
      text: "fixed",
    })) as Record<string, unknown>;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.address).toEqual(address1);
    expect(calls[0]!.kind).toBe("edit");
    expect(calls[0]!.args.message).toBe(vendorMessage);
    expect(calls[0]!.args.text).toBe("fixed");
    expect(calls[0]!.args).not.toHaveProperty("message_ref");

    expect(result).not.toHaveProperty("messages");
    expect(result).not.toHaveProperty("files");
    const messageRefs = result.message_refs as string[];
    const fileRefs = result.file_refs as string[];
    expect(messageRefs).toHaveLength(1);
    expect(fileRefs).toHaveLength(1);
    expect(vault.unseal(messageRefs[0]!, ["message", "guard-m1", route1.route])).toBe(vendorMessage);
    expect(vault.unseal(fileRefs[0]!, ["file", "guard-m1", route1.route])).toBe(vendorFile);
    const wire = JSON.stringify(result);
    expect(wire).not.toContain(vendorMessage);
    expect(wire).not.toContain(vendorFile);

    const event = {
      t: "event",
      id: "guard-event-1",
      channel: "telegram",
      route: route1.route,
      vendor_id: "EVENT_UPDATE_1",
      order: "1",
      sent_at: Date.now(),
      payload: { text: "hello" },
    };
    expect(await relay.server.deliver(event as never)).toBe("acked");
    await waitFor(() => inbox1.next(route1.route) !== null, 1000, "event in client1 inbox");
    await delay(50);
    expect(inbox2.next(route1.route)).toBeNull();
    expect(inbox2.next(route2.route)).toBeNull();
  }, 15000);

  const route = {
    route: "guard-route",
    machine: "guard-m",
    person: "alice",
    assistant: "bot",
    language: "en",
    channel: "telegram",
    address: { channel: "telegram", workspace: "", chat: "guard-chat", topic: "" },
  };
  const ownRoutes = { get: () => route } as unknown as RouteStore;
  const act = (vault: Vault, api: ChannelApi, args: Record<string, unknown>) =>
    guardedVendor({ store: ownRoutes, vault, apis: { telegram: api } }).perform(
      { machine: "guard-m", route: "guard-route", kind: "send", args } as never,
      new AbortController().signal,
    );

  it("refuses a message or a file named without its ref", async () => {
    const vault = new Vault({ lookupKey: randomBytes(32), sealKey: randomBytes(32) });
    let calls = 0;
    const api: ChannelApi = {
      async perform() {
        calls += 1;
        return { result: {} };
      },
    };
    for (const args of [{ message: "42" }, { file: "PLANTED_FILE" }, { file: "PLANTED_FILE", file_ref: "v1.x" }]) {
      await expect(act(vault, api, args)).rejects.toMatchObject({ code: "invalid" });
    }
    expect(calls).toBe(0);
  });

  it("gives short vendor ids back as refs that still open, numbers included", async () => {
    const vault = new Vault({ lookupKey: randomBytes(32), sealKey: randomBytes(32) });
    const messages = ["1", "2", "3", "4", "5", "6"];
    const api: ChannelApi = {
      async perform() {
        return { result: { first: 1, seen: messages, note: "sent as 6" }, messages };
      },
    };
    const answer = (await act(vault, api, {})) as { first: string; seen: string[]; note: string };
    const open = (ref: string) => vault.unseal(ref, ["message", "guard-m", "guard-route"]);
    expect(open(answer.first)).toBe("1");
    expect(answer.seen.map(open)).toEqual(messages);
    expect(open(answer.note.replace("sent as ", ""))).toBe("6");
  });
});
