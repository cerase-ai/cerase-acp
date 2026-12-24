import { afterEach, describe, expect, it, vi } from "vitest";
import type { Dispatcher } from "../dispatcher.js";
import { type InternalServer, startInternalServer } from "../internal-server.js";
import { RelayOpError } from "./client.js";
import { type ConsoleRelay, consoleRelayOp } from "./console-ops.js";

const relay = (op: ConsoleRelay["op"], connected = true): ConsoleRelay => ({ connected: () => connected, op });

let server: InternalServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe("what the console asks of the relay", () => {
  it("is refused without the bridge's secret and answered with it", async () => {
    const op = vi.fn(async () => ({ route: "r2" }));
    server = await startInternalServer({
      dispatcher: {} as Dispatcher,
      internalSecret: "s3cret",
      port: 0,
      host: "127.0.0.1",
      relayChats: relay(op),
    });
    const ask = (secret: string) =>
      fetch(`http://127.0.0.1:${server!.port()}/internal/relay/op`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
        body: JSON.stringify({ kind: "topic.open", route: "r1", args: { name: "Ada", assistant: "a1" } }),
      });
    expect((await ask("wrong")).status).toBe(401);
    expect(op).not.toHaveBeenCalled();
    const answered = await ask("s3cret");
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ result: { route: "r2" } });
    expect(op).toHaveBeenCalledWith("r1", "topic.open", { name: "Ada", assistant: "a1" });
  });

  it("names a link operation with no route", async () => {
    const op = vi.fn(async () => ({ state: "waiting" }));
    await consoleRelayOp(relay(op), { kind: "link.state", args: { link: "l1" } });
    expect(op).toHaveBeenCalledWith("", "link.state", { link: "l1" });
  });

  it("carries no message, and nothing that is malformed", async () => {
    const op = vi.fn(async () => ({}));
    for (const body of [
      { kind: "send", route: "r1", args: { text: "x" } },
      { kind: "file.get", route: "r1" },
      { kind: "topic.open", route: 3 },
      { kind: "topic.open", args: [] },
      null,
    ]) {
      expect((await consoleRelayOp(relay(op), body)).status).toBe(400);
    }
    expect(op).not.toHaveBeenCalled();
  });

  it("says at once that no copy is connected, and gives the relay's own refusal", async () => {
    const start = { kind: "link.start", args: {} };
    expect(await consoleRelayOp(undefined, start)).toEqual({ status: 503, body: { error: "not_connected" } });
    const down = relay(async () => ({}), false);
    expect(await consoleRelayOp(down, start)).toEqual({ status: 503, body: { error: "not_connected" } });
    const refusing = relay(async () => {
      throw new RelayOpError("not_configured");
    });
    expect(await consoleRelayOp(refusing, start)).toEqual({ status: 409, body: { error: "not_configured" } });
  });

  it("does not wait for ever", async () => {
    const silent = relay(() => new Promise(() => {}));
    expect(await consoleRelayOp(silent, { kind: "unlink", route: "r1" }, 20)).toEqual({
      status: 504,
      body: { error: "timeout" },
    });
  });
});
