import { createHash } from "node:crypto";

/** SHA-256d — Bitcoin's double hash, and the only hash a miner computes. */
export function sha256d(data: Uint8Array): Uint8Array {
  const once = createHash("sha256").update(data).digest();
  return new Uint8Array(createHash("sha256").update(once).digest());
}

export function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error(`odd-length hex: ${hex.length} chars`);
  if (!/^[0-9a-fA-F]*$/.test(hex)) throw new Error("not hex");
  return new Uint8Array(Buffer.from(hex, "hex"));
}

/**
 * Reverse a byte string. Bitcoin displays hashes in the opposite order to the
 * one it serialises them in, and Stratum reverses things again on top of that,
 * so this gets used more than it should have to.
 */
export function reverse(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes).reverse();
}

/** A hash in the order block explorers print it: reversed. */
export function displayHash(hash: Uint8Array): string {
  return toHex(reverse(hash));
}

export function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
