// The control-plane sends one approval link for every action an assistant
// asked during a turn, and it can only do that once it hears the turn ended,
// with the identity of the person the turn was for. This file pins the request
// the bridge makes to say so.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { specTest } from "./test-support/spec-rows.js";
import { postTurnEnded, type TurnOutcome } from "./turn-ended.js";

const OPTS = { controlPlaneUrl: "http://cp:8000/", internalSecret: "s3cret", bridgeSecret: "bridge-secret" };

interface ReportBody {
  platform?: string;
  platform_user_id?: string;
  ok?: boolean;
  by_person?: boolean;
  session_id?: string;
  message_id?: string;
  outcome_ref?: string;
}

interface ReportCase {
  name: string;
  body: ReportBody;
}

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const reportFixture = JSON.parse(
  readFileSync(join(repoRoot, "control-plane/tests/fixtures/turn-ended-report.json"), "utf8"),
) as { taken: ReportCase[] };

/** Compare JSON objects regardless of the order their keys were written in. */
function sortedJson(value: unknown): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return JSON.stringify(value);
  return JSON.stringify(
    Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))),
  );
}

function recordingFetch(status = 204): {
  fetchImpl: typeof fetch;
  seen: () => { url: string; init: RequestInit | undefined };
} {
  let url = "";
  let init: RequestInit | undefined;
  const fetchImpl = (async (u: string, i?: RequestInit) => {
    url = String(u);
    init = i;
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen: () => ({ url, init }) };
}

describe("postTurnEnded", () => {
  it("posts the agent and the person's channel identity to the control-plane", async () => {
    const { fetchImpl, seen } = recordingFetch();

    await postTurnEnded("agent/one", { platform: "discord", platformUserId: "12345" }, { ...OPTS, fetchImpl });

    const { url, init } = seen();
    // The agent id is part of the path, so a slash in it must not become one.
    expect(url).toBe("http://cp:8000/api/internal/turn-ended/agent%2Fone");
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer s3cret");
    expect(headers.get("x-cerase-bridge-secret")).toBe("bridge-secret");
    expect(headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(String(init?.body))).toEqual({ platform: "discord", platform_user_id: "12345" });
  });

  it("leaves out a field the identity does not carry", async () => {
    const withoutPlatform = recordingFetch();
    await postTurnEnded("a", { platformUserId: "u" }, { ...OPTS, fetchImpl: withoutPlatform.fetchImpl });
    const noPlatform = JSON.parse(String(withoutPlatform.seen().init?.body));
    expect(noPlatform).toEqual({ platform_user_id: "u" });
    expect("platform" in noPlatform).toBe(false);

    const withoutUser = recordingFetch();
    await postTurnEnded("a", { platform: "discord" }, { ...OPTS, fetchImpl: withoutUser.fetchImpl });
    const noUser = JSON.parse(String(withoutUser.seen().init?.body));
    expect(noUser).toEqual({ platform: "discord" });
    expect("platform_user_id" in noUser).toBe(false);
  });

  it("rejects with the endpoint and status when the control-plane refuses the news", async () => {
    const fetchImpl = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;

    await expect(postTurnEnded("a", {}, { ...OPTS, fetchImpl })).rejects.toThrow(/turn-ended.*500/);
  });

  specTest("ACP-TURN-061", "posts every taken body exactly as the fixture writes it", async (row) => {
    let mismatch: { name: string; posted: unknown } | undefined;

    for (const entry of reportFixture.taken) {
      const body = entry.body;
      const identity: { platform?: string; platformUserId?: string } = {};
      if (body.platform !== undefined) identity.platform = body.platform;
      if (body.platform_user_id !== undefined) identity.platformUserId = body.platform_user_id;

      let outcome: TurnOutcome | undefined;
      if (body.ok !== undefined) {
        outcome = { ok: body.ok, byPerson: body.by_person as boolean };
        if (body.session_id !== undefined) outcome.sessionId = body.session_id;
        if (body.message_id !== undefined) outcome.messageId = body.message_id;
        if (body.outcome_ref !== undefined) outcome.outcomeRef = body.outcome_ref;
      }

      const { fetchImpl, seen } = recordingFetch();
      await postTurnEnded("agent", identity, { ...OPTS, fetchImpl }, outcome);
      const posted = JSON.parse(String(seen().init?.body)) as unknown;
      if (mismatch === undefined && sortedJson(posted) !== sortedJson(body)) {
        mismatch = { name: entry.name, posted };
      }
    }

    const observed =
      mismatch === undefined
        ? "the bridge posts every body exactly as the file writes it"
        : `the bridge posts "${mismatch.name}" as ${JSON.stringify(mismatch.posted)}`;
    expect(observed).toBe(row.expect);
  });
});
