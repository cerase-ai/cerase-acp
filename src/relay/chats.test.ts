// The box's side of a chat on the Cerase app: which assistant a route belongs
// to, what happens to a message nobody can take yet, and what the Telegram
// adapter asks the relay to do.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentConfig } from "../config.js";
import type { Dispatcher } from "../dispatcher.js";
import { KEPT_MESSAGE_MAX_AGE_MS } from "../pending-messages.js";
import { createTelegramRelayAdapter } from "../telegram-relay-adapter.js";
import { type ChatLink, RelayChats } from "./chats.js";
import { RelayOpError } from "./client.js";
import { discordIdAt } from "./discord-missed.js";
import { Inbox } from "./inbox.js";

vi.mock("../workspace-files.js", () => ({ writeAgentWorkspaceFile: vi.fn(async () => {}) }));

const TOPIC = "route-topic";
const BASE = "route-base";
const NOTICE = {
  title: "Approval",
  body: "Send the offer?",
  link: { label: "Open", url: "https://box.example.org/approvals/1" },
} as never;

let dir: string;
let inbox: Inbox;
let up: boolean;
let ops: Array<{ route: string; kind: string; args: Record<string, unknown> }>;
let answers: Array<unknown>;
let link: ChatLink;
let connectListeners: Array<() => void>;
let next = 1;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "relay-chats-"));
  inbox = await Inbox.open(dir);
  up = true;
  ops = [];
  answers = [];
  connectListeners = [];
  link = {
    inbox: () => inbox,
    connected: () => up,
    fileUrls: () => [],
    onConnected: (listener) => {
      connectListeners.push(listener);
      return () => {
        const index = connectListeners.indexOf(listener);
        if (index >= 0) connectListeners.splice(index, 1);
      };
    },
    async op(route, kind, args) {
      ops.push({ route, kind, args });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer ?? { message_refs: [`ref-${ops.length}`], file_refs: [] };
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function agent(id: string, routes: string[]): AgentConfig {
  return { id, channel: "telegram", transport: "cerase_app", allowed_users: routes } as unknown as AgentConfig;
}

function discordAgent(id: string, routes: string[]): AgentConfig {
  return { id, channel: "discord", transport: "cerase_app", allowed_users: routes } as unknown as AgentConfig;
}

describe("missed Discord messages", () => {
  it("asks for a new Discord route, after the last remembered id or 47 hours ago, and again when a copy returns", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const chats = new RelayChats(link);
    chats.configure([agent("tg", ["route-tg"]), discordAgent("dc", ["route-dc"])], []);
    await flush();
    expect(ops).toEqual([
      { route: "route-dc", kind: "missed", args: { after: discordIdAt(Date.now() - 47 * 60 * 60 * 1000) } },
    ]);

    await inbox.accept({
      t: "event",
      id: "dc-1",
      channel: "discord",
      route: "route-dc",
      vendor_id: "500000000000000000",
      order: "500000000000000000",
      sent_at: Date.now(),
      payload: { type: "message", text: "hello" },
    });
    chats.configure([agent("tg", ["route-tg"]), discordAgent("dc", ["route-dc", "route-dc-2"])], []);
    await flush();
    expect(ops).toHaveLength(2);
    expect(ops[1]).toEqual({
      route: "route-dc-2",
      kind: "missed",
      args: { after: discordIdAt(Date.now() - 47 * 60 * 60 * 1000) },
    });

    await inbox.accept({
      t: "event",
      id: "dc-2",
      channel: "discord",
      route: "route-dc-2",
      vendor_id: "700000000000000000",
      order: "700000000000000000",
      sent_at: Date.now(),
      payload: { type: "message", text: "there" },
    });
    chats.configure([agent("tg", ["route-tg"]), discordAgent("dc", ["route-dc", "route-dc-2"])], []);
    await flush();
    expect(ops).toHaveLength(2);

    for (const listener of connectListeners) listener();
    await flush();
    expect(ops).toHaveLength(4);
    expect(ops[2]).toEqual({
      route: "route-dc",
      kind: "missed",
      args: { after: "500000000000000000" },
    });
    expect(ops[3]).toEqual({
      route: "route-dc-2",
      kind: "missed",
      args: { after: "700000000000000000" },
    });
  });

  it("keeps the first after id through its retries even when a live message arrives", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    answers = [new RelayOpError("vendor_unavailable")];
    const chats = new RelayChats(link);
    chats.configure([discordAgent("dc", ["route-dc"])], []);
    await flush();
    expect(ops).toHaveLength(1);
    const firstAfter = ops[0]!.args.after;

    await inbox.accept({
      t: "event",
      id: "live-1",
      channel: "discord",
      route: "route-dc",
      vendor_id: "900000000000000000",
      order: "900000000000000000",
      sent_at: Date.now(),
      payload: { type: "message", text: "live" },
    });
    expect(inbox.lastVendorId("route-dc")).toBe("900000000000000000");
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(ops).toHaveLength(2);
    expect(ops[1]).toEqual({ route: "route-dc", kind: "missed", args: { after: firstAfter } });
  });

  it("logs one failure and asks again at most three times, ten seconds apart", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    answers = [
      new RelayOpError("vendor_unavailable"),
      new RelayOpError("vendor_unavailable"),
      new RelayOpError("vendor_unavailable"),
      new RelayOpError("vendor_unavailable"),
      new RelayOpError("vendor_unavailable"),
    ];
    const chats = new RelayChats(link);
    chats.configure([discordAgent("dc", ["route-dc"])], []);
    await flush();
    expect(ops).toHaveLength(1);

    for (let attempt = 2; attempt <= 4; attempt += 1) {
      await vi.advanceTimersByTimeAsync(9_999);
      await flush();
      expect(ops).toHaveLength(attempt - 1);
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(ops).toHaveLength(attempt);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    await flush();
    expect(ops).toHaveLength(4);
    expect(ops.every((op) => op.kind === "missed" && op.route === "route-dc")).toBe(true);
  });
});

function dispatcher() {
  return {
    handleMessage: vi.fn(async () => {}),
    tellKeptMessagesExpired: vi.fn(async () => ({ ok: true })),
    sendSystemMessage: vi.fn(async () => ({ ok: true })),
  };
}

function made(id: string, chats: RelayChats, d = dispatcher(), routes = [TOPIC]) {
  const adapter = createTelegramRelayAdapter(agent(id, routes), d as unknown as Dispatcher, chats);
  return { adapter, d };
}

async function arrives(
  chats: RelayChats,
  route: string,
  text: string,
  sentAt = Date.now(),
  files: unknown[] = [],
): Promise<void> {
  const id = String(next++);
  await inbox.accept({
    t: "event",
    id: `tg-${id}`,
    channel: "telegram",
    route,
    vendor_id: id,
    order: id,
    sent_at: sentAt,
    payload: { type: "message", text, files, message_ref: `m-${id}` },
  });
  await chats.arrived(route);
}

describe("a message on the Cerase app", () => {
  it("reaches the assistant its route belongs to, and nobody else", async () => {
    const chats = new RelayChats(link);
    chats.configure([agent("a1", [TOPIC]), agent("a2", ["route-other"])], []);
    const one = made("a1", chats);
    const two = made("a2", chats, dispatcher(), ["route-other"]);
    await one.adapter.start();
    await two.adapter.start();
    await arrives(chats, TOPIC, "hello");
    await vi.waitFor(() => expect(one.d.handleMessage).toHaveBeenCalledTimes(1));
    expect(one.d.handleMessage).toHaveBeenCalledWith("a1", TOPIC, "hello");
    expect(two.d.handleMessage).not.toHaveBeenCalled();
    expect(inbox.next(TOPIC)).toBeNull();
    await one.adapter.stop();
    await two.adapter.stop();
  });

  it("waits for an assistant that has not started, and is answered once when it has, in order", async () => {
    const chats = new RelayChats(link);
    chats.configure([agent("a1", [TOPIC])], []);
    await arrives(chats, TOPIC, "first");
    await arrives(chats, TOPIC, "second");
    expect(inbox.next(TOPIC)).not.toBeNull();
    const { adapter, d } = made("a1", chats);
    await adapter.start();
    await vi.waitFor(() => expect(d.handleMessage).toHaveBeenCalledTimes(2));
    expect(d.handleMessage.mock.calls.map((call) => (call as unknown[])[2])).toEqual(["first", "second"]);
    await adapter.stop();
    await arrives(chats, TOPIC, "third");
    expect(d.handleMessage).toHaveBeenCalledTimes(2);
    expect(inbox.next(TOPIC)).not.toBeNull();
  });

  it("waits for a route the configuration does not name yet", async () => {
    const chats = new RelayChats(link);
    chats.configure([agent("a1", [])], []);
    const { adapter, d } = made("a1", chats);
    await adapter.start();
    await arrives(chats, TOPIC, "early");
    expect(d.handleMessage).not.toHaveBeenCalled();
    chats.configure([agent("a1", [TOPIC])], []);
    await vi.waitFor(() => expect(d.handleMessage).toHaveBeenCalledWith("a1", TOPIC, "early"));
  });

  it("is not carried out when it is older than a kept message may be: its person is told", async () => {
    const chats = new RelayChats(link);
    chats.configure([agent("a1", [TOPIC])], []);
    const { adapter, d } = made("a1", chats);
    await adapter.start();
    await arrives(chats, TOPIC, "old", Date.now() - KEPT_MESSAGE_MAX_AGE_MS - 1000);
    await vi.waitFor(() => expect(d.tellKeptMessagesExpired).toHaveBeenCalledWith("a1", TOPIC, ["old"]));
    expect(d.handleMessage).not.toHaveBeenCalled();
    expect(inbox.next(TOPIC)).toBeNull();
  });

  it("written outside any topic goes to the person's only assistant, which answers in its topic", async () => {
    const chats = new RelayChats(link);
    chats.configure([agent("a1", [TOPIC])], [{ route: BASE, assistant_route: TOPIC, language: "it" }]);
    const { adapter, d } = made("a1", chats);
    await adapter.start();
    await arrives(chats, BASE, "ciao");
    await vi.waitFor(() => expect(d.handleMessage).toHaveBeenCalledWith("a1", TOPIC, "ciao"));
    expect(ops.filter((op) => op.kind === "send")).toEqual([]);
  });

  it("brings its files into the workspace, read on the route they arrived on", async () => {
    const chats = new RelayChats(link);
    chats.configure([agent("a1", [TOPIC])], [{ route: BASE, assistant_route: TOPIC, language: "it" }]);
    const { adapter, d } = made("a1", chats);
    const download = vi.spyOn(chats, "download").mockResolvedValue(Buffer.from("bytes"));
    await adapter.start();
    await arrives(chats, BASE, "read this", Date.now(), [
      { file_ref: "f1", kind: "document", name: "conti.pdf", size: 5 },
      { file_ref: "f2", kind: "voice" },
    ]);
    await vi.waitFor(() => expect(d.handleMessage).toHaveBeenCalledTimes(1));
    expect(download.mock.calls.map(([route, ref]) => [route, ref])).toEqual([
      [BASE, "f1"],
      [BASE, "f2"],
    ]);
    expect(d.handleMessage).toHaveBeenCalledWith(
      "a1",
      TOPIC,
      expect.stringMatching(/^\[Uploaded files: .*conti\.pdf.*voice\.ogg.*read this$/s),
    );
  });

  it("is not overtaken by the text written after its file", async () => {
    const chats = new RelayChats(link);
    chats.configure([agent("a1", [TOPIC])], []);
    const { adapter, d } = made("a1", chats);
    vi.spyOn(chats, "download").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return Buffer.from("bytes");
    });
    await adapter.start();
    await arrives(chats, TOPIC, "the file", Date.now(), [{ file_ref: "f1", kind: "document", name: "a.txt" }]);
    await arrives(chats, TOPIC, "the question");
    await vi.waitFor(() => expect(d.handleMessage).toHaveBeenCalledTimes(2));
    expect(d.handleMessage.mock.calls.map((call) => (call as unknown[])[2])).toEqual([
      expect.stringContaining("the file"),
      "the question",
    ]);
  });

  it("tells the person when a file is too large, and passes on nothing else", async () => {
    const chats = new RelayChats(link);
    chats.configure([agent("a1", [TOPIC])], []);
    const { adapter, d } = made("a1", chats);
    vi.spyOn(chats, "download").mockRejectedValue(new RelayOpError("too_large"));
    await adapter.start();
    await arrives(chats, TOPIC, "", Date.now(), [{ file_ref: "f1", kind: "video" }]);
    await vi.waitFor(() => expect(d.sendSystemMessage).toHaveBeenCalledTimes(1));
    expect(d.handleMessage).not.toHaveBeenCalled();
  });

  it("written outside any topic by a person with two assistants is answered with how to choose", async () => {
    const chats = new RelayChats(link);
    chats.configure([agent("a1", [TOPIC])], [{ route: BASE, language: "it" }]);
    await arrives(chats, BASE, "ciao");
    await vi.waitFor(() => expect(ops).toHaveLength(1));
    expect(ops[0]).toMatchObject({ route: BASE, kind: "send" });
    expect(ops[0]!.args.text).toMatch(/argomento/);
    expect(inbox.next(BASE)).toBeNull();
  });
});

describe("the Telegram adapter on the Cerase app", () => {
  async function started() {
    const chats = new RelayChats(link);
    chats.configure([agent("a1", [TOPIC])], []);
    const { adapter, d } = made("a1", chats);
    await adapter.start();
    return { adapter, d, chats };
  }

  it("is ready while a copy of the relay is connected", async () => {
    const { adapter } = await started();
    expect(adapter.ready!()).toBe(true);
    up = false;
    expect(adapter.ready!()).toBe(false);
  });

  it("sends an answer on the person's route as HTML", async () => {
    const { adapter } = await started();
    expect(await adapter.makeSendTarget(TOPIC)("the note was **not** created")).toEqual({ ok: true });
    expect(ops).toEqual([
      { route: TOPIC, kind: "send", args: { text: "the note was <b>not</b> created", html: true } },
    ]);
  });

  it.each(["invalid", "refused"])(
    "sends the original chunk as plain text when the relay refuses the markup with %s",
    async (code) => {
      const { adapter } = await started();
      answers = [new RelayOpError(code)];
      expect(await adapter.makeSendTarget(TOPIC)("**done**")).toEqual({ ok: true });
      expect(ops).toEqual([
        { route: TOPIC, kind: "send", args: { text: "<b>done</b>", html: true } },
        { route: TOPIC, kind: "send", args: { text: "**done**" } },
      ]);
    },
  );

  it("does not send again on an error that does not prove the first was refused", async () => {
    const { adapter } = await started();
    answers = [new RelayOpError("blocked")];
    expect(await adapter.makeSendTarget(TOPIC)("**done**")).toMatchObject({ ok: false });
    expect(ops).toEqual([{ route: TOPIC, kind: "send", args: { text: "<b>done</b>", html: true } }]);
  });

  it("sends the original chunk as plain text when the visible text would be over 4,096 characters", async () => {
    const { adapter } = await started();
    const chunk = "x".repeat(4097);
    expect(await adapter.makeSendTarget(TOPIC)(chunk)).toEqual({ ok: true });
    expect(ops).toEqual([{ route: TOPIC, kind: "send", args: { text: chunk } }]);
  });

  it("returns a failure instead of throwing, and tries again once Telegram's wait is over", async () => {
    const { adapter } = await started();
    answers = [new RelayOpError("blocked")];
    expect(await adapter.makeSendTarget(TOPIC)("answer")).toMatchObject({ ok: false });
    expect(ops).toHaveLength(1);
    answers = [new RelayOpError("rate_limited", 5)];
    expect(await adapter.makeSendTarget(TOPIC)("answer")).toEqual({ ok: true });
    expect(ops).toHaveLength(3);
  });

  it("posts a notice with its button, and closes it from the reference alone", async () => {
    const { adapter } = await started();
    const sent = await adapter.sendNotice!(TOPIC, NOTICE);
    expect(sent).toEqual({ ok: true, ref: { channel: "telegram", route: TOPIC, message: "ref-1" } });
    expect(ops[0]!.args).toMatchObject({
      html: true,
      buttons: [{ text: "Open", url: "https://box.example.org/approvals/1" }],
    });
    const closed = await adapter.closeNotice!((sent as unknown as { ref: never }).ref, NOTICE, "Approved");
    expect(closed).toEqual({ ok: true });
    expect(ops[1]).toMatchObject({ route: TOPIC, kind: "edit", args: { message_ref: "ref-1", html: true } });
    expect(ops[1]!.args.buttons).toEqual([{ text: "Approved", url: "https://box.example.org/approvals/1" }]);
  });

  it("spells the address out when Telegram refuses the button", async () => {
    const { adapter } = await started();
    answers = [new RelayOpError("button_refused")];
    expect(await adapter.sendNotice!(TOPIC, NOTICE)).toMatchObject({ ok: true });
    expect(ops[1]!.args).not.toHaveProperty("buttons");
    expect(ops[1]!.args.text).toContain("https://box.example.org/approvals/1");
  });

  it("refuses a notice posted by the assistant's own bot", async () => {
    const { adapter } = await started();
    const ref = { channel: "telegram", chatId: "1", messageId: 2 } as const;
    expect(await adapter.closeNotice!(ref, NOTICE, "Approved")).toMatchObject({ ok: false });
    expect(ops).toEqual([]);
  });

  it("keeps one status message, edited in place, silent, and removed at the end", async () => {
    const { adapter } = await started();
    const line = adapter.statusLine!(TOPIC)!;
    await line.show("reading");
    await line.show("writing");
    await line.close();
    expect(ops).toEqual([
      { route: TOPIC, kind: "send", args: { text: "reading", silent: true } },
      { route: TOPIC, kind: "edit", args: { message_ref: "ref-1", text: "writing" } },
      { route: TOPIC, kind: "delete", args: { message_ref: "ref-1" } },
    ]);
  });

  it("sends a file with its sentence, and asks for a link when the relay finds it too large", async () => {
    const chats = new RelayChats(link);
    const { adapter } = made("a1", chats);
    const upload = vi.spyOn(chats, "upload").mockResolvedValue("ref");
    const file = { name: "a.pdf", bytes: Buffer.from("x"), caption: "Here it is" };
    expect(await adapter.sendFile!(TOPIC, file)).toEqual({ ok: true });
    expect(upload).toHaveBeenCalledWith(TOPIC, file);
    upload.mockRejectedValue(new RelayOpError("too_large"));
    expect(await adapter.sendFile!(TOPIC, file)).toMatchObject({ ok: false, linkInstead: true });
    upload.mockRejectedValue(new RelayOpError("blocked"));
    const refused = await adapter.sendFile!(TOPIC, file);
    expect(refused).toMatchObject({ ok: false });
    expect(refused).not.toHaveProperty("linkInstead");
  });

  it("sends a sentence too long for a caption ahead of its file", async () => {
    const chats = new RelayChats(link);
    const { adapter } = made("a1", chats);
    const upload = vi.spyOn(chats, "upload").mockResolvedValue("ref");
    const caption = "x".repeat(1025);
    await adapter.sendFile!(TOPIC, { name: "a.pdf", bytes: Buffer.from("x"), caption });
    expect(ops).toEqual([{ route: TOPIC, kind: "send", args: { text: caption } }]);
    expect(upload.mock.calls[0]![1]).not.toHaveProperty("caption");
  });
});
