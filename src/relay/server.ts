// The relay server: routing events, refusing foreign operations, remembering
// operation ids, draining for a deploy and keeping connections alive.

import { type KeyObject, randomBytes } from "node:crypto";
import type { Server as HttpServer, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Logger } from "pino";
import { WebSocket, WebSocketServer } from "ws";
import { makeLogger } from "../logger.js";
import { makeMachineKey, verifyProof } from "./handshake.js";
import { Pacer, PacerBusyError, PacerDroppedError, type PacerUsage, type Priority } from "./pacer.js";
import {
  type AckFrame,
  type DoneError,
  type DoneFrame,
  decode,
  type EventFrame,
  encode,
  type Frame,
  type HelloFrame,
  MAX_FRAME_BYTES,
  type OpFrame,
  type ProofFrame,
  SUPPORTED_VERSIONS,
} from "./protocol.js";

export interface RelayTimings {
  handshakeMs: number;
  pingMs: number;
  ackMs: number;
  drainMs: number;
  opMemoryMs: number;
  reconnectMinMs: number;
  reconnectMaxMs: number;
  stableMs: number;
  sameCopyMs: number;
}

export const DEFAULT_TIMINGS: RelayTimings = {
  handshakeMs: 10000,
  pingMs: 20000,
  ackMs: 10000,
  drainMs: 20000,
  opMemoryMs: 600000,
  reconnectMinMs: 500,
  reconnectMaxMs: 30000,
  stableMs: 60000,
  sameCopyMs: 3000,
};

export interface KeyDirectory {
  publicKey(keyId: string): Promise<{ machine: string; publicKey: KeyObject } | null>;
}

export interface RouteTable {
  machineOf(route: string): string | null;
}

export interface VendorRequest {
  machine: string;
  route: string;
  kind: string;
  args: Record<string, unknown>;
}

export interface RelayVendor {
  perform(request: VendorRequest, signal: AbortSignal): Promise<unknown>;
}

export interface RelayPacerConfig {
  callsPerSecond: number;
  share(): number;
  maxWaitingPerMachine: number;
  chatOf(request: VendorRequest): string;
  priorityOf(request: VendorRequest): Priority;
}

export interface RelayServerOptions {
  copy: string;
  directory: KeyDirectory;
  routes: RouteTable;
  vendor: RelayVendor;
  timings?: Partial<RelayTimings>;
  log?: Logger;
  pacer?: RelayPacerConfig;
}

export type DeliveryResult = "acked" | "unreachable" | "timeout" | "unrouted";

/** A refusal from the vendor that is safe to carry to the box. */
export class VendorError extends Error {
  readonly code: string;
  readonly retryAfterMs?: number;
  readonly relayMessage?: string;
  readonly scope?: "chat" | "app";

  constructor(code: string, options?: { retryAfterMs?: number; message?: string; scope?: "chat" | "app" }) {
    super(options?.message ?? code);
    this.name = "VendorError";
    this.code = code;
    this.retryAfterMs = options?.retryAfterMs;
    this.relayMessage = options?.message;
    this.scope = options?.scope;
  }
}

type ConnectionState = "await-hello" | "await-proof" | "ready" | "closing";

interface PendingAck {
  waiters: Array<(result: DeliveryResult) => void>;
  timer: NodeJS.Timeout;
}

interface Connection {
  ws: WebSocket;
  state: ConnectionState;
  machine?: string;
  candidateMachine?: string;
  keyId?: string;
  nonce?: string;
  version?: number;
  expectedPublicKey?: KeyObject;
  knownKey: boolean;
  handshakeTimer?: NodeJS.Timeout;
  pingTimer?: NodeJS.Timeout;
  missedPings: number;
  pendingAcks: Map<string, PendingAck>;
}

interface OpWaiter {
  conn: Connection;
}

interface OpRecord {
  state: "running" | "done";
  waiters: OpWaiter[];
  done?: DoneFrame;
  finishedAt?: number;
  controller?: AbortController;
}

const AUTH_REASON = "unauthorized";
const MAX_OPS_PER_MACHINE = 10000;

export class RelayServer {
  private readonly copy: string;
  private readonly directory: KeyDirectory;
  private readonly routes: RouteTable;
  private readonly vendor: RelayVendor;
  private readonly timings: RelayTimings;
  private readonly log: Logger;
  private readonly pacer?: Pacer;
  private readonly pacerConfig?: RelayPacerConfig;
  private readonly fallbackKey = makeMachineKey();

  private wss?: WebSocketServer;
  private httpServer?: HttpServer;
  private upgradeHandler?: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

  private readonly connections = new Map<string, Connection>();
  private readonly allConnections = new Set<Connection>();
  private readonly lastSeenAt = new Map<string, number>();
  private readonly opMemory = new Map<string, Map<string, OpRecord>>();
  private readonly finishedOrder = new Map<string, Array<{ id: string; record: OpRecord }>>();

  private openOps = 0;
  private openOpWaiters: Array<() => void> = [];
  private draining = false;
  private drainPromise?: Promise<void>;
  private drainTimer?: NodeJS.Timeout;
  private sweepTimer?: NodeJS.Timeout;
  private stopped = false;

  constructor(options: RelayServerOptions) {
    this.copy = options.copy;
    this.directory = options.directory;
    this.routes = options.routes;
    this.vendor = options.vendor;
    this.timings = { ...DEFAULT_TIMINGS, ...options.timings };
    this.log = options.log ?? makeLogger("cerase-acp.relay.server");
    this.pacerConfig = options.pacer;
    if (options.pacer) {
      const config = options.pacer;
      this.pacer = new Pacer({
        callsPerSecond: config.callsPerSecond,
        share: () => config.share(),
        maxWaitingPerMachine: config.maxWaitingPerMachine,
      });
    }
    this.sweepTimer = setInterval(
      () => this.sweepOpMemory(),
      Math.max(1, Math.min(Math.floor(this.timings.opMemoryMs / 10), 1000)),
    );
  }

  attach(server: HttpServer, path: string): void {
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES * 2 });
    this.wss = wss;
    wss.on("error", (error) => {
      this.log.warn({ code: errorCode(error) }, "relay websocket server error");
    });
    const handler = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      let pathname: string;
      try {
        pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      } catch {
        socket.destroy();
        return;
      }
      if (pathname !== path) {
        socket.destroy();
        return;
      }
      if (this.draining || this.stopped) {
        socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      try {
        wss.handleUpgrade(request, socket, head, (ws) => {
          this.onConnection(ws);
        });
      } catch (error) {
        this.log.warn({ code: errorCode(error) }, "relay upgrade failed");
        socket.destroy();
      }
    };
    this.httpServer = server;
    this.upgradeHandler = handler;
    server.on("upgrade", handler);
  }

  deliver(event: EventFrame): Promise<DeliveryResult> {
    if (this.draining) return Promise.resolve("unreachable");
    const machine = this.routes.machineOf(event.route);
    if (machine === null) return Promise.resolve("unrouted");
    const conn = this.connections.get(machine);
    if (!conn) return Promise.resolve("unreachable");
    if (conn.state !== "ready" || conn.ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve("unreachable");
    }
    const existing = conn.pendingAcks.get(event.id);
    const frame: EventFrame = {
      t: "event",
      id: event.id,
      channel: event.channel,
      route: event.route,
      vendor_id: event.vendor_id,
      order: event.order,
      sent_at: event.sent_at,
      payload: event.payload,
    };
    const sent = this.send(conn, frame);
    if (existing) {
      return new Promise<DeliveryResult>((resolve) => {
        existing.waiters.push(resolve);
      });
    }
    if (!sent) return Promise.resolve("unreachable");
    return new Promise<DeliveryResult>((resolve) => {
      const timer = setTimeout(() => {
        const current = conn.pendingAcks.get(frame.id);
        if (current && current.timer === timer) {
          conn.pendingAcks.delete(frame.id);
          for (const waiter of current.waiters) waiter("timeout");
        }
      }, this.timings.ackMs);
      conn.pendingAcks.set(frame.id, { waiters: [resolve], timer });
    });
  }

  connected(machine: string): boolean {
    const conn = this.connections.get(machine);
    return conn !== undefined && conn.state === "ready" && conn.ws.readyState === WebSocket.OPEN;
  }

  /** Close a machine's connection with 4401, only when it used that key. */
  disconnect(machine: string, keyId?: string): void {
    const conn = this.connections.get(machine);
    if (!conn) return;
    if (keyId !== undefined && conn.keyId !== keyId) return;
    this.closeConnection(conn, 4401, AUTH_REASON);
  }

  /** Null on a relay that paces nothing. */
  usage(): PacerUsage | null {
    return this.pacer?.usage() ?? null;
  }

  lastSeen(machine: string): number | null {
    return this.lastSeenAt.get(machine) ?? null;
  }

  remembered(machine: string): number {
    return this.opMemory.get(machine)?.size ?? 0;
  }

  drain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.draining = true;
    this.drainPromise = this.drainNow();
    return this.drainPromise;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.pacer?.stop();
    if (this.httpServer && this.upgradeHandler) {
      this.httpServer.off("upgrade", this.upgradeHandler);
    }
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    this.wakeOpenOpWaiters();
    for (const conn of [...this.allConnections]) {
      this.detachConnection(conn, "unreachable");
      conn.state = "closing";
      try {
        conn.ws.terminate();
      } catch {
        // The socket is already gone.
      }
    }
    this.allConnections.clear();
    for (const memory of this.opMemory.values()) {
      for (const record of memory.values()) record.controller?.abort();
    }
    this.opMemory.clear();
    this.finishedOrder.clear();
    this.connections.clear();
    if (this.wss) {
      try {
        this.wss.close();
      } catch {
        // The server is already closed.
      }
      this.wss = undefined;
    }
    this.httpServer = undefined;
    this.upgradeHandler = undefined;
  }

  private onConnection(ws: WebSocket): void {
    const conn: Connection = {
      ws,
      state: "await-hello",
      knownKey: false,
      missedPings: 0,
      pendingAcks: new Map(),
    };
    this.allConnections.add(conn);
    ws.on("error", (error) => {
      this.log.warn({ code: errorCode(error) }, "relay connection error");
    });
    ws.on("close", () => {
      this.handleClose(conn);
    });
    ws.on("pong", () => {
      conn.missedPings = 0;
      if (conn.machine) this.touch(conn.machine);
    });
    ws.on("message", (data, isBinary) => {
      this.handleMessage(conn, data, isBinary);
    });
    conn.handshakeTimer = setTimeout(() => {
      conn.handshakeTimer = undefined;
      if (conn.state !== "ready") this.closeConnection(conn, 4408, "handshake timeout");
    }, this.timings.handshakeMs);
  }

  private handleMessage(conn: Connection, data: WebSocket.RawData, isBinary: boolean): void {
    if (conn.state === "closing") return;
    let raw: Buffer;
    if (Buffer.isBuffer(data)) raw = data;
    else if (Array.isArray(data)) raw = Buffer.concat(data);
    else raw = Buffer.from(data);
    if (isBinary || raw.length > MAX_FRAME_BYTES) {
      this.closeConnection(conn, 4400, "invalid frame");
      return;
    }
    let frame: Frame;
    try {
      frame = decode(raw.toString("utf8"));
    } catch (error) {
      this.log.warn(
        { reason: error instanceof Error ? error.message : "decode failed" },
        "relay rejected an invalid frame",
      );
      this.closeConnection(conn, 4400, "invalid frame");
      return;
    }
    if (conn.machine) this.touch(conn.machine);
    this.handleFrame(conn, frame);
  }

  private handleFrame(conn: Connection, frame: Frame): void {
    if (conn.state === "await-hello") {
      if (frame.t === "hello") void this.handleHello(conn, frame);
      return;
    }
    if (conn.state === "await-proof") {
      if (frame.t === "proof") this.handleProof(conn, frame);
      return;
    }
    if (conn.state !== "ready") return;
    if (frame.t === "ack") {
      this.handleAck(conn, frame);
      return;
    }
    if (frame.t === "op") {
      this.handleOp(conn, frame);
    }
  }

  private async handleHello(conn: Connection, frame: HelloFrame): Promise<void> {
    if (conn.state !== "await-hello") return;
    const common = SUPPORTED_VERSIONS.filter((version) => frame.versions.includes(version));
    if (common.length === 0) {
      this.closeConnection(conn, 4406, "no common version");
      return;
    }
    const version = Math.max(...common);
    let entry: { machine: string; publicKey: KeyObject } | null = null;
    try {
      entry = await this.directory.publicKey(frame.key_id);
    } catch (error) {
      this.log.warn({ code: errorCode(error) }, "relay directory lookup failed");
      this.closeConnection(conn, 4401, AUTH_REASON);
      return;
    }
    if (conn.state !== "await-hello" || conn.ws.readyState !== WebSocket.OPEN) return;
    const nonce = randomBytes(32).toString("base64url");
    conn.keyId = frame.key_id;
    conn.nonce = nonce;
    conn.version = version;
    conn.knownKey = entry !== null;
    conn.candidateMachine = entry?.machine;
    conn.expectedPublicKey = entry ? entry.publicKey : this.fallbackKey.publicKey;
    conn.state = "await-proof";
    this.send(conn, { t: "challenge", nonce, copy: this.copy, version });
  }

  private handleProof(conn: Connection, frame: ProofFrame): void {
    if (conn.state !== "await-proof") return;
    const { nonce, version, keyId, expectedPublicKey } = conn;
    if (nonce === undefined || version === undefined || keyId === undefined || !expectedPublicKey) {
      this.closeConnection(conn, 4401, AUTH_REASON);
      return;
    }
    const valid = verifyProof({
      publicKey: expectedPublicKey,
      signature: frame.signature,
      version,
      copy: this.copy,
      nonce,
      keyId,
    });
    if (!conn.knownKey || !valid || !conn.candidateMachine) {
      this.closeConnection(conn, 4401, AUTH_REASON);
      return;
    }
    const machine = conn.candidateMachine;
    const existing = this.connections.get(machine);
    if (existing && existing !== conn) {
      this.closeConnection(existing, 4409, "replaced");
    }
    conn.machine = machine;
    conn.state = "ready";
    this.clearHandshakeTimer(conn);
    this.connections.set(machine, conn);
    this.touch(machine);
    this.startPing(conn);
    this.send(conn, { t: "ready", copy: this.copy });
    this.log.info({ machine, copy: this.copy }, "relay box ready");
  }

  private handleAck(conn: Connection, frame: AckFrame): void {
    const pending = conn.pendingAcks.get(frame.id);
    if (!pending) return;
    conn.pendingAcks.delete(frame.id);
    clearTimeout(pending.timer);
    for (const waiter of pending.waiters) waiter("acked");
  }

  private handleOp(conn: Connection, frame: OpFrame): void {
    if (conn.state !== "ready" || !conn.machine) return;
    const machine = conn.machine;
    const memory = this.memoryFor(machine);
    const existing = memory.get(frame.id);
    if (existing) {
      if (existing.state === "running") {
        existing.waiters.push({ conn });
        return;
      }
      if (
        existing.done &&
        existing.finishedAt !== undefined &&
        Date.now() - existing.finishedAt < this.timings.opMemoryMs
      ) {
        this.send(conn, existing.done);
        return;
      }
      memory.delete(frame.id);
    }
    if (this.draining) {
      this.send(conn, { t: "done", id: frame.id, ok: false, error: { code: "closing" } });
      return;
    }
    // These act for the machine itself: a person has no route yet, and a workspace is no chat.
    const linking = frame.kind.startsWith("link.") || frame.kind.startsWith("workspace.");
    if (!linking && this.routes.machineOf(frame.route) !== machine) {
      this.send(conn, { t: "done", id: frame.id, ok: false, error: { code: "route_refused" } });
      return;
    }

    const controller = new AbortController();
    const record: OpRecord = { state: "running", waiters: [{ conn }], controller };
    memory.set(frame.id, record);
    this.openOps += 1;
    const request: VendorRequest = { machine, route: frame.route, kind: frame.kind, args: frame.args };
    const perform = (): Promise<unknown> =>
      Promise.resolve().then(() => this.vendor.perform(request, controller.signal));
    if (linking || !this.pacer || !this.pacerConfig) {
      this.send(conn, { t: "accepted", id: frame.id });
      perform().then(
        (result) => {
          this.finishOp(machine, frame.id, record, resultDone(frame.id, result));
        },
        (error: unknown) => {
          this.finishOp(machine, frame.id, record, errorDone(frame.id, error));
        },
      );
      return;
    }
    const pacerConfig = this.pacerConfig;
    this.pacer
      .run({
        machine,
        chat: pacerConfig.chatOf(request),
        priority: pacerConfig.priorityOf(request),
        onQueued: () => this.send(conn, { t: "accepted", id: frame.id }),
        perform,
      })
      .then(
        (result) => {
          this.finishOp(machine, frame.id, record, resultDone(frame.id, result));
        },
        (error: unknown) => {
          this.failPacedOp(machine, frame.id, record, error);
        },
      );
  }

  private failPacedOp(machine: string, id: string, record: OpRecord, error: unknown): void {
    if (error instanceof PacerBusyError) {
      this.rejectPacedOp(machine, id, record, { code: "busy" });
      return;
    }
    if (error instanceof PacerDroppedError) {
      // A drop while draining is the relay closing, not the call being evicted.
      this.rejectPacedOp(machine, id, record, { code: this.draining ? "closing" : "dropped" });
      return;
    }
    this.finishOp(machine, id, record, errorDone(id, error));
  }

  private rejectPacedOp(machine: string, id: string, record: OpRecord, error: DoneError): void {
    // Busy, dropped and closing operations are forgotten so their id may be
    // sent again, unlike a finished operation whose result is remembered.
    const memory = this.opMemory.get(machine);
    if (memory && memory.get(id) === record) memory.delete(id);
    record.state = "done";
    record.controller = undefined;
    const waiters = record.waiters;
    record.waiters = [];
    const done: DoneFrame = { t: "done", id, ok: false, error };
    for (const waiter of waiters) {
      if (waiter.conn.state === "ready") this.send(waiter.conn, done);
    }
    this.openOps -= 1;
    if (this.openOps <= 0) {
      this.openOps = 0;
      this.wakeOpenOpWaiters();
    }
  }

  private finishOp(machine: string, id: string, record: OpRecord, done: DoneFrame): void {
    record.state = "done";
    record.done = done;
    record.finishedAt = Date.now();
    record.controller = undefined;
    const waiters = record.waiters;
    record.waiters = [];
    for (const waiter of waiters) {
      if (waiter.conn.state === "ready") this.send(waiter.conn, done);
    }
    let order = this.finishedOrder.get(machine);
    if (!order) {
      order = [];
      this.finishedOrder.set(machine, order);
    }
    order.push({ id, record });
    this.enforceOpLimit(machine);
    this.openOps -= 1;
    if (this.openOps <= 0) {
      this.openOps = 0;
      this.wakeOpenOpWaiters();
    }
  }

  private memoryFor(machine: string): Map<string, OpRecord> {
    let memory = this.opMemory.get(machine);
    if (!memory) {
      memory = new Map();
      this.opMemory.set(machine, memory);
    }
    return memory;
  }

  private enforceOpLimit(machine: string): void {
    const memory = this.opMemory.get(machine);
    const order = this.finishedOrder.get(machine);
    if (!memory || !order) return;
    while (memory.size > MAX_OPS_PER_MACHINE) {
      const next = order.shift();
      if (!next) break;
      if (memory.get(next.id) === next.record && next.record.state === "done") {
        memory.delete(next.id);
      }
    }
  }

  private sweepOpMemory(): void {
    const now = Date.now();
    for (const [machine, memory] of this.opMemory) {
      for (const [id, record] of [...memory]) {
        if (
          record.state === "done" &&
          record.finishedAt !== undefined &&
          now - record.finishedAt >= this.timings.opMemoryMs
        ) {
          memory.delete(id);
        }
      }
      const order = this.finishedOrder.get(machine);
      if (order) {
        this.finishedOrder.set(
          machine,
          order.filter((entry) => memory.get(entry.id) === entry.record),
        );
      }
    }
  }

  private startPing(conn: Connection): void {
    this.clearPingTimer(conn);
    conn.missedPings = 0;
    conn.pingTimer = setInterval(() => {
      if (conn.state !== "ready" || conn.ws.readyState !== WebSocket.OPEN) return;
      if (conn.missedPings >= 2) {
        this.closeConnection(conn, 1001, "ping timeout");
        return;
      }
      conn.missedPings += 1;
      try {
        conn.ws.ping();
      } catch (error) {
        this.log.warn({ code: errorCode(error) }, "relay ping failed");
      }
    }, this.timings.pingMs);
  }

  private handleClose(conn: Connection): void {
    const machine = conn.machine;
    this.detachConnection(conn, "unreachable");
    this.allConnections.delete(conn);
    if (machine) this.log.info({ machine, copy: this.copy }, "relay box disconnected");
  }

  private detachConnection(conn: Connection, pendingResult: DeliveryResult): void {
    this.clearConnTimers(conn);
    if (conn.machine && this.connections.get(conn.machine) === conn) {
      this.connections.delete(conn.machine);
      this.touch(conn.machine);
    }
    this.resolvePendingAcks(conn, pendingResult);
    this.removeWaiters(conn);
    if (conn.state !== "closing") conn.state = "closing";
  }

  private closeConnection(conn: Connection, code: number, reason: string): void {
    this.detachConnection(conn, "unreachable");
    conn.state = "closing";
    try {
      conn.ws.close(code, reason);
    } catch {
      try {
        conn.ws.terminate();
      } catch {
        // The socket is already gone.
      }
    }
  }

  private clearConnTimers(conn: Connection): void {
    this.clearHandshakeTimer(conn);
    this.clearPingTimer(conn);
  }

  private clearHandshakeTimer(conn: Connection): void {
    if (conn.handshakeTimer) {
      clearTimeout(conn.handshakeTimer);
      conn.handshakeTimer = undefined;
    }
  }

  private clearPingTimer(conn: Connection): void {
    if (conn.pingTimer) {
      clearInterval(conn.pingTimer);
      conn.pingTimer = undefined;
    }
  }

  private resolvePendingAcks(conn: Connection, result: DeliveryResult): void {
    for (const pending of conn.pendingAcks.values()) {
      clearTimeout(pending.timer);
      for (const waiter of pending.waiters) waiter(result);
    }
    conn.pendingAcks.clear();
  }

  private removeWaiters(conn: Connection): void {
    for (const memory of this.opMemory.values()) {
      for (const record of memory.values()) {
        if (record.waiters.some((waiter) => waiter.conn === conn)) {
          record.waiters = record.waiters.filter((waiter) => waiter.conn !== conn);
        }
      }
    }
  }

  private send(conn: Connection, frame: Frame): boolean {
    if (conn.ws.readyState !== WebSocket.OPEN) return false;
    try {
      conn.ws.send(encode(frame));
      return true;
    } catch (error) {
      this.log.warn({ code: errorCode(error) }, "relay send failed");
      return false;
    }
  }

  private touch(machine: string): void {
    this.lastSeenAt.set(machine, Date.now());
  }

  private wakeOpenOpWaiters(): void {
    const waiters = this.openOpWaiters;
    this.openOpWaiters = [];
    for (const wake of waiters) wake();
  }

  private waitForOpenOps(): Promise<void> {
    if (this.openOps === 0) return Promise.resolve();
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const waiter = () => {
        if (timer) {
          clearTimeout(timer);
          if (this.drainTimer === timer) this.drainTimer = undefined;
          timer = undefined;
        }
        const index = this.openOpWaiters.indexOf(waiter);
        if (index >= 0) this.openOpWaiters.splice(index, 1);
        resolve();
      };
      this.openOpWaiters.push(waiter);
      timer = setTimeout(() => {
        if (this.drainTimer === timer) this.drainTimer = undefined;
        const index = this.openOpWaiters.indexOf(waiter);
        if (index >= 0) this.openOpWaiters.splice(index, 1);
        resolve();
      }, this.timings.drainMs);
      this.drainTimer = timer;
    });
  }

  private async drainNow(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const conn of [...this.allConnections]) {
      this.clearConnTimers(conn);
      this.resolvePendingAcks(conn, "timeout");
      if (conn.ws.readyState === WebSocket.OPEN) this.send(conn, { t: "closing" });
    }
    // Stop the pacer so waiting operations are answered closing and only the
    // calls that already started are allowed to finish.
    this.pacer?.stop();
    await this.waitForOpenOps();
    const closing = [...this.allConnections].map((conn) => {
      this.detachConnection(conn, "timeout");
      conn.state = "closing";
      return closeWebSocket(conn.ws, 1001, "draining");
    });
    await Promise.all(closing);
    this.log.info({ copy: this.copy }, "relay drained");
  }
}

function errorCode(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === "string" ? code : error.name;
  }
  return "unknown";
}

function doneErrorFrom(error: unknown): DoneError {
  if (error instanceof VendorError) {
    const result: DoneError = { code: error.code };
    if (error.retryAfterMs !== undefined) result.retry_after_ms = error.retryAfterMs;
    if (error.relayMessage !== undefined) result.message = error.relayMessage;
    return result;
  }
  return { code: "vendor_failed" };
}

function resultDone(id: string, result: unknown): DoneFrame {
  const done: DoneFrame = { t: "done", id, ok: true, result: result === undefined ? null : result };
  return frameFits(done) ? done : failedDone(id);
}

function errorDone(id: string, error: unknown): DoneFrame {
  const done: DoneFrame = { t: "done", id, ok: false, error: doneErrorFrom(error) };
  return frameFits(done) ? done : failedDone(id);
}

function failedDone(id: string): DoneFrame {
  return { t: "done", id, ok: false, error: { code: "vendor_failed" } };
}

function frameFits(frame: DoneFrame): boolean {
  try {
    return Buffer.byteLength(encode(frame), "utf8") <= MAX_FRAME_BYTES;
  } catch {
    return false;
  }
}

function closeWebSocket(ws: WebSocket, code: number, reason: string): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      resolve();
    };
    ws.once("close", finish);
    timer = setTimeout(() => {
      timer = undefined;
      try {
        ws.terminate();
      } catch {
        // The socket is already gone.
      }
    }, 1000);
    try {
      ws.close(code, reason);
    } catch {
      try {
        ws.terminate();
      } catch {
        // The socket is already gone.
      }
    }
    if (ws.readyState === WebSocket.CLOSED) finish();
  });
}
