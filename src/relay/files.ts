// File bytes between a box and Telegram, on a request of their own beside the
// box's connection. The box asks for a ticket on the connection, where its
// machine and route are checked, and presents it here to either copy: the copy
// joins the two requests and never holds the file.

import { randomBytes } from "node:crypto";
import { type ClientRequest, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream/promises";
import type { Logger } from "pino";
import { VendorError } from "./server.js";
import type { Address, RouteStore } from "./store.js";
import { DEFAULT_BASE_URL, readTelegramAnswer, threadOf } from "./telegram.js";
import { DOWNLOAD_LIMIT_BYTES, openTicket, type Transfer } from "./tickets.js";
import type { Vault } from "./vault.js";

const IDLE_MS = 30_000;
const MAX_OPEN = 32;
const MAX_OPEN_PER_MACHINE = 4;
const MAX_ANSWER_BYTES = 256 * 1024;

const STATUS: Record<string, number> = {
  invalid: 400,
  ticket_refused: 401,
  too_large: 413,
  rate_limited: 429,
  busy: 503,
};

export interface FileTransfers {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

export function fileTransfers(o: {
  vault: Vault;
  store: Pick<RouteStore, "get">;
  token: () => string | null;
  baseUrl?: string;
  log: Logger;
}): FileTransfers {
  const baseUrl = (o.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const open = new Map<string, number>();

  function admitted(req: IncomingMessage): { transfer: Transfer; address: Address } {
    const header = req.headers.authorization ?? "";
    const transfer = header.startsWith("Bearer ") ? openTicket(o.vault, header.slice(7)) : null;
    const route = transfer === null ? null : o.store.get(transfer.route);
    if (
      transfer === null ||
      !route ||
      route.machine !== transfer.machine ||
      req.method !== (transfer.kind === "download" ? "GET" : "POST")
    ) {
      throw new VendorError("ticket_refused");
    }
    return { transfer, address: route.address };
  }

  function call(path: string, options: { method: string; headers?: Record<string, string | number> }): ClientRequest {
    const url = `${baseUrl}${path}`;
    const vendor = (url.startsWith("https:") ? httpsRequest : httpRequest)(url, options);
    vendor.setTimeout(IDLE_MS, () => vendor.destroy(new Error("telegram stopped answering")));
    return vendor;
  }

  /** The vendor's answer; a request that failed before one is the vendor being away. */
  function answerOf(vendor: ClientRequest): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      vendor.once("response", resolve);
      vendor.on("error", () => reject(new VendorError("vendor_unavailable")));
    });
  }

  async function download(token: string, path: string, res: ServerResponse): Promise<void> {
    const vendor = call(`/file/bot${token}/${path.split("/").map(encodeURIComponent).join("/")}`, { method: "GET" });
    const answered = answerOf(vendor);
    res.once("close", () => vendor.destroy());
    vendor.end();
    const answer = await answered;
    const length = Number(answer.headers["content-length"]);
    if (answer.statusCode !== 200) {
      vendor.destroy();
      throw new VendorError(answer.statusCode === 404 ? "file_gone" : "vendor_unavailable");
    }
    if (length > DOWNLOAD_LIMIT_BYTES) {
      vendor.destroy();
      throw new VendorError("too_large");
    }
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      ...(Number.isInteger(length) ? { "content-length": length } : {}),
    });
    await pipeline(answer, res);
  }

  async function upload(
    token: string,
    file: Extract<Transfer, { kind: "upload" }>,
    address: Address,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<string | undefined> {
    if (Number(req.headers["content-length"]) !== file.size) throw new VendorError("invalid");
    const boundary = `cerase-${randomBytes(16).toString("hex")}`;
    const fields = {
      chat_id: address.chat,
      ...threadOf(address),
      ...(file.caption ? { caption: file.caption } : {}),
    };
    const before = Buffer.from(
      Object.entries(fields)
        .map(
          ([key, value]) =>
            `--${boundary}\r\ncontent-disposition: form-data; name="${key}"\r\n` +
            `content-type: text/plain; charset=utf-8\r\n\r\n${value}\r\n`,
        )
        .join("") +
        `--${boundary}\r\ncontent-disposition: form-data; name="document"; filename="${headerSafe(file.name)}"\r\n` +
        `content-type: application/octet-stream\r\n\r\n`,
    );
    const after = Buffer.from(`\r\n--${boundary}--\r\n`);
    const vendor = call(`/bot${token}/sendDocument`, {
      method: "POST",
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "content-length": before.length + file.size + after.length,
      },
    });
    const answered = answerOf(vendor);
    // A box that goes away leaves Telegram a request without its end, which sends nothing.
    res.once("close", () => vendor.destroy());
    const written = pipeline(async function* () {
      yield before;
      yield* req;
      yield after;
    }, vendor);
    // Telegram may answer a refusal before it has read the file, and the writing then fails.
    written.catch(() => {});
    const answer = await answered;
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of answer) {
        size += (chunk as Buffer).length;
        if (size > MAX_ANSWER_BYTES) throw new Error("answer too large");
        chunks.push(chunk as Buffer);
      }
    } catch {
      throw new VendorError("vendor_unavailable");
    }
    const { messages } = readTelegramAnswer("send", answer.statusCode ?? 0, Buffer.concat(chunks).toString("utf8"));
    return messages?.[0];
  }

  async function run(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { transfer, address } = admitted(req);
    const token = o.token();
    if (token === null) throw new VendorError("not_configured");
    const mine = open.get(transfer.machine) ?? 0;
    const all = [...open.values()].reduce((sum, count) => sum + count, 0);
    if (mine >= MAX_OPEN_PER_MACHINE || all >= MAX_OPEN) throw new VendorError("busy");
    open.set(transfer.machine, mine + 1);
    try {
      if (transfer.kind === "download") {
        await download(token, transfer.path, res);
        return;
      }
      const message = await upload(token, transfer, address, req, res);
      const ref =
        message === undefined ? undefined : o.vault.seal(message, ["message", transfer.machine, transfer.route]);
      answer(res, 200, { message_refs: ref === undefined ? [] : [ref] });
    } finally {
      const left = open.get(transfer.machine)! - 1;
      if (left === 0) open.delete(transfer.machine);
      else open.set(transfer.machine, left);
    }
  }

  return {
    async handle(req, res) {
      try {
        await run(req, res);
      } catch (error) {
        const refusal = error instanceof VendorError ? error : null;
        if (refusal === null && !res.destroyed) o.log.warn("a file transfer stopped before its end");
        if (res.headersSent) {
          res.destroy();
          return;
        }
        // The rest of a refused upload is not read.
        if (!req.complete) res.setHeader("connection", "close");
        answer(res, refusal ? (STATUS[refusal.code] ?? 502) : 502, {
          error: refusal?.code ?? "vendor_unavailable",
          ...(refusal?.retryAfterMs === undefined ? {} : { retry_after_ms: refusal.retryAfterMs }),
        });
      }
    },
  };
}

function answer(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed) return;
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": body.length });
  res.end(body);
}

/** A name that cannot end its header or start another. */
function headerSafe(name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes
  return name.replace(/["\\\u0000-\u001f\u007f]/g, "_");
}
