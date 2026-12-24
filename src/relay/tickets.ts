// The ticket for one file: what the relay checked on the box's connection,
// sealed, so either copy can move the bytes on another request.

import { VendorError } from "./server.js";
import type { Route } from "./store.js";
import type { Vault } from "./vault.js";

/** What the Bot API gives and takes at most. */
export const DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024;
export const UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024;

const TICKET_MS = 5 * 60_000;
const MAX_CAPTION = 1024;
const MAX_NAME = 255;

export type Transfer = { until: number; machine: string; route: string } & (
  | { kind: "download"; path: string }
  | { kind: "upload"; name: string; size: number; caption?: string }
);

const CONTEXT = ["transfer"];

/** The ticket for a file Telegram holds. */
export function downloadTicket(vault: Vault, route: Route, path: string): string {
  return ticket(vault, { kind: "download", path, ...holder(route) });
}

/** The ticket for a file the box will send, or a refusal of what it asks. */
export function uploadTicket(vault: Vault, route: Route, args: Record<string, unknown>): string {
  const { name, size, caption } = args;
  if (Object.keys(args).some((key) => !["name", "size", "caption"].includes(key))) throw new VendorError("invalid");
  if (typeof name !== "string" || name.length < 1 || name.length > MAX_NAME) throw new VendorError("invalid");
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1) throw new VendorError("invalid");
  if (caption !== undefined && (typeof caption !== "string" || caption.length > MAX_CAPTION)) {
    throw new VendorError("invalid");
  }
  if (size > UPLOAD_LIMIT_BYTES) throw new VendorError("too_large");
  return ticket(vault, { kind: "upload", name, size, ...(caption ? { caption } : {}), ...holder(route) });
}

const holder = (route: Route) => ({ until: Date.now() + TICKET_MS, machine: route.machine, route: route.route });

const ticket = (vault: Vault, transfer: Transfer): string => vault.seal(JSON.stringify(transfer), CONTEXT);

/** What a ticket says, or null when this relay did not seal it or its time is over. */
export function openTicket(vault: Vault, text: string): Transfer | null {
  const opened = vault.unseal(text, CONTEXT);
  if (opened === null) return null;
  const transfer = JSON.parse(opened) as Transfer;
  return transfer.until < Date.now() ? null : transfer;
}
