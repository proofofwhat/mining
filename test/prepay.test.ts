import assert from "node:assert/strict";
import test from "node:test";

import { Core } from "@blaze-cardano/sdk";

import {
  MIN_CHANGE_LOVELACE,
  MEASURED_BLOCK_FEE,
  MAX_CONCURRENT_LOOKUPS,
  PrepayGate,
  blocksFunded,
  canFundABlock,
  canFundFromHoldings,
  countHoldings,
  derivePrepay,
  authoriserOf,
  planDraw,
  priceFloor,
  readPrice,
  readPriceFlag,
  assertParameterNames,
  reclaimChangeAddress,
  reclaimSignerProblem,
  type Holdings,
  type PrepaySource,
} from "../src/chain/prepay.js";
import {
  addressToCommitment,
  bech32ToCommitment,
  commitmentToAddress,
  credentialOf,
} from "../src/chain/plutus.js";
import { REWARD_LOVELACE, declaresSigner } from "../src/submit/transactions.js";

const PRICE = 2_000_000n;

const ADDRESS = new Core.Address({
  type: Core.AddressType.EnterpriseScript,
  networkId: Core.NetworkId.Testnet,
  paymentPart: { type: Core.CredentialType.ScriptHash, hash: "ab".repeat(28) as Core.Hash28ByteBase16 },
});

let nth = 0;
function utxo(lovelace: bigint) {
  nth += 1;
  return new Core.TransactionUnspentOutput(
    new Core.TransactionInput(Core.TransactionId(nth.toString(16).padStart(64, "0")), 0n),
    new Core.TransactionOutput(ADDRESS, new Core.Value(lovelace)),
  );
}

const balance = (...amounts: bigint[]) => {
  const utxos = amounts.map(utxo);
  const sorted = [...utxos].sort((a, b) => {
    const d = b.output().amount().coin() - a.output().amount().coin();
    return d > 0n ? 1 : d < 0n ? -1 : 0;
  });
  // Counted the way `readPrepay` counts it — per UTxO, because only one may be
  // drawn on per block — so the fixture cannot disagree with the real thing.
  const counted = amounts.map((a) => blocksFunded(a, PRICE));
  return {
    utxos,
    lovelace: amounts.reduce((s, a) => s + a, 0n),
    ...(sorted[0] ? { draw: sorted[0] } : {}),
    blocks: counted.reduce((s, c) => s + c.blocks, 0),
    stranded: counted.reduce((s, c) => s + c.stranded, 0n),
  };
};

// ------------------------------------------------------------ the price floor

test("the price floor is what a block actually costs its submitter", () => {
  // 1.5 ada min-ada riding with the reward, plus ~0.32 fee at mainnet pricing.
  assert.equal(priceFloor(), REWARD_LOVELACE + MEASURED_BLOCK_FEE);
  assert.equal(priceFloor(), 1_820_000n);
});

// ------------------------------------------------------------- what to draw

test("a block draws the agreed price and the rest comes back", () => {
  assert.deepEqual(planDraw(20_000_000n, PRICE), { draw: PRICE, change: 18_000_000n });
});

test("the last block a balance can fund takes all of it, with no change output", () => {
  // Exactly the price: nothing is left, so no output comes back.
  assert.deepEqual(planDraw(PRICE, PRICE), { draw: PRICE, change: 0n });
  // Less than the price: the price is a ceiling, so a short balance still funds
  // a block — the endpoint absorbs the difference or declines.
  assert.deepEqual(planDraw(1_200_000n, PRICE), { draw: 1_200_000n, change: 0n });
});

test("a remainder too small to be an output reduces the draw instead", () => {
  // The awkward case: paying the full price would leave change below min-UTxO,
  // which cannot exist. Drawing less is always allowed, so it draws less and
  // the balance stays spendable. The endpoint loses a little margin.
  const held = PRICE + 400_000n;
  const plan = planDraw(held, PRICE);
  assert.equal(plan.change, MIN_CHANGE_LOVELACE);
  assert.equal(plan.draw, held - MIN_CHANGE_LOVELACE);
  assert.ok(plan.draw < PRICE, "drew under the ceiling rather than stranding the change");
  assert.equal(plan.draw + plan.change, held, "nothing vanishes");
});

test("every plan conserves the balance and never exceeds the price", () => {
  for (const held of [1n, 900_000n, PRICE - 1n, PRICE, PRICE + 1n, PRICE + MIN_CHANGE_LOVELACE, 50_000_000n]) {
    const { draw, change } = planDraw(held, PRICE);
    assert.equal(draw + change, held, `conservation at ${held}`);
    assert.ok(draw <= PRICE, `ceiling at ${held}: drew ${draw}`);
    assert.ok(change === 0n || change >= MIN_CHANGE_LOVELACE, `usable change at ${held}`);
  }
});

test("a price of zero draws nothing, whatever is in the balance", () => {
  // Configuration 5: the endpoint funds the block and takes nothing.
  assert.deepEqual(planDraw(20_000_000n, 0n), { draw: 0n, change: 20_000_000n });
});

// ---------------------------------------------------- can this fund a block

test("one fat UTxO funds a block; the same ada spread thin does not", () => {
  // Only one prepay input may appear in a transaction, so the question is
  // about the largest UTxO and not the total. This is the trap a miner falls
  // into by topping up in dribs.
  assert.equal(canFundABlock(balance(20_000_000n), PRICE), true);

  const spread = balance(900_000n, 900_000n, 900_000n, 900_000n);
  assert.equal(spread.lovelace, 3_600_000n, "plenty of ada in total");
  assert.equal(canFundABlock(spread, PRICE), false, "and none of it can fund a block");
});

test("an empty prepay funds nothing", () => {
  assert.equal(canFundABlock(balance(), PRICE), false);
});

test("at a price of zero anything funds a block, including nothing", () => {
  assert.equal(canFundABlock(balance(), 0n), true);
});

// ============================================================ audit proofs
//
// Each block below is headed by a finding in `design.md` §B, which is where a
// bare `PP-NN` resolves to a statement of what the problem was.
//
// **A `PP-NN` test asserts current behaviour, which is usually the fixed
// behaviour.** These were written during the audit, when they recorded what was
// wrong; as each finding was fixed its test was rewritten to assert the
// intention instead, and its heading says `Fixed`. Where a heading does not,
// the test still records something the code does and should not — read the
// heading, not the prefix.

// --------------------------------------------------------------------- PP-04
//
// **Fixed before prepay landed.** `commitmentToAddress`
// used to pick the address type from the *payment* part alone and ignore the
// delegation part's own type, so a payout address with a script stake
// credential came back as a stake-*key* address and killed every block the
// miner found; `addressToCommitment` read the in-memory props rather than the
// encoded header byte, so the guard could not see it either. Both parts now
// choose the type and the round trip goes through the encoding, so such an
// address is paid as the miner asked.
//
// The encoding half of the fix is covered in depth by `test/plutus.test.ts`
// ("a script stake credential keeps its header through the commitment"). This
// test stays to keep the `PP-NN` index in `design.md` §B complete, and
// asserts the intended behaviour per the note above.

const STAKE_SCRIPT_PAYOUT = new Core.Address({
  type: Core.AddressType.BasePaymentKeyStakeScript,
  networkId: Core.NetworkId.Testnet,
  paymentPart: { type: Core.CredentialType.KeyHash, hash: "11".repeat(28) as Core.Hash28ByteBase16 },
  delegationPart: { type: Core.CredentialType.ScriptHash, hash: "22".repeat(28) as Core.Hash28ByteBase16 },
});

test("PP-04 a script stake credential is paid as the miner asked", () => {
  const committed = addressToCommitment(STAKE_SCRIPT_PAYOUT);

  // Authorize accepts it, and now because the round trip agrees rather than
  // because nothing compared it.
  assert.doesNotThrow(() =>
    bech32ToCommitment(STAKE_SCRIPT_PAYOUT.toBech32(), Core.NetworkId.Testnet),
  );

  const rebuilt = commitmentToAddress(committed, Core.NetworkId.Testnet);

  // The guard in `blockTransaction` passes...
  assert.equal(
    Core.toHex(addressToCommitment(rebuilt)),
    Core.toHex(committed),
    "the round trip the builder checks",
  );

  // ...and the address it will pay is the miner's, header included.
  assert.equal(rebuilt.toBech32(), STAKE_SCRIPT_PAYOUT.toBech32());
  assert.equal(STAKE_SCRIPT_PAYOUT.toBytes().slice(0, 2), "20", "stake-script header");
  assert.equal(rebuilt.toBytes().slice(0, 2), "20", "and it survives the rebuild");

  // What `what.ak` will actually serialise, read back the way a node reads it.
  const onChain = Core.Address.fromBytes(rebuilt.toBytes());
  assert.equal(
    Core.toHex(addressToCommitment(onChain)),
    Core.toHex(committed),
    "rule 3 accepts this block",
  );
});

// --------------------------------------------------------------------- PP-05
//
// **Fixed.** `canFundABlock` used to ask whether the draw UTxO covered the
// agreed price, while `planDraw` reduced the draw so the change could exist —
// and nothing reconciled the two, so a miner keeping their balance just above
// the price got blocks at roughly half of it, indefinitely, by arithmetic
// rather than by attack. The predicate now asks what the draw would actually
// be.

test("PP-05 a balance that cannot pay the whole price is refused", () => {
  const held = PRICE + 1n;

  // The draw that balance yields, which is the thing the gate used to ignore.
  const { draw } = planDraw(held, PRICE);
  assert.equal(draw, 1_000_001n, "about half the price, so the change can exist");
  assert.ok(draw < priceFloor(), "and under what a block costs its submitter");

  assert.equal(canFundABlock(balance(held), PRICE), false, "so it is not admitted");

  // One lovelace more than a usable change output, and it pays in full again.
  const enough = PRICE + MIN_CHANGE_LOVELACE;
  assert.equal(planDraw(enough, PRICE).draw, PRICE);
  assert.equal(canFundABlock(balance(enough), PRICE), true);
});

test("the price exactly is the last block, and still admitted", () => {
  // Nothing is left, so no change output has to clear anything. Refusing this
  // would stop a balance ever being spent down to zero.
  assert.equal(canFundABlock(balance(PRICE), PRICE), true);
  assert.deepEqual(planDraw(PRICE, PRICE), { draw: PRICE, change: 0n });
});

// --------------------------------------- the endpoint's consent, as declared
//
// Found by running configuration 2 on a devnet rather than by reading it. The
// guard compared `toString()` on the values of `requiredSigners()`, which are
// `Hash` objects and stringify to `[object Object]`, so it was false for every
// transaction ever built: every prepaid block was refused by our own check
// while the transaction it inspected was correct. The failure mode is the worst
// kind — the guard reports the thing it is guarding as broken.

test("a declared required signer is found by its hash, not its toString", () => {
  const hash = "11".repeat(28);
  const declared = Core.Hash.fromCore(hash as never);

  assert.equal(declaresSigner([declared], hash), true, "the endpoint consented");
  assert.equal(declaresSigner([declared], "22".repeat(28)), false, "somebody else did not");
  assert.equal(declaresSigner([], hash), false, "an undeclared signer is not consent");

  // The trap itself, pinned: if this ever stringifies to the hash, the comment
  // above is obsolete. Until then, comparing on `toString` cannot work.
  assert.notEqual(String(declared), hash, "Hash does not stringify to its hex");
});

// ------------------------------------------------- blocks covered, and the tail

test("blocks are counted per UTxO, with the unusable tail reported", () => {
  // Whole multiples: every draw but the last leaves a usable output.
  assert.deepEqual(blocksFunded(10_000_000n, PRICE), { blocks: 5, stranded: 0n });

  // A remainder big enough to stand as an output on its own.
  assert.deepEqual(blocksFunded(10_000_000n + MIN_CHANGE_LOVELACE, PRICE), {
    blocks: 5,
    stranded: MIN_CHANGE_LOVELACE,
  });

  // A remainder too small to exist costs a block: the balance can pay the full
  // price four times and then holds 2.000001 it cannot spend.
  assert.deepEqual(blocksFunded(10_000_000n + 1n, PRICE), {
    blocks: 4,
    stranded: PRICE + 1n,
  });

  // Short of the price: no blocks, all of it stranded — and reclaimable.
  assert.deepEqual(blocksFunded(PRICE - 1n, PRICE), { blocks: 0, stranded: PRICE - 1n });
});

test("a balance spread thin reports the ada it cannot spend", () => {
  const spread = balance(900_000n, 900_000n, 900_000n, 900_000n);
  assert.equal(spread.lovelace, 3_600_000n, "plenty of ada in total");
  assert.equal(spread.blocks, 0, "and not one block");
  assert.equal(spread.stranded, 3_600_000n, "all of it stranded, none of it lost");
});

test("at a price of zero nothing is ever stranded", () => {
  assert.deepEqual(blocksFunded(1n, 0n), {
    blocks: Number.POSITIVE_INFINITY,
    stranded: 0n,
  });
});

// --------------------------------------------------------------------- PP-06
//
// Both price guards on the funder path used to compare `planDraw`'s own output
// against the price, and `planDraw` cannot exceed it by construction — so
// neither could ever fire, and the figure the validator actually computes
// (`own_value` less the change output built) went unmeasured.
//
// `assertPrepayShape` measures the built transaction now. What this test pins
// is why the old shape was dead: the planned draw is bounded by construction,
// so a check against it can only ever agree. The comparison that can fail is
// against what Blaze produced, and `assertPrepayShape` makes both — the
// measured draw against the price, and the measured draw against the planned
// one, which is the disagreement neither check could see before.

test("PP-06 a check against the planned draw can never fire", () => {
  for (let held = 1n; held <= 6_000_000n; held += 7_919n) {
    assert.ok(planDraw(held, PRICE).draw <= PRICE, `at ${held}`);
  }
  assert.ok(planDraw(10n ** 12n, PRICE).draw <= PRICE);
});

// --------------------------------------------------------------------- PP-07
//
// `MIN_CHANGE_LOVELACE` is a flat 1 ada standing in for `coinsPerUtxoByte`
// times the output's size. The draw UTxO may carry junk tokens — `Submit(4)`
// lets them ride home in the change on purpose — and each one raises the
// min-UTxO the change has to clear. `planDraw` never sees the value, only the
// lovelace.

test("PP-07 the change floor ignores tokens the change has to carry", () => {
  // Twenty distinct junk assets add roughly 33 bytes each to the output, so
  // min-UTxO is about 4310 * (220 + 660) ≈ 3.8 ada — four times the constant.
  const perAsset = 33n;
  const coinsPerUtxoByte = 4_310n;
  const bare = 4_310n * 220n;
  const dusted = bare + coinsPerUtxoByte * perAsset * 20n;

  assert.ok(bare < MIN_CHANGE_LOVELACE, "1 ada clears a bare output");
  assert.ok(
    dusted > MIN_CHANGE_LOVELACE,
    `a dusted output needs about ${dusted} lovelace, and planDraw leaves ${MIN_CHANGE_LOVELACE}`,
  );

  // planDraw takes only the lovelace, so it cannot tell the two apart.
  assert.deepEqual(planDraw(5_000_000n, PRICE), { draw: PRICE, change: 3_000_000n });
  assert.ok(3_000_000n < dusted, "the change it leaves is below min-UTxO; the ledger refuses");
});

/**
 * A payout address, distinct per test so one gate's cache cannot leak into
 * another's. Enterprise key addresses, because that is what a miner's Stratum
 * username is.
 */
let payouts = 0;
function payout(): Core.Address {
  const n = (payouts += 1).toString(16).padStart(2, "0");
  return new Core.Address({
    type: Core.AddressType.EnterpriseKey,
    networkId: Core.NetworkId.Testnet,
    paymentPart: {
      type: Core.CredentialType.KeyHash,
      hash: (n.repeat(28).slice(0, 56)) as Core.Hash28ByteBase16,
    },
  });
}

/** Where a collector would say a prepay lives. A script address, as derived. */
const PREPAY_ADDRESS = new Core.Address({
  type: Core.AddressType.EnterpriseScript,
  networkId: Core.NetworkId.Testnet,
  paymentPart: {
    type: Core.CredentialType.ScriptHash,
    hash: "5d".repeat(28) as Core.Hash28ByteBase16,
  },
}).toBech32();

/** Let the lookup `admits` fired behind its refusal finish. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

test("the first connection is refused while the balance is read behind it", async () => {
  const chain = { reads: 0, async read() { this.reads += 1; return { holdings: [PRICE * 4n], prepay: PREPAY_ADDRESS }; } };
  const gate = new PrepayGate(chain as unknown as PrepaySource, PRICE);
  const miner = payout();

  assert.equal(gate.admits(miner), false, "nothing is known yet, so nothing is admitted");
  await settled();
  assert.equal(chain.reads, 1);
  assert.equal(gate.admits(miner), true, "the reconnect finds the answer waiting");
});

test("a refused miner who funds their prepay is admitted, not refused forever", async () => {
  // The bug this pins: the first edition cached the verdict either way and
  // never looked again, so `forget` existed and was called from nowhere and a
  // miner refused once was refused for the life of the process. The devnet run
  // of 2026-11-07 could not see it — its funded miner was funded before its
  // first connect, so refused-then-funded never ran.
  let holdings: Holdings = [];
  const chain = { reads: 0, async read() { this.reads += 1; return { holdings, prepay: PREPAY_ADDRESS }; } };
  // A one-millisecond TTL so the test does not wait a minute for the refusal
  // to age out. The production default is `NEGATIVE_TTL_MS`.
  const gate = new PrepayGate(chain as unknown as PrepaySource, PRICE, undefined, 1);
  const miner = payout();

  assert.equal(gate.admits(miner), false);
  await settled();
  assert.equal(gate.admits(miner), false, "read, and genuinely unfunded");

  holdings = [PRICE * 4n];
  await new Promise((r) => setTimeout(r, 5));

  assert.equal(gate.admits(miner), false, "the refusal that triggers the re-read");
  await settled();
  assert.equal(gate.admits(miner), true, "and now the money is there, so they are in");
});

test("a refusal inside its window costs no chain read at all", async () => {
  // The other half of the TTL's job: it is the rate limit. Without it a rig
  // reconnecting in a tight loop is one Ogmios query per reconnect, aimed at
  // the box holding the key.
  const chain = { reads: 0, async read() { this.reads += 1; return { holdings: [], prepay: PREPAY_ADDRESS }; } };
  const gate = new PrepayGate(chain as unknown as PrepaySource, PRICE);
  const miner = payout();

  gate.admits(miner);
  await settled();
  assert.equal(chain.reads, 1);

  for (let i = 0; i < 50; i += 1) assert.equal(gate.admits(miner), false);
  await settled();
  assert.equal(chain.reads, 1, "fifty reconnects, one read");
});

test("a failed lookup is forgotten rather than cached as a refusal", async () => {
  // A sick Ogmios or a dropped tiplink must not blacklist a miner who has
  // paid, so the next reconnect asks again instead of waiting out a TTL.
  let fail = true;
  const chain = {
    reads: 0,
    async read() {
      this.reads += 1;
      if (fail) throw new Error("the collector did not answer in time");
      return { holdings: [PRICE * 4n], prepay: PREPAY_ADDRESS };
    },
  };
  const gate = new PrepayGate(chain as unknown as PrepaySource, PRICE);
  const miner = payout();

  gate.admits(miner);
  await settled();
  assert.equal(chain.reads, 1);

  fail = false;
  assert.equal(gate.admits(miner), false, "still refused, but it re-reads");
  await settled();
  assert.equal(chain.reads, 2, "it asked again rather than trusting a failure");
  assert.equal(gate.admits(miner), true);
});

test("a draw that found nothing overrides an admission", async () => {
  // `refuse` is what an `unfunded` result does on the edge, and what a failed
  // draw does in one process. It has to beat a stale `true`, because the
  // balance it measured is the authoritative one.
  const chain = { async read() { return { holdings: [PRICE * 4n], prepay: PREPAY_ADDRESS }; } };
  const gate = new PrepayGate(chain as unknown as PrepaySource, PRICE);
  const miner = payout();

  gate.admits(miner);
  await settled();
  assert.equal(gate.admits(miner), true);

  gate.refuse(miner);
  assert.equal(gate.admits(miner), false, "the draw knows better than the cache");
});

test("lookups are capped, so a flood of fresh addresses cannot amplify", async () => {
  // The TTL stops one address being read repeatedly; this stops many addresses
  // at once, which is the same attack with a new bech32 string every time.
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const chain = {
    reads: 0,
    async read() {
      this.reads += 1;
      await held;
      return { holdings: [], prepay: PREPAY_ADDRESS };
    },
  };
  const gate = new PrepayGate(chain as unknown as PrepaySource, PRICE);

  for (let i = 0; i < MAX_CONCURRENT_LOOKUPS + 20; i += 1) {
    assert.equal(gate.admits(payout()), false);
  }
  await settled();
  assert.equal(chain.reads, MAX_CONCURRENT_LOOKUPS, "twenty arrivals past the cap read nothing");
  release();
});

test("at a price of zero the gate admits without reading anything", async () => {
  // Configuration 5. There is no agreement to check, so checking one would be
  // a chain read per connection for an answer that cannot matter.
  const chain = { reads: 0, async read() { this.reads += 1; return { holdings: [], prepay: PREPAY_ADDRESS }; } };
  const gate = new PrepayGate(chain as unknown as PrepaySource, 0n);

  assert.equal(gate.admits(payout()), true);
  await settled();
  assert.equal(chain.reads, 0);
});

test("the refusal names the price, because the address cannot be derived without it", () => {
  const gate = new PrepayGate({ async read() { return { holdings: [], prepay: PREPAY_ADDRESS }; } }, 2_200_000n);
  assert.equal(gate.publishedPrice, "2.200000 ADA");
});

test("holdings decide admission the same way a read balance does", () => {
  // The split's whole premise: the facts travel and the rule stays one rule.
  // If these ever disagree, an edge admits miners a collector will refuse.
  const cases: bigint[][] = [
    [],
    [PRICE],
    [PRICE - 1n],
    [PRICE * 4n],
    [PRICE / 2n, PRICE / 2n],
    [PRICE + MIN_CHANGE_LOVELACE - 1n],
    [PRICE + MIN_CHANGE_LOVELACE],
  ];
  for (const holdings of cases) {
    assert.equal(
      canFundFromHoldings(holdings, PRICE),
      canFundABlock(balance(...holdings), PRICE),
      `disagreement on ${JSON.stringify(holdings.map(String))}`,
    );
  }
});

test("a truncated holdings list cannot change whether a block is funded", () => {
  // Why `HOLDINGS_CAP` is safe: the list descends, so cutting the tail only
  // lowers a count. Admission is decided by the largest alone, since
  // `prepay.ak` refuses two prepay inputs in one transaction.
  const full = [PRICE * 3n, PRICE, 1n, 1n, 1n, 1n];
  const cut = full.slice(0, 2);
  assert.equal(canFundFromHoldings(full, PRICE), canFundFromHoldings(cut, PRICE));
  assert.ok(countHoldings(cut, PRICE).blocks <= countHoldings(full, PRICE).blocks);
});

test("an unset environment variable means no price, not a crash", () => {
  // A systemd unit passing `--prepay-price ${WHAT_PREPAY_PRICE}` with the
  // variable unset expands to the flag and nothing after it, and that has to
  // mean configuration 5 rather than taking the process down.
  assert.equal(readPrice(undefined), undefined);
  assert.equal(readPrice(""), undefined);
  assert.equal(readPrice("   "), undefined);
});

test("a price is lovelace as digits, and anything else is fatal", () => {
  assert.equal(readPrice("2200000"), 2_200_000n);
  assert.equal(readPrice(" 2200000 "), 2_200_000n);
  assert.equal(readPrice("0"), 0n);

  // The case this really guards: an empty expansion mid-command leaves the
  // next flag where the value should be. Reading it as a price would charge
  // nothing while the operator believed otherwise — the shape of the omission
  // that turned configuration 2 into 5 for every miner once already.
  assert.throws(() => readPrice("--max-connections"), /digits/);
  assert.throws(() => readPrice("2.2"), /digits/);
  assert.throws(() => readPrice("2_200_000"), /digits/);
  assert.throws(() => readPrice("-1"), /digits/);
});

test("without terms, the refusal names the address once a lookup has returned", async () => {
  // The sentence a rig displays is the only channel that reaches a miner, so
  // it carries the whole instruction rather than a hint. Most firmware shows
  // the rejection string; see STRATUM-WIRE.md.
  //
  // This is the fallback path, not the intent: a gate with no `useTerms` is one
  // behind a collector too old to send `Hello.prepayEndpoint`. It has nothing
  // to derive from, so it can only repeat what a read gave it.
  const chain = { async read() { return { holdings: [], prepay: PREPAY_ADDRESS }; } };
  const gate = new PrepayGate(chain as unknown as PrepaySource, 2_200_000n);
  const miner = payout();

  assert.equal(gate.refusalFor(miner), "no funded prepay at 2.200000 ADA a block");
  assert.ok(!gate.refusalFor(miner).includes("addr"));

  gate.admits(miner);
  await settled();

  // Where to send ada, and still the price, so a miner can check the two
  // against each other with one `npm run prepay -- derive`.
  const warm = gate.refusalFor(miner);
  assert.ok(warm.includes("2.200000 ADA"), warm);
  assert.ok(warm.includes(PREPAY_ADDRESS), warm);
});

test("with terms, the very first refusal names the address, having read nothing", () => {
  // The defect this pins: a refusal carrying the price and no address, over and
  // over, because the address came only out of a verdict and no lookup had ever
  // returned one. A rig owner cannot read the endpoint's log, so "the reason is
  // in the log" is not an answer — the rejection string is the whole channel.
  const endpoint = payout();
  const chain = { reads: 0, async read() { this.reads += 1; throw new Error("unreachable"); } };
  const gate = new PrepayGate(chain as unknown as PrepaySource, PRICE);
  gate.useTerms(CHAIN, endpoint);
  const miner = payout();

  const refusal = gate.refusalFor(miner);
  const expected = derivePrepay(CHAIN, {
    payout: miner,
    spender: endpoint,
    blockFee: PRICE,
  }).address.toBech32();

  assert.ok(refusal.includes(expected), refusal);
  assert.equal(chain.reads, 0, "a pure derivation waits on nothing");
});

test("a lookup that keeps failing still tells the miner where to send ada", async () => {
  // A failed lookup is deliberately forgotten rather than cached, so the next
  // reconnect retries. That is right, and it used to take the address with it:
  // every refusal addressless for as long as the provider stayed sick, which is
  // exactly when a miner is most stuck.
  const endpoint = payout();
  const chain = { async read(): Promise<never> { throw new Error("the tiplink is not up yet"); } };
  const gate = new PrepayGate(chain as unknown as PrepaySource, PRICE);
  gate.useTerms(CHAIN, endpoint);
  const miner = payout();

  for (let attempt = 0; attempt < 4; attempt += 1) {
    assert.equal(gate.admits(miner), false);
    await settled();
    const refusal = gate.refusalFor(miner);
    assert.ok(refusal.includes("addr_test1"), `attempt ${attempt}: ${refusal}`);
  }
});

test("the gate derives the address a miner would derive themselves", () => {
  // A gate that named an address nobody else derives would be worse than one
  // that named none: the ada would land somewhere no endpoint reads. The
  // validator comes from the committed blueprint lock on both sides, and the
  // authoriser travels in the username, so both must reach the derivation.
  const endpoint = payout();
  const gate = new PrepayGate({ async read(): Promise<never> { throw new Error("x"); } } as unknown as PrepaySource, PRICE);
  gate.useTerms(CHAIN, endpoint);
  const miner = payout();
  const nominated = "9f".repeat(28);

  for (const authoriser of [undefined, nominated]) {
    const theirs = derivePrepay(CHAIN, {
      payout: miner,
      ...(authoriser ? { authoriser: { kind: "key" as const, hash: authoriser } } : {}),
      spender: endpoint,
      blockFee: PRICE,
    }).address.toBech32();
    assert.ok(gate.refusalFor(miner, authoriser).includes(theirs), `authoriser ${authoriser}`);
  }

  // And the two are different addresses, so the test above is not passing by
  // both sides ignoring the authoriser.
  assert.notEqual(gate.refusalFor(miner), gate.refusalFor(miner, nominated));
});

test("an address learned from a read outlives the verdict that carried it", async () => {
  // The no-terms path, hardened: a gate behind an old collector that read the
  // address once must not lose it when a later read fails.
  let fail = false;
  const chain = {
    async read() {
      if (fail) throw new Error("gone");
      return { holdings: [], prepay: PREPAY_ADDRESS };
    },
  };
  const gate = new PrepayGate(chain as unknown as PrepaySource, PRICE, undefined, 1);
  const miner = payout();

  gate.admits(miner);
  await settled();
  assert.ok(gate.refusalFor(miner).includes(PREPAY_ADDRESS));

  fail = true;
  await new Promise((r) => setTimeout(r, 5));
  gate.admits(miner);
  await settled();
  assert.ok(gate.refusalFor(miner).includes(PREPAY_ADDRESS), "the failed read must not erase it");
});

test("a draw that empties a prepay keeps telling the miner where to top up", async () => {
  // `refuse` is the authoritative verdict arriving late — an `unfunded` result
  // on the edge, a failed draw in one process. It must not drop the address:
  // that is the moment the miner most needs it.
  const chain = { async read() { return { holdings: [PRICE * 4n], prepay: PREPAY_ADDRESS }; } };
  const gate = new PrepayGate(chain as unknown as PrepaySource, PRICE);
  const miner = payout();

  gate.admits(miner);
  await settled();
  assert.equal(gate.admits(miner), true);

  gate.refuse(miner);
  assert.equal(gate.admits(miner), false);
  assert.ok(gate.refusalFor(miner).includes(PREPAY_ADDRESS));
});

test("an endpoint serving for nothing never refuses, so has nothing to say", async () => {
  const gate = new PrepayGate(
    { async read() { return { holdings: [], prepay: PREPAY_ADDRESS }; } },
    0n,
  );
  assert.equal(gate.admits(payout()), true);
  assert.equal(gate.publishedPrice, "0.000000 ADA");
});

test("a whole link list in one argument is refused, not ignored", () => {
  // `${VAR}` in a systemd ExecStart is one argument; `$VAR` is split at
  // whitespace. The wrong one leaves the whole link list as a single argv entry
  // that matches nothing, so every link is dropped and the node comes up as a
  // healthy one-link endpoint — identical under `pgrep` to a correct one, which
  // is why it has to be refused rather than reported.
  //
  // The check lives in `tools/collector.ts` against `process.argv`, so this
  // pins the predicate it is built on rather than spawning a process.
  const argv = ["node", "collector.ts", "--port", "1", "--link 1:0 --link 2:2200000"];
  const smuggled = argv.filter((a) => a !== "--link" && a.includes("--link"));
  assert.deepEqual(smuggled, ["--link 1:0 --link 2:2200000"], "the shape that is refused");

  // And the correct form is not caught by it.
  const right = ["node", "collector.ts", "--link", "1:0", "--link", "2:2200000"];
  assert.deepEqual(right.filter((a) => a !== "--link" && a.includes("--link")), []);
});

// ======================================================= authoriser split from payout

test("the authoriser defaults to the payout address's own credential", () => {
  // The arrangement that existed before `authoriser` was a parameter, and the one
  // the tooling applies when nobody asks for anything else — so a miner who
  // does not care about any of this is unaffected.
  const miner = payout();
  assert.deepEqual(authoriserOf({ payout: miner, spender: miner, blockFee: PRICE }), {
    kind: "key",
    hash: credentialOf(miner).hash,
  });
});

test("a nominated authoriser is a different agreement, and so a different address", () => {
  // The authoriser is baked into the hash like every other parameter, which is what
  // makes it an agreement rather than a setting. It also means nominating one
  // **moves the address**: a balance funded under the old derivation cannot
  // follow and has to be reclaimed and re-sent.
  const chain = { network: "devnet" as const, scriptHash: "ab".repeat(28) };
  const miner = payout();
  const endpoint = payout();
  const nominated = { kind: "key" as const, hash: "cd".repeat(28) };

  const byDefault = derivePrepay(chain, { payout: miner, spender: endpoint, blockFee: PRICE });
  const nominatedTo = derivePrepay(chain, {
    payout: miner,
    authoriser: nominated,
    spender: endpoint,
    blockFee: PRICE,
  });

  assert.notEqual(byDefault.address.toBech32(), nominatedTo.address.toBech32());
  assert.equal(nominatedTo.authoriser.hash, nominated.hash, "and it is the one asked for");

  // Saying the default explicitly is the same agreement, which is what makes
  // the default safe: a miner who writes it out gets the address they already had.
  const spelledOut = derivePrepay(chain, {
    payout: miner,
    authoriser: credentialOf(miner),
    spender: endpoint,
    blockFee: PRICE,
  });
  assert.equal(spelledOut.address.toBech32(), byDefault.address.toBech32());
});

test("a script may be the authoriser, so a contract can hold the right to reclaim", () => {
  // A `Credential` rather than a key hash for the same reason `spender` is: an
  // authoriser may be a contract, which consents by spending one of its own inputs.
  const chain = { network: "devnet" as const, scriptHash: "ab".repeat(28) };
  const miner = payout();
  const byScript = derivePrepay(chain, {
    payout: miner,
    authoriser: { kind: "script", hash: "ef".repeat(28) },
    spender: miner,
    blockFee: PRICE,
  });
  const byKey = derivePrepay(chain, {
    payout: miner,
    authoriser: { kind: "key", hash: "ef".repeat(28) },
    spender: miner,
    blockFee: PRICE,
  });
  // The same bytes under a different credential kind is a different agreement,
  // so the encoding has to carry the kind and not only the hash.
  assert.notEqual(byScript.address.toBech32(), byKey.address.toBech32());
});

// ===================================================== audit round two (PP2-NN)
//
// `design.md` §B, same convention as the round-one block above: the test
// asserts what the code does now, and a heading saying `fixed` means that is
// the intended behaviour rather than the finding.

/**
 * A chain to derive against.
 *
 * `devnet` and not `preview`, because `KNOWN_POLICIES` pins Preview's real
 * policy id and refuses anything else (design.md §B PP-02) — which is the whole
 * point of that table, and a fixture with a made-up id is a devnet-shaped
 * thing. A devnet's genesis is run per machine and its id is different every
 * time, so nothing pins it.
 */
const CHAIN = { network: "devnet" as const, scriptHash: "ab".repeat(28) };

test("PP2-01 fixed: the endpoint reads the address the miner nominated", async () => {
  // The finding, inverted. `instanceFor` takes the authoriser now, and it
  // arrives from the miner's own username after a `+`, so the address the
  // endpoint reads is the address the miner funded.
  const { PrepayEndpoint } = await import("../src/chain/prepay.js");

  const miner = payout();
  const endpoint = payout();
  const nominated = "7a".repeat(28);

  const theirs = derivePrepay(CHAIN, {
    payout: miner,
    authoriser: { kind: "key", hash: nominated },
    spender: endpoint,
    blockFee: PRICE,
  });

  const asked: string[] = [];
  const provider = {
    async getUnspentOutputs(address: Core.Address) {
      asked.push(address.toBech32());
      return [];
    },
  };
  const source = new PrepayEndpoint(provider as never, CHAIN, endpoint, PRICE);

  const reading = await source.read(miner, nominated);
  assert.equal(reading.prepay, theirs.address.toBech32(), "it named the nominated instance");
  assert.deepEqual(asked, [theirs.address.toBech32()], "and read it, not the default");

  // And the default is still the default when nothing is nominated.
  const dflt = derivePrepay(CHAIN, { payout: miner, spender: endpoint, blockFee: PRICE });
  const plain = await source.read(miner);
  assert.equal(plain.prepay, dflt.address.toBech32());
});

test("PP2-01 the gate keys on the authoriser, so two agreements do not share a verdict", async () => {
  // A miner with a nominated authoriser and the same miner without one hold
  // *different* addresses, and both may be funded. A gate keyed on the payout
  // alone would let one verdict answer for both — admitting a miner whose
  // balance is elsewhere, or refusing one whose is right here.
  const { minerKey } = await import("../src/chain/prepay.js");
  const miner = payout();
  assert.notEqual(minerKey(miner, "7a".repeat(28)), minerKey(miner));
  assert.equal(minerKey(miner), miner.toBech32(), "and the default key is unchanged");
});

test("PP2-01 told nothing, an endpoint reads the default instance", async () => {
  // The fallback, and the shape of the original finding. `instanceFor` builds
  // its terms from the payout, the spender and the price, so with no authoriser
  // supplied `authoriserOf` defaults to the payout address's own credential on
  // both of the endpoint's paths: the gate's read, and the draw at block-found.
  //
  // That was once the *only* behaviour, which made a nominated authoriser an
  // address no endpoint ever looked at — funded, then refused at authorize,
  // with the refusal naming the default instance the miner could not reclaim
  // from. An authoriser now arrives in the Stratum username after a `+` and the
  // test above covers it. This one pins what happens when it is absent, which
  // has to stay the default rather than become an error: a miner who nominates
  // nothing is the common case.
  const { PrepayEndpoint } = await import("../src/chain/prepay.js");

  const miner = payout();
  const endpoint = payout();
  const nominated = { kind: "key" as const, hash: "cd".repeat(28) };

  const theirs = derivePrepay(CHAIN, {
    payout: miner,
    authoriser: nominated,
    spender: endpoint,
    blockFee: PRICE,
  });

  // The address the endpoint reads, recorded by a provider that only answers.
  const asked: string[] = [];
  const provider = {
    async getUnspentOutputs(address: Core.Address) {
      asked.push(address.toBech32());
      return [];
    },
  };
  const served = new PrepayEndpoint(provider as never, CHAIN, endpoint, PRICE);

  const reading = await served.read(miner);
  assert.equal(asked.length, 1);
  assert.notEqual(
    reading.prepay,
    theirs.address.toBech32(),
    "the endpoint read a different address than the miner funded",
  );
  // And the one it read is the default-authoriser instance, which for a miner who
  // cannot export the payout key is the unreclaimable one.
  const byDefault = derivePrepay(CHAIN, { payout: miner, spender: endpoint, blockFee: PRICE });
  assert.equal(reading.prepay, byDefault.address.toBech32());
  assert.equal(served.instanceFor(miner).authoriser.hash, credentialOf(miner).hash);
});

test("PP2-02 fixed: the reclaim guard passes the nominated authoriser's key", () => {
  // The twin of the test below. `reclaimSignerProblem` is the guard itself —
  // `tools/prepay.ts` calls this function and nothing else — so these pin the
  // code rather than a restatement of it, which is what the old version of this
  // test did and what PP2-05 is about.
  const miner = payout();
  const nominatedAuthoriser = payout();
  const instance = derivePrepay(CHAIN, {
    payout: miner,
    authoriser: credentialOf(nominatedAuthoriser),
    spender: payout(),
    blockFee: PRICE,
  });

  assert.equal(reclaimSignerProblem(instance, nominatedAuthoriser), null, "the authoriser may authorise");
});

test("PP2-02 fixed: the payout credential is refused when an authoriser is nominated", () => {
  // The exact mirror of the validator's
  // `rejects_a_reclaim_the_payout_credential_signs_when_an_authoriser_is_set`: the
  // key the old guard accepted is the key `Reclaim(0)` no longer asks for, so
  // the tool must refuse it rather than build a transaction that fails on chain
  // with nothing to read.
  const miner = payout();
  const nominatedAuthoriser = payout();
  const instance = derivePrepay(CHAIN, {
    payout: miner,
    authoriser: credentialOf(nominatedAuthoriser),
    spender: payout(),
    blockFee: PRICE,
  });

  const problem = reclaimSignerProblem(instance, miner);
  assert.ok(problem, "the payout address cannot authorise alone once an authoriser is set");
  assert.match(problem!, /nominated as --authoriser/, "and the message says why");
});

test("PP2-02 fixed: the default authoriser is still the payout address's own key", () => {
  // The arrangement that existed before the split, which the fix must not
  // break: no `--authoriser`, so the payout wallet's key both receives and
  // authorises.
  const miner = payout();
  const instance = derivePrepay(CHAIN, {
    payout: miner,
    spender: payout(),
    blockFee: PRICE,
  });

  assert.equal(reclaimSignerProblem(instance, miner), null, "the payout key may authorise");
  const problem = reclaimSignerProblem(instance, payout());
  assert.ok(problem, "and a stranger's key may not");
  assert.match(problem!, /payout address's own credential/, "with the default named as the reason");
});

test("PP2-02 fixed: a script authoriser is refused with its own message", () => {
  // `reclaimTransaction` declares `instance.authoriser.hash` as a required *key*
  // signer, so a script authoriser would put a script hash in a key-hash field
  // (design.md §B PP-09). It consents by spending one of its own UTxOs, which
  // this tool cannot arrange, so it is refused before anything is built.
  const instance = derivePrepay(CHAIN, {
    payout: payout(),
    authoriser: { kind: "script", hash: "ab".repeat(28) },
    spender: payout(),
    blockFee: PRICE,
  });

  const problem = reclaimSignerProblem(instance, payout());
  assert.ok(problem, "no key authorises a script authoriser");
  assert.match(problem!, /consents by spending one of its own UTxOs/, "and the message says why");
});

test("PP2-07 absent on both halves still agrees on free, which is the correct half", () => {
  // `readPrice` turns an absent `--prepay-price` into "no price", and the wire
  // makes absent and zero the same price, so the two spellings of free agree.
  // That half is right and stays: a free collector saying 0 and a free edge
  // saying nothing must not refuse each other.
  //
  // What used to make it a silent subsidy was the *flag present and empty*
  // case, indistinguishable from this one and meaning the opposite. That is now
  // fatal — see the `readPriceFlag` tests below — so what remains here is the
  // deliberate spelling, and the accident has its own answer.
  assert.equal(readPrice(undefined), undefined);
  const collectorSays = (readPrice(undefined) ?? 0n).toString();
  const edgeExpects = readPrice(undefined) ?? 0n;
  assert.equal(BigInt(collectorSays), edgeExpects, "the halves agree on a price nobody set");

  // And a gate at that price admits anybody, without reading a chain.
  const gate = new PrepayGate(
    { async read() { throw new Error("must not be asked"); } } as unknown as PrepaySource,
    edgeExpects,
  );
  assert.equal(gate.admits(payout()), true);
});

test("PP2-08 a mistyped authoriser is derivable, fundable and unreclaimable", () => {
  // `--authoriser <56 hex>` is taken as a key hash with no check that any key
  // hashes to it, and that part is unavoidable: a key hash is unverifiable on
  // its own. So the derivation accepts a typo, as this asserts — what stops it
  // costing a balance is `derive`, which now renders the credential as an
  // address and will check a key file against it offline, before any ada moves.
  // The block further down pins that half.
  const miner = payout();
  const typo = { kind: "key" as const, hash: "00".repeat(28) };
  const instance = derivePrepay(CHAIN, {
    payout: miner,
    authoriser: typo,
    spender: payout(),
    blockFee: PRICE,
  });
  assert.equal(instance.authoriser.hash, typo.hash, "derived without complaint");
  assert.match(instance.address.toBech32(), /^addr_test1/, "and fundable by any wallet");
  assert.notEqual(instance.authoriser.hash, credentialOf(miner).hash, "while nobody can authorise");
});

// -------------------------------------------------------------------- PP2-15
//
// The reclaim builder named no payee: the balance left as the transaction's
// *change*, which is what lets `Reclaim(3)`'s fee allowance work in one pass,
// and the change address defaulted to the **wallet's**. With the default
// authoriser the wallet is the payout address, so it worked; with a nominated
// one the transaction paid the authoriser and `Reclaim(2)` refused it. The
// destination is now a named decision, so these pin it.

test("PP2-15 a reclaim's change goes to the payout address, not the wallet's", () => {
  const miner = payout();
  const nominated = payout();
  const instance = derivePrepay(CHAIN, {
    payout: miner,
    authoriser: credentialOf(nominated),
    spender: payout(),
    blockFee: PRICE,
  });

  assert.equal(
    reclaimChangeAddress(instance).toBech32(),
    miner.toBech32(),
    "Reclaim(2) requires it to arrive at payout",
  );
  assert.notEqual(
    reclaimChangeAddress(instance).toBech32(),
    nominated.toBech32(),
    "and never at the authoriser, who authorises and receives nothing",
  );
});

test("PP2-15 the default authoriser is the case that hid it", () => {
  // No `authoriser`, so the authoriser's credential *is* the payout's. The old
  // builder was correct here by coincidence — the wallet's change address and
  // the payout address were the same one — which is why a passing Preview
  // reclaim said nothing about the nominated path.
  const miner = payout();
  const instance = derivePrepay(CHAIN, { payout: miner, spender: payout(), blockFee: PRICE });

  assert.equal(instance.authoriser.hash, credentialOf(miner).hash);
  assert.equal(reclaimChangeAddress(instance).toBech32(), miner.toBech32());
});

test("PP2-15 proving sends the balance back to the prepay, so only the fee is spent", () => {
  // `own_value - change - fee` is then 0 and `to_payout` is 0, so `Reclaim(3)`
  // holds as `0 <= 0`. It settles whether the key satisfies `Reclaim(0)` for the
  // price of a fee, and deliberately says nothing about `payout`.
  const miner = payout();
  const instance = derivePrepay(CHAIN, {
    payout: miner,
    authoriser: credentialOf(payout()),
    spender: payout(),
    blockFee: PRICE,
  });

  assert.equal(
    reclaimChangeAddress(instance, true).toBech32(),
    instance.address.toBech32(),
    "back to the balance it came from",
  );
  assert.notEqual(
    reclaimChangeAddress(instance, true).toBech32(),
    miner.toBech32(),
    "nothing reaches payout, which is what makes it prove only the signature",
  );
});

// -------------------------------------------------------------------- PP2-06
//
// `read` is what `prepay-ask` calls, and it used to be an address-filtered UTxO
// query every time: 7.5 s idle, 8–30 s under mining load, on the connection
// that also submits blocks. `chain/follower.ts` was written because of that
// measurement and prepay balances were the last caller left on it. These assert
// the cold start costs one read and nothing after it does.

/** The smallest thing that behaves like `ChainFollower` for this purpose. */
function fakeWatcher() {
  const watched = new Set<string>();
  const held = new Map<string, bigint[]>();
  return {
    watchPrepay(address: string) {
      const known = watched.has(address);
      watched.add(address);
      return known;
    },
    prepayHoldings(address: string) {
      return held.get(address) ?? [];
    },
    setPrepay(address: string, outputs: Array<{ ref: string; lovelace: bigint }>) {
      watched.add(address);
      held.set(
        address,
        outputs.map((o) => o.lovelace).sort((a, b) => (b > a ? 1 : b < a ? -1 : 0)),
      );
    },
    get watchedCount() {
      return watched.size;
    },
  };
}

function countingProvider(amounts: bigint[]) {
  let reads = 0;
  return {
    reads: () => reads,
    provider: {
      async getUnspentOutputs() {
        reads += 1;
        return amounts.map((a) => utxo(a));
      },
    } as never,
  };
}

test("PP2-06 the first read walks the chain and the rest come from state", async () => {
  const { PrepayEndpoint } = await import("../src/chain/prepay.js");
  const { reads, provider } = countingProvider([20_000_000n, 5_000_000n]);

  const endpoint = new PrepayEndpoint(provider, CHAIN, payout(), PRICE, fakeWatcher());
  const miner = payout();

  const first = await endpoint.read(miner);
  assert.deepEqual(first.holdings, [20_000_000n, 5_000_000n]);
  assert.equal(reads(), 1, "the cold start, once per address");

  for (let i = 0; i < 50; i += 1) {
    const again = await endpoint.read(miner);
    assert.deepEqual(again.holdings, first.holdings, "the same answer");
    assert.equal(again.prepay, first.prepay, "and the same address named");
  }
  assert.equal(reads(), 1, "and fifty more questions cost nothing");
});

test("PP2-06 without a follower every read is still a chain walk", async () => {
  // The fallback a one-process node and every existing test take: correctness
  // never depended on the cache, which is the property that lets the gate be
  // advisory too.
  const { PrepayEndpoint } = await import("../src/chain/prepay.js");
  const { reads, provider } = countingProvider([20_000_000n]);

  const endpoint = new PrepayEndpoint(provider, CHAIN, payout(), PRICE);
  const miner = payout();
  await endpoint.read(miner);
  await endpoint.read(miner);
  assert.equal(reads(), 2, "no state, so no saving");
});

test("PP2-06 a second miner is its own cold start", async () => {
  const { PrepayEndpoint } = await import("../src/chain/prepay.js");
  const { reads, provider } = countingProvider([8_000_000n]);

  const endpoint = new PrepayEndpoint(provider, CHAIN, payout(), PRICE, fakeWatcher());
  await endpoint.read(payout());
  await endpoint.read(payout());
  assert.equal(reads(), 2, "one read per address, not one per frame");
});

test("PP2-06 over the watched cap a read falls back to the query", async () => {
  // The cap exists because what asks for an address is a frame from the box the
  // collector distrusts. Over it, the answer is still correct and merely slow —
  // refusing would make the cache load-bearing, which is the thing the design
  // keeps it from being.
  const { PrepayEndpoint, MAX_WATCHED_PREPAYS } = await import("../src/chain/prepay.js");
  const { reads, provider } = countingProvider([3_000_000n]);

  const full = fakeWatcher();
  for (let i = 0; i < MAX_WATCHED_PREPAYS; i += 1) full.setPrepay(`addr-${i}`, []);
  assert.equal(full.watchedCount, MAX_WATCHED_PREPAYS);

  const endpoint = new PrepayEndpoint(provider, CHAIN, payout(), PRICE, full);
  const miner = payout();
  const answer = await endpoint.read(miner);
  assert.deepEqual(answer.holdings, [3_000_000n], "still the right answer");
  await endpoint.read(miner);
  assert.equal(reads(), 2, "by querying, because there was no room to watch it");
});

test("PP2-06 a follower attached after construction is used from then on", async () => {
  // `useFollower` exists because the endpoint is built while links are parsed,
  // before anything has connected to Ogmios. Without it the endpoint would be
  // the one part of a following node still walking the UTxO set.
  const { PrepayEndpoint } = await import("../src/chain/prepay.js");
  const { reads, provider } = countingProvider([11_000_000n]);

  const endpoint = new PrepayEndpoint(provider, CHAIN, payout(), PRICE);
  const miner = payout();
  await endpoint.read(miner);
  assert.equal(reads(), 1);

  endpoint.useFollower(fakeWatcher());
  await endpoint.read(miner);
  assert.equal(reads(), 2, "the attached watcher has not seen this address either");
  await endpoint.read(miner);
  assert.equal(reads(), 2, "and now it has");
});

// -------------------------------------------------------------------- PP2-05
//
// `applyParams` is positional and a wrong order does not fail: it builds a
// valid script with the meanings swapped. `authoriser` and `spender` are
// adjacent and the same type, so putting one where the other goes type-checks,
// compiles, hashes and yields a plausible address — at which point the endpoint
// may reclaim a miner's balance while the miner may draw on it. And because
// both sides derive through `derivePrepay`, they would *agree* on the address,
// so nothing looks wrong until a reclaim.
//
// Two guards, because they catch different things. The derivation now applies
// by name in the order the blueprint declares, so the order cannot drift from
// the validator at all; and the vector below pins the encodings, which naming
// cannot check.

/**
 * A derivation written down rather than computed.
 *
 * The expected value does not come from the code under test, which is what
 * makes this the only kind of test that can see the application order and the
 * parameter encodings at once. The same arrangement as the pinned payout
 * encoding in `plutus.test.ts` and the difficulty vectors in `parity.ak`.
 *
 * **If this fails, do not update the address.** Something about how a prepay
 * address is derived has changed, and every address derived before it is a
 * different address — a funded balance cannot follow. Either the change is
 * deliberate, in which case the pins in `blueprint.test.ts` move too and the
 * reason is written there, or it is the mistake this exists to catch.
 */
const VECTOR = {
  chain: { network: "devnet" as const, scriptHash: "1a".repeat(28) },
  payout: "2b".repeat(28),
  authoriser: "3c".repeat(28),
  spender: "4d".repeat(28),
  blockFee: 2_200_000n,
  scriptHash: "5fe803065d146827d17e860b8936b3ab419b637e8db14899c1e8f020",
  address: "addr_test1wp07sqcxt52xsf7306rqhzfkkw45rxmr06xmzjyec850qgquskffu",
};

function vectorAddress(hash: string): Core.Address {
  return new Core.Address({
    type: Core.AddressType.EnterpriseKey,
    networkId: Core.NetworkId.Testnet,
    paymentPart: { type: Core.CredentialType.KeyHash, hash: hash as Core.Hash28ByteBase16 },
  });
}

test("PP2-05 the pinned derivation vector", () => {
  const instance = derivePrepay(VECTOR.chain, {
    payout: vectorAddress(VECTOR.payout),
    authoriser: { kind: "key", hash: VECTOR.authoriser },
    spender: vectorAddress(VECTOR.spender),
    blockFee: VECTOR.blockFee,
  });

  assert.equal(instance.scriptHash, VECTOR.scriptHash, "the applied script's hash");
  assert.equal(instance.address.toBech32(), VECTOR.address, "and the address a miner would fund");
});

test("PP2-05 swapping two parameters moves the address", () => {
  // What the vector is protecting against, stated as the thing that happens.
  // `authoriser` and `spender` exchanged: the same five values, a valid script,
  // and an address that is not the one anybody agreed to.
  const swapped = derivePrepay(VECTOR.chain, {
    payout: vectorAddress(VECTOR.payout),
    authoriser: { kind: "key", hash: VECTOR.spender },
    spender: vectorAddress(VECTOR.authoriser),
    blockFee: VECTOR.blockFee,
  });

  assert.match(swapped.address.toBech32(), /^addr_test1/, "perfectly ordinary looking");
  assert.notEqual(swapped.address.toBech32(), VECTOR.address, "and not the agreement at all");
});

test("PP2-05 the derivation refuses a parameter list it does not recognise", () => {
  // The order is read from the lock rather than written in the derivation, so a
  // parameter renamed, added or removed in `prepay.ak` has to be a loud error:
  // the alternative is applying four values to a five-parameter script, or
  // applying them to the wrong slots, and either is a miner's ada at an address
  // nobody computes.
  const known = ["what_policy", "payout", "authoriser", "spender", "block_fee"];

  assert.doesNotThrow(() => assertParameterNames(known, known), "the set in force");

  assert.throws(
    // The name before 2026-11-12, as a stale lock would still carry it.
    () => assertParameterNames(["what_policy", "payout", "owner", "spender", "block_fee"], known),
    /no value for owner/,
    "a renamed parameter",
  );
  assert.throws(
    () => assertParameterNames(["what_policy", "payout", "authoriser", "spender"], known),
    /nothing wants block_fee/,
    "one dropped from the validator",
  );
  assert.throws(
    () => assertParameterNames([...known, "max_fee"], known),
    /no value for max_fee/,
    "one added to the validator",
  );
  assert.throws(
    () => assertParameterNames([], known),
    /declares \[\]/,
    "and an empty list, which is what a missing lock entry looks like",
  );
});

// -------------------------------------------------------------------- PP2-01
//
// A nominated authoriser is a fifth fact, and an endpoint that is not told it
// derives the default instance instead — a different address. Both halves of
// the answer are in place: the authoriser travels in the Stratum username, and
// `derive` warns before any ada moves. These pin the reasoning behind the
// warning rather than its wording: that the two instances differ, and that the
// one an untold endpoint reads is the default.

test("PP2-01 a nominated authoriser is a different address from the default", () => {
  const miner = payout();
  const endpoint = payout();
  const nominated = { kind: "key" as const, hash: "7e".repeat(28) };

  const theirs = derivePrepay(CHAIN, {
    payout: miner,
    authoriser: nominated,
    spender: endpoint,
    blockFee: PRICE,
  });
  // What `instanceFor` builds, which is every endpoint's view of this miner.
  const endpointSees = derivePrepay(CHAIN, {
    payout: miner,
    spender: endpoint,
    blockFee: PRICE,
  });

  assert.notEqual(
    theirs.address.toBech32(),
    endpointSees.address.toBech32(),
    "two agreements, two addresses — which is why the endpoint has to be told which",
  );
  assert.equal(
    endpointSees.authoriser.hash,
    credentialOf(miner).hash,
    "and the default one can only be reclaimed by the payout key, which is the " +
      "position nominating an authoriser exists to avoid",
  );
});

test("PP2-01 the recovery-phrase route needs no nomination", () => {
  // What `OPERATING.md` and `derive` now say instead. A payment key recovered
  // from the wallet's phrase *is* the payout credential, so the default
  // arrangement works and the endpoint can serve it. Proved on Preview on
  // 2026-11-11 by tx f60e893d.
  const miner = payout();
  const instance = derivePrepay(CHAIN, { payout: miner, spender: payout(), blockFee: PRICE });

  assert.equal(instance.authoriser.hash, credentialOf(miner).hash);
  assert.equal(
    reclaimSignerProblem(instance, miner),
    null,
    "the recovered key authorises, with nothing nominated",
  );
});

// -------------------------------------------------------------------- PP2-07
//
// `readPrice` is right that absent and empty are both "no price": a free
// collector saying 0 and a free edge saying nothing have to agree rather than
// refuse each other. The cost is on the other side of the same coin — the
// `hello` check catches a *disagreement*, and the commonest misconfiguration is
// both halves reading an unset variable as zero, agreeing, and funding every
// stranger's block. `readPriceFlag` separates the choice from the accident.

test("PP2-07 an absent --prepay-price is free, deliberately", () => {
  assert.equal(readPriceFlag(["npm", "run", "collector", "--network", "preview"]), undefined);
});

test("PP2-07 a --prepay-price with nothing after it is refused", () => {
  // The systemd case: `--prepay-price ${WHAT_PREPAY_PRICE}` with the variable
  // unset expands to the flag and nothing, and both units pass it last on
  // purpose so it cannot swallow the next flag. Which is exactly how it became
  // silent: no value, no following token, read as free by both halves, agreed
  // at `hello`, and printed in a log nobody reads.
  assert.throws(
    () => readPriceFlag(["npm", "run", "collector", "--prepay-price"]),
    /with no figure after it/,
  );
  assert.throws(() => readPriceFlag(["x", "--prepay-price", "   "]), /with no figure after it/);
});

test("PP2-07 a figure is the price, and zero is free said out loud", () => {
  assert.equal(readPriceFlag(["x", "--prepay-price", "2200000"]), 2_200_000n);
  assert.equal(readPriceFlag(["x", "--prepay-price", "0"]), 0n);
});

test("PP2-07 the next flag landing where the figure goes is still fatal", () => {
  // Unchanged, and the case `readPrice` was written for: an empty expansion
  // mid-command leaves the following flag where the value should be.
  assert.throws(
    () => readPriceFlag(["x", "--prepay-price", "--max-connections", "128"]),
    /wants lovelace as digits/,
  );
});

// -------------------------------------------------------------------- PP2-08
//
// `--authoriser` takes a bare 56-character key hash, and a key hash is
// unverifiable by construction: a transposed character is a credential nobody
// can sign for, and `Reclaim(0)` is `consented(authoriser)` with no other path,
// so a balance funded there is unreclaimable for good. The hex form stays,
// because a nominated throwaway key may have no address anybody uses — what
// changes is that `derive` now shows the credential as an address and will
// check a key against it offline, before any ada moves.

test("PP2-08 a key hash on disk can be checked against the authoriser with no chain", async () => {
  const { keyHashOf } = await import("../src/chain/wallet.js");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");

  // A key of 32 zero bytes: a real envelope, and the point is that its hash is
  // a fact about the file rather than about a chain.
  const dir = mkdtempSync(join(tmpdir(), "what-prepay-"));
  const keyFile = join(dir, "throwaway.skey");
  writeFileSync(
    keyFile,
    JSON.stringify({
      type: "PaymentSigningKeyShelley_ed25519",
      description: "Payment Signing Key",
      cborHex: `5820${"00".repeat(32)}`,
    }),
  );

  const hash = await keyHashOf(keyFile);
  assert.match(hash, /^[0-9a-f]{56}$/, "a credential, derived with nothing open");

  // Which is what `derive --key` compares against: the same credential the
  // derivation would bake into the address.
  const instance = derivePrepay(CHAIN, {
    payout: payout(),
    authoriser: { kind: "key", hash },
    spender: payout(),
    blockFee: PRICE,
  });
  assert.equal(instance.authoriser.hash, hash, "so a match is checkable before funding");

  // And a typo in the hash is a different instance, which is the whole hazard.
  const typo = hash.slice(0, 54) + (hash.endsWith("00") ? "11" : "00");
  const mistyped = derivePrepay(CHAIN, {
    payout: payout(),
    authoriser: { kind: "key", hash: typo },
    spender: payout(),
    blockFee: PRICE,
  });
  assert.notEqual(mistyped.address.toBech32(), instance.address.toBech32());
  assert.notEqual(mistyped.authoriser.hash, hash, "and nobody holds a key for it");
});

// --------------------------------------------------------------------- PP-02
//
// Round one's finding, carried into round two's list and the one parameter
// whose being wrong is unbounded. The other four make a bad agreement;
// `what_policy` makes a balance with no rule on it — the named endpoint mints
// its own token called WHAT, sends it to the miner, and draws the price, with
// no header and no chain. Nothing in the validator can check it, because the
// parameter *is* the claim, so it is checked where a typo still costs nothing.

test("PP-02 a pinned network refuses a policy id it does not have", async () => {
  const { assertKnownPolicy, KNOWN_POLICIES } = await import("../src/chain/prepay.js");
  const real = KNOWN_POLICIES["preview"]!;

  assert.doesNotThrow(() => assertKnownPolicy("preview", real), "the id Preview actually has");
  assert.throws(
    () => assertKnownPolicy("preview", "ab".repeat(28)),
    /that is not the preview policy id/,
    "and nothing else",
  );
});

test("PP-02 a derivation against the wrong chain fails at derive", () => {
  // Which is the whole value of it: the alternative is a miner funding the
  // address and finding out at the first draw, by which time the endpoint has
  // already drawn.
  assert.throws(
    () =>
      derivePrepay(
        { network: "preview", scriptHash: "cd".repeat(28) },
        { payout: payout(), spender: payout(), blockFee: PRICE },
      ),
    /not the preview policy id/,
  );
});

test("PP-02 mainnet is refused outright until its genesis has run", async () => {
  // Pinned and empty, deliberately. There is no mainnet chain, so every mainnet
  // derivation is against an id nobody can have published — and succeeding
  // would hand a miner an address with no rule on it.
  const { KNOWN_POLICIES } = await import("../src/chain/prepay.js");
  assert.equal(KNOWN_POLICIES["mainnet"], null, "no mainnet id yet");

  assert.throws(
    () =>
      derivePrepay(
        { network: "mainnet", scriptHash: "ef".repeat(28) },
        { payout: payout(), spender: payout(), blockFee: PRICE },
      ),
    /no published mainnet policy id yet/,
  );
});

test("PP-02 a devnet derives freely, because its id is different every time", async () => {
  // A devnet's genesis runs per machine, so there is nothing to pin and pinning
  // would break every local run.
  const { knownPolicy } = await import("../src/chain/prepay.js");
  assert.equal(knownPolicy("devnet"), undefined, "absent from the table");
  assert.doesNotThrow(() =>
    derivePrepay(CHAIN, { payout: payout(), spender: payout(), blockFee: PRICE }),
  );
});

// --------------------------------------------------------------------- PP-07
//
// `Submit(4)` lets junk tokens ride in the change, so a stranger can send a
// token to a prepay and the draw's change output then has to carry it — at a
// min-ada that `MIN_CHANGE_LOVELACE`'s flat 1 ada does not model. Preferring a
// clean UTxO removes the case for the price of a sort key.

function tokenUtxo(lovelace: bigint) {
  nth += 1;
  const value = new Core.Value(
    lovelace,
    new Map([[Core.AssetId.fromParts(Core.PolicyId("ab".repeat(28)), Core.AssetName("beef")), 1n]]),
  );
  return new Core.TransactionUnspentOutput(
    new Core.TransactionInput(Core.TransactionId(nth.toString(16).padStart(64, "0")), 0n),
    new Core.TransactionOutput(ADDRESS, value),
  );
}

test("PP-07 a draw prefers a pure-ada UTxO over a larger one carrying tokens", async () => {
  const { readPrepay } = await import("../src/chain/prepay.js");
  const dirty = tokenUtxo(40_000_000n);
  const clean = utxo(20_000_000n);
  const provider = { async getUnspentOutputs() { return [dirty, clean]; } };

  const balance = await readPrepay(provider as never, { address: ADDRESS, blockFee: PRICE } as never);
  assert.equal(
    balance.draw?.output().amount().coin(),
    20_000_000n,
    "the clean one, even though it is smaller",
  );
});

test("PP-07 a dirty UTxO is still drawn on when it is the only one", async () => {
  // Preferring is not refusing: a balance that is all dirty must still fund a
  // block, or a stranger could stop a miner mining by sending them a token.
  const { readPrepay } = await import("../src/chain/prepay.js");
  const dirty = tokenUtxo(40_000_000n);
  const provider = { async getUnspentOutputs() { return [dirty]; } };

  const balance = await readPrepay(provider as never, { address: ADDRESS, blockFee: PRICE } as never);
  assert.equal(balance.draw?.output().amount().coin(), 40_000_000n);
});

test("PP-07 among clean UTxOs the largest still wins", async () => {
  const { readPrepay } = await import("../src/chain/prepay.js");
  const small = utxo(5_000_000n);
  const big = utxo(30_000_000n);
  const provider = { async getUnspentOutputs() { return [small, big]; } };

  const balance = await readPrepay(provider as never, { address: ADDRESS, blockFee: PRICE } as never);
  assert.equal(balance.draw?.output().amount().coin(), 30_000_000n);
});
