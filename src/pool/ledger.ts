/**
 * A pool's share ledger: who is owed what, and durably.
 *
 * A pool is not a protocol feature. It is an operator who commits **its own**
 * address in every coinbase, so blocks credit the pool's single account, keeps
 * this off-chain record of who did the work, and then credits miner accounts in
 * batches. The chain cannot verify shares, so it cannot verify a fee taken
 * against them — the skim is arithmetic the pool chooses, and pool trust is
 * inherent to pooling. Saying so plainly is better than eliding it.
 *
 * ## Why PPLNS and not proportional
 *
 * WHAT's difficulty rule loosens the allowed target with time since the last
 * block, so a round's win probability *per share* rises as the round ages.
 * Under proportional payment a hopper joins late, when expected value per share
 * is highest, and is paid the same as someone who mined early against a tighter
 * target. That makes proportional more exploitable here than on Bitcoin, where
 * per-share win probability is flat across a round.
 *
 * So: a sliding window of the most recent shares, weighted by the difficulty
 * each was accepted at, and every block pays the whole window. Joining late
 * earns a share of the window and no more.
 *
 * The window is measured in **total weighted difficulty**, not share count, so
 * vardiff cannot distort it — a miner whose difficulty just dropped would
 * otherwise contribute more entries for the same work.
 *
 * ## Why it is on disk
 *
 * An open endpoint's miners are anonymous. There is nobody to ask to re-earn
 * credit lost to a restart, so the window and the balances outlive the process.
 */

import { renameSync, readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Ledger files open in this process. The pid file alone cannot catch a
 * second open from the same process, and a pool server that opened its own
 * ledger twice would lose balances exactly as two processes would.
 */
const openHere = new Set<string>();

/** Is a pid still running? Signal 0 checks without delivering anything. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** One accepted share, as it enters the window. */
interface Entry {
  /** The miner's payout address, as they authorized with it. */
  miner: string;
  /** Difficulty the share was accepted at — its weight in the window. */
  weight: number;
}

interface Snapshot {
  version: 1;
  /** Newest last. */
  window: Entry[];
  /** WHAT base units credited but not yet paid out, by miner. */
  owed: Record<string, string>;
  /** WHAT base units already distributed, by miner. Display only. */
  paid: Record<string, string>;
  /** Blocks this pool has found. */
  blocks: number;
  /** WHAT the pool has kept as its fee, in base units. */
  fees: string;
}

export interface LedgerOptions {
  /** Where to persist. Written atomically, via a temporary file and a rename. */
  path: string;
  /**
   * Fraction of each block kept by the pool, 0 to 1. Pure policy: the chain
   * has no opinion and could not check one.
   */
  fee?: number;
  /**
   * How much weighted difficulty the window holds, as a multiple of the current
   * block difficulty. Two is the working value — long enough that a round's
   * variance is spread, short enough that a miner who leaves stops being paid.
   */
  windowMultiple?: number;
  /**
   * Smallest balance worth a payout, in WHAT base units. Driven by
   * fee-per-miner now rather than by min-UTxO, so it can be low — but it is not
   * zero, and whatever is chosen should be stated publicly.
   */
  threshold?: bigint;
  /** Coalesce writes to at most one per this many ms. */
  flushIntervalMs?: number;
  /**
   * Open without taking the lock, for a reader that will never write.
   *
   * The lock exists to stop two *writers* losing each other's balances. A
   * preview has no such hazard, and refusing it while the server runs makes
   * it useless -- a live server is the only time you want to look. `save()`
   * refuses outright in this mode, so the promise is enforced rather than
   * trusted.
   */
  readOnly?: boolean;
  log?: (line: string) => void;
}

const DEFAULTS = {
  fee: 0.01,
  windowMultiple: 2,
  threshold: 100_000_000n, // 1 WHAT
  flushIntervalMs: 5_000,
};

export class ShareLedger {
  private readonly o: LedgerOptions & typeof DEFAULTS;
  /** Path of the lock this process holds, while it holds it. */
  private lock?: string;
  private window: Entry[] = [];
  private windowWeight = 0;
  private owed = new Map<string, bigint>();
  private paid = new Map<string, bigint>();
  private blocks = 0;
  private fees = 0n;
  /** Weighted difficulty the window is trimmed to. Set from the chain. */
  private capacity = 0;
  private flush?: NodeJS.Timeout;
  private dirty = false;

  constructor(options: LedgerOptions) {
    this.o = { ...DEFAULTS, ...options };
    if (this.o.fee < 0 || this.o.fee >= 1) {
      throw new Error(`a pool fee of ${this.o.fee} is not a fraction between 0 and 1`);
    }
    if (!this.o.readOnly) this.acquire();
    this.load();
  }

  /**
   * Take exclusive ownership of the ledger file.
   *
   * Every holder of a ledger writes to it, and all of them keep balances in
   * memory between writes, so two at once silently lose whichever wrote
   * first. The case that matters is `distribute` run against a live Stratum
   * server: the payout clears what is owed, the server then flushes its own
   * stale copy over the top, and the next distribution pays the same miners a
   * second time. Nothing in the file records that it happened.
   *
   * A lock holding the owner's pid, with liveness checked rather than assumed,
   * so a crashed server does not leave the pool permanently unpayable.
   */
  private acquire(): void {
    const lock = `${this.o.path}.lock`;
    if (openHere.has(lock)) {
      throw new Error(`${this.o.path} is already held by pid ${process.pid} — this process opened it twice`);
    }
    if (existsSync(lock)) {
      const held = Number.parseInt(readFileSync(lock, "utf8").trim(), 10);
      if (Number.isFinite(held) && held !== process.pid && alive(held)) {
        throw new Error(
          `${this.o.path} is held by pid ${held} — stop it before touching the ledger. ` +
            `Running a payout alongside the server would pay the same balances twice.`,
        );
      }
      // Stale: the owner is gone. Say so, because the window it was holding in
      // memory went with it.
      this.log(`ledger: taking over a stale lock from pid ${held}`);
    }
    mkdirSync(dirname(this.o.path), { recursive: true });
    writeFileSync(lock, `${process.pid}\n`);
    openHere.add(lock);
    this.lock = lock;
  }

  private log(line: string): void {
    (this.o.log ?? console.log)(line);
  }

  // ## Persistence

  private load(): void {
    if (!existsSync(this.o.path)) return;
    const snapshot = JSON.parse(readFileSync(this.o.path, "utf8")) as Snapshot;
    if (snapshot.version !== 1) {
      throw new Error(`${this.o.path} is a version ${snapshot.version} ledger, not 1`);
    }
    this.window = snapshot.window;
    this.windowWeight = this.window.reduce((sum, e) => sum + e.weight, 0);
    this.owed = new Map(Object.entries(snapshot.owed).map(([k, v]) => [k, BigInt(v)]));
    this.paid = new Map(Object.entries(snapshot.paid).map(([k, v]) => [k, BigInt(v)]));
    this.blocks = snapshot.blocks;
    this.fees = BigInt(snapshot.fees);
    this.log(
      `ledger: ${this.window.length} shares in window, ${this.owed.size} miners owed, ` +
        `${this.blocks} blocks found`,
    );
  }

  /**
   * Write now.
   *
   * Through a temporary file and a rename, so a crash mid-write leaves the
   * previous ledger intact rather than a truncated one. Losing the last few
   * seconds of shares is survivable; losing every balance is not.
   */
  save(): void {
    if (this.o.readOnly) {
      throw new Error("this ledger was opened read-only and must not be written");
    }
    const snapshot: Snapshot = {
      version: 1,
      window: this.window,
      owed: Object.fromEntries([...this.owed].map(([k, v]) => [k, v.toString()])),
      paid: Object.fromEntries([...this.paid].map(([k, v]) => [k, v.toString()])),
      blocks: this.blocks,
      fees: this.fees.toString(),
    };
    mkdirSync(dirname(this.o.path), { recursive: true });
    const temporary = `${this.o.path}.tmp`;
    writeFileSync(temporary, JSON.stringify(snapshot) + "\n");
    renameSync(temporary, this.o.path);
    this.dirty = false;
  }

  /** Mark the ledger changed, and write within `flushIntervalMs`. */
  private touch(): void {
    this.dirty = true;
    if (this.flush) return;
    this.flush = setTimeout(() => {
      this.flush = undefined;
      if (this.dirty) this.save();
    }, this.o.flushIntervalMs);
  }

  close(): void {
    if (this.flush) clearTimeout(this.flush);
    this.flush = undefined;
    if (this.dirty && !this.o.readOnly) this.save();
    if (this.lock !== undefined) {
      // After the final write, so the lock never outlives unsaved balances.
      rmSync(this.lock, { force: true });
      openHere.delete(this.lock);
      this.lock = undefined;
    }
  }

  // ## Shares

  /**
   * Tell the ledger the chain's current block difficulty, which is what the
   * window is sized against.
   */
  setBlockDifficulty(difficulty: number): void {
    if (!Number.isFinite(difficulty) || difficulty <= 0) return;
    this.capacity = difficulty * this.o.windowMultiple;
    this.trim();
  }

  /** Record one accepted share at the difficulty it was accepted at. */
  record(miner: string, weight: number): void {
    if (!Number.isFinite(weight) || weight <= 0) return;
    this.window.push({ miner, weight });
    this.windowWeight += weight;
    this.trim();
    this.touch();
  }

  /**
   * Drop the oldest shares until the window is back within capacity, always
   * keeping at least one.
   *
   * The length test counts what is *left*. Testing `this.window.length` was a
   * bug: the array is not touched until after the loop, so that guard never
   * fired, and a capacity below one share's weight drained the window to
   * nothing — every block then settled against an empty window and the whole
   * reward fell to pool fees.
   */
  private trim(): void {
    if (this.capacity <= 0) return;
    let dropped = 0;
    while (this.windowWeight > this.capacity && this.window.length - dropped > 1) {
      this.windowWeight -= this.window[dropped]!.weight;
      dropped += 1;
    }
    if (dropped > 0) this.window = this.window.slice(dropped);
  }

  // ## Settlement

  /**
   * Split one block reward across the window.
   *
   * Integer arithmetic throughout, with the rounding remainder kept by the
   * pool rather than invented from nothing — the total credited plus the fee
   * equals the reward exactly, which is the only property that matters when the
   * result is later turned into on-chain quantities.
   */
  settle(reward: bigint): Map<string, bigint> {
    this.blocks += 1;

    if (this.windowWeight <= 0) {
      // A block with no shares behind it: possible on a quiet devnet, or if the
      // finder's own share was the first. The pool keeps it; there is nobody to
      // pay.
      this.fees += reward;
      this.touch();
      return new Map();
    }

    const toMiners = (reward * BigInt(Math.round((1 - this.o.fee) * 1_000_000))) / 1_000_000n;

    const byMiner = new Map<string, number>();
    for (const { miner, weight } of this.window) {
      byMiner.set(miner, (byMiner.get(miner) ?? 0) + weight);
    }

    const credited = new Map<string, bigint>();
    let handed = 0n;
    for (const [miner, weight] of byMiner) {
      // Scale-free. A fixed 1e-6 fixed-point scale assumed weights near 1,
      // but a share weighs the difficulty it was accepted at, and that is
      // capped at the chain's block difficulty — about 1e-10 on a young
      // chain. Both numerator and denominator rounded to zero, and the
      // division threw. The ratio itself is a double with full relative
      // precision at any scale, and the reward fits one exactly.
      const share = BigInt(Math.floor(Number(toMiners) * (weight / this.windowWeight)));
      if (share <= 0n) continue;
      credited.set(miner, share);
      this.owed.set(miner, (this.owed.get(miner) ?? 0n) + share);
      handed += share;
    }

    this.fees += reward - handed;
    this.touch();
    return credited;
  }

  /** Miners owed at least the payout threshold, largest first. */
  due(): { miner: string; amount: bigint }[] {
    return [...this.owed]
      .filter(([, amount]) => amount >= this.o.threshold)
      .map(([miner, amount]) => ({ miner, amount }))
      .sort((a, b) => Number(b.amount - a.amount));
  }

  /**
   * Record that a payout reached the chain.
   *
   * Called only after the distribution transaction confirms. A payout that
   * failed has to stay owed, or the pool quietly keeps it.
   */
  settled(payouts: { miner: string; amount: bigint }[]): void {
    for (const { miner, amount } of payouts) {
      const owed = this.owed.get(miner) ?? 0n;
      const remaining = owed - amount;
      if (remaining > 0n) this.owed.set(miner, remaining);
      else this.owed.delete(miner);
      this.paid.set(miner, (this.paid.get(miner) ?? 0n) + amount);
    }
    this.save();
  }

  // ## Reporting

  get summary(): {
    blocks: number;
    shares: number;
    windowWeight: number;
    capacity: number;
    miners: number;
    owed: bigint;
    fees: bigint;
  } {
    return {
      blocks: this.blocks,
      shares: this.window.length,
      windowWeight: this.windowWeight,
      capacity: this.capacity,
      miners: this.owed.size,
      owed: [...this.owed.values()].reduce((a, b) => a + b, 0n),
      fees: this.fees,
    };
  }

  owedTo(miner: string): bigint {
    return this.owed.get(miner) ?? 0n;
  }

  get fee(): number {
    return this.o.fee;
  }

  get threshold(): bigint {
    return this.o.threshold;
  }
}
