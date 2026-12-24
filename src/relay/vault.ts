// Lookup keys that tell values apart without keeping them, and sealed strings
// that open only with the right key and context.

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = "v1.";
const BASE64URL = /^[A-Za-z0-9_-]+$/;

function encodeParts(parts: string[]): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const bytes = Buffer.from(part, "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length, 0);
    chunks.push(length, bytes);
  }
  return Buffer.concat(chunks);
}

export class Vault {
  private readonly lookupKey: Buffer;
  private readonly sealKey: Buffer;

  constructor(keys: { lookupKey: Buffer; sealKey: Buffer }) {
    if (!Buffer.isBuffer(keys.lookupKey) || keys.lookupKey.length !== KEY_BYTES) {
      throw new Error("lookup key must be 32 bytes");
    }
    if (!Buffer.isBuffer(keys.sealKey) || keys.sealKey.length !== KEY_BYTES) {
      throw new Error("seal key must be 32 bytes");
    }
    this.lookupKey = Buffer.from(keys.lookupKey);
    this.sealKey = Buffer.from(keys.sealKey);
  }

  /** A stable hex HMAC over length-prefixed parts. */
  lookup(parts: string[]): string {
    return createHmac("sha256", this.lookupKey).update(encodeParts(parts)).digest("hex");
  }

  /** Seal a string with AES-256-GCM, binding the context as additional data. */
  seal(text: string, context: string[]): string {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.sealKey, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(encodeParts(context));
    const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${VERSION}${Buffer.concat([nonce, ciphertext, tag]).toString("base64url")}`;
  }

  /** Open a sealed string with the same key and context, or answer null. */
  unseal(sealed: string, context: string[]): string | null {
    if (!sealed.startsWith(VERSION)) return null;
    const body = sealed.slice(VERSION.length);
    if (body.length === 0 || !BASE64URL.test(body)) return null;
    const payload = Buffer.from(body, "base64url");
    if (payload.length < NONCE_BYTES + TAG_BYTES) return null;
    const nonce = payload.subarray(0, NONCE_BYTES);
    const tag = payload.subarray(payload.length - TAG_BYTES);
    const ciphertext = payload.subarray(NONCE_BYTES, payload.length - TAG_BYTES);
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.sealKey, nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(encodeParts(context));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } catch {
      return null;
    }
  }
}
