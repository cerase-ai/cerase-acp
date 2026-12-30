// The internal HTTP endpoint (shared-secret auth) the control-plane posts
// scheduled and console messages to:
//
//   POST /internal/inject
//     Authorization: Bearer <CERASE_ACP_INTERNAL_SECRET>
//     { agent_id, user_id, text, surface_in_chat?, heads_up?, system_message_only?, notice?, from_person?, outcome_ref?, label? }  → 202 · 409 · 503 · 500
//
//   POST /internal/summarise
//     Authorization: Bearer <CERASE_ACP_INTERNAL_SECRET>
//     { agent_id, user_id, session_id }  → 401 · 400 · 403 · 404 · 409 · 202
//
//   POST /internal/relay/op
//     { kind, args?, route? }: linking a chat and its topics (relay/console-ops.ts)
//
// The summarise route asks the bridge to summarise a person's idle session. It
// is refused beside a turn of that conversation, or beside a message of it
// still being prepared, because only the bridge sees a turn before its message
// reaches the assistant and a summary written beside one would race it. An
// accepted summary holds the conversation's order until it is written, so a
// message arriving meanwhile waits for it; after the 202 the bridge has the
// session write the summary through `/compact` in the session's queue, and its
// text goes to the rolling summary, never to the chat. The route answers 404
// when the bridge neither holds nor remembers that session for the pair; a
// session it only remembers to resume is resumed for the summary, and no new
// session is started in its place.
//
// The inject route runs `dispatcher.handleMessage(agent_id, user_id, text)` as
// if the user had sent it, optionally posting a deterministic heads-up first. The
// console's chat sets `from_person` for what a person typed; a scheduled
// message does not. A platform note that arrives while a turn of its
// conversation runs waits for that turn with the other notes, and they share
// the next one (note-coalescer.ts).
// The 202 means accepted (validation and allowlist passed), not that the turn
// completed: the caller (AcpInjector) gives up after 15 s, a turn routinely
// takes longer, and a caller that saw a timeout would send the message again.
// An `outcome_ref` names where the detached turn's outcome is reported once it
// ends (see InternalServerOptions.reportOutcome), and it also goes into the
// report of the turn's end. A scheduled turn that fails
// with a generic error is tried twice more: again after `retryDelayMs`, then
// once more after `finalRetryDelayMs`. The last try waits ten minutes because
// a provider fault that broke the first two tries lasted several minutes, so
// it waits past it. `label` names the scheduled message in the failure copy.
// The heads-up and the turn run as a logged background task; failures show in
// the logs and the `inject` block of GET /internal/status.
// When `system_message_only` is true it instead delivers `text` straight to
// the DM as a system message and runs no model turn (a notification, not a
// prompt the agent should answer); that path is a fast channel send, so it
// stays synchronous and answers what the channel said: 409 `no_shared_server`
// when Discord refuses the notice because the bot shares no server with the
// person, 503 `channel_not_ready` when the client has not logged in yet, and
// 500 for any other delivery failure. With a `notice` ({ title, body, link? }),
// the system message is a platform notice, drawn in the channel's own box with
// its link in a button (platform-notice.ts); `text` is then the same notice
// spelled out, for a bridge that predates notices.
// This is the productionised counterpart of the BRIDGE_E2E_TEST-gated
// /_test/inject (test-injection.ts).

import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isChannelNotReady } from "./channel-not-ready.js";
import type { Dispatcher } from "./dispatcher.js";
import type { InjectOutcome } from "./inject-outcome.js";
import { makeLogger } from "./logger.js";
import { isNoSharedServer } from "./no-shared-server.js";
import { NoteCoalescer } from "./note-coalescer.js";
import { parseNoticeRef, parsePlatformNotice } from "./platform-notice.js";
import { type ConsoleRelay, consoleRelayOp } from "./relay/console-ops.js";
import type { RelayStatus } from "./relay/link.js";

const logger = makeLogger("cerase-acp.internal-server");

export interface InternalServer {
  port(): number;
  close(): Promise<void>;
}

/**
 * Why an agent is down, when the bridge knows and has stopped trying to fix
 * it. A retry loop against a refused credential looks like recovery in
 * progress and is not, so the stop has to be reported somewhere a person
 * looks; this block is that place.
 *
 * Both kinds share `kind` and `detail`, and a reader that shows only the
 * sentence needs nothing else. The rest of each kind names the thing to
 * change, because an operator who knows an assistant is down still has to be
 * told which value to edit and where.
 */
export type AgentFailure = CredentialRejectedFailure | SessionModeMissingFailure | NoSharedServerFailure;

/** The channel provider refused this agent's credential. */
export interface CredentialRejectedFailure {
  kind: "credential_rejected";
  /** The provider's own error code, verbatim. */
  code: string;
  /** Which credential in agents.yaml was refused. Never its value. */
  credential: string;
  /** One line naming what a person has to do to bring the assistant back. */
  detail: string;
}

/**
 * This agent's slot does not define the session mode its assistant runs
 * under, so every session for it is refused.
 *
 * It is reported beside the credential kind because it is the same situation
 * for the reader: the assistant answers nothing and no amount of waiting
 * changes that. It looks different from every other angle, which is why it
 * needs saying here at all — the channel is connected and `ready` is `true`,
 * so nothing else in this snapshot is anything but green.
 */
export interface SessionModeMissingFailure {
  kind: "session_mode_missing";
  /** The mode the bridge asked the slot for. */
  mode: string;
  /** The modes the slot does offer. Empty is a legal and informative answer. */
  available: string[];
  /** One line naming what a person has to do to bring the assistant back. */
  detail: string;
}

/**
 * The bot is in no server this person is in, so Discord refuses every DM to
 * them with 50278 and the assistant's replies to that person are kept rather
 * than delivered.
 *
 * It is different from the two kinds above: the channel is up and every other
 * person of the agent is reachable, so no other field of this snapshot shows
 * anything wrong. What fixes it is an administrator adding the bot to a server
 * the person is in, with the link the console shows; Discord lifts the refusal
 * at once, and the bot's arrival in a server is what tells the bridge to send
 * what was kept.
 */
export interface NoSharedServerFailure {
  kind: "no_shared_server";
  /** The person Discord refuses to carry a DM to. */
  user_id: string;
  /** One line naming what a person has to do to bring the assistant back. */
  detail: string;
}

/**
 * One agent's runtime state on the bridge. `attached` = an adapter is held
 * for it; `ready` = the adapter reports it can carry a message right now
 * (false after a failed start). The control-plane maps `ready` to a single
 * "Connessione" badge whatever the channel.
 */
export interface AgentLiveness {
  id: string;
  channel: string;
  attached: boolean;
  /**
   * `true`/`false` = the channel client reports a live/dropped connection;
   * `null` = unknown (the adapter exposes no readiness signal yet). A
   * non-Discord adapter that reported `true` unconditionally would show a
   * dropped Slack/Telegram gateway as healthy — reporting `null` instead lets
   * the control-plane render "stato sconosciuto" rather than a green badge.
   */
  ready: boolean | null;
  /**
   * Ms since the channel provider last answered this adapter, `null` when it
   * is not measured (no probe on this channel) or has never answered.
   *
   * It is published beside `ready`, which takes it into account, so a reader
   * can tell a dropped socket apart from a silent provider without guessing:
   * a client's view of its own socket can report a live connection while
   * nothing answers it.
   */
  lastContactAgeMs?: number | null;
  /**
   * Turns outstanding for this agent right now — being generated plus queued
   * behind them. Absent when the bridge is not asked to count them.
   *
   * The bridge is the only component that holds a turn: it makes the ACP
   * `session/prompt` call and waits for it, so it knows a turn has started
   * before anything is written down and knows it has ended before anything is
   * reconciled. Every other reading of "is this assistant busy" in the
   * appliance is a timestamp somebody's cron copied, which is late in both
   * directions.
   *
   * The control-plane reads it before replacing an assistant's AGENTS.md,
   * because that write restarts the slot and a restart mid-generation leaves
   * the user's message unanswered. Additive: a reader that does not know the
   * field is unaffected.
   */
  turnsInFlight?: number;
  /**
   * Present only while the bridge is not trying to reconnect this agent
   * because the failure cannot resolve itself. Absent means either healthy or
   * a transient failure still being retried, which are different situations
   * from this one and neither of them needs an operator tonight. Additive:
   * an existing client that reads `id`, `channel`, `attached` and `ready` is
   * unaffected by it.
   */
  failure?: AgentFailure;
}

/**
 * Can this bridge carry a message on any channel right now? False when it
 * holds adapters and every one of them is known to be down.
 *
 * `ready: null` counts as serving, not as down: an adapter with no readiness
 * signal of its own reports it while working normally, and treating unknown
 * as failed would call a healthy bridge of web agents dead. The verdict is
 * therefore reserved for adapters that positively report `false`, which is
 * what a failed start() and a dropped gateway both produce.
 *
 * An empty list is serving too. No adapters is a configuration state — an
 * agents.yaml with no agents in it — and `every` over nothing is true, which
 * would otherwise make the emptiest bridge the loudest.
 */
export function noChatTransport(agents: AgentLiveness[]): boolean {
  return agents.length > 0 && agents.every((a) => a.ready === false);
}

export interface InternalServerOptions {
  dispatcher: Dispatcher;
  /** Shared secret required in the Authorization: Bearer header. */
  internalSecret: string;
  port?: number;
  host?: string;
  /**
   * Supplies the per-agent liveness snapshot served
   * by `GET /internal/status`. Absent → the endpoint reports an empty set.
   */
  getAgentStatus?: () => AgentLiveness[];
  /**
   * The session limits the running bridge enforces, served as the additive
   * `session` block of `GET /internal/status`, so the limits in force can be
   * compared with the file from outside the container.
   */
  getSessionLimits?: () => Record<string, number>;
  /**
   * The relay link's status, served as the additive `relay` block of
   * `GET /internal/status`.
   */
  getRelayStatus?: () => RelayStatus;
  /** The box's connection to the relay, for `POST /internal/relay/op`. Absent: this box has none. */
  relayChats?: ConsoleRelay;
  /**
   * Gate the inject endpoint on the agent's allowlist.
   * Without it, an internal-secret holder could deliver arbitrary text to
   * ANY user_id on ANY agent's channel (the model-turn path checks the
   * allowlist, but the heads-up + system-message-only sends bypassed it).
   * When provided, an inject for a (agentId,userId) not in the allowlist is
   * rejected 403 before any send. Absent → no allowlist enforcement, for a
   * caller that validates first.
   */
  isAllowed?: (agentId: string, userId: string) => boolean;
  /**
   * Reports the outcome of a detached inject turn named by its `outcome_ref`,
   * once the turn ends: success, or the failure's error and the copy the person
   * was sent. Absent: nothing is reported.
   */
  reportOutcome?: (ref: string, outcome: InjectOutcome) => Promise<unknown>;
  /**
   * How long a scheduled turn named by an `outcome_ref` waits before its
   * second try. Defaults to 120000 ms.
   */
  retryDelayMs?: number;
  /**
   * How long a scheduled turn named by an `outcome_ref` waits after its second
   * try before its last one. Defaults to 600000 ms.
   */
  finalRetryDelayMs?: number;
}

/**
 * `POST /internal/notice/close`: `{agent_id, ref, notice, closed}`. The notice
 * a decision has ended is edited where it was posted, its button reading
 * `closed` and no longer pressable. 200 once edited, 400 for a body that is not
 * one, 409 when the agent's channel cannot edit a notice, and 502 with the
 * channel's reason when it refused, a message deleted or a provider down. The
 * caller has already recorded the decision; nothing here can undo it.
 */
async function closeNotice(dispatcher: Dispatcher, body: unknown, res: ServerResponse): Promise<void> {
  const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const agentId = rec.agent_id;
  const ref = parseNoticeRef(rec.ref);
  const notice = parsePlatformNotice(rec.notice);
  const closed = rec.closed;
  if (
    typeof agentId !== "string" ||
    agentId === "" ||
    !ref ||
    !notice ||
    typeof closed !== "string" ||
    closed.trim() === ""
  ) {
    sendJson(res, 400, {
      error: "agent_id, a ref, the notice as it was sent and the words its button now reads are required",
    });
    return;
  }
  try {
    const result = await dispatcher.closeNotice(agentId, ref, notice, closed);
    if (result === undefined) {
      sendJson(res, 409, { error: "this agent's channel cannot edit a notice" });
      return;
    }
    if (!result.ok) {
      logger.warn({ agentId, channel: ref.channel, reason: result.error.message }, "a notice could not be closed");
      sendJson(res, 502, { error: result.error.message });
      return;
    }
    sendJson(res, 200, { status: "closed" });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn({ agentId, channel: ref.channel, reason }, "a notice could not be closed");
    sendJson(res, 502, { error: reason });
  }
}

/**
 * `POST /internal/summarise`: `{agent_id, user_id, session_id}`. Asks the
 * bridge to summarise the person's idle session. 400 for a body missing one of
 * the three non-empty strings, 403 for a user outside the agent's allowlist,
 * 404 when the bridge neither holds nor remembers a session with that id for
 * the pair, 409 while a turn of the conversation runs or a message of it
 * waits, and 202 once accepted. After the 202 the bridge has the session write
 * the summary through `/compact` in the session's queue, resuming the
 * remembered session when its process has ended, and its text goes to the
 * rolling summary, never to the chat. The write's failure is logged here
 * because the caller has already been told the summary was accepted.
 */
async function summarise(opts: InternalServerOptions, body: unknown, res: ServerResponse): Promise<void> {
  const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const agentId = rec.agent_id;
  const userId = rec.user_id;
  const sessionId = rec.session_id;
  if (
    typeof agentId !== "string" ||
    agentId === "" ||
    typeof userId !== "string" ||
    userId === "" ||
    typeof sessionId !== "string" ||
    sessionId === ""
  ) {
    sendJson(res, 400, { error: "agent_id, user_id and session_id are required non-empty strings" });
    return;
  }
  if (opts.isAllowed && !opts.isAllowed(agentId, userId)) {
    logger.info({ agentId, userId }, "summarise rejected: user not in agent allowlist");
    sendJson(res, 403, { error: "user not allowed for this agent" });
    return;
  }
  const asked = opts.dispatcher.askForSummary(agentId, userId, sessionId);
  if (!asked.accepted) {
    if (asked.reason === "unknown_session") {
      sendJson(res, 404, { error: "unknown_session" });
      return;
    }
    sendJson(res, 409, { error: "busy" });
    return;
  }
  sendJson(res, 202, { status: "accepted" });
  asked.written.catch((err) => {
    logger.error({ agentId, userId, err }, "the summary could not be written");
  });
}

/** The heads-up posted before processing when surface_in_chat is set. */
export function headsUpText(body: string): string {
  // The user must see exactly which scheduled message fired and that the
  // agent is taking it on. Body rendered as a code block.
  return `🕐 Ricevuto messaggio temporizzato:\n\`\`\`\n${body}\n\`\`\`\nora lo prendo in carico.`;
}

/**
 * The observable outcome of the detached inject turns, served as the `inject`
 * block of GET /internal/status. The endpoint acks 202 at acceptance, so this
 * block and the logs are where a failed background turn shows.
 */
export interface InjectActivity {
  in_flight: number;
  succeeded: number;
  failed: number;
  last_failure: { agent_id: string; user_id: string; at: string; error: string } | null;
}

/** Per-server-instance tracker behind {@link InjectActivity}. */
class InjectTracker {
  private activity: InjectActivity = { in_flight: 0, succeeded: 0, failed: 0, last_failure: null };

  start(): void {
    this.activity.in_flight += 1;
  }

  succeed(): void {
    this.activity.in_flight -= 1;
    this.activity.succeeded += 1;
  }

  fail(agentId: string, userId: string, error: unknown): void {
    this.activity.in_flight -= 1;
    this.activity.failed += 1;
    this.activity.last_failure = {
      agent_id: agentId,
      user_id: userId,
      at: new Date().toISOString(),
      error: error instanceof Error ? error.message : String(error),
    };
  }

  snapshot(): InjectActivity {
    return {
      ...this.activity,
      last_failure: this.activity.last_failure ? { ...this.activity.last_failure } : null,
    };
  }
}

export async function startInternalServer(opts: InternalServerOptions): Promise<InternalServer> {
  // One tracker per server instance, shared by every
  // request so /internal/status reports the aggregate detached-turn outcome.
  const injects = new InjectTracker();
  // The platform notes injected while a turn of their conversation runs share
  // the next turn, rather than one turn each (see note-coalescer.ts).
  const notes = new NoteCoalescer(opts.dispatcher);
  const server = createServer((req, res) => {
    handleRequest(req, res, opts, injects, notes).catch((err) => {
      logger.error({ err }, "unhandled error in internal-server handler");
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal" });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 7476, opts.host ?? "0.0.0.0", () => resolve());
  });

  return {
    port() {
      const addr = server.address();
      return addr && typeof addr === "object" ? addr.port : (opts.port ?? 7476);
    },
    close() {
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: InternalServerOptions,
  injects: InjectTracker,
  notes: NoteCoalescer,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  // An unauthenticated liveness probe for the compose healthcheck, served
  // before the shared-secret gate. It answers 503 when the bridge holds
  // adapters and every one reports itself down (noChatTransport), and 200
  // otherwise, so the container goes unhealthy when no chat can reach an
  // assistant. It leaks only counts (never agent identities or secrets), so
  // it needs no bearer; which credential was refused is on /internal/status,
  // behind the bearer, because that names an agent.
  if (req.method === "GET" && url.pathname === "/healthz") {
    const agents = opts.getAgentStatus ? opts.getAgentStatus() : undefined;
    // A bridge that holds adapters and cannot use one of them does no work,
    // and it answers this probe as readily as a working one. Without a verdict
    // of its own it would report exactly what a healthy bridge reports, and
    // the operator would see a container that is up and a chat that is silent
    // with nothing connecting the two. The compose healthcheck reads the
    // status code, so a 503 is what turns that into an unhealthy container.
    const serving = !agents || !noChatTransport(agents);
    const payload: Record<string, unknown> = { status: serving ? "ok" : "no_chat_transport" };
    if (agents) {
      payload.adapters = agents.length;
      // `ready` is only meaningful for adapters that have a readiness — a web
      // agent reports `ready: null` because there is no connection to be
      // ready. Counting `=== true` over all of them makes a completely
      // healthy bridge report fewer ready than adapters, which reads as "one
      // is down" when nothing is down — a number that gets an alert wired to
      // it, and then muted.
      //
      // What `ready` means is set by the adapter; for a Discord adapter it
      // includes whether the provider is answering, not only what its client
      // caches. This is the number an alert is wired to, so it has to move
      // when the bridge cannot reach anybody.
      //
      // So the denominator is published too, over the adapters the question
      // applies to. `readyOf` is 0 on a bridge of only web agents, and
      // `ready === readyOf` is the comparison a caller should make — never
      // `ready === adapters`.
      const rateable = agents.filter((a) => a.ready !== null && a.ready !== undefined);
      payload.ready = rateable.filter((a) => a.ready === true).length;
      payload.readyOf = rateable.length;
    }
    sendJson(res, serving ? 200 : 503, payload);
    return;
  }

  // Shared-secret gate (cluster-only endpoints) — evaluated once, applied
  // to every route below.
  const auth = req.headers.authorization ?? "";
  const expected = `Bearer ${opts.internalSecret}`;
  // Constant-time compare so the gate doesn't leak the
  // secret's length/prefix through response timing.
  const authorized = Boolean(opts.internalSecret) && safeEqual(auth, expected);

  // GET /internal/status: the per-agent runtime
  // liveness the control-plane reads to render the "Connessione" badge and
  // flag "Attivo ma disconnesso". Read-only; same shared-secret gate.
  if (req.method === "GET" && url.pathname === "/internal/status") {
    if (!authorized) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const agents = opts.getAgentStatus ? opts.getAgentStatus() : [];
    const relay = opts.getRelayStatus ? opts.getRelayStatus() : { configured: false, copies: [] };
    // The `inject` block reports the detached inject turns; the
    // control-plane's BridgeStatusClient reads its last_failure.
    sendJson(res, 200, {
      agents,
      inject: injects.snapshot(),
      relay,
      ...(opts.getSessionLimits ? { session: opts.getSessionLimits() } : {}),
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/internal/notice/close") {
    if (!authorized) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    await closeNotice(opts.dispatcher, await readJsonBody(req), res);
    return;
  }

  if (req.method === "POST" && url.pathname === "/internal/relay/op") {
    if (!authorized) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const answer = await consoleRelayOp(opts.relayChats, await readJsonBody(req));
    sendJson(res, answer.status, answer.body);
    return;
  }

  if (req.method === "POST" && url.pathname === "/internal/summarise") {
    if (!authorized) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    await summarise(opts, await readJsonBody(req), res);
    return;
  }

  if (req.method !== "POST" || url.pathname !== "/internal/inject") {
    sendJson(res, 404, { error: "not found" });
    return;
  }

  if (!authorized) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }

  const body = await readJsonBody(req);
  const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const agentId = rec.agent_id;
  const userId = rec.user_id;
  const text = rec.text;
  if (typeof agentId !== "string" || typeof userId !== "string" || typeof text !== "string") {
    sendJson(res, 400, { error: "agent_id, user_id, text are required strings" });
    return;
  }
  // The inject endpoint must not deliver text to an arbitrary
  // user on an arbitrary agent's channel even with the internal secret.
  // Enforce the agent's allowlist here — covering both the system-message-only
  // path and the heads-up + model-turn path — before any send happens.
  if (opts.isAllowed && !opts.isAllowed(agentId, userId)) {
    logger.info({ agentId, userId }, "inject rejected: user not in agent allowlist");
    sendJson(res, 403, { error: "user not allowed for this agent" });
    return;
  }
  const surfaceInChat = rec.surface_in_chat !== false; // default true
  // A notification-only injection delivers straight to the DM and runs no
  // model turn, otherwise the agent would reply to its own nudge: a notice
  // goes through sendNotice, anything else as `text` verbatim through
  // sendSystemMessage, and handleMessage is skipped.
  const systemMessageOnly = rec.system_message_only === true;
  // An optional caller-supplied heads-up overrides the default
  // scheduled-message wording (the in-admin chat echo passes its own
  // attribution marker, e.g. "💬 Paolo (dal pannello): …"). Absent: the
  // wording of headsUpText.
  const headsUp = typeof rec.heads_up === "string" && rec.heads_up.length > 0 ? rec.heads_up : headsUpText(text);
  // A notice is refused rather than sent as text when it is malformed, and
  // when it comes as a model turn: either is the caller's bug, and a notice the
  // assistant were asked to answer would be the assistant replying to the
  // platform in the person's chat.
  const notice = rec.notice === undefined || rec.notice === null ? undefined : parsePlatformNotice(rec.notice);
  if (rec.notice !== undefined && rec.notice !== null && (notice === undefined || !systemMessageOnly)) {
    sendJson(res, 400, {
      error: notice
        ? "a notice is sent with system_message_only"
        : "notice must have a title, a body and, if any, a link with an http(s) url and a label",
    });
    return;
  }
  // A scheduled message's caller was answered 202, so the outcome of its turn
  // is reported back to the control-plane under this ref once the turn ends.
  // The system-message-only path runs no turn, so a ref there is ignored.
  const outcomeRefRaw = rec.outcome_ref;
  let outcomeRef: string | undefined;
  if (outcomeRefRaw !== undefined && outcomeRefRaw !== null) {
    if (typeof outcomeRefRaw !== "string" || outcomeRefRaw === "" || outcomeRefRaw.length > 200) {
      sendJson(res, 400, { error: "outcome_ref must be a non-empty string of at most 200 characters" });
      return;
    }
    outcomeRef = outcomeRefRaw;
  }
  // The scheduled message's name, for the copy of a second failed try. The
  // control-plane allows 200 characters, counted as characters and not as
  // UTF-16 units, so a longer one is cut here rather than refused: a label
  // only names the message, and refusing it would cost the scheduled turn.
  const labelRaw = rec.label;
  let label: string | undefined;
  if (labelRaw !== undefined && labelRaw !== null) {
    if (typeof labelRaw !== "string") {
      sendJson(res, 400, { error: "label must be a string" });
      return;
    }
    label = Array.from(labelRaw).slice(0, 200).join("");
  }

  if (systemMessageOnly) {
    try {
      // The delivery is the whole operation here, so a `!ok` result is
      // answered by what refused it: 409 when Discord shares no server with
      // the person, 503 when the client has not logged in, and 500 for any
      // other failure.
      const result = notice
        ? await opts.dispatcher.sendNotice(agentId, userId, notice)
        : await opts.dispatcher.sendSystemMessage(agentId, userId, text);
      if (!result.ok) {
        if (isNoSharedServer(result.error)) {
          logger.warn(
            { agentId, userId, failure: "no_shared_server" },
            "Discord refuses this message: the assistant's bot shares no server with the person",
          );
          sendJson(res, 409, {
            error: "no_shared_server",
            detail:
              "The bot shares no server with this person, so Discord refuses every DM to them. Add the bot to a server the person is in, using the link the console shows.",
          });
          return;
        }
        if (isChannelNotReady(result.error)) {
          logger.warn(
            { agentId, userId, failure: "channel_not_ready" },
            "the channel cannot carry this message: its client has not logged in yet",
          );
          sendJson(res, 503, {
            error: "channel_not_ready",
            detail: "The channel's client has not logged in yet. The same request can be sent again once it has.",
          });
          return;
        }
        logger.error({ err: result.error, agentId, userId }, "system-message-only inject delivery failed");
        sendJson(res, 500, { error: "delivery failed" });
        return;
      }
      // Where a notice's button was posted, for the control-plane to keep and
      // hand back when it closes the notice.
      sendJson(res, 202, result.ref ? { status: "accepted", ref: result.ref } : { status: "accepted" });
      return;
    } catch (err) {
      logger.error({ err, agentId, userId }, "system-message-only inject failed");
      sendJson(res, 500, { error: "dispatch failed" });
      return;
    }
  }

  // Ack acceptance now, before the heads-up and the model turn: the caller
  // (AcpInjector) gives up after 15 s, and a long turn it gave up on would be
  // sent again while it runs. The turn runs as a logged background task
  // below; its failures show through logger.error and the `inject` block of
  // GET /internal/status.
  sendJson(res, 202, { status: "accepted" });

  injects.start();
  // `runInjectTurn` never rejects by construction (it catches everything and
  // records the outcome); the trailing catch is unhandled-rejection insurance
  // so a detached-task bug can't crash the process.
  runInjectTurn(opts, injects, notes, {
    agentId,
    userId,
    text,
    surfaceInChat,
    headsUp,
    byPerson: rec.from_person === true,
    outcomeRef,
    label,
  }).catch((err) => {
    logger.error({ err, agentId, userId }, "detached inject task rejected unexpectedly");
    injects.fail(agentId, userId, err);
  });
}

/**
 * The detached heads-up and model turn behind an already ack'd inject.
 * Everything is caught here: a failed heads-up is logged and the turn goes
 * on, a failed or throwing turn is logged loudly and recorded on the tracker
 * so /internal/status surfaces it.
 */
async function runInjectTurn(
  opts: InternalServerOptions,
  injects: InjectTracker,
  notes: NoteCoalescer,
  p: {
    agentId: string;
    userId: string;
    text: string;
    surfaceInChat: boolean;
    headsUp: string;
    byPerson: boolean;
    outcomeRef?: string;
    label?: string;
  },
): Promise<void> {
  const { agentId, userId, text, surfaceInChat, headsUp, byPerson, outcomeRef, label } = p;
  const reportOutcome = async (outcome: InjectOutcome): Promise<void> => {
    if (!opts.reportOutcome || !outcomeRef) return;
    try {
      await opts.reportOutcome(outcomeRef, outcome);
    } catch (err) {
      logger.warn({ err, agentId, userId, ref: outcomeRef }, "could not report the inject turn's outcome");
    }
  };
  try {
    if (surfaceInChat) {
      // Deterministic heads-up before the model turn (best-effort — a
      // heads-up failure must not block the actual injection). A `!ok`
      // result stays best-effort (log + continue).
      try {
        const headsUpResult = await opts.dispatcher.sendSystemMessage(agentId, userId, headsUp);
        if (!headsUpResult.ok) {
          logger.warn({ err: headsUpResult.error, agentId }, "heads-up send failed; continuing with injection");
        }
      } catch (err) {
        logger.warn({ err, agentId }, "heads-up send failed; continuing with injection");
      }
    }
    // Fail loud — a failed turn or a swallowed delivery
    // failure returns `{ ok: false }`. The HTTP ack is already gone, so the
    // truth surfaces through the log + the /internal/status inject block
    // (and the dispatcher has already sent the user-facing error copy).
    // A platform note that arrives during a turn of its conversation waits
    // for it with the other notes, and they run as one turn; anything else
    // goes straight to the dispatcher, marked with who wrote it.
    // A scheduled turn whose outcome is reported holds a generic failure's
    // copy back, because it gets two more tries. The second try still holds
    // the copy and carries the label; the last try does not hold it, so a
    // failure there reaches the person. Only the last try is reported. The
    // last try waits ten minutes because a provider fault that broke the
    // first two tries lasted several minutes, so it waits past it.
    let result = await notes.submit(
      agentId,
      userId,
      text,
      undefined,
      outcomeRef ? { byPerson, holdFailureCopy: true, outcomeRef } : { byPerson },
    );
    if (outcomeRef && !result.ok && result.retryable === true) {
      await new Promise<void>((resolve) => setTimeout(resolve, opts.retryDelayMs ?? 120_000));
      result = await notes.submit(agentId, userId, text, undefined, {
        byPerson,
        outcomeRef,
        holdFailureCopy: true,
        ...(label ? { failureLabel: label } : {}),
      });
      if (!result.ok && result.retryable === true) {
        await new Promise<void>((resolve) => setTimeout(resolve, opts.finalRetryDelayMs ?? 600_000));
        result = await notes.submit(agentId, userId, text, undefined, {
          byPerson,
          outcomeRef,
          ...(label ? { failureLabel: label } : {}),
        });
      }
    }
    if (!result.ok) {
      logger.error({ err: result.error, agentId, userId }, "detached inject turn/delivery failed");
      injects.fail(agentId, userId, result.error);
      await reportOutcome({
        ok: false,
        error: result.error.message,
        ...(result.notice !== undefined ? { notice: result.notice } : {}),
      });
      return;
    }
    injects.succeed();
    await reportOutcome({ ok: true });
  } catch (err) {
    logger.error({ err, agentId, userId }, "detached inject dispatch failed");
    injects.fail(agentId, userId, err);
    await reportOutcome({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Constant-time string compare for the shared-secret gate.
 * `timingSafeEqual` throws on length mismatch, so guard the length first
 * (a length difference is not itself secret).
 */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
