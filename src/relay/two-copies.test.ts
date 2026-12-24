// Two relay copies and one box: a thousand messages over twenty routes while
// the copies are destroyed and restarted, or drained and restarted, one at a
// time. Nothing is lost, nothing is started twice, answers keep their order.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RelayClient } from "./client.js";
import { makeMachineKey } from "./handshake.js";
import { Inbox } from "./inbox.js";
import { RelayServer } from "./server.js";

const baseTimings = {
  handshakeMs: 300,
  pingMs: 5000,
  ackMs: 250,
  drainMs: 300,
  opMemoryMs: 60000,
  reconnectMinMs: 15,
  reconnectMaxMs: 60,
  stableMs: 80,
};

interface PerfRequest {
  machine: string;
  route: string;
  kind: string;
  args: Record<string, unknown>;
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

function makeFalseVendor(delayMs: number) {
  const received: Array<{ route: string; vendorId: string }> = [];
  const counts = new Map<string, number>();
  return {
    received,
    counts,
    async perform(request: PerfRequest) {
      const vendorId = String(request.args.vendor_id);
      counts.set(vendorId, (counts.get(vendorId) ?? 0) + 1);
      received.push({ route: request.route, vendorId });
      await delay(delayMs);
      return { ok: true, vendorId };
    },
  };
}

async function listenOn(httpServer: ReturnType<typeof createServer>, port: number): Promise<void> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException) => {
          httpServer.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          resolve();
        };
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);
        httpServer.listen(port, "127.0.0.1");
      });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt === 24) throw error;
      await delay(20);
    }
  }
}

async function startRelay(options: {
  copy: string;
  port: number;
  directory: ReturnType<typeof makeDirectory>;
  routes: ReturnType<typeof makeRoutes>;
  vendor: ReturnType<typeof makeFalseVendor>;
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
    timings: baseTimings,
  });
  server.attach(httpServer, "/relay");
  await listenOn(httpServer, options.port);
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

const ROUTE_COUNT = 20;
const MESSAGE_COUNT = 1000;

function makeMessages(): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  for (let i = 0; i < MESSAGE_COUNT; i += 1) {
    const route = `route-${i % ROUTE_COUNT}`;
    const order = Math.floor(i / ROUTE_COUNT) + 1;
    messages.push({
      t: "event",
      id: `event-${i}`,
      channel: "telegram",
      route,
      vendor_id: `vendor-${i}`,
      order: String(order),
      sent_at: 1700000000000 + i,
      payload: { text: `message ${i}` },
    });
  }
  return messages;
}

async function runTwoCopies(mode: "destroy" | "drain"): Promise<void> {
  const startedAt = Date.now();
  const key = makeMachineKey();
  const routesMap: Record<string, string> = {};
  for (let i = 0; i < ROUTE_COUNT; i += 1) routesMap[`route-${i}`] = "m1";
  const directory = makeDirectory({ "key-1": { machine: "m1", publicKey: key.publicKey } });
  const routes = makeRoutes(routesMap);
  const vendor = makeFalseVendor(20);
  const messages = makeMessages();

  const ports: Record<"a" | "b", number> = { a: 0, b: 0 };
  const current: Record<"a" | "b", Awaited<ReturnType<typeof startRelay>> | null> = {
    a: null,
    b: null,
  };
  for (const name of ["a", "b"] as const) {
    const relay = await startRelay({ copy: name, port: 0, directory, routes, vendor });
    ports[name] = relay.port;
    current[name] = relay;
    cleanups.push(() => relay.close());
  }

  const dir = mkdtempSync(join(tmpdir(), "relay-two-copies-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const inbox = await Inbox.open(dir);

  const startedCount = new Map<string, number>();
  const askedOrder = new Map<string, string[]>();
  const processing = new Set<string>();
  const errors: string[] = [];
  let opsDone = 0;

  let client: RelayClient;
  const drainRoute = (route: string): void => {
    if (processing.has(route)) return;
    processing.add(route);
    void (async () => {
      try {
        for (;;) {
          const event = inbox.next(route) as Record<string, unknown> | null;
          if (!event) break;
          await inbox.started(event as never);
          const id = String(event.id);
          startedCount.set(id, (startedCount.get(id) ?? 0) + 1);
          const asked = askedOrder.get(route) ?? [];
          asked.push(String(event.vendor_id));
          askedOrder.set(route, asked);
          await client.op(route, "send", { vendor_id: event.vendor_id, id: event.id });
          opsDone += 1;
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      } finally {
        processing.delete(route);
        if (inbox.next(route)) drainRoute(route);
      }
    })();
  };

  client = new RelayClient({
    copies: [
      { name: "a", url: `ws://127.0.0.1:${ports.a}/relay` },
      { name: "b", url: `ws://127.0.0.1:${ports.b}/relay` },
    ],
    keyId: "key-1",
    privateKey: key.privateKey,
    inbox,
    onMessage: (route) => drainRoute(route),
    timings: baseTimings,
  });
  cleanups.push(async () => client.stop());
  await waitFor(() => client.copyConnected().sort().join(",") === "a,b", 3000, "both copies connected");

  let nextMessage = 0;
  const delivered = new Set<string>();
  const deliveryErrors: string[] = [];
  const workers = Array.from({ length: 32 }, async () => {
    for (;;) {
      const index = nextMessage;
      nextMessage += 1;
      if (index >= messages.length) return;
      const message = messages[index]!;
      let acked = false;
      let attempts = 0;
      while (!acked) {
        attempts += 1;
        if (attempts > 400) {
          deliveryErrors.push(`message ${String(message.id)} was never acked`);
          return;
        }
        const name = Math.random() < 0.5 ? "a" : "b";
        const relay = current[name];
        if (!relay) {
          await delay(10);
          continue;
        }
        let result: string;
        try {
          result = await relay.server.deliver(message as never);
        } catch {
          result = "unreachable";
        }
        if (result === "acked") {
          acked = true;
          delivered.add(String(message.id));
        } else {
          await delay(5);
        }
      }
    }
  });

  let restarts = 0;
  const churn = async (): Promise<void> => {
    await delay(40);
    for (let i = 0; i < 12; i += 1) {
      const name: "a" | "b" = i % 2 === 0 ? "a" : "b";
      const relay = current[name];
      current[name] = null;
      if (relay) {
        if (mode === "drain") await relay.server.drain();
        await relay.close();
      }
      const fresh = await startRelay({ copy: name, port: ports[name], directory, routes, vendor });
      current[name] = fresh;
      cleanups.push(() => fresh.close());
      restarts += 1;
      await waitFor(() => fresh.server.connected("m1"), 3000, `copy ${name} reconnected after restart`);
      await delay(10);
    }
  };

  const churnPromise = churn();
  await Promise.all(workers);
  await churnPromise;

  await waitFor(
    () =>
      errors.length > 0 ||
      deliveryErrors.length > 0 ||
      (opsDone === messages.length &&
        messages.every((message) => startedCount.get(String(message.id)) === 1) &&
        messages.every((message) => (vendor.counts.get(String(message.vendor_id)) ?? 0) >= 1)),
    12000,
    "all messages answered",
  );

  expect(deliveryErrors).toEqual([]);
  expect(errors).toEqual([]);
  expect(delivered.size).toBe(messages.length);
  expect(restarts).toBeGreaterThanOrEqual(10);

  const notStartedOnce = messages
    .filter((message) => startedCount.get(String(message.id)) !== 1)
    .map((message) => `${String(message.id)}:${startedCount.get(String(message.id)) ?? 0}`);
  expect(notStartedOnce).toEqual([]);
  expect(opsDone).toBe(messages.length);

  if (mode === "drain") {
    const wrongCounts = messages
      .filter((message) => vendor.counts.get(String(message.vendor_id)) !== 1)
      .map((message) => `${String(message.vendor_id)}:${vendor.counts.get(String(message.vendor_id)) ?? 0}`);
    expect(wrongCounts).toEqual([]);
    expect(vendor.received).toHaveLength(messages.length);
  } else {
    const missing = messages
      .filter((message) => (vendor.counts.get(String(message.vendor_id)) ?? 0) < 1)
      .map((message) => String(message.vendor_id));
    expect(missing).toEqual([]);
  }

  const receivedByRoute = new Map<string, string[]>();
  for (const entry of vendor.received) {
    const list = receivedByRoute.get(entry.route) ?? [];
    list.push(entry.vendorId);
    receivedByRoute.set(entry.route, list);
  }
  for (let i = 0; i < ROUTE_COUNT; i += 1) {
    const route = `route-${i}`;
    const asked = askedOrder.get(route) ?? [];
    const received = receivedByRoute.get(route) ?? [];
    expect(asked).toHaveLength(MESSAGE_COUNT / ROUTE_COUNT);
    if (mode === "drain") {
      expect(received).toEqual(asked);
    } else {
      const collapsed = received.filter((vendorId, index) => index === 0 || received[index - 1] !== vendorId);
      expect(collapsed).toEqual(asked);
    }
  }

  expect(Date.now() - startedAt).toBeLessThan(25000);
}

describe("two relay copies and one box", () => {
  it("loses no message and starts each once while the copies are destroyed and restarted one at a time", async () => {
    await runTwoCopies("destroy");
  }, 25000);

  it("delivers every answer exactly once while the copies are drained and restarted one at a time", async () => {
    await runTwoCopies("drain");
  }, 25000);
});
