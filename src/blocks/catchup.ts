/**
 * Filling in the blocks this node did not see.
 *
 * The block log is written by the live stream, so it only ever holds what this
 * node was running for. Two normal situations leave it short:
 *
 * - **first start on a chain that already exists** — the log begins empty and
 *   the whole history is missing;
 * - **a restart that spanned a block** — the follower resumes from Cardano's
 *   current tip, so anything mined while the process was down is missing.
 *
 * Neither should need a person. This is the catch-up: it runs itself at
 * startup, in the same process, over its own Ogmios connection, and it stops
 * when there is nothing left to fill. There is no second daemon to watch and
 * nothing to remember to run.
 *
 * ## How it knows where to start
 *
 * Chain-sync seeks by **point** — a slot and the id of the block at it — so
 * "start from height 104" is not a thing that can be asked. What makes this
 * work is that every row carries the point of the Cardano block it was in, so
 * **the row below a hole is the place to resume from**: intersect there and
 * stream forward, and the hole is exactly what comes out.
 *
 * For the hole below the first row — the history from genesis — there is no row
 * underneath, so the point comes from `artifacts.startPoint`, which
 * `tools/genesis.ts` records *before* it submits the genesis transaction and
 * which is therefore at or before the genesis block. A chain whose artifacts
 * lack one can still be caught up, but only by being told where to start; it
 * is not guessed, and it is never quietly skipped — see `planCatchUp`.
 *
 * ## Why it cannot damage the log
 *
 * It merges rather than appends. `BlockLog.record` is the live stream's door,
 * where a row below the newest means a rollback and everything above it is
 * wrong; a catch-up is the opposite case and would be read as a reorg by that
 * rule, truncating the very history it was recovering. So it goes through
 * `BlockLog.merge`, which unions by height, never truncates, and resolves a
 * disagreement in favour of the row already held.
 *
 * It also merges **in chunks**, which is what makes it crash-safe: a process
 * killed half way through has persisted every chunk up to that point, and the
 * next startup recomputes the holes and continues from the lowest one. Nothing
 * has to be remembered across a restart, because the log *is* the memory.
 */

import { rowForTip } from "./derive.js";
import type { BlockLog } from "./log.js";
import type { BlockRow } from "./row.js";
import { ChainFollower, type FollowerConfig, type Point } from "../chain/follower.js";
import { blockFromOgmios } from "../chain/follow-ogmios.js";
import { OgmiosTimeout, type OgmiosBlock } from "../chain/ogmios.js";
import type { State } from "../chain/plutus.js";

/** Rows merged at a time. Small enough that a kill costs little. */
export const CATCHUP_CHUNK = 50;

export interface CatchUpPlan {
  /** Where to intersect the stream. */
  from: Point | "origin";
  /** The lowest height known to be missing, for the log line. */
  lowestMissing: number;
  /** Why this start was chosen — reported, never guessed at silently. */
  reason: string;
}

export interface PlanOptions {
  log: BlockLog;
  /** The WHAT height the chain is at, from the tip this node has read. */
  tipHeight: number;
  /** A Cardano point at or before the genesis block, from `artifacts`. */
  startPoint?: Point;
  /** An operator-supplied point, which wins over everything. */
  explicit?: Point;
  /** Allow a sweep from the chain's origin when nothing else is known. */
  fromOrigin?: boolean;
}

/**
 * What needs filling, and where to start to fill it.
 *
 * `undefined` means the log already covers every block up to the tip, which
 * is the steady state and the common case: a node that has been running keeps
 * up by itself and this does nothing.
 *
 * The one case it refuses rather than solves: a log that does not reach
 * genesis, on a chain whose `startPoint` was never recorded. Sweeping from
 * origin would be correct and could cost millions of round trips on a network
 * years old, so it is offered as a choice rather than taken as a default. The
 * caller is expected to say so out loud.
 */
export function planCatchUp(options: PlanOptions): CatchUpPlan | undefined {
  const { log, tipHeight } = options;
  const last = log.summary().height;
  const first = log.firstHeight;

  // Three kinds of missing block, and they are not interchangeable:
  //
  //  - **below the log** — no row sits underneath, so this needs a point from
  //    somewhere else, and it is the only kind that can be unreachable;
  //  - **between rows** — a restart or an outage, and the row below it is a
  //    perfect place to resume;
  //  - **above the newest row** — the chain moved on while this node was down,
  //    same thing, same resume.
  //
  // Keeping them apart matters: an unreachable range below the log must not
  // mask the work that *is* reachable above it. That is the shape of a node
  // started mid-chain, which is the common case.
  const missingBelow = first === undefined || first > 0;
  const interior = log.gaps()[0]?.from;
  const above = last !== null && last < tipHeight ? last + 1 : undefined;
  const lowestResumable = interior ?? above;

  if (!missingBelow && lowestResumable === undefined) return undefined;

  if (options.explicit) {
    return {
      from: options.explicit,
      lowestMissing: missingBelow ? 0 : lowestResumable!,
      reason: "the point given on the command line",
    };
  }

  // A chain whose early history is missing is caught up from its start point
  // in a single pass, which covers every hole above it too. Expensive, and it
  // converges: once the log reaches genesis this branch stops applying, and
  // every later restart takes the cheap resume below.
  if (missingBelow && options.startPoint) {
    return {
      from: options.startPoint,
      lowestMissing: 0,
      reason: "the chain's recorded start point, from artifacts",
    };
  }

  if (lowestResumable !== undefined) {
    // A row sitting directly below the hole is the cheapest and most exact
    // start there is: no configuration, no lookup, and it cannot be the wrong
    // chain, because this node recorded it.
    const resume = log.resumePointBelow(lowestResumable);
    if (resume) {
      return {
        from: resume,
        lowestMissing: lowestResumable,
        reason: `the block below height ${lowestResumable}, from the log's own row`,
      };
    }
    if (options.startPoint) {
      return {
        from: options.startPoint,
        lowestMissing: lowestResumable,
        reason: "the chain's recorded start point, from artifacts",
      };
    }
  }

  if (options.fromOrigin) {
    return {
      from: "origin",
      lowestMissing: missingBelow ? 0 : lowestResumable!,
      reason: "the chain's origin, as asked",
    };
  }

  return undefined;
}

/**
 * The two chain-sync calls this needs, and nothing else.
 *
 * Named rather than taking an `OgmiosProvider`, so the walk — which is the
 * part that can be subtly wrong about rollbacks, intervals and chunking — is
 * testable against a scripted stream with no chain, no websocket and no node.
 * `OgmiosProvider` satisfies it structurally.
 */
export interface StreamReader {
  findIntersection(points: Array<{ slot: number; id: string }>): Promise<{
    intersection: { slot: number; id: string } | "origin";
    tip: { slot: number; id: string } | "origin";
  }>;
  nextBlock(): Promise<
    | { direction: "forward"; block: OgmiosBlock; tip: { slot: number; id: string } | "origin" }
    | {
        direction: "backward";
        point: { slot: number; id: string } | "origin";
        tip: { slot: number; id: string } | "origin";
      }
  >;
}

export interface CatchUpOptions {
  /**
   * The stream to read, on its **own** connection.
   *
   * Ogmios serves one request at a time per connection and the chain-sync
   * cursor belongs to the connection, so this must not be the provider the
   * live follower or the submit path is using: thousands of catch-up requests
   * queued ahead of a block build is the exact failure the follower was
   * written to remove.
   */
  provider: StreamReader;
  config: FollowerConfig<State>;
  target: BlockLog;
  whatAsset: string;
  from: Point | "origin";
  /**
   * Stop once a block at or past this slot has been read.
   *
   * The chain's tip as of the moment the catch-up started. Blocks after it
   * belong to the live stream, and waiting for them would never end.
   */
  toSlot: number;
  chunk?: number;
  log?: (line: string) => void;
  /** Called with progress, for a long sweep. */
  onProgress?: (read: number, found: number) => void;
}

export interface CatchUpResult {
  /** Cardano blocks read. */
  read: number;
  /** WHAT blocks derived. */
  found: number;
  /** Rows the log did not already have. */
  added: number;
  /** Heights held twice with different hashes — a reorg between two reads. */
  conflicts: number;
  rollbacks: number;
  /** Set when the stream stopped before reaching `toSlot`. */
  stoppedEarly?: string;
}

/**
 * Walk the chain from a point, recording every WHAT block on the way.
 *
 * Shared by the automatic startup catch-up and by `tools/replay.ts`, which is
 * the same walk with a point given by hand. One implementation on purpose: two
 * would drift, and the symptom would be a rebuilt log that quietly disagrees
 * with a live one about who was paid.
 *
 * The scanning is the follower's own `applyBlock`, and the rows come out of
 * `rowForTip`, so what counts as a tip here is what counts as one in the
 * running node rather than a second opinion about it.
 */
export async function catchUp(options: CatchUpOptions): Promise<CatchUpResult> {
  const { provider, config, target, whatAsset, toSlot } = options;
  const chunk = options.chunk ?? CATCHUP_CHUNK;
  const say = options.log ?? (() => undefined);

  const found = await provider.findIntersection(options.from === "origin" ? [] : [options.from]);
  if (found.intersection === "origin" && options.from !== "origin") {
    // The point is not on this chain: a slot and id that do not belong
    // together, or a chain that has been re-genesised since. Sweeping from
    // origin instead could cost hours, so this is an error and not a fallback.
    throw new Error(
      `no intersection at slot ${(options.from as Point).slot}; that point is not on this chain`,
    );
  }

  // The follower's own state machine, rollbacks included. Not a second
  // implementation of the scan: a rollback has to undo this walk's view of the
  // chain as well as its staged rows, and a walk that dropped the rows but
  // kept the state would then see the replacement block as "no change" and
  // record nothing at all for that height.
  const follower = new ChainFollower<State>(config);
  let staged: BlockRow[] = [];
  /** The row before the next one produced, for the interval. */
  let previous: BlockRow | undefined;
  let primed = false;

  const result: CatchUpResult = { read: 0, found: 0, added: 0, conflicts: 0, rollbacks: 0 };

  const flush = (): void => {
    if (staged.length === 0) return;
    const { added, conflicts } = target.merge(staged);
    result.added += added;
    result.conflicts += conflicts;
    staged = [];
  };

  for (;;) {
    let next: Awaited<ReturnType<typeof provider.nextBlock>>;
    try {
      next = await provider.nextBlock();
    } catch (err) {
      if (!(err instanceof OgmiosTimeout)) throw err;
      // At the tip Ogmios holds the request open. Reaching that here means the
      // chain went quiet before `toSlot` was seen, which is not an error and
      // not something to wait out: keep what was found and stop.
      result.stoppedEarly = "the stream went quiet before the target slot";
      break;
    }

    if (next.direction === "backward") {
      result.rollbacks++;
      const to = next.point;
      /**
       * Has this walk applied anything yet?
       *
       * The **first** answer after `findIntersection` is always a rollback to
       * the point we asked for — the stream saying "agreed, you are here" —
       * and it is not a reorg. There is nothing to undo at that moment, and
       * treating it as a rollback that failed stopped every catch-up dead on
       * the first frame: a fresh follower has no history, so `rollBackTo`
       * reports it could not get back to a point it never left.
       *
       * Observed on the first real deployment, 2026-10-31. The scripted
       * streams in the tests had not sent the handshake, which is the one
       * thing a test double is most likely to leave out.
       */
      const applied = follower.state.point !== undefined;
      const dropped = staged.filter((r) => to === "origin" || r.slot > to.slot);
      if (dropped.length > 0) {
        staged = staged.filter((r) => to !== "origin" && r.slot <= to.slot);
        previous = staged.at(-1);
        primed = staged.length > 0;
        say(
          `catch-up: rolled back to ${to === "origin" ? "origin" : `slot ${to.slot}`}, ` +
            `dropped ${dropped.length} staged row(s)`,
        );
      }
      if (to !== "origin" && applied && !follower.rollBackTo(to)) {
        // Past the history this walk keeps. Carrying on would mean scanning
        // forward from a view of the chain that no longer holds, so stop:
        // every chunk so far is on disk, and the next startup resumes from
        // the hole that is left.
        result.stoppedEarly = `a rollback to slot ${to.slot} reached past the walk's history`;
        break;
      }
      continue;
    }

    const block = blockFromOgmios(next.block);
    const before = follower.tip?.ref;
    follower.roll(block);
    result.read++;

    const tip = follower.tip;
    if (tip && tip.ref !== before) {
      const height = config.whatHeightOf(tip.state);
      if (!primed) {
        // One lookup, for the first row only: after that the row before is
        // the one just produced. A lookup per block would read the file
        // thousands of times during a sweep.
        previous = target.at(height - 1);
        primed = true;
      }
      const row = rowForTip({
        tip,
        ...(previous && previous.height === height - 1 ? { previous } : {}),
        whatAsset,
        log: say,
      });
      if (row) {
        staged.push(row);
        previous = row;
        result.found++;
        if (staged.length >= chunk) flush();
      }
    }

    if (options.onProgress && result.read % 20_000 === 0) {
      options.onProgress(result.read, result.found);
    }

    if (block.point.slot >= toSlot) break;
  }

  flush();
  return result;
}
