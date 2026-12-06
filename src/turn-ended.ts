// The control-plane sends the person one approval link for the turn's actions
// once it hears the turn ended. So the bridge tells it, at the end of every
// turn it runs, which assistant and which person the turn was for, and how the
// turn ended.

import { controlPlaneHeaders } from "./control-plane-headers.js";

/** How a turn ended, as the bridge reports it. */
export interface TurnOutcome {
  /** The answer and every file it carried reached the person. */
  ok: boolean;
  /** The person's own message opened the turn. */
  byPerson: boolean;
  /** The opencode session the turn ran in. */
  sessionId?: string;
  /**
   * The last answer message the turn's own prompt received, whose parent is
   * the message that opened the turn or one the person wrote into it while it
   * ran.
   */
  messageId?: string;
  /** The ref the inject that asked for this turn named, for a turn the control-plane asked for. */
  outcomeRef?: string;
}

export interface TurnEndedOptions {
  controlPlaneUrl: string;
  internalSecret: string;
  bridgeSecret: string;
  fetchImpl?: typeof fetch;
}

/**
 * Tell the control-plane a turn ended, and for whom.
 *
 * THROWS on anything that is not a 2xx: the caller reports the end of a turn
 * best-effort and must not let a control-plane that cannot hear it change what
 * the person sees or hold up the next turn.
 */
export async function postTurnEnded(
  agentId: string,
  identity: { platform?: string; platformUserId?: string },
  opts: TurnEndedOptions,
  outcome?: TurnOutcome,
): Promise<void> {
  const body: {
    platform?: string;
    platform_user_id?: string;
    ok?: boolean;
    by_person?: boolean;
    session_id?: string;
    message_id?: string;
    outcome_ref?: string;
  } = {};
  if (identity.platform !== undefined) body.platform = identity.platform;
  if (identity.platformUserId !== undefined) body.platform_user_id = identity.platformUserId;
  if (outcome !== undefined) {
    body.ok = outcome.ok;
    body.by_person = outcome.byPerson;
    if (outcome.sessionId !== undefined) body.session_id = outcome.sessionId;
    if (outcome.messageId !== undefined) body.message_id = outcome.messageId;
    if (outcome.outcomeRef !== undefined) body.outcome_ref = outcome.outcomeRef;
  }

  const url = `${opts.controlPlaneUrl.replace(/\/$/, "")}/api/internal/turn-ended/${encodeURIComponent(agentId)}`;
  const f = opts.fetchImpl ?? fetch;
  const resp = await f(url, {
    method: "POST",
    headers: {
      ...controlPlaneHeaders(opts),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    throw new Error(`turn-ended: HTTP ${resp.status}`);
  }
}
