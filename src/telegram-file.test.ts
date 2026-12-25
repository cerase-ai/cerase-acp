import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatAdapter, DeliveryResult, OutgoingFile } from "./chat-adapter.js";
import type { AgentConfig } from "./config.js";
import type { Dispatcher } from "./dispatcher.js";
import { createTelegramAdapter } from "./telegram-adapter.js";

// A file the assistant attaches goes out as a Telegram document. Telegram caps
// documents at 50 MB and answers an over-limit upload with a 413, so both cases
// come back as "send this one as a link" rather than as a plain failure: the
// bridge then asks the control-plane for one instead of telling the person the
// file was lost.

const sdk = vi.hoisted(() => ({
  documents: [] as Array<{ userId: string; document: unknown; extra: unknown }>,
  sendDocumentFail: undefined as unknown,
  messages: [] as Array<{ userId: string; text: string; extra: unknown }>,
  sendMessageFail: undefined as unknown,
}));

vi.mock("telegraf", () => {
  class Telegraf {
    telegram = {
      sendMessage: async (userId: string, text: string, extra?: unknown) => {
        sdk.messages.push({ userId, text, extra });
        if (sdk.sendMessageFail) {
          const err = sdk.sendMessageFail;
          sdk.sendMessageFail = undefined;
          throw err;
        }
        return { message_id: 1 };
      },
      sendChatAction: async () => true,
      sendDocument: async (userId: string, document: unknown, extra?: unknown) => {
        if (sdk.sendDocumentFail) throw sdk.sendDocumentFail;
        sdk.documents.push({ userId, document, extra });
        return { message_id: 1 };
      },
    };
    on() {}
    catch() {}
    launch(_opts: unknown, onLaunch?: () => void) {
      onLaunch?.();
      return new Promise<void>(() => {});
    }
    stop() {}
  }
  return { Telegraf };
});

const AGENT: AgentConfig = {
  id: "agent-1",
  channel: "telegram",
  bot_token: "123456:not-a-real-token",
  allowed_users: ["42"],
  cwd: "/home/agent/cerase/workspace",
  mode: "cerase",
  spawn: { command: "docker", args: [] },
};

const CAPTIONED: OutgoingFile = {
  name: "offerta.pdf",
  bytes: Buffer.from("%PDF-1.4 not a real pdf"),
  caption: "Ecco **l'offerta**.",
};

const BARE: OutgoingFile = { name: "offerta.pdf", bytes: Buffer.from("%PDF-1.4 not a real pdf") };

/** The failure arm that asks the bridge to send a link instead of the file. */
const linkInstead = (result: DeliveryResult) => (result as { linkInstead?: true }).linkInstead === true;

let adapter: ChatAdapter;

beforeEach(async () => {
  sdk.documents.length = 0;
  sdk.sendDocumentFail = undefined;
  sdk.messages.length = 0;
  sdk.sendMessageFail = undefined;
  adapter = createTelegramAdapter(AGENT, {} as unknown as Dispatcher);
  await adapter.start();
  expect(adapter.sendFile).toBeTypeOf("function");
});

afterEach(async () => {
  await adapter.stop();
});

describe("the Telegram adapter's sendFile", () => {
  it("sends the file as a document with the caption plain on it", async () => {
    const result = await adapter.sendFile!("42", CAPTIONED);

    expect(result).toEqual({ ok: true });
    expect(sdk.documents).toEqual([
      {
        userId: "42",
        document: { source: CAPTIONED.bytes, filename: "offerta.pdf" },
        extra: { caption: "Ecco **l'offerta**." },
      },
    ]);
  });

  it("sends the file bare when it carries no caption", async () => {
    const result = await adapter.sendFile!("42", BARE);

    expect(result).toEqual({ ok: true });
    expect(sdk.documents).toHaveLength(1);
    expect(sdk.documents[0]!.document).toEqual({ source: BARE.bytes, filename: "offerta.pdf" });
    expect(sdk.documents[0]!.extra).toBeUndefined();
  });

  it("answers linkInstead for a file over 50 MB without calling Telegram", async () => {
    const overLimit: OutgoingFile = {
      name: "grande.pdf",
      bytes: Buffer.allocUnsafe(50 * 1024 * 1024 + 1),
    };

    const result = await adapter.sendFile!("42", overLimit);

    expect(result.ok).toBe(false);
    expect(linkInstead(result)).toBe(true);
    expect(sdk.documents).toEqual([]);
  });

  it("answers linkInstead when Telegram refuses the upload with a 413", async () => {
    sdk.sendDocumentFail = Object.assign(new Error("413: Request Entity Too Large"), {
      code: 413,
      response: { ok: false, error_code: 413, description: "Request Entity Too Large" },
    });

    const result = await adapter.sendFile!("42", BARE);

    expect(result.ok).toBe(false);
    expect(linkInstead(result)).toBe(true);
  });

  it("returns another Telegram error as a plain failure", async () => {
    sdk.sendDocumentFail = new Error("network down");

    const result = await adapter.sendFile!("42", BARE);

    expect(result.ok).toBe(false);
    expect(linkInstead(result)).toBe(false);
  });
});

describe("the Telegram adapter's makeSendTarget", () => {
  it("sends the answer as HTML with previews off", async () => {
    const result = await adapter.makeSendTarget!("42")("the note was **not** created");

    expect(result).toEqual({ ok: true });
    expect(sdk.messages).toEqual([
      {
        userId: "42",
        text: "the note was <b>not</b> created",
        extra: { parse_mode: "HTML", link_preview_options: { is_disabled: true } },
      },
    ]);
  });

  it("sends the original chunk as plain text when Telegram refuses the markup", async () => {
    sdk.sendMessageFail = Object.assign(new Error("400: Bad Request: can't parse entities"), {
      response: { error_code: 400, description: "Bad Request: can't parse entities: unexpected tag" },
    });

    const result = await adapter.makeSendTarget!("42")("**done**");

    expect(result).toEqual({ ok: true });
    expect(sdk.messages).toEqual([
      {
        userId: "42",
        text: "<b>done</b>",
        extra: { parse_mode: "HTML", link_preview_options: { is_disabled: true } },
      },
      { userId: "42", text: "**done**", extra: undefined },
    ]);
  });

  it("does not send again on an error that is not a markup refusal", async () => {
    sdk.sendMessageFail = Object.assign(new Error("403: Forbidden: bot was blocked by the user"), {
      response: { error_code: 403, description: "Forbidden: bot was blocked by the user" },
    });

    const result = await adapter.makeSendTarget!("42")("**done**");

    expect(result.ok).toBe(false);
    expect(sdk.messages).toHaveLength(1);
  });

  it("sends the original chunk as plain text when the visible text would be over 4,096 characters", async () => {
    const chunk = "x".repeat(4097);

    const result = await adapter.makeSendTarget!("42")(chunk);

    expect(result).toEqual({ ok: true });
    expect(sdk.messages).toEqual([{ userId: "42", text: chunk, extra: undefined }]);
  });
});
