// The bridge's relay link: reads key.pem and relay.json and keeps one client.

import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import { makeLogger } from "../logger.js";
import { RelayClient } from "./client.js";
import { Inbox } from "./inbox.js";
import type { RelayTimings } from "./server.js";

export interface RelayStatus {
  configured: boolean;
  copies: Array<{ name: string; connected: boolean }>;
}

export interface RelayLink {
  status(): RelayStatus;
  client(): RelayClient | null;
  /** The messages kept on this box, once the link has been configured. */
  inbox(): Inbox | null;
  onConnected(listener: () => void): () => void;
  stop(): Promise<void>;
}

export interface RelayLinkOptions {
  dir: string;
  stateDir: string;
  onMessage?: (route: string) => unknown;
  pollMs?: number;
  log?: Logger;
  timings?: Partial<RelayTimings>;
}

type FileState = { kind: "gone" } | { kind: "present"; content: string } | { kind: "error"; reason: string };

type ParsedKey = { ok: true; key: KeyObject; keyId: string } | { ok: false; reason: string };
type ParsedRelay =
  { ok: true; keyId: string; copies: Array<{ name: string; url: string }> } | { ok: false; reason: string };

function readState(path: string): FileState {
  try {
    return { kind: "present", content: readFileSync(path, "utf8") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "gone" };
    return { kind: "error", reason: `could not read (${code ?? "error"})` };
  }
}

function sameState(a: FileState | undefined, b: FileState): boolean {
  if (!a || a.kind !== b.kind) return false;
  if (a.kind === "present" && b.kind === "present") return a.content === b.content;
  if (a.kind === "error" && b.kind === "error") return a.reason === b.reason;
  return true;
}

function stateSignature(state: FileState): string {
  if (state.kind === "present") return `content:${state.content}`;
  if (state.kind === "error") return `error:${state.reason}`;
  return "gone";
}

function parseKey(content: string): ParsedKey {
  let key: KeyObject;
  try {
    key = createPrivateKey(content);
  } catch {
    return { ok: false, reason: "invalid key: could not parse PEM" };
  }
  if (key.asymmetricKeyType !== "ed25519") return { ok: false, reason: "key is not Ed25519" };
  let spki: Buffer;
  try {
    spki = createPublicKey(key).export({ type: "spki", format: "der" }) as Buffer;
  } catch {
    return { ok: false, reason: "invalid key: could not derive public key" };
  }
  const keyId = createHash("sha256")
    .update(spki.subarray(spki.length - 32))
    .digest("hex")
    .slice(0, 16);
  return { ok: true, key, keyId };
}

function isRelayUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "ws:" || url.protocol === "wss:";
  } catch {
    return false;
  }
}

function parseRelay(content: string): ParsedRelay {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, reason: "relay.json is not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "relay.json is not a JSON object" };
  }
  const record = parsed as Record<string, unknown>;
  const keyId = record.key_id;
  if (typeof keyId !== "string" || !/^[0-9a-f]{16}$/.test(keyId)) {
    return { ok: false, reason: "key_id must be 16 hex characters" };
  }
  const rawCopies = record.copies;
  if (!Array.isArray(rawCopies) || rawCopies.length < 1 || rawCopies.length > 4) {
    return { ok: false, reason: "copies must have 1 to 4 entries" };
  }
  const copies: Array<{ name: string; url: string }> = [];
  const names = new Set<string>();
  for (const raw of rawCopies) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { ok: false, reason: "each copy must be an object with name and url" };
    }
    const copy = raw as Record<string, unknown>;
    const name = copy.name;
    if (typeof name !== "string" || name.trim() === "") {
      return { ok: false, reason: "copy name must be a non-empty string" };
    }
    if (names.has(name)) {
      return { ok: false, reason: "copy names must be unique" };
    }
    names.add(name);
    const url = copy.url;
    if (typeof url !== "string" || !isRelayUrl(url)) {
      return { ok: false, reason: "copy url must be ws: or wss:" };
    }
    copies.push({ name, url });
  }
  return { ok: true, keyId, copies };
}

export function startRelayLink(options: RelayLinkOptions): RelayLink {
  const pollMs = options.pollMs ?? 5000;
  const log = options.log ?? makeLogger("cerase-acp.relay.link");
  const onMessage = options.onMessage ?? (() => undefined);
  const keyPath = join(options.dir, "key.pem");
  const relayPath = join(options.dir, "relay.json");

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | null = null;
  let stopping: Promise<void> | undefined;
  let inbox: Inbox | null = null;
  let client: RelayClient | null = null;
  let active: { keyContent: string; relayContent: string; copies: Array<{ name: string; url: string }> } | null = null;
  let lastKey: FileState | undefined;
  let lastRelay: FileState | undefined;
  let lastLoggedBadKey: string | null = null;
  let lastLoggedBadRelay: string | null = null;
  let inboxFailed = false;
  const connectedListeners = new Set<() => void>();

  function notifyConnected(): void {
    for (const listener of [...connectedListeners]) {
      try {
        listener();
      } catch {
        log.warn({}, "relay link connection listener failed");
      }
    }
  }

  function logBad(file: "key.pem" | "relay.json", signature: string, reason: string): void {
    const slot = file === "key.pem" ? "key" : "relay";
    const previous = slot === "key" ? lastLoggedBadKey : lastLoggedBadRelay;
    if (previous === signature) return;
    if (slot === "key") lastLoggedBadKey = signature;
    else lastLoggedBadRelay = signature;
    log.warn({ file, reason }, "relay configuration rejected");
  }

  async function openInbox(): Promise<Inbox> {
    if (inbox) return inbox;
    const opened = await Inbox.open(join(options.stateDir, "relay"));
    inbox = opened;
    // What a previous bridge took and did not start.
    for (const route of opened.routesWaiting()) onMessage(route);
    return opened;
  }

  async function clearClient(): Promise<void> {
    active = null;
    const previous = client;
    client = null;
    if (previous) await previous.stop();
  }

  async function pollOnce(): Promise<void> {
    const keyState = readState(keyPath);
    const relayState = readState(relayPath);
    if (sameState(lastKey, keyState) && sameState(lastRelay, relayState)) return;
    lastKey = keyState;
    lastRelay = relayState;

    if (keyState.kind === "gone" || relayState.kind === "gone") {
      lastLoggedBadKey = null;
      lastLoggedBadRelay = null;
      await clearClient();
      return;
    }

    const keyContent = keyState.kind === "present" ? keyState.content : null;
    const relayContent = relayState.kind === "present" ? relayState.content : null;

    let key: { key: KeyObject; keyId: string } | null = null;
    if (keyContent === null) {
      logBad("key.pem", stateSignature(keyState), keyState.kind === "error" ? keyState.reason : "gone");
    } else {
      const parsed = parseKey(keyContent);
      if (!parsed.ok) {
        logBad("key.pem", stateSignature(keyState), parsed.reason);
      } else {
        lastLoggedBadKey = null;
        key = parsed;
      }
    }

    let relay: { keyId: string; copies: Array<{ name: string; url: string }> } | null = null;
    if (relayContent === null) {
      logBad("relay.json", stateSignature(relayState), relayState.kind === "error" ? relayState.reason : "gone");
    } else {
      const parsed = parseRelay(relayContent);
      if (!parsed.ok) {
        logBad("relay.json", stateSignature(relayState), parsed.reason);
      } else if (key && parsed.keyId !== key.keyId) {
        logBad("relay.json", stateSignature(relayState), "key_id does not match key.pem");
      } else if (key) {
        lastLoggedBadRelay = null;
        relay = parsed;
      }
    }

    if (!key || !relay || keyContent === null || relayContent === null) return;

    if (active && active.keyContent === keyContent && active.relayContent === relayContent) return;

    let opened: Inbox;
    try {
      opened = await openInbox();
      inboxFailed = false;
    } catch (error) {
      if (!inboxFailed) log.error({ code: (error as NodeJS.ErrnoException).code }, "relay link could not open inbox");
      inboxFailed = true;
      // Unchanged files are skipped, so the next poll must see them as new.
      lastRelay = undefined;
      return;
    }
    if (stopped) return;

    const previous = client;
    if (previous) {
      client = null;
      active = null;
      await previous.stop();
      if (stopped) return;
    }

    const next = new RelayClient({
      copies: relay.copies,
      keyId: relay.keyId,
      privateKey: key.key,
      inbox: opened,
      onMessage,
      onConnected: notifyConnected,
      timings: options.timings,
      log,
    });
    client = next;
    active = { keyContent, relayContent, copies: relay.copies };
  }

  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      runPoll();
    }, pollMs);
    timer.unref();
  }

  function runPoll(): void {
    if (stopped) return;
    const current = pollOnce().catch(() => {
      log.error("relay link poll failed");
    });
    running = current;
    void current.then(() => {
      if (running === current) running = null;
      if (!stopped) schedule();
    });
  }

  function stop(): Promise<void> {
    if (stopping) return stopping;
    stopping = (async () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      const current = running;
      if (current) await current;
      await clearClient();
    })();
    return stopping;
  }

  runPoll();

  return {
    status(): RelayStatus {
      if (!active || !client) return { configured: false, copies: [] };
      const connected = new Set(client.copyConnected());
      return {
        configured: true,
        copies: active.copies.map((copy) => ({ name: copy.name, connected: connected.has(copy.name) })),
      };
    },
    client(): RelayClient | null {
      return client;
    },
    inbox(): Inbox | null {
      return inbox;
    },
    onConnected(listener: () => void): () => void {
      connectedListeners.add(listener);
      return () => {
        connectedListeners.delete(listener);
      };
    },
    stop,
  };
}
