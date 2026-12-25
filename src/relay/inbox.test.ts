// The box's messages on disk: one append-only file, duplicates remembered,
// waiting messages in the vendor's order, and torn lines dropped.

import {
  appendFileSync,
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  fsyncSync as realFsyncSync,
  openSync as realOpenSync,
  writeSync as realWriteSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Inbox, type InboxFs } from "./inbox.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-inbox-"));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function event(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    t: "event",
    id: "event-1",
    channel: "telegram",
    route: "route-1",
    vendor_id: "update-1",
    order: "1",
    sent_at: 1700000000000,
    payload: { text: "hello" },
    ...overrides,
  };
}

function inboxFile(): string {
  const files = readdirSync(dir).filter((name) => !name.startsWith("."));
  expect(files).toHaveLength(1);
  return join(dir, files[0]!);
}

describe("Inbox", () => {
  it("keeps its directory private and its one file private, one JSON line per event", async () => {
    chmodSync(dir, 0o755);
    const inbox = await Inbox.open(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);

    await inbox.accept(event());
    await inbox.accept(event({ id: "event-2", vendor_id: "update-2", order: "2" }));
    const file = inboxFile();
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).vendor_id).toBe("update-1");
    expect(JSON.parse(lines[1]!).vendor_id).toBe("update-2");
  });

  it("returns the waiting event with the lowest order for a route, or null", async () => {
    const inbox = await Inbox.open(dir);
    await inbox.accept(event({ id: "ten", vendor_id: "v10", order: "10", payload: { text: "ten" } }));
    await inbox.accept(event({ id: "nine", vendor_id: "v9", order: "9", payload: { text: "nine" } }));
    await inbox.accept(
      event({
        id: "dot",
        route: "route-2",
        vendor_id: "vd",
        order: "1700000000.000200",
        payload: { text: "dot" },
      }),
    );

    const first = inbox.next("route-1") as Record<string, unknown> | null;
    expect(first?.id).toBe("nine");
    expect(first?.payload).toEqual({ text: "nine" });
    expect((inbox.next("route-2") as Record<string, unknown>).id).toBe("dot");
    expect(inbox.next("missing-route")).toBeNull();
  });

  it("answers duplicate for the same channel, route and vendor id, and new for any other key", async () => {
    const inbox = await Inbox.open(dir);
    expect(await inbox.accept(event())).toBe("new");
    expect(await inbox.accept(event({ id: "other-id", order: "99" }))).toBe("duplicate");
    expect(await inbox.accept(event({ channel: "slack" }))).toBe("new");
    expect(await inbox.accept(event({ route: "route-2" }))).toBe("new");
    expect(await inbox.accept(event({ vendor_id: "update-2" }))).toBe("new");
  });

  it("keeps waiting events and duplicate keys across a restart", async () => {
    const first = await Inbox.open(dir);
    await first.accept(event({ id: "kept", payload: { text: "survives" } }));

    const second = await Inbox.open(dir);
    const next = second.next("route-1") as Record<string, unknown> | null;
    expect(next?.id).toBe("kept");
    expect(next?.payload).toEqual({ text: "survives" });
    expect(await second.accept(event({ id: "again" }))).toBe("duplicate");
  });

  it("remembers a key for 48 hours and forgets it after", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const inbox = await Inbox.open(dir);
    expect(await inbox.accept(event())).toBe("new");
    await inbox.started(event());

    vi.setSystemTime(new Date("2026-01-02T23:00:00.000Z"));
    expect(await inbox.accept(event({ id: "within" }))).toBe("duplicate");

    vi.setSystemTime(new Date("2026-01-03T01:00:00.000Z"));
    expect(await inbox.accept(event({ id: "after" }))).toBe("new");
  });

  it("drops a torn last line on open and keeps the rest", async () => {
    const first = await Inbox.open(dir);
    await first.accept(event({ id: "one", vendor_id: "v1", order: "1" }));
    await first.accept(event({ id: "two", vendor_id: "v2", order: "2" }));
    const file = inboxFile();
    appendFileSync(file, '{"t":"event","id":"torn-line-without-an-end');

    const second = await Inbox.open(dir);
    expect(readFileSync(file, "utf8")).not.toContain("torn-line-without-an-end");
    expect((second.next("route-1") as Record<string, unknown>).id).toBe("one");
    expect(await second.accept(event({ id: "one", vendor_id: "v1", order: "1" }))).toBe("duplicate");
    await second.accept(event({ id: "three", vendor_id: "v3", order: "3" }));
    const reopened = await Inbox.open(dir);
    expect((reopened.next("route-1") as Record<string, unknown>).id).toBe("one");
    expect(await reopened.accept(event({ id: "two", vendor_id: "v2", order: "2" }))).toBe("duplicate");
  });

  it("removes a started message from waiting but keeps its key", async () => {
    const inbox = await Inbox.open(dir);
    const message = event({ id: "started", vendor_id: "v1", order: "1" });
    await inbox.accept(message);
    const next = inbox.next("route-1") as Record<string, unknown>;
    expect(next.id).toBe("started");
    await inbox.started(next as never);
    expect(inbox.next("route-1")).toBeNull();
    expect(await inbox.accept(event({ id: "dup", vendor_id: "v1", order: "1" }))).toBe("duplicate");

    const reopened = await Inbox.open(dir);
    expect(reopened.next("route-1")).toBeNull();
    expect(await reopened.accept(event({ id: "dup", vendor_id: "v1", order: "1" }))).toBe("duplicate");
  });

  it("compacts dead lines so the message text leaves the file and the key stays", async () => {
    const inbox = await Inbox.open(dir);
    const count = 1000;
    for (let i = 0; i < count; i += 1) {
      const message = event({
        id: `event-${i}`,
        vendor_id: `vendor-${i}`,
        order: String(i + 1),
        payload: { text: `DEAD_PLANTED_TEXT_${i}` },
      });
      expect(await inbox.accept(message)).toBe("new");
    }
    for (let i = 0; i < count; i += 1) {
      const message = inbox.next("route-1") as Record<string, unknown>;
      expect(message.vendor_id).toBe(`vendor-${i}`);
      await inbox.started(message as never);
    }
    await inbox.accept(
      event({
        id: "live",
        vendor_id: "live-vendor",
        order: String(count + 1),
        payload: { text: "still waiting" },
      }),
    );

    const file = inboxFile();
    const content = readFileSync(file, "utf8");
    expect(content).not.toContain("DEAD_PLANTED_TEXT");
    expect(content).toContain("still waiting");
    expect(await inbox.accept(event({ id: "dup-0", vendor_id: "vendor-0", order: "1" }))).toBe("duplicate");

    const reopened = await Inbox.open(dir);
    expect(await reopened.accept(event({ id: "dup-1", vendor_id: "vendor-1", order: "2" }))).toBe("duplicate");
  }, 20000);

  it("gives the highest vendor id remembered for a route, comparing as numbers", async () => {
    const inbox = await Inbox.open(dir);
    await inbox.accept(event({ id: "a", vendor_id: "9", order: "9" }));
    await inbox.accept(event({ id: "b", vendor_id: "100000000000000000000", order: "100000000000000000000" }));
    await inbox.accept(event({ id: "c", vendor_id: "99999999999999999999", order: "99999999999999999999" }));
    await inbox.accept(event({ id: "d", route: "route-2", vendor_id: "999999999999999999999" }));
    expect(inbox.lastVendorId("route-1")).toBe("100000000000000000000");
    expect(inbox.lastVendorId("route-2")).toBe("999999999999999999999");
    expect(inbox.lastVendorId("missing-route")).toBeNull();
    const first = inbox.next("route-1")!;
    await inbox.started(first);
    expect(inbox.lastVendorId("route-1")).toBe("100000000000000000000");

    const reopened = await Inbox.open(dir);
    expect(reopened.lastVendorId("route-1")).toBe("100000000000000000000");
  });

  it("lists the routes that have waiting events", async () => {
    const inbox = await Inbox.open(dir);
    await inbox.accept(event({ id: "a", route: "route-b", vendor_id: "vb" }));
    await inbox.accept(event({ id: "b", route: "route-a", vendor_id: "va" }));
    await inbox.accept(event({ id: "c", route: "route-a", vendor_id: "vc", order: "2" }));
    expect(inbox.routesWaiting().sort()).toEqual(["route-a", "route-b"]);

    const first = inbox.next("route-a") as Record<string, unknown>;
    await inbox.started(first as never);
    expect(inbox.routesWaiting().sort()).toEqual(["route-a", "route-b"]);
    const second = inbox.next("route-a") as Record<string, unknown>;
    await inbox.started(second as never);
    expect(inbox.routesWaiting()).toEqual(["route-b"]);
  });

  it("keeps memory unchanged and truncates a failed write so the next delivery is new", async () => {
    let fail = true;
    const fs: Partial<InboxFs> = {
      writeSync: (fd, buffer, offset, length) => {
        if (fail) {
          fail = false;
          realWriteSync(fd, buffer, offset, Math.min(length, 7));
          throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        }
        return realWriteSync(fd, buffer, offset, length);
      },
    };
    const inbox = await Inbox.open(dir, fs);
    await expect(inbox.accept(event())).rejects.toThrow("disk full");
    expect(inbox.next("route-1")).toBeNull();
    expect(readFileSync(inboxFile(), "utf8")).toBe("");
    expect(await inbox.accept(event())).toBe("new");
    const lines = readFileSync(inboxFile(), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).vendor_id).toBe("update-1");
  });

  it("keeps a started message waiting when its marker write fails", async () => {
    let fail = false;
    const fs: Partial<InboxFs> = {
      writeSync: (fd, buffer, offset, length) => {
        if (fail) {
          fail = false;
          realWriteSync(fd, buffer, offset, Math.min(length, 5));
          throw new Error("disk full");
        }
        return realWriteSync(fd, buffer, offset, length);
      },
    };
    const inbox = await Inbox.open(dir, fs);
    await inbox.accept(event());
    const before = readFileSync(inboxFile(), "utf8");
    fail = true;
    await expect(inbox.started(inbox.next("route-1")!)).rejects.toThrow("disk full");
    expect(inbox.next("route-1")?.id).toBe("event-1");
    expect(readFileSync(inboxFile(), "utf8")).toBe(before);
    await inbox.started(inbox.next("route-1")!);
    expect(inbox.next("route-1")).toBeNull();
  });

  it("writes the whole line when the filesystem accepts short writes", async () => {
    let calls = 0;
    const fs: Partial<InboxFs> = {
      writeSync: (fd, buffer, offset, length) => {
        calls += 1;
        return realWriteSync(fd, buffer, offset, Math.min(length, 4));
      },
    };
    const inbox = await Inbox.open(dir, fs);
    expect(await inbox.accept(event())).toBe("new");
    expect(calls).toBeGreaterThan(1);
    const lines = readFileSync(inboxFile(), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).id).toBe("event-1");
  });

  it("compacts a started message when the inbox is reopened", async () => {
    const first = await Inbox.open(dir);
    const message = event({ id: "started-reopen", vendor_id: "v-start", payload: { text: "PLANTED_STARTED_TEXT" } });
    expect(await first.accept(message)).toBe("new");
    await first.started(first.next("route-1")!);
    expect(readFileSync(inboxFile(), "utf8")).toContain("PLANTED_STARTED_TEXT");
    const second = await Inbox.open(dir);
    expect(readFileSync(inboxFile(), "utf8")).not.toContain("PLANTED_STARTED_TEXT");
    expect(await second.accept(event({ id: "dup", vendor_id: "v-start" }))).toBe("duplicate");
  });

  it("fsyncs the directory after creating the inbox file", async () => {
    const paths = new Map<number, string>();
    const synced: string[] = [];
    const fs: Partial<InboxFs> = {
      openSync: (path, flags, mode) => {
        const fd = realOpenSync(path, flags, mode);
        paths.set(fd, path);
        return fd;
      },
      fsyncSync: (fd) => {
        const path = paths.get(fd);
        if (path) synced.push(path);
        realFsyncSync(fd);
      },
    };
    await Inbox.open(dir, fs);
    expect(synced).toContain(dir);
  });

  it("opens on a full disk and keeps a later message apart from a half-written line", async () => {
    const first = await Inbox.open(dir);
    await first.accept(event({ id: "a", vendor_id: "a", order: "1" }));
    await first.accept(event({ id: "b", vendor_id: "b", order: "2" }));
    await first.started(event({ id: "a", vendor_id: "a", order: "1" }));
    appendFileSync(inboxFile(), '{"t":"event","chan');
    let full = true;
    const inbox = await Inbox.open(dir, {
      writeSync: (fd, buffer, offset, length) => {
        if (full) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        return realWriteSync(fd, buffer, offset, length);
      },
    });
    expect(inbox.next("route-1")?.id).toBe("b");
    full = false;
    expect(await inbox.accept(event({ id: "c", vendor_id: "c", order: "3" }))).toBe("new");
    const again = await Inbox.open(dir);
    await again.started(event({ id: "b", vendor_id: "b", order: "2" }));
    expect(again.next("route-1")?.id).toBe("c");
  });

  it("keeps a message that waited longer than 48 hours, once", async () => {
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
    const first = await Inbox.open(dir);
    await first.accept(event());
    vi.setSystemTime(start + 72 * 60 * 60 * 1000);
    const inbox = await Inbox.open(dir);
    expect(inbox.next("route-1")?.id).toBe("event-1");
    expect(await inbox.accept(event())).toBe("duplicate");
  });
});
