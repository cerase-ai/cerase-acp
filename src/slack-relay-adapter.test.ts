// Slack through the one app Cerase keeps for every company: each assistant
// answers in a private channel of its own, under its name, with the one token
// of the workspace. Slack is a real HTTP server here, so what is asserted is
// what the vendor's client sends.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliveryResult } from "./chat-adapter.js";
import { type AgentConfig, loadConfig } from "./config.js";
import type { Dispatcher } from "./dispatcher.js";
import type { NoticeRef } from "./platform-notice.js";
import { type ChatLink, RelayChats } from "./relay/chats.js";
import { Inbox } from "./relay/inbox.js";
import { createSlackRelayAdapter } from "./slack-relay-adapter.js";
import { slackWorkspace } from "./slack-workspace.js";

const stored = vi.hoisted(() => ({ files: [] as Array<{ path: string; bytes: string }> }));
vi.mock("./workspace-files.js", () => ({
  writeAgentWorkspaceFile: vi.fn(async (_container: string, path: string, bytes: Buffer) => {
    stored.files.push({ path, bytes: bytes.toString("utf8") });
  }),
}));

const NOTICE = {
  title: "Approval",
  body: "Send the offer?",
  link: { label: "Open", url: "https://box.example.org/approvals/1" },
} as never;

interface Call {
  method: string;
  token: string | undefined;
  args: Record<string, string>;
}

let server: Server;
let calls: Call[];
let refuse: Map<string, string>;
let dir: string;
let inbox: Inbox;
let link: ChatLink;
let up: boolean;
let turn = 0;
let token: string;
let apiUrl: string;

beforeEach(async () => {
  calls = [];
  refuse = new Map();
  stored.files.length = 0;
  up = true;
  turn += 1;
  // One token per case: what a workspace's assistants share is kept by token.
  token = `xoxb-not-real-${turn}`;
  let ts = 0;
  server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const method = (request.url ?? "").replace("/api/", "");
    calls.push({
      method,
      token: request.headers.authorization,
      args: Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8"))),
    });
    response.setHeader("content-type", "application/json");
    const error = refuse.get(method);
    ts += 1;
    response.end(
      JSON.stringify(
        error
          ? { ok: false, error }
          : { ok: true, channel: calls.at(-1)!.args.channel, ts: `1760000000.${String(ts).padStart(6, "0")}` },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  dir = mkdtempSync(join(tmpdir(), "slack-relay-"));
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
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

function agent(id: string, over: Partial<NonNullable<AgentConfig["slack"]>> = {}): AgentConfig {
  return {
    id,
    channel: "slack",
    transport: "cerase_app",
    bot_token: token,
    allowed_users: [`route-${id}`],
    slack: { channel: `G-${id}`, people: ["U1"], name: `Name of ${id}`, ...over },
  } as unknown as AgentConfig;
}

function dispatcher() {
  return {
    handleMessage: vi.fn(async (_agent: string, _user: string, _text: string) => {}),
    tellKeptMessagesExpired: vi.fn(async () => ({ ok: true })),
    sendSystemMessage: vi.fn(async (_agent: string, _user: string, _text: string) => ({ ok: true })),
  };
}

async function started(...agents: AgentConfig[]) {
  const chats = new RelayChats(link);
  chats.configure(agents, []);
  const made = [];
  for (const config of agents) {
    const d = dispatcher();
    const adapter = createSlackRelayAdapter(config, d as unknown as Dispatcher, chats, { apiUrl });
    await adapter.start();
    made.push({ adapter, d, route: config.allowed_users[0]! });
  }
  return { chats, made };
}

async function arrives(chats: RelayChats, route: string, payload: Record<string, unknown>): Promise<void> {
  const id = `${turn}-${calls.length}-${Math.random()}`;
  await inbox.accept({
    t: "event",
    id: `sl-${id}`,
    channel: "slack",
    route,
    vendor_id: id,
    order: "1760000000.000100",
    sent_at: Date.now(),
    payload: { type: "message", text: "", files: [], sender: "U1", message_ts: "1760000000.000100", ...payload },
  });
  await chats.arrived(route);
}

/** The reference a posted notice came back with. */
function refOf(result: DeliveryResult): NoticeRef {
  if (!result.ok || !result.ref) throw new Error("the notice was not posted");
  return result.ref;
}

const sent = (method: string) => calls.filter((call) => call.method === method);

describe("an assistant on the Cerase app of Slack", () => {
  it("hears and answers in its own channel, under its own name", async () => {
    const { chats, made } = await started(
      agent("a1", { icon_url: "https://box.example.org/portraits/a1.png" }),
      agent("a2"),
    );
    await arrives(chats, "route-a1", { text: "to the first" });
    await arrives(chats, "route-a2", { text: "to the second" });
    await vi.waitFor(() => expect(made[1]!.d.handleMessage).toHaveBeenCalled());
    expect(made[0]!.d.handleMessage.mock.calls).toEqual([["a1", "route-a1", "to the first"]]);
    expect(made[1]!.d.handleMessage.mock.calls).toEqual([["a2", "route-a2", "to the second"]]);

    for (const { adapter, route } of made)
      expect(await adapter.makeSendTarget(route)("**done**")).toEqual({ ok: true });
    expect(sent("chat.postMessage")).toEqual([
      {
        method: "chat.postMessage",
        token: `Bearer ${token}`,
        args: {
          channel: "G-a1",
          markdown_text: "**done**",
          unfurl_links: "false",
          unfurl_media: "false",
          username: "Name of a1",
          icon_url: "https://box.example.org/portraits/a1.png",
        },
      },
      {
        method: "chat.postMessage",
        token: `Bearer ${token}`,
        args: {
          channel: "G-a2",
          markdown_text: "**done**",
          unfurl_links: "false",
          unfurl_media: "false",
          username: "Name of a2",
        },
      },
    ]);
    for (const call of sent("chat.postMessage")) expect(call.args).not.toHaveProperty("text");
  });

  it("hands the assistant what the person sees, not Slack's markup", async () => {
    const { chats, made } = await started(agent("a1"));
    await arrives(chats, "route-a1", {
      text: "write to <http://ada.rossi.mc|ada.rossi.mc><mailto:p@example.com|p@example.com> today",
    });
    await vi.waitFor(() => expect(made[0]!.d.handleMessage).toHaveBeenCalled());
    expect(made[0]!.d.handleMessage.mock.calls).toEqual([
      ["a1", "route-a1", "write to ada.rossi.mcp@example.com today"],
    ]);
  });

  it("takes no order from somebody else in the channel", async () => {
    const { chats, made } = await started(agent("a1"));
    await arrives(chats, "route-a1", { text: "do this", sender: "U-GUEST" });
    await arrives(chats, "route-a1", { text: "and this" });
    await vi.waitFor(() => expect(made[0]!.d.handleMessage).toHaveBeenCalled());
    expect(made[0]!.d.handleMessage.mock.calls.map((call) => call[2])).toEqual(["and this"]);
  });

  it("fetches a file with the workspace's token from Slack only", async () => {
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
        { kind: "file", url: "https://files.slack.com/files-pri/T1-F1/a.pdf", name: "a.pdf", size: 8 },
        { kind: "file", url: "https://files.example.org/b.pdf", name: "b.pdf" },
        { kind: "file", url: "http://files.slack.com/c.pdf", name: "c.pdf" },
        { kind: "file", url: "https://slack.com.example.org/d.pdf", name: "d.pdf" },
      ],
    });
    await vi.waitFor(() => expect(made[0]!.d.handleMessage).toHaveBeenCalled());
    expect(fetched).toEqual([
      { url: "https://files.slack.com/files-pri/T1-F1/a.pdf", authorization: `Bearer ${token}` },
    ]);
    expect(stored.files.map((file) => file.bytes)).toEqual(["the file"]);
    expect(made[0]!.d.handleMessage.mock.calls[0]![2]).toContain("read them");
  });

  it("posts a notice with its button in the channel, and closes it there", async () => {
    const { made } = await started(agent("a1"));
    const { adapter, route } = made[0]!;
    const posted = await adapter.sendNotice!(route, NOTICE);
    expect(posted).toMatchObject({ ok: true, ref: { channel: "slack", channelId: "G-a1" } });
    expect(sent("chat.postMessage")[0]!.args).toMatchObject({ channel: "G-a1", username: "Name of a1" });
    const ref = refOf(posted);
    expect(await adapter.closeNotice!(ref, NOTICE, "Approved")).toEqual({ ok: true });
    expect(sent("chat.update")[0]!.args).toMatchObject({ channel: "G-a1", ts: expect.any(String) });
  });

  it("does not start when Slack refuses the token, and says it was refused", async () => {
    refuse.set("auth.test", "account_inactive");
    await expect(started(agent("a1"))).rejects.toThrow("account_inactive");
  });

  it("is reachable while the relay is", async () => {
    const { made } = await started(agent("a1"));
    expect(made[0]!.adapter.ready!()).toBe(true);
    up = false;
    expect(made[0]!.adapter.ready!()).toBe(false);
  });
});

describe("the status lines of one workspace", () => {
  it("share 30 edits a minute, and leave the notices theirs", async () => {
    const { made } = await started(...["a1", "a2", "a3", "a4", "a5"].map((id) => agent(id)));
    const lines = made.map(({ adapter, route }) => adapter.statusLine!(route)!);
    const notices = await Promise.all(made.map(({ adapter, route }) => adapter.sendNotice!(route, NOTICE)));
    for (let step = 0; step < 12; step += 1) await Promise.all(lines.map((line) => line.show(`step ${step}`)));
    expect(sent("chat.update")).toHaveLength(30);

    const closed = await Promise.all(
      made.map(({ adapter }, i) => adapter.closeNotice!(refOf(notices[i]!), NOTICE, "Approved")),
    );
    expect(closed).toEqual(made.map(() => ({ ok: true })));
    await Promise.all(lines.map((line) => line.close()));
    expect(sent("chat.delete")).toHaveLength(5);
  });

  it("get their edits back as the minute passes, and each workspace has its own", () => {
    let now = 1_000;
    const one = slackWorkspace(`${token}-one`, { now: () => now });
    const other = slackWorkspace(`${token}-other`, { now: () => now });
    expect(slackWorkspace(`${token}-one`)).toBe(one);
    for (let i = 0; i < 30; i += 1) expect(one.takeStatusEdit()).toBe(true);
    expect(one.takeStatusEdit()).toBe(false);
    expect(other.takeStatusEdit()).toBe(true);
    now += 60_001;
    expect(one.takeStatusEdit()).toBe(true);
  });
});

describe("agents.yaml for an assistant on the Cerase app of Slack", () => {
  const yaml = (lines: string[]) => {
    const path = join(dir, "agents.yaml");
    const head = ["agents:", "  - id: a1", "    channel: slack", "    transport: cerase_app"];
    const tail = [
      "    allowed_users: [route-1]",
      "    spawn: { command: docker, args: [] }",
      "session: { idle_timeout_minutes: 1, max_concurrent: 1 }",
    ];
    writeFileSync(path, [...head, ...lines, ...tail].join("\n"));
    return loadConfig(path, {});
  };

  it("needs the workspace's token and the channel, and no app token", () => {
    const block = "    slack: { channel: G1, people: [U1], name: Ada }";
    expect(yaml(["    bot_token: xoxb-1", block]).agents[0]!.slack).toEqual({
      channel: "G1",
      people: ["U1"],
      name: "Ada",
    });
    expect(() => yaml([block])).toThrow(/bot_token/);
    expect(() => yaml(["    bot_token: xoxb-1"])).toThrow(/slack/);
  });
});
