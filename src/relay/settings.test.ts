// The relay's settings: every variable is read, defaults apply, and a bad
// value is refused without ever repeating what was given.

import { describe, expect, it } from "vitest";
import { readSettings, SettingsError } from "./settings.js";

const LOOKUP_KEY = "11".repeat(32);
const SEAL_KEY = "22".repeat(32);
const ADMIN_TOKEN = "t".repeat(32);
const DATABASE_URL = "postgres://relay:secret@127.0.0.1:5432/relay";

function validEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    CERASE_RELAY_COPY: "a",
    CERASE_RELAY_ADMIN_TOKEN: ADMIN_TOKEN,
    CERASE_RELAY_DATABASE_URL: DATABASE_URL,
    CERASE_RELAY_LOOKUP_KEY: LOOKUP_KEY,
    CERASE_RELAY_SEAL_KEY: SEAL_KEY,
    ...overrides,
  };
}

function settingsError(env: Record<string, string | undefined>): SettingsError {
  try {
    readSettings(env);
  } catch (error) {
    expect(error).toBeInstanceOf(SettingsError);
    return error as SettingsError;
  }
  throw new Error("expected readSettings to throw SettingsError");
}

function expectNoValues(error: SettingsError, values: Array<string | undefined>): void {
  const text = `${error.message}\n${error.stack ?? ""}`;
  for (const value of values) {
    if (value === undefined || value.length < 8) continue;
    expect(text).not.toContain(value);
  }
}

describe("readSettings", () => {
  it("reads every value and defaults both ports", () => {
    const settings = readSettings(validEnv());
    expect(settings.copy).toBe("a");
    expect(settings.port).toBe(7480);
    expect(settings.adminPort).toBe(7481);
    expect(settings.publicUrl).toBeNull();
    expect(settings.adminToken).toBe(ADMIN_TOKEN);
    expect(settings.databaseUrl).toBe(DATABASE_URL);
    expect(Buffer.isBuffer(settings.lookupKey)).toBe(true);
    expect(settings.lookupKey.equals(Buffer.from(LOOKUP_KEY, "hex"))).toBe(true);
    expect(Buffer.isBuffer(settings.sealKey)).toBe(true);
    expect(settings.sealKey.equals(Buffer.from(SEAL_KEY, "hex"))).toBe(true);
  });

  it("reads an explicit copy and explicit ports", () => {
    const settings = readSettings(
      validEnv({
        CERASE_RELAY_COPY: "b",
        CERASE_RELAY_PORT: "9000",
        CERASE_RELAY_ADMIN_PORT: "9001",
      }),
    );
    expect(settings.copy).toBe("b");
    expect(settings.port).toBe(9000);
    expect(settings.adminPort).toBe(9001);
  });

  it("reads an optional public url, strips trailing slashes and treats empty as absent", () => {
    const bare = readSettings(validEnv({ CERASE_RELAY_PUBLIC_URL: "https://relay.example.org///" }));
    expect(bare.publicUrl).toBe("https://relay.example.org");

    const withPath = readSettings(validEnv({ CERASE_RELAY_PUBLIC_URL: "https://relay.example.org/base//" }));
    expect(withPath.publicUrl).toBe("https://relay.example.org/base");

    const withPort = readSettings(validEnv({ CERASE_RELAY_PUBLIC_URL: "https://relay.example.org:8443/base/" }));
    expect(withPort.publicUrl).toBe("https://relay.example.org:8443/base");

    const empty = readSettings(validEnv({ CERASE_RELAY_PUBLIC_URL: "" }));
    expect(empty.publicUrl).toBeNull();
  });

  it("accepts port 0 and 65535, and two zero ports", () => {
    const bounds = readSettings(
      validEnv({
        CERASE_RELAY_PORT: "0",
        CERASE_RELAY_ADMIN_PORT: "65535",
      }),
    );
    expect(bounds.port).toBe(0);
    expect(bounds.adminPort).toBe(65535);

    const bothZero = readSettings(
      validEnv({
        CERASE_RELAY_PORT: "0",
        CERASE_RELAY_ADMIN_PORT: "0",
      }),
    );
    expect(bothZero.port).toBe(0);
    expect(bothZero.adminPort).toBe(0);
  });

  it("refuses a missing, blank or malformed value and names the variable", () => {
    const cases: Array<{ name: string; env: Record<string, string | undefined>; variable: string }> = [
      { name: "missing copy", env: validEnv({ CERASE_RELAY_COPY: undefined }), variable: "CERASE_RELAY_COPY" },
      { name: "blank copy", env: validEnv({ CERASE_RELAY_COPY: "   " }), variable: "CERASE_RELAY_COPY" },
      {
        name: "missing admin token",
        env: validEnv({ CERASE_RELAY_ADMIN_TOKEN: undefined }),
        variable: "CERASE_RELAY_ADMIN_TOKEN",
      },
      {
        name: "blank admin token",
        env: validEnv({ CERASE_RELAY_ADMIN_TOKEN: "   " }),
        variable: "CERASE_RELAY_ADMIN_TOKEN",
      },
      {
        name: "short admin token",
        env: validEnv({ CERASE_RELAY_ADMIN_TOKEN: "SECRET_TOKEN_SHORT_1234567890" }),
        variable: "CERASE_RELAY_ADMIN_TOKEN",
      },
      {
        name: "missing database url",
        env: validEnv({ CERASE_RELAY_DATABASE_URL: undefined }),
        variable: "CERASE_RELAY_DATABASE_URL",
      },
      {
        name: "blank database url",
        env: validEnv({ CERASE_RELAY_DATABASE_URL: "   " }),
        variable: "CERASE_RELAY_DATABASE_URL",
      },
      {
        name: "missing lookup key",
        env: validEnv({ CERASE_RELAY_LOOKUP_KEY: undefined }),
        variable: "CERASE_RELAY_LOOKUP_KEY",
      },
      {
        name: "malformed lookup key",
        env: validEnv({ CERASE_RELAY_LOOKUP_KEY: `SECRET_LOOKUP_KEY_${"zz".repeat(24)}` }),
        variable: "CERASE_RELAY_LOOKUP_KEY",
      },
      {
        name: "missing seal key",
        env: validEnv({ CERASE_RELAY_SEAL_KEY: undefined }),
        variable: "CERASE_RELAY_SEAL_KEY",
      },
      {
        name: "malformed seal key",
        env: validEnv({ CERASE_RELAY_SEAL_KEY: "12".repeat(31) }),
        variable: "CERASE_RELAY_SEAL_KEY",
      },
      {
        name: "public url not https",
        env: validEnv({ CERASE_RELAY_PUBLIC_URL: "http://relay.example.org" }),
        variable: "CERASE_RELAY_PUBLIC_URL",
      },
      {
        name: "public url not a url",
        env: validEnv({ CERASE_RELAY_PUBLIC_URL: "not a url" }),
        variable: "CERASE_RELAY_PUBLIC_URL",
      },
      {
        name: "public url without host",
        env: validEnv({ CERASE_RELAY_PUBLIC_URL: "https://" }),
        variable: "CERASE_RELAY_PUBLIC_URL",
      },
      {
        name: "public url with user",
        env: validEnv({ CERASE_RELAY_PUBLIC_URL: "https://user:pass@relay.example.org" }),
        variable: "CERASE_RELAY_PUBLIC_URL",
      },
      {
        name: "public url with query",
        env: validEnv({ CERASE_RELAY_PUBLIC_URL: "https://relay.example.org/?a=1" }),
        variable: "CERASE_RELAY_PUBLIC_URL",
      },
      {
        name: "public url with hash",
        env: validEnv({ CERASE_RELAY_PUBLIC_URL: "https://relay.example.org/#x" }),
        variable: "CERASE_RELAY_PUBLIC_URL",
      },
    ];
    for (const item of cases) {
      const error = settingsError(item.env);
      expect(error.names, item.name).toContain(item.variable);
      expectNoValues(error, Object.values(item.env));
    }
  });

  it("lists every wrong variable at once and never puts a value in the message or stack", () => {
    const planted: Record<string, string> = {
      CERASE_RELAY_COPY: "SECRET_COPY_VALUE_9f3a",
      CERASE_RELAY_PORT: "SECRET_PORT_VALUE_4c7b",
      CERASE_RELAY_ADMIN_PORT: "SECRET_ADMIN_PORT_VALUE_2d8e",
      CERASE_RELAY_ADMIN_TOKEN: "SECRET_ADMIN_TOKEN_VALUE_1a2b",
      CERASE_RELAY_DATABASE_URL: "SECRET_DATABASE_URL_VALUE_6e7f",
      CERASE_RELAY_LOOKUP_KEY: "SECRET_LOOKUP_KEY_VALUE_8a9b",
      CERASE_RELAY_SEAL_KEY: "SECRET_SEAL_KEY_VALUE_0c1d",
      CERASE_RELAY_PUBLIC_URL: "SECRET_PUBLIC_URL_VALUE_3f4a",
    };
    const error = settingsError(planted);
    expect([...error.names].sort()).toEqual(Object.keys(planted).sort());
    const text = `${error.message}\n${error.stack ?? ""}`;
    for (const value of Object.values(planted)) expect(text).not.toContain(value);
  });

  it("refuses equal lookup and seal keys and names both", () => {
    const key = "ab".repeat(32);
    const error = settingsError(
      validEnv({
        CERASE_RELAY_LOOKUP_KEY: key,
        CERASE_RELAY_SEAL_KEY: key,
      }),
    );
    expect([...error.names].sort()).toEqual(["CERASE_RELAY_LOOKUP_KEY", "CERASE_RELAY_SEAL_KEY"]);
    expectNoValues(error, [key]);
  });

  it("refuses an unknown copy name", () => {
    const error = settingsError(validEnv({ CERASE_RELAY_COPY: "c" }));
    expect(error.names).toContain("CERASE_RELAY_COPY");
  });

  it("refuses a port outside 0 to 65535 or not a number", () => {
    const cases: Array<[string, string]> = [
      ["CERASE_RELAY_PORT", "-1"],
      ["CERASE_RELAY_PORT", "65536"],
      ["CERASE_RELAY_PORT", "not-a-number"],
      ["CERASE_RELAY_PORT", "7480.5"],
      ["CERASE_RELAY_ADMIN_PORT", "-1"],
      ["CERASE_RELAY_ADMIN_PORT", "65536"],
      ["CERASE_RELAY_ADMIN_PORT", "not-a-number"],
      ["CERASE_RELAY_ADMIN_PORT", "7480.5"],
    ];
    for (const [variable, value] of cases) {
      const error = settingsError(validEnv({ [variable]: value }));
      expect(error.names).toContain(variable);
      expectNoValues(error, [value]);
    }
  });

  it("refuses the same non-zero port twice", () => {
    const error = settingsError(
      validEnv({
        CERASE_RELAY_PORT: "7480",
        CERASE_RELAY_ADMIN_PORT: "7480",
      }),
    );
    expect([...error.names].sort()).toEqual(["CERASE_RELAY_ADMIN_PORT", "CERASE_RELAY_PORT"]);
  });
});
