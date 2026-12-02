// The Teams adapter is the piece between the Bot Framework listener and the
// bridge: it decides which activities belong to a started assistant, remembers
// where each person last wrote from, and posts replies, typing indicators,
// status lines and refusals through the connector. These tests drive it with a
// fake fetch and a fake dispatcher, so no request leaves the machine, and they
// pin the decisions, the refusal copy, the send target and the conversation
// store that outlives a restart.

import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatAdapter, DeliveryResult } from "./chat-adapter.js";
import type { AgentConfig } from "./config.js";
import { type Dispatcher, pickRefusalMessage } from "./dispatcher.js";
import { createTeamsAdapter, receiveTeamsActivity, teamsAppIds } from "./teams-adapter.js";
import { ENTRA_LOGIN_ROOT, type TeamsApp } from "./teams-connector.js";
import { specTest } from "./test-support/spec-rows.js";

const APP: TeamsApp = {
  app_id: "11111111-2222-4333-8444-555555555555",
  app_password: "not-a-real-password",
  tenant_id: "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0",
};

// The allowlist entry is upper case so the test proves it is passed on exactly
// as the operator wrote it, not as the activity spells the same id.
const OWNER_ENTRY = "6B0C3F2E-1D4A-4C8E-9F51-0A2B3C4D5E6F";
const SECOND_AAD = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const SECOND_ENTRY = "9A8B7C6D-5E4F-4A3B-8C2D-1E0F9A8B7C6D";
const OTHER_TENANT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER_APP_ID = "22222222-3333-4444-8555-666666666666";
const SERVICE_URL = "https://smba.trafficmanager.net/emea/";
const CONVERSATION_ID = "a:1Fictional-Personal-Conversation-Id";
const ACTIVITIES_URL = `${SERVICE_URL}v3/conversations/${encodeURIComponent(CONVERSATION_ID)}/activities`;
const TOKEN_URL = `${ENTRA_LOGIN_ROOT}/${APP.tenant_id}/oauth2/v2.0/token`;
const TOKEN = "token-one";
const STATUS_ID = "1764494105000";
const PERSONAL_TEXT = "Ciao, mi prepari il riepilogo di oggi?";

const AGENT: AgentConfig = {
  id: "agent-1",
  // The console does not offer Teams as a channel yet, and the adapter never
  // reads this field, so the fixture agent keeps a channel the schema knows.
  channel: "web",
  allowed_users: [OWNER_ENTRY],
  cwd: "/home/agent/cerase/workspace",
  mode: "cerase",
  spawn: { command: "docker", args: [] },
};

type Activity = Record<string, unknown>;

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}

type Answer = (call: RecordedCall, index: number) => Response;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeFetch(answer: Answer) {
  const calls: RecordedCall[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const call: RecordedCall = {
      url,
      method,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
    };
    calls.push(call);
    return answer(call, calls.length - 1);
  });
  return { fetch, calls };
}

function tokenAnswer(accessToken = TOKEN): Response {
  return json({ token_type: "Bearer", expires_in: 3599, access_token: accessToken });
}

function standardAnswer(call: RecordedCall): Response {
  if (call.url === TOKEN_URL) return tokenAnswer();
  return json({ id: STATUS_ID });
}

function serviceCalls(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter((call) => call.url !== TOKEN_URL);
}

function postedActivities(calls: RecordedCall[]): Activity[] {
  return serviceCalls(calls).map((call) => JSON.parse(call.body ?? "{}") as Activity);
}

function loadActivity(name: string): Activity {
  return JSON.parse(
    readFileSync(new URL(`./__tests__/teams-activities/${name}.json`, import.meta.url), "utf8"),
  ) as Activity;
}

function copyActivity(name: string): Activity {
  return structuredClone(loadActivity(name));
}

function nested(activity: Activity, key: string): Record<string, unknown> {
  return activity[key] as Record<string, unknown>;
}

function fakeDispatcher(
  handleMessage?: (agentId: string, userId: string, text: string) => Promise<DeliveryResult>,
): Dispatcher {
  const handle: (agentId: string, userId: string, text: string) => Promise<DeliveryResult> =
    handleMessage ?? (async () => ({ ok: true }));
  return {
    handleMessage: vi.fn(handle),
    sendSystemMessage: vi.fn(async () => ({ ok: true })),
  } as unknown as Dispatcher;
}

interface Harness {
  adapter: ChatAdapter;
  dispatcher: Dispatcher;
  fake: ReturnType<typeof fakeFetch>;
}

let stateDir: string;
const adapters: ChatAdapter[] = [];

function makeHarness(
  options: {
    agent?: AgentConfig;
    app?: TeamsApp | undefined;
    answer?: Answer;
    dispatcher?: Dispatcher;
    fake?: ReturnType<typeof fakeFetch>;
    typingIntervalMs?: number;
  } = {},
): Harness {
  const fake = options.fake ?? fakeFetch(options.answer ?? standardAnswer);
  const dispatcher = options.dispatcher ?? fakeDispatcher();
  const app = "app" in options ? options.app : APP;
  const adapter = createTeamsAdapter(options.agent ?? AGENT, dispatcher, app, {
    fetch: fake.fetch as unknown as typeof fetch,
    stateDir,
    typingIntervalMs: options.typingIntervalMs ?? 60_000,
  });
  adapters.push(adapter);
  return { adapter, dispatcher, fake };
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "teams-"));
  adapters.length = 0;
});

afterEach(async () => {
  // The route registry is module-wide, so every adapter a test started is
  // stopped here too, even when the test already stopped it.
  await Promise.all(adapters.map((adapter) => adapter.stop().catch(() => {})));
  adapters.length = 0;
  rmSync(stateDir, { recursive: true, force: true });
});

describe("Teams adapter: receiving activities", () => {
  it("answers synchronously and runs the accepted turn afterwards", async () => {
    let release = () => {};
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finished = false;
    const dispatcher = fakeDispatcher(async () => {
      await turn;
      finished = true;
      return { ok: true };
    });
    const { adapter } = makeHarness({ dispatcher });

    await adapter.start();
    const outcome = receiveTeamsActivity(APP.app_id, loadActivity("personal-message"));

    expect(outcome).toBe("accepted");
    await vi.waitFor(() => expect(dispatcher.handleMessage).toHaveBeenCalled());
    expect(finished).toBe(false);

    release();
    await vi.waitFor(() => expect(finished).toBe(true));
  });

  specTest(
    "ACP-TEAMS-005",
    "accepts a personal-chat message from the owner and hands it on under the owner's entry",
    async (row) => {
      const { adapter, dispatcher } = makeHarness();
      await adapter.start();

      const outcome = receiveTeamsActivity(APP.app_id, loadActivity("personal-message"));
      await vi.waitFor(() =>
        expect(dispatcher.handleMessage).toHaveBeenCalledWith(AGENT.id, OWNER_ENTRY, PERSONAL_TEXT),
      );

      const accepted = outcome === "accepted";
      const reached = vi
        .mocked(dispatcher.handleMessage)
        .mock.calls.some(
          ([agentId, userId, text]) => agentId === AGENT.id && userId === OWNER_ENTRY && text === PERSONAL_TEXT,
        );
      const observed = `it is ${accepted ? "accepted" : "not accepted"} and its text ${reached ? "reaches that assistant under the owner's entry in its allowed users" : "does not reach that assistant"}`;
      expect(observed).toBe(row.expect);
    },
  );

  it("ignores an activity that is not an object", async () => {
    const { adapter, dispatcher, fake } = makeHarness();
    await adapter.start();

    for (const activity of [null, "not an activity", 42]) {
      expect(receiveTeamsActivity(APP.app_id, activity)).toBe("ignored");
    }

    expect(dispatcher.handleMessage).not.toHaveBeenCalled();
    expect(serviceCalls(fake.calls)).toHaveLength(0);
  });

  it("ignores an activity whose type is not a message", async () => {
    const { adapter, dispatcher, fake } = makeHarness();
    await adapter.start();

    expect(receiveTeamsActivity(APP.app_id, loadActivity("conversation-update"))).toBe("ignored");

    expect(dispatcher.handleMessage).not.toHaveBeenCalled();
    expect(serviceCalls(fake.calls)).toHaveLength(0);
  });

  it("ignores a group-chat message, a channel message and a message marked as a group", async () => {
    const { adapter, dispatcher, fake } = makeHarness();
    await adapter.start();

    for (const name of ["group-chat-message", "channel-message"]) {
      expect(receiveTeamsActivity(APP.app_id, loadActivity(name))).toBe("ignored");
    }
    const personalMarkedGroup = copyActivity("personal-message");
    nested(personalMarkedGroup, "conversation").isGroup = true;
    expect(receiveTeamsActivity(APP.app_id, personalMarkedGroup)).toBe("ignored");

    expect(dispatcher.handleMessage).not.toHaveBeenCalled();
    expect(serviceCalls(fake.calls)).toHaveLength(0);
  });

  it("ignores a message sent by another bot", async () => {
    const { adapter, dispatcher, fake } = makeHarness();
    await adapter.start();

    const fromBot = copyActivity("personal-message");
    nested(fromBot, "from").role = "bot";

    expect(receiveTeamsActivity(APP.app_id, fromBot)).toBe("ignored");
    expect(dispatcher.handleMessage).not.toHaveBeenCalled();
    expect(serviceCalls(fake.calls)).toHaveLength(0);
  });

  it("ignores a message from another tenant", async () => {
    const { adapter, dispatcher, fake } = makeHarness();
    await adapter.start();

    const otherTenant = copyActivity("personal-message");
    nested(otherTenant, "conversation").tenantId = OTHER_TENANT;
    nested(otherTenant, "channelData").tenant = { id: OTHER_TENANT };

    expect(receiveTeamsActivity(APP.app_id, otherTenant)).toBe("ignored");
    expect(dispatcher.handleMessage).not.toHaveBeenCalled();
    expect(serviceCalls(fake.calls)).toHaveLength(0);
  });

  it("ignores a message whose service URL is not a Bot Framework host", async () => {
    const { adapter, dispatcher, fake } = makeHarness();
    await adapter.start();

    const untrusted = copyActivity("personal-message");
    untrusted.serviceUrl = "https://attacker.example.com/";

    expect(receiveTeamsActivity(APP.app_id, untrusted)).toBe("ignored");
    expect(dispatcher.handleMessage).not.toHaveBeenCalled();
    expect(serviceCalls(fake.calls)).toHaveLength(0);
  });

  it("ignores a message for an app id no started assistant has", async () => {
    const { adapter, dispatcher, fake } = makeHarness();
    await adapter.start();

    expect(receiveTeamsActivity(OTHER_APP_ID, loadActivity("personal-message"))).toBe("ignored");
    expect(dispatcher.handleMessage).not.toHaveBeenCalled();
    expect(serviceCalls(fake.calls)).toHaveLength(0);
  });

  it("ignores an accepted message whose text is empty or only spaces", async () => {
    const { adapter, dispatcher, fake } = makeHarness();
    await adapter.start();

    for (const text of ["", "   "]) {
      const empty = copyActivity("personal-message");
      empty.text = text;
      expect(receiveTeamsActivity(APP.app_id, empty)).toBe("ignored");
    }

    expect(dispatcher.handleMessage).not.toHaveBeenCalled();
    expect(serviceCalls(fake.calls)).toHaveLength(0);
  });

  specTest(
    "ACP-TEAMS-006",
    "ignores a group-chat message and a channel message without sending anything",
    async (row) => {
      const { adapter, dispatcher, fake } = makeHarness();
      await adapter.start();

      const outcomes = [
        receiveTeamsActivity(APP.app_id, loadActivity("group-chat-message")),
        receiveTeamsActivity(APP.app_id, loadActivity("channel-message")),
      ];
      // A post started by the call would land after it returns, so the checks wait one turn of the event loop.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const bothIgnored = outcomes.every((outcome) => outcome === "ignored");
      const nothingReached = vi.mocked(dispatcher.handleMessage).mock.calls.length === 0;
      const nothingSent = serviceCalls(fake.calls).length === 0;

      expect(bothIgnored).toBe(true);
      expect(nothingReached).toBe(true);
      expect(nothingSent).toBe(true);

      const observed = `${bothIgnored ? "both are ignored" : "they are not both ignored"}: ${nothingReached ? "nothing reaches an assistant" : "a message reaches an assistant"} and ${nothingSent ? "nothing is sent" : "something is sent"}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest("ACP-TEAMS-008", "ignores a personal-chat message from a tenant that is not the app's", async (row) => {
    const { adapter, dispatcher, fake } = makeHarness();
    await adapter.start();

    const otherTenant = copyActivity("personal-message");
    nested(otherTenant, "conversation").tenantId = OTHER_TENANT;
    nested(otherTenant, "channelData").tenant = { id: OTHER_TENANT };

    const outcome = receiveTeamsActivity(APP.app_id, otherTenant);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const ignored = outcome === "ignored";
    const nothingReached = vi.mocked(dispatcher.handleMessage).mock.calls.length === 0;
    const nothingSent = serviceCalls(fake.calls).length === 0;

    expect(ignored).toBe(true);
    expect(nothingReached).toBe(true);
    expect(nothingSent).toBe(true);

    const observed = `it is ${ignored ? "ignored" : "not ignored"}: ${nothingReached ? "nothing reaches an assistant" : "a message reaches an assistant"} and ${nothingSent ? "nothing is sent" : "something is sent"}`;
    expect(observed).toBe(row.expect);
  });
});

describe("Teams adapter: refusals", () => {
  specTest(
    "ACP-TEAMS-007",
    "refuses a personal-chat message from a user no assistant of the app belongs to",
    async (row) => {
      const { adapter, dispatcher, fake } = makeHarness();
      await adapter.start();

      const stranger = copyActivity("personal-message");
      nested(stranger, "from").aadObjectId = SECOND_AAD;

      const outcome = receiveTeamsActivity(APP.app_id, stranger);
      // The refusal is posted after the call returns, as the listener answers first.
      await vi.waitFor(() => expect(serviceCalls(fake.calls)).toHaveLength(1));
      const refusal = pickRefusalMessage(PERSONAL_TEXT);
      const refusedPosted = postedActivities(fake.calls).some(
        (post) => post.type === "message" && post.text === refusal,
      );
      const nothingReached = vi.mocked(dispatcher.handleMessage).mock.calls.length === 0;

      expect(outcome).toBe("refused");
      expect(refusedPosted).toBe(true);
      expect(serviceCalls(fake.calls).map((call) => call.url)).toEqual([ACTIVITIES_URL]);
      expect(nothingReached).toBe(true);

      const observed = `the person ${refusedPosted ? "receives the refusal" : "does not receive the refusal"} and ${nothingReached ? "nothing reaches an assistant" : "a message reaches an assistant"}`;
      expect(observed).toBe(row.expect);
    },
  );

  it("refuses a message whose sender has no aadObjectId", async () => {
    const { adapter, dispatcher, fake } = makeHarness();
    await adapter.start();

    const missing = copyActivity("personal-message");
    delete nested(missing, "from").aadObjectId;

    expect(receiveTeamsActivity(APP.app_id, missing)).toBe("refused");
    await vi.waitFor(() => expect(serviceCalls(fake.calls)).toHaveLength(1));
    expect(dispatcher.handleMessage).not.toHaveBeenCalled();
    expect(postedActivities(fake.calls)).toMatchObject([{ type: "message", text: pickRefusalMessage(PERSONAL_TEXT) }]);
  });

  it("refuses a message that matches more than one assistant", async () => {
    const fake = fakeFetch(standardAnswer);
    const first = makeHarness({ fake });
    const second = makeHarness({ agent: { ...AGENT, id: "agent-2" }, fake });
    await first.adapter.start();
    await second.adapter.start();

    expect(receiveTeamsActivity(APP.app_id, loadActivity("personal-message"))).toBe("refused");
    await vi.waitFor(() => expect(serviceCalls(fake.calls)).toHaveLength(1));

    expect(first.dispatcher.handleMessage).not.toHaveBeenCalled();
    expect(second.dispatcher.handleMessage).not.toHaveBeenCalled();
    expect(postedActivities(fake.calls)).toMatchObject([{ type: "message", text: pickRefusalMessage(PERSONAL_TEXT) }]);
  });
});

describe("Teams adapter: sending", () => {
  specTest("ACP-TEAMS-009", "posts the answer into the conversation after the last typing indicator", async (row) => {
    let adapter!: ChatAdapter;
    let result: DeliveryResult | undefined;
    const dispatcher = fakeDispatcher(async (_agentId, userId) => {
      result = await adapter.makeSendTarget(userId)("Ecco il riepilogo di oggi.");
      return { ok: true };
    });
    const harness = makeHarness({ dispatcher });
    adapter = harness.adapter;

    await adapter.start();
    expect(receiveTeamsActivity(APP.app_id, loadActivity("personal-message"))).toBe("accepted");
    await vi.waitFor(() => expect(result).toBeDefined());

    const sends = serviceCalls(harness.fake.calls);
    const kinds = sends.map((call) => (JSON.parse(call.body ?? "{}") as { type?: string }).type);
    const lastTyping = kinds.reduce((last, kind, index) => (kind === "typing" ? index : last), -1);
    const messageIndex = kinds.indexOf("message");
    const answer = sends[messageIndex];
    const posted =
      answer?.url === ACTIVITIES_URL &&
      answer?.method === "POST" &&
      JSON.stringify(JSON.parse(answer.body ?? "{}")) ===
        JSON.stringify({ type: "message", text: "Ecco il riepilogo di oggi.", textFormat: "markdown" });
    const underToken = answer?.headers.get("authorization") === `Bearer ${TOKEN}`;
    const afterTyping =
      lastTyping >= 0 && messageIndex > lastTyping && !kinds.slice(messageIndex + 1).includes("typing");

    expect(result).toEqual({ ok: true });
    expect(kinds[0]).toBe("typing");
    expect(sends.map((call) => call.url)).toEqual([ACTIVITIES_URL, ACTIVITIES_URL]);
    expect(sends.map((call) => call.method)).toEqual(["POST", "POST"]);
    expect(sends.map((call) => call.headers.get("authorization"))).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(JSON.parse(sends[1]!.body!)).toEqual({
      type: "message",
      text: "Ecco il riepilogo di oggi.",
      textFormat: "markdown",
    });

    const observed = `the answer is ${posted ? "posted as a message into that conversation at its serviceUrl" : "not posted as a message into that conversation at its serviceUrl"}, ${underToken ? "under the app's token" : "not under the app's token"}, ${afterTyping ? "after the last typing indicator" : "before the last typing indicator"}`;
    expect(observed).toBe(row.expect);
  });

  specTest("ACP-TEAMS-010", "refuses a send to a person who never wrote and posts nothing", async (row) => {
    const { adapter, fake } = makeHarness();
    await adapter.start();

    const result = await adapter.makeSendTarget(SECOND_AAD)("Un promemoria.");
    const sends = serviceCalls(fake.calls);
    const failed = !result.ok;
    const saysWrite = !result.ok && /write[\s\S]*first/i.test(result.error.message);
    const nothingSent = sends.length === 0;

    expect(failed).toBe(true);
    expect(saysWrite).toBe(true);
    expect(nothingSent).toBe(true);

    const observed = `the send ${failed ? "fails" : "succeeds"} ${saysWrite ? "saying the person has to write to the assistant first" : "without saying the person has to write to the assistant first"}, and ${nothingSent ? "nothing is sent" : "something is sent"}`;
    expect(observed).toBe(row.expect);
  });

  it("reports a refused send as a failure instead of throwing", async () => {
    let refuse = false;
    const { adapter, dispatcher, fake } = makeHarness({
      answer: (call) => {
        if (call.url === TOKEN_URL) return tokenAnswer();
        if (refuse) return json({ error: { code: "Forbidden" } }, 403);
        return json({ id: STATUS_ID });
      },
    });
    await adapter.start();
    expect(receiveTeamsActivity(APP.app_id, loadActivity("personal-message"))).toBe("accepted");
    await vi.waitFor(() => expect(dispatcher.handleMessage).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    refuse = true;
    const result = await adapter.makeSendTarget(OWNER_ENTRY)("Una risposta.");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(Error);
    expect(serviceCalls(fake.calls).length).toBeGreaterThan(0);
  });
});

describe("Teams adapter: the conversation store", () => {
  specTest("ACP-TEAMS-011", "posts after a restart into the conversation the person last wrote from", async (row) => {
    const fake = fakeFetch(standardAnswer);
    const first = makeHarness({ fake });
    await first.adapter.start();
    expect(receiveTeamsActivity(APP.app_id, loadActivity("personal-message"))).toBe("accepted");
    await vi.waitFor(() => expect(first.dispatcher.handleMessage).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    const file = join(stateDir, "teams-conversations.json");
    await vi.waitFor(() => expect(statSync(file).mode & 0o777).toBe(0o600));
    await first.adapter.stop();

    const second = makeHarness({ fake });
    await second.adapter.start();
    const before = serviceCalls(fake.calls).length;
    const result = await second.adapter.makeSendTarget(OWNER_ENTRY)("Promemoria: riunione alle 15.");
    const sends = serviceCalls(fake.calls).slice(before);
    const posted =
      result.ok &&
      sends.length === 1 &&
      sends[0]?.url === ACTIVITIES_URL &&
      JSON.stringify(JSON.parse(sends[0]?.body ?? "{}")) ===
        JSON.stringify({ type: "message", text: "Promemoria: riunione alle 15.", textFormat: "markdown" });

    expect(result).toEqual({ ok: true });
    expect(sends).toHaveLength(1);
    expect(sends[0]!.url).toBe(ACTIVITIES_URL);
    expect(sends[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(sends[0]!.body!)).toEqual({
      type: "message",
      text: "Promemoria: riunione alle 15.",
      textFormat: "markdown",
    });

    expect(statSync(file).mode & 0o777).toBe(0o600);

    const observed = `the message is ${posted ? "posted into the conversation the person last wrote from" : "not posted into the conversation the person last wrote from"}`;
    expect(observed).toBe(row.expect);
  });

  it("delivers each person's message to their own assistant", async () => {
    const fake = fakeFetch(standardAnswer);
    const first = makeHarness({ fake });
    const second = makeHarness({ agent: { ...AGENT, id: "agent-2", allowed_users: [SECOND_ENTRY] }, fake });
    await first.adapter.start();
    await second.adapter.start();

    expect(receiveTeamsActivity(APP.app_id, loadActivity("personal-message"))).toBe("accepted");
    await vi.waitFor(() =>
      expect(first.dispatcher.handleMessage).toHaveBeenCalledWith("agent-1", OWNER_ENTRY, PERSONAL_TEXT),
    );

    const secondMessage = copyActivity("personal-message");
    nested(secondMessage, "from").aadObjectId = SECOND_AAD;
    expect(receiveTeamsActivity(APP.app_id, secondMessage)).toBe("accepted");
    await vi.waitFor(() =>
      expect(second.dispatcher.handleMessage).toHaveBeenCalledWith("agent-2", SECOND_ENTRY, PERSONAL_TEXT),
    );

    expect(vi.mocked(first.dispatcher.handleMessage).mock.calls).toHaveLength(1);
    expect(vi.mocked(second.dispatcher.handleMessage).mock.calls).toHaveLength(1);
  });
});

describe("Teams adapter: the status line", () => {
  it("posts, edits and deletes the status line of a known conversation", async () => {
    const { adapter, dispatcher, fake } = makeHarness();
    await adapter.start();
    expect(receiveTeamsActivity(APP.app_id, loadActivity("personal-message"))).toBe("accepted");
    await vi.waitFor(() => expect(dispatcher.handleMessage).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const before = serviceCalls(fake.calls).length;
    const line = adapter.statusLine?.(OWNER_ENTRY);
    expect(line).toBeDefined();
    await line!.show("Cerco nei documenti…");
    await line!.show("Ancora un momento…");
    await line!.close();

    const sends = serviceCalls(fake.calls).slice(before);
    const activityUrl = `${ACTIVITIES_URL}/${encodeURIComponent(STATUS_ID)}`;
    expect(sends.map((call) => call.method)).toEqual(["POST", "PUT", "DELETE"]);
    expect(sends.map((call) => call.url)).toEqual([ACTIVITIES_URL, activityUrl, activityUrl]);
    expect(JSON.parse(sends[0]!.body!)).toMatchObject({ type: "message", text: "Cerco nei documenti…" });
    expect(JSON.parse(sends[1]!.body!)).toMatchObject({ type: "message", text: "Ancora un momento…" });

    expect(adapter.statusLine?.(SECOND_AAD)).toBeUndefined();
  });
});

describe("Teams adapter: start", () => {
  specTest("ACP-TEAMS-012", "rejects a start when Entra refuses the app's credentials", async (row) => {
    const { adapter, dispatcher } = makeHarness({
      answer: (call) => (call.url === TOKEN_URL ? json({ error: "unauthorized_client" }, 401) : json({})),
    });

    const error = await adapter.start().catch((caught: unknown) => caught);
    const message = error instanceof Error ? error.message : "";

    expect(error).toBeInstanceOf(Error);
    expect(message).toContain('agent "agent-1"');
    expect(message).toContain("unauthorized_client");
    expect(message).not.toContain(APP.app_password);
    expect(adapter.ready?.()).toBe(false);
    expect(teamsAppIds()).not.toContain(APP.app_id);

    const outcome = receiveTeamsActivity(APP.app_id, loadActivity("personal-message"));
    expect(outcome).toBe("ignored");
    expect(dispatcher.handleMessage).not.toHaveBeenCalled();

    const failed = error instanceof Error;
    const namesAgent = message.includes('agent "agent-1"');
    const namesCode = message.includes("unauthorized_client");
    const notAccepted = outcome === "ignored";
    const observed = `start ${failed ? "fails" : "does not fail"} ${namesAgent ? "naming the agent" : "without naming the agent"} and ${namesCode ? "Entra's error code" : "without Entra's error code"}, and ${notAccepted ? "no message is accepted for it" : "a message is accepted for it"}`;
    expect(observed).toBe(row.expect);
  });

  it("refuses a missing app before asking Entra anything", async () => {
    const { adapter, fake } = makeHarness({ app: undefined });

    const error = await adapter.start().catch((caught: unknown) => caught);
    const message = error instanceof Error ? error.message : "";

    expect(error).toBeInstanceOf(Error);
    expect(message).toContain("app_id");
    expect(message).toContain("app_password");
    expect(message).toContain("tenant_id");
    expect(fake.calls).toHaveLength(0);
    expect(adapter.ready?.()).toBe(false);
  });

  it("refuses an app id that is not a GUID before asking Entra anything", async () => {
    const { adapter, fake } = makeHarness({ app: { ...APP, app_id: "not-a-guid" } });

    const error = await adapter.start().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("app_id");
    expect(fake.calls).toHaveLength(0);
  });

  it("registers the app id while started and forgets it on stop", async () => {
    const { adapter } = makeHarness();

    await adapter.start();
    expect(adapter.ready?.()).toBe(true);
    expect(teamsAppIds()).toContain(APP.app_id);

    await adapter.stop();
    expect(teamsAppIds()).not.toContain(APP.app_id);
    expect(adapter.ready?.()).toBe(false);
  });
});
