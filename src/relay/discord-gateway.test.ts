// The relay's Discord gateway session: connects, identifies, keeps the
// connection alive, resumes after a cut and hands every dispatch to a callback.

import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type DiscordGatewayOptions, discordGateway } from "./discord-gateway.js";
import { discordWorld, type World } from "./testing/discord-world.js";

const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()!;
    await cleanup();
  }
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => nativeSetTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 2000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(5);
  }
}

function captureLog() {
  const lines: string[] = [];
  const stream = {
    write(chunk: string) {
      lines.push(chunk);
    },
  };
  const log = pino({ level: "trace" }, stream);
  return { log, lines };
}

interface Received {
  type: string;
  data: Record<string, unknown>;
}

function startGateway(world: World, overrides: Partial<DiscordGatewayOptions> = {}) {
  const received: Received[] = [];
  const onDispatch =
    overrides.onDispatch ??
    ((type: string, data: Record<string, unknown>) => {
      received.push({ type, data });
    });
  const gw = discordGateway({
    token: world.token,
    intents: 1,
    onDispatch,
    apiBase: world.apiBase,
    backoffMs: { first: 20, max: 100 },
    random: () => 0.5,
    ...overrides,
  });
  cleanups.push(() => gw.stop());
  return { gw, received };
}

describe("discordGateway", () => {
  it("connects with the bot header, identifies with the intents and properties and hands dispatches to the callback", async () => {
    const world = await discordWorld({ cleanups });
    const { gw, received } = startGateway(world);
    gw.start();
    await waitFor(() => gw.state().status === "ready", 2000, "ready");

    expect(world.identifies).toBe(1);
    expect(world.botCalls).toBe(1);
    expect(world.botRequests[0]?.url).toContain("/gateway/bot");
    expect(world.botRequests[0]?.authorization).toBe(`Bot ${world.token}`);
    expect(world.identifyPayloads[0]).toMatchObject({
      token: world.token,
      intents: 1,
      properties: { os: "linux", browser: "cerase", device: "cerase" },
    });
    expect(gw.state()).toEqual({ status: "ready", reason: null, identifiesToday: 1 });

    world.sendDispatch("MESSAGE_CREATE", { id: "m1", content: "hello" });
    await waitFor(() => received.length === 1, 2000, "dispatch");
    expect(received[0]).toEqual({ type: "MESSAGE_CREATE", data: { id: "m1", content: "hello" } });

    await gw.stop();
    expect(gw.state().status).toBe("stopped");
    await waitFor(() => world.openConnections === 0, 2000, "closed connection");
    expect(world.closeCodes).toContain(1000);
    const connections = world.connections;
    await delay(60);
    expect(world.connections).toBe(connections);
    expect(gw.state().status).toBe("stopped");
  });

  it("heartbeats with the last sequence, answers op 1 at once and resumes when an ack is missing", async () => {
    const world = await discordWorld({ heartbeatIntervalMs: 30, cleanups });
    const { gw } = startGateway(world, { random: () => 0.5 });
    gw.start();
    await waitFor(() => gw.state().status === "ready", 2000, "ready");

    world.sendDispatch("MESSAGE_CREATE", { id: "one" });
    await waitFor(() => world.heartbeats.some((beat) => beat.d === 2), 2000, "heartbeat with sequence");
    expect(world.heartbeatMismatches).toBe(0);

    const before = world.heartbeats.length;
    world.sendOp(1);
    await waitFor(() => world.heartbeats.length > before, 2000, "heartbeat on request");

    world.stopAckingHeartbeats();
    await waitFor(() => world.resumes >= 1, 2000, "resume after missed ack");
    world.startAckingHeartbeats();
    await waitFor(() => gw.state().status === "ready" && world.openConnections === 1, 2000, "ready after resume");
    expect(world.closeCodes).toContain(4000);
  });

  it("resumes at once on op 7 and op 9 true without identifying, and identifies anew after op 9 false", async () => {
    const world = await discordWorld({ cleanups });
    const { gw } = startGateway(world, { backoffMs: { first: 10, max: 50 }, random: () => 0 });
    gw.start();
    await waitFor(() => gw.state().status === "ready", 2000, "ready");

    world.sendOp(7);
    await waitFor(() => world.resumes === 1 && gw.state().status === "ready", 2000, "resumed after op 7");
    expect(world.identifies).toBe(1);
    expect(world.botCalls).toBe(1);
    expect(world.closeCodes).toContain(4000);

    world.sendOp(9, true);
    await waitFor(() => world.resumes === 2 && gw.state().status === "ready", 2000, "resumed after op 9 true");
    expect(world.identifies).toBe(1);
    expect(world.botCalls).toBe(1);

    world.sendOp(9, false);
    await waitFor(() => gw.state().status === "waiting", 2000, "waiting after op 9 false");
    expect(world.identifies).toBe(1);
    await waitFor(() => world.identifies === 2 && gw.state().status === "ready", 2000, "new identify after op 9 false");
    expect(world.resumes).toBe(2);
    expect(world.botCalls).toBe(2);
  });

  it("resumes after a cut with or without a code when a session exists", async () => {
    const world = await discordWorld({ cleanups });
    const { gw } = startGateway(world, { backoffMs: { first: 10, max: 50 }, random: () => 0 });
    gw.start();
    await waitFor(() => gw.state().status === "ready", 2000, "ready");

    world.cut(0, 4001);
    await waitFor(() => world.resumes === 1 && gw.state().status === "ready", 2000, "resumed after 4001");
    expect(world.identifies).toBe(1);
    expect(world.botCalls).toBe(1);

    world.cut(0);
    await waitFor(() => world.resumes === 2 && gw.state().status === "ready", 2000, "resumed after cut");
    expect(world.identifies).toBe(1);
    expect(world.botCalls).toBe(1);
  });

  it("starts a new session after a cut before a session exists", async () => {
    const world = await discordWorld({ cleanups });
    world.setHello(false);
    const { gw } = startGateway(world, { backoffMs: { first: 10, max: 50 }, random: () => 0 });
    gw.start();
    await waitFor(() => world.openConnections === 1, 2000, "connected");
    await delay(10);
    world.cut(0);
    world.setHello(true);
    await waitFor(() => gw.state().status === "ready", 2000, "ready after new session");
    expect(world.identifies).toBe(1);
    expect(world.botCalls).toBe(2);
    expect(world.resumes).toBe(0);
  });

  it("forgets the session and identifies anew on close codes 4007 and 4009", async () => {
    const world = await discordWorld({ cleanups });
    const { gw } = startGateway(world, { backoffMs: { first: 10, max: 50 }, random: () => 0 });
    gw.start();
    await waitFor(() => gw.state().status === "ready", 2000, "ready");

    world.cut(0, 4007);
    await waitFor(() => world.identifies === 2 && gw.state().status === "ready", 2000, "identify after 4007");
    expect(world.resumes).toBe(0);
    expect(world.botCalls).toBe(2);

    world.cut(0, 4009);
    await waitFor(() => world.identifies === 3 && gw.state().status === "ready", 2000, "identify after 4009");
    expect(world.resumes).toBe(0);
    expect(world.botCalls).toBe(3);
  });

  it("refuses close codes 4004, 4010, 4011, 4012, 4013 and 4014 with a reason naming the code and does not retry", async () => {
    for (const code of [4004, 4010, 4011, 4012, 4013, 4014]) {
      const world = await discordWorld({ cleanups });
      const { gw } = startGateway(world, { backoffMs: { first: 10, max: 50 }, random: () => 0 });
      gw.start();
      await waitFor(() => gw.state().status === "ready", 2000, `ready for ${code}`);
      world.cut(0, code);
      await waitFor(() => gw.state().status === "refused", 2000, `refused ${code}`);
      const state = gw.state();
      expect(state.reason).toContain(String(code));
      expect(state.reason).toMatch(/Discord/);
      expect(state.reason).not.toContain(world.token);
      await delay(40);
      expect(gw.state().status).toBe("refused");
      expect(world.botCalls).toBe(1);
      expect(world.identifies).toBe(1);
      expect(world.openConnections).toBe(0);
      await gw.stop();
    }
  });

  it("refuses a 401 from /gateway/bot and retries other failures", async () => {
    const refusedWorld = await discordWorld({ cleanups });
    refusedWorld.failNextBot(401);
    const refused = startGateway(refusedWorld, { backoffMs: { first: 10, max: 50 }, random: () => 0 });
    refused.gw.start();
    await waitFor(() => refused.gw.state().status === "refused", 2000, "refused 401");
    expect(refused.gw.state().reason).toContain("401");
    expect(refused.gw.state().reason).not.toContain(refusedWorld.token);
    await delay(40);
    expect(refusedWorld.botCalls).toBe(1);
    expect(refusedWorld.openConnections).toBe(0);

    const world = await discordWorld({ cleanups });
    world.failNextBot(500);
    world.failNextBot("network");
    const { gw } = startGateway(world, { backoffMs: { first: 10, max: 50 }, random: () => 0 });
    gw.start();
    await waitFor(() => gw.state().status === "ready", 2000, "ready after retries");
    expect(world.botCalls).toBe(3);
    expect(world.identifies).toBe(1);
  });

  it("caps identifications without connecting, logs one warning and looks again after reset_after", async () => {
    const { log, lines } = captureLog();
    const world = await discordWorld({ cleanups, startLimit: { total: 10, remaining: 7, reset_after: 25 } });
    const { gw } = startGateway(world, {
      identifyCap: 3,
      log,
      backoffMs: { first: 10, max: 50 },
      random: () => 0,
    });
    gw.start();
    await waitFor(() => gw.state().status === "capped", 2000, "capped");
    expect(gw.state().identifiesToday).toBe(3);
    expect(world.openConnections).toBe(0);
    expect(world.identifies).toBe(0);
    await waitFor(() => world.botCalls >= 3 && gw.state().status === "capped", 2000, "looked again");
    expect(lines.filter((line) => line.includes("discord gateway is capped")).length).toBe(1);
    world.setStartLimit({ remaining: 8 });
    await waitFor(() => gw.state().status === "ready", 2000, "ready after cap lifts");
    expect(world.identifies).toBe(1);

    const empty = await discordWorld({ cleanups, startLimit: { total: 10, remaining: 0, reset_after: 10000 } });
    const second = startGateway(empty, {
      identifyCap: 200,
      backoffMs: { first: 10, max: 50 },
      random: () => 0,
    });
    second.gw.start();
    await waitFor(() => second.gw.state().status === "capped", 2000, "capped when remaining is zero");
    expect(empty.openConnections).toBe(0);
  });

  it("backs off between failed attempts, doubling to max and resetting once ready", async () => {
    const world = await discordWorld({ cleanups, heartbeatIntervalMs: 10000 });
    world.failNextBot(500);
    world.failNextBot(500);
    world.failNextBot(500);
    const { gw } = startGateway(world, { backoffMs: { first: 30, max: 200 }, random: () => 0 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      gw.start();
      await waitFor(() => world.botCalls === 1 && gw.state().status === "waiting", 2000, "first failure");
      await vi.advanceTimersByTimeAsync(29);
      expect(world.botCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await waitFor(() => world.botCalls === 2 && gw.state().status === "waiting", 2000, "second failure");
      await vi.advanceTimersByTimeAsync(59);
      expect(world.botCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      await waitFor(() => world.botCalls === 3 && gw.state().status === "waiting", 2000, "third failure");
      await vi.advanceTimersByTimeAsync(119);
      expect(world.botCalls).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      await waitFor(() => world.botCalls === 4 && gw.state().status === "ready", 2000, "ready after backoff");
      expect(world.identifies).toBe(1);

      world.cut(0);
      await waitFor(() => gw.state().status === "waiting", 2000, "waiting after cut");
      await vi.advanceTimersByTimeAsync(29);
      expect(world.resumes).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await waitFor(() => world.resumes === 1 && gw.state().status === "ready", 2000, "resumed after first delay");
    } finally {
      vi.useRealTimers();
    }
  });

  it("terminates a connection that gives no hello within 15 seconds and counts it as failed", async () => {
    const world = await discordWorld({ cleanups, heartbeatIntervalMs: 10000 });
    world.setHello(false);
    const { gw } = startGateway(world, { backoffMs: { first: 10, max: 50 }, random: () => 0 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      gw.start();
      await waitFor(() => world.openConnections === 1, 2000, "connection without hello");
      await vi.advanceTimersByTimeAsync(14_999);
      expect(world.openConnections).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await waitFor(() => world.openConnections === 0, 2000, "terminated connection");
      await waitFor(() => gw.state().status === "waiting", 2000, "waiting after failed hello");
      expect(world.connections).toBe(1);
      world.setHello(true);
      await vi.advanceTimersByTimeAsync(10);
      await waitFor(() => gw.state().status === "ready", 2000, "ready after retry");
      expect(world.connections).toBe(2);
      expect(world.identifies).toBe(1);
      expect(world.botCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets the session after three failed resume attempts and identifies anew", async () => {
    const world = await discordWorld({ cleanups, heartbeatIntervalMs: 10000 });
    const { gw } = startGateway(world, { backoffMs: { first: 5, max: 20 }, random: () => 0 });
    gw.start();
    await waitFor(() => gw.state().status === "ready", 2000, "ready");
    world.failResumes(3);
    world.cut(0);
    await waitFor(
      () => world.identifies === 2 && gw.state().status === "ready",
      3000,
      "new identify after three failed resumes",
    );
    expect(world.resumes).toBe(3);
    expect(world.botCalls).toBe(2);
  });

  it("delivers every dispatch to two gateways and replays missed ones once after a resume without a second identify", async () => {
    const world = await discordWorld({ cleanups, heartbeatIntervalMs: 10000 });
    const first = startGateway(world, { backoffMs: { first: 60, max: 200 }, random: () => 0 });
    first.gw.start();
    await waitFor(() => first.gw.state().status === "ready", 2000, "first ready");
    const second = startGateway(world, { backoffMs: { first: 60, max: 200 }, random: () => 0 });
    second.gw.start();
    await waitFor(() => second.gw.state().status === "ready", 2000, "second ready");
    expect(world.identifies).toBe(2);
    expect(world.botCalls).toBe(2);

    world.cut(0);
    for (let i = 0; i < 10; i += 1) world.sendDispatch("MESSAGE_CREATE", { id: `m-${i}` });
    await waitFor(() => second.received.length === 10, 2000, "second gateway dispatches");
    await waitFor(
      () => first.received.length === 10 && first.gw.state().status === "ready",
      3000,
      "first gateway missed dispatches",
    );
    expect(world.resumes).toBe(1);
    expect(world.identifies).toBe(2);
    expect(world.botCalls).toBe(2);
    const idsFirst = first.received.map((item) => item.data.id);
    const idsSecond = second.received.map((item) => item.data.id);
    expect(new Set(idsFirst).size).toBe(10);
    expect(new Set(idsSecond).size).toBe(10);
    expect(idsFirst.sort()).toEqual(idsSecond.sort());
  });

  it("exposes the gateway's creation time before the first READY and the previous session's last received time after a new identify, always 60 seconds earlier, and nothing after a resume", async () => {
    const world = await discordWorld({ cleanups, heartbeatIntervalMs: 25 });
    const startedAt = Date.now();
    const { gw, received } = startGateway(world, { backoffMs: { first: 10, max: 50 }, random: () => 0 });
    const createdAt = Date.now();
    const beforeReady = gw.missedSince();
    expect(beforeReady).not.toBeNull();
    expect(beforeReady!).toBeGreaterThanOrEqual(startedAt - 60_000);
    expect(beforeReady!).toBeLessThanOrEqual(createdAt - 60_000);

    gw.start();
    await waitFor(() => gw.state().status === "ready", 2000, "ready");
    expect(gw.missedSince()).toBe(beforeReady);

    world.sendDispatch("MESSAGE_CREATE", { id: "one" });
    await waitFor(() => received.length === 1, 2000, "dispatch");
    const before = Date.now();
    const beats = world.heartbeats.length;
    await waitFor(() => world.heartbeats.length > beats, 2000, "heartbeat");
    await delay(10);

    world.cut(0, 4007);
    await waitFor(() => world.identifies === 2 && gw.state().status === "ready", 2000, "reidentified");
    const since = gw.missedSince();
    expect(since).not.toBeNull();
    expect(since!).toBeGreaterThanOrEqual(before - 60_000);
    expect(since!).toBeLessThanOrEqual(Date.now() - 60_000);

    world.cut(0, 4001);
    await waitFor(() => world.resumes === 1 && gw.state().status === "ready", 2000, "resumed");
    expect(gw.missedSince()).toBeNull();

    world.sendOp(9, false);
    await waitFor(() => world.identifies === 3 && gw.state().status === "ready", 2000, "reidentified after op 9");
    expect(gw.missedSince()).not.toBeNull();
  });

  it("logs neither the token, a message text nor Discord ids, and ignores a malformed frame with one warning", async () => {
    const plantedToken = "PLANTED_TOKEN_4f2a";
    const plantedText = "PLANTED_MESSAGE_TEXT_9b1c";
    const plantedId = "PLANTED_DISCORD_ID_77e3";
    const { log, lines } = captureLog();
    const world = await discordWorld({ token: plantedToken, cleanups, heartbeatIntervalMs: 10000 });
    const { gw, received } = startGateway(world, { log, backoffMs: { first: 10, max: 50 }, random: () => 0 });
    gw.start();
    await waitFor(() => gw.state().status === "ready", 2000, "ready");

    world.sendDispatch("MESSAGE_CREATE", { id: plantedId, content: plantedText });
    await waitFor(() => received.length === 1, 2000, "dispatch");
    world.sendRaw(`{"op":"bad","content":"${plantedText}"}`);
    await waitFor(() => lines.some((line) => line.includes("malformed frame")), 2000, "malformed warning");
    expect(lines.filter((line) => line.includes("malformed frame")).length).toBe(1);
    world.sendDispatch("MESSAGE_CREATE", { id: "next", content: "still here" });
    await waitFor(() => received.length === 2, 2000, "session continues");

    const all = lines.join("");
    expect(all.length).toBeGreaterThan(0);
    expect(all).not.toContain(plantedToken);
    expect(all).not.toContain(plantedText);
    expect(all).not.toContain(plantedId);
  });

  it("logs an exception thrown by onDispatch and keeps the session", async () => {
    const plantedText = "PLANTED_THROWN_TEXT_5c7e";
    const { log, lines } = captureLog();
    const world = await discordWorld({ cleanups, heartbeatIntervalMs: 10000 });
    const seen: string[] = [];
    const { gw } = startGateway(world, {
      log,
      backoffMs: { first: 10, max: 50 },
      random: () => 0,
      onDispatch: (type, data) => {
        seen.push(type);
        if (seen.length === 1) throw new Error(`bad ${String(data.content)}`);
      },
    });
    gw.start();
    await waitFor(() => gw.state().status === "ready", 2000, "ready");
    world.sendDispatch("MESSAGE_CREATE", { id: "one", content: plantedText });
    await waitFor(() => seen.length === 1, 2000, "first dispatch");
    world.sendDispatch("MESSAGE_CREATE", { id: "two", content: "next" });
    await waitFor(() => seen.length === 2, 2000, "second dispatch");
    expect(gw.state().status).toBe("ready");
    expect(lines.join("")).toContain("dispatch handler failed");
    expect(lines.join("")).not.toContain(plantedText);
  });

  it("stops with 1000, clears timers and never reconnects, also during a fetch or a connection", async () => {
    const world = await discordWorld({ cleanups, heartbeatIntervalMs: 10000 });
    const { gw } = startGateway(world, { backoffMs: { first: 10, max: 50 }, random: () => 0 });
    gw.start();
    await waitFor(() => gw.state().status === "ready", 2000, "ready");
    await gw.stop();
    expect(gw.state().status).toBe("stopped");
    await waitFor(() => world.openConnections === 0, 2000, "closed");
    expect(world.closeCodes).toContain(1000);
    const connections = world.connections;
    await delay(50);
    expect(world.connections).toBe(connections);

    let fetchCalls = 0;
    const pendingFetch: typeof fetch = () => {
      fetchCalls += 1;
      return new Promise<Response>(() => {});
    };
    const duringFetch = discordGateway({
      token: "t",
      intents: 1,
      onDispatch: () => {},
      apiBase: "http://127.0.0.1:1",
      fetch: pendingFetch,
      backoffMs: { first: 10, max: 50 },
      random: () => 0,
    });
    cleanups.push(() => duringFetch.stop());
    duringFetch.start();
    await waitFor(() => fetchCalls === 1, 2000, "fetch started");
    await duringFetch.stop();
    expect(duringFetch.state().status).toBe("stopped");
    await delay(30);
    expect(fetchCalls).toBe(1);

    const silent = await discordWorld({ cleanups, heartbeatIntervalMs: 10000 });
    silent.setHello(false);
    const connecting = startGateway(silent, { backoffMs: { first: 10, max: 50 }, random: () => 0 });
    connecting.gw.start();
    await waitFor(() => silent.openConnections === 1, 2000, "connection open");
    await delay(10);
    await connecting.gw.stop();
    expect(connecting.gw.state().status).toBe("stopped");
    await waitFor(() => silent.openConnections === 0, 2000, "connection closed");
    expect(silent.closeCodes).toContain(1000);
    const silentConnections = silent.connections;
    await delay(50);
    expect(silent.connections).toBe(silentConnections);
  });
});
