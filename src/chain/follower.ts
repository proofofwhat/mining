/**
 * Following the chain instead of searching it.
 *
 * `tip.ts` opens by saying finding the tip "is an address query and a filter,
 * which is why this needs Ogmios and no indexer". That was right about
 * deployment and wrong about cost. Measured on Preview, 2026-10-29:
 *
 *   queryLedgerState/utxo by address   7.5 s idle, 8–30 s under mining load
 *   every other query                  1–3 ms
 *
 * The query has no index behind it, so the node walks the whole UTxO set. The
 * tip poller ran one every 20 s on a connection that serves one request at a
 * time, so it was busy more often than not, and a block build's own queries —
 * about one second of real work — queued behind it for 90 to 145 s. Against a
 * 110 s transaction lifetime that loses the block. One mining box found eight
 * solutions in 65 minutes and recorded two.
 *
 * So: derive the same facts from the blocks as they arrive. Cost becomes
 * O(one block) rather than O(the whole UTxO set), and the tip is known the
 * instant it lands rather than up to a poll interval later.
 *
 * This is still Ogmios — `ChainSync` rather than `LocalStateQuery`, the same
 * socket to the same node. It is not an indexer process to deploy; it is the
 * handful of facts this node needs, held in the process that needs them, which
 * keeps "point a rig at a port" as the whole of a miner's configuration.
 *
 * **The derived view can be subtly wrong in a way a direct query cannot.** That
 * is the one real regression, and the answer is not to trust this blindly:
 * `reconcile()` exists so the authoritative query can audit it on a slow cycle.
 * Fast path derived, slow path checking it.
 *
 * Everything here is free of Blaze and Ogmios types on purpose. The scanning
 * rules and the rollback behaviour are the parts that can be wrong, so they are
 * the parts that have to be testable without a chain.
 */

/** Where we are on Cardano's chain, as ChainSync identifies it. */
export interface Point {
  slot: number;
  id: string;
}

/** An output reference, as `txid#index`. */
export type OutputRef = string;

export function outputRef(txId: string, index: number): OutputRef {
  return `${txId}#${index}`;
}

/** Only what the scan needs. Ogmios sends much more. */
export interface SeenOutput {
  address: string;
  /** Lovelace on the output. */
  lovelace: bigint;
  /** `policyId.assetNameHex` → quantity. Absent or empty means pure ada. */
  assets?: Record<string, bigint>;
  /** Inline datum, CBOR hex. */
  datum?: string;
}

export interface SeenTransaction {
  id: string;
  /** What it spends. */
  inputs: OutputRef[];
  outputs: SeenOutput[];
  /**
   * Every redeemer on the transaction, as CBOR hex, unlabelled.
   *
   * A WHAT block's header and coinbase exist on chain in exactly one place:
   * the spend redeemer of the transaction that moved the tip. Nothing in
   * mining needs them — the validator has already checked them — but a reader
   * who wants to redo that check for themselves needs the bytes, and this is
   * where they come from.
   *
   * Unlabelled on purpose. Which key a redeemer arrives under is a detail of
   * the chain-sync wire format, and the one thing that matters about these
   * bytes can be checked directly: the header must hash to the tip the datum
   * claims. So the reader tries them all and keeps the one that holds, which
   * is shape-proof in a way a key name is not. See
   * `findBlockRedeemer` in `./plutus.ts`.
   */
  redeemers?: string[];
}

export interface SeenBlock {
  point: Point;
  /** Cardano's block height, for the lag metric. */
  height: number;
  transactions: SeenTransaction[];
}

/** An output at the hot wallet that can pay for a block. */
export interface FundingOutput {
  ref: OutputRef;
  lovelace: bigint;
}

/**
 * An output at a watched prepay address.
 *
 * Carries its address because one map holds every watched prepay, and a
 * question is always about one of them.
 *
 * **No filtering, unlike `FundingOutput`.** A prepay's holdings are whatever
 * `readPrepay` would return — every UTxO at the address, by its lovelace,
 * assets and datum included. The wallet's set is strict because coin selection
 * must never reach for a WHAT-holding output and collateral must be pure ada;
 * neither applies here, and filtering would make this view disagree with the
 * authoritative read it has to be interchangeable with.
 */
export interface PrepayOutput {
  ref: OutputRef;
  address: string;
  lovelace: bigint;
}

/** The WHAT tip as the follower knows it. */
export interface FollowedTip<S> {
  ref: OutputRef;
  /** Lovelace riding with the tip, which the next block carries forward. */
  lovelace: bigint;
  /** The decoded datum. */
  state: S;
  /** The Cardano point the tip was seen at. */
  point: Point;
  /**
   * The transaction that created this tip, as it was seen.
   *
   * For readers, not for mining: who the block paid is in its outputs and the
   * work it did is in its redeemer, and both are already in hand when the
   * block is scanned. Absent on a tip that was seeded by the authoritative
   * query rather than seen arriving — `reconcile` has the UTxO, not the
   * transaction that made it.
   */
  tx?: SeenTransaction;
}

export interface FollowerConfig<S> {
  /** The validator's address — the only place a tip ever sits. */
  scriptAddress: string;
  /** `policyId.assetNameHex` of the state-thread token. */
  tipAsset: string;
  /** The hot wallet's address, whose outputs pay for blocks. */
  walletAddress: string;
  /** Decode a tip datum. Injected so this module needs no Plutus types. */
  parseTipDatum: (datumHex: string) => S;
  /**
   * The WHAT height a tip state represents.
   *
   * Injected for the same reason as `parseTipDatum`: this module stays free of
   * the datum's shape. Used for logging and for the one thing a follower must
   * be able to say out loud — which WHAT block it believes is current.
   */
  whatHeightOf: (state: S) => number;
  /**
   * How many blocks of history to keep for rollbacks.
   *
   * Snapshots, not undo records: the state is one tip and a handful of outputs,
   * so copying it per block costs almost nothing, and an undo log is the kind
   * of code that is wrong in exactly the circumstance it exists for.
   */
  historyDepth?: number;
  /**
   * Prepay addresses whose outputs to track.
   *
   * **Mutable, and the follower owns it.** Unlike every other field here, this
   * is not known at construction: a prepay address is learned when a miner
   * connects, and `derivePrepay` needs no I/O, so adding one costs nothing.
   * `ChainFollower.watchPrepay` is how it grows.
   *
   * It lives in the config rather than in the state on purpose. State is
   * snapshotted and rolled back; a rollback that silently forgot an address
   * would answer a later question with an empty balance and refuse a funded
   * miner. What is watched is a fact about this process, not about the chain.
   */
  watchedPrepays?: Set<string>;
}

/**
 * What the authoritative query can say, which is less than the whole state.
 *
 * `readTip` reads the tip and the wallet walk reads its outputs. Neither looks
 * at a prepay — those are seeded per address by whoever asked about one, and
 * re-seeded per block by `funderFor` — so `reconcile` must not require a field
 * its caller has no way to fill.
 */
export type AuthoritativeView<S> = Omit<FollowerState<S>, "prepay">;

export interface FollowerState<S> {
  tip?: FollowedTip<S>;
  /** Spendable, pure-ada outputs at the wallet, by reference. */
  funding: Map<OutputRef, FundingOutput>;
  /** Outputs at watched prepay addresses, by reference. See `PrepayOutput`. */
  prepay: Map<OutputRef, PrepayOutput>;
  /** The point this state reflects. */
  point?: Point;
  /** Cardano height at that point. */
  height?: number;
}

function emptyState<S>(): FollowerState<S> {
  return { funding: new Map(), prepay: new Map() };
}

function copyState<S>(s: FollowerState<S>): FollowerState<S> {
  return {
    tip: s.tip,
    funding: new Map(s.funding),
    prepay: new Map(s.prepay),
    point: s.point,
    height: s.height,
  };
}

/** Does this output carry any native asset at all? */
function hasAssets(output: SeenOutput): boolean {
  if (!output.assets) return false;
  for (const q of Object.values(output.assets)) if (q > 0n) return true;
  return false;
}

function holds(output: SeenOutput, asset: string): boolean {
  return (output.assets?.[asset] ?? 0n) > 0n;
}

/**
 * Apply one block to a state, returning a new one.
 *
 * Order matters inside a transaction: inputs are removed before outputs are
 * added, because a transaction that spends the wallet's only output and pays
 * the change back to it must leave the change behind, not nothing.
 */
export function applyBlock<S>(
  before: FollowerState<S>,
  block: SeenBlock,
  config: FollowerConfig<S>,
): FollowerState<S> {
  const after = copyState(before);

  for (const tx of block.transactions) {
    for (const spent of tx.inputs) {
      after.funding.delete(spent);
      // A draw and a reclaim both spend a prepay output, and both usually
      // create its successor in the same transaction, handled below.
      after.prepay.delete(spent);
      // The tip being spent is not by itself news — the same transaction
      // almost always creates its successor, handled below. Clearing it here
      // means a transaction that somehow consumed the tip without replacing it
      // leaves no stale tip behind, which is the safe direction: the node
      // refuses to serve work rather than serving work against a tip that is
      // gone.
      if (after.tip && after.tip.ref === spent) after.tip = undefined;
    }

    for (let index = 0; index < tx.outputs.length; index++) {
      const output = tx.outputs[index]!;
      const ref = outputRef(tx.id, index);

      if (output.address === config.scriptAddress && holds(output, config.tipAsset)) {
        if (!output.datum) {
          // The validator cannot produce this, so say so rather than carry on
          // with a tip whose state is unknown.
          throw new Error(`tip output ${ref} carries the state-thread token but no inline datum`);
        }
        after.tip = {
          ref,
          lovelace: output.lovelace,
          state: config.parseTipDatum(output.datum),
          point: block.point,
          tx,
        };
        continue;
      }

      if (output.address === config.walletAddress) {
        // Pure ada only, and deliberately strict. Two separate rules depend on
        // it: the validator allows exactly one WHAT output per block, so coin
        // selection must never reach for a WHAT-holding output (what
        // `noWhatSelector` protects), and Cardano requires collateral to be
        // pure ada. One filter satisfies both.
        if (hasAssets(output) || output.datum) continue;
        after.funding.set(ref, { ref, lovelace: output.lovelace });
        continue;
      }

      if (config.watchedPrepays?.has(output.address)) {
        after.prepay.set(ref, { ref, address: output.address, lovelace: output.lovelace });
      }
    }
  }

  after.point = block.point;
  after.height = block.height;
  return after;
}

/**
 * The follower's derived view, with enough history to undo a rollback.
 *
 * ChainSync reports rollbacks explicitly, which is new: today nothing detects a
 * reorg, the tip is simply re-read and the old value forgotten.
 * `submit/pipeline.ts` already has a `rollback()` whose comment complains that
 * "the only way to exercise it was a real rollback on a live chain" — this is
 * what hands it the event.
 */
export class ChainFollower<S> {
  private current: FollowerState<S>;
  /** Snapshots taken *before* each applied block, newest last. */
  private history: Array<{ point: Point; before: FollowerState<S> }> = [];
  /** Transaction ids seen, scoped to the same window as `history`. */
  private seen: Array<{ point: Point; ids: string[] }> = [];
  private readonly depth: number;

  /**
   * The watched prepay addresses, shared by reference with `config`.
   *
   * Held here as well so `watchPrepay` can grow a set the caller never passed,
   * and read by `applyBlock` through the config it was given — one set, two
   * names for it, so a block scanned after an address is watched sees it.
   */
  private readonly watched: Set<string>;

  constructor(
    private readonly config: FollowerConfig<S>,
    initial?: FollowerState<S>,
  ) {
    this.current = initial ? copyState(initial) : emptyState<S>();
    this.depth = config.historyDepth ?? 200;
    // One set under two names. `applyBlock` reads it off the config it is
    // handed, so a set created here has to be put back there or every address
    // watched after construction would be invisible to the scan — which is
    // every address, since they are learned as miners connect.
    this.watched = config.watchedPrepays ?? new Set();
    this.config.watchedPrepays = this.watched;
  }

  get state(): FollowerState<S> {
    return this.current;
  }

  get tip(): FollowedTip<S> | undefined {
    return this.current.tip;
  }

  /** Spendable wallet outputs, richest first — what a build should draw on. */
  funding(): FundingOutput[] {
    return [...this.current.funding.values()].sort((a, b) =>
      a.lovelace === b.lovelace ? 0 : a.lovelace > b.lovelace ? -1 : 1,
    );
  }

  /**
   * Replace the funding set from an authoritative read.
   *
   * The block scan maintains this incrementally, but it cannot know about
   * outputs that existed before the follower started, or that arrived while it
   * was restarting. Rather than add a query for that, this is fed from the
   * wallet walk the node already performs every 60 s for its low-balance check
   * — so the set is never worse than a minute stale, and the stream keeps it
   * current in between.
   *
   * Deliberately a replace, not a merge: the walk is the authority, and merging
   * would let an output the chain has forgotten survive in this view for ever.
   */
  setFunding(outputs: FundingOutput[]): void {
    this.current = copyState(this.current);
    this.current.funding = new Map(outputs.map((o) => [o.ref, o]));
  }

  /**
   * Start tracking a prepay address, and say whether it was already tracked.
   *
   * `false` means the scan has not been watching it, so nothing in this state
   * can be trusted to be its balance: everything funded before now is
   * invisible to a forward-only view. The caller does one authoritative read
   * and seeds it with `setPrepay`. That is the cold start, it happens once per
   * address, and after it the stream keeps the balance current for free.
   */
  watchPrepay(address: string): boolean {
    const known = this.watched.has(address);
    if (!known) this.watched.add(address);
    return known;
  }

  /** Is this address being tracked, and therefore answerable from state? */
  watchesPrepay(address: string): boolean {
    return this.watched.has(address);
  }

  /** How many addresses are being tracked. The cap lives with the caller. */
  get watchedCount(): number {
    return this.watched.size;
  }

  /**
   * Lovelace per UTxO at one prepay, largest first.
   *
   * The same shape and the same order as `holdingsOf` over an authoritative
   * read, because the two have to be interchangeable: this is what answers
   * `prepay-ask`, and a gate cannot tell which one it got.
   */
  prepayHoldings(address: string): bigint[] {
    const held: bigint[] = [];
    for (const o of this.current.prepay.values()) {
      if (o.address === address) held.push(o.lovelace);
    }
    return held.sort((a, b) => (b > a ? 1 : b < a ? -1 : 0));
  }

  /**
   * Replace one prepay's outputs from an authoritative read.
   *
   * The `setFunding` of prepays, and a replace for the same reason: the query
   * is the authority, and merging would let an output the chain has forgotten
   * survive here for ever. Scoped to one address, because that is what the
   * query that feeds it asks about.
   *
   * Two callers, and between them they are why this needs no slow audit cycle
   * of its own. The cold start seeds an address the scan has not seen. And
   * `funderFor` reads authoritatively **per block** — it has to, because
   * building needs the real UTxO and not a figure — so the busiest prepays are
   * re-seeded by the path that was already paying for the query. A derived view
   * that drifted would be corrected at the moment drift costs something.
   */
  setPrepay(address: string, outputs: Array<{ ref: OutputRef; lovelace: bigint }>): void {
    this.watchPrepay(address);
    this.current = copyState(this.current);
    for (const [ref, o] of this.current.prepay) {
      if (o.address === address) this.current.prepay.delete(ref);
    }
    for (const o of outputs) {
      this.current.prepay.set(o.ref, { ref: o.ref, address, lovelace: o.lovelace });
    }
  }

  /** Total spendable lovelace, for deciding whether a build can be funded. */
  spendable(): bigint {
    let total = 0n;
    for (const o of this.current.funding.values()) total += o.lovelace;
    return total;
  }

  /**
   * Has this transaction been seen on chain?
   *
   * This is what replaces polling for a submitted block's confirmation. It only
   * answers for the window `historyDepth` covers; older than that, ask the
   * chain. A `false` therefore means "not seen recently", never "never landed".
   */
  hasSeen(txId: string): boolean {
    for (const block of this.seen) if (block.ids.includes(txId)) return true;
    return false;
  }

  roll(block: SeenBlock): FollowerState<S> {
    this.history.push({ point: block.point, before: copyState(this.current) });
    this.seen.push({ point: block.point, ids: block.transactions.map((t) => t.id) });
    if (this.history.length > this.depth) this.history.shift();
    if (this.seen.length > this.depth) this.seen.shift();

    this.current = applyBlock(this.current, block, this.config);
    return this.current;
  }

  /**
   * Undo back to `point`, which is the last block that still holds.
   *
   * Returns whether it could be done from history. A `false` means the rollback
   * reached past the window — the caller has to resynchronise rather than carry
   * on with a view it cannot justify.
   */
  rollBackTo(point: Point): boolean {
    // Already there, or nothing applied since: nothing to undo.
    if (this.current.point && this.current.point.id === point.id) return true;

    for (let i = this.history.length - 1; i >= 0; i--) {
      const entry = this.history[i]!;
      // Unwinding the block applied *at* a point restores the state before it.
      // Stop once the state we restore is the one at `point`.
      this.current = entry.before;
      this.history.length = i;
      this.seen.length = i;
      if (this.current.point === undefined || this.current.point.id === point.id) return true;
    }

    // History exhausted without reaching it.
    return false;
  }

  /** How far behind Cardano's tip this view is, in blocks. */
  lag(cardanoHeight: number): number {
    return this.current.height === undefined
      ? Number.POSITIVE_INFINITY
      : cardanoHeight - this.current.height;
  }

  /**
   * Replace the derived view with one read authoritatively.
   *
   * The audit path. A derived view can drift from the chain in ways a direct
   * query cannot, so the slow query stays — not on the critical path, but as
   * the thing that checks this one. Disagreement is a bug here, and worth
   * shouting about rather than silently correcting.
   */
  reconcile(authoritative: AuthoritativeView<S>): { agreed: boolean; detail?: string } {
    const mine = this.current.tip;
    const theirs = authoritative.tip;
    let detail: string | undefined;

    // The slow query is authoritative about *what* the chain holds, not about
    // *when*. The two reads are not synchronised: `readTip` can return the
    // ledger state from before a block the stream has already applied. On
    // 2026-10-30 at 10:03:48 that happened — the follower correctly had WHAT
    // height 89 from Cardano block 4807846, the walk still said 88, and
    // overwriting regressed the view, which the pipeline read as a rollback and
    // used to reopen a height the miner had just won.
    //
    // So: never go backwards. A lower height means the query is behind, which
    // is worth saying but is not a disagreement about the chain.
    if (mine && theirs) {
      const mineAt = this.config.whatHeightOf(mine.state);
      const theirsAt = this.config.whatHeightOf(theirs.state);
      if (theirsAt < mineAt) {
        return {
          agreed: true,
          detail:
            `the authoritative read is behind: it says WHAT ${theirsAt}, ` +
            `the stream has ${mineAt} — keeping the followed view`,
        };
      }
    }

    if (mine?.ref !== theirs?.ref) {
      detail = `tip ref: followed ${mine?.ref ?? "none"}, chain says ${theirs?.ref ?? "none"}`;
    } else {
      const extra = [...this.current.funding.keys()].filter((r) => !authoritative.funding.has(r));
      const missing = [...authoritative.funding.keys()].filter((r) => !this.current.funding.has(r));
      if (extra.length > 0 || missing.length > 0) {
        detail =
          `funding: ${extra.length} output(s) this view believes in that the chain does not ` +
          `(${extra.join(", ") || "—"}), ${missing.length} it has missed (${missing.join(", ") || "—"})`;
      }
    }

    // The tip and the funding set are replaced, because the query is the
    // authority on both. **Prepay balances are carried**, because it is silent
    // about them — it reads the tip and the wallet and never a prepay — and
    // replacing a map from a view that does not contain it would empty it.
    //
    // Emptying is the dangerous direction, not the stale one. A balance that is
    // stale and high admits a miner whose block is then decided by
    // `funderFor`'s own authoritative read, which costs one wasted build at
    // worst. A balance that is wrongly empty refuses a miner who funded
    // correctly, with a message naming the right price, and nothing tells them
    // why. So this keeps what it cannot verify and lets the per-block read
    // correct it.
    this.current = copyState({ ...authoritative, prepay: this.current.prepay });
    // History describes a view that has just been replaced, so it can no longer
    // undo anything truthfully.
    this.history = [];
    this.seen = [];
    return detail === undefined ? { agreed: true } : { agreed: false, detail };
  }
}
