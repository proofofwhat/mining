/**
 * Holding a height that a pending transaction already claims.
 *
 * `submitBlock` returns `contested` when the node refuses a block because its
 * inputs are spent while the chain has not moved. Nothing a miner finds can land
 * until that transaction does, expires, or loses, so the node stops serving work
 * until the chain shows progress.
 *
 * Progress is the release condition, never time. On 2026-11-05 the Preview node
 * lost the network for sixteen hours: its tip slot froze, the follower froze
 * with it, and every time-based guard read "in step, just quiet". What moves is
 * the chain — the WHAT tip changing, or Cardano's tip slot passing the one seen
 * when the refusal came back — and either one says the claim has resolved.
 */
export class ContestedHold {
  private held?: { height: number; parentHash: string; slot: number };

  /** Hold `height`, built on `parentHash`, refused with the chain at `slot`. */
  hold(height: number, parentHash: string, slot: number): void {
    this.held = { height, parentHash, slot };
  }

  get height(): number | undefined {
    return this.held?.height;
  }

  /**
   * A tip reading arrived. Returns `"held"` while nothing has moved, and
   * otherwise releases the hold and says whether the held height should be
   * reopened: it should when the chain moved on Cardano but the WHAT tip is
   * still the parent, because then the claiming transaction expired or was
   * never relayed, and a fresh solution is the only way forward.
   */
  observe(
    tipHeight: number,
    tipHash: string,
    chainSlot: number,
  ): "free" | "held" | { released: number; reopen: boolean } {
    const h = this.held;
    if (!h) return "free";
    const sameParent = tipHeight + 1 === h.height && tipHash === h.parentHash;
    if (sameParent && chainSlot <= h.slot) return "held";
    this.held = undefined;
    return { released: h.height, reopen: sameParent };
  }
}
