// The box's relay client: one connection per copy, operations in order per
// route, events on disk before the ack, and reconnection after a cut.

import { type KeyObject, randomUUID } from "node:crypto";
import type { Logger } from "pino";
import { WebSocket } from "ws";
import { makeLogger } from "../logger.js";
import { signProof } from "./handshake.js";
import type { Inbox, InboxEvent } from "./inbox.js";
import {
  type ChallengeFrame,
  type DoneFrame,
  decode,
  type EventFrame,
  encode,
  type Frame,
  MAX_FRAME_BYTES,
  type OpFrame,
  SUPPORTED_VERSIONS,
} from "./protocol.js";
import { DEFAULT_TIMINGS, type RelayTimings } from "./server.js";

export interface RelayClientOptions {
  copies: Array<{ name: string; url: string }>;
  keyId: string;
  privateKey: KeyObject;
  inbox: Inbox;
  onMessage: (route: string) => unknown;
  onConnected?: () => void;
  timings?: Partial<RelayTimings>;
  log?: Logger;
}

/** An operation the relay answered with a refusal. */
export class RelayOpError extends Error {
  readonly code: string;
  readonly retryAfterMs?: number;

  constructor(code: string, retryAfterMs?: number, message?: string) {
    super(message ?? code);
    this.name = "RelayOpError";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

interface CopyState {
  name: string;
  url: string;
  ws?: WebSocket;
  connected: boolean;
  draining: boolean;
  challengeSeen: boolean;
  reconnectAttempt: number;
  reconnectTimer?: NodeJS.Timeout;
  stableTimer?: NodeJS.Timeout;
  handshakeTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
}

type AttemptOutcome = "done" | "retry" | "cut";

interface OpAttempt {
  copy: CopyState;
  ws: WebSocket;
  finish: (outcome: AttemptOutcome) => void;
}

interface OpTask {
  id: string;
  route: string;
  kind: string;
  args: Record<string, unknown>;
  encoded: string;
  resolve: (result: unknown) => void;
  reject: (error: RelayOpError) => void;
  settled: boolean;
  attempt?: OpAttempt;
  preferred?: CopyState;
  preferredUntil?: number;
}

interface RouteQueue {
  tasks: OpTask[];
  running: boolean;
}

export class RelayClient {
  private readonly copies: CopyState[];
  private readonly keyId: string;
  private readonly privateKey: KeyObject;
  private readonly inbox: Inbox;
  private readonly onMessage: (route: string) => unknown;
  private readonly onConnected?: () => void;
  private readonly timings: RelayTimings;
  private readonly log: Logger;

  private readonly routes = new Map<string, RouteQueue>();
  private readonly pendingOps = new Map<string, OpTask>();
  private readonly copyWaiters: Array<() => void> = [];
  private copyCursor = 0;
  private stopped = false;

  constructor(options: RelayClientOptions) {
    this.copies = options.copies.map((copy) => ({
      name: copy.name,
      url: copy.url,
      connected: false,
      draining: false,
      challengeSeen: false,
      reconnectAttempt: 0,
    }));
    this.keyId = options.keyId;
    this.privateKey = options.privateKey;
    this.inbox = options.inbox;
    this.onMessage = options.onMessage;
    this.onConnected = options.onConnected;
    this.timings = { ...DEFAULT_TIMINGS, ...options.timings };
    this.log = options.log ?? makeLogger("cerase-acp.relay.client");
    for (const copy of this.copies) this.connect(copy);
  }

  /** Run an operation after every earlier one on the same route. */
  op(route: string, kind: string, args: Record<string, unknown>): Promise<unknown> {
    const id = randomUUID();
    const frame: OpFrame = { t: "op", id, route, kind, args };
    let encoded: string;
    try {
      encoded = encode(frame);
    } catch {
      return Promise.reject(new RelayOpError("invalid"));
    }
    if (Buffer.byteLength(encoded, "utf8") > MAX_FRAME_BYTES) {
      return Promise.reject(new RelayOpError("too_large"));
    }
    return new Promise((resolve, reject) => {
      const task: OpTask = {
        id,
        route,
        kind,
        args,
        encoded,
        resolve,
        reject,
        settled: false,
      };
      this.pendingOps.set(task.id, task);
      let queue = this.routes.get(route);
      if (!queue) {
        queue = { tasks: [], running: false };
        this.routes.set(route, queue);
      }
      queue.tasks.push(task);
      if (!queue.running) {
        queue.running = true;
        void this.runRoute(queue);
      }
    });
  }

  /** The copies that are connected and accepting work. */
  copyConnected(): string[] {
    return this.copies
      .filter((copy) => copy.connected && !copy.draining && copy.ws?.readyState === WebSocket.OPEN)
      .map((copy) => copy.name);
  }

  /** Where the connected copies take and give files, beside the address of the connection. */
  fileUrls(): string[] {
    const connected = this.copyConnected();
    return this.copies
      .filter((copy) => connected.includes(copy.name))
      .map((copy) => new URL("files", copy.url.replace(/^ws/, "http")).toString());
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const copy of this.copies) {
      this.clearCopyTimers(copy);
      const ws = copy.ws;
      copy.ws = undefined;
      copy.connected = false;
      copy.draining = false;
      if (ws) {
        try {
          ws.terminate();
        } catch {
          // The socket is already gone.
        }
      }
    }
    this.wakeCopyWaiters();
    for (const task of [...this.pendingOps.values()]) {
      const attempt = task.attempt;
      if (attempt) attempt.finish("retry");
      this.settleError(task, new RelayOpError("stopped"));
    }
    this.pendingOps.clear();
    this.routes.clear();
  }

  private connect(copy: CopyState): void {
    if (this.stopped) return;
    if (copy.reconnectTimer) {
      clearTimeout(copy.reconnectTimer);
      copy.reconnectTimer = undefined;
    }
    const ws = new WebSocket(copy.url, { handshakeTimeout: this.timings.handshakeMs });
    copy.ws = ws;
    copy.challengeSeen = false;
    ws.on("error", (error) => {
      this.log.warn({ copy: copy.name, code: errorCode(error) }, "relay client connection error");
    });
    ws.on("open", () => {
      if (copy.ws !== ws || this.stopped) return;
      copy.handshakeTimer = setTimeout(() => {
        copy.handshakeTimer = undefined;
        if (!copy.connected) this.dropSocket(ws);
      }, this.timings.handshakeMs);
      this.sendFrame(ws, { t: "hello", versions: [...SUPPORTED_VERSIONS], key_id: this.keyId });
    });
    ws.on("ping", () => {
      this.resetIdleTimer(copy, ws);
    });
    ws.on("pong", () => {
      this.resetIdleTimer(copy, ws);
    });
    ws.on("message", (data, isBinary) => {
      this.handleMessage(copy, ws, data, isBinary);
    });
    ws.on("close", () => {
      this.handleClose(copy, ws);
    });
  }

  private handleMessage(copy: CopyState, ws: WebSocket, data: WebSocket.RawData, isBinary: boolean): void {
    if (copy.ws !== ws || this.stopped) return;
    this.resetIdleTimer(copy, ws);
    if (isBinary) {
      this.dropSocket(ws);
      return;
    }
    let raw: Buffer;
    if (Buffer.isBuffer(data)) raw = data;
    else if (Array.isArray(data)) raw = Buffer.concat(data);
    else raw = Buffer.from(data);
    let frame: Frame;
    try {
      frame = decode(raw.toString("utf8"));
    } catch (error) {
      this.log.warn(
        { copy: copy.name, reason: error instanceof Error ? error.message : "decode failed" },
        "relay client rejected an invalid frame",
      );
      return;
    }
    switch (frame.t) {
      case "challenge":
        this.handleChallenge(copy, ws, frame);
        break;
      case "ready":
        this.handleReady(copy, ws);
        break;
      case "closing":
        this.handleClosing(copy, ws);
        break;
      case "event":
        void this.handleEvent(copy, ws, frame);
        break;
      case "done":
        this.handleDone(copy, ws, frame);
        break;
      default:
        break;
    }
  }

  private handleChallenge(copy: CopyState, ws: WebSocket, frame: ChallengeFrame): void {
    if (copy.ws !== ws || copy.connected || copy.challengeSeen) return;
    if (frame.copy !== copy.name) {
      this.log.warn({ copy: copy.name }, "relay client refused a challenge for another copy");
      this.dropSocket(ws);
      return;
    }
    copy.challengeSeen = true;
    const signature = signProof({
      privateKey: this.privateKey,
      version: frame.version,
      copy: frame.copy,
      nonce: frame.nonce,
      keyId: this.keyId,
    });
    if (!this.sendFrame(ws, { t: "proof", signature })) this.dropSocket(ws);
  }

  private handleReady(copy: CopyState, ws: WebSocket): void {
    if (copy.ws !== ws) return;
    const hadCopy = this.copyConnected().length > 0;
    copy.connected = true;
    copy.draining = false;
    this.clearHandshakeTimer(copy);
    this.resetIdleTimer(copy, ws);
    if (copy.stableTimer) {
      clearTimeout(copy.stableTimer);
      copy.stableTimer = undefined;
    }
    copy.stableTimer = setTimeout(() => {
      copy.stableTimer = undefined;
      if (copy.connected && copy.ws === ws) copy.reconnectAttempt = 0;
    }, this.timings.stableMs);
    this.log.info({ copy: copy.name }, "relay client connected");
    this.wakeCopyWaiters();
    if (!hadCopy && this.copyConnected().length > 0 && this.onConnected) {
      try {
        this.onConnected();
      } catch (error) {
        this.log.warn({ code: errorCode(error) }, "relay client onConnected failed");
      }
    }
  }

  private handleClosing(copy: CopyState, ws: WebSocket): void {
    if (copy.ws !== ws) return;
    copy.draining = true;
    this.log.info({ copy: copy.name }, "relay copy is draining");
    this.wakeCopyWaiters();
  }

  private handleDone(copy: CopyState, ws: WebSocket, frame: DoneFrame): void {
    const task = this.pendingOps.get(frame.id);
    if (!task) return;
    if (task.attempt && task.attempt.ws !== ws) return;
    if (frame.ok) {
      this.settleSuccess(task, frame.result);
      return;
    }
    const error = frame.error;
    if (!error) {
      this.settleError(task, new RelayOpError("vendor_failed"));
      return;
    }
    if (error.code === "closing") {
      copy.draining = true;
      const attempt = task.attempt;
      if (attempt) attempt.finish("retry");
      this.wakeCopyWaiters();
      return;
    }
    this.settleError(task, new RelayOpError(error.code, error.retry_after_ms, error.message));
  }

  private async handleEvent(copy: CopyState, ws: WebSocket, event: EventFrame): Promise<void> {
    let result: "new" | "duplicate";
    try {
      result = await this.inbox.accept(event as unknown as InboxEvent);
    } catch (error) {
      this.log.error({ copy: copy.name, code: errorCode(error) }, "relay client could not keep an event");
      return;
    }
    if (ws.readyState === WebSocket.OPEN) this.sendFrame(ws, { t: "ack", id: event.id });
    if (result === "new") void this.announce(event.route);
  }

  private async announce(route: string): Promise<void> {
    try {
      await this.onMessage(route);
    } catch (error) {
      this.log.warn({ route, code: errorCode(error) }, "relay client onMessage failed");
    }
  }

  private handleClose(copy: CopyState, ws: WebSocket): void {
    if (copy.ws !== ws) return;
    copy.ws = undefined;
    const wasConnected = copy.connected;
    copy.connected = false;
    copy.draining = false;
    this.clearCopyTimers(copy);
    for (const task of this.pendingOps.values()) {
      if (task.attempt && task.attempt.ws === ws) task.attempt.finish("cut");
    }
    this.wakeCopyWaiters();
    if (this.stopped) return;
    this.log.info({ copy: copy.name }, wasConnected ? "relay client disconnected" : "relay client connection closed");
    this.scheduleReconnect(copy);
  }

  private scheduleReconnect(copy: CopyState): void {
    if (this.stopped || copy.reconnectTimer) return;
    const attempt = copy.reconnectAttempt;
    copy.reconnectAttempt = Math.min(copy.reconnectAttempt + 1, 30);
    const base = Math.min(this.timings.reconnectMaxMs, this.timings.reconnectMinMs * 2 ** Math.min(attempt, 20));
    const jitter = 0.5 + Math.random();
    const delay = Math.min(
      this.timings.reconnectMaxMs,
      Math.max(this.timings.reconnectMinMs, Math.round(base * jitter)),
    );
    copy.reconnectTimer = setTimeout(() => {
      copy.reconnectTimer = undefined;
      this.connect(copy);
    }, delay);
  }

  private async runRoute(queue: RouteQueue): Promise<void> {
    while (queue.tasks.length > 0) {
      const task = queue.tasks[0]!;
      await this.executeTask(task);
      queue.tasks.shift();
      this.pendingOps.delete(task.id);
    }
    queue.running = false;
  }

  private async executeTask(task: OpTask): Promise<void> {
    while (!task.settled && !this.stopped) {
      const copy = await this.waitForCopy(task);
      if (!copy || this.stopped) break;
      const outcome = await this.sendAttempt(task, copy);
      if (outcome === "done" || task.settled) break;
      if (outcome === "cut") {
        task.preferred = copy;
        task.preferredUntil = Date.now() + this.timings.sameCopyMs;
      } else if (task.preferred === copy) {
        task.preferred = undefined;
        task.preferredUntil = undefined;
      }
    }
    if (!task.settled) this.settleError(task, new RelayOpError(this.stopped ? "stopped" : "failed"));
  }

  private isAvailable(copy: CopyState): boolean {
    return copy.connected && !copy.draining && copy.ws?.readyState === WebSocket.OPEN;
  }

  private async waitForCopy(task?: OpTask): Promise<CopyState | null> {
    for (;;) {
      if (this.stopped) return null;
      if (task?.preferred) {
        const now = Date.now();
        const until = task.preferredUntil ?? 0;
        if (now >= until) {
          task.preferred = undefined;
          task.preferredUntil = undefined;
        } else if (this.isAvailable(task.preferred)) {
          return task.preferred;
        } else {
          await this.waitForCopyChange(Math.max(0, until - now));
          continue;
        }
      }
      const available = this.copies.filter((copy) => this.isAvailable(copy));
      if (available.length > 0) {
        const index = this.copyCursor % available.length;
        this.copyCursor += 1;
        return available[index]!;
      }
      await this.waitForCopyChange();
    }
  }

  private waitForCopyChange(timeoutMs?: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const wake = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        const index = this.copyWaiters.indexOf(wake);
        if (index >= 0) this.copyWaiters.splice(index, 1);
        resolve();
      };
      this.copyWaiters.push(wake);
      if (timeoutMs !== undefined) {
        timer = setTimeout(wake, Math.max(0, timeoutMs));
      }
    });
  }

  private sendAttempt(task: OpTask, copy: CopyState): Promise<AttemptOutcome> {
    return new Promise((resolve) => {
      const ws = copy.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        resolve("retry");
        return;
      }
      let finished = false;
      const attempt: OpAttempt = {
        copy,
        ws,
        finish: (outcome) => {
          if (finished) return;
          finished = true;
          if (task.attempt === attempt) task.attempt = undefined;
          resolve(outcome);
        },
      };
      task.attempt = attempt;
      if (!this.sendEncoded(ws, task.encoded)) {
        attempt.finish("retry");
        this.wakeCopyWaiters();
      }
    });
  }

  private settleSuccess(task: OpTask, result: unknown): void {
    if (task.settled) return;
    task.settled = true;
    const attempt = task.attempt;
    task.attempt = undefined;
    attempt?.finish("done");
    task.resolve(result);
  }

  private settleError(task: OpTask, error: RelayOpError): void {
    if (task.settled) return;
    task.settled = true;
    const attempt = task.attempt;
    task.attempt = undefined;
    attempt?.finish("done");
    task.reject(error);
  }

  private sendFrame(ws: WebSocket, frame: Frame): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    let encoded: string;
    try {
      encoded = encode(frame);
    } catch (error) {
      this.log.warn({ code: errorCode(error) }, "relay client could not encode a frame");
      return false;
    }
    return this.sendEncoded(ws, encoded);
  }

  private sendEncoded(ws: WebSocket, encoded: string): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(encoded);
      return true;
    } catch (error) {
      this.log.warn({ code: errorCode(error) }, "relay client send failed");
      this.dropSocket(ws);
      return false;
    }
  }

  private dropSocket(ws: WebSocket): void {
    try {
      ws.terminate();
    } catch {
      // The socket is already gone.
    }
  }

  private clearCopyTimers(copy: CopyState): void {
    this.clearHandshakeTimer(copy);
    if (copy.idleTimer) {
      clearTimeout(copy.idleTimer);
      copy.idleTimer = undefined;
    }
    if (copy.stableTimer) {
      clearTimeout(copy.stableTimer);
      copy.stableTimer = undefined;
    }
    if (copy.reconnectTimer) {
      clearTimeout(copy.reconnectTimer);
      copy.reconnectTimer = undefined;
    }
  }

  private clearHandshakeTimer(copy: CopyState): void {
    if (copy.handshakeTimer) {
      clearTimeout(copy.handshakeTimer);
      copy.handshakeTimer = undefined;
    }
  }

  private resetIdleTimer(copy: CopyState, ws: WebSocket): void {
    if (copy.ws !== ws || !copy.connected) return;
    if (copy.idleTimer) clearTimeout(copy.idleTimer);
    copy.idleTimer = setTimeout(
      () => {
        copy.idleTimer = undefined;
        if (copy.ws === ws) this.dropSocket(ws);
      },
      Math.max(1, 3 * this.timings.pingMs),
    );
  }

  private wakeCopyWaiters(): void {
    const waiters = [...this.copyWaiters];
    this.copyWaiters.length = 0;
    for (const wake of waiters) wake();
  }
}

function errorCode(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === "string" ? code : error.name;
  }
  return "unknown";
}
