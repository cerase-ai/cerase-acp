// The route store: one Postgres database shared by relay copies, everything a
// message needs in memory, and notifications or a periodic reload to stay in step.

import { createHash, createPublicKey, type KeyObject, randomBytes } from "node:crypto";
import { Client, Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import type { Logger } from "pino";
import { makeLogger } from "../logger.js";
import type { KeyDirectory, RouteTable } from "./server.js";
import type { Vault } from "./vault.js";

export interface Address {
  channel: string;
  workspace: string;
  chat: string;
  topic: string;
}

export interface Route {
  route: string;
  machine: string;
  person: string;
  assistant: string;
  language: string;
  channel: string;
  address: Address;
}

export type ChannelCredentials = Record<string, string>;

export type StoreErrorCode = "unavailable" | "taken" | "unknown_machine" | "unknown_route" | "invalid_link";

export class StoreError extends Error {
  readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode) {
    super(code);
    this.name = "StoreError";
    this.code = code;
  }
}

interface KeyEntry {
  machine: string;
  publicKey: KeyObject;
}

interface MemoryState {
  companies: Map<string, string>;
  keys: Map<string, KeyEntry>;
  routes: Map<string, Route>;
  routeByAddress: Map<string, string>;
  channels: Map<string, ChannelCredentials>;
}

interface RouteRow {
  route: string;
  machine: string;
  person: string;
  assistant: string;
  language: string;
  channel: string;
  lookup: string;
  seal: string;
}

/** Starts the topic of a base route when another machine already holds the chat. No vendor id looks like it. */
export const SECOND_MACHINE = "+";

const DEFAULT_RELOAD_MS = 20000;
const NOTIFY_CHANNEL = "cerase_relay_changes";
const MIGRATION_LOCK = 718293461;
const CONNECT_TIMEOUT_MS = 1000;
const STATEMENT_TIMEOUT_MS = 1500;
const QUERY_TIMEOUT_MS = 1500;
const MIN_RECONNECT_MS = 200;
const MAX_RECONNECT_MS = 5000;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE machines (
    machine text PRIMARY KEY,
    company text NOT NULL
  );
  CREATE TABLE machine_keys (
    key_id text PRIMARY KEY,
    machine text NOT NULL REFERENCES machines(machine) ON DELETE CASCADE,
    public_key text NOT NULL
  );
  CREATE INDEX machine_keys_machine_idx ON machine_keys (machine);
  CREATE TABLE workspaces (
    channel text NOT NULL,
    lookup text NOT NULL,
    seal text NOT NULL,
    machine text NOT NULL REFERENCES machines(machine) ON DELETE CASCADE,
    PRIMARY KEY (channel, lookup)
  );
  CREATE TABLE routes (
    route text PRIMARY KEY,
    machine text NOT NULL REFERENCES machines(machine) ON DELETE CASCADE,
    person text NOT NULL,
    assistant text NOT NULL,
    language text NOT NULL,
    channel text NOT NULL,
    lookup text NOT NULL UNIQUE,
    seal text NOT NULL
  );
  CREATE INDEX routes_machine_idx ON routes (machine);
  CREATE TABLE link_codes (
    code_hash text PRIMARY KEY,
    machine text NOT NULL REFERENCES machines(machine) ON DELETE CASCADE,
    person text NOT NULL,
    channel text NOT NULL,
    expires_at timestamptz NOT NULL,
    used boolean NOT NULL DEFAULT false
  );
  CREATE INDEX link_codes_machine_idx ON link_codes (machine);
  `,
  `
  CREATE TABLE channels (
    channel text PRIMARY KEY,
    seal text NOT NULL
  );
  `,
  `
  DELETE FROM link_codes;
  ALTER TABLE link_codes
    DROP COLUMN used,
    ADD COLUMN link text NOT NULL UNIQUE,
    ADD COLUMN language text NOT NULL,
    ADD COLUMN chat_lookup text,
    ADD COLUMN chat_seal text,
    ADD COLUMN name_seal text;
  `,
  `
  ALTER TABLE link_codes ADD COLUMN grant_seal text;
  `,
];

function hashOf(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

function emptyMemory(): MemoryState {
  return {
    companies: new Map(),
    keys: new Map(),
    routes: new Map(),
    routeByAddress: new Map(),
    channels: new Map(),
  };
}

function cloneRoute(route: Route): Route {
  return { ...route, address: { ...route.address } };
}

function sameCredentials(left: ChannelCredentials, right: ChannelCredentials): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.hasOwn(right, key) && left[key] === right[key]);
}

function parseAddress(value: unknown): Address | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.channel !== "string" ||
    typeof record.workspace !== "string" ||
    typeof record.chat !== "string" ||
    typeof record.topic !== "string"
  ) {
    return null;
  }
  return {
    channel: record.channel,
    workspace: record.workspace,
    chat: record.chat,
    topic: record.topic,
  };
}

function safeErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z0-9_]{1,24}$/.test(code)) return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && /^[A-Za-z0-9_]{1,40}$/.test(name)) return name;
  }
  return "unknown";
}

function toStoreError(error: unknown): StoreError {
  if (error instanceof StoreError) return error;
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (code === "23505") return new StoreError("taken");
    if (code === "23503") return new StoreError("unknown_machine");
  }
  return new StoreError("unavailable");
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export class RouteStore implements KeyDirectory, RouteTable {
  private readonly vault: Vault;
  private readonly reloadMs: number;
  private readonly log: Logger;
  private readonly clientConfig: {
    connectionString: string;
    connectionTimeoutMillis: number;
    statement_timeout: number;
    query_timeout: number;
  };
  private readonly pool: Pool;
  private memory: MemoryState = emptyMemory();
  private readonly removedListeners: Array<(machine: string, keyId: string | null) => void> = [];
  private readonly channelListeners: Array<(channel: string, credentials: ChannelCredentials | null) => void> = [];

  private listener?: Client;
  private listenerReconnectTimer?: NodeJS.Timeout;
  private listenerAttempt = 0;
  private reloadTimer?: NodeJS.Timeout;
  private reloadRunning = false;
  private reloadWanted = false;
  private mutationVersion = 0;
  private started = false;
  private stopped = false;

  private constructor(options: { databaseUrl: string; vault: Vault; reloadMs: number; log: Logger }) {
    this.vault = options.vault;
    this.reloadMs = options.reloadMs;
    this.log = options.log;
    this.clientConfig = {
      connectionString: options.databaseUrl,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      statement_timeout: STATEMENT_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS,
    };
    this.pool = new Pool({ ...this.clientConfig, max: 10 });
    this.pool.on("error", (error) => this.logSafe("relay store pool error", error));
    this.pool.on("connect", (client) => {
      client.on("error", (error) => this.logSafe("relay store client error", error));
    });
  }

  static async open(options: {
    databaseUrl: string;
    vault: Vault;
    reloadMs?: number;
    log?: Logger;
    signal?: AbortSignal;
  }): Promise<RouteStore> {
    const store = new RouteStore({
      databaseUrl: options.databaseUrl,
      vault: options.vault,
      reloadMs: options.reloadMs ?? DEFAULT_RELOAD_MS,
      log: options.log ?? makeLogger("cerase-acp.relay.store"),
    });
    let attempt = 0;
    for (;;) {
      if (options.signal?.aborted) {
        await store.close();
        throw new StoreError("unavailable");
      }
      try {
        await store.migrate();
        await store.connectListenerOnce();
        store.started = true;
        const snapshot = await store.readSnapshot();
        store.replaceMemory(snapshot);
        store.startTimers();
        return store;
      } catch (error) {
        store.logSafe("relay store open attempt failed", error);
        store.started = false;
        store.clearListenerReconnect();
        await store.dropListener();
        const waitMs = Math.min(MAX_RECONNECT_MS, MIN_RECONNECT_MS * 2 ** Math.min(attempt, 5));
        attempt += 1;
        await wait(waitMs, options.signal);
      }
    }
  }

  async close(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.started = false;
    if (this.reloadTimer) {
      clearInterval(this.reloadTimer);
      this.reloadTimer = undefined;
    }
    this.clearListenerReconnect();
    await this.dropListener();
    try {
      await this.pool.end();
    } catch {
      // The pool is already closed.
    }
    this.removedListeners.length = 0;
    this.channelListeners.length = 0;
  }

  async addMachine(m: { machine: string; company: string }): Promise<void> {
    await this.mutate(async (client) => {
      await client.query(
        `INSERT INTO machines (machine, company) VALUES ($1, $2)
         ON CONFLICT (machine) DO UPDATE SET company = EXCLUDED.company`,
        [m.machine, m.company],
      );
    });
    const next = this.cloneMemory();
    next.companies.set(m.machine, m.company);
    this.applyMemory(next);
  }

  async addKey(m: { machine: string; keyId: string; publicKey: KeyObject }): Promise<void> {
    const exported = m.publicKey.export({ type: "spki", format: "pem" });
    const pem = typeof exported === "string" ? exported : exported.toString("utf8");
    await this.mutate(async (client) => {
      const result = await client.query(
        `INSERT INTO machine_keys (key_id, machine, public_key) VALUES ($1, $2, $3)
         ON CONFLICT (key_id) DO UPDATE SET public_key = EXCLUDED.public_key
         WHERE machine_keys.machine = EXCLUDED.machine`,
        [m.keyId, m.machine, pem],
      );
      if ((result.rowCount ?? 0) === 0) throw new StoreError("taken");
    });
    const next = this.cloneMemory();
    next.keys.set(m.keyId, { machine: m.machine, publicKey: m.publicKey });
    this.applyMemory(next);
  }

  async dropKey(keyId: string): Promise<void> {
    await this.mutate(async (client) => {
      await client.query("DELETE FROM machine_keys WHERE key_id = $1", [keyId]);
    });
    const next = this.cloneMemory();
    next.keys.delete(keyId);
    this.applyMemory(next);
  }

  async removeMachine(machine: string): Promise<void> {
    await this.mutate(async (client) => {
      await client.query("DELETE FROM machines WHERE machine = $1", [machine]);
    });
    const next = this.cloneMemory();
    next.companies.delete(machine);
    for (const [keyId, entry] of next.keys) {
      if (entry.machine === machine) next.keys.delete(keyId);
    }
    for (const [routeId, route] of next.routes) {
      if (route.machine !== machine) continue;
      next.routes.delete(routeId);
      const lookup = this.addressLookup(route.address);
      if (next.routeByAddress.get(lookup) === routeId) next.routeByAddress.delete(lookup);
    }
    this.applyMemory(next);
  }

  company(machine: string): string | null {
    return this.memory.companies.get(machine) ?? null;
  }

  publicKey(keyId: string): Promise<{ machine: string; publicKey: KeyObject } | null> {
    const entry = this.memory.keys.get(keyId);
    if (!entry) return Promise.resolve(null);
    return Promise.resolve({ machine: entry.machine, publicKey: entry.publicKey });
  }

  async bindWorkspace(w: { channel: string; workspace: string; machine: string }): Promise<void> {
    const lookup = this.vault.lookup([w.workspace]);
    const seal = this.vault.seal(w.workspace, ["workspaces", lookup]);
    await this.mutate(async (client) => {
      const result = await client.query(
        `INSERT INTO workspaces (channel, lookup, seal, machine)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (channel, lookup) DO UPDATE
         SET seal = EXCLUDED.seal
         WHERE workspaces.machine = EXCLUDED.machine
         RETURNING machine`,
        [w.channel, lookup, seal, w.machine],
      );
      if ((result.rowCount ?? 0) === 0) throw new StoreError("taken");
    });
  }

  async addRoute(r: {
    machine: string;
    person: string;
    assistant: string;
    language: string;
    address: Address;
  }): Promise<Route> {
    const lookup = this.addressLookup(r.address);
    const seal = this.vault.seal(JSON.stringify(r.address), ["routes", lookup]);
    const newRouteId = randomBytes(18).toString("base64url");
    const route = await this.mutate(async (client) => {
      const result = await client.query<Omit<RouteRow, "seal">>(
        `INSERT INTO routes (route, machine, person, assistant, language, channel, lookup, seal)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (lookup) DO UPDATE
         SET person = EXCLUDED.person,
             assistant = EXCLUDED.assistant,
             language = EXCLUDED.language
         WHERE routes.machine = EXCLUDED.machine
         RETURNING route, machine, person, assistant, language, channel, lookup`,
        [newRouteId, r.machine, r.person, r.assistant, r.language, r.address.channel, lookup, seal],
      );
      const row = result.rows[0];
      if (!row) throw new StoreError("taken");
      return {
        route: row.route,
        machine: row.machine,
        person: row.person,
        assistant: row.assistant,
        language: row.language,
        channel: row.channel,
        address: { ...r.address },
      };
    });
    const next = this.cloneMemory();
    next.routes.set(route.route, cloneRoute(route));
    next.routeByAddress.set(lookup, route.route);
    this.applyMemory(next);
    return cloneRoute(route);
  }

  async removeRoute(machine: string, route: string): Promise<void> {
    const removed = await this.mutate(async (client) => {
      const result = await client.query<{ route: string; lookup: string }>(
        "DELETE FROM routes WHERE route = $1 AND machine = $2 RETURNING route, lookup",
        [route, machine],
      );
      const row = result.rows[0];
      if (!row) throw new StoreError("unknown_route");
      return row;
    });
    const next = this.cloneMemory();
    next.routes.delete(removed.route);
    if (next.routeByAddress.get(removed.lookup) === removed.route) {
      next.routeByAddress.delete(removed.lookup);
    }
    this.applyMemory(next);
  }

  routeAt(address: Address): Route | null {
    const lookup = this.addressLookup(address);
    const routeId = this.memory.routeByAddress.get(lookup);
    if (routeId === undefined) return null;
    const route = this.memory.routes.get(routeId);
    return route ? cloneRoute(route) : null;
  }

  get(route: string): Route | null {
    const found = this.memory.routes.get(route);
    return found ? cloneRoute(found) : null;
  }

  machineOf(route: string): string | null {
    return this.memory.routes.get(route)?.machine ?? null;
  }

  /** A new link for this person, which voids the one they had open on that channel. */
  async startLink(l: {
    machine: string;
    person: string;
    channel: string;
    language: string;
  }): Promise<{ link: string; code: string; expiresAt: number }> {
    const link = randomBytes(18).toString("base64url");
    const code = randomBytes(32).toString("base64url");
    const row = await this.mutate(async (client) => {
      await client.query("DELETE FROM link_codes WHERE machine = $1 AND person = $2 AND channel = $3", [
        l.machine,
        l.person,
        l.channel,
      ]);
      const result = await client.query<{ expires_at: Date }>(
        `INSERT INTO link_codes (link, code_hash, machine, person, channel, language, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + interval '10 minutes')
         RETURNING expires_at`,
        [link, hashOf(code), l.machine, l.person, l.channel, l.language],
      );
      return result.rows[0]!;
    }, false);
    return { link, code, expiresAt: row.expires_at.getTime() };
  }

  /** Bind the code to the first chat that opens it. The same chat may open it again; any other gets null. */
  async openLink(
    channel: string,
    code: string,
    chat: string,
  ): Promise<{ link: string; company: string; language: string } | null> {
    const lookup = this.chatLookup(channel, chat);
    const hash = hashOf(code);
    const result = await this.query<{ link: string; company: string; language: string }>(
      `UPDATE link_codes
       SET chat_lookup = $1, chat_seal = $2
       FROM machines
       WHERE machines.machine = link_codes.machine AND code_hash = $3 AND channel = $4 AND expires_at > now()
         AND (chat_lookup IS NULL OR chat_lookup = $1)
       RETURNING link, company, language`,
      [lookup, this.vault.seal(chat, ["link_codes", hash, "chat"]), hash, channel],
    );
    return result.rows[0] ?? null;
  }

  /** The link this chat has open, with the name it answered with, if it has. */
  async openedLink(
    channel: string,
    link: string,
    chat: string,
  ): Promise<{ machine: string; language: string; name: string | null } | null> {
    const result = await this.query<{ machine: string; language: string; name_seal: string | null }>(
      `SELECT machine, language, name_seal FROM link_codes
       WHERE link = $1 AND channel = $2 AND chat_lookup = $3 AND expires_at > now()`,
      [link, channel, this.chatLookup(channel, chat)],
    );
    const row = result.rows[0];
    if (!row) return null;
    const name = row.name_seal === null ? null : this.vault.unseal(row.name_seal, ["link_codes", link, "name"]);
    return { machine: row.machine, language: row.language, name };
  }

  /** Keep the name the chat answered with, and what a workspace granted, which waits here for its machine. */
  async answerLink(
    channel: string,
    link: string,
    chat: string,
    name: string,
    grant?: Record<string, string>,
  ): Promise<{ language: string } | null> {
    const result = await this.query<{ language: string }>(
      `UPDATE link_codes
       SET name_seal = $1, grant_seal = $5
       WHERE link = $2 AND channel = $3 AND chat_lookup = $4 AND expires_at > now()
       RETURNING language`,
      [
        this.vault.seal(name, ["link_codes", link, "name"]),
        link,
        channel,
        this.chatLookup(channel, chat),
        grant ? this.vault.seal(JSON.stringify(grant), ["link_codes", link, "grant"]) : null,
      ],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Bind the workspace a link was answered with and give what it granted, or null when the link has no grant. A
   * person's grant has no workspace and is only returned. The link stays until it is dropped or expires.
   */
  async finishWorkspace(machine: string, link: string): Promise<Record<string, string> | null> {
    const result = await this.query<{ channel: string; grant_seal: string | null }>(
      "SELECT channel, grant_seal FROM link_codes WHERE link = $1 AND machine = $2 AND expires_at > now()",
      [link, machine],
    );
    const row = result.rows[0];
    if (!row || row.grant_seal === null) return null;
    const opened = this.vault.unseal(row.grant_seal, ["link_codes", link, "grant"]);
    if (opened === null) throw new StoreError("invalid_link");
    const grant = JSON.parse(opened) as Record<string, string>;
    if (typeof grant.workspace === "string" && grant.workspace.length > 0) {
      await this.bindWorkspace({ channel: row.channel, workspace: grant.workspace, machine });
    }
    return grant;
  }

  async workspaceMachine(channel: string, workspace: string): Promise<string | null> {
    const result = await this.query<{ machine: string }>(
      "SELECT machine FROM workspaces WHERE channel = $1 AND lookup = $2",
      [channel, this.vault.lookup([workspace])],
    );
    return result.rows[0]?.machine ?? null;
  }

  /** The workspaces of one channel this machine holds, unsealed for calls that must ask the vendor about them. */
  async workspacesOf(machine: string, channel: string): Promise<string[]> {
    const result = await this.query<{ lookup: string; seal: string }>(
      "SELECT lookup, seal FROM workspaces WHERE channel = $1 AND machine = $2",
      [channel, machine],
    );
    const workspaces: string[] = [];
    for (const row of result.rows) {
      const workspace = this.vault.unseal(row.seal, ["workspaces", row.lookup]);
      if (workspace !== null) workspaces.push(workspace);
    }
    return workspaces;
  }

  /** Free a workspace this machine holds, and remove the routes in it. */
  async leaveWorkspace(machine: string, channel: string, workspace: string): Promise<void> {
    const removed = await this.mutate(async (client) => {
      const result = await client.query("DELETE FROM workspaces WHERE channel = $1 AND lookup = $2 AND machine = $3", [
        channel,
        this.vault.lookup([workspace]),
        machine,
      ]);
      if ((result.rowCount ?? 0) === 0) throw new StoreError("unknown_route");
      const inside = [...this.memory.routes.values()].filter(
        (route) => route.machine === machine && route.channel === channel && route.address.workspace === workspace,
      );
      await client.query("DELETE FROM routes WHERE route = ANY($1)", [inside.map((route) => route.route)]);
      return inside;
    });
    const next = this.cloneMemory();
    for (const route of removed) {
      next.routes.delete(route.route);
      next.routeByAddress.delete(this.addressLookup(route.address));
    }
    this.applyMemory(next);
  }

  async refuseLink(channel: string, link: string, chat: string): Promise<{ language: string } | null> {
    const result = await this.query<{ language: string }>(
      "DELETE FROM link_codes WHERE link = $1 AND channel = $2 AND chat_lookup = $3 RETURNING language",
      [link, channel, this.chatLookup(channel, chat)],
    );
    return result.rows[0] ?? null;
  }

  async linkState(
    machine: string,
    link: string,
  ): Promise<{ state: "waiting" | "opened" | "answered" | "gone"; name?: string }> {
    const result = await this.query<{ chat_lookup: string | null; name_seal: string | null }>(
      "SELECT chat_lookup, name_seal FROM link_codes WHERE link = $1 AND machine = $2 AND expires_at > now()",
      [link, machine],
    );
    const row = result.rows[0];
    if (!row) return { state: "gone" };
    if (row.name_seal !== null) {
      return { state: "answered", name: this.vault.unseal(row.name_seal, ["link_codes", link, "name"]) ?? "" };
    }
    return { state: row.chat_lookup === null ? "waiting" : "opened" };
  }

  /** Give the answered chat its route and spend the link. */
  async finishLink(machine: string, link: string): Promise<string> {
    const result = await this.query<{
      code_hash: string;
      person: string;
      language: string;
      channel: string;
      chat_seal: string;
    }>(
      `SELECT code_hash, person, language, channel, chat_seal FROM link_codes
       WHERE link = $1 AND machine = $2 AND name_seal IS NOT NULL AND expires_at > now()`,
      [link, machine],
    );
    const row = result.rows[0];
    const chat = row ? this.vault.unseal(row.chat_seal, ["link_codes", row.code_hash, "chat"]) : null;
    if (!row || chat === null) throw new StoreError("invalid_link");

    const here = [...this.memory.routes.values()].filter(
      (route) => route.machine === machine && route.channel === row.channel && route.address.chat === chat,
    );
    if (here.some((route) => route.person !== row.person)) throw new StoreError("taken");
    const route = await this.addBaseRoute(machine, row.person, row.language, row.channel, chat);
    await this.dropLink(machine, link);
    return route.route;
  }

  async dropLink(machine: string, link: string): Promise<void> {
    await this.query("DELETE FROM link_codes WHERE link = $1 AND machine = $2", [link, machine]);
  }

  /** The route a chat has outside its topics: the first machine takes the chat itself, any other a name of its own. */
  private async addBaseRoute(
    machine: string,
    person: string,
    language: string,
    channel: string,
    chat: string,
  ): Promise<Route> {
    const add = (topic: string): Promise<Route> =>
      this.addRoute({ machine, person, assistant: "", language, address: { channel, workspace: "", chat, topic } });
    try {
      return await add("");
    } catch (error) {
      if (!(error instanceof StoreError) || error.code !== "taken") throw error;
      return add(`${SECOND_MACHINE}${machine}`);
    }
  }

  /** Every route this machine has in the same chat. */
  chatRoutes(route: Route): Route[] {
    return [...this.memory.routes.values()]
      .filter(
        (other) =>
          other.machine === route.machine &&
          other.channel === route.channel &&
          other.address.workspace === route.address.workspace &&
          other.address.chat === route.address.chat,
      )
      .map(cloneRoute);
  }

  hasChat(channel: string, chat: string): boolean {
    for (const route of this.memory.routes.values()) {
      if (route.channel === channel && route.address.chat === chat) return true;
    }
    return false;
  }

  private chatLookup(channel: string, chat: string): string {
    return this.vault.lookup(["link", channel, chat]);
  }

  onRemoved(listener: (machine: string, keyId: string | null) => void): void {
    this.removedListeners.push(listener);
  }

  onChannelChanged(listener: (channel: string, credentials: ChannelCredentials | null) => void): void {
    this.channelListeners.push(listener);
  }

  channel(channel: string): ChannelCredentials | null {
    const found = this.memory.channels.get(channel);
    return found ? { ...found } : null;
  }

  async setChannel(channel: string, credentials: ChannelCredentials): Promise<void> {
    const value: ChannelCredentials = { ...credentials };
    const seal = this.vault.seal(JSON.stringify(value), ["channels", channel]);
    await this.mutate(async (client) => {
      await client.query(
        `INSERT INTO channels (channel, seal) VALUES ($1, $2)
         ON CONFLICT (channel) DO UPDATE SET seal = EXCLUDED.seal`,
        [channel, seal],
      );
    });
    const next = this.cloneMemory();
    next.channels.set(channel, value);
    this.applyMemory(next);
  }

  async dropChannel(channel: string): Promise<void> {
    await this.mutate(async (client) => {
      await client.query("DELETE FROM channels WHERE channel = $1", [channel]);
    });
    const next = this.cloneMemory();
    next.channels.delete(channel);
    this.applyMemory(next);
  }

  private addressLookup(address: Address): string {
    return this.vault.lookup([address.channel, address.workspace, address.chat, address.topic]);
  }

  private cloneMemory(): MemoryState {
    return {
      companies: new Map(this.memory.companies),
      keys: new Map(this.memory.keys),
      routes: new Map(this.memory.routes),
      routeByAddress: new Map(this.memory.routeByAddress),
      channels: new Map(this.memory.channels),
    };
  }

  private applyMemory(next: MemoryState): void {
    this.mutationVersion += 1;
    this.replaceMemory(next);
  }

  private replaceMemory(next: MemoryState): void {
    const removed: Array<[string, string | null]> = [];
    for (const machine of this.memory.companies.keys()) {
      if (!next.companies.has(machine)) removed.push([machine, null]);
    }
    for (const [keyId, entry] of this.memory.keys) {
      if (!next.keys.has(keyId) && next.companies.has(entry.machine)) {
        removed.push([entry.machine, keyId]);
      }
    }
    const changedChannels: Array<[string, ChannelCredentials | null]> = [];
    for (const [channel, previous] of this.memory.channels) {
      const following = next.channels.get(channel);
      if (following === undefined) changedChannels.push([channel, null]);
      else if (!sameCredentials(previous, following)) changedChannels.push([channel, following]);
    }
    for (const [channel, following] of next.channels) {
      if (!this.memory.channels.has(channel)) changedChannels.push([channel, following]);
    }
    this.memory = next;
    for (const [machine, keyId] of removed) {
      for (const listener of this.removedListeners) {
        try {
          listener(machine, keyId);
        } catch (error) {
          this.logSafe("relay store onRemoved listener failed", error);
        }
      }
    }
    for (const [channel, credentials] of changedChannels) {
      for (const listener of this.channelListeners) {
        try {
          listener(channel, credentials === null ? null : { ...credentials });
        } catch (error) {
          this.logSafe("relay store onChannelChanged listener failed", error);
        }
      }
    }
  }

  private logSafe(message: string, error: unknown): void {
    this.log.warn({ code: safeErrorCode(error) }, message);
  }

  private async query<T extends QueryResultRow>(sql: string, params: unknown[]): Promise<QueryResult<T>> {
    try {
      return await this.pool.query<T>(sql, params);
    } catch (error) {
      throw toStoreError(error);
    }
  }

  private async mutate<T>(run: (client: PoolClient) => Promise<T>, notify = true): Promise<T> {
    let client: PoolClient | undefined;
    let failed = false;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      const result = await run(client);
      if (notify) await client.query("SELECT pg_notify($1, '')", [NOTIFY_CHANNEL]);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      failed = true;
      throw toStoreError(error);
    } finally {
      if (client) client.release(failed);
    }
  }

  private async migrate(): Promise<void> {
    let client: PoolClient | undefined;
    let failed = false;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
      await client.query(
        `CREATE TABLE IF NOT EXISTS schema_version (
          version integer PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        )`,
      );
      const result = await client.query<{ version: number | null }>(
        "SELECT max(version) AS version FROM schema_version",
      );
      const current = Number(result.rows[0]?.version ?? 0);
      for (let index = current; index < MIGRATIONS.length; index += 1) {
        await client.query(MIGRATIONS[index]!);
        await client.query("INSERT INTO schema_version (version) VALUES ($1)", [index + 1]);
      }
      await client.query("COMMIT");
    } catch (error) {
      failed = true;
      throw toStoreError(error);
    } finally {
      if (client) client.release(failed);
    }
  }

  private async readSnapshot(): Promise<MemoryState> {
    let client: PoolClient | undefined;
    let failed = false;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const machineRows = await client.query<{ machine: string; company: string }>(
        "SELECT machine, company FROM machines",
      );
      const keyRows = await client.query<{ key_id: string; machine: string; public_key: string }>(
        "SELECT key_id, machine, public_key FROM machine_keys",
      );
      const routeRows = await client.query<RouteRow>(
        "SELECT route, machine, person, assistant, language, channel, lookup, seal FROM routes",
      );
      const channelRows = await client.query<{ channel: string; seal: string }>("SELECT channel, seal FROM channels");
      await client.query("COMMIT");

      const next = emptyMemory();
      for (const row of machineRows.rows) next.companies.set(row.machine, row.company);
      for (const row of keyRows.rows) {
        next.keys.set(row.key_id, { machine: row.machine, publicKey: createPublicKey(row.public_key) });
      }
      let unopened = 0;
      for (const row of routeRows.rows) {
        const address = this.openAddress(row);
        if (address === null) {
          unopened += 1;
          continue;
        }
        const route: Route = {
          route: row.route,
          machine: row.machine,
          person: row.person,
          assistant: row.assistant,
          language: row.language,
          channel: row.channel,
          address,
        };
        next.routes.set(route.route, route);
        next.routeByAddress.set(row.lookup, route.route);
      }
      if (unopened > 0) {
        this.log.error({ unopened, routes: routeRows.rows.length }, "relay store cannot open routes with its seal key");
      }
      let unopenedChannels = 0;
      for (const row of channelRows.rows) {
        const text = this.vault.unseal(row.seal, ["channels", row.channel]);
        if (text === null) {
          unopenedChannels += 1;
          continue;
        }
        try {
          const parsed: unknown = JSON.parse(text);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            unopenedChannels += 1;
            continue;
          }
          const credentials: ChannelCredentials = {};
          for (const [key, value] of Object.entries(parsed)) {
            if (typeof value === "string") credentials[key] = value;
          }
          next.channels.set(row.channel, credentials);
        } catch {
          unopenedChannels += 1;
        }
      }
      if (unopenedChannels > 0) {
        this.log.error(
          { unopened: unopenedChannels, channels: channelRows.rows.length },
          "relay store cannot open channels with its seal key",
        );
      }
      await client.query("DELETE FROM link_codes WHERE expires_at <= now()");
      return next;
    } catch (error) {
      failed = true;
      throw toStoreError(error);
    } finally {
      if (client) client.release(failed);
    }
  }

  private openAddress(row: RouteRow): Address | null {
    const text = this.vault.unseal(row.seal, ["routes", row.lookup]);
    if (text === null) return null;
    try {
      return parseAddress(JSON.parse(text));
    } catch {
      return null;
    }
  }

  private startTimers(): void {
    this.reloadTimer = setInterval(() => this.requestReload(), Math.max(1, this.reloadMs));
  }

  private requestReload(): void {
    if (this.stopped) return;
    if (this.reloadRunning) {
      this.reloadWanted = true;
      return;
    }
    this.reloadRunning = true;
    void this.runReload();
  }

  private async runReload(): Promise<void> {
    try {
      do {
        this.reloadWanted = false;
        const ok = await this.reloadOnce();
        if (!ok) break;
      } while (this.reloadWanted && !this.stopped);
    } finally {
      this.reloadRunning = false;
    }
  }

  private async reloadOnce(): Promise<boolean> {
    try {
      for (;;) {
        if (this.stopped) return false;
        const version = this.mutationVersion;
        const snapshot = await this.readSnapshot();
        if (this.stopped) return false;
        if (this.mutationVersion !== version) continue;
        this.replaceMemory(snapshot);
        return true;
      }
    } catch (error) {
      this.logSafe("relay store reload failed", error);
      return false;
    }
  }

  private async connectListenerOnce(): Promise<void> {
    if (this.stopped) throw new StoreError("unavailable");
    const client = new Client(this.clientConfig);
    client.on("error", (error) => {
      this.logSafe("relay store listener error", error);
      this.handleListenerEnd(client);
    });
    client.on("end", () => this.handleListenerEnd(client));
    client.on("notification", (message) => {
      if (message.channel === NOTIFY_CHANNEL) this.requestReload();
    });
    this.listener = client;
    try {
      await client.connect();
      if (this.stopped) throw new StoreError("unavailable");
      await client.query(`LISTEN ${NOTIFY_CHANNEL}`);
      this.listenerAttempt = 0;
    } catch (error) {
      if (this.listener === client) this.listener = undefined;
      client.removeAllListeners();
      client.on("error", () => {});
      await client.end().catch(() => {});
      throw error;
    }
  }

  private handleListenerEnd(client: Client): void {
    if (this.listener !== client) return;
    this.listener = undefined;
    client.removeAllListeners();
    client.on("error", () => {});
    void client.end().catch(() => {});
    if (!this.started || this.stopped) return;
    this.scheduleListenerReconnect();
  }

  private scheduleListenerReconnect(): void {
    if (this.stopped || this.listenerReconnectTimer) return;
    const delay = Math.min(MAX_RECONNECT_MS, MIN_RECONNECT_MS * 2 ** Math.min(this.listenerAttempt, 5));
    this.listenerAttempt += 1;
    this.listenerReconnectTimer = setTimeout(() => {
      this.listenerReconnectTimer = undefined;
      void this.reconnectListener();
    }, delay);
  }

  private async reconnectListener(): Promise<void> {
    if (this.stopped || this.listener) return;
    try {
      await this.connectListenerOnce();
      this.requestReload();
    } catch (error) {
      if (this.stopped) return;
      this.logSafe("relay store listener reconnect failed", error);
      this.scheduleListenerReconnect();
    }
  }

  private clearListenerReconnect(): void {
    if (this.listenerReconnectTimer) {
      clearTimeout(this.listenerReconnectTimer);
      this.listenerReconnectTimer = undefined;
    }
  }

  private async dropListener(): Promise<void> {
    const client = this.listener;
    this.listener = undefined;
    if (!client) return;
    client.removeAllListeners();
    client.on("error", () => {});
    try {
      await client.end();
    } catch {
      // The client is already closed.
    }
  }
}
