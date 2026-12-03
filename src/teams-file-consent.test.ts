// What the assistant sends out in a Teams personal chat: a file reaches the
// person through Microsoft's file consent flow. The adapter offers the file in
// a consent card, the person accepts or declines it, an accepted upload is PUT
// to the address Teams returned, and a file info card follows it. These tests
// drive the adapter with a recording fetch and a recording PUT, so no request
// leaves the machine.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatAdapter, DeliveryResult, OutgoingFile } from "./chat-adapter.js";
import type { AgentConfig } from "./config.js";
import type { Dispatcher } from "./dispatcher.js";
import { setConsoleFileLimitMb } from "./file-limit.js";
import { attachmentUnreadableNotice } from "./platform-notices.js";
import { createTeamsAdapter, receiveTeamsActivity } from "./teams-adapter.js";
import { ENTRA_LOGIN_ROOT, type TeamsApp } from "./teams-connector.js";
import { specTest } from "./test-support/spec-rows.js";
import type { SupportedLang } from "./turn-meta.js";

const APP: TeamsApp = {
  app_id: "11111111-2222-4333-8444-555555555555",
  app_password: "not-a-real-password",
  tenant_id: "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0",
};

const OWNER_ENTRY = "6B0C3F2E-1D4A-4C8E-9F51-0A2B3C4D5E6F";
const OTHER_ENTRY = "7C1D4E3F-2A5B-4D9E-8F61-1B2C3D4E5F70";
const SERVICE_URL = "https://smba.trafficmanager.net/emea/";
const CONVERSATION_ID = "a:1Fictional-Personal-Conversation-Id";
const ACTIVITIES_URL = `${SERVICE_URL}v3/conversations/${encodeURIComponent(CONVERSATION_ID)}/activities`;
const TOKEN_URL = `${ENTRA_LOGIN_ROOT}/${APP.tenant_id}/oauth2/v2.0/token`;
const TOKEN = "token-one";
const STATUS_ID = "1764494105000";
const CONSENT_CARD = "application/vnd.microsoft.teams.card.file.consent";
const INFO_CARD = "application/vnd.microsoft.teams.card.file.info";

const AGENT: AgentConfig = {
  id: "agent-1",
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
  seq: number;
}

type Answer = (call: RecordedCall, index: number) => Response | Promise<Response>;

interface PutCall {
  url: string;
  headers: Record<string, string>;
  body: Buffer;
  seq: number;
}

type PutAnswer = (call: PutCall, index: number) => number | Promise<number>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeFetch(answer: Answer, sequence: { n: number }) {
  const calls: RecordedCall[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const call: RecordedCall = {
      url,
      method,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
      seq: sequence.n++,
    };
    calls.push(call);
    return answer(call, calls.length - 1);
  });
  return { fetch, calls };
}

function fakePut(answer: PutAnswer, sequence: { n: number }) {
  const calls: PutCall[] = [];
  const put = vi.fn(async (url: string, headers: Record<string, string>, body: Buffer) => {
    const call: PutCall = { url, headers, body, seq: sequence.n++ };
    calls.push(call);
    return answer(call, calls.length - 1);
  });
  return { put, calls };
}

function tokenAnswer(accessToken = TOKEN): Response {
  return json({ token_type: "Bearer", expires_in: 3599, access_token: accessToken });
}

function standardAnswer(call: RecordedCall): Response {
  if (call.url === TOKEN_URL) return tokenAnswer();
  return json({ id: STATUS_ID });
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
  put: ReturnType<typeof fakePut>;
}

let stateDir: string;
const adapters: ChatAdapter[] = [];

function makeHarness(
  options: {
    agent?: AgentConfig;
    answer?: Answer;
    dispatcher?: Dispatcher;
    putAnswer?: PutAnswer;
    now?: () => number;
    typingIntervalMs?: number;
  } = {},
): Harness {
  const sequence = { n: 0 };
  const fake = fakeFetch(options.answer ?? standardAnswer, sequence);
  const put = fakePut(options.putAnswer ?? (() => 201), sequence);
  const dispatcher = options.dispatcher ?? fakeDispatcher();
  const adapter = createTeamsAdapter(options.agent ?? AGENT, dispatcher, APP, {
    fetch: fake.fetch as unknown as typeof fetch,
    now: options.now,
    stateDir,
    typingIntervalMs: options.typingIntervalMs ?? 60_000,
    put: put.put,
  } as Parameters<typeof createTeamsAdapter>[3]);
  adapters.push(adapter);
  return { adapter, dispatcher, fake, put };
}

function loadActivity(name: string): Activity {
  const file = name.endsWith(".json") ? name : `${name}.json`;
  return JSON.parse(readFileSync(new URL(`./__tests__/teams-activities/${file}`, import.meta.url), "utf8")) as Activity;
}

function copyActivity(name: string): Activity {
  return structuredClone(loadActivity(name));
}

function attachmentsOf(activity: Activity | undefined): Array<Record<string, unknown>> {
  return (activity?.attachments as Array<Record<string, unknown>> | undefined) ?? [];
}

function cardOfType(activity: Activity | undefined, contentType: string): Record<string, unknown> | undefined {
  return attachmentsOf(activity).find((attachment) => attachment.contentType === contentType);
}

function cardsOfType(calls: RecordedCall[], contentType: string): Activity[] {
  return calls
    .filter((call) => call.method === "POST" && call.url === ACTIVITIES_URL)
    .map((call) => JSON.parse(call.body ?? "{}") as Activity)
    .filter((activity) => cardOfType(activity, contentType) !== undefined);
}

function consentCards(calls: RecordedCall[]): Activity[] {
  return cardsOfType(calls, CONSENT_CARD);
}

function infoCards(calls: RecordedCall[]): Activity[] {
  return cardsOfType(calls, INFO_CARD);
}

function infoCardCalls(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter(
    (call) =>
      call.method === "POST" &&
      call.url === ACTIVITIES_URL &&
      cardOfType(JSON.parse(call.body ?? "{}") as Activity, INFO_CARD) !== undefined,
  );
}

function consentAttachment(activity: Activity): Record<string, unknown> {
  const attachment = cardOfType(activity, CONSENT_CARD);
  if (attachment === undefined) throw new Error("the activity carries no file consent card");
  return attachment;
}

function consentContent(activity: Activity): Record<string, unknown> {
  return consentAttachment(activity).content as Record<string, unknown>;
}

function consentReply(fixture: string, context: unknown): Activity {
  const activity = copyActivity(fixture);
  (activity.value as Record<string, unknown>).context = context;
  return activity;
}

function systemMessages(dispatcher: Dispatcher): string[] {
  return vi.mocked(dispatcher.sendSystemMessage).mock.calls.map(([, , message]) => message);
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((candidate) => candidate.toLowerCase() === name);
}

/** Starts the adapter and lets the person write once, so their conversation is known. */
async function knownConversation(harness: Harness): Promise<void> {
  await harness.adapter.start();
  expect(receiveTeamsActivity(APP.app_id, loadActivity("personal-message"))).toBe("accepted");
  await vi.waitFor(() => expect(harness.dispatcher.handleMessage).toHaveBeenCalled());
  // Let the first turn's typing indicator land before the calls are cleared, so
  // the offer's own request is the only one counted.
  await new Promise((resolve) => setTimeout(resolve, 0));
  harness.fake.calls.length = 0;
  harness.put.calls.length = 0;
}

function outgoingFile(name: string, bytes: Buffer, lang: SupportedLang = "it"): OutgoingFile {
  return { name, bytes, lang };
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "teams-file-consent-"));
  adapters.length = 0;
});

afterEach(async () => {
  setConsoleFileLimitMb(undefined);
  await Promise.all(adapters.map((adapter) => adapter.stop().catch(() => {})));
  adapters.length = 0;
  rmSync(stateDir, { recursive: true, force: true });
});

describe("Teams files sent to a person in a personal chat", () => {
  specTest(
    "ACP-TEAMS-037",
    "offers the file in one consent card naming it and its size, with one offer behind both answers",
    async (row) => {
      const [name, sizeText, lang] = row.quoted("when");
      const bytes = Buffer.alloc(Number(sizeText), 0x61);
      const harness = makeHarness();
      await knownConversation(harness);

      const result = await harness.adapter.sendFile!(OWNER_ENTRY, outgoingFile(name!, bytes, lang as SupportedLang));

      const cards = consentCards(harness.fake.calls);
      const card = cards[0];
      const attachment = card === undefined ? undefined : consentAttachment(card);
      const content = attachment?.content as Record<string, unknown> | undefined;
      const cardName = attachment?.name;
      const sizeInBytes = content?.sizeInBytes;
      const description = content?.description;
      const sameOffer = isDeepStrictEqual(content?.acceptContext, content?.declineContext);
      const uploads = harness.put.calls.length;

      expect(cards).toHaveLength(1);
      expect(cardName).toBe(name);
      expect(sizeInBytes).toBe(Number(sizeText));
      expect(sameOffer).toBe(true);
      expect(uploads).toBe(0);
      expect(result.ok).toBe(true);

      const observed = `the bridge posts ${cards.length === 1 ? "one message" : `${cards.length} messages`} carrying a file consent card named "${String(cardName)}" of ${String(sizeInBytes)} bytes, described as "${String(description)}", whose accept and decline contexts ${sameOffer ? "name the same offer" : "name different offers"}; ${uploads === 0 ? "nothing is uploaded" : `${uploads} uploads happen`} and sendFile answers ${result.ok ? "ok" : "no ok"}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest(
    "ACP-TEAMS-038",
    "PUTs the accepted file to the uploadUrl exactly as received, then posts the file info card",
    async (row) => {
      const fixture = row.quoted("when")[0]!;
      const name = "relazione.pdf";
      const bytes = Buffer.alloc(2048, 0x61);
      const harness = makeHarness();
      await knownConversation(harness);
      await harness.adapter.sendFile!(OWNER_ENTRY, outgoingFile(name, bytes));

      const card = consentCards(harness.fake.calls)[0]!;
      const accept = consentReply(fixture, consentContent(card).acceptContext);
      const uploadInfo = (accept.value as Record<string, unknown>).uploadInfo as Record<string, string>;
      const before = harness.fake.calls.length;

      expect(receiveTeamsActivity(APP.app_id, accept)).toBe("accepted");
      await vi.waitFor(() => expect(harness.put.calls).toHaveLength(1));
      await vi.waitFor(() => expect(infoCardCalls(harness.fake.calls.slice(before))).toHaveLength(1));

      const put = harness.put.calls[0]!;
      const infoCall = infoCardCalls(harness.fake.calls.slice(before))[0]!;
      const info = JSON.parse(infoCall.body ?? "{}") as Activity;
      const infoAttachment = cardOfType(info, INFO_CARD)!;
      const infoContent = infoAttachment.content as Record<string, unknown>;
      const exactUrl = put.url === uploadInfo.uploadUrl;
      const noAuthorization = !hasHeader(put.headers, "authorization");
      const contentRange = headerValue(put.headers, "content-range");
      const bodyOk = put.body.equals(bytes);
      const infoOk =
        infoAttachment.contentUrl === uploadInfo.contentUrl &&
        infoAttachment.name === uploadInfo.name &&
        infoContent.uniqueId === uploadInfo.uniqueId &&
        infoContent.fileType === uploadInfo.fileType;
      const afterPut = infoCall.seq > put.seq;

      expect(harness.put.calls).toHaveLength(1);
      expect(exactUrl).toBe(true);
      expect(noAuthorization).toBe(true);
      expect(contentRange).toBe("bytes 0-2047/2048");
      expect(bodyOk).toBe(true);
      expect(infoOk).toBe(true);
      expect(afterPut).toBe(true);

      const observed = `the file's ${bytes.length} bytes are PUT ${harness.put.calls.length === 1 ? "once" : `${harness.put.calls.length} times`} to the uploadUrl ${exactUrl ? "exactly as received, quotes included" : "not exactly as received, quotes included"}, with ${noAuthorization ? "no Authorization header" : "an Authorization header"} and the Content-Range "${contentRange ?? ""}", and the bridge ${infoOk && afterPut ? "then posts a file info card carrying the contentUrl, name, uniqueId and fileType Teams sent" : "does not then post a file info card carrying the contentUrl, name, uniqueId and fileType Teams sent"}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest(
    "ACP-TEAMS-039",
    "uploads a large file in ordered fragments, the info card after the last one",
    async (row) => {
      const total = Number(row.quoted("when")[0]);
      const fragment = 10_485_760;
      const bytes = Buffer.alloc(total, 0x61);
      const harness = makeHarness({ putAnswer: (_call, index) => (index < 5 ? 202 : 201) });
      await knownConversation(harness);
      await harness.adapter.sendFile!(OWNER_ENTRY, outgoingFile("relazione.pdf", bytes));

      const card = consentCards(harness.fake.calls)[0]!;
      const accept = consentReply("personal-file-consent-accept", consentContent(card).acceptContext);
      const before = harness.fake.calls.length;

      expect(receiveTeamsActivity(APP.app_id, accept)).toBe("accepted");
      await vi.waitFor(() => expect(harness.put.calls).toHaveLength(6));
      await vi.waitFor(() => expect(infoCardCalls(harness.fake.calls.slice(before))).toHaveLength(1));

      const puts = harness.put.calls;
      const infoCall = infoCardCalls(harness.fake.calls.slice(before))[0]!;
      const fragmentsOk =
        puts.length === 6 &&
        puts.every((call, index) => call.body.equals(bytes.subarray(index * fragment, (index + 1) * fragment)));
      const rangesOk =
        puts.length === 6 &&
        puts.every((call, index) => {
          const start = index * fragment;
          const end = start + fragment - 1;
          return headerValue(call.headers, "content-range") === `bytes ${start}-${end}/${total}`;
        });
      const afterSixth = puts.length === 6 && infoCall.seq > puts[5]!.seq;

      expect(puts).toHaveLength(6);
      expect(fragmentsOk).toBe(true);
      expect(rangesOk).toBe(true);
      expect(afterSixth).toBe(true);

      const observed = `the bytes are PUT ${fragmentsOk ? "in order" : "out of order"} in ${puts.length === 6 ? "six fragments" : `${puts.length} fragments`} of ${fragment} bytes, each Content-Range ${rangesOk ? `naming its own bytes out of ${total}` : `not naming its own bytes out of ${total}`}, and the file info card is ${afterSixth ? "posted after the sixth" : "not posted after the sixth"}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest("ACP-TEAMS-040", "uploads nothing and tells the owner the file was declined", async (row) => {
    const fixture = row.quoted("when")[0]!;
    const notice = row.quoted("expect")[0]!;
    const harness = makeHarness();
    await knownConversation(harness);
    await harness.adapter.sendFile!(OWNER_ENTRY, outgoingFile("relazione.pdf", Buffer.alloc(2048, 0x61)));

    const card = consentCards(harness.fake.calls)[0]!;
    const decline = consentReply(fixture, consentContent(card).declineContext);
    const before = harness.fake.calls.length;

    expect(receiveTeamsActivity(APP.app_id, decline)).toBe("accepted");
    await vi.waitFor(() => expect(harness.dispatcher.sendSystemMessage).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const uploads = harness.put.calls.length;
    const infos = infoCards(harness.fake.calls.slice(before)).length;
    const reads = systemMessages(harness.dispatcher).includes(notice);

    expect(uploads).toBe(0);
    expect(infos).toBe(0);
    expect(reads).toBe(true);

    const observed = `${uploads === 0 ? "nothing is uploaded" : `${uploads} uploads happen`}, ${infos === 0 ? "no file info card is posted" : "a file info card is posted"}, and the owner ${reads ? `reads "${notice}"` : `does not read "${notice}"`}`;
    expect(observed).toBe(row.expect);
  });

  specTest(
    "ACP-TEAMS-041",
    "offers no card for a file over the console limit and asks for a link instead",
    async (row) => {
      const [limitMb, sizeText] = row.quoted("when");
      setConsoleFileLimitMb(Number(limitMb));
      const bytes = Buffer.alloc(Number(sizeText), 0x61);
      const harness = makeHarness();
      await knownConversation(harness);

      const result = await harness.adapter.sendFile!(OWNER_ENTRY, outgoingFile("relazione.pdf", bytes));
      const cards = consentCards(harness.fake.calls);
      const linkInstead = (result as { linkInstead?: true }).linkInstead === true;

      expect(cards).toHaveLength(0);
      expect(result.ok).toBe(false);
      expect(linkInstead).toBe(true);

      const observed = `${cards.length === 0 ? "no card is posted" : `${cards.length} cards are posted`}, and sendFile answers ${linkInstead ? "that the file goes as a link instead, as a file over Telegram's document limit does" : "something else"}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest(
    "ACP-TEAMS-042",
    "refuses an accept past the offer's day, without uploading or posting the info card",
    async (row) => {
      const hours = Number(row.quoted("when")[0]);
      const notice = row.quoted("expect")[0]!;
      let clock = 1_000_000;
      const harness = makeHarness({ now: () => clock });
      await knownConversation(harness);
      await harness.adapter.sendFile!(OWNER_ENTRY, outgoingFile("relazione.pdf", Buffer.alloc(2048, 0x61)));

      const card = consentCards(harness.fake.calls)[0]!;
      const accept = consentReply("personal-file-consent-accept", consentContent(card).acceptContext);
      clock += hours * 60 * 60 * 1000 + 1;
      const before = harness.fake.calls.length;

      expect(receiveTeamsActivity(APP.app_id, accept)).toBe("accepted");
      await vi.waitFor(() => expect(harness.dispatcher.sendSystemMessage).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));

      const uploads = harness.put.calls.length;
      const infos = infoCards(harness.fake.calls.slice(before)).length;
      const reads = systemMessages(harness.dispatcher).includes(notice);

      expect(uploads).toBe(0);
      expect(infos).toBe(0);
      expect(reads).toBe(true);

      const observed = `${uploads === 0 ? "nothing is uploaded" : `${uploads} uploads happen`}, ${infos === 0 ? "no file info card is posted" : "a file info card is posted"}, and the owner ${reads ? `reads "${notice}"` : `does not read "${notice}"`}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest(
    "ACP-TEAMS-043",
    "refuses an upload address without tempauth, one on another host, and one the service answers 500",
    async (row) => {
      const [otherHost, statusText] = row.quoted("when");
      const notice = row.quoted("expect")[0]!;
      const status = Number(statusText);
      const originalUrl = (copyActivity("personal-file-consent-accept").value as Record<string, unknown>)
        .uploadInfo as Record<string, string>;
      const original = originalUrl.uploadUrl!;
      const withoutTempAuth = original.replace(/&tempauth=[^&]*/, "");
      const moved = original.replace("https://azienda-my.sharepoint.com", `https://${otherHost}`);
      const harness = makeHarness({ putAnswer: (call) => (call.url === original ? status : 201) });
      await knownConversation(harness);

      const contexts: unknown[] = [];
      for (let index = 0; index < 3; index++) {
        await harness.adapter.sendFile!(OWNER_ENTRY, outgoingFile("relazione.pdf", Buffer.alloc(2048, 0x61)));
        const cards = consentCards(harness.fake.calls);
        contexts.push(consentContent(cards[cards.length - 1]!).acceptContext);
      }

      const urls = [withoutTempAuth, moved, original];
      for (const [index, url] of urls.entries()) {
        const accept = consentReply("personal-file-consent-accept", contexts[index]);
        const value = accept.value as Record<string, unknown>;
        (value.uploadInfo as Record<string, unknown>).uploadUrl = url;
        expect(receiveTeamsActivity(APP.app_id, accept)).toBe("accepted");
        await vi.waitFor(() =>
          expect(systemMessages(harness.dispatcher).filter((message) => message === notice)).toHaveLength(index + 1),
        );
      }

      const puts = harness.put.calls;
      const firstTwoAsked = puts.some((call) => call.url === withoutTempAuth || call.url === moved);
      const infos = infoCards(harness.fake.calls).length;
      const reads = systemMessages(harness.dispatcher).filter((message) => message === notice).length;

      expect(firstTwoAsked).toBe(false);
      expect(infos).toBe(0);
      expect(reads).toBe(3);

      const readsPart =
        reads === 3 ? `each time the owner reads "${notice}"` : `the owner reads "${notice}" ${reads} times`;
      const observed = `the first two addresses are ${firstTwoAsked ? "asked" : "never asked"}, ${infos === 0 ? "no file info card is posted" : "a file info card is posted"}, and ${readsPart}`;
      expect(observed).toBe(row.expect);
    },
  );

  it("uploads nothing when another allowed person accepts an offer made to the owner", async () => {
    const agent: AgentConfig = { ...AGENT, allowed_users: [OWNER_ENTRY, OTHER_ENTRY] };
    const harness = makeHarness({ agent });
    await knownConversation(harness);
    await harness.adapter.sendFile!(OWNER_ENTRY, outgoingFile("relazione.pdf", Buffer.alloc(2048, 0x61)));

    const card = consentCards(harness.fake.calls)[0]!;
    const accept = consentReply("personal-file-consent-accept", consentContent(card).acceptContext);
    accept.from = {
      ...(accept.from as Record<string, unknown>),
      id: "29:1Fictional-User-Id-Another-Person",
      name: "Anna Bianchi",
      aadObjectId: OTHER_ENTRY,
    };
    const before = harness.fake.calls.length;

    receiveTeamsActivity(APP.app_id, accept);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(harness.put.calls).toHaveLength(0);
    expect(infoCards(harness.fake.calls.slice(before))).toHaveLength(0);
  });

  it("drops the oldest offer once the held offers would exceed four times the file limit", async () => {
    setConsoleFileLimitMb(1);
    const harness = makeHarness();
    await knownConversation(harness);
    const bytes = Buffer.alloc(1024 * 1024, 0x61);
    const contexts: unknown[] = [];
    for (let index = 0; index < 5; index++) {
      await harness.adapter.sendFile!(OWNER_ENTRY, outgoingFile("relazione.pdf", bytes));
      const cards = consentCards(harness.fake.calls);
      contexts.push(consentContent(cards[cards.length - 1]!).acceptContext);
    }

    const first = consentReply("personal-file-consent-accept", contexts[0]);
    expect(receiveTeamsActivity(APP.app_id, first)).toBe("accepted");
    await vi.waitFor(() => expect(harness.dispatcher.sendSystemMessage).toHaveBeenCalled());
    expect(harness.put.calls).toHaveLength(0);
    expect(systemMessages(harness.dispatcher)).toContain(attachmentUnreadableNotice("relazione.pdf", "it"));

    const fifth = consentReply("personal-file-consent-accept", contexts[4]);
    expect(receiveTeamsActivity(APP.app_id, fifth)).toBe("accepted");
    await vi.waitFor(() => expect(harness.put.calls).toHaveLength(1));
  });
});
