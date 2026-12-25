// The chats of this box that travel on a Cerase app. Each route belongs to one
// assistant and one person, and is the person's id on that chat: the vendor's
// own ids stay on the relay.
//
// A message waits in the inbox until the assistant it belongs to has started
// and the configuration names its route, so a bridge that stopped after it
// took the message still answers it.

import type { AgentConfig, CeraseAppPerson } from "../config.js";
import { makeLogger } from "../logger.js";
import { downloadFile, type FileLink, uploadFile } from "./box-files.js";
import { type RelayClient, RelayOpError } from "./client.js";
import { discordIdAt } from "./discord-missed.js";
import type { Inbox, InboxEvent } from "./inbox.js";

const logger = makeLogger("cerase-acp.relay.chats");
const MISSED_WINDOW_MS = 47 * 60 * 60 * 1000;
const MISSED_RETRY_MS = 10_000;
const MISSED_RETRIES = 3;

const CHOOSE_TOPIC = {
  it: "Scrivi nell'argomento del tuo assistente: ognuno ha il suo, e qui non legge nessuno.",
  en: "Write in your assistant's topic: each one has its own, and nobody reads here.",
} as const;

/** What the chats need of the relay link. */
export interface ChatLink extends FileLink {
  connected(): boolean;
  inbox(): Inbox | null;
  onConnected?(listener: () => void): () => void;
}

export interface ChatMessage {
  /** The route the person is written to on. */
  route: string;
  text: string;
  sentAt: number;
  files: ChatFile[];
  /** Who wrote it, on a channel where other people can write too. */
  sender?: string;
}

/** A file the person sent, which stays with the vendor until it is asked for. */
export interface ChatFile {
  /** The route it arrived on, the only one its reference opens on. */
  route: string;
  /** The relay's reference, or on Slack the file's own address. */
  ref: string;
  name: string;
  sizeBytes?: number;
}

type Listener = (message: ChatMessage) => void;

export class RelayChats {
  private owners = new Map<string, string>();
  private people = new Map<string, CeraseAppPerson>();
  private discordRoutes = new Set<string>();
  private readonly listeners = new Map<string, Listener>();
  private readonly draining = new Map<string, Promise<void>>();

  constructor(private readonly link: ChatLink) {
    this.link.onConnected?.(() => {
      for (const route of this.discordRoutes) this.askMissed(route);
    });
  }

  op(route: string, kind: string, args: Record<string, unknown>): Promise<unknown> {
    return this.link.op(route, kind, args);
  }

  connected(): boolean {
    return this.link.connected();
  }

  download(route: string, ref: string, maxBytes: number): Promise<Buffer> {
    return downloadFile(this.link, route, ref, maxBytes);
  }

  upload(route: string, file: { name: string; bytes: Buffer; caption?: string }): Promise<string | undefined> {
    return uploadFile(this.link, route, file);
  }

  /** Take the routes of a configuration, and hand over what was waiting for them. */
  configure(agents: AgentConfig[], people: CeraseAppPerson[]): void {
    const previous = new Set(this.owners.keys());
    this.owners = new Map(
      agents
        .filter((agent) => agent.transport === "cerase_app")
        .flatMap((agent) => agent.allowed_users.map((route) => [route, agent.id] as const)),
    );
    this.people = new Map(people.map((person) => [person.route, person]));
    const discordRoutes = new Set<string>();
    for (const agent of agents) {
      if (agent.transport !== "cerase_app" || agent.channel !== "discord") continue;
      for (const route of agent.allowed_users) discordRoutes.add(route);
    }
    this.discordRoutes = discordRoutes;
    for (const route of discordRoutes) {
      if (!previous.has(route)) this.askMissed(route);
    }
    this.drainAll();
  }

  private askMissed(route: string): void {
    const last = this.link.inbox()?.lastVendorId(route) ?? null;
    const after = last ?? discordIdAt(Date.now() - MISSED_WINDOW_MS);
    this.askMissedAfter(route, after, 0, false);
  }

  private askMissedAfter(route: string, after: string, attempt: number, logged: boolean): void {
    void Promise.resolve()
      .then(() => this.op(route, "missed", { after }))
      .catch((error: unknown) => {
        if (!logged) {
          logger.warn(
            { route, code: error instanceof RelayOpError ? error.code : "unknown" },
            "discord missed read failed",
          );
        }
        if (attempt >= MISSED_RETRIES) return;
        const timer = setTimeout(() => this.askMissedAfter(route, after, attempt + 1, true), MISSED_RETRY_MS);
        timer.unref?.();
      });
  }

  /** Listen for one assistant's messages until the returned function is called. */
  attach(agentId: string, listener: Listener): () => void {
    this.listeners.set(agentId, listener);
    this.drainAll();
    return () => {
      if (this.listeners.get(agentId) === listener) this.listeners.delete(agentId);
    };
  }

  /** A message was kept for this route. */
  arrived(route: string): Promise<void> {
    const run = (this.draining.get(route) ?? Promise.resolve())
      .then(() => this.drain(route))
      .catch((err: unknown) => {
        logger.error({ route, reason: err instanceof Error ? err.message : String(err) }, "a kept message stays kept");
      });
    this.draining.set(route, run);
    void run.then(() => {
      if (this.draining.get(route) === run) this.draining.delete(route);
    });
    return run;
  }

  private drainAll(): void {
    for (const route of this.link.inbox()?.routesWaiting() ?? []) void this.arrived(route);
  }

  private async drain(route: string): Promise<void> {
    const inbox = this.link.inbox();
    if (!inbox) return;
    for (let event = inbox.next(route); event !== null; event = inbox.next(route)) {
      const person = this.people.get(route);
      if (person && person.assistant_route === undefined) {
        await inbox.started(event);
        // Not waited for: the answer goes when a copy of the relay is there to take it.
        this.op(route, "send", { text: CHOOSE_TOPIC[person.language === "it" ? "it" : "en"] }).catch((err: unknown) =>
          logger.warn(
            { route, reason: err instanceof Error ? err.message : String(err) },
            "the person was not told to choose a topic",
          ),
        );
        continue;
      }
      const target = person?.assistant_route ?? route;
      const listener = this.listeners.get(this.owners.get(target) ?? "");
      if (!listener) return;
      await inbox.started(event);
      listener(messageOf(target, event));
    }
  }
}

function messageOf(route: string, event: InboxEvent): ChatMessage {
  const payload = (event.payload ?? {}) as { text?: unknown; files?: unknown; sender?: unknown };
  return {
    route,
    text: typeof payload.text === "string" ? payload.text : "",
    sentAt: typeof event.sent_at === "number" ? event.sent_at : Date.now(),
    ...(typeof payload.sender === "string" ? { sender: payload.sender } : {}),
    files: Array.isArray(payload.files) ? payload.files.flatMap((file) => fileOf(String(event.route), file)) : [],
  };
}

/** The names Telegram leaves out, by the kind of file. */
const UNNAMED: Record<string, string> = {
  photo: "photo.jpg",
  voice: "voice.ogg",
  video: "video.mp4",
  video_note: "video.mp4",
  animation: "animation.mp4",
};

function fileOf(route: string, value: unknown): ChatFile[] {
  const file = (value ?? {}) as { file_ref?: unknown; url?: unknown; kind?: unknown; name?: unknown; size?: unknown };
  const ref = file.file_ref ?? file.url;
  if (typeof ref !== "string") return [];
  const kind = String(file.kind ?? "file");
  return [
    {
      route,
      ref,
      name: typeof file.name === "string" ? file.name : (UNNAMED[kind] ?? kind),
      ...(typeof file.size === "number" ? { sizeBytes: file.size } : {}),
    },
  ];
}

/** The chats of the bridge's relay link, whose client changes with its configuration. */
export function chatLink(link: {
  client(): RelayClient | null;
  inbox(): Inbox | null;
  onConnected?(listener: () => void): () => void;
}): ChatLink {
  const onConnected = link.onConnected;
  return {
    op: (route, kind, args) =>
      link.client()?.op(route, kind, args) ?? Promise.reject(new Error("this box is not connected to a relay")),
    fileUrls: () => link.client()?.fileUrls() ?? [],
    connected: () => (link.client()?.copyConnected().length ?? 0) > 0,
    inbox: () => link.inbox(),
    ...(onConnected === undefined ? {} : { onConnected: (listener: () => void) => onConnected(listener) }),
  };
}
