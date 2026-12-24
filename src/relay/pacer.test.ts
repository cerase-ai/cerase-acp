// The pacer: one budget for the vendor, shared between the two relay copies,
// with fair turns, priorities and a bounded queue per machine.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pacer, PacerBusyError, PacerDroppedError, type PacerOptions, type Priority } from "./pacer.js";
import { VendorError } from "./server.js";

type RetryScope = "chat" | "app";

interface ScopedRetryOptions {
  retryAfterMs?: number;
  message?: string;
  scope?: RetryScope;
}

// VendorError gains the scope option in the implementation step; this alias
// keeps these tests compiling both before and after that change.
const ScopedVendorError = VendorError as unknown as new (code: string, options?: ScopedRetryOptions) => VendorError;

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

function rateLimited(scope: RetryScope): VendorError {
  return new ScopedVendorError("rate_limited", { retryAfterMs: 3000, scope });
}

function makePacer(overrides: Partial<PacerOptions> = {}): Pacer {
  return new Pacer({
    callsPerSecond: 25,
    share: () => 0.5,
    maxWaitingPerMachine: 200,
    ...overrides,
  });
}

interface JobOptions {
  machine?: string;
  chat?: string;
  priority?: Priority;
  perform?: () => Promise<unknown>;
}

function runJob(pacer: Pacer, options: JobOptions = {}): Promise<unknown> {
  return pacer.run({
    machine: options.machine ?? "m1",
    chat: options.chat ?? "c1",
    priority: options.priority ?? "answer",
    perform: options.perform ?? (async () => undefined),
  });
}

describe("Pacer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts calls at the shared rate and doubles when the share becomes 1", async () => {
    let share = 0.5;
    const pacer = makePacer({
      callsPerSecond: 25,
      share: () => share,
      maxWaitingPerMachine: 100_000,
    });
    const starts: number[] = [];
    for (let index = 0; index < 1000; index += 1) {
      void settle(
        runJob(pacer, {
          chat: `chat-${index}`,
          perform: async () => {
            starts.push(Date.now());
          },
        }),
      );
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(starts.length).toBeGreaterThanOrEqual(120);
    expect(starts.length).toBeLessThanOrEqual(130);
    for (let left = 0; left < starts.length; left += 1) {
      let inWindow = 0;
      for (let right = left; right < starts.length; right += 1) {
        if (starts[right]! - starts[left]! < 1000) inWindow += 1;
      }
      expect(inWindow).toBeLessThanOrEqual(13);
    }

    const beforeShareChange = starts.length;
    share = 1;
    await vi.advanceTimersByTimeAsync(1000);
    const afterShareChange = starts.length;
    expect(afterShareChange - beforeShareChange).toBeGreaterThanOrEqual(20);
    expect(afterShareChange - beforeShareChange).toBeLessThanOrEqual(30);
    pacer.stop();
  });

  it("starts a call on an idle pacer at once without a timer", async () => {
    const pacer = makePacer();
    let started = false;
    const result = runJob(pacer, {
      perform: async () => {
        started = true;
        return "now";
      },
    });
    // An idle pacer must not arm a timer; the promise has to settle by microtasks alone.
    expect(vi.getTimerCount()).toBe(0);
    await expect(result).resolves.toBe("now");
    expect(started).toBe(true);
    pacer.stop();
  });

  it("gives a newly queued machine a turn within two calls", async () => {
    const pacer = makePacer({ callsPerSecond: 25, share: () => 0.5 });
    const starts: string[] = [];
    for (let index = 0; index < 199; index += 1) {
      void settle(
        runJob(pacer, {
          machine: "A",
          chat: `a-${index}`,
          perform: async () => {
            starts.push("A");
          },
        }),
      );
    }
    const beforeB = starts.length;
    void settle(
      runJob(pacer, {
        machine: "B",
        chat: "b-0",
        perform: async () => {
          starts.push("B");
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    const bIndex = starts.indexOf("B");
    expect(bIndex).toBeGreaterThanOrEqual(0);
    expect(bIndex - beforeB).toBeLessThanOrEqual(2);
    pacer.stop();
  });

  it("starts waiting answers before statuses and statuses before typing across machines", async () => {
    const pacer = makePacer({ callsPerSecond: 25, share: () => 0.5 });
    const order: string[] = [];
    void settle(
      runJob(pacer, {
        machine: "seed",
        chat: "seed",
        perform: async () => {
          order.push("seed");
        },
      }),
    );
    const jobs: Array<{ label: string; machine: string; chat: string; priority: Priority }> = [
      { label: "A-status", machine: "A", chat: "a1", priority: "status" },
      { label: "A-typing", machine: "A", chat: "a2", priority: "typing" },
      { label: "B-answer", machine: "B", chat: "b1", priority: "answer" },
      { label: "B-status", machine: "B", chat: "b2", priority: "status" },
      { label: "C-typing", machine: "C", chat: "c1", priority: "typing" },
      { label: "C-answer", machine: "C", chat: "c2", priority: "answer" },
    ];
    for (const job of jobs) {
      void settle(
        runJob(pacer, {
          machine: job.machine,
          chat: job.chat,
          priority: job.priority,
          perform: async () => {
            order.push(job.label);
          },
        }),
      );
    }
    await vi.advanceTimersByTimeAsync(2000);
    const priorityByLabel = new Map(jobs.map((job) => [job.label, job.priority]));
    const waitingOrder = order.filter((label) => label !== "seed");
    expect(waitingOrder).toHaveLength(jobs.length);
    const indicesOf = (priority: Priority): number[] =>
      waitingOrder
        .map((label, index) => (priorityByLabel.get(label) === priority ? index : -1))
        .filter((index) => index >= 0);
    const answers = indicesOf("answer");
    const statuses = indicesOf("status");
    const typings = indicesOf("typing");
    expect(answers.length).toBeGreaterThan(0);
    expect(statuses.length).toBeGreaterThan(0);
    expect(typings.length).toBeGreaterThan(0);
    expect(Math.max(...answers)).toBeLessThan(Math.min(...statuses));
    expect(Math.max(...statuses)).toBeLessThan(Math.min(...typings));
    pacer.stop();
  });

  it("takes turns between machines within one priority", async () => {
    const pacer = makePacer({ callsPerSecond: 25, share: () => 0.5 });
    const starts: string[] = [];
    void settle(
      runJob(pacer, {
        machine: "seed",
        chat: "seed",
        perform: async () => undefined,
      }),
    );
    for (const machine of ["A", "B", "C"]) {
      for (const round of [0, 1]) {
        void settle(
          runJob(pacer, {
            machine,
            chat: `${machine}-${round}`,
            priority: "status",
            perform: async () => {
              starts.push(machine);
            },
          }),
        );
      }
    }
    await vi.advanceTimersByTimeAsync(2000);
    expect(starts).toHaveLength(6);
    expect(new Set(starts.slice(0, 3)).size).toBe(3);
    expect(new Set(starts.slice(3, 6)).size).toBe(3);
    for (let index = 1; index < starts.length; index += 1) {
      expect(starts[index]).not.toBe(starts[index - 1]);
    }
    pacer.stop();
  });

  it("keeps same-chat calls in order and lets another chat overlap", async () => {
    const pacer = makePacer({ callsPerSecond: 1000, share: () => 1 });
    const started: string[] = [];
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const first = settle(
      runJob(pacer, {
        machine: "m1",
        chat: "c1",
        perform: () => {
          started.push("first");
          return new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        },
      }),
    );
    const second = settle(
      runJob(pacer, {
        machine: "m1",
        chat: "c1",
        perform: () => {
          started.push("second");
          return new Promise<void>((resolve) => {
            releaseSecond = resolve;
          });
        },
      }),
    );
    const other = settle(
      runJob(pacer, {
        machine: "m1",
        chat: "c2",
        perform: async () => {
          started.push("other");
          return "other";
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(started).toContain("first");
    expect(started).toContain("other");
    expect(started).not.toContain("second");
    releaseFirst();
    await vi.advanceTimersByTimeAsync(50);
    expect(started).toContain("second");
    expect(started.indexOf("first")).toBeLessThan(started.indexOf("second"));
    releaseSecond();
    await vi.advanceTimersByTimeAsync(50);
    await expect(first).resolves.toEqual({ ok: true, value: undefined });
    await expect(second).resolves.toEqual({ ok: true, value: undefined });
    await expect(other).resolves.toEqual({ ok: true, value: "other" });
    pacer.stop();
  });

  it("rejects the 201st waiting call of a machine as busy and still accepts another machine", async () => {
    const pacer = makePacer({ callsPerSecond: 1, share: () => 1, maxWaitingPerMachine: 200 });
    void settle(
      runJob(pacer, {
        machine: "A",
        chat: "running",
        perform: () => new Promise(() => {}),
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    // A call that already started is not waiting.
    expect(pacer.waiting("A")).toBe(0);
    const waiting: Array<Promise<Settled<unknown>>> = [];
    for (let index = 0; index < 200; index += 1) {
      waiting.push(
        settle(
          runJob(pacer, {
            machine: "A",
            chat: `a-${index}`,
            perform: async () => undefined,
          }),
        ),
      );
    }
    expect(pacer.waiting("A")).toBe(200);
    const overflow = await settle(
      runJob(pacer, {
        machine: "A",
        chat: "overflow",
        perform: async () => undefined,
      }),
    );
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.error).toBeInstanceOf(PacerBusyError);
    expect(pacer.waiting("A")).toBe(200);

    let otherSettled = false;
    const other = settle(
      runJob(pacer, {
        machine: "B",
        chat: "b-0",
        perform: async () => "ok",
      }),
    );
    void other.then(() => {
      otherSettled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(otherSettled).toBe(false);
    expect(pacer.waiting("B")).toBe(1);

    pacer.stop();
    const results = await Promise.all(waiting);
    for (const result of results) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBeInstanceOf(PacerDroppedError);
    }
    const otherResult = await other;
    expect(otherResult.ok).toBe(false);
    if (!otherResult.ok) expect(otherResult.error).toBeInstanceOf(PacerDroppedError);
  });

  it("drops a machine's oldest waiting typing when an answer or status needs its place", async () => {
    const pacer = makePacer({ callsPerSecond: 1, share: () => 1, maxWaitingPerMachine: 2 });
    void settle(
      runJob(pacer, {
        machine: "A",
        chat: "running",
        perform: () => new Promise(() => {}),
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    const firstTyping = settle(
      runJob(pacer, { machine: "A", chat: "t1", priority: "typing", perform: async () => "t1" }),
    );
    const secondTyping = settle(
      runJob(pacer, { machine: "A", chat: "t2", priority: "typing", perform: async () => "t2" }),
    );
    expect(pacer.waiting("A")).toBe(2);

    const answer = settle(runJob(pacer, { machine: "A", chat: "a1", priority: "answer", perform: async () => "a1" }));
    const firstResult = await firstTyping;
    expect(firstResult.ok).toBe(false);
    if (!firstResult.ok) expect(firstResult.error).toBeInstanceOf(PacerDroppedError);
    expect(pacer.waiting("A")).toBe(2);

    let secondSettled = false;
    void secondTyping.then(() => {
      secondSettled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(secondSettled).toBe(false);

    const status = settle(runJob(pacer, { machine: "A", chat: "s1", priority: "status", perform: async () => "s1" }));
    const secondResult = await secondTyping;
    expect(secondResult.ok).toBe(false);
    if (!secondResult.ok) expect(secondResult.error).toBeInstanceOf(PacerDroppedError);
    expect(pacer.waiting("A")).toBe(2);

    let answerSettled = false;
    void answer.then(() => {
      answerSettled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(answerSettled).toBe(false);

    const busy = await settle(
      runJob(pacer, { machine: "A", chat: "a2", priority: "answer", perform: async () => "a2" }),
    );
    expect(busy.ok).toBe(false);
    if (!busy.ok) expect(busy.error).toBeInstanceOf(PacerBusyError);
    pacer.stop();
    await Promise.all([answer, status]);
  });

  it("drops a typing call that has waited five seconds and never starts it", async () => {
    const pacer = makePacer({ callsPerSecond: 1, share: () => 1 });
    void settle(
      runJob(pacer, {
        machine: "A",
        chat: "running",
        perform: () => new Promise(() => {}),
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    // Enough answers ahead of the typing call that its turn would come after five seconds.
    for (let index = 0; index < 10; index += 1) {
      void settle(
        runJob(pacer, {
          machine: "A",
          chat: `a-${index}`,
          priority: "answer",
          perform: async () => undefined,
        }),
      );
    }
    let typingStarted = false;
    let typingSettled = false;
    const typing = settle(
      runJob(pacer, {
        machine: "A",
        chat: "typing",
        priority: "typing",
        perform: async () => {
          typingStarted = true;
        },
      }),
    );
    void typing.then(() => {
      typingSettled = true;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(typingSettled).toBe(false);
    expect(typingStarted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await typing;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(PacerDroppedError);
    expect(typingStarted).toBe(false);
    pacer.stop();
  });

  it("retries a chat after its retry-after, lets other chats continue and stops after three attempts", async () => {
    const pacer = makePacer({ callsPerSecond: 1000, share: () => 1 });
    const attempts: number[] = [];
    const started: string[] = [];
    const sameChatStarts: number[] = [];
    const call = settle(
      runJob(pacer, {
        machine: "m1",
        chat: "slow",
        perform: async () => {
          attempts.push(Date.now());
          throw rateLimited("chat");
        },
      }),
    );
    void settle(
      runJob(pacer, {
        machine: "m1",
        chat: "other",
        perform: async () => {
          started.push("other");
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(attempts).toHaveLength(1);
    expect(started).toEqual(["other"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempts).toHaveLength(1);

    void settle(
      runJob(pacer, {
        machine: "m1",
        chat: "another",
        perform: async () => {
          started.push("another");
        },
      }),
    );
    void settle(
      runJob(pacer, {
        machine: "m1",
        chat: "slow",
        priority: "status",
        perform: async () => {
          sameChatStarts.push(Date.now());
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(started).toContain("another");
    expect(attempts).toHaveLength(1);
    expect(sameChatStarts).toHaveLength(0);

    const firstAttemptAt = attempts[0]!;
    const toJustBeforeRetry = firstAttemptAt + 2999 - Date.now();
    if (toJustBeforeRetry > 0) await vi.advanceTimersByTimeAsync(toJustBeforeRetry);
    expect(attempts).toHaveLength(1);
    expect(sameChatStarts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(3000);

    const secondAttemptAt = attempts[1]!;
    const toJustBeforeSecondRetry = secondAttemptAt + 2999 - Date.now();
    if (toJustBeforeSecondRetry > 0) await vi.advanceTimersByTimeAsync(toJustBeforeSecondRetry);
    expect(attempts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toHaveLength(3);
    expect(attempts[2]! - attempts[1]!).toBeGreaterThanOrEqual(3000);

    const result = await call;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(VendorError);
      expect((result.error as VendorError).code).toBe("rate_limited");
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempts).toHaveLength(3);
    pacer.stop();
  });

  it("starts nothing on any chat during an app-wide retry-after", async () => {
    const pacer = makePacer({ callsPerSecond: 1000, share: () => 1 });
    const starts: Array<{ chat: string; at: number }> = [];
    let slowAttempts = 0;
    const slow = settle(
      runJob(pacer, {
        machine: "m1",
        chat: "slow",
        perform: async () => {
          slowAttempts += 1;
          starts.push({ chat: "slow", at: Date.now() });
          if (slowAttempts === 1) throw rateLimited("app");
          return "ok";
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(slowAttempts).toBe(1);
    const firstAttemptAt = starts[0]!.at;

    const other = settle(
      runJob(pacer, {
        machine: "m1",
        chat: "other",
        perform: async () => {
          starts.push({ chat: "other", at: Date.now() });
          return "ok";
        },
      }),
    );
    const toJustBeforeRetry = firstAttemptAt + 2999 - Date.now();
    if (toJustBeforeRetry > 0) await vi.advanceTimersByTimeAsync(toJustBeforeRetry);
    expect(starts).toHaveLength(1);
    expect(slowAttempts).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(starts.filter((start) => start.chat === "other")).toHaveLength(1);
    expect(slowAttempts).toBe(2);
    for (const start of starts.slice(1)) {
      expect(start.at - firstAttemptAt).toBeGreaterThanOrEqual(3000);
    }
    await expect(slow).resolves.toEqual({ ok: true, value: "ok" });
    await expect(other).resolves.toEqual({ ok: true, value: "ok" });
    pacer.stop();
  });

  it("rejects the caller once for another error and frees the chat", async () => {
    const pacer = makePacer({ callsPerSecond: 1000, share: () => 1 });
    let attempts = 0;
    const first = settle(
      runJob(pacer, {
        machine: "m1",
        chat: "c1",
        perform: async () => {
          attempts += 1;
          throw new Error("boom");
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(10);
    const result = await first;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(Error);
      expect((result.error as Error).message).toBe("boom");
    }
    expect(attempts).toBe(1);

    let secondStarted = false;
    const second = settle(
      runJob(pacer, {
        machine: "m1",
        chat: "c1",
        perform: async () => {
          secondStarted = true;
          return "next";
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(10);
    await expect(second).resolves.toEqual({ ok: true, value: "next" });
    expect(secondStarted).toBe(true);
    expect(attempts).toBe(1);
    pacer.stop();
  });

  it("rejects everything that waits on stop", async () => {
    const pacer = makePacer({ callsPerSecond: 1, share: () => 1 });
    void settle(
      runJob(pacer, {
        machine: "seed",
        chat: "seed",
        perform: () => new Promise(() => {}),
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    const waiting = [
      settle(runJob(pacer, { machine: "A", chat: "a1", perform: async () => "a1" })),
      settle(runJob(pacer, { machine: "A", chat: "a2", perform: async () => "a2" })),
      settle(runJob(pacer, { machine: "B", chat: "b1", perform: async () => "b1" })),
    ];
    expect(pacer.waiting("A")).toBe(2);
    expect(pacer.waiting("B")).toBe(1);
    pacer.stop();
    const results = await Promise.all(waiting);
    for (const result of results) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBeInstanceOf(PacerDroppedError);
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(pacer.waiting("A")).toBe(0);
    expect(pacer.waiting("B")).toBe(0);
  });

  it("reports the most calls started in one second and resets after reading", async () => {
    const pacer = makePacer({ callsPerSecond: 10, share: () => 1 });
    for (let index = 0; index < 50; index += 1) {
      void settle(runJob(pacer, { machine: "m1", chat: `c-${index}`, perform: async () => undefined }));
    }
    await vi.advanceTimersByTimeAsync(1000);
    const firstPeak = pacer.peakPerSecond();
    expect(firstPeak).toBeGreaterThanOrEqual(9);
    expect(firstPeak).toBeLessThanOrEqual(11);
    expect(pacer.peakPerSecond()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    const secondPeak = pacer.peakPerSecond();
    expect(secondPeak).toBeGreaterThanOrEqual(9);
    expect(secondPeak).toBeLessThanOrEqual(11);
    pacer.stop();
  });

  it("goes on after two app-wide limits that overlap, the second one longer", async () => {
    const pacer = makePacer({ callsPerSecond: 100, share: () => 1 });
    const starts: string[] = [];
    const limitedOnce = (name: string, answerAfterMs: number, retryAfterMs: number) => {
      let calls = 0;
      return async () => {
        starts.push(name);
        calls += 1;
        if (calls > 1) return name;
        await new Promise((resolve) => setTimeout(resolve, answerAfterMs));
        throw new ScopedVendorError("rate_limited", { retryAfterMs, scope: "app" });
      };
    };
    const first = settle(runJob(pacer, { chat: "a", perform: limitedOnce("a", 100, 1000) }));
    const second = settle(runJob(pacer, { chat: "b", perform: limitedOnce("b", 200, 3000) }));
    await vi.advanceTimersByTimeAsync(500);
    const third = settle(runJob(pacer, { chat: "c", perform: async () => starts.push("c") }));
    await vi.advanceTimersByTimeAsync(2600);
    expect(starts).toEqual(["a", "b"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(starts).toHaveLength(5);
    expect((await Promise.all([first, second, third])).every((result) => result.ok)).toBe(true);
    pacer.stop();
  });

  it("starts what waits once a share of zero grows, with no new call", async () => {
    let share = 0;
    const pacer = makePacer({ callsPerSecond: 10, share: () => share });
    const starts: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      void settle(runJob(pacer, { chat: `c-${index}`, perform: async () => starts.push(index) }));
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(starts).toHaveLength(1);
    share = 1;
    await vi.advanceTimersByTimeAsync(2000);
    expect(starts).toEqual([0, 1, 2]);
    pacer.stop();
  });

  it("keeps nothing about a chat or a machine with no call left", async () => {
    const pacer = makePacer({ callsPerSecond: 1000, share: () => 1 });
    const kept = pacer as unknown as { chats: Map<string, unknown>; machines: Map<string, unknown> };
    let limited = false;
    const done = [
      settle(
        runJob(pacer, {
          machine: "limited",
          perform: async () => {
            if (limited) return undefined;
            limited = true;
            throw rateLimited("chat");
          },
        }),
      ),
    ];
    for (let index = 0; index < 200; index += 1) {
      done.push(settle(runJob(pacer, { machine: `m-${index}`, chat: `c-${index}` })));
    }
    done.push(settle(runJob(pacer, { machine: "typist", chat: "x", priority: "typing" })));
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all(done);
    expect(kept.chats.size).toBe(0);
    expect(kept.machines.size).toBe(0);
    pacer.stop();
  });

  it("counts an hour of calls, their peak, the vendor's limits, the refusals and the longest wait", async () => {
    const pacer = makePacer({ callsPerSecond: 2, share: () => 0.5, maxWaitingPerMachine: 2 });
    expect(pacer.usage()).toEqual({
      limit_per_second: 1,
      calls: 0,
      peak_per_second: 0,
      limited: 0,
      refused: 0,
      longest_wait_ms: 0,
    });

    const settled = [
      settle(runJob(pacer, { chat: "a" })),
      settle(runJob(pacer, { chat: "b" })),
      settle(runJob(pacer, { chat: "c" })),
      settle(runJob(pacer, { chat: "d" })),
    ];
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all(settled);

    expect(pacer.usage()).toEqual({
      limit_per_second: 1,
      calls: 3,
      peak_per_second: 1,
      limited: 0,
      refused: 1,
      longest_wait_ms: 2000,
    });
    pacer.stop();
  });

  it("counts each limit the vendor imposes, and each retry as a call", async () => {
    const pacer = makePacer({ share: () => 1 });
    let attempts = 0;
    const settled = settle(
      runJob(pacer, {
        perform: async () => {
          attempts += 1;
          if (attempts < 3) throw rateLimited("chat");
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(7000);
    await settled;

    expect(pacer.usage()).toMatchObject({ calls: 3, limited: 2, longest_wait_ms: 0 });
    pacer.stop();
  });

  it("forgets what is older than an hour", async () => {
    const pacer = makePacer();
    await runJob(pacer);
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(pacer.usage().calls).toBe(1);
    await runJob(pacer);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(pacer.usage()).toMatchObject({ calls: 1, peak_per_second: 1 });
    pacer.stop();
  });
});
