// Files through the relay: the box asks for a ticket on its connection and
// moves the bytes on a separate request.

import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { downloadFile, uploadFile } from "./box-files.js";
import { startPostgres, type TestPostgres } from "./testing/postgres.js";
import { type Cleanups, linked, telegramWorld, type World } from "./testing/telegram-world.js";

const ADA = 918273645501;
const EVE = 918273645777;
const MB = 1024 * 1024;

let pg: TestPostgres;
const cleanups: Cleanups = [];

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

const link = (world: World, machine: string) => ({
  op: (route: string, kind: string, args: Record<string, unknown>) => world.call(machine, kind, args, route),
  fileUrls: () => world.client(machine).fileUrls(),
});

/** Ada's chat on m1, and the reference of the file she sent there. */
async function received(world: World, bytes: Buffer, name = "conti.pdf"): Promise<{ route: string; ref: string }> {
  const route = await linked(world, "m1", "ada", ADA);
  world.telegram.files.set("documents/f-1", bytes);
  await world.sendsFile(ADA, { file_id: "f-1", file_name: name, file_size: bytes.length });
  const event = world.inbox("m1").next(route) as unknown as { payload: { files: Array<{ file_ref: string }> } };
  return { route, ref: event.payload.files[0]!.file_ref };
}

const upload = (world: World, route: string, bytes: Buffer, caption?: string) =>
  uploadFile(link(world, "m1"), route, { name: 'rapporto "2026"\r\né.pdf', bytes, ...(caption ? { caption } : {}) });

describe("files through the relay", () => {
  it("brings a person's file of 20 MB to the machine, whole", async () => {
    const world = await telegramWorld(pg, cleanups, [{ machine: "m1", company: "Example Org" }]);
    const bytes = randomBytes(20 * MB);
    const { route, ref } = await received(world, bytes);
    const got = await downloadFile(link(world, "m1"), route, ref, 20 * MB);
    expect(got.equals(bytes)).toBe(true);
  }, 30000);

  it("sends an assistant's file of 50 MB with its name and its sentence", async () => {
    const world = await telegramWorld(pg, cleanups, [{ machine: "m1", company: "Example Org" }]);
    const route = await linked(world, "m1", "ada", ADA);
    const bytes = randomBytes(50 * MB);
    const sent = await upload(world, route, bytes, "Ecco il rapporto è pronto");
    expect(typeof sent).toBe("string");
    const [arrived] = world.telegram.uploads;
    expect(arrived!.bytes.equals(bytes)).toBe(true);
    expect(arrived!.name).toMatch(/^rapporto .2026.+é\.pdf$/);
    expect(arrived!.fields).toEqual({ chat_id: String(ADA), caption: "Ecco il rapporto è pronto" });
    // The reference names the message Telegram made: the machine can delete it.
    await world.call("m1", "delete", { message_ref: sent }, route);
    expect(world.telegram.of("deleteMessage").at(-1)).toEqual({ chat_id: String(ADA), message_id: 4343 });
  }, 60000);

  it("holds little of a file Telegram is slow to read", async () => {
    const world = await telegramWorld(pg, cleanups, [{ machine: "m1", company: "Example Org" }]);
    const route = await linked(world, "m1", "ada", ADA);
    const { ticket } = await world.call("m1", "file.send", { name: "a.bin", size: 50 * MB }, route);
    let goOn = () => {};
    world.telegram.slow.reading = new Promise((resolve) => {
      goOn = resolve;
    });
    const request = httpRequest(world.client("m1").fileUrls()[0]!, {
      method: "POST",
      headers: { authorization: `Bearer ${String(ticket)}`, "content-length": 50 * MB },
    });
    const answered = new Promise<number>((resolve, reject) => {
      request.once("response", (response) => resolve(response.resume().statusCode!));
      request.once("error", reject);
    });
    const before = process.memoryUsage().arrayBuffers;
    let taken = 0;
    const chunk = Buffer.alloc(64 * 1024);
    const writing = (async () => {
      while (taken < 50 * MB) {
        if (!request.write(chunk)) await once(request, "drain");
        taken += chunk.length;
      }
      request.end();
    })();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    // The system's own buffers on the two connections take a few megabytes.
    expect(taken).toBeLessThan(25 * MB);
    const held = process.memoryUsage().arrayBuffers - before;
    expect(held).toBeLessThan(10 * MB);
    goOn();
    await writing;
    expect(await answered).toBe(200);
    expect(world.telegram.uploads[0]!.bytes.length).toBe(50 * MB);
  }, 60000);

  it("writes a file into the topic of its assistant", async () => {
    const world = await telegramWorld(pg, cleanups, [{ machine: "m1", company: "Example Org" }]);
    const base = await linked(world, "m1", "ada", ADA);
    const { route } = await world.call("m1", "topic.open", { name: "Beppe", assistant: "a1" }, base);
    await upload(world, String(route), Buffer.from("x"));
    expect(world.telegram.uploads[0]!.fields).toMatchObject({ chat_id: String(ADA), message_thread_id: "101" });
  }, 20000);

  it("refuses a file over the channel's limit before any byte moves", async () => {
    const world = await telegramWorld(pg, cleanups, [{ machine: "m1", company: "Example Org" }]);
    const route = await linked(world, "m1", "ada", ADA);
    await expect(upload(world, route, Buffer.alloc(50 * MB + 1))).rejects.toMatchObject({ code: "too_large" });
    expect(world.telegram.uploads).toEqual([]);
  }, 20000);

  it("stops reading a file that is larger than the machine asked for", async () => {
    const world = await telegramWorld(pg, cleanups, [{ machine: "m1", company: "Example Org" }]);
    const { route, ref } = await received(world, randomBytes(2 * MB));
    await expect(downloadFile(link(world, "m1"), route, ref, MB)).rejects.toMatchObject({ code: "too_large" });
  }, 20000);

  it("carries Telegram's own refusals to the machine", async () => {
    const world = await telegramWorld(pg, cleanups, [{ machine: "m1", company: "Example Org" }]);
    const route = await linked(world, "m1", "ada", ADA);
    world.telegram.fails.set("sendDocument", { status: 403, description: "Forbidden: bot was blocked by the user" });
    await expect(upload(world, route, Buffer.from("x"))).rejects.toMatchObject({ code: "blocked" });
    world.telegram.fails.set("getFile", { status: 400, description: "Bad Request: file is too big" });
    const { ref } = await received(world, Buffer.from("x"));
    await expect(downloadFile(link(world, "m1"), route, ref, MB)).rejects.toMatchObject({ code: "too_large" });
  }, 20000);

  it("gives one machine's file to no other, and nothing without a ticket or to a machine whose chat was removed", async () => {
    const world = await telegramWorld(pg, cleanups, [
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Org" },
    ]);
    const { route, ref } = await received(world, Buffer.from("secret"));
    const other = await linked(world, "m2", "eve", EVE);
    await expect(downloadFile(link(world, "m2"), other, ref, MB)).rejects.toMatchObject({ code: "ref_refused" });
    await expect(downloadFile(link(world, "m2"), route, ref, MB)).rejects.toMatchObject({ code: "route_refused" });

    const url = world.client("m1").fileUrls()[0]!;
    for (const authorization of [undefined, "Bearer made-up", `Bearer ${ref}`]) {
      const answer = await fetch(url, authorization ? { headers: { authorization } } : {});
      expect(answer.status).toBe(401);
    }

    const { ticket } = await world.call("m1", "file.get", { file_ref: ref }, route);
    expect(String(ticket)).not.toContain("documents");
    const post = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${String(ticket)}` },
      body: "x",
    });
    expect(post.status).toBe(401);
    await world.call("m1", "unlink", {}, route);
    const late = await fetch(url, { headers: { authorization: `Bearer ${String(ticket)}` } });
    expect(late.status).toBe(401);
  }, 20000);

  it("sends nothing when the bytes stop before the end", async () => {
    const world = await telegramWorld(pg, cleanups, [{ machine: "m1", company: "Example Org" }]);
    const route = await linked(world, "m1", "ada", ADA);
    const { ticket } = await world.call("m1", "file.send", { name: "a.txt", size: 10 }, route);
    const answer = await fetch(world.client("m1").fileUrls()[0]!, {
      method: "POST",
      headers: { authorization: `Bearer ${String(ticket)}` },
      body: "short",
    });
    expect(answer.status).toBe(400);
    expect(world.telegram.uploads).toEqual([]);
  }, 20000);
});
