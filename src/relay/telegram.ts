// Telegram channel api and webhook for the relay: posts JSON to the Bot API,
// turns updates into routed events and warns when the box is unreachable.

import { createHash, timingSafeEqual } from "node:crypto";
import type { Logger } from "pino";
import { makeLogger } from "../logger.js";
import { type ApiResult, type ChannelApi, eventRefs } from "./guard.js";
import type { EventFrame } from "./protocol.js";
import { type DeliveryResult, VendorError } from "./server.js";
import { type Address, type Route, SECOND_MACHINE } from "./store.js";
import type { Vault } from "./vault.js";

export const DEFAULT_BASE_URL = "https://api.telegram.org";
const MAX_TEXT_UNITS = 4096;
const MAX_TOPIC_NAME = 128;
const TOPIC_METHODS: Record<string, string> = {
  "topic.open": "createForumTopic",
  "topic.rename": "editForumTopic",
  "topic.close": "deleteForumTopic",
};
const UNREACHABLE_WINDOW_MS = 120_000;
const NOTICE_INTERVAL_MS = 10 * 60 * 1000;
const ITALIAN_NOTICE =
  "Il tuo assistente in questo momento non è raggiungibile. Riscrivigli più tardi: questo messaggio non è stato consegnato.";
const ENGLISH_NOTICE =
  "Your assistant can't be reached right now. Please write again later: this message was not delivered.";

const SEND_KEYS = ["text", "html", "silent", "buttons"] as const;
const EDIT_KEYS = ["message", "text", "html", "buttons"] as const;
const DELETE_KEYS = ["message"] as const;
const TYPING_KEYS: readonly string[] = [];

type Args = Record<string, unknown>;

interface Button {
  text: string;
  url: string;
}

interface BuiltCall {
  method: string;
  body: Record<string, unknown>;
}

interface EventFile {
  file_ref: string;
  kind: string;
  name?: string;
  mime?: string;
  size?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(): never {
  throw new VendorError("invalid");
}

function onlyKeys(args: Args, allowed: readonly string[]): boolean {
  return Object.keys(args).every((key) => allowed.includes(key));
}

function validString(value: unknown): string {
  if (typeof value !== "string") invalid();
  return value;
}

function validText(value: unknown): string {
  if (typeof value !== "string") invalid();
  if (value.length < 1 || value.length > MAX_TEXT_UNITS) invalid();
  return value;
}

function optionalBoolean(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") invalid();
  return value;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function validButtons(value: unknown): Button[] {
  if (!Array.isArray(value)) invalid();
  const buttons: Button[] = [];
  for (const item of value) {
    if (!isRecord(item)) invalid();
    if (Object.keys(item).some((key) => key !== "text" && key !== "url")) invalid();
    if (typeof item.text !== "string" || typeof item.url !== "string") invalid();
    if (!isHttpsUrl(item.url)) invalid();
    buttons.push({ text: item.text, url: item.url });
  }
  return buttons;
}

function replyMarkup(buttons: Button[]): Record<string, unknown> {
  return { inline_keyboard: buttons.map((button) => [{ text: button.text, url: button.url }]) };
}

/** Outside a topic the chat itself is written to, also by a second machine whose base route has a name of its own. */
export function threadOf(address: Address): { message_thread_id?: number } {
  return address.topic === "" || address.topic.startsWith(SECOND_MACHINE)
    ? {}
    : { message_thread_id: Number(address.topic) };
}

function buildTopic(address: Address, kind: string, args: Args): BuiltCall {
  if (!onlyKeys(args, kind === "topic.close" ? [] : ["name"])) invalid();
  const body: Record<string, unknown> = { chat_id: address.chat };
  if (kind !== "topic.open") {
    const thread = threadOf(address);
    if (thread.message_thread_id === undefined) invalid();
    Object.assign(body, thread);
  }
  if (kind !== "topic.close") {
    const name = validString(args.name);
    if (name.length < 1 || name.length > MAX_TOPIC_NAME) invalid();
    body.name = name;
  }
  return { method: TOPIC_METHODS[kind]!, body };
}

function buildSend(address: Address, args: Args): BuiltCall {
  if (!onlyKeys(args, SEND_KEYS)) invalid();
  const text = validText(args.text);
  const html = optionalBoolean(args.html);
  const silent = optionalBoolean(args.silent);
  const buttons = args.buttons === undefined ? undefined : validButtons(args.buttons);
  const body: Record<string, unknown> = { chat_id: address.chat };
  Object.assign(body, threadOf(address));
  body.text = text;
  if (html) body.parse_mode = "HTML";
  if (silent) body.disable_notification = true;
  body.link_preview_options = { is_disabled: true };
  if (buttons !== undefined) body.reply_markup = replyMarkup(buttons);
  return { method: "sendMessage", body };
}

function buildEdit(address: Address, args: Args): BuiltCall {
  if (!onlyKeys(args, EDIT_KEYS)) invalid();
  const message = validString(args.message);
  const text = validText(args.text);
  const html = optionalBoolean(args.html);
  const buttons = args.buttons === undefined ? undefined : validButtons(args.buttons);
  const body: Record<string, unknown> = {
    chat_id: address.chat,
    message_id: Number(message),
    text,
  };
  if (html) body.parse_mode = "HTML";
  body.link_preview_options = { is_disabled: true };
  if (buttons !== undefined) body.reply_markup = replyMarkup(buttons);
  return { method: "editMessageText", body };
}

function buildDelete(address: Address, args: Args): BuiltCall {
  if (!onlyKeys(args, DELETE_KEYS)) invalid();
  const message = validString(args.message);
  return {
    method: "deleteMessage",
    body: { chat_id: address.chat, message_id: Number(message) },
  };
}

function buildTyping(address: Address, args: Args): BuiltCall {
  if (!onlyKeys(args, TYPING_KEYS)) invalid();
  const body: Record<string, unknown> = { chat_id: address.chat };
  Object.assign(body, threadOf(address));
  body.action = "typing";
  return { method: "sendChatAction", body };
}

function buildGetFile(args: Args): BuiltCall {
  if (!onlyKeys(args, ["file"])) invalid();
  return { method: "getFile", body: { file_id: validString(args.file) } };
}

function buildCall(kind: string, address: Address, args: Args): BuiltCall {
  switch (kind) {
    case "send":
      return buildSend(address, args);
    case "edit":
      return buildEdit(address, args);
    case "delete":
      return buildDelete(address, args);
    case "typing":
      return buildTyping(address, args);
    case "file.get":
      return buildGetFile(args);
    case "topic.open":
    case "topic.rename":
    case "topic.close":
      return buildTopic(address, kind, args);
    default:
      throw new VendorError("unknown_kind");
  }
}

/** What a Bot API answer means: a result without Telegram's own data, or a refusal. */
export function readTelegramAnswer(kind: string, status: number, raw: string): ApiResult {
  let parsed: unknown;
  let isJson = false;
  try {
    parsed = JSON.parse(raw);
    isJson = true;
  } catch {
    parsed = undefined;
  }

  if (isJson && isRecord(parsed) && parsed.ok === true) {
    if (kind === "send") {
      // Telegram answers with the chat and its names; the machine gets the message's id alone.
      const id = isRecord(parsed.result) ? parsed.result.message_id : undefined;
      if (typeof id !== "number") return { result: {} };
      return { result: { message_id: id }, messages: [String(id)] };
    }
    if (kind === "topic.open") {
      const thread = isRecord(parsed.result) ? parsed.result.message_thread_id : undefined;
      if (typeof thread !== "number") throw new VendorError("vendor_unavailable");
      return { result: { thread } };
    }
    if (kind === "file.get") {
      const path = isRecord(parsed.result) ? parsed.result.file_path : undefined;
      if (typeof path !== "string") throw new VendorError("vendor_unavailable");
      return { result: { path } };
    }
    return { result: {} };
  }

  let code = status;
  let description = "";
  let parameters: Record<string, unknown> | undefined;
  if (isJson && isRecord(parsed)) {
    if (typeof parsed.error_code === "number") code = parsed.error_code;
    if (typeof parsed.description === "string") description = parsed.description;
    if (isRecord(parsed.parameters)) parameters = parsed.parameters;
  }

  if (code === 429) {
    const seconds = parameters?.retry_after;
    const retryAfterMs = typeof seconds === "number" && Number.isFinite(seconds) ? seconds * 1000 : 1000;
    throw new VendorError("rate_limited", { retryAfterMs, scope: "chat" });
  }
  if (code === 400) {
    if (kind === "edit" && /message is not modified/i.test(description)) {
      return { result: {} };
    }
    if (kind === "file.get" && /too big/i.test(description)) throw new VendorError("too_large");
    if (/button|url/i.test(description)) throw new VendorError("button_refused");
    if (/message to (edit|delete) not found|message can't be (edited|deleted)/i.test(description)) {
      throw new VendorError("message_gone");
    }
    if (/message thread not found|topic/i.test(description)) throw new VendorError("topic_gone");
    throw new VendorError("refused");
  }
  if (code === 403) throw new VendorError("blocked");
  if (code === 401 || code === 404) throw new VendorError("not_configured");
  if (code === 413) throw new VendorError("too_large");
  if (code >= 400 && code < 500) throw new VendorError("refused");
  throw new VendorError("vendor_unavailable");
}

export function telegramApi(o: { token: () => string | null; fetch?: typeof fetch; baseUrl?: string }): ChannelApi {
  const doFetch = o.fetch ?? fetch;
  const baseUrl = (o.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");

  return {
    async perform(request, signal): Promise<ApiResult> {
      const call = buildCall(request.kind, request.address, request.args);
      const token = o.token();
      if (token === null) throw new VendorError("not_configured");

      let status = 0;
      let raw = "";
      try {
        const response = await doFetch(`${baseUrl}/bot${token}/${call.method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(call.body),
          signal,
        });
        status = response.status;
        raw = await response.text();
      } catch {
        throw new VendorError("vendor_unavailable");
      }

      return readTelegramAnswer(request.kind, status, raw);
    },
  };
}

export interface TelegramAdmin {
  me(): Promise<{ username: string; topics: boolean }>;
  call(method: string, body: Record<string, unknown>): Promise<unknown>;
  /** Whether the bot now has topics in private chats. False when Telegram refuses. */
  enableTopics(): Promise<boolean>;
  setWebhook(url: string, secret: string): Promise<void>;
  deleteWebhook(): Promise<void>;
}

export function telegramAdmin(o: { token: string; fetch?: typeof fetch; baseUrl?: string }): TelegramAdmin {
  const doFetch = o.fetch ?? fetch;
  const baseUrl = (o.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");

  async function call(method: string, body: Record<string, unknown>): Promise<unknown> {
    let status = 0;
    let raw = "";
    try {
      const response = await doFetch(`${baseUrl}/bot${o.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      status = response.status;
      raw = await response.text();
    } catch {
      throw new VendorError("vendor_unavailable");
    }
    if (status === 401 || status === 404) throw new VendorError("refused");
    if (status === 400 || status === 403) throw new VendorError("rejected");
    if (status < 200 || status >= 300) throw new VendorError("vendor_unavailable");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new VendorError("vendor_unavailable");
    }
    if (!isRecord(parsed) || parsed.ok !== true) throw new VendorError("vendor_unavailable");
    return parsed.result;
  }

  return {
    call,
    async me(): Promise<{ username: string; topics: boolean }> {
      const result = await call("getMe", {});
      if (!isRecord(result) || typeof result.username !== "string" || result.username.length === 0) {
        throw new VendorError("vendor_unavailable");
      }
      return { username: result.username, topics: result.has_topics_enabled === true };
    },
    async enableTopics(): Promise<boolean> {
      try {
        await call("setMySettings", {
          has_topics_enabled: true,
          allows_users_to_create_topics: false,
          can_join_groups: false,
        });
        return true;
      } catch (error) {
        if (error instanceof VendorError && error.code !== "vendor_unavailable") return false;
        throw error;
      }
    },
    async setWebhook(url: string, secret: string): Promise<void> {
      await call("setWebhook", {
        url,
        secret_token: secret,
        max_connections: 100,
        allowed_updates: ["message", "callback_query"],
      });
    },
    async deleteWebhook(): Promise<void> {
      await call("deleteWebhook", {});
    },
  };
}

export function secretMatches(expected: string | null, provided: string | undefined): boolean {
  if (expected === null || expected.length === 0 || provided === undefined) return false;
  const left = createHash("sha256").update(expected, "utf8").digest();
  const right = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(left, right);
}

function noticeText(language: string): string {
  return language.toLowerCase().startsWith("it") ? ITALIAN_NOTICE : ENGLISH_NOTICE;
}

function addFile(files: EventFile[], refs: { file(id: string): string }, kind: string, value: unknown): void {
  if (!isRecord(value) || typeof value.file_id !== "string") return;
  const entry: EventFile = { file_ref: refs.file(value.file_id), kind };
  if (typeof value.file_name === "string") entry.name = value.file_name;
  if (typeof value.mime_type === "string") entry.mime = value.mime_type;
  if (typeof value.file_size === "number") entry.size = value.file_size;
  files.push(entry);
}

function addPhoto(files: EventFile[], refs: { file(id: string): string }, value: unknown): void {
  if (!Array.isArray(value)) return;
  let best: Record<string, unknown> | undefined;
  let bestSize = Number.NEGATIVE_INFINITY;
  for (const item of value) {
    if (!isRecord(item) || typeof item.file_id !== "string") continue;
    const size = typeof item.file_size === "number" ? item.file_size : Number.NEGATIVE_INFINITY;
    if (size >= bestSize) {
      best = item;
      bestSize = size;
    }
  }
  if (best) addFile(files, refs, "photo", best);
}

function extractFiles(message: Record<string, unknown>, refs: { file(id: string): string }): EventFile[] {
  const files: EventFile[] = [];
  const animation =
    isRecord(message.animation) && typeof message.animation.file_id === "string" ? message.animation : null;
  const document = isRecord(message.document) ? message.document : null;
  const documentIsAnimation =
    animation !== null &&
    document !== null &&
    (document.file_id === animation.file_id ||
      (typeof document.file_unique_id === "string" && document.file_unique_id === animation.file_unique_id));
  if (!documentIsAnimation) addFile(files, refs, "document", message.document);
  addFile(files, refs, "voice", message.voice);
  addFile(files, refs, "audio", message.audio);
  addFile(files, refs, "video", message.video);
  addPhoto(files, refs, message.photo);
  addFile(files, refs, "video_note", message.video_note);
  if (animation !== null) addFile(files, refs, "animation", animation);
  return files;
}

export function telegramWebhook(o: {
  secret: () => string | null;
  store: { routeAt(address: Address): Route | null };
  vault: Vault;
  relay: {
    deliver(event: EventFrame): Promise<DeliveryResult>;
    lastSeen(machine: string): number | null;
  };
  notify: (route: Route, text: string) => Promise<void>;
  /** Answers the updates that link a chat, and gives null for every other. */
  linking?: { handle(update: Record<string, unknown>): Promise<number | null> };
  now?: () => number;
  log?: Logger;
}): { handle(secretHeader: string | undefined, body: Record<string, unknown>): Promise<number> } {
  const now = o.now ?? (() => Date.now());
  const builtAt = now();
  const log = o.log ?? makeLogger("cerase-acp.relay.telegram");
  const lastNotice = new Map<string, { at: number; token: number }>();
  let noticeToken = 0;

  function maybeNotice(route: Route, at: number): void {
    for (const [key, entry] of lastNotice) {
      if (at - entry.at > NOTICE_INTERVAL_MS) lastNotice.delete(key);
    }
    const previous = lastNotice.get(route.route);
    if (previous !== undefined && at - previous.at <= NOTICE_INTERVAL_MS) return;
    noticeToken += 1;
    const token = noticeToken;
    lastNotice.set(route.route, { at, token });
    const text = noticeText(route.language);
    try {
      const pending = o.notify(route, text);
      void pending.then(
        () => {},
        () => {
          const current = lastNotice.get(route.route);
          if (current?.token === token) lastNotice.delete(route.route);
        },
      );
    } catch {
      const current = lastNotice.get(route.route);
      if (current?.token === token) lastNotice.delete(route.route);
    }
  }

  async function handle(secretHeader: string | undefined, body: Record<string, unknown>): Promise<number> {
    if (!secretMatches(o.secret(), secretHeader)) return 401;
    if (!isRecord(body)) return 200;
    const updateId = body.update_id;
    if (typeof updateId !== "number" || !Number.isSafeInteger(updateId) || updateId < 0) return 200;

    const linked = await o.linking?.handle(body);
    if (typeof linked === "number") return linked;

    const message = body.message;
    if (!isRecord(message)) return 200;
    const chat = message.chat;
    const from = message.from;
    if (!isRecord(chat) || !isRecord(from)) return 200;
    if (chat.type !== "private") return 200;
    if (typeof chat.id !== "number" || typeof from.id !== "number" || chat.id !== from.id) return 200;
    if (from.is_bot === true) return 200;

    const topic =
      message.is_topic_message === true && typeof message.message_thread_id === "number"
        ? String(message.message_thread_id)
        : "";
    const address: Address = {
      channel: "telegram",
      workspace: "",
      chat: String(chat.id),
      topic,
    };
    const route = o.store.routeAt(address);
    if (!route) return 200;

    const rawText = message.text ?? message.caption;
    const text = typeof rawText === "string" ? rawText : "";
    const refs = eventRefs({ vault: o.vault, route });
    const files = extractFiles(message, refs);
    if (text.length === 0 && files.length === 0) return 200;

    const date = message.date;
    const sentAt = typeof date === "number" && Number.isFinite(date) ? date * 1000 : now();
    const event: EventFrame = {
      t: "event",
      id: `tg-${updateId}`,
      channel: "telegram",
      route: route.route,
      vendor_id: String(updateId),
      order: String(updateId),
      sent_at: sentAt,
      payload: {
        type: "message",
        text,
        files,
        message_ref: refs.message(String(message.message_id)),
      },
    };

    const started = Date.now();
    const result = await o.relay.deliver(event);
    let status = 200;
    if (result === "timeout") {
      status = 503;
    } else if (result === "unreachable") {
      const last = o.relay.lastSeen(route.machine) ?? builtAt;
      const at = now();
      if (at - last <= UNREACHABLE_WINDOW_MS) {
        status = 503;
      } else {
        maybeNotice(route, at);
      }
    }
    log.info(
      { machine: route.machine, channel: "telegram", result, ms: Math.max(0, Date.now() - started) },
      "telegram update",
    );
    return status;
  }

  return { handle };
}
