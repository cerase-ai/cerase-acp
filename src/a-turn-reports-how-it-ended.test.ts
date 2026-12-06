// The report the bridge sends when a turn ends says how it ended: whether the
// answer reached the person, whether the person opened the turn, which session
// it ran in and which answer message it left. These tests pin the bodies the
// dispatcher posts for each way a turn can end.

import { describe, expect, vi } from "vitest";
import type { DeliveryResult } from "./chat-adapter.js";
import type { BridgeConfig } from "./config.js";
import { Dispatcher } from "./dispatcher.js";
import { PLATFORM_NOTE_PREFIX } from "./note-coalescer.js";
import type { SessionManager, SessionUpdateHandler } from "./session-manager.js";
import { specTest } from "./test-support/spec-rows.js";
import { postTurnEnded, type TurnOutcome } from "./turn-ended.js";
import { TurnMetaTracker } from "./turn-meta.js";

interface Body {
  platform?: string;
  platform_user_id?: string;
  ok?: boolean;
  by_person?: boolean;
  session_id?: string;
  message_id?: string;
  outcome_ref?: string;
}

type Update = Parameters<SessionUpdateHandler>[0];

/** One assistant message of a scripted reply. */
interface Chunk {
  messageId?: string;
  text: string;
}

function makeConfig(): BridgeConfig {
  return {
    agents: [
      {
        id: "doc-qa",
        channel: "discord",
        cwd: "/home/agent/cerase/workspace",
        mode: "cerase",
        bot_token: "irrelevant",
        allowed_users: ["111"],
        spawn: { command: "env", args: ["--", "FAKE_REPLY=unused", "node", "src/__tests__/fake-acp-child.mjs"] },
      },
    ],
    session: { idle_timeout_minutes: 60, max_concurrent: 16 },
  };
}

/** A session that plays one script per prompt, in the order the prompts reach it. */
function scripted(replies: Chunk[][], sessionId: string) {
  const prompts: string[] = [];
  const mgr = {
    async prompt(_agentId: string, _userId: string, text: string, onUpdate?: SessionUpdateHandler) {
      const n = prompts.length;
      prompts.push(text);
      for (const chunk of replies[Math.min(n, replies.length - 1)] ?? []) {
        onUpdate?.({
          sessionUpdate: "agent_message_chunk",
          messageId: chunk.messageId,
          content: { type: "text", text: chunk.text },
        } as Update);
        await new Promise((r) => setImmediate(r));
      }
      return { stopReason: "end_turn" };
    },
    currentSessionId: () => sessionId,
  } as unknown as SessionManager;
  return { mgr, prompts };
}

function recordingFetch(): { fetchImpl: typeof fetch; bodies: () => Body[] } {
  const bodies: Body[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Body);
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  return { fetchImpl, bodies: () => bodies };
}

type Send = (text: string) => Promise<DeliveryResult>;

function dispatcher(mgr: SessionManager, fetchImpl: typeof fetch, send: Send): Dispatcher {
  return new Dispatcher({
    config: makeConfig(),
    sessionManager: mgr,
    turnMeta: new TurnMetaTracker(),
    turnEnded: (agentId: string, userId: string, outcome?: TurnOutcome) =>
      postTurnEnded(
        agentId,
        { platform: "discord", platformUserId: userId },
        { controlPlaneUrl: "http://cp", internalSecret: "s", bridgeSecret: "b", fetchImpl },
        outcome,
      ),
    resolveSendTarget: () => send,
  });
}

function observedReport(bodies: Body[]): string {
  const n = bodies.length;
  const b = bodies[n - 1]!;
  const session = `session_id "${b.session_id}"`;
  const message = b.message_id === undefined ? "no message_id" : `message_id "${b.message_id}"`;
  const ending =
    b.outcome_ref === undefined
      ? `${session} and ${message}`
      : `${session}, ${message} and outcome_ref "${b.outcome_ref}"`;
  return `the turn's end is reported ${n === 1 ? "once" : `${n} times`}, with ok ${b.ok}, by_person ${b.by_person}, ${ending}`;
}

async function turn(
  replies: Chunk[][],
  sessionId: string,
  opts: { text: string; byPerson?: boolean; outcomeRef?: string; send?: Send },
): Promise<{ bodies: Body[]; prompts: string[]; sent: string[] }> {
  const { mgr, prompts } = scripted(replies, sessionId);
  const recording = recordingFetch();
  const sent: string[] = [];
  const send: Send =
    opts.send ??
    (async (text) => {
      sent.push(text);
      return { ok: true };
    });
  const d = dispatcher(mgr, recording.fetchImpl, send);
  const handleOptions: { byPerson?: boolean; outcomeRef?: string } = {};
  if (opts.byPerson === false) handleOptions.byPerson = false;
  if (opts.outcomeRef !== undefined) handleOptions.outcomeRef = opts.outcomeRef;
  await d.handleMessage(
    "doc-qa",
    "111",
    opts.text,
    Date.now(),
    Object.keys(handleOptions).length > 0 ? handleOptions : undefined,
  );
  await vi.waitFor(() => expect(recording.bodies().length).toBeGreaterThan(0));
  return { bodies: recording.bodies(), prompts, sent };
}

const MARKUP = [
  "<tool_calls>",
  '<invoke name="read_file">',
  '<parameter name="path">notes.txt</parameter>',
  "</invoke>",
  "</tool_calls>",
].join("\n");

describe("a turn reports how it ended", () => {
  specTest("ACP-TURN-054", "a person's message answered", async (row) => {
    const [words, answer, messageId, sessionId] = row.quoted("when");
    const { bodies } = await turn([[{ messageId, text: answer! }]], sessionId!, { text: words! });
    expect(observedReport(bodies)).toBe(row.expect);
  });

  specTest("ACP-TURN-055", "the channel refuses the answer", async (row) => {
    const [words, answer, messageId, sessionId] = row.quoted("when");
    vi.useFakeTimers();
    try {
      const { mgr } = scripted([[{ messageId, text: answer! }]], sessionId!);
      const recording = recordingFetch();
      const d = dispatcher(mgr, recording.fetchImpl, async () => ({
        ok: false,
        error: new Error("the channel refused the answer"),
      }));
      const running = d.handleMessage("doc-qa", "111", words!);
      await vi.advanceTimersByTimeAsync(10_000);
      await running;
      await vi.waitFor(() => expect(recording.bodies()).toHaveLength(1));
      expect(observedReport(recording.bodies())).toBe(row.expect);
    } finally {
      vi.useRealTimers();
    }
  });

  specTest("ACP-TURN-056", "a scheduled message reaches the assistant", async (row) => {
    const [words, answer, messageId, sessionId] = row.quoted("when");
    const { bodies } = await turn([[{ messageId, text: answer! }]], sessionId!, {
      text: words!,
      byPerson: false,
    });
    expect(observedReport(bodies)).toBe(row.expect);
  });

  specTest("ACP-TURN-062", "a scheduled message's outcome_ref is reported", async (row) => {
    const [words, outcomeRef, answer, messageId, sessionId] = row.quoted("when");
    const { bodies } = await turn([[{ messageId, text: answer! }]], sessionId!, {
      text: words!,
      byPerson: false,
      outcomeRef: outcomeRef!,
    });
    expect(observedReport(bodies)).toBe(row.expect);
  });

  specTest("ACP-TURN-057", "a platform note reaches the assistant", async (row) => {
    const [answer, messageId, sessionId] = row.quoted("when");
    const note = `${PLATFORM_NOTE_PREFIX}abc123] An approval arrived`;
    const { bodies } = await turn([[{ messageId, text: answer! }]], sessionId!, { text: note });
    expect(observedReport(bodies)).toBe(row.expect);
  });

  specTest("ACP-TURN-058", "the first answer is tool-call markup and the retry reaches the person", async (row) => {
    const [words, firstId, sessionId, secondId] = row.quoted("when");
    const { bodies, prompts, sent } = await turn(
      [[{ messageId: firstId, text: MARKUP }], [{ messageId: secondId, text: "Ciao!" }]],
      sessionId!,
      { text: words! },
    );
    expect(prompts).toHaveLength(2);
    expect(sent.join("")).toContain("Ciao!");
    expect(sent.some((text) => text.includes("<tool_calls>"))).toBe(false);
    expect(observedReport(bodies)).toBe(row.expect);
  });

  specTest("ACP-TURN-059", "an empty first try and the retry reaches the person", async (row) => {
    const [words, sessionId, secondId] = row.quoted("when");
    const { bodies, prompts } = await turn([[], [{ messageId: secondId, text: "Ciao!" }]], sessionId!, {
      text: words!,
    });
    expect(prompts).toHaveLength(2);
    expect(observedReport(bodies)).toBe(row.expect);
  });
});
