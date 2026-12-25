// «Collega Slack»: an administrator's browser passes through a page that names
// the company, then through Slack's consent, and the workspace's token reaches
// only the machine that asked for it.

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startRelay } from "./app.js";
import { RelayClient } from "./client.js";
import { makeMachineKey } from "./handshake.js";
import { Inbox } from "./inbox.js";
import { RouteStore } from "./store.js";
import { startPostgres, type TestPostgres } from "./testing/postgres.js";
import { Vault } from "./vault.js";

const APP = {
  client_id: "1234567890.9876543210",
  client_secret: "0123456789abcdef0123456789abcdef",
  signing_secret: "fedcba9876543210fedcba9876543210",
};
const BOT_TOKEN = "xoxb-PLANTED-SLACK-TOKEN";

let pg: TestPostgres;
const cleanups: Array<() => unknown> = [];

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

async function fakeSlack() {
  const exchanges: URLSearchParams[] = [];
  const grants = new Map<string, Record<string, unknown>>();
  const state = { down: false };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    exchanges.push(form);
    const answer = (body: unknown) => {
      response.writeHead(state.down ? 500 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (form.get("client_id") !== APP.client_id) return answer({ ok: false, error: "invalid_client_id" });
    if (form.get("client_secret") !== APP.client_secret) return answer({ ok: false, error: "bad_client_secret" });
    const grant = grants.get(form.get("code") ?? "");
    if (!grant) return answer({ ok: false, error: "invalid_code" });
    grants.delete(form.get("code")!);
    answer({ ok: true, ...grant });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    exchanges,
    state,
    /** The code Slack gives a browser whose person agreed for this workspace. */
    agreed(team: { id: string; name: string } | null, over: Record<string, unknown> = {}): string {
      const code = randomBytes(8).toString("hex");
      grants.set(code, {
        access_token: BOT_TOKEN,
        token_type: "bot",
        bot_user_id: "U0BOT",
        app_id: "A0001",
        team,
        is_enterprise_install: false,
        ...over,
      });
      return code;
    },
  };
}

/** One browser: its cookies, and the pages it opens on the relay. */
function browser(port: number) {
  let cookie = "";
  const open = async (path: string) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      redirect: "manual",
      headers: cookie ? { cookie } : {},
    });
    const set = response.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    const html = await response.text();
    const href = /href="([^"]+)"/.exec(html)?.[1]?.replaceAll("&amp;", "&");
    return { status: response.status, html, headers: response.headers, set, href };
  };
  return {
    open,
    opens: (started: Record<string, unknown>) => {
      const url = new URL(String(started.url));
      return open(`${url.pathname}${url.search}`);
    },
    returns: (query: Record<string, string>) => open(`/hooks/slack/linked?${new URLSearchParams(query)}`),
  };
}

async function world(machines: Array<{ machine: string; company: string }>) {
  const slack = await fakeSlack();
  const keys = { lookupKey: randomBytes(32), sealKey: randomBytes(32) };
  const lines: string[] = [];
  const log = pino({ level: "trace" }, { write: (line: string) => void lines.push(line) });
  const store = await RouteStore.open({ databaseUrl: pg.url, vault: new Vault(keys), reloadMs: 100, log });
  cleanups.push(() => store.close());
  const adminToken = randomBytes(24).toString("base64url");
  const app = await startRelay({
    settings: {
      copy: "a",
      port: 0,
      adminPort: 0,
      adminToken,
      databaseUrl: pg.url,
      publicUrl: "https://relay.example.org",
      ...keys,
    },
    reloadMs: 100,
    log,
    slackBaseUrl: slack.baseUrl,
  });
  cleanups.push(() => app.stop());
  const admin = (method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${app.adminPort}${path}`, {
      method,
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const clients = new Map<string, RelayClient>();
  for (const entry of machines) {
    await store.addMachine(entry);
    const key = makeMachineKey();
    await store.addKey({ machine: entry.machine, keyId: `${entry.machine}-k`, publicKey: key.publicKey });
    const dir = mkdtempSync(join(tmpdir(), "relay-slack-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const client = new RelayClient({
      copies: [{ name: "a", url: `ws://127.0.0.1:${app.port}/box` }],
      keyId: `${entry.machine}-k`,
      privateKey: key.privateKey,
      inbox: await Inbox.open(dir),
      onMessage: () => {},
    });
    cleanups.push(() => client.stop());
    clients.set(entry.machine, client);
  }
  const call = (machine: string, kind: string, args: Record<string, unknown>) =>
    clients.get(machine)!.op("", kind, args) as Promise<Record<string, unknown>>;
  return {
    slack,
    store,
    lines,
    admin,
    call,
    browser: () => browser(app.port),
    start: (machine: string, language = "it") =>
      call(machine, "link.start", { channel: "slack", person: "admin-1", language }),
  };
}

type World = Awaited<ReturnType<typeof world>>;

async function configured(machines: Array<{ machine: string; company: string }>): Promise<World> {
  const w = await world(machines);
  expect((await w.admin("PUT", "/channels/slack", APP)).status).toBe(200);
  return w;
}

const TEAM = { id: "T0123ABCD", name: "Example Org HQ" };

describe("linking a Slack workspace to a machine", () => {
  it("names the company, asks Slack for consent, and gives the token to the machine once", async () => {
    const w = await configured([{ machine: "m1", company: 'Example & "Sons" <b>' }]);
    const started = await w.start("m1");
    expect(started.url).toMatch(/^https:\/\/relay\.example\.org\/hooks\/slack\/link\?code=[A-Za-z0-9_-]{43}$/);

    const person = w.browser();
    const page = await person.opens(started);
    expect(page.status).toBe(200);
    expect(page.html).toContain("Example &amp; &quot;Sons&quot; &lt;b&gt;");
    expect(page.set).toMatch(/^__Host-cerase-link=[A-Za-z0-9_-]{43};/);
    for (const flag of ["Path=/", "Secure", "HttpOnly", "SameSite=Lax"]) expect(page.set).toContain(flag);
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");

    const consent = new URL(page.href!);
    expect(`${consent.origin}${consent.pathname}`).toBe("https://slack.com/oauth/v2/authorize");
    expect(consent.searchParams.get("client_id")).toBe(APP.client_id);
    expect(consent.searchParams.get("redirect_uri")).toBe("https://relay.example.org/hooks/slack/linked");
    expect(consent.searchParams.get("scope")?.split(",")).toEqual([
      "chat:write",
      "chat:write.customize",
      "files:read",
      "files:write",
      "groups:history",
      "groups:write",
      "users:read",
      "users:read.email",
    ]);
    const state = consent.searchParams.get("state")!;

    const back = await person.returns({ code: w.slack.agreed(TEAM), state });
    expect(back.status).toBe(200);
    expect(back.html).toContain("Example Org HQ");
    expect(w.slack.exchanges.at(-1)!.get("redirect_uri")).toBe("https://relay.example.org/hooks/slack/linked");
    expect(await w.call("m1", "link.state", { link: started.link })).toEqual({
      state: "answered",
      name: "Example Org HQ",
    });

    const given = {
      workspace: "T0123ABCD",
      name: "Example Org HQ",
      token: BOT_TOKEN,
      bot_user: "U0BOT",
      app: "A0001",
    };
    expect(await w.call("m1", "link.finish", { link: started.link })).toEqual(given);
    // The machine may have missed the first answer.
    expect(await w.call("m1", "link.finish", { link: started.link })).toEqual(given);
    const kept = JSON.stringify([
      await pg.query("SELECT * FROM link_codes"),
      await pg.query("SELECT * FROM workspaces"),
      await pg.query("SELECT * FROM channels"),
    ]);
    expect(kept).toContain("grant_seal");
    await w.call("m1", "link.drop", { link: started.link });
    await expect(w.call("m1", "link.finish", { link: started.link })).rejects.toMatchObject({ code: "invalid_link" });

    for (const planted of [BOT_TOKEN, "T0123ABCD", "Example Org HQ", APP.client_secret]) {
      expect(kept).not.toContain(planted);
      expect(w.lines.join("")).not.toContain(planted);
    }
  });

  it("refuses a return without the cookie, or with another browser's, before it asks Slack anything", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    const started = await w.start("m1");
    const person = w.browser();
    const state = new URL((await person.opens(started)).href!).searchParams.get("state")!;
    const before = w.slack.exchanges.length;
    const code = w.slack.agreed(TEAM);

    expect((await w.browser().returns({ code, state })).status).toBe(403);
    const other = w.browser();
    await other.opens(await w.call("m1", "link.start", { channel: "slack", person: "admin-2", language: "it" }));
    expect((await other.returns({ code, state })).status).toBe(403);
    expect((await person.returns({ code, state: "x".repeat(24) })).status).toBe(403);
    expect((await person.returns({ code })).status).toBe(403);

    expect(w.slack.exchanges).toHaveLength(before);
    expect(await w.call("m1", "link.state", { link: started.link })).toEqual({ state: "opened" });
    expect((await person.returns({ code, state })).status).toBe(200);
  });

  it("refuses a link another browser already opened, a made-up one, and one that expired", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    const started = await w.start("m1");
    const person = w.browser();
    expect((await person.opens(started)).status).toBe(200);
    expect((await person.opens(started)).status).toBe(200);
    expect((await w.browser().opens(started)).status).toBe(410);
    expect((await w.browser().open("/hooks/slack/link?code=invented")).status).toBe(410);
    expect((await w.browser().open("/hooks/slack/link")).status).toBe(410);
    await pg.query("UPDATE link_codes SET expires_at = now() - interval '1 second'");
    expect((await person.opens(started)).status).toBe(410);
  });

  it("refuses a workspace that belongs to another machine, and lets its own machine link it again", async () => {
    const w = await configured([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Example" },
    ]);
    const link = async (machine: string) => {
      const started = await w.start(machine);
      const person = w.browser();
      const state = new URL((await person.opens(started)).href!).searchParams.get("state")!;
      return { started, page: await person.returns({ code: w.slack.agreed(TEAM), state }) };
    };
    const first = await link("m1");
    await w.call("m1", "link.finish", { link: first.started.link });

    const second = await link("m2");
    expect(second.page.status).toBe(409);
    expect(second.page.html).not.toContain("Example Org<");
    await expect(w.call("m2", "link.finish", { link: second.started.link })).rejects.toMatchObject({
      code: "invalid_link",
    });

    const again = await link("m1");
    expect(again.page.status).toBe(200);
    expect(await w.call("m1", "link.finish", { link: again.started.link })).toMatchObject({ token: BOT_TOKEN });
  });

  it("gives a workspace to one machine when two link it at the same moment", async () => {
    const w = await configured([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Example" },
    ]);
    const links: Array<[string, unknown]> = [];
    for (const machine of ["m1", "m2"]) {
      const started = await w.start(machine);
      const person = w.browser();
      const state = new URL((await person.opens(started)).href!).searchParams.get("state")!;
      expect((await person.returns({ code: w.slack.agreed(TEAM), state })).status).toBe(200);
      links.push([machine, started.link]);
    }
    const results = await Promise.allSettled(links.map(([machine, link]) => w.call(machine, "link.finish", { link })));
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "taken" } });
  });

  it("frees a workspace its machine leaves, with the chats that were in it", async () => {
    const w = await configured([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Example" },
    ]);
    await w.store.bindWorkspace({ channel: "slack", workspace: TEAM.id, machine: "m1" });
    const address = { channel: "slack", workspace: TEAM.id, chat: "G1", topic: "" };
    await w.store.addRoute({ machine: "m1", person: "p", assistant: "a", language: "it", address });

    await expect(w.call("m2", "workspace.leave", { channel: "slack", workspace: TEAM.id })).rejects.toMatchObject({
      code: "route_refused",
    });
    expect(await pg.query("SELECT 1 FROM workspaces")).toHaveLength(1);

    expect(await w.call("m1", "workspace.leave", { channel: "slack", workspace: TEAM.id })).toEqual({});
    expect(await pg.query("SELECT 1 FROM workspaces")).toHaveLength(0);
    expect(await pg.query("SELECT 1 FROM routes")).toHaveLength(0);
    await w.store.bindWorkspace({ channel: "slack", workspace: TEAM.id, machine: "m2" });
  });

  it("ends the link when the person says no to Slack, and asks to try again when Slack does not answer", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    const started = await w.start("m1", "en");
    const person = w.browser();
    const page = await person.opens(started);
    expect(page.html).toContain('lang="en"');
    const state = new URL(page.href!).searchParams.get("state")!;

    w.slack.state.down = true;
    expect((await person.returns({ code: w.slack.agreed(TEAM), state })).status).toBe(502);
    w.slack.state.down = false;
    expect((await person.returns({ code: "used-already", state })).status).toBe(502);
    const whole = w.slack.agreed(null, { is_enterprise_install: true });
    expect((await person.returns({ code: whole, state })).status).toBe(409);
    expect(await w.call("m1", "link.state", { link: started.link })).toEqual({ state: "opened" });

    expect((await person.returns({ error: "access_denied", state })).status).toBe(200);
    expect(await w.call("m1", "link.state", { link: started.link })).toEqual({ state: "gone" });
  });

  it("shows the same page to a person who reloads it after Slack's code was used", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    const started = await w.start("m1");
    const person = w.browser();
    const state = new URL((await person.opens(started)).href!).searchParams.get("state")!;
    const code = w.slack.agreed(TEAM);
    expect((await person.returns({ code, state })).status).toBe(200);
    const used = w.slack.exchanges.length;
    expect((await person.returns({ code, state })).status).toBe(200);
    expect(w.slack.exchanges).toHaveLength(used);
  });
});

describe("the Slack app on the administration port", () => {
  it("keeps an app Slack recognises, lists it without its secrets, and forgets it", async () => {
    const w = await world([{ machine: "m1", company: "Example Org" }]);
    await expect(w.start("m1")).rejects.toMatchObject({ code: "not_configured" });
    expect((await w.browser().open("/hooks/slack/link?code=x")).status).toBe(410);

    const put = await w.admin("PUT", "/channels/slack", APP);
    expect([put.status, await put.json()]).toEqual([200, { channel: "slack" }]);
    expect(await (await w.admin("GET", "/channels")).json()).toEqual([{ channel: "slack" }]);
    expect((await w.start("m1")).url).toContain("/hooks/slack/link?code=");

    expect((await w.admin("DELETE", "/channels/slack")).status).toBe(204);
    expect((await w.admin("DELETE", "/channels/slack")).status).toBe(404);
    expect(await (await w.admin("GET", "/channels")).json()).toEqual([]);
  });

  it("refuses an app that is not whole, that Slack refuses, or that nobody could check", async () => {
    const w = await world([]);
    const put = async (body: unknown) => {
      const response = await w.admin("PUT", "/channels/slack", body);
      return [response.status, ((await response.json()) as { error?: string }).error];
    };
    const { signing_secret: _, ...partial } = APP;
    expect(await put(partial)).toEqual([400, "invalid"]);
    expect(await put({ ...APP, token: "x" })).toEqual([400, "invalid"]);
    expect(await put({ ...APP, client_id: "abc" })).toEqual([400, "invalid"]);
    expect(await put({ ...APP, client_secret: "f".repeat(32) })).toEqual([400, "refused"]);
    expect(await put({ ...APP, client_id: "1111111111.2222222222" })).toEqual([400, "refused"]);
    w.slack.state.down = true;
    expect(await put(APP)).toEqual([502, "vendor_unavailable"]);
    expect(await (await w.admin("GET", "/channels")).json()).toEqual([]);
  });
});

const ROUTE = {
  channel: "slack",
  workspace: "T1",
  chat: "G1",
  person: "p1",
  assistant: "a1",
  language: "it",
};

async function bound(): Promise<World> {
  const w = await world([
    { machine: "m1", company: "Example Org" },
    { machine: "m2", company: "Other Example" },
  ]);
  await w.store.bindWorkspace({ channel: "slack", workspace: "T1", machine: "m1" });
  return w;
}

describe("a channel registered by the box that made it", () => {
  it("gets one route, the same when it is asked for again, and loses it when it is dropped", async () => {
    const w = await bound();
    const { route } = (await w.call("m1", "route.add", ROUTE)) as { route: string };
    expect(await w.call("m1", "route.add", ROUTE)).toEqual({ route });
    expect(await pg.query("SELECT machine, person, assistant FROM routes")).toEqual([
      { machine: "m1", person: "p1", assistant: "a1" },
    ]);
    await expect(w.call("m2", "route.drop", { route })).rejects.toMatchObject({ code: "route_refused" });
    expect(await w.call("m1", "route.drop", { route })).toEqual({});
    expect(await pg.query("SELECT 1 FROM routes")).toEqual([]);
  });

  it("is refused in a workspace of another machine, or in one nobody linked", async () => {
    const w = await bound();
    await expect(w.call("m2", "route.add", ROUTE)).rejects.toMatchObject({ code: "route_refused" });
    await expect(w.call("m1", "route.add", { ...ROUTE, workspace: "T9" })).rejects.toMatchObject({
      code: "route_refused",
    });
    expect(await pg.query("SELECT 1 FROM routes")).toEqual([]);
  });

  it.each([
    [{ ...ROUTE, channel: "telegram" }],
    [{ ...ROUTE, chat: "" }],
    [{ ...ROUTE, assistant: undefined }],
    [{ ...ROUTE, person: "x".repeat(200) }],
  ])("is refused when it is %j", async (args) => {
    const w = await bound();
    await expect(w.call("m1", "route.add", args)).rejects.toMatchObject({ code: "invalid" });
  });
});
