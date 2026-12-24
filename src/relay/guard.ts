// The guard between the relay and the channel apis: a machine acts only on
// its own routes, only with refs sealed for that machine and route, and the
// answer carries refs instead of the vendor's ids.

import { type RelayVendor, VendorError } from "./server.js";
import type { Address, Route, RouteStore } from "./store.js";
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

export function guardedVendor(o: { store: RouteStore; vault: Vault; apis: Record<string, ChannelApi> }): RelayVendor {
  return {
    async perform(request, signal): Promise<unknown> {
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

      const args: Record<string, unknown> = { ...request.args };
      openRef(o.vault, args, "message_ref", "message", route);
      openRef(o.vault, args, "file_ref", "file", route);

      const response = await api.perform({ address: route.address, kind: request.kind, args }, signal);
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
