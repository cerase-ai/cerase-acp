// The relay's settings: every variable is read, defaults apply, and a bad
// value is refused without ever repeating what was given.

export interface RelaySettings {
  copy: "a" | "b";
  port: number;
  adminPort: number;
  adminToken: string;
  databaseUrl: string;
  publicUrl?: string | null;
  lookupKey: Buffer;
  sealKey: Buffer;
}

export class SettingsError extends Error {
  readonly names: string[];

  constructor(names: string[]) {
    const unique = [...new Set(names)];
    super(`invalid relay settings: ${unique.join(", ")}`);
    this.name = "SettingsError";
    this.names = unique;
  }
}

const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const MIN_ADMIN_TOKEN_LENGTH = 32;

function isDatabaseUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return (url.protocol === "postgres:" || url.protocol === "postgresql:") && url.hostname.length > 0;
  } catch {
    return false;
  }
}

function readPort(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  add: (name: string) => void,
): number | null {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    add(name);
    return null;
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0 || value > 65535) {
    add(name);
    return null;
  }
  return value;
}

function readPublicUrl(env: Record<string, string | undefined>, add: (name: string) => void): string | null {
  const raw = env.CERASE_RELAY_PUBLIC_URL;
  if (raw === undefined) return null;
  const text = raw.trim();
  if (text.length === 0) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    add("CERASE_RELAY_PUBLIC_URL");
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname.length === 0 ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    add("CERASE_RELAY_PUBLIC_URL");
    return null;
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

export function readSettings(env: Record<string, string | undefined>): RelaySettings {
  const names: string[] = [];
  const add = (name: string): void => {
    if (!names.includes(name)) names.push(name);
  };
  const required = (name: string): string | null => {
    const value = env[name];
    if (typeof value !== "string") {
      add(name);
      return null;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      add(name);
      return null;
    }
    return trimmed;
  };

  const copyText = required("CERASE_RELAY_COPY");
  let copy: "a" | "b" | null = null;
  if (copyText !== null) {
    if (copyText === "a" || copyText === "b") copy = copyText;
    else add("CERASE_RELAY_COPY");
  }

  const adminToken = required("CERASE_RELAY_ADMIN_TOKEN");
  if (adminToken !== null && adminToken.length < MIN_ADMIN_TOKEN_LENGTH) add("CERASE_RELAY_ADMIN_TOKEN");

  const databaseUrl = required("CERASE_RELAY_DATABASE_URL");
  if (databaseUrl !== null && !isDatabaseUrl(databaseUrl)) add("CERASE_RELAY_DATABASE_URL");

  const lookupText = required("CERASE_RELAY_LOOKUP_KEY");
  let lookupKey: Buffer | null = null;
  if (lookupText !== null) {
    if (HEX_KEY.test(lookupText)) lookupKey = Buffer.from(lookupText, "hex");
    else add("CERASE_RELAY_LOOKUP_KEY");
  }

  const sealText = required("CERASE_RELAY_SEAL_KEY");
  let sealKey: Buffer | null = null;
  if (sealText !== null) {
    if (HEX_KEY.test(sealText)) sealKey = Buffer.from(sealText, "hex");
    else add("CERASE_RELAY_SEAL_KEY");
  }

  const port = readPort(env, "CERASE_RELAY_PORT", 7480, add);
  const adminPort = readPort(env, "CERASE_RELAY_ADMIN_PORT", 7481, add);
  const publicUrl = readPublicUrl(env, add);

  if (lookupKey !== null && sealKey !== null && lookupKey.equals(sealKey)) {
    add("CERASE_RELAY_LOOKUP_KEY");
    add("CERASE_RELAY_SEAL_KEY");
  }
  if (port !== null && adminPort !== null && port !== 0 && adminPort !== 0 && port === adminPort) {
    add("CERASE_RELAY_PORT");
    add("CERASE_RELAY_ADMIN_PORT");
  }

  if (names.length > 0) throw new SettingsError(names);

  return {
    copy: copy!,
    port: port!,
    adminPort: adminPort!,
    adminToken: adminToken!,
    databaseUrl: databaseUrl!,
    publicUrl,
    lookupKey: lookupKey!,
    sealKey: sealKey!,
  };
}
