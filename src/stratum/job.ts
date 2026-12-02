/**
 * Turning the chain tip into Stratum jobs, and shares back into blocks.
 *
 * A WHAT job is the simplest possible Stratum job: one coinbase, an empty
 * merkle branch, and a target taken from the difficulty rule. The coinbase
 * commitment wraps the miner's extranonce (`coinb1` + extranonce + `coinb2`),
 * so the payout address is inside the hashed data and a share cannot be
 * re-pointed at anyone else.
 */

import { randomBytes } from "node:crypto";

import { merkleRoot, splitForStratum } from "../what/coinbase.js";
import { allowedTarget } from "../what/difficulty.js";
import { equal, toHex } from "../what/hash.js";
import { headerHash, serialiseHeader, type Header } from "../what/header.js";
import { POW_LIMIT, TARGET_SPACING } from "../what/parameters.js";
import { encodeBits, meetsTarget, roundToBits } from "../what/target.js";
import { encodePrevHash, type PrevHashOrder } from "./wire.js";

/** The chain state a job is built from. */
export interface Tip {
  height: number;
  /** SHA-256d of the tip header, internal order. */
  hash: Uint8Array;
  /** Cardano-attested time of the tip block, POSIX ms. */
  time: number;
  /** Base target carried in the tip datum. */
  baseTarget: bigint;
  /**
   * The validator's clock: the time of the latest Cardano block the node has
   * seen, POSIX ms.
   *
   * Job targets are chosen against this rather than wall clock. The validator
   * evaluates a block at its transaction's validity-interval start, which the
   * submitter takes from the chain's tip slot at submission -- this slot or a
   * later one. The allowed target only loosens with time, so a target chosen
   * here is one the validator will accept, and a share that meets it is a
   * block unless someone else's lands first.
   */
  clock: number;
}

export interface Job {
  id: string;
  /** Height of the block this job would produce. */
  height: number;
  prevHash: Uint8Array;
  coinb1: Uint8Array;
  coinb2: Uint8Array;
  /** The target the header will commit to, after nBits rounding. */
  target: bigint;
  /** Header version offered; miners may roll the low bits. */
  version: number;
  /** Header timestamp offered, in seconds. */
  ntime: number;
  /** CBOR of the payout address committed in the coinbase. */
  address: Uint8Array;
  /** How many bytes of extranonce the miner supplies. */
  extranonce2Size: number;
  /**
   * The share target in force when this job was issued.
   *
   * Carried per job rather than read from the session at submission time,
   * because `mining.set_difficulty` applies from the next job by convention.
   * Grading against the session's current value instead rejects shares a miner
   * had already found at the old difficulty — work it did nothing wrong to
   * produce, lost on every vardiff step.
   */
  shareTarget: bigint;
  /**
   * `shareTarget` expressed as a difficulty — the weight a share against this
   * job carries in a pool's share ledger.
   *
   * Carried rather than recomputed so the weight and the target a miner was
   * actually graded against can never drift apart across a vardiff step.
   */
  shareDifficulty: number;
  tip: Tip;
}

/** A share as it arrives from `mining.submit`. */
export interface Share {
  jobId: string;
  extranonce2: Uint8Array;
  ntime: number;
  nonce: number;
  /** Version bits, if the miner is version-rolling. */
  versionBits?: number;
}

export interface GradedShare {
  header: Uint8Array;
  hash: Uint8Array;
  coinbase: Uint8Array;
  /** Met the job's block target — this is a block. */
  isBlock: boolean;
  /** Met the (easier) share target the miner was told to report at. */
  isShare: boolean;
}

export interface JobOptions {
  /** Version to offer. Bitcoin's version 4 with no rolled bits. */
  version?: number;
  /** Bits the miner may roll, as a mask. BIP320 is 0x1fffe000. */
  versionMask?: number;
  extranonce2Size?: number;
  prevHashOrder?: PrevHashOrder;
}

export const DEFAULTS = {
  version: 4,
  versionMask: 0x1fffe000,
  extranonce2Size: 4,
  prevHashOrder: "swab32" as PrevHashOrder,
};

/**
 * Random bytes the pool appends after the miner's extranonce, as `coinb2`.
 *
 * The coinbase format would allow an empty `coinb2`, but ESP-Miner (master
 * from 2026-09-09, `606da3b`) drops any `mining.notify` whose `coinb2` is
 * empty, and a Bitcoin coinbase never has one. The validator reads everything
 * after the datum hash as opaque extranonce space, so these cost nothing but
 * length: 10 + 128 + 32 + 4 + 4 + 8 = 186 of the 256 bytes at worst.
 */
export const COINB2_LENGTH = 8;

let counter = 0;

/**
 * Build a job for the current tip.
 *
 * `now` is wall-clock POSIX ms and only sets the header's ntime. The target
 * comes from the difficulty rule at `tip.clock`, rounded down to something
 * nBits can express, so the validator will always accept it — see `Tip.clock`.
 */
export function buildJob(
  tip: Tip,
  address: Uint8Array,
  now: number,
  options: JobOptions = {},
): Job {
  const o = { ...DEFAULTS, ...options };
  const height = tip.height + 1;

  const elapsed = Math.max(0, tip.clock - tip.time);
  const target = roundToBits(allowedTarget(tip.baseTarget, elapsed));

  const { coinb1, coinb2 } = splitForStratum(
    { height, address },
    new Uint8Array(randomBytes(COINB2_LENGTH)),
  );

  counter += 1;
  return {
    id: counter.toString(16).padStart(8, "0"),
    height,
    prevHash: tip.hash,
    coinb1,
    coinb2,
    target,
    version: o.version,
    ntime: Math.floor(now / 1000),
    address,
    extranonce2Size: o.extranonce2Size,
    // Both replaced by the server with the session's difficulty as the job is
    // sent.
    shareTarget: POW_LIMIT,
    shareDifficulty: 0,
    tip,
  };
}

/** The `mining.notify` parameters for a job. */
export function notifyParams(job: Job, order: PrevHashOrder, cleanJobs: boolean): unknown[] {
  return [
    job.id,
    toHex(encodePrevHash(job.prevHash, order)),
    toHex(job.coinb1),
    toHex(job.coinb2),
    [], // merkle branch: WHAT blocks have one transaction and it is the coinbase
    job.version.toString(16).padStart(8, "0"),
    // Big-endian, like version and ntime above: Stratum sends these three as
    // human-order hex and the miner byte-reverses them into the header.
    // encodeBits returns header bytes (little-endian), so reverse them here.
    toHex(encodeBits(job.target).slice().reverse()),
    job.ntime.toString(16).padStart(8, "0"),
    cleanJobs,
  ];
}

/**
 * Rebuild the header a share claims to have solved, and check it.
 *
 * The coinbase is reassembled from the job's own `coinb1`/`coinb2` and the
 * miner's extranonce, so a miner cannot alter the height or the payout address
 * by anything it sends: those bytes come from the pool and are covered by the
 * merkle root.
 */
export function gradeShare(
  job: Job,
  share: Share,
  extranonce1: Uint8Array,
  shareTarget: bigint,
): GradedShare {
  const extranonce = new Uint8Array(extranonce1.length + share.extranonce2.length);
  extranonce.set(extranonce1, 0);
  extranonce.set(share.extranonce2, extranonce1.length);

  const coinbase = new Uint8Array(job.coinb1.length + extranonce.length + job.coinb2.length);
  coinbase.set(job.coinb1, 0);
  coinbase.set(extranonce, job.coinb1.length);
  coinbase.set(job.coinb2, job.coinb1.length + extranonce.length);

  const header: Header = {
    version: share.versionBits === undefined ? job.version : job.version | share.versionBits,
    prevHash: job.prevHash,
    merkleRoot: merkleRoot(coinbase),
    time: share.ntime,
    target: job.target,
    nonce: share.nonce,
  };

  const bytes = serialiseHeader(header);
  const hash = headerHash(bytes);

  return {
    header: bytes,
    hash,
    coinbase,
    isBlock: meetsTarget(hash, job.target),
    isShare: meetsTarget(hash, shareTarget),
  };
}

/** Does this job still build on the chain tip? */
export function isStale(job: Job, tip: Tip): boolean {
  return job.height !== tip.height + 1 || !equal(job.prevHash, tip.hash);
}

/**
 * When the next job should be issued even though the tip has not moved.
 *
 * Once a block is overdue the allowed target loosens continuously, so standing
 * still means mining a harder target than the protocol is offering. Refreshing
 * on a timer keeps miners on the current one.
 */
export function nextRefresh(tip: Tip, now: number, intervalMs = 30_000): number {
  const overdue = now - tip.time > TARGET_SPACING;
  return now + (overdue ? intervalMs : Math.max(intervalMs, tip.time + TARGET_SPACING - now));
}
