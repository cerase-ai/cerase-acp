// A conversation on the Cerase app, end to end on this side: the production
// bridge on a real agents.yaml with a real ACP child, connected to a real
// relay server. Only the vendor behind the relay is scripted, and records what
// it was asked to do.

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunBridgeHandle, runBridge } from "./bridge.js";
import { loadConfig } from "./config.js";
import { makeMachineKey } from "./relay/handshake.js";
import { Inbox } from "./relay/inbox.js";
import type { EventFrame } from "./relay/protocol.js";
import { RelayServer, type VendorRequest } from "./relay/server.js";

const FAKE_CHILD = fileURLToPath(new URL("./__tests__/fake-acp-child.mjs", import.meta.url));
const TOPIC = "topic-of-ada";

let dir: string;
let bridge: RunBridgeHandle | undefined;
let relay: RelayServer;
let http: Server;
let asked: VendorRequest[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "bridge-cerase-app-"));
  asked = [];
  const key = makeMachineKey();
  const spki = key.publicKey.export({ type: "spki", format: "der" });
  const keyId = createHash("sha256").update(spki.subarray(-32)).digest("hex").slice(0, 16);
  relay = new RelayServer({
    copy: "a",
    directory: { publicKey: async (id) => (id === keyId ? { machine: "m1", publicKey: key.publicKey } : null) },
    routes: { machineOf: () => "m1" },
    vendor: {
      async perform(request) {
        asked.push(request);
        return { message_refs: [`ref-${asked.length}`], file_refs: [] };
      },
    },
    timings: { ackMs: 2000, drainMs: 100 },
  });
  http = createServer();
  relay.attach(http, "/box");
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const conf = join(dir, "relay-conf");
  mkdirSync(conf);
  writeFileSync(join(conf, "key.pem"), key.privateKey.export({ type: "pkcs8", format: "pem" }));
  const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/box`;
  writeFileSync(join(conf, "relay.json"), JSON.stringify({ key_id: keyId, copies: [{ name: "a", url }] }));
  vi.stubEnv("CERASE_ACP_STATE_DIR", join(dir, "state"));
  vi.stubEnv("CERASE_RELAY_DIR", conf);
  vi.stubEnv("CERASE_ACP_STOP_DRAIN_MS", "0");
});

afterEach(async () => {
  await bridge?.shutdown();
  bridge = undefined;
  await relay.stop();
  http.closeAllConnections();
  await new Promise((resolve) => http.close(resolve));
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function agent(id: string, reply: string, routes: string[]): string {
  return `
  - id: ${id}
    channel: telegram
    transport: cerase_app
    allowed_users: ${JSON.stringify(routes)}
    spawn:
      command: env
      args: ["--", "FAKE_REPLY=${reply}", "node", "${FAKE_CHILD}"]`;
}

function config(...agents: string[]): string {
  return `agents:${agents.join("")}
session:
  idle_timeout_minutes: 60
  max_concurrent: 16
`;
}

async function boot(yaml: string): Promise<string> {
  const path = join(dir, "agents.yaml");
  writeFileSync(path, yaml);
  bridge = await runBridge({ config: loadConfig(path, process.env), bridgeE2eTest: false, configPath: path });
  await vi.waitFor(() => expect(relay.connected("m1")).toBe(true), 5000);
  return path;
}

function event(id: number, route: string, text: string): EventFrame {
  return {
    t: "event",
    id: `tg-${id}`,
    channel: "telegram",
    route,
    vendor_id: String(id),
    order: String(id),
    sent_at: Date.now(),
    payload: { type: "message", text, files: [], message_ref: "m" },
  };
}

const answers = (route: string) =>
  asked.filter((request) => request.kind === "send" && request.route === route).map((request) => request.args.text);

describe("an assistant on the Cerase app", () => {
  it("answers the message its bridge had taken and not started when it was killed", async () => {
    const inbox = await Inbox.open(join(dir, "state", "relay"));
    await inbox.accept({ ...event(1, TOPIC, "are you there?") });
    await boot(config(agent("ada", "I am here", [TOPIC])));
    await vi.waitFor(() => expect(answers(TOPIC)).toEqual(["I am here"]), 15_000);
  }, 30_000);

  it("answers on the route the message came from, and a second delivery changes nothing", async () => {
    await boot(config(agent("ada", "from Ada", [TOPIC]), agent("bea", "from Bea", ["topic-of-bea"])));
    expect(await relay.deliver(event(1, "topic-of-bea", "hello"))).toBe("acked");
    expect(await relay.deliver(event(1, "topic-of-bea", "hello"))).toBe("acked");
    await vi.waitFor(() => expect(answers("topic-of-bea")).toEqual(["from Bea"]), 15_000);
    await relay.deliver(event(2, TOPIC, "hello"));
    await vi.waitFor(() => expect(answers(TOPIC)).toEqual(["from Ada"]), 15_000);
    expect(answers("topic-of-bea")).toEqual(["from Bea"]);
  }, 30_000);

  it("takes a person linked while the bridge runs", async () => {
    const path = await boot(config(agent("ada", "welcome", [])));
    await relay.deliver(event(1, TOPIC, "hello"));
    expect(answers(TOPIC)).toEqual([]);
    writeFileSync(`${path}.new`, config(agent("ada", "welcome", [TOPIC])));
    renameSync(`${path}.new`, path);
    await vi.waitFor(() => expect(answers(TOPIC)).toEqual(["welcome"]), 15_000);
  }, 30_000);
});
