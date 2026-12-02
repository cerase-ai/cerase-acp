// The Bot Framework signs every request it sends a bot, and the listener has
// to check that signature before it trusts the activity. Without the check
// anyone who knows the URL could post an activity naming any person, and the
// adapter would answer as that person's assistant, with their memory and their
// tools. The signing keys rotate, so they are fetched from the published OpenID
// metadata and kept only as long as the keys response allows: keeping them
// forever would refuse valid requests the day they rotate, and fetching them on
// every request would make the channel depend on a network that may be down.

import { createPublicKey, type KeyObject, verify as verifySignature } from "node:crypto";

/** The one issuer a Bot Framework token may name. */
export const BOT_FRAMEWORK_ISSUER = "https://api.botframework.com";

/** Where the Bot Framework publishes the document that names its signing keys. */
export const BOT_FRAMEWORK_OPENID_METADATA_URL = "https://login.botframework.com/v1/.well-known/openidconfiguration";

/** The endorsement a signing key needs before it may vouch for a Teams request. */
export const TEAMS_CHANNEL_ID = "msteams";

/** A request that did not verify, for any reason. The message says which check failed. */
export class TeamsRequestNotVerified extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamsRequestNotVerified";
  }
}

export interface BotFrameworkKeysOptions {
  metadataUrl?: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

export interface BotFrameworkKey {
  key: KeyObject;
  endorsements: string[];
}

// A key the Bot Framework has published but this process has not seen yet is
// worth one fetch, at most once every five minutes: a key that rotated into
// use would otherwise be refused until the kept keys expire, and a stream of
// requests naming an unpublished kid would otherwise fetch on every one.
const MIN_REFRESH_INTERVAL_MS = 5 * 60_000;
const DEFAULT_MAX_AGE_MS = 60 * 60_000;

interface KeptKeys {
  keys: Map<string, BotFrameworkKey>;
  expiresAt: number;
}

/**
 * The Bot Framework's signing keys, with the cache the keys response itself
 * declares. Concurrent callers share one refresh, and a refresh that fails
 * leaves the keys already kept in place.
 */
export class BotFrameworkKeys {
  private readonly metadataUrl: string;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private kept: KeptKeys | undefined;
  private lastRefresh: number | undefined;
  private refreshing: Promise<void> | undefined;

  constructor(options: BotFrameworkKeysOptions = {}) {
    this.metadataUrl = options.metadataUrl ?? BOT_FRAMEWORK_OPENID_METADATA_URL;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  /**
   * The key published under `kid`, or undefined when it is not published.
   * Refreshes when nothing is kept or the kept keys have expired, and again
   * once for an unknown key when the last refresh is old enough.
   */
  async find(kid: string): Promise<BotFrameworkKey | undefined> {
    if (this.kept === undefined || this.kept.expiresAt <= this.now()) {
      await this.refresh();
    }
    const found = this.kept?.keys.get(kid);
    if (found !== undefined) return found;
    if (this.lastRefresh === undefined || this.now() - this.lastRefresh >= MIN_REFRESH_INTERVAL_MS) {
      await this.refresh();
    }
    return this.kept?.keys.get(kid);
  }

  private async refresh(): Promise<void> {
    if (this.refreshing !== undefined) {
      await this.refreshing;
      return;
    }
    const pending = this.fetchKeys();
    this.refreshing = pending;
    try {
      await pending;
    } finally {
      if (this.refreshing === pending) this.refreshing = undefined;
    }
  }

  private async fetchKeys(): Promise<void> {
    // Stamped before the fetch, so a refresh that fails also counts against the
    // five minutes: otherwise every request naming an unknown kid would fetch
    // again while the Bot Framework is failing.
    this.lastRefresh = this.now();
    const metadataResponse = await this.fetch(this.metadataUrl);
    if (!metadataResponse.ok) {
      throw new TeamsRequestNotVerified(`Bot Framework OpenID metadata not fetched: HTTP ${metadataResponse.status}`);
    }
    const metadata = (await metadataResponse.json()) as { jwks_uri?: unknown } | undefined;
    const jwksUri = this.keysUrl(metadata?.jwks_uri);
    const keysResponse = await this.fetch(jwksUri);
    if (!keysResponse.ok) {
      throw new TeamsRequestNotVerified(`Bot Framework signing keys not fetched: HTTP ${keysResponse.status}`);
    }
    const document = (await keysResponse.json()) as { keys?: unknown } | undefined;
    const keys = new Map<string, BotFrameworkKey>();
    if (Array.isArray(document?.keys)) {
      for (const entry of document.keys) {
        const parsed = this.parseKey(entry);
        if (parsed !== undefined) keys.set(parsed.kid, parsed.key);
      }
    }
    const cacheControl = keysResponse.headers.get("cache-control") ?? "";
    const maxAge = /max-age=(\d+)/.exec(cacheControl);
    const duration = maxAge ? Number(maxAge[1]) * 1000 : DEFAULT_MAX_AGE_MS;
    this.kept = { keys, expiresAt: this.now() + duration };
  }

  /** The keys document address the metadata names, refused unless it is an https URL. */
  private keysUrl(value: unknown): string {
    if (typeof value !== "string") {
      throw new TeamsRequestNotVerified("Bot Framework OpenID metadata names no jwks_uri");
    }
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new TeamsRequestNotVerified("Bot Framework OpenID metadata names a jwks_uri that is not a URL");
    }
    if (parsed.protocol !== "https:") {
      throw new TeamsRequestNotVerified("Bot Framework OpenID metadata names a jwks_uri that is not https");
    }
    return parsed.toString();
  }

  /** One published key, or undefined when the entry is malformed or cannot be imported. */
  private parseKey(entry: unknown): { kid: string; key: BotFrameworkKey } | undefined {
    if (typeof entry !== "object" || entry === null) return undefined;
    const candidate = entry as { kty?: unknown; kid?: unknown; n?: unknown; e?: unknown; endorsements?: unknown };
    if (candidate.kty !== "RSA") return undefined;
    if (typeof candidate.kid !== "string" || candidate.kid === "") return undefined;
    if (typeof candidate.n !== "string" || typeof candidate.e !== "string") return undefined;
    const endorsements = Array.isArray(candidate.endorsements)
      ? candidate.endorsements.filter((value): value is string => typeof value === "string")
      : [];
    try {
      const key = createPublicKey({ key: { kty: "RSA", n: candidate.n, e: candidate.e }, format: "jwk" });
      return { kid: candidate.kid, key: { key, endorsements } };
    } catch {
      // One bad key in the document must not hide the others.
      return undefined;
    }
  }
}

export interface VerifiedTeamsToken {
  appId: string;
  serviceUrl: string;
}

function parseSegment(segment: string | undefined): Record<string, unknown> {
  if (segment === undefined || segment === "") throw new Error("empty segment");
  const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
  return parsed as Record<string, unknown>;
}

/**
 * Verifies the `Authorization` header of a request the Bot Framework says it
 * sent. Refuses anything that is not a token signed by the Bot Framework for
 * one of `appIds`, carrying a Teams endorsement and a service URL. The reason
 * names the check that failed but never carries the token or a part of it.
 */
export async function verifyTeamsToken(
  header: string | undefined,
  appIds: readonly string[],
  keys: BotFrameworkKeys,
  now: () => number = Date.now,
): Promise<VerifiedTeamsToken> {
  if (appIds.length === 0) {
    throw new TeamsRequestNotVerified("no Teams app id is served here, so no request can be verified");
  }

  const raw = (header ?? "").trim();
  if (raw === "") throw new TeamsRequestNotVerified("Authorization header missing");
  const match = /^Bearer\s+(\S+)$/i.exec(raw);
  const token = match?.[1];
  if (token === undefined) throw new TeamsRequestNotVerified("Authorization header is not `Bearer <token>`");

  const segments = token.split(".");
  if (segments.length !== 3) {
    throw new TeamsRequestNotVerified("token is malformed: it is not three dot-separated segments");
  }
  let head: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    head = parseSegment(segments[0]);
    claims = parseSegment(segments[1]);
  } catch {
    throw new TeamsRequestNotVerified("token is malformed: its header or payload is not base64url JSON");
  }

  if (head.alg !== "RS256") throw new TeamsRequestNotVerified("token is not signed with RS256");
  const kid = head.kid;
  if (typeof kid !== "string" || kid === "") {
    throw new TeamsRequestNotVerified("token header names no signing key");
  }

  const published = await keys.find(kid);
  if (published === undefined) {
    throw new TeamsRequestNotVerified("token's signing key is not published by the Bot Framework");
  }

  const signature = Buffer.from(segments[2] ?? "", "base64url");
  if (signature.length === 0) throw new TeamsRequestNotVerified("token signature is empty");
  let signed = false;
  try {
    signed = verifySignature("RSA-SHA256", Buffer.from(`${segments[0]}.${segments[1]}`), published.key, signature);
  } catch {
    signed = false;
  }
  if (!signed) throw new TeamsRequestNotVerified("token signature does not verify");

  if (claims.iss !== BOT_FRAMEWORK_ISSUER) {
    throw new TeamsRequestNotVerified("token issuer is not the Bot Framework");
  }

  const audience = claims.aud;
  const appId =
    typeof audience === "string"
      ? appIds.find((candidate) => candidate.toLowerCase() === audience.toLowerCase())
      : undefined;
  if (appId === undefined) {
    throw new TeamsRequestNotVerified("token audience is not an app id served here");
  }

  // 300 seconds is the clock tolerance: two machines that disagree by a few
  // minutes are not an attack.
  const nowSeconds = now() / 1000;
  const expires = claims.exp;
  if (typeof expires !== "number" || nowSeconds > expires + 300) {
    throw new TeamsRequestNotVerified("token has no expiry or has expired");
  }
  const notBefore = claims.nbf;
  if (typeof notBefore === "number" && nowSeconds < notBefore - 300) {
    throw new TeamsRequestNotVerified("token is not valid yet");
  }

  if (!published.endorsements.includes(TEAMS_CHANNEL_ID)) {
    throw new TeamsRequestNotVerified("token's signing key is not endorsed for Teams");
  }

  const serviceUrl = claims.serviceurl;
  if (typeof serviceUrl !== "string" || serviceUrl === "") {
    throw new TeamsRequestNotVerified("token carries no service URL");
  }

  return { appId, serviceUrl };
}
