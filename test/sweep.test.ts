import assert from "node:assert/strict";
import test from "node:test";

import { Core } from "@blaze-cardano/sdk";

import {
  SWEEP_FLOOR_LOVELACE,
  SWEEP_MAX_INPUTS,
  planSweep,
  spendableLovelace,
  sweepAdvice,
} from "../src/submit/sweep.js";
import { SubmitPipeline } from "../src/submit/pipeline.js";
import { InsufficientFunds, noWhatSelector } from "../src/submit/transactions.js";
import { REWARD_LOVELACE } from "../src/submit/transactions.js";

const POLICY = "4379c80e0202eb43ee69d394a0cfd9e85a7fe924ed9cd2e52aa98d5f";
const WHAT = Core.AssetId(`${POLICY}57484154`);
/** Some other token, to prove the filter is on WHAT and not "any asset". */
const OTHER = Core.AssetId(`${POLICY}746970`);

const ADDRESS = new Core.Address({
  type: Core.AddressType.EnterpriseKey,
  networkId: Core.NetworkId.Testnet,
  paymentPart: { type: Core.CredentialType.KeyHash, hash: "ab".repeat(28) as Core.Hash28ByteBase16 },
});

let nth = 0;
/** A UTxO at the wallet, carrying `lovelace` and optionally some asset. */
function utxo(lovelace: bigint, assets?: Array<[Core.AssetId, bigint]>) {
  nth += 1;
  const input = new Core.TransactionInput(
    Core.TransactionId(nth.toString(16).padStart(64, "0")),
    0n,
  );
  const value = new Core.Value(lovelace, assets ? new Map(assets) : undefined);
  return new Core.TransactionUnspentOutput(input, new Core.TransactionOutput(ADDRESS, value));
}

test("only WHAT-holding UTxOs are swept", () => {
  const plan = planSweep(
    [
      utxo(10_000_000n), // pure ada — already spendable, leave it alone
      utxo(1_500_000n, [[WHAT, 50n]]),
      utxo(1_500_000n, [[OTHER, 1n]]), // a different token is not our business
      utxo(1_500_000n, [[WHAT, 50n]]),
    ],
    WHAT,
  );
  assert.equal(plan.inputs.length, 2);
  assert.equal(plan.what, 100n);
  assert.equal(plan.lovelaceIn, 3_000_000n);
});

test("the reclaim is every input's ada less the one min-ada left behind", () => {
  // Ten blocks' worth: ten UTxOs each holding the reward and its 1.5 ada.
  const plan = planSweep(
    Array.from({ length: 10 }, () => utxo(REWARD_LOVELACE, [[WHAT, 50n]])),
    WHAT,
  );
  assert.equal(plan.inputs.length, 10);
  assert.equal(plan.what, 500n);
  assert.equal(plan.lovelaceIn, 10n * REWARD_LOVELACE);
  // Nine of the ten min-adas come back; the tenth still holds the output.
  assert.equal(plan.reclaimed, 9n * REWARD_LOVELACE);
});

test("largest ada first, so a capped pass frees as much as it can", () => {
  const plan = planSweep(
    [
      utxo(1_500_000n, [[WHAT, 50n]]),
      utxo(9_000_000n, [[WHAT, 50n]]),
      utxo(1_500_000n, [[WHAT, 50n]]),
      utxo(5_000_000n, [[WHAT, 50n]]),
    ],
    WHAT,
    2,
  );
  assert.equal(plan.inputs.length, 2);
  assert.equal(plan.lovelaceIn, 14_000_000n, "took the 9 and the 5");
  assert.equal(plan.remaining, 2, "and said so");
});

test("a wallet with one WHAT UTxO frees nothing", () => {
  // The caller refuses this rather than paying a fee to rebuild the UTxO it
  // started from.
  const plan = planSweep([utxo(REWARD_LOVELACE, [[WHAT, 50n]])], WHAT);
  assert.equal(plan.inputs.length, 1);
  assert.equal(plan.reclaimed, 0n);
  assert.equal(plan.remaining, 0);
});

test("inputs carrying less than one min-ada between them do not pretend to free ada", () => {
  // Possible if a payout ever rode on less than REWARD_LOVELACE. A negative
  // reclaim is the honest answer and the caller stops.
  const plan = planSweep([utxo(400_000n, [[WHAT, 1n]]), utxo(400_000n, [[WHAT, 1n]])], WHAT);
  assert.ok(plan.reclaimed < 0n, `expected negative, got ${plan.reclaimed}`);
});

test("a nonsense cap is refused rather than silently doing nothing useful", () => {
  assert.throws(() => planSweep([], WHAT, 1), /at least 2 inputs/);
  assert.throws(() => planSweep([], WHAT, 0), /at least 2 inputs/);
});

test("a wallet with no WHAT at all is an empty plan, not an error", () => {
  const plan = planSweep([utxo(10_000_000n), utxo(2_000_000n)], WHAT);
  assert.equal(plan.inputs.length, 0);
  assert.equal(plan.what, 0n);
  assert.equal(plan.remaining, 0);
});

test("the default cap leaves room under the 16 KB transaction limit", () => {
  // ~40 bytes per input, measured from the fee of a 60-input sweep on Preview.
  // A single-key wallet signs every input with one witness, so the witness is
  // not per input. The protocol maximum is 16384.
  assert.ok(SWEEP_MAX_INPUTS * 40 < 16_384 / 1.3, "default cap should keep ~30% headroom");
});

// ------------------------------------------------- when to sweep, and whether

test("spendable ada ignores everything sitting on a WHAT UTxO", () => {
  const utxos = [utxo(8_000_000n), utxo(1_500_000n, [[WHAT, 50n]]), utxo(2_000_000n)];
  // The number a wallet UI shows is 11.5 ada. The number the block builder can
  // use is 10.
  assert.equal(spendableLovelace(utxos, WHAT), 10_000_000n);
});

test("a healthy wallet needs nothing", () => {
  const advice = sweepAdvice(
    [utxo(50_000_000n), utxo(1_500_000n, [[WHAT, 50n]]), utxo(1_500_000n, [[WHAT, 50n]])],
    WHAT,
  );
  assert.equal(advice.needed, false);
  assert.equal(advice.starved, false);
});

test("low ada with trapped WHAT is sweepable", () => {
  const advice = sweepAdvice(
    [
      utxo(2_000_000n),
      ...Array.from({ length: 6 }, () => utxo(REWARD_LOVELACE, [[WHAT, 50n]])),
    ],
    WHAT,
  );
  assert.equal(advice.needed, true, "below the floor and there is something to free");
  assert.equal(advice.starved, false);
  assert.equal(advice.spendable, 2_000_000n);
  assert.equal(advice.plan.reclaimed, 5n * REWARD_LOVELACE);
});

test("low ada with nothing to sweep is starvation, not a sweep", () => {
  // The distinction the operator needs: this one cannot be fixed locally.
  const advice = sweepAdvice([utxo(2_000_000n)], WHAT);
  assert.equal(advice.needed, false);
  assert.equal(advice.starved, true, "it wants more ada, not consolidation");
});

test("one trapped UTxO is starvation too — sweeping it frees nothing", () => {
  const advice = sweepAdvice([utxo(1_000_000n), utxo(REWARD_LOVELACE, [[WHAT, 50n]])], WHAT);
  assert.equal(advice.needed, false);
  assert.equal(advice.starved, true);
});

test("the floor is configurable, and the default is five blocks of headroom", () => {
  const utxos = [
    utxo(12_000_000n),
    utxo(REWARD_LOVELACE, [[WHAT, 50n]]),
    utxo(REWARD_LOVELACE, [[WHAT, 50n]]),
  ];
  assert.equal(sweepAdvice(utxos, WHAT).needed, false, "12 ada is above the 10 ada default");
  assert.equal(sweepAdvice(utxos, WHAT, 20_000_000n).needed, true, "but not above 20");
  // ~1.8 ada a block, so the default is about five blocks.
  assert.ok(SWEEP_FLOOR_LOVELACE / 1_800_000n >= 5n);
});

test("an auto-sweep takes its turn behind a block submission", async () => {
  // One wallet, so a sweep and a block building at the same moment can select
  // the same UTxO and one fails for no visible reason.
  const pipeline = new SubmitPipeline();
  const order: string[] = [];

  pipeline.claim(7);
  pipeline.run(7, async () => {
    await new Promise((r) => setTimeout(r, 30));
    order.push("block");
  });
  pipeline.exclusive("auto-sweep", async () => void order.push("sweep"));

  await pipeline.drain();
  assert.deepEqual(order, ["block", "sweep"], "the block went first");
  assert.equal(pipeline.inFlight, 0);
});

test("a failing auto-sweep reopens no height and does not break the chain", async () => {
  const pipeline = new SubmitPipeline();
  const lines: string[] = [];
  const p = new SubmitPipeline({ log: (l) => lines.push(l) });

  p.claim(9);
  p.exclusive("auto-sweep", async () => {
    throw new Error("ogmios said no");
  });
  await p.drain();

  assert.equal(p.attempted, 9, "the claimed height is untouched");
  assert.equal(p.inFlight, 0);
  assert.ok(lines.some((l) => l.includes("auto-sweep failed")), lines.join("|"));
  void pipeline;
});

// ------------------------------------ coin selection, and folding the wallet

/** Just enough of an `Artifacts` for `whatAsset` to derive WHAT from. */
const ARTIFACTS = { scriptHash: POLICY } as Parameters<typeof noWhatSelector>[0];
/** What a block transaction is actually short of, before the 2 ada of room. */
const DEARTH = new Core.Value(1_823_000n);

/** The selector's result, with the loose `any` narrowed back down. */
function select(utxos: Core.TransactionUnspentOutput[], dearth = DEARTH) {
  return (noWhatSelector(ARTIFACTS) as unknown as (
    i: Core.TransactionUnspentOutput[],
    d: Core.Value,
  ) => { selectedInputs: Core.TransactionUnspentOutput[]; selectedValue: Core.Value })(
    utxos,
    dearth,
  );
}

test("a second input is taken whenever a second one exists, so the wallet folds", () => {
  // The whole point: 649 ada covers a 1.82 ada block on its own, so without
  // this the four smaller UTxOs are never touched and the wallet never folds.
  const chosen = select([
    utxo(649_455_443n),
    utxo(88_238_755n),
    utxo(88_238_755n),
    utxo(22_308_495n),
  ]);
  assert.equal(chosen.selectedInputs.length, 2, "two, not one and not all four");
  assert.equal(chosen.selectedValue.coin(), 737_694_198n, "largest paired with next largest");
});

test("one UTxO is still selected alone, so a folded wallet stays folded", () => {
  const chosen = select([utxo(649_455_443n)]);
  assert.equal(chosen.selectedInputs.length, 1);
});

test("a WHAT UTxO is never the second input, however much ada it carries", () => {
  // The reward outputs are the richest thing at a solo miner's address in
  // count, and taking one would put a second WHAT output in the block.
  const chosen = select([utxo(649_455_443n), utxo(500_000_000n, [[WHAT, 50n]])]);
  assert.equal(chosen.selectedInputs.length, 1, "nothing else is usable, so one is right");
  assert.equal(chosen.selectedValue.coin(), 649_455_443n);
});

test("more inputs are still taken when two do not cover the block", () => {
  const chosen = select([utxo(1_000_000n), utxo(1_000_000n), utxo(1_000_000n), utxo(1_000_000n)]);
  assert.equal(chosen.selectedInputs.length, 4, "the floor is a minimum, not a maximum");
});

test("an unfundable wallet still reports trapped WHAT rather than a bare shortfall", () => {
  assert.throws(
    () => select([utxo(400_000n), utxo(1_500_000n, [[WHAT, 50n]])]),
    (e: unknown) => e instanceof InsufficientFunds && /trapped on 1 WHAT output/.test(e.message),
  );
});

// ------------------------------------------- what the operator actually reads

test("the unfunded message names the fix, and the fix depends on the cause", () => {
  // Two causes, opposite actions. "short of 1823000 lovelace" named neither,
  // which is the whole reason these are pinned.
  const trapped = new InsufficientFunds(412_000n, 1_823_000n, 18_000_000n, 12);
  assert.match(trapped.message, /0\.41 ADA spendable/, "ada, not lovelace");
  assert.match(trapped.message, /1\.82 ADA needed/);
  assert.match(trapped.message, /18\.00 ADA more is trapped on 12 WHAT output/);
  assert.match(trapped.remedy, /npm run sweep/, "sweepable: sweep it");
  assert.doesNotMatch(trapped.remedy, /send ada/, "do not ask for a transfer it does not need");

  const empty = new InsufficientFunds(412_000n, 1_823_000n, 0n, 0);
  assert.match(empty.message, /Send ada to this wallet/);
  assert.doesNotMatch(empty.message, /trapped/, "nothing is trapped, so do not mention it");
  assert.match(empty.remedy, /send ada/);
  assert.doesNotMatch(empty.remedy, /sweep/, "a sweep would free nothing");
});

test("no raw lovelace and no internal jargon reaches the operator", () => {
  for (const e of [
    new InsufficientFunds(412_000n, 1_823_000n, 18_000_000n, 12),
    new InsufficientFunds(0n, 1_823_000n, 0n, 0),
  ]) {
    assert.doesNotMatch(e.message, /lovelace/i, "an operator thinks in ada");
    assert.doesNotMatch(e.message, /UTxOs?,|noWhatSelector|coin selection/,
      "say the situation, not the mechanism");
  }
});
