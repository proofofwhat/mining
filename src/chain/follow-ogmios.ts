/**
 * Driving a `ChainFollower` from Ogmios's ChainSync.
 *
 * Kept apart from `follower.ts` so the scanning rules and the rollback
 * behaviour — the parts that can be subtly wrong — stay testable without a
 * chain. This file is the I/O: translate Ogmios's wire shape, loop, report.
 */

import { OgmiosTimeout, type OgmiosBlock, type OgmiosProvider } from "./ogmios.js";
import {
  ChainFollower,
  outputRef,
  type FollowerConfig,
  type Point,
  type SeenBlock,
  type SeenOutput,
  type SeenTransaction,
} from "./follower.js";

/**
 * Ogmios states a value as `{ ada: { lovelace: n }, <policy>: { <name>: n } }`.
 *
 * Flattened to `policy.name` because the follower only ever asks "does this
 * hold the tip token" and "is this pure ada", and a nested shape makes both
 * read worse than they are.
 */
function readValue(value: OgmiosBlock extends never ? never : Record<string, unknown>): {
  lovelace: bigint;
  assets: Record<string, bigint>;
} {
  let lovelace = 0n;
  const assets: Record<string, bigint> = {};

  for (const [policy, inner] of Object.entries(value ?? {})) {
    if (inner === undefined || inner === null || typeof inner !== "object") continue;
    for (const [name, quantity] of Object.entries(inner as Record<string, number | bigint>)) {
      const q = BigInt(quantity);
      if (policy === "ada" && name === "lovelace") {
        lovelace = q;
        continue;
      }
      if (q > 0n) assets[`${policy}.${name}`] = q;
    }
  }

  return { lovelace, assets };
}

/**
 * Every redeemer on a transaction, as hex, however they were labelled.
 *
 * The shape, from the schema of the version actually deployed — Ogmios
 * **v7.0.0**, `docs/static/cardano.json` at that tag, checked 2026-10-31:
 * `redeemers` is an **array** of objects, each with `redeemer` —
 * `RedeemerData`, "Plutus data, CBOR-serialised", a base16 string — plus
 * `executionUnits` and a `validator` of `{purpose, index}`. So what this wants
 * is the `redeemer` field of each entry. There is no `"spend:0"`-style key;
 * the purpose and index live in `validator`.
 *
 * It is still a tolerant sweep rather than a read of that exact path, because
 * the cost of the two mistakes is not symmetric. Reading one path and having it
 * move fails **silently**: the bytes are never found, every row records a
 * winner and no work, and the only symptom is a reader who cannot check a
 * block it was told about. Collecting candidates and letting the content
 * decide cannot fail that way — `findBlockRedeemer` keeps only the redeemer
 * whose header hashes to the tip the datum claims, so a wrong candidate is
 * discarded rather than believed.
 *
 * Bounded: a handful of redeemers per transaction, and only hex-looking
 * strings, so a metadata field full of prose does not end up here.
 */
function redeemersOf(tx: unknown): string[] | undefined {
  const found: string[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (found.length >= 16 || depth > 4) return;
    if (typeof value === "string") {
      if (value.length >= 8 && value.length % 2 === 0 && /^[0-9a-f]+$/.test(value)) {
        found.push(value);
      }
      return;
    }
    if (typeof value !== "object" || value === null) return;
    for (const inner of Object.values(value as Record<string, unknown>)) walk(inner, depth + 1);
  };
  walk((tx as { redeemers?: unknown }).redeemers, 0);
  return found.length > 0 ? found : undefined;
}

export function blockFromOgmios(block: OgmiosBlock): SeenBlock {
  const point: Point = { slot: block.slot, id: block.id };

  return {
    point,
    height: block.height,
    transactions: (block.transactions ?? []).map((tx): SeenTransaction => {
      const redeemers = redeemersOf(tx);
      return {
        id: tx.id,
        inputs: tx.inputs.map((i) => outputRef(i.transaction.id, i.index)),
        ...(redeemers ? { redeemers } : {}),
        // **`outputs` is optional.** Ogmios v7.0.0's `Transaction` requires
        // only `id`, `spends`, `inputs` and `signatories`, and a transaction
        // with no outputs is legal — everything it consumed went to fees.
        // Absent therefore means none, which is what the scan wants anyway: a
        // transaction with no outputs carries no tip and no funding.
        //
        // This crashed the first real catch-up at its second block. The live
        // follower had run for days without meeting one, because it only ever
        // reads the newest blocks; a walk across a network's history meets the
        // shapes a recent window does not.
        outputs: (tx.outputs ?? []).map((o): SeenOutput => {
          const { lovelace, assets } = readValue(o.value as Record<string, unknown>);
          return {
            address: o.address,
            lovelace,
            assets,
            // A datum *hash* is not an inline datum. The validator only ever
            // writes inline, so an output carrying a hash is not a tip, and
            // conflating them would have the follower parse something that is
            // not there.
            datum: o.datum,
          };
        }),
      };
    }),
  };
}

export interface FollowOptions<S> {
  provider: OgmiosProvider;
  config: FollowerConfig<S>;
  /**
   * Where to start. Pass the most recent points known — from `artifacts/`, or
   * from the last block this node recorded.
   *
   * Never empty: an empty list intersects at origin and resynchronises the
   * whole of Preview.
   */
  startFrom: Point[];
  log: (line: string) => void;
  /**
   * Called after every applied block, with the follower and Cardano's own tip
   * height. The lag check belongs to the caller, because what to do about a
   * lagging view — stop serving work — is a policy decision, not a chain one.
   */
  onChange?: (follower: ChainFollower<S>, cardanoTipHeight: number | undefined) => void;
  /** Resynchronise when a rollback reaches past the history window. */
  onResyncNeeded?: (point: Point | "origin") => Promise<Point[]>;
}

function heightOf(tip: { slot: number; id: string } | "origin"): undefined {
  // ChainSync's `tip` carries slot and id but not height, so lag has to be
  // measured against a height the caller already has. Said here rather than
  // silently returning a wrong number.
  void tip;
  return undefined;
}

/**
 * Follow the chain until `stop()` is called.
 *
 * One `nextBlock` outstanding at a time, which is what the protocol allows per
 * connection. That is also why this wants its own provider: sharing one with
 * the submit path would put a block build behind the follower's requests, which
 * is the bug this whole module exists to remove.
 */
export function follow<S>(options: FollowOptions<S>): {
  follower: ChainFollower<S>;
  started: Promise<void>;
  stop: () => void;
} {
  const { provider, config, log } = options;
  const follower = new ChainFollower<S>(config);
  let stopped = false;

  const started = (async () => {
    let points = options.startFrom;
    /**
     * How many times in a row the stream has died at the same point.
     *
     * A transient is one. The same slot repeatedly means the chain-sync server
     * cannot serve the block *after* it, and no amount of reconnecting will
     * change that — Ogmios v7.0.0 could not serve Preview's Cardano block
     * 4821137 and went silent rather than erroring, which stalled every client
     * that reached it. The log said only "nextBlock timed out" 221 times, which
     * reads as a flaky link and is why it took hours to find. So the repeat is
     * counted and named.
     */
    let stalls = 0;
    let stalledAt: number | undefined;

    while (!stopped) {
      try {
      const found = await provider.findIntersection(points);
      if (found.intersection === "origin") {
        throw new Error(
          "ChainSync intersected at origin — refusing to resynchronise the whole chain. " +
            "Pass a recent point from artifacts or the last recorded block.",
        );
      }
      log(`follower: intersected at slot ${found.intersection.slot}`);

      /**
       * The slot Ogmios will answer the next `nextBlock` with, backwards.
       *
       * After an intersection the protocol always replies RollBackward to the
       * intersection point before it sends anything forward. That is the
       * server saying "your cursor is here", not a reorg: nothing moved, and
       * nothing downstream should be told it did. Treating it as a rollback
       * republished the followed tip every time the cursor was re-established
       * — which on Preview meant a stale height 688 being stamped over the 902
       * the audit poll had just read from the chain, every ten minutes for 37
       * hours, and the status page serving the stale one.
       */
      let handshake: number | null = found.intersection.slot;

      let resync: Point[] | undefined;
      while (!stopped && resync === undefined) {
        // `nextBlock` long-polls: at the tip, Ogmios holds it until a block
        // arrives, so a timeout is not an error and must not be fatal —
        // treating it as fatal killed the follower on a mining box at 02:06:26.
        //
        // But asking again is **also** wrong, and that cost a second attempt at
        // 02:14:00. A timed-out request is still outstanding at Ogmios; the
        // provider deletes its pending entry, so when the answer arrives it is
        // dropped (`ogmios.ts`: `if (!waiting) return`). Our requests and the
        // server's cursor then run one apart, blocks are silently skipped, and
        // progress stops. The cursor is per-connection state, so the only sound
        // recovery is to establish it again.
        //
        // Which is why the follower's connection gets a long request timeout:
        // this path should be reached when the link is genuinely dead, never
        // because a chain was quiet.
        let next: Awaited<ReturnType<typeof provider.nextBlock>>;
        try {
          next = await provider.nextBlock();
        } catch (err) {
          if (!(err instanceof OgmiosTimeout)) throw err;
          const at = follower.state.point;
          if (at && at.slot === stalledAt) stalls += 1;
          else { stalls = 1; stalledAt = at?.slot; }
          if (stalls >= 3) {
            log(
              `follower: STUCK AT SLOT ${stalledAt} — ${stalls} stalls in a row at the ` +
                "same point, so this is not a flaky link: the chain-sync server is not " +
                "serving the block after it. The tip still comes from the audit poll; " +
                "the block log cannot advance until that block can be read.",
            );
          }
          log(`follower: nextBlock timed out; reconnecting and re-establishing the cursor`);
          // The connection, not just the cursor. See `OgmiosProvider.reconnect`:
          // a socket that answers findIntersection and the handshake rollback
          // but never delivers a forward block is not fixed by asking it to
          // intersect again, and asking anyway cost 37 hours of stale data.
          await provider.reconnect("chain-sync stopped delivering blocks");
          resync = at ? [at] : await options.onResyncNeeded?.("origin");
          continue;
        }

        if (next.direction === "forward") {
          // Progress: whatever the last stall was, it is over.
          stalls = 0;
          stalledAt = undefined;
          handshake = null;
          const block = blockFromOgmios(next.block);
          const before = follower.tip && config.whatHeightOf(follower.tip.state);
          follower.roll(block);
          const after = follower.tip && config.whatHeightOf(follower.tip.state);
          if (after !== before) {
            log(`follower: WHAT tip at ${after ?? "none"} (cardano block ${block.height})`);
          }
          options.onChange?.(follower, heightOf(next.tip));
          continue;
        }

        // Backward: a reorg. Explicit, which is the point — today a reorg is
        // invisible and the tip is simply re-read. Unless it is the handshake
        // above, in which case the chain has not moved and saying it has is a
        // lie that outlives the connection.
        const to = next.point;
        if (handshake !== null && to !== "origin" && to.slot === handshake) {
          handshake = null;
          continue;
        }
        handshake = null;
        if (to === "origin" || !follower.rollBackTo(to)) {
          log(
            `follower: rollback to ${to === "origin" ? "origin" : `slot ${to.slot}`} ` +
              `reached past the history window; resynchronising`,
          );
          if (!options.onResyncNeeded) {
            throw new Error("rollback beyond the follower's history and no resync provided");
          }
          resync = await options.onResyncNeeded(to);
          continue;
        }
        const height = follower.tip && config.whatHeightOf(follower.tip.state);
        log(`follower: rolled back to slot ${to.slot}, WHAT tip ${height ?? "none"}`);
        options.onChange?.(follower, heightOf(next.tip));
      }

        if (resync !== undefined) points = resync;
      } catch (err) {
        // A follower that dies takes the tip with it, and the node then serves
        // work against a tip that never moves again — which is what happened on
        // a mining box at 02:06:26 and is worse than any latency. So: say so, wait,
        // and start again from the authoritative point.
        if (stopped) return;
        log(`follower: ${(err as Error).message} — restarting in 5s`);
        await new Promise((r) => setTimeout(r, 5_000));
        // The resync is the recovery, so a throw of its own must not escape:
        // until 2026-11-28 this call sat bare in the catch block, where it did
        // escape, the `started` promise rejected, and the follower was gone for
        // the life of the process. Which is the *normal* outcome of an Ogmios
        // drop, not bad luck — the wait here is 5 s and the reconnect took 32,
        // so `onResyncNeeded` read the tip through a provider that was still
        // connecting, threw "not connected", and Preview's block log stopped at
        // 4,296 while the audit poll went on reporting 4,312 for two and a half
        // hours. Keep the point we had and come round again instead: the loop's
        // own `findIntersection` will fail the same way while Ogmios is down,
        // and that failure lands back here, which is a retry every 5 s for as
        // long as it takes rather than one attempt and a silent death.
        if (options.onResyncNeeded) {
          try {
            points = await options.onResyncNeeded("origin");
          } catch (resyncErr) {
            log(
              `follower: the resync after that failed too (${(resyncErr as Error).message}) — ` +
                "keeping the last point and trying again",
            );
          }
        }
      }
    }
  })();

  return { follower, started, stop: () => (stopped = true) };
}
