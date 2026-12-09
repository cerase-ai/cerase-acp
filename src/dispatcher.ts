// Core message-handling pipeline. Receives (agentId, userId, text) from
// every ingress (each channel adapter, /internal/inject, the test-injection
// endpoint, the replay of messages kept across a stop) and orchestrates
// allowlist → credit check → turn_meta → session-manager → stream-buffer →
// send-queue. Knows no channel: `resolveSendTarget` and
// `resolveNoticeTarget` deliver.

import { isAllowed } from "./allowlist.js";
import {
  otherScriptLineStart,
  otherScriptRetryPrompt,
  personWritesLatin,
  withheldOtherScriptStart,
} from "./answer-script.js";
import {
  type AttachFailure,
  type AttachOutcomeTracker,
  attachFailureError,
  attachFailurePrompt,
} from "./attach-outcome.js";
import type { DeliveryResult, StatusLine, WholeAnswers } from "./chat-adapter.js";
import type { BridgeConfig } from "./config.js";
import { isInternalSummaryBlock, summaryHeadingStart } from "./egress-redaction.js";
import { EMPTY_TURN_RETRIES, emptyTurnRetryPrompt } from "./empty-turn.js";
import { googleLinksNote } from "./google-links.js";
import { withInstructionsChanged } from "./instructions-changed.js";
import { makeLogger } from "./logger.js";
import { isPlatformNote } from "./note-coalescer.js";
import type { MessageKind } from "./opencode-rest.js";
import type { PendingMessages } from "./pending-messages.js";
import { withPlatformNotes } from "./platform-notes.js";
import { type NoticeRef, noticeText, type PlatformNotice } from "./platform-notice.js";
import {
  compactionNotice,
  deliveryFailureNotice,
  keptMessagesExpiredNotice,
  restartOutlastedNotice,
  startedOverNotice,
  updateInterruptedNotice,
  workingNotice,
} from "./platform-notices.js";
import { hostsNamedIn } from "./reachable-hosts.js";
import { type RecentConversation, recentConversationNote } from "./recent-conversation.js";
import { RESTART_HOLD_MS, RESTART_RETRY_MS } from "./restart-hold.js";
import { type DrainResult, SendQueue } from "./send-queue.js";
import {
  BridgeStoppingError,
  type PromptOptions,
  type SessionManager,
  SessionOutgrownError,
  SessionRestartError,
  type SessionUpdateHandler,
  SummaryNotSettledError,
  TurnWatchdogError,
} from "./session-manager.js";
import { type LastSummary, startedOverNote } from "./session-summary.js";
import { StreamBuffer } from "./stream-buffer.js";
import {
  fenceOpenAfter,
  toolCallMarkupHoldStart,
  toolCallMarkupRetryPrompt,
  withheldMarkupStart,
  withOpeningFence,
} from "./tool-call-markup.js";
import type { ToolStep } from "./tool-step.js";
import type { TurnOutcome } from "./turn-ended.js";
import { detectLanguage, personWords, type SupportedLang, type TurnMetaTracker } from "./turn-meta.js";
import { TurnStatus } from "./turn-status.js";
import { isTranscribableAudio, voiceTranscriptLine } from "./voice-transcript.js";

const logger = makeLogger("cerase-acp.dispatcher");

/**
 * How long a message-kind lookup may take before the message is taken for an
 * answer: a slow slot must never withhold an answer.
 */
const MESSAGE_KIND_TIMEOUT_MS = 5_000;

// The line `prependUploadMarker` puts in front of a message carrying uploads.
// Its paths are workspace-relative and contain no comma or bracket, so the
// list can be split on commas.
const UPLOADED_FILES_LINE = /^\[Uploaded files: ([^\]\n]*)\]/m;

/** The audio paths of an `[Uploaded files: …]` line, in upload order. */
function uploadedAudio(uploads: RegExpExecArray): string[] {
  return (uploads[1] ?? "")
    .split(",")
    .map((path) => path.trim())
    .filter((path) => path !== "" && isTranscribableAudio(path));
}

// The send target reports delivery success/failure instead of
// `Promise<void>`, so a swallowed channel error can surface.
type SendTarget = (chunk: string) => Promise<DeliveryResult>;

type NoticeTarget = (notice: PlatformNotice) => Promise<DeliveryResult>;

type NoticeCloser = (ref: NoticeRef, notice: PlatformNotice, closed: string) => Promise<DeliveryResult>;

export interface DispatcherDeps {
  config: BridgeConfig;
  sessionManager: SessionManager;
  turnMeta: TurnMetaTracker;
  /** Returns the function the bridge will call to deliver each chunk. */
  resolveSendTarget: (agentId: string, userId: string) => SendTarget;
  /**
   * The function that sends a platform notice in the agent's channel's own box,
   * or undefined when its adapter draws none. Optional: the test-injection
   * dispatcher has no channel, and an absent or undefined target sends the
   * notice spelled out through `resolveSendTarget`.
   */
  resolveNoticeTarget?: (agentId: string, userId: string) => NoticeTarget | undefined;
  /**
   * The function that closes a notice the agent's channel posted, or undefined
   * when its adapter cannot edit one. Optional, for the same reason as above.
   */
  resolveNoticeCloser?: (agentId: string) => NoticeCloser | undefined;
  /**
   * Proactive out-of-credits gate. Called BEFORE the
   * ACP child is spawned / `prompt()` is invoked. Resolves `{exhausted:
   * true}` when the tenant is below the credit safety buffer (the
   * control-plane's 402), `{exhausted: false}` otherwise. Optional because
   * the test-injection dispatcher has no control-plane; a bridge that can't reach the
   * control-plane MUST fail open (throw here → the dispatcher proceeds),
   * because blocking chat on a control-plane glitch is worse than the rare
   * overspend the reactive catch below still covers.
   */
  creditCheck?: (agentId: string) => Promise<{ exhausted: boolean }>;
  /**
   * Hands the hosts a person names in their message to the control-plane
   * before the turn runs, so the assistant can open the pages they asked
   * about. Optional because the test-injection dispatcher has no control-plane;
   * a rejection is logged and the turn proceeds, because a control-plane glitch
   * must not block chat.
   */
  grantReachableHosts?: (agentId: string, hosts: string[]) => Promise<void>;
  /**
   * Transcribes one uploaded audio file, returning null when its words cannot
   * be had. Optional for the same reason `creditCheck` is: the test-injection
   * dispatcher has no control-plane, and a turn without a transcript is still
   * a turn.
   */
  transcribeVoice?: (agentId: string, path: string) => Promise<string | null>;
  /**
   * The organization's wall clock and the pair's last turn, from the side that
   * persists both. Optional for the same reason `creditCheck` is: the
   * test-injection dispatcher has no control-plane, and a turn is worth more
   * than a clock. When it is absent or throws, the turn_meta block carries no
   * clock and its gap comes from this process's memory alone.
   */
  turnContext?: (
    agentId: string,
    userId: string,
  ) => Promise<{ clock?: string; lastTurnAt?: number; instructionsChanged?: boolean; notes?: string[] }>;
  /**
   * Tells the control-plane that a turn ended, so it can send the person one
   * approval link for the turn's actions. Optional for the same reason
   * `turnContext` is: the test-injection dispatcher has no control-plane, and a
   * turn is worth more than the link. Called once at the end of every turn it
   * runs, failed ones included, and not awaited. Every turn's end passes how it
   * ended; the report a message makes when it joins work in progress passes
   * none, because that work has not ended.
   */
  turnEnded?: (agentId: string, userId: string, outcome?: TurnOutcome) => Promise<void>;
  /**
   * How the assistant's previous conversation ended, for the first message of a
   * new one. Optional: the test-injection dispatcher has no control-plane, and a
   * conversation is worth more than its carry-over.
   */
  recentConversation?: (agentId: string) => Promise<RecentConversation | undefined>;
  /**
   * Where the send path records a file that did not reach the person.
   * Optional: the test-injection dispatcher has no attach path. When it is
   * wired, a failed upload denies the turn its success.
   */
  attachOutcomes?: AttachOutcomeTracker;
  /**
   * Receives an internal summary this dispatcher withheld from the chat, so it
   * can be kept rather than lost: the bridge posts it to the control-plane as
   * the assistant's rolling summary, the same capture its send path makes for
   * a summary it withholds there. Optional for the same reason as the three
   * above: the test-injection dispatcher has nowhere to keep it.
   */
  onSummaryWithheld?: (agentId: string, summary: string) => void;
  /**
   * The assistant's last rolling summary, from the side that stores it. Read
   * when a session grew past what the runtime can summarise, to start the one
   * replacing it. Optional for the same reason as the others; absent, or
   * throwing, the new session starts without it.
   */
  lastSummary?: (agentId: string) => Promise<LastSummary | undefined>;
  /**
   * The agent's channel, when it takes each answer as one message: see
   * `ChatAdapter.wholeAnswers`. Absent, or answering undefined, a reply goes
   * out in pieces as it streams, which is what Discord, Telegram, Slack, web
   * and the test-injection dispatcher get.
   */
  wholeAnswers?: (agentId: string) => WholeAnswers | undefined;
  /**
   * How long a turn that lost its session to a restart waits for it, and how
   * often it tries again. Only tests pass it; the bridge runs on the measured
   * RESTART_HOLD_MS and RESTART_RETRY_MS.
   */
  restartHold?: { boundMs: number; retryMs: number };
  /**
   * Where a message that arrives while the bridge is stopping is kept for the
   * next bridge to answer. Optional for the same reason as the others: the
   * test-injection dispatcher never hands a message on. Absent, or failing to
   * keep one, the person is told to send it again.
   */
  pendingMessages?: PendingMessages;
  /**
   * The status line of a turn on the agent's channel, or undefined where the
   * channel keeps none: see `ChatAdapter.statusLine`. Asked once per turn,
   * right after the send target and before the first await. Optional: the
   * test-injection dispatcher has no channel, and absent, no turn shows a
   * status.
   */
  resolveStatusLine?: (agentId: string, userId: string) => StatusLine | undefined;
  /**
   * The sentence naming a step, from the control-plane's catalogue. Optional
   * for the same reason as `creditCheck`; absent, or failing, the status line
   * says the bridge's own plain sentence.
   */
  toolStep?: (agentId: string, step: ToolStep) => Promise<string>;
  /**
   * Writes the summary of a person's session that `askForSummary` accepted,
   * while the conversation's order is held for it. Optional: only tests pass
   * it; without it the dispatcher has the session write the summary through
   * `/compact` and hands its text to `onSummaryWithheld`.
   */
  writeSummary?: (agentId: string, userId: string) => Promise<void>;
}

/**
 * How long a stopping bridge waits for the turns in flight to end. A turn
 * that ends within it is answered in full; one still running at the end is
 * interrupted and the person told so. The release that recreates the bridge
 * waits this long at most, and the container must be given longer than this
 * and STOP_NOTICE_MS together to stop, or it is killed before the notices go
 * out. The bridge reads CERASE_ACP_STOP_DRAIN_MS in its place, for tests.
 */
export const STOP_DRAIN_MS = 180_000;

/**
 * How long a stopping bridge waits, once it has ended the sessions of the
 * turns still running, for those turns to tell their person. Each first asks
 * whether the slot restarted, two looks at the container a second apart with
 * up to five seconds each, and then sends one message.
 */
export const STOP_NOTICE_MS = 20_000;

/** What a stopping bridge did with the turns in flight, for its log. */
export interface StopReport {
  /** Turns running when the bridge started to stop. */
  turnsAtStop: number;
  /** How long it waited for them, in ms. */
  waitedMs: number;
  /** Turns still running at the limit, ended with the notice. */
  turnsInterrupted: number;
  /** Turns still running once the notices had their time. */
  turnsUnfinished: number;
  /** Messages kept for the next bridge to answer. */
  messagesKept: number;
}

const REFUSAL: Record<"it" | "en" | "es" | "fr" | "unknown", string> = {
  it: "Non sono ancora autorizzato a parlare con te — chiedi al tuo amministratore.",
  en: "I'm not authorised to talk to you yet — ask your admin.",
  es: "Aún no tengo permiso para hablar contigo — pídeselo a tu administrador.",
  fr: "Je n'ai pas encore le droit de te parler — demande à ton administrateur.",
  unknown: "I'm not authorised to talk to you yet — ask your admin.",
};

// A turn that throws (opencode crash, ACP rejection, gateway
// abort) must not leave the user staring at 👀 + a stopped typing
// indicator. Localized so non-Italian users aren't replied to in mixed
// language (same detectLanguage source as the refusal copy).
const TURN_ERROR: Record<"it" | "en" | "es" | "fr" | "unknown", string> = {
  it: "Si è verificato un errore, riprova tra poco.",
  en: "Something went wrong, please try again shortly.",
  es: "Se ha producido un error, inténtalo de nuevo en un momento.",
  fr: "Une erreur s'est produite, réessaie dans un instant.",
  unknown: "Something went wrong, please try again shortly.",
};

// A turn that completes but emits zero text chunks would
// otherwise send nothing at all — indistinguishable from a dead bridge.
const TURN_EMPTY: Record<"it" | "en" | "es" | "fr" | "unknown", string> = {
  it: "Non ho prodotto una risposta. Riprova o riformula la richiesta.",
  en: "I didn't produce a reply. Try again or rephrase.",
  es: "No he generado una respuesta. Inténtalo de nuevo o reformula.",
  fr: "Je n'ai pas produit de réponse. Réessaie ou reformule.",
  unknown: "I didn't produce a reply. Try again or rephrase.",
};

// A turn that ended with no text and no tool call, tried again three times
// (see empty-turn.ts) and still without an answer. The model is not failing:
// it keeps ending on its reasoning, so the person is told it is taking longer,
// not that something broke.
const TURN_SLOW: Record<"it" | "en" | "es" | "fr" | "unknown", string> = {
  it: "Ci sto mettendo più del previsto a risponderti. Riprova tra qualche minuto.",
  en: "This is taking me longer than expected. Please try again in a few minutes.",
  es: "Me está llevando más tiempo de lo previsto responderte. Inténtalo de nuevo en unos minutos.",
  fr: "Cela me prend plus de temps que prévu pour te répondre. Réessaie dans quelques minutes.",
  unknown: "This is taking me longer than expected. Please try again in a few minutes.",
};

// A turn whose answer came out as a tool call written as text, twice: the
// first was held back and the assistant was given one more try, and the second
// was held back too. The person has been sent nothing that answers them, and
// the one thing that can still help is asking again.
const TURN_UNSENT: Record<"it" | "en" | "es" | "fr" | "unknown", string> = {
  it: "La risposta non mi è uscita in modo corretto e non te l'ho mandata. Chiedimelo di nuovo, per favore.",
  en: "My answer did not come out right, so I did not send it. Please ask me again.",
  es: "Mi respuesta no ha salido bien y no te la he enviado. Pídemelo de nuevo, por favor.",
  fr: "Ma réponse n'est pas sortie correctement et je ne te l'ai pas envoyée. Redemande-moi, s'il te plaît.",
  unknown: "My answer did not come out right, so I did not send it. Please ask me again.",
};

/**
 * Picks the polite-refusal copy matching the language detected in
 * `text`. Exported for the refusals sent outside the dispatcher: the CLI's
 * and the Workspace Chat listener's.
 */
export function pickRefusalMessage(text: string): string {
  return REFUSAL[detectLanguage(text)];
}

/** Localized "the turn failed" copy (see TURN_ERROR). */
export function pickErrorMessage(text: string): string {
  return TURN_ERROR[detectLanguage(text)];
}

/** Localized "the turn produced nothing" copy (see TURN_EMPTY). */
export function pickEmptyMessage(text: string): string {
  return TURN_EMPTY[detectLanguage(text)];
}

/** Localized "this is taking longer" copy (see TURN_SLOW). */
export function pickSlowMessage(text: string): string {
  return TURN_SLOW[detectLanguage(text)];
}

// The copy for a turn refused for lack of credits: the control-plane's credit
// check answered 402 before the turn, or the turn failed on the LiteLLM credit
// gate's error (isCreditExhaustedError). The generic failure copy would invite
// a retry that cannot succeed.
const TURN_NO_CREDITS: Record<"it" | "en" | "es" | "fr" | "unknown", string> = {
  it: "I crediti dell'organizzazione sono esauriti — avvisa il tuo amministratore, che può chiederne altri a Cerase.",
  en: "Your organisation's credits are exhausted — tell your admin, who can ask Cerase for more.",
  es: "Los créditos de la organización se han agotado — avisa a tu administrador, que puede pedir más a Cerase.",
  fr: "Les crédits de l'organisation sont épuisés — préviens ton administrateur, qui peut en demander d'autres à Cerase.",
  unknown: "Your organisation's credits are exhausted — tell your admin, who can ask Cerase for more.",
};

/** Localized "no credits left" copy (see TURN_NO_CREDITS). */
export function pickNoCreditsMessage(text: string): string {
  return TURN_NO_CREDITS[detectLanguage(text)];
}

// A scheduled message's turn failed on every try: the first failure was held
// back so the person did not hear about a transient error, and the tries that
// followed failed too. The copy names the scheduled message, because by now the
// person may no longer remember what they asked for.
const TURN_RETRY_FAILED: Record<"it" | "en" | "es" | "fr" | "unknown", (label: string) => string> = {
  it: (label) => `Non sono riuscito a completare «${label}», nemmeno riprovando.`,
  en: (label) => `I could not complete "${label}", even after trying again.`,
  es: (label) => `No he podido completar «${label}», ni siquiera al reintentarlo.`,
  fr: (label) => `Je n'ai pas pu terminer « ${label} », même en réessayant.`,
  unknown: (label) => `I could not complete "${label}", even after trying again.`,
};

// Dedicated copy for a turn the watchdog ended at its CEILING: the child was
// alive and streaming the whole time and simply ran past the configured limit.
// The generic "something went wrong" invites an immediate retry of the same
// request, which is the one thing that reproduces it — so this names what
// happened and asks for a smaller piece of work.
const TURN_TOO_LONG: Record<"it" | "en" | "es" | "fr" | "unknown", string> = {
  it: "Ci stavo lavorando ma ho superato il tempo massimo per una singola richiesta. Prova a spezzarla in due, oppure chiedimi la parte che ti serve per prima.",
  en: "I was working on it but went past the maximum time for a single request. Try splitting it in two, or ask me for the part you need first.",
  es: "Estaba trabajando en ello pero he superado el tiempo máximo para una sola petición. Prueba a dividirla en dos, o pídeme antes la parte que necesitas.",
  fr: "J'y travaillais mais j'ai dépassé le temps maximum pour une seule demande. Essaie de la couper en deux, ou demande-moi d'abord la partie qu'il te faut.",
  unknown:
    "I was working on it but went past the maximum time for a single request. Try splitting it in two, or ask me for the part you need first.",
};

/** Localized "this turn ran past its ceiling" copy (see TURN_TOO_LONG). */
export function pickTooLongMessage(text: string): string {
  return TURN_TOO_LONG[detectLanguage(text)];
}

/**
 * Recognise the turn the watchdog ended for passing its ceiling, as opposed to
 * the one it killed for going silent. The class is the real test; the message
 * is checked too because a queue or an adapter between here and the manager may
 * hand the error on wrapped, and the whole point of this branch is that the
 * user is told what happened rather than given the generic failure.
 */
export function isTurnCeilingError(err: unknown): boolean {
  if (err instanceof TurnWatchdogError) return err.reason === "ceiling";
  const text = err instanceof Error ? err.message : String(err);
  return /turn watchdog: the turn was still running/i.test(text);
}

/**
 * Recognise the credit-gate abort in a failed turn's error
 * chain. The signatures come from litellm/hooks/cerase_credit_gate.py
 * ("cerase credit gate: …") and LiteLLM's BudgetExceededError; the raw
 * text survives into the ACP error message opencode reports.
 */
export function isCreditExhaustedError(err: unknown): boolean {
  const text = err instanceof Error ? `${err.message}` : String(err);
  return /cerase credit gate|BudgetExceeded|credits? exhausted/i.test(text);
}

/** A turn being held through a restart: see `Dispatcher.promptThroughRestarts`. */
interface RestartHold {
  /** Settles when the turns of this conversation held before this one are done. */
  before: Promise<void>;
  /** Whether another turn of this conversation was being held when this one started. */
  afterAnother: boolean;
  heldAt: number;
  deadline: number;
  retryMs: number;
  end: () => void;
}

/** One prompt's reply on its way from the ACP stream to the send queue: see `Dispatcher.replyStream`. */
interface ReplyStream {
  push: (update: Parameters<SessionUpdateHandler>[0]) => boolean;
  /** Flush what is left, after any pending message-kind lookup has answered. */
  end: () => Promise<void>;
  /** Drop whatever is held and not yet queued, and take nothing more. */
  discard: () => void;
  endedInMarkup: () => boolean;
  endedInOtherScript: () => boolean;
  /** True when the last message the stream judged by its message id was a summary. */
  endedOnSummary: () => boolean;
  /** The id of the last message the stream took as an answer, if any. */
  answerMessageId: () => string | undefined;
}

/** One message whose kind a reply stream is deciding: see `Dispatcher.replyStream`. */
interface HeldMessage {
  id: string;
  kind: MessageKind | "pending";
  /** The whole text of a summary, kept until the message ends. */
  text: string;
  withheld: boolean;
}

/** What `Dispatcher.handleMessage` accepts besides the message itself. */
export interface HandleMessageOptions {
  /**
   * Whether the person wrote this text, as opposed to a scheduled message or a
   * replay of one. Defaults to true. A platform note is never the person's,
   * whatever this says.
   */
  byPerson?: boolean;
  /**
   * Hold the generic failure copy back, so a caller that will try once more
   * can keep a transient error from reaching the person. The result then
   * carries `retryable: true` and no notice. Every failure with a copy of its
   * own (no credits, interrupted, restart outlasted, too long) is sent as usual,
   * and so is one whose try ran a tool or wrote to the person.
   */
  holdFailureCopy?: boolean;
  /**
   * The scheduled message's name, used by the second-failure copy that
   * replaces the generic one. Ignored when the failure has a copy of its own.
   */
  failureLabel?: string;
  /**
   * The `outcome_ref` of the inject that asked for this turn; the turn's
   * report carries it, so the control-plane can tell which fire it answered.
   */
  outcomeRef?: string;
}

/** What a turn's prompt carries besides the person's words: see `preparePrompt`. */
interface PreparedPrompt {
  promptText: string;
  context?: string;
  googleLinks: boolean;
  instructionsChanged: boolean;
  platformNotes: number;
}

/**
 * What `askForSummary` answered: the request was refused for a named reason,
 * or it was accepted and the write to wait on was started.
 */
export type SummaryRequest =
  | { accepted: false; reason: "unknown_session" | "busy" }
  | { accepted: true; written: Promise<void> };

export class Dispatcher {
  // Per conversation, the end of the turns being held through a restart. A
  // turn held after another waits for it, and a message that arrives meanwhile
  // waits for both, so the assistant answers them in the order they were sent.
  private holds = new Map<string, Promise<void>>();

  // Per conversation, the end of the last turn that has taken its place: see
  // `turnInOrder`. Every turn waits for the one before it to end, follow-ups
  // included.
  private inOrder = new Map<string, Promise<void>>();
  // Every summary being written now: a stopping bridge waits for them before it
  // ends any session, so no summary is cut halfway.
  private summaries = new Set<Promise<void>>();
  // The place in a conversation's order held by a summary rather than a turn. A
  // message that waited only behind one did not wait for earlier work of the
  // person's, so it is not marked as written during that work.
  private summaryPlaces = new WeakSet<Promise<void>>();
  /** The conversations whose running turn a person asked for, by agent and user. */
  private byPersonNow = new Set<string>();

  // Per conversation, the turns `handleMessage` is running now, whoever sent
  // them: an adapter, a scheduled message, a platform note.
  private running = new Map<string, Set<Promise<DeliveryResult>>>();

  // Set when the bridge starts to stop. From then on a message is kept for the
  // next bridge rather than sent to the assistant.
  private stopping = false;
  // Set when the stop has waited as long as it waits. A turn that fails from
  // then on was cut off by the stop, and its person is told that.
  private interrupting = false;
  private kept = 0;

  constructor(private deps: DispatcherDeps) {}

  /**
   * Settles when every turn of this conversation that is running now has
   * ended, whether it worked or not; null when none is running. A platform
   * note that arrives during a turn waits on this to join the notes that
   * arrive with it (see note-coalescer.ts).
   */
  turnsRunning(agentId: string, userId: string): Promise<void> | null {
    const turns = this.running.get(`${agentId}:${userId}`);
    if (!turns || turns.size === 0) return null;
    return Promise.allSettled([...turns]).then(() => undefined);
  }

  /** Whether the bridge has started to stop: see `stop`. */
  isStopping(): boolean {
    return this.stopping;
  }

  /**
   * Stop taking turns, for a bridge that is going away.
   *
   * From the call on, a message is kept for the next bridge instead of being
   * sent to the assistant. So is every message received earlier whose prompt
   * has not been sent yet: one whose session is still starting, one queued
   * behind a turn of its conversation, one held through a slot restart. The
   * turns the assistant is already working on go on, for up to `limitMs`. A
   * summary being written is never cut: the bridge waits for it before it ends
   * any session. The turns still running after that are cut off: their sessions
   * are ended through `endSessions`, and each tells its person that an update
   * interrupted the answer. Such a turn is not kept, because the assistant may
   * already have acted on it; only a message the assistant never saw is
   * answered again.
   */
  async stop(opts: { limitMs: number; noticeMs: number; endSessions: () => Promise<void> }): Promise<StopReport> {
    this.stopping = true;
    this.deps.sessionManager.stopStartingTurns();
    const startedAt = Date.now();
    const turnsAtStop = this.turnsInFlight().length;
    logger.info(
      { turnsInFlight: turnsAtStop, limitMs: opts.limitMs },
      "the bridge is stopping — waiting for the turns in flight to end; a message arriving meanwhile is kept for the next bridge",
    );
    await this.turnsEnd(opts.limitMs);
    const waitedMs = Date.now() - startedAt;
    // A summary is bounded by the session manager's own watchdog, so it gets no
    // limit of its own here. No session is ended before it is written.
    if (this.summaries.size > 0) {
      logger.info(
        { summaries: this.summaries.size },
        "the bridge is stopping — waiting for the summaries being written before it ends any session",
      );
      await Promise.allSettled([...this.summaries]);
    }
    // The messages that waited behind a summary are now kept for the next
    // bridge, and end on their own: let their callbacks run before counting the
    // turns still running.
    await new Promise((resolve) => setImmediate(resolve));
    let still = this.turnsInFlight().length;
    const turnsInterrupted = still;
    if (still > 0) {
      this.interrupting = true;
      logger.warn(
        { turnsInterrupted: still, waitedMs },
        "turns still running at the limit — ending their sessions and telling each person an update interrupted the answer",
      );
      await opts.endSessions();
      still = await this.turnsEnd(opts.noticeMs);
    }
    const report: StopReport = {
      turnsAtStop,
      waitedMs,
      turnsInterrupted,
      turnsUnfinished: still,
      messagesKept: this.kept,
    };
    logger.info(report, "the bridge has stopped taking turns");
    return report;
  }

  private turnsInFlight(): Promise<DeliveryResult>[] {
    return [...this.running.values()].flatMap((turns) => [...turns]);
  }

  /**
   * Settles when no turn is running, or after `ms`, with how many still are.
   * A turn that starts meanwhile is waited for too; while stopping, every one
   * that does is a message being kept, which takes no time.
   */
  private async turnsEnd(ms: number): Promise<number> {
    const deadline = Date.now() + ms;
    for (;;) {
      const turns = this.turnsInFlight();
      const left = deadline - Date.now();
      if (turns.length === 0 || left <= 0) return turns.length;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled(turns),
        new Promise((resolve) => {
          timer = setTimeout(resolve, left);
        }),
      ]);
      clearTimeout(timer);
    }
  }

  /**
   * Keep a message the assistant has not seen for the next bridge, and report
   * it delivered: the adapter acknowledged it on arrival as it does every
   * message, and the answer comes from the next bridge. A message that cannot
   * be kept is answered with the notice a message gets when the assistant is
   * restarting, which asks the person to send it again.
   */
  private async keepForNextBridge(
    agentId: string,
    userId: string,
    text: string,
    receivedAt: number,
  ): Promise<DeliveryResult> {
    const kept = this.deps.pendingMessages?.keep({ agentId, userId, text, receivedAt });
    if (kept) {
      this.kept += 1;
      logger.info(
        { agentId, userId, textLen: text.length },
        "the bridge is stopping — message kept for the next bridge to answer",
      );
      return { ok: true };
    }
    logger.error(
      { agentId, userId, textLen: text.length },
      "the bridge is stopping and the message could not be kept — telling the person to send it again",
    );
    const r = await this.safeSend(
      this.deps.resolveSendTarget(agentId, userId),
      restartOutlastedNotice(this.noticeLang(agentId, userId, text)),
      agentId,
      userId,
      "message-not-kept notice",
    );
    return r.ok ? { ok: false, error: new Error("the bridge was stopping and the message could not be kept") } : r;
  }

  private trackTurn(agentId: string, userId: string, turn: Promise<DeliveryResult>): void {
    const key = `${agentId}:${userId}`;
    let turns = this.running.get(key);
    if (!turns) {
      turns = new Set();
      this.running.set(key, turns);
    }
    const set = turns;
    set.add(turn);
    const forget = () => {
      set.delete(turn);
      if (set.size === 0 && this.running.get(key) === set) this.running.delete(key);
    };
    turn.then(forget, forget);
  }

  /**
   * The language a notice the bridge writes by itself is in. The message's own
   * detection first; on a message too short to say («vedi contatti?»), the
   * last language this person wrote in; before anybody has, the organisation's.
   * When none of the three answers it is "unknown", which this file's own copy
   * writes in English and platform-notices.ts in Italian.
   */
  private noticeLang(agentId: string, userId: string, text: string): SupportedLang {
    const detected = detectLanguage(text);
    if (detected !== "unknown") return detected;
    const last = this.deps.turnMeta.languageFor(agentId, userId);
    if (last !== "unknown") return last;
    return this.deps.config.locale ?? "unknown";
  }

  /**
   * Tell a person that the messages kept for them across a restart are too
   * old to be answered now, in the assistant's voice and the language they
   * wrote them in. No turn runs: the assistant never sees them.
   */
  tellKeptMessagesExpired(agentId: string, userId: string, texts: string[]): Promise<DeliveryResult> {
    return this.safeSend(
      this.deps.resolveSendTarget(agentId, userId),
      keptMessagesExpiredNotice(this.noticeLang(agentId, userId, texts.join("\n")), texts.length),
      agentId,
      userId,
      "kept-messages-expired notice",
    );
  }

  /**
   * Post a plain, deterministic message to the agent's channel without
   * running a model turn (e.g. the scheduled-message heads-up). Uses the same
   * send target the reply pipeline uses, and returns the delivery outcome so
   * the inject endpoint can answer 500 when it fails.
   */
  async sendSystemMessage(agentId: string, userId: string, text: string): Promise<DeliveryResult> {
    const send = this.deps.resolveSendTarget(agentId, userId);
    return send(text);
  }

  /**
   * A notice from the platform, in the channel's own box where the adapter
   * draws one and spelled out, address included, where it does not. No model
   * turn: the assistant did not write it and must not answer it.
   */
  async sendNotice(agentId: string, userId: string, notice: PlatformNotice): Promise<DeliveryResult> {
    const target = this.deps.resolveNoticeTarget?.(agentId, userId);
    if (target) return target(notice);
    return this.sendSystemMessage(agentId, userId, noticeText(notice));
  }

  /**
   * Close a notice the agent's channel posted: its button reads `closed` and
   * can no longer be pressed. Undefined when the channel cannot edit a notice,
   * which the endpoint tells apart from an edit the channel refused.
   */
  async closeNotice(
    agentId: string,
    ref: NoticeRef,
    notice: PlatformNotice,
    closed: string,
  ): Promise<DeliveryResult | undefined> {
    const closer = this.deps.resolveNoticeCloser?.(agentId);
    return closer ? closer(ref, notice, closed) : undefined;
  }

  /**
   * Run one message and report it. `ok` iff the turn did not fail, every
   * delivery succeeded, every file the reply carried reached the person, and
   * the answer was not held back as tool-call markup twice. A turn failure is
   * `prompt()` throwing; a delivery failure is a chunk the SendQueue lost
   * after its retries, or a direct send (refusal, notice, error copy) that
   * failed.
   */
  handleMessage(
    agentId: string,
    userId: string,
    text: string,
    receivedAt = Date.now(),
    options?: HandleMessageOptions,
  ): Promise<DeliveryResult> {
    const turn = this.runTurn(agentId, userId, text, receivedAt, options?.byPerson !== false, options);
    this.trackTurn(agentId, userId, turn);
    return turn;
  }

  private async runTurn(
    agentId: string,
    userId: string,
    text: string,
    receivedAt: number,
    byPerson: boolean,
    options?: HandleMessageOptions,
  ): Promise<DeliveryResult> {
    // Allowlist gate. isAllowed throws on unknown agent id — let that
    // propagate so the adapter logs it as a wiring bug.
    if (!isAllowed(this.deps.config, agentId, userId)) {
      logger.info({ agentId, userId }, "rejected DM: user not in allowlist");
      const send = this.deps.resolveSendTarget(agentId, userId);
      // The refusal is the whole response — its delivery outcome IS the result.
      return this.safeSend(send, REFUSAL[this.noticeLang(agentId, userId, text)], agentId, userId, "refusal message");
    }

    // Before anything is asked of the control-plane, and before the send
    // target is made: the next bridge does both for this message.
    if (this.stopping) return this.keepForNextBridge(agentId, userId, text, receivedAt);

    const send = this.deps.resolveSendTarget(agentId, userId);
    // Before the first await, as the send target: on Workspace Chat both are
    // this turn's placeholder, and a second message from the same person
    // arriving meanwhile brings a placeholder of its own.
    const line = this.statusLineFor(agentId, userId);

    // Proactive out-of-credits gate, before spawning the ACP child / calling
    // prompt(). opencode swallows the LiteLLM 429/402, so the reactive catch
    // (below) never fires on exhaustion — the turn hangs until the watchdog.
    // Check first: if the tenant is out, reply the no-credits copy and
    // return without starting a turn. The reply is the whole response, so
    // its delivery outcome is the result.
    //
    // Fail-open: no dep → proceed; a check that THROWS
    // (control-plane unreachable) → log + proceed. A bridge that can't reach
    // the control-plane must never block chat; the reactive catch stays as a
    // belt for the rare overspend window.
    if (this.deps.creditCheck) {
      try {
        const { exhausted } = await this.deps.creditCheck(agentId);
        if (exhausted) {
          logger.info({ agentId, userId }, "credit gate: tenant exhausted — replying no-credits, not spawning");
          return this.safeSend(
            send,
            TURN_NO_CREDITS[this.noticeLang(agentId, userId, text)],
            agentId,
            userId,
            "no-credits message",
          );
        }
      } catch (err) {
        logger.warn({ err, agentId, userId }, "credit gate: pre-check failed — proceeding (fail-open)");
      }
    }

    // A message the person writes while a turn of this conversation runs can
    // go into the work in progress: opencode takes such a prompt at the
    // model's next step and answers it with that work, so the person is heard
    // without waiting for the answer to their earlier message. Scheduled
    // messages and platform notes are left out: the person did not write them
    // during that work. Nor does a message go into a work nobody asked for
    // just now, a scheduled message or a platform note: it is a request of its
    // own, and its gated actions would share that work's approval page. A
    // message that cannot be sent that way waits below.
    const person = byPerson && !isPlatformNote(text);
    // The hosts the person names reach the control-plane before the turn, so
    // the assistant can open the pages they asked about. A grant that fails is
    // only logged: the turn must not wait on, or be lost to, the control-plane.
    if (person && this.deps.grantReachableHosts) {
      const hosts = hostsNamedIn(text);
      if (hosts.length > 0) {
        try {
          await this.deps.grantReachableHosts(agentId, hosts);
        } catch (err) {
          logger.warn({ err, agentId }, "the hosts named in the message could not be granted — the turn proceeds");
        }
      }
    }
    // A voice message reaches the bridge as an upload path and nothing else.
    // Ask for its words before the prompt is built, so the assistant opens
    // with what the person said. The upload marker is written only for a file
    // the person sent, so it identifies their message even on an inject that
    // did not carry `from_person`; a platform note is never transcribed.
    // Only then is the turn's status made this early, because a transcription
    // can take a while and the person keeps the signal a running turn gives;
    // every other message makes it when its turn comes, as before.
    let status: TurnStatus | undefined;
    if (!isPlatformNote(text) && (person || UPLOADED_FILES_LINE.test(text)) && this.hasAudioToTranscribe(text)) {
      status = line && this.turnStatus(agentId, userId, text, line);
      text = await this.transcribeVoiceAttachments(agentId, text);
    }
    const conversationKey = `${agentId}:${userId}`;
    let prepared: PreparedPrompt | undefined;
    const sm = this.deps.sessionManager;
    // Asked before the prompt is built, because building it hands over the
    // platform notes waiting for this conversation and records this turn's
    // time: a message with no work to join is built when its own turn comes.
    const working = typeof sm.workInProgress === "function" && sm.workInProgress(agentId, userId);
    if (person && this.inOrder.has(conversationKey) && working && this.byPersonNow.has(conversationKey)) {
      try {
        // Built once: a message that falls back after a failed send keeps the
        // mark of having been written during the previous work, and the notes
        // already handed over with it.
        prepared = await this.preparePrompt(agentId, userId, text, { writtenAt: receivedAt });
        const alongside = this.deps.sessionManager.promptAlongside(
          agentId,
          userId,
          prepared.promptText,
          prepared.context ? { context: prepared.context } : undefined,
        );
        if (alongside) {
          // What the work asked so far reaches the person now, on its page:
          // what is asked from here on may serve this message.
          this.reportTurnEnded(agentId, userId);
          const holding = this.deps.sessionManager.holdTurn(agentId);
          try {
            await alongside;
            logger.info({ agentId, userId, textLen: text.length }, "the message was sent into the work in progress");
            void status?.close();
            return { ok: true };
          } finally {
            holding();
          }
        }
      } catch (err) {
        logger.warn(
          { err, agentId, userId },
          "sending the message into the work in progress failed — it waits for its turn",
        );
      }
    }

    // One turn of a conversation at a time, from its first prompt to its last
    // follow-up. A message that could not join the work in progress waits
    // here, not in the session's queue: a follow-up the bridge sends after the
    // turn's prompt ended (another try after an empty answer or a held-back
    // one, the correction of a file that did not arrive) is part of the same
    // turn, and on 6 October one queued behind the person's «??» left them
    // reading nothing while the answer to their earlier message waited.
    const { release, waited } = await this.turnInOrder(agentId, userId);
    if (person) this.byPersonNow.add(conversationKey);
    status ??= line && this.turnStatus(agentId, userId, text, line);
    // Whether the turn's answer reached the person and the answer message its
    // own prompt received; `answer` fills both in. The turn's report says how
    // it ended from them.
    const finished: { answered: boolean; messageId?: string } = { answered: false };
    let result: DeliveryResult | undefined;
    try {
      // A bridge that began to stop while this message waited keeps it for
      // the next one: the assistant has not seen it.
      if (this.stopping) return await this.keepForNextBridge(agentId, userId, text, receivedAt);
      result = await this.answer(agentId, userId, text, receivedAt, send, status, {
        writtenAt: person && waited ? receivedAt : undefined,
        prepared,
        holdFailureCopy: options?.holdFailureCopy,
        failureLabel: options?.failureLabel,
        finished,
      });
      return result;
    } finally {
      // After the turn's last follow-up, and not awaited: a status line the
      // channel is slow to take down holds up neither this turn's result nor
      // the next turn of the conversation.
      void status?.close();
      this.byPersonNow.delete(conversationKey);
      // Read before the release, so the session is still the one the turn ran
      // in; a test double may not offer it.
      const sessionId = typeof sm.currentSessionId === "function" ? sm.currentSessionId(agentId, userId) : undefined;
      release();
      this.reportTurnEnded(agentId, userId, {
        ok: result?.ok === true && finished.answered,
        byPerson: person,
        ...(sessionId ? { sessionId } : {}),
        ...(finished.messageId ? { messageId: finished.messageId } : {}),
        ...(options?.outcomeRef ? { outcomeRef: options.outcomeRef } : {}),
      });
    }
  }

  /**
   * Tell the control-plane the work so far is over, so it sends the person one
   * approval link for what that work asked. Not awaited: a control-plane that
   * cannot hear it must hold up neither this turn's result nor the next turn of
   * the conversation.
   */
  private reportTurnEnded(agentId: string, userId: string, outcome?: TurnOutcome): void {
    void this.deps.turnEnded?.(agentId, userId, outcome)?.catch((err) => {
      logger.warn({ err, agentId, userId }, "the turn's end could not be reported to the control-plane");
    });
  }

  /**
   * The status line the agent's channel keeps for this turn, if any. A channel
   * that fails to make one costs the turn nothing: it runs without a status.
   */
  private statusLineFor(agentId: string, userId: string): StatusLine | undefined {
    try {
      return this.deps.resolveStatusLine?.(agentId, userId);
    } catch (err) {
      logger.warn({ err, agentId, userId }, "no status line for this turn: the channel could not make one");
      return undefined;
    }
  }

  /**
   * The person's message with one voice line per transcribed audio upload, in
   * the order the files were uploaded and immediately before the
   * `[Uploaded files: …]` line. A file the control-plane could not transcribe
   * leaves the message as it was for that file.
   */
  private async transcribeVoiceAttachments(agentId: string, text: string): Promise<string> {
    const transcribe = this.deps.transcribeVoice;
    const uploads = UPLOADED_FILES_LINE.exec(text);
    if (!transcribe || !uploads) return text;
    const audio = uploadedAudio(uploads);
    if (audio.length === 0) return text;

    const lines: string[] = [];
    for (const path of audio) {
      let transcript: string | null = null;
      try {
        transcript = await transcribe(agentId, path);
      } catch (err) {
        logger.warn({ err, agentId, path }, "the voice message could not be transcribed");
      }
      if (transcript !== null) lines.push(voiceTranscriptLine(path, transcript));
    }
    if (lines.length === 0) return text;

    const marker = uploads[0];
    const start = uploads.index;
    return `${text.slice(0, start)}${lines.join("\n")}\n${marker}${text.slice(start + marker.length)}`;
  }

  /** Whether this message has an uploaded audio file and a way to transcribe it. */
  private hasAudioToTranscribe(text: string): boolean {
    const uploads = UPLOADED_FILES_LINE.exec(text);
    return this.deps.transcribeVoice !== undefined && uploads !== null && uploadedAudio(uploads).length > 0;
  }

  /** What decides the status line of one turn: see turn-status.ts. */
  private turnStatus(agentId: string, userId: string, text: string, line: StatusLine): TurnStatus {
    const lang = this.noticeLang(agentId, userId, text);
    const toolStep = this.deps.toolStep;
    return new TurnStatus({
      line,
      sentence: toolStep && ((tool, input) => toolStep(agentId, { tool, input, lang })),
      fallback: workingNotice(lang),
      compaction: compactionNotice(lang),
      context: { agentId, userId },
    });
  }

  /**
   * A summary of a session is asked of the bridge because only the bridge sees
   * a turn before its message reaches the assistant. It is refused while a turn
   * of the conversation runs or a message of it waits, including one still
   * being prepared, or while the bridge is stopping; otherwise it holds the
   * conversation's order until the summary is written, so a message arriving
   * meanwhile waits for it.
   *
   * Not async: the check and the taking of the order happen in one synchronous
   * call, with nothing able to run in between.
   */
  askForSummary(agentId: string, userId: string, sessionId: string): SummaryRequest {
    if (!this.deps.sessionManager.holdsSession(agentId, userId, sessionId)) {
      return { accepted: false, reason: "unknown_session" };
    }
    const key = `${agentId}:${userId}`;
    const received = this.running.get(key)?.size ?? 0;
    if (this.stopping || this.inOrder.has(key) || received > 0) {
      logger.info({ agentId, userId }, "summary refused: the conversation has a turn running or a message waiting");
      return { accepted: false, reason: "busy" };
    }
    const { release } = this.takeOrder(key, true);
    logger.info({ agentId, userId }, "summary accepted: the conversation's order is held until it is written");
    const written = Promise.resolve()
      .then(() => this.writeSummary(agentId, userId, sessionId))
      .finally(release);
    this.summaries.add(written);
    const forget = () => {
      this.summaries.delete(written);
    };
    written.then(forget, forget);
    return { accepted: true, written };
  }

  /**
   * Write the summary an accepted request asked for. Without the dependency the
   * session writes it through opencode's own command, and the text goes to the
   * rolling summary rather than to the chat.
   */
  private async writeSummary(agentId: string, userId: string, sessionId: string): Promise<void> {
    const write = this.deps.writeSummary;
    if (write) {
      await write(agentId, userId);
      return;
    }
    const summary = await this.deps.sessionManager.writeSummary(agentId, userId, sessionId);
    if (summary.trim() !== "") {
      try {
        this.deps.onSummaryWithheld?.(agentId, summary);
      } catch (err) {
        logger.warn({ err, agentId, userId }, "onSummaryWithheld threw — the summary is not kept");
      }
    }
    logger.info({ agentId, userId, summaryLen: summary.length }, "the summary was written");
  }

  /**
   * Take this conversation's place in order, synchronously: read the turn
   * before, set this one as the new tail, and return both. `release` ends this
   * place and clears the tail only if it is still this one, so a turn that
   * released late never removes the place of one that came after it. A place
   * taken for a summary is marked, so a message waiting behind it knows it did
   * not wait for earlier work of the person's.
   */
  private takeOrder(key: string, summary = false): { before: Promise<void> | undefined; release: () => void } {
    const before = this.inOrder.get(key);
    let done: () => void = () => {};
    const mine = new Promise<void>((resolve) => {
      done = resolve;
    });
    const tail = (before ?? Promise.resolve()).then(() => mine);
    if (summary) this.summaryPlaces.add(tail);
    this.inOrder.set(key, tail);
    const release = () => {
      done();
      if (this.inOrder.get(key) === tail) this.inOrder.delete(key);
    };
    return { before, release };
  }

  /**
   * Wait for every turn of this conversation that came before this one, and
   * hold the place of this one until `release` is called. `waited` says an
   * earlier turn was in progress, so a message that could not join it was
   * written during that work. A place held by a summary is not earlier work of
   * the person's: a message that waited only behind it is not marked. While it
   * waits the turn is in no queue of the session manager, so it is counted for
   * the agent as a held turn is.
   */
  private async turnInOrder(agentId: string, userId: string): Promise<{ release: () => void; waited: boolean }> {
    const key = `${agentId}:${userId}`;
    const { before, release } = this.takeOrder(key);
    const waited = before !== undefined && !this.summaryPlaces.has(before);
    if (before) {
      const sm = this.deps.sessionManager;
      const waiting = typeof sm.holdTurn === "function" ? sm.holdTurn(agentId) : () => {};
      try {
        await before;
      } finally {
        waiting();
      }
    }
    return { release, waited };
  }

  /** The turn itself, once every earlier turn of its conversation has ended: see `runTurn`. */
  private async answer(
    agentId: string,
    userId: string,
    text: string,
    receivedAt: number,
    send: SendTarget,
    status: TurnStatus | undefined,
    opts: {
      writtenAt?: number;
      prepared?: PreparedPrompt;
      holdFailureCopy?: boolean;
      failureLabel?: string;
      /** Filled in with whether the answer reached the person and its message id. */
      finished?: { answered: boolean; messageId?: string };
    } = {},
  ): Promise<DeliveryResult> {
    // Behind any turn of this conversation still waiting out a restart.
    await this.holds.get(`${agentId}:${userId}`);

    // Tell the status line when a message of the answer has actually reached
    // the channel: the next step it shows must then come below that message,
    // not above it. A chunk the channel withheld, or kept for later, reached
    // nobody, so it does not count, and the line is only told once the turn has
    // one.
    const channelSend = send;
    const turn = status;
    if (turn) {
      send = async (chunk: string): Promise<DeliveryResult> => {
        const result = await channelSend(chunk);
        if (result.ok && !result.withheld && !result.kept) turn.passed();
        return result;
      };
    }

    // The writing system to judge this turn's answer against: the person's own
    // words, without what the bridge or the console added to the message.
    const judgeScript = personWritesLatin(personWords(text));
    let { queue, reply } = this.openReply(agentId, userId, send, text, judgeScript);
    // The answer message the turn's own prompt received. Only the opening
    // prompt sets it: the later prompts are the bridge's own, and their
    // messages' parent is a prompt the bridge wrote.
    let openingAnswer: string | undefined;

    // Built once: a message that tried to join the work in progress and fell
    // back keeps the prefix and context built for that try, so the mark of
    // having been written during the previous work survives.
    const prepared = opts.prepared ?? (await this.preparePrompt(agentId, userId, text, { writtenAt: opts.writtenAt }));
    const { promptText, context } = prepared;

    logger.info(
      {
        agentId,
        userId,
        textLen: text.length,
        googleLinks: prepared.googleLinks,
        instructionsChanged: prepared.instructionsChanged,
        platformNotes: prepared.platformNotes,
      },
      "dispatching to session manager",
    );

    // Track whether the turn answered the person and whether it failed, so
    // we can surface a user-facing message instead of silence. Text that was
    // withheld whole answers nobody: see `spoke`.
    let produced = false;
    // Whether the turn started a tool. A turn with neither text nor a tool
    // call ended on its reasoning alone, and is tried again below.
    let acted = false;
    let failed = false;
    let creditExhausted = false;
    let restartOutlasted = false;
    // The turn never reached the assistant because the bridge started to stop.
    let keep = false;
    let turnError: Error | undefined;
    // The streamed-reply delivery outcome (from the queue).
    let drainResult: DrainResult = { ok: true };
    // The delivery of the notice saying the conversation started over, when it did.
    let startedOver: DeliveryResult = { ok: true };
    // A turn owns the attach outcomes recorded while it streams and nothing an
    // earlier one left behind.
    this.deps.attachOutcomes?.begin(agentId, userId);
    // Every prompt of the turn reports its tools to the status line, the
    // follow-ups included: they are the same turn to the person.
    const watch: SessionUpdateHandler = (update) => status?.observe(update);
    // Every prompt of the turn reports the session writing its summary too.
    const onCompaction = (compacting: boolean) => status?.compacting(compacting);
    // A summary the session is made to write again before the message, because
    // one was left unfinished, is kept like one a turn withholds.
    const onSummary = (summary: string) => this.deps.onSummaryWithheld?.(agentId, summary);
    const onUpdate: SessionUpdateHandler = (update) => {
      watch(update);
      if (update.sessionUpdate === "tool_call") acted = true;
      if (reply.push(update)) produced = true;
    };
    // A try that ended without its answer, cut off by a restart, refused by a
    // session that outgrew its summary, or cut off by a summary that could not
    // be settled. What it already sent stays sent; what it held back is
    // dropped, because the next try answers in full.
    const cut = async () => {
      // What this try answered stays the turn's answer if the next one does not
      // answer at all.
      openingAnswer = reply.answerMessageId() ?? openingAnswer;
      reply.discard();
      const drained = await queue.drain();
      if (!drained.ok) drainResult = drained;
      produced = false;
      ({ queue, reply } = this.openReply(agentId, userId, send, text, judgeScript));
    };
    try {
      try {
        await this.promptThroughRestarts(
          agentId,
          userId,
          promptText,
          onUpdate,
          cut,
          context
            ? { opensTurn: true, context, onCompaction, onSummary }
            : { opensTurn: true, onCompaction, onSummary },
        );
      } catch (err) {
        if (!(err instanceof SessionOutgrownError) && !(err instanceof SummaryNotSettledError)) throw err;
        // The session grew past what the runtime can summarise, or its summary
        // could not be settled, and the session manager has let it go. The
        // message is sent once more, to a new session that starts from the last
        // summary, after the person is told. Any failure of that try is the
        // turn's failure: it is never sent a third time. Until it is queued
        // again the turn is in no queue, so the agent counts it here, as it
        // does a held turn.
        const reason =
          err instanceof SummaryNotSettledError ? "could not settle its summary again" : "outgrew its summary";
        const waiting = this.deps.sessionManager.holdTurn(agentId);
        let note: string;
        try {
          await cut();
          const fresh = await this.startOver(agentId, userId, send, text, reason);
          startedOver = fresh.delivery;
          note = fresh.note;
          // That session is gone, and its answer with it.
          openingAnswer = undefined;
        } finally {
          waiting();
        }
        await this.promptThroughRestarts(agentId, userId, promptText, onUpdate, cut, {
          context: context ? `${note}\n\n${context}` : note,
          onCompaction,
        });
      }
    } catch (err) {
      if (err instanceof BridgeStoppingError) {
        keep = true;
      } else {
        failed = true;
        turnError = err instanceof Error ? err : new Error(String(err));
        creditExhausted = isCreditExhaustedError(err);
        restartOutlasted = err instanceof SessionRestartError;
        logger.error({ err, agentId, userId, creditExhausted }, "agent turn failed");
      }
    } finally {
      // A failed or aborted turn ends here too, so text held back in it is
      // judged the same way and either delivered or withheld, never dropped
      // unread and never carried into the next turn.
      await reply.end();
      const last = await queue.drain();
      if (drainResult.ok) drainResult = last;
      produced = produced && this.spoke(queue, last, reply);
    }
    // The opening prompt is the turn's own: its answer messages' parent is the
    // message that opened the turn, or one the person wrote into it.
    openingAnswer = reply.answerMessageId() ?? openingAnswer;
    if (keep) {
      this.deps.attachOutcomes?.take(agentId, userId);
      return this.keepForNextBridge(agentId, userId, text, receivedAt);
    }
    // A summary asked for while the turn ran can be written after the turn's
    // answer, under a message the person sent into the work in progress, and
    // the loop then stops: that message has no answer of its own. Each such
    // message is sent again, in order and once, as a prompt of its own; these
    // prompts are not checked again, so a summary under one of them does not
    // start the search over.
    const sm = this.deps.sessionManager;
    if (!failed && !this.stopping && reply.endedOnSummary() && typeof sm.unansweredAfterSummary === "function") {
      const unanswered = await sm.unansweredAfterSummary(agentId, userId);
      for (const message of unanswered) {
        if (this.stopping || failed) break;
        logger.warn(
          { agentId, userId, messageId: message.id },
          "the turn ended on a summary written under a message of the person's — sending that message again",
        );
        ({ queue, reply } = this.openReply(agentId, userId, send, text, judgeScript));
        // Only text this prompt delivers counts: text it pushed and the stream
        // withheld whole, another summary, answers nobody.
        const producedBefore: boolean = produced;
        produced = false;
        try {
          await sm.prompt(agentId, userId, message.text, onUpdate, { onCompaction });
        } catch (err) {
          failed = true;
          turnError = err instanceof Error ? err : new Error(String(err));
          creditExhausted = isCreditExhaustedError(err);
          restartOutlasted = err instanceof SessionRestartError;
          logger.error({ err, agentId, userId, creditExhausted }, "the try after an unanswered message failed");
        } finally {
          await reply.end();
          const drained = await queue.drain();
          if (drainResult.ok) drainResult = drained;
          produced = producedBefore || (produced && this.spoke(queue, drained, reply));
        }
      }
    }
    // A turn that ended with no text and no tool call is asked again at once,
    // on the same session, with a note telling the assistant to answer. Nothing
    // is sent to the person between tries, so the typing indicator the adapter
    // holds for the turn stays on; only a fourth empty answer reaches them.
    let emptyTries = 0;
    while (!failed && !produced && !acted && emptyTries < EMPTY_TURN_RETRIES && !this.stopping) {
      emptyTries += 1;
      logger.warn(
        { agentId, userId, attempt: emptyTries, of: EMPTY_TURN_RETRIES },
        "the turn ended with no text and no tool call — asking the assistant again",
      );
      ({ queue, reply } = this.openReply(agentId, userId, send, text, judgeScript));
      try {
        await this.deps.sessionManager.prompt(agentId, userId, emptyTurnRetryPrompt(), onUpdate, { onCompaction });
      } catch (err) {
        failed = true;
        turnError = err instanceof Error ? err : new Error(String(err));
        creditExhausted = isCreditExhaustedError(err);
        restartOutlasted = err instanceof SessionRestartError;
        logger.error({ err, agentId, userId, creditExhausted }, "the try after an empty turn failed");
      } finally {
        await reply.end();
        const drained = await queue.drain();
        if (drainResult.ok) drainResult = drained;
        produced = produced && this.spoke(queue, drained, reply);
      }
    }
    // The retries after an empty turn are the bridge's own prompts, so the
    // turn still answers with the opening prompt's message, if it had one.
    if (opts.finished) {
      opts.finished.answered = produced;
      opts.finished.messageId = openingAnswer;
    }
    // An answer that ended as a tool call written out as text was held back,
    // not sent. The assistant gets one more try on the same session; when that
    // one ends the same way the person is told, because nothing they were sent
    // answers them.
    let answerUnsent = false;
    let retryDrain: DrainResult = { ok: true };
    if (!failed && reply.endedInMarkup()) {
      const retry = await this.retryUnsentAnswer(
        agentId,
        userId,
        send,
        text,
        watch,
        onCompaction,
        toolCallMarkupRetryPrompt(),
        judgeScript,
      );
      retryDrain = retry.drain;
      answerUnsent = !retry.answered;
    } else if (!failed && reply.endedInOtherScript()) {
      // The answer was held back for its writing system, and the assistant is
      // told to write it again in the conversation's language. The retry's own
      // answer is delivered as it is: judging its script again would hold back
      // exactly the text the person may have asked for.
      const retry = await this.retryUnsentAnswer(
        agentId,
        userId,
        send,
        text,
        watch,
        onCompaction,
        otherScriptRetryPrompt(this.noticeLang(agentId, userId, text)),
        false,
      );
      retryDrain = retry.drain;
      answerUnsent = !retry.answered;
    }
    // Read once, here, whatever the turn did: an outcome left in the tracker
    // is an outcome the next turn would inherit.
    const attachFailures = this.deps.attachOutcomes?.take(agentId, userId) ?? [];

    // After any partial output has been flushed, tell the user what
    // happened. Best-effort: a failure here is logged + folded into the
    // delivery outcome, never rethrown.
    let deliveryOk = drainResult.ok && retryDrain.ok && startedOver.ok;
    let failureNotice: string | undefined;
    if (failed) {
      const lang = this.noticeLang(agentId, userId, text);
      // The failure is generic when none of the cases with a copy of their own
      // below applies: only that one is worth holding for a retry, and only
      // when the try neither ran a tool nor wrote to the person. A try that
      // did either did something a second run would do again.
      const generic = !this.interrupting && !creditExhausted && !restartOutlasted && !isTurnCeilingError(turnError);
      if (generic && opts.holdFailureCopy === true && !acted && !produced) {
        return {
          ok: false,
          error: turnError ?? new Error("agent turn failed"),
          retryable: true,
        };
      }
      const copy = generic
        ? opts.failureLabel !== undefined
          ? TURN_RETRY_FAILED[lang](opts.failureLabel)
          : TURN_ERROR[lang]
        : this.interrupting
          ? updateInterruptedNotice(lang)
          : creditExhausted
            ? TURN_NO_CREDITS[lang]
            : restartOutlasted
              ? restartOutlastedNotice(lang)
              : TURN_TOO_LONG[lang];
      const r = await this.safeSend(send, copy, agentId, userId, "turn-error message");
      if (!r.ok) deliveryOk = false;
      else failureNotice = copy;
    } else if (answerUnsent) {
      // The one more try a stop cut off did not fail for the reason it was
      // asked for, and the person is told what did happen.
      const lang = this.noticeLang(agentId, userId, text);
      const copy = this.interrupting ? updateInterruptedNotice(lang) : TURN_UNSENT[lang];
      const r = await this.safeSend(send, copy, agentId, userId, "unsent-answer message");
      if (!r.ok) deliveryOk = false;
      else failureNotice = copy;
    } else if (!produced) {
      // A turn that ran a tool and wrote nothing did something, and is not
      // asked again; one that did neither was, and every try came back empty.
      const lang = this.noticeLang(agentId, userId, text);
      const r = await this.safeSend(
        send,
        acted ? TURN_EMPTY[lang] : TURN_SLOW[lang],
        agentId,
        userId,
        acted ? "empty-reply message" : "taking-longer message",
      );
      if (!r.ok) deliveryOk = false;
    }

    // Fail loud. A failed turn always yields `{ ok: false }`
    // (with the turn's own error); otherwise a swallowed delivery failure does.
    if (failed) {
      return {
        ok: false,
        error: turnError ?? new Error("agent turn failed"),
        ...(failureNotice ? { notice: failureNotice } : {}),
      };
    }
    // A file the person never received cannot close as a delivered turn. The
    // assistant wrote its closing sentence before the upload was attempted, so
    // it is told here what actually happened and given the turn's last word —
    // and the result is a failure whatever it then writes, because the outcome
    // must not depend on a second model call going well.
    if (attachFailures.length > 0) {
      await this.correctAttachClaim(agentId, userId, send, text, attachFailures, watch, onCompaction);
      return { ok: false, error: attachFailureError(attachFailures) };
    }
    if (answerUnsent) {
      return {
        ok: false,
        error: new Error("the answer was held back twice and was not sent"),
        ...(failureNotice ? { notice: failureNotice } : {}),
      };
    }
    if (!deliveryOk) {
      if (!startedOver.ok && drainResult.ok && retryDrain.ok) return startedOver;
      return { ok: false, error: this.deliveryError(drainResult.ok ? retryDrain : drainResult) };
    }
    return { ok: true };
  }

  /**
   * The prompt text and the context block one turn sends: its `[turn_meta:]`
   * prefix, the platform notes, the link ids and the word that the
   * instructions changed. `answer` and the try to join a running work both
   * build them here, so the two cannot drift apart.
   */
  private async preparePrompt(
    agentId: string,
    userId: string,
    text: string,
    opts: { writtenAt?: number } = {},
  ): Promise<PreparedPrompt> {
    // One call, two facts, and neither is worth failing a turn over. The clock
    // goes into every turn_meta block; the last turn's time is used only when
    // this process has no memory of the pair, as after a restart.
    let clock: string | undefined;
    let contextLastTurnAt: number | undefined;
    // Whether the assistant's instructions or skills changed after this
    // conversation's last message: it is told once, in front of this turn.
    let instructionsChanged = false;
    // What the platform posted in this person's chat since the last turn. Each
    // note is handed over once, and goes in front of this turn.
    let notes: string[] = [];
    if (this.deps.turnContext) {
      try {
        const ctx = await this.deps.turnContext(agentId, userId);
        clock = ctx.clock;
        contextLastTurnAt = ctx.lastTurnAt;
        instructionsChanged = ctx.instructionsChanged === true;
        notes = ctx.notes ?? [];
      } catch (err) {
        logger.warn({ err, agentId, userId }, "turn context unavailable — proceeding without a clock");
      }
    }
    const prefix = await this.deps.turnMeta.prefixWithContext(agentId, userId, text, {
      clock,
      resolveLastTurn: contextLastTurnAt === undefined ? undefined : async () => contextLastTurnAt,
      // A turn whose words do not say its language, with no earlier turn in
      // this process to take it from, as after a restart, takes the
      // organisation's, as the bridge's own notices do.
      fallbackLang: this.deps.config.locale,
      writtenAt: opts.writtenAt,
    });
    const promptText = prefix + text;
    // The Google files the message links to, told to the assistant alone with
    // their ids, which the masking of URLs at the model boundary would hide.
    const links = googleLinksNote(text);
    // A message that starts a new conversation is told how the person's
    // previous one ended, when it ended recently; the note that the
    // instructions changed is about a conversation that goes on, so it goes
    // only to one that does.
    const fresh =
      this.deps.recentConversation !== undefined && !this.deps.sessionManager.holdsConversation(agentId, userId);
    let carried: string | undefined;
    if (fresh && this.deps.recentConversation) {
      try {
        const recent = await this.deps.recentConversation(agentId);
        if (recent) carried = recentConversationNote(recent);
      } catch (err) {
        logger.warn(
          { err, agentId, userId },
          "the previous conversation could not be read — the new one starts without it",
        );
      }
    }
    const context = withPlatformNotes(
      notes,
      fresh
        ? [carried, links].filter((part): part is string => part !== undefined).join("\n\n") || undefined
        : withInstructionsChanged(instructionsChanged, links),
    );
    return { promptText, context, googleLinks: links !== undefined, instructionsChanged, platformNotes: notes.length };
  }

  /**
   * Tell the person their conversation is starting over, and build what the
   * new session is told ahead of their message: the assistant's last summary,
   * or that there is none. A summary that cannot be read is logged and the
   * conversation starts over without it. `reason` says what ended the old
   * session, so the log names it.
   */
  private async startOver(
    agentId: string,
    userId: string,
    send: SendTarget,
    text: string,
    reason: string,
  ): Promise<{ note: string; delivery: DeliveryResult }> {
    let summary: LastSummary | undefined;
    if (this.deps.lastSummary) {
      try {
        summary = await this.deps.lastSummary(agentId);
      } catch (err) {
        logger.warn({ err, agentId, userId }, "the last summary could not be read — the new session starts without it");
      }
    }
    logger.warn(
      { agentId, userId, fromSummary: summary !== undefined },
      `the conversation ${reason} — sending the message again to a new session`,
    );
    const delivery = await this.safeSend(
      send,
      startedOverNotice(this.noticeLang(agentId, userId, text), summary !== undefined),
      agentId,
      userId,
      "started-over notice",
    );
    return { note: startedOverNote(summary), delivery };
  }

  /**
   * Send a turn, and when it loses its session to a restart, hold it and send
   * it again until the session is back or the bound has passed.
   *
   * Every try sends the person's message as it came. When the restart cut the
   * assistant off after it had started, opencode already stored that message,
   * and the resumed session holds it twice; what the assistant did before the
   * restart is in the session too, between the two.
   *
   * `onCut` runs after each try a restart cut off, before the next one. Any
   * other failure, on any try, is the turn's failure. Past
   * the bound the last SessionRestartError is thrown, which the caller tells
   * the person about in words of its own. `options` go with every try.
   */
  private async promptThroughRestarts(
    agentId: string,
    userId: string,
    promptText: string,
    onUpdate: SessionUpdateHandler,
    onCut: () => Promise<void>,
    options?: PromptOptions,
  ): Promise<void> {
    let hold: RestartHold | undefined;
    try {
      for (;;) {
        try {
          await this.deps.sessionManager.prompt(agentId, userId, promptText, onUpdate, options);
          if (hold) {
            logger.info(
              { agentId, userId, heldMs: Date.now() - hold.heldAt },
              "a turn held through a restart was sent",
            );
          }
          return;
        } catch (err) {
          // A session the stopping bridge ended is not coming back in this
          // process, and the turn is not one to keep: it had reached the
          // assistant. It fails here and its person is told why.
          if (!(err instanceof SessionRestartError) || this.interrupting) throw err;
          // Between tries the turn is in no queue, so the agent counts it here;
          // during a try the session manager counts it as any other.
          const waiting = this.deps.sessionManager.holdTurn(agentId);
          try {
            await onCut();
            if (!hold) {
              hold = this.beginHold(agentId, userId, err);
              await hold.before;
              // The turn held before this one got its session back or gave up;
              // either way this one tries now rather than a retry later.
              if (hold.afterAnother) continue;
            }
            const wait = Math.min(hold.retryMs, hold.deadline - Date.now());
            if (wait <= 0) {
              logger.error(
                { agentId, userId, heldMs: Date.now() - hold.heldAt },
                "the assistant's session did not come back within the bound — telling the person",
              );
              throw err;
            }
            await new Promise((r) => setTimeout(r, wait));
          } finally {
            waiting();
          }
        }
      }
    } finally {
      hold?.end();
    }
  }

  /**
   * Start holding a turn of this conversation: it goes after any turn of it
   * already held, and a message arriving before `end()` goes after it.
   */
  private beginHold(agentId: string, userId: string, lost: SessionRestartError): RestartHold {
    const key = `${agentId}:${userId}`;
    const earlier = this.holds.get(key);
    const before = earlier ?? Promise.resolve();
    let release: () => void = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = before.then(() => mine);
    this.holds.set(key, tail);
    const boundMs = this.deps.restartHold?.boundMs ?? RESTART_HOLD_MS;
    const heldAt = Date.now();
    logger.warn(
      { agentId, userId, reachedAgent: lost.reachedAgent, boundMs },
      "the assistant's session restarted under this turn — holding it until the session is back",
    );
    return {
      before,
      afterAnother: earlier !== undefined,
      heldAt,
      deadline: heldAt + boundMs,
      retryMs: this.deps.restartHold?.retryMs ?? RESTART_RETRY_MS,
      end: () => {
        release();
        if (this.holds.get(key) === tail) this.holds.delete(key);
      },
    };
  }

  /**
   * Give the assistant one more try on the same session, with `prompt`, and
   * report whether it answered this time. Its reply takes the same path as any
   * other, judged for its writing system when `judgeScript` says so; a second
   * answer held back for the same reason is not retried again. A retry that
   * itself fails counts as no answer.
   */
  private async retryUnsentAnswer(
    agentId: string,
    userId: string,
    send: SendTarget,
    text: string,
    watch: SessionUpdateHandler,
    onCompaction: (compacting: boolean) => void,
    prompt: string,
    judgeScript: boolean,
  ): Promise<{ answered: boolean; drain: DrainResult }> {
    const { queue, reply } = this.openReply(agentId, userId, send, text, judgeScript);
    let failed = false;
    try {
      await this.deps.sessionManager.prompt(
        agentId,
        userId,
        prompt,
        (update) => {
          watch(update);
          reply.push(update);
        },
        { onCompaction },
      );
    } catch (err) {
      failed = true;
      logger.error({ err, agentId, userId }, "the retry after an answer that was not sent failed");
    } finally {
      await reply.end();
    }
    const drain = await queue.drain();
    const answered =
      !failed && !reply.endedInMarkup() && !reply.endedInOtherScript() && this.spoke(queue, drain, reply);
    if (!answered) {
      logger.warn({ agentId, userId }, "the retry did not produce an answer either — telling the person to ask again");
    }
    return { answered, drain };
  }

  /**
   * Tell the assistant what did not arrive, on the same session and before the
   * person writes again, and put its correction in the chat.
   *
   * Best-effort by design: a correction that itself fails is logged and the
   * turn is already a failure. An attach the correction asks for is drained
   * rather than acted on — this is the one place the loop could close on
   * itself.
   */
  private async correctAttachClaim(
    agentId: string,
    userId: string,
    send: SendTarget,
    text: string,
    failures: AttachFailure[],
    watch: SessionUpdateHandler,
    onCompaction: (compacting: boolean) => void,
  ): Promise<void> {
    const { queue, reply } = this.openReply(agentId, userId, send, text);
    try {
      await this.deps.sessionManager.prompt(
        agentId,
        userId,
        attachFailurePrompt(failures),
        (update) => {
          watch(update);
          reply.push(update);
        },
        { onCompaction },
      );
    } catch (err) {
      logger.error({ err, agentId, userId, failures }, "attach: the correction turn itself failed");
    } finally {
      await reply.end();
      await queue.drain();
      this.deps.attachOutcomes?.take(agentId, userId);
    }
  }

  /**
   * The send queue and the reply stream for one prompt's answer, in the shape
   * the agent's channel takes it.
   */
  private openReply(
    agentId: string,
    userId: string,
    send: SendTarget,
    text: string,
    judgeScript = personWritesLatin(personWords(text)),
  ): { queue: SendQueue; reply: ReplyStream } {
    const whole = this.deps.wholeAnswers?.(agentId);
    const queue = new SendQueue({
      send,
      failureMarker: deliveryFailureNotice(this.noticeLang(agentId, userId, text)),
      split: whole ? (answer) => whole.split(answer) : undefined,
    });
    return { queue, reply: this.replyStream(queue, agentId, userId, whole !== undefined, judgeScript) };
  }

  /**
   * The path one turn's reply takes from the ACP stream to the send queue.
   *
   * Text goes to the queue in pieces as it streams, and every piece meets the
   * egress filters on its own. That holds for every filter but one. An internal
   * summary is recognised by its section headings taken together, three of
   * them, and a summary that streams INSIDE a turn — opencode compacting on
   * overflow, the compaction agent's text arriving as ordinary message chunks —
   * is flushed in pieces that each carry fewer. Every piece passes, and so the
   * whole block reaches the chat.
   *
   * So the first of those headings starts a hold: the heading line and
   * everything after it are kept, and judged whole when the hold ends —
   * withheld if together they are a summary, delivered through the queue as
   * usual if not. Text before the heading is sent as it would have been, and a
   * reply with no such heading streams exactly as it did.
   *
   * The hold ends with the turn, or earlier when the agent starts a new
   * message. The second case is the one the compaction produces: opencode then
   * continues the same turn and answers the person in a new assistant message,
   * and judging that answer together with the summary before it would withhold
   * both. An agent that sends no message ids gets the first case only.
   *
   * A line opening a tool-call block starts the same hold, for the same
   * reason: whether the block runs to the end of the message, and is therefore
   * an answer the model wrote as a call, is known only when the message ends.
   * The stream reports whether the turn ended on such a block, which is what
   * decides the retry.
   *
   * When the person writes in Latin script, a line holding a letter of another
   * script starts the same hold: whether the rest of the message is mostly in
   * that writing system is known only when it ends. The stream reports whether
   * the turn ended on such a part, which is what decides its retry.
   *
   * A tool starting flushes the buffer on every channel, so the text before it
   * reaches the person as a message of its own as the tool starts: a tool can
   * run for minutes, and the person reads what the assistant is doing while it
   * does, instead of finding it at the top of the answer once the work it
   * announces is over. Without the flush the text would wait for the buffer's
   * idle or sentence timer, and a short tool would let the text after it run
   * into the same buffer, so the two would arrive glued as one message.
   *
   * Flushing is not sending: the text is still judged by the same holds, and a
   * hold that is on when the tool starts is left in place — `flush()` does
   * nothing while one is.
   *
   * On a channel that takes each answer as one message (`whole`), nothing is
   * flushed as it streams. The text is judged by the same holds when the agent
   * starts a new message, starts a tool, or ends the turn, and what is
   * delivered goes to the queue in one piece only when a tool starts or the
   * turn ends.
   *
   * `push` answers whether the update carried reply text.
   */
  private replyStream(
    queue: SendQueue,
    agentId: string,
    userId: string,
    whole: boolean,
    judgeScript: boolean,
  ): ReplyStream {
    // Whether what this message has sent so far leaves a code fence open. A
    // tool-call block inside a fence is quoted, not emitted, so no hold starts
    // there.
    let fenceOpen = false;
    // True while the last text of the turn is a tool-call block that was held
    // back; anything sent after it answers the person and clears it.
    let endedInMarkup = false;
    // True while the last text of the turn was held back for its writing
    // system; anything sent after it answers the person and clears it.
    let endedInOtherScript = false;
    // True when the last message the stream judged by its message id was a
    // summary, which is the message the turn ended on.
    let endedOnSummary = false;
    // On a whole-answer channel, what has been delivered of the answer and not
    // yet sent. Every cut inside one answer falls at the start of a line — the
    // heading or the tool-call block a hold starts at — or at the end of an
    // assistant message, and the buffer trims the whitespace at a cut; a blank
    // line is what puts back the break that was there.
    let answer: string[] = [];
    const sendAnswer = () => {
      if (answer.length === 0) return;
      queue.enqueue(answer.join("\n\n"));
      answer = [];
    };
    const deliver = (text: string) => {
      if (whole) answer.push(text);
      else queue.enqueue(text);
      fenceOpen = fenceOpenAfter(text, fenceOpen);
      endedInMarkup = false;
      endedInOtherScript = false;
    };
    const buffer = new StreamBuffer({
      onFlush: deliver,
      wholeMessages: whole,
      holdFrom: (piece) =>
        earliest(
          earliest(
            withOpeningFence(piece, summaryHeadingStart(piece), fenceOpen),
            toolCallMarkupHoldStart(piece, fenceOpen),
          ),
          judgeScript ? otherScriptLineStart(piece) : -1,
        ),
      onHeld: (held) => {
        if (isInternalSummaryBlock(held)) {
          logger.warn(
            { agentId, userId, chars: held.length },
            "egress: suppressed an internal engine summary/compaction block",
          );
          try {
            this.deps.onSummaryWithheld?.(agentId, held);
          } catch (err) {
            logger.warn({ err, agentId }, "capturing a withheld summary failed — ignored");
          }
          return;
        }
        // Judged whole, from the first line that opens with a tag: when
        // everything from such a line to the end of the message is a tool call
        // written out, or tags with no words, it is held back, and the sentence
        // before it, when there is one, is sent as it would have been. Anything
        // else, a block followed by prose among it, is delivered unchanged.
        const markup = withheldMarkupStart(held, fenceOpen);
        if (markup) {
          const before = held.slice(0, markup.at).trimEnd();
          if (before.length > 0) deliver(before);
          logger.warn(
            { agentId, userId, chars: held.length - markup.at, kind: markup.kind },
            markup.kind === "call"
              ? "egress: held back an answer written as tool-call markup"
              : "egress: held back text made only of tags",
          );
          endedInMarkup = true;
          return;
        }
        // A held part whose letters are mostly in another writing system is
        // not words for this person. What comes before it is sent, and the
        // part is dropped; anything sent after it clears the mark.
        const otherScript = withheldOtherScriptStart(held);
        if (otherScript !== null) {
          const before = held.slice(0, otherScript).trimEnd();
          if (before.length > 0) deliver(before);
          logger.warn(
            { agentId, userId, chars: held.length - otherScript },
            "egress: held back an answer mostly in another writing system",
          );
          endedInOtherScript = true;
          return;
        }
        deliver(held);
      },
    });
    let messageId: string | undefined;
    // The id of the last message the stream took as an answer. A summary is
    // not an answer, so it never replaces this.
    let answerMessageId: string | undefined;
    // The message whose kind is being decided: its text waits here rather than
    // in the buffer, because a summary must be dropped whole and an answer must
    // keep its place in the stream.
    let heldMessage: HeldMessage | undefined;
    // Every message id this turn has asked about, with the answer: a message's
    // kind is asked once, however many chunks carry its id.
    const messageKinds = new Map<string, MessageKind | "pending">();
    // Work on a message waits here, in arrival order, so a lookup that answers
    // late cannot let a later message overtake the one before it.
    let tail: Promise<void> = Promise.resolve();
    let queued = 0;
    let discarded = false;
    const kindOf = this.deps.sessionManager.messageKind;
    const kindProbe =
      typeof kindOf === "function"
        ? (id: string): Promise<MessageKind | null> =>
            new Promise((resolve) => {
              let settled = false;
              let timer: NodeJS.Timeout | undefined;
              const finish = (kind: MessageKind | null) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                resolve(kind === "summary" || kind === "answer" ? kind : null);
              };
              timer = setTimeout(() => finish(null), MESSAGE_KIND_TIMEOUT_MS);
              try {
                void Promise.resolve(kindOf.call(this.deps.sessionManager, agentId, userId, id)).then(
                  (kind) => finish(kind),
                  () => finish(null),
                );
              } catch {
                finish(null);
              }
            })
        : undefined;

    const enqueue = (task: () => Promise<void> | void) => {
      queued += 1;
      tail = tail
        .then(task)
        .catch((err) => {
          logger.warn(
            { err, agentId },
            "judging a message's kind failed — its text is delivered as it would have been",
          );
        })
        .finally(() => {
          queued -= 1;
        });
    };

    const notifyWithheld = (text: string) => {
      logger.warn({ agentId }, "egress: withheld a summary by its message");
      try {
        this.deps.onSummaryWithheld?.(agentId, text);
      } catch (err) {
        logger.warn({ err, agentId }, "capturing a withheld summary failed — ignored");
      }
    };

    const finishMessage = (message: HeldMessage) => {
      if (discarded) return;
      if (message.kind === "summary" && !message.withheld) {
        message.withheld = true;
        notifyWithheld(message.text);
      }
      if (heldMessage === message) heldMessage = undefined;
    };

    const processChunk = async (id: string, text: string) => {
      if (discarded) return;
      if (heldMessage && heldMessage.id !== id) finishMessage(heldMessage);
      let message = heldMessage;
      if (!message || message.id !== id) {
        message = { id, kind: messageKinds.get(id) ?? "pending", text: "", withheld: false };
        heldMessage = message;
        if (message.kind === "pending") {
          const verdict = await kindProbe!(id);
          if (discarded) return;
          const resolved: MessageKind = verdict ?? "answer";
          messageKinds.set(id, resolved);
          message.kind = resolved;
        }
      }
      // An answer goes on to the buffer as it was pushed. A summary is kept
      // whole and dropped when its message ends.
      endedOnSummary = message.kind === "summary";
      if (message.kind === "summary") message.text += text;
      else {
        answerMessageId = id;
        buffer.push(text);
      }
    };

    return {
      push: (update) => {
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          // A tool call after a message is the turn past it, so the message the
          // turn ends on is no longer that summary.
          endedOnSummary = false;
          if (kindProbe && queued > 0) {
            enqueue(() => {
              if (discarded) return;
              // After the messages still being judged, so a summary they settle
              // does not outlive the tool call that came after it.
              endedOnSummary = false;
              buffer.flush();
              if (whole) sendAnswer();
            });
          } else {
            buffer.flush();
            if (whole) sendAnswer();
          }
          return false;
        }
        if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") return false;
        const next = (update as { messageId?: string }).messageId;
        const text = update.content.text;
        if (next && kindProbe) {
          enqueue(async () => {
            if (discarded) return;
            if (messageId && next !== messageId) {
              // The message before ends here: nothing of it runs into this one.
              if (heldMessage) finishMessage(heldMessage);
              buffer.flush();
              buffer.release();
              fenceOpen = false;
            }
            messageId = next;
            await processChunk(next, text);
          });
          return true;
        }
        if (kindProbe && queued > 0) {
          // A chunk with no message id, such as the reconciler's, waits behind
          // the messages still being judged so it never overtakes their text.
          enqueue(() => {
            if (discarded) return;
            if (heldMessage?.kind === "summary") heldMessage.text += text;
            else buffer.push(text);
          });
          return true;
        }
        if (next && messageId && next !== messageId) {
          // The message before ends here: nothing of it runs into this one.
          buffer.flush();
          buffer.release();
          fenceOpen = false;
        }
        if (next) {
          messageId = next;
          answerMessageId = next;
        }
        buffer.push(text);
        return true;
      },
      end: async () => {
        await tail;
        if (discarded) return;
        if (heldMessage) finishMessage(heldMessage);
        buffer.end();
        sendAnswer();
      },
      discard: () => {
        discarded = true;
        heldMessage = undefined;
        buffer.discard();
        answer = [];
      },
      endedInMarkup: () => endedInMarkup,
      endedInOtherScript: () => endedInOtherScript,
      endedOnSummary: () => endedOnSummary,
      answerMessageId: () => answerMessageId,
    };
  }

  /**
   * Whether a prompt's reply reached the person. A part of it delivered does,
   * and so does a part the channel refused, since the person is told; so does
   * an answer held back as tool-call markup or for its writing system, which
   * has a retry of its own. Text withheld whole, by the stream's holds or by
   * the send path, reached nobody, and a reply that was only that has not
   * answered the person.
   */
  private spoke(queue: SendQueue, drained: DrainResult, reply: ReplyStream): boolean {
    return queue.delivered() > 0 || !drained.ok || reply.endedInMarkup() || reply.endedInOtherScript();
  }

  /**
   * Deliver a single best-effort message and report the
   * outcome. A `!ok` result is logged; a send that still throws is caught and
   * converted to a `!ok` result so it never escapes handleMessage.
   */
  private async safeSend(
    send: SendTarget,
    text: string,
    agentId: string,
    userId: string,
    what: string,
  ): Promise<DeliveryResult> {
    try {
      const r = await send(text);
      if (!r.ok) {
        logger.error({ err: r.error, agentId, userId }, `failed to deliver ${what}`);
      }
      return r;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      logger.error({ err: error, agentId, userId }, `failed to deliver ${what}`);
      return { ok: false, error };
    }
  }

  /** Reduce a drain outcome to a single representative Error for the result. */
  private deliveryError(drainResult: DrainResult): Error {
    if (!drainResult.ok && drainResult.failures.length > 0) {
      const first = drainResult.failures[0]!;
      return new Error(`delivery failed for ${drainResult.failures.length} chunk(s): ${first.error.message}`);
    }
    return new Error("delivery failed");
  }
}

/** The smaller of two indexes where -1 means none. */
function earliest(a: number, b: number): number {
  if (a < 0) return b;
  if (b < 0) return a;
  return Math.min(a, b);
}
