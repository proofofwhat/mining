import assert from "node:assert/strict";
import test from "node:test";

import { Core } from "@blaze-cardano/sdk";
import { CoinSelector } from "@blaze-cardano/tx";

import { REWARD_LOVELACE, whatPayoutSelector } from "../src/submit/transactions.js";
import type { Artifacts } from "../src/tools/blueprint.js";

/**
 * The shape that broke a real payout: 296 blocks of 50 WHAT, one UTxO each,
 * owed to a single miner. Blaze's default selector caps at 30 inputs, so
 * anything above 1,500 WHAT failed with a balance error on a funded wallet.
 */
const POLICY = "64443a2f5ca30ade0b2a263729423672c5e26fa5554c9ea27d62454a";
const WHAT = Core.AssetId(`${POLICY}57484154`);
/** 50 WHAT in base units — `INITIAL_PAYOUT`. */
const BLOCK = 5_000_000_000n;

const artifacts = { scriptHash: POLICY } as Artifacts;

const ADDRESS = new Core.Address({
  type: Core.AddressType.EnterpriseKey,
  networkId: Core.NetworkId.Testnet,
  paymentPart: { type: Core.CredentialType.KeyHash, hash: "ab".repeat(28) as Core.Hash28ByteBase16 },
});

let nth = 0;
function utxo(lovelace: bigint, assets?: Array<[Core.AssetId, bigint]>) {
  nth += 1;
  const input = new Core.TransactionInput(
    Core.TransactionId(nth.toString(16).padStart(64, "0")),
    0n,
  );
  return new Core.TransactionUnspentOutput(
    input,
    new Core.TransactionOutput(ADDRESS, new Core.Value(lovelace, assets ? new Map(assets) : undefined)),
  );
}

/** One UTxO per block, as a pool actually accrues them. */
function poolWallet(blocks: number) {
  return Array.from({ length: blocks }, () => utxo(REWARD_LOVELACE, [[WHAT, BLOCK]]));
}

test("the default selector cannot spend a pool's WHAT past 31 blocks", () => {
  // Not our code — the reason ours exists. Both of Blaze's loops are bounded by
  // `for (let j = 0; j < 30; j++)`, one input each. `wideSelection` takes one,
  // after which the goal is down to a single asset type and it breaks, so
  // `deepSelection` does the rest: 1 + 30 = 31 inputs, 1,550 WHAT at 50 a
  // block. The boundary is pinned empirically rather than against the
  // internals, so this still says something if the bound moves.
  const owed = (blocks: number) =>
    new Core.Value(REWARD_LOVELACE, new Map([[WHAT, BigInt(blocks) * BLOCK]]));

  assert.doesNotThrow(
    () => CoinSelector.micahsSelector(poolWallet(31), owed(31)),
    "31 blocks of WHAT is selectable",
  );
  assert.throws(
    () => CoinSelector.micahsSelector(poolWallet(32), owed(32)),
    /UTxO Balance Insufficient/,
    "32 is not — and the error names no cap, which is why it reads as an empty wallet",
  );
  assert.throws(
    () => CoinSelector.micahsSelector(poolWallet(296), owed(296)),
    /UTxO Balance Insufficient/,
    "and neither is the 296 a real pool accrued in two days",
  );
});

test("a payout selects as many WHAT UTxOs as the amount needs", () => {
  const inputs = poolWallet(296);
  const owed = 296n * BLOCK;
  const dearth = new Core.Value(REWARD_LOVELACE, new Map([[WHAT, owed]]));

  const { selectedInputs, selectedValue } = whatPayoutSelector(artifacts)(inputs, dearth);

  assert.equal(selectedValue.multiasset()?.get(WHAT), owed, "the whole balance");
  assert.equal(selectedInputs.length, 296, "no cap at 30");
});

test("a payout takes the fewest UTxOs it can, largest holding first", () => {
  // Mixed sizes, as a pool looks after any consolidation: one big holding and
  // a tail of single blocks. Three blocks owed should come from the big one.
  const big = utxo(REWARD_LOVELACE, [[WHAT, 10n * BLOCK]]);
  const inputs = [...poolWallet(5), big];
  const dearth = new Core.Value(REWARD_LOVELACE, new Map([[WHAT, 3n * BLOCK]]));

  const { selectedInputs } = whatPayoutSelector(artifacts)(inputs, dearth);

  assert.equal(
    selectedInputs[0]!.input().transactionId(),
    big.input().transactionId(),
    "the ten-block holding is taken first, so one input covers all three blocks owed",
  );
  const whatFrom = selectedInputs.filter(
    (u) => (u.output().amount().multiasset()?.get(WHAT) ?? 0n) >= 3n * BLOCK,
  );
  assert.equal(whatFrom.length, 1, "nothing else was needed to cover the WHAT");
});

test("ada comes from the WHAT UTxOs first, and from spare ada only if needed", () => {
  const spare = utxo(50_000_000n);
  const inputs = [...poolWallet(4), spare];
  // Four miners paid, so four lots of REWARD_LOVELACE leave the wallet.
  const dearth = new Core.Value(4n * REWARD_LOVELACE, new Map([[WHAT, 2n * BLOCK]]));

  const { selectedInputs, selectedValue } = whatPayoutSelector(artifacts)(inputs, dearth);

  assert.ok(selectedValue.coin() >= dearth.coin(), "the ada is covered");
  assert.ok(
    selectedInputs.some((u) => u.input().transactionId() === spare.input().transactionId()),
    "the two WHAT UTxOs alone could not pay four miners' min-ada, so the spare was taken",
  );
});

test("a pool that was never credited what it owes says so, in WHAT", () => {
  const inputs = poolWallet(2);
  const dearth = new Core.Value(REWARD_LOVELACE, new Map([[WHAT, 10n * BLOCK]]));

  assert.throws(
    () => whatPayoutSelector(artifacts)(inputs, dearth),
    /cannot pay what it has not been credited/,
    "the shortfall is reported as WHAT, not as a balance error",
  );
});

test("a payout is never asked to supply a token the pool does not mint", () => {
  const other = Core.AssetId(`${POLICY}746970`);
  const inputs = poolWallet(4);
  const dearth = new Core.Value(REWARD_LOVELACE, new Map([[other, 1n]]));

  assert.throws(
    () => whatPayoutSelector(artifacts)(inputs, dearth),
    /holds only WHAT and ada/,
  );
});
