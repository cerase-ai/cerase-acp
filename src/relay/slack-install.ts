// «Collega Slack»: an administrator's browser opens a page that names the
// company, passes through Slack's consent and comes back here. The link is
// bound to the first browser that opens it, by a cookie, so a return that
// somebody else was sent to links nothing. The workspace's token waits sealed
// in the link until the machine that asked for it takes it.

import { randomBytes } from "node:crypto";
import type { Logger } from "pino";
import { VendorError } from "./server.js";
import { StoreError } from "./store.js";

export const SLACK_API = "https://slack.com";
export const SLACK_LINK_PATH = "/hooks/slack/link";
const RETURN_PATH = "/hooks/slack/linked";
const COOKIE = "__Host-cerase-link";
const COOKIE_PATTERN = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`);
const LINK_PATTERN = /^[A-Za-z0-9_-]{24}$/;
const CALL_TIMEOUT_MS = 8_000;

/** What the bridge does in a workspace: make the assistants' private channels, write in them and read them. */
const SCOPES = [
  "chat:write",
  "chat:write.customize",
  "files:read",
  "files:write",
  "groups:history",
  "groups:read",
  "groups:write",
  "users:read",
  "users:read.email",
];

const TEXTS = {
  it: {
    question: (company: string) => `${company} vuole collegare un workspace Slack a Cerase.`,
    ask: "Se l'hai chiesto tu, continua e scegli il workspace.",
    go: "Continua su Slack",
    linked: (name: string) => `Hai scelto ${name}.`,
    confirm: "Torna su Cerase e conferma che è il workspace giusto.",
    refused: "Annullato: nessun workspace è stato collegato.",
    invalid: "Questo collegamento è scaduto o è già stato usato. Apri Cerase e premi di nuovo «Collega Slack».",
    otherBrowser:
      "Questa pagina va aperta nello stesso browser in cui hai iniziato. Apri Cerase e premi di nuovo «Collega Slack».",
    taken: "Questo workspace è già collegato a un'altra azienda. Va scollegato lì prima di collegarlo qui.",
    whole: "Cerase si collega a un workspace alla volta, non a tutta l'organizzazione Slack. Riprova e scegline uno.",
    failed: "Slack non ha risposto come previsto. Riprova tra poco.",
    again: "Riprova",
  },
  en: {
    question: (company: string) => `${company} wants to link a Slack workspace to Cerase.`,
    ask: "If you asked for it, continue and choose the workspace.",
    go: "Continue to Slack",
    linked: (name: string) => `You chose ${name}.`,
    confirm: "Go back to Cerase and confirm that it is the right workspace.",
    refused: "Cancelled: no workspace was linked.",
    invalid: "This link has expired or was already used. Open Cerase and press “Link Slack” again.",
    otherBrowser: "Open this page in the browser you started from. Open Cerase and press “Link Slack” again.",
    taken: "This workspace is already linked to another company. It has to be unlinked there first.",
    whole: "Cerase links one workspace at a time, not a whole Slack organisation. Try again and choose one.",
    failed: "Slack did not answer as expected. Try again shortly.",
    again: "Try again",
  },
};

export interface SlackApp {
  clientId: string;
  clientSecret: string;
}

export type SlackGrant = {
  workspace: string;
  name: string;
  token: string;
  bot_user: string;
  app: string;
};

export interface SlackInstallStore {
  openLink(
    channel: string,
    code: string,
    chat: string,
  ): Promise<{ link: string; company: string; language: string } | null>;
  openedLink(
    channel: string,
    link: string,
    chat: string,
  ): Promise<{ machine: string; language: string; name: string | null } | null>;
  answerLink(
    channel: string,
    link: string,
    chat: string,
    name: string,
    grant?: SlackGrant,
  ): Promise<{ language: string } | null>;
  refuseLink(channel: string, link: string, chat: string): Promise<{ language: string } | null>;
  workspaceMachine(channel: string, workspace: string): Promise<string | null>;
}

export interface Page {
  status: number;
  headers: Record<string, string>;
  html: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

type Language = keyof typeof TEXTS;

function languageOf(value: string | undefined): Language {
  return value?.toLowerCase().startsWith("it") ? "it" : "en";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function page(
  status: number,
  language: Language,
  paragraphs: string[],
  link?: { href: string; label: string },
  cookie?: string,
): Page {
  const body = paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join("\n");
  const button = link ? `\n<p><a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a></p>` : "";
  return {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...(cookie ? { "Set-Cookie": `${COOKIE}=${cookie}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax` } : {}),
    },
    html: `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cerase</title>
<style>
body { font: 1.125rem/1.5 system-ui, sans-serif; max-width: 32rem; margin: 15vh auto; padding: 0 1.25rem; color: #1d1d1f; }
a { display: inline-block; padding: 0.7rem 1.4rem; border-radius: 0.5rem; background: #1d1d1f; color: #fff; text-decoration: none; }
</style>
</head>
<body>
${body}${button}
</body>
</html>
`,
  };
}

/** Exchange Slack's code for what it granted, in Slack's own words when it refuses. */
async function exchange(o: {
  app: SlackApp;
  code: string;
  redirectUri: string;
  baseUrl: string;
}): Promise<Record<string, unknown>> {
  let answer: unknown;
  try {
    const response = await fetch(`${o.baseUrl}/api/oauth.v2.access`, {
      method: "POST",
      body: new URLSearchParams({
        client_id: o.app.clientId,
        client_secret: o.app.clientSecret,
        code: o.code,
        redirect_uri: o.redirectUri,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (response.status !== 200) throw new Error("status");
    answer = await response.json();
  } catch {
    throw new VendorError("vendor_unavailable");
  }
  if (!isRecord(answer)) throw new VendorError("vendor_unavailable");
  return answer;
}

/** Whether Slack knows this app: a made-up code is refused only after the app is recognised. */
export async function slackAppIsKnown(app: SlackApp, publicUrl: string, baseUrl = SLACK_API): Promise<boolean> {
  const answer = await exchange({ app, code: "cerase-check", redirectUri: `${publicUrl}${RETURN_PATH}`, baseUrl });
  if (answer.error === "invalid_code") return true;
  if (answer.error === "invalid_client_id" || answer.error === "bad_client_secret") return false;
  throw new VendorError("vendor_unavailable");
}

export function slackInstall(o: {
  store: SlackInstallStore;
  app: () => SlackApp | null;
  publicUrl: string | null;
  baseUrl?: string;
  log: Logger;
}): { handle(pathname: string, query: URLSearchParams, cookies: string | undefined): Promise<Page | null> } {
  const redirectUri = `${o.publicUrl}${RETURN_PATH}`;

  function consentUrl(app: SlackApp, link: string): string {
    const query = new URLSearchParams({
      client_id: app.clientId,
      scope: SCOPES.join(","),
      redirect_uri: redirectUri,
      state: link,
    });
    return `${SLACK_API}/oauth/v2/authorize?${query}`;
  }

  async function opened(app: SlackApp, query: URLSearchParams, cookie: string | null): Promise<Page> {
    const browser = cookie ?? randomBytes(32).toString("base64url");
    const code = query.get("code");
    const link = code ? await o.store.openLink("slack", code, browser) : null;
    if (link === null) return page(410, "it", [TEXTS.it.invalid, TEXTS.en.invalid]);
    const language = languageOf(link.language);
    const texts = TEXTS[language];
    return page(
      200,
      language,
      [texts.question(link.company), texts.ask],
      { href: consentUrl(app, link.link), label: texts.go },
      browser,
    );
  }

  async function returned(app: SlackApp, query: URLSearchParams, browser: string | null): Promise<Page> {
    const state = query.get("state") ?? "";
    const link = browser && LINK_PATTERN.test(state) ? await o.store.openedLink("slack", state, browser) : null;
    if (browser === null || link === null) return page(403, "it", [TEXTS.it.otherBrowser, TEXTS.en.otherBrowser]);
    const language = languageOf(link.language);
    const texts = TEXTS[language];
    const again = { href: consentUrl(app, state), label: texts.again };
    if (link.name !== null) return page(200, language, [texts.linked(link.name), texts.confirm]);
    if (query.has("error")) {
      await o.store.refuseLink("slack", state, browser);
      return page(200, language, [texts.refused]);
    }

    let answer: Record<string, unknown>;
    try {
      answer = await exchange({
        app,
        code: query.get("code") ?? "",
        redirectUri,
        baseUrl: o.baseUrl ?? SLACK_API,
      });
    } catch {
      return page(502, language, [texts.failed], again);
    }
    if (answer.ok === true && answer.is_enterprise_install === true) return page(409, language, [texts.whole], again);
    const team = isRecord(answer.team) ? answer.team : {};
    const workspace = text(team.id);
    const token = text(answer.access_token);
    const botUser = text(answer.bot_user_id);
    if (answer.ok !== true || workspace === null || token === null || botUser === null) {
      o.log.warn({ channel: "slack", code: slackCode(answer.error) }, "slack did not grant a workspace");
      return page(502, language, [texts.failed], again);
    }

    // The token is dropped and not revoked: Slack gives one app one token per
    // workspace, so revoking it would stop the company already linked.
    const owner = await o.store.workspaceMachine("slack", workspace);
    if (owner !== null && owner !== link.machine) return page(409, language, [texts.taken]);

    const name = (text(team.name) ?? workspace).slice(0, 128);
    const grant = { workspace, name, token, bot_user: botUser, app: text(answer.app_id) ?? "" };
    if ((await o.store.answerLink("slack", state, browser, name, grant)) === null) {
      return page(410, language, [texts.invalid]);
    }
    return page(200, language, [texts.linked(name), texts.confirm]);
  }

  return {
    async handle(pathname, query, cookies) {
      if (pathname !== SLACK_LINK_PATH && pathname !== RETURN_PATH) return null;
      const app = o.app();
      if (app === null || o.publicUrl === null) return page(410, "it", [TEXTS.it.invalid, TEXTS.en.invalid]);
      const browser = COOKIE_PATTERN.exec(cookies ?? "")?.[1] ?? null;
      try {
        return pathname === SLACK_LINK_PATH ? await opened(app, query, browser) : await returned(app, query, browser);
      } catch (error) {
        o.log.warn(
          { channel: "slack", code: error instanceof StoreError ? error.code : "unknown" },
          "slack link step failed",
        );
        return page(503, "it", [TEXTS.it.failed, TEXTS.en.failed]);
      }
    },
  };
}

function slackCode(value: unknown): string {
  return typeof value === "string" && /^[a-z_]{1,64}$/.test(value) ? value : "unknown";
}
