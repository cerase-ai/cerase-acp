// The pacer: one budget for the vendor, shared between relay copies, with fair
// turns, priorities, per-chat serialization and a bounded queue per machine.

export type Priority = "answer" | "status" | "typing";

export interface PacerOptions {
  callsPerSecond: number;
  share: () => number;
  maxWaitingPerMachine: number;
}

export interface PacerJob {
  machine: string;
  chat: string;
  priority: Priority;
  perform: () => Promise<unknown>;
  /** Called as soon as the call is admitted, before it can start. */
  onQueued?: () => void;
}

/** The last hour of this copy's calls, beside the rate it holds itself to. */
export interface PacerUsage {
  limit_per_second: number;
  calls: number;
  peak_per_second: number;
  /** Calls the vendor answered with a wait. */
  limited: number;
  /** Calls refused because their machine had too many waiting. */
  refused: number;
  longest_wait_ms: number;
}

export class PacerBusyError extends Error {
  readonly code = "busy";

  constructor() {
    super("busy");
    this.name = "PacerBusyError";
  }
}

export class PacerDroppedError extends Error {
  readonly code = "dropped";

  constructor() {
    super("dropped");
    this.name = "PacerDroppedError";
  }
}

const PRIORITY_ORDER: readonly Priority[] = ["answer", "status", "typing"];
const MAX_ATTEMPTS = 3;
const TYPING_TTL_MS = 5000;
const TOKEN_EPSILON = 1e-9;
/** How often a rate of zero is read again: nothing else says it has grown. */
const ZERO_RATE_CHECK_MS = 500;
const MINUTE_MS = 60_000;
const USAGE_MINUTES = 60;

interface MinuteUsage {
  minute: number;
  calls: number;
  peak: number;
  limited: number;
  refused: number;
  longestWaitMs: number;
}

interface Job {
  queuedAt: number;
  machine: string;
  chat: string;
  priority: Priority;
  perform: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  attempts: number;
  dropped: boolean;
  settled: boolean;
  /** A call already admitted once; retries must not take a fresh queue slot. */
  retry: boolean;
  timer?: NodeJS.Timeout;
}

interface ChatState {
  machine: string;
  name: string;
  /** One FIFO per priority, so a chat's calls keep their arrival order. */
  queues: Map<Priority, JobQueue>;
  busy: boolean;
  restUntil: number;
  restTimer?: NodeJS.Timeout;
}

interface MachineState {
  waiting: number;
  /** Waiting calls that count against maxWaitingPerMachine. */
  counted: number;
  /** Waiting typing calls in arrival order, oldest first. */
  typing: Set<Job>;
}

interface PriorityState {
  /** Machines with at least one ready chat, in turn order. */
  machines: Set<string>;
  chatsByMachine: Map<string, Set<string>>;
}

interface RateLimitInfo {
  retryAfterMs: number;
  scope: "chat" | "app";
}

/** A deque whose front removal is constant time even for a long chat queue. */
class JobQueue {
  private items: Job[] = [];
  private head = 0;

  get length(): number {
    return this.items.length - this.head;
  }

  peek(): Job | undefined {
    return this.head < this.items.length ? this.items[this.head] : undefined;
  }

  push(job: Job): void {
    this.items.push(job);
  }

  unshift(job: Job): void {
    if (this.head > 0) {
      this.head -= 1;
      this.items[this.head] = job;
      return;
    }
    this.items.unshift(job);
  }

  shift(): Job | undefined {
    if (this.head >= this.items.length) return undefined;
    const job = this.items[this.head];
    this.head += 1;
    if (this.head === this.items.length) {
      this.items = [];
      this.head = 0;
    } else if (this.head >= 64 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return job;
  }

  drain(): Job[] {
    if (this.head >= this.items.length) return [];
    const jobs = this.items.slice(this.head);
    this.items = [];
    this.head = 0;
    return jobs;
  }
}

function firstOf<T>(values: Set<T>): T | undefined {
  const iterator = values.values().next();
  return iterator.done ? undefined : iterator.value;
}

function chatKey(machine: string, chat: string): string {
  return `${machine}\u0000${chat}`;
}

// Duck-typed so the pacer does not import the server module that imports it.
function rateLimitOf(error: unknown): RateLimitInfo | null {
  if (!(error instanceof Error)) return null;
  const candidate = error as { code?: unknown; retryAfterMs?: unknown; scope?: unknown };
  if (candidate.code !== "rate_limited") return null;
  const retryAfterMs =
    typeof candidate.retryAfterMs === "number" && Number.isFinite(candidate.retryAfterMs) && candidate.retryAfterMs > 0
      ? candidate.retryAfterMs
      : 0;
  return { retryAfterMs, scope: candidate.scope === "app" ? "app" : "chat" };
}

export class Pacer {
  private readonly callsPerSecond: number;
  private readonly share: () => number;
  private readonly maxWaitingPerMachine: number;

  private readonly machines = new Map<string, MachineState>();
  private readonly chats = new Map<string, ChatState>();
  private readonly ready: Record<Priority, PriorityState> = {
    answer: { machines: new Set(), chatsByMachine: new Map() },
    status: { machines: new Set(), chatsByMachine: new Map() },
    typing: { machines: new Set(), chatsByMachine: new Map() },
  };

  private readonly timers = new Set<NodeJS.Timeout>();
  private rateTimer?: NodeJS.Timeout;
  private appRestUntil = 0;
  private appRestTimer?: NodeJS.Timeout;

  // A capacity of one token keeps the burst small: an idle pacer starts at
  // once, while a busy one spaces starts by 1 / rate so no one-second window
  // can exceed the configured rate rounded up.
  private tokens = 1;
  private lastRefill: number;

  private recentStarts: number[] = [];
  private peak = 0;
  /** One entry per minute with a call in it, oldest first. */
  private minutes: MinuteUsage[] = [];
  private stopped = false;

  constructor(options: PacerOptions) {
    this.callsPerSecond = options.callsPerSecond;
    this.share = options.share;
    this.maxWaitingPerMachine = options.maxWaitingPerMachine;
    this.lastRefill = Date.now();
  }

  run(job: PacerJob): Promise<unknown> {
    if (this.stopped) return Promise.reject(new PacerDroppedError());
    if (!this.admit(this.machineState(job.machine))) {
      this.thisMinute().refused += 1;
      return Promise.reject(new PacerBusyError());
    }
    // Read again: making room may have dropped the machine's last call, and
    // with it the machine's own state.
    const machine = this.machineState(job.machine);
    return new Promise<unknown>((resolve, reject) => {
      const internal: Job = {
        queuedAt: Date.now(),
        machine: job.machine,
        chat: job.chat,
        priority: job.priority,
        perform: job.perform,
        resolve,
        reject,
        attempts: 0,
        dropped: false,
        settled: false,
        retry: false,
      };
      const chat = this.chatState(job.machine, job.chat);
      let queue = chat.queues.get(job.priority);
      if (!queue) {
        queue = new JobQueue();
        chat.queues.set(job.priority, queue);
      }
      queue.push(internal);
      machine.waiting += 1;
      machine.counted += 1;
      if (job.priority === "typing") {
        machine.typing.add(internal);
        internal.timer = this.schedule(TYPING_TTL_MS, () => {
          internal.timer = undefined;
          this.dropJob(internal);
        });
      }
      job.onQueued?.();
      this.refreshChat(chat);
      this.pump();
    });
  }

  waiting(machine: string): number {
    return this.machines.get(machine)?.waiting ?? 0;
  }

  peakPerSecond(): number {
    const value = this.peak;
    this.peak = 0;
    return value;
  }

  usage(): PacerUsage {
    this.forgetOldMinutes();
    const total: PacerUsage = {
      limit_per_second: this.currentRate(),
      calls: 0,
      peak_per_second: 0,
      limited: 0,
      refused: 0,
      longest_wait_ms: 0,
    };
    for (const minute of this.minutes) {
      total.calls += minute.calls;
      total.peak_per_second = Math.max(total.peak_per_second, minute.peak);
      total.limited += minute.limited;
      total.refused += minute.refused;
      total.longest_wait_ms = Math.max(total.longest_wait_ms, minute.longestWaitMs);
    }
    return total;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.rateTimer = undefined;
    this.appRestTimer = undefined;
    for (const chat of this.chats.values()) {
      chat.restTimer = undefined;
      for (const queue of chat.queues.values()) {
        for (const job of queue.drain()) {
          if (job.dropped || job.settled) continue;
          job.dropped = true;
          job.reject(new PacerDroppedError());
        }
      }
      chat.queues.clear();
    }
    this.chats.clear();
    this.machines.clear();
    for (const priority of PRIORITY_ORDER) {
      this.ready[priority].machines.clear();
      this.ready[priority].chatsByMachine.clear();
    }
  }

  private machineState(machine: string): MachineState {
    let state = this.machines.get(machine);
    if (!state) {
      state = { waiting: 0, counted: 0, typing: new Set() };
      this.machines.set(machine, state);
    }
    return state;
  }

  private chatState(machine: string, chat: string): ChatState {
    const key = chatKey(machine, chat);
    let state = this.chats.get(key);
    if (!state) {
      state = { machine, name: chat, queues: new Map(), busy: false, restUntil: 0 };
      this.chats.set(key, state);
    }
    return state;
  }

  private admit(machine: MachineState): boolean {
    while (machine.counted >= this.maxWaitingPerMachine) {
      // Typing is the cheapest call to lose, so it makes room first.
      const typing = firstOf(machine.typing);
      if (!typing) return false;
      this.dropJob(typing);
    }
    return true;
  }

  private dropJob(job: Job): void {
    if (job.dropped || job.settled) return;
    job.dropped = true;
    const machine = this.machines.get(job.machine);
    if (machine) {
      machine.waiting = Math.max(0, machine.waiting - 1);
      if (!job.retry) machine.counted = Math.max(0, machine.counted - 1);
      if (job.priority === "typing") machine.typing.delete(job);
      this.forgetIdleMachine(job.machine, machine);
    }
    if (job.timer) {
      this.clearTimer(job.timer);
      job.timer = undefined;
    }
    const chat = this.chats.get(chatKey(job.machine, job.chat));
    if (chat) this.refreshChat(chat);
    job.reject(new PacerDroppedError());
  }

  private cleanQueue(queue: JobQueue): void {
    while (queue.length > 0 && queue.peek()?.dropped) queue.shift();
  }

  private refreshChat(chat: ChatState): void {
    for (const priority of PRIORITY_ORDER) {
      const queue = chat.queues.get(priority);
      if (queue) {
        this.cleanQueue(queue);
        if (queue.length === 0) chat.queues.delete(priority);
      }
    }
    const free = !chat.busy && Date.now() >= chat.restUntil;
    for (const priority of PRIORITY_ORDER) {
      const queue = chat.queues.get(priority);
      if (free && queue && queue.length > 0) {
        this.addReady(priority, chat.machine, chat.name);
      } else {
        this.removeReady(priority, chat.machine, chat.name);
      }
    }
    if (free && chat.queues.size === 0 && !chat.restTimer) {
      this.chats.delete(chatKey(chat.machine, chat.name));
    }
  }

  private forgetIdleMachine(name: string, machine: MachineState): void {
    if (machine.waiting === 0) this.machines.delete(name);
  }

  private addReady(priority: Priority, machine: string, chat: string): void {
    const state = this.ready[priority];
    let chats = state.chatsByMachine.get(machine);
    if (!chats) {
      chats = new Set();
      state.chatsByMachine.set(machine, chats);
    }
    if (chats.has(chat)) return;
    chats.add(chat);
    if (!state.machines.has(machine)) state.machines.add(machine);
  }

  private removeReady(priority: Priority, machine: string, chat: string): void {
    const state = this.ready[priority];
    const chats = state.chatsByMachine.get(machine);
    if (!chats) return;
    if (!chats.delete(chat)) return;
    if (chats.size === 0) {
      state.chatsByMachine.delete(machine);
      state.machines.delete(machine);
    }
  }

  private removeChatReadyAll(chat: ChatState): void {
    for (const priority of PRIORITY_ORDER) {
      this.removeReady(priority, chat.machine, chat.name);
    }
  }

  private moveMachineToBack(priority: Priority, machine: string): void {
    const state = this.ready[priority];
    const chats = state.chatsByMachine.get(machine);
    if (!state.machines.has(machine) || !chats || chats.size === 0) return;
    state.machines.delete(machine);
    state.machines.add(machine);
  }

  private pickNext(): { machine: string; chat: ChatState; priority: Priority; job: Job } | null {
    for (const priority of PRIORITY_ORDER) {
      const state = this.ready[priority];
      while (state.machines.size > 0) {
        const machine = firstOf(state.machines);
        if (machine === undefined) break;
        const chats = state.chatsByMachine.get(machine);
        if (!chats || chats.size === 0) {
          state.machines.delete(machine);
          continue;
        }
        let picked: ChatState | null = null;
        while (chats.size > 0) {
          const chatName = firstOf(chats);
          if (chatName === undefined) break;
          const chat = this.chats.get(chatKey(machine, chatName));
          if (!chat) {
            this.removeReady(priority, machine, chatName);
            continue;
          }
          const queue = chat.queues.get(priority);
          if (queue) {
            this.cleanQueue(queue);
            if (queue.length === 0) chat.queues.delete(priority);
          }
          const job = queue && queue.length > 0 ? queue.peek() : undefined;
          if (!job || chat.busy || Date.now() < chat.restUntil) {
            this.removeReady(priority, machine, chatName);
            continue;
          }
          picked = chat;
          break;
        }
        if (!picked) {
          if ((state.chatsByMachine.get(machine)?.size ?? 0) === 0) state.machines.delete(machine);
          continue;
        }
        const queue = picked.queues.get(priority);
        const job = queue?.peek();
        if (!job) {
          this.removeReady(priority, machine, picked.name);
          continue;
        }
        return { machine, chat: picked, priority, job };
      }
    }
    return null;
  }

  private pump(): void {
    if (this.stopped) return;
    this.clearRateTimer();
    if (Date.now() < this.appRestUntil) {
      if (!this.appRestTimer) this.armAppRestTimer();
      return;
    }
    while (true) {
      const next = this.pickNext();
      if (!next) return;
      this.refill();
      if (this.tokens < 1 - TOKEN_EPSILON) {
        this.armRateTimer();
        return;
      }
      this.tokens = Math.max(0, this.tokens - 1);
      this.startJob(next.machine, next.chat, next.priority, next.job);
    }
  }

  private startJob(machine: string, chat: ChatState, priority: Priority, job: Job): void {
    const queue = chat.queues.get(priority);
    queue?.shift();
    if (queue && queue.length === 0) chat.queues.delete(priority);
    const state = this.machines.get(machine);
    if (state) {
      state.waiting = Math.max(0, state.waiting - 1);
      if (!job.retry) state.counted = Math.max(0, state.counted - 1);
      if (job.priority === "typing") state.typing.delete(job);
      this.forgetIdleMachine(machine, state);
    }
    if (job.timer) {
      this.clearTimer(job.timer);
      job.timer = undefined;
    }
    chat.busy = true;
    this.removeChatReadyAll(chat);
    this.moveMachineToBack(priority, machine);
    job.attempts += 1;
    this.recordStart(job);
    let result: Promise<unknown>;
    try {
      result = Promise.resolve(job.perform());
    } catch (error) {
      result = Promise.reject(error);
    }
    result.then(
      (value) => this.settleJob(job, chat, machine, priority, true, value, undefined),
      (error) => this.settleJob(job, chat, machine, priority, false, undefined, error),
    );
  }

  private settleJob(
    job: Job,
    chat: ChatState,
    machine: string,
    priority: Priority,
    ok: boolean,
    value: unknown,
    error: unknown,
  ): void {
    if (this.stopped) {
      chat.busy = false;
      if (ok) job.resolve(value);
      else job.reject(error);
      return;
    }
    if (ok) {
      job.settled = true;
      chat.busy = false;
      job.resolve(value);
      this.refreshChat(chat);
      this.pump();
      return;
    }
    const limited = rateLimitOf(error);
    if (limited) this.thisMinute().limited += 1;
    if (limited && job.attempts < MAX_ATTEMPTS) {
      let queue = chat.queues.get(priority);
      if (!queue) {
        queue = new JobQueue();
        chat.queues.set(priority, queue);
      }
      // The retry goes ahead of that chat's other calls.
      queue.unshift(job);
      job.retry = true;
      this.machineState(machine).waiting += 1;
      chat.busy = false;
      if (limited.scope === "app") this.restApp(limited.retryAfterMs);
      this.restChat(chat, limited.retryAfterMs);
      this.refreshChat(chat);
      this.pump();
      return;
    }
    job.settled = true;
    chat.busy = false;
    job.reject(error);
    this.refreshChat(chat);
    this.pump();
  }

  private restChat(chat: ChatState, delayMs: number): void {
    const until = Math.max(chat.restUntil, Date.now() + delayMs);
    chat.restUntil = until;
    if (chat.restTimer) this.clearTimer(chat.restTimer);
    chat.restTimer = this.schedule(Math.max(0, until - Date.now()), () => {
      chat.restTimer = undefined;
      chat.restUntil = 0;
      this.refreshChat(chat);
      this.pump();
    });
  }

  private restApp(delayMs: number): void {
    const until = Date.now() + delayMs;
    if (until <= this.appRestUntil) return;
    this.appRestUntil = until;
    if (this.appRestTimer) this.clearTimer(this.appRestTimer);
    this.appRestTimer = undefined;
    this.armAppRestTimer();
  }

  private armAppRestTimer(): void {
    if (this.appRestTimer) return;
    const delay = Math.max(1, this.appRestUntil - Date.now());
    this.appRestTimer = this.schedule(delay, () => {
      this.appRestTimer = undefined;
      this.appRestUntil = 0;
      this.pump();
    });
  }

  private currentRate(): number {
    const rate = this.callsPerSecond * this.share();
    return Number.isFinite(rate) && rate > 0 ? rate : 0;
  }

  private refill(): void {
    const now = Date.now();
    const elapsedSeconds = Math.max(0, now - this.lastRefill) / 1000;
    this.lastRefill = now;
    this.tokens = Math.min(1, this.tokens + elapsedSeconds * this.currentRate());
  }

  private armRateTimer(): void {
    const rate = this.currentRate();
    const missing = Math.max(0, 1 - this.tokens);
    const delay = rate > 0 ? Math.max(1, Math.ceil((missing / rate) * 1000)) : ZERO_RATE_CHECK_MS;
    this.rateTimer = this.schedule(delay, () => {
      this.rateTimer = undefined;
      this.pump();
    });
  }

  private clearRateTimer(): void {
    if (!this.rateTimer) return;
    this.clearTimer(this.rateTimer);
    this.rateTimer = undefined;
  }

  private thisMinute(): MinuteUsage {
    const minute = Math.floor(Date.now() / MINUTE_MS);
    const last = this.minutes.at(-1);
    if (last && last.minute === minute) return last;
    this.forgetOldMinutes();
    const next = { minute, calls: 0, peak: 0, limited: 0, refused: 0, longestWaitMs: 0 };
    this.minutes.push(next);
    return next;
  }

  private forgetOldMinutes(): void {
    const oldest = Math.floor(Date.now() / MINUTE_MS) - USAGE_MINUTES + 1;
    this.minutes = this.minutes.filter((entry) => entry.minute >= oldest);
  }

  private recordStart(job: Job): void {
    const now = Date.now();
    this.recentStarts.push(now);
    while (this.recentStarts.length > 0 && now - (this.recentStarts[0] ?? now) >= 1000) {
      this.recentStarts.shift();
    }
    if (this.recentStarts.length > this.peak) this.peak = this.recentStarts.length;
    const minute = this.thisMinute();
    minute.calls += 1;
    minute.peak = Math.max(minute.peak, this.recentStarts.length);
    // A retry waits because the vendor said so, which is counted apart.
    if (job.attempts === 1) minute.longestWaitMs = Math.max(minute.longestWaitMs, now - job.queuedAt);
  }

  private schedule(delayMs: number, run: () => void): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, delayMs);
    this.timers.add(timer);
    return timer;
  }

  private clearTimer(timer: NodeJS.Timeout): void {
    clearTimeout(timer);
    this.timers.delete(timer);
  }
}
