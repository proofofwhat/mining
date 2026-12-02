/**
 * Waiting for a block transaction, against the chain's clock rather than this
 * host's.
 *
 * A block transaction carries a validity interval whose upper bound is a slot,
 * and the ledger discards it the moment the chain passes that slot. So the only
 * honest moment to stop waiting is the one the ledger itself uses. Waiting a
 * fixed number of milliseconds instead can only disagree with it, and on this
 * node's own evidence it disagreed badly:
 *
 *   - the span is capped at `MAX_VALIDITY_SPAN` (120 s) by the validator
 *     (`validators/what.ak` in proofofwhat/contracts), and `transactions.ts` sets the
 *     transaction's own span to 110 s inside that;
 *   - the old wait was a flat 120 s, so the last 10 s of every failed wait was
 *     spent on a transaction the ledger had already thrown away;
 *   - worse, the lower bound comes from the **chain tip's** slot, not
 *     `Date.now()` — deliberately, because the host clock drifts from the
 *     container's — and with `--poll 20000` that reading can be 20 s old. In
 *     wall-clock terms the transaction could be dead up to 30 s before the node
 *     noticed. Preview height 29 on 2026-10-29 lost 28 s that way, and height 7
 *     the same night was given up altogether.
 *
 * The fix is to ask the chain where it is. `tipSlot > expirySlot` is exact and
 * carries no clock drift, which is the same reason `chooseValidityStart` reads
 * the tip rather than the host.
 *
 * This is deliberately free of Blaze and Ogmios types: it takes two probes and
 * a clock, so the ordering it encodes can be tested without a network.
 */

/** What the chain was asked, one call each per pass. */
export interface ConfirmProbe {
  /** Has the transaction reached the chain? */
  onChain(): Promise<boolean>;
  /** The chain's current slot. */
  tipSlot(): Promise<number>;
}

export type ConfirmOutcome =
  /** On chain. */
  | { outcome: "confirmed" }
  /**
   * The chain passed the transaction's validity bound without including it.
   *
   * Terminal and provable: no amount of further waiting can land this
   * transaction, because the ledger will no longer accept it. A rebuilt one
   * might.
   */
  | { outcome: "expired"; tipSlot: number }
  /**
   * Neither could be established before the backstop fired.
   *
   * Operationally distinct from `expired` and worth keeping distinct: expiry
   * means the chain moved on without us, this means we could not see the chain.
   * Folding the two together is what hid a real bug — a transaction submitted
   * cleanly and never included reads identically to a sick Ogmios unless the
   * log says which happened.
   */
  | { outcome: "unreadable"; tipSlot?: number };

export interface ConfirmOptions {
  /**
   * Backstop for the case where the tip cannot be read at all.
   *
   * Not the normal exit — it should sit comfortably above the validity span so
   * that the chain's own deadline is what fires in ordinary operation.
   */
  capMs: number;
  /** How long between passes. */
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Wait for `txId` to land, giving up when the chain passes `expirySlot`.
 *
 * A failure to read either probe is not fatal on its own: Ogmios hiccups, and
 * the point of this wait is to survive one. The backstop catches the case where
 * it never comes back.
 */
export async function confirmBeforeSlot(
  probe: ConfirmProbe,
  expirySlot: number,
  options: ConfirmOptions,
): Promise<ConfirmOutcome> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = options.pollMs ?? 1_000;
  const cap = now() + options.capMs;

  let lastTipSlot: number | undefined;

  for (;;) {
    if (await settled(probe)) return { outcome: "confirmed" };

    try {
      lastTipSlot = await probe.tipSlot();
    } catch {
      // Keep the previous reading. A tip we cannot read is not a tip that has
      // moved, and treating it as expiry would throw away a good solution.
    }

    // `>=`, not `>`. `setValidUntil(X)` sets the transaction's `ttl`, which is
    // the ledger's `invalid_hereafter`, and a transaction is valid only while
    // `slot < invalid_hereafter` — so the chain reaching `expirySlot` is already
    // too late. (Strictly, a tip one slot short is also fatal, since the next
    // block must come later still; that slot is left on the table deliberately.
    // Waiting one slot too long costs nothing, while calling expiry one slot too
    // early would discard a solution whose transaction could still land.)
    if (lastTipSlot !== undefined && lastTipSlot >= expirySlot) {
      // One last look before calling it. The transaction may have been included
      // in the very block that carried the chain past the bound, which lands in
      // the gap between the two probes above.
      if (await settled(probe)) return { outcome: "confirmed" };
      return { outcome: "expired", tipSlot: lastTipSlot };
    }

    if (now() >= cap) return { outcome: "unreadable", tipSlot: lastTipSlot };

    await sleep(pollMs);
  }
}

/** `onChain`, treating a failed read as "not yet" rather than as an answer. */
async function settled(probe: ConfirmProbe): Promise<boolean> {
  try {
    return await probe.onChain();
  } catch {
    return false;
  }
}
