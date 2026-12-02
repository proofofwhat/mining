/**
 * One followed block, turned into a row.
 *
 * Shared by the collector, which records blocks as they arrive, and
 * `tools/replay.ts`, which rebuilds the log from the chain. That sharing is
 * the point: two implementations of this would disagree eventually, and the
 * symptom would be a rebuilt log that quietly contradicts the live one —
 * different winners, different intervals, no error anywhere. One function, so
 * the two cannot drift.
 *
 * Separate from `./row.ts` because this is where Cardano enters: the redeemer
 * decoding and the header parsing live here, and `row.ts` stays free of both
 * so the derivation rules can be tested without a chain.
 */

import type { FollowedTip } from "../chain/follower.js";
import { findBlockRedeemer, type State } from "../chain/plutus.js";
import { parseCoinbase } from "../what/coinbase.js";
import { toHex } from "../what/hash.js";
import { headerHash, parseHeader } from "../what/header.js";
import { buildRow, type BlockRow } from "./row.js";

export interface DeriveOptions {
  /** The tip as the follower saw it, with the transaction that made it. */
  tip: FollowedTip<State>;
  /** The row for the block before this one, when it is really the one before. */
  previous?: BlockRow;
  /** `policy.nameHex` of the WHAT token. */
  whatAsset: string;
  /**
   * Bytes this node already holds for a height, tried when the transaction's
   * own redeemers yield nothing.
   *
   * The collector passes the block it submitted. Checked like any other
   * candidate — the header still has to hash to the tip — so this cannot
   * introduce bytes the chain does not agree with.
   */
  ownBytes?: (height: number) => { header: Uint8Array; coinbase: Uint8Array } | undefined;
  log?: (line: string) => void;
}

/**
 * Derive the row, or undefined when there is no transaction to derive it from.
 *
 * A tip seeded by the authoritative query rather than seen arriving has no
 * transaction attached, and inventing a row for it — with no winner, no bytes
 * and an interval measured from nothing — would put a hole in the log that
 * looks like a block.
 */
export function rowForTip(options: DeriveOptions): BlockRow | undefined {
  const { tip, whatAsset } = options;
  const tx = tip.tx;
  if (!tx) return undefined;

  const state = tip.state;
  const expect = state.currentHash;

  let found = findBlockRedeemer(tx.redeemers, expect);
  if (!found) {
    const mine = options.ownBytes?.(state.blockNumber);
    if (mine && toHex(headerHash(mine.header)) === toHex(expect)) found = mine;
  }
  // Height 0 has no work by construction: genesis is a *mint*, it spends no
  // script, and so it carries no `Block` redeemer to read a header out of.
  // The genesis header and coinbase live in `artifacts`, not on chain in a
  // form this can reach. Saying "no header" about it would be a warning about
  // the protocol working as designed.
  if (!found && state.blockNumber > 0) {
    options.log?.(
      `block ${state.blockNumber}: no header in tx ${tx.id.slice(0, 16)}… that hashes to ` +
        `the tip — recording the row without the work`,
    );
  }

  let parsed: { nonce: number; target: bigint; extranonce: Uint8Array } | undefined;
  if (found) {
    const header = parseHeader(found.header);
    parsed = {
      nonce: header.nonce,
      target: header.target,
      extranonce: parseCoinbase(found.coinbase).extranonce,
    };
  }

  // Only when it really is the block before this one. An interval measured
  // across a hole is a wrong number that looks like a right one, and the chain
  // offers no way to tell afterwards which it was.
  const previous = options.previous;
  const previousTime =
    previous && previous.height === state.blockNumber - 1 ? previous.time : undefined;

  return buildRow({
    state,
    txid: tx.id,
    slot: tip.point.slot,
    // The two halves of a chain-sync point, so this row is somewhere a stream
    // can be resumed from. See `./catchup.ts`.
    blockId: tip.point.id,
    ref: tip.ref,
    outputs: tx.outputs,
    whatAsset,
    ...(previousTime === undefined ? {} : { previousTime }),
    ...(found ? { block: found } : {}),
    ...(parsed ? { parsed } : {}),
  });
}

/** `policy.nameHex`, the way the follower spells an asset. */
export function assetKey(policyId: string, name: string): string {
  return `${policyId}.${toHex(new Uint8Array(Buffer.from(name, "ascii")))}`;
}
