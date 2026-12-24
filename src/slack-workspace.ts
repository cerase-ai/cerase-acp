// What the assistants of one Slack workspace share when they are all on the
// Cerase app: one token, one client, and one allowance of status edits.

import { webApi } from "@slack/bolt";

/**
 * Slack takes 50 or more `chat.update` a minute from an app in a workspace.
 * Status lines use up to this many, so a notice can always be closed.
 */
const STATUS_EDITS_PER_MINUTE = 30;
const MINUTE_MS = 60_000;

export interface SlackWorkspace {
  client: webApi.WebClient;
  /** Whether a status line may be edited now; a yes uses one edit of the minute's. */
  takeStatusEdit(): boolean;
}

const workspaces = new Map<string, SlackWorkspace>();

export function slackWorkspace(token: string, o: { apiUrl?: string; now?: () => number } = {}): SlackWorkspace {
  const known = workspaces.get(token);
  if (known) return known;
  const now = o.now ?? Date.now;
  let edits: number[] = [];
  const workspace: SlackWorkspace = {
    client: new webApi.WebClient(token, {
      ...(o.apiUrl ? { slackApiUrl: o.apiUrl } : {}),
      logLevel: webApi.LogLevel.WARN,
      // A start that fails is tried again by the bridge.
      retryConfig: { retries: 3, factor: 2, minTimeout: 500 },
      timeout: 30_000,
    }),
    takeStatusEdit() {
      const at = now();
      edits = edits.filter((edit) => at - edit < MINUTE_MS);
      if (edits.length >= STATUS_EDITS_PER_MINUTE) return false;
      edits.push(at);
      return true;
    },
  };
  workspaces.set(token, workspace);
  return workspace;
}
