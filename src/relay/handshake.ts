// Who a box is, and how it proves it: an Ed25519 key and a signed challenge.

import { sign as cryptoSign, verify as cryptoVerify, generateKeyPairSync, type KeyObject } from "node:crypto";

export interface MachineKey {
  publicKey: KeyObject;
  privateKey: KeyObject;
}

export interface ProofFields {
  version: number;
  copy: string;
  nonce: string;
  keyId: string;
}

/** Make an Ed25519 key pair for a box. */
export function makeMachineKey(): MachineKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { publicKey, privateKey };
}

function proofText(fields: ProofFields): string {
  return `cerase-relay\n${fields.version}\n${fields.copy}\n${fields.nonce}\n${fields.keyId}`;
}

/** Sign the exact text the relay checks for a proof. */
export function signProof(fields: ProofFields & { privateKey: KeyObject }): string {
  const text = Buffer.from(proofText(fields), "utf8");
  return cryptoSign(null, text, fields.privateKey).toString("base64url");
}

/** Check a proof signature against a public key and its challenge fields. */
export function verifyProof(fields: ProofFields & { publicKey: KeyObject; signature: string }): boolean {
  try {
    const text = Buffer.from(proofText(fields), "utf8");
    return cryptoVerify(null, text, fields.publicKey, Buffer.from(fields.signature, "base64url"));
  } catch {
    return false;
  }
}
