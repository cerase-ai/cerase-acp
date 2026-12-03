// What reaches the assistant from a Teams personal chat: a file or an image
// the person sends is downloaded into the workspace and named in the message,
// an audio upload reaches the transcription path, and a platform notice is an
// Adaptive Card that can be closed in place. These tests drive the adapter with
// a recording fetch and writer, so no request or write leaves the machine.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatAdapter, DeliveryResult } from "./chat-adapter.js";
import type { AgentConfig } from "./config.js";
import type { Dispatcher } from "./dispatcher.js";
import { setConsoleFileLimitMb } from "./file-limit.js";
import { prependUploadMarker } from "./inbound-attachments.js";
import {
  noticeText,
  PLATFORM_SENDER,
  type PlatformNotice,
  parseNoticeRef,
  teamsNoticeActivities,
} from "./platform-notice.js";
import { createTeamsAdapter, receiveTeamsActivity } from "./teams-adapter.js";
import { ENTRA_LOGIN_ROOT, type TeamsApp } from "./teams-connector.js";
import { specTest } from "./test-support/spec-rows.js";
import { isTranscribableAudio } from "./voice-transcript.js";
import type { FileWriter } from "./workspace-files.js";

const APP: TeamsApp = {
  app_id: "11111111-2222-4333-8444-555555555555",
  app_password: "not-a-real-password",
  tenant_id: "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0",
};

const OWNER_ENTRY = "6B0C3F2E-1D4A-4C8E-9F51-0A2B3C4D5E6F";
const SERVICE_URL = "https://smba.trafficmanager.net/emea/";
const CONVERSATION_ID = "a:1Fictional-Personal-Conversation-Id";
const ACTIVITIES_URL = `${SERVICE_URL}v3/conversations/${encodeURIComponent(CONVERSATION_ID)}/activities`;
const TOKEN_URL = `${ENTRA_LOGIN_ROOT}/${APP.tenant_id}/oauth2/v2.0/token`;
const TOKEN = "token-one";
const STATUS_ID = "1764494105000";

const AGENT: AgentConfig = {
  id: "agent-1",
  channel: "web",
  allowed_users: [OWNER_ENTRY],
  cwd: "/home/agent/cerase/workspace",
  mode: "cerase",
  spawn: { command: "docker", args: [] },
};

type Activity = Record<string, unknown>;

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
  redirect: RequestInit["redirect"];
}

type Answer = (call: RecordedCall, index: number) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * A fetch that records every request and follows a redirect itself unless the
 * caller asked for `redirect: "manual"`. A download that leaves redirects to
 * fetch therefore shows the address it followed, and cannot pass by accident.
 */
function fakeFetch(answer: Answer) {
  const calls: RecordedCall[] = [];
  const run = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const call: RecordedCall = {
      url,
      method,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
      redirect: init?.redirect,
    };
    calls.push(call);
    const response = await answer(call, calls.length - 1);
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location !== null && init?.redirect !== "manual") {
      return run(new URL(location, url).toString(), init);
    }
    return response;
  };
  const fetch = vi.fn(run);
  return { fetch, calls };
}

function tokenAnswer(accessToken = TOKEN): Response {
  return json({ token_type: "Bearer", expires_in: 3599, access_token: accessToken });
}

function standardAnswer(call: RecordedCall): Response {
  if (call.url === TOKEN_URL) return tokenAnswer();
  return json({ id: STATUS_ID });
}

function fakeDispatcher(
  handleMessage?: (agentId: string, userId: string, text: string) => Promise<DeliveryResult>,
): Dispatcher {
  const handle: (agentId: string, userId: string, text: string) => Promise<DeliveryResult> =
    handleMessage ?? (async () => ({ ok: true }));
  return {
    handleMessage: vi.fn(handle),
    sendSystemMessage: vi.fn(async () => ({ ok: true })),
  } as unknown as Dispatcher;
}

function fakeWriter() {
  const writes: Array<{ path: string; bytes: Buffer }> = [];
  const write = vi.fn<FileWriter>(async (argv, bytes) => {
    writes.push({ path: argv[argv.length - 1] ?? "", bytes });
  });
  return { write, writes };
}

interface Harness {
  adapter: ChatAdapter;
  dispatcher: Dispatcher;
  fake: ReturnType<typeof fakeFetch>;
  writer: ReturnType<typeof fakeWriter>;
}

let stateDir: string;
const adapters: ChatAdapter[] = [];

function makeHarness(
  options: {
    agent?: AgentConfig;
    app?: TeamsApp | undefined;
    answer?: Answer;
    dispatcher?: Dispatcher;
    fake?: ReturnType<typeof fakeFetch>;
    typingIntervalMs?: number;
    writer?: ReturnType<typeof fakeWriter>;
  } = {},
): Harness {
  const fake = options.fake ?? fakeFetch(options.answer ?? standardAnswer);
  const dispatcher = options.dispatcher ?? fakeDispatcher();
  const writer = options.writer ?? fakeWriter();
  const app = "app" in options ? options.app : APP;
  const adapter = createTeamsAdapter(options.agent ?? AGENT, dispatcher, app, {
    fetch: fake.fetch as unknown as typeof fetch,
    stateDir,
    typingIntervalMs: options.typingIntervalMs ?? 60_000,
    writeFile: writer.write,
  } as Parameters<typeof createTeamsAdapter>[3]);
  adapters.push(adapter);
  return { adapter, dispatcher, fake, writer };
}

function loadActivity(name: string): Activity {
  const file = name.endsWith(".json") ? name : `${name}.json`;
  return JSON.parse(readFileSync(new URL(`./__tests__/teams-activities/${file}`, import.meta.url), "utf8")) as Activity;
}

function copyActivity(name: string): Activity {
  return structuredClone(loadActivity(name));
}

function attachment(activity: Activity, index = 0): Record<string, unknown> {
  return (activity.attachments as Array<Record<string, unknown>>)[index]!;
}

function attachmentContent(activity: Activity, index = 0): Record<string, unknown> {
  return attachment(activity, index).content as Record<string, unknown>;
}

function downloadUrl(activity: Activity, index = 0): string {
  return attachmentContent(activity, index).downloadUrl as string;
}

function contentUrl(activity: Activity, index = 0): string {
  return attachment(activity, index).contentUrl as string;
}

function serviceCalls(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter((call) => call.url !== TOKEN_URL);
}

function handledTexts(dispatcher: Dispatcher): string[] {
  return vi.mocked(dispatcher.handleMessage).mock.calls.map(([, , text]) => text);
}

function systemMessages(dispatcher: Dispatcher): string[] {
  return vi.mocked(dispatcher.sendSystemMessage).mock.calls.map(([, , message]) => message);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

interface TextRun {
  type?: string;
  text?: string;
  weight?: string;
}

interface CardBlock {
  type?: string;
  text?: string;
  inlines?: TextRun[];
}

interface Card {
  type?: string;
  body?: CardBlock[];
  actions?: Array<Record<string, unknown>>;
}

function cardOf(activity: Activity | undefined): Card | undefined {
  const attachments = activity?.attachments as Array<{ contentType?: string; content?: Card }> | undefined;
  return attachments?.[0]?.content;
}

function textBlocks(card: Card | undefined): string[] {
  return (card?.body ?? []).filter((block) => block.type === "TextBlock").map((block) => block.text ?? "");
}

function textRuns(card: Card | undefined): TextRun[] {
  return (card?.body ?? []).flatMap((block) => (block.inlines ?? []).filter((inline) => inline.type === "TextRun"));
}

const NOTICE_BODY = "Luigi wants to send a mail to *everyone*\n- to: team@example.com";
const NOTICE_LINK = { url: "https://box.example.com/approvals/a1b2c3", label: "Approve or reject" };

function approvalNotice(title = "Approval requested"): PlatformNotice {
  return { title, body: NOTICE_BODY, link: NOTICE_LINK };
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "teams-media-"));
  adapters.length = 0;
});

afterEach(async () => {
  setConsoleFileLimitMb(undefined);
  await Promise.all(adapters.map((adapter) => adapter.stop().catch(() => {})));
  adapters.length = 0;
  rmSync(stateDir, { recursive: true, force: true });
});

describe("Teams attachments in a personal chat", () => {
  specTest(
    "ACP-TEAMS-028",
    "fetches a personal-chat file from its downloadUrl without a token and stores it under its name",
    async (row) => {
      const name = row.quoted("when")[0]!;
      const activity = loadActivity(name);
      const url = downloadUrl(activity);
      const bytes = Buffer.from("fictional pdf bytes");
      const answer: Answer = (call) => {
        if (call.url === TOKEN_URL) return tokenAnswer();
        if (call.url === url) {
          return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
        }
        return json({ id: STATUS_ID });
      };
      const { adapter, dispatcher, fake, writer } = makeHarness({ answer });

      await adapter.start();
      expect(receiveTeamsActivity(APP.app_id, activity)).toBe("accepted");
      await vi.waitFor(() => expect(dispatcher.handleMessage).toHaveBeenCalled());

      const downloads = fake.calls.filter((call) => call.url === url);
      const download = downloads[0];
      const noAuth = download !== undefined && download.headers.get("authorization") === null;
      const manual = download?.redirect === "manual";
      const written = writer.writes[0];
      const pathOk = written !== undefined && /^uploads\/\d+-0\/preventivo\.pdf$/.test(written.path);
      const bytesOk = written?.bytes.equals(bytes) ?? false;
      const expected = written === undefined ? "" : prependUploadMarker(String(activity.text ?? ""), [written.path]);
      const reached = handledTexts(dispatcher).includes(expected);

      expect(downloads).toHaveLength(1);
      expect(noAuth).toBe(true);
      expect(manual).toBe(true);
      expect(writer.writes).toHaveLength(1);
      expect(pathOk).toBe(true);
      expect(bytesOk).toBe(true);
      expect(reached).toBe(true);

      const fetchedOk = downloads.length === 1 && noAuth && manual;
      const observed = `the file is ${fetchedOk ? "fetched from its downloadUrl with no Authorization header" : "not fetched from its downloadUrl with no Authorization header"}, ${pathOk && bytesOk ? "written into the assistant's workspace under its name" : "not written into the assistant's workspace under its name"}, and the message ${reached ? `reaches that assistant opening with "[Uploaded files: " and the file's path` : "does not reach that assistant opening with the uploaded files marker and the file's path"}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest(
    "ACP-TEAMS-029",
    "fetches a pasted image under the app's token, never the HTML's address, and stores it",
    async (row) => {
      const name = row.quoted("when")[0]!;
      const activity = loadActivity(name);
      const url = contentUrl(activity);
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const answer: Answer = (call) => {
        if (call.url === TOKEN_URL) return tokenAnswer();
        if (call.url === url) {
          return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
        }
        return json({ id: STATUS_ID });
      };
      const { adapter, dispatcher, fake, writer } = makeHarness({ answer });

      await adapter.start();
      expect(receiveTeamsActivity(APP.app_id, activity)).toBe("accepted");
      await vi.waitFor(() => expect(dispatcher.handleMessage).toHaveBeenCalled());

      const imageCalls = fake.calls.filter((call) => call.url === url);
      const imageCall = imageCalls[0];
      const underToken = imageCall?.headers.get("authorization") === `Bearer ${TOKEN}`;
      const manual = imageCall?.redirect === "manual";
      const asmRequests = fake.calls.filter((call) => hostOf(call.url).endsWith("asm.skype.com"));
      const written = writer.writes[0];
      const pathOk = written !== undefined && /^uploads\/\d+-0\/image\.png$/.test(written.path);
      const text = String(activity.text ?? "");
      const reached =
        written !== undefined &&
        handledTexts(dispatcher).some(
          (message) => message.startsWith(`[Uploaded files: ${written.path}]`) && message.endsWith(text),
        );

      expect(imageCalls).toHaveLength(1);
      expect(underToken).toBe(true);
      expect(manual).toBe(true);
      expect(asmRequests).toHaveLength(0);
      expect(writer.writes).toHaveLength(1);
      expect(pathOk).toBe(true);
      expect(reached).toBe(true);

      const fetchedOk = imageCalls.length === 1 && underToken && manual;
      const observed = `the image is ${fetchedOk ? "fetched from its contentUrl under the app's Bot Framework token" : "not fetched from its contentUrl under the app's Bot Framework token"}, the address in the message's HTML is ${asmRequests.length === 0 ? "never fetched" : "fetched"}, and the message ${reached ? `reaches that assistant with the stored image's path in "[Uploaded files: "` : "does not reach that assistant with the stored image's path in the uploaded files marker"}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest(
    "ACP-TEAMS-030",
    "refuses a file over the limit, whether declared or measured while streaming, and still delivers the text",
    async (row) => {
      setConsoleFileLimitMb(1);
      const activity = loadActivity("personal-file-message");
      const url = downloadUrl(activity);
      const text = String(activity.text ?? "");
      const twoMiB = Buffer.alloc(2 * 1024 * 1024, 0x61);
      let pulled = 0;

      const cases: Array<{ answer: Answer; pulled: () => number }> = [
        {
          answer: (call) => {
            if (call.url === TOKEN_URL) return tokenAnswer();
            if (call.url === url) {
              return new Response(twoMiB, { status: 200, headers: { "content-length": "2097152" } });
            }
            return json({ id: STATUS_ID });
          },
          pulled: () => twoMiB.length,
        },
        {
          answer: (call) => {
            if (call.url === TOKEN_URL) return tokenAnswer();
            if (call.url !== url) return json({ id: STATUS_ID });
            const stream = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (pulled >= 128 * 64 * 1024) {
                  controller.close();
                  return;
                }
                const chunk = new Uint8Array(64 * 1024);
                pulled += chunk.byteLength;
                controller.enqueue(chunk);
              },
            });
            return new Response(stream, { status: 200 });
          },
          pulled: () => pulled,
        },
      ];

      const results: Array<{ harness: Harness; pulled: number }> = [];
      for (const item of cases) {
        const harness = makeHarness({ answer: item.answer });
        await harness.adapter.start();
        expect(receiveTeamsActivity(APP.app_id, activity)).toBe("accepted");
        await vi.waitFor(() => expect(harness.dispatcher.handleMessage).toHaveBeenCalled());
        await vi.waitFor(() => expect(harness.dispatcher.sendSystemMessage).toHaveBeenCalled());
        results.push({ harness, pulled: item.pulled() });
        await harness.adapter.stop();
      }

      const nothingWritten = results.every(({ harness }) => harness.writer.writes.length === 0);
      const noticed = results.every(({ harness }) => {
        const messages = systemMessages(harness.dispatcher);
        return messages.length === 1 && messages[0]!.includes("«preventivo.pdf»");
      });
      const without = results.every(({ harness }) => {
        const texts = handledTexts(harness.dispatcher);
        return texts.length === 1 && texts[0] === text && !texts[0]!.includes("[Uploaded files:");
      });
      const stopped = nothingWritten && noticed && without && results[1]!.pulled < 2 * 1024 * 1024;

      expect(nothingWritten).toBe(true);
      expect(noticed).toBe(true);
      expect(without).toBe(true);
      expect(results[1]!.pulled).toBeLessThan(2 * 1024 * 1024);

      const observed = `both times the download ${stopped ? "stops at the limit" : "does not stop at the limit"}, ${nothingWritten ? "nothing is written to the workspace" : "something is written to the workspace"}, the person ${noticed ? "receives the oversize notice naming the file" : "does not receive the oversize notice naming the file"}, and the message ${without ? "reaches the assistant without it" : "reaches the assistant with it"}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest(
    "ACP-TEAMS-031",
    "refuses a file download that redirects to another host and still delivers the text",
    async (row) => {
      const activity = loadActivity("personal-file-message");
      const url = downloadUrl(activity);
      const other = "https://files.example.net/preventivo.pdf";
      const bytes = Buffer.from("redirected bytes");
      const answer: Answer = (call) => {
        if (call.url === TOKEN_URL) return tokenAnswer();
        if (call.url === url) return new Response(null, { status: 302, headers: { location: other } });
        if (call.url === other) return new Response(bytes, { status: 200 });
        return json({ id: STATUS_ID });
      };
      const { adapter, dispatcher, fake, writer } = makeHarness({ answer });

      await adapter.start();
      expect(receiveTeamsActivity(APP.app_id, activity)).toBe("accepted");
      await vi.waitFor(() => expect(dispatcher.handleMessage).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));

      const foreign = fake.calls.filter((call) => hostOf(call.url) === "files.example.net");
      const text = String(activity.text ?? "");
      const texts = handledTexts(dispatcher);
      const reached = texts.length === 1 && texts[0] === text;

      expect(foreign).toHaveLength(0);
      expect(writer.writes).toHaveLength(0);
      expect(reached).toBe(true);

      const observed = `the other host is ${foreign.length === 0 ? "never asked" : "asked"}, ${writer.writes.length === 0 ? "nothing is written to the workspace" : "something is written to the workspace"}, and the message ${reached ? "reaches the assistant without the file" : "reaches the assistant with the file"}`;
      expect(observed).toBe(row.expect);
    },
  );

  it("follows a redirect to another path on the same host once and stores the file", async () => {
    const activity = loadActivity("personal-file-message");
    const url = downloadUrl(activity);
    const redirected = new URL(url);
    redirected.pathname = "/personal/mario_rossi_azienda_example/_layouts/15/download-again.aspx";
    const target = redirected.toString();
    const bytes = Buffer.from("same host bytes");
    const answer: Answer = (call) => {
      if (call.url === TOKEN_URL) return tokenAnswer();
      if (call.url === url) return new Response(null, { status: 302, headers: { location: target } });
      if (call.url === target) {
        return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
      }
      return json({ id: STATUS_ID });
    };
    const { adapter, dispatcher, fake, writer } = makeHarness({ answer });

    await adapter.start();
    expect(receiveTeamsActivity(APP.app_id, activity)).toBe("accepted");
    await vi.waitFor(() => expect(dispatcher.handleMessage).toHaveBeenCalled());

    const first = fake.calls.find((call) => call.url === url);
    const targetCalls = fake.calls.filter((call) => call.url === target);
    const written = writer.writes[0];
    const text = String(activity.text ?? "");

    expect(first?.redirect).toBe("manual");
    expect(targetCalls).toHaveLength(1);
    expect(writer.writes).toHaveLength(1);
    expect(written).toBeDefined();
    expect(written!.path).toMatch(/^uploads\/\d+-0\/preventivo\.pdf$/);
    expect(written!.bytes.equals(bytes)).toBe(true);
    expect(handledTexts(dispatcher)).toContain(prependUploadMarker(text, [written!.path]));
  });

  specTest(
    "ACP-TEAMS-032",
    "refuses an image whose contentUrl is not a Bot Framework host and sends the token nowhere",
    async (row) => {
      const activity = copyActivity("personal-inline-image-message");
      const url = "https://images.example.net/v3/attachments/x/views/original";
      attachment(activity).contentUrl = url;
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const answer: Answer = (call) => {
        if (call.url === TOKEN_URL) return tokenAnswer();
        if (call.url === url) return new Response(bytes, { status: 200 });
        return json({ id: STATUS_ID });
      };
      const { adapter, dispatcher, fake, writer } = makeHarness({ answer });

      await adapter.start();
      expect(receiveTeamsActivity(APP.app_id, activity)).toBe("accepted");
      await vi.waitFor(() => expect(dispatcher.handleMessage).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));

      const foreign = fake.calls.filter((call) => hostOf(call.url) === "images.example.net");
      // The token belongs at the Bot Framework connector; the attachment path
      // must never carry it to any other host.
      const authorizedElsewhere = fake.calls.filter(
        (call) =>
          call.url !== TOKEN_URL && !call.url.startsWith(SERVICE_URL) && call.headers.get("authorization") !== null,
      );
      const text = String(activity.text ?? "");
      const texts = handledTexts(dispatcher);
      const reached = texts.length === 1 && texts[0] === text;

      expect(foreign).toHaveLength(0);
      expect(authorizedElsewhere).toHaveLength(0);
      expect(writer.writes).toHaveLength(0);
      expect(reached).toBe(true);

      const observed = `the image is ${foreign.length === 0 ? "not fetched" : "fetched"}, the app's token is ${authorizedElsewhere.length === 0 ? "sent nowhere" : "sent somewhere else"}, and the message ${reached ? "reaches the assistant without it" : "reaches the assistant with it"}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest(
    "ACP-TEAMS-033",
    "refuses a file whose downloadUrl has no tempauth parameter and still delivers the text",
    async (row) => {
      const activity = copyActivity("personal-file-message");
      const original = downloadUrl(activity);
      const without = original.replace(/tempauth=[^&]*&/, "");
      attachmentContent(activity).downloadUrl = without;
      const bytes = Buffer.from("sharepoint bytes");
      const answer: Answer = (call) => {
        if (call.url === TOKEN_URL) return tokenAnswer();
        if (call.url === without) return new Response(bytes, { status: 200 });
        return json({ id: STATUS_ID });
      };
      const { adapter, dispatcher, fake, writer } = makeHarness({ answer });

      await adapter.start();
      expect(receiveTeamsActivity(APP.app_id, activity)).toBe("accepted");
      await vi.waitFor(() => expect(dispatcher.handleMessage).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));

      const sharepoint = fake.calls.filter((call) => hostOf(call.url) === "azienda-my.sharepoint.com");
      const text = String(activity.text ?? "");
      const texts = handledTexts(dispatcher);
      const reached = texts.length === 1 && texts[0] === text;

      expect(sharepoint).toHaveLength(0);
      expect(writer.writes).toHaveLength(0);
      expect(reached).toBe(true);

      const observed = `the file is ${sharepoint.length === 0 ? "not fetched" : "fetched"}, because a token the app's client secret obtains is refused for files, and the message ${reached ? "reaches the assistant without it" : "reaches the assistant with it"}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest(
    "ACP-TEAMS-034",
    "stores an audio-only message under its name and hands the transcription path on as the upload alone",
    async (row) => {
      const name = row.quoted("when")[0]!;
      const activity = loadActivity(name);
      const url = downloadUrl(activity);
      const bytes = Buffer.from("fictional m4a bytes");
      const answer: Answer = (call) => {
        if (call.url === TOKEN_URL) return tokenAnswer();
        if (call.url === url) {
          return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
        }
        return json({ id: STATUS_ID });
      };
      const { adapter, dispatcher, fake, writer } = makeHarness({ answer });

      await adapter.start();
      expect(receiveTeamsActivity(APP.app_id, activity)).toBe("accepted");
      await vi.waitFor(() => expect(dispatcher.handleMessage).toHaveBeenCalled());

      const written = writer.writes[0];
      const pathOk = written !== undefined && /^uploads\/\d+-0\/nota-vocale\.m4a$/.test(written.path);
      const transcribable = written !== undefined && isTranscribableAudio(written.path);
      const texts = handledTexts(dispatcher);
      const alone = written !== undefined && texts.length === 1 && texts[0] === prependUploadMarker("", [written.path]);

      expect(fake.calls.filter((call) => call.url === url)).toHaveLength(1);
      expect(writer.writes).toHaveLength(1);
      expect(pathOk).toBe(true);
      expect(transcribable).toBe(true);
      expect(alone).toBe(true);

      const observed = `the file is ${pathOk && transcribable ? `stored under its name with its ".m4a" extension` : "not stored under its name with its .m4a extension"}, and the message ${alone ? "reaches the assistant as that upload alone, which the bridge sends to transcription" : "does not reach the assistant as that upload alone"}`;
      expect(observed).toBe(row.expect);
    },
  );
});

describe("Teams platform notices", () => {
  async function knownConversation(harness: Harness): Promise<void> {
    await harness.adapter.start();
    expect(receiveTeamsActivity(APP.app_id, loadActivity("personal-message"))).toBe("accepted");
    await vi.waitFor(() => expect(harness.dispatcher.handleMessage).toHaveBeenCalled());
    // Let the first turn's typing indicator land before the calls are cleared,
    // so the notice's own request is the only one counted.
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.fake.calls.length = 0;
  }

  specTest(
    "ACP-TEAMS-035",
    "posts the notice as one Adaptive Card naming the platform and the title, with the body as text runs",
    async (row) => {
      const notice = approvalNotice(row.quoted("when")[0]!);
      const harness = makeHarness();
      const { adapter, fake } = harness;
      await knownConversation(harness);

      const result = await adapter.sendNotice!(OWNER_ENTRY, notice);

      const posts = fake.calls.filter((call) => call.method === "POST" && call.url === ACTIVITIES_URL);
      const post = posts[0];
      const activity = post === undefined ? undefined : (JSON.parse(post.body ?? "{}") as Activity);
      const card = cardOf(activity);
      const blocks = textBlocks(card);
      const runs = textRuns(card);
      const lines = notice.body.split("\n").filter((line) => line !== "");
      const platformBlock = card?.body?.[0];
      const titleRun = runs.find((run) => run.text === notice.title);
      const names =
        platformBlock?.type === "TextBlock" &&
        platformBlock.text === PLATFORM_SENDER &&
        titleRun !== undefined &&
        titleRun.weight === "Bolder";
      const bodyRuns = lines.every((line) => runs.filter((run) => run.text === line).length === 1);
      const noBodyBlock = lines.every((line) => !blocks.includes(line));
      const summaryOk = activity?.summary === noticeText(notice);
      const noText = activity !== undefined && !("text" in activity);
      const attachmentOk =
        (activity?.attachments as Array<{ contentType?: string }> | undefined)?.[0]?.contentType ===
        "application/vnd.microsoft.card.adaptive";
      const cardOk = card?.type === "AdaptiveCard";
      const expectedActions = [{ type: "Action.OpenUrl", title: notice.link!.label, url: notice.link!.url }];
      const actionsOk = isDeepStrictEqual(card?.actions, expectedActions);
      const builtOk = activity !== undefined && isDeepStrictEqual(activity, teamsNoticeActivities(notice)[0]);
      const expectedRef = {
        ok: true,
        ref: {
          channel: "teams",
          serviceUrl: SERVICE_URL,
          conversationId: CONVERSATION_ID,
          activityId: STATUS_ID,
        },
      };
      const refOk = isDeepStrictEqual(result, expectedRef);

      expect(posts).toHaveLength(1);
      expect(noText).toBe(true);
      expect(summaryOk).toBe(true);
      expect(attachmentOk).toBe(true);
      expect(cardOk).toBe(true);
      expect(names).toBe(true);
      expect(bodyRuns).toBe(true);
      expect(noBodyBlock).toBe(true);
      expect(actionsOk).toBe(true);
      expect(builtOk).toBe(true);
      expect(refOk).toBe(true);

      const postsOne = posts.length === 1 && noText && summaryOk && attachmentOk && cardOk && builtOk;
      const observed = `${postsOne ? "the bridge posts one message" : `the bridge posts ${posts.length} messages`} carrying an Adaptive Card that ${names ? "names the platform and the title" : "does not name the platform and the title"}, ${bodyRuns && noBodyBlock ? "holds the body as plain text runs" : "does not hold the body as plain text runs"} and ${actionsOk ? "the link as an Action.OpenUrl button" : "no Action.OpenUrl button"}, with the notice ${summaryOk ? "spelled out as its summary" : "not spelled out as its summary"}, and ${refOk ? "returns a reference to that message" : "returns no reference to that message"}`;
      expect(observed).toBe(row.expect);
    },
  );

  specTest(
    "ACP-TEAMS-036",
    "closes the notice in place, the same card with its button reading how it ended",
    async (row) => {
      const closed = row.quoted("when")[0]!;
      const notice = approvalNotice();
      const harness = makeHarness();
      const { adapter, fake } = harness;
      await knownConversation(harness);

      const sent = await adapter.sendNotice!(OWNER_ENTRY, notice);
      const posts = fake.calls.filter((call) => call.method === "POST" && call.url === ACTIVITIES_URL);
      const posted = posts[0] === undefined ? undefined : (JSON.parse(posts[0].body ?? "{}") as Activity);
      const postedCard = cardOf(posted);
      const ref = sent.ok ? sent.ref : undefined;
      const parsed = parseNoticeRef(JSON.parse(JSON.stringify(ref)));
      const before = fake.calls.length;

      const result = await adapter.closeNotice!(parsed!, notice, closed);

      const puts = fake.calls
        .slice(before)
        .filter((call) => call.method === "PUT" && call.url === `${ACTIVITIES_URL}/${encodeURIComponent(STATUS_ID)}`);
      const put = puts[0];
      const updated = put === undefined ? undefined : (JSON.parse(put.body ?? "{}") as Activity);
      const updatedCard = cardOf(updated);
      const bodySame = isDeepStrictEqual(updatedCard?.body, postedCard?.body);
      const actionsOk = isDeepStrictEqual(updatedCard?.actions, [
        { type: "Action.OpenUrl", title: closed, url: notice.link!.url },
      ]);
      const idOk = updated?.id === STATUS_ID;
      const resultOk = isDeepStrictEqual(result, { ok: true });
      const replaced = resultOk && puts.length === 1 && bodySame && idOk;

      expect(resultOk).toBe(true);
      expect(puts).toHaveLength(1);
      expect(bodySame).toBe(true);
      expect(actionsOk).toBe(true);
      expect(idOk).toBe(true);

      const observed = `the message that carried the card is ${replaced ? "replaced in place by the same card" : "not replaced in place by the same card"}, its button ${actionsOk ? `reading "${closed}"` : "reading something else"} and ${actionsOk ? "still opening the approval's link" : "opening no approval link"}`;
      expect(observed).toBe(row.expect);
    },
  );

  it("refuses a notice to a person who never wrote, and posts nothing", async () => {
    const { adapter, fake } = makeHarness();
    await adapter.start();
    const before = fake.calls.length;

    const result = await adapter.sendNotice!(OWNER_ENTRY, approvalNotice());

    expect(result.ok).toBe(false);
    expect(serviceCalls(fake.calls.slice(before))).toHaveLength(0);
  });

  it("continues a long notice in several Adaptive Cards, each under the transport limit", async () => {
    const line = (index: number): string => `${String(index).padStart(4, "0")}-${"x".repeat(35)}`;
    const body = Array.from({ length: 3000 }, (_, index) => line(index)).join("\n");
    const notice = { ...approvalNotice(), body };
    const harness = makeHarness();
    const { adapter, fake } = harness;
    await knownConversation(harness);

    const result = await adapter.sendNotice!(OWNER_ENTRY, notice);
    expect(result.ok).toBe(true);

    const posts = fake.calls.filter((call) => call.method === "POST" && call.url === ACTIVITIES_URL);
    const sent = posts.map((call) => JSON.parse(call.body ?? "{}") as Activity);
    const cards = sent.map(cardOf);
    const runs = cards.map(textRuns);
    const blocks = cards.map(textBlocks);
    const actions = cards.map((card) => card?.actions ?? []);
    const lines = body.split("\n");

    expect(sent.length).toBeGreaterThan(1);
    for (const activity of sent) {
      expect(Buffer.byteLength(JSON.stringify(activity), "utf8")).toBeLessThan(20_000);
    }

    expect(blocks[0]).toContain(PLATFORM_SENDER);
    expect(runs[0]!.some((run) => run.text === notice.title)).toBe(true);
    for (let i = 1; i < sent.length; i++) {
      expect(blocks[i]).not.toContain(PLATFORM_SENDER);
      expect(runs[i]!.some((run) => run.text === notice.title)).toBe(false);
    }

    for (let i = 0; i < sent.length - 1; i++) expect(actions[i]).toEqual([]);
    expect(actions[sent.length - 1]).toEqual([
      { type: "Action.OpenUrl", title: notice.link!.label, url: notice.link!.url },
    ]);

    const allRuns = runs.flat().map((run) => run.text);
    for (const text of lines) expect(allRuns.filter((run) => run === text)).toHaveLength(1);
  });
});
