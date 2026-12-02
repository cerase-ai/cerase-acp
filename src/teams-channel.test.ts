// The bridge has to accept a Teams agent named in agents.yaml and build the
// adapter that serves it: these tests pin the load, the adapter the factory
// returns, its refusal to start without a Teams app, and the reload
// classification of a changed app.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { type ChatAdapter, createChatAdapter } from "./chat-adapter.js";
import { type AgentConfig, type BridgeConfig, loadConfig } from "./config.js";
import { diffConfigs } from "./config-diff.js";
import type { Dispatcher } from "./dispatcher.js";
import { teamsAppIds } from "./teams-adapter.js";
import { ENTRA_LOGIN_ROOT, type TeamsApp } from "./teams-connector.js";
import { specTest } from "./test-support/spec-rows.js";

const APP_ID = "11111111-2222-4333-8444-555555555555";
const TENANT_ID = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0";
const APP_PASSWORD = "not-a-real-password";
const PERSON = "6b0c3f2e-1d4a-4c8e-9f51-0a2b3c4d5e6f";

const TEAMS_APP: TeamsApp = { app_id: APP_ID, app_password: APP_PASSWORD, tenant_id: TENANT_ID };
const TOKEN_URL = `${ENTRA_LOGIN_ROOT}/${TENANT_ID}/oauth2/v2.0/token`;

const TEAMS_YAML = `
agents:
  - id: agent-teams
    channel: teams
    allowed_users:
      - "${PERSON}"
    spawn:
      command: docker
      args: [exec, -i, cerase-agent-teams, opencode, acp]
    teams:
      app_id: "${APP_ID}"
      app_password: "${APP_PASSWORD}"
      tenant_id: "${TENANT_ID}"
session:
  idle_timeout_minutes: 60
  max_concurrent: 16
`;

const TEAMS_YAML_WITHOUT_APP = `
agents:
  - id: agent-teams
    channel: teams
    allowed_users:
      - "${PERSON}"
    spawn:
      command: docker
      args: [exec, -i, cerase-agent-teams, opencode, acp]
session:
  idle_timeout_minutes: 60
  max_concurrent: 16
`;

/** An agent the factory can build, with a Teams app. */
const teamsAgent = (overrides: Partial<TeamsApp> = {}): AgentConfig => ({
  id: "agent-teams",
  channel: "teams",
  allowed_users: [PERSON],
  cwd: "/home/agent/cerase/workspace",
  mode: "cerase",
  spawn: { command: "docker", args: [] },
  teams: { ...TEAMS_APP, ...overrides },
});

const diffBaseAgent = (id: string, overrides: Partial<AgentConfig> = {}): AgentConfig => ({
  id,
  channel: "discord",
  bot_token: `tok-${id}`,
  allowed_users: [`u-${id}-1`],
  cwd: "/home/agent/cerase/workspace",
  mode: "cerase",
  spawn: { command: "docker", args: ["exec", "-i", `cerase-agent-${id}`, "opencode", "acp"] },
  ...overrides,
});

const diffConfig = (agents: AgentConfig[]): BridgeConfig => ({
  agents,
  session: { idle_timeout_minutes: 60, max_concurrent: 16 },
});

const teamsAgentForDiff = (overrides: Partial<TeamsApp> = {}): AgentConfig =>
  diffBaseAgent("a", { channel: "teams", teams: { ...TEAMS_APP, ...overrides } });

/** A fetch that answers the Entra token request and refuses everything else. */
function tokenOnlyFetch(calls: string[] = []) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (url === TOKEN_URL) {
      return new Response(
        JSON.stringify({ token_type: "Bearer", expires_in: 3600, access_token: "teams-channel-token" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("", { status: 404 });
  });
}

let dir: string;
let path: string;
const adapters: ChatAdapter[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cerase-acp-teams-channel-"));
  path = join(dir, "agents.yaml");
});

afterEach(async () => {
  // The route registry is module-wide, so an adapter that started is stopped
  // here even when the test failed before it could stop itself.
  await Promise.all(adapters.map((adapter) => adapter.stop().catch(() => {})));
  adapters.length = 0;
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

specTest("ACP-TEAMS-023", "loads a Teams agent and the app written in its teams block", (row) => {
  writeFileSync(path, TEAMS_YAML);
  const config = loadConfig(path, {});
  const agent = config.agents[0]!;

  const differences = [
    agent.channel === "teams" ? "" : `the channel was ${String(agent.channel)}`,
    agent.teams?.app_id === APP_ID ? "" : "the app id differed",
    agent.teams?.app_password === APP_PASSWORD ? "" : "the app password differed",
    agent.teams?.tenant_id === TENANT_ID ? "" : "the tenant id differed",
  ].filter((part) => part !== "");
  const observed =
    differences.length === 0
      ? `the file loads, the agent's channel is "teams" and its Teams app holds the three values as written`
      : `the file loads but ${differences.join(", ")}`;
  expect(observed).toBe(row.expect);
});

specTest(
  "ACP-TEAMS-024",
  "builds and starts the adapter of a Teams agent whose app Entra issues a token for",
  async (row) => {
    vi.stubGlobal("fetch", tokenOnlyFetch());
    const adapter = await createChatAdapter(teamsAgent(), {} as unknown as Dispatcher);
    adapters.push(adapter);

    await adapter.start();

    const appIdServed = teamsAppIds().includes(APP_ID);
    const ready = adapter.ready?.() === true;
    await adapter.stop();
    const appIdReleased = !teamsAppIds().includes(APP_ID);
    const observed =
      appIdServed && ready && appIdReleased
        ? "the Teams adapter serves the agent: the app id is among the app ids the Teams listener accepts and the adapter reports ready, until it stops"
        : `the Teams adapter ${appIdServed ? "serves the app id" : "does not serve the app id"}, ${ready ? "reports ready" : "does not report ready"}, and ${appIdReleased ? "releases the app id on stop" : "keeps the app id after stop"}`;
    expect(observed).toBe(row.expect);
  },
);

specTest(
  "ACP-TEAMS-025",
  "refuses to start a Teams agent whose Teams app is missing, without asking Entra",
  async (row) => {
    writeFileSync(path, TEAMS_YAML_WITHOUT_APP);
    const config = loadConfig(path, {});
    const calls: string[] = [];
    vi.stubGlobal("fetch", tokenOnlyFetch(calls));
    const adapter = await createChatAdapter(config.agents[0]!, {} as unknown as Dispatcher);
    adapters.push(adapter);

    const error = await adapter.start().then(
      () => undefined,
      (caught: unknown) => caught,
    );
    const message = error instanceof Error ? error.message : "";

    const refused = message.includes("app_id, app_password, tenant_id missing from its Teams app");
    const neverAsked = calls.length === 0;
    const observed =
      refused && neverAsked
        ? "the file loads, and the adapter refuses to start with a message naming app_id, app_password and tenant_id as missing from its Teams app, without asking Microsoft Entra for a token"
        : `the file loads, and the adapter ${message === "" ? "starts" : "refuses to start"} ${refused ? "naming the three missing fields" : "without naming the three missing fields"}, ${neverAsked ? "without asking Microsoft Entra for a token" : "after asking Microsoft Entra for a token"}`;
    expect(observed).toBe(row.expect);
  },
);

specTest("ACP-TEAMS-027", "classifies a change to an agent's Teams app as bot_token_or_spawn", (row) => {
  const respawn = [{ agentId: "a", classification: "bot_token_or_spawn" }];
  const unchanged = teamsAgentForDiff();
  const results = [
    diffConfigs(diffConfig([unchanged]), diffConfig([teamsAgentForDiff({ app_password: "rotated-password" })]))
      .modified,
    diffConfigs(
      diffConfig([unchanged]),
      diffConfig([teamsAgentForDiff({ app_id: "22222222-3333-4444-8555-666666666666" })]),
    ).modified,
    diffConfigs(
      diffConfig([unchanged]),
      diffConfig([teamsAgentForDiff({ tenant_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" })]),
    ).modified,
    diffConfigs(diffConfig([unchanged]), diffConfig([teamsAgentForDiff()])).modified,
  ];
  const matches = (actual: unknown, expected: unknown) => JSON.stringify(actual) === JSON.stringify(expected);
  const allHold =
    matches(results[0], respawn) &&
    matches(results[1], respawn) &&
    matches(results[2], respawn) &&
    matches(results[3], []);
  const observed = allHold
    ? "the change is classified bot_token_or_spawn, so the agent's adapter is stopped and a new one starts with the new app"
    : `the change is ${matches(results[0], respawn) && matches(results[1], respawn) && matches(results[2], respawn) ? "classified bot_token_or_spawn" : "not classified bot_token_or_spawn"}, and an unchanged app gives ${JSON.stringify(results[3])}`;
  expect(observed).toBe(row.expect);
});
