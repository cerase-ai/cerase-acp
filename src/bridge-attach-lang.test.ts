import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

// The workspace read is the one thing that has to succeed for this to be about
// the language of the upload at all. It is mocked here and nowhere else, so the
// file the assistant attaches reads as a real one without a container.
vi.mock("./workspace-files.js", () => ({
  readAgentWorkspaceFile: async (_container: string, relPath: string) => ({
    name: relPath.split("/").pop() ?? relPath,
    bytes: Buffer.from("not a real pdf"),
  }),
}));

import { type RunBridgeHandle, runBridge } from "./bridge.js";
import type { ChatAdapter, OutgoingFile } from "./chat-adapter.js";
import type { BridgeConfig } from "./config.js";

const FAKE_CHILD = fileURLToPath(new URL("./__tests__/fake-acp-child.mjs", import.meta.url));

/**
 * One message from the person, through the internal server, to an assistant
 * whose fake child answers `reply` in one turn. The adapter records the files
 * it was asked to carry, so a case can read the language beside them.
 */
async function converse(
  id: string,
  reply: string,
  message: string,
  keep: (handle: RunBridgeHandle) => void,
): Promise<OutgoingFile[]> {
  const SECRET = `${id}-secret`;
  vi.stubEnv("CERASE_ACP_INTERNAL_SECRET", SECRET);
  vi.stubEnv("CERASE_ACP_INTERNAL_PORT", "0");
  const cfg: BridgeConfig = {
    agents: [
      {
        id,
        channel: "discord",
        cwd: "/home/agent/cerase/workspace",
        mode: "cerase",
        bot_token: "irrelevant",
        allowed_users: ["111"],
        spawn: { command: "env", args: ["--", `FAKE_REPLY=${reply}`, "node", FAKE_CHILD] },
      },
    ],
    session: { idle_timeout_minutes: 60, max_concurrent: 16 },
  };
  const files: OutgoingFile[] = [];
  const adapter: ChatAdapter = {
    agentId: id,
    async start() {},
    async stop() {},
    makeSendTarget: () => async () => ({ ok: true }),
    sendFile: async (_userId, file) => {
      files.push(file);
      return { ok: true };
    },
  };
  const handle = await runBridge({ config: cfg, bridgeE2eTest: false, createAdapter: async () => adapter });
  keep(handle);
  const res = await fetch(`${handle.internalUrl}/internal/inject`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
    body: JSON.stringify({ agent_id: id, user_id: "111", text: message, surface_in_chat: false }),
  });
  expect(res.status).toBe(202);
  await vi.waitFor(() => expect(files).toHaveLength(1), { timeout: 8000, interval: 50 });
  return files;
}

describe("the language the bridge attaches to a file", () => {
  let handle: RunBridgeHandle | undefined;

  afterEach(async () => {
    if (handle) await handle.shutdown();
    handle = undefined;
    vi.unstubAllEnvs();
  });

  it("carries the language of the sentence the person wrote", async () => {
    const italian = await converse(
      "attach-lang-it",
      "Ecco: [[attach: outputs/relazione.pdf]]",
      "Mi mandi la relazione di oggi, per favore?",
      (h) => (handle = h),
    );
    expect(italian[0]!.lang).toBe("it");
    await handle!.shutdown();
    handle = undefined;

    const english = await converse(
      "attach-lang-en",
      "Here it is: [[attach: outputs/relazione.pdf]]",
      "Can you send me today's report, please?",
      (h) => (handle = h),
    );
    expect(english[0]!.lang).toBe("en");
  });
});
