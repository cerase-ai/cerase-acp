// What Slack sends the relay: checks that Slack signed it and hands a person's
// message to the box of the channel it was written in. The answers go from the
// box to Slack, so nothing here writes to Slack.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { Logger } from "pino";
import { makeLogger } from "../logger.js";
import type { EventFrame } from "./protocol.js";
import type { DeliveryResult } from "./server.js";
import type { Address, Route } from "./store.js";

const SIGNATURE_WINDOW_S = 300;
/** Slack counts a delivery as failed after 3 seconds. */
const ANSWER_WITHIN_MS = 2_000;
const UNREACHABLE_WINDOW_MS = 600_000;
const TS_PATTERN = /^\d{1,12}\.\d{1,12}$/;

export interface SlackRequest {
  signature: string | undefined;
  timestamp: string | undefined;
  contentType: string | undefined;
  body: Buffer;
}

export interface SlackAnswer {
  status: number;
  body?: Record<string, unknown>;
}

const TAKEN: SlackAnswer = { status: 200 };
const SEND_AGAIN: SlackAnswer = { status: 503 };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Whether Slack signed this body, no more than five minutes ago. */
export function slackSignatureMatches(o: {
  secret: string | null;
  signature: string | undefined;
  timestamp: string | undefined;
  body: Buffer;
  now: number;
}): boolean {
  if (!o.secret || !o.signature || !o.timestamp || !/^\d{1,12}$/.test(o.timestamp)) return false;
  if (Math.abs(o.now / 1000 - Number(o.timestamp)) > SIGNATURE_WINDOW_S) return false;
  const expected = Buffer.from(
    `v0=${createHmac("sha256", o.secret).update(`v0:${o.timestamp}:`).update(o.body).digest("hex")}`,
  );
  const provided = Buffer.from(o.signature);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

function parse(body: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** The files the box can fetch, each by the address Slack gives, which opens only with the workspace's token. */
function filesOf(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((file: unknown) => {
    if (!isRecord(file)) return [];
    const url = text(file.url_private_download) ?? text(file.url_private);
    if (url === null) return [];
    return [
      {
        kind: "file",
        url,
        ...(typeof file.name === "string" ? { name: file.name } : {}),
        ...(typeof file.mimetype === "string" ? { mime: file.mimetype } : {}),
        ...(typeof file.size === "number" ? { size: file.size } : {}),
      },
    ];
  });
}

/** A person's message, or null for everything else Slack reports. */
function messageOf(
  payload: Record<string, unknown>,
): { address: Address; frame: Omit<EventFrame, "t" | "route"> } | null {
  const event = payload.event;
  const id = text(payload.event_id);
  const workspace = text(payload.team_id);
  if (payload.type !== "event_callback" || !isRecord(event) || id === null || workspace === null) return null;
  if (event.type !== "message" || event.bot_id !== undefined) return null;
  if (event.subtype !== undefined && event.subtype !== "file_share") return null;
  const chat = text(event.channel);
  const sender = text(event.user);
  const ts = text(event.ts);
  if (chat === null || sender === null || ts === null || !TS_PATTERN.test(ts)) return null;
  const said = typeof event.text === "string" ? event.text : "";
  const files = filesOf(event.files);
  if (said.length === 0 && files.length === 0) return null;
  return {
    address: { channel: "slack", workspace, chat, topic: "" },
    frame: {
      id: `sl-${id}`,
      channel: "slack",
      vendor_id: id,
      order: ts,
      sent_at: Math.trunc(Number(ts) * 1000),
      payload: { type: "message", text: said, files, sender, message_ts: ts },
    },
  };
}

export function slackWebhook(o: {
  signingSecret: () => string | null;
  store: { routeAt(address: Address): Route | null };
  relay: {
    deliver(event: EventFrame): Promise<DeliveryResult>;
    lastSeen(machine: string): number | null;
  };
  now?: () => number;
  log?: Logger;
}): { handle(request: SlackRequest): Promise<SlackAnswer> } {
  const now = o.now ?? (() => Date.now());
  const builtAt = now();
  const log = o.log ?? makeLogger("cerase-acp.relay.slack");

  /** The box's answer, or "timeout" while Slack still waits for ours. A late one is kept on the box all the same. */
  async function deliver(event: EventFrame): Promise<DeliveryResult> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        o.relay.deliver(event),
        new Promise<DeliveryResult>((resolve) => {
          timer = setTimeout(() => resolve("timeout"), ANSWER_WITHIN_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function handle(request: SlackRequest): Promise<SlackAnswer> {
    if (!slackSignatureMatches({ ...request, secret: o.signingSecret(), now: now() })) return { status: 401 };
    // A click on a link button is reported as a form, and asks only for an answer.
    if (request.contentType?.startsWith("application/x-www-form-urlencoded")) return TAKEN;

    const payload = parse(request.body);
    if (payload === null) return TAKEN;
    if (payload.type === "url_verification") {
      const challenge = text(payload.challenge);
      return challenge === null ? TAKEN : { status: 200, body: { challenge } };
    }

    const message = messageOf(payload);
    const route = message && o.store.routeAt(message.address);
    if (!message || !route) return TAKEN;

    const started = Date.now();
    const result = await deliver({ t: "event", route: route.route, ...message.frame });
    log.info(
      { machine: route.machine, channel: "slack", result, ms: Math.max(0, Date.now() - started) },
      "slack event",
    );
    if (result === "timeout") return SEND_AGAIN;
    if (result !== "unreachable") return TAKEN;
    // Slack retries after 1 and 5 minutes, so a box away for a long update must keep getting 503.
    const lastSeen = o.relay.lastSeen(route.machine) ?? builtAt;
    return now() - lastSeen <= UNREACHABLE_WINDOW_MS ? SEND_AGAIN : TAKEN;
  }

  return { handle };
}
