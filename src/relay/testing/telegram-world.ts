// A relay with a bot, a scripted Telegram behind it, and one connected box for
// each machine: the world the relay's end-to-end tests share.

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { type RelayApp, startRelay } from "../app.js";
import { RelayClient } from "../client.js";
import { makeMachineKey } from "../handshake.js";
import { Inbox } from "../inbox.js";
import { RouteStore } from "../store.js";
import { Vault } from "../vault.js";
import type { TestPostgres } from "./postgres.js";

const TOKEN = `${123456789}:${"A".repeat(35)}`;
const silentLog = pino({ level: "silent" }, { write() {} });

export type Cleanups = Array<() => unknown>;

interface Call {
  method: string;
  body: Record<string, unknown>;
}

async function fakeTelegram(cleanups: Cleanups) {
  const calls: Call[] = [];
  const fails = new Map<string, { status: number; description: string }>();
  const files = new Map<string, Buffer>();
  const uploads: Array<{ fields: Record<string, string>; name: string; bytes: Buffer }> = [];
  /** While this is pending, Telegram reads no byte of an upload. */
  const slow = { reading: Promise.resolve() };
  let thread = 100;
  const server = createServer(async (request, response) => {
    if (request.url?.endsWith("/sendDocument")) await slow.reading;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const path = request.url ?? "";
    if (path.startsWith(`/file/bot${TOKEN}/`)) {
      const file = files.get(decodeURIComponent(path.slice(`/file/bot${TOKEN}/`.length)));
      response.writeHead(file ? 200 : 404, file ? { "content-length": String(file.length) } : {});
      response.end(file);
      return;
    }
    const method = path.split("/").at(-1)!;
    const type = request.headers["content-type"] ?? "";
    if (type.startsWith("multipart/form-data")) {
      const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": type } }).formData();
      const document = form.get("document") as unknown as File;
      form.delete("document");
      const fields = Object.fromEntries([...form.entries()].map(([key, value]) => [key, String(value)]));
      uploads.push({ fields, name: document.name, bytes: Buffer.from(await document.arrayBuffer()) });
      calls.push({ method, body: fields });
    } else {
      calls.push({ method, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> });
    }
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
    if (method === "sendDocument") result = { message_id: 4343, chat: { id: 1 } };
    if (method === "getFile") {
      const id = String(calls.at(-1)!.body.file_id);
      result = { file_id: id, file_path: `documents/${id}`, file_size: files.get(`documents/${id}`)?.length };
    }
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
    /** Files Telegram holds, by path: `documents/<file id>`. */
    files,
    uploads,
    slow,
    of: (method: string) => calls.filter((call) => call.method === method).map((call) => call.body),
  };
}

export async function telegramWorld(
  pg: TestPostgres,
  cleanups: Cleanups,
  machines: Array<{ machine: string; company: string }>,
) {
  const telegram = await fakeTelegram(cleanups);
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
  if (configured.status !== 200) throw new Error(`the relay answered ${configured.status} to the bot`);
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
    app,
    client: (machine: string) => boxes.get(machine)!.client,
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
    sendsFile: (chat: number, document: { file_id: string; file_name?: string; file_size?: number }, thread?: number) =>
      update({
        message: {
          message_id: 9002,
          date: Math.floor(Date.now() / 1000),
          chat: { id: chat, type: "private" },
          from: from(chat),
          document,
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

export type World = Awaited<ReturnType<typeof telegramWorld>>;

export const codeOf = (started: Record<string, unknown>) => new URL(String(started.url)).searchParams.get("start")!;

export async function buttonsShown(world: World): Promise<{ yes: string; no: string }> {
  const markup = world.telegram.of("sendMessage").at(-1)!.reply_markup as {
    inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
  };
  const [yes, no] = markup.inline_keyboard.flat();
  return { yes: yes!.callback_data, no: no!.callback_data };
}

/** Link a chat the whole way and answer its route. */
export async function linked(world: World, machine: string, person: string, chat: number): Promise<string> {
  const started = await world.call(machine, "link.start", { channel: "telegram", person, language: "it" });
  await world.says(chat, `/start ${codeOf(started)}`);
  await world.presses(chat, (await buttonsShown(world)).yes);
  return String((await world.call(machine, "link.finish", { link: started.link })).route);
}
