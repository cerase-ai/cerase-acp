// The bot's replies go to the Bot Framework connector at the service URL that
// arrives inside the inbound activity, and the app's bearer token is sent to
// that address. A service URL that is not a Bot Framework host is therefore
// refused before any token is asked for, whatever checked the request on its
// way in: a forged activity would otherwise carry the app's token to a host of
// the sender's choosing.
//
// The token is the client-credentials token of the app's own identity tenant,
// because a bot registration belongs to one tenant, and it is asked for the Bot
// Framework scope. It is kept until five minutes before it expires, so a request
// that starts just before expiry does not travel with a token that has already
// stopped being accepted. The app's password and every token stay out of error
// messages and logs.
//
// Downloads take two shapes. A pasted image's contentUrl is a Bot Framework
// address, so it is fetched with the app's token. A personal-chat file's
// downloadUrl is a short-lived SharePoint address whose `tempauth` query
// parameter IS the credential; Microsoft refuses a client-secret token for
// files, so the request carries no Authorization header. That parameter must
// never reach a log line or an error message, so every download error names the
// host alone. Redirects are followed only within one origin and only a few
// times, and a body over the cap is refused before it is read whole.

import { InboundTooLarge } from "./inbound-attachments.js";

export interface TeamsApp {
  app_id: string;
  app_password: string;
  tenant_id: string;
}

export interface ConversationRef {
  serviceUrl: string;
  conversationId: string;
}

/** A call to the Bot Framework or to the identity endpoint that did not succeed. */
export class TeamsApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | undefined,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = "TeamsApiError";
  }
}

export const ENTRA_LOGIN_ROOT = "https://login.microsoftonline.com";
export const BOT_FRAMEWORK_SCOPE = "https://api.botframework.com/.default";

const TOKEN_RENEW_MARGIN_MS = 5 * 60_000;
const DEFAULT_TOKEN_LIFETIME_SEC = 3600;

/** How many same-origin redirects a download follows before it is refused. */
const MAX_DOWNLOAD_REDIRECTS = 3;

/** Whether the URL's query carries a `tempauth` parameter, whatever its casing. */
function hasTempAuth(url: URL): boolean {
  for (const name of url.searchParams.keys()) {
    if (name.toLowerCase() === "tempauth") return true;
  }
  return false;
}

/**
 * Whether `url` may be the address of the Bot Framework connector: an https URL
 * with no credentials in it and no explicit port, at a Bot Framework host.
 */
export function isTrustedServiceUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.port !== "") return false;
  const hostname = parsed.hostname.toLowerCase();
  return (
    hostname === "smba.trafficmanager.net" ||
    hostname.endsWith(".botframework.com") ||
    hostname.endsWith(".teams.microsoft.com") ||
    hostname.endsWith(".teams.microsoft.us")
  );
}

export interface TeamsConnectorOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

export class TeamsConnector {
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private cachedToken: { value: string; expiresAt: number } | undefined;
  private tokenRequest: Promise<string> | undefined;

  constructor(
    private readonly app: TeamsApp,
    options: TeamsConnectorOptions = {},
  ) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  /**
   * The app's bearer token for the Bot Framework, fetched when there is none or
   * the cached one is within five minutes of expiry. Concurrent callers share a
   * single request.
   */
  async token(): Promise<string> {
    const now = this.now();
    if (this.cachedToken !== undefined && this.cachedToken.expiresAt - TOKEN_RENEW_MARGIN_MS > now) {
      return this.cachedToken.value;
    }
    if (this.tokenRequest === undefined) {
      this.tokenRequest = this.fetchToken().finally(() => {
        this.tokenRequest = undefined;
      });
    }
    return this.tokenRequest;
  }

  /** Posts `activity` into the conversation and returns the id the connector gave it, when it gave one. */
  async send(ref: ConversationRef, activity: Record<string, unknown>): Promise<string | undefined> {
    const resp = await this.request("POST", ref, undefined, activity);
    const body = (await resp.json().catch(() => undefined)) as { id?: unknown } | undefined;
    return typeof body?.id === "string" ? body.id : undefined;
  }

  /** Replaces the activity called `activityId` with `activity`. */
  async update(ref: ConversationRef, activityId: string, activity: Record<string, unknown>): Promise<void> {
    const resp = await this.request("PUT", ref, activityId, { ...activity, id: activityId });
    await resp.body?.cancel();
  }

  /** Deletes the activity called `activityId`. */
  async remove(ref: ConversationRef, activityId: string): Promise<void> {
    const resp = await this.request("DELETE", ref, activityId);
    await resp.body?.cancel();
  }

  /**
   * Downloads the bytes at `url`, stopping at `maxBytes`. `withToken` says the
   * address is a Bot Framework one (a pasted image) and carries the app's
   * bearer token; without it the address is a personal-chat file, which is
   * fetched with no Authorization header and only when its `tempauth` query
   * parameter is present.
   */
  async download(url: string, options: { maxBytes: number; withToken: boolean }): Promise<Buffer> {
    let current = this.downloadTarget(url, options.withToken);
    let redirects = 0;
    let tokenAttempts = 0;
    for (;;) {
      const headers: Record<string, string> = {};
      if (options.withToken) headers.authorization = `Bearer ${await this.token()}`;
      let resp: Response;
      try {
        resp = await this.fetch(current.toString(), { method: "GET", headers, redirect: "manual" });
      } catch {
        throw new TeamsApiError(`GET ${current.hostname} failed: the request did not complete`, undefined, undefined);
      }
      if (options.withToken && resp.status === 401 && tokenAttempts === 0) {
        tokenAttempts += 1;
        await resp.body?.cancel().catch(() => {});
        this.cachedToken = undefined;
        continue;
      }
      if (resp.status >= 300 && resp.status < 400) {
        const location = resp.headers.get("location");
        if (location === null || location === "") {
          throw await this.describeFailure("GET", current.hostname, resp);
        }
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw await this.describeFailure("GET", current.hostname, resp);
        }
        if (next.origin !== current.origin || redirects >= MAX_DOWNLOAD_REDIRECTS) {
          throw await this.describeFailure("GET", current.hostname, resp);
        }
        redirects += 1;
        current = next;
        await resp.body?.cancel().catch(() => {});
        continue;
      }
      if (!resp.ok) throw await this.describeFailure("GET", current.hostname, resp);
      return await this.readDownloadBody(resp, current.hostname, options.maxBytes);
    }
  }

  /** The URL a download may use, refused before any request when it is not one. */
  private downloadTarget(raw: string, withToken: boolean): URL {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new TeamsApiError("refusing to download from a URL that cannot be read", undefined, undefined);
    }
    if (withToken) {
      if (!isTrustedServiceUrl(raw)) {
        throw new TeamsApiError(`refusing to download from untrusted host ${parsed.hostname}`, undefined, undefined);
      }
      return parsed;
    }
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
      throw new TeamsApiError(
        `refusing to download from ${parsed.hostname}: not an https address with no credentials`,
        undefined,
        undefined,
      );
    }
    if (!hasTempAuth(parsed)) {
      throw new TeamsApiError(
        `refusing to download from ${parsed.hostname}: the address carries no tempauth`,
        undefined,
        undefined,
      );
    }
    return parsed;
  }

  /**
   * Read the response body, refusing a declared or measured size over the cap.
   * A declared length is checked before a byte is read; a stream that grows
   * past the cap is cancelled the moment the running total passes it.
   */
  private async readDownloadBody(resp: Response, host: string, maxBytes: number): Promise<Buffer> {
    const declared = resp.headers.get("content-length");
    const declaredBytes = declared !== null && /^\d+$/.test(declared.trim()) ? Number(declared.trim()) : undefined;
    if (declaredBytes !== undefined && declaredBytes > maxBytes) {
      await resp.body?.cancel().catch(() => {});
      throw new InboundTooLarge(declaredBytes);
    }
    const reader = resp.body?.getReader();
    if (reader === undefined) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new InboundTooLarge(undefined);
        }
        chunks.push(Buffer.from(value));
      }
    } catch (err) {
      if (err instanceof InboundTooLarge) throw err;
      await reader.cancel().catch(() => {});
      throw new TeamsApiError(`GET ${host} failed: the download could not be read`, undefined, undefined);
    }
    return Buffer.concat(chunks);
  }

  private async fetchToken(): Promise<string> {
    const url = `${ENTRA_LOGIN_ROOT}/${encodeURIComponent(this.app.tenant_id)}/oauth2/v2.0/token`;
    const resp = await this.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.app.app_id,
        client_secret: this.app.app_password,
        scope: BOT_FRAMEWORK_SCOPE,
      }).toString(),
    });
    const body = (await resp.json().catch(() => undefined)) as
      | { access_token?: unknown; expires_in?: unknown; error?: unknown }
      | undefined;
    const code = typeof body?.error === "string" ? body.error : undefined;
    if (!resp.ok || typeof body?.access_token !== "string" || body.access_token === "") {
      throw new TeamsApiError(
        `token request for app ${this.app.app_id} failed: HTTP ${resp.status}${code === undefined ? "" : ` (${code})`}`,
        resp.status,
        code,
      );
    }
    const expiresIn = typeof body.expires_in === "number" ? body.expires_in : DEFAULT_TOKEN_LIFETIME_SEC;
    this.cachedToken = { value: body.access_token, expiresAt: this.now() + expiresIn * 1000 };
    return body.access_token;
  }

  private async request(
    method: string,
    ref: ConversationRef,
    activityId: string | undefined,
    activity?: Record<string, unknown>,
  ): Promise<Response> {
    if (!isTrustedServiceUrl(ref.serviceUrl)) {
      throw new TeamsApiError(`refusing to send to untrusted service URL ${ref.serviceUrl}`, undefined, undefined);
    }
    const activities = `${ref.serviceUrl.replace(/\/+$/, "")}/v3/conversations/${encodeURIComponent(ref.conversationId)}/activities`;
    const url = activityId === undefined ? activities : `${activities}/${encodeURIComponent(activityId)}`;
    const headers: Record<string, string> = {};
    let body: string | undefined;
    if (activity !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(activity);
    }
    for (let attempt = 1; ; attempt++) {
      const token = await this.token();
      const resp = await this.fetch(url, {
        method,
        headers: { ...headers, authorization: `Bearer ${token}` },
        body,
      });
      if (resp.ok) return resp;
      if (resp.status === 401 && attempt === 1) {
        await resp.body?.cancel();
        this.cachedToken = undefined;
        continue;
      }
      throw await this.describeFailure(method, url, resp);
    }
  }

  private async describeFailure(method: string, url: string, resp: Response): Promise<TeamsApiError> {
    let code: string | undefined;
    try {
      const body = (await resp.json()) as unknown;
      if (typeof body === "object" && body !== null) {
        const error = (body as { error?: unknown }).error;
        if (typeof error === "object" && error !== null) {
          const value = (error as { code?: unknown }).code;
          if (typeof value === "string") code = value;
        }
      }
    } catch {
      // An empty or non-JSON body carries no code; the status is all there is.
    }
    const suffix = code === undefined ? "" : ` (${code})`;
    return new TeamsApiError(`${method} ${url} failed: HTTP ${resp.status}${suffix}`, resp.status, code);
  }
}
