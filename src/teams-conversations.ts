// The conversation each person last wrote to a Teams app from.
//
// Teams opens a direct conversation only when the person writes first, and the
// service URL a reply has to go to is known only from that message. A reply
// after a restart, or one a scheduled message starts, therefore needs the last
// conversation kept on disk. The entry belongs to the app as much as to the
// person: one Azure bot may serve several assistants, and a conversation is
// with the bot, so every app keeps its own entries and all adapters share one
// file.
//
// Every write reads the file, changes the one entry it is about and writes the
// result back, so a concurrent adapter's entries are not dropped. A write that
// fails is logged and the entry is kept in memory, since the running bridge can
// still answer even when it cannot persist.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeLogger } from "./logger.js";
import { type ConversationRef, isTrustedServiceUrl } from "./teams-connector.js";

const logger = makeLogger("cerase-acp.teams");
const FILE = "teams-conversations.json";

/** What the file holds: per app, by app id, each person's conversation. */
type Stored = Record<string, Record<string, ConversationRef>>;

/** A stored entry, when it is two strings and a service URL this connector may use. */
function conversationRef(value: unknown): ConversationRef | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { serviceUrl, conversationId } = value as { serviceUrl?: unknown; conversationId?: unknown };
  if (typeof serviceUrl !== "string" || typeof conversationId !== "string") return undefined;
  if (!isTrustedServiceUrl(serviceUrl)) return undefined;
  return { serviceUrl, conversationId };
}

export class TeamsConversations {
  private readonly conversations = new Map<string, ConversationRef>();

  constructor(
    private readonly dir: string | undefined,
    private readonly appId: string,
  ) {
    if (!dir) return;
    for (const [user, ref] of Object.entries(this.read()[appId] ?? {})) this.conversations.set(user, ref);
  }

  known(userId: string): ConversationRef | undefined {
    return this.conversations.get(userId);
  }

  remember(userId: string, ref: ConversationRef): void {
    const current = this.conversations.get(userId);
    if (current?.serviceUrl === ref.serviceUrl && current.conversationId === ref.conversationId) return;
    this.conversations.set(userId, { serviceUrl: ref.serviceUrl, conversationId: ref.conversationId });
    this.persist((mine) => {
      mine[userId] = { serviceUrl: ref.serviceUrl, conversationId: ref.conversationId };
    });
  }

  private persist(change: (mine: Record<string, ConversationRef>) => void): void {
    if (!this.dir) return;
    try {
      const stored = this.read();
      const mine = { ...(stored[this.appId] ?? {}) };
      change(mine);
      stored[this.appId] = mine;
      mkdirSync(this.dir, { recursive: true });
      const tmp = join(this.dir, `${FILE}.tmp`);
      writeFileSync(tmp, JSON.stringify({ by_app: stored }), { mode: 0o600 });
      renameSync(tmp, join(this.dir, FILE));
    } catch (err) {
      logger.warn({ reason: (err as Error).message }, "teams conversation not persisted; kept in memory");
    }
  }

  /**
   * Every app's entries as the file holds them now. An entry whose service URL
   * is not a Bot Framework host, or that is not two strings, is dropped: the
   * connector would refuse to send to it anyway, and a reply must not carry the
   * app's token to a host the file named.
   */
  private read(): Stored {
    if (!this.dir) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(this.dir, FILE), "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn({ reason: (err as Error).message }, "teams conversations file unreadable, starting empty");
      }
      return {};
    }
    const byApp = (parsed as { by_app?: unknown } | null)?.by_app;
    if (typeof byApp !== "object" || byApp === null) {
      logger.info("teams conversations file has no per-app entries; it is ignored and replaced on the next write");
      return {};
    }
    const out: Stored = {};
    for (const [app, entries] of Object.entries(byApp)) {
      if (typeof entries !== "object" || entries === null) continue;
      const kept: Record<string, ConversationRef> = {};
      for (const [user, entry] of Object.entries(entries)) {
        const ref = conversationRef(entry);
        if (ref !== undefined) kept[user] = ref;
      }
      out[app] = kept;
    }
    return out;
  }
}
