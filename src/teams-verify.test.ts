// The Bot Framework signs every request it sends to a bot, and the listener has
// to check that signature before it trusts the activity. These tests pin the
// two halves of that check: the published keys and their cache, and the token
// itself. They never call a Microsoft host: the metadata, the keys document and
// the clock are all fakes here.

import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOT_FRAMEWORK_ISSUER,
  BOT_FRAMEWORK_OPENID_METADATA_URL,
  BotFrameworkKeys,
  TeamsRequestNotVerified,
  verifyTeamsToken,
} from "./teams-verify.js";

const KEYS_URL = "https://login.botframework.com/v1/.well-known/keys";
const APP_ID = "11111111-2222-4333-8444-555555555555";
const SERVICE_URL = "https://smba.trafficmanager.net/emea/";
const KID = "teams-signing-key";
const ROTATED_KID = "rotated-signing-key";
const UNKNOWN_KID = "unknown-signing-key";

const signing = generateKeyPairSync("rsa", { modulusLength: 2048 });
const rotated = generateKeyPairSync("rsa", { modulusLength: 2048 });

const PUBLISHED = [{ kid: KID, publicKey: signing.publicKey, endorsements: ["msteams", "webchat"] }];

let clock = Date.now();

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

function callsTo(calls: RecordedCall[], url: string): number {
  return calls.filter((call) => call.url === url).length;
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

function metadata(jwksUri = KEYS_URL): unknown {
  return {
    issuer: BOT_FRAMEWORK_ISSUER,
    jwks_uri: jwksUri,
    id_token_signing_alg_values_supported: ["RS256"],
  };
}

/** A fake network that publishes the metadata and `keys`, with an optional cache header. */
function standardKeysFetch(keys: PublishedKey[], cacheControl?: string) {
  return fakeFetch((call) => {
    if (call.url === BOT_FRAMEWORK_OPENID_METADATA_URL) return json(metadata());
    if (call.url === KEYS_URL) {
      const headers: Record<string, string> = cacheControl === undefined ? {} : { "cache-control": cacheControl };
      return json(keysDocument(keys), 200, headers);
    }
    throw new Error(`unexpected fetch ${call.url}`);
  });
}

function keysWith(fake: ReturnType<typeof fakeFetch>): BotFrameworkKeys {
  return new BotFrameworkKeys({ fetch: fake.fetch as unknown as typeof fetch, now: () => clock });
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

interface TokenOptions {
  iss?: string;
  aud?: string;
  exp?: number | null;
  nbf?: number;
  serviceurl?: string | null;
  kid?: string;
  signWith?: KeyObject;
  alg?: string;
}

/** A JWT shaped like the Bot Framework's, with only the parts a case changes. */
function botToken(options: TokenOptions = {}): string {
  const nowSec = Math.floor(clock / 1000);
  const header = b64({ alg: options.alg ?? "RS256", typ: "JWT", kid: options.kid ?? KID });
  const claims: Record<string, unknown> = {
    iss: options.iss ?? BOT_FRAMEWORK_ISSUER,
    aud: options.aud ?? APP_ID,
    iat: nowSec - 10,
    nbf: options.nbf ?? nowSec - 10,
  };
  if (options.exp !== null) claims.exp = options.exp ?? nowSec + 300;
  if (options.serviceurl !== null) claims.serviceurl = options.serviceurl ?? SERVICE_URL;
  const body = b64(claims);
  if (options.alg === "none") return `${header}.${body}.`;
  const signature = createSign("RSA-SHA256")
    .update(`${header}.${body}`)
    .sign(options.signWith ?? signing.privateKey)
    .toString("base64url");
  return `${header}.${body}.${signature}`;
}

async function refusal(token: string, appIds: readonly string[], keys: BotFrameworkKeys): Promise<Error> {
  const error = await verifyTeamsToken(`Bearer ${token}`, appIds, keys, () => clock).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(TeamsRequestNotVerified);
  expect((error as Error).message).not.toContain(token);
  return error as Error;
}

beforeEach(() => {
  clock = Date.now();
});

describe("Bot Framework keys: fetching and keeping them", () => {
  it("fetches the metadata and the keys once, then serves every find from the kept keys", async () => {
    const fake = standardKeysFetch(PUBLISHED, "public, max-age=3600");
    const keys = keysWith(fake);

    expect(await keys.find(KID)).toBeDefined();
    expect(await keys.find(KID)).toBeDefined();
    expect(await keys.find(KID)).toBeDefined();

    expect(callsTo(fake.calls, BOT_FRAMEWORK_OPENID_METADATA_URL)).toBe(1);
    expect(callsTo(fake.calls, KEYS_URL)).toBe(1);
    expect(fake.calls.map((call) => call.url)).toEqual([BOT_FRAMEWORK_OPENID_METADATA_URL, KEYS_URL]);
  });

  it("keeps the keys for the max-age the keys response declares", async () => {
    const fake = standardKeysFetch(PUBLISHED, "public, max-age=600");
    const keys = keysWith(fake);

    await keys.find(KID);
    clock += 599_000;
    await keys.find(KID);
    expect(callsTo(fake.calls, KEYS_URL)).toBe(1);

    clock += 2_000;
    await keys.find(KID);
    expect(callsTo(fake.calls, KEYS_URL)).toBe(2);
    expect(callsTo(fake.calls, BOT_FRAMEWORK_OPENID_METADATA_URL)).toBe(2);
  });

  it("keeps the keys for one hour when the keys response declares no max-age", async () => {
    const fake = standardKeysFetch(PUBLISHED);
    const keys = keysWith(fake);

    await keys.find(KID);
    clock += 3_599_000;
    await keys.find(KID);
    expect(callsTo(fake.calls, KEYS_URL)).toBe(1);

    clock += 2_000;
    await keys.find(KID);
    expect(callsTo(fake.calls, KEYS_URL)).toBe(2);
  });

  it("fetches the keys again for a kid it does not keep, and finds a key published since", async () => {
    let keysCount = 0;
    const fake = fakeFetch((call) => {
      if (call.url === BOT_FRAMEWORK_OPENID_METADATA_URL) return json(metadata());
      if (call.url === KEYS_URL) {
        keysCount += 1;
        const published =
          keysCount === 1
            ? PUBLISHED
            : [...PUBLISHED, { kid: ROTATED_KID, publicKey: rotated.publicKey, endorsements: ["msteams"] }];
        return json(keysDocument(published), 200, { "cache-control": "public, max-age=3600" });
      }
      throw new Error(`unexpected fetch ${call.url}`);
    });
    const keys = keysWith(fake);

    await keys.find(KID);
    clock += 6 * 60_000;
    expect(await keys.find(UNKNOWN_KID)).toBeUndefined();
    expect(callsTo(fake.calls, KEYS_URL)).toBe(2);
    expect(callsTo(fake.calls, BOT_FRAMEWORK_OPENID_METADATA_URL)).toBe(2);

    expect(await keys.find(ROTATED_KID)).toBeDefined();
    expect(callsTo(fake.calls, KEYS_URL)).toBe(2);

    clock += 60_000;
    expect(await keys.find(UNKNOWN_KID)).toBeUndefined();
    expect(callsTo(fake.calls, KEYS_URL)).toBe(2);
  });

  it("does not fetch again for an unknown kid within five minutes of the last fetch", async () => {
    const fake = standardKeysFetch(PUBLISHED, "public, max-age=3600");
    const keys = keysWith(fake);

    await keys.find(KID);
    clock += 60_000;
    expect(await keys.find(UNKNOWN_KID)).toBeUndefined();
    expect(callsTo(fake.calls, KEYS_URL)).toBe(1);
    expect(callsTo(fake.calls, BOT_FRAMEWORK_OPENID_METADATA_URL)).toBe(1);
  });

  // Otherwise every request naming an unknown kid would fetch again while the
  // Bot Framework is failing, and anyone could drive those fetches.
  it("counts a failed fetch against the five minutes, as a successful one", async () => {
    let failing = false;
    const fake = fakeFetch((call) => {
      if (failing) return json({}, 503);
      if (call.url === BOT_FRAMEWORK_OPENID_METADATA_URL) return json(metadata());
      if (call.url === KEYS_URL) return json(keysDocument(PUBLISHED), 200, { "cache-control": "public, max-age=3600" });
      throw new Error(`unexpected fetch ${call.url}`);
    });
    const keys = keysWith(fake);

    await keys.find(KID);
    failing = true;
    clock += 6 * 60_000;
    await expect(keys.find(UNKNOWN_KID)).rejects.toBeInstanceOf(TeamsRequestNotVerified);
    const afterFailure = fake.calls.length;

    clock += 60_000;
    expect(await keys.find(UNKNOWN_KID)).toBeUndefined();
    expect(fake.calls).toHaveLength(afterFailure);
    expect(await keys.find(KID)).toBeDefined();
  });

  it("shares one fetch between concurrent finds on an empty cache", async () => {
    const fake = standardKeysFetch(PUBLISHED, "public, max-age=3600");
    const keys = keysWith(fake);

    const [first, second] = await Promise.all([keys.find(KID), keys.find(KID)]);

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(callsTo(fake.calls, BOT_FRAMEWORK_OPENID_METADATA_URL)).toBe(1);
    expect(callsTo(fake.calls, KEYS_URL)).toBe(1);
  });

  it("refuses when the metadata answers with a non-2xx status, naming it", async () => {
    const fake = fakeFetch((call) => {
      if (call.url === BOT_FRAMEWORK_OPENID_METADATA_URL) return json({}, 503);
      throw new Error(`unexpected fetch ${call.url}`);
    });
    const keys = keysWith(fake);

    const error = await keys.find(KID).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TeamsRequestNotVerified);
    expect((error as Error).message).toContain("503");
    expect(callsTo(fake.calls, KEYS_URL)).toBe(0);
  });

  it("refuses a metadata jwks_uri that is not https, without fetching it", async () => {
    const refusedUrl = "http://login.botframework.com/v1/.well-known/keys";
    const fake = fakeFetch((call) => {
      if (call.url === BOT_FRAMEWORK_OPENID_METADATA_URL) return json(metadata(refusedUrl));
      throw new Error(`unexpected fetch ${call.url}`);
    });
    const keys = keysWith(fake);

    await expect(keys.find(KID)).rejects.toBeInstanceOf(TeamsRequestNotVerified);
    expect(fake.calls.map((call) => call.url)).toEqual([BOT_FRAMEWORK_OPENID_METADATA_URL]);
    expect(fake.calls.some((call) => call.url === refusedUrl)).toBe(false);
  });
});

describe("Bot Framework token: what verifyTeamsToken accepts", () => {
  it("returns the configured app id and the token's service URL for a valid token", async () => {
    const fake = standardKeysFetch(PUBLISHED, "public, max-age=3600");
    const keys = keysWith(fake);
    const token = botToken({ aud: APP_ID.toUpperCase() });

    const verified = await verifyTeamsToken(`Bearer ${token}`, [APP_ID], keys, () => clock);

    expect(verified).toEqual({ appId: APP_ID, serviceUrl: SERVICE_URL });
  });

  it("accepts a token expired within the clock tolerance and refuses one expired beyond it", async () => {
    const fake = standardKeysFetch(PUBLISHED, "public, max-age=3600");
    const keys = keysWith(fake);
    const nowSec = Math.floor(clock / 1000);

    const recent = botToken({ exp: nowSec - 120 });
    await expect(verifyTeamsToken(`Bearer ${recent}`, [APP_ID], keys, () => clock)).resolves.toMatchObject({
      appId: APP_ID,
    });

    const old = botToken({ exp: nowSec - 360 });
    await refusal(old, [APP_ID], keys);
  });

  it("refuses a token that is not valid yet by more than the clock tolerance", async () => {
    const fake = standardKeysFetch(PUBLISHED, "public, max-age=3600");
    const keys = keysWith(fake);
    const nowSec = Math.floor(clock / 1000);
    const token = botToken({ nbf: nowSec + 600 });

    await refusal(token, [APP_ID], keys);
  });

  it("refuses a token with no exp", async () => {
    const fake = standardKeysFetch(PUBLISHED, "public, max-age=3600");
    const keys = keysWith(fake);
    const token = botToken({ exp: null });

    await refusal(token, [APP_ID], keys);
  });

  it("refuses a token with no serviceurl claim", async () => {
    const fake = standardKeysFetch(PUBLISHED, "public, max-age=3600");
    const keys = keysWith(fake);
    const token = botToken({ serviceurl: null });

    await refusal(token, [APP_ID], keys);
  });

  it("refuses an empty appIds without fetching anything", async () => {
    const fake = standardKeysFetch(PUBLISHED, "public, max-age=3600");
    const keys = keysWith(fake);
    const token = botToken();

    await refusal(token, [], keys);
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses a token from an issuer that is not the Bot Framework", async () => {
    const fake = standardKeysFetch(PUBLISHED, "public, max-age=3600");
    const keys = keysWith(fake);
    const token = botToken({ iss: "https://api.botframework.example.com" });

    await refusal(token, [APP_ID], keys);
  });
});
