/**
 * The 80-byte WHAT header, in Bitcoin's exact wire format, so that unmodified
 * SHA-256d hardware can mine it.
 *
 * Mirrors `lib/what/header.ak` in proofofwhat/contracts.
 *
 * | offset | bytes | field       |
 * |--------|-------|-------------|
 * |      0 |     4 | version     | little-endian; low bits free for rolling
 * |      4 |    32 | prev_hash   | internal order, as SHA-256d produces it
 * |     36 |    32 | merkle_root | SHA-256d of the coinbase commitment
 * |     68 |     4 | time        | little-endian; informational only
 * |     72 |     4 | bits        | compact target, little-endian
 * |     76 |     4 | nonce       | little-endian; free search space
 */

import { sha256d } from "./hash.js";
import { decodeBits, encodeBits } from "./target.js";

export const HEADER_LENGTH = 80;

export interface Header {
  version: number;
  /** 32 bytes, internal order — equal to the tip's hash. */
  prevHash: Uint8Array;
  /** 32 bytes — SHA-256d of the coinbase commitment. */
  merkleRoot: Uint8Array;
  /** Seconds, as Bitcoin counts them. The chain does not trust this. */
  time: number;
  /** The target the header commits to. */
  target: bigint;
  nonce: number;
}

function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}

function readU32le(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

export function serialiseHeader(h: Header): Uint8Array {
  if (h.prevHash.length !== 32) throw new Error("prev_hash must be 32 bytes");
  if (h.merkleRoot.length !== 32) throw new Error("merkle_root must be 32 bytes");

  const out = new Uint8Array(HEADER_LENGTH);
  out.set(u32le(h.version), 0);
  out.set(h.prevHash, 4);
  out.set(h.merkleRoot, 36);
  out.set(u32le(h.time), 68);
  out.set(encodeBits(h.target), 72);
  out.set(u32le(h.nonce), 76);
  return out;
}

export function parseHeader(header: Uint8Array): Header {
  if (header.length !== HEADER_LENGTH) {
    throw new Error(`header must be ${HEADER_LENGTH} bytes, got ${header.length}`);
  }
  return {
    version: readU32le(header, 0),
    prevHash: header.slice(4, 36),
    merkleRoot: header.slice(36, 68),
    time: readU32le(header, 68),
    target: decodeBits(header.slice(72, 76)),
    nonce: readU32le(header, 76),
  };
}

/** SHA-256d of the header, in internal byte order — the chain's block id. */
export function headerHash(header: Uint8Array): Uint8Array {
  return sha256d(header);
}
