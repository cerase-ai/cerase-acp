// «Collega Discord»: an administrator links the company's server, and each
// person links their own account, through Discord's consent page. Both links
// are bound to the first browser that opens them, by the same cookie, and the
// grant waits sealed in the link until the machine that asked for it takes it.

import { randomBytes } from "node:crypto";
import type { Logger } from "pino";
import { COOKIE_PATTERN, type Language, type Page, page } from "./link-page.js";
import { VendorError } from "./server.js";
import { StoreError } from "./store.js";

export const DISCORD_API = "https://discord.com/api/v10";
export const DISCORD_AUTHORIZE = "https://discord.com/oauth2/authorize";
export const DISCORD_LINK_PATH = "/hooks/discord/link";
export const DISCORD_RETURN_PATH = "/hooks/discord/linked";
const LINK_PATTERN = /^[A-Za-z0-9_-]{24}$/;
const CALL_TIMEOUT_MS = 8_000;
const GONE_ACCESS_CODES = new Set([50001, 50013]);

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

const CHANNELS = { server: "discord", person: "discord-person" } as const;
const SERVER_SCOPE = "bot identify";
const PERSON_SCOPE = "identify";

type Kind = keyof typeof CHANNELS;

const TEXTS = {
  it: {
    serverQuestion: (company: string) => `${company} vuole collegare un server Discord a Cerase.`,
    serverAsk: "Se l'hai chiesto tu, continua e scegli il server.",
    personQuestion: (company: string) => `${company} vuole collegare il tuo account Discord a Cerase.`,
    personAsk: "Se l'hai chiesto tu, continua e autorizza il tuo account.",
    go: "Continua su Discord",
    serverLinked: (name: string) => `Hai scelto ${name}.`,
    personLinked: (name: string) => `Hai collegato ${name}.`,
    serverConfirm: "Torna su Cerase e conferma che è il server giusto.",
    personConfirm: "Torna su Cerase e conferma che questo account è il tuo.",
    serverRefused: "Annullato: nessun server è stato collegato.",
    personRefused: "Annullato: questo account non è stato collegato.",
    invalid: "Questo collegamento è scaduto o è già stato usato. Apri Cerase e premi di nuovo «Collega Discord».",
    otherBrowser:
      "Questa pagina va aperta nello stesso browser in cui hai iniziato. Apri Cerase e premi di nuovo «Collega Discord».",
    taken: "Questo server è già collegato a un'altra azienda. Va scollegato lì prima di collegarlo qui.",
    join: "Prima entra nel server Discord della tua azienda, poi riprova.",
    noServer: "L'azienda non ha ancora collegato un server Discord. Torna su Cerase e riprova più tardi.",
    failed: "Discord non ha risposto come previsto. Riprova tra poco.",
    again: "Riprova",
  },
  en: {
    serverQuestion: (company: string) => `${company} wants to link a Discord server to Cerase.`,
    serverAsk: "If you asked for it, continue and choose the server.",
    personQuestion: (company: string) => `${company} wants to link your Discord account to Cerase.`,
    personAsk: "If you asked for it, continue and authorise your account.",
    go: "Continue to Discord",
    serverLinked: (name: string) => `You chose ${name}.`,
    personLinked: (name: string) => `You linked ${name}.`,
    serverConfirm: "Go back to Cerase and confirm that it is the right server.",
    personConfirm: "Go back to Cerase and confirm that this account is yours.",
    serverRefused: "Cancelled: no server was linked.",
    personRefused: "Cancelled: this account was not linked.",
    invalid: "This link has expired or was already used. Open Cerase and press “Link Discord” again.",
    otherBrowser: "Open this page in the browser you started from. Open Cerase and press “Link Discord” again.",
    taken: "This server is already linked to another company. It has to be unlinked there first.",
    join: "First join your company's Discord server, then try again.",
    noServer: "The company has not linked a Discord server yet. Go back to Cerase and try again later.",
    failed: "Discord did not answer as expected. Try again shortly.",
    again: "Try again",
  },
};

export interface DiscordApp {
  clientId: string;
  clientSecret: string;
  token: string;
}

export interface DiscordInstallStore {
  openLink(
    channel: string,
    code: string,
    chat: string,
  ): Promise<{ link: string; company: string; language: string } | null>;
  openedLink(
    channel: string,
    link: string,
    chat: string,
  ): Promise<{ machine: string; language: string; name: string | null } | null>;
  answerLink(
    channel: string,
    link: string,
    chat: string,
    name: string,
    grant?: Record<string, string>,
  ): Promise<{ language: string } | null>;
  refuseLink(channel: string, link: string, chat: string): Promise<{ language: string } | null>;
  workspaceMachine(channel: string, workspace: string): Promise<string | null>;
  workspacesOf(machine: string, channel: string): Promise<string[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isMissingAccess(value: unknown): boolean {
  return isRecord(value) && typeof value.code === "number" && GONE_ACCESS_CODES.has(value.code);
}

function languageOf(value: string | undefined): Language {
  return value?.toLowerCase().startsWith("it") ? "it" : "en";
}

function codeOf(error: unknown): string {
  const code = error instanceof VendorError || error instanceof StoreError ? error.code : "unknown";
  return /^[a-z_]{1,64}$/.test(code) ? code : "unknown";
}

function failure(status: number, value: unknown): VendorError {
  if (status === 429) {
    const retry = isRecord(value) ? value.retry_after : undefined;
    const retryAfterMs = typeof retry === "number" && Number.isFinite(retry) ? retry * 1000 : 1000;
    return new VendorError("rate_limited", { retryAfterMs, scope: "chat" });
  }
  if (status === 401 || status === 403) return new VendorError("refused");
  if (status >= 400 && status < 500) return new VendorError("refused");
  return new VendorError("vendor_unavailable");
}

async function request(o: {
  baseUrl: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; value: unknown }> {
  let status = 0;
  let raw = "";
  try {
    const response = await fetch(`${o.baseUrl.replace(/\/+$/, "")}${o.path}`, {
      method: o.method,
      headers: o.headers,
      ...(o.body === undefined ? {} : { body: o.body }),
      redirect: "error",
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    status = response.status;
    raw = await response.text();
  } catch {
    throw new VendorError("vendor_unavailable");
  }
  let value: unknown = null;
  if (raw.length > 0) {
    try {
      value = JSON.parse(raw);
    } catch {
      value = null;
    }
  }
  return { status, value };
}

function basicOf(app: DiscordApp): string {
  return Buffer.from(`${app.clientId}:${app.clientSecret}`, "utf8").toString("base64");
}

async function exchange(
  app: DiscordApp,
  code: string,
  redirectUri: string,
  baseUrl: string,
): Promise<Record<string, unknown>> {
  const answer = await request({
    baseUrl,
    method: "POST",
    path: "/oauth2/token",
    headers: {
      Authorization: `Basic ${basicOf(app)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    }).toString(),
  });
  if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.value);
  if (!isRecord(answer.value)) throw new VendorError("vendor_unavailable");
  return answer.value;
}

export async function discordMe(baseUrl: string, accessToken: string): Promise<Record<string, unknown>> {
  const answer = await request({
    baseUrl,
    method: "GET",
    path: "/users/@me",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.value);
  if (!isRecord(answer.value)) throw new VendorError("vendor_unavailable");
  return answer.value;
}

async function revoke(app: DiscordApp, baseUrl: string, token: string): Promise<void> {
  try {
    await request({
      baseUrl,
      method: "POST",
      path: "/oauth2/token/revoke",
      headers: {
        Authorization: `Basic ${basicOf(app)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token, token_type_hint: "access_token" }).toString(),
    });
  } catch {
    // The token is spent once; a failed revocation is not worth failing the link for.
  }
}

export async function discordMember(baseUrl: string, botToken: string, guild: string, user: string): Promise<boolean> {
  const answer = await request({
    baseUrl,
    method: "GET",
    path: `/guilds/${encodeURIComponent(guild)}/members/${encodeURIComponent(user)}`,
    headers: { Authorization: `Bot ${botToken}` },
  });
  if (answer.status === 404) return false;
  if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.value);
  return true;
}

export async function discordCreateChannel(o: {
  baseUrl: string;
  botToken: string;
  guild: string;
  name: string;
  userId: string;
  botId: string;
}): Promise<string> {
  const answer = await request({
    baseUrl: o.baseUrl,
    method: "POST",
    path: `/guilds/${encodeURIComponent(o.guild)}/channels`,
    headers: { Authorization: `Bot ${o.botToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: o.name,
      type: 0,
      permission_overwrites: [
        { id: o.guild, type: 0, allow: "0", deny: String(VIEW_CHANNEL) },
        { id: o.userId, type: 1, allow: String(PERSON_PERMISSIONS), deny: "0" },
        { id: o.botId, type: 1, allow: String(SERVER_PERMISSIONS), deny: "0" },
      ],
    }),
  });
  if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.value);
  const id = isRecord(answer.value) ? text(answer.value.id) : null;
  if (id === null) throw new VendorError("vendor_unavailable");
  return id;
}

export async function discordCreateWebhook(o: {
  baseUrl: string;
  botToken: string;
  channel: string;
  name: string;
}): Promise<{ id: string; token: string }> {
  const answer = await request({
    baseUrl: o.baseUrl,
    method: "POST",
    path: `/channels/${encodeURIComponent(o.channel)}/webhooks`,
    headers: { Authorization: `Bot ${o.botToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: o.name }),
  });
  if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.value);
  const id = isRecord(answer.value) ? text(answer.value.id) : null;
  const token = isRecord(answer.value) ? text(answer.value.token) : null;
  if (id === null || token === null) throw new VendorError("vendor_unavailable");
  return { id, token };
}

export async function discordDeleteChannel(baseUrl: string, botToken: string, channel: string): Promise<void> {
  const answer = await request({
    baseUrl,
    method: "DELETE",
    path: `/channels/${encodeURIComponent(channel)}`,
    headers: { Authorization: `Bot ${botToken}` },
  });
  if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.value);
}

export async function discordChannel(
  baseUrl: string,
  botToken: string,
  channel: string,
): Promise<{ id: string; name: string } | null> {
  const answer = await request({
    baseUrl,
    method: "GET",
    path: `/channels/${encodeURIComponent(channel)}`,
    headers: { Authorization: `Bot ${botToken}` },
  });
  if (answer.status === 404 || (answer.status === 403 && isMissingAccess(answer.value))) return null;
  if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.value);
  const id = isRecord(answer.value) ? text(answer.value.id) : null;
  const name = isRecord(answer.value) ? text(answer.value.name) : null;
  if (id === null || name === null) throw new VendorError("vendor_unavailable");
  return { id, name };
}

export type DiscordRenameResult = "renamed" | "not_found" | "missing_access";

export async function discordRenameChannel(
  baseUrl: string,
  botToken: string,
  channel: string,
  name: string,
): Promise<DiscordRenameResult> {
  const answer = await request({
    baseUrl,
    method: "PATCH",
    path: `/channels/${encodeURIComponent(channel)}`,
    headers: { Authorization: `Bot ${botToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (answer.status === 404) return "not_found";
  if (answer.status === 403 && isMissingAccess(answer.value)) return "missing_access";
  if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.value);
  return "renamed";
}

export async function discordWebhook(
  baseUrl: string,
  botToken: string,
  webhook: string,
): Promise<{ id: string; channel_id: string } | null> {
  const answer = await request({
    baseUrl,
    method: "GET",
    path: `/webhooks/${encodeURIComponent(webhook)}`,
    headers: { Authorization: `Bot ${botToken}` },
  });
  if (answer.status === 404 || (answer.status === 403 && isMissingAccess(answer.value))) return null;
  if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.value);
  const id = isRecord(answer.value) ? text(answer.value.id) : null;
  const channel = isRecord(answer.value) ? text(answer.value.channel_id) : null;
  if (id === null || channel === null) throw new VendorError("vendor_unavailable");
  return { id, channel_id: channel };
}

export async function discordDeleteWebhook(baseUrl: string, botToken: string, webhook: string): Promise<void> {
  const answer = await request({
    baseUrl,
    method: "DELETE",
    path: `/webhooks/${encodeURIComponent(webhook)}`,
    headers: { Authorization: `Bot ${botToken}` },
  });
  if (answer.status === 404 || (answer.status === 403 && isMissingAccess(answer.value))) return;
  if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.value);
}

export async function discordLeaveGuild(baseUrl: string, botToken: string, guild: string): Promise<void> {
  const answer = await request({
    baseUrl,
    method: "DELETE",
    path: `/users/@me/guilds/${encodeURIComponent(guild)}`,
    headers: { Authorization: `Bot ${botToken}` },
  });
  if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.value);
}

export function discordInstall(o: {
  store: DiscordInstallStore;
  app: () => DiscordApp | null;
  publicUrl: string | null;
  baseUrl?: string;
  log: Logger;
}): { handle(pathname: string, query: URLSearchParams, cookies: string | undefined): Promise<Page | null> } {
  const redirectUri = `${o.publicUrl}${DISCORD_RETURN_PATH}`;
  const baseUrl = o.baseUrl ?? DISCORD_API;

  function consentUrl(app: DiscordApp, link: string, kind: Kind): string {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: app.clientId,
      redirect_uri: redirectUri,
      state: link,
      scope: kind === "server" ? SERVER_SCOPE : PERSON_SCOPE,
    });
    if (kind === "server") query.set("permissions", String(SERVER_PERMISSIONS));
    return `${DISCORD_AUTHORIZE}?${query}`;
  }

  function subjectKind(subject: string | null): Kind | null {
    if (subject === null) return null;
    return subject === "server" || subject === "person" ? subject : null;
  }

  function subjectOf(query: URLSearchParams): string | null {
    return query.get("subject") ?? query.get("kind");
  }

  async function openedLink(
    subject: string | null,
    code: string,
    browser: string,
  ): Promise<{ link: { link: string; company: string; language: string }; kind: Kind } | null> {
    const kind = subjectKind(subject);
    if (subject !== null && kind === null) return null;
    if (kind !== null) {
      const link = await o.store.openLink(CHANNELS[kind], code, browser);
      return link === null ? null : { link, kind };
    }
    const server = await o.store.openLink(CHANNELS.server, code, browser);
    if (server !== null) return { link: server, kind: "server" };
    const person = await o.store.openLink(CHANNELS.person, code, browser);
    return person === null ? null : { link: person, kind: "person" };
  }

  async function openedReturn(
    subject: string | null,
    state: string,
    browser: string,
  ): Promise<{
    link: { machine: string; language: string; name: string | null };
    kind: Kind;
  } | null> {
    const kind = subjectKind(subject);
    if (subject !== null && kind === null) return null;
    if (kind !== null) {
      const link = await o.store.openedLink(CHANNELS[kind], state, browser);
      return link === null ? null : { link, kind };
    }
    const server = await o.store.openedLink(CHANNELS.server, state, browser);
    if (server !== null) return { link: server, kind: "server" };
    const person = await o.store.openedLink(CHANNELS.person, state, browser);
    return person === null ? null : { link: person, kind: "person" };
  }

  async function opened(app: DiscordApp, query: URLSearchParams, cookie: string | null): Promise<Page> {
    const browser = cookie ?? randomBytes(32).toString("base64url");
    const code = query.get("code");
    const found = code ? await openedLink(subjectOf(query), code, browser) : null;
    if (found === null) return page(410, "it", [TEXTS.it.invalid, TEXTS.en.invalid]);
    const language = languageOf(found.link.language);
    const texts = TEXTS[language];
    const question =
      found.kind === "server" ? texts.serverQuestion(found.link.company) : texts.personQuestion(found.link.company);
    const ask = found.kind === "server" ? texts.serverAsk : texts.personAsk;
    return page(
      200,
      language,
      [question, ask],
      { href: consentUrl(app, found.link.link, found.kind), label: texts.go },
      browser,
    );
  }

  async function returnedServer(
    app: DiscordApp,
    link: { machine: string },
    state: string,
    browser: string,
    code: string,
    language: Language,
    texts: (typeof TEXTS)[Language],
    again: { href: string; label: string },
  ): Promise<Page> {
    let answer: Record<string, unknown>;
    try {
      answer = await exchange(app, code, redirectUri, baseUrl);
    } catch (error) {
      o.log.warn({ channel: "discord", code: codeOf(error) }, "discord server link failed");
      return page(502, language, [texts.failed], again);
    }
    const guild = isRecord(answer.guild) ? answer.guild : null;
    const workspace = guild === null ? null : text(guild.id);
    if (workspace === null) {
      o.log.warn({ channel: "discord", code: "no_guild" }, "discord did not grant a server");
      return page(502, language, [texts.failed], again);
    }
    const name = ((guild === null ? null : text(guild.name)) ?? workspace).slice(0, 128);

    const owner = await o.store.workspaceMachine(CHANNELS.server, workspace);
    if (owner !== null && owner !== link.machine) return page(409, language, [texts.taken]);

    const grant = { workspace, name };
    if ((await o.store.answerLink(CHANNELS.server, state, browser, name, grant)) === null) {
      return page(410, language, [texts.invalid]);
    }
    return page(200, language, [texts.serverLinked(name), texts.serverConfirm]);
  }

  async function returnedPerson(
    app: DiscordApp,
    link: { machine: string },
    state: string,
    browser: string,
    code: string,
    language: Language,
    texts: (typeof TEXTS)[Language],
    again: { href: string; label: string },
  ): Promise<Page> {
    let answer: Record<string, unknown>;
    try {
      answer = await exchange(app, code, redirectUri, baseUrl);
    } catch (error) {
      o.log.warn({ channel: "discord", code: codeOf(error) }, "discord person link failed");
      return page(502, language, [texts.failed], again);
    }
    const accessToken = text(answer.access_token);
    if (accessToken === null) {
      o.log.warn({ channel: "discord", code: "no_access_token" }, "discord did not grant an access token");
      return page(502, language, [texts.failed], again);
    }
    let me: Record<string, unknown>;
    try {
      me = await discordMe(baseUrl, accessToken);
    } catch (error) {
      o.log.warn({ channel: "discord", code: codeOf(error) }, "discord account lookup failed");
      await revoke(app, baseUrl, accessToken);
      return page(502, language, [texts.failed], again);
    }
    await revoke(app, baseUrl, accessToken);

    const user = text(me.id);
    const username = text(me.username);
    const displayName = (text(me.global_name) ?? username)?.slice(0, 128) ?? null;
    if (user === null || displayName === null) {
      o.log.warn({ channel: "discord", code: "no_account" }, "discord account has no name");
      return page(502, language, [texts.failed], again);
    }

    const guilds = await o.store.workspacesOf(link.machine, CHANNELS.server);
    if (guilds.length === 0) return page(409, language, [texts.noServer], again);

    let member = false;
    try {
      for (const guild of guilds) {
        if (await discordMember(baseUrl, app.token, guild, user)) {
          member = true;
          break;
        }
      }
    } catch (error) {
      o.log.warn({ channel: "discord", code: codeOf(error) }, "discord membership check failed");
      return page(502, language, [texts.failed], again);
    }
    if (!member) return page(409, language, [texts.join], again);

    const grant = { user, name: displayName };
    if ((await o.store.answerLink(CHANNELS.person, state, browser, displayName, grant)) === null) {
      return page(410, language, [texts.invalid]);
    }
    return page(200, language, [texts.personLinked(displayName), texts.personConfirm]);
  }

  async function returned(app: DiscordApp, query: URLSearchParams, browser: string | null): Promise<Page> {
    const state = query.get("state") ?? "";
    const found =
      browser !== null && LINK_PATTERN.test(state) ? await openedReturn(subjectOf(query), state, browser) : null;
    if (browser === null || found === null) {
      return page(403, "it", [TEXTS.it.otherBrowser, TEXTS.en.otherBrowser]);
    }
    const { link, kind } = found;
    const language = languageOf(link.language);
    const texts = TEXTS[language];
    const again = { href: consentUrl(app, state, kind), label: texts.again };
    const linkedText = kind === "server" ? texts.serverLinked : texts.personLinked;
    const confirmText = kind === "server" ? texts.serverConfirm : texts.personConfirm;
    if (link.name !== null) return page(200, language, [linkedText(link.name), confirmText]);
    if (query.has("error")) {
      await o.store.refuseLink(CHANNELS[kind], state, browser);
      const refusedText = kind === "server" ? texts.serverRefused : texts.personRefused;
      return page(200, language, [refusedText]);
    }
    const code = query.get("code") ?? "";
    if (kind === "server") {
      return await returnedServer(app, link, state, browser, code, language, texts, again);
    }
    return await returnedPerson(app, link, state, browser, code, language, texts, again);
  }

  return {
    async handle(pathname, query, cookies) {
      if (pathname !== DISCORD_LINK_PATH && pathname !== DISCORD_RETURN_PATH) return null;
      const app = o.app();
      if (app === null || o.publicUrl === null) return page(410, "it", [TEXTS.it.invalid, TEXTS.en.invalid]);
      const browser = COOKIE_PATTERN.exec(cookies ?? "")?.[1] ?? null;
      try {
        return pathname === DISCORD_LINK_PATH ? await opened(app, query, browser) : await returned(app, query, browser);
      } catch (error) {
        o.log.warn({ channel: "discord", code: codeOf(error) }, "discord link step failed");
        return page(503, "it", [TEXTS.it.failed, TEXTS.en.failed]);
      }
    },
  };
}
