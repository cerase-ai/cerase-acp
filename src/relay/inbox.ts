// The box's messages on disk: one append-only file, duplicates remembered,
// waiting messages in the vendor's order, and torn lines dropped.

import * as nodeFs from "node:fs";
import { join } from "node:path";
import { compareOrder } from "./protocol.js";

const INBOX_FILE = "inbox.jsonl";
const TEMP_FILE = ".inbox.jsonl.tmp";
const KEY_TTL_MS = 48 * 60 * 60 * 1000;
const COMPACT_DEAD_LINES = 1000;
const COMPACT_DEAD_BYTES = 1024 * 1024;

export type InboxEvent = Record<string, unknown>;

export interface InboxFs {
  chmodSync(path: string, mode: number): void;
  closeSync(fd: number): void;
  existsSync(path: string): boolean;
  fstatSync(fd: number): { size: number };
  fsyncSync(fd: number): void;
  ftruncateSync(fd: number, length: number): void;
  mkdirSync(path: string, options: { recursive: boolean; mode: number }): void;
  openSync(path: string, flags: string, mode?: number): number;
  readFileSync(path: string, encoding: "utf8"): string;
  renameSync(oldPath: string, newPath: string): void;
  writeSync(fd: number, buffer: Buffer, offset: number, length: number): number;
}

const defaultFs: InboxFs = {
  chmodSync: (path, mode) => nodeFs.chmodSync(path, mode),
  closeSync: (fd) => nodeFs.closeSync(fd),
  existsSync: (path) => nodeFs.existsSync(path),
  fstatSync: (fd) => nodeFs.fstatSync(fd),
  fsyncSync: (fd) => nodeFs.fsyncSync(fd),
  ftruncateSync: (fd, length) => nodeFs.ftruncateSync(fd, length),
  mkdirSync: (path, options) => {
    nodeFs.mkdirSync(path, options);
  },
  openSync: (path, flags, mode) => nodeFs.openSync(path, flags, mode),
  readFileSync: (path, encoding) => nodeFs.readFileSync(path, encoding),
  renameSync: (oldPath, newPath) => nodeFs.renameSync(oldPath, newPath),
  writeSync: (fd, buffer, offset, length) => nodeFs.writeSync(fd, buffer, offset, length),
};

interface EventFields {
  channel: string;
  route: string;
  vendor_id: string;
}

interface KeyRecord extends EventFields {
  at: number;
}

interface WaitingEntry {
  event: InboxEvent;
  at: number;
}

function fieldsOf(value: InboxEvent): EventFields | null {
  const { channel, route, vendor_id } = value;
  if (typeof channel !== "string" || typeof route !== "string" || typeof vendor_id !== "string") return null;
  return { channel, route, vendor_id };
}

function keyOf(fields: EventFields): string {
  return JSON.stringify([fields.channel, fields.route, fields.vendor_id]);
}

function fsyncDirectory(fs: InboxFs, dir: string): void {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export class Inbox {
  private readonly keys = new Map<string, KeyRecord>();
  private readonly waiting = new Map<string, WaitingEntry>();
  private queue: Promise<void> = Promise.resolve();
  private deadLines = 0;
  private deadBytes = 0;

  private constructor(
    private readonly dir: string,
    private readonly file: string,
    private readonly fs: InboxFs,
  ) {}

  static async open(dir: string, overrides?: Partial<InboxFs>): Promise<Inbox> {
    const fs: InboxFs = { ...defaultFs, ...overrides };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const file = join(dir, INBOX_FILE);
    if (!fs.existsSync(file)) {
      const fd = fs.openSync(file, "w", 0o600);
      fs.closeSync(fd);
      fsyncDirectory(fs, dir);
    } else {
      fs.chmodSync(file, 0o600);
    }
    const inbox = new Inbox(dir, file, fs);
    inbox.load();
    return inbox;
  }

  /** Keep an event once, answering duplicate for a key remembered within 48 hours. */
  accept(event: InboxEvent): Promise<"new" | "duplicate"> {
    return this.serialize(() => this.acceptNow(event));
  }

  /** The waiting event with the lowest order for a route, or null. */
  next(route: string): InboxEvent | null {
    let best: WaitingEntry | null = null;
    for (const entry of this.waiting.values()) {
      if (entry.event.route !== route) continue;
      if (best === null || compareOrder(String(entry.event.order ?? "0"), String(best.event.order ?? "0")) < 0) {
        best = entry;
      }
    }
    return best ? best.event : null;
  }

  /** The highest vendor id remembered for a route, or null. */
  lastVendorId(route: string): string | null {
    let highest: string | null = null;
    for (const record of this.keys.values()) {
      if (record.route !== route) continue;
      if (highest === null || compareOrder(record.vendor_id, highest) > 0) highest = record.vendor_id;
    }
    return highest;
  }

  /** Mark an event as started: it stops waiting, its key stays. */
  started(event: InboxEvent): Promise<void> {
    return this.serialize(() => this.startedNow(event));
  }

  /** The routes that still have a waiting event. */
  routesWaiting(): string[] {
    const routes = new Set<string>();
    for (const entry of this.waiting.values()) {
      if (typeof entry.event.route === "string") routes.add(entry.event.route);
    }
    return [...routes];
  }

  private serialize<T>(fn: () => T): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private acceptNow(event: InboxEvent): "new" | "duplicate" {
    const fields = fieldsOf(event);
    if (!fields) throw new Error("invalid event");
    const key = keyOf(fields);
    const now = Date.now();
    const existing = this.keys.get(key);
    if (this.waiting.has(key) || (existing && now - existing.at < KEY_TTL_MS)) return "duplicate";

    const stored: InboxEvent = { ...event };
    delete stored._at;
    this.appendLine(JSON.stringify({ ...stored, _at: now }));
    this.keys.set(key, { ...fields, at: now });
    this.waiting.set(key, { event: stored, at: now });
    this.maybeCompact();
    return "new";
  }

  private startedNow(event: InboxEvent): void {
    const fields = fieldsOf(event);
    if (!fields) return;
    const key = keyOf(fields);
    const entry = this.waiting.get(key);
    if (!entry) return;
    const marker = JSON.stringify({
      t: "inbox-started",
      channel: fields.channel,
      route: fields.route,
      vendor_id: fields.vendor_id,
    });
    this.appendLine(marker);
    this.waiting.delete(key);
    this.deadLines += 1;
    this.deadBytes += Buffer.byteLength(marker) + Buffer.byteLength(JSON.stringify(entry.event));
    this.maybeCompact();
  }

  private load(): void {
    const content = this.fs.readFileSync(this.file, "utf8");
    if (content.length === 0) return;

    let clean = true;
    let sawStarted = false;
    let body = content;
    if (!body.endsWith("\n")) {
      clean = false;
      const cut = body.lastIndexOf("\n");
      body = cut < 0 ? "" : body.slice(0, cut + 1);
      this.truncateTo(Buffer.byteLength(body, "utf8"));
    }

    for (const line of body.split("\n")) {
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        clean = false;
        continue;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        clean = false;
        continue;
      }
      const obj = parsed as InboxEvent;
      if (obj.t === "event") {
        const fields = fieldsOf(obj);
        if (!fields) {
          clean = false;
          continue;
        }
        const key = keyOf(fields);
        const at = typeof obj._at === "number" ? obj._at : Date.now();
        const event: InboxEvent = { ...obj };
        delete event._at;
        this.keys.set(key, { ...fields, at });
        this.waiting.set(key, { event, at });
      } else if (obj.t === "inbox-started") {
        const fields = fieldsOf(obj);
        if (fields) this.waiting.delete(keyOf(fields));
        sawStarted = true;
      } else if (obj.t === "inbox-key") {
        const fields = fieldsOf(obj);
        if (fields && typeof obj.at === "number") {
          this.keys.set(keyOf(fields), { ...fields, at: obj.at });
        }
      }
    }

    const now = Date.now();
    const hasExpiredKey = [...this.keys.values()].some((record) => now - record.at >= KEY_TTL_MS);
    if (!clean || sawStarted || hasExpiredKey) this.compact();
  }

  private maybeCompact(): void {
    if (this.deadLines >= COMPACT_DEAD_LINES || this.deadBytes >= COMPACT_DEAD_BYTES) {
      this.compact();
    }
  }

  /** Rewrite the file without what is finished; a full disk leaves the present file as it is. */
  private compact(): void {
    try {
      this.compactNow();
    } catch {
      // The rename is the last write, so the file still holds every line.
    }
  }

  private compactNow(): void {
    const now = Date.now();
    const lines: string[] = [];
    const waitingKeys = new Set<string>();
    for (const [key, entry] of this.waiting) {
      waitingKeys.add(key);
      lines.push(JSON.stringify({ ...entry.event, _at: entry.at }));
    }
    for (const [key, record] of [...this.keys]) {
      if (waitingKeys.has(key)) continue;
      if (now - record.at >= KEY_TTL_MS) {
        this.keys.delete(key);
        continue;
      }
      lines.push(
        JSON.stringify({
          t: "inbox-key",
          channel: record.channel,
          route: record.route,
          vendor_id: record.vendor_id,
          at: record.at,
        }),
      );
    }
    this.writeAtomic(lines);
    this.deadLines = 0;
    this.deadBytes = 0;
  }

  private writeAtomic(lines: string[]): void {
    const tmp = join(this.dir, TEMP_FILE);
    const fd = this.fs.openSync(tmp, "w", 0o600);
    try {
      if (lines.length > 0) this.writeAll(fd, `${lines.join("\n")}\n`);
      this.fs.fsyncSync(fd);
    } finally {
      this.fs.closeSync(fd);
    }
    this.fs.renameSync(tmp, this.file);
    fsyncDirectory(this.fs, this.dir);
  }

  /** Cut a half-written last line, so the next line never joins it. */
  private truncateTo(length: number): void {
    const fd = this.fs.openSync(this.file, "r+");
    try {
      this.fs.ftruncateSync(fd, length);
      this.fs.fsyncSync(fd);
    } finally {
      this.fs.closeSync(fd);
    }
  }

  private appendLine(line: string): void {
    const data = `${line}\n`;
    const fd = this.fs.openSync(this.file, "a", 0o600);
    let size: number | undefined;
    try {
      size = this.fs.fstatSync(fd).size;
      this.writeAll(fd, data);
      this.fs.fsyncSync(fd);
    } catch (error) {
      if (size !== undefined) {
        try {
          this.fs.ftruncateSync(fd, size);
        } catch {
          // The original write error is the one worth reporting.
        }
      }
      throw error;
    } finally {
      this.fs.closeSync(fd);
    }
  }

  private writeAll(fd: number, text: string): void {
    const buffer = Buffer.from(text, "utf8");
    let offset = 0;
    while (offset < buffer.length) {
      const written = this.fs.writeSync(fd, buffer, offset, buffer.length - offset);
      if (written <= 0) throw new Error("short write");
      offset += written;
    }
  }
}
