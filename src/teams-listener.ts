// The one route the Bot Framework calls for every Teams assistant on the box:
// https://<domain>/teams/messages, which the appliance's Traefik forwards
// unchanged. A request is checked before any assistant sees it, in this order:
// the path and method, the Bearer token the Bot Framework signed against the
// app ids served here, the body, and finally that the activity names the same
// service URL the token was issued for and is a Teams activity. Nothing in the
// body is read until the token verifies, so a forged request costs no parse.
//
// A refusal is a bare 401 with an empty body: whoever failed verification is
// not told which check they missed, while the reason goes to the log for the
// operator. An accepted activity is answered at once with an empty body because
// the Bot Framework waits only seconds, and a turn routinely takes longer; the
// assistant's turn runs after the HTTP exchange is over.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { makeLogger } from "./logger.js";
import { type BotFrameworkKeys, TEAMS_CHANNEL_ID, verifyTeamsToken } from "./teams-verify.js";

const logger = makeLogger("cerase-acp.teams.listener");

/** The one path the Bot Framework calls: https://<domain>/teams/messages. */
export const TEAMS_MESSAGES_PATH = "/teams/messages";

export interface TeamsListenerDeps {
  appIds: () => readonly string[];
  receive: (appId: string, activity: unknown) => unknown;
  keys: BotFrameworkKeys;
  now?: () => number;
}

export interface TeamsListener {
  readonly server: Server;
  port(): number | undefined;
  close(): Promise<void>;
}

/** Every answer has an empty body: the Bot Framework reads only the status. */
function respond(res: ServerResponse, status: number): void {
  res.statusCode = status;
  res.end();
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, deps: TeamsListenerDeps): Promise<void> {
  const path = (req.url ?? "").split("?")[0];
  const appIds = deps.appIds();
  if (req.method !== "POST" || path !== TEAMS_MESSAGES_PATH || appIds.length === 0) {
    respond(res, 404);
    return;
  }

  // The body is not read until the token passes: a forger gets a 401, and the
  // socket is drained so the answer reaches them instead of a reset.
  let verified: Awaited<ReturnType<typeof verifyTeamsToken>>;
  try {
    verified = await verifyTeamsToken(req.headers.authorization, appIds, deps.keys, deps.now);
  } catch (err) {
    logger.warn({ appIds, reason: (err as Error).message }, "teams request refused: not verified");
    req.resume();
    respond(res, 401);
    return;
  }

  let activity: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await readBody(req)) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    activity = parsed as Record<string, unknown>;
  } catch {
    respond(res, 400);
    return;
  }

  if (activity.serviceUrl !== verified.serviceUrl) {
    logger.warn(
      { appId: verified.appId, reason: "its serviceUrl is not the one the token was issued for" },
      "teams activity refused",
    );
    respond(res, 401);
    return;
  }
  if (activity.channelId !== TEAMS_CHANNEL_ID) {
    logger.warn({ appId: verified.appId, reason: "it is not a Teams activity" }, "teams activity refused");
    respond(res, 401);
    return;
  }

  deps.receive(verified.appId, activity);
  respond(res, 200);
}

/**
 * Binds the Teams route on `port` on every interface, as the Google Chat
 * listener does, so Traefik can reach it. Rejects if the port cannot be bound.
 */
export async function startTeamsListener(port: number, deps: TeamsListenerDeps): Promise<TeamsListener> {
  const server = createServer((req, res) => {
    handleRequest(req, res, deps).catch((err: unknown) => {
      logger.error({ err }, "teams listener failed on a request");
      if (!res.headersSent) respond(res, 500);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () => resolve());
  });
  return {
    server,
    port(): number | undefined {
      return server.listening ? (server.address() as AddressInfo).port : undefined;
    },
    close(): Promise<void> {
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
