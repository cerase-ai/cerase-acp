// An approval notice written while the channel is down: kept, sent once the
// channel is back, and closed by the reference its caller got at once.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunBridgeHandle, runBridge } from "./bridge.js";
import type { ChatAdapter } from "./chat-adapter.js";
import { loadConfig } from "./config.js";
import type { NoticeRef, PlatformNotice } from "./platform-notice.js";

const SECRET = "kept-notice-secret";
const NOTICE = {
  title: "Approval",
  body: "Send the offer?",
  link: { label: "Open", url: "https://box.example.org/approvals/1" },
};

let dir: string;
let handle: RunBridgeHandle | undefined;
let channel: { up: boolean; seen: string[]; closed: Array<{ ref: NoticeRef; words: string }> };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-kept-notice-"));
  channel = { up: false, seen: [], closed: [] };
  vi.stubEnv("CERASE_ACP_INTERNAL_SECRET", SECRET);
  vi.stubEnv("CERASE_ACP_INTERNAL_PORT", "0");
  vi.stubEnv("CERASE_ACP_KEPT_REPLY_POLL_MS", "30");
  vi.stubEnv("CERASE_ACP_STATE_DIR", join(dir, "state"));
});

afterEach(async () => {
  await handle?.shutdown();
  handle = undefined;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function boot(): Promise<void> {
  await handle?.shutdown();
  const path = join(dir, "agents.yaml");
  writeFileSync(
    path,
    `
agents:
  - id: ada
    bot_token: tok
    allowed_users: ["111"]
    spawn: { command: "true", args: [] }
session:
  idle_timeout_minutes: 60
  max_concurrent: 16
`,
  );
  const adapter: ChatAdapter = {
    agentId: "ada",
    async start() {},
    async stop() {},
    ready: () => channel.up,
    makeSendTarget: () => async (text) => {
      if (!channel.up) return { ok: false, error: new Error("down") };
      channel.seen.push(`text ${text}`);
      return { ok: true };
    },
    async sendNotice(_userId: string, notice: PlatformNotice) {
      if (!channel.up) return { ok: false, error: new Error("down") };
      channel.seen.push(`notice ${notice.title}`);
      return { ok: true, ref: { channel: "discord", channelId: "c", messageId: `m${channel.seen.length}` } };
    },
    async closeNotice(ref, _notice, words) {
      channel.closed.push({ ref, words });
      return { ok: true };
    },
  };
  handle = await runBridge({
    config: loadConfig(path, process.env),
    bridgeE2eTest: false,
    configPath: path,
    createAdapter: async () => adapter,
  });
}

async function post(path: string, body: Record<string, unknown>): Promise<{ status: number; body: { ref?: unknown } }> {
  const res = await fetch(`${handle!.internalUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
    body: JSON.stringify({ agent_id: "ada", ...body }),
  });
  return { status: res.status, body: (await res.json()) as { ref?: unknown } };
}

const send = (title = "Approval") =>
  post("/internal/inject", {
    user_id: "111",
    text: "Approval",
    system_message_only: true,
    notice: { ...NOTICE, title },
  });
const close = (ref: unknown) => post("/internal/notice/close", { ref, notice: NOTICE, closed: "Approved" });

describe("a notice the channel cannot carry", () => {
  it("is sent once the channel is back, in order with the texts kept beside it", async () => {
    await boot();
    expect((await send("first")).status).toBe(202);
    await post("/internal/inject", { user_id: "111", text: "between", system_message_only: true });
    await send("second");
    expect(channel.seen).toEqual([]);
    channel.up = true;
    await vi.waitFor(() => expect(channel.seen).toEqual(["notice first", "text between", "notice second"]));
  });

  it("is closed by the reference answered when it was kept, also after a restart", async () => {
    await boot();
    const { body } = await send();
    expect(body.ref).toBeDefined();
    await boot();
    channel.up = true;
    await vi.waitFor(() => expect(channel.seen).toEqual(["notice Approval"]));
    await boot();
    expect((await close(body.ref)).status).toBe(200);
    expect(channel.closed).toEqual([
      { ref: { channel: "discord", channelId: "c", messageId: "m1" }, words: "Approved" },
    ]);
  });

  it("is not sent once its decision was taken elsewhere", async () => {
    await boot();
    const { body } = await send();
    await send("still open");
    expect((await close(body.ref)).status).toBe(200);
    channel.up = true;
    await vi.waitFor(() => expect(channel.seen).toEqual(["notice still open"]));
    expect(channel.closed).toEqual([]);
  });
});
