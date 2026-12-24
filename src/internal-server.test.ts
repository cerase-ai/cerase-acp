import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { headsUpText, type InternalServer, startInternalServer } from "./internal-server.js";
import { specTest } from "./test-support/spec-rows.js";

// A turn result the fake may carry beyond DeliveryResult: `retryable` is the
// dispatcher's signal that the turn is worth one more try, which the endpoint
// under test reads.
type FakeTurnResult = { ok: true } | { ok: false; error: Error; notice?: string; retryable?: boolean };

type FakeOutcome = import("./chat-adapter.js").DeliveryResult | FakeTurnResult;

interface FakeHandledOptions {
  byPerson?: boolean;
  holdFailureCopy?: boolean;
  failureLabel?: string;
  outcomeRef?: string;
}

// Minimal Dispatcher fake — records the calls the endpoint makes.
// Both methods return a DeliveryResult; an optional
// `outcome` lets a test simulate a failed turn/delivery so we can assert the
// endpoint surfaces it as a 500. An array is consumed one result per
// `handleMessage` call, so a test can give the first try and the retry
// different outcomes.
function makeFakeDispatcher(
  outcome: FakeOutcome | FakeOutcome[] = { ok: true },
  // null: the agent's channel cannot close a notice at all.
  closeOutcome: import("./chat-adapter.js").DeliveryResult | null = { ok: true },
) {
  const calls: {
    handled: Array<[string, string, string]>;
    handledOptions: Array<FakeHandledOptions | undefined>;
    handledAt: number[];
    system: Array<[string, string, string]>;
    notices: Array<[string, string, unknown]>;
    closed: Array<[string, unknown, unknown, string]>;
  } = {
    handled: [],
    handledOptions: [],
    handledAt: [],
    system: [],
    notices: [],
    closed: [],
  };
  let handled = 0;
  const outcomeAt = (index: number): import("./chat-adapter.js").DeliveryResult => {
    const chosen = Array.isArray(outcome) ? outcome[Math.min(index, outcome.length - 1)] : outcome;
    return (chosen ?? { ok: true }) as import("./chat-adapter.js").DeliveryResult;
  };
  const dispatcher = {
    async handleMessage(
      agentId: string,
      userId: string,
      text: string,
      _receivedAt?: number,
      options?: FakeHandledOptions,
    ) {
      calls.handled.push([agentId, userId, text]);
      calls.handledOptions.push(options);
      calls.handledAt.push(Date.now());
      return outcomeAt(handled++);
    },
    async sendSystemMessage(agentId: string, userId: string, text: string) {
      calls.system.push([agentId, userId, text]);
      return outcomeAt(0);
    },
    async sendNotice(agentId: string, userId: string, notice: unknown) {
      calls.notices.push([agentId, userId, notice]);
      return outcomeAt(0);
    },
    async closeNotice(agentId: string, ref: unknown, notice: unknown, closed: string) {
      calls.closed.push([agentId, ref, notice, closed]);
      return closeOutcome === null ? undefined : closeOutcome;
    },
  } as unknown as import("./dispatcher.js").Dispatcher;
  return { dispatcher, calls };
}

const SECRET = "test-acp-secret";

describe("internal-server /internal/inject", () => {
  let server: InternalServer;
  let calls: ReturnType<typeof makeFakeDispatcher>["calls"];
  let base: string;

  beforeEach(async () => {
    const fake = makeFakeDispatcher();
    calls = fake.calls;
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
    });
    base = `http://127.0.0.1:${server.port()}`;
  });

  afterEach(async () => {
    await server.close();
  });

  const post = (body: unknown, auth = `Bearer ${SECRET}`) =>
    fetch(`${base}/internal/inject`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: auth },
      body: JSON.stringify(body),
    });

  it("401s without the shared secret", async () => {
    const resp = await post({ agent_id: "a", user_id: "u", text: "x" }, "Bearer wrong");
    expect(resp.status).toBe(401);
    expect(calls.handled).toHaveLength(0);
  });

  it("400s on an invalid body", async () => {
    const resp = await post({ agent_id: "a" });
    expect(resp.status).toBe(400);
  });

  it("injects the message (202) and posts a heads-up by default", async () => {
    const resp = await post({ agent_id: "a1", user_id: "u1", text: "manda la rassegna" });
    expect(resp.status).toBe(202);
    // The turn runs detached — wait for it.
    await vi.waitFor(() => {
      expect(calls.handled).toEqual([["a1", "u1", "manda la rassegna"]]);
      expect(calls.system).toEqual([["a1", "u1", headsUpText("manda la rassegna")]]);
    });
  });

  it("SCHED-5: headsUpText acks the scheduled message with the body in a code block", () => {
    const t = headsUpText("manda la rassegna");
    expect(t).toContain("Ricevuto messaggio temporizzato");
    expect(t).toContain("```\nmanda la rassegna\n```");
    expect(t).toContain("ora lo prendo in carico");
  });

  it("hands a from_person inject to the dispatcher as written by the person", async () => {
    const resp = await post({ agent_id: "a1", user_id: "u1", text: "manda la rassegna", from_person: true });
    expect(resp.status).toBe(202);
    await vi.waitFor(() => expect(calls.handled).toHaveLength(1));
    expect(calls.handledOptions).toEqual([{ byPerson: true }]);
  });

  it("hands a scheduled inject to the dispatcher as not written by the person", async () => {
    const resp = await post({ agent_id: "a1", user_id: "u1", text: "manda la rassegna" });
    expect(resp.status).toBe(202);
    await vi.waitFor(() => expect(calls.handled).toHaveLength(1));
    expect(calls.handledOptions).toEqual([{ byPerson: false }]);
  });

  it("C1-4: a caller-supplied heads_up overrides the default scheduled wording", async () => {
    const custom = "💬 **Paolo** (dal pannello):\n```\nciao\n```";
    const resp = await post({ agent_id: "a1", user_id: "u1", text: "ciao", heads_up: custom });
    expect(resp.status).toBe(202);
    await vi.waitFor(() => {
      expect(calls.system).toEqual([["a1", "u1", custom]]);
      expect(calls.handled).toEqual([["a1", "u1", "ciao"]]);
    });
  });

  it("C1-4: an empty heads_up falls back to the default scheduled wording", async () => {
    const resp = await post({ agent_id: "a1", user_id: "u1", text: "x", heads_up: "" });
    expect(resp.status).toBe(202);
    await vi.waitFor(() => {
      expect(calls.system).toEqual([["a1", "u1", headsUpText("x")]]);
    });
  });

  it("skips the heads-up when surface_in_chat is false", async () => {
    const resp = await post({ agent_id: "a1", user_id: "u1", text: "x", surface_in_chat: false });
    expect(resp.status).toBe(202);
    // The heads-up (when enabled) is sent BEFORE the turn, so once the turn
    // has run, a missing heads-up is conclusive, not a race.
    await vi.waitFor(() => expect(calls.handled).toHaveLength(1));
    expect(calls.system).toHaveLength(0);
  });

  it("E3: system_message_only delivers the text as a system message and runs NO model turn", async () => {
    const text = "Per usare Gmail collega il tuo account: https://x/connect/tok";
    const resp = await post({ agent_id: "a1", user_id: "u1", text, system_message_only: true });
    expect(resp.status).toBe(202);
    expect(calls.system).toEqual([["a1", "u1", text]]);
    expect(calls.handled).toHaveLength(0);
  });

  // A notice from the platform travels with its parts, so the channel can draw
  // it in its own box; `text` is the same notice spelled out, which a bridge
  // that predates notices delivers instead.
  const NOTICE = {
    title: "Richiesta di approvazione",
    body: "«Matilde» chiede la tua approvazione per: invia una mail",
    link: { url: "https://acme.cerase.ai/a/Xy7Kq2", label: "Approva o rifiuta" },
  };

  it("a system_message_only inject carrying a notice sends the notice, not its text", async () => {
    const resp = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "Cerase · Richiesta di approvazione …",
      system_message_only: true,
      notice: NOTICE,
    });
    expect(resp.status).toBe(202);
    expect(calls.notices).toEqual([["a1", "u1", NOTICE]]);
    expect(calls.system).toHaveLength(0);
    expect(calls.handled).toHaveLength(0);
  });

  it("answers a notice with where its button was posted, for the control-plane to keep", async () => {
    await server.close();
    const ref = { channel: "discord", channelId: "dm-1", messageId: "m-3" } as const;
    const fake = makeFakeDispatcher({ ok: true, ref });
    calls = fake.calls;
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
    });
    base = `http://127.0.0.1:${server.port()}`;
    const resp = await post({ agent_id: "a1", user_id: "u1", text: "x", system_message_only: true, notice: NOTICE });
    expect(resp.status).toBe(202);
    expect(await resp.json()).toEqual({ status: "accepted", ref });
  });

  it("400s a notice that is not one, and sends nothing", async () => {
    const resp = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "x",
      system_message_only: true,
      notice: { title: "T", body: "x", link: { url: "javascript:alert(1)", label: "Apri" } },
    });
    expect(resp.status).toBe(400);
    expect(calls.notices).toHaveLength(0);
    expect(calls.system).toHaveLength(0);
  });

  it("400s a notice sent as a model turn: a notice is never a prompt", async () => {
    const resp = await post({ agent_id: "a1", user_id: "u1", text: "x", notice: NOTICE });
    expect(resp.status).toBe(400);
    expect(calls.notices).toHaveLength(0);
    expect(calls.handled).toHaveLength(0);
  });

  it("404s for any other path", async () => {
    const resp = await fetch(`${base}/nope`, { headers: { authorization: `Bearer ${SECRET}` } });
    expect(resp.status).toBe(404);
  });
});

// Failures must never be silent. The system-message-only path still reports
// a truthful 500 (the delivery is the whole operation and is fast). The
// model-turn path acks 202 at acceptance (the caller uses a 15s
// fire-and-forget timeout; awaiting the full turn caused duplicate scheduled
// DMs), so its failures surface via the `inject` block of GET
// /internal/status + loud logs instead of the HTTP code.
describe("internal-server /internal/inject fail-loud (M-ACP-FAILLOUD-1)", () => {
  let server: InternalServer;
  let base: string;

  const startWith = async (outcome: import("./chat-adapter.js").DeliveryResult) => {
    server = await startInternalServer({
      dispatcher: makeFakeDispatcher(outcome).dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
    });
    base = `http://127.0.0.1:${server.port()}`;
  };

  afterEach(async () => {
    await server.close();
  });

  const post = (body: unknown) =>
    fetch(`${base}/internal/inject`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: JSON.stringify(body),
    });

  const getInjectStatus = async () => {
    const resp = await fetch(`${base}/internal/status`, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      inject: {
        in_flight: number;
        succeeded: number;
        failed: number;
        last_failure: { agent_id: string; user_id: string; at: string; error: string } | null;
      };
    };
    return body.inject;
  };

  it("M-ACP-INJECT-ACK-1: a failed detached turn still acks 202 but is surfaced in /internal/status", async () => {
    await startWith({ ok: false, error: new Error("turn failed") });
    const resp = await post({ agent_id: "a1", user_id: "u1", text: "x", surface_in_chat: false });
    expect(resp.status).toBe(202); // acceptance, not completion
    await vi.waitFor(async () => {
      const inject = await getInjectStatus();
      expect(inject.failed).toBe(1);
      expect(inject.in_flight).toBe(0);
      expect(inject.last_failure).toMatchObject({
        agent_id: "a1",
        user_id: "u1",
        error: "turn failed",
      });
      expect(inject.last_failure?.at).toBeTruthy();
    });
  });

  it("202s when the dispatcher reports success, and counts it as succeeded", async () => {
    await startWith({ ok: true });
    const resp = await post({ agent_id: "a1", user_id: "u1", text: "x", surface_in_chat: false });
    expect(resp.status).toBe(202);
    await vi.waitFor(async () => {
      const inject = await getInjectStatus();
      expect(inject.succeeded).toBe(1);
      expect(inject.failed).toBe(0);
      expect(inject.last_failure).toBeNull();
    });
  });

  it("500s a system_message_only inject when delivery fails (stays synchronous)", async () => {
    await startWith({ ok: false, error: new Error("channel down") });
    const resp = await post({ agent_id: "a1", user_id: "u1", text: "x", system_message_only: true });
    expect(resp.status).toBe(500);
  });

  it("500s a notice whose delivery fails", async () => {
    await startWith({ ok: false, error: new Error("channel down") });
    const resp = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "x",
      system_message_only: true,
      notice: { title: "Trascrizione non riuscita", body: "x" },
    });
    expect(resp.status).toBe(500);
  });
});

// The 202 must reflect acceptance of the inject, not completion of the model
// turn: the control-plane's AcpInjector uses a 15s HTTP timeout and treats
// inject as fire-and-forget, so awaiting the full turn made every >15s turn
// throw ChatInjectFailed client-side while the turn actually ran → the
// scheduled dispatcher re-fired (duplicate DMs) and the panel kept the
// draft. The turn is a logged background task whose failures stay
// observable: never a silent 202-then-nothing.
describe("internal-server /internal/inject acks before the turn (M-ACP-INJECT-ACK-1)", () => {
  let server: InternalServer;
  let base: string;

  afterEach(async () => {
    await server.close();
  });

  const start = async (dispatcher: import("./dispatcher.js").Dispatcher) => {
    server = await startInternalServer({
      dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
    });
    base = `http://127.0.0.1:${server.port()}`;
  };

  const post = (body: unknown) =>
    fetch(`${base}/internal/inject`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: JSON.stringify(body),
    });

  const getInjectStatus = async () => {
    const resp = await fetch(`${base}/internal/status`, {
      headers: { authorization: `Bearer ${SECRET}` },
    });
    const body = (await resp.json()) as {
      inject: { in_flight: number; succeeded: number; failed: number; last_failure: unknown };
    };
    return body.inject;
  };

  it("returns 202 while the turn is still running (a >15s turn can no longer time the caller out)", async () => {
    // A turn that only completes when the test releases it — simulating the
    // long model turn that used to outlive the caller's 15s timeout.
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let turnStarted = false;
    let turnResolved = false;
    const events: string[] = [];
    const dispatcher = {
      async handleMessage() {
        turnStarted = true;
        events.push("turn");
        await turnGate;
        turnResolved = true;
        return { ok: true as const };
      },
      async sendSystemMessage() {
        events.push("heads-up");
        return { ok: true as const };
      },
    } as unknown as import("./dispatcher.js").Dispatcher;
    await start(dispatcher);

    const resp = await post({ agent_id: "a1", user_id: "u1", text: "rassegna" });
    // The ack arrived while the turn is still pending.
    expect(resp.status).toBe(202);
    expect(await resp.json()).toEqual({ status: "accepted" });
    expect(turnResolved).toBe(false);

    // The detached task is tracked as in-flight, and the heads-up still
    // precedes the turn inside it.
    await vi.waitFor(async () => {
      expect(turnStarted).toBe(true);
      expect((await getInjectStatus()).in_flight).toBe(1);
    });
    expect(events).toEqual(["heads-up", "turn"]);

    releaseTurn();
    await vi.waitFor(async () => {
      const inject = await getInjectStatus();
      expect(inject.in_flight).toBe(0);
      expect(inject.succeeded).toBe(1);
    });
  });

  it("a dispatcher that THROWS in the detached turn is caught (no unhandled rejection) and surfaced", async () => {
    const dispatcher = {
      async handleMessage() {
        throw new Error("opencode exploded");
      },
      async sendSystemMessage() {
        return { ok: true as const };
      },
    } as unknown as import("./dispatcher.js").Dispatcher;
    await start(dispatcher);

    const resp = await post({ agent_id: "a1", user_id: "u1", text: "x", surface_in_chat: false });
    expect(resp.status).toBe(202);
    await vi.waitFor(async () => {
      const inject = await getInjectStatus();
      expect(inject.failed).toBe(1);
      expect(inject.in_flight).toBe(0);
      expect(inject.last_failure).toMatchObject({ agent_id: "a1", error: "opencode exploded" });
    });
  });

  it("a failed heads-up stays best-effort: the turn still runs and the inject can still succeed", async () => {
    const handled: string[] = [];
    const dispatcher = {
      async handleMessage(_a: string, _u: string, text: string) {
        handled.push(text);
        return { ok: true as const };
      },
      async sendSystemMessage() {
        throw new Error("channel hiccup");
      },
    } as unknown as import("./dispatcher.js").Dispatcher;
    await start(dispatcher);

    const resp = await post({ agent_id: "a1", user_id: "u1", text: "vai" });
    expect(resp.status).toBe(202);
    await vi.waitFor(async () => {
      expect(handled).toEqual(["vai"]);
      expect((await getInjectStatus()).succeeded).toBe(1);
    });
  });
});

// Five approvals decided while the assistant answered the first were five
// platform notes, five turns and five replies, each repeating what was still
// waiting. The notes that arrive while a turn of the conversation runs now
// reach the assistant together, in its next turn.
describe("internal-server /internal/inject gives the notes that wait one turn", () => {
  let server: InternalServer;
  let base: string;

  afterEach(async () => {
    await server.close();
  });

  const post = (body: unknown) =>
    fetch(`${base}/internal/inject`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: JSON.stringify(body),
    });

  const note = (n: number) =>
    `[platform_note sig=000000000000000${n}: Fatto: modifica ${n}.]\n\nNota della piattaforma, non scritta dalla persona: esito ${n}`;

  /**
   * A dispatcher whose first turn runs until the test lets it end, and which
   * says which turns of a conversation are running, as the real one does.
   */
  function busyDispatcher() {
    const handled: string[] = [];
    let release!: () => void;
    const firstTurn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = new Set<Promise<unknown>>();
    const dispatcher = {
      handleMessage(_a: string, _u: string, text: string) {
        handled.push(text);
        const turn =
          handled.length === 1 ? firstTurn.then(() => ({ ok: true as const })) : Promise.resolve({ ok: true as const });
        running.add(turn);
        void turn.then(() => running.delete(turn));
        return turn;
      },
      turnsRunning() {
        return running.size === 0 ? null : Promise.allSettled([...running]).then(() => undefined);
      },
      async sendSystemMessage() {
        return { ok: true as const };
      },
    } as unknown as import("./dispatcher.js").Dispatcher;
    return { dispatcher, handled, release: () => release() };
  }

  it("runs the notes that arrive during a turn once, together, when that turn ends", async () => {
    const { dispatcher, handled, release } = busyDispatcher();
    server = await startInternalServer({ dispatcher, internalSecret: SECRET, port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${server.port()}`;

    expect(
      (await post({ agent_id: "a1", user_id: "u1", text: "aggiorna le cinque opportunità", surface_in_chat: false }))
        .status,
    ).toBe(202);
    await vi.waitFor(() => expect(handled).toHaveLength(1));
    expect((await post({ agent_id: "a1", user_id: "u1", text: note(1), surface_in_chat: false })).status).toBe(202);
    expect((await post({ agent_id: "a1", user_id: "u1", text: note(2), surface_in_chat: false })).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handled).toHaveLength(1);

    release();

    await vi.waitFor(() => expect(handled).toEqual(["aggiorna le cinque opportunità", `${note(1)}\n\n${note(2)}`]));
  });

  it("runs a note at once when the conversation is idle", async () => {
    const { dispatcher, handled } = busyDispatcher();
    server = await startInternalServer({ dispatcher, internalSecret: SECRET, port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${server.port()}`;

    expect((await post({ agent_id: "a1", user_id: "u1", text: note(1), surface_in_chat: false })).status).toBe(202);

    await vi.waitFor(() => expect(handled).toEqual([note(1)]));
  });
});

// GET /internal/status surfaces the real per-agent runtime liveness (attached
// + client-ready) so the control-plane can show "Attivo ma disconnesso"
// instead of a green badge over a down bridge.
describe("internal-server /internal/status", () => {
  let server: InternalServer;
  let base: string;
  const liveAgents = [
    { id: "agent-1", channel: "discord", attached: true, ready: true },
    { id: "agent-2", channel: "telegram", attached: true, ready: false },
  ];

  beforeEach(async () => {
    const fake = makeFakeDispatcher();
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      getAgentStatus: () => liveAgents,
    });
    base = `http://127.0.0.1:${server.port()}`;
  });

  afterEach(async () => {
    await server.close();
  });

  const getStatus = (auth = `Bearer ${SECRET}`) =>
    fetch(`${base}/internal/status`, { headers: { authorization: auth } });

  it("401s without the shared secret", async () => {
    const resp = await getStatus("Bearer wrong");
    expect(resp.status).toBe(401);
  });

  it("returns the per-agent liveness reported by getAgentStatus", async () => {
    const resp = await getStatus();
    expect(resp.status).toBe(200);
    // The payload also carries the additive `inject`
    // block (detached-turn observability) — zeroed when nothing ran.
    expect(await resp.json()).toEqual({
      agents: liveAgents,
      inject: { in_flight: 0, succeeded: 0, failed: 0, last_failure: null },
      relay: { configured: false, copies: [] },
    });
  });

  it("reports the relay block from the wired link status", async () => {
    await server.close();
    const relayStatus = {
      configured: true,
      copies: [
        { name: "a", connected: true },
        { name: "b", connected: false },
      ],
    };
    server = await startInternalServer({
      dispatcher: makeFakeDispatcher().dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      getAgentStatus: () => liveAgents,
      getRelayStatus: () => relayStatus,
    });
    base = `http://127.0.0.1:${server.port()}`;
    const resp = await getStatus();
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { relay?: unknown; agents?: unknown };
    expect(body.relay).toEqual(relayStatus);
    expect(body.agents).toEqual(liveAgents);
  });

  it("reports relay as unconfigured with no copies when no link is wired", async () => {
    const resp = await getStatus();
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { relay?: unknown };
    expect(body.relay).toEqual({ configured: false, copies: [] });
  });

  it("reports an empty set when no agent is attached (the agents.yaml-blanked incident)", async () => {
    const empty = await startInternalServer({
      dispatcher: makeFakeDispatcher().dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      getAgentStatus: () => [],
    });
    try {
      const resp = await fetch(`http://127.0.0.1:${empty.port()}/internal/status`, {
        headers: { authorization: `Bearer ${SECRET}` },
      });
      expect(resp.status).toBe(200);
      expect(await resp.json()).toMatchObject({ agents: [] });
    } finally {
      await empty.close();
    }
  });

  it("defaults to an empty set when no status provider is wired", async () => {
    const noProvider = await startInternalServer({
      dispatcher: makeFakeDispatcher().dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
    });
    try {
      const resp = await fetch(`http://127.0.0.1:${noProvider.port()}/internal/status`, {
        headers: { authorization: `Bearer ${SECRET}` },
      });
      expect(resp.status).toBe(200);
      expect(await resp.json()).toMatchObject({ agents: [] });
    } finally {
      await noProvider.close();
    }
  });
});

// An unauthenticated liveness probe so the compose healthcheck can tell the
// bridge is actually serving (the old `node --version` healthcheck stayed
// green all through the crash-loop). It must not weaken the shared-secret
// gate on the other routes.
describe("internal-server /healthz (M-ACP-HEALTHCHECK-1)", () => {
  let server: InternalServer;
  let base: string;

  beforeEach(async () => {
    const fake = makeFakeDispatcher();
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      getAgentStatus: () => [
        { id: "a", channel: "web", attached: true, ready: true },
        { id: "b", channel: "discord", attached: true, ready: false },
      ],
    });
    base = `http://127.0.0.1:${server.port()}`;
  });

  afterEach(async () => {
    await server.close();
  });

  it("GET /healthz → 200 {status:'ok'} with NO Authorization header", async () => {
    const resp = await fetch(`${base}/healthz`); // deliberately no bearer
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ status: "ok" });
  });

  it("reports adapter + ready counts (no identities/secrets) when a status provider is wired", async () => {
    const resp = await fetch(`${base}/healthz`);
    const body = (await resp.json()) as { status: string; adapters?: number; ready?: number };
    expect(body.adapters).toBe(2);
    expect(body.ready).toBe(1);
  });

  it("a web agent has no readiness, so it is not counted as un-ready", async () => {
    await server.close();
    const fake = makeFakeDispatcher();
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      getAgentStatus: () => [
        { id: "web", channel: "web", attached: true, ready: null },
        { id: "d1", channel: "discord", attached: true, ready: true },
        { id: "d2", channel: "discord", attached: true, ready: true },
      ],
    });
    base = `http://127.0.0.1:${server.port()}`;

    const body = (await (await fetch(`${base}/healthz`)).json()) as {
      adapters?: number;
      ready?: number;
      readyOf?: number;
    };
    expect(body.adapters).toBe(3);
    // The shape that matters: ready EQUALS readyOf on a healthy bridge, and
    // readyOf is never `adapters` when a web agent is attached.
    expect(body.ready).toBe(2);
    expect(body.readyOf).toBe(2);
  });

  it("a bridge of only web agents is healthy with readyOf 0, not 'all down'", async () => {
    await server.close();
    const fake = makeFakeDispatcher();
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      getAgentStatus: () => [{ id: "web", channel: "web", attached: true, ready: null }],
    });
    base = `http://127.0.0.1:${server.port()}`;

    const body = (await (await fetch(`${base}/healthz`)).json()) as {
      status: string;
      adapters?: number;
      ready?: number;
      readyOf?: number;
    };
    expect(body.status).toBe("ok");
    expect(body.adapters).toBe(1);
    expect(body.ready).toBe(0);
    expect(body.readyOf).toBe(0);
  });

  it("a genuinely disconnected Discord adapter still shows as un-ready", async () => {
    // Non-vacuity for the two above: the fix must not make everything look ready.
    await server.close();
    const fake = makeFakeDispatcher();
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      getAgentStatus: () => [
        { id: "web", channel: "web", attached: true, ready: null },
        { id: "d1", channel: "discord", attached: true, ready: true },
        { id: "d2", channel: "discord", attached: false, ready: false },
      ],
    });
    base = `http://127.0.0.1:${server.port()}`;

    const body = (await (await fetch(`${base}/healthz`)).json()) as { ready?: number; readyOf?: number };
    expect(body.ready).toBe(1);
    expect(body.readyOf).toBe(2);
  });

  it("does NOT weaken the secret gate — /internal/inject + /internal/status still 401 without the bearer", async () => {
    const inject = await fetch(`${base}/internal/inject`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_id: "a", user_id: "u", text: "x" }),
    });
    expect(inject.status).toBe(401);
    const status = await fetch(`${base}/internal/status`);
    expect(status.status).toBe(401);
  });

  // A bridge holding adapters of which not one can carry a message does no
  // work. It answers this probe, so without a verdict of its own it reports
  // exactly what a healthy bridge reports, and the container reads as fine.
  it("every adapter un-ready → 503, so a bridge carrying no chat traffic cannot read as healthy", async () => {
    await server.close();
    const fake = makeFakeDispatcher();
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      getAgentStatus: () => [
        { id: "d1", channel: "discord", attached: true, ready: false },
        { id: "d2", channel: "discord", attached: true, ready: false },
      ],
    });
    base = `http://127.0.0.1:${server.port()}`;

    const resp = await fetch(`${base}/healthz`);
    expect(resp.status).toBe(503);
    const body = (await resp.json()) as { status: string; adapters?: number; ready?: number };
    expect(body.status).toBe("no_chat_transport");
    // The counts stay, so the probe still says how much is down.
    expect(body.adapters).toBe(2);
    expect(body.ready).toBe(0);
  });

  it("one adapter with no readiness signal among un-ready ones keeps the bridge healthy", async () => {
    // Non-vacuity for the verdict above. A web agent reports `ready: null`
    // because it has no connection to be ready, and it carries traffic; the
    // 503 must be reserved for a bridge where every adapter is known down.
    await server.close();
    const fake = makeFakeDispatcher();
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      getAgentStatus: () => [
        { id: "web", channel: "web", attached: true, ready: null },
        { id: "d1", channel: "discord", attached: true, ready: false },
      ],
    });
    base = `http://127.0.0.1:${server.port()}`;

    const resp = await fetch(`${base}/healthz`);
    expect(resp.status).toBe(200);
    expect((await resp.json()) as { status: string }).toMatchObject({ status: "ok" });
  });

  it("a bridge with no adapters at all is not reported as un-servable", async () => {
    // An empty agents.yaml is a configuration state, not a transport failure,
    // and `every` over an empty list is true — which would have made the
    // emptiest possible bridge the loudest.
    await server.close();
    const fake = makeFakeDispatcher();
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      getAgentStatus: () => [],
    });
    base = `http://127.0.0.1:${server.port()}`;

    const resp = await fetch(`${base}/healthz`);
    expect(resp.status).toBe(200);
  });
});

// The inject endpoint must not deliver text to an arbitrary user on an
// arbitrary agent's channel even with the internal secret: it is gated on
// the agent's allowlist, on both the model-turn and the system-message-only
// paths, before any send.
describe("internal-server /internal/inject allowlist (M-ACP-HARDEN-1)", () => {
  let server: InternalServer;
  let calls: ReturnType<typeof makeFakeDispatcher>["calls"];
  let base: string;

  // Only ("a1","ok") is allowed; everything else is rejected.
  const isAllowed = (agentId: string, userId: string) => agentId === "a1" && userId === "ok";

  beforeEach(async () => {
    const fake = makeFakeDispatcher();
    calls = fake.calls;
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      isAllowed,
    });
    base = `http://127.0.0.1:${server.port()}`;
  });

  afterEach(async () => {
    await server.close();
  });

  const post = (body: unknown) =>
    fetch(`${base}/internal/inject`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: JSON.stringify(body),
    });

  it("403s a normal inject to a non-allowed user — no heads-up, no model turn", async () => {
    const resp = await post({ agent_id: "a1", user_id: "intruder", text: "leak" });
    expect(resp.status).toBe(403);
    expect(calls.handled).toHaveLength(0);
    expect(calls.system).toHaveLength(0);
  });

  it("403s a system_message_only inject to a non-allowed user — no send", async () => {
    const resp = await post({ agent_id: "a1", user_id: "intruder", text: "leak", system_message_only: true });
    expect(resp.status).toBe(403);
    expect(calls.system).toHaveLength(0);
  });

  it("403s an inject to an unknown agent", async () => {
    const resp = await post({ agent_id: "ghost", user_id: "ok", text: "x" });
    expect(resp.status).toBe(403);
    expect(calls.handled).toHaveLength(0);
  });

  it("still injects (202) for an allowed (agent,user)", async () => {
    const resp = await post({ agent_id: "a1", user_id: "ok", text: "ciao" });
    expect(resp.status).toBe(202);
    expect(calls.handled).toEqual([["a1", "ok", "ciao"]]);
  });
});

// A notice is closed once what it asked for is decided: the control-plane
// hands back the reference the inject answered, with the notice as it was sent
// and the words its button now reads.
describe("internal-server /internal/notice/close", () => {
  let server: InternalServer;
  const NOTICE = {
    title: "Richiesta di approvazione",
    body: "«Matilde» chiede la tua approvazione per: invia una mail",
    link: { url: "https://acme.cerase.ai/a/Xy7Kq2", label: "Approva o rifiuta" },
  };
  const REF = { channel: "telegram", chatId: "42", messageId: 701 };

  const start = async (closeOutcome: import("./chat-adapter.js").DeliveryResult | null = { ok: true }) => {
    const fake = makeFakeDispatcher({ ok: true }, closeOutcome);
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
    });
    return fake.calls;
  };
  const close = (body: unknown, auth = `Bearer ${SECRET}`, path = "/internal/notice/close") =>
    fetch(`http://127.0.0.1:${server.port()}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: auth },
      body: JSON.stringify(body),
    });

  afterEach(async () => {
    await server.close();
  });

  specTest("ACP-NOTICE-013", "closes the notice through the agent's channel", async (row) => {
    const path = row.quoted("when")[0]!;
    const words = row.quoted("when")[1]!;
    const calls = await start();
    const resp = await close({ agent_id: "a1", ref: REF, notice: NOTICE, closed: words }, undefined, path);
    expect(resp.status).toBe(200);
    const answer = (await resp.json()) as { status?: string };
    expect(answer).toEqual({ status: "closed" });
    expect(calls.closed).toEqual([["a1", REF, NOTICE, words]]);

    const closed = answer.status === "closed";
    const askedWithWords = calls.closed[0]?.[3] === words;
    const observed = `the answer is ${resp.status} ${closed ? "closed" : "not closed"} and the assistant's channel is ${askedWithWords ? "asked to close that notice with those words" : "not asked to close that notice with those words"}`;
    expect(observed).toBe(row.expect);
  });

  specTest("ACP-NOTICE-014", "401s without the shared secret", async (row) => {
    const path = row.quoted("when")[0]!;
    const auth = row.quoted("when")[1]!;
    const calls = await start();
    const resp = await close({ agent_id: "a1", ref: REF, notice: NOTICE, closed: "✓ Approvata" }, auth, path);
    expect(resp.status).toBe(401);
    expect(calls.closed).toHaveLength(0);

    const observed = `the answer is ${resp.status} and ${calls.closed.length === 0 ? "nothing is closed" : "a notice is closed"}`;
    expect(observed).toBe(row.expect);
  });

  specTest("ACP-NOTICE-015", "400s a reference, a notice or words that are not one", async (row) => {
    const path = row.quoted("when")[0]!;
    const calls = await start();
    const statuses: number[] = [];
    for (const body of [
      { agent_id: "a1", ref: { channel: "telegram", chatId: "42" }, notice: NOTICE, closed: "Scaduta" },
      { agent_id: "a1", ref: REF, notice: { body: "x" }, closed: "Scaduta" },
      { agent_id: "a1", ref: REF, notice: NOTICE, closed: "" },
      { ref: REF, notice: NOTICE, closed: "Scaduta" },
    ]) {
      const status = (await close(body, undefined, path)).status;
      statuses.push(status);
      expect(status).toBe(400);
    }
    expect(calls.closed).toHaveLength(0);

    const all400 = statuses.every((status) => status === 400);
    const observed = `the answer is ${all400 ? statuses[0] : "not only 400"} and ${calls.closed.length === 0 ? "nothing is closed" : "a notice is closed"}`;
    expect(observed).toBe(row.expect);
  });

  specTest("ACP-NOTICE-016", "409s when the agent's channel cannot close a notice", async (row) => {
    const path = row.quoted("when")[0]!;
    await start(null);
    const resp = await close({ agent_id: "a1", ref: REF, notice: NOTICE, closed: "Scaduta" }, undefined, path);
    expect(resp.status).toBe(409);

    const observed = `the answer is ${resp.status}`;
    expect(observed).toBe(row.expect);
  });

  specTest("ACP-NOTICE-017", "502s with the channel's reason when the edit is refused", async (row) => {
    const path = row.quoted("when")[0]!;
    const reason = row.quoted("when")[1]!;
    await start({ ok: false, error: new Error(reason) });
    const resp = await close({ agent_id: "a1", ref: REF, notice: NOTICE, closed: "Scaduta" }, undefined, path);
    expect(resp.status).toBe(502);
    const body = (await resp.json()) as { error: string };
    expect(body.error).toContain(reason);

    const observed = `the answer is ${resp.status} ${body.error.includes(reason) ? "carrying the channel's reason" : "without the channel's reason"}`;
    expect(observed).toBe(row.expect);
  });
});

// A scheduled message's caller is answered 202 before its turn runs, so the
// result of that detached turn has nowhere to go on the response. An
// `outcome_ref` carried with the inject names where it is reported once the
// turn ends: a success, or the failure's error and the copy the person was
// sent.
describe("internal-server /internal/inject reports the scheduled turn's outcome", () => {
  let server: InternalServer;
  let base: string;
  let reportOutcome: ReturnType<typeof vi.fn>;
  type TurnResult = import("./chat-adapter.js").DeliveryResult & { notice?: string };

  const REF = "scheduled-message:9f1c:3";
  const COPY = "Si è verificato un errore, riprova tra poco.";
  const ERROR_TEXT =
    "turn watchdog: opencode child produced nothing for 180000ms — killed and respawning on next prompt";

  const start = async (outcome: TurnResult, report: ReturnType<typeof vi.fn> = vi.fn(async () => {})) => {
    reportOutcome = report;
    const fake = makeFakeDispatcher(outcome);
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      reportOutcome,
    } as Parameters<typeof startInternalServer>[0]);
    base = `http://127.0.0.1:${server.port()}`;
    return fake.calls;
  };

  afterEach(async () => {
    await server.close();
  });

  const post = (body: unknown) =>
    fetch(`${base}/internal/inject`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: JSON.stringify(body),
    });

  it("reports a failed turn's error and the copy the person was sent", async () => {
    const calls = await start({ ok: false, error: new Error(ERROR_TEXT), notice: COPY });

    const resp = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "manda la rassegna",
      surface_in_chat: false,
      outcome_ref: REF,
    });

    expect(resp.status).toBe(202);
    await vi.waitFor(() => expect(reportOutcome).toHaveBeenCalledTimes(1));
    expect(reportOutcome).toHaveBeenCalledWith(REF, { ok: false, error: ERROR_TEXT, notice: COPY });
    expect(calls.handled).toHaveLength(1);
  });

  it("reports a successful turn as ok", async () => {
    await start({ ok: true });

    const resp = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "manda la rassegna",
      surface_in_chat: false,
      outcome_ref: REF,
    });

    expect(resp.status).toBe(202);
    await vi.waitFor(() => expect(reportOutcome).toHaveBeenCalledTimes(1));
    expect(reportOutcome).toHaveBeenCalledWith(REF, { ok: true });
  });

  it("reports nothing when the inject carries no outcome_ref", async () => {
    const calls = await start({ ok: true });

    const resp = await post({ agent_id: "a1", user_id: "u1", text: "manda la rassegna", surface_in_chat: false });

    expect(resp.status).toBe(202);
    await vi.waitFor(() => expect(calls.handled).toHaveLength(1));
    expect(reportOutcome).not.toHaveBeenCalled();
  });

  it("rejects an outcome_ref that is not a non-empty string of at most 200 characters, before any turn", async () => {
    const calls = await start({ ok: true });

    for (const outcomeRef of [7, "", "x".repeat(201)]) {
      const resp = await post({
        agent_id: "a1",
        user_id: "u1",
        text: "manda la rassegna",
        surface_in_chat: false,
        outcome_ref: outcomeRef,
      });
      expect(resp.status).toBe(400);
    }
    expect(calls.handled).toHaveLength(0);
  });

  it("a reportOutcome that rejects does not stop the server answering the next request", async () => {
    const calls = await start(
      { ok: true },
      vi.fn(async () => {
        throw new Error("control-plane down");
      }),
    );

    const first = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "manda la rassegna",
      surface_in_chat: false,
      outcome_ref: REF,
    });
    expect(first.status).toBe(202);
    await vi.waitFor(() => expect(reportOutcome).toHaveBeenCalledTimes(1));

    const second = await post({ agent_id: "a1", user_id: "u1", text: "di nuovo", surface_in_chat: false });
    expect(second.status).toBe(202);
    await vi.waitFor(() => expect(calls.handled).toHaveLength(2));
  });
});

// A scheduled message's turn that fails for a reason worth another try runs
// twice more, the second time after a longer delay. The person hears about the
// failure only if the third try fails too, and the notice then names the
// scheduled message.
describe("internal-server /internal/inject retries a scheduled turn up to three times", () => {
  let server: InternalServer;
  let base: string;
  let reportOutcome: ReturnType<typeof vi.fn>;

  const REF = "scheduled-message:9f1c:3";
  const LABEL = "Rassegna";
  const FIRST_ERROR = "opencode crashed";
  const SECOND_ERROR = "opencode crashed again";
  const COPY = "Non sono riuscito a completare «Rassegna», nemmeno riprovando.";

  const start = async (
    outcomes: FakeOutcome | FakeOutcome[],
    extra: { retryDelayMs?: number; finalRetryDelayMs?: number; report?: ReturnType<typeof vi.fn> } = {},
  ) => {
    reportOutcome = extra.report ?? vi.fn(async () => {});
    const fake = makeFakeDispatcher(outcomes);
    server = await startInternalServer({
      dispatcher: fake.dispatcher,
      internalSecret: SECRET,
      port: 0,
      host: "127.0.0.1",
      retryDelayMs: extra.retryDelayMs ?? 5,
      finalRetryDelayMs: extra.finalRetryDelayMs ?? 5,
      reportOutcome,
    } as Parameters<typeof startInternalServer>[0]);
    base = `http://127.0.0.1:${server.port()}`;
    return fake.calls;
  };

  afterEach(async () => {
    await server.close();
  });

  const post = (body: unknown) =>
    fetch(`${base}/internal/inject`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
      body: JSON.stringify(body),
    });

  it("tries a retryable failed turn again, holding the failure copy both times, and reports the second try's success", async () => {
    const calls = await start([{ ok: false, retryable: true, error: new Error(FIRST_ERROR) }, { ok: true }]);

    const resp = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "manda la rassegna",
      surface_in_chat: false,
      outcome_ref: REF,
      label: LABEL,
    });

    expect(resp.status).toBe(202);
    await vi.waitFor(() => expect(calls.handled).toHaveLength(2));
    expect(calls.handled[0]).toEqual(["a1", "u1", "manda la rassegna"]);
    expect(calls.handled[1]).toEqual(calls.handled[0]);
    expect(calls.handledOptions[0]).toMatchObject({ holdFailureCopy: true });
    expect(calls.handledOptions[1]).toMatchObject({ holdFailureCopy: true });
    expect(calls.handledOptions[1]).toMatchObject({ failureLabel: LABEL });

    await vi.waitFor(() => expect(reportOutcome).toHaveBeenCalledTimes(1));
    expect(reportOutcome).toHaveBeenCalledWith(REF, { ok: true });
  });

  specTest(
    "ACP-TURN-063",
    "hands the inject's outcome_ref to both tries, and none for an inject without one",
    async (row) => {
      const [ref] = row.quoted("when");
      const calls = await start([
        { ok: false, retryable: true, error: new Error(FIRST_ERROR) },
        { ok: true },
        { ok: true },
      ]);

      const first = await post({
        agent_id: "a1",
        user_id: "u1",
        text: "manda la rassegna",
        surface_in_chat: false,
        outcome_ref: ref,
      });
      expect(first.status).toBe(202);
      await vi.waitFor(() => expect(calls.handled).toHaveLength(2));

      const second = await post({ agent_id: "a1", user_id: "u1", text: "di nuovo", surface_in_chat: false });
      expect(second.status).toBe(202);
      await vi.waitFor(() => expect(calls.handled).toHaveLength(3));

      const [firstTry, secondTry, secondInject] = calls.handledOptions.map((options) => options?.outcomeRef);
      const bothTries = firstTry === ref && secondTry === ref;
      const observed =
        bothTries && secondInject === undefined
          ? `the dispatcher is handed outcome_ref "${firstTry}" on both tries of the first, and no outcome_ref for the second`
          : `the dispatcher is handed ${JSON.stringify(firstTry)} on the first try, ${JSON.stringify(secondTry)} on the second, and ${secondInject === undefined ? "no outcome_ref" : `outcome_ref ${JSON.stringify(secondInject)}`} for the second`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest(
    "ACP-TURN-064",
    "tries a scheduled turn a third time after the final delay and reports only that try",
    async (row) => {
      const [ref] = row.quoted("when");
      const finalRetryDelayMs = 80;
      const thirdError = "opencode crashed a third time";
      const calls = await start(
        [
          { ok: false, retryable: true, error: new Error(FIRST_ERROR) },
          { ok: false, retryable: true, error: new Error(SECOND_ERROR) },
          { ok: false, error: new Error(thirdError), notice: COPY },
        ],
        { finalRetryDelayMs },
      );

      const resp = await post({
        agent_id: "a1",
        user_id: "u1",
        text: "manda la rassegna",
        surface_in_chat: false,
        outcome_ref: ref,
        label: LABEL,
      });
      expect(resp.status).toBe(202);
      await vi.waitFor(() => expect(calls.handled).toHaveLength(3), { timeout: 3000 });

      const [firstTry, secondTry, thirdTry] = calls.handledOptions;
      expect(firstTry?.holdFailureCopy).toBe(true);
      expect(secondTry?.holdFailureCopy).toBe(true);
      expect(thirdTry?.holdFailureCopy).not.toBe(true);
      expect(firstTry?.failureLabel).toBeUndefined();
      expect(secondTry?.failureLabel).toBe(LABEL);
      expect(thirdTry?.failureLabel).toBe(LABEL);

      const finalGap = calls.handledAt[2]! - calls.handledAt[1]!;
      expect(finalGap).toBeGreaterThanOrEqual(finalRetryDelayMs - 5);

      await vi.waitFor(() => expect(reportOutcome).toHaveBeenCalledTimes(1));
      expect(reportOutcome).toHaveBeenCalledWith(ref, { ok: false, error: thirdError, notice: COPY });

      const heldFirst = firstTry?.holdFailureCopy === true;
      const heldSecond = secondTry?.holdFailureCopy === true;
      const thirdUnheld = thirdTry?.holdFailureCopy !== true;
      const laterLabelled = secondTry?.failureLabel === LABEL && thirdTry?.failureLabel === LABEL;
      const firstUnlabelled = firstTry?.failureLabel === undefined;
      const reported = reportOutcome.mock.calls[0]?.[1];
      const reportedThirdOnly = reported?.ok === false && reported?.error === thirdError && reported?.notice === COPY;
      const observed =
        heldFirst &&
        heldSecond &&
        thirdUnheld &&
        laterLabelled &&
        firstUnlabelled &&
        finalGap >= finalRetryDelayMs - 5 &&
        reportedThirdOnly
          ? `the third try starts no sooner than the final retry delay after the second, the second and third tries carry the label, only the third has no hold on its failure copy, and only the third try's failure is reported`
          : `the tries held ${heldFirst}/${heldSecond}/${!thirdUnheld}, the second and third were labelled ${laterLabelled}, the first was unlabelled ${firstUnlabelled}, the final gap was ${finalGap}ms, and only the third failure was reported: ${reportedThirdOnly}`;
      expect(observed).toBe(row.expect);
    },
  );

  it("tries a scheduled turn a third time when both earlier tries fail retryably, and reports the third try's success", async () => {
    const calls = await start(
      [
        { ok: false, retryable: true, error: new Error(FIRST_ERROR) },
        { ok: false, retryable: true, error: new Error(SECOND_ERROR) },
        { ok: true },
      ],
      { finalRetryDelayMs: 40 },
    );

    const resp = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "manda la rassegna",
      surface_in_chat: false,
      outcome_ref: REF,
      label: LABEL,
    });

    expect(resp.status).toBe(202);
    await vi.waitFor(() => expect(calls.handled).toHaveLength(3), { timeout: 3000 });
    // Both earlier tries held their failure copy and the third succeeded, so
    // no failure copy could have reached the person.
    expect(calls.handledOptions[0]).toMatchObject({ holdFailureCopy: true });
    expect(calls.handledOptions[1]).toMatchObject({ holdFailureCopy: true });
    expect(calls.handledOptions[2]?.holdFailureCopy).not.toBe(true);

    await vi.waitFor(() => expect(reportOutcome).toHaveBeenCalledTimes(1));
    expect(reportOutcome).toHaveBeenCalledWith(REF, { ok: true });
    expect(reportOutcome).not.toHaveBeenCalledWith(REF, expect.objectContaining({ ok: false }));
  });

  it("reports a non-retryable second failure as final, with the copy naming the scheduled message", async () => {
    const calls = await start([
      { ok: false, retryable: true, error: new Error(FIRST_ERROR) },
      { ok: false, error: new Error(SECOND_ERROR), notice: COPY },
    ]);

    const resp = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "manda la rassegna",
      surface_in_chat: false,
      outcome_ref: REF,
      label: LABEL,
    });

    expect(resp.status).toBe(202);
    await vi.waitFor(() => expect(calls.handled).toHaveLength(2));
    await vi.waitFor(() => expect(reportOutcome).toHaveBeenCalledTimes(1));
    expect(reportOutcome).toHaveBeenCalledWith(REF, { ok: false, error: SECOND_ERROR, notice: COPY });
    expect(reportOutcome).not.toHaveBeenCalledWith(REF, expect.objectContaining({ error: FIRST_ERROR }));
    // A second failure that is not retryable ends the sequence: no third try.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(calls.handled).toHaveLength(2);
  });

  it("handles a failure that is not retryable once, and reports it once", async () => {
    const credit =
      "I crediti dell'organizzazione sono esauriti — avvisa il tuo amministratore, che può chiederne altri a Cerase.";
    const calls = await start({ ok: false, error: new Error("cerase credit gate: credits exhausted"), notice: credit });

    const resp = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "manda la rassegna",
      surface_in_chat: false,
      outcome_ref: REF,
      label: LABEL,
    });

    expect(resp.status).toBe(202);
    await vi.waitFor(() => expect(reportOutcome).toHaveBeenCalledTimes(1));
    expect(reportOutcome).toHaveBeenCalledWith(REF, {
      ok: false,
      error: "cerase credit gate: credits exhausted",
      notice: credit,
    });
    // Give a wrong retry time to show up before asserting it never came.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(calls.handled).toHaveLength(1);
  });

  it("never retries an inject without an outcome_ref, and holds no failure copy for it", async () => {
    const calls = await start([{ ok: false, retryable: true, error: new Error(FIRST_ERROR) }, { ok: true }]);

    const resp = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "manda la rassegna",
      surface_in_chat: false,
    });

    expect(resp.status).toBe(202);
    await vi.waitFor(() => expect(calls.handled).toHaveLength(1));
    // Give a wrong retry time to show up before asserting it never came.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(calls.handled).toHaveLength(1);
    expect(calls.handledOptions[0]).not.toHaveProperty("holdFailureCopy");
    expect(reportOutcome).not.toHaveBeenCalled();
  });

  it("does not start the second try before retryDelayMs has elapsed", async () => {
    const calls = await start([{ ok: false, retryable: true, error: new Error(FIRST_ERROR) }, { ok: true }], {
      retryDelayMs: 60,
    });

    const resp = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "manda la rassegna",
      surface_in_chat: false,
      outcome_ref: REF,
    });

    expect(resp.status).toBe(202);
    await vi.waitFor(() => expect(calls.handled).toHaveLength(2), { timeout: 2000 });
    const first = calls.handledAt[0];
    const second = calls.handledAt[1];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second! - first!).toBeGreaterThanOrEqual(55);
  });

  it("refuses a label that is not a string, before any turn", async () => {
    const calls = await start({ ok: true });

    const resp = await post({
      agent_id: "a1",
      user_id: "u1",
      text: "manda la rassegna",
      surface_in_chat: false,
      outcome_ref: REF,
      label: 7,
    });

    expect(resp.status).toBe(400);
    expect(calls.handled).toHaveLength(0);
  });

  // The control-plane accepts a label of 200 characters, and one emoji is two
  // UTF-16 units here: a label is only the copy's name for the message, so a
  // long one is cut rather than costing the scheduled turn.
  it("runs the turn for a label of 200 characters with an emoji, and cuts one longer than 200", async () => {
    const retryable = { ok: false, retryable: true, error: new Error(FIRST_ERROR) };
    const failed = { ok: false, error: new Error(SECOND_ERROR) };
    const calls = await start([retryable, failed, retryable, failed]);
    const body = { agent_id: "a1", user_id: "u1", text: "manda la rassegna", surface_in_chat: false, outcome_ref: REF };

    const emoji = `📬${"x".repeat(199)}`;
    expect((await post({ ...body, label: emoji })).status).toBe(202);
    await vi.waitFor(() => expect(calls.handled).toHaveLength(2));
    expect(calls.handledOptions[1]).toMatchObject({ failureLabel: emoji });

    expect((await post({ ...body, label: "y".repeat(250) })).status).toBe(202);
    await vi.waitFor(() => expect(calls.handled).toHaveLength(4));
    expect(calls.handledOptions[3]).toMatchObject({ failureLabel: "y".repeat(200) });
  });
});
