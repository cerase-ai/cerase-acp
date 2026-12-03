// Microsoft Teams adapter, direct messages only, through the Bot Framework.
//
// One Azure bot registration, one Microsoft app id, may serve one or several
// assistants of the same tenant. The sender's Entra object id, from.aadObjectId,
// picks the assistant: it is matched case-insensitively against the allowed
// users of the assistants started on that app, and exactly one of them must
// list it. Group chats and channels are ignored without an answer, because this
// channel is a direct conversation between one person and one assistant.
//
// An activity is trusted only when it comes from the app's own tenant and names
// a service URL on a Bot Framework host, since the reply carries the app's
// token there. The HTTP listener and the verification of each request's Bot
// Framework token sit in front of receiveTeamsActivity: teams-listener.ts owns
// the route, opens when the first assistant starts and closes with the last,
// so this file trusts the app id its caller has already verified.
//
// receiveTeamsActivity answers at once and the turn runs after it returns,
// because the Bot Framework expects its request answered within seconds while a
// turn routinely takes longer.
//
// A person who never wrote cannot be reached. Teams opens a conversation when
// the person first writes, and its service URL is known only from that message,
// so there is no way to start one from the bridge. The conversation each person
// last wrote from is kept in the state directory, so a reply after a restart
// still lands where they are.
//
// The console writes a `teams` block for each assistant carried on Teams, all
// sharing the company's bot. Files and pasted images a person sends are stored
// in the assistant's workspace: a personal-chat file's downloadUrl carries its
// own short-lived credential and is fetched without a token, because the only
// token this app can obtain, with its client secret, is one Microsoft does not
// accept for files, while a pasted image's contentUrl is
// a Bot Framework address and is fetched with the app's token. Notices are
// Adaptive Cards posted and updated in place. The assistant's files go out
// through a file consent card in the personal chat, held in memory until the
// person answers, and uploaded to the address the accept carries, on its
// `tempauth` and without the app's token, for the same reason files are
// downloaded without it.

import { extractTeamsFiles, type TeamsInboundFile } from "./channel-attachments.js";
import type { ChatAdapter, DeliveryResult, OutgoingFile, StatusLine } from "./chat-adapter.js";
import type { AgentConfig } from "./config.js";
import { type Dispatcher, pickRefusalMessage } from "./dispatcher.js";
import { fileLimitBytes } from "./file-limit.js";
import { buildOversizeNotice, ingestInboundAttachments, prependUploadMarker } from "./inbound-attachments.js";
import { makeLogger } from "./logger.js";
import { type NoticeRef, type PlatformNotice, teamsNoticeActivities } from "./platform-notice.js";
import {
  attachmentDeclinedNotice,
  attachmentFailedNotice,
  attachmentUnreadableNotice,
  fileConsentDescription,
  unnamedFile,
} from "./platform-notices.js";
import { messageStatusLine } from "./status-line.js";
import {
  type ConversationRef,
  isTrustedServiceUrl,
  nodeRawPut,
  type RawPut,
  type TeamsApp,
  TeamsConnector,
  uploadToConsentUrl,
} from "./teams-connector.js";
import { TeamsConversations } from "./teams-conversations.js";
import { TeamsFileOffers } from "./teams-file-offers.js";
import { startTeamsListener, TEAMS_MESSAGES_PATH, type TeamsListener } from "./teams-listener.js";
import { BotFrameworkKeys } from "./teams-verify.js";
import { detectLanguage } from "./turn-meta.js";
import { TypingSessions } from "./typing-keepalive.js";
import type { FileWriter } from "./workspace-files.js";

const logger = makeLogger("cerase-acp.teams");

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TeamsAdapterOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  stateDir?: string;
  typingIntervalMs?: number;
  /** The writer inbound files go through, into the assistant's workspace. */
  writeFile?: FileWriter;
  /** The raw PUT an accepted file consent card's bytes go through. */
  put?: RawPut;
}

export type TeamsOutcome = "accepted" | "refused" | "ignored";

interface Route {
  /** The agent object itself, so an allowlist a reload replaces in place is read at event time. */
  agent: AgentConfig;
  app: TeamsApp;
  connector: TeamsConnector;
  conversations: TeamsConversations;
  accept(text: string, files: TeamsInboundFile[], ref: ConversationRef, userId: string): Promise<void>;
  consent(value: Record<string, unknown>, ref: ConversationRef, userId: string): Promise<void>;
}

// Keyed by agent id. Routes are few, and the agent objects are read on every
// event rather than copied, so an allowlist changed by a reload applies at once.
const ROUTES = new Map<string, Route>();

// Every assistant on the box shares this bridge process's memory, so the files
// offered through a consent card live here once rather than per adapter.
const fileOffers = new TeamsFileOffers();

// One listener for every app on the box, opened by the first started assistant
// and closed with the last: the Bot Framework posts to one URL whichever bot
// registration the activity is for, and the token names the app.
let listener: TeamsListener | undefined;
let listenerStarting: Promise<TeamsListener> | undefined;

/** The app ids currently served, one per started assistant. */
export function teamsAppIds(): string[] {
  return [...ROUTES.values()].map((route) => route.app.app_id);
}

/** The port the Teams listener is bound to, or undefined while it is closed. */
export function teamsListenerPort(): number | undefined {
  return listener?.port();
}

/** Opens the listener if it is not open yet, sharing one start between callers. */
async function ensureListener(options: TeamsAdapterOptions): Promise<TeamsListener> {
  if (listener !== undefined) return listener;
  if (listenerStarting === undefined) {
    listenerStarting = startTeamsListener(Number(process.env.TEAMS_PORT ?? "7477"), {
      appIds: teamsAppIds,
      receive: receiveTeamsActivity,
      keys: new BotFrameworkKeys({ fetch: options.fetch, now: options.now }),
      now: options.now,
    }).then((started) => {
      listener = started;
      logger.info({ port: started.port(), path: TEAMS_MESSAGES_PATH }, "teams listener started");
      return started;
    });
  }
  const pending = listenerStarting;
  try {
    return await pending;
  } finally {
    if (listenerStarting === pending) listenerStarting = undefined;
  }
}

/** Closes the listener once no assistant is served on it. */
async function closeListenerIfUnused(): Promise<void> {
  if (ROUTES.size > 0 || listener === undefined) return;
  const open = listener;
  listener = undefined;
  await open.close();
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function ignored(appId: string, reason: string): TeamsOutcome {
  logger.info({ appId }, `teams activity ignored: ${reason}`);
  return "ignored";
}

/**
 * Decides what to do with one activity the listener has already attributed to
 * an app. The checks run in order and every refusal is logged without the
 * message's text. An accepted turn is not awaited: the caller answers the Bot
 * Framework at once, and the turn runs after it.
 */
export function receiveTeamsActivity(appId: string, activity: unknown): TeamsOutcome {
  const a = record(activity);
  if (a === undefined) {
    logger.debug({ appId }, "teams activity ignored: it is not an activity");
    return "ignored";
  }
  const isMessage = a.type === "message";
  const isFileConsent = a.type === "invoke" && a.name === "fileConsent/invoke";
  if (!isMessage && !isFileConsent) {
    // Teams also sends typing, reaction and membership activities, several per
    // conversation, so these are logged below the level the others use.
    logger.debug({ appId }, "teams activity ignored: it is not a message or a file consent invoke");
    return "ignored";
  }

  const from = record(a.from);
  if (from?.role === "bot") return ignored(appId, "it was sent by another bot");

  const conversation = record(a.conversation);
  if (conversation?.conversationType !== "personal" || conversation.isGroup === true) {
    return ignored(appId, "it is not a personal conversation");
  }

  const appKey = appId.toLowerCase();
  const ofApp = [...ROUTES.values()].filter((route) => route.app.app_id.toLowerCase() === appKey);
  if (ofApp.length === 0) return ignored(appId, "no assistant is started for this app id");

  // Only the assistants configured with the activity's tenant are candidates, so
  // an app id configured twice with different tenants never lets one tenant's
  // people reach the other's assistants.
  const channelData = record(a.channelData);
  const tenantValue = conversation.tenantId ?? record(channelData?.tenant)?.id;
  const tenant = typeof tenantValue === "string" ? tenantValue.trim().toLowerCase() : "";
  const candidates = ofApp.filter((route) => route.app.tenant_id.trim().toLowerCase() === tenant);
  if (candidates.length === 0) return ignored(appId, "it comes from a tenant that is not the app's");

  const serviceUrl = a.serviceUrl;
  if (typeof serviceUrl !== "string" || !isTrustedServiceUrl(serviceUrl)) {
    return ignored(appId, "its service URL is not a Bot Framework host");
  }
  const conversationId = conversation.id;
  if (typeof conversationId !== "string" || conversationId.trim() === "") {
    return ignored(appId, "it names no conversation");
  }
  const ref: ConversationRef = { serviceUrl, conversationId };

  const rawSender = from?.aadObjectId;
  const sender = typeof rawSender === "string" ? rawSender.trim().toLowerCase() : "";
  const matches = candidates.flatMap((route) => {
    const entry = route.agent.allowed_users.find((user) => user.trim().toLowerCase() === sender);
    return entry === undefined ? [] : [{ route, userId: entry }];
  });

  if (matches.length === 1) {
    const match = matches[0]!;
    if (isFileConsent) {
      const value = record(a.value) ?? {};
      void match.route.consent(value, ref, match.userId).catch((err: unknown) => {
        logger.error(
          { appId, agentId: match.route.agent.id, userId: match.userId, reason: (err as Error).message },
          "teams file consent failed after the activity was accepted",
        );
      });
      return "accepted";
    }
    const text = typeof a.text === "string" ? a.text.trim() : "";
    const files = extractTeamsFiles(a.attachments);
    if (text === "" && files.length === 0) return ignored(appId, "its text and attachments are empty");
    void match.route.accept(text, files, ref, match.userId).catch((err: unknown) => {
      logger.error(
        { appId, agentId: match.route.agent.id, userId: match.userId, reason: (err as Error).message },
        "teams turn failed after the activity was accepted",
      );
    });
    return "accepted";
  }

  if (isFileConsent) {
    logger.warn(
      { appId, matches: matches.length },
      `teams file consent invoke ignored: ${matches.length === 0 ? "the sender belongs to no assistant of this app" : "the sender belongs to more than one assistant of this app"}`,
    );
    return "ignored";
  }

  logger.warn(
    { appId, matches: matches.length },
    `teams activity refused: ${matches.length === 0 ? "the sender belongs to no assistant of this app" : "the sender belongs to more than one assistant of this app"}`,
  );
  const text = typeof a.text === "string" ? a.text.trim() : "";
  const first = candidates[0]!;
  void first.connector.send(ref, { type: "message", text: pickRefusalMessage(text) }).catch((err: unknown) => {
    logger.error({ appId, reason: (err as Error).message }, "teams refusal not posted");
  });
  return "refused";
}

export function createTeamsAdapter(
  agent: AgentConfig,
  dispatcher: Dispatcher,
  app: TeamsApp | undefined,
  options: TeamsAdapterOptions = {},
): ChatAdapter {
  // The typing keepalives running now, keyed by the person's Entra object id.
  // The accepted turn starts one; its send target ends it before the reply.
  const typing = new TypingSessions();
  const clock = options.now ?? Date.now;
  const put = options.put ?? nodeRawPut;
  let connector: TeamsConnector | undefined;
  let conversations: TeamsConversations | undefined;

  return {
    agentId: agent.id,
    ready(): boolean {
      return ROUTES.has(agent.id) && connector !== undefined && listener !== undefined;
    },
    async start(): Promise<void> {
      const missing = [
        app?.app_id ? undefined : "app_id",
        app?.app_password ? undefined : "app_password",
        app?.tenant_id ? undefined : "tenant_id",
      ].filter((field) => field !== undefined);
      if (missing.length > 0 || app === undefined) {
        throw new Error(
          `agent "${agent.id}" channel='teams' refuses to start: ${missing.join(", ")} missing from its Teams app`,
        );
      }
      if (!GUID.test(app.app_id)) {
        throw new Error(`agent "${agent.id}" channel='teams' refuses to start: app_id is not a GUID`);
      }
      if (!GUID.test(app.tenant_id)) {
        throw new Error(`agent "${agent.id}" channel='teams' refuses to start: tenant_id is not a GUID`);
      }

      // Asking Entra for a token here means refused credentials down the
      // channel at start, with the status and Entra's code, not at the first
      // reply. The error never carries the password.
      const candidate = new TeamsConnector(app, { fetch: options.fetch, now: options.now });
      try {
        await candidate.token();
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`agent "${agent.id}" channel='teams' refuses to start: ${reason}`);
      }

      const store = new TeamsConversations(options.stateDir ?? process.env.CERASE_ACP_STATE_DIR, app.app_id);
      connector = candidate;
      conversations = store;
      ROUTES.set(agent.id, {
        agent,
        app,
        connector: candidate,
        conversations: store,
        accept: async (text, files, ref, userId) => {
          store.remember(userId, ref);
          // Files are stored before the typing indicator starts: the oversize
          // notice is a message, and a message ends the indicator. A failure
          // here is logged and the turn still runs with whatever text arrived.
          let body = text;
          if (files.length > 0) {
            try {
              const kinds = new Map(files.map((file) => [file.url, file.kind]));
              const { stored, rejected } = await ingestInboundAttachments(`cerase-${agent.id}`, files, "teams", {
                writer: options.writeFile,
                fetcher: (url, _headers, maxBytes) =>
                  candidate.download(url, {
                    maxBytes: maxBytes ?? fileLimitBytes(),
                    withToken: kinds.get(url) === "image",
                  }),
              });
              body = prependUploadMarker(text, stored);
              const notice = buildOversizeNotice(rejected, "teams", detectLanguage(text));
              if (notice !== undefined) {
                await dispatcher.sendSystemMessage(agent.id, userId, notice);
              }
            } catch (err) {
              logger.warn(
                { agentId: agent.id, userId, reason: (err as Error).message },
                "teams inbound attachments not stored — the turn still runs",
              );
            }
          }
          const stopTyping = typing.start(
            userId,
            { sendTyping: () => candidate.send(ref, { type: "typing" }) },
            { intervalMs: options.typingIntervalMs ?? 3000, maxTicks: 100 },
          );
          try {
            await dispatcher.handleMessage(agent.id, userId, body);
          } catch (err) {
            logger.error(
              { agentId: agent.id, userId, reason: (err as Error).message },
              "teams turn failed after the activity was accepted",
            );
          } finally {
            await stopTyping();
          }
        },
        consent: async (value, ref, userId) => {
          const action = typeof value.action === "string" ? value.action : "";
          const context = record(value.context);
          const offerId = typeof context?.offer === "string" ? context.offer : "";
          if (action === "decline") {
            const offer = fileOffers.take(offerId, agent.id, userId, clock());
            if (offer === undefined) {
              logger.info({ agentId: agent.id, userId }, "teams file consent declined an offer that is no longer held");
              return;
            }
            await dispatcher.sendSystemMessage(agent.id, userId, attachmentDeclinedNotice(offer.name, offer.lang));
            return;
          }
          if (action !== "accept") {
            logger.info({ agentId: agent.id, userId }, "teams file consent invoke carried no action to take");
            return;
          }

          const uploadInfo = record(value.uploadInfo);
          const offer = fileOffers.take(offerId, agent.id, userId, clock());
          if (offer === undefined) {
            const heldName =
              typeof uploadInfo?.name === "string" && uploadInfo.name !== "" ? uploadInfo.name : undefined;
            await dispatcher.sendSystemMessage(
              agent.id,
              userId,
              attachmentUnreadableNotice(heldName ?? unnamedFile("unknown"), "unknown"),
            );
            return;
          }

          const uploadUrl = typeof uploadInfo?.uploadUrl === "string" ? uploadInfo.uploadUrl : "";
          const contentUrl = typeof uploadInfo?.contentUrl === "string" ? uploadInfo.contentUrl : "";
          const uniqueId = typeof uploadInfo?.uniqueId === "string" ? uploadInfo.uniqueId : "";
          const uploadName = typeof uploadInfo?.name === "string" ? uploadInfo.name : "";
          const fileType = typeof uploadInfo?.fileType === "string" ? uploadInfo.fileType : "";
          if (uploadUrl === "" || contentUrl === "" || uniqueId === "" || uploadName === "") {
            logger.warn(
              { agentId: agent.id, userId, reason: "the accepted card carried no usable upload info" },
              "teams file upload not attempted",
            );
            await dispatcher.sendSystemMessage(agent.id, userId, attachmentFailedNotice(offer.name, offer.lang));
            return;
          }

          try {
            await uploadToConsentUrl(uploadUrl, offer.bytes, put);
          } catch (err) {
            logger.warn({ agentId: agent.id, userId, reason: (err as Error).message }, "teams file upload failed");
            await dispatcher.sendSystemMessage(agent.id, userId, attachmentFailedNotice(offer.name, offer.lang));
            return;
          }

          try {
            await candidate.send(ref, {
              type: "message",
              attachments: [
                {
                  contentType: "application/vnd.microsoft.teams.card.file.info",
                  contentUrl,
                  name: uploadName,
                  content: { uniqueId, fileType },
                },
              ],
            });
          } catch (err) {
            logger.warn(
              { agentId: agent.id, userId, reason: (err as Error).message },
              "teams file info card not posted",
            );
            await dispatcher.sendSystemMessage(agent.id, userId, attachmentFailedNotice(offer.name, offer.lang));
          }
        },
      });
      try {
        await ensureListener(options);
      } catch (err) {
        ROUTES.delete(agent.id);
        connector = undefined;
        throw err;
      }
    },
    async stop(): Promise<void> {
      ROUTES.delete(agent.id);
      connector = undefined;
      await closeListenerIfUnused();
    },
    makeSendTarget(userId: string) {
      return async (chunk: string): Promise<DeliveryResult> => {
        const active = connector;
        if (active === undefined) {
          return {
            ok: false,
            error: new Error(`teams adapter for agent "${agent.id}" is not started, refusing to send`),
          };
        }
        const ref = conversations?.known(userId);
        if (ref === undefined) {
          return {
            ok: false,
            error: new Error(
              `no Teams conversation with ${userId} is known: they have to write to the assistant first`,
            ),
          };
        }
        try {
          // The typing indicator comes down before the reply, and awaited, so a
          // refresh already in flight cannot reach the connector after it.
          await typing.end(userId);
          await active.send(ref, { type: "message", text: chunk, textFormat: "markdown" });
          return { ok: true };
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          logger.error({ agentId: agent.id, userId, reason: error.message }, "teams reply not delivered");
          return { ok: false, error };
        }
      };
    },
    async sendFile(userId: string, file: OutgoingFile): Promise<DeliveryResult> {
      const active = connector;
      if (active === undefined) {
        return {
          ok: false,
          error: new Error(`teams adapter for agent "${agent.id}" is not started, refusing to send a file`),
        };
      }
      const ref = conversations?.known(userId);
      if (ref === undefined) {
        return {
          ok: false,
          error: new Error(`no Teams conversation with ${userId} is known: they have to write to the assistant first`),
        };
      }
      if (file.bytes.length === 0) {
        return { ok: false, error: new Error(`refusing to send an empty file (${file.name})`) };
      }
      if (file.bytes.length > fileLimitBytes()) {
        return {
          ok: false,
          linkInstead: true,
          error: new Error("the file is over the console's file-size limit"),
        };
      }
      const lang = file.lang ?? "unknown";
      let offerId: string | undefined;
      try {
        // The typing indicator comes down before the card, as it does before a
        // reply, so a refresh in flight cannot raise it again after the card.
        await typing.end(userId);
        offerId = fileOffers.offer({ agentId: agent.id, userId, name: file.name, bytes: file.bytes, lang }, clock());
        await active.send(ref, {
          type: "message",
          attachments: [
            {
              contentType: "application/vnd.microsoft.teams.card.file.consent",
              name: file.name,
              content: {
                description: fileConsentDescription(lang),
                sizeInBytes: file.bytes.length,
                acceptContext: { offer: offerId },
                declineContext: { offer: offerId },
              },
            },
          ],
        });
        return { ok: true };
      } catch (err) {
        if (offerId !== undefined) fileOffers.drop(offerId);
        const error = err instanceof Error ? err : new Error(String(err));
        logger.error({ agentId: agent.id, userId, reason: error.message }, "teams file offer not posted");
        return { ok: false, error };
      }
    },
    // An Adaptive Card naming the platform, into the conversation the person
    // last wrote in. The typing indicator is the turn's and is left to it.
    async sendNotice(userId: string, notice: PlatformNotice): Promise<DeliveryResult> {
      try {
        const active = connector;
        if (active === undefined) {
          throw new Error(`teams adapter for agent "${agent.id}" is not started, refusing to send a notice`);
        }
        const ref = conversations?.known(userId);
        if (ref === undefined) {
          throw new Error(`no Teams conversation with ${userId} is known: they have to write to the assistant first`);
        }
        let activityId: string | undefined;
        for (const activity of teamsNoticeActivities(notice)) {
          activityId = await active.send(ref, activity);
        }
        if (activityId === undefined) {
          throw new Error("Teams named no activity for the notice");
        }
        return {
          ok: true,
          ref: {
            channel: "teams",
            serviceUrl: ref.serviceUrl,
            conversationId: ref.conversationId,
            activityId,
          },
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    },
    // The last card is replaced where it is, its button reading how the notice
    // ended and still opening the page that shows what was decided.
    async closeNotice(ref: NoticeRef, notice: PlatformNotice, closed: string): Promise<DeliveryResult> {
      try {
        if (ref.channel !== "teams") throw new Error(`a ${ref.channel} notice cannot be closed on Teams`);
        if (!isTrustedServiceUrl(ref.serviceUrl)) {
          throw new Error(`refusing to close a notice at untrusted service URL ${ref.serviceUrl}`);
        }
        const active = connector;
        if (active === undefined) {
          throw new Error(`teams adapter for agent "${agent.id}" is not started, refusing to edit`);
        }
        const activities = teamsNoticeActivities(notice, closed);
        const last = activities[activities.length - 1]!;
        await active.update({ serviceUrl: ref.serviceUrl, conversationId: ref.conversationId }, ref.activityId, {
          ...last,
          id: ref.activityId,
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    },
    statusLine(userId: string): StatusLine | undefined {
      const active = connector;
      if (active === undefined || !ROUTES.has(agent.id)) return undefined;
      const ref = conversations?.known(userId);
      if (ref === undefined) return undefined;
      return messageStatusLine<string>(
        {
          post: async (text) => {
            const id = await active.send(ref, { type: "message", text, textFormat: "markdown" });
            if (id === undefined) throw new Error("Teams named no activity for the status line");
            return id;
          },
          edit: async (message, text) => {
            await active.update(ref, message, { type: "message", text, textFormat: "markdown" });
          },
          remove: async (message) => {
            await active.remove(ref, message);
          },
        },
        { agentId: agent.id, userId, channel: "teams" },
      );
    },
  };
}
