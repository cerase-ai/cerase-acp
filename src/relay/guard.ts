// The guard between the relay and the channel apis: a machine acts only on
// its own routes, only with refs sealed for that machine and route, and the
// answer carries refs instead of the vendor's ids.

import { actsForTheMachine } from "./protocol.js";
import { type RelayVendor, VendorError } from "./server.js";
import { type Address, type Route, type RouteStore, StoreError } from "./store.js";
import { downloadTicket, uploadTicket } from "./tickets.js";
import type { Vault } from "./vault.js";

export interface ApiResult {
  result: Record<string, unknown>;
  messages?: string[];
  files?: string[];
}

export interface ChannelApi {
  perform(
    r: { address: Address; kind: string; args: Record<string, unknown> },
    signal: AbortSignal,
  ): Promise<ApiResult>;
}

const FORBIDDEN_KEYS = new Set([
  "chat",
  "chat_id",
  "topic",
  "message_thread_id",
  "workspace",
  "channel",
  "message_id",
  "file_id",
  "webhook",
]);

function hasForbiddenKey(value: unknown, seen: Set<object>): boolean {
  if (Array.isArray(value)) {
    if (seen.has(value)) return false;
    seen.add(value);
    for (const item of value) {
      if (hasForbiddenKey(item, seen)) return true;
    }
    return false;
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return false;
    seen.add(value);
    for (const [key, nested] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) return true;
      if (hasForbiddenKey(nested, seen)) return true;
    }
  }
  return false;
}

function openRef(
  vault: Vault,
  args: Record<string, unknown>,
  refKey: "message_ref" | "file_ref",
  refKind: "message" | "file",
  route: Route,
): void {
  if (!Object.hasOwn(args, refKey)) return;
  const sealed = args[refKey];
  delete args[refKey];
  if (typeof sealed !== "string") throw new VendorError("ref_refused");
  const opened = vault.unseal(sealed, [refKind, route.machine, route.route]);
  if (opened === null) throw new VendorError("ref_refused");
  args[refKind] = opened;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The value with every vendor id replaced by its ref, in one pass, so an id is never looked for inside a ref. */
function replaceVendorIds(value: unknown, refs: Map<string, string>): unknown {
  const ids = [...refs.keys()].filter((id) => id.length > 0).sort((a, b) => b.length - a.length);
  if (ids.length === 0) return value;
  const anyId = new RegExp(ids.map(escapeRegExp).join("|"), "g");
  const inText = (text: string): string => text.replace(anyId, (id) => refs.get(id)!);
  const visit = (item: unknown): unknown => {
    if (typeof item === "string") return inText(item);
    if (typeof item === "number" || typeof item === "bigint") return refs.get(String(item)) ?? item;
    if (Array.isArray(item)) return item.map(visit);
    if (typeof item === "object" && item !== null) {
      return Object.fromEntries(Object.entries(item).map(([key, nested]) => [inText(key), visit(nested)]));
    }
    return item;
  };
  return visit(value);
}

function onlyString(args: Record<string, unknown>, key: string, max: number): string {
  const value = args[key];
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw new VendorError("invalid");
  return value;
}

/** The operations that make and remove routes, which a vendor's api never sees. */
async function routeOperation(
  store: RouteStore,
  api: ChannelApi,
  route: Route,
  kind: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown> | null> {
  try {
    if (kind === "topic.open") {
      const assistant = onlyString(args, "assistant", 128);
      const name = onlyString(args, "name", 128);
      const open = store.chatRoutes(route).find((other) => other.assistant === assistant);
      if (open) return { route: open.route };
      const { result } = await api.perform({ address: route.address, kind, args: { name } }, signal);
      const added = await store.addRoute({
        machine: route.machine,
        person: route.person,
        assistant,
        language: route.language,
        address: { ...route.address, topic: String(result.thread) },
      });
      return { route: added.route };
    }
    if (kind === "topic.close") {
      if (route.assistant === "") throw new VendorError("invalid");
      try {
        await api.perform({ address: route.address, kind, args: {} }, signal);
      } catch (error) {
        // The person deleted the topic, or blocked the bot: there is nothing left to close.
        if (!(error instanceof VendorError) || !["topic_gone", "blocked"].includes(error.code)) throw error;
      }
      await store.removeRoute(route.machine, route.route);
      return {};
    }
    if (kind === "unlink") {
      for (const other of store.chatRoutes(route)) await store.removeRoute(other.machine, other.route);
      return {};
    }
    return null;
  } catch (error) {
    if (error instanceof StoreError) throw new VendorError(error.code);
    throw error;
  }
}

export function guardedVendor(o: {
  store: RouteStore;
  vault: Vault;
  apis: Record<string, ChannelApi>;
  link?: (request: { machine: string; kind: string; args: Record<string, unknown> }) => Promise<unknown>;
}): RelayVendor {
  return {
    async perform(request, signal): Promise<unknown> {
      if (actsForTheMachine(request.kind)) {
        if (!o.link) throw new VendorError("unknown_kind");
        return o.link(request);
      }
      const route = o.store.get(request.route);
      if (!route || route.machine !== request.machine) {
        throw new VendorError("route_refused");
      }
      const api = Object.hasOwn(o.apis, route.channel) ? o.apis[route.channel] : undefined;
      if (!api) throw new VendorError("unknown_channel");
      if (hasForbiddenKey(request.args, new Set())) throw new VendorError("invalid");
      // The api reads `message` and `file` as opened refs, so a machine never names them itself.
      if (Object.hasOwn(request.args, "message") || Object.hasOwn(request.args, "file")) {
        throw new VendorError("invalid");
      }

      const done = await routeOperation(o.store, api, route, request.kind, request.args, signal);
      if (done !== null) return done;

      if (request.kind === "file.send") return { ticket: uploadTicket(o.vault, route, request.args) };

      const args: Record<string, unknown> = { ...request.args };
      openRef(o.vault, args, "message_ref", "message", route);
      openRef(o.vault, args, "file_ref", "file", route);

      const response = await api.perform({ address: route.address, kind: request.kind, args }, signal);
      if (request.kind === "file.get") {
        return { ticket: downloadTicket(o.vault, route, String(response.result.path)) };
      }
      const messages = response.messages ?? [];
      const files = response.files ?? [];
      const messageRefs = messages.map((id) => o.vault.seal(id, ["message", route.machine, route.route]));
      const fileRefs = files.map((id) => o.vault.seal(id, ["file", route.machine, route.route]));

      const idToRef = new Map<string, string>();
      messages.forEach((id, index) => {
        if (!idToRef.has(id)) idToRef.set(id, messageRefs[index]!);
      });
      files.forEach((id, index) => {
        if (!idToRef.has(id)) idToRef.set(id, fileRefs[index]!);
      });

      const cleaned = replaceVendorIds(response.result, idToRef) as Record<string, unknown>;
      return {
        ...cleaned,
        message_refs: messageRefs,
        file_refs: fileRefs,
      };
    },
  };
}

export function eventRefs(o: { vault: Vault; route: Route }): {
  message(id: string): string;
  file(id: string): string;
} {
  return {
    message(id: string): string {
      return o.vault.seal(id, ["message", o.route.machine, o.route.route]);
    },
    file(id: string): string {
      return o.vault.seal(id, ["file", o.route.machine, o.route.route]);
    },
  };
}
