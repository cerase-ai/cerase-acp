// What the console may ask of the relay through the bridge, which holds the
// box's only connection to it: linking a person's chat or the company's
// workspace, and the topics of their assistants. Messages are not among them,
// they go through the adapters.
//
//   POST /internal/relay/op  { kind, args?, route? }
//     → 200 { result } · 400 · 409 { error: <the relay's code> } · 503 not_connected · 504 timeout
//
// A timeout does not call the operation back: a topic opened late is found by
// the next `topic.open` of the same assistant, and a code nobody reads expires.

import { RelayOpError } from "./client.js";

const KINDS = new Set([
  "link.start",
  "link.state",
  "link.finish",
  "link.drop",
  "topic.open",
  "topic.rename",
  "topic.close",
  "unlink",
  "route.add",
  "route.drop",
  "workspace.leave",
]);

const TIMEOUT_MS = 12_000;

export interface ConsoleRelay {
  connected(): boolean;
  op(route: string, kind: string, args: Record<string, unknown>): Promise<unknown>;
}

export async function consoleRelayOp(
  relay: ConsoleRelay | undefined,
  body: unknown,
  timeoutMs = TIMEOUT_MS,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { kind, route = "", args = {} } = (body ?? {}) as { kind?: unknown; route?: unknown; args?: unknown };
  const badArgs = typeof args !== "object" || args === null || Array.isArray(args);
  if (typeof kind !== "string" || !KINDS.has(kind) || typeof route !== "string" || badArgs) {
    return { status: 400, body: { error: "a known kind, a route and an object of args are required" } };
  }
  if (!relay?.connected()) return { status: 503, body: { error: "not_connected" } };

  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), timeoutMs);
  });
  try {
    const result = await Promise.race([relay.op(route, kind, args as Record<string, unknown>), late]);
    return result === "late" ? { status: 504, body: { error: "timeout" } } : { status: 200, body: { result } };
  } catch (err) {
    if (err instanceof RelayOpError) return { status: 409, body: { error: err.code } };
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
