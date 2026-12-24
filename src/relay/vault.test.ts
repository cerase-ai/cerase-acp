// The vault: lookup keys that tell values apart without keeping them, and
// sealed strings that open only with the right key and context.

import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Vault } from "./vault.js";

function makeVault(): Vault {
  return new Vault({ lookupKey: randomBytes(32), sealKey: randomBytes(32) });
}

describe("Vault", () => {
  it("refuses lookup and seal keys that are not 32 bytes", () => {
    const key = randomBytes(32);
    expect(() => new Vault({ lookupKey: randomBytes(31), sealKey: key })).toThrow();
    expect(() => new Vault({ lookupKey: randomBytes(33), sealKey: key })).toThrow();
    expect(() => new Vault({ lookupKey: Buffer.alloc(0), sealKey: key })).toThrow();
    expect(() => new Vault({ lookupKey: key, sealKey: randomBytes(31) })).toThrow();
    expect(() => new Vault({ lookupKey: key, sealKey: randomBytes(33) })).toThrow();
    expect(() => new Vault({ lookupKey: key, sealKey: Buffer.alloc(0) })).toThrow();
  });

  it("looks up with a stable hex HMAC that keeps parts apart", () => {
    const vault = makeVault();
    const other = makeVault();

    const one = vault.lookup(["a", "bc"]);
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(vault.lookup(["a", "bc"])).toBe(one);
    expect(vault.lookup(["ab", "c"])).not.toBe(one);
    expect(vault.lookup(["bc", "a"])).not.toBe(one);
    expect(vault.lookup(["a", "bc", ""])).not.toBe(one);
    expect(vault.lookup(["a"])).not.toBe(one);
    expect(vault.lookup([])).toMatch(/^[0-9a-f]{64}$/);
    expect(vault.lookup(["a", "bc"])).not.toBe(other.lookup(["a", "bc"]));
  });

  it("seals with v1, a 12-byte nonce, the ciphertext and the tag, and two seals differ", () => {
    const vault = makeVault();
    const first = vault.seal("hello world", ["routes", "chat-1"]);
    const second = vault.seal("hello world", ["routes", "chat-1"]);

    expect(first).toMatch(/^v1\.[A-Za-z0-9_-]+$/);
    expect(first).not.toContain("=");
    expect(first).not.toBe(second);
    expect(first).not.toContain("hello");

    const payload = Buffer.from(first.slice("v1.".length), "base64url");
    expect(payload).toHaveLength(12 + Buffer.byteLength("hello world", "utf8") + 16);
    expect(vault.unseal(first, ["routes", "chat-1"])).toBe("hello world");
    expect(vault.unseal(second, ["routes", "chat-1"])).toBe("hello world");
  });

  it("opens only with the same context, key and untouched bytes", () => {
    const vault = makeVault();
    const other = makeVault();
    const sealed = vault.seal("secret text", ["routes", "machine-1", "route-1"]);

    expect(vault.unseal(sealed, ["routes", "machine-1", "route-1"])).toBe("secret text");
    expect(vault.unseal(sealed, ["routes", "machine-1", "route-2"])).toBeNull();
    expect(vault.unseal(sealed, ["routes", "machine-2", "route-1"])).toBeNull();
    expect(vault.unseal(sealed, ["other", "machine-1", "route-1"])).toBeNull();
    expect(vault.unseal(sealed, [])).toBeNull();
    expect(other.unseal(sealed, ["routes", "machine-1", "route-1"])).toBeNull();

    const payload = Buffer.from(sealed.slice("v1.".length), "base64url");
    for (const index of [0, 11, 12, payload.length - 1]) {
      const changed = Buffer.from(payload);
      changed[index] = changed[index]! ^ 0x01;
      expect(vault.unseal(`v1.${changed.toString("base64url")}`, ["routes", "machine-1", "route-1"])).toBeNull();
    }

    for (const malformed of [
      "",
      "v1.",
      "v2.AAAAAAAAAAAAAAAA",
      "v1.not*base64",
      "v1.AAAA",
      `v1.${payload.subarray(0, payload.length - 1).toString("base64url")}`,
    ]) {
      expect(vault.unseal(malformed, ["routes", "machine-1", "route-1"])).toBeNull();
    }
  });
});
