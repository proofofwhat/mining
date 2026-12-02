/**
 * Targets, and Bitcoin's compact "nBits" encoding of them.
 *
 * Mirrors `lib/what/header.ak` in proofofwhat/contracts. A target is a 256-bit integer; a
 * header is valid when its SHA-256d, read as a little-endian number, is at or
 * below it. Larger target = easier.
 */

import { DIFFICULTY_ONE_TARGET, HASHES_PER_DIFFICULTY, POW_LIMIT } from "./parameters.js";

/**
 * Decode the 4-byte compact target as it appears in a header (little-endian).
 *
 * The field is a 32-bit word 0xEEMMMMMM: a one-byte exponent and a 24-bit
 * mantissa, meaning `mantissa * 256^(exponent - 3)`. The validator rejects a
 * set sign bit, a zero mantissa, and an exponent outside [3, 32]; this throws
 * on exactly the same inputs so the two never disagree about validity.
 */
export function decodeBits(bits: Uint8Array): bigint {
  if (bits.length !== 4) throw new Error(`nBits must be 4 bytes, got ${bits.length}`);

  const compact = bits[0]! | (bits[1]! << 8) | (bits[2]! << 16) | (bits[3]! << 24);
  const exponent = compact >>> 24;
  const mantissa = compact & 0xffffff;

  if (mantissa === 0) throw new Error("nBits mantissa is zero: every hash would win");
  if (mantissa >= 0x800000) throw new Error("nBits sign bit is set: target would be negative");
  if (exponent < 3) throw new Error(`nBits exponent ${exponent} below 3`);
  if (exponent > 32) throw new Error(`nBits exponent ${exponent} would exceed 256 bits`);

  return BigInt(mantissa) * 256n ** BigInt(exponent - 3);
}

/**
 * Encode a target as 4 little-endian nBits bytes, rounding *down* to the
 * nearest representable value.
 *
 * Rounding down matters: the validator requires the committed target to be no
 * easier than allowed, so rounding up would produce headers it rejects. The
 * cost is that a miner is handed a target at most one part in 32,768 harder
 * than the one it was entitled to, and usually far closer than that.
 */
export function encodeBits(target: bigint): Uint8Array {
  if (target <= 0n) throw new Error(`target must be positive, got ${target}`);

  // Smallest exponent that fits the mantissa in 23 bits with the sign bit
  // clear. Being the smallest, it also leaves the mantissa at or above 2^15,
  // so the encoding never discards more than one part in 32,768.
  let exponent = 3;
  let mantissa = target;
  while (mantissa >= 0x800000n) {
    mantissa /= 256n;
    exponent += 1;
  }
  if (exponent > 32) throw new Error(`target ${target} exceeds what nBits can encode`);

  const compact = (exponent << 24) | Number(mantissa);
  return new Uint8Array([compact & 0xff, (compact >>> 8) & 0xff, (compact >>> 16) & 0xff, exponent]);
}

/** The target a header's nBits field commits to, round-tripped through nBits. */
export function roundToBits(target: bigint): bigint {
  return decodeBits(encodeBits(target));
}

/**
 * Read a SHA-256d as Bitcoin does: a little-endian 256-bit number, so the
 * leading zero bytes a miner searches for sit at the end of the byte string.
 */
export function hashToNumber(hash: Uint8Array): bigint {
  let n = 0n;
  for (let i = hash.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(hash[i]!);
  return n;
}

/** Did this hash meet the target? */
export function meetsTarget(hash: Uint8Array, target: bigint): boolean {
  return hashToNumber(hash) <= target;
}

/**
 * The target as 32 big-endian bytes, for `meetsTargetBytes`.
 */
export function targetToBytes(target: bigint): Uint8Array {
  if (target < 0n || target >= 1n << 256n) throw new Error("target does not fit 256 bits");
  const out = new Uint8Array(32);
  let n = target;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

/**
 * The same comparison as `meetsTarget`, without touching BigInt.
 *
 * This is the miner's inner loop, run once per hash, and converting 32 bytes
 * into a BigInt there costs several times more than the two SHA-256 rounds it
 * is judging — it held a worker pool to 2.2 MH/s where this reaches the rate
 * the hashing alone can sustain.
 *
 * A SHA-256d is read little-endian, so the most significant byte is the last
 * one. Walking down from there and stopping at the first difference is an
 * ordinary lexicographic compare, and almost always exits on the first byte.
 */
export function meetsTargetBytes(hash: Uint8Array, targetBytes: Uint8Array): boolean {
  for (let i = 0; i < 32; i++) {
    const h = hash[31 - i]!;
    const t = targetBytes[i]!;
    if (h !== t) return h < t;
  }
  return true; // exactly equal to the target, which counts
}

/**
 * Bitcoin-style difficulty: how many times harder than difficulty 1.
 *
 * Below 1 as well as above it. Now that the target is not clamped at
 * difficulty 1, a chain with little hashpower behind it sits legitimately
 * below — a devnet runs at about 1e-10 — and that has to be readable rather
 * than rounded away.
 *
 * Both operands are under 2^256, well inside a double's range, so this
 * divides them as floats and keeps full relative precision at any scale. The
 * previous fixed-point version scaled by a million and divided as integers,
 * which truncated every difficulty below 1e-6 to exactly zero.
 */
export function difficultyOf(target: bigint): number {
  if (target <= 0n) return Infinity;
  return Number(DIFFICULTY_ONE_TARGET) / Number(target);
}

/** Expected hashes to find one block at this target. */
export function expectedHashes(target: bigint): bigint {
  return (1n << 256n) / (target + 1n);
}

/**
 * Hashrate implied by a block found at `target` after `seconds`. This is the
 * estimator behind the published figure in whitepaper section 9, applied to a
 * single block; a real series smooths it over many.
 */
export function impliedHashrate(target: bigint, seconds: number): number {
  if (seconds <= 0) return Infinity;
  return Number(expectedHashes(target)) / seconds;
}

/**
 * One block in a hashrate window: the target it was *found* at, and the
 * Cardano-attested time of the block that recorded it.
 *
 * The target is the committed one out of the header, not the base target in
 * force — a block overdue enough to have been won against a loosened target
 * did less work than the base would imply, and the estimator must say so.
 */
export interface WorkSample {
  target: bigint;
  /** POSIX ms, as attested in the tip datum. No miner-reported time. */
  time: number;
}

/** A hashrate estimate over a window, with the spread that belongs beside it. */
export interface HashrateWindow {
  /** Hashes a second, bias-corrected. Null when the window is too short. */
  hashrate: number | null;
  /** n: how many blocks were in the window. */
  blocks: number;
  /** Relative standard deviation, 1 / sqrt(n - 2). Null below n = 3. */
  spread: number | null;
  /** Seconds the window spans, by attested time. */
  seconds: number;
  /** Attested time of the window's last block, POSIX ms. */
  endedAt: number | null;
}

/**
 * The hashrate estimator whitepaper section 9 fixes, over a window of blocks.
 *
 * Section 9, in its own words: "Each block contributes work of its difficulty
 * times 2^32 expected hashes, and an estimate over a window of n blocks is the
 * sum of that work divided by the Cardano-attested seconds the window spans —
 * no miner-reported time enters it. Discovery is Poisson, so the naive ratio
 * reads n/(n-1) high and carries a relative standard deviation near
 * 1/sqrt(n-2); the estimator corrects that bias, and the spread belongs beside
 * the figure."
 *
 * So: sum the work of all n blocks, divide by the span, and multiply by
 * (n-1)/n. The correction is not cosmetic — n blocks of work are summed but
 * only n-1 intervals of time separate them, and at the six-block window the
 * naive figure reads twenty per cent high.
 *
 * `samples` is oldest first. Fewer than two blocks, or a window with no
 * elapsed time, yields a null hashrate rather than a number: a span of zero is
 * what a chain of one block looks like, and infinity is not a reading. The
 * spread is null below three blocks, where 1/sqrt(n-2) is not defined, and the
 * caller must render a figure with no spread as the unqualified estimate it is.
 *
 * What this cannot do is read as zero. The window ends at its last block, so a
 * chain nobody is mining keeps reporting the hashrate of whenever it was last
 * mined — `endedAt` is how a caller says so, and a reading whose window closed
 * hours ago must be labelled with that rather than presented as current.
 */
export function windowedHashrate(samples: WorkSample[]): HashrateWindow {
  const n = samples.length;
  const endedAt = n > 0 ? samples[n - 1]!.time : null;
  const seconds = n > 1 ? (samples[n - 1]!.time - samples[0]!.time) / 1000 : 0;
  const spread = n >= 3 ? 1 / Math.sqrt(n - 2) : null;
  if (n < 2 || seconds <= 0) {
    return { hashrate: null, blocks: n, spread, seconds: Math.max(0, seconds), endedAt };
  }
  let work = 0;
  for (const s of samples) work += Number(expectedHashes(s.target));
  return { hashrate: (work / seconds) * ((n - 1) / n), blocks: n, spread, seconds, endedAt };
}

/** Difficulty at which `hashrate` finds a block every `seconds` on average. */
export function targetForHashrate(hashrate: number, seconds: number): bigint {
  const hashes = BigInt(Math.max(1, Math.round(hashrate * seconds)));
  const target = (1n << 256n) / hashes;
  return target > POW_LIMIT ? POW_LIMIT : target;
}

/** Difficulty units, as the simulation counts them (hashes / 2^32). */
export function difficultyUnits(target: bigint): bigint {
  return expectedHashes(target) / HASHES_PER_DIFFICULTY;
}
