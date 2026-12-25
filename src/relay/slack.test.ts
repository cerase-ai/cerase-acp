// Tests for what Slack sends the relay: signatures, retries, and which box a
// message goes to. The payloads have the shape of docs.slack.dev's examples.

import { createHmac, randomBytes } from "node:crypto";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventFrame } from "./protocol.js";
import type { DeliveryResult } from "./server.js";
import { type SlackAnswer, slackSignatureMatches, slackWebhook } from "./slack.js";
import type { Address, Route } from "./store.js";

const SIGNING_SECRET = "8f742231b10e8888abcd99yyyzzz85a5";
const NOW = 1_798_000_000_000;
const TEAM = "T0123ABCD";
const CHANNEL = "G0987WXYZ";

const route: Route = {
  route: "route-1",
  machine: "box-1",
  person: "p-1",
  assistant: "a-1",
  language: "it",
  channel: "slack",
  address: { channel: "slack", workspace: TEAM, chat: CHANNEL, topic: "" },
};

function sign(body: string, timestamp: string, secret = SIGNING_SECRET): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
}

function callback(event: Record<string, unknown> = {}, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    token: "unused",
    team_id: TEAM,
    api_app_id: "A0001",
    event: {
      type: "message",
      channel: CHANNEL,
      user: "U0555AAAA",
      text: "a che ora parte?",
      ts: "1797999990.000200",
      event_ts: "1797999990.000200",
      channel_type: "group",
      ...event,
    },
    type: "event_callback",
    event_id: "Ev0PV52K21",
    event_time: 1_797_999_990,
    ...over,
  };
}

function harness(
  o: { result?: DeliveryResult | Promise<DeliveryResult>; lastSeen?: number | null; secret?: string | null } = {},
) {
  const events: EventFrame[] = [];
  const looked: Address[] = [];
  const lines: string[] = [];
  let at = NOW;
  const hook = slackWebhook({
    signingSecret: () => (o.secret === undefined ? SIGNING_SECRET : o.secret),
    store: {
      routeAt(address) {
        looked.push(address);
        return address.workspace === TEAM && address.chat === CHANNEL && address.topic === "" ? route : null;
      },
    },
    relay: {
      deliver(event) {
        events.push(event);
        return Promise.resolve(o.result ?? "acked");
      },
      lastSeen: () => (o.lastSeen === undefined ? NOW : o.lastSeen),
    },
    now: () => at,
    log: pino({ level: "trace" }, { write: (line: string) => void lines.push(line) }),
  });
  return {
    events,
    looked,
    lines,
    later(ms: number) {
      at += ms;
    },
    send(
      value: unknown,
      over: { signature?: string; timestamp?: string; contentType?: string } = {},
    ): Promise<SlackAnswer> {
      const body = typeof value === "string" ? value : JSON.stringify(value);
      const timestamp = over.timestamp ?? String(Math.floor(at / 1000));
      return hook.handle({
        signature: over.signature ?? sign(body, timestamp),
        timestamp,
        contentType: over.contentType ?? "application/json",
        body: Buffer.from(body),
      });
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("slack signatures", () => {
  it("accepts the signature of Slack's own published example", () => {
    const body =
      "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
    const check = (signature: string, now: number): boolean =>
      slackSignatureMatches({
        secret: SIGNING_SECRET,
        signature,
        timestamp: "1531420618",
        body: Buffer.from(body),
        now,
      });
    const signature = "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503";

    expect(check(signature, 1_531_420_618_000)).toBe(true);
    expect(check(signature.replace("a2", "a3"), 1_531_420_618_000)).toBe(false);
  });

  it("refuses a forged, unsigned, late or altered request before it looks for a box", async () => {
    const h = harness();
    const good = JSON.stringify(callback());
    const stamp = String(NOW / 1000);
    const late = String(NOW / 1000 - 301);
    const early = String(NOW / 1000 + 301);

    for (const over of [
      { signature: sign(good, stamp, randomBytes(16).toString("hex")) },
      { signature: "" },
      { signature: "v0=" },
      { signature: sign(`${good} `, stamp) },
      { timestamp: late, signature: sign(good, late) },
      { timestamp: early, signature: sign(good, early) },
      { timestamp: "", signature: sign(good, "") },
      { timestamp: "soon", signature: sign(good, "soon") },
    ]) {
      expect(await h.send(good, over)).toEqual({ status: 401 });
    }
    expect(h.events).toEqual([]);
    expect(h.looked).toEqual([]);
  });

  it("refuses everything while the relay has no signing secret", async () => {
    for (const secret of [null, ""]) {
      const h = harness({ secret });
      const body = JSON.stringify(callback());
      const stamp = String(NOW / 1000);
      expect(await h.send(body, { signature: sign(body, stamp, secret ?? "") })).toEqual({ status: 401 });
      expect(h.events).toEqual([]);
    }
  });
});

describe("slack events", () => {
  it("answers Slack's check of the address with its challenge", async () => {
    const h = harness();
    expect(await h.send({ type: "url_verification", token: "unused", challenge: "3eZbrw1aB" })).toEqual({
      status: 200,
      body: { challenge: "3eZbrw1aB" },
    });
    expect(await h.send({ type: "url_verification" })).toEqual({ status: 200 });
    expect(h.events).toEqual([]);
  });

  it("hands a message to the box of the channel it was written in, with who wrote it", async () => {
    const h = harness();
    expect(await h.send(callback())).toEqual({ status: 200 });

    expect(h.looked).toEqual([{ channel: "slack", workspace: TEAM, chat: CHANNEL, topic: "" }]);
    expect(h.events).toEqual([
      {
        t: "event",
        id: "sl-Ev0PV52K21",
        channel: "slack",
        route: "route-1",
        vendor_id: "Ev0PV52K21",
        order: "1797999990.000200",
        sent_at: 1_797_999_990_000,
        payload: {
          type: "message",
          text: "a che ora parte?",
          files: [],
          sender: "U0555AAAA",
          message_ts: "1797999990.000200",
        },
      },
    ]);
  });

  it("gives a file its address, for the box to fetch with its own token", async () => {
    const h = harness();
    await h.send(
      callback({
        subtype: "file_share",
        text: "",
        files: [
          {
            id: "F1",
            name: "bolletta.pdf",
            mimetype: "application/pdf",
            size: 2048,
            url_private: "https://files.slack.com/files-pri/T0123ABCD-F1/bolletta.pdf",
            url_private_download: "https://files.slack.com/files-pri/T0123ABCD-F1/download/bolletta.pdf",
          },
          { id: "F2", mode: "tombstone" },
        ],
      }),
    );
    expect(h.events[0]?.payload).toMatchObject({
      text: "",
      files: [
        {
          kind: "file",
          url: "https://files.slack.com/files-pri/T0123ABCD-F1/download/bolletta.pdf",
          name: "bolletta.pdf",
          mime: "application/pdf",
          size: 2048,
        },
      ],
    });
  });

  it("drops what is not a person's message in an assistant's channel, and tells Slack it arrived", async () => {
    const h = harness();
    for (const value of [
      callback({ subtype: "message_changed" }),
      callback({ subtype: "message_deleted" }),
      callback({ subtype: "channel_join" }),
      callback({ bot_id: "B1" }),
      callback({ user: undefined }),
      callback({ text: "" }),
      callback({ ts: "not-a-time" }),
      callback({ type: "reaction_added" }),
      callback({}, { event_id: undefined }),
      callback({}, { team_id: undefined }),
      callback({}, { team_id: "T0999OTHER" }),
      callback({ channel: "G0000OTHER" }),
      { type: "event_callback" },
      { type: "app_rate_limited" },
      [],
      "not json",
    ]) {
      expect(await h.send(value)).toEqual({ status: 200 });
    }
    expect(h.events).toEqual([]);
  });

  it("answers a click on a notice's link button without carrying it anywhere", async () => {
    const h = harness();
    const body = `payload=${encodeURIComponent(JSON.stringify({ type: "block_actions", team: { id: TEAM } }))}`;
    expect(await h.send(body, { contentType: "application/x-www-form-urlencoded" })).toEqual({ status: 200 });
    expect(h.events).toEqual([]);
  });

  it("gives a retried message the same id, so the box drops the second", async () => {
    const h = harness();
    await h.send(callback());
    h.later(60_000);
    await h.send(callback());
    expect(h.events.map((event) => event.id)).toEqual(["sl-Ev0PV52K21", "sl-Ev0PV52K21"]);
  });

  it("asks Slack to send again a message no box has kept within two seconds", async () => {
    vi.useFakeTimers();
    let ack: (result: DeliveryResult) => void = () => {};
    const h = harness({
      result: new Promise((resolve) => {
        ack = resolve;
      }),
    });
    const answer = h.send(callback());
    await vi.advanceTimersByTimeAsync(1_900);
    let settled = false;
    void answer.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(await answer).toEqual({ status: 503 });
    ack("acked");
  });

  it("stops asking once a box has been away for more than ten minutes", async () => {
    expect(await harness({ result: "timeout" }).send(callback())).toEqual({ status: 503 });
    expect(await harness({ result: "unreachable", lastSeen: NOW - 599_000 }).send(callback())).toEqual({ status: 503 });
    expect(await harness({ result: "unreachable", lastSeen: NOW - 601_000 }).send(callback())).toEqual({ status: 200 });

    const started = harness({ result: "unreachable", lastSeen: null });
    expect(await started.send(callback())).toEqual({ status: 503 });
    started.later(601_000);
    expect(await started.send(callback())).toEqual({ status: 200 });
  });

  it("keeps a message written during an update until the box is back", async () => {
    const state: { result?: DeliveryResult; lastSeen?: number | null } = {
      result: "unreachable",
      lastSeen: NOW - 170_000,
    };
    const h = harness(state);
    expect(await h.send(callback())).toEqual({ status: 503 });
    h.later(60_000);
    expect(await h.send(callback())).toEqual({ status: 503 });
    state.result = "acked";
    h.later(240_000);
    expect(await h.send(callback())).toEqual({ status: 200 });
    expect(h.events).toHaveLength(3);
  });

  it("logs the machine and the result, and nothing Slack sent", async () => {
    const h = harness();
    await h.send(callback());
    const log = h.lines.join("");
    expect(log).toContain("box-1");
    for (const planted of ["a che ora parte", "U0555AAAA", TEAM, CHANNEL, SIGNING_SECRET]) {
      expect(log).not.toContain(planted);
    }
  });
});
