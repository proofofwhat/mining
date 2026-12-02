/**
 * The transactions that make up the chain, and a pool's payout.
 *
 * `genesisTransaction` mints the state-thread token once and writes the first
 * tip datum. `blockTransaction` spends the tip, mints one reward to the
 * address the coinbase commits, and writes the next tip. `payoutTransaction`
 * is a pool paying its miners WHAT in ordinary transfers.
 *
 * The delicate part in the chain transactions is time. The validator takes the
 * validity interval's lower bound as the only clock it trusts, and checks the
 * datum's recorded time against it — so the datum has to carry *exactly* the
 * POSIX millisecond the ledger will report for the slot we set, not the
 * wall-clock reading we happened to take. Everything flows from `slotToUnix`.
 *
 * The other delicate part is WHAT itself. The validator allows exactly one
 * output holding WHAT in a block transaction (design.md §3 rule 3), so this
 * node's own wallet must never contribute a WHAT-holding UTxO to one: its WHAT
 * would have nowhere to go but a second output. `noWhatSelector` keeps coin
 * selection away from them.
 */

import { Blaze, Core, cborToScript, type Wallet } from "@blaze-cardano/sdk";

import type { Artifacts } from "../tools/blueprint.js";
import { allowedTarget, nextBaseTarget } from "../what/difficulty.js";
import { toHex } from "../what/hash.js";
import {
  MAX_VALIDITY_SPAN,
  TIP_TOKEN_NAME,
  TOKEN_NAME,
  blockReward,
} from "../what/parameters.js";
import { parseHeader } from "../what/header.js";
import { NO_DATUM_HASH, parseCoinbase } from "../what/coinbase.js";
import {
  addressToCommitment,
  blockRedeemer,
  commitmentToAddress,
  genesisRedeemer,
  mineRedeemer,
  stateFromDatum,
  tipDatum,
  type State,
} from "../chain/plutus.js";
import { tipAsset, whatAsset } from "../chain/tip.js";
import {
  SUBMIT_REDEEMER,
  planDraw,
  type PrepayInstance,
} from "../chain/prepay.js";
import type { OgmiosProvider } from "../chain/ogmios.js";

/** Lovelace parked in the tip UTxO. Comfortably above the min-ADA floor. */
export const TIP_LOVELACE = 5_000_000n;

/**
 * Ada riding with a block reward. Cardano requires every output to carry
 * some, and the submitter funds it — but it lands at the winner's address
 * along with the WHAT, so for a solo miner it is their own ada moving, and for
 * an endpoint it is a gift to the miner. Min-UTxO depends on the assets and
 * the datum, never on quantity: about 1.2 ada for a WHAT output at a base
 * address, so this leaves headroom for longer addresses.
 */
export const REWARD_LOVELACE = 1_500_000n;

/**
 * How much validity a transaction of ours gets, in milliseconds. The validator
 * caps the span at `MAX_VALIDITY_SPAN` (whitepaper sections 5 and 13: two
 * minutes), and this stays inside that while leaving room for the transaction
 * to reach a block producer.
 */
const VALIDITY_WINDOW_MS = MAX_VALIDITY_SPAN - 10_000;

/**
 * The upper bound to pair with a lower bound of `slot`.
 *
 * Measured in slots, because that is what a validity interval is, but derived
 * from the millisecond cap the validator enforces, so a chain with a slot
 * length other than one second cannot put the window over the bound.
 */
function validityUntil(provider: OgmiosProvider, slot: Core.Slot): Core.Slot {
  const { slotLength } = provider.getSlotConfig();
  const slots = Math.max(1, Math.floor(VALIDITY_WINDOW_MS / slotLength));
  return Core.Slot(Number(slot.valueOf()) + slots);
}

function assetName(name: string): Core.AssetName {
  return Core.AssetName(toHex(new Uint8Array(Buffer.from(name, "ascii"))));
}

function scriptOf(artifacts: Artifacts): Core.Script {
  return Core.Script.newPlutusV3Script(new Core.PlutusV3Script(Core.HexBlob(artifacts.script)));
}

function scriptAddress(artifacts: Artifacts): Core.Address {
  return Core.Address.fromBech32(artifacts.scriptAddress);
}

/**
 * Resolve the published reference script, if the chain has one.
 *
 * Carrying the validator inline costs its full size at the per-byte fee on
 * every block. Referencing it instead costs only Conway's
 * `minFeeRefScriptCostPerByte`, which is several times cheaper, and leaves the
 * transaction's size budget free for the redeemer. Blaze takes the script from
 * a reference input's `scriptRef` the same way it would from `provideScript`,
 * and its coin selection skips UTxOs carrying a script reference, so a
 * published script cannot be spent away by accident.
 *
 * Returns undefined when nothing has been published, which is the case for a
 * chain that has only just had genesis run.
 */
async function referenceInput(
  provider: OgmiosProvider,
  artifacts: Artifacts,
): Promise<Core.TransactionUnspentOutput | undefined> {
  const ref = artifacts.referenceScript;
  if (!ref) return undefined;

  const [utxo] = await provider.resolveUnspentOutputs([
    new Core.TransactionInput(Core.TransactionId(ref.txHash), BigInt(ref.index)),
  ]);

  // Fail rather than silently inlining. A reference recorded in the artifacts
  // but missing on chain means the artifacts are wrong about this chain, and
  // quietly paying the larger fee would hide that.
  if (!utxo) {
    throw new Error(
      `the reference script UTxO ${ref.txHash}#${ref.index} does not exist — ` +
        "re-publish it with `npm run reference`, or drop referenceScript from the artifacts",
    );
  }

  return utxo;
}

function tipValue(artifacts: Artifacts, lovelace = TIP_LOVELACE): Core.Value {
  return new Core.Value(
    lovelace,
    new Map([
      [
        Core.AssetId.fromParts(Core.PolicyId(artifacts.scriptHash), assetName(TIP_TOKEN_NAME)),
        1n,
      ],
    ]),
  );
}

/**
 * Pick a validity-interval start and report the time the validator will see.
 *
 * The slot comes from the chain's own tip, not from `Date.now()`. The host
 * clock and the node's can differ — on a dockerised devnet the host ran 18
 * seconds ahead, which put every lower bound in the node's future and had the
 * ledger reject the transaction as "submitted too early". The tip's slot is
 * attested and therefore always in the node's past, which is exactly the
 * property a lower bound needs.
 *
 * This also suits the validator's reading of it: the time recorded in the
 * datum is then a slot the chain itself has stamped, rather than one node's
 * opinion of the wall clock.
 *
 * `atLeast` lets a caller insist the result is not before some earlier
 * attested time, since a block's recorded time has to be non-decreasing.
 */
export async function chooseValidityStart(
  provider: OgmiosProvider,
  atLeast = 0,
): Promise<{ slot: Core.Slot; timeMs: number; tipSlot: number }> {
  const tip = await provider.getTip();
  let slot = tip.slot;
  while (provider.slotToUnix(Core.Slot(slot)) < atLeast) slot += 1;
  // `tipSlot` is reported alongside so a caller can see when `atLeast` pushed
  // the bound past the tip. That case is includable only once the chain catches
  // up, and it is indistinguishable from a lost transaction unless it is said.
  return { slot: Core.Slot(slot), timeMs: provider.slotToUnix(Core.Slot(slot)), tipSlot: tip.slot };
}

/**
 * What a block build did, recorded as it happens.
 *
 * Mutated in place rather than returned, because the case this exists for is
 * the one where the build **throws**: on 2026-10-29 Preview height 36 failed
 * with Ogmios 3010 after a 73-second build, and nothing between `BLOCK at
 * height` and the error said where the time went or what bounds the validator
 * was given. A returned record would have been lost with the exception.
 *
 * Every field is optional because a throw can land before any of them is set,
 * and a partial trace is the whole point.
 */
export interface BuildTrace {
  /** The tip slot the lower bound was taken from. */
  tipSlot?: number;
  /**
   * The validity interval's lower bound.
   *
   * Watch for this being **ahead of `tipSlot`**. It is advanced until it clears
   * the previous block's attested time, so a lower bound in the chain's future
   * is possible — and such a transaction cannot be included until the chain
   * reaches it, which looks exactly like a submission that silently never lands.
   */
  validFrom?: number;
  /** The upper bound. `invalid_hereafter`: valid only while slot < this. */
  validUntil?: number;
  /** The ledger time the validator reads from `validFrom`. */
  timeMs?: number;
  /** `timeMs` minus the tip's attested time — the validator's own clock. */
  elapsedMs?: number;
  /** Bit length of the header's target. */
  headerTargetBits?: number;
  /** Bit length of the loosest target the rule allows at `elapsedMs`. */
  allowedTargetBits?: number;
  /**
   * Slots of validity actually left when the transaction was submitted.
   *
   * The granted window is always 110 slots. What decides whether a block lands
   * is how much of it survives to submission, and nothing reported that. On
   * Preview height 96 the lower bound came from a tip the node had not caught
   * up to, so 110 slots were granted and roughly **ten** were usable — the
   * transaction was dead before it was sent, and the granted figure looked
   * perfectly healthy.
   *
   * Measured against the **host clock**, deliberately and only for this.
   * `chooseValidityStart` refuses the host clock for the bound itself because
   * it drifts from the node's (18 s on a dockerised devnet), but that error bar
   * is irrelevant for telling 10 slots from 100. This is a diagnostic and must
   * never become a decision input — the bound stays the chain's.
   */
  usableSlots?: number;
  /** Milliseconds in each stage, in the order they ran. */
  stages: Array<[string, number]>;
  /**
   * Every Ogmios call the build made, by shape: count and total milliseconds.
   *
   * The stage timings say *where* a slow build spent its time; this says *what
   * it asked for*. On the evidence that one address walk costs ~13 s on either
   * host, the count is the whole explanation for a build that takes 100 s on
   * one and 10 s on the other.
   */
  queries: Map<string, { n: number; ms: number }>;
}

export function newBuildTrace(): BuildTrace {
  return { stages: [], queries: new Map() };
}

/** Count one Ogmios call into a trace. */
export function tapInto(trace: BuildTrace): (shape: string, ms: number) => void {
  return (shape, ms) => {
    const at = trace.queries.get(shape) ?? { n: 0, ms: 0 };
    at.n += 1;
    at.ms += ms;
    trace.queries.set(shape, at);
  };
}

/** Time one stage of a build into `trace`, if there is one. */
async function timed<T>(
  trace: BuildTrace | undefined,
  name: string,
  work: () => Promise<T>,
): Promise<T> {
  if (!trace) return work();
  const at = Date.now();
  try {
    return await work();
  } finally {
    trace.stages.push([name, Date.now() - at]);
  }
}

/**
 * One line, for the operator and for the next time this goes wrong.
 *
 * Targets are given as bit lengths because that is how the job log already
 * states them (`block target 2^226`), so the two can be compared by eye.
 */
export function describeTrace(trace: BuildTrace): string {
  const parts: string[] = [];
  if (trace.tipSlot !== undefined && trace.validFrom !== undefined) {
    const ahead = trace.validFrom - trace.tipSlot;
    parts.push(
      `slots tip ${trace.tipSlot} from ${trace.validFrom}` +
        (trace.validUntil === undefined ? "" : ` until ${trace.validUntil}`) +
        // Called out rather than left to arithmetic: a lower bound past the tip
        // is the one shape here that stops a transaction being includable now.
        (ahead > 0 ? ` (lower bound ${ahead} slot(s) AHEAD of the tip)` : ""),
    );
  }
  if (trace.usableSlots !== undefined) {
    // Said as a fraction of what was granted, because the granted figure on its
    // own reads as healthy even when almost none of it survived.
    const granted = Math.max(1, Math.floor(VALIDITY_WINDOW_MS / 1000));
    parts.push(
      `validity ${trace.usableSlots}/${granted} slots usable at submit` +
        (trace.usableSlots < 30 ? " — LOW, this block may not land" : ""),
    );
  }
  if (trace.elapsedMs !== undefined) parts.push(`elapsed ${trace.elapsedMs}ms`);
  if (trace.headerTargetBits !== undefined && trace.allowedTargetBits !== undefined) {
    parts.push(`target 2^${trace.headerTargetBits} vs allowed 2^${trace.allowedTargetBits}`);
  }
  if (trace.stages.length > 0) {
    const total = trace.stages.reduce((sum, [, ms]) => sum + ms, 0);
    parts.push(`${trace.stages.map(([n, ms]) => `${n} ${ms}ms`).join(", ")}, total ${total}ms`);
  }
  if (trace.queries.size > 0) {
    // Dearest first: the point of this line is which call to stop making.
    const by = [...trace.queries.entries()].sort((a, b) => b[1].ms - a[1].ms);
    const calls = by.reduce((sum, [, v]) => sum + v.n, 0);
    parts.push(
      `${calls} ogmios calls [` +
        by.map(([shape, v]) => `${shape} ×${v.n} ${v.ms}ms`).join(", ") +
        `]`,
    );
  }
  return parts.join("; ");
}

export interface GenesisResult {
  txId: string;
  state: State;
}

/**
 * Mint the state-thread token and write the first tip.
 *
 * Consumes the UTxO the validator is parameterised by, which is what makes
 * this possible exactly once: that output reference is baked into the script
 * hash, and a UTxO can be spent only one time.
 */
export async function genesisTransaction(
  blaze: Blaze<OgmiosProvider, Wallet>,
  provider: OgmiosProvider,
  artifacts: Artifacts,
): Promise<GenesisResult> {
  const genesisUtxo = (
    await provider.resolveUnspentOutputs([
      new Core.TransactionInput(
        Core.TransactionId(artifacts.genesisUtxo.txHash),
        BigInt(artifacts.genesisUtxo.index),
      ),
    ])
  )[0];

  if (!genesisUtxo) {
    throw new Error(
      `the genesis UTxO ${artifacts.genesisUtxo.txHash}#${artifacts.genesisUtxo.index} is already spent or does not exist — the chain can only be created once`,
    );
  }

  const { slot, timeMs } = await chooseValidityStart(provider);

  const state: State = {
    blockNumber: 0,
    currentHash: new Uint8Array(Buffer.from(artifacts.genesisHash, "hex")),
    currentTime: timeMs,
    baseTarget: BigInt(artifacts.initialTarget),
  };

  const tx = await blaze
    .newTransaction()
    .addInput(genesisUtxo)
    .provideScript(scriptOf(artifacts))
    .addMint(
      Core.PolicyId(artifacts.scriptHash),
      new Map([[assetName(TIP_TOKEN_NAME), 1n]]),
      genesisRedeemer(),
    )
    .lockAssets(
      scriptAddress(artifacts),
      tipValue(artifacts),
      Core.Datum.newInlineData(tipDatum(state)),
    )
    .setValidFrom(slot)
    .setValidUntil(validityUntil(provider, slot))
    .complete();

  const signed = await blaze.signTransaction(tx);
  const txId = await provider.postTransactionToChain(signed);
  return { txId: txId.toString(), state };
}

export interface BlockSubmission {
  /** The 80-byte header. */
  header: Uint8Array;
  /** The coinbase commitment whose SHA-256d is the header's merkle root. */
  coinbase: Uint8Array;
  /** SHA-256d of the header. */
  hash: Uint8Array;
}

/**
 * Submit one block: spend the tip, mint the reward to the committed address,
 * write the next tip.
 *
 * The payout is a plain output at the committed address, holding the reward
 * and `REWARD_LOVELACE`, with no datum. A coinbase committing a datum would
 * need that datum on the output, and this node does not take one yet, so it
 * refuses such a block rather than build one the validator would reject.
 */
export async function blockTransaction(
  blaze: Blaze<OgmiosProvider, Wallet>,
  provider: OgmiosProvider,
  artifacts: Artifacts,
  tipUtxo: Core.TransactionUnspentOutput,
  block: BlockSubmission,
  /**
   * Fund this block from the miner's prepaid balance instead of this wallet.
   *
   * When absent the endpoint pays, which is what every configuration except
   * 2 and 4 in `OPERATING.md` does. When present the draw is capped at the
   * agreed price and the remainder goes straight back; `prepay.ak` is what
   * enforces both, and this only has to build a transaction it will accept.
   */
  funder?: PrepayFunder,
  /** Filled in as this proceeds, so a failed build still says what it did. */
  trace?: BuildTrace,
): Promise<{ txId: string; next: State; validUntil: number }> {
  // Attribute every Ogmios call this build makes to this build. Restored in the
  // `finally` below rather than left set, so the tip poller's own queries are
  // never counted against a block.
  const taps = trace ? tapInto(trace) : undefined;
  const previousTap = provider.queryTap;
  if (taps) provider.queryTap = taps;
  try {
    return await buildBlockTransaction(blaze, provider, artifacts, tipUtxo, block, funder, trace);
  } finally {
    provider.queryTap = previousTap;
  }
}

async function buildBlockTransaction(
  blaze: Blaze<OgmiosProvider, Wallet>,
  provider: OgmiosProvider,
  artifacts: Artifacts,
  tipUtxo: Core.TransactionUnspentOutput,
  block: BlockSubmission,
  funder?: PrepayFunder,
  trace?: BuildTrace,
): Promise<{ txId: string; next: State; validUntil: number }> {
  const datum = tipUtxo.output().datum()?.asInlineData();
  if (!datum) throw new Error("the tip UTxO has no inline datum");
  const current = stateFromDatum(datum);

  const header = parseHeader(block.header);
  const commitment = parseCoinbase(block.coinbase);
  const height = current.blockNumber + 1;

  if (commitment.height !== height) {
    throw new Error(`coinbase commits height ${commitment.height}, chain is at ${height}`);
  }
  if (toHex(commitment.datum!) !== toHex(NO_DATUM_HASH)) {
    throw new Error(
      "the coinbase commits a payout datum; this node only builds payouts with no datum",
    );
  }

  // The earliest attested time at which this header's target is allowed. The
  // in-flight rule only loosens, so waiting is always sufficient and never
  // necessary twice. There is deliberately no upper bound on how old the tip
  // may be: a long gap is exactly the case the in-flight loosening exists for,
  // and refusing to build on an old tip would reintroduce the stall the rule
  // removes.
  const notBefore = Math.max(current.currentTime, 0);
  const { slot, timeMs, tipSlot } = await timed(trace, "validity", () =>
    chooseValidityStart(provider, notBefore),
  );

  const elapsed = timeMs - current.currentTime;
  const allowed = allowedTarget(current.baseTarget, elapsed);
  if (trace) {
    trace.tipSlot = tipSlot;
    trace.validFrom = Number(slot.valueOf());
    trace.timeMs = timeMs;
    trace.elapsedMs = elapsed;
    trace.headerTargetBits = header.target.toString(2).length;
    trace.allowedTargetBits = allowed.toString(2).length;
  }
  if (header.target > allowed) {
    throw new Error(
      `header target is easier than the rule allows at ${elapsed}ms after the tip; ` +
        `this block is not yet valid`,
    );
  }
  const next: State = {
    blockNumber: height,
    currentHash: block.hash,
    currentTime: timeMs,
    baseTarget: nextBaseTarget(current.baseTarget, elapsed),
  };

  const reward = blockReward(height);
  if (reward <= 0n) throw new Error(`height ${height} is past the final halving`);

  // The validator compares the payout's serialised address with the committed
  // bytes, so rebuilding the address has to round-trip exactly.
  const payoutAddress = commitmentToAddress(commitment.address, provider.network);
  if (toHex(addressToCommitment(payoutAddress)) !== toHex(commitment.address)) {
    throw new Error("the committed address does not round-trip; refusing to build its payout");
  }

  const payout = new Core.Value(REWARD_LOVELACE, new Map([[whatAsset(artifacts), reward]]));
  const seed = outputReferenceOf(tipUtxo);
  const reference = await timed(trace, "reference", () => referenceInput(provider, artifacts));

  // Held rather than recomputed at the call site, because the caller has to
  // wait on exactly the bound this transaction carries. The ledger discards it
  // the moment the chain passes this slot, so it is the only honest deadline
  // for a confirmation wait — see `./confirm.ts`.
  const until = validityUntil(provider, slot);

  let started = blaze
    .newTransaction()
    .addInput(tipUtxo, blockRedeemer(block.header, block.coinbase))
    .useCoinSelector(noWhatSelector(artifacts));

  let drawn = 0n;
  if (funder) {
    const held = funder.utxo.output().amount().coin();
    const { draw, change } = planDraw(held, funder.instance.blockFee);

    started = started
      .addInput(funder.utxo, SUBMIT_REDEEMER())
      .provideScript(cborToScript(funder.instance.script, "PlutusV3"))
      // `consented` reads `extra_signatories`, which is the transaction's
      // **required signers** field and not the witness set. Blaze signs with
      // this wallet either way, but a signature that is merely present does not
      // appear there — so without this the draw fails inside the script with
      // nothing to read.
      .addRequiredSigner(Core.Ed25519KeyHashHex(funder.spenderKeyHash));

    if (change > 0n) {
      // No datum. `sole_change` refuses one outright, because its size raises
      // the min-ada the output has to clear.
      //
      // `addOutput` and not `payLovelace`, which asserts its destination is
      // **not** a script address — a sound default, since paying a script
      // without a datum usually strands the money, and exactly wrong here: the
      // prepay is a script whose change must carry no datum, and the only
      // spender of that output is the contract that just agreed to the draw.
      // `payLovelace` threw `assertPaymentsAddress` and took the block with it,
      // so every draw that left change was unbuildable.
      started = started.addOutput(
        new Core.TransactionOutput(funder.instance.address, new Core.Value(change)),
      );
    }

    // What the miner actually gives up. Blaze derives it by balancing — the
    // draw is whatever does not come back — so this is the one place it can be
    // stated and checked rather than assumed.
    if (draw > funder.instance.blockFee) {
      throw new Error(
        `this block would draw ${draw} lovelace against an agreed price of ` +
          `${funder.instance.blockFee}; refusing to build it`,
      );
    }
    drawn = draw;
  }

  // `complete()` is where coin selection and the Ogmios script evaluation run,
  // so it is the stage most likely to account for a slow build.
  const tx = await timed(trace, "complete", () =>
    (reference ? started.addReferenceInput(reference) : started.provideScript(scriptOf(artifacts)))
      .addMint(
        Core.PolicyId(artifacts.scriptHash),
        new Map([[assetName(TOKEN_NAME), reward]]),
        mineRedeemer(seed.txHash, seed.index),
      )
      .lockAssets(
        scriptAddress(artifacts),
        tipValue(artifacts, tipUtxo.output().amount().coin()),
        Core.Datum.newInlineData(tipDatum(next)),
      )
      .payAssets(payoutAddress, payout)
      .setValidFrom(slot)
      .setValidUntil(until)
      .complete(),
  );

  assertBlockShape(tx, artifacts, payoutAddress, reward);
  // `drawn` is the *planned* figure. `assertPrepayShape` measures the built
  // transaction instead (design.md §B PP-06), so the planned figure is passed
  // only to be compared with what Blaze actually produced — a disagreement
  // between them is the thing neither check could see before.
  if (funder) assertPrepayShape(tx, funder, drawn);

  const signed = await timed(trace, "sign", () => blaze.signTransaction(tx));
  const txId = await timed(trace, "submit", () => provider.postTransactionToChain(signed));
  if (trace) {
    // After the submit, because that is the moment the number means something.
    const nowSlot = Number(provider.unixToSlot(Date.now()).valueOf());
    trace.usableSlots = Number(until.valueOf()) - nowSlot;
  }
  return { txId: txId.toString(), next, validUntil: Number(until.valueOf()) };
}

/**
 * Check the built transaction is one the validator will accept, before a
 * block is wasted on it: one tip, and exactly one output holding WHAT, at the
 * winner's address, holding exactly the reward and nothing but ada besides.
 */
function assertBlockShape(
  tx: Core.Transaction,
  artifacts: Artifacts,
  payoutAddress: Core.Address,
  reward: bigint,
): void {
  const outputs = tx.body().outputs();
  const tip = tipAsset(artifacts);
  const what = whatAsset(artifacts);

  const tips = outputs.filter(
    (o) =>
      o.address().toBech32() === artifacts.scriptAddress &&
      (o.amount().multiasset()?.get(tip) ?? 0n) === 1n,
  );
  if (tips.length !== 1) {
    throw new Error(`${tips.length} outputs carry the state-thread token; the validator wants one`);
  }

  const holding = outputs.filter((o) => (o.amount().multiasset()?.get(what) ?? 0n) > 0n);
  if (holding.length !== 1) {
    throw new Error(
      `${holding.length} outputs hold WHAT; the validator wants exactly one — ` +
        "did coin selection pick up a WHAT-holding UTxO of this wallet?",
    );
  }
  const payout = holding[0]!;
  if (payout.address().toBech32() !== payoutAddress.toBech32()) {
    throw new Error(`the WHAT output is at ${payout.address().toBech32()}, not the winner's address`);
  }
  if (payout.amount().multiasset()?.get(what) !== reward) {
    throw new Error("the WHAT output does not hold exactly the reward");
  }
  if ((payout.amount().multiasset()?.size ?? 0) !== 1) {
    throw new Error("the WHAT output holds other assets; rule 4 would refuse it");
  }
}

/**
 * The wallet cannot pay for this block, and no retry will change that.
 *
 * Distinguished by class rather than by matching a message, because the
 * submitter has to tell it apart from a transient failure: a timed-out
 * confirmation is worth one rebuild, and an empty wallet is worth none.
 *
 * It carries the three figures an operator needs rather than a sentence,
 * because the two causes need opposite actions and only the numbers tell them
 * apart. Ada that is **trapped** on WHAT-holding outputs is recovered with
 * `npm run sweep` and costs nothing; a wallet that is simply **empty** needs a
 * transfer. Saying "short of N lovelace" named neither.
 */
export class InsufficientFunds extends Error {
  readonly kind = "insufficient-funds";

  constructor(
    /** Lovelace the block builder could actually use. */
    readonly spendable: bigint,
    /** Lovelace this block needed. */
    readonly needed: bigint,
    /** Lovelace sitting on WHAT-holding outputs, invisible to coin selection. */
    readonly trapped: bigint,
    /** How many outputs that is spread across. */
    readonly trappedOutputs: number,
  ) {
    super(
      `cannot pay for this block: ${ada(spendable)} spendable, ${ada(needed)} needed` +
        (trapped > 0n
          ? `. ${ada(trapped)} more is trapped on ${trappedOutputs} WHAT output(s) — ` +
            "free it with `npm run sweep`"
          : ". Send ada to this wallet"),
    );
  }

  /** The one-line instruction, on its own, for a log that wants it separately. */
  get remedy(): string {
    return this.trapped > 0n
      ? `run \`npm run sweep\` to free ${ada(this.trapped)}`
      : `send ada to this wallet`;
  }
}

/** Lovelace as an operator reads it. */
function ada(lovelace: bigint): string {
  return `${(Number(lovelace) / 1e6).toFixed(2)} ADA`;
}

/**
 * Coin selection that never spends a UTxO holding WHAT.
 *
 * Largest-first over everything else, until the shortfall is covered with
 * room for change. Blaze calls this both for balancing and for collateral.
 * The UTxOs it skips are the operator's own rewards, which it can move with
 * any ordinary wallet transaction.
 *
 * It takes a **second** input whenever a second one exists, which is the only
 * thing that consolidates this wallet. A block needs under 4 ada, so
 * largest-first otherwise covers it from the biggest UTxO every time and the
 * smaller ones are never touched again: a wallet that arrives at several —
 * from a sweep's change, or several top-ups — stays that way for ever.
 * Pairing the largest with the next largest folds them one per block instead,
 * and change comes back as one output. An input is about 40 bytes here, since
 * a single-key wallet signs every one of them with the same witness, so the
 * second costs under 0.002 ada against a block fee of ~0.32.
 */
export function noWhatSelector(artifacts: Artifacts) {
  const what = whatAsset(artifacts);
  // Blaze's selector type comes from its own copy of core, so the signature is
  // kept loose here and checked by use.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((inputs: Core.TransactionUnspentOutput[], dearth: Core.Value): any => {
    const holdsWhat = (u: Core.TransactionUnspentOutput) =>
      (u.output().amount().multiasset()?.get(what) ?? 0n) > 0n;

    if ((dearth.multiasset()?.size ?? 0) > 0) {
      throw new Error("this transaction is short of native assets the wallet cannot supply");
    }

    const usable = inputs
      .filter((u) => !holdsWhat(u))
      .sort((a, b) => {
        const d = b.output().amount().coin() - a.output().amount().coin();
        return d > 0n ? 1 : d < 0n ? -1 : 0;
      });

    const need = dearth.coin() + 2_000_000n;
    // Two inputs when two exist, so the wallet folds toward one UTxO. Safe
    // even on the collateral call, where this returns the same pair: the
    // ledger already accepts a single-UTxO wallet pledging the output it is
    // also spending, which is how every block so far has been funded.
    const minInputs = usable.length > 1 ? 2 : 1;
    const selected: Core.TransactionUnspentOutput[] = [];
    let coin = 0n;
    const assets = new Map<Core.AssetId, bigint>();
    for (const u of usable) {
      if (coin >= need && selected.length >= minInputs) break;
      selected.push(u);
      coin += u.output().amount().coin();
      for (const [id, q] of u.output().amount().multiasset() ?? []) {
        assets.set(id, (assets.get(id) ?? 0n) + q);
      }
    }
    if (coin < dearth.coin()) {
      // Both causes, measured here where the inputs are in hand: what coin
      // selection could use, and what it had to ignore.
      const withheld = inputs.filter(holdsWhat);
      throw new InsufficientFunds(
        coin,
        dearth.coin(),
        withheld.reduce((sum, u) => sum + u.output().amount().coin(), 0n),
        withheld.length,
      );
    }

    return {
      selectedInputs: selected,
      leftoverInputs: inputs.filter((u) => !selected.includes(u)),
      selectedValue: new Core.Value(coin, assets.size > 0 ? assets : undefined),
    };
  }) as Parameters<ReturnType<Blaze<OgmiosProvider, Wallet>["newTransaction"]>["useCoinSelector"]>[0];
}

/**
 * Coin selection for a pool payout: the mirror of `noWhatSelector`.
 *
 * A pool's WHAT arrives one UTxO per block, so after a day at ten-minute
 * spacing it is spread across 144 of them. Blaze's default selector cannot
 * spend that many: `micahsSelector` runs `wideSelection` then `deepSelection`
 * and **both are capped at 30 iterations**, one input each. The wide pass
 * takes one input, after which the goal is a single asset type and it breaks,
 * so the deep pass does the rest — **31 inputs, measured, which is 1,550 WHAT
 * at 50 a block.**
 *
 * It does throw, but it throws `UTxO Balance Insufficient` and names no cap,
 * on a wallet the operator can see is funded — so it reads as an empty pool
 * rather than a selector limit. `--batch` does not help either: it bounds
 * outputs while the limit is on inputs, and one miner's balance is paid as a
 * single output, so a miner owed more than 1,550 WHAT cannot be paid at all.
 *
 * So select here instead: WHAT first, largest holding first, until the payout
 * is covered, then ada from whatever is left over. No iteration bound.
 */
export function whatPayoutSelector(artifacts: Artifacts) {
  const what = whatAsset(artifacts);
  // Blaze's selector type comes from its own copy of core, so the signature is
  // kept loose here and checked by use.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((inputs: Core.TransactionUnspentOutput[], dearth: Core.Value): any => {
    const whatOf = (u: Core.TransactionUnspentOutput) =>
      u.output().amount().multiasset()?.get(what) ?? 0n;

    const wanted = dearth.multiasset() ?? new Map<Core.AssetId, bigint>();
    for (const [id, q] of wanted) {
      if (id !== what && q > 0n) {
        throw new Error(`a payout cannot supply ${id}: the pool holds only WHAT and ada`);
      }
    }
    const needWhat = wanted.get(what) ?? 0n;

    const selected: Core.TransactionUnspentOutput[] = [];
    let coin = 0n;
    let got = 0n;
    const take = (u: Core.TransactionUnspentOutput) => {
      selected.push(u);
      coin += u.output().amount().coin();
      got += whatOf(u);
    };

    // WHAT, largest holding first — fewest inputs for the amount, which keeps
    // the transaction inside the 16 KB limit for as long as possible.
    const holders = inputs
      .filter((u) => whatOf(u) > 0n)
      .sort((a, b) => {
        const d = whatOf(b) - whatOf(a);
        return d > 0n ? 1 : d < 0n ? -1 : 0;
      });
    for (const u of holders) {
      if (got >= needWhat) break;
      take(u);
    }
    if (got < needWhat) {
      throw new Error(
        `the pool holds ${got} of the ${needWhat} WHAT base units this payout owes, ` +
          `across ${holders.length} UTxO(s) — it cannot pay what it has not been credited`,
      );
    }

    // Then ada, from everything not already taken. The WHAT UTxOs carry ada of
    // their own, which often covers the whole payout on its own.
    const need = dearth.coin() + 2_000_000n;
    const rest = inputs
      .filter((u) => !selected.includes(u))
      .sort((a, b) => {
        const d = b.output().amount().coin() - a.output().amount().coin();
        return d > 0n ? 1 : d < 0n ? -1 : 0;
      });
    for (const u of rest) {
      if (coin >= need) break;
      take(u);
    }
    if (coin < dearth.coin()) {
      throw new Error(
        `this wallet has ${coin} lovelace against the ${dearth.coin()} a payout of ` +
          `${selected.length} input(s) needs — each miner paid carries ` +
          `${Number(REWARD_LOVELACE) / 1e6} ada with their WHAT`,
      );
    }

    const assets = new Map<Core.AssetId, bigint>();
    for (const u of selected) {
      for (const [id, q] of u.output().amount().multiasset() ?? []) {
        assets.set(id, (assets.get(id) ?? 0n) + q);
      }
    }

    return {
      selectedInputs: selected,
      leftoverInputs: inputs.filter((u) => !selected.includes(u)),
      selectedValue: new Core.Value(coin, assets.size > 0 ? assets : undefined),
    };
  }) as Parameters<ReturnType<Blaze<OgmiosProvider, Wallet>["newTransaction"]>["useCoinSelector"]>[0];
}

/** One miner's share of a pool distribution. */
export interface Payout {
  /** Where to send it: the miner's own address. */
  address: Core.Address;
  /** WHAT to send. */
  amount: bigint;
}

/**
 * A pool paying its miners: ordinary transfers of WHAT from the pool's
 * wallet, one output per miner, each with the minimum ada it needs. That ada
 * goes to the miner, so a pool sets its payout threshold with it in mind.
 *
 * Nothing here involves the validator. WHAT is a native token and moves like
 * one; the pool's rewards are already in its wallet.
 */
export async function payoutTransaction(
  blaze: Blaze<OgmiosProvider, Wallet>,
  artifacts: Artifacts,
  payouts: Payout[],
): Promise<{ txId: string; paid: bigint }> {
  if (payouts.length === 0) throw new Error("nothing to pay");

  const what = whatAsset(artifacts);
  let builder = blaze.newTransaction().useCoinSelector(whatPayoutSelector(artifacts));
  let paid = 0n;
  for (const { address, amount } of payouts) {
    if (amount <= 0n) throw new Error("a payout must be positive");
    builder = builder.payAssets(address, new Core.Value(REWARD_LOVELACE, new Map([[what, amount]])));
    paid += amount;
  }

  const tx = await builder.complete();
  const signed = await blaze.signTransaction(tx);
  const txId = await blaze.provider.postTransactionToChain(signed);
  return { txId: txId.toString(), paid };
}

function outputReferenceOf(utxo: Core.TransactionUnspentOutput): {
  txHash: Uint8Array;
  index: number;
} {
  return {
    txHash: new Uint8Array(Buffer.from(utxo.input().transactionId(), "hex")),
    index: Number(utxo.input().index()),
  };
}

/**
 * Who pays for a block, when it is not the endpoint.
 *
 * `spenderKeyHash` is the endpoint's payment key hash, which has to be
 * declared as a required signer rather than merely signing: `prepay.ak` reads
 * `extra_signatories`, and that is the transaction's required-signers field.
 */
export interface PrepayFunder {
  instance: PrepayInstance;
  utxo: Core.TransactionUnspentOutput;
  spenderKeyHash: string;
}

/**
 * Check the prepay half before a block is wasted on it.
 *
 * Same purpose as `assertBlockShape`: every one of these is something
 * `prepay.ak` refuses, and finding out from a failed script costs the height.
 */
/**
 * Does the transaction declare this key hash as a required signer?
 *
 * `toCore()`, and that is the whole of this function's reason to exist. The
 * values in `requiredSigners()` are `Hash` objects whose `toString()` is
 * `[object Object]`, so comparing the stringified value to a hex hash was false
 * for every transaction ever built — and the guard below therefore refused
 * **every** prepaid block while the transaction it was inspecting was correct.
 * A check that cannot pass is worse than no check at all: it reads as the thing
 * it is checking being broken, and it is why this is a named, tested function
 * rather than a comparison inlined in an assertion.
 */
export function declaresSigner(
  signers: readonly { toCore(): string }[],
  keyHash: string,
): boolean {
  return signers.some((s) => s.toCore() === keyHash);
}

function assertPrepayShape(
  tx: Core.Transaction,
  funder: PrepayFunder,
  drawn: bigint,
): void {
  const prepayBech32 = funder.instance.address.toBech32();

  // Submit(0a): one invocation, one price.
  const inputs = tx.body().inputs().values();
  const ours = inputs.filter(
    (i) =>
      i.transactionId() === funder.utxo.input().transactionId() &&
      i.index() === funder.utxo.input().index(),
  );
  if (ours.length !== 1) {
    throw new Error(`${ours.length} prepay inputs; the validator wants exactly one`);
  }

  // Submit(4): at most one output comes back here, and it carries no datum.
  const change = tx
    .body()
    .outputs()
    .filter((o) => o.address().toBech32() === prepayBech32);
  if (change.length > 1) {
    throw new Error(`${change.length} outputs return to the prepay; the validator wants at most one`);
  }
  if (change[0]?.datum() !== undefined) {
    throw new Error("the prepay change carries a datum; the validator refuses one");
  }

  // Submit(5): the price, **measured rather than assumed**.
  //
  // `drawn` is what `planDraw` intended, and comparing it with `blockFee` could
  // never fire: the builder had already refused a plan over the price a few
  // lines earlier, so this was the same comparison on the same number
  // (design.md §B PP-06). What the validator actually bounds is
  // `own_value - change`, where `change` is whatever Blaze's balancing put back
  // — so that is what this reads off the built transaction.
  const held = funder.utxo.output().amount().coin();
  const changeBack = change[0]?.amount().coin() ?? 0n;
  const measured = held - changeBack;
  if (measured > funder.instance.blockFee) {
    throw new Error(
      `this block draws ${measured} lovelace from the prepay — ${held} held less ` +
        `${changeBack} returned — against an agreed price of ${funder.instance.blockFee}`,
    );
  }
  if (measured !== drawn) {
    // Not fatal: the validator bounds the draw and does not care what anybody
    // planned. But the two disagreeing means balancing moved the figure, and
    // that is worth refusing to submit over rather than discovering in a ledger
    // the endpoint's margin is short against.
    throw new Error(
      `the built transaction draws ${measured} where the plan drew ${drawn}; ` +
        `balancing moved the figure and the margin is not what was priced`,
    );
  }

  // Submit(2): the prepay drawn on belongs to the miner this block pays.
  //
  // The one check this function was missing, and the one it most obviously
  // existed for. `Submit(2)` requires the single WHAT-holding output's
  // serialised address to equal *this* instance's `payout`, so a transaction
  // that draws on one miner's balance while paying another is refused on
  // chain — after the build, the submission and the collateral a failed script
  // forfeits. The collector resolved the funder from a field the protocol says
  // carries no authority (design.md §B PP2-09) and nothing here noticed, which
  // made this the standing answer to round one's question: find a refusable
  // transaction `assertPrepayShape` passes.
  //
  // Compared through `addressToCommitment` rather than on bech32, because that
  // is the encoding the validator compares and the one `plutus.test.ts` pins
  // against the Aiken fixture. Two addresses that differ only in a header byte
  // are two addresses to `Submit(2)`.
  const committed = toHex(addressToCommitment(funder.instance.payout));
  const paid = tx
    .body()
    .outputs()
    .filter((o) => (o.amount().multiasset()?.size ?? 0) > 0);
  if (paid.length !== 1) {
    throw new Error(
      `${paid.length} outputs carry native assets; the validator wants exactly one, the reward`,
    );
  }
  const paidTo = toHex(addressToCommitment(paid[0]!.address()));
  if (paidTo !== committed) {
    throw new Error(
      "the reward is paid to an address this prepay is not for: the balance belongs to " +
        `${funder.instance.payout.toBech32()}. A funder resolved from anything but the ` +
        "coinbase is how this happens.",
    );
  }

  // Submit(0): the endpoint has to be a declared required signer, not merely a
  // witness. This is the check that catches the mistake that is otherwise an
  // opaque script failure.
  const signers = tx.body().requiredSigners()?.values() ?? [];
  if (!declaresSigner(signers, funder.spenderKeyHash)) {
    throw new Error(
      "the endpoint is not a required signer; `consented` reads extra_signatories " +
        "and a witness alone does not appear there",
    );
  }
}
