// The Teams connector is the only part of the channel that talks to the chat
// service: it exchanges the app's credentials for a token, then posts, rewrites
// and deletes activities in a conversation. These tests drive it through a fake
// fetch so no request leaves the machine, and they pin the token's address and
// scope, the refusal messages, and the single retry after a 401.

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOT_FRAMEWORK_SCOPE,
  ENTRA_LOGIN_ROOT,
  isTrustedServiceUrl,
  rawRequestTarget,
  TeamsApiError,
  TeamsConnector,
} from "./teams-connector.js";
import { specTest } from "./test-support/spec-rows.js";

const APP = {
  app_id: "11111111-2222-4333-8444-555555555555",
  app_password: "not-a-real-password",
  tenant_id: "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0",
};

const TOKEN_URL = `${ENTRA_LOGIN_ROOT}/${APP.tenant_id}/oauth2/v2.0/token`;
const SERVICE_URL = "https://smba.trafficmanager.net/emea/";
const CONVERSATION_ID = "a:1Fictional-Personal-Conversation-Id";
const ACTIVITIES_URL = `${SERVICE_URL}v3/conversations/${encodeURIComponent(CONVERSATION_ID)}/activities`;
const REF = { serviceUrl: SERVICE_URL, conversationId: CONVERSATION_ID };
const ACTIVITY = { type: "message", text: "A fictional reply." };

const UNTRUSTED_SERVICE_URLS = [
  "https://attacker.example.com/",
  "http://smba.trafficmanager.net/emea/",
  "https://smba.trafficmanager.net.example.com/",
  "https://user:pass@smba.trafficmanager.net/emea/",
  "https://smba.trafficmanager.net:8443/emea/",
  "not a url",
] as const;

const TRUSTED_SERVICE_URLS = [
  "https://smba.trafficmanager.net/emea/",
  "https://smba.trafficmanager.net/teams/",
  "https://smba.infra.gcc.teams.microsoft.com/gcc",
  "https://smba.infra.gov.teams.microsoft.us/gcch",
  "https://europe.webchat.botframework.com/",
] as const;

let clock = 1_000_000;

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
  redirect: RequestInit["redirect"];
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
      redirect: init?.redirect,
    };
    calls.push(call);
    return answer(call, calls.length - 1);
  });
  return { fetch, calls };
}

function connectorWith(answer: Answer) {
  const fake = fakeFetch(answer);
  const connector = new TeamsConnector(APP, {
    fetch: fake.fetch as unknown as typeof fetch,
    now: () => clock,
  });
  return { fake, connector };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function tokenAnswer(accessToken: string, expiresIn = 3599) {
  return { token_type: "Bearer", expires_in: expiresIn, access_token: accessToken };
}

function tokenCalls(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter((call) => call.url === TOKEN_URL);
}

function serviceCalls(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter((call) => call.url !== TOKEN_URL);
}

beforeEach(() => {
  clock = 1_000_000;
});

describe("Teams connector: the app's token", () => {
  specTest(
    "ACP-TEAMS-001",
    "asks the identity endpoint once, at the app's tenant and for the Bot Framework scope, and both replies carry the token",
    async (row) => {
      const { fake, connector } = connectorWith((call) =>
        call.url === TOKEN_URL ? json(tokenAnswer("token-one")) : json({ id: "1764494105000" }),
      );

      expect(await connector.send(REF, ACTIVITY)).toBe("1764494105000");
      expect(await connector.send(REF, { ...ACTIVITY, text: "A second fictional reply." })).toBe("1764494105000");

      const tokens = tokenCalls(fake.calls);
      const sends = serviceCalls(fake.calls);
      const form = new URLSearchParams(tokens[0]!.body!);

      expect(tokens).toHaveLength(1);
      expect(tokens[0]!.url).toBe(TOKEN_URL);
      expect(tokens[0]!.method).toBe("POST");
      expect(tokens[0]!.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
      expect(form.get("grant_type")).toBe("client_credentials");
      expect(form.get("client_id")).toBe(APP.app_id);
      expect(form.get("client_secret")).toBe(APP.app_password);
      expect(form.get("scope")).toBe(BOT_FRAMEWORK_SCOPE);

      expect(sends.map((call) => call.url)).toEqual([ACTIVITIES_URL, ACTIVITIES_URL]);
      expect(sends.map((call) => call.method)).toEqual(["POST", "POST"]);
      expect(sends.map((call) => call.headers.get("authorization"))).toEqual(["Bearer token-one", "Bearer token-one"]);
      expect(sends.map((call) => call.headers.get("content-type"))).toEqual(["application/json", "application/json"]);
      expect(sends.map((call) => call.body)).toEqual([
        JSON.stringify(ACTIVITY),
        JSON.stringify({ ...ACTIVITY, text: "A second fictional reply." }),
      ]);

      const askedOnce = tokens.length === 1;
      const atTenant = tokens[0]?.url === TOKEN_URL;
      const forScope = form.get("scope") === BOT_FRAMEWORK_SCOPE;
      const bothCarry =
        sends.length === 2 && sends.every((call) => call.headers.get("authorization") === "Bearer token-one");
      const observed = `the token is asked of Microsoft Entra ${askedOnce ? "once" : `${tokens.length} times`}, ${atTenant ? "at the app's own tenant" : "at another address"} and ${forScope ? "for the Bot Framework scope" : "for another scope"}, and ${bothCarry ? "both replies carry it" : "the replies do not both carry it"}`;
      expect(observed).toBe(row.expect);
    },
  );

  it("reuses a token until five minutes before it expires, then fetches exactly one more", async () => {
    let tokenCount = 0;
    const { fake, connector } = connectorWith((call) => {
      if (call.url === TOKEN_URL) {
        tokenCount += 1;
        return json(tokenAnswer(tokenCount === 1 ? "token-one" : "token-two"));
      }
      return json({ id: "1764494105000" });
    });

    await connector.send(REF, ACTIVITY);
    clock += (3599 - 300) * 1000 - 1;
    await connector.send(REF, ACTIVITY);
    expect(tokenCalls(fake.calls)).toHaveLength(1);

    clock += 2;
    await connector.send(REF, ACTIVITY);
    expect(tokenCalls(fake.calls)).toHaveLength(2);
    expect(serviceCalls(fake.calls).map((call) => call.headers.get("authorization"))).toEqual([
      "Bearer token-one",
      "Bearer token-one",
      "Bearer token-two",
    ]);
  });

  it("shares one token request between two concurrent callers", async () => {
    const { fake, connector } = connectorWith(() => json(tokenAnswer("token-one")));

    const [first, second] = await Promise.all([connector.token(), connector.token()]);

    expect([first, second]).toEqual(["token-one", "token-one"]);
    expect(fake.calls).toHaveLength(1);
  });

  specTest("ACP-TEAMS-003", "reports a refused credential with the status and code but not the secret", async (row) => {
    const { fake, connector } = connectorWith(() =>
      json(
        {
          error: "invalid_client",
          error_description: "AADSTS7000215: Invalid client secret provided. Trace ID: 0000",
        },
        401,
      ),
    );

    const error = await connector.token().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TeamsApiError);
    const apiError = error as TeamsApiError;
    expect(apiError.httpStatus).toBe(401);
    expect(apiError.code).toBe("invalid_client");
    expect(apiError.message).toContain("401");
    expect(apiError.message).toContain("invalid_client");
    expect(apiError.message).not.toContain(APP.app_password);
    expect(apiError.message).not.toContain("AADSTS7000215");
    expect(fake.calls).toHaveLength(1);

    const namesStatus = apiError.message.includes("401");
    const namesCode = apiError.message.includes("invalid_client");
    const leaksSecret = apiError.message.includes(APP.app_password);
    const observed = `the error ${namesStatus ? "names the HTTP status" : "does not name the HTTP status"} and ${namesCode ? "Entra's error code" : "no error code"}, and ${leaksSecret ? "names the app's password" : "never the app's password"}`;
    expect(observed).toBe(row.expect);
  });
});

describe("Teams connector: sending, rewriting and deleting activities", () => {
  it("builds the same activities URL whether or not the service URL ends in a slash", async () => {
    const { fake, connector } = connectorWith((call) =>
      call.url === TOKEN_URL ? json(tokenAnswer("token-one")) : json({ id: "1764494105000" }),
    );

    await connector.send(REF, ACTIVITY);
    await connector.send(
      { serviceUrl: "https://smba.trafficmanager.net/emea", conversationId: CONVERSATION_ID },
      ACTIVITY,
    );

    expect(serviceCalls(fake.calls).map((call) => call.url)).toEqual([ACTIVITIES_URL, ACTIVITIES_URL]);
  });

  it("resolves undefined when the response has no id or an empty body", async () => {
    const answers = [json({}), new Response("", { status: 200 })];
    let answerIndex = 0;
    const { connector } = connectorWith((call) => {
      if (call.url === TOKEN_URL) return json(tokenAnswer("token-one"));
      return answers[answerIndex++]!;
    });

    expect(await connector.send(REF, ACTIVITY)).toBeUndefined();
    expect(await connector.send(REF, ACTIVITY)).toBeUndefined();
  });

  it("rewrites an activity with PUT and deletes it with DELETE, both under the conversation", async () => {
    const activityId = "1764494105000";
    const { fake, connector } = connectorWith((call) =>
      call.url === TOKEN_URL ? json(tokenAnswer("token-one")) : new Response("", { status: 200 }),
    );

    await connector.update(REF, activityId, { type: "message", text: "An edited fictional reply." });
    await connector.remove(REF, activityId);

    const [updateCall, removeCall] = serviceCalls(fake.calls);
    const activityUrl = `${ACTIVITIES_URL}/${encodeURIComponent(activityId)}`;

    expect(updateCall!.method).toBe("PUT");
    expect(updateCall!.url).toBe(activityUrl);
    expect(updateCall!.headers.get("authorization")).toBe("Bearer token-one");
    expect(JSON.parse(updateCall!.body!)).toEqual({
      type: "message",
      text: "An edited fictional reply.",
      id: activityId,
    });

    expect(removeCall!.method).toBe("DELETE");
    expect(removeCall!.url).toBe(activityUrl);
    expect(removeCall!.headers.get("authorization")).toBe("Bearer token-one");
  });
});

describe("Teams connector: refused calls", () => {
  specTest(
    "ACP-TEAMS-002",
    "refuses an untrusted service address before asking for a token or sending anything",
    async (row) => {
      let totalCalls = 0;

      for (const serviceUrl of UNTRUSTED_SERVICE_URLS) {
        const { fake, connector } = connectorWith(() => {
          throw new Error("fetch must not be called");
        });
        const ref = { serviceUrl, conversationId: CONVERSATION_ID };

        for (const action of [
          () => connector.send(ref, ACTIVITY),
          () => connector.update(ref, "1764494105000", ACTIVITY),
          () => connector.remove(ref, "1764494105000"),
        ]) {
          const error = await action().catch((caught: unknown) => caught);
          expect(error).toBeInstanceOf(TeamsApiError);
          expect((error as TeamsApiError).httpStatus).toBeUndefined();
        }

        expect(fake.calls).toHaveLength(0);
        totalCalls += fake.calls.length;
      }

      const observed = `${totalCalls === 0 ? "nothing is sent anywhere" : "something is sent"} and the app's token is ${totalCalls === 0 ? "never asked for" : "asked for"}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest("ACP-TEAMS-004", "asks for a new token and sends the reply once more after a 401", async (row) => {
    let tokenCount = 0;
    let sendCount = 0;
    const { fake, connector } = connectorWith((call) => {
      if (call.url === TOKEN_URL) {
        tokenCount += 1;
        return json(tokenAnswer(tokenCount === 1 ? "token-one" : "token-two"));
      }
      sendCount += 1;
      if (sendCount === 1) {
        return json({ error: { code: "Unauthorized", message: "The token expired." } }, 401);
      }
      return json({ id: "1764494105000" });
    });

    expect(await connector.send(REF, ACTIVITY)).toBe("1764494105000");

    const tokens = tokenCalls(fake.calls);
    const sends = serviceCalls(fake.calls);
    expect(tokens).toHaveLength(2);
    expect(sends).toHaveLength(2);
    expect(sends.map((call) => call.headers.get("authorization"))).toEqual(["Bearer token-one", "Bearer token-two"]);
    expect(sends.map((call) => call.body)).toEqual([JSON.stringify(ACTIVITY), JSON.stringify(ACTIVITY)]);

    const observed = `${tokens.length === 2 ? "a new token is asked for" : "no new token is asked for"} and the reply is ${sends.length === 2 ? "sent again, once" : "not sent again once"}`;
    expect(observed).toBe(row.expect);
  });

  it("reports a second 401 instead of retrying again", async () => {
    let tokenCount = 0;
    const { fake, connector } = connectorWith((call) => {
      if (call.url === TOKEN_URL) {
        tokenCount += 1;
        return json(tokenAnswer(tokenCount === 1 ? "token-one" : "token-two"));
      }
      return json({ error: { code: "Unauthorized", message: "The token expired." } }, 401);
    });

    const error = await connector.send(REF, ACTIVITY).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TeamsApiError);
    expect((error as TeamsApiError).httpStatus).toBe(401);
    expect(tokenCalls(fake.calls)).toHaveLength(2);
    expect(serviceCalls(fake.calls)).toHaveLength(2);
  });

  it("reports any other refusal with the status and the service's error code", async () => {
    const { fake, connector } = connectorWith((call) =>
      call.url === TOKEN_URL
        ? json(tokenAnswer("token-one"))
        : json({ error: { code: "BotNotInConversationRoster", message: "The bot is not in the roster." } }, 403),
    );

    const error = await connector.send(REF, ACTIVITY).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TeamsApiError);
    expect((error as TeamsApiError).httpStatus).toBe(403);
    expect((error as TeamsApiError).code).toBe("BotNotInConversationRoster");
    expect(serviceCalls(fake.calls)).toHaveLength(1);
  });
});

describe("isTrustedServiceUrl", () => {
  it.each(TRUSTED_SERVICE_URLS)("accepts %s", (url) => {
    expect(isTrustedServiceUrl(url)).toBe(true);
  });

  it.each([...UNTRUSTED_SERVICE_URLS, "https://botframework.com.evil.example/"])("refuses %s", (url) => {
    expect(isTrustedServiceUrl(url)).toBe(false);
  });
});

describe("Teams connector: downloading a file without a token", () => {
  const FILE_URL = "https://files.example.test/download?tempauth=secret-value";

  it("follows at most three same-origin redirects", async () => {
    const { fake, connector } = connectorWith(
      () => new Response(null, { status: 302, headers: { location: "/again?tempauth=secret-value" } }),
    );

    const error = await connector
      .download(FILE_URL, { maxBytes: 1024, withToken: false })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TeamsApiError);
    expect((error as TeamsApiError).httpStatus).toBe(302);
    expect(fake.calls).toHaveLength(4);
    expect(fake.calls.every((call) => call.redirect === "manual")).toBe(true);
  });

  it("refuses a redirect with no Location and one that is not 2xx, naming the status", async () => {
    const noLocation = connectorWith(() => new Response(null, { status: 302 }));
    const noLocationError = await noLocation.connector
      .download(FILE_URL, { maxBytes: 1024, withToken: false })
      .catch((caught: unknown) => caught);
    expect(noLocationError).toBeInstanceOf(TeamsApiError);
    expect((noLocationError as TeamsApiError).httpStatus).toBe(302);

    const notFound = connectorWith(() => new Response(null, { status: 404 }));
    const notFoundError = await notFound.connector
      .download(FILE_URL, { maxBytes: 1024, withToken: false })
      .catch((caught: unknown) => caught);
    expect(notFoundError).toBeInstanceOf(TeamsApiError);
    expect((notFoundError as TeamsApiError).httpStatus).toBe(404);
  });

  it("accepts a tempauth parameter whatever its casing, and sends no authorization header", async () => {
    const { fake, connector } = connectorWith(() => new Response("ok", { status: 200 }));

    const bytes = await connector.download("https://files.example.test/download?TempAuth=secret-value", {
      maxBytes: 1024,
      withToken: false,
    });

    expect(bytes.toString("utf8")).toBe("ok");
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.headers.get("authorization")).toBeNull();
    expect(fake.calls[0]!.redirect).toBe("manual");
  });

  it("names the host but never the tempauth value in an error", async () => {
    const { connector } = connectorWith(() => new Response(null, { status: 500 }));

    const error = await connector
      .download(FILE_URL, { maxBytes: 1024, withToken: false })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TeamsApiError);
    const message = (error as Error).message;
    expect(message).toContain("files.example.test");
    expect(message).not.toContain("secret-value");
    expect(message).not.toContain("/download");
  });
});

describe("Teams connector: the raw upload target", () => {
  it("slices the path and query from the uploadUrl exactly as written, quotes included", () => {
    const fixture = JSON.parse(
      readFileSync(new URL("./__tests__/teams-activities/personal-file-consent-accept.json", import.meta.url), "utf8"),
    ) as { value: { uploadInfo: { uploadUrl: string } } };
    const uploadUrl = fixture.value.uploadInfo.uploadUrl;
    const target = rawRequestTarget(uploadUrl);
    const expectedPath = uploadUrl.slice(uploadUrl.indexOf("/", uploadUrl.indexOf("://") + 3));

    expect(target.hostname).toBe("azienda-my.sharepoint.com");
    expect(target.port).toBeUndefined();
    expect(target.path).toBe(expectedPath);
    // The single quotes around the guid are part of the address, and a URL
    // parser would turn them into %27 before the request leaves.
    expect(target.path).toContain("guid='5d1c0b2a-3e4f-4a5b-8c6d-7e8f9a0b1c2d'");
  });
});
