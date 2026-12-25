// Discord through the one app Cerase keeps for every company: each assistant
// answers in a private channel of its own, under its name, with that channel's
// webhook. Discord is a real HTTP server here, so what is asserted is what the
// vendor's client sends.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliveryResult } from "./chat-adapter.js";
import { type AgentConfig, loadConfig } from "./config.js";
import { createDiscordRelayAdapter } from "./discord-relay-adapter.js";
import type { Dispatcher } from "./dispatcher.js";
import { KEPT_MESSAGE_MAX_AGE_MS } from "./pending-messages.js";
import { discordNoticeMessages, type NoticeRef, type PlatformNotice } from "./platform-notice.js";
import { type ChatLink, RelayChats } from "./relay/chats.js";
import { Inbox } from "./relay/inbox.js";
import { chunkForDiscord } from "./send-queue.js";

const logs = vi.hoisted(() => [] as { name: string; level: string; fields: Record<string, unknown>; msg: string }[]);
vi.mock("./logger.js", () => ({
  makeLogger: (name: string) => {
    const at =
      (level: string) =>
      (fields: Record<string, unknown> = {}, msg = "") =>
        logs.push({ name, level, fields, msg });
    return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error"), fatal: at("fatal") };
  },
}));

const stored = vi.hoisted(() => ({ files: [] as Array<{ path: string; bytes: string }> }));
vi.mock("./workspace-files.js", () => ({
  writeAgentWorkspaceFile: vi.fn(async (_container: string, path: string, bytes: Buffer) => {
    stored.files.push({ path, bytes: bytes.toString("utf8") });
  }),
}));

const NOTICE: PlatformNotice = {
  title: "Approval",
  body: "Send the offer?",
  link: { label: "Open", url: "https://box.example.org/approvals/1" },
};

interface Call {
  method: string;
  path: string;
  webhookId: string;
  webhookToken: string;
  messageId?: string;
  body: Record<string, unknown>;
  file?: { name: string; bytes: Buffer };
  headers: IncomingHttpHeaders;
}

interface MultipartPart {
  headers: string;
  body: Buffer;
}

function multipartParts(raw: Buffer, boundary: string): MultipartPart[] {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: MultipartPart[] = [];
  let start = raw.indexOf(delimiter);
  while (start !== -1) {
    const after = start + delimiter.length;
    if (raw.subarray(after, after + 2).toString() === "--") break;
    const next = raw.indexOf(delimiter, after);
    if (next === -1) break;
    let part = raw.subarray(after, next);
    if (part.subarray(0, 2).toString() === "\r\n") part = part.subarray(2);
    if (part.subarray(-2).toString() === "\r\n") part = part.subarray(0, part.length - 2);
    const separator = part.indexOf("\r\n\r\n");
    if (separator !== -1) {
      parts.push({
        headers: part.subarray(0, separator).toString("utf8"),
        body: part.subarray(separator + 4),
      });
    }
    start = next;
  }
  return parts;
}

async function readRequest(request: IncomingMessage): Promise<{
  body: Record<string, unknown>;
  file?: { name: string; bytes: Buffer };
}> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks);
  const type = request.headers["content-type"] ?? "";
  if (type.startsWith("multipart/form-data")) {
    const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(type);
    const boundary = match?.[1] ?? match?.[2]?.trim() ?? "";
    let body: Record<string, unknown> = {};
    let file: { name: string; bytes: Buffer } | undefined;
    for (const part of multipartParts(raw, boundary)) {
      if (/name="payload_json"/.test(part.headers)) {
        body = JSON.parse(part.body.toString("utf8")) as Record<string, unknown>;
      } else {
        const filename = /filename="([^"]*)"/.exec(part.headers);
        if (filename) file = { name: filename[1]!, bytes: part.body };
      }
    }
    return { body, ...(file ? { file } : {}) };
  }
  const text = raw.toString("utf8");
  return { body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

let server: Server;
let calls: Call[];
let webhooks: Map<string, { token: string; channelId: string }>;
let deleted: Set<string>;
let channelGone: Set<string>;
let rateLimitNextPost: number;
let dir: string;
let inbox: Inbox;
let link: ChatLink;
let up: boolean;
let turn = 0;
let apiUrl: string;
let messageSeq = 0;

function channelOf(webhookId: string): string {
  return webhooks.get(webhookId)?.channelId ?? `C-${webhookId}`;
}

beforeEach(async () => {
  calls = [];
  webhooks = new Map();
  deleted = new Set();
  channelGone = new Set();
  rateLimitNextPost = 0;
  stored.files.length = 0;
  logs.length = 0;
  up = true;
  turn += 1;
  messageSeq = 0;
  server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      const webhook = /^\/api\/v10\/webhooks\/([^/]+)\/([^/]+)(?:\/messages\/([^/]+))?$/.exec(path);
      const parsed = await readRequest(request);
      const answer = (status: number, payload?: unknown, headers: Record<string, string> = {}) => {
        if (payload === undefined) {
          response.writeHead(status, headers).end();
          return;
        }
        response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(payload));
      };
      if (!webhook) return answer(404, { message: "404: Not Found", code: 0 });
      const [, webhookId, webhookToken, messageId] = webhook;
      calls.push({
        method: request.method ?? "",
        path,
        webhookId: webhookId!,
        webhookToken: webhookToken!,
        ...(messageId ? { messageId } : {}),
        body: parsed.body,
        ...(parsed.file ? { file: parsed.file } : {}),
        headers: request.headers,
      });
      const gone = (): boolean => {
        if (deleted.has(webhookId!)) {
          answer(404, { message: "Unknown Webhook", code: 10015 });
          return true;
        }
        if (channelGone.has(webhookId!)) {
          answer(404, { message: "Unknown Channel", code: 10003 });
          return true;
        }
        const known = webhooks.get(webhookId!);
        if (known && known.token !== webhookToken) {
          answer(401, { message: "401: Unauthorized", code: 0 });
          return true;
        }
        return false;
      };

      if (request.method === "GET" && messageId === undefined) {
        if (gone()) return;
        return answer(200, { id: webhookId, type: 1, channel_id: channelOf(webhookId!) });
      }
      if (request.method === "POST" && messageId === undefined) {
        if (gone()) return;
        if (rateLimitNextPost > 0) {
          rateLimitNextPost -= 1;
          return answer(
            429,
            { message: "You are being rate limited.", retry_after: 0.2, global: false },
            {
              "Retry-After": "0.2",
              "X-RateLimit-Reset-After": "0.2",
              "X-RateLimit-Limit": "1",
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Bucket": "test",
            },
          );
        }
        const content = typeof parsed.body.content === "string" ? parsed.body.content : "";
        if (content.length > 2000) {
          return answer(400, { message: "Invalid Form Body", code: 50035 });
        }
        if (parsed.file?.name === "too-big.bin") {
          return answer(400, { message: "Request entity too large", code: 40005 });
        }
        if (parsed.file?.name === "http-413.bin") return answer(413);
        messageSeq += 1;
        const id = String(900000000000000000n + BigInt(messageSeq));
        return answer(200, {
          id,
          channel_id: channelOf(webhookId!),
          content,
          embeds: Array.isArray(parsed.body.embeds) ? parsed.body.embeds : [],
          components: Array.isArray(parsed.body.components) ? parsed.body.components : [],
        });
      }
      if (request.method === "PATCH" && messageId !== undefined) {
        if (gone()) return;
        return answer(200, {
          id: messageId,
          channel_id: channelOf(webhookId!),
          content: typeof parsed.body.content === "string" ? parsed.body.content : "",
          embeds: [],
          components: Array.isArray(parsed.body.components) ? parsed.body.components : [],
        });
      }
      if (request.method === "DELETE" && messageId !== undefined) {
        if (gone()) return;
        return answer(204);
      }
      return answer(404, { message: "404: Not Found", code: 0 });
    })().catch((err: unknown) => {
      response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ message: String(err) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  dir = mkdtempSync(join(tmpdir(), "discord-relay-"));
  inbox = await Inbox.open(dir);
  link = {
    inbox: () => inbox,
    connected: () => up,
    fileUrls: () => [],
    op: async () => {
      throw new Error("nothing here goes through the relay");
    },
  };
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

function agent(id: string, over: Partial<NonNullable<AgentConfig["discord"]>> = {}): AgentConfig {
  return {
    id,
    channel: "discord",
    transport: "cerase_app",
    allowed_users: [`route-${id}`],
    discord: {
      channel: `C-${id}`,
      webhook_id: `W-${id}`,
      webhook_token: `webhook-token-${turn}-${id}`,
      name: `Name of ${id}`,
      people: ["P1"],
      ...over,
    },
  } as unknown as AgentConfig;
}

function dispatcher() {
  return {
    handleMessage: vi.fn(async (_agent: string, _user: string, _text: string) => {}),
    tellKeptMessagesExpired: vi.fn(async () => ({ ok: true })),
    sendSystemMessage: vi.fn(async (_agent: string, _user: string, _text: string) => ({ ok: true })),
  };
}

function registerWebhook(config: AgentConfig): void {
  const block = config.discord!;
  webhooks.set(block.webhook_id, { token: block.webhook_token, channelId: block.channel });
}

function makeAdapter(config: AgentConfig, d: ReturnType<typeof dispatcher>, chats: RelayChats) {
  registerWebhook(config);
  return createDiscordRelayAdapter(config, d as unknown as Dispatcher, chats, { apiUrl });
}

async function started(...agents: AgentConfig[]) {
  const chats = new RelayChats(link);
  chats.configure(agents, []);
  const made = [];
  for (const config of agents) {
    const d = dispatcher();
    const adapter = makeAdapter(config, d, chats);
    await adapter.start();
    made.push({ adapter, d, route: config.allowed_users[0]!, config });
  }
  return { chats, made };
}

async function arrives(chats: RelayChats, route: string, payload: Record<string, unknown>): Promise<void> {
  const id = `${turn}-${calls.length}-${Math.random()}`;
  const sentAt = typeof payload.sent_at === "number" ? payload.sent_at : Date.now();
  await inbox.accept({
    t: "event",
    id: `dc-${id}`,
    channel: "discord",
    route,
    vendor_id: id,
    order: "1760000000.000100",
    sent_at: sentAt,
    payload: { type: "message", text: "", files: [], sender: "P1", ...payload },
  });
  await chats.arrived(route);
}

function refOf(result: DeliveryResult): NoticeRef {
  if (!result.ok || !result.ref) throw new Error("the notice was not posted");
  return result.ref;
}

const sent = (method: string) => calls.filter((call) => call.method === method);
const posts = () => calls.filter((call) => call.method === "POST");

describe("an assistant on the Cerase app of Discord", () => {
  it("hears and answers in its own channel, under its own name, with its own webhook", async () => {
    const { chats, made } = await started(
      agent("a1", { icon_url: "https://box.example.org/portraits/a1.png" }),
      agent("a2"),
    );
    await arrives(chats, "route-a1", { text: "to the first" });
    await arrives(chats, "route-a2", { text: "to the second" });
    await vi.waitFor(() => expect(made[1]!.d.handleMessage).toHaveBeenCalled());
    expect(made[0]!.d.handleMessage.mock.calls).toEqual([["a1", "route-a1", "to the first"]]);
    expect(made[1]!.d.handleMessage.mock.calls).toEqual([["a2", "route-a2", "to the second"]]);

    for (const { adapter, route } of made) {
      expect(adapter.captionLimit).toBe(2000);
      expect(await adapter.makeSendTarget(route)("**done**")).toEqual({ ok: true });
    }
    const answerPosts = posts().filter((call) => call.body.content === "**done**");
    expect(answerPosts.map((call) => [call.webhookId, call.webhookToken])).toEqual([
      ["W-a1", made[0]!.config.discord!.webhook_token],
      ["W-a2", made[1]!.config.discord!.webhook_token],
    ]);
    expect(answerPosts[0]!.body).toMatchObject({
      content: "**done**",
      username: "Name of a1",
      avatar_url: "https://box.example.org/portraits/a1.png",
      allowed_mentions: { parse: [] },
    });
    expect(answerPosts[1]!.body).toMatchObject({
      content: "**done**",
      username: "Name of a2",
      allowed_mentions: { parse: [] },
    });
    expect(answerPosts[1]!.body).not.toHaveProperty("avatar_url");
  });

  it("takes no order from somebody else in the channel", async () => {
    const { chats, made } = await started(agent("a1"));
    await arrives(chats, "route-a1", { text: "do this", sender: "P-GUEST" });
    await arrives(chats, "route-a1", { text: "and this" });
    await vi.waitFor(() => expect(made[0]!.d.handleMessage).toHaveBeenCalled());
    expect(made[0]!.d.handleMessage.mock.calls.map((call) => call[2])).toEqual(["and this"]);
  });

  it("tells the assistant a kept message expired, and does not read it", async () => {
    const { chats, made } = await started(agent("a1"));
    await arrives(chats, "route-a1", {
      text: "old news",
      sent_at: Date.now() - KEPT_MESSAGE_MAX_AGE_MS - 1000,
    });
    await vi.waitFor(() => expect(made[0]!.d.tellKeptMessagesExpired).toHaveBeenCalled());
    expect(made[0]!.d.tellKeptMessagesExpired).toHaveBeenCalledWith("a1", "route-a1", ["old news"]);
    expect(made[0]!.d.handleMessage).not.toHaveBeenCalled();
  });

  it("fetches a file from Discord's CDN only, and with no credential", async () => {
    const fetched: Array<{ url: string; authorization: string | undefined }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        fetched.push({ url: String(url), authorization: init?.headers?.Authorization });
        return new Response("the file");
      }),
    );
    const { chats, made } = await started(agent("a1"));
    await arrives(chats, "route-a1", {
      text: "read them",
      files: [
        { kind: "file", url: "https://cdn.discordapp.com/attachments/1/a.pdf", name: "a.pdf", size: 8 },
        { kind: "file", url: "https://media.discordapp.net/attachments/1/b.pdf", name: "b.pdf" },
        { kind: "file", url: "https://files.example.org/c.pdf", name: "c.pdf" },
        { kind: "file", url: "http://cdn.discordapp.com/d.pdf", name: "d.pdf" },
        { kind: "file", url: "https://cdn.discordapp.com.example.org/e.pdf", name: "e.pdf" },
        { kind: "file", url: "https://sub.cdn.discordapp.com/f.pdf", name: "f.pdf" },
      ],
    });
    await vi.waitFor(() => expect(made[0]!.d.handleMessage).toHaveBeenCalled());
    expect(fetched).toEqual([
      { url: "https://cdn.discordapp.com/attachments/1/a.pdf", authorization: undefined },
      { url: "https://media.discordapp.net/attachments/1/b.pdf", authorization: undefined },
    ]);
    expect(stored.files.map((file) => file.bytes)).toEqual(["the file", "the file"]);
    expect(made[0]!.d.handleMessage.mock.calls[0]![2]).toContain("read them");
    expect(made[0]!.d.handleMessage.mock.calls[0]![2]).toContain("[Uploaded files:");
  });

  it("sends an answer of 5,000 characters in pieces Discord takes, each under its name", async () => {
    const { made } = await started(agent("a1", { icon_url: "https://box.example.org/portraits/a1.png" }));
    const long = "a".repeat(5000);
    expect(await made[0]!.adapter.makeSendTarget(made[0]!.route)(long)).toEqual({ ok: true });
    const chunks = chunkForDiscord(long);
    const answerPosts = posts().filter((call) => call.webhookId === "W-a1");
    expect(answerPosts.map((call) => call.body.content)).toEqual(chunks);
    expect(answerPosts.length).toBeGreaterThan(1);
    for (const call of answerPosts) {
      expect(String(call.body.content).length).toBeLessThanOrEqual(2000);
      expect(call.body).toMatchObject({
        username: "Name of a1",
        avatar_url: "https://box.example.org/portraits/a1.png",
        allowed_mentions: { parse: [] },
      });
    }
  });

  it("posts the status line silently, edits it no sooner than two seconds apart, and deletes it", async () => {
    const { made } = await started(agent("a1", { icon_url: "https://box.example.org/portraits/a1.png" }));
    const { adapter, route } = made[0]!;
    let now = 1_700_000_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const line = adapter.statusLine!(route)!;
      await line.show("step 1");
      await line.show("step 2");
      now += 1_000;
      await line.show("step 3");
      now += 1_000;
      await line.show("step 4");
      await line.close();
    } finally {
      spy.mockRestore();
    }
    const post = posts().find((call) => call.body.content === "step 1");
    expect(post?.body).toMatchObject({
      content: "step 1",
      flags: 4096,
      username: "Name of a1",
      avatar_url: "https://box.example.org/portraits/a1.png",
      allowed_mentions: { parse: [] },
    });
    const edits = sent("PATCH");
    expect(edits.map((call) => call.body.content)).toEqual(["step 2", "step 4"]);
    for (const call of edits) {
      expect(call.messageId).toBe("900000000000000001");
      expect(call.body).toMatchObject({ allowed_mentions: { parse: [] } });
    }
    const deletes = sent("DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.messageId).toBe("900000000000000001");
  });

  it("posts a notice with its button and closes only its components from the reference alone", async () => {
    const { chats, made } = await started(agent("a1", { icon_url: "https://box.example.org/portraits/a1.png" }));
    const { adapter, route, config } = made[0]!;
    const posted = await adapter.sendNotice!(route, NOTICE);
    expect(posted).toMatchObject({ ok: true, ref: { channel: "discord", channelId: "C-a1" } });
    const ref = refOf(posted);
    if (ref.channel !== "discord") throw new Error("the notice was not posted on Discord");
    const noticePosts = posts().filter((call) => call.webhookId === "W-a1");
    expect(noticePosts).toHaveLength(discordNoticeMessages(NOTICE).length);
    for (const call of noticePosts) {
      expect(call.body).toMatchObject({
        username: "Name of a1",
        avatar_url: "https://box.example.org/portraits/a1.png",
        allowed_mentions: { parse: [] },
      });
    }
    expect(noticePosts.at(-1)!.body.components).toBeTruthy();

    // A fresh adapter, as after a restart of the bridge, reaches the message
    // from the reference alone.
    const restarted = createDiscordRelayAdapter(config, dispatcher() as unknown as Dispatcher, chats, { apiUrl });
    expect(await restarted.closeNotice!(ref, NOTICE, "Approved")).toEqual({ ok: true });
    const edit = sent("PATCH").at(-1)!;
    expect(edit.messageId).toBe(ref.messageId);
    expect(edit.body).toMatchObject({ allowed_mentions: { parse: [] } });
    expect(edit.body.components).toBeTruthy();
    expect(edit.body).not.toHaveProperty("content");
    expect(edit.body).not.toHaveProperty("embeds");

    const before = sent("PATCH").length;
    expect(await restarted.closeNotice!({ ...ref, channelId: "C-other" }, NOTICE, "Approved")).toMatchObject({
      ok: false,
    });
    expect(
      await restarted.closeNotice!({ channel: "slack", channelId: "C-a1", ts: "1" }, NOTICE, "Approved"),
    ).toMatchObject({ ok: false });
    expect(sent("PATCH")).toHaveLength(before);
  });

  it("sends a file with its caption, under its name, and no mention parsed", async () => {
    const { made } = await started(agent("a1", { icon_url: "https://box.example.org/portraits/a1.png" }));
    const { adapter, route } = made[0]!;
    expect(
      await adapter.sendFile!(route, {
        name: "report.pdf",
        bytes: Buffer.from("pdf-bytes"),
        caption: "here it is",
      }),
    ).toEqual({ ok: true });
    const post = posts().at(-1)!;
    expect(post.body).toMatchObject({
      content: "here it is",
      username: "Name of a1",
      avatar_url: "https://box.example.org/portraits/a1.png",
      allowed_mentions: { parse: [] },
    });
    expect(post.file?.name).toBe("report.pdf");
    expect(post.file?.bytes.toString("utf8")).toBe("pdf-bytes");
  });

  it("turns a file Discord refuses as too large into a link instead", async () => {
    const { made } = await started(agent("a1"));
    const { adapter, route, config } = made[0]!;
    for (const name of ["too-big.bin", "http-413.bin"]) {
      const result = await adapter.sendFile!(route, { name, bytes: Buffer.from("x") });
      expect(result.ok, name).toBe(false);
      expect(result.ok ? undefined : result.linkInstead, name).toBe(true);
      if (!result.ok) {
        expect(result.error.message).not.toContain(config.discord!.webhook_token);
        expect(result.error.stack ?? "").not.toContain(config.discord!.webhook_token);
      }
    }
  });

  it("does not start when the webhook is gone, and reports a gone webhook or channel as final", async () => {
    const config = agent("a1");
    const chats = new RelayChats(link);
    chats.configure([config], []);
    const d = dispatcher();
    const adapter = makeAdapter(config, d, chats);
    deleted.add("W-a1");
    const startError = await adapter.start().then(
      () => undefined,
      (err: unknown) => err as Error,
    );
    expect(startError?.message).toMatch(/10015|Unknown Webhook/);
    expect(startError?.message).not.toContain(config.discord!.webhook_token);
    expect(startError?.stack ?? "").not.toContain(config.discord!.webhook_token);

    deleted.clear();
    await adapter.start();
    deleted.add("W-a1");
    const gone = await adapter.makeSendTarget(config.allowed_users[0]!)("hello");
    expect(gone).toMatchObject({ ok: false, retryable: false });
    if (!gone.ok) {
      expect((gone.error as Error & { code?: unknown }).code).toBe(10015);
      expect(gone.error.message).not.toContain(config.discord!.webhook_token);
    }

    deleted.clear();
    channelGone.add("W-a1");
    const noChannel = await adapter.makeSendTarget(config.allowed_users[0]!)("hello");
    expect(noChannel).toMatchObject({ ok: false, retryable: false });
    if (!noChannel.ok) expect((noChannel.error as Error & { code?: unknown }).code).toBe(10003);

    // A failing status line logs its reason; the token is not in any log line.
    const line = adapter.statusLine!(config.allowed_users[0]!)!;
    await line.show("step");
    const allLogs = JSON.stringify(logs);
    expect(allLogs).not.toContain(config.discord!.webhook_token);
    await adapter.stop();
  });

  it("waits out a 429 and then delivers the message", async () => {
    const { made } = await started(agent("a1"));
    rateLimitNextPost = 1;
    const began = Date.now();
    const result = await made[0]!.adapter.makeSendTarget(made[0]!.route)("after wait");
    const elapsed = Date.now() - began;
    expect(result).toEqual({ ok: true });
    const answerPosts = posts().filter((call) => call.body.content === "after wait");
    expect(answerPosts).toHaveLength(2);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
    expect(elapsed).toBeGreaterThanOrEqual(150);
  });

  it("is reachable while the relay is", async () => {
    const { made } = await started(agent("a1"));
    expect(made[0]!.adapter.ready!()).toBe(true);
    up = false;
    expect(made[0]!.adapter.ready!()).toBe(false);
  });
});

describe("agents.yaml for an assistant on the Cerase app of Discord", () => {
  const yaml = (lines: string[]) => {
    const path = join(dir, "agents.yaml");
    const head = ["agents:", "  - id: a1", "    channel: discord", "    transport: cerase_app"];
    const tail = [
      "    allowed_users: [route-1]",
      "    spawn: { command: docker, args: [] }",
      "session: { idle_timeout_minutes: 1, max_concurrent: 1 }",
    ];
    writeFileSync(path, [...head, ...lines, ...tail].join("\n"));
    return loadConfig(path, {});
  };

  it("needs the channel's webhook and no bot token", () => {
    const block = "    discord: { channel: '123', webhook_id: '456', webhook_token: tok, name: Ada, people: ['789'] }";
    expect(yaml([block]).agents[0]!.discord).toEqual({
      channel: "123",
      webhook_id: "456",
      webhook_token: "tok",
      name: "Ada",
      people: ["789"],
    });
    expect(() => yaml(["    bot_token: tok", block])).toThrow(/bot_token/);
    expect(() => yaml([])).toThrow(/discord/);
  });
});
