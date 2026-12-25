// A false Discord on 127.0.0.1: the gateway address endpoint, the application
// and token endpoints, and a WebSocket server that counts identifies and
// resumes, checks heartbeats, keeps several sessions at once and replays what
// a resumed session missed.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type RawData, WebSocket, WebSocketServer } from "ws";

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
  const botFailures: Array<number | "network"> = [];
  const applicationFailures: Array<number | "network"> = [];
  const tokenFailures: Array<number | "network"> = [];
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

  async function handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (request.method === "GET" && pathname.endsWith("/gateway/bot")) {
      botCalls += 1;
      botRequests.push({
        url: request.url ?? "",
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      const failure = botFailures.shift();
      if (failure === "network") {
        request.socket.destroy();
        return;
      }
      if (typeof failure === "number") {
        response.writeHead(failure, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "error" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ url: url(), shards: 1, session_start_limit: startLimit }));
      return;
    }
    if (request.method === "GET" && pathname.endsWith("/applications/@me")) {
      applicationRequests.push({
        url: request.url ?? "",
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      });
      const failure = applicationFailures.shift();
      if (failure === "network") {
        request.socket.destroy();
        return;
      }
      if (typeof failure === "number") {
        response.writeHead(failure, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "error" }));
        return;
      }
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
    if (request.method === "POST" && pathname.endsWith("/oauth2/token")) {
      const body = await readBody(request);
      tokenRequests.push({
        url: request.url ?? "",
        authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
        contentType: typeof request.headers["content-type"] === "string" ? request.headers["content-type"] : undefined,
        body,
      });
      const failure = tokenFailures.shift();
      if (failure === "network") {
        request.socket.destroy();
        return;
      }
      if (typeof failure === "number") {
        response.writeHead(failure, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "error" }));
        return;
      }
      const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
      if (request.headers.authorization !== `Basic ${basic}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "invalid_client" }));
        return;
      }
      const form = new URLSearchParams(body);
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

  function failNextBot(status: number | "network"): void {
    botFailures.push(status);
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
    failNextApplication(status: number | "network"): void {
      applicationFailures.push(status);
    },
    failNextToken(status: number | "network"): void {
      tokenFailures.push(status);
    },
    applicationRequests,
    tokenRequests,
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
