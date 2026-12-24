// The bridge's relay link: reads key.pem and relay.json and keeps one client.

import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino, { type Logger } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RunBridgeHandle, runBridge } from "../bridge.js";
import type { ChatAdapter } from "../chat-adapter.js";
import type { BridgeConfig } from "../config.js";
import { RelayClient } from "./client.js";
import { makeMachineKey } from "./handshake.js";
import { type RelayLink, startRelayLink } from "./link.js";
import { RelayServer } from "./server.js";

const POLL_MS = 25;

const baseTimings = {
  handshakeMs: 500,
  pingMs: 5000,
  ackMs: 500,
  drainMs: 200,
  opMemoryMs: 60000,
  reconnectMinMs: 10,
  reconnectMaxMs: 40,
  stableMs: 50,
  sameCopyMs: 100,
};

const fsProbe = vi.hoisted(() => ({
  slowPaths: new Set<string>(),
  delayMs: 0,
  active: 0,
  maxActive: 0,
  reads: 0,
}));

const logCapture = vi.hoisted(() => ({ chunks: [] as string[] }));

vi.mock("../logger.js", async () => {
  const { default: pino } = await import("pino");
  return {
    makeLogger(name: string) {
      return pino(
        { name, level: "trace" },
        {
          write(chunk: string) {
            logCapture.chunks.push(chunk);
          },
        },
      );
    },
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((path: string | URL | Buffer, ...rest: unknown[]) => {
    if (!fsProbe.slowPaths.has(String(path))) {
      return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
    }
    fsProbe.active += 1;
    fsProbe.maxActive = Math.max(fsProbe.maxActive, fsProbe.active);
    fsProbe.reads += 1;
    try {
      const end = Date.now() + fsProbe.delayMs;
      while (Date.now() < end) {
        // A synchronous read must finish before the next poll can run.
      }
      return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
    } finally {
      fsProbe.active -= 1;
    }
  }) as typeof actual.readFileSync;
  const promises = {
    ...actual.promises,
    readFile: (async (path: string | URL | Buffer, ...rest: unknown[]) => {
      if (!fsProbe.slowPaths.has(String(path))) {
        return (actual.promises.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
      }
      fsProbe.active += 1;
      fsProbe.maxActive = Math.max(fsProbe.maxActive, fsProbe.active);
      fsProbe.reads += 1;
      try {
        await new Promise<void>((resolve) => setTimeout(resolve, fsProbe.delayMs));
        return await (actual.promises.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
      } finally {
        fsProbe.active -= 1;
      }
    }) as typeof actual.promises.readFile,
  };
  const wrapped = { ...actual, readFileSync, promises };
  return { ...wrapped, default: wrapped };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = (async (path: string | URL | Buffer, ...rest: unknown[]) => {
    if (!fsProbe.slowPaths.has(String(path))) {
      return (actual.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    }
    fsProbe.active += 1;
    fsProbe.maxActive = Math.max(fsProbe.maxActive, fsProbe.active);
    fsProbe.reads += 1;
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, fsProbe.delayMs));
      return await (actual.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    } finally {
      fsProbe.active -= 1;
    }
  }) as typeof actual.readFile;
  const wrapped = { ...actual, readFile };
  return { ...wrapped, default: wrapped };
});

const links: RelayLink[] = [];
const relays: Array<{ close(): Promise<void> }> = [];
const dirs: string[] = [];
const handles: RunBridgeHandle[] = [];

afterEach(async () => {
  while (handles.length > 0)
    await handles
      .pop()!
      .shutdown()
      .catch(() => {});
  while (links.length > 0)
    await links
      .pop()!
      .stop()
      .catch(() => {});
  while (relays.length > 0)
    await relays
      .pop()!
      .close()
      .catch(() => {});
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  vi.unstubAllEnvs();
  fsProbe.slowPaths.clear();
  fsProbe.delayMs = 0;
  fsProbe.active = 0;
  fsProbe.maxActive = 0;
  fsProbe.reads = 0;
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 3000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(5);
  }
}

async function waitForAsync(condition: () => Promise<boolean>, timeoutMs = 3000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(10);
  }
}

async function stays(condition: () => boolean, durationMs: number): Promise<boolean> {
  const deadline = Date.now() + durationMs;
  while (Date.now() < deadline) {
    if (condition()) return false;
    await delay(5);
  }
  return true;
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeAtomic(dir: string, name: string, content: string | Buffer): void {
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${name}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`);
  writeFileSync(tmp, content);
  renameSync(tmp, join(dir, name));
}

function keyIdOf(key: { publicKey: KeyObject }): string {
  const spki = key.publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256")
    .update(spki.subarray(spki.length - 32))
    .digest("hex")
    .slice(0, 16);
}

function privatePem(key: { privateKey: KeyObject }): string {
  return key.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

function relayConfig(keyId: string, copies: Array<{ name: string; url: string }>): string {
  return JSON.stringify({ key_id: keyId, copies });
}

function makeDirectory(entries: Record<string, { machine: string; publicKey: KeyObject }>) {
  return {
    async publicKey(keyId: string) {
      const entry = entries[keyId];
      return entry ? { machine: entry.machine, publicKey: entry.publicKey } : null;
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
  directory: ReturnType<typeof makeDirectory>;
  routes?: ReturnType<typeof makeRoutes>;
  log?: Logger;
}) {
  const httpServer = createServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  const server = new RelayServer({
    copy: options.copy ?? "a",
    directory: options.directory,
    routes: options.routes ?? makeRoutes({ r1: "m1" }),
    vendor: {
      async perform() {
        return { ok: true };
      },
    },
    timings: baseTimings,
    ...(options.log ? { log: options.log } : {}),
  });
  server.attach(httpServer, "/relay");
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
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

function startLink(options: {
  dir: string;
  stateDir: string;
  pollMs?: number;
  log?: Logger;
  onMessage?: (route: string) => unknown;
}): RelayLink {
  const link = startRelayLink({
    dir: options.dir,
    stateDir: options.stateDir,
    pollMs: options.pollMs ?? POLL_MS,
    timings: baseTimings,
    ...(options.log ? { log: options.log } : {}),
    ...(options.onMessage ? { onMessage: options.onMessage } : {}),
  });
  links.push(link);
  return link;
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
    lines(): string[] {
      return chunks
        .join("")
        .split("\n")
        .filter((line) => line.length > 0);
    },
  };
}

function instrumentTimers() {
  const originalSetTimeout = globalThis.setTimeout;
  const originalSetInterval = globalThis.setInterval;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalClearInterval = globalThis.clearInterval;
  const entries: Array<{ handle: NodeJS.Timeout; delay: number; cleared: boolean }> = [];
  const ticks = new Map<number, number>();
  const wrap = (kind: "timeout" | "interval") => {
    return (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const delayMs = Number(ms ?? 0);
      const wrapped = (...cbArgs: unknown[]) => {
        ticks.set(delayMs, (ticks.get(delayMs) ?? 0) + 1);
        return fn(...cbArgs);
      };
      const handle =
        kind === "timeout"
          ? originalSetTimeout(wrapped as never, ms, ...args)
          : originalSetInterval(wrapped as never, ms, ...args);
      entries.push({ handle: handle as unknown as NodeJS.Timeout, delay: delayMs, cleared: false });
      return handle;
    };
  };
  globalThis.setTimeout = wrap("timeout") as unknown as typeof setTimeout;
  globalThis.setInterval = wrap("interval") as unknown as typeof setInterval;
  globalThis.clearTimeout = ((handle: unknown) => {
    const entry = entries.find((item) => item.handle === handle);
    if (entry) entry.cleared = true;
    return originalClearTimeout(handle as never);
  }) as typeof clearTimeout;
  globalThis.clearInterval = ((handle: unknown) => {
    const entry = entries.find((item) => item.handle === handle);
    if (entry) entry.cleared = true;
    return originalClearInterval(handle as never);
  }) as typeof clearInterval;
  return {
    ticks(delayMs: number) {
      return ticks.get(delayMs) ?? 0;
    },
    entriesFor(delayMs: number) {
      return entries.filter((entry) => entry.delay === delayMs);
    },
    restore() {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.setInterval = originalSetInterval;
      globalThis.clearTimeout = originalClearTimeout;
      globalThis.clearInterval = originalClearInterval;
    },
  };
}

function event(id: string, vendorId: string): Record<string, unknown> {
  return {
    t: "event",
    id,
    channel: "telegram",
    route: "r1",
    vendor_id: vendorId,
    order: "1",
    sent_at: 1700000000000,
    payload: { text: "hello" },
  };
}

function makeBridgeConfig(): BridgeConfig {
  return {
    agents: [
      {
        id: "solo",
        channel: "discord",
        cwd: "/home/agent/cerase/workspace",
        mode: "cerase",
        bot_token: "tok",
        allowed_users: ["111"],
        spawn: { command: "true", args: [] },
      },
    ],
    session: { idle_timeout_minutes: 60, max_concurrent: 16 },
  };
}

function makeFakeAdapter(agent: { id: string }): ChatAdapter {
  return {
    agentId: agent.id,
    async start() {},
    async stop() {},
    makeSendTarget() {
      return async () => ({ ok: true });
    },
  };
}

describe("startRelayLink", () => {
  it("waits for the directory and both files, then opens the inbox once and connects", async () => {
    const base = tempDir("relay-link-late-");
    const dir = join(base, "conf");
    const stateDir = join(base, "state");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    const relay = await startRelay({
      directory: makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } }),
    });
    relays.push(relay);
    const routes: string[] = [];
    const link = startLink({
      dir,
      stateDir,
      onMessage: (route) => {
        routes.push(route);
      },
    });
    expect(link.client()).toBeNull();
    expect(link.status().configured).toBe(false);

    writeAtomic(dir, "key.pem", privatePem(key));
    writeAtomic(dir, "relay.json", relayConfig(keyId, [{ name: "a", url: relay.url }]));
    await waitFor(() => relay.server.connected("m1"), 3000, "relay connected");
    await waitFor(() => link.status().copies.every((copy) => copy.connected), 3000, "link connected");
    expect(link.status()).toEqual({ configured: true, copies: [{ name: "a", connected: true }] });
    expect(link.client()).toBeInstanceOf(RelayClient);
    const inboxFile = join(stateDir, "relay", "inbox.jsonl");
    expect(existsSync(inboxFile)).toBe(true);

    expect(await relay.server.deliver(event("late-1", "v1") as never)).toBe("acked");
    await waitFor(() => routes.includes("r1"), 3000, "onMessage");
    expect(readFileSync(inboxFile, "utf8")).toContain("late-1");
  });

  it("does nothing while the file contents are unchanged", async () => {
    const timers = instrumentTimers();
    try {
      const base = tempDir("relay-link-unchanged-");
      const dir = join(base, "conf");
      const stateDir = join(base, "state");
      const key = makeMachineKey();
      const keyId = keyIdOf(key);
      const relay = await startRelay({
        directory: makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } }),
      });
      relays.push(relay);
      const keyPem = privatePem(key);
      const relayJson = relayConfig(keyId, [{ name: "a", url: relay.url }]);
      const link = startLink({ dir, stateDir });
      writeAtomic(dir, "key.pem", keyPem);
      writeAtomic(dir, "relay.json", relayJson);
      await waitFor(() => relay.server.connected("m1"), 3000, "connected");
      const first = link.client();
      const before = timers.ticks(POLL_MS);
      writeAtomic(dir, "relay.json", relayJson);
      await waitFor(() => timers.ticks(POLL_MS) >= before + 3, 3000, "three polls");
      expect(link.client()).toBe(first);
      await waitFor(() => link.status().copies.every((copy) => copy.connected), 3000, "link connected");
      expect(link.status().copies).toEqual([{ name: "a", connected: true }]);
    } finally {
      timers.restore();
    }
  });

  it("connects both copies and reports one down when it goes away", async () => {
    const base = tempDir("relay-link-copies-");
    const dir = join(base, "conf");
    const stateDir = join(base, "state");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    const directory = makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } });
    const copyA = await startRelay({ copy: "a", directory });
    const copyB = await startRelay({ copy: "b", directory });
    relays.push(copyA, copyB);
    writeAtomic(dir, "key.pem", privatePem(key));
    writeAtomic(
      dir,
      "relay.json",
      relayConfig(keyId, [
        { name: "a", url: copyA.url },
        { name: "b", url: copyB.url },
      ]),
    );
    const link = startLink({ dir, stateDir });
    await waitFor(
      () => link.status().copies.length === 2 && link.status().copies.every((copy) => copy.connected),
      3000,
      "both connected",
    );
    expect(link.status()).toEqual({
      configured: true,
      copies: [
        { name: "a", connected: true },
        { name: "b", connected: true },
      ],
    });
    await copyB.close();
    await waitFor(() => link.status().copies.some((copy) => copy.name === "b" && !copy.connected), 3000, "copy b down");
    expect(link.status().copies).toEqual([
      { name: "a", connected: true },
      { name: "b", connected: false },
    ]);
    expect(copyA.server.connected("m1")).toBe(true);
  });

  it("replaces the client on relay.json change and keeps the same inbox", async () => {
    const base = tempDir("relay-link-relay-json-");
    const dir = join(base, "conf");
    const stateDir = join(base, "state");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    const directory = makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } });
    const relayOne = await startRelay({ copy: "a", directory });
    const relayTwo = await startRelay({ copy: "a", directory });
    relays.push(relayOne, relayTwo);
    writeAtomic(dir, "key.pem", privatePem(key));
    writeAtomic(dir, "relay.json", relayConfig(keyId, [{ name: "a", url: relayOne.url }]));
    const routes: string[] = [];
    const link = startLink({
      dir,
      stateDir,
      onMessage: (route) => {
        routes.push(route);
      },
    });
    await waitFor(() => relayOne.server.connected("m1"), 3000, "first relay connected");
    const first = link.client();
    const inboxFile = join(stateDir, "relay", "inbox.jsonl");
    expect(await relayOne.server.deliver(event("replace-1", "v1") as never)).toBe("acked");
    await waitFor(
      () => existsSync(inboxFile) && readFileSync(inboxFile, "utf8").includes("replace-1"),
      3000,
      "event one",
    );

    writeAtomic(dir, "relay.json", relayConfig(keyId, [{ name: "a", url: relayTwo.url }]));
    await waitFor(() => relayTwo.server.connected("m1"), 3000, "second relay connected");
    await waitFor(() => !relayOne.server.connected("m1"), 3000, "first relay disconnected");
    expect(link.client()).not.toBe(first);
    await waitFor(() => link.status().copies.every((copy) => copy.connected), 3000, "link connected");
    expect(link.status()).toEqual({ configured: true, copies: [{ name: "a", connected: true }] });
    expect(await relayTwo.server.deliver(event("replace-2", "v2") as never)).toBe("acked");
    await waitFor(() => readFileSync(inboxFile, "utf8").includes("replace-2"), 3000, "event two");
    const content = readFileSync(inboxFile, "utf8");
    expect(content).toContain("replace-1");
    expect(content).toContain("replace-2");
    expect(routes.filter((route) => route === "r1").length).toBeGreaterThanOrEqual(2);
  });

  it("replaces the client when key.pem and its key_id change, on the same inbox", async () => {
    const base = tempDir("relay-link-key-change-");
    const dir = join(base, "conf");
    const stateDir = join(base, "state");
    const keyOne = makeMachineKey();
    const keyTwo = makeMachineKey();
    const idOne = keyIdOf(keyOne);
    const idTwo = keyIdOf(keyTwo);
    const relayOne = await startRelay({
      copy: "a",
      directory: makeDirectory({ [idOne]: { machine: "m1", publicKey: keyOne.publicKey } }),
    });
    const relayTwo = await startRelay({
      copy: "a",
      directory: makeDirectory({ [idTwo]: { machine: "m1", publicKey: keyTwo.publicKey } }),
    });
    relays.push(relayOne, relayTwo);
    writeAtomic(dir, "key.pem", privatePem(keyOne));
    writeAtomic(dir, "relay.json", relayConfig(idOne, [{ name: "a", url: relayOne.url }]));
    const link = startLink({ dir, stateDir });
    await waitFor(() => relayOne.server.connected("m1"), 3000, "first key connected");
    const first = link.client();
    const inboxFile = join(stateDir, "relay", "inbox.jsonl");
    expect(await relayOne.server.deliver(event("key-1", "v1") as never)).toBe("acked");
    await waitFor(() => existsSync(inboxFile) && readFileSync(inboxFile, "utf8").includes("key-1"), 3000, "event one");

    writeAtomic(dir, "key.pem", privatePem(keyTwo));
    writeAtomic(dir, "relay.json", relayConfig(idTwo, [{ name: "a", url: relayTwo.url }]));
    await waitFor(() => relayTwo.server.connected("m1"), 3000, "second key connected");
    await waitFor(() => !relayOne.server.connected("m1"), 3000, "first key disconnected");
    expect(link.client()).not.toBe(first);
    expect(await relayTwo.server.deliver(event("key-2", "v2") as never)).toBe("acked");
    await waitFor(() => readFileSync(inboxFile, "utf8").includes("key-2"), 3000, "event two");
    const content = readFileSync(inboxFile, "utf8");
    expect(content).toContain("key-1");
    expect(content).toContain("key-2");
  });

  it("stops the client and reports unconfigured when either file is gone", async () => {
    const base = tempDir("relay-link-gone-");
    const dir = join(base, "conf");
    const stateDir = join(base, "state");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    const relay = await startRelay({
      directory: makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } }),
    });
    relays.push(relay);
    writeAtomic(dir, "key.pem", privatePem(key));
    writeAtomic(dir, "relay.json", relayConfig(keyId, [{ name: "a", url: relay.url }]));
    const link = startLink({ dir, stateDir });
    await waitFor(() => relay.server.connected("m1"), 3000, "connected");

    unlinkSync(join(dir, "relay.json"));
    await waitFor(() => !link.status().configured && link.client() === null, 3000, "relay.json gone");
    await waitFor(() => !relay.server.connected("m1"), 3000, "disconnected after relay.json gone");

    writeAtomic(dir, "relay.json", relayConfig(keyId, [{ name: "a", url: relay.url }]));
    await waitFor(() => relay.server.connected("m1"), 3000, "connected again");

    unlinkSync(join(dir, "key.pem"));
    await waitFor(() => !link.status().configured && link.client() === null, 3000, "key.pem gone");
    await waitFor(() => !relay.server.connected("m1"), 3000, "disconnected after key.pem gone");
  });

  it("keeps a running client when a malformed file replaces a valid one", async () => {
    const base = tempDir("relay-link-keep-");
    const dir = join(base, "conf");
    const stateDir = join(base, "state");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    const directory = makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } });
    const relayOne = await startRelay({ copy: "a", directory });
    const relayTwo = await startRelay({ copy: "a", directory });
    relays.push(relayOne, relayTwo);
    const keyPem = privatePem(key);
    const validJson = relayConfig(keyId, [{ name: "a", url: relayOne.url }]);
    writeAtomic(dir, "key.pem", keyPem);
    writeAtomic(dir, "relay.json", validJson);
    const logs = captureLogs();
    const link = startLink({ dir, stateDir, log: logs.log });
    await waitFor(() => relayOne.server.connected("m1"), 3000, "connected");
    const first = link.client();
    const planted = "PLANTED_RELAY_SECRET_5f";
    writeAtomic(dir, "relay.json", `{"key_id":"${planted}",`);
    await waitFor(() => logs.lines().some((line) => line.includes("relay.json")), 3000, "malformed relay.json logged");
    expect(link.client()).toBe(first);
    expect(link.status().configured).toBe(true);
    await waitFor(() => link.status().copies.every((copy) => copy.connected), 3000, "link connected");
    expect(link.status().copies).toEqual([{ name: "a", connected: true }]);
    expect(relayOne.server.connected("m1")).toBe(true);

    const ecKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const ecPem = privatePem(ecKey);
    writeAtomic(dir, "relay.json", validJson);
    writeAtomic(dir, "key.pem", ecPem);
    await waitFor(() => logs.lines().some((line) => line.includes("key.pem")), 3000, "malformed key.pem logged");
    expect(link.client()).toBe(first);
    await waitFor(() => link.status().copies.every((copy) => copy.connected), 3000, "link connected");
    expect(link.status().copies).toEqual([{ name: "a", connected: true }]);
    expect(relayOne.server.connected("m1")).toBe(true);
    for (const line of logs.lines()) expect(line).not.toContain(planted);

    writeAtomic(dir, "key.pem", keyPem);
    writeAtomic(dir, "relay.json", relayConfig(keyId, [{ name: "a", url: relayTwo.url }]));
    await waitFor(() => relayTwo.server.connected("m1"), 3000, "valid replacement connected");
    await waitFor(() => !relayOne.server.connected("m1"), 3000, "old client stopped");
    expect(link.client()).not.toBe(first);
  });

  it("refuses each malformed relay.json or key.pem, names the file and reason, and starts no client", async () => {
    const base = tempDir("relay-link-malformed-");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    const otherKey = makeMachineKey();
    const otherId = keyIdOf(otherKey);
    const relay = await startRelay({
      directory: makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } }),
    });
    relays.push(relay);
    const ecPem = privatePem(generateKeyPairSync("ec", { namedCurve: "P-256" }));
    const cases: Array<{
      label: string;
      keyPem?: string;
      relayJson: string;
      file: RegExp;
      reason: RegExp;
      planted?: string;
    }> = [
      {
        label: "not JSON",
        relayJson: '{"key_id":"PLANTED_RELAY_CONTENT_9f",',
        file: /relay\.json/,
        reason: /json/i,
        planted: "PLANTED_RELAY_CONTENT_9f",
      },
      {
        label: "half-written",
        relayJson: `{"key_id":"${keyId}","copies":[{"name":"a","url":"ws://127.0.0.1:1/relay"`,
        file: /relay\.json/,
        reason: /json/i,
      },
      {
        label: "short key_id",
        relayJson: relayConfig("abc", [{ name: "a", url: relay.url }]),
        file: /relay\.json/,
        reason: /key_id/i,
      },
      {
        label: "non-hex key_id",
        relayJson: relayConfig("zzzzzzzzzzzzzzzz", [{ name: "a", url: relay.url }]),
        file: /relay\.json/,
        reason: /key_id/i,
      },
      {
        label: "long key_id",
        relayJson: relayConfig(`${keyId}0`, [{ name: "a", url: relay.url }]),
        file: /relay\.json/,
        reason: /key_id/i,
      },
      {
        label: "no copies",
        relayJson: relayConfig(keyId, []),
        file: /relay\.json/,
        reason: /copies|copy/i,
      },
      {
        label: "copies not an array",
        relayJson: JSON.stringify({ key_id: keyId, copies: "nope" }),
        file: /relay\.json/,
        reason: /copies|copy/i,
      },
      {
        label: "five copies",
        relayJson: relayConfig(
          keyId,
          ["a", "b", "c", "d", "e"].map((name) => ({ name, url: relay.url })),
        ),
        file: /relay\.json/,
        reason: /copies|copy/i,
      },
      {
        label: "empty name",
        relayJson: relayConfig(keyId, [{ name: "", url: relay.url }]),
        file: /relay\.json/,
        reason: /name|copies|copy/i,
      },
      {
        label: "duplicate names",
        relayJson: relayConfig(keyId, [
          { name: "a", url: relay.url },
          { name: "a", url: relay.url },
        ]),
        file: /relay\.json/,
        reason: /name|duplicate|copies|copy/i,
      },
      {
        label: "http url",
        relayJson: relayConfig(keyId, [{ name: "a", url: "http://127.0.0.1:1/relay" }]),
        file: /relay\.json/,
        reason: /url|ws|copies|copy/i,
      },
      {
        label: "not an Ed25519 key",
        keyPem: ecPem,
        relayJson: relayConfig(keyId, [{ name: "a", url: relay.url }]),
        file: /key\.pem/,
        reason: /ed25519/i,
      },
      {
        label: "garbage key",
        keyPem: "PLANTED_KEY_CONTENT",
        relayJson: relayConfig(keyId, [{ name: "a", url: relay.url }]),
        file: /key\.pem/,
        reason: /invalid|parse|malformed|not a|could not|bad/i,
        planted: "PLANTED_KEY_CONTENT",
      },
      {
        label: "key_id of another key",
        relayJson: relayConfig(otherId, [{ name: "a", url: relay.url }]),
        file: /relay\.json|key\.pem/,
        reason: /key_id/i,
      },
    ];

    for (const [index, testCase] of cases.entries()) {
      const caseBase = join(base, `case-${index}`);
      const dir = join(caseBase, "conf");
      const stateDir = join(caseBase, "state");
      const logs = captureLogs();
      const link = startRelayLink({
        dir,
        stateDir,
        pollMs: POLL_MS,
        timings: baseTimings,
        log: logs.log,
      });
      try {
        writeAtomic(dir, "key.pem", testCase.keyPem ?? privatePem(key));
        writeAtomic(dir, "relay.json", testCase.relayJson);
        await waitFor(() => logs.lines().some((line) => testCase.file.test(line)), 3000, testCase.label);
        const line = logs.lines().find((item) => testCase.file.test(item))!;
        expect(line).toMatch(testCase.reason);
        expect(link.client()).toBeNull();
        expect(link.status().configured).toBe(false);
        if (testCase.planted) {
          for (const logged of logs.lines()) expect(logged).not.toContain(testCase.planted);
        }
      } finally {
        await link.stop();
      }
    }

    const goodBase = join(base, "valid");
    const dir = join(goodBase, "conf");
    const stateDir = join(goodBase, "state");
    writeAtomic(dir, "key.pem", privatePem(key));
    writeAtomic(dir, "relay.json", relayConfig(keyId, [{ name: "a", url: relay.url }]));
    const link = startLink({ dir, stateDir });
    await waitFor(() => relay.server.connected("m1"), 3000, "next valid content starts the client");
    expect(link.client()).toBeInstanceOf(RelayClient);
  });

  it("logs a malformed content once per distinct content and starts on the next valid content", async () => {
    const timers = instrumentTimers();
    try {
      const base = tempDir("relay-link-log-once-");
      const dir = join(base, "conf");
      const stateDir = join(base, "state");
      const key = makeMachineKey();
      const keyId = keyIdOf(key);
      const relay = await startRelay({
        directory: makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } }),
      });
      relays.push(relay);
      const logs = captureLogs();
      const link = startLink({ dir, stateDir, log: logs.log });
      writeAtomic(dir, "key.pem", privatePem(key));
      const firstBad = '{"key_id":"PLANTED_RELAY_CONTENT_7c",';
      writeAtomic(dir, "relay.json", firstBad);
      await waitFor(() => logs.lines().some((line) => line.includes("relay.json")), 3000, "first malformed logged");
      const firstCount = logs.lines().filter((line) => line.includes("relay.json")).length;
      const beforeSame = timers.ticks(POLL_MS);
      await waitFor(() => timers.ticks(POLL_MS) >= beforeSame + 3, 3000, "polls after first malformed");
      expect(logs.lines().filter((line) => line.includes("relay.json")).length).toBe(firstCount);

      writeAtomic(dir, "relay.json", firstBad);
      const beforeRewrite = timers.ticks(POLL_MS);
      await waitFor(() => timers.ticks(POLL_MS) >= beforeRewrite + 3, 3000, "polls after same malformed");
      expect(logs.lines().filter((line) => line.includes("relay.json")).length).toBe(firstCount);

      const secondBad = relayConfig("zzzzzzzzzzzzzzzz", [{ name: "a", url: relay.url }]);
      writeAtomic(dir, "relay.json", secondBad);
      await waitFor(
        () => logs.lines().filter((line) => line.includes("relay.json")).length > firstCount,
        3000,
        "second malformed logged",
      );
      expect(link.client()).toBeNull();
      for (const line of logs.lines()) expect(line).not.toContain("PLANTED_RELAY_CONTENT_7c");

      writeAtomic(dir, "relay.json", relayConfig(keyId, [{ name: "a", url: relay.url }]));
      await waitFor(() => relay.server.connected("m1"), 3000, "connected on valid content");
      await waitFor(() => link.status().copies.every((copy) => copy.connected), 3000, "link connected");
      expect(link.status()).toEqual({ configured: true, copies: [{ name: "a", connected: true }] });
    } finally {
      timers.restore();
    }
  });

  it("logs an unreadable file without a client and starts on the next valid content", async () => {
    const base = tempDir("relay-link-unreadable-");
    const dir = join(base, "conf");
    const stateDir = join(base, "state");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    const relay = await startRelay({
      directory: makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } }),
    });
    relays.push(relay);
    mkdirSync(dir, { recursive: true });
    writeAtomic(dir, "key.pem", privatePem(key));
    mkdirSync(join(dir, "relay.json"));
    const logs = captureLogs();
    const link = startLink({ dir, stateDir, log: logs.log });
    await waitFor(() => logs.lines().some((line) => line.includes("relay.json")), 3000, "unreadable logged");
    const line = logs.lines().find((item) => item.includes("relay.json"))!;
    expect(line).toMatch(/read|EISDIR|directory|unreadable|open/i);
    expect(link.client()).toBeNull();
    expect(link.status().configured).toBe(false);

    rmSync(join(dir, "relay.json"), { recursive: true, force: true });
    writeAtomic(dir, "relay.json", relayConfig(keyId, [{ name: "a", url: relay.url }]));
    await waitFor(() => relay.server.connected("m1"), 3000, "connected after valid");
  });

  it("tries the inbox again when it could not be opened, and says so once", async () => {
    const base = tempDir("relay-link-inbox-");
    const dir = join(base, "conf");
    const stateDir = join(base, "state");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    const relay = await startRelay({
      directory: makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } }),
    });
    relays.push(relay);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "relay"), "not a directory");
    writeAtomic(dir, "key.pem", privatePem(key));
    writeAtomic(dir, "relay.json", relayConfig(keyId, [{ name: "a", url: relay.url }]));
    const logs = captureLogs();
    const link = startLink({ dir, stateDir, log: logs.log });
    const failures = () => logs.lines().filter((line) => line.includes("could not open inbox")).length;
    await waitFor(() => failures() > 0, 3000, "failure logged");
    expect(await stays(() => failures() > 1, POLL_MS * 4)).toBe(true);
    unlinkSync(join(stateDir, "relay"));
    await waitFor(() => relay.server.connected("m1"), 3000, "connected once the inbox opens");
    expect(link.status().configured).toBe(true);
  });

  it("derives the key id from the last 32 bytes of the SPKI DER", async () => {
    const key = makeMachineKey();
    const spki = key.publicKey.export({ type: "spki", format: "der" });
    const expected = createHash("sha256")
      .update(spki.subarray(spki.length - 32))
      .digest("hex")
      .slice(0, 16);
    expect(keyIdOf(key)).toBe(expected);
    const wrong = createHash("sha256").update(spki).digest("hex").slice(0, 16);
    expect(wrong).not.toBe(expected);
    const relay = await startRelay({
      directory: makeDirectory({ [expected]: { machine: "m1", publicKey: key.publicKey } }),
    });
    relays.push(relay);

    const base = tempDir("relay-link-key-id-");
    const dir = join(base, "conf");
    const stateDir = join(base, "state");
    writeAtomic(dir, "key.pem", privatePem(key));
    writeAtomic(dir, "relay.json", relayConfig(expected, [{ name: "a", url: relay.url }]));
    const link = startLink({ dir, stateDir });
    await waitFor(() => relay.server.connected("m1"), 3000, "connected with expected id");
    expect(link.status().configured).toBe(true);

    const wrongBase = tempDir("relay-link-key-id-wrong-");
    const wrongDir = join(wrongBase, "conf");
    const wrongState = join(wrongBase, "state");
    writeAtomic(wrongDir, "key.pem", privatePem(key));
    writeAtomic(wrongDir, "relay.json", relayConfig(wrong, [{ name: "a", url: relay.url }]));
    const logs = captureLogs();
    const wrongLink = startLink({ dir: wrongDir, stateDir: wrongState, log: logs.log });
    await waitFor(() => logs.lines().some((line) => line.includes("relay.json")), 3000, "wrong id rejected");
    expect(wrongLink.client()).toBeNull();
    expect(logs.lines().find((line) => line.includes("relay.json"))).toMatch(/key_id/i);
  });

  it("stops the client, clears the poll and is safe to call twice", async () => {
    const timers = instrumentTimers();
    try {
      const base = tempDir("relay-link-stop-");
      const dir = join(base, "conf");
      const stateDir = join(base, "state");
      const key = makeMachineKey();
      const keyId = keyIdOf(key);
      const relay = await startRelay({
        directory: makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } }),
      });
      relays.push(relay);
      writeAtomic(dir, "key.pem", privatePem(key));
      writeAtomic(dir, "relay.json", relayConfig(keyId, [{ name: "a", url: relay.url }]));
      const logs = captureLogs();
      const link = startLink({ dir, stateDir, log: logs.log });
      await waitFor(() => relay.server.connected("m1"), 3000, "connected");
      expect(timers.entriesFor(POLL_MS).length).toBeGreaterThan(0);

      await link.stop();
      await link.stop();
      expect(link.client()).toBeNull();
      await waitFor(() => !relay.server.connected("m1"), 3000, "disconnected after stop");

      const logCount = logs.lines().length;
      const timerCount = timers.entriesFor(POLL_MS).length;
      const tickCount = timers.ticks(POLL_MS);
      writeAtomic(dir, "relay.json", '{"key_id":"AFTER_STOP_CONTENT",');
      expect(
        await stays(
          () =>
            logs.lines().length > logCount ||
            timers.entriesFor(POLL_MS).length > timerCount ||
            timers.ticks(POLL_MS) > tickCount,
          POLL_MS * 3,
        ),
      ).toBe(true);
      expect(link.client()).toBeNull();
    } finally {
      timers.restore();
    }
  });

  it("stops a start that is under way so no client survives", async () => {
    const base = tempDir("relay-link-stop-start-");
    const dir = join(base, "conf");
    const stateDir = join(base, "state");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    const relay = await startRelay({
      directory: makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } }),
    });
    relays.push(relay);
    writeAtomic(dir, "key.pem", privatePem(key));
    writeAtomic(dir, "relay.json", relayConfig(keyId, [{ name: "a", url: relay.url }]));
    const logs = captureLogs();
    const link = startRelayLink({
      dir,
      stateDir,
      pollMs: POLL_MS,
      timings: baseTimings,
      log: logs.log,
    });
    const stopping = link.stop();
    await stopping;
    const deadline = Date.now() + 150;
    while (Date.now() < deadline && link.client() === null) await delay(5);
    expect(link.client()).toBeNull();
    expect(relay.server.connected("m1")).toBe(false);
    await link.stop();
  });

  it("unrefs the poll timer", async () => {
    const timers = instrumentTimers();
    try {
      const base = tempDir("relay-link-unref-");
      const dir = join(base, "conf");
      const stateDir = join(base, "state");
      const link = startLink({ dir, stateDir });
      await waitFor(() => timers.entriesFor(POLL_MS).length > 0, 3000, "poll timer");
      const entries = timers.entriesFor(POLL_MS);
      expect(entries.length).toBeGreaterThan(0);
      for (const entry of entries) expect(entry.handle.hasRef()).toBe(false);
      await link.stop();
    } finally {
      timers.restore();
    }
  });

  it("never overlaps two polls", async () => {
    const base = tempDir("relay-link-overlap-");
    const dir = join(base, "conf");
    const stateDir = join(base, "state");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    writeAtomic(dir, "key.pem", privatePem(key));
    writeAtomic(dir, "relay.json", `{"key_id":"${keyId}","copies":`);
    fsProbe.slowPaths.add(join(dir, "relay.json"));
    fsProbe.delayMs = 30;
    fsProbe.active = 0;
    fsProbe.maxActive = 0;
    fsProbe.reads = 0;
    const logs = captureLogs();
    startLink({ dir, stateDir, pollMs: 10, log: logs.log });
    try {
      await waitFor(() => fsProbe.reads >= 4, 3000, "four slow reads");
      expect(fsProbe.maxActive).toBe(1);
    } finally {
      fsProbe.slowPaths.clear();
      fsProbe.delayMs = 0;
    }
  });
});

describe("runBridge relay link", () => {
  const SECRET = "relay-bridge-secret";

  function stubBridgeEnv(extra: Record<string, string>): void {
    vi.stubEnv("CERASE_ACP_INTERNAL_SECRET", SECRET);
    vi.stubEnv("CERASE_ACP_INTERNAL_PORT", "0");
    vi.stubEnv("CERASE_ACP_STOP_DRAIN_MS", "0");
    for (const [name, value] of Object.entries(extra)) vi.stubEnv(name, value);
  }

  it("starts the link when a state directory is configured, reports it and stops it on shutdown", async () => {
    const base = tempDir("relay-bridge-start-");
    const stateDir = join(base, "state");
    const relayDir = join(base, "relay-conf");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    const relay = await startRelay({
      directory: makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } }),
    });
    relays.push(relay);
    writeAtomic(relayDir, "key.pem", privatePem(key));
    writeAtomic(relayDir, "relay.json", relayConfig(keyId, [{ name: "a", url: relay.url }]));
    stubBridgeEnv({ CERASE_ACP_STATE_DIR: stateDir, CERASE_RELAY_DIR: relayDir });

    const handle = await runBridge({
      config: makeBridgeConfig(),
      bridgeE2eTest: false,
      createAdapter: async (agent) => makeFakeAdapter(agent),
    });
    handles.push(handle);
    expect(handle.internalUrl).toBeDefined();
    await waitFor(() => relay.server.connected("m1"), 5000, "bridge relay connected");
    let relayBlock: unknown;
    await waitForAsync(
      async () => {
        const response = await fetch(`${handle.internalUrl}/internal/status`, {
          headers: { authorization: `Bearer ${SECRET}` },
        });
        if (response.status !== 200) return false;
        const body = (await response.json()) as { relay?: unknown };
        relayBlock = body.relay;
        return (
          JSON.stringify(body.relay) === JSON.stringify({ configured: true, copies: [{ name: "a", connected: true }] })
        );
      },
      5000,
      "relay block on status",
    );
    expect(relayBlock).toEqual({ configured: true, copies: [{ name: "a", connected: true }] });

    await handle.shutdown();
    handles.pop();
    await waitFor(() => !relay.server.connected("m1"), 5000, "relay disconnected after shutdown");
  });

  it("starts no link without a state directory", async () => {
    const base = tempDir("relay-bridge-no-state-");
    const relayDir = join(base, "relay-conf");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    const relay = await startRelay({
      directory: makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } }),
    });
    relays.push(relay);
    writeAtomic(relayDir, "key.pem", privatePem(key));
    writeAtomic(relayDir, "relay.json", relayConfig(keyId, [{ name: "a", url: relay.url }]));
    stubBridgeEnv({ CERASE_ACP_STATE_DIR: "", CERASE_RELAY_DIR: relayDir });

    const handle = await runBridge({
      config: makeBridgeConfig(),
      bridgeE2eTest: false,
      createAdapter: async (agent) => makeFakeAdapter(agent),
    });
    handles.push(handle);
    const response = await fetch(`${handle.internalUrl}/internal/status`, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { relay?: unknown };
    expect(body.relay).toEqual({ configured: false, copies: [] });
    expect(relay.server.connected("m1")).toBe(false);
    await handle.shutdown();
    handles.pop();
  });

  it("keeps the bridge up when the relay link cannot open its inbox", async () => {
    const base = tempDir("relay-bridge-failure-");
    const stateDir = join(base, "state");
    const relayDir = join(base, "relay-conf");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "relay"), "not a directory");
    const key = makeMachineKey();
    const keyId = keyIdOf(key);
    const relay = await startRelay({
      directory: makeDirectory({ [keyId]: { machine: "m1", publicKey: key.publicKey } }),
    });
    relays.push(relay);
    writeAtomic(relayDir, "key.pem", privatePem(key));
    writeAtomic(relayDir, "relay.json", relayConfig(keyId, [{ name: "a", url: relay.url }]));
    stubBridgeEnv({ CERASE_ACP_STATE_DIR: stateDir, CERASE_RELAY_DIR: relayDir });
    logCapture.chunks.length = 0;

    const handle = await runBridge({
      config: makeBridgeConfig(),
      bridgeE2eTest: false,
      createAdapter: async (agent) => makeFakeAdapter(agent),
    });
    handles.push(handle);
    expect(handle.internalUrl).toBeDefined();
    await waitFor(
      () => logCapture.chunks.join("").match(/fail|error|could not|unable|inbox/i) !== null,
      3000,
      "failure logged",
    );
    const health = await fetch(`${handle.internalUrl}/healthz`);
    expect(health.status).toBe(200);
    const response = await fetch(`${handle.internalUrl}/internal/status`, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { relay?: unknown };
    expect(body.relay).toBeDefined();
    expect(relay.server.connected("m1")).toBe(false);
    await handle.shutdown();
    handles.pop();
  });
});
