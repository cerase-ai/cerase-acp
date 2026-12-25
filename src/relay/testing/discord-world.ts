// A false Discord on 127.0.0.1: the gateway address endpoint, the application
// and token endpoints, and a WebSocket server that counts identifies and
// resumes, checks heartbeats, keeps several sessions at once and replays what
// a resumed session missed.

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type RawData, WebSocket, WebSocketServer } from "ws";

export type DiscordFailure = number | "network" | { status: number; retry_after?: number; code?: number };

export interface DiscordStartLimit {
  total: number;
  remaining: number;
  reset_after: number;
  max_concurrency: number;
}

export interface DiscordApplication {
  id: string;
  name: string;
  flags: number;
  botUsername: string | null;
}

export interface DiscordWorldOptions {
  token?: string;
  clientId?: string;
  clientSecret?: string;
  application?: Partial<DiscordApplication>;
  heartbeatIntervalMs?: number;
  startLimit?: Partial<DiscordStartLimit>;
  cleanups?: Array<() => unknown>;
}

interface StoredEvent {
  seq: number;
  t: string;
  d: Record<string, unknown>;
}

interface Session {
  id: string;
  seq: number;
  events: StoredEvent[];
  conn: Conn | null;
}

interface Conn {
  ws: WebSocket;
  session: Session | null;
  open: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

function sendJson(ws: WebSocket, frame: Record<string, unknown>): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(frame));
}

export async function discordWorld(options: DiscordWorldOptions = {}) {
  let token = options.token ?? "test-bot-token";
  const clientId = options.clientId ?? "123456789012345678";
  const clientSecret = options.clientSecret ?? "test-client-secret-1234567890";
  let application: DiscordApplication = {
    id: options.application?.id ?? clientId,
    name: options.application?.name ?? "Cerase",
    flags: options.application?.flags ?? 1 << 18,
    botUsername: options.application?.botUsername === undefined ? "cerase_bot" : options.application.botUsername,
  };
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 50;
  let startLimit: DiscordStartLimit = {
    total: 1000,
    remaining: 1000,
    reset_after: 1000,
    max_concurrency: 1,
    ...options.startLimit,
  };
  const botFailures: DiscordFailure[] = [];
  const applicationFailures: DiscordFailure[] = [];
  const tokenFailures: DiscordFailure[] = [];
  const revokeFailures: DiscordFailure[] = [];
  const userFailures: DiscordFailure[] = [];
  const memberFailures: DiscordFailure[] = [];
  const createChannelFailures: DiscordFailure[] = [];
  const createWebhookFailures: DiscordFailure[] = [];
  const deleteChannelFailures: DiscordFailure[] = [];
  const deleteWebhookFailures: DiscordFailure[] = [];
  const getWebhookFailures: DiscordFailure[] = [];
  const channelGetFailures: DiscordFailure[] = [];
  const messageFailures: DiscordFailure[] = [];
  const patchChannelFailures: DiscordFailure[] = [];
  const leaveGuildFailures: DiscordFailure[] = [];
  const applicationRequests: Array<{ url: string; authorization: string | undefined }> = [];
  const tokenRequests: Array<{
    url: string;
    authorization: string | undefined;
    contentType: string | undefined;
    body: string;
  }> = [];
  const active: Conn[] = [];
  const sessions = new Map<string, Session>();
  const closeCodes: number[] = [];
  const botRequests: Array<{ url: string; authorization: string | undefined }> = [];
  const revokeRequests: Array<{
    url: string;
    authorization: string | undefined;
    contentType: string | undefined;
    body: string;
  }> = [];
  const userRequests: Array<{ url: string; authorization: string | undefined }> = [];
  const memberRequests: Array<{ guild: string; user: string; authorization: string | undefined }> = [];
  const channelRequests: Array<{
    guild: string;
    body: Record<string, unknown>;
    authorization: string | undefined;
  }> = [];
  const webhookRequests: Array<{
    channel: string;
    body: Record<string, unknown>;
    authorization: string | undefined;
  }> = [];
  const deleteChannelRequests: Array<{ channel: string; authorization: string | undefined }> = [];
  const deleteWebhookRequests: Array<{ webhook: string; authorization: string | undefined }> = [];
  const webhookGetRequests: Array<{ webhook: string; authorization: string | undefined }> = [];
  const patchChannelRequests: Array<{
    channel: string;
    body: Record<string, unknown>;
    authorization: string | undefined;
  }> = [];
  const channelGetRequests: Array<{ channel: string; authorization: string | undefined }> = [];
  const messageRequests: Array<{
    channel: string;
    after: string | null;
    limit: string | null;
    authorization: string | undefined;
  }> = [];
  const leaveRequests: Array<{ guild: string; authorization: string | undefined }> = [];
  const accessTokens: string[] = [];
  const leftGuilds: string[] = [];
  const grants = new Map<
    string,
    {
      scope: string;
      guild?: { id: string; name: string };
      user?: { id: string; username: string; global_name: string | null };
      accessToken: string;
    }
  >();
  const userTokens = new Map<string, { id: string; username: string; global_name: string | null }>();
  const revokedTokens = new Set<string>();
  const guilds = new Map<string, { id: string; name: string }>();
  const members = new Map<string, Set<string>>();
  const channels = new Map<
    string,
    {
      id: string;
      name: string;
      guild: string;
      type: number;
      permission_overwrites: unknown[];
      last_message_id: string | null;
    }
  >();
  const webhooks = new Map<string, { id: string; token: string; name: string; channel: string }>();
  const messages = new Map<string, Array<Record<string, unknown>>>();
  const identifyPayloads: Array<Record<string, unknown>> = [];
  const heartbeats: Array<{ d: unknown }> = [];
  let identifies = 0;
  let resumes = 0;
  let botCalls = 0;
  let connections = 0;
  let heartbeatMismatches = 0;
  let ackHeartbeats = true;
  let helloEnabled = true;
  let failResumeCount = 0;
  let sessionCounter = 0;
  let grantCounter = 0;
  let channelCounter = 0;
  let webhookCounter = 0;
  let port = 0;
  let closed = false;

  const url = () => `ws://127.0.0.1:${port}/gateway`;
  const resumeUrl = () => `ws://127.0.0.1:${port}/resume`;

  function removeActive(conn: Conn): void {
    const index = active.indexOf(conn);
    if (index >= 0) active.splice(index, 1);
  }

  function handleMessage(conn: Conn, data: RawData): void {
    let frame: unknown;
    try {
      frame = JSON.parse(rawToString(data));
    } catch {
      return;
    }
    if (!isRecord(frame) || typeof frame.op !== "number") return;
    const op = frame.op;
    const d = frame.d;
    if (op === 1) {
      heartbeats.push({ d });
      if (conn.session && d !== conn.session.seq) heartbeatMismatches += 1;
      if (ackHeartbeats) sendJson(conn.ws, { op: 11 });
      return;
    }
    if (op === 2) {
      if (!isRecord(d) || d.token !== token) {
        conn.ws.close(4004);
        return;
      }
      identifies += 1;
      identifyPayloads.push(d);
      if (startLimit.remaining > 0) startLimit = { ...startLimit, remaining: startLimit.remaining - 1 };
      sessionCounter += 1;
      const session: Session = { id: `session-${sessionCounter}`, seq: 1, events: [], conn };
      sessions.set(session.id, session);
      conn.session = session;
      sendJson(conn.ws, {
        op: 0,
        s: 1,
        t: "READY",
        d: { session_id: session.id, resume_gateway_url: resumeUrl() },
      });
      for (const guild of guilds.values()) {
        session.seq += 1;
        sendJson(conn.ws, {
          op: 0,
          s: session.seq,
          t: "GUILD_CREATE",
          d: {
            id: guild.id,
            channels: [...channels.values()]
              .filter((channel) => channel.guild === guild.id)
              .map((channel) => ({
                id: channel.id,
                name: channel.name,
                type: channel.type,
                last_message_id: channel.last_message_id,
              })),
          },
        });
      }
      return;
    }
    if (op === 6) {
      resumes += 1;
      if (!isRecord(d) || d.token !== token) {
        conn.ws.close(4004);
        return;
      }
      const id = typeof d.session_id === "string" ? d.session_id : null;
      const session = id ? sessions.get(id) : undefined;
      if (!session) {
        sendJson(conn.ws, { op: 9, d: false });
        return;
      }
      if (failResumeCount > 0) {
        failResumeCount -= 1;
        conn.ws.terminate();
        return;
      }
      conn.session = session;
      session.conn = conn;
      const from = typeof d.seq === "number" ? d.seq : 0;
      for (const event of session.events) {
        if (event.seq > from) sendJson(conn.ws, { op: 0, s: event.seq, t: event.t, d: event.d });
      }
      sendJson(conn.ws, { op: 0, s: session.seq, t: "RESUMED", d: {} });
    }
  }

  async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  }

  function sendFailure(
    failure: DiscordFailure | undefined,
    request: IncomingMessage,
    response: ServerResponse,
  ): boolean {
    if (failure === undefined) return false;
    if (failure === "network") {
      request.socket.destroy();
      return true;
    }
    const status = typeof failure === "number" ? failure : failure.status;
    const retry = typeof failure === "object" ? failure.retry_after : undefined;
    const code = typeof failure === "object" ? failure.code : undefined;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        message: "error",
        ...(retry === undefined ? {} : { retry_after: retry }),
        ...(code === undefined ? {} : { code }),
      }),
    );
    return true;
  }

  function addGuild(guild: { id: string; name: string }): void {
    guilds.set(guild.id, { ...guild });
  }

  function addChannel(guildId: string, over: { id?: string; name?: string } = {}) {
    if (!guilds.has(guildId)) addGuild({ id: guildId, name: guildId });
    channelCounter += 1;
    const id = over.id ?? String(900000000000000000n + BigInt(channelCounter));
    const channel = {
      id,
      name: over.name ?? `channel-${channelCounter}`,
      guild: guildId,
      type: 0,
      permission_overwrites: [] as unknown[],
      last_message_id: null as string | null,
    };
    channels.set(id, channel);
    return channel;
  }

  function postMessage(
    channelId: string,
    message: {
      id: string;
      content?: string;
      author?: Record<string, unknown>;
      webhook_id?: string;
      type?: number;
      attachments?: unknown[];
    },
  ): Record<string, unknown> {
    const channel = channels.get(channelId);
    const full: Record<string, unknown> = {
      id: message.id,
      channel_id: channelId,
      content: message.content ?? "",
      author: message.author ?? { id: "200000000000000001", username: "ada_prova", bot: false },
      ...(message.webhook_id === undefined ? {} : { webhook_id: message.webhook_id }),
      ...(message.type === undefined ? {} : { type: message.type }),
      ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
    };
    const list = messages.get(channelId) ?? [];
    list.push(full);
    messages.set(channelId, list);
    if (channel && (channel.last_message_id === null || BigInt(message.id) > BigInt(channel.last_message_id))) {
      channel.last_message_id = message.id;
    }
    return full;
  }

  function addMember(guildId: string, userId: string): void {
    if (!guilds.has(guildId)) addGuild({ id: guildId, name: guildId });
    const set = members.get(guildId) ?? new Set<string>();
    set.add(userId);
    members.set(guildId, set);
  }

  function agreeGuild(
    guild: { id: string; name: string } | null,
    over: { scope?: string; access_token?: string } = {},
  ): string {
    const code = randomBytes(8).toString("hex");
    grantCounter += 1;
    const accessToken = over.access_token ?? `server-access-token-${grantCounter}`;
    grants.set(code, {
      scope: over.scope ?? "bot identify",
      ...(guild === null ? {} : { guild: { ...guild } }),
      accessToken,
    });
    if (guild !== null) addGuild(guild);
    accessTokens.push(accessToken);
    return code;
  }

  function agreePerson(
    user: { id: string; username: string; global_name?: string | null } = {
      id: "200000000000000001",
      username: "ada_prova",
      global_name: "Ada Prova",
    },
    over: { scope?: string; access_token?: string } = {},
  ): string {
    const code = randomBytes(8).toString("hex");
    grantCounter += 1;
    const accessToken = over.access_token ?? `user-access-token-${grantCounter}`;
    const actual = { id: user.id, username: user.username, global_name: user.global_name ?? null };
    grants.set(code, { scope: over.scope ?? "identify", user: actual, accessToken });
    userTokens.set(accessToken, actual);
    accessTokens.push(accessToken);
    return code;
  }

  async function handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (request.method === "GET" && pathname.endsWith("/gateway/bot")) {
      botCalls += 1;
      botRequests.push({
        url: request.url ?? "",
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(botFailures.shift(), request, response)) return;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ url: url(), shards: 1, session_start_limit: startLimit }));
      return;
    }
    if (request.method === "GET" && pathname.endsWith("/applications/@me")) {
      applicationRequests.push({
        url: request.url ?? "",
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(applicationFailures.shift(), request, response)) return;
      if (request.headers.authorization !== `Bot ${token}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "401: Unauthorized" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: application.id,
          name: application.name,
          flags: application.flags,
          ...(application.botUsername !== null ? { bot: { id: "1", username: application.botUsername } } : {}),
        }),
      );
      return;
    }
    if (request.method === "POST" && pathname.endsWith("/oauth2/token/revoke")) {
      const body = await readBody(request);
      revokeRequests.push({
        url: request.url ?? "",
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
        contentType: typeof request.headers["content-type"] === "string" ? request.headers["content-type"] : undefined,
        body,
      });
      if (sendFailure(revokeFailures.shift(), request, response)) return;
      const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
      if (request.headers.authorization !== `Basic ${basic}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_client" }));
        return;
      }
      const tokenToRevoke = new URLSearchParams(body).get("token");
      if (tokenToRevoke) revokedTokens.add(tokenToRevoke);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({}));
      return;
    }
    if (request.method === "POST" && pathname.endsWith("/oauth2/token")) {
      const body = await readBody(request);
      tokenRequests.push({
        url: request.url ?? "",
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
        contentType: typeof request.headers["content-type"] === "string" ? request.headers["content-type"] : undefined,
        body,
      });
      if (sendFailure(tokenFailures.shift(), request, response)) return;
      const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
      if (request.headers.authorization !== `Basic ${basic}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_client" }));
        return;
      }
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "authorization_code") {
        const redirectUri = form.get("redirect_uri") ?? "";
        const grant = redirectUri.length > 0 ? grants.get(form.get("code") ?? "") : undefined;
        if (!grant) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        grants.delete(form.get("code") ?? "");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            access_token: grant.accessToken,
            token_type: "Bearer",
            expires_in: 3600,
            scope: grant.scope,
            ...(grant.guild === undefined ? {} : { guild: grant.guild }),
          }),
        );
        return;
      }
      if (form.get("grant_type") !== "client_credentials" || form.get("scope") !== "identify") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_request" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          access_token: "test-access-token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "identify",
        }),
      );
      return;
    }
    if (request.method === "GET" && pathname.endsWith("/users/@me")) {
      userRequests.push({
        url: request.url ?? "",
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(userFailures.shift(), request, response)) return;
      const authorization = typeof request.headers.authorization === "string" ? request.headers.authorization : "";
      const accessToken = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
      const user = accessToken.length > 0 && !revokedTokens.has(accessToken) ? userTokens.get(accessToken) : undefined;
      if (!user) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "401: Unauthorized" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: user.id, username: user.username, global_name: user.global_name }));
      return;
    }
    const leaveMatch = /\/users\/@me\/guilds\/([^/]+)$/.exec(pathname);
    if (request.method === "DELETE" && leaveMatch) {
      const guild = decodeURIComponent(leaveMatch[1]!);
      leaveRequests.push({
        guild,
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(leaveGuildFailures.shift(), request, response)) return;
      if (request.headers.authorization !== `Bot ${token}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "401: Unauthorized" }));
        return;
      }
      guilds.delete(guild);
      leftGuilds.push(guild);
      response.writeHead(204);
      response.end();
      return;
    }
    const memberMatch = /\/guilds\/([^/]+)\/members\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && memberMatch) {
      const guild = decodeURIComponent(memberMatch[1]!);
      const user = decodeURIComponent(memberMatch[2]!);
      memberRequests.push({
        guild,
        user,
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(memberFailures.shift(), request, response)) return;
      if (request.headers.authorization !== `Bot ${token}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "401: Unauthorized" }));
        return;
      }
      const found = members.get(guild)?.has(user) ?? false;
      if (!found) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "Unknown Member" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ user: { id: user }, roles: [] }));
      return;
    }
    const channelsMatch = /\/guilds\/([^/]+)\/channels$/.exec(pathname);
    if (request.method === "POST" && channelsMatch) {
      const guild = decodeURIComponent(channelsMatch[1]!);
      const raw = await readBody(request);
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) body = parsed;
      } catch {
        body = {};
      }
      channelRequests.push({
        guild,
        body,
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(createChannelFailures.shift(), request, response)) return;
      if (request.headers.authorization !== `Bot ${token}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "401: Unauthorized" }));
        return;
      }
      if (!guilds.has(guild)) addGuild({ id: guild, name: guild });
      channelCounter += 1;
      const id = String(900000000000000000n + BigInt(channelCounter));
      const name = typeof body.name === "string" ? body.name : "";
      const type = typeof body.type === "number" ? body.type : 0;
      const permission_overwrites = Array.isArray(body.permission_overwrites) ? body.permission_overwrites : [];
      channels.set(id, {
        id,
        name,
        guild,
        type,
        permission_overwrites,
        last_message_id: null,
      });
      response.writeHead(201, { "content-type": "application/json" });
      response.end(JSON.stringify({ id, name, type, guild_id: guild, permission_overwrites }));
      return;
    }
    const messagesMatch = /\/channels\/([^/]+)\/messages$/.exec(pathname);
    if (request.method === "GET" && messagesMatch) {
      const channel = decodeURIComponent(messagesMatch[1]!);
      const query = new URL(request.url ?? "/", "http://127.0.0.1").searchParams;
      const after = query.get("after");
      const limit = query.get("limit");
      messageRequests.push({
        channel,
        after,
        limit,
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(messageFailures.shift(), request, response)) return;
      if (request.headers.authorization !== `Bot ${token}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "401: Unauthorized" }));
        return;
      }
      if (!channels.has(channel)) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "Unknown Channel" }));
        return;
      }
      const cursor = after === null ? 0n : BigInt(after);
      const max = limit === null ? 100 : Math.max(1, Math.min(100, Number(limit)));
      const selected = [...(messages.get(channel) ?? [])]
        .filter((item) => BigInt(String(item.id)) > cursor)
        .sort((left, right) => (BigInt(String(left.id)) < BigInt(String(right.id)) ? -1 : 1))
        .slice(0, max)
        .reverse();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(selected));
      return;
    }
    const webhooksMatch = /\/channels\/([^/]+)\/webhooks$/.exec(pathname);
    if (request.method === "POST" && webhooksMatch) {
      const channel = decodeURIComponent(webhooksMatch[1]!);
      const raw = await readBody(request);
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) body = parsed;
      } catch {
        body = {};
      }
      webhookRequests.push({
        channel,
        body,
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(createWebhookFailures.shift(), request, response)) return;
      if (request.headers.authorization !== `Bot ${token}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "401: Unauthorized" }));
        return;
      }
      if (!channels.has(channel)) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "Unknown Channel" }));
        return;
      }
      const name = typeof body.name === "string" ? body.name : "";
      if (/discord|clyde/i.test(name)) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "Invalid Webhook Name" }));
        return;
      }
      webhookCounter += 1;
      const id = String(910000000000000000n + BigInt(webhookCounter));
      const webhookToken = `webhook-token-${webhookCounter}`;
      webhooks.set(id, { id, token: webhookToken, name, channel });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id, token: webhookToken, name, channel_id: channel }));
      return;
    }
    const webhookMatch = /\/webhooks\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && webhookMatch) {
      const webhook = decodeURIComponent(webhookMatch[1]!);
      webhookGetRequests.push({
        webhook,
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(getWebhookFailures.shift(), request, response)) return;
      if (request.headers.authorization !== `Bot ${token}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "401: Unauthorized" }));
        return;
      }
      const found = webhooks.get(webhook);
      if (!found) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "Unknown Webhook" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: found.id, channel_id: found.channel, name: found.name }));
      return;
    }
    if (request.method === "DELETE" && webhookMatch) {
      const webhook = decodeURIComponent(webhookMatch[1]!);
      deleteWebhookRequests.push({
        webhook,
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(deleteWebhookFailures.shift(), request, response)) return;
      if (request.headers.authorization !== `Bot ${token}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "401: Unauthorized" }));
        return;
      }
      if (!webhooks.has(webhook)) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "Unknown Webhook" }));
        return;
      }
      webhooks.delete(webhook);
      response.writeHead(204);
      response.end();
      return;
    }
    const channelMatch = /\/channels\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && channelMatch) {
      const channel = decodeURIComponent(channelMatch[1]!);
      channelGetRequests.push({
        channel,
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(channelGetFailures.shift(), request, response)) return;
      if (request.headers.authorization !== `Bot ${token}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "401: Unauthorized" }));
        return;
      }
      const found = channels.get(channel);
      if (!found) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "Unknown Channel" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: found.id,
          name: found.name,
          type: found.type,
          guild_id: found.guild,
          last_message_id: found.last_message_id,
        }),
      );
      return;
    }
    if (request.method === "PATCH" && channelMatch) {
      const channel = decodeURIComponent(channelMatch[1]!);
      const raw = await readBody(request);
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) body = parsed;
      } catch {
        body = {};
      }
      patchChannelRequests.push({
        channel,
        body,
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(patchChannelFailures.shift(), request, response)) return;
      if (request.headers.authorization !== `Bot ${token}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "401: Unauthorized" }));
        return;
      }
      const found = channels.get(channel);
      if (!found) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "Unknown Channel" }));
        return;
      }
      if (typeof body.name === "string") found.name = body.name;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: found.id,
          name: found.name,
          type: found.type,
          guild_id: found.guild,
          last_message_id: found.last_message_id,
        }),
      );
      return;
    }
    if (request.method === "DELETE" && channelMatch) {
      const channel = decodeURIComponent(channelMatch[1]!);
      deleteChannelRequests.push({
        channel,
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      if (sendFailure(deleteChannelFailures.shift(), request, response)) return;
      if (request.headers.authorization !== `Bot ${token}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "401: Unauthorized" }));
        return;
      }
      if (!channels.has(channel)) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "Unknown Channel" }));
        return;
      }
      channels.delete(channel);
      for (const [id, webhook] of webhooks) {
        if (webhook.channel === channel) webhooks.delete(id);
      }
      response.writeHead(204);
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  }

  const server = createServer((request, response) => {
    void handleHttp(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      if (!response.writableEnded) response.end();
    });
  });

  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    connections += 1;
    const conn: Conn = { ws, session: null, open: true };
    active.push(conn);
    if (helloEnabled) sendJson(ws, { op: 10, d: { heartbeat_interval: heartbeatIntervalMs } });
    ws.on("message", (data) => {
      handleMessage(conn, data);
    });
    ws.on("close", (code) => {
      closeCodes.push(code);
      conn.open = false;
      removeActive(conn);
      if (conn.session && conn.session.conn === conn) conn.session.conn = null;
    });
    ws.on("error", () => {
      // The test world has no use for transport errors.
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;

  function setStartLimit(limit: Partial<DiscordStartLimit>): void {
    startLimit = { ...startLimit, ...limit };
  }

  function failNextBot(failure: DiscordFailure): void {
    botFailures.push(failure);
  }

  function failNextRevoke(failure: DiscordFailure): void {
    revokeFailures.push(failure);
  }

  function failNextUser(failure: DiscordFailure): void {
    userFailures.push(failure);
  }

  function failNextMember(failure: DiscordFailure): void {
    memberFailures.push(failure);
  }

  function failNextCreateChannel(failure: DiscordFailure): void {
    createChannelFailures.push(failure);
  }

  function failNextCreateWebhook(failure: DiscordFailure): void {
    createWebhookFailures.push(failure);
  }

  function failNextDeleteChannel(failure: DiscordFailure): void {
    deleteChannelFailures.push(failure);
  }

  function failNextDeleteWebhook(failure: DiscordFailure): void {
    deleteWebhookFailures.push(failure);
  }

  function failNextGetWebhook(failure: DiscordFailure): void {
    getWebhookFailures.push(failure);
  }

  function failNextChannelGet(failure: DiscordFailure): void {
    channelGetFailures.push(failure);
  }

  function failNextMessages(failure: DiscordFailure): void {
    messageFailures.push(failure);
  }

  function failNextPatchChannel(failure: DiscordFailure): void {
    patchChannelFailures.push(failure);
  }

  function failNextLeaveGuild(failure: DiscordFailure): void {
    leaveGuildFailures.push(failure);
  }

  function failResumes(count: number): void {
    failResumeCount = count;
  }

  function sendDispatch(type: string, data: Record<string, unknown>): void {
    for (const session of sessions.values()) {
      session.seq += 1;
      const event: StoredEvent = { seq: session.seq, t: type, d: data };
      session.events.push(event);
      if (session.conn) sendJson(session.conn.ws, { op: 0, s: event.seq, t: event.t, d: event.d });
    }
  }

  function targets(index?: number): Conn[] {
    if (index === undefined) return [...active];
    const conn = active[index];
    return conn ? [conn] : [];
  }

  function sendOp(op: number, d?: unknown, index?: number): void {
    for (const conn of targets(index)) sendJson(conn.ws, { op, d });
  }

  function sendRaw(raw: string, index?: number): void {
    for (const conn of targets(index)) {
      if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(raw);
    }
  }

  function cut(index = 0, code?: number): void {
    const conn = active[index];
    if (!conn) return;
    removeActive(conn);
    if (conn.session && conn.session.conn === conn) conn.session.conn = null;
    if (code === undefined) {
      conn.ws.terminate();
      return;
    }
    conn.ws.close(code);
  }

  function stopAckingHeartbeats(): void {
    ackHeartbeats = false;
  }

  function startAckingHeartbeats(): void {
    ackHeartbeats = true;
  }

  function setHello(enabled: boolean): void {
    helloEnabled = enabled;
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    for (const conn of [...active]) {
      try {
        conn.ws.terminate();
      } catch {
        // The socket is already gone.
      }
    }
    active.length = 0;
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  if (options.cleanups) options.cleanups.push(() => close());

  return {
    get token() {
      return token;
    },
    setToken(next: string): void {
      token = next;
    },
    get clientId() {
      return clientId;
    },
    get clientSecret() {
      return clientSecret;
    },
    get application() {
      return { ...application };
    },
    setApplication(next: Partial<DiscordApplication>): void {
      application = { ...application, ...next };
    },
    failNextApplication(failure: DiscordFailure): void {
      applicationFailures.push(failure);
    },
    failNextToken(failure: DiscordFailure): void {
      tokenFailures.push(failure);
    },
    applicationRequests,
    tokenRequests,
    revokeRequests,
    userRequests,
    memberRequests,
    channelRequests,
    webhookRequests,
    deleteChannelRequests,
    deleteWebhookRequests,
    webhookGetRequests,
    patchChannelRequests,
    channelGetRequests,
    messageRequests,
    leaveRequests,
    accessTokens,
    leftGuilds,
    guilds,
    members,
    channels,
    webhooks,
    messages,
    agreeGuild,
    agreeServer: agreeGuild,
    agreedGuild: agreeGuild,
    agreed: agreeGuild,
    agreePerson,
    agreedPerson: agreePerson,
    addGuild,
    addChannel,
    postMessage,
    addMember,
    join: addMember,
    failNextRevoke,
    failNextUser,
    failNextMember,
    failNextCreateChannel,
    failNextCreateWebhook,
    failNextDeleteChannel,
    failNextDeleteWebhook,
    failNextGetWebhook,
    failNextChannelGet,
    failNextMessages,
    failNextPatchChannel,
    failNextLeaveGuild,
    get apiBase() {
      return `http://127.0.0.1:${port}`;
    },
    get url() {
      return url();
    },
    get resumeUrl() {
      return resumeUrl();
    },
    get identifies() {
      return identifies;
    },
    get resumes() {
      return resumes;
    },
    get botCalls() {
      return botCalls;
    },
    get connections() {
      return connections;
    },
    get openConnections() {
      return active.length;
    },
    get heartbeatMismatches() {
      return heartbeatMismatches;
    },
    get sessionCount() {
      return sessions.size;
    },
    closeCodes,
    botRequests,
    identifyPayloads,
    heartbeats,
    setStartLimit,
    failNextBot,
    failResumes,
    sendDispatch,
    sendOp,
    sendRaw,
    cut,
    stopAckingHeartbeats,
    startAckingHeartbeats,
    setHello,
    close,
  };
}

export type World = Awaited<ReturnType<typeof discordWorld>>;
