/**
 * The submitter's state machine, with no Cardano in it.
 *
 * This is lifted out of `main.ts`, where it was four module-level `let`s and a
 * promise chain. It moved for one reason: the rule it encodes — that a rollback
 * of a confirmed block of ours has to reopen that height — had no test, because
 * `main.ts` is a script and the only way to exercise it was a real rollback on
 * a real chain. Here it is a class with no provider, no wallet and no network,
 * so the rollback can be written down as four lines of test.
 *
 * Three invariants, in the order they matter:
 *
 *  1. **One submission at a time.** Only one transaction can spend the tip, so
 *     concurrent submissions are at best wasted and at worst a double spend of
 *     the hot wallet's ada.
 *  2. **One attempt per height.** The first solution at a height is the only
 *     one worth anything. The rest used to queue behind the serialised
 *     submitter, each paying a tip read before discovering it was stale; on a
 *     chain easy enough to yield thousands of solutions a minute the queue
 *     outran the chain and it starved while the miner found blocks constantly.
 *  3. **A height is only closed while it is still won.** Give-ups, failures and
 *     rollbacks all reopen it, because the alternative is a chain that stalls
 *     at a height no solution is allowed to claim.
 */

/**
 * What `snapshot()` captured, passed back to `rollback()`.
 *
 * `undefined` means a submission was in flight at the time, so the chain being
 * behind proves nothing and no conclusion may be drawn.
 */
export type SubmitSnapshot = number | undefined;

export interface PipelineOptions {
  log?: (line: string) => void;
}

export class SubmitPipeline {
  /**
   * Highest height a submission has been started for.
   *
   * Guards invariant 2. Checked synchronously so the thousandth solution at a
   * height costs a comparison rather than a place in the queue.
   */
  private attemptedHeight = 0;

  /**
   * Submissions queued or running.
   *
   * Guards the rollback test: while one is in flight, the chain sitting below
   * `attemptedHeight` is just our block not having landed yet, which is the
   * normal case and not a rollback.
   */
  private running = 0;

  /** Serialises the work, enforcing invariant 1. */
  private chain: Promise<unknown> = Promise.resolve();

  private readonly log: (line: string) => void;

  constructor(options: PipelineOptions = {}) {
    this.log = options.log ?? (() => undefined);
  }

  get attempted(): number {
    return this.attemptedHeight;
  }

  get inFlight(): number {
    return this.running;
  }

  /** Whether a solution at `height` is still worth submitting. */
  isOpen(height: number): boolean {
    return height > this.attemptedHeight;
  }

  /**
   * Take the height if it is open.
   *
   * Returns false when another solution already claimed it, which is the
   * common case under load and must stay cheap.
   */
  claim(height: number): boolean {
    if (height <= this.attemptedHeight) return false;
    this.attemptedHeight = height;
    return true;
  }

  /**
   * Let another solution at `height` be attempted.
   *
   * Conditional on the height still being the one claimed: if the chain has
   * since moved past it, a later claim owns the state and clearing it would
   * reopen a height that is already won.
   */
  reopen(height: number): void {
    if (this.attemptedHeight === height) this.attemptedHeight = height - 1;
  }

  /**
   * Capture the state before an async tip read, for `rollback`.
   *
   * Taken *before* the read on purpose. A submission that finishes while the
   * read is in flight would otherwise make the pre-block tip look like the
   * chain going backwards.
   */
  snapshot(): SubmitSnapshot {
    return this.running === 0 ? this.attemptedHeight : undefined;
  }

  /**
   * Reopen a height the chain took back.
   *
   * A rollback can retract a block of ours after it confirmed. `attempted`
   * still holds its height, so every new solution there would be dropped as
   * already tried and, with no other server mining, the chain would stall.
   *
   * The three conditions together are what make it safe to conclude a rollback
   * rather than a block in flight: nothing was running when the read started,
   * nothing is running now, and the state did not change across the read.
   *
   * Returns true if a height was reopened, so the caller can say so.
   */
  rollback(snapshot: SubmitSnapshot, chainHeight: number): boolean {
    if (snapshot === undefined) return false;
    if (snapshot !== this.attemptedHeight) return false;
    if (this.running !== 0) return false;
    if (this.attemptedHeight <= chainHeight) return false;

    this.log(`chain rolled back to ${chainHeight}; reopening height ${chainHeight + 1}`);
    this.attemptedHeight = chainHeight;
    return true;
  }

  /**
   * Queue `work` behind any submission already running.
   *
   * Not awaited by the caller: the server calls this from the share path, and
   * the chain here is what serialises. A throw from `work` reopens the height
   * — nothing was spent, so the next solution should be allowed to try — and is
   * swallowed rather than becoming an unhandled rejection.
   */
  run(height: number, work: () => Promise<void>): void {
    this.running += 1;
    this.chain = this.chain
      .catch(() => undefined)
      .then(work)
      .catch((err: Error) => {
        this.reopen(height);
        this.log(`block submission failed: ${err.message}`);
      })
      .finally(() => {
        this.running -= 1;
      });
  }

  /**
   * Queue work that is not a block, on the same chain.
   *
   * There is one wallet, so anything spending from it has to take its turn:
   * a sweep and a block submission building at the same moment can select the
   * same UTxO, and one of them then fails for no reason the operator can see.
   * Serialising them here is the whole mechanism.
   *
   * It counts towards `inFlight`, which conservatively suppresses rollback
   * detection while it runs — the chain being behind `attempted` means nothing
   * useful mid-transaction, and deferring that read costs only a poll.
   *
   * Unlike `run`, no height is claimed and a throw reopens nothing.
   */
  exclusive(label: string, work: () => Promise<void>): void {
    this.running += 1;
    this.chain = this.chain
      .catch(() => undefined)
      .then(work)
      .catch((err: Error) => this.log(`${label} failed: ${err.message}`))
      .finally(() => {
        this.running -= 1;
      });
  }

  /** Resolve once nothing is queued. For shutdown and for tests. */
  async drain(): Promise<void> {
    await this.chain.catch(() => undefined);
  }
}
