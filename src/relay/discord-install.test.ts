// «Collega Discord»: a company links its server and each person their account
// through Discord's consent page, then a machine opens a private channel and
// route for one assistant and one person.

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startRelay } from "./app.js";
import { RelayClient, RelayOpError } from "./client.js";
import { makeMachineKey } from "./handshake.js";
import { Inbox } from "./inbox.js";
import { linkOperations } from "./linking.js";
import { RouteStore, StoreError } from "./store.js";
import { discordWorld } from "./testing/discord-world.js";
import { startPostgres, type TestPostgres } from "./testing/postgres.js";
import { Vault } from "./vault.js";

const TOKEN = "PLANTED-DISCORD-BOT-TOKEN-1234567890-abcdefghijklmnopqrstuvwxyz";
const CLIENT_ID = "123456789012345678";
const CLIENT_SECRET = "PLANTED-client-secret-1234567890";

const VIEW_CHANNEL = 1 << 10;
const SEND_MESSAGES = 1 << 11;
const EMBED_LINKS = 1 << 14;
const ATTACH_FILES = 1 << 15;
const READ_MESSAGE_HISTORY = 1 << 16;
const MANAGE_CHANNELS = 1 << 4;
const MANAGE_WEBHOOKS = 1 << 29;
const PERSON_PERMISSIONS = VIEW_CHANNEL | SEND_MESSAGES | ATTACH_FILES | READ_MESSAGE_HISTORY;
const SERVER_PERMISSIONS =
  VIEW_CHANNEL | SEND_MESSAGES | EMBED_LINKS | ATTACH_FILES | READ_MESSAGE_HISTORY | MANAGE_CHANNELS | MANAGE_WEBHOOKS;

const GUILD = { id: "300000000000000001", name: "Example Guild HQ" };
const USER = { id: "200000000000000001", username: "ada_prova", global_name: "Ada Prova" };
const SILENT = pino({ level: "silent" }, { write() {} });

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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
    returns: (query: Record<string, string>) => open(`/hooks/discord/linked?${new URLSearchParams(query)}`),
  };
}

async function world(
  machines: Array<{ machine: string; company: string }>,
  options: { publicUrl?: string | null } = {},
) {
  const discord = await discordWorld({
    token: TOKEN,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  });
  cleanups.push(() => discord.close());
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
      publicUrl: options.publicUrl === undefined ? "https://relay.example.org" : options.publicUrl,
      ...keys,
    },
    reloadMs: 100,
    log,
    discordBaseUrl: discord.apiBase,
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
    const dir = mkdtempSync(join(tmpdir(), "relay-discord-"));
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
  for (const client of clients.values()) {
    for (let i = 0; i < 400 && !client.copyConnected().includes("a"); i += 1) await delay(5);
  }
  const call = (machine: string, kind: string, args: Record<string, unknown>) =>
    clients.get(machine)!.op("", kind, args) as Promise<Record<string, unknown>>;
  const callRoute = (machine: string, route: string, kind: string, args: Record<string, unknown>) =>
    clients.get(machine)!.op(route, kind, args) as Promise<Record<string, unknown>>;
  return {
    discord,
    store,
    lines,
    admin,
    call,
    callRoute,
    browser: () => browser(app.port),
    start: (machine: string, subject: "server" | "person", language = "it", person?: string) =>
      call(machine, "link.start", {
        channel: "discord",
        person: person ?? (subject === "server" ? "admin-1" : "person-1"),
        language,
        subject,
      }),
  };
}

type World = Awaited<ReturnType<typeof world>>;

async function configured(
  machines: Array<{ machine: string; company: string }>,
  options: { publicUrl?: string | null } = {},
): Promise<World> {
  const w = await world(machines, options);
  const put = await w.admin("PUT", "/channels/discord", {
    token: w.discord.token,
    client_id: w.discord.clientId,
    client_secret: w.discord.clientSecret,
  });
  expect(put.status).toBe(200);
  return w;
}

async function begin(w: World, machine: string, subject: "server" | "person", language = "it", person?: string) {
  const started = await w.start(machine, subject, language, person);
  const personBrowser = w.browser();
  const page = await personBrowser.opens(started);
  const consent = new URL(page.href!);
  return { started, personBrowser, page, consent, state: consent.searchParams.get("state")! };
}

async function linkServer(w: World, machine: string, guild = GUILD, language = "it") {
  const begun = await begin(w, machine, "server", language);
  const code = w.discord.agreeGuild(guild);
  const back = await begun.personBrowser.returns({ code, state: begun.state });
  return { ...begun, code, back };
}

async function linkPerson(
  w: World,
  machine: string,
  user: { id: string; username: string; global_name?: string | null } = USER,
  language = "it",
) {
  const begun = await begin(w, machine, "person", language);
  const code = w.discord.agreePerson(user);
  const back = await begun.personBrowser.returns({ code, state: begun.state });
  return { ...begun, code, back };
}

async function bindServer(w: World, machine: string, guild = GUILD): Promise<string> {
  const linked = await linkServer(w, machine, guild);
  expect(linked.back.status).toBe(200);
  await w.call(machine, "link.finish", { link: linked.started.link });
  return String(linked.started.link);
}

function channelArgs(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    channel: "discord",
    workspace: GUILD.id,
    user: USER.id,
    name: "My Assistant",
    person: "p1",
    assistant: "a1",
    language: "it",
    ...over,
  };
}

describe("linking a Discord server to a machine", () => {
  it("names the company, asks Discord for consent with the server permissions, and binds the server once", async () => {
    const w = await configured([{ machine: "m1", company: 'Example & "Sons" <b>' }]);
    const started = await w.start("m1", "server");
    expect(started.url).toMatch(
      /^https:\/\/relay\.example\.org\/hooks\/discord\/link\?code=[A-Za-z0-9_-]{43}&subject=server$/,
    );
    expect(Number(started.expires_at)).toBeGreaterThan(Date.now() + 9 * 60_000);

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
    expect(`${consent.origin}${consent.pathname}`).toBe("https://discord.com/oauth2/authorize");
    expect(consent.searchParams.get("response_type")).toBe("code");
    expect(consent.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(consent.searchParams.get("redirect_uri")).toBe("https://relay.example.org/hooks/discord/linked");
    expect(consent.searchParams.get("scope")).toBe("bot identify");
    expect(consent.searchParams.get("permissions")).toBe(String(SERVER_PERMISSIONS));
    const state = consent.searchParams.get("state")!;

    const code = w.discord.agreeGuild(GUILD);
    const back = await person.returns({ code, state });
    expect(back.status).toBe(200);
    expect(back.html).toContain(GUILD.name);
    const exchange = w.discord.tokenRequests.at(-1)!;
    expect(exchange.url).toContain("/oauth2/token");
    expect(exchange.authorization).toBe(
      `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`, "utf8").toString("base64")}`,
    );
    const form = new URLSearchParams(exchange.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe(code);
    expect(form.get("redirect_uri")).toBe("https://relay.example.org/hooks/discord/linked");
    expect(await w.call("m1", "link.state", { link: started.link })).toEqual({
      state: "answered",
      name: GUILD.name,
    });

    const given = { workspace: GUILD.id, name: GUILD.name };
    expect(await w.call("m1", "link.finish", { link: started.link })).toEqual(given);
    expect(await w.call("m1", "link.finish", { link: started.link })).toEqual(given);
    expect(await pg.query("SELECT machine FROM workspaces WHERE channel = 'discord'")).toEqual([{ machine: "m1" }]);

    const kept = JSON.stringify([
      await pg.query("SELECT * FROM link_codes"),
      await pg.query("SELECT * FROM workspaces"),
      await pg.query("SELECT * FROM channels"),
    ]);
    for (const planted of [TOKEN, CLIENT_SECRET, CLIENT_ID, GUILD.id, GUILD.name, ...w.discord.accessTokens]) {
      expect(kept).not.toContain(planted);
      expect(w.lines.join("")).not.toContain(planted);
    }

    await w.call("m1", "link.drop", { link: started.link });
    await expect(w.call("m1", "link.finish", { link: started.link })).rejects.toMatchObject({ code: "invalid_link" });
  }, 20000);

  it("refuses a server bound to another machine, does not make the bot leave, and lets its own machine link it again", async () => {
    const w = await configured([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Example" },
    ]);
    await bindServer(w, "m1");

    const second = await linkServer(w, "m2");
    expect(second.back.status).toBe(409);
    expect(second.back.html).not.toContain(GUILD.name);
    await expect(w.call("m2", "link.finish", { link: second.started.link })).rejects.toMatchObject({
      code: "invalid_link",
    });
    expect(w.discord.leaveRequests).toHaveLength(0);
    expect(w.discord.leftGuilds).toHaveLength(0);

    const again = await linkServer(w, "m1");
    expect(again.back.status).toBe(200);
    expect(await w.call("m1", "link.finish", { link: again.started.link })).toEqual({
      workspace: GUILD.id,
      name: GUILD.name,
    });
  }, 20000);

  it("gives a server to one machine when two link it at the same moment", async () => {
    const w = await configured([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Example" },
    ]);
    const links: Array<[string, string]> = [];
    for (const machine of ["m1", "m2"]) {
      const linked = await linkServer(w, machine);
      expect(linked.back.status).toBe(200);
      links.push([machine, String(linked.started.link)]);
    }
    const results = await Promise.allSettled(links.map(([machine, link]) => w.call(machine, "link.finish", { link })));
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "taken" } });
    expect(await pg.query("SELECT 1 FROM workspaces")).toHaveLength(1);
  }, 20000);

  it("refuses a return without the cookie, or with another browser's, before it asks Discord anything", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    const started = await w.start("m1", "server");
    const person = w.browser();
    const state = new URL((await person.opens(started)).href!).searchParams.get("state")!;
    const before = w.discord.tokenRequests.length;
    const code = w.discord.agreeGuild(GUILD);

    expect((await w.browser().returns({ code, state })).status).toBe(403);
    const other = w.browser();
    await other.opens(await w.start("m1", "server", "it", "admin-2"));
    expect((await other.returns({ code, state })).status).toBe(403);
    expect((await person.returns({ code, state: "x".repeat(24) })).status).toBe(403);
    expect((await person.returns({ code })).status).toBe(403);

    expect(w.discord.tokenRequests).toHaveLength(before);
    expect(await w.call("m1", "link.state", { link: started.link })).toEqual({ state: "opened" });
    expect((await person.returns({ code, state })).status).toBe(200);
  }, 20000);

  it("refuses another browser's link, a made-up one, and one that expired", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    const started = await w.start("m1", "server");
    const person = w.browser();
    expect((await person.opens(started)).status).toBe(200);
    expect((await person.opens(started)).status).toBe(200);
    expect((await w.browser().opens(started)).status).toBe(410);
    expect((await w.browser().open("/hooks/discord/link?code=invented&subject=server")).status).toBe(410);
    expect((await w.browser().open("/hooks/discord/link")).status).toBe(410);
    await pg.query("UPDATE link_codes SET expires_at = now() - interval '1 second'");
    expect((await person.opens(started)).status).toBe(410);
  }, 20000);

  it("refuses a code or state of one kind by the other", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    const serverStart = await w.start("m1", "server");
    const personStart = await w.start("m1", "person");
    const serverCode = new URL(String(serverStart.url)).searchParams.get("code")!;
    const personCode = new URL(String(personStart.url)).searchParams.get("code")!;

    expect((await w.browser().open(`/hooks/discord/link?code=${personCode}&subject=server`)).status).toBe(410);
    expect((await w.browser().open(`/hooks/discord/link?code=${serverCode}&subject=person`)).status).toBe(410);
    expect(await w.call("m1", "link.state", { link: serverStart.link })).toEqual({ state: "waiting" });
    expect(await w.call("m1", "link.state", { link: personStart.link })).toEqual({ state: "waiting" });

    const serverBrowser = w.browser();
    const serverPage = await serverBrowser.opens(serverStart);
    const personBrowser = w.browser();
    const personPage = await personBrowser.opens(personStart);
    const serverState = new URL(serverPage.href!).searchParams.get("state")!;
    const personState = new URL(personPage.href!).searchParams.get("state")!;
    const before = w.discord.tokenRequests.length;

    expect(
      (await serverBrowser.returns({ code: w.discord.agreePerson(USER), state: personState, subject: "server" }))
        .status,
    ).toBe(403);
    expect(
      (await personBrowser.returns({ code: w.discord.agreeGuild(GUILD), state: serverState, subject: "person" }))
        .status,
    ).toBe(403);
    expect(w.discord.tokenRequests).toHaveLength(before);
    expect(await w.call("m1", "link.state", { link: serverStart.link })).toEqual({ state: "opened" });
    expect(await w.call("m1", "link.state", { link: personStart.link })).toEqual({ state: "opened" });
  }, 20000);

  it("refuses an expired link and a reused Discord code, and asks to try again when Discord fails", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    const first = await linkServer(w, "m1");
    expect(first.back.status).toBe(200);

    const second = await begin(w, "m1", "server", "it", "admin-2");
    expect((await second.personBrowser.returns({ code: first.code, state: second.state })).status).toBe(502);
    expect(await w.call("m1", "link.state", { link: second.started.link })).toEqual({ state: "opened" });
    const fresh = w.discord.agreeGuild(GUILD);
    expect((await second.personBrowser.returns({ code: fresh, state: second.state })).status).toBe(200);

    const expired = await w.start("m1", "server", "it", "admin-3");
    const expiredBrowser = w.browser();
    expect((await expiredBrowser.opens(expired)).status).toBe(200);
    await pg.query("UPDATE link_codes SET expires_at = now() - interval '1 second' WHERE link = $1", [expired.link]);
    expect((await expiredBrowser.opens(expired)).status).toBe(410);

    const failed = await begin(w, "m1", "server", "it", "admin-4");
    w.discord.failNextToken(500);
    expect(
      (await failed.personBrowser.returns({ code: w.discord.agreeGuild(GUILD), state: failed.state })).status,
    ).toBe(502);
    w.discord.failNextToken("network");
    expect(
      (await failed.personBrowser.returns({ code: w.discord.agreeGuild(GUILD), state: failed.state })).status,
    ).toBe(502);
    expect(await w.call("m1", "link.state", { link: failed.started.link })).toEqual({ state: "opened" });
  }, 20000);

  it("ends the link when the person says no to Discord, and fails when no server was granted", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    const started = await begin(w, "m1", "server", "en");
    expect(started.page.html).toContain('lang="en"');
    const noGuild = w.discord.agreeGuild(null);
    expect((await started.personBrowser.returns({ code: noGuild, state: started.state })).status).toBe(502);
    expect(await w.call("m1", "link.state", { link: started.started.link })).toEqual({ state: "opened" });

    expect((await started.personBrowser.returns({ error: "access_denied", state: started.state })).status).toBe(200);
    expect(await w.call("m1", "link.state", { link: started.started.link })).toEqual({ state: "gone" });
  }, 20000);

  it("shows the same page to a person who reloads it after Discord's code was used", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    const linked = await linkServer(w, "m1");
    expect(linked.back.status).toBe(200);
    const used = w.discord.tokenRequests.length;
    expect((await linked.personBrowser.returns({ code: linked.code, state: linked.state })).status).toBe(200);
    expect(w.discord.tokenRequests).toHaveLength(used);
  }, 20000);
});

describe("linking a Discord account to a person", () => {
  it("reads the account, revokes the access token, and returns the name without storing it", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);

    const begun = await begin(w, "m1", "person");
    expect(begun.page.status).toBe(200);
    expect(begun.page.html).toContain("Example Org");
    expect(begun.consent.searchParams.get("scope")).toBe("identify");
    expect(begun.consent.searchParams.get("permissions")).toBeNull();
    const code = w.discord.agreePerson(USER);
    const accessToken = w.discord.accessTokens.at(-1)!;
    const back = await begun.personBrowser.returns({ code, state: begun.state });
    expect(back.status).toBe(200);
    expect(back.html).toContain(USER.global_name);
    expect(w.discord.userRequests.at(-1)?.authorization).toBe(`Bearer ${accessToken}`);
    expect(w.discord.revokeRequests.at(-1)?.authorization).toBe(
      `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`, "utf8").toString("base64")}`,
    );
    const revoked = new URLSearchParams(w.discord.revokeRequests.at(-1)!.body);
    expect(revoked.get("token")).toBe(accessToken);
    expect(revoked.get("token_type_hint")).toBe("access_token");
    expect(await w.call("m1", "link.state", { link: begun.started.link })).toEqual({
      state: "answered",
      name: USER.global_name,
    });
    expect(await w.call("m1", "link.finish", { link: begun.started.link })).toEqual({
      user: USER.id,
      name: USER.global_name,
    });
    expect(await pg.query("SELECT channel FROM link_codes WHERE link = $1", [begun.started.link])).toEqual([
      { channel: "discord-person" },
    ]);
    expect(await pg.query("SELECT 1 FROM workspaces")).toHaveLength(1);

    const kept = JSON.stringify([
      await pg.query("SELECT * FROM link_codes"),
      await pg.query("SELECT * FROM workspaces"),
      await pg.query("SELECT * FROM routes"),
      await pg.query("SELECT * FROM channels"),
    ]);
    for (const planted of [
      TOKEN,
      CLIENT_SECRET,
      CLIENT_ID,
      GUILD.id,
      GUILD.name,
      USER.id,
      USER.username,
      USER.global_name,
      accessToken,
    ]) {
      expect(kept).not.toContain(planted);
      expect(w.lines.join("")).not.toContain(planted);
    }
  }, 20000);

  it("falls back to the username when the account has no global name", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    await bindServer(w, "m1");
    const user = { id: "200000000000000002", username: "grace_hopper", global_name: null };
    w.discord.addMember(GUILD.id, user.id);
    const linked = await linkPerson(w, "m1", user);
    expect(linked.back.status).toBe(200);
    expect(linked.back.html).toContain(user.username);
    expect(await w.call("m1", "link.finish", { link: linked.started.link })).toEqual({
      user: user.id,
      name: user.username,
    });
  }, 20000);

  it("says to join the company's server first and keeps the link open", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    await bindServer(w, "m1");
    const begun = await begin(w, "m1", "person");
    const first = await begun.personBrowser.returns({ code: w.discord.agreePerson(USER), state: begun.state });
    expect(first.status).toBe(409);
    expect(first.html).toMatch(/server Discord|join/i);
    expect(await w.call("m1", "link.state", { link: begun.started.link })).toEqual({ state: "opened" });
    expect(w.discord.revokeRequests.length).toBeGreaterThanOrEqual(1);

    w.discord.addMember(GUILD.id, USER.id);
    const second = await begun.personBrowser.returns({ code: w.discord.agreePerson(USER), state: begun.state });
    expect(second.status).toBe(200);
    expect(await w.call("m1", "link.state", { link: begun.started.link })).toEqual({
      state: "answered",
      name: USER.global_name,
    });
  }, 20000);

  it("says the company has not linked a server yet instead of the failed page", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    const begun = await begin(w, "m1", "person");
    const before = w.discord.memberRequests.length;
    const first = await begun.personBrowser.returns({ code: w.discord.agreePerson(USER), state: begun.state });
    expect(first.status).toBe(409);
    expect(first.html).toMatch(/non ha ancora collegato un server|has not linked a Discord server/i);
    expect(w.discord.memberRequests).toHaveLength(before);
    expect(await w.call("m1", "link.state", { link: begun.started.link })).toEqual({ state: "opened" });

    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);
    const second = await begun.personBrowser.returns({ code: w.discord.agreePerson(USER), state: begun.state });
    expect(second.status).toBe(200);
    expect(await w.call("m1", "link.state", { link: begun.started.link })).toEqual({
      state: "answered",
      name: USER.global_name,
    });
  }, 20000);
});

describe("a Discord channel and route opened by the machine", () => {
  it("opens a private channel, its webhook and its route for the person and the assistant", async () => {
    const w = await configured([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Example" },
    ]);
    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);

    const opened = await w.call("m1", "channel.open", channelArgs());
    expect(opened.route).toEqual(expect.any(String));
    expect(opened.chat).toEqual(expect.any(String));
    expect(opened.webhook).toEqual({ id: expect.any(String), token: expect.any(String) });

    const created = w.discord.channelRequests.at(-1)!;
    expect(created.guild).toBe(GUILD.id);
    expect(created.authorization).toBe(`Bot ${TOKEN}`);
    expect(created.body).toEqual({
      name: "my-assistant",
      type: 0,
      permission_overwrites: [
        { id: GUILD.id, type: 0, allow: "0", deny: String(VIEW_CHANNEL) },
        { id: USER.id, type: 1, allow: String(PERSON_PERMISSIONS), deny: "0" },
        { id: CLIENT_ID, type: 1, allow: String(SERVER_PERMISSIONS), deny: "0" },
      ],
    });
    const webhook = w.discord.webhookRequests.at(-1)!;
    expect(webhook.channel).toBe(opened.chat);
    expect(webhook.body.name).not.toMatch(/discord|clyde/i);
    expect(w.discord.webhooks.get(String((opened.webhook as { id: string }).id))).toMatchObject({
      token: (opened.webhook as { token: string }).token,
      channel: opened.chat,
    });
    expect(await pg.query("SELECT machine, person, assistant, channel FROM routes")).toEqual([
      { machine: "m1", person: "p1", assistant: "a1", channel: "discord" },
    ]);
    await expect(w.call("m2", "route.drop", { route: opened.route })).rejects.toMatchObject({
      code: "route_refused",
    });
    expect(await w.call("m1", "route.drop", { route: opened.route })).toEqual({});
    expect(await pg.query("SELECT 1 FROM routes")).toEqual([]);

    const rows = await pg.allRowsAsText();
    const kept = rows.join("\n");
    const hook = opened.webhook as { id: string; token: string };
    for (const planted of [
      TOKEN,
      CLIENT_SECRET,
      GUILD.id,
      GUILD.name,
      USER.id,
      USER.username,
      USER.global_name,
      String(opened.chat),
      hook.id,
      hook.token,
    ]) {
      expect(kept).not.toContain(planted);
      expect(w.lines.join("")).not.toContain(planted);
    }
  }, 20000);

  it("keeps the channel name lowercase, with hyphens for spaces, and at most 100 characters", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);
    const name = `My Big Assistant ${"A".repeat(150)}`;
    await w.call("m1", "channel.open", channelArgs({ name }));
    const expected = name.toLowerCase().replaceAll(" ", "-").slice(0, 100);
    expect(w.discord.channelRequests.at(-1)!.body.name).toBe(expected);
    expect(String(w.discord.channelRequests.at(-1)!.body.name).length).toBe(100);
  }, 20000);

  it("refuses machine B in machine A's server and a user outside the server", async () => {
    const w = await configured([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Example" },
    ]);
    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);
    const before = w.discord.channelRequests.length;

    await expect(w.call("m2", "channel.open", channelArgs())).rejects.toMatchObject({ code: "route_refused" });
    await expect(w.call("m1", "channel.open", channelArgs({ workspace: "300000000000000099" }))).rejects.toMatchObject({
      code: "route_refused",
    });
    await expect(w.call("m1", "channel.open", channelArgs({ user: "200000000000000099" }))).rejects.toMatchObject({
      code: "not_a_member",
    });
    expect(w.discord.channelRequests).toHaveLength(before);
    expect(await pg.query("SELECT 1 FROM routes")).toEqual([]);
  }, 20000);

  it("deletes the channel again when the webhook or the route fails", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);

    w.discord.failNextCreateWebhook(500);
    await expect(w.call("m1", "channel.open", channelArgs())).rejects.toMatchObject({
      code: "vendor_unavailable",
    });
    expect(w.discord.channelRequests).toHaveLength(1);
    expect(w.discord.deleteChannelRequests).toHaveLength(1);
    expect(w.discord.deleteChannelRequests[0]!.channel).toMatch(/^\d+$/);
    expect(w.discord.channels.size).toBe(0);
    expect(await pg.query("SELECT 1 FROM routes")).toEqual([]);

    const storeProxy = new Proxy(w.store, {
      get(target, property) {
        if (property === "addRoute") {
          return async () => {
            throw new StoreError("unavailable");
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const ops = linkOperations({
      store: storeProxy,
      bot: () => null,
      discord: () => ({
        clientId: w.discord.clientId,
        clientSecret: w.discord.clientSecret,
        token: w.discord.token,
      }),
      discordBaseUrl: w.discord.apiBase,
      log: SILENT,
    });
    await expect(ops({ machine: "m1", kind: "channel.open", args: channelArgs() })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(w.discord.deleteChannelRequests).toHaveLength(2);
    expect(w.discord.channels.size).toBe(0);
    expect(await pg.query("SELECT 1 FROM routes")).toEqual([]);
  }, 20000);

  it("renames the channel with the same normalisation, and refuses another machine or a route outside Discord", async () => {
    const w = await configured([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Example" },
    ]);
    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);
    const opened = await w.call("m1", "channel.open", channelArgs());
    const route = String(opened.route);
    const chat = String(opened.chat);

    const name = `New Big Assistant ${"A".repeat(150)}`;
    expect(await w.call("m1", "channel.rename", { channel: "discord", route, name })).toEqual({});
    const patched = w.discord.patchChannelRequests.at(-1)!;
    expect(patched.channel).toBe(chat);
    expect(patched.authorization).toBe(`Bot ${TOKEN}`);
    expect(patched.body).toEqual({ name: name.toLowerCase().replaceAll(" ", "-").slice(0, 100) });
    expect(String(patched.body.name).length).toBe(100);

    const before = w.discord.patchChannelRequests.length;
    await expect(w.call("m2", "channel.rename", { channel: "discord", route, name: "Other" })).rejects.toMatchObject({
      code: "route_refused",
    });
    await expect(w.call("m1", "channel.rename", { channel: "discord", route, name: "" })).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(
      w.call("m1", "channel.rename", { channel: "discord", route: "missing", name: "Name" }),
    ).rejects.toMatchObject({ code: "route_refused" });
    const slack = await w.store.addRoute({
      machine: "m1",
      person: "p1",
      assistant: "a1",
      language: "it",
      address: { channel: "slack", workspace: "", chat: "C1", topic: "" },
    });
    await expect(
      w.call("m1", "channel.rename", { channel: "discord", route: slack.route, name: "Name" }),
    ).rejects.toMatchObject({ code: "route_refused" });
    expect(w.discord.patchChannelRequests).toHaveLength(before);
  }, 20000);

  it("closes the channel, deletes its webhook and renames it closed, treating a repeat or a missing Discord channel as success", async () => {
    const w = await configured([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Example" },
    ]);
    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);

    const opened = await w.call("m1", "channel.open", channelArgs());
    const route = String(opened.route);
    const chat = String(opened.chat);
    const hook = opened.webhook as { id: string; token: string };
    w.discord.postMessage(chat, { id: "700000000000000001", content: "kept in Discord" });

    await expect(
      w.call("m2", "channel.close", { channel: "discord", route, webhook_id: hook.id }),
    ).rejects.toMatchObject({ code: "route_refused" });
    expect(w.discord.deleteWebhookRequests).toHaveLength(0);

    expect(await w.call("m1", "channel.close", { channel: "discord", route, webhook_id: hook.id })).toEqual({});
    expect(await pg.query("SELECT 1 FROM routes")).toEqual([]);
    expect(w.discord.webhooks.has(hook.id)).toBe(false);
    expect(w.discord.deleteWebhookRequests.at(-1)).toEqual({ webhook: hook.id, authorization: `Bot ${TOKEN}` });
    expect(w.discord.channelGetRequests.at(-1)).toMatchObject({ channel: chat, authorization: `Bot ${TOKEN}` });
    expect(w.discord.patchChannelRequests.at(-1)?.body).toEqual({ name: "chiuso-my-assistant" });
    expect(w.discord.channels.get(chat)?.name).toBe("chiuso-my-assistant");
    expect(w.discord.messages.get(chat)).toHaveLength(1);

    expect(await w.call("m1", "channel.close", { channel: "discord", route, webhook_id: hook.id })).toEqual({});

    const english = await w.call("m1", "channel.open", channelArgs({ name: "Other Assistant", language: "en" }));
    const englishHook = english.webhook as { id: string; token: string };
    expect(
      await w.call("m1", "channel.close", {
        channel: "discord",
        route: String(english.route),
        webhook_id: englishHook.id,
      }),
    ).toEqual({});
    expect(w.discord.channels.get(String(english.chat))?.name).toBe("closed-other-assistant");

    const gone = await w.call("m1", "channel.open", channelArgs({ name: "Gone Assistant" }));
    const goneHook = gone.webhook as { id: string; token: string };
    w.discord.channels.delete(String(gone.chat));
    w.discord.webhooks.delete(goneHook.id);
    expect(
      await w.call("m1", "channel.close", {
        channel: "discord",
        route: String(gone.route),
        webhook_id: goneHook.id,
      }),
    ).toEqual({});
    expect(await pg.query("SELECT 1 FROM routes")).toEqual([]);
    expect(w.discord.patchChannelRequests.filter((request) => request.channel === String(gone.chat))).toHaveLength(0);
  }, 20000);

  it("refuses to delete another channel's webhook and leaves both routes alone", async () => {
    const otherGuild = { id: "300000000000000002", name: "Other Guild HQ" };
    const w = await configured([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Example" },
    ]);
    await bindServer(w, "m1");
    await bindServer(w, "m2", otherGuild);
    w.discord.addMember(GUILD.id, USER.id);
    w.discord.addMember(otherGuild.id, USER.id);
    const first = await w.call("m1", "channel.open", channelArgs());
    const second = await w.call(
      "m2",
      "channel.open",
      channelArgs({ workspace: otherGuild.id, name: "Other Assistant" }),
    );
    const secondHook = second.webhook as { id: string; token: string };

    await expect(
      w.call("m1", "channel.close", {
        channel: "discord",
        route: String(first.route),
        webhook_id: secondHook.id,
      }),
    ).rejects.toMatchObject({ code: "route_refused" });
    expect(w.discord.webhookGetRequests.at(-1)?.webhook).toBe(secondHook.id);
    expect(w.discord.webhooks.has(secondHook.id)).toBe(true);
    expect(w.discord.deleteWebhookRequests).toHaveLength(0);
    const routes = await pg.query<{ route: string }>("SELECT route FROM routes ORDER BY route");
    expect(routes.map((row) => row.route).sort()).toEqual([String(first.route), String(second.route)].sort());
  }, 20000);

  it("removes the route when Discord says the channel is gone on rename, but keeps it on a 403", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);

    const gone = await w.call("m1", "channel.open", channelArgs({ name: "Gone" }));
    w.discord.failNextPatchChannel(404);
    await expect(
      w.call("m1", "channel.rename", { channel: "discord", route: String(gone.route), name: "Renamed" }),
    ).rejects.toMatchObject({ code: "route_refused" });
    expect(await pg.query("SELECT 1 FROM routes WHERE route = $1", [String(gone.route)])).toEqual([]);

    for (const failure of [403, { status: 403, code: 50013 }] as const) {
      const kept = await w.call("m1", "channel.open", channelArgs({ name: "Kept" }));
      w.discord.failNextPatchChannel(failure);
      await expect(
        w.call("m1", "channel.rename", { channel: "discord", route: String(kept.route), name: "Renamed" }),
      ).rejects.toMatchObject({ code: "refused" });
      expect(await pg.query("SELECT 1 FROM routes WHERE route = $1", [String(kept.route)])).toHaveLength(1);
      await w.call("m1", "route.drop", { route: kept.route });
    }
  }, 20000);

  it("removes the route when closing sees a missing channel, webhook or permission, and keeps it on limits, refusals, server or network failures", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);
    const targets = ["channel", "webhookGet", "webhookDelete", "rename"] as const;
    const inject = (target: (typeof targets)[number], failure: Parameters<typeof w.discord.failNextChannelGet>[0]) => {
      if (target === "channel") w.discord.failNextChannelGet(failure);
      else if (target === "webhookGet") w.discord.failNextGetWebhook(failure);
      else if (target === "webhookDelete") w.discord.failNextDeleteWebhook(failure);
      else w.discord.failNextPatchChannel(failure);
    };
    let counter = 0;
    const open = async () => {
      counter += 1;
      const opened = await w.call("m1", "channel.open", channelArgs({ name: `Close ${counter}` }));
      return {
        route: String(opened.route),
        webhook: (opened.webhook as { id: string }).id,
      };
    };

    for (const failure of [{ status: 403, code: 50001 }, { status: 403, code: 50013 }, 404] as const) {
      for (const target of targets) {
        const channel = await open();
        inject(target, failure);
        expect(
          await w.call("m1", "channel.close", {
            channel: "discord",
            route: channel.route,
            webhook_id: channel.webhook,
          }),
        ).toEqual({});
        expect(await pg.query("SELECT 1 FROM routes WHERE route = $1", [channel.route])).toEqual([]);
      }
    }

    for (const [failure, code] of [
      [{ status: 429, retry_after: 0.01 }, "rate_limited"],
      [401, "refused"],
      [500, "vendor_unavailable"],
      ["network", "vendor_unavailable"],
    ] as const) {
      for (const target of targets) {
        const channel = await open();
        inject(target, failure);
        await expect(
          w.call("m1", "channel.close", {
            channel: "discord",
            route: channel.route,
            webhook_id: channel.webhook,
          }),
        ).rejects.toMatchObject({ code });
        expect(await pg.query("SELECT 1 FROM routes WHERE route = $1", [channel.route])).toHaveLength(1);
        await w.call("m1", "route.drop", { route: channel.route });
      }
    }
  }, 30000);

  it("reads missed messages for this machine's Discord route only, with a valid after id", async () => {
    const w = await configured([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Example" },
    ]);
    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);
    const opened = await w.call("m1", "channel.open", channelArgs());
    const route = String(opened.route);

    await expect(w.callRoute("m2", route, "missed", { after: "0" })).rejects.toMatchObject({ code: "route_refused" });
    await expect(w.callRoute("m1", route, "missed", { after: "not-a-number" })).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(w.callRoute("m1", route, "missed", { after: "1".repeat(21) })).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(w.callRoute("m1", route, "other", { after: "0" })).rejects.toMatchObject({ code: "unknown_kind" });
    const result = await w.callRoute("m1", route, "missed", { after: "0" });
    expect(result.count).toBe(0);
    expect(w.discord.messageRequests.at(-1)).toMatchObject({
      channel: String(opened.chat),
      authorization: `Bot ${TOKEN}`,
    });
  }, 20000);

  it("maps Discord refusals and rate limits without leaking ids, names or tokens", async () => {
    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);

    const planted = [
      TOKEN,
      CLIENT_SECRET,
      CLIENT_ID,
      GUILD.id,
      GUILD.name,
      USER.id,
      USER.username,
      USER.global_name,
      ...w.discord.accessTokens,
    ];
    const refusal = async (setup: () => void): Promise<RelayOpError> => {
      setup();
      try {
        await w.call("m1", "channel.open", channelArgs());
      } catch (error) {
        expect(error).toBeInstanceOf(RelayOpError);
        const failure = error as RelayOpError;
        for (const value of planted) {
          expect(failure.message).not.toContain(value);
          expect(failure.code).not.toContain(value);
        }
        return failure;
      }
      throw new Error("expected channel.open to fail");
    };

    const limited = await refusal(() => w.discord.failNextMember({ status: 429, retry_after: 3 }));
    expect(limited.code).toBe("rate_limited");
    expect(limited.retryAfterMs).toBe(3000);
    expect((await refusal(() => w.discord.failNextMember(401))).code).toBe("refused");
    expect((await refusal(() => w.discord.failNextMember(403))).code).toBe("refused");
    expect((await refusal(() => w.discord.failNextMember(500))).code).toBe("vendor_unavailable");
    expect((await refusal(() => w.discord.failNextMember("network"))).code).toBe("vendor_unavailable");

    const createdLimited = await refusal(() => w.discord.failNextCreateChannel({ status: 429, retry_after: 2 }));
    expect(createdLimited.code).toBe("rate_limited");
    expect(createdLimited.retryAfterMs).toBe(2000);
    expect((await refusal(() => w.discord.failNextCreateChannel(401))).code).toBe("refused");
    expect((await refusal(() => w.discord.failNextCreateChannel(500))).code).toBe("vendor_unavailable");
    expect((await refusal(() => w.discord.failNextCreateChannel("network"))).code).toBe("vendor_unavailable");

    const webhookLimited = await refusal(() => w.discord.failNextCreateWebhook({ status: 429, retry_after: 4 }));
    expect(webhookLimited.code).toBe("rate_limited");
    expect(webhookLimited.retryAfterMs).toBe(4000);
    expect((await refusal(() => w.discord.failNextCreateWebhook(403))).code).toBe("refused");
    expect((await refusal(() => w.discord.failNextCreateWebhook(500))).code).toBe("vendor_unavailable");
    expect((await refusal(() => w.discord.failNextCreateWebhook("network"))).code).toBe("vendor_unavailable");
    expect(w.discord.channels.size).toBe(0);
    expect(await pg.query("SELECT 1 FROM routes")).toEqual([]);
  }, 20000);

  it("leaves the server after removing its routes, and logs a failed leave without returning it", async () => {
    const w = await configured([
      { machine: "m1", company: "Example Org" },
      { machine: "m2", company: "Other Example" },
    ]);
    await bindServer(w, "m1");
    w.discord.addMember(GUILD.id, USER.id);
    const opened = await w.call("m1", "channel.open", channelArgs());

    await expect(w.call("m2", "workspace.leave", { channel: "discord", workspace: GUILD.id })).rejects.toMatchObject({
      code: "route_refused",
    });
    expect(w.discord.leaveRequests).toHaveLength(0);
    expect(await pg.query("SELECT 1 FROM routes")).toHaveLength(1);

    expect(await w.call("m1", "workspace.leave", { channel: "discord", workspace: GUILD.id })).toEqual({});
    expect(await pg.query("SELECT 1 FROM workspaces")).toEqual([]);
    expect(await pg.query("SELECT 1 FROM routes")).toEqual([]);
    expect(w.discord.leaveRequests.at(-1)).toEqual({ guild: GUILD.id, authorization: `Bot ${TOKEN}` });
    expect(w.discord.leftGuilds).toContain(GUILD.id);
    expect(opened.route).toEqual(expect.any(String));

    await w.store.bindWorkspace({ channel: "discord", workspace: GUILD.id, machine: "m1" });
    w.discord.failNextLeaveGuild(500);
    expect(await w.call("m1", "workspace.leave", { channel: "discord", workspace: GUILD.id })).toEqual({});
    expect(await pg.query("SELECT 1 FROM workspaces")).toEqual([]);
    const logs = w.lines.join("");
    expect(logs).toContain("discord bot did not leave server");
    expect(logs).not.toContain(GUILD.id);
    expect(logs).not.toContain(GUILD.name);
    expect(logs).not.toContain(TOKEN);
  }, 20000);

  it("is not configured without a Discord app or public url, and refuses bad arguments", async () => {
    const bare = await world([{ machine: "m1", company: "Example Org" }]);
    await expect(bare.start("m1", "server")).rejects.toMatchObject({ code: "not_configured" });
    expect((await bare.browser().open("/hooks/discord/link?code=x&subject=server")).status).toBe(410);

    const noUrl = await world([{ machine: "m1", company: "Example Org" }], { publicUrl: null });
    await noUrl.store.setChannel("discord", {
      token: noUrl.discord.token,
      client_id: noUrl.discord.clientId,
      client_secret: noUrl.discord.clientSecret,
      bot: "cerase_bot",
    });
    await expect(noUrl.start("m1", "server")).rejects.toMatchObject({ code: "not_configured" });
    expect((await noUrl.browser().open("/hooks/discord/link?code=x&subject=server")).status).toBe(410);

    const w = await configured([{ machine: "m1", company: "Example Org" }]);
    for (const args of [
      { channel: "discord", person: "p", language: "it" },
      { channel: "discord", person: "p", language: "it", subject: "other" },
      { channel: "discord-person", person: "p", language: "it", subject: "person" },
    ]) {
      await expect(w.call("m1", "link.start", args)).rejects.toMatchObject({ code: "invalid" });
    }
    await bindServer(w, "m1");
    for (const args of [
      channelArgs({ channel: "slack" }),
      channelArgs({ name: "" }),
      channelArgs({ assistant: undefined }),
      channelArgs({ user: "x".repeat(200) }),
    ]) {
      await expect(w.call("m1", "channel.open", args)).rejects.toMatchObject({ code: "invalid" });
    }
  }, 20000);
});
