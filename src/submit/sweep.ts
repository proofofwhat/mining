/**
 * Freeing the ada a solo miner's own rewards have trapped.
 *
 * ## The problem this exists for
 *
 * Every block pays `REWARD_LOVELACE` — 1.5 ada — alongside the WHAT, and the
 * submitter funds it. For a solo miner committing their own address that ada is
 * not spent, it *moves*: out of the spendable part of the wallet and onto a new
 * UTxO holding 50 WHAT.
 *
 * And block coin selection cannot touch it again. `noWhatSelector` filters out
 * every WHAT-holding UTxO, because the validator allows exactly one WHAT output
 * and a wallet input carrying WHAT would produce a second. So each block
 * converts 1.5 ada of working capital into 1.5 ada the block builder refuses to
 * see.
 *
 * The miner does not run out of ada. They run out of *reachable* ada, and the
 * node stops with "the wallet has N lovelace outside WHAT-holding UTxOs, short
 * of M" while the wallet is visibly full. On a chain at ten-minute spacing that
 * is about 216 ada a day migrating out of reach.
 *
 * ## The fix
 *
 * Consolidation. Spending n of those UTxOs and paying the whole WHAT balance
 * back out as one output needs min-ada once instead of n times, so it returns
 * roughly `(n - 1) x 1.5` ada to the spendable side. Nothing about it is
 * special: the WHAT sits at the miner's own key address, not at the script, so
 * this is an ordinary wallet transaction with no validator involved.
 *
 * Run it as often as the wallet needs. It is idempotent in the sense that
 * matters — sweeping a wallet with one WHAT UTxO reclaims nothing and is
 * refused rather than paying a fee to achieve it.
 */

import { Blaze, Core, type Wallet } from "@blaze-cardano/sdk";

import type { OgmiosProvider } from "../chain/ogmios.js";
import { whatAsset } from "../chain/tip.js";
import type { Artifacts } from "../tools/blueprint.js";
import { REWARD_LOVELACE } from "./transactions.js";

/**
 * Inputs per sweep, before the transaction outgrows `maxTxSize`.
 *
 * 16 KB is the protocol limit and an input costs about **40 bytes**, measured
 * on Preview: four 60-input passes paid 0.261245 ada each, and backing that
 * out of the fee gives ~2.4 KB a pass. The earlier estimate of 180 bytes
 * counted a vkey witness per input, which a single-key wallet does not have —
 * it signs all of them with one. 200 is therefore around half the limit, with
 * room for the change output and the signature.
 *
 * Why it matters beyond the fee: every pass leaves its own change UTxO, so a
 * cap four times lower than necessary fragments the wallet it is meant to be
 * tidying. One pass of 200 beats four of 60 on both counts. Raise it further
 * with `--max-inputs` on a wallet that has got far ahead; a sweep that fails
 * to build teaches the operator nothing, so the headroom is deliberate.
 */
export const SWEEP_MAX_INPUTS = 200;

export interface SweepPlan {
  /** The WHAT-holding UTxOs to spend, largest ada first. */
  inputs: Core.TransactionUnspentOutput[];
  /** Total WHAT across `inputs`, which all lands in one output. */
  what: bigint;
  /** Lovelace carried by `inputs`. */
  lovelaceIn: bigint;
  /**
   * Lovelace this returns to the spendable side, before fees.
   *
   * `lovelaceIn` less the one min-ada the consolidated output still needs.
   * The fee comes out of this, so a plan whose `reclaimed` is small is not
   * worth submitting.
   */
  reclaimed: bigint;
  /** WHAT-holding UTxOs left over, because `maxInputs` capped this pass. */
  remaining: number;
}

/**
 * Choose what to sweep, and say what it buys.
 *
 * Largest ada first, so a capped pass frees as much as it can. Pure arithmetic
 * over UTxOs — no provider, no wallet — because the thing worth testing here is
 * the accounting, not Blaze.
 */
export function planSweep(
  utxos: Core.TransactionUnspentOutput[],
  what: Core.AssetId,
  maxInputs = SWEEP_MAX_INPUTS,
): SweepPlan {
  if (maxInputs < 2) {
    // One input cannot be consolidated with anything; it would pay a fee to
    // rebuild the UTxO it started from.
    throw new Error("a sweep needs at least 2 inputs to free anything");
  }

  const holding = utxos
    .filter((u) => (u.output().amount().multiasset()?.get(what) ?? 0n) > 0n)
    .sort((a, b) => {
      const d = b.output().amount().coin() - a.output().amount().coin();
      return d > 0n ? 1 : d < 0n ? -1 : 0;
    });

  const inputs = holding.slice(0, maxInputs);
  let whatTotal = 0n;
  let lovelaceIn = 0n;
  for (const u of inputs) {
    whatTotal += u.output().amount().multiasset()?.get(what) ?? 0n;
    lovelaceIn += u.output().amount().coin();
  }

  return {
    inputs,
    what: whatTotal,
    lovelaceIn,
    // Negative is possible in principle, if every input sat below min-ada.
    // The caller refuses those rather than paying a fee to lose ground.
    reclaimed: lovelaceIn - REWARD_LOVELACE,
    remaining: holding.length - inputs.length,
  };
}

/**
 * Lovelace this wallet can actually put into a block transaction.
 *
 * The number the operator cares about, and not the one a wallet UI shows:
 * everything on a WHAT-holding UTxO is invisible to `noWhatSelector`.
 */
export function spendableLovelace(
  utxos: Core.TransactionUnspentOutput[],
  what: Core.AssetId,
): bigint {
  return utxos
    .filter((u) => (u.output().amount().multiasset()?.get(what) ?? 0n) === 0n)
    .reduce((sum, u) => sum + u.output().amount().coin(), 0n);
}

/**
 * Default floor for `--sweep-floor`, in lovelace.
 *
 * A block costs the submitter about 1.8 ada, so ten ada is roughly five blocks
 * of headroom — enough that a sweep happens well before a submission fails,
 * and rare enough that the fee is noise against what it frees.
 */
export const SWEEP_FLOOR_LOVELACE = 10_000_000n;

export interface SweepAdvice {
  /** The wallet is below the floor with WHAT it could consolidate. */
  needed: boolean;
  /** Below the floor but with nothing to sweep: the wallet simply wants ada. */
  starved: boolean;
  spendable: bigint;
  plan: SweepPlan;
}

/**
 * Whether this wallet is heading for "short of N lovelace", and whether a
 * sweep would help.
 *
 * The distinction matters. Below the floor *with* trapped WHAT is fixable here
 * and for free. Below the floor with nothing to consolidate means the operator
 * has to send more ada, and saying so is the difference between a useful
 * warning and a confusing one.
 */
export function sweepAdvice(
  utxos: Core.TransactionUnspentOutput[],
  what: Core.AssetId,
  floor = SWEEP_FLOOR_LOVELACE,
  maxInputs = SWEEP_MAX_INPUTS,
): SweepAdvice {
  const spendable = spendableLovelace(utxos, what);
  const plan = planSweep(utxos, what, maxInputs);
  const worthIt = plan.inputs.length >= 2 && plan.reclaimed > 0n;
  const low = spendable < floor;
  return { needed: low && worthIt, starved: low && !worthIt, spendable, plan };
}

/**
 * Build, sign and submit the consolidation.
 *
 * Inputs are named explicitly because the wallet's own selector would skip
 * every one of them — refusing WHAT-holding UTxOs is exactly its job, so a
 * sweep has to ask for them by hand. Shared by `npm run sweep` and the node's
 * automatic sweep so the two cannot drift.
 */
export async function sweepTransaction(
  blaze: Blaze<OgmiosProvider, Wallet>,
  artifacts: Artifacts,
  plan: SweepPlan,
  destination: Core.Address,
): Promise<{ txId: string }> {
  if (plan.inputs.length < 2) throw new Error("a sweep of fewer than 2 UTxOs frees nothing");
  if (plan.reclaimed <= 0n) throw new Error("these UTxOs carry no more ada than one output needs");

  const what = whatAsset(artifacts);
  let builder = blaze.newTransaction();
  for (const utxo of plan.inputs) builder = builder.addInput(utxo);
  builder = builder.payAssets(destination, new Core.Value(REWARD_LOVELACE, new Map([[what, plan.what]])));

  const tx = await builder.complete();
  const signed = await blaze.signTransaction(tx);
  const txId = await blaze.provider.postTransactionToChain(signed);
  return { txId: txId.toString() };
}
