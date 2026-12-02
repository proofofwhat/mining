/**
 * The coinbase commitment: the only payload a WHAT block carries.
 *
 * Mirrors `lib/what/coinbase.ak` in proofofwhat/contracts.
 *
 * | offset   | bytes | field                                           |
 * |----------|-------|-------------------------------------------------|
 * |        0 |     4 | chain tag, "WHAT"                               |
 * |        4 |     4 | block height, big-endian                        |
 * |        8 |     2 | address length N, big-endian                    |
 * |       10 |     N | payout address, CBOR-serialised                 |
 * |   10 + N |    32 | datum hash of the payout output (`datumHash`)   |
 * |   42 + N |    .. | miner extranonce space                          |
 *
 * Its SHA-256d is the header's merkle root, so the payout address and the
 * datum the payout carries are inside the work: a solution copied out of the
 * Cardano mempool still pays its original finder, under the datum they chose. The layout is fixed with no room for an auxiliary
 * proof-of-work structure, which is what makes a WHAT hash exclusive to WHAT.
 *
 * `address` is the CBOR of the Plutus `Address`, not bech32 — the validator
 * compares it against `builtin.serialise_data(output.address)` rather than
 * decoding it, so it needs no knowledge of address formats. Use
 * `addressToCommitment` in `../chain/plutus.ts` to produce it, or
 * `bech32ToCommitment` beside it to go straight from a miner's address.
 */

import { sha256d } from "./hash.js";
import { CHAIN_TAG, MAX_ADDRESS_LENGTH, MAX_COINBASE_LENGTH } from "./parameters.js";

/** Bytes of the datum commitment. */
export const DATUM_HASH_LENGTH = 32;

/** Where the extranonce starts, for a given address length. */
export const EXTRANONCE_OFFSET = (addressLength: number) =>
  10 + addressLength + DATUM_HASH_LENGTH;

/**
 * What a wallet, a multisig or an account commits: no datum.
 * `blake2b_256(serialise_data(NoDatum))`, i.e. of `d87980`.
 *
 * A constant because this layer depends only on `node:crypto`, which has no
 * blake2b-256; `datumHash` in `../chain/plutus.ts` computes the general case,
 * and `test/plutus.test.ts` checks it reproduces this. Pinned on chain in
 * `lib/what/coinbase.ak` in proofofwhat/contracts.
 */
export const NO_DATUM_HASH = new Uint8Array(
  Buffer.from("923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec", "hex"),
);

const TAG = new Uint8Array(Buffer.from(CHAIN_TAG, "ascii"));

export interface Coinbase {
  height: number;
  /** CBOR of the winner's Plutus `Address`. */
  address: Uint8Array;
  /** `datumHash` of the payout output's datum field. Defaults to no datum. */
  datum?: Uint8Array;
  /** Miner search space. Any length, including none. */
  extranonce: Uint8Array;
}

export function buildCoinbase(c: Coinbase): Uint8Array {
  if (c.address.length === 0) throw new Error("coinbase address must not be empty");
  if (c.address.length > MAX_ADDRESS_LENGTH) {
    throw new Error(`address is ${c.address.length} bytes, max ${MAX_ADDRESS_LENGTH}`);
  }
  if (!Number.isInteger(c.height) || c.height < 0 || c.height > 0xffffffff) {
    throw new Error(`height ${c.height} does not fit 4 bytes`);
  }

  const datum = c.datum ?? NO_DATUM_HASH;
  if (datum.length !== DATUM_HASH_LENGTH) {
    throw new Error(`datum commitment is ${datum.length} bytes, expected ${DATUM_HASH_LENGTH}`);
  }

  const total = EXTRANONCE_OFFSET(c.address.length) + c.extranonce.length;
  if (total > MAX_COINBASE_LENGTH) {
    throw new Error(`coinbase is ${total} bytes, max ${MAX_COINBASE_LENGTH}`);
  }

  const out = new Uint8Array(total);
  out.set(TAG, 0);
  new DataView(out.buffer).setUint32(4, c.height, false);
  new DataView(out.buffer).setUint16(8, c.address.length, false);
  out.set(c.address, 10);
  out.set(datum, 10 + c.address.length);
  out.set(c.extranonce, EXTRANONCE_OFFSET(c.address.length));
  return out;
}

export function parseCoinbase(coinbase: Uint8Array): Coinbase {
  if (coinbase.length < 10) throw new Error("coinbase shorter than its header");
  if (coinbase.length > MAX_COINBASE_LENGTH) throw new Error("coinbase too long");
  for (let i = 0; i < 4; i++) {
    if (coinbase[i] !== TAG[i]) throw new Error("coinbase is not tagged WHAT");
  }

  const view = new DataView(coinbase.buffer, coinbase.byteOffset, coinbase.byteLength);
  const height = view.getUint32(4, false);
  const addressLength = view.getUint16(8, false);

  if (addressLength === 0) throw new Error("coinbase address is empty");
  if (addressLength > MAX_ADDRESS_LENGTH) throw new Error("coinbase address too long");
  if (coinbase.length < 10 + addressLength) throw new Error("coinbase address is truncated");
  if (coinbase.length < EXTRANONCE_OFFSET(addressLength)) {
    throw new Error("coinbase datum commitment is missing or truncated");
  }

  return {
    height,
    address: coinbase.slice(10, 10 + addressLength),
    datum: coinbase.slice(10 + addressLength, EXTRANONCE_OFFSET(addressLength)),
    extranonce: coinbase.slice(EXTRANONCE_OFFSET(addressLength)),
  };
}

/**
 * With an empty merkle branch, Bitcoin's merkle root is just the double hash
 * of the single coinbase.
 */
export function merkleRoot(coinbase: Uint8Array): Uint8Array {
  return sha256d(coinbase);
}

/**
 * Split a commitment at the extranonce, the way Stratum wants it: the miner is
 * handed `coinb1` and `coinb2` and splices its own extranonce between them.
 *
 * WHAT puts the extranonce at the end, so `coinb2` is whatever trailing bytes
 * the pool wants after the miner's. The format allows it empty, but real
 * firmware does not: the Stratum server always passes some (`COINB2_LENGTH`
 * in `../stratum/job.ts`).
 */
export function splitForStratum(
  c: Omit<Coinbase, "extranonce">,
  trailing: Uint8Array = new Uint8Array(),
): { coinb1: Uint8Array; coinb2: Uint8Array } {
  const full = buildCoinbase({ ...c, extranonce: trailing });
  const at = EXTRANONCE_OFFSET(c.address.length);
  return { coinb1: full.slice(0, at), coinb2: full.slice(at) };
}
