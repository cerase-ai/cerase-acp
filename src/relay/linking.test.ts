// «Collega Telegram»: a one-use code opened in the chat, answered there, and
// confirmed by the person's own machine before any chat reaches it; then one
// topic for each assistant.

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type RelayApp, startRelay } from "./app.js";
import { RelayClient } from "./client.js";
import { makeMachineKey } from "./handshake.js";
import { Inbox } from "./inbox.js";
import { RouteStore } from "./store.js";
import { startPostgres, type TestPostgres } from "./testing/postgres.js";
import { Vault } from "./vault.js";

const TOKEN = `${123456789}:${"A".repeat(35)}`;
const ADA = 918273645501;
const EVE = 918273645777;
const silentLog = pino({ level: "silent" }, { write() {} });

interface Call {
  method: string;
  body: Record<string, unknown>;
}

let pg: TestPostgres;
const cleanups: Array<() => unknown> = [];

beforeAll(async () => {
  pg = await startPostgres();
}, 30000);

afterAll(async () => {
  await pg.close();
}, 30000);

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  await pg.query("TRUNCATE TABLE machines, channels RESTART IDENTITY CASCADE");
}, 30000);

async function fakeTelegram() {
  const calls: Call[] = [];
  const fails = new Map<string, { status: number; description: string }>();
  let thread = 100;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const method = (request.url ?? "").split("/").at(-1)!;
    calls.push({ method, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> });
    const failure = fails.get(method);
    if (failure) {
      fails.delete(method);
      response.writeHead(failure.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error_code: failure.status, description: failure.description }));
      return;
    }
    let result: unknown = true;
    if (method === "getMe") result = { username: "ada_prova_bot", has_topics_enabled: true };
    if (method === "sendMessage") result = { message_id: 4242 };
    if (method === "createForumTopic") {
      thread += 1;
      result = { message_thread_id: thread, name: "x", icon_color: 1 };
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    fails,
    of: (method: string) => calls.filter((call) => call.method === method).map((call) => call.body),
  };
}

async function setUp(machines: Array<{ machine: string; company: string }>) {
  const telegram = await fakeTelegram();
  const keys = { lookupKey: randomBytes(32), sealKey: randomBytes(32) };
  const store = await RouteStore.open({ databaseUrl: pg.url, vault: new Vault(keys), log: silentLog });
  const boxKeys = new Map<string, ReturnType<typeof makeMachineKey>>();
  for (const entry of machines) {
    await store.addMachine(entry);
    const key = makeMachineKey();
    boxKeys.set(entry.machine, key);
    await store.addKey({ machine: entry.machine, keyId: `${entry.machine}-k`, publicKey: key.publicKey });
  }
  await store.close();

  const adminToken = randomBytes(24).toString("base64url");
  const app: RelayApp = await startRelay({
    settings: {
      copy: "a",
      port: 0,
      adminPort: 0,
      adminToken,
      databaseUrl: pg.url,
      publicUrl: "https://relay.example.org",
      ...keys,
    },
    reloadMs: 100,
    log: silentLog,
    telegramBaseUrl: telegram.baseUrl,
  });
  cleanups.push(() => app.stop());
  const configured = await fetch(`http://127.0.0.1:${app.adminPort}/channels/telegram`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ token: TOKEN }),
  });
  expect(configured.status).toBe(200);
  const secret = String(telegram.of("setWebhook")[0]!.secret_token);

  const boxes = new Map<string, { client: RelayClient; inbox: Inbox }>();
  for (const { machine } of machines) {
    const dir = mkdtempSync(join(tmpdir(), "relay-linking-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const inbox = await Inbox.open(dir);
    const client = new RelayClient({
      copies: [{ name: "a", url: `ws://127.0.0.1:${app.port}/box` }],
      keyId: `${machine}-k`,
      privateKey: boxKeys.get(machine)!.privateKey,
      inbox,
      onMessage: () => {},
    });
    cleanups.push(() => client.stop());
    boxes.set(machine, { client, inbox });
    for (let i = 0; i < 400 && !client.copyConnected().includes("a"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  let updateId = 7000;
  const update = async (body: Record<string, unknown>): Promise<number> => {
    updateId += 1;
    const response = await fetch(`http://127.0.0.1:${app.port}/hooks/telegram`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-telegram-bot-api-secret-token": secret },
      body: JSON.stringify({ update_id: updateId, ...body }),
    });
    return response.status;
  };
  const from = (id: number) => ({
    id,
    first_name: "Ada",
    last_name: "Prova",
    username: "ada_prova",
    language_code: "en",
  });
  return {
    telegram,
    call: (machine: string, kind: string, args: Record<string, unknown>, route = "") =>
      boxes.get(machine)!.client.op(route, kind, args) as Promise<Record<string, unknown>>,
    inbox: (machine: string) => boxes.get(machine)!.inbox,
    says: (chat: number, text: string, thread?: number) =>
      update({
        message: {
          message_id: 9001,
          date: Math.floor(Date.now() / 1000),
          chat: { id: chat, type: "private" },
          from: from(chat),
          text,
          ...(thread === undefined ? {} : { is_topic_message: true, message_thread_id: thread }),
        },
      }),
    presses: (chat: number, data: string, presser = chat) =>
      update({
        callback_query: {
          id: "cb-1",
          from: from(presser),
          data,
          message: { message_id: 4242, date: 1, chat: { id: chat, type: "private" } },
        },
      }),
  };
}

type World = Awaited<ReturnType<typeof setUp>>;

const codeOf = (started: Record<string, unknown>) => new URL(String(started.url)).searchParams.get("start")!;

async function buttonsShown(world: World): Promise<{ yes: string; no: string }> {
  const markup = world.telegram.of("sendMessage").at(-1)!.reply_markup as {
    inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
  };
  const [yes, no] = markup.inline_keyboard.flat();
  return { yes: yes!.callback_data, no: no!.callback_data };
}

async function linked(world: World, machine: string, person: string, chat: number): Promise<string> {
  const started = await world.call(machine, "link.start", { channel: "telegram", person, language: "it" });
  await world.says(chat, `/start ${codeOf(started)}`);
  await world.presses(chat, (await buttonsShown(world)).yes);
  return String((await world.call(machine, "link.finish", { link: started.link })).route);
}

describe("linking a Telegram chat to a person", () => {
  it("names the company in the chat, shows the account to the machine, and opens the chat only once both said yes", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    const started = await world.call("m1", "link.start", { channel: "telegram", person: "ada", language: "it" });

    expect(started.url).toMatch(/^https:\/\/t\.me\/ada_prova_bot\?start=[A-Za-z0-9_-]{43}$/);
    expect(Number(started.expires_at)).toBeGreaterThan(Date.now() + 9 * 60_000);
    expect(await world.call("m1", "link.state", { link: started.link })).toEqual({ state: "waiting" });

    expect(await world.says(ADA, `/start ${codeOf(started)}`)).toBe(200);
    const asked = world.telegram.of("sendMessage").at(-1)!;
    expect(asked.chat_id).toBe(String(ADA));
    expect(asked.text).toContain("Example Org");
    expect(await world.call("m1", "link.state", { link: started.link })).toEqual({ state: "opened" });
    await expect(world.call("m1", "link.finish", { link: started.link })).rejects.toMatchObject({
      code: "invalid_link",
    });

    const { yes } = await buttonsShown(world);
    expect(Buffer.byteLength(yes)).toBeLessThanOrEqual(64);
    expect(await world.presses(ADA, yes)).toBe(200);
    expect(world.telegram.of("answerCallbackQuery")).toHaveLength(1);
    expect(world.telegram.of("editMessageText").at(-1)).toMatchObject({ chat_id: String(ADA), message_id: 4242 });
    expect(await world.call("m1", "link.state", { link: started.link })).toEqual({
      state: "answered",
      name: "Ada Prova (@ada_prova)",
    });

    const { route } = await world.call("m1", "link.finish", { link: started.link });
    expect(await world.says(ADA, "ciao")).toBe(200);
    expect(world.inbox("m1").next(String(route))).not.toBeNull();
    await expect(world.call("m1", "link.finish", { link: started.link })).rejects.toMatchObject({
      code: "invalid_link",
    });
  }, 20000);

  it("keeps neither the code, nor the chat, nor the name readable in the database", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    const started = await world.call("m1", "link.start", { channel: "telegram", person: "ada", language: "it" });
    await world.says(ADA, `/start ${codeOf(started)}`);
    await world.presses(ADA, (await buttonsShown(world)).yes);

    const rows = (await pg.allRowsAsText()).join("\n");
    for (const secret of [codeOf(started), String(ADA), "Prova", "ada_prova"]) expect(rows).not.toContain(secret);
  }, 20000);

  it("refuses an expired, a used and an invented code with the same words", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    const start = () => world.call("m1", "link.start", { channel: "telegram", person: "ada", language: "it" });

    const expired = await start();
    await pg.query("UPDATE link_codes SET expires_at = now() - interval '1 second'");
    await world.says(ADA, `/start ${codeOf(expired)}`);

    const used = await start();
    await world.says(ADA, `/start ${codeOf(used)}`);
    await world.says(EVE, `/start ${codeOf(used)}`);
    await world.says(EVE + 1, `/start ${"x".repeat(43)}`);

    const texts = world.telegram.of("sendMessage").map((body) => [body.chat_id, body.text, "reply_markup" in body]);
    expect(texts).toHaveLength(4);
    expect(texts.map((text) => text[2])).toEqual([false, true, false, false]);
    expect(texts[0]![1]).toBe(texts[2]![1]);
    expect(texts[2]![1]).toBe(texts[3]![1]);
    expect(await world.call("m1", "link.state", { link: expired.link })).toEqual({ state: "gone" });
  }, 20000);

  it("voids the first code when the person asks for another", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    const first = await world.call("m1", "link.start", { channel: "telegram", person: "ada", language: "it" });
    await world.call("m1", "link.start", { channel: "telegram", person: "ada", language: "it" });

    expect(await world.call("m1", "link.state", { link: first.link })).toEqual({ state: "gone" });
  }, 20000);

  it("ends the link when the person in the chat says it was not them", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    const started = await world.call("m1", "link.start", { channel: "telegram", person: "ada", language: "it" });
    await world.says(ADA, `/start ${codeOf(started)}`);
    await world.presses(ADA, (await buttonsShown(world)).no);

    expect(await world.call("m1", "link.state", { link: started.link })).toEqual({ state: "gone" });
  }, 20000);

  it("takes the answer only from the chat that opened the code", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    const started = await world.call("m1", "link.start", { channel: "telegram", person: "ada", language: "it" });
    await world.says(ADA, `/start ${codeOf(started)}`);
    const { yes } = await buttonsShown(world);
    await world.presses(EVE, yes);
    await world.presses(ADA, yes, EVE);

    expect(await world.call("m1", "link.state", { link: started.link })).toEqual({ state: "opened" });
  }, 20000);

  it("hides one machine's link from another", async () => {
    const world = await setUp([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Example Two" },
    ]);
    const started = await world.call("m1", "link.start", { channel: "telegram", person: "ada", language: "it" });
    await world.says(ADA, `/start ${codeOf(started)}`);
    await world.presses(ADA, (await buttonsShown(world)).yes);

    expect(await world.call("m2", "link.state", { link: started.link })).toEqual({ state: "gone" });
    await expect(world.call("m2", "link.finish", { link: started.link })).rejects.toMatchObject({
      code: "invalid_link",
    });
    await world.call("m2", "link.drop", { link: started.link });
    expect(await world.call("m1", "link.state", { link: started.link })).toMatchObject({ state: "answered" });
    await world.call("m1", "link.drop", { link: started.link });
    expect(await world.call("m1", "link.state", { link: started.link })).toEqual({ state: "gone" });
  }, 20000);

  it("asks Telegram to deliver the opening again when the question could not be sent, and asks it then", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    const started = await world.call("m1", "link.start", { channel: "telegram", person: "ada", language: "it" });
    world.telegram.fails.set("sendMessage", { status: 502, description: "bad gateway" });

    expect(await world.says(ADA, `/start ${codeOf(started)}`)).toBe(503);
    expect(await world.says(ADA, `/start ${codeOf(started)}`)).toBe(200);
    expect(world.telegram.of("sendMessage").at(-1)).toHaveProperty("reply_markup");

    world.telegram.fails.set("sendMessage", { status: 403, description: "Forbidden: bot was blocked by the user" });
    expect(await world.says(ADA, `/start ${codeOf(started)}`)).toBe(200);
  }, 20000);

  it("tells an unlinked person how to begin, and passes no /start to an assistant", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    await world.says(ADA, "/start");
    expect(world.telegram.of("sendMessage")).toHaveLength(1);
    expect(world.telegram.of("sendMessage")[0]!.text).toContain("Cerase");

    const route = await linked(world, "m1", "ada", ADA);
    await world.says(ADA, "/start");
    expect(world.inbox("m1").next(route)).toBeNull();
  }, 20000);

  it.each([
    [{}],
    [{ channel: "slack", person: "ada", language: "it" }],
    [{ channel: "telegram", person: "", language: "it" }],
    [{ channel: "telegram", person: "x".repeat(200), language: "it" }],
  ])("refuses to start from %j", async (args) => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    await expect(world.call("m1", "link.start", args)).rejects.toMatchObject({ code: "invalid" });
  });
});

describe("a topic for each assistant", () => {
  it("opens, renames and closes a topic whose messages reach its own route", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    const base = await linked(world, "m1", "ada", ADA);
    const { route } = await world.call("m1", "topic.open", { assistant: "luigi", name: "Luigi" }, base);
    expect(world.telegram.of("createForumTopic")).toEqual([{ chat_id: String(ADA), name: "Luigi" }]);

    await world.says(ADA, "in the topic", 101);
    expect(world.inbox("m1").next(String(route))).not.toBeNull();
    expect(world.inbox("m1").next(base)).toBeNull();

    await world.call("m1", "topic.rename", { name: "Luigi B" }, String(route));
    expect(world.telegram.of("editForumTopic")).toEqual([
      { chat_id: String(ADA), message_thread_id: 101, name: "Luigi B" },
    ]);

    await world.call("m1", "topic.close", {}, String(route));
    expect(world.telegram.of("deleteForumTopic")).toEqual([{ chat_id: String(ADA), message_thread_id: 101 }]);
    await expect(world.call("m1", "send", { text: "x" }, String(route))).rejects.toMatchObject({
      code: "route_refused",
    });
  }, 20000);

  it("gives the same topic when an assistant's is asked for twice", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    const base = await linked(world, "m1", "ada", ADA);
    const first = await world.call("m1", "topic.open", { assistant: "luigi", name: "Luigi" }, base);
    const again = await world.call("m1", "topic.open", { assistant: "luigi", name: "Luigi" }, base);

    expect(again.route).toBe(first.route);
    expect(world.telegram.of("createForumTopic")).toHaveLength(1);
  }, 20000);

  it("forgets a topic the person already deleted", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    const base = await linked(world, "m1", "ada", ADA);
    const { route } = await world.call("m1", "topic.open", { assistant: "luigi", name: "Luigi" }, base);
    world.telegram.fails.set("deleteForumTopic", { status: 400, description: "Bad Request: message thread not found" });

    await world.call("m1", "topic.close", {}, String(route));
    await expect(world.call("m1", "typing", {}, String(route))).rejects.toMatchObject({ code: "route_refused" });
  }, 20000);

  it("drops the person's chat and all their topics when the machine unlinks it", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    const base = await linked(world, "m1", "ada", ADA);
    const { route } = await world.call("m1", "topic.open", { assistant: "luigi", name: "Luigi" }, base);
    await world.call("m1", "unlink", {}, base);

    for (const gone of [base, String(route)]) {
      await expect(world.call("m1", "typing", {}, gone)).rejects.toMatchObject({ code: "route_refused" });
    }
    await world.says(ADA, "still there?");
    expect(world.inbox("m1").next(base)).toBeNull();
  }, 20000);

  it("lets one Telegram account work with two companies, each in its own topics", async () => {
    const world = await setUp([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Example Two" },
    ]);
    const first = await linked(world, "m1", "ada", ADA);
    const second = await linked(world, "m2", "ada2", ADA);
    const { route } = await world.call("m2", "topic.open", { assistant: "mario", name: "Mario" }, second);

    await world.says(ADA, "outside any topic");
    await world.says(ADA, "to mario", 101);
    expect(world.inbox("m1").next(first)).not.toBeNull();
    expect(world.inbox("m2").next(String(route))).not.toBeNull();

    await world.call("m2", "send", { text: "hello" }, second);
    expect(world.telegram.of("sendMessage").at(-1)).not.toHaveProperty("message_thread_id");
  }, 20000);

  it("does not hand a chat linked by one person to another person of the same machine", async () => {
    const world = await setUp([{ machine: "m1", company: "Example Org" }]);
    await linked(world, "m1", "ada", ADA);
    await expect(linked(world, "m1", "bea", ADA)).rejects.toMatchObject({ code: "taken" });
  }, 20000);

  it.each([[{}], [{ assistant: "luigi", name: "" }], [{ assistant: "luigi", name: "x".repeat(129) }]])(
    "refuses a topic from %j",
    async (args) => {
      const world = await setUp([{ machine: "m1", company: "Example Org" }]);
      const base = await linked(world, "m1", "ada", ADA);
      await expect(world.call("m1", "topic.open", args, base)).rejects.toMatchObject({ code: "invalid" });
    },
    20000,
  );
});
