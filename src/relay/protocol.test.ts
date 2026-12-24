// The wire between the relay and the box: one JSON object per text message,
// its fields, its limits and the vendor's order.

import { describe, expect, it } from "vitest";
import { compareOrder, decode, encode } from "./protocol.js";

const PLANTED = "PLANTED_SECRET_VALUE_9f3a";

const validFrames: Array<Record<string, unknown>> = [
  { t: "hello", versions: [1, 2], key_id: "key-1" },
  { t: "challenge", nonce: "a".repeat(43), copy: "a", version: 1 },
  { t: "proof", signature: "sig" },
  { t: "ready", copy: "a" },
  {
    t: "event",
    id: "event-1",
    channel: "telegram",
    route: "route-1",
    vendor_id: "update-1",
    order: "1700000000.000100",
    sent_at: 1700000000000,
    payload: { text: "hello", nested: { n: 1 } },
  },
  { t: "ack", id: "event-1" },
  {
    t: "op",
    id: "00000000-0000-4000-8000-000000000001",
    route: "route-1",
    kind: "sendMessage",
    args: { text: "hi", chat: 42 },
  },
  { t: "accepted", id: "00000000-0000-4000-8000-000000000001" },
  { t: "done", id: "00000000-0000-4000-8000-000000000001", ok: true, result: { id: 7 } },
  {
    t: "done",
    id: "00000000-0000-4000-8000-000000000001",
    ok: false,
    error: { code: "rate_limited", retry_after_ms: 1500, message: "slow down" },
  },
  { t: "closing" },
];

function errorOf(raw: string): string {
  try {
    decode(raw);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("decode accepted an invalid frame");
}

function encodeForTest(frame: Record<string, unknown>): string {
  return encode(frame as Parameters<typeof encode>[0]);
}

describe("relay protocol", () => {
  it("round-trips every frame as one JSON text message", () => {
    for (const frame of validFrames) {
      const encoded = encodeForTest(frame);
      expect(JSON.parse(encoded)).toEqual(frame);
      expect(decode(encoded)).toEqual(frame);
    }
  });

  it("ignores unknown extra fields", () => {
    const frame = { t: "hello", versions: [1], key_id: "key-1", extra: "ignored" };
    const decoded = decode(JSON.stringify(frame)) as Record<string, unknown>;
    expect(decoded.t).toBe("hello");
    expect(decoded.versions).toEqual([1]);
    expect(decoded.key_id).toBe("key-1");
  });

  it("rejects a frame with a missing field and names the field, never its value", () => {
    const cases: Array<{ frame: Record<string, unknown>; missing: string }> = [
      { frame: { t: "hello", key_id: PLANTED }, missing: "versions" },
      { frame: { t: "hello", versions: [1] }, missing: "key_id" },
      { frame: { t: "challenge", nonce: PLANTED, copy: "a" }, missing: "version" },
      { frame: { t: "challenge", nonce: "n", version: 1 }, missing: "copy" },
      { frame: { t: "challenge", copy: "a", version: 1 }, missing: "nonce" },
      { frame: { t: "proof" }, missing: "signature" },
      { frame: { t: "ready" }, missing: "copy" },
      { frame: { t: "ack" }, missing: "id" },
      { frame: { t: "accepted" }, missing: "id" },
      {
        frame: { t: "op", id: "00000000-0000-4000-8000-000000000001", kind: PLANTED, args: {} },
        missing: "route",
      },
      {
        frame: { t: "op", id: "00000000-0000-4000-8000-000000000001", route: "r", kind: "k" },
        missing: "args",
      },
      {
        frame: {
          t: "event",
          id: "e",
          channel: "telegram",
          route: PLANTED,
          vendor_id: "v",
          order: "1",
          sent_at: 1,
        },
        missing: "payload",
      },
      {
        frame: {
          t: "event",
          id: "e",
          channel: "telegram",
          route: PLANTED,
          vendor_id: "v",
          order: "1",
          payload: {},
        },
        missing: "sent_at",
      },
      {
        frame: {
          t: "event",
          id: "e",
          channel: "telegram",
          route: PLANTED,
          vendor_id: "v",
          sent_at: 1,
          payload: {},
        },
        missing: "order",
      },
      {
        frame: {
          t: "event",
          id: "e",
          channel: "telegram",
          route: PLANTED,
          sent_at: 1,
          order: "1",
          payload: {},
        },
        missing: "vendor_id",
      },
      {
        frame: {
          t: "event",
          id: "e",
          route: PLANTED,
          vendor_id: "v",
          sent_at: 1,
          order: "1",
          payload: {},
        },
        missing: "channel",
      },
      {
        frame: {
          t: "event",
          channel: "telegram",
          route: PLANTED,
          vendor_id: "v",
          sent_at: 1,
          order: "1",
          payload: {},
        },
        missing: "id",
      },
      {
        frame: { t: "done", id: PLANTED, ok: true },
        missing: "result",
      },
      {
        frame: { t: "done", id: PLANTED, ok: false },
        missing: "error",
      },
      {
        frame: { t: "done", id: PLANTED, ok: false, error: {} },
        missing: "code",
      },
    ];

    for (const { frame, missing } of cases) {
      const message = errorOf(JSON.stringify(frame));
      expect(message).toContain(missing);
      expect(message).not.toContain(PLANTED);
    }
  });

  it("rejects a field of the wrong type and names the field, never its value", () => {
    const cases: Array<{ frame: Record<string, unknown>; field: string }> = [
      { frame: { t: "hello", versions: PLANTED, key_id: "k" }, field: "versions" },
      { frame: { t: "hello", versions: [1], key_id: 987654 }, field: "key_id" },
      { frame: { t: "challenge", nonce: 987654, copy: "a", version: 1 }, field: "nonce" },
      { frame: { t: "challenge", nonce: "n", copy: "a", version: "1" }, field: "version" },
      { frame: { t: "proof", signature: 987654 }, field: "signature" },
      { frame: { t: "ready", copy: 987654 }, field: "copy" },
      { frame: { t: "ack", id: 987654 }, field: "id" },
      { frame: { t: "accepted", id: 987654 }, field: "id" },
      {
        frame: { t: "op", id: "00000000-0000-4000-8000-000000000001", route: "r", kind: "k", args: PLANTED },
        field: "args",
      },
      {
        frame: {
          t: "event",
          id: "e",
          channel: "telegram",
          route: "r",
          vendor_id: "v",
          order: "1",
          sent_at: 1,
          payload: PLANTED,
        },
        field: "payload",
      },
      {
        frame: {
          t: "event",
          id: "e",
          channel: "telegram",
          route: "r",
          vendor_id: "v",
          order: "1",
          sent_at: PLANTED,
          payload: {},
        },
        field: "sent_at",
      },
      { frame: { t: "done", id: "i", ok: "yes" }, field: "ok" },
      { frame: { t: "done", id: "i", ok: false, error: { code: 987654 } }, field: "code" },
    ];

    for (const { frame, field } of cases) {
      const message = errorOf(JSON.stringify(frame));
      expect(message).toContain(field);
      expect(message).not.toContain(PLANTED);
      expect(message).not.toContain("987654");
    }
  });

  it("rejects an unknown t and names t, never its value", () => {
    const message = errorOf(JSON.stringify({ t: PLANTED }));
    expect(message).toContain("t");
    expect(message).not.toContain(PLANTED);
  });

  it("rejects invalid JSON without putting the raw text in the error", () => {
    const message = errorOf(`{"t":"hello","key_id":"${PLANTED}"`);
    expect(message).not.toContain(PLANTED);
  });

  it("rejects an operation id that is not a uuid and names id, never its value", () => {
    const message = errorOf(
      JSON.stringify({
        t: "op",
        id: PLANTED,
        route: "r",
        kind: "k",
        args: {},
      }),
    );
    expect(message).toContain("id");
    expect(message).not.toContain(PLANTED);
  });

  it("rejects an order that is not dot-separated decimal parts and names order", () => {
    const base = {
      t: "event",
      id: "e",
      channel: "telegram",
      route: "r",
      vendor_id: "v",
      sent_at: 1,
      payload: {},
    };
    for (const order of ["abc", "-1", "1.", ".1", "1..2", "1.2a", "1".repeat(41), `1.${"2".repeat(41)}`]) {
      const message = errorOf(JSON.stringify({ ...base, order }));
      expect(message).toContain("order");
      expect(message).not.toContain(order);
    }
    for (const order of ["0", "10", "1700000000.000100", "1.2.3", "9".repeat(40)]) {
      expect(() => decode(JSON.stringify({ ...base, order }))).not.toThrow();
    }
  });

  it("compares dot-separated decimal order as big numbers", () => {
    expect(compareOrder("10", "9")).toBeGreaterThan(0);
    expect(compareOrder("9", "10")).toBeLessThan(0);
    expect(compareOrder("1700000000.000200", "1700000000.000100")).toBeGreaterThan(0);
    expect(compareOrder("1700000000.000100", "1700000000.000200")).toBeLessThan(0);
    expect(compareOrder("1700000000.000100", "1700000000.000100")).toBe(0);
    expect(compareOrder("1.10", "1.9")).toBeGreaterThan(0);
  });
});
