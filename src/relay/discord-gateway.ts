// The relay's Discord gateway session: connects, identifies, keeps the
// connection alive, resumes after a cut and never identifies more than the
// daily cap. Every dispatch goes to the callback.

import type { Logger } from "pino";
import { WebSocket } from "ws";
import { makeLogger } from "../logger.js";

const DEFAULT_API_BASE = "https://discord.com/api/v10";
const DEFAULT_IDENTIFY_CAP = 200;
const DEFAULT_BACKOFF_FIRST_MS = 1000;
const DEFAULT_BACKOFF_MAX_MS = 60_000;
const BOT_TIMEOUT_MS = 10_000;
const HELLO_TIMEOUT_MS = 15_000;
const CAP_LOOK_AGAIN_MS = 15 * 60 * 1000;
const MISSED_CLOCK_SLACK_MS = 60_000;

const REFUSED_CLOSE_CODES: Record<number, string> = {
  4004: "Discord closed the connection with code 4004: the bot token was refused.",
  4010: "Discord closed the connection with code 4010: the shard is invalid.",
  4011: "Discord closed the connection with code 4011: sharding is required.",
  4012: "Discord closed the connection with code 4012: the gateway API version is invalid.",
  4013: "Discord closed the connection with code 4013: the gateway intents are invalid.",
  4014: "Discord closed the connection with code 4014: the gateway intents are not allowed.",
};

export type DiscordGatewayStatus = "connecting" | "ready" | "waiting" | "capped" | "refused" | "stopped";

export interface DiscordGatewayState {
  status: DiscordGatewayStatus;
  reason: string | null;
  identifiesToday: number | null;
}

export interface DiscordGatewayOptions {
  token: string;
  intents: number;
  onDispatch: (type: string, data: Record<string, unknown>) => void;
  apiBase?: string;
  fetch?: typeof fetch;
  identifyCap?: number;
  backoffMs?: { first: number; max: number };
  random?: () => number;
  log?: Logger;
}

interface GatewaySession {
  id: string;
  resumeUrl: string;
}

interface SessionStartLimit {
  total: number;
  remaining: number;
  reset_after: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function unref(timer: NodeJS.Timeout): NodeJS.Timeout {
  timer.unref();
  return timer;
}

function parseStartLimit(value: unknown): SessionStartLimit | null {
  if (!isRecord(value)) return null;
  const { total, remaining, reset_after } = value;
  if (typeof total !== "number" || typeof remaining !== "number" || typeof reset_after !== "number") return null;
  return { total, remaining, reset_after };
}

class DiscordGateway {
  private readonly token: string;
  private readonly intents: number;
  private readonly onDispatch: (type: string, data: Record<string, unknown>) => void;
  private readonly apiBase: string;
  private readonly fetcher: typeof fetch;
  private readonly identifyCap: number;
  private readonly backoff: { first: number; max: number };
  private readonly random: () => number;
  private readonly log: Logger;

  private status: DiscordGatewayStatus = "stopped";
  private reason: string | null = null;
  private identifiesToday: number | null = null;
  private started = false;
  private stopped = false;
  private cappedWarned = false;

  private ws?: WebSocket;
  private connectionMode: "identify" | "resume" = "identify";
  private resumedOnConnection = false;
  private helloReceived = false;
  private seq: number | null = null;
  private session?: GatewaySession;
  private resumeAttempts = 0;
  private attempt = 0;
  private awaitingAck = false;
  private heartbeatInterval = 0;
  private pendingAction?: "resume-now" | "invalid-new";
  private readonly createdAt: number;
  private lastReceivedAt: number | null = null;
  private readyOnce = false;
  private missedBase: number | null;

  private helloTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private capTimer?: NodeJS.Timeout;
  private closeTimer?: NodeJS.Timeout;
  private fetchTimer?: NodeJS.Timeout;
  private fetchController?: AbortController;
  private stopPromise?: Promise<void>;

  constructor(o: DiscordGatewayOptions) {
    this.token = o.token;
    this.intents = o.intents;
    this.onDispatch = o.onDispatch;
    this.apiBase = o.apiBase ?? DEFAULT_API_BASE;
    this.fetcher = o.fetch ?? fetch;
    this.identifyCap = o.identifyCap ?? DEFAULT_IDENTIFY_CAP;
    const first = o.backoffMs?.first ?? DEFAULT_BACKOFF_FIRST_MS;
    const max = o.backoffMs?.max ?? DEFAULT_BACKOFF_MAX_MS;
    this.backoff = { first, max: Math.max(first, max) };
    this.random = o.random ?? Math.random;
    this.log = o.log ?? makeLogger("cerase-acp.relay.discord-gateway");
    this.createdAt = Date.now();
    this.missedBase = this.createdAt;
  }

  private inactive(): boolean {
    return this.stopped || this.status === "refused";
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.status = "connecting";
    this.reason = null;
    void this.startNewSession();
  }

  state(): DiscordGatewayState {
    return { status: this.status, reason: this.reason, identifiesToday: this.identifiesToday };
  }

  /** The previous session's last received time after a new identify, or null when nothing was missed. */
  missedSince(): number | null {
    return this.missedBase === null ? null : this.missedBase - MISSED_CLOCK_SLACK_MS;
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    this.status = "stopped";
    this.reason = null;
    this.fetchController?.abort();
    this.fetchController = undefined;
    this.clearAllTimers();
    const ws = this.ws;
    this.ws = undefined;
    this.pendingAction = undefined;
    this.stopPromise = new Promise<void>((resolve) => {
      if (!ws) {
        resolve();
        return;
      }
      let done = false;
      let fallback: NodeJS.Timeout | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        if (fallback) clearTimeout(fallback);
        resolve();
      };
      ws.once("close", finish);
      ws.once("error", finish);
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.close(1000);
        } catch {
          try {
            ws.terminate();
          } catch {
            // The socket is already gone.
          }
          finish();
          return;
        }
        fallback = unref(
          setTimeout(() => {
            try {
              ws.terminate();
            } catch {
              // The socket is already gone.
            }
            finish();
          }, 1000),
        );
      } else {
        try {
          ws.terminate();
        } catch {
          // The socket is already gone.
        }
        finish();
      }
    });
    return this.stopPromise;
  }

  private async startNewSession(): Promise<void> {
    if (this.inactive()) return;
    this.clearRetryTimer();
    this.status = "connecting";
    this.reason = null;
    await this.fetchGateway();
  }

  private async fetchGateway(): Promise<void> {
    if (this.inactive()) return;
    const controller = new AbortController();
    this.fetchController = controller;
    this.fetchTimer = unref(setTimeout(() => controller.abort(), BOT_TIMEOUT_MS));
    try {
      let response: Response;
      try {
        response = await this.fetcher(`${this.apiBase.replace(/\/$/, "")}/gateway/bot`, {
          method: "GET",
          headers: { Authorization: `Bot ${this.token}` },
          signal: controller.signal,
        });
      } catch (error) {
        if (this.inactive()) return;
        this.log.warn({ error: errorName(error) }, "discord gateway could not read the gateway address");
        this.scheduleBackoff(() => {
          void this.startNewSession();
        });
        return;
      }
      if (this.inactive()) return;
      if (response.status === 401) {
        this.refuse("Discord refused the bot token (HTTP 401).");
        return;
      }
      if (!response.ok) {
        this.log.warn(
          { status: response.status },
          "discord gateway answered the gateway address request with an error",
        );
        this.scheduleBackoff(() => {
          void this.startNewSession();
        });
        return;
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        if (this.inactive()) return;
        this.log.warn({ error: errorName(error) }, "discord gateway could not read the gateway address answer");
        this.scheduleBackoff(() => {
          void this.startNewSession();
        });
        return;
      }
      if (this.inactive()) return;
      const url = isRecord(body) && typeof body.url === "string" && body.url.length > 0 ? body.url : null;
      const limit = isRecord(body) ? parseStartLimit(body.session_start_limit) : null;
      if (!url || !limit) {
        this.log.warn({}, "discord gateway received an invalid gateway address answer");
        this.scheduleBackoff(() => {
          void this.startNewSession();
        });
        return;
      }
      const used = limit.total - limit.remaining;
      this.identifiesToday = used;
      if (used >= this.identifyCap || limit.remaining <= 0) {
        this.status = "capped";
        if (!this.cappedWarned) {
          this.cappedWarned = true;
          this.log.warn({ used, cap: this.identifyCap }, "discord gateway is capped for identifications");
        }
        const wait = Math.max(0, Math.min(limit.reset_after, CAP_LOOK_AGAIN_MS));
        this.capTimer = unref(
          setTimeout(() => {
            this.capTimer = undefined;
            if (this.inactive()) return;
            void this.startNewSession();
          }, wait),
        );
        return;
      }
      this.cappedWarned = false;
      this.connect(url, "identify");
    } finally {
      if (this.fetchTimer) {
        clearTimeout(this.fetchTimer);
        this.fetchTimer = undefined;
      }
      if (this.fetchController === controller) this.fetchController = undefined;
    }
  }

  private connect(url: string, mode: "identify" | "resume"): void {
    if (this.inactive()) return;
    this.clearConnectionTimers();
    this.status = "connecting";
    this.reason = null;
    this.connectionMode = mode;
    this.resumedOnConnection = false;
    this.helloReceived = false;
    let wsUrl: string;
    try {
      const parsed = new URL(url);
      parsed.searchParams.set("v", "10");
      parsed.searchParams.set("encoding", "json");
      wsUrl = parsed.toString();
    } catch {
      this.log.warn({}, "discord gateway received an invalid gateway address");
      this.scheduleBackoff(() => {
        if (this.session) this.resumeNow();
        else void this.startNewSession();
      });
      return;
    }
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch (error) {
      this.log.warn({ error: errorName(error) }, "discord gateway could not open a connection");
      this.scheduleBackoff(() => {
        if (this.session) this.resumeNow();
        else void this.startNewSession();
      });
      return;
    }
    this.ws = ws;
    this.helloTimer = unref(
      setTimeout(() => {
        this.helloTimer = undefined;
        if (this.ws !== ws || this.stopped || this.helloReceived) return;
        this.log.warn({}, "discord gateway gave no hello in time");
        try {
          ws.terminate();
        } catch {
          // The socket is already gone.
        }
      }, HELLO_TIMEOUT_MS),
    );
    ws.on("error", (error) => {
      if (this.ws !== ws || this.stopped) return;
      this.log.warn({ error: errorName(error) }, "discord gateway connection error");
    });
    ws.on("message", (data) => {
      if (this.ws !== ws || this.stopped) return;
      this.handleMessage(ws, data);
    });
    ws.on("close", (code) => {
      this.handleClose(ws, code);
    });
  }

  private handleMessage(ws: WebSocket, data: WebSocket.RawData): void {
    if (this.status === "ready") this.lastReceivedAt = Date.now();
    let text: string;
    if (Buffer.isBuffer(data)) text = data.toString("utf8");
    else if (Array.isArray(data)) text = Buffer.concat(data).toString("utf8");
    else text = Buffer.from(data).toString("utf8");
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      this.warnMalformed();
      return;
    }
    if (!isRecord(frame) || typeof frame.op !== "number") {
      this.warnMalformed();
      return;
    }
    const op = frame.op;
    const d = frame.d;
    if (op === 10) {
      this.handleHello(ws, d);
      return;
    }
    if (op === 11) {
      this.awaitingAck = false;
      return;
    }
    if (op === 1) {
      // One that Discord asks for is no proof of silence when the next is due before its acknowledgement.
      this.send(ws, { op: 1, d: this.seq });
      return;
    }
    if (op === 0) {
      this.handleDispatch(frame, d);
      return;
    }
    if (op === 7) {
      this.reconnect(ws, 4000, "resume-now");
      return;
    }
    if (op === 9) {
      if (typeof d !== "boolean") {
        this.warnMalformed();
        return;
      }
      if (d) {
        this.reconnect(ws, 4000, "resume-now");
      } else {
        this.forgetSession();
        this.reconnect(ws, 4000, "invalid-new");
      }
      return;
    }
  }

  private handleHello(ws: WebSocket, d: unknown): void {
    if (!isRecord(d) || typeof d.heartbeat_interval !== "number" || !Number.isFinite(d.heartbeat_interval)) {
      this.warnMalformed();
      return;
    }
    if (this.helloReceived) return;
    this.helloReceived = true;
    this.clearHelloTimer();
    this.startHeartbeat(ws, d.heartbeat_interval);
    if (this.connectionMode === "resume" && this.session) {
      this.send(ws, {
        op: 6,
        d: { token: this.token, session_id: this.session.id, seq: this.seq },
      });
      return;
    }
    this.identify(ws);
  }

  private identify(ws: WebSocket): void {
    this.seq = null;
    this.missedBase = this.readyOnce ? (this.lastReceivedAt ?? this.createdAt) : this.createdAt;
    const sent = this.send(ws, {
      op: 2,
      d: {
        token: this.token,
        intents: this.intents,
        properties: { os: "linux", browser: "cerase", device: "cerase" },
      },
    });
    if (sent) this.identifiesToday = (this.identifiesToday ?? 0) + 1;
  }

  private startHeartbeat(ws: WebSocket, interval: number): void {
    this.clearHeartbeatTimer();
    this.heartbeatInterval = interval;
    this.awaitingAck = false;
    const first = Math.max(0, interval * this.random());
    this.heartbeatTimer = unref(
      setTimeout(() => {
        this.heartbeatTimer = undefined;
        this.heartbeatDue(ws);
      }, first),
    );
  }

  private heartbeatDue(ws: WebSocket): void {
    if (this.ws !== ws || this.stopped) return;
    if (ws.readyState !== WebSocket.OPEN) return;
    if (this.awaitingAck) {
      this.log.warn({}, "discord gateway missed a heartbeat acknowledgement");
      this.reconnect(ws, 4000, "resume-now");
      return;
    }
    this.sendHeartbeat(ws);
    this.heartbeatTimer = unref(
      setTimeout(() => {
        this.heartbeatTimer = undefined;
        this.heartbeatDue(ws);
      }, this.heartbeatInterval),
    );
  }

  private sendHeartbeat(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    this.awaitingAck = true;
    this.send(ws, { op: 1, d: this.seq });
  }

  private handleDispatch(frame: Record<string, unknown>, d: unknown): void {
    if (typeof frame.s === "number") this.seq = frame.s;
    const type = frame.t;
    if (type === "RESUMED") {
      this.missedBase = null;
      this.markReady();
      return;
    }
    if (typeof type !== "string" || !isRecord(d)) {
      this.warnMalformed();
      return;
    }
    if (type === "READY") {
      const id = typeof d.session_id === "string" ? d.session_id : null;
      const resumeUrl = typeof d.resume_gateway_url === "string" ? d.resume_gateway_url : null;
      if (!id || !resumeUrl) {
        this.warnMalformed();
        return;
      }
      this.session = { id, resumeUrl };
      this.markReady();
      return;
    }
    try {
      this.onDispatch(type, d);
    } catch {
      this.log.warn({}, "discord gateway dispatch handler failed");
    }
  }

  private markReady(): void {
    this.status = "ready";
    this.reason = null;
    this.attempt = 0;
    this.resumeAttempts = 0;
    this.resumedOnConnection = true;
    this.readyOnce = true;
    this.lastReceivedAt = Date.now();
    this.cappedWarned = false;
    this.log.info({}, "discord gateway ready");
  }

  private reconnect(ws: WebSocket, code: number, action: "resume-now" | "invalid-new"): void {
    if (this.ws !== ws) return;
    this.pendingAction = action;
    this.clearConnectionTimers();
    this.closeTimer = unref(
      setTimeout(() => {
        this.closeTimer = undefined;
        if (this.ws !== ws) return;
        try {
          ws.terminate();
        } catch {
          // The socket is already gone.
        }
      }, 1000),
    );
    try {
      if (ws.readyState === WebSocket.OPEN) ws.close(code);
      else ws.terminate();
    } catch {
      try {
        ws.terminate();
      } catch {
        // The socket is already gone.
      }
    }
  }

  private handleClose(ws: WebSocket, code: number): void {
    if (this.ws !== ws) return;
    this.ws = undefined;
    this.clearConnectionTimers();
    this.clearCloseTimer();
    if (this.inactive()) return;
    const action = this.pendingAction;
    this.pendingAction = undefined;
    const refused = REFUSED_CLOSE_CODES[code];
    if (refused) {
      this.refuse(refused);
      return;
    }
    const wasResume = this.connectionMode === "resume" && !this.resumedOnConnection && this.session !== undefined;
    if (code === 4007 || code === 4009) {
      this.forgetSession();
      this.scheduleBackoff(() => {
        void this.startNewSession();
      });
      return;
    }
    if (action === "resume-now") {
      if (wasResume && !this.countFailedResume()) return;
      if (this.session) this.resumeNow();
      else void this.startNewSession();
      return;
    }
    if (action === "invalid-new") {
      this.scheduleInvalidWait();
      return;
    }
    if (wasResume && !this.countFailedResume()) return;
    if (this.session) {
      this.scheduleBackoff(() => {
        this.resumeNow();
      });
    } else {
      this.scheduleBackoff(() => {
        void this.startNewSession();
      });
    }
  }

  /** Counts a resume attempt that ended before RESUMED, and forgets the session on the third. */
  private countFailedResume(): boolean {
    this.resumeAttempts += 1;
    if (this.resumeAttempts < 3) return true;
    this.forgetSession();
    this.scheduleBackoff(() => {
      void this.startNewSession();
    });
    return false;
  }

  private resumeNow(): void {
    if (this.inactive()) return;
    if (!this.session) {
      void this.startNewSession();
      return;
    }
    if (this.resumeAttempts >= 3) {
      this.forgetSession();
      void this.startNewSession();
      return;
    }
    this.clearRetryTimer();
    this.connect(this.session.resumeUrl, "resume");
  }

  private scheduleBackoff(fn: () => void): void {
    if (this.inactive()) return;
    this.clearRetryTimer();
    this.status = "waiting";
    const base = Math.min(this.backoff.max, this.backoff.first * 2 ** Math.min(this.attempt, 20));
    this.attempt += 1;
    const jitter = 1 + this.random() * 0.5;
    const delay = Math.min(this.backoff.max, Math.max(this.backoff.first, Math.round(base * jitter)));
    this.retryTimer = unref(
      setTimeout(() => {
        this.retryTimer = undefined;
        if (this.inactive()) return;
        fn();
      }, delay),
    );
  }

  private scheduleInvalidWait(): void {
    if (this.inactive()) return;
    this.clearRetryTimer();
    this.status = "waiting";
    const scale = Math.min(1, Math.max(0, this.backoff.first) / 1000);
    const delay = Math.max(0, Math.round((1000 + this.random() * 4000) * scale));
    this.retryTimer = unref(
      setTimeout(() => {
        this.retryTimer = undefined;
        if (this.inactive()) return;
        void this.startNewSession();
      }, delay),
    );
  }

  private forgetSession(): void {
    this.session = undefined;
    this.seq = null;
    this.resumeAttempts = 0;
    this.resumedOnConnection = false;
  }

  private refuse(reason: string): void {
    this.clearAllTimers();
    this.status = "refused";
    this.reason = reason;
    this.pendingAction = undefined;
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      try {
        ws.terminate();
      } catch {
        // The socket is already gone.
      }
    }
    this.log.warn({}, "discord gateway refused the connection");
  }

  private warnMalformed(): void {
    this.log.warn({}, "discord gateway ignored a malformed frame");
  }

  private send(ws: WebSocket, frame: Record<string, unknown>): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch (error) {
      this.log.warn({ error: errorName(error) }, "discord gateway could not send a frame");
      try {
        ws.terminate();
      } catch {
        // The socket is already gone.
      }
      return false;
    }
  }

  private clearAllTimers(): void {
    this.clearHelloTimer();
    this.clearHeartbeatTimer();
    this.clearRetryTimer();
    this.clearCloseTimer();
    if (this.capTimer) {
      clearTimeout(this.capTimer);
      this.capTimer = undefined;
    }
    if (this.fetchTimer) {
      clearTimeout(this.fetchTimer);
      this.fetchTimer = undefined;
    }
  }

  private clearConnectionTimers(): void {
    this.clearHelloTimer();
    this.clearHeartbeatTimer();
  }

  private clearHelloTimer(): void {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer);
      this.helloTimer = undefined;
    }
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private clearCloseTimer(): void {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
  }
}

export function discordGateway(o: DiscordGatewayOptions): {
  start(): void;
  stop(): Promise<void>;
  state(): DiscordGatewayState;
  missedSince(): number | null;
} {
  const gateway = new DiscordGateway(o);
  return {
    start: () => gateway.start(),
    stop: () => gateway.stop(),
    state: () => gateway.state(),
    missedSince: () => gateway.missedSince(),
  };
}
