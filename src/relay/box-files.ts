// The box's side of a file through the relay: a ticket asked on the relay's
// connection, then the bytes on a request to a copy.

import { RelayOpError } from "./client.js";

export interface FileLink {
  op(route: string, kind: string, args: Record<string, unknown>): Promise<unknown>;
  /** Where the connected copies take and give files. */
  fileUrls(): string[];
}

const TRANSFER_MS = 5 * 60_000;
const ATTEMPTS = 4;
const AGAIN_AFTER_MS = 1000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The bytes of a file the person sent, refused once they pass `maxBytes`. */
export async function downloadFile(link: FileLink, route: string, ref: string, maxBytes: number): Promise<Buffer> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await present(link, route, "file.get", { file_ref: ref }, { method: "GET" });
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > maxBytes) throw new RelayOpError("too_large");
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    } catch (err) {
      // Reading twice changes nothing, so a relay that restarted half way is asked again.
      const worth = !(err instanceof RelayOpError) || err.code === "busy";
      if (!worth || attempt === ATTEMPTS) throw err;
      await pause(AGAIN_AFTER_MS);
    }
  }
}

/**
 * Send a file and answer the message's reference. Only a refusal is sent
 * again: a request that broke may have reached the person.
 */
export async function uploadFile(
  link: FileLink,
  route: string,
  file: { name: string; bytes: Buffer; caption?: string },
): Promise<string | undefined> {
  const args = {
    name: file.name.slice(0, 255),
    size: file.bytes.length,
    ...(file.caption ? { caption: file.caption } : {}),
  };
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await present(link, route, "file.send", args, { method: "POST", body: file.bytes });
      const { message_refs: refs } = (await response.json()) as { message_refs?: unknown };
      const ref = Array.isArray(refs) ? refs[0] : undefined;
      return typeof ref === "string" ? ref : undefined;
    } catch (err) {
      const again = err instanceof RelayOpError && ["busy", "rate_limited"].includes(err.code);
      if (!again || attempt === ATTEMPTS) throw err;
      await pause(Math.min(err.retryAfterMs ?? AGAIN_AFTER_MS, 60_000));
    }
  }
}

async function present(
  link: FileLink,
  route: string,
  kind: string,
  args: Record<string, unknown>,
  init: { method: string; body?: Buffer },
): Promise<Response> {
  const { ticket } = (await link.op(route, kind, args)) as { ticket: string };
  const url = link.fileUrls()[0];
  if (url === undefined) throw new RelayOpError("busy");
  const response = await fetch(url, {
    method: init.method,
    ...(init.body ? { body: init.body as Uint8Array<ArrayBuffer> } : {}),
    headers: { authorization: `Bearer ${ticket}` },
    signal: AbortSignal.timeout(TRANSFER_MS),
  });
  if (response.ok) return response;
  const refusal = (await response.json().catch(() => ({}))) as { error?: unknown; retry_after_ms?: unknown };
  throw new RelayOpError(
    typeof refusal.error === "string" ? refusal.error : "vendor_unavailable",
    typeof refusal.retry_after_ms === "number" ? refusal.retry_after_ms : undefined,
  );
}
