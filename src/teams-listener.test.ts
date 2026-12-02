// The Teams endpoint, driven the way the Bot Framework drives it: one route for
// every started assistant, a signed activity per message, and the listener
// answering before the turn runs. The adapter is the real one; only the network
// is fake, and it answers every Microsoft URL, so no request leaves the machine.
// The POSTs themselves go to the listener on loopback, through the global fetch.

import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatAdapter, DeliveryResult } from "./chat-adapter.js";
import type { AgentConfig } from "./config.js";
import type { Dispatcher } from "./dispatcher.js";
import { createTeamsAdapter, teamsListenerPort } from "./teams-adapter.js";
import { ENTRA_LOGIN_ROOT, type TeamsApp } from "./teams-connector.js";
import { TEAMS_MESSAGES_PATH } from "./teams-listener.js";
import { BOT_FRAMEWORK_ISSUER, BOT_FRAMEWORK_OPENID_METADATA_URL } from "./teams-verify.js";
import { specTest } from "./test-support/spec-rows.js";

const APP: TeamsApp = {
  app_id: "11111111-2222-4333-8444-555555555555",
  app_password: "not-a-real-password",
  tenant_id: "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0",
};

const APP_2: TeamsApp = {
  app_id: "33333333-4444-4555-8666-777777777777",
  app_password: "not-a-real-password",
  tenant_id: APP.tenant_id,
};

// The allowlist entry is upper case so the test proves it is passed on exactly
// as the operator wrote it, not as the activity spells the same id.
const OWNER_ENTRY = "6B0C3F2E-1D4A-4C8E-9F51-0A2B3C4D5E6F";
const SERVICE_URL = "https://smba.trafficmanager.net/emea/";
const TOKEN_URL = `${ENTRA_LOGIN_ROOT}/${APP.tenant_id}/oauth2/v2.0/token`;
const TOKEN = "token-one";
const STATUS_ID = "1764494105000";
const PERSONAL_TEXT = "Ciao, mi prepari il riepilogo di oggi?";

const KEYS_URL = "https://login.botframework.com/v1/.well-known/keys";
const KID = "teams-signing-key";
const KID_NOT_TEAMS = "teams-webchat-key";

const signing = generateKeyPairSync("rsa", { modulusLength: 2048 });
const notTeams = generateKeyPairSync("rsa", { modulusLength: 2048 });
const unpublished = generateKeyPairSync("rsa", { modulusLength: 2048 });

const PUBLISHED = [
  { kid: KID, publicKey: signing.publicKey, endorsements: ["msteams", "webchat"] },
  { kid: KID_NOT_TEAMS, publicKey: notTeams.publicKey, endorsements: ["webchat", "skype"] },
];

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

const AGENT_2: AgentConfig = { ...AGENT, id: "agent-2" };

type Activity = Record<string, unknown>;

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}

type Answer = (call: RecordedCall, index: number) => Response;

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

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function tokenAnswer(): Response {
  return json({ token_type: "Bearer", expires_in: 3599, access_token: TOKEN });
}

interface PublishedKey {
  kid: string;
  publicKey: KeyObject;
  endorsements: string[];
}

function keysDocument(keys: PublishedKey[]): unknown {
  return {
    keys: keys.map(({ kid, publicKey, endorsements }) => {
      const { n, e } = publicKey.export({ format: "jwk" });
      return { kty: "RSA", kid, n, e, endorsements };
    }),
  };
}

function standardAnswer(call: RecordedCall): Response {
  if (call.url === TOKEN_URL) return tokenAnswer();
  if (call.url === BOT_FRAMEWORK_OPENID_METADATA_URL) {
    return json({
      issuer: BOT_FRAMEWORK_ISSUER,
      jwks_uri: KEYS_URL,
      id_token_signing_alg_values_supported: ["RS256"],
    });
  }
  if (call.url === KEYS_URL) {
    return json(keysDocument(PUBLISHED), 200, { "cache-control": "public, max-age=3600" });
  }
  return json({ id: STATUS_ID });
}

function externalCalls(fake: ReturnType<typeof fakeFetch>): RecordedCall[] {
  return fake.calls.filter(
    (call) => call.url !== TOKEN_URL && call.url !== BOT_FRAMEWORK_OPENID_METADATA_URL && call.url !== KEYS_URL,
  );
}

function loadActivity(): Activity {
  return JSON.parse(
    readFileSync(new URL("./__tests__/teams-activities/personal-message.json", import.meta.url), "utf8"),
  ) as Activity;
}

function copyActivity(): Activity {
  return structuredClone(loadActivity());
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

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

interface TokenOptions {
  iss?: string;
  aud?: string;
  exp?: number;
  nbf?: number;
  serviceurl?: string;
  kid?: string;
  signWith?: KeyObject;
  alg?: string;
}

/** A JWT shaped like the Bot Framework's, with only the parts a case changes. */
function botToken(options: TokenOptions = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: options.alg ?? "RS256", typ: "JWT", kid: options.kid ?? KID });
  const body = b64({
    iss: options.iss ?? BOT_FRAMEWORK_ISSUER,
    aud: options.aud ?? APP.app_id,
    exp: options.exp ?? now + 300,
    nbf: options.nbf ?? now - 10,
    serviceurl: options.serviceurl ?? SERVICE_URL,
  });
  if (options.alg === "none") return `${header}.${body}.`;
  const signature = createSign("RSA-SHA256")
    .update(`${header}.${body}`)
    .sign(options.signWith ?? signing.privateKey)
    .toString("base64url");
  return `${header}.${body}.${signature}`;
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

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function post(
  activity: unknown,
  authorization: string | undefined,
  path = TEAMS_MESSAGES_PATH,
): Promise<{ status: number; body: string }> {
  const resp = await fetch(`http://127.0.0.1:${teamsListenerPort()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
    body: JSON.stringify(activity),
  });
  return { status: resp.status, body: await resp.text() };
}

async function get(path: string): Promise<{ status: number; body: string }> {
  const resp = await fetch(`http://127.0.0.1:${teamsListenerPort()}${path}`);
  return { status: resp.status, body: await resp.text() };
}

/** Posts once and reports what a refusal must look like, as the spec sentence expects it. */
async function refusalOutcome(authorization: string | undefined): Promise<string> {
  const harness = makeHarness();
  await harness.adapter.start();
  const response = await post(copyActivity(), authorization);
  await settle();

  const refused = response.status === 401 && response.body === "";
  const nothingReached = vi.mocked(harness.dispatcher.handleMessage).mock.calls.length === 0;
  const nothingSent = externalCalls(harness.fake).length === 0;

  expect(response.status).toBe(401);
  expect(response.body).toBe("");
  expect(nothingReached).toBe(true);
  expect(nothingSent).toBe(true);

  return `the listener ${refused ? "answers 401 with an empty body" : "does not answer 401 with an empty body"}, ${nothingReached ? "nothing reaches an assistant" : "a message reaches an assistant"} and ${nothingSent ? "nothing is sent" : "something is sent"}`;
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "teams-listener-"));
  adapters.length = 0;
});

afterEach(async () => {
  // The route registry is module-wide, so every adapter a test started is
  // stopped here too, even when the test already stopped it.
  await Promise.all(adapters.map((adapter) => adapter.stop().catch(() => {})));
  adapters.length = 0;
  rmSync(stateDir, { recursive: true, force: true });
});

describe("Teams listener: an accepted activity", () => {
  specTest(
    "ACP-TEAMS-013",
    "answers 200 with an empty body before the turn ends, and hands the message to the assistant",
    async (row) => {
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
      const harness = makeHarness({ dispatcher });
      await harness.adapter.start();

      const response = await post(copyActivity(), `Bearer ${botToken()}`);
      await vi.waitFor(() =>
        expect(dispatcher.handleMessage).toHaveBeenCalledWith(AGENT.id, OWNER_ENTRY, PERSONAL_TEXT),
      );

      const answered = response.status === 200 && response.body === "";
      const beforeTurn = finished === false;
      const reached = vi
        .mocked(dispatcher.handleMessage)
        .mock.calls.some(
          ([agentId, userId, text]) => agentId === AGENT.id && userId === OWNER_ENTRY && text === PERSONAL_TEXT,
        );

      expect(response.status).toBe(200);
      expect(response.body).toBe("");
      expect(beforeTurn).toBe(true);

      const observed = `the listener ${answered ? "answers 200 with an empty body" : "does not answer 200 with an empty body"} ${beforeTurn ? "before the turn ends" : "only after the turn ends"}, and the message ${reached ? "reaches that assistant" : "does not reach that assistant"}`;
      expect(observed).toBe(row.expect);

      release();
      await vi.waitFor(() => expect(finished).toBe(true));
    },
  );
});

describe("Teams listener: a request the token does not verify", () => {
  specTest("ACP-TEAMS-014", "refuses an activity with no Authorization header", async (row) => {
    expect(await refusalOutcome(undefined)).toBe(row.expect);
  });

  specTest("ACP-TEAMS-015", "refuses an activity whose token comes from another issuer", async (row) => {
    const token = botToken({ iss: "https://api.botframework.example.com" });
    expect(await refusalOutcome(`Bearer ${token}`)).toBe(row.expect);
  });

  specTest("ACP-TEAMS-016", "refuses an activity whose token is for an app id no assistant uses", async (row) => {
    const token = botToken({ aud: "22222222-3333-4444-8555-666666666666" });
    expect(await refusalOutcome(`Bearer ${token}`)).toBe(row.expect);
  });

  specTest("ACP-TEAMS-017", "refuses an activity whose token expired more than five minutes ago", async (row) => {
    const now = Math.floor(Date.now() / 1000);
    const token = botToken({ exp: now - 360, nbf: now - 3600 });
    expect(await refusalOutcome(`Bearer ${token}`)).toBe(row.expect);
  });

  specTest("ACP-TEAMS-018", "refuses an activity whose key is not endorsed for msteams", async (row) => {
    const token = botToken({ kid: KID_NOT_TEAMS, signWith: notTeams.privateKey });
    expect(await refusalOutcome(`Bearer ${token}`)).toBe(row.expect);
  });

  specTest("ACP-TEAMS-019", "refuses an activity whose token serviceurl is not the activity's", async (row) => {
    const token = botToken({ serviceurl: "https://smba.trafficmanager.net/amer/" });
    expect(await refusalOutcome(`Bearer ${token}`)).toBe(row.expect);
  });

  specTest(
    "ACP-TEAMS-020",
    "refuses an activity whose token names a key the Bot Framework does not publish",
    async (row) => {
      const token = botToken({ kid: "unpublished-key", signWith: unpublished.privateKey });
      expect(await refusalOutcome(`Bearer ${token}`)).toBe(row.expect);
    },
  );

  specTest("ACP-TEAMS-021", "refuses a forged signature and a token that says alg none", async (row) => {
    const harness = makeHarness();
    await harness.adapter.start();

    const forged = botToken({ kid: KID, signWith: unpublished.privateKey });
    const none = botToken({ alg: "none" });
    const responses = [];
    for (const token of [forged, none]) {
      responses.push(await post(copyActivity(), `Bearer ${token}`));
    }
    await settle();

    const refused = responses.every((response) => response.status === 401 && response.body === "");
    const nothingReached = vi.mocked(harness.dispatcher.handleMessage).mock.calls.length === 0;
    const nothingSent = externalCalls(harness.fake).length === 0;

    expect(responses.map((response) => response.status)).toEqual([401, 401]);
    expect(responses.map((response) => response.body)).toEqual(["", ""]);
    expect(nothingReached).toBe(true);
    expect(nothingSent).toBe(true);

    const observed = `both times the listener ${refused ? "answers 401 with an empty body" : "does not answer 401 with an empty body"}, ${nothingReached ? "nothing reaches an assistant" : "a message reaches an assistant"} and ${nothingSent ? "nothing is sent" : "something is sent"}`;
    expect(observed).toBe(row.expect);
  });
});

describe("Teams listener: the port follows the assistants", () => {
  specTest(
    "ACP-TEAMS-022",
    "listens only while an assistant is started, and only on the messages route",
    async (row) => {
      const before = teamsListenerPort();
      const harness = makeHarness();
      await harness.adapter.start();
      const during = teamsListenerPort();
      const port = during!;

      const onMessages = await get(TEAMS_MESSAGES_PATH);
      const otherPath = await post(copyActivity(), `Bearer ${botToken()}`, "/teams/other");
      const root = await post(copyActivity(), `Bearer ${botToken()}`, "/");

      await harness.adapter.stop();
      const after = teamsListenerPort();
      const connection = await fetch(`http://127.0.0.1:${port}${TEAMS_MESSAGES_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${botToken()}` },
        body: JSON.stringify(copyActivity()),
      }).catch((caught: unknown) => caught);

      const closedBefore = before === undefined;
      const closedAfter = after === undefined && connection instanceof Error;
      const otherPaths404 = [onMessages.status, otherPath.status, root.status].every((status) => status === 404);

      expect(closedBefore).toBe(true);
      expect(typeof during).toBe("number");
      expect(otherPaths404).toBe(true);
      expect(after).toBeUndefined();
      expect(connection).toBeInstanceOf(Error);

      const observed = `${closedBefore && closedAfter ? "nothing listens on the Teams port before it starts or after it stops" : "something listens on the Teams port before it starts or after it stops"}, and while it is started ${otherPaths404 ? "a request to any path but POST /teams/messages is answered 404" : "a request to another path is not answered 404"}`;
      expect(observed).toBe(row.expect);
    },
  );
});

describe("Teams listener: other requests", () => {
  it("answers 400 for a verified request whose body is not JSON", async () => {
    const harness = makeHarness();
    await harness.adapter.start();

    const resp = await fetch(`http://127.0.0.1:${teamsListenerPort()}${TEAMS_MESSAGES_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${botToken()}` },
      body: "not json",
    });
    expect(resp.status).toBe(400);
    expect(await resp.text()).toBe("");

    await settle();
    expect(harness.dispatcher.handleMessage).not.toHaveBeenCalled();
  });

  it("refuses a verified activity whose channelId is not msteams", async () => {
    const harness = makeHarness();
    await harness.adapter.start();

    const activity = copyActivity();
    activity.channelId = "webchat";
    const response = await post(activity, `Bearer ${botToken()}`);

    expect(response.status).toBe(401);
    expect(response.body).toBe("");
    await settle();
    expect(harness.dispatcher.handleMessage).not.toHaveBeenCalled();
    expect(externalCalls(harness.fake)).toHaveLength(0);
  });

  it("accepts a verified request whose path carries a query string", async () => {
    const harness = makeHarness();
    await harness.adapter.start();

    const response = await post(copyActivity(), `Bearer ${botToken()}`, `${TEAMS_MESSAGES_PATH}?x=1`);

    expect(response.status).toBe(200);
    expect(response.body).toBe("");
  });

  it("shares one listener between two app ids and keeps it open until the last stops", async () => {
    const fake = fakeFetch(standardAnswer);
    const first = makeHarness({ fake });
    const second = makeHarness({ agent: AGENT_2, app: APP_2, fake });
    await first.adapter.start();
    await second.adapter.start();

    const firstResponse = await post(copyActivity(), `Bearer ${botToken({ aud: APP.app_id })}`);
    const secondResponse = await post(copyActivity(), `Bearer ${botToken({ aud: APP_2.app_id })}`);
    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);

    await first.adapter.stop();
    expect(teamsListenerPort()).toBeGreaterThan(0);
    const stillOpen = await post(copyActivity(), `Bearer ${botToken({ aud: APP_2.app_id })}`);
    expect(stillOpen.status).toBe(200);

    const port = teamsListenerPort()!;
    await second.adapter.stop();
    expect(teamsListenerPort()).toBeUndefined();
    const connection = await fetch(`http://127.0.0.1:${port}${TEAMS_MESSAGES_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${botToken({ aud: APP_2.app_id })}` },
      body: JSON.stringify(copyActivity()),
    }).catch((caught: unknown) => caught);
    expect(connection).toBeInstanceOf(Error);
  });
});
