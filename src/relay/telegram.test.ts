// Tests for the Telegram channel API and webhook on the relay.

import { randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import pino, { type Logger } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compareOrder, type EventFrame } from "./protocol.js";
import { type DeliveryResult, VendorError } from "./server.js";
import type { Address, Route } from "./store.js";
import { telegramAdmin, telegramApi, telegramWebhook } from "./telegram.js";
import { Vault } from "./vault.js";

const TOKEN = "PLANTED_TOKEN_9f2a";
const DESCRIPTION = "PLANTED_DESCRIPTION_7e1b";
const SECRET = "PLANTED_SECRET_3d8e";
const CHAT_ID = "918273645501";
const CHAT_ID_NUM = 918273645501;
const OTHER_USER_ID_NUM = 918273645502;
const TOPIC_ID_NUM = 918273645503;
const MESSAGE_ID_NUM = 918273645504;
const PERSON_NAME = "Ada Prova";
const USERNAME = "ada_prova";
const ITALIAN_NOTICE =
  "Il tuo assistente in questo momento non è raggiungibile. Riscrivigli più tardi: questo messaggio non è stato consegnato.";
const ENGLISH_NOTICE =
  "Your assistant can't be reached right now. Please write again later: this message was not delivered.";

const silentLog = pino({ level: "silent" }, { write() {} });

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeVault(): Vault {
  return new Vault({ lookupKey: randomBytes(32), sealKey: randomBytes(32) });
}

function makeAddress(overrides: Partial<Address> = {}): Address {
  return { channel: "telegram", workspace: "", chat: CHAT_ID, topic: "", ...overrides };
}

function makeRoute(overrides: Partial<Route> = {}): Route {
  return {
    route: "route-a",
    machine: "machine-a",
    person: PERSON_NAME,
    assistant: "bot",
    language: "en",
    channel: "telegram",
    address: makeAddress(),
    ...overrides,
  };
}

function sameAddress(left: Address, right: Address): boolean {
  return (
    left.channel === right.channel &&
    left.workspace === right.workspace &&
    left.chat === right.chat &&
    left.topic === right.topic
  );
}

interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
  headers: IncomingHttpHeaders;
}

interface FakeTelegram {
  baseUrl: string;
  requests: RecordedRequest[];
  respond: (request: RecordedRequest, response: ServerResponse) => void | Promise<void>;
  close(): Promise<void>;
}

function defaultTelegramAnswer(request: RecordedRequest, response: ServerResponse): void {
  response.writeHead(200, { "content-type": "application/json" });
  if (request.path.endsWith("/sendMessage")) {
    response.end(JSON.stringify({ ok: true, result: { message_id: 4242 } }));
    return;
  }
  response.end(JSON.stringify({ ok: true, result: true }));
}

async function startFakeTelegram(): Promise<FakeTelegram> {
  const requests: RecordedRequest[] = [];
  let responder: (request: RecordedRequest, response: ServerResponse) => void | Promise<void> = defaultTelegramAnswer;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    if (raw.length > 0) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = {};
      }
    }
    const recorded: RecordedRequest = {
      method: request.method ?? "",
      path: request.url ?? "",
      body,
      headers: request.headers,
    };
    requests.push(recorded);
    try {
      await responder(recorded, response);
    } catch {
      if (!response.writableEnded && !response.destroyed) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: false, error_code: 500, description: "fake responder failed" }));
      }
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  let closed = false;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    get respond() {
      return responder;
    },
    set respond(value) {
      responder = value;
    },
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      server.closeIdleConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function closedBaseUrl(): Promise<string> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

function makeApi(fake: FakeTelegram, options: { token?: string | null; baseUrl?: string } = {}) {
  const token = options.token === undefined ? TOKEN : options.token;
  return telegramApi({ token: () => token, baseUrl: options.baseUrl ?? fake.baseUrl });
}

function makeAdmin(fake: FakeTelegram, options: { token?: string; baseUrl?: string } = {}) {
  return telegramAdmin({
    token: options.token ?? TOKEN,
    baseUrl: options.baseUrl ?? fake.baseUrl,
  });
}

async function catchError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the operation to fail");
}

async function expectVendorCode(promise: Promise<unknown>, code: string): Promise<VendorError> {
  const error = await catchError(promise);
  expect(error).toBeInstanceOf(VendorError);
  const vendorError = error as VendorError;
  expect(vendorError.code).toBe(code);
  expect(vendorError.message).toBe(code);
  return vendorError;
}

function telegramError(errorCode: number, description: string, parameters?: Record<string, unknown>) {
  return { ok: false, error_code: errorCode, description, ...(parameters ? { parameters } : {}) };
}

const errorCases: Array<{
  name: string;
  kind: string;
  args: Record<string, unknown>;
  status: number;
  body: unknown;
  contentType: string;
  code: string;
  retryAfterMs?: number;
  scope?: "chat";
}> = [
  {
    name: "429 with retry_after",
    kind: "send",
    args: { text: "hello" },
    status: 429,
    body: telegramError(429, `Too Many Requests ${DESCRIPTION}`, { retry_after: 7 }),
    contentType: "application/json",
    code: "rate_limited",
    retryAfterMs: 7000,
    scope: "chat",
  },
  {
    name: "429 without parameters",
    kind: "send",
    args: { text: "hello" },
    status: 429,
    body: telegramError(429, `Too Many Requests ${DESCRIPTION}`),
    contentType: "application/json",
    code: "rate_limited",
    retryAfterMs: 1000,
    scope: "chat",
  },
  {
    name: "429 with a non-JSON body",
    kind: "send",
    args: { text: "hello" },
    status: 429,
    body: `Too Many Requests ${DESCRIPTION}`,
    contentType: "text/plain",
    code: "rate_limited",
    retryAfterMs: 1000,
    scope: "chat",
  },
  {
    name: "400 button refused",
    kind: "send",
    args: { text: "hello" },
    status: 400,
    body: telegramError(400, `Bad Request: BUTTON_URL_INVALID ${DESCRIPTION}`),
    contentType: "application/json",
    code: "button_refused",
  },
  {
    name: "400 url refused",
    kind: "send",
    args: { text: "hello" },
    status: 400,
    body: telegramError(400, `Bad Request: wrong URL ${DESCRIPTION}`),
    contentType: "application/json",
    code: "button_refused",
  },
  {
    name: "400 message to edit not found",
    kind: "edit",
    args: { message: "4242", text: "fixed" },
    status: 400,
    body: telegramError(400, `Bad Request: message to edit not found ${DESCRIPTION}`),
    contentType: "application/json",
    code: "message_gone",
  },
  {
    name: "400 message to delete not found",
    kind: "delete",
    args: { message: "4242" },
    status: 400,
    body: telegramError(400, `Bad Request: message to delete not found ${DESCRIPTION}`),
    contentType: "application/json",
    code: "message_gone",
  },
  {
    name: "400 message can't be edited",
    kind: "edit",
    args: { message: "4242", text: "fixed" },
    status: 400,
    body: telegramError(400, `Bad Request: message can't be edited ${DESCRIPTION}`),
    contentType: "application/json",
    code: "message_gone",
  },
  {
    name: "400 message can't be deleted",
    kind: "delete",
    args: { message: "4242" },
    status: 400,
    body: telegramError(400, `Bad Request: message can't be deleted ${DESCRIPTION}`),
    contentType: "application/json",
    code: "message_gone",
  },
  {
    name: "400 message thread not found",
    kind: "send",
    args: { text: "hello" },
    status: 400,
    body: telegramError(400, `Bad Request: message thread not found ${DESCRIPTION}`),
    contentType: "application/json",
    code: "topic_gone",
  },
  {
    name: "400 topic refused",
    kind: "send",
    args: { text: "hello" },
    status: 400,
    body: telegramError(400, `Bad Request: TOPIC_invalid ${DESCRIPTION}`),
    contentType: "application/json",
    code: "topic_gone",
  },
  {
    name: "400 message is not modified on send",
    kind: "send",
    args: { text: "hello" },
    status: 400,
    body: telegramError(400, `Bad Request: message is not modified ${DESCRIPTION}`),
    contentType: "application/json",
    code: "refused",
  },
  {
    name: "400 other",
    kind: "send",
    args: { text: "hello" },
    status: 400,
    body: telegramError(400, `Bad Request: something else ${DESCRIPTION}`),
    contentType: "application/json",
    code: "refused",
  },
  {
    name: "403 blocked",
    kind: "send",
    args: { text: "hello" },
    status: 403,
    body: telegramError(403, `Forbidden: bot was blocked by the user ${DESCRIPTION}`),
    contentType: "application/json",
    code: "blocked",
  },
  {
    name: "401 not configured",
    kind: "send",
    args: { text: "hello" },
    status: 401,
    body: telegramError(401, `Unauthorized ${DESCRIPTION}`),
    contentType: "application/json",
    code: "not_configured",
  },
  {
    name: "404 not configured",
    kind: "send",
    args: { text: "hello" },
    status: 404,
    body: telegramError(404, `Not Found ${DESCRIPTION}`),
    contentType: "application/json",
    code: "not_configured",
  },
  {
    name: "413 too large",
    kind: "send",
    args: { text: "hello" },
    status: 413,
    body: telegramError(413, `Request Entity Too Large ${DESCRIPTION}`),
    contentType: "application/json",
    code: "too_large",
  },
  {
    name: "418 refused",
    kind: "send",
    args: { text: "hello" },
    status: 418,
    body: telegramError(418, `I'm a teapot ${DESCRIPTION}`),
    contentType: "application/json",
    code: "refused",
  },
  {
    name: "422 refused",
    kind: "send",
    args: { text: "hello" },
    status: 422,
    body: telegramError(422, `Unprocessable Entity ${DESCRIPTION}`),
    contentType: "application/json",
    code: "refused",
  },
  {
    name: "500 vendor unavailable",
    kind: "send",
    args: { text: "hello" },
    status: 500,
    body: telegramError(500, `Internal Server Error ${DESCRIPTION}`),
    contentType: "application/json",
    code: "vendor_unavailable",
  },
  {
    name: "503 non-JSON vendor unavailable",
    kind: "send",
    args: { text: "hello" },
    status: 503,
    body: `Service Unavailable ${DESCRIPTION}`,
    contentType: "text/plain",
    code: "vendor_unavailable",
  },
  {
    name: "200 non-JSON vendor unavailable",
    kind: "send",
    args: { text: "hello" },
    status: 200,
    body: `not json ${DESCRIPTION}`,
    contentType: "text/plain",
    code: "vendor_unavailable",
  },
  {
    name: "error_code wins over HTTP status",
    kind: "send",
    args: { text: "hello" },
    status: 500,
    body: telegramError(400, `Bad Request: message thread not found ${DESCRIPTION}`),
    contentType: "application/json",
    code: "topic_gone",
  },
];

describe("telegramApi", () => {
  let fake: FakeTelegram;

  beforeEach(async () => {
    fake = await startFakeTelegram();
  });

  afterEach(async () => {
    await fake.close();
  });

  it("sends a message with the chat, topic, formatting, preview options and one row per button", async () => {
    const api = makeApi(fake);
    const result = await api.perform(
      {
        address: makeAddress({ topic: "77" }),
        kind: "send",
        args: {
          text: "Hello Ada",
          html: true,
          silent: true,
          buttons: [
            { text: "Open", url: "https://example.org/open" },
            { text: "More", url: "https://example.org/more" },
          ],
        },
      },
      new AbortController().signal,
    );
    expect(result).toEqual({ result: { message_id: 4242 }, messages: ["4242"] });
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.path).toBe(`/bot${TOKEN}/sendMessage`);
    expect(request.headers["content-type"]).toContain("application/json");
    expect(request.body).toEqual({
      chat_id: CHAT_ID,
      message_thread_id: 77,
      text: "Hello Ada",
      parse_mode: "HTML",
      disable_notification: true,
      link_preview_options: { is_disabled: true },
      reply_markup: {
        inline_keyboard: [
          [{ text: "Open", url: "https://example.org/open" }],
          [{ text: "More", url: "https://example.org/more" }],
        ],
      },
    });
  });

  it("gives back the message id alone, not the chat and names in Telegram's answer", async () => {
    fake.respond = (_request, response) => {
      response.end(
        JSON.stringify({
          ok: true,
          result: {
            message_id: 77,
            chat: { id: 4242, first_name: "Ada" },
            from: { username: "prova_bot" },
            text: "ciao",
          },
        }),
      );
    };
    const api = makeApi(fake);
    const result = await api.perform(
      { address: makeAddress(), kind: "send", args: { text: "ciao" } },
      new AbortController().signal,
    );
    expect(result).toEqual({ result: { message_id: 77 }, messages: ["77"] });
  });

  it("leaves out optional send fields and the topic when they are not set", async () => {
    const api = makeApi(fake);
    const result = await api.perform(
      { address: makeAddress(), kind: "send", args: { text: "plain", html: false, silent: false } },
      new AbortController().signal,
    );
    expect(result).toEqual({ result: { message_id: 4242 }, messages: ["4242"] });
    expect(fake.requests[0]!.body).toEqual({
      chat_id: CHAT_ID,
      text: "plain",
      link_preview_options: { is_disabled: true },
    });
  });

  it("accepts text up to 4096 UTF-16 units", async () => {
    const api = makeApi(fake);
    const exact = "a".repeat(4096);
    const emoji = "😀".repeat(2048);
    await expect(
      api.perform({ address: makeAddress(), kind: "send", args: { text: exact } }, new AbortController().signal),
    ).resolves.toEqual({ result: { message_id: 4242 }, messages: ["4242"] });
    await expect(
      api.perform({ address: makeAddress(), kind: "send", args: { text: emoji } }, new AbortController().signal),
    ).resolves.toEqual({ result: { message_id: 4242 }, messages: ["4242"] });
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0]!.body.text).toBe(exact);
    expect(fake.requests[1]!.body.text).toBe(emoji);
  });

  it("edits a message without a topic and sends the id as a number", async () => {
    fake.respond = (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, result: true }));
    };
    const api = makeApi(fake);
    const result = await api.perform(
      {
        address: makeAddress({ topic: "77" }),
        kind: "edit",
        args: {
          message: "4242",
          text: "Fixed",
          html: true,
          buttons: [{ text: "Open", url: "https://example.org/open" }],
        },
      },
      new AbortController().signal,
    );
    expect(result).toEqual({ result: {} });
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request.path).toBe(`/bot${TOKEN}/editMessageText`);
    expect(request.body).toEqual({
      chat_id: CHAT_ID,
      message_id: 4242,
      text: "Fixed",
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[{ text: "Open", url: "https://example.org/open" }]] },
    });
    expect(request.body).not.toHaveProperty("message_thread_id");
  });

  it("deletes a message without a topic and sends the id as a number", async () => {
    fake.respond = (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, result: true }));
    };
    const api = makeApi(fake);
    const result = await api.perform(
      { address: makeAddress({ topic: "77" }), kind: "delete", args: { message: "4242" } },
      new AbortController().signal,
    );
    expect(result).toEqual({ result: {} });
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request.path).toBe(`/bot${TOKEN}/deleteMessage`);
    expect(request.body).toEqual({ chat_id: CHAT_ID, message_id: 4242 });
    expect(request.body).not.toHaveProperty("message_thread_id");
    expect(request.body).not.toHaveProperty("link_preview_options");
  });

  it("sends typing with the topic when set and without it otherwise", async () => {
    fake.respond = (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, result: true }));
    };
    const api = makeApi(fake);
    await expect(
      api.perform({ address: makeAddress({ topic: "77" }), kind: "typing", args: {} }, new AbortController().signal),
    ).resolves.toEqual({ result: {} });
    await expect(
      api.perform({ address: makeAddress(), kind: "typing", args: {} }, new AbortController().signal),
    ).resolves.toEqual({ result: {} });
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0]!.path).toBe(`/bot${TOKEN}/sendChatAction`);
    expect(fake.requests[0]!.body).toEqual({ chat_id: CHAT_ID, message_thread_id: 77, action: "typing" });
    expect(fake.requests[1]!.path).toBe(`/bot${TOKEN}/sendChatAction`);
    expect(fake.requests[1]!.body).toEqual({ chat_id: CHAT_ID, action: "typing" });
  });

  it("refuses an unknown kind before making a request", async () => {
    const api = makeApi(fake);
    for (const kind of ["forward", "photo", ""]) {
      await expectVendorCode(
        api.perform({ address: makeAddress(), kind, args: {} }, new AbortController().signal),
        "unknown_kind",
      );
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("refuses a missing token before making a request", async () => {
    const api = makeApi(fake, { token: null });
    await expectVendorCode(
      api.perform({ address: makeAddress(), kind: "send", args: { text: "hello" } }, new AbortController().signal),
      "not_configured",
    );
    expect(fake.requests).toHaveLength(0);
  });

  it("refuses invalid arguments without making a request", async () => {
    const api = makeApi(fake);
    const cases: Array<{ kind: string; args: Record<string, unknown> }> = [
      { kind: "send", args: {} },
      { kind: "send", args: { text: "" } },
      { kind: "send", args: { text: "a".repeat(4097) } },
      { kind: "send", args: { text: `${"😀".repeat(2048)}a` } },
      { kind: "send", args: { text: 42 } },
      { kind: "send", args: { text: "hello", extra: true } },
      { kind: "send", args: { text: "hello", message: "42" } },
      { kind: "send", args: { text: "hello", chat_id: CHAT_ID } },
      { kind: "send", args: { text: "hello", html: "yes" } },
      { kind: "send", args: { text: "hello", silent: 1 } },
      { kind: "send", args: { text: "hello", buttons: "open" } },
      { kind: "send", args: { text: "hello", buttons: [{ text: "Open", url: "http://example.org" }] } },
      { kind: "send", args: { text: "hello", buttons: [{ text: "Open", url: "javascript:alert(1)" }] } },
      { kind: "send", args: { text: "hello", buttons: [{ text: "Open" }] } },
      { kind: "send", args: { text: "hello", buttons: [{ text: 7, url: "https://example.org" }] } },
      { kind: "edit", args: { text: "fixed" } },
      { kind: "edit", args: { message: 4242, text: "fixed" } },
      { kind: "edit", args: { message: "4242" } },
      { kind: "edit", args: { message: "4242", text: "fixed", silent: true } },
      { kind: "edit", args: { message: "4242", text: "fixed", extra: true } },
      { kind: "delete", args: {} },
      { kind: "delete", args: { message: 4242 } },
      { kind: "delete", args: { message: "4242", text: "nope" } },
      { kind: "typing", args: { extra: true } },
    ];
    for (const item of cases) {
      await expectVendorCode(
        api.perform({ address: makeAddress(), kind: item.kind, args: item.args }, new AbortController().signal),
        "invalid",
      );
    }
    expect(fake.requests).toHaveLength(0);
  });

  it.each(errorCases)("maps $name", async (testCase) => {
    fake.respond = (_request, response) => {
      response.writeHead(testCase.status, { "content-type": testCase.contentType });
      response.end(typeof testCase.body === "string" ? testCase.body : JSON.stringify(testCase.body));
    };
    const api = makeApi(fake);
    const error = await catchError(
      api.perform({ address: makeAddress(), kind: testCase.kind, args: testCase.args }, new AbortController().signal),
    );
    expect(fake.requests).toHaveLength(1);
    expect(error).toBeInstanceOf(VendorError);
    const vendorError = error as VendorError;
    expect(vendorError.code).toBe(testCase.code);
    expect(vendorError.message).toBe(testCase.code);
    expect(vendorError.retryAfterMs).toBe(testCase.retryAfterMs);
    expect(vendorError.scope).toBe(testCase.scope);
    const rendered = inspect(vendorError, { depth: 10, showHidden: true });
    expect(rendered).not.toContain(TOKEN);
    expect(rendered).not.toContain(CHAT_ID);
    expect(rendered).not.toContain(DESCRIPTION);
  });

  it("treats message is not modified on edit as success", async () => {
    fake.respond = (_request, response) => {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          telegramError(400, `Bad Request: message is not modified: specified new message content ${DESCRIPTION}`),
        ),
      );
    };
    const api = makeApi(fake);
    const result = await api.perform(
      { address: makeAddress(), kind: "edit", args: { message: "4242", text: "same" } },
      new AbortController().signal,
    );
    expect(result).toEqual({ result: {} });
    expect(fake.requests).toHaveLength(1);
  });

  it("maps an aborted request to vendor_unavailable without leaking", async () => {
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    fake.respond = () => {
      started();
    };
    const api = makeApi(fake);
    const controller = new AbortController();
    const pending = api.perform({ address: makeAddress(), kind: "send", args: { text: "hello" } }, controller.signal);
    await requestStarted;
    controller.abort();
    const error = await catchError(pending);
    expect(error).toBeInstanceOf(VendorError);
    const vendorError = error as VendorError;
    expect(vendorError.code).toBe("vendor_unavailable");
    const rendered = inspect(vendorError, { depth: 10, showHidden: true });
    expect(rendered).not.toContain(TOKEN);
    expect(rendered).not.toContain(CHAT_ID);
    expect(rendered).not.toContain(DESCRIPTION);
  });

  it("maps a network failure to vendor_unavailable without leaking", async () => {
    const api = makeApi(fake, { baseUrl: await closedBaseUrl() });
    const error = await catchError(
      api.perform({ address: makeAddress(), kind: "send", args: { text: "hello" } }, new AbortController().signal),
    );
    expect(error).toBeInstanceOf(VendorError);
    const vendorError = error as VendorError;
    expect(vendorError.code).toBe("vendor_unavailable");
    const rendered = inspect(vendorError, { depth: 10, showHidden: true });
    expect(rendered).not.toContain(TOKEN);
    expect(rendered).not.toContain(CHAT_ID);
    expect(rendered).not.toContain(DESCRIPTION);
  });
});

describe("telegramAdmin", () => {
  let fake: FakeTelegram;

  beforeEach(async () => {
    fake = await startFakeTelegram();
  });

  afterEach(async () => {
    await fake.close();
  });

  it("reads getMe into username and topics and uses a 10 second timeout", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    try {
      fake.respond = (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, result: { username: "ada_bot", has_topics_enabled: true } }));
      };
      const admin = makeAdmin(fake);
      await expect(admin.me()).resolves.toEqual({ username: "ada_bot", topics: true });
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]!.path).toBe(`/bot${TOKEN}/getMe`);
      expect(timeoutSpy).toHaveBeenCalledWith(10_000);
      expect(timeoutSpy.mock.calls.every(([ms]) => ms === 10_000)).toBe(true);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("treats has_topics_enabled other than true as false", async () => {
    for (const result of [
      { username: "ada_bot", has_topics_enabled: false },
      { username: "ada_bot" },
      { username: "ada_bot", has_topics_enabled: "true" },
    ]) {
      fake.respond = (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, result }));
      };
      await expect(makeAdmin(fake).me()).resolves.toEqual({ username: "ada_bot", topics: false });
    }
  });

  it("sets the webhook with the exact body and deletes it with an empty body", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    try {
      fake.respond = (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, result: true }));
      };
      const admin = makeAdmin(fake);
      await expect(admin.setWebhook("https://relay.example.org/hooks/telegram", SECRET)).resolves.toBeUndefined();
      await expect(admin.deleteWebhook()).resolves.toBeUndefined();
      expect(fake.requests).toHaveLength(2);
      const set = fake.requests[0]!;
      expect(set.path).toBe(`/bot${TOKEN}/setWebhook`);
      expect(set.body).toEqual({
        url: "https://relay.example.org/hooks/telegram",
        secret_token: SECRET,
        max_connections: 100,
        allowed_updates: ["message", "callback_query"],
      });
      const del = fake.requests[1]!;
      expect(del.path).toBe(`/bot${TOKEN}/deleteWebhook`);
      expect(del.body).toEqual({});
      expect(timeoutSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(timeoutSpy.mock.calls.every(([ms]) => ms === 10_000)).toBe(true);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("uses a fetch given by the caller", async () => {
    const calls: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
    const admin = telegramAdmin({
      token: TOKEN,
      fetch: async (input, init) => {
        calls.push({ url: String(input), signal: init?.signal });
        return new Response(JSON.stringify({ ok: true, result: { username: "ada_bot", has_topics_enabled: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await expect(admin.me()).resolves.toEqual({ username: "ada_bot", topics: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://api.telegram.org/bot${TOKEN}/getMe`);
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("throws refused for 401 and 404, rejected for 400 and vendor_unavailable for anything else, never the token", async () => {
    const cases: Array<{ status: number; body: unknown; contentType?: string; code: string }> = [
      { status: 401, body: telegramError(401, `Unauthorized ${DESCRIPTION}`), code: "refused" },
      { status: 404, body: telegramError(404, `Not Found ${DESCRIPTION}`), code: "refused" },
      { status: 400, body: telegramError(400, `Bad Request ${DESCRIPTION}`), code: "rejected" },
      { status: 429, body: telegramError(429, `Too Many Requests ${DESCRIPTION}`), code: "vendor_unavailable" },
      { status: 500, body: telegramError(500, `Internal ${DESCRIPTION}`), code: "vendor_unavailable" },
      {
        status: 503,
        body: `Service Unavailable ${DESCRIPTION}`,
        contentType: "text/plain",
        code: "vendor_unavailable",
      },
      { status: 200, body: { ok: false, error_code: 400, description: DESCRIPTION }, code: "vendor_unavailable" },
    ];
    for (const item of cases) {
      fake.respond = (_request, response) => {
        response.writeHead(item.status, { "content-type": item.contentType ?? "application/json" });
        response.end(typeof item.body === "string" ? item.body : JSON.stringify(item.body));
      };
      const admin = makeAdmin(fake);
      for (const operation of [
        () => admin.me(),
        () => admin.setWebhook("https://relay.example.org/hooks/telegram", SECRET),
        () => admin.deleteWebhook(),
      ]) {
        const error = await catchError(operation());
        expect(error).toBeInstanceOf(VendorError);
        const vendorError = error as VendorError;
        expect(vendorError.code).toBe(item.code);
        const rendered = inspect(vendorError, { depth: 10, showHidden: true });
        expect(rendered).not.toContain(TOKEN);
        expect(rendered).not.toContain(DESCRIPTION);
        expect(rendered).not.toContain(SECRET);
      }
    }
  });

  it("maps a network failure to vendor_unavailable without leaking", async () => {
    const admin = makeAdmin(fake, { baseUrl: await closedBaseUrl() });
    const error = await catchError(admin.me());
    expect(error).toBeInstanceOf(VendorError);
    expect((error as VendorError).code).toBe("vendor_unavailable");
    const rendered = inspect(error, { depth: 10, showHidden: true });
    expect(rendered).not.toContain(TOKEN);
  });
});

function makeRelay() {
  const events: EventFrame[] = [];
  const lastSeenCalls: string[] = [];
  let result: DeliveryResult = "acked";
  let lastSeenValue: number | null = null;
  return {
    events,
    lastSeenCalls,
    setResult(value: DeliveryResult) {
      result = value;
    },
    setLastSeen(value: number | null) {
      lastSeenValue = value;
    },
    relay: {
      async deliver(event: EventFrame): Promise<DeliveryResult> {
        events.push(event);
        return result;
      },
      lastSeen(machine: string): number | null {
        lastSeenCalls.push(machine);
        return lastSeenValue;
      },
    },
  };
}

function makeMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const message: Record<string, unknown> = {
    message_id: MESSAGE_ID_NUM,
    date: 1700000000,
    chat: { id: CHAT_ID_NUM, type: "private", first_name: "Ada", last_name: "Prova", username: USERNAME },
    from: { id: CHAT_ID_NUM, first_name: "Ada", last_name: "Prova", username: USERNAME },
    text: "hello from example.org",
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete message[key];
    else message[key] = value;
  }
  return message;
}

function makeUpdate(
  message: Record<string, unknown>,
  updateId: unknown = 7001,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { update_id: updateId, message, ...extra };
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
    raw(): string {
      return chunks.join("");
    },
    lines(): Record<string, unknown>[] {
      return chunks
        .join("")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
}

function makeWebhook(
  options: {
    routes?: Route[];
    vault?: Vault;
    relayHarness?: ReturnType<typeof makeRelay>;
    secret?: string | null;
    now?: () => number;
    notify?: (route: Route, text: string) => Promise<void>;
    log?: Logger;
  } = {},
) {
  const vault = options.vault ?? makeVault();
  const routes = options.routes ?? [makeRoute()];
  const storeCalls: Address[] = [];
  const store = {
    routeAt(address: Address): Route | null {
      storeCalls.push({ ...address });
      return routes.find((route) => sameAddress(route.address, address)) ?? null;
    },
  };
  const harness = options.relayHarness ?? makeRelay();
  const notifyCalls: Array<{ route: Route; text: string }> = [];
  const notify =
    options.notify ??
    (async (route: Route, text: string) => {
      notifyCalls.push({ route, text });
    });
  const secret = options.secret === undefined ? SECRET : options.secret;
  const webhook = telegramWebhook({
    secret: () => secret,
    store,
    vault,
    relay: harness.relay,
    notify,
    log: options.log ?? silentLog,
    ...(options.now ? { now: options.now } : {}),
  });
  return { webhook, vault, storeCalls, harness, notifyCalls };
}

describe("telegramWebhook", () => {
  it("answers 401 for a wrong, missing or unset secret and delivers nothing", async () => {
    const { webhook, harness, notifyCalls, storeCalls } = makeWebhook();
    const update = makeUpdate(makeMessage());
    expect(await webhook.handle("wrong", update)).toBe(401);
    expect(await webhook.handle(`${SECRET.slice(0, -1)}x`, update)).toBe(401);
    expect(await webhook.handle("", update)).toBe(401);
    expect(await webhook.handle(undefined, update)).toBe(401);
    const unset = makeWebhook({ secret: null });
    expect(await unset.webhook.handle(SECRET, update)).toBe(401);
    expect(await unset.webhook.handle(undefined, update)).toBe(401);
    expect(harness.events).toHaveLength(0);
    expect(notifyCalls).toHaveLength(0);
    expect(storeCalls).toHaveLength(0);
    expect(unset.harness.events).toHaveLength(0);
    expect(unset.notifyCalls).toHaveLength(0);
  });

  it("ignores updates whose update_id is not a non-negative safe integer", async () => {
    const { webhook, harness, notifyCalls, storeCalls } = makeWebhook();
    const badIds: unknown[] = [
      -1,
      1.5,
      "7001",
      Number.MAX_SAFE_INTEGER + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null,
      true,
    ];
    for (const updateId of badIds) {
      expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), updateId))).toBe(200);
    }
    const missing = makeUpdate(makeMessage());
    delete missing.update_id;
    expect(await webhook.handle(SECRET, missing)).toBe(200);
    expect(harness.events).toHaveLength(0);
    expect(notifyCalls).toHaveLength(0);
    expect(storeCalls).toHaveLength(0);
  });

  it("accepts update_id 0", async () => {
    const { webhook, harness } = makeWebhook();
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 0))).toBe(200);
    expect(harness.events).toHaveLength(1);
    expect(harness.events[0]!.id).toBe("tg-0");
    expect(harness.events[0]!.vendor_id).toBe("0");
    expect(harness.events[0]!.order).toBe("0");
  });

  it("ignores non-message updates, group chats, bots and mismatched senders", async () => {
    const { webhook, harness, notifyCalls, storeCalls } = makeWebhook();
    const others: Record<string, unknown>[] = [
      { update_id: 7101, edited_message: makeMessage() },
      { update_id: 7102, callback_query: { id: "cb", from: { id: CHAT_ID_NUM, is_bot: false }, data: "x" } },
      { update_id: 7103, channel_post: makeMessage() },
      { update_id: 7104, my_chat_member: {} },
    ];
    for (const update of others) {
      expect(await webhook.handle(SECRET, update)).toBe(200);
    }
    const ignored: Record<string, unknown>[] = [
      makeUpdate(
        makeMessage({
          chat: { id: CHAT_ID_NUM, type: "group", first_name: "Ada" },
          from: { id: CHAT_ID_NUM, first_name: "Ada" },
        }),
        7201,
      ),
      makeUpdate(
        makeMessage({
          chat: { id: CHAT_ID_NUM, type: "supergroup", first_name: "Ada" },
          from: { id: CHAT_ID_NUM, first_name: "Ada" },
        }),
        7202,
      ),
      makeUpdate(makeMessage({ from: { id: CHAT_ID_NUM, is_bot: true, first_name: "Bot" } }), 7203),
      makeUpdate(makeMessage({ from: { id: OTHER_USER_ID_NUM, first_name: "Ada" } }), 7204),
      makeUpdate(makeMessage({ from: undefined }), 7205),
      makeUpdate(makeMessage({ chat: undefined }), 7206),
      makeUpdate(makeMessage({ chat: { id: CHAT_ID_NUM } }), 7207),
    ];
    for (const update of ignored) {
      expect(await webhook.handle(SECRET, update)).toBe(200);
    }
    expect(harness.events).toHaveLength(0);
    expect(notifyCalls).toHaveLength(0);
    expect(storeCalls).toHaveLength(0);
  });

  it("routes private messages by chat and topic and ignores an unrouted topic or chat", async () => {
    const topicRoute = makeRoute({
      route: "route-topic",
      address: makeAddress({ topic: String(TOPIC_ID_NUM) }),
    });
    const { webhook, harness, storeCalls, notifyCalls } = makeWebhook({ routes: [makeRoute(), topicRoute] });
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 7301))).toBe(200);
    expect(
      await webhook.handle(
        SECRET,
        makeUpdate(makeMessage({ is_topic_message: true, message_thread_id: TOPIC_ID_NUM }), 7302),
      ),
    ).toBe(200);
    expect(
      await webhook.handle(SECRET, makeUpdate(makeMessage({ is_topic_message: true, message_thread_id: "123" }), 7303)),
    ).toBe(200);
    expect(
      await webhook.handle(
        SECRET,
        makeUpdate(makeMessage({ is_topic_message: false, message_thread_id: TOPIC_ID_NUM }), 7304),
      ),
    ).toBe(200);
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage({ is_topic_message: true }), 7305))).toBe(200);
    expect(
      await webhook.handle(
        SECRET,
        makeUpdate(makeMessage({ is_topic_message: true, message_thread_id: 999999 }), 7306),
      ),
    ).toBe(200);
    expect(
      await webhook.handle(
        SECRET,
        makeUpdate(
          makeMessage({
            chat: { id: 111222333, type: "private" },
            from: { id: 111222333 },
          }),
          7307,
        ),
      ),
    ).toBe(200);
    expect(storeCalls).toEqual([
      makeAddress(),
      makeAddress({ topic: String(TOPIC_ID_NUM) }),
      makeAddress(),
      makeAddress(),
      makeAddress(),
      makeAddress({ topic: "999999" }),
      makeAddress({ chat: "111222333" }),
    ]);
    expect(harness.events.map((event) => event.route)).toEqual([
      "route-a",
      "route-topic",
      "route-a",
      "route-a",
      "route-a",
    ]);
    expect(notifyCalls).toHaveLength(0);
  });

  it("builds an event with sealed refs, all file kinds and no vendor ids or names", async () => {
    const route = makeRoute({
      route: "route-topic",
      address: makeAddress({ topic: String(TOPIC_ID_NUM) }),
    });
    const { webhook, harness, vault } = makeWebhook({ routes: [route] });
    const documentId = "PLANTED_FILE_ID_DOC_1a2b";
    const voiceId = "PLANTED_FILE_ID_VOICE_2b3c";
    const audioId = "PLANTED_FILE_ID_AUDIO_3c4d";
    const videoId = "PLANTED_FILE_ID_VIDEO_4d5e";
    const photoSmallId = "PLANTED_FILE_ID_PHOTO_SMALL_5e6f";
    const photoLargeId = "PLANTED_FILE_ID_PHOTO_LARGE_6f70";
    const photoMidId = "PLANTED_FILE_ID_PHOTO_MID_7081";
    const videoNoteId = "PLANTED_FILE_ID_VIDEO_NOTE_8192";
    const animationId = "PLANTED_FILE_ID_ANIMATION_92a3";
    const uniqueIds = [
      "PLANTED_UNIQUE_DOC_1a2b",
      "PLANTED_UNIQUE_VOICE_2b3c",
      "PLANTED_UNIQUE_AUDIO_3c4d",
      "PLANTED_UNIQUE_VIDEO_4d5e",
      "PLANTED_UNIQUE_PHOTO_5e6f",
      "PLANTED_UNIQUE_VIDEO_NOTE_8192",
      "PLANTED_UNIQUE_ANIMATION_92a3",
    ];
    const fileName = "PLANTED_FILE_NAME_9c8d.pdf";
    const updateId = 7401;
    const message = makeMessage({
      is_topic_message: true,
      message_thread_id: TOPIC_ID_NUM,
      document: {
        file_id: documentId,
        file_unique_id: uniqueIds[0],
        file_name: fileName,
        mime_type: "application/pdf",
        file_size: 1234,
      },
      voice: { file_id: voiceId, file_unique_id: uniqueIds[1] },
      audio: { file_id: audioId, file_unique_id: uniqueIds[2], file_name: "song.mp3" },
      video: { file_id: videoId, file_unique_id: uniqueIds[3], mime_type: "video/mp4", file_size: 900 },
      photo: [
        { file_id: photoSmallId, file_unique_id: uniqueIds[4], file_size: 100 },
        { file_id: photoLargeId, file_unique_id: uniqueIds[4], file_size: 300 },
        { file_id: photoMidId, file_unique_id: uniqueIds[4], file_size: 200 },
      ],
      video_note: { file_id: videoNoteId, file_unique_id: uniqueIds[5], file_size: 77 },
      animation: {
        file_id: animationId,
        file_unique_id: uniqueIds[6],
        file_name: "anim.gif",
        mime_type: "image/gif",
        file_size: 600,
      },
    });
    const status = await webhook.handle(SECRET, makeUpdate(message, updateId));
    expect(status).toBe(200);
    expect(harness.events).toHaveLength(1);
    const event = harness.events[0]!;
    expect(event.id).toBe(`tg-${updateId}`);
    expect(event.channel).toBe("telegram");
    expect(event.route).toBe(route.route);
    expect(event.vendor_id).toBe(String(updateId));
    expect(event.order).toBe(String(updateId));
    expect(event.sent_at).toBe(1700000000 * 1000);
    const payload = event.payload as {
      type: string;
      text: string;
      message_ref: string;
      files: Array<{ file_ref: string; kind: string; name?: string; mime?: string; size?: number }>;
    };
    expect(payload.type).toBe("message");
    expect(payload.text).toBe("hello from example.org");
    expect(Object.keys(payload).sort()).toEqual(["files", "message_ref", "text", "type"]);
    expect(vault.unseal(payload.message_ref, ["message", route.machine, route.route])).toBe(String(MESSAGE_ID_NUM));
    expect(payload.files).toHaveLength(7);
    const byKind = (kind: string) => {
      const found = payload.files.filter((file) => file.kind === kind);
      expect(found).toHaveLength(1);
      return found[0]!;
    };
    const document = byKind("document");
    expect(vault.unseal(document.file_ref, ["file", route.machine, route.route])).toBe(documentId);
    expect(Object.keys(document).sort()).toEqual(["file_ref", "kind", "mime", "name", "size"]);
    expect(document.name).toBe(fileName);
    expect(document.mime).toBe("application/pdf");
    expect(document.size).toBe(1234);
    const voice = byKind("voice");
    expect(vault.unseal(voice.file_ref, ["file", route.machine, route.route])).toBe(voiceId);
    expect(Object.keys(voice).sort()).toEqual(["file_ref", "kind"]);
    const audio = byKind("audio");
    expect(vault.unseal(audio.file_ref, ["file", route.machine, route.route])).toBe(audioId);
    expect(Object.keys(audio).sort()).toEqual(["file_ref", "kind", "name"]);
    expect(audio.name).toBe("song.mp3");
    const video = byKind("video");
    expect(vault.unseal(video.file_ref, ["file", route.machine, route.route])).toBe(videoId);
    expect(Object.keys(video).sort()).toEqual(["file_ref", "kind", "mime", "size"]);
    expect(video.mime).toBe("video/mp4");
    expect(video.size).toBe(900);
    const photo = byKind("photo");
    expect(vault.unseal(photo.file_ref, ["file", route.machine, route.route])).toBe(photoLargeId);
    expect(Object.keys(photo).sort()).toEqual(["file_ref", "kind", "size"]);
    expect(photo.size).toBe(300);
    const videoNote = byKind("video_note");
    expect(vault.unseal(videoNote.file_ref, ["file", route.machine, route.route])).toBe(videoNoteId);
    expect(Object.keys(videoNote).sort()).toEqual(["file_ref", "kind", "size"]);
    expect(videoNote.size).toBe(77);
    const animation = byKind("animation");
    expect(vault.unseal(animation.file_ref, ["file", route.machine, route.route])).toBe(animationId);
    expect(Object.keys(animation).sort()).toEqual(["file_ref", "kind", "mime", "name", "size"]);
    expect(animation.name).toBe("anim.gif");
    expect(animation.mime).toBe("image/gif");
    expect(animation.size).toBe(600);
    const wire = JSON.stringify(event);
    const withoutSealed = wire.replace(/v1\.[A-Za-z0-9_-]+/g, "");
    for (const value of [
      CHAT_ID,
      String(TOPIC_ID_NUM),
      String(MESSAGE_ID_NUM),
      documentId,
      voiceId,
      audioId,
      videoId,
      photoSmallId,
      photoLargeId,
      photoMidId,
      videoNoteId,
      animationId,
      ...uniqueIds,
    ]) {
      expect(wire).not.toContain(value);
    }
    for (const value of ["Ada", "Prova", PERSON_NAME, USERNAME]) {
      expect(withoutSealed).not.toContain(value);
    }
  });

  it("skips the document beside an animation and picks the last photo when sizes are absent", async () => {
    const route = makeRoute();
    const { webhook, harness, vault } = makeWebhook({ routes: [route] });
    const sharedId = "PLANTED_SHARED_ANIM_1a2b";
    const message = makeMessage({
      text: undefined,
      caption: "captioned",
      animation: {
        file_id: sharedId,
        file_unique_id: "PLANTED_UNIQUE_SHARED_1a2b",
        file_name: "same.gif",
        mime_type: "image/gif",
        file_size: 500,
      },
      document: {
        file_id: sharedId,
        file_unique_id: "PLANTED_UNIQUE_SHARED_1a2b",
        file_name: "same.gif",
        mime_type: "image/gif",
        file_size: 500,
      },
      photo: [{ file_id: "PLANTED_PHOTO_FIRST" }, { file_id: "PLANTED_PHOTO_LAST" }],
    });
    expect(await webhook.handle(SECRET, makeUpdate(message, 7501))).toBe(200);
    const event = harness.events[0]!;
    const payload = event.payload as {
      text: string;
      files: Array<{ file_ref: string; kind: string; size?: number }>;
    };
    expect(payload.text).toBe("captioned");
    expect(payload.files).toHaveLength(2);
    const animation = payload.files.find((file) => file.kind === "animation");
    const photo = payload.files.find((file) => file.kind === "photo");
    expect(animation).toBeDefined();
    expect(photo).toBeDefined();
    expect(payload.files.some((file) => file.kind === "document")).toBe(false);
    expect(vault.unseal(animation!.file_ref, ["file", route.machine, route.route])).toBe(sharedId);
    expect(vault.unseal(photo!.file_ref, ["file", route.machine, route.route])).toBe("PLANTED_PHOTO_LAST");
    expect(photo!.size).toBeUndefined();
  });

  it("uses text before caption, falls back to caption, and derives sent_at from date or now", async () => {
    const clock = 1_234_567_890_000;
    const { webhook, harness } = makeWebhook({ now: () => clock });
    expect(
      await webhook.handle(SECRET, makeUpdate(makeMessage({ text: "PLANTED_TEXT", caption: "PLANTED_CAPTION" }), 7601)),
    ).toBe(200);
    expect(
      await webhook.handle(SECRET, makeUpdate(makeMessage({ text: undefined, caption: "PLANTED_CAPTION" }), 7602)),
    ).toBe(200);
    expect(
      await webhook.handle(
        SECRET,
        makeUpdate(
          makeMessage({
            text: undefined,
            caption: undefined,
            document: { file_id: "PLANTED_DOC_7603" },
          }),
          7603,
        ),
      ),
    ).toBe(200);
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage({ date: undefined }), 7604))).toBe(200);
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage({ date: 0 }), 7605))).toBe(200);
    expect(harness.events).toHaveLength(5);
    const payloads = harness.events.map((event) => event.payload as { text: string; files: unknown[] });
    expect(payloads[0]!.text).toBe("PLANTED_TEXT");
    expect(payloads[1]!.text).toBe("PLANTED_CAPTION");
    expect(payloads[1]!.files).toEqual([]);
    expect(payloads[2]!.text).toBe("");
    expect(payloads[2]!.files).toHaveLength(1);
    expect(harness.events[0]!.sent_at).toBe(1700000000 * 1000);
    expect(harness.events[3]!.sent_at).toBe(clock);
    expect(harness.events[4]!.sent_at).toBe(0);
  });

  it("answers 200 and delivers nothing for a sticker, a service message or empty text", async () => {
    const { webhook, harness, notifyCalls } = makeWebhook();
    const messages = [
      makeMessage({
        text: undefined,
        sticker: { file_id: "PLANTED_STICKER_ID", file_unique_id: "PLANTED_STICKER_UNIQUE" },
      }),
      makeMessage({ text: undefined, new_chat_members: [{ id: 123, is_bot: false, first_name: "Ada" }] }),
      makeMessage({ text: "" }),
      makeMessage({ text: undefined, caption: "" }),
    ];
    for (const [index, message] of messages.entries()) {
      expect(await webhook.handle(SECRET, makeUpdate(message, 7701 + index))).toBe(200);
    }
    expect(harness.events).toHaveLength(0);
    expect(notifyCalls).toHaveLength(0);
  });

  it("maps acked and unrouted to 200 and timeout to 503 without a notice", async () => {
    for (const [result, expectedStatus] of [
      ["acked", 200],
      ["unrouted", 200],
      ["timeout", 503],
    ] as const) {
      const harness = makeRelay();
      harness.setResult(result);
      const { webhook, notifyCalls } = makeWebhook({ relayHarness: harness });
      expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 7801))).toBe(expectedStatus);
      expect(harness.events).toHaveLength(1);
      expect(harness.lastSeenCalls).toHaveLength(0);
      expect(notifyCalls).toHaveLength(0);
    }
  });

  it("gives the same event id, vendor_id and order for the same update and a higher order later", async () => {
    const { webhook, harness } = makeWebhook();
    const firstUpdate = () => makeUpdate(makeMessage(), 7901);
    expect(await webhook.handle(SECRET, firstUpdate())).toBe(200);
    expect(await webhook.handle(SECRET, firstUpdate())).toBe(200);
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 7902))).toBe(200);
    expect(harness.events).toHaveLength(3);
    const [first, second, later] = harness.events;
    expect(first!.id).toBe("tg-7901");
    expect(second!.id).toBe(first!.id);
    expect(second!.vendor_id).toBe(first!.vendor_id);
    expect(second!.order).toBe(first!.order);
    expect(first!.vendor_id).toBe("7901");
    expect(first!.order).toBe("7901");
    expect(later!.id).toBe("tg-7902");
    expect(later!.vendor_id).toBe("7902");
    expect(later!.order).toBe("7902");
    expect(compareOrder(later!.order, first!.order)).toBeGreaterThan(0);
  });

  it("answers 503 within two minutes of the last contact and 200 with a notice after", async () => {
    const clock = 2_000_000_000_000;
    const harness = makeRelay();
    harness.setResult("unreachable");
    const { webhook, notifyCalls } = makeWebhook({ relayHarness: harness, now: () => clock });
    harness.setLastSeen(clock - 120_000);
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 8001))).toBe(503);
    expect(notifyCalls).toHaveLength(0);
    harness.setLastSeen(clock - 120_001);
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 8002))).toBe(200);
    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0]!.text).toBe(ENGLISH_NOTICE);
    expect(harness.lastSeenCalls).toEqual(["machine-a", "machine-a"]);
  });

  it("answers 503 within two minutes of construction when never seen and 200 with one notice after", async () => {
    const start = 2_100_000_000_000;
    let clock = start;
    const harness = makeRelay();
    harness.setResult("unreachable");
    const { webhook, notifyCalls } = makeWebhook({ relayHarness: harness, now: () => clock });
    clock = start + 120_000;
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 8101))).toBe(503);
    expect(notifyCalls).toHaveLength(0);
    clock = start + 120_001;
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 8102))).toBe(200);
    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0]!.text).toBe(ENGLISH_NOTICE);
    expect(harness.lastSeenCalls).toEqual(["machine-a", "machine-a"]);
  });

  it("sends at most one notice per route every ten minutes and again after", async () => {
    const start = 2_200_000_000_000;
    let clock = start;
    const harness = makeRelay();
    harness.setResult("unreachable");
    const { webhook, notifyCalls } = makeWebhook({ relayHarness: harness, now: () => clock });
    clock = start + 120_001;
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 8201))).toBe(200);
    expect(notifyCalls).toHaveLength(1);
    clock = start + 120_001 + 9 * 60 * 1000;
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 8202))).toBe(200);
    expect(notifyCalls).toHaveLength(1);
    clock = start + 120_001 + 10 * 60 * 1000 + 1;
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 8203))).toBe(200);
    expect(notifyCalls).toHaveLength(2);
    expect(notifyCalls[0]!.route.route).toBe("route-a");
    expect(notifyCalls[1]!.text).toBe(ENGLISH_NOTICE);
  });

  it("keeps one notice per route", async () => {
    const start = 2_300_000_000_000;
    let clock = start;
    const routeA = makeRoute();
    const routeB = makeRoute({
      route: "route-b",
      address: makeAddress({ chat: "918273645511" }),
    });
    const harness = makeRelay();
    harness.setResult("unreachable");
    const { webhook, notifyCalls } = makeWebhook({
      routes: [routeA, routeB],
      relayHarness: harness,
      now: () => clock,
    });
    clock = start + 120_001;
    const messageA = makeMessage();
    const messageB = makeMessage({
      chat: { id: 918273645511, type: "private", first_name: "Ada" },
      from: { id: 918273645511, first_name: "Ada" },
    });
    expect(await webhook.handle(SECRET, makeUpdate(messageA, 8301))).toBe(200);
    expect(await webhook.handle(SECRET, makeUpdate(messageB, 8302))).toBe(200);
    expect(notifyCalls.map((call) => call.route.route)).toEqual(["route-a", "route-b"]);
    expect(await webhook.handle(SECRET, makeUpdate(messageA, 8303))).toBe(200);
    expect(await webhook.handle(SECRET, makeUpdate(messageB, 8304))).toBe(200);
    expect(notifyCalls.map((call) => call.route.route)).toEqual(["route-a", "route-b"]);
  });

  it("writes the notice in the route's language", async () => {
    for (const [language, expected] of [
      ["it", ITALIAN_NOTICE],
      ["it-IT", ITALIAN_NOTICE],
      ["en", ENGLISH_NOTICE],
      ["fr", ENGLISH_NOTICE],
    ] as const) {
      const start = 2_400_000_000_000;
      let clock = start;
      const harness = makeRelay();
      harness.setResult("unreachable");
      const route = makeRoute({ language });
      const { webhook, notifyCalls } = makeWebhook({
        routes: [route],
        relayHarness: harness,
        now: () => clock,
      });
      clock = start + 120_001;
      expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 8401))).toBe(200);
      expect(notifyCalls).toHaveLength(1);
      expect(notifyCalls[0]!.route).toEqual(route);
      expect(notifyCalls[0]!.text).toBe(expected);
    }
  });

  it("answers before notify finishes", async () => {
    const start = 2_500_000_000_000;
    let clock = start;
    const harness = makeRelay();
    harness.setResult("unreachable");
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const notify = async () => {
      calls += 1;
      await pending;
    };
    const { webhook } = makeWebhook({ relayHarness: harness, now: () => clock, notify });
    clock = start + 120_001;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<number>((resolve) => {
      timer = setTimeout(() => resolve(-1), 300);
    });
    const status = await Promise.race([webhook.handle(SECRET, makeUpdate(makeMessage(), 8501)), timeout]);
    if (timer) clearTimeout(timer);
    expect(status).toBe(200);
    expect(calls).toBe(1);
    release();
  });

  it("tries the notice again at once when notify rejects", async () => {
    const start = 2_600_000_000_000;
    let clock = start;
    const harness = makeRelay();
    harness.setResult("unreachable");
    let calls = 0;
    let fail = true;
    const notify = async () => {
      calls += 1;
      if (fail) {
        fail = false;
        throw new Error("notify failed");
      }
    };
    const { webhook } = makeWebhook({ relayHarness: harness, now: () => clock, notify });
    clock = start + 120_001;
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 8601))).toBe(200);
    expect(calls).toBe(1);
    await delay(20);
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 8602))).toBe(200);
    expect(calls).toBe(2);
    await delay(20);
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage(), 8603))).toBe(200);
    expect(calls).toBe(2);
  });

  it("logs one info line per routed update with machine, channel, result and duration, and no private data", async () => {
    const logs = captureLogs();
    const route = makeRoute();
    const { webhook, harness } = makeWebhook({ routes: [route], log: logs.log });
    const text = "PLANTED_LOG_TEXT_5a6b";
    const fileName = "PLANTED_LOG_FILE_8e9f.pdf";
    const fileId = "PLANTED_LOG_FILE_ID_1c2d";
    const uniqueId = "PLANTED_LOG_UNIQUE_3e4f";
    const document = {
      file_id: fileId,
      file_unique_id: uniqueId,
      file_name: fileName,
      mime_type: "application/pdf",
      file_size: 10,
    };
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage({ text, document }), 8701))).toBe(200);
    expect(await webhook.handle(SECRET, makeUpdate(makeMessage({ text, document }), 8702))).toBe(200);
    expect(
      await webhook.handle(
        SECRET,
        makeUpdate(
          makeMessage({
            chat: { id: 111222333, type: "private" },
            from: { id: 111222333 },
            text,
          }),
          8703,
        ),
      ),
    ).toBe(200);
    expect(
      await webhook.handle(
        SECRET,
        makeUpdate(
          makeMessage({
            chat: { id: CHAT_ID_NUM, type: "group" },
            from: { id: CHAT_ID_NUM },
            text,
          }),
          8704,
        ),
      ),
    ).toBe(200);
    await delay(20);
    const lines = logs.lines();
    const infoLines = lines.filter((line) => line.level === 30);
    expect(infoLines).toHaveLength(2);
    expect(harness.events).toHaveLength(2);
    for (const line of infoLines) {
      expect(line.machine).toBe(route.machine);
      expect(line.channel).toBe("telegram");
      expect(line.result).toBe("acked");
      const durationKeys = ["ms", "durationMs", "duration_ms", "duration", "elapsedMs", "elapsed_ms"];
      const durations = durationKeys.filter((key) => typeof line[key] === "number");
      expect(durations.length).toBeGreaterThan(0);
      for (const key of durations) expect(line[key] as number).toBeGreaterThanOrEqual(0);
    }
    const raw = logs.raw();
    const refs: string[] = [];
    for (const event of harness.events) {
      const payload = event.payload as { message_ref: string; files: Array<{ file_ref: string }> };
      refs.push(payload.message_ref, ...payload.files.map((file) => file.file_ref));
    }
    for (const value of [
      text,
      CHAT_ID,
      String(CHAT_ID_NUM),
      fileName,
      fileId,
      uniqueId,
      PERSON_NAME,
      USERNAME,
      ...refs,
    ]) {
      expect(raw).not.toContain(value);
    }
  });
});
