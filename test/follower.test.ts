import assert from "node:assert/strict";
import test from "node:test";

import {
  ChainFollower,
  applyBlock,
  outputRef,
  type FollowerConfig,
  type SeenBlock,
  type SeenOutput,
} from "../src/chain/follower.js";
import { blockFromOgmios } from "../src/chain/follow-ogmios.js";

const SCRIPT = "addr_test1wzhhs67lh09pj08tsdftgptkguwqmh9x6cnpwcjy3tgrjlcxuypv6";
const WALLET = "addr_test1vrjg68xjvqmcg9cprekay3z7d4vmjfnq0xsa7fv8ett8q3s5w7x0g";
const OTHER = "addr_test1vp477wf3mvvcaufzk84agz2dr7rdmhntzdtdsup5repp00qk3je7n";
const POLICY = "af786bdfbbca193ceb8352b40576471c0ddca6d6261762448ad0397f";
const TIP_ASSET = `${POLICY}.746970`;
const WHAT_ASSET = `${POLICY}.57484154`;

/** A datum is just "height:hash" here — the real parse is injected. */
interface FakeState {
  blockNumber: number;
}

const config: FollowerConfig<FakeState> = {
  scriptAddress: SCRIPT,
  tipAsset: TIP_ASSET,
  walletAddress: WALLET,
  parseTipDatum: (hex) => ({ blockNumber: Number(hex) }),
  whatHeightOf: (s) => s.blockNumber,
  historyDepth: 5,
};

let nth = 0;
function txid(): string {
  nth += 1;
  return nth.toString(16).padStart(64, "0");
}

function tipOutput(height: number, lovelace = 2_000_000n): SeenOutput {
  return {
    address: SCRIPT,
    lovelace,
    assets: { [TIP_ASSET]: 1n },
    datum: String(height),
  };
}

function adaOutput(address: string, lovelace: bigint): SeenOutput {
  return { address, lovelace, assets: {} };
}

function block(
  slot: number,
  height: number,
  transactions: SeenBlock["transactions"],
): SeenBlock {
  return { point: { slot, id: `block${slot}` }, height, transactions };
}

test("a tip output at the script address becomes the tip", () => {
  const id = txid();
  const after = applyBlock(
    { funding: new Map(), prepay: new Map() },
    block(100, 1, [{ id, inputs: [], outputs: [tipOutput(7)] }]),
    config,
  );

  assert.equal(after.tip?.state.blockNumber, 7);
  assert.equal(after.tip?.ref, outputRef(id, 0));
  assert.equal(after.tip?.lovelace, 2_000_000n);
  assert.deepEqual(after.point, { slot: 100, id: "block100" });
});

test("the tip token elsewhere, or the script address without it, is not a tip", () => {
  const after = applyBlock(
    { funding: new Map(), prepay: new Map() },
    block(100, 1, [
      {
        id: txid(),
        inputs: [],
        outputs: [
          // Right token, wrong address.
          { address: OTHER, lovelace: 2_000_000n, assets: { [TIP_ASSET]: 1n }, datum: "9" },
          // Right address, wrong token.
          { address: SCRIPT, lovelace: 2_000_000n, assets: { [WHAT_ASSET]: 50n }, datum: "9" },
        ],
      },
    ]),
    config,
  );
  assert.equal(after.tip, undefined);
});

test("a tip output carrying the token but no inline datum is refused loudly", () => {
  assert.throws(
    () =>
      applyBlock(
        { funding: new Map(), prepay: new Map() },
        block(100, 1, [
          {
            id: txid(),
            inputs: [],
            outputs: [{ address: SCRIPT, lovelace: 2_000_000n, assets: { [TIP_ASSET]: 1n } }],
          },
        ]),
        config,
      ),
    /state-thread token but no inline datum/,
  );
});

test("the tip moves when one block spends it and writes the next", () => {
  const first = txid();
  let state = applyBlock(
    { funding: new Map(), prepay: new Map() },
    block(100, 1, [{ id: first, inputs: [], outputs: [tipOutput(7)] }]),
    config,
  );

  const second = txid();
  state = applyBlock(
    state,
    block(
      120,
      2,
      [{ id: second, inputs: [outputRef(first, 0)], outputs: [tipOutput(8)] }],
    ),
    config,
  );

  assert.equal(state.tip?.state.blockNumber, 8);
  assert.equal(state.tip?.ref, outputRef(second, 0));
});

/**
 * The safe direction. A transaction that consumed the tip without replacing it
 * should leave no tip at all, so the node refuses to serve work rather than
 * handing out jobs against a tip that is gone.
 */
test("a tip spent without a successor leaves no tip", () => {
  const first = txid();
  let state = applyBlock(
    { funding: new Map(), prepay: new Map() },
    block(100, 1, [{ id: first, inputs: [], outputs: [tipOutput(7)] }]),
    config,
  );
  state = applyBlock(
    state,
    block(120, 2, [{ id: txid(), inputs: [outputRef(first, 0)], outputs: [] }]),
    config,
  );
  assert.equal(state.tip, undefined);
});

// ## Funding
//
// One filter serves two separate rules: the validator permits exactly one WHAT
// output per block, so selection must never touch a WHAT-holding output, and
// Cardano requires collateral to be pure ada.

test("pure-ada outputs at the wallet become funding; assets and datums do not", () => {
  const id = txid();
  const after = applyBlock(
    { funding: new Map(), prepay: new Map() },
    block(100, 1, [
      {
        id,
        inputs: [],
        outputs: [
          adaOutput(WALLET, 10_000_000n),
          // WHAT-holding: must never be selected.
          { address: WALLET, lovelace: 1_500_000n, assets: { [WHAT_ASSET]: 50n } },
          // Carries a datum: not collateral-safe, and not ours to assume about.
          { address: WALLET, lovelace: 5_000_000n, assets: {}, datum: "00" },
          // Someone else's address.
          adaOutput(OTHER, 99_000_000n),
        ],
      },
    ]),
    config,
  );

  assert.deepEqual([...after.funding.keys()], [outputRef(id, 0)]);
  assert.equal(after.funding.get(outputRef(id, 0))?.lovelace, 10_000_000n);
});

/**
 * Inputs before outputs, within a transaction. A block transaction spends the
 * wallet's output and pays change back to the same address; applying outputs
 * first and then inputs would delete the change and leave the wallet looking
 * empty.
 */
test("a transaction that spends funding and returns change keeps the change", () => {
  const first = txid();
  let state = applyBlock(
    { funding: new Map(), prepay: new Map() },
    block(100, 1, [{ id: first, inputs: [], outputs: [adaOutput(WALLET, 10_000_000n)] }]),
    config,
  );

  const second = txid();
  state = applyBlock(
    state,
    block(120, 2, [
      {
        id: second,
        inputs: [outputRef(first, 0)],
        outputs: [adaOutput(WALLET, 8_000_000n)],
      },
    ]),
    config,
  );

  assert.deepEqual([...state.funding.keys()], [outputRef(second, 0)]);
  assert.equal(state.funding.get(outputRef(second, 0))?.lovelace, 8_000_000n);
});

// ## Rollbacks
//
// ChainSync reports these explicitly. Nothing in the node detects a reorg
// today; `submit/pipeline.ts` has a `rollback()` whose comment notes the only
// way to exercise it was a real rollback on a live chain.

test("a rollback restores the tip the chain had at that point", () => {
  const f = new ChainFollower(config);
  const a = txid();
  f.roll(block(100, 1, [{ id: a, inputs: [], outputs: [tipOutput(7)] }]));
  const atSeven = f.state.point!;

  const b = txid();
  f.roll(block(120, 2, [{ id: b, inputs: [outputRef(a, 0)], outputs: [tipOutput(8)] }]));
  assert.equal(f.tip?.state.blockNumber, 8);

  assert.equal(f.rollBackTo(atSeven), true);
  assert.equal(f.tip?.state.blockNumber, 7, "height 8 was rolled back, so 7 is current again");
  assert.equal(f.tip?.ref, outputRef(a, 0));
});

test("a rollback past the history window is reported, not guessed at", () => {
  const f = new ChainFollower(config); // historyDepth 5
  for (let i = 1; i <= 8; i++) {
    f.roll(block(100 + i, i, [{ id: txid(), inputs: [], outputs: [tipOutput(i)] }]));
  }
  assert.equal(
    f.rollBackTo({ slot: 101, id: "block101" }),
    false,
    "beyond the window must say so, so the caller resynchronises",
  );
});

test("a rollback also restores the funding set", () => {
  const f = new ChainFollower(config);
  const a = txid();
  f.roll(block(100, 1, [{ id: a, inputs: [], outputs: [adaOutput(WALLET, 10_000_000n)] }]));
  const before = f.state.point!;

  const b = txid();
  f.roll(
    block(120, 2, [
      { id: b, inputs: [outputRef(a, 0)], outputs: [adaOutput(WALLET, 3_000_000n)] },
    ]),
  );
  assert.equal(f.spendable(), 3_000_000n);

  f.rollBackTo(before);
  assert.equal(f.spendable(), 10_000_000n, "the spend was rolled back, so the input is back");
  assert.deepEqual([...f.state.funding.keys()], [outputRef(a, 0)]);
});

// ## What the rest of the node reads

test("funding is offered richest first, and totalled", () => {
  const f = new ChainFollower(config);
  const id = txid();
  f.roll(
    block(100, 1, [
      {
        id,
        inputs: [],
        outputs: [
          adaOutput(WALLET, 2_000_000n),
          adaOutput(WALLET, 9_000_000n),
          adaOutput(WALLET, 5_000_000n),
        ],
      },
    ]),
  );

  assert.deepEqual(
    f.funding().map((o) => o.lovelace),
    [9_000_000n, 5_000_000n, 2_000_000n],
  );
  assert.equal(f.spendable(), 16_000_000n);
});

/** This is what replaces polling for a submitted block's confirmation. */
test("a transaction seen in a block is reported as seen", () => {
  const f = new ChainFollower(config);
  const mine = txid();
  f.roll(block(100, 1, [{ id: mine, inputs: [], outputs: [tipOutput(7)] }]));

  assert.equal(f.hasSeen(mine), true);
  assert.equal(f.hasSeen(txid()), false, "not seen recently is not the same as never landed");
});

test("lag is infinite until the first block, then counted in blocks", () => {
  const f = new ChainFollower(config);
  assert.equal(f.lag(4_806_000), Number.POSITIVE_INFINITY, "no view yet is not zero lag");
  f.roll(block(100, 4_805_990, [{ id: txid(), inputs: [], outputs: [] }]));
  assert.equal(f.lag(4_806_000), 10);
});

/**
 * The audit path. A derived view can drift in ways a direct query cannot, so
 * disagreement has to be reported rather than silently corrected.
 */
test("reconcile reports a disagreeing tip and takes the authoritative one", () => {
  const f = new ChainFollower(config);
  const a = txid();
  f.roll(block(100, 1, [{ id: a, inputs: [], outputs: [tipOutput(7)] }]));

  const b = txid();
  const result = f.reconcile({
    tip: {
      ref: outputRef(b, 0),
      lovelace: 2_000_000n,
      state: { blockNumber: 9 },
      point: { slot: 200, id: "block200" },
    },
    funding: new Map(),
    point: { slot: 200, id: "block200" },
    height: 2,
  });

  assert.equal(result.agreed, false);
  assert.match(result.detail!, /tip ref/);
  assert.equal(f.tip?.state.blockNumber, 9, "the chain wins");
});

test("reconcile agrees when the derived view matches", () => {
  const f = new ChainFollower(config);
  const a = txid();
  f.roll(block(100, 1, [{ id: a, inputs: [], outputs: [tipOutput(7), adaOutput(WALLET, 5n)] }]));

  const result = f.reconcile({
    tip: f.tip,
    funding: new Map(f.state.funding),
    point: f.state.point,
    height: f.state.height,
  });
  assert.deepEqual(result, { agreed: true });
});

// ## The Ogmios wire shape

test("an ogmios block translates, flattening its value and keeping inline datums", () => {
  const seen = blockFromOgmios({
    type: "praos",
    era: "conway",
    id: "abc",
    slot: 126_667_625,
    height: 4_806_574,
    transactions: [
      {
        id: "cc84",
        inputs: [{ transaction: { id: "33e8" }, index: 1 }],
        outputs: [
          {
            address: SCRIPT,
            value: { ada: { lovelace: 2_000_000 }, [POLICY]: { "746970": 1 } },
            datum: "d879",
          },
          // A datum *hash* is not an inline datum, and must not be read as one.
          { address: WALLET, value: { ada: { lovelace: 7_000_000 } }, datumHash: "ffff" },
        ],
      },
    ],
  });

  assert.deepEqual(seen.point, { slot: 126_667_625, id: "abc" });
  assert.equal(seen.height, 4_806_574);
  assert.deepEqual(seen.transactions[0]!.inputs, ["33e8#1"]);
  assert.equal(seen.transactions[0]!.outputs[0]!.lovelace, 2_000_000n);
  assert.equal(seen.transactions[0]!.outputs[0]!.assets?.[TIP_ASSET], 1n);
  assert.equal(seen.transactions[0]!.outputs[0]!.datum, "d879");
  assert.equal(
    seen.transactions[0]!.outputs[1]!.datum,
    undefined,
    "a datumHash must not arrive as an inline datum",
  );
});

test("a block with no transactions still advances the point", () => {
  const seen = blockFromOgmios({ type: "praos", id: "def", slot: 500, height: 42 });
  assert.deepEqual(seen.transactions, []);
  const f = new ChainFollower(config);
  f.roll(seen);
  assert.deepEqual(f.state.point, { slot: 500, id: "def" });
  assert.equal(f.state.height, 42);
});

// ## The long-poll, and the cursor
//
// `nextBlock` holds the request open until a block arrives. Two ways to get
// this wrong, and one night on a mining box produced both:
//
//   02:06:26  treating the timeout as fatal — the follower died and the node
//             went on serving work against a tip that never moved again.
//   02:14:00  simply asking again — a timed-out request is still outstanding at
//             Ogmios, and the provider drops its late answer, so our requests
//             and the server's cursor run one apart until progress stops.
//
// The cursor is per-connection state, so the only sound recovery is to
// establish it again. An earlier version of this test asserted the second bug.

test("a nextBlock timeout re-establishes the cursor instead of asking again", async () => {
  const { follow } = await import("../src/chain/follow-ogmios.js");
  const { OgmiosTimeout } = await import("../src/chain/ogmios.js");

  let intersections = 0;
  let asks = 0;
  const lines: string[] = [];

  const fake = {
    reconnect: async () => undefined,
    findIntersection: async (points: Array<{ slot: number; id: string }>) => {
      intersections += 1;
      return {
        intersection: points[0] ?? { slot: 100, id: "block100" },
        tip: { slot: 102, id: "block102" },
      };
    },
    nextBlock: async () => {
      asks += 1;
      if (asks === 1) {
        return {
          direction: "forward" as const,
          block: { type: "praos", id: "block101", slot: 101, height: 10, transactions: [] },
          tip: { slot: 102, id: "block102" },
        };
      }
      if (asks === 2) throw new OgmiosTimeout("nextBlock", 600_000);
      // After the cursor is re-established, one more block, then stop.
      if (asks === 3) {
        return {
          direction: "forward" as const,
          block: { type: "praos", id: "block102", slot: 102, height: 11, transactions: [] },
          tip: { slot: 102, id: "block102" },
        };
      }
      running.stop();
      return {
        direction: "forward" as const,
        block: { type: "praos", id: "block103", slot: 103, height: 12, transactions: [] },
        tip: { slot: 103, id: "block103" },
      };
    },
  };

  const running = follow<FakeState>({
    provider: fake as never,
    config,
    startFrom: [{ slot: 100, id: "block100" }],
    log: (l) => lines.push(l),
    onResyncNeeded: async () => [{ slot: 100, id: "block100" }],
  });
  await running.started;

  assert.ok(
    intersections >= 2,
    "the timeout must lead to a fresh findIntersection, not a bare retry — " +
      `saw ${intersections} intersection(s)`,
  );
  assert.ok(
    lines.some((l) => l.includes("re-establishing the cursor")),
    "and it must say so, because a silent retry is what hid the desync",
  );
  assert.equal(running.follower.state.height, 12, "blocks after the recovery still apply");
});

test("the cursor is re-established from where the follower actually is", async () => {
  const { follow } = await import("../src/chain/follow-ogmios.js");
  const { OgmiosTimeout } = await import("../src/chain/ogmios.js");

  const asked: Array<Array<{ slot: number; id: string }>> = [];
  let asks = 0;

  const fake = {
    reconnect: async () => undefined,
    findIntersection: async (points: Array<{ slot: number; id: string }>) => {
      asked.push(points);
      return { intersection: points[0]!, tip: { slot: 200, id: "block200" } };
    },
    nextBlock: async () => {
      asks += 1;
      if (asks === 1) {
        return {
          direction: "forward" as const,
          block: { type: "praos", id: "block150", slot: 150, height: 20, transactions: [] },
          tip: { slot: 200, id: "block200" },
        };
      }
      if (asks === 2) throw new OgmiosTimeout("nextBlock", 600_000);
      running.stop();
      return {
        direction: "forward" as const,
        block: { type: "praos", id: "block151", slot: 151, height: 21, transactions: [] },
        tip: { slot: 200, id: "block200" },
      };
    },
  };

  const running = follow<FakeState>({
    provider: fake as never,
    config,
    startFrom: [{ slot: 100, id: "block100" }],
    log: () => undefined,
    onResyncNeeded: async () => [{ slot: 0, id: "WRONG" }],
  });
  await running.started;

  assert.deepEqual(
    asked[1],
    [{ slot: 150, id: "block150" }],
    "resuming from the last applied block, not from the start and not from scratch",
  );
});

// ## The restart, when the restart itself fails
//
// Preview, 2026-11-28 14:54:24: Ogmios dropped the socket, the follower caught
// it, waited its 5 s and called `onResyncNeeded` — which reads the tip through
// the same provider, which was still reconnecting (it came back at 14:54:56).
// That throw sat in the catch block, so it escaped the loop, `started`
// rejected, and the follower was gone for the life of the process. The tip
// poll shares nothing with it and carried on, so the block log stopped at 4,296
// while the status page went on reporting the real tip, 4,312, for two and a
// half hours. The wait is always shorter than a reconnect, so this is the
// ordinary outcome of a dropped socket rather than a race nobody will hit.

test("a resync that throws is retried, not the end of the follower", async () => {
  const { follow } = await import("../src/chain/follow-ogmios.js");

  const lines: string[] = [];
  let asks = 0;
  let resyncs = 0;

  const fake = {
    reconnect: async () => undefined,
    findIntersection: async (points: Array<{ slot: number; id: string }>) => ({
      intersection: points[0] ?? { slot: 100, id: "block100" },
      tip: { slot: 300, id: "block300" },
    }),
    nextBlock: async () => {
      asks += 1;
      // The socket goes, exactly as it did: not a timeout, so this is the
      // outer catch and not the cursor path.
      if (asks === 1) throw new Error("Ogmios connection closed");
      running.stop();
      return {
        direction: "forward" as const,
        block: { type: "praos", id: "block250", slot: 250, height: 30, transactions: [] },
        tip: { slot: 300, id: "block300" },
      };
    },
  };

  const running = follow<FakeState>({
    provider: fake as never,
    config,
    startFrom: [{ slot: 200, id: "block200" }],
    log: (l) => lines.push(l),
    onResyncNeeded: async () => {
      resyncs += 1;
      // What a provider that is still connecting says.
      if (resyncs === 1) throw new Error("Ogmios provider is not connected — call connect() first");
      return [{ slot: 200, id: "block200" }];
    },
  });

  // `started` resolving rather than rejecting is the whole assertion: before
  // the fix this promise rejected and nothing followed the chain again.
  await running.started;

  assert.equal(resyncs, 1, "the failed resync is not retried inside the catch");
  assert.ok(
    lines.some((l) => l.includes("resync after that failed too")),
    `and the failure is said out loud: ${lines.join(" → ")}`,
  );
  assert.equal(
    running.follower.state.height,
    30,
    "the follower came round again on the point it already had and applied the next block",
  );
});

// ## Funding a build from the followed view
//
// The last address walk: Blaze asks the wallet for its UTxOs during coin
// selection and again for collateral, and answering by address query cost
// 16,750 ms of an 18-second build at height 47 — 96% of it.

test("the walk's result replaces the followed funding set, it does not merge", () => {
  const f = new ChainFollower(config);
  const a = txid();
  f.roll(block(100, 1, [{ id: a, inputs: [], outputs: [adaOutput(WALLET, 4_000_000n)] }]));
  assert.equal(f.spendable(), 4_000_000n);

  // The chain has forgotten that output and has a different one.
  const b = txid();
  f.setFunding([{ ref: outputRef(b, 0), lovelace: 9_000_000n }]);

  assert.deepEqual([...f.state.funding.keys()], [outputRef(b, 0)]);
  assert.equal(
    f.spendable(),
    9_000_000n,
    "merging would let an output the chain has forgotten survive here for ever",
  );
});

test("the block scan keeps maintaining the set after a walk refreshes it", () => {
  const f = new ChainFollower(config);
  const seeded = txid();
  f.setFunding([{ ref: outputRef(seeded, 0), lovelace: 10_000_000n }]);

  // A later block spends the seeded output and pays change back.
  const spend = txid();
  f.roll(
    block(200, 5, [
      {
        id: spend,
        inputs: [outputRef(seeded, 0)],
        outputs: [adaOutput(WALLET, 8_200_000n)],
      },
    ]),
  );

  assert.deepEqual([...f.state.funding.keys()], [outputRef(spend, 0)]);
  assert.equal(f.spendable(), 8_200_000n);
});

test("fundingFrom takes pure ada only — collateral and the one-WHAT-output rule", async () => {
  const { fundingFrom } = await import("../src/chain/wallet.js");
  const { Core } = await import("@blaze-cardano/sdk");

  const address = Core.Address.fromBech32(WALLET);
  const make = (lovelace: bigint, assets?: Map<string, bigint>, datum?: boolean) => {
    const input = new Core.TransactionInput(Core.TransactionId(txid()), 0n);
    const value = new Core.Value(
      lovelace,
      assets
        ? new Map([...assets].map(([id, q]) => [Core.AssetId(id), q]))
        : undefined,
    );
    const output = new Core.TransactionOutput(address, value);
    if (datum) output.setDatum(Core.Datum.newInlineData(Core.PlutusData.newInteger(1n)));
    return new Core.TransactionUnspentOutput(input, output);
  };

  const pure = make(10_000_000n);
  const withWhat = make(1_500_000n, new Map([[`${POLICY}57484154`, 50n]]));
  const withDatum = make(5_000_000n, undefined, true);

  const usable = fundingFrom([pure, withWhat, withDatum]);
  assert.equal(usable.length, 1, "only the pure-ada, datum-free output may fund a block");
  assert.equal(usable[0]!.lovelace, 10_000_000n);
});

/**
 * The slow query is authoritative about *what* the chain holds, not *when*.
 *
 * On 2026-10-30 at 10:03:48 a miner's follower correctly had WHAT height 89
 * from Cardano block 4807846 while `readTip` still returned 88 — the ledger
 * state the walk saw predated the block the stream had already applied.
 * Overwriting regressed the view, and `submit/pipeline.ts` read that as a
 * rollback and reopened a height the miner had just won.
 */
test("reconcile refuses to regress the view when the query is behind", () => {
  const f = new ChainFollower(config);
  const a = txid();
  f.roll(block(100, 1, [{ id: a, inputs: [], outputs: [tipOutput(89)] }]));

  const stale = txid();
  const result = f.reconcile({
    tip: {
      ref: outputRef(stale, 0),
      lovelace: 2_000_000n,
      state: { blockNumber: 88 },
      point: { slot: 90, id: "older" },
    },
    funding: new Map(),
    point: { slot: 90, id: "older" },
    height: 1,
  });

  assert.equal(result.agreed, true, "a lagging read is not a disagreement about the chain");
  assert.match(result.detail!, /authoritative read is behind/);
  assert.equal(f.tip?.state.blockNumber, 89, "the followed view must not go backwards");
  assert.equal(f.tip?.ref, outputRef(a, 0));
});

test("reconcile still takes the authoritative view when it is ahead", () => {
  const f = new ChainFollower(config);
  const a = txid();
  f.roll(block(100, 1, [{ id: a, inputs: [], outputs: [tipOutput(88)] }]));

  const ahead = txid();
  const result = f.reconcile({
    tip: {
      ref: outputRef(ahead, 0),
      lovelace: 2_000_000n,
      state: { blockNumber: 90 },
      point: { slot: 200, id: "newer" },
    },
    funding: new Map(),
    point: { slot: 200, id: "newer" },
    height: 2,
  });

  assert.equal(result.agreed, false, "a genuinely different tip is still reported");
  assert.equal(f.tip?.state.blockNumber, 90, "and the chain wins when it is ahead");
});

test("reconcile reports a real fork: same height, different block", () => {
  const f = new ChainFollower(config);
  const a = txid();
  f.roll(block(100, 1, [{ id: a, inputs: [], outputs: [tipOutput(89)] }]));

  const other = txid();
  const result = f.reconcile({
    tip: {
      ref: outputRef(other, 0),
      lovelace: 2_000_000n,
      state: { blockNumber: 89 },
      point: { slot: 150, id: "fork" },
    },
    funding: new Map(),
    point: { slot: 150, id: "fork" },
    height: 2,
  });

  assert.equal(result.agreed, false, "same height with a different ref is a genuine divergence");
  assert.match(result.detail!, /tip ref/);
  assert.equal(f.tip?.ref, outputRef(other, 0));
});

// ## The usable validity window
//
// The granted window is always 110 slots and always looked healthy. What
// decides whether a block lands is how much of it survives to submission.
// Preview height 96: 110 granted, ~10 usable, dead before it was sent.

test("a trace reports usable validity as a fraction of what was granted", async () => {
  const { describeTrace, newBuildTrace } = await import("../src/submit/transactions.js");
  const trace = newBuildTrace();
  trace.usableSlots = 104;
  const line = describeTrace(trace);
  assert.match(line, /validity 104\/110 slots usable at submit/);
  assert.doesNotMatch(line, /LOW/, "a healthy window must not be flagged");
});

test("a nearly-spent window is called out, not left as a number to notice", async () => {
  const { describeTrace, newBuildTrace } = await import("../src/submit/transactions.js");
  const trace = newBuildTrace();
  trace.usableSlots = 10;
  const line = describeTrace(trace);
  assert.match(line, /validity 10\/110 slots usable at submit/);
  assert.match(
    line,
    /LOW, this block may not land/,
    "height 96 had ten usable slots and the granted figure read as fine",
  );
});

test("a nextBlock timeout replaces the connection, not just the cursor", async () => {
  // Preview, 2026-11-03: Ogmios answered findIntersection and the handshake
  // rollback on the follower's socket and never delivered a forward block
  // again, with 133,000 slots of backlog. Re-cursoring asked the same dead
  // channel 221 times over 37 hours. The cursor is per-connection state, and
  // so was the wedge, so recovery has to throw the connection away.
  const { follow } = await import("../src/chain/follow-ogmios.js");
  const { OgmiosTimeout } = await import("../src/chain/ogmios.js");

  const order: string[] = [];
  let asks = 0;

  const fake = {
    reconnect: async (reason: string) => { order.push(`reconnect(${reason ? "reason" : ""})`); },
    findIntersection: async (points: Array<{ slot: number; id: string }>) => {
      order.push("intersect");
      return { intersection: points[0]!, tip: { slot: 102, id: "block102" } };
    },
    nextBlock: async () => {
      asks += 1;
      order.push("nextBlock");
      if (asks === 1) throw new OgmiosTimeout("nextBlock", 600_000);
      running.stop();
      return {
        direction: "forward" as const,
        block: { type: "praos", id: "block101", slot: 101, height: 10, transactions: [] },
        tip: { slot: 101, id: "block101" },
      };
    },
  };

  const running = follow<FakeState>({
    provider: fake as never,
    config,
    startFrom: [{ slot: 100, id: "block100" }],
    log: () => undefined,
    onResyncNeeded: async () => [{ slot: 100, id: "block100" }],
  });
  await running.started;

  // The reconnect must come after the timeout and before the next intersection:
  // intersecting first would just re-cursor the wedged socket again.
  const timeoutAt = order.indexOf("nextBlock");
  const reconnectAt = order.findIndex((o) => o.startsWith("reconnect"));
  const secondIntersect = order.indexOf("intersect", timeoutAt);
  assert.ok(reconnectAt > timeoutAt, `reconnect must follow the timeout: ${order.join(" → ")}`);
  assert.ok(
    secondIntersect > reconnectAt,
    `and precede the new cursor: ${order.join(" → ")}`,
  );
});

test("the handshake rollback after an intersection is not reported as a reorg", async () => {
  // Ogmios always answers the first nextBlock after an intersection with a
  // RollBackward to that very point. Nothing moved. Calling onChange for it
  // republished the followed tip — which is how a stale height was stamped
  // over the one the audit poll had just read from the chain, every ten
  // minutes, for as long as the follower stayed wedged.
  const { follow } = await import("../src/chain/follow-ogmios.js");

  let changes = 0;
  let asks = 0;
  const lines: string[] = [];

  const fake = {
    reconnect: async () => undefined,
    findIntersection: async (points: Array<{ slot: number; id: string }>) => ({
      intersection: points[0]!,
      tip: { slot: 101, id: "block101" },
    }),
    nextBlock: async () => {
      asks += 1;
      if (asks === 1) {
        // The handshake: backwards, to exactly where we asked to intersect.
        return { direction: "backward" as const, point: { slot: 100, id: "block100" },
          tip: { slot: 101, id: "block101" } };
      }
      running.stop();
      return {
        direction: "forward" as const,
        block: { type: "praos", id: "block101", slot: 101, height: 10, transactions: [] },
        tip: { slot: 101, id: "block101" },
      };
    },
  };

  const running = follow<FakeState>({
    provider: fake as never,
    config,
    startFrom: [{ slot: 100, id: "block100" }],
    log: (l) => lines.push(l),
    onChange: () => { changes += 1; },
    onResyncNeeded: async () => [{ slot: 100, id: "block100" }],
  });
  await running.started;

  assert.ok(
    !lines.some((l) => l.includes("rolled back to slot 100")),
    `the handshake must not be logged as a rollback: ${lines.join(" | ")}`,
  );
  // The forward block that followed it is a real change and must still report.
  assert.equal(changes, 1, "only the real block reports a change");
});

test("a stream that dies at the same point repeatedly says it is stuck, not flaky", async () => {
  // Preview, 2026-11-03: Ogmios could not serve one Cardano block and went
  // silent. Every client that reached it stalled there. The log said
  // "nextBlock timed out" 221 times, which reads as a flaky link — so the
  // repeat at one slot is counted and named instead.
  const { follow } = await import("../src/chain/follow-ogmios.js");
  const { OgmiosTimeout } = await import("../src/chain/ogmios.js");

  const lines: string[] = [];
  let asks = 0;

  const fake = {
    reconnect: async () => undefined,
    findIntersection: async (points: Array<{ slot: number; id: string }>) => ({
      intersection: points[0]!, tip: { slot: 200, id: "block200" },
    }),
    nextBlock: async () => {
      asks += 1;
      // One block applies, then the stream dies at that point, for ever.
      if (asks === 1) {
        return {
          direction: "forward" as const,
          block: { type: "praos", id: "block150", slot: 150, height: 20, transactions: [] },
          tip: { slot: 200, id: "block200" },
        };
      }
      if (asks > 6) running.stop();
      throw new OgmiosTimeout("nextBlock", 600_000);
    },
  };

  const running = follow<FakeState>({
    provider: fake as never,
    config,
    startFrom: [{ slot: 100, id: "block100" }],
    log: (l) => lines.push(l),
    onResyncNeeded: async () => [{ slot: 150, id: "block150" }],
  });
  await running.started;

  const stuck = lines.filter((l) => l.includes("STUCK AT SLOT 150"));
  assert.ok(stuck.length >= 1, `the repeat must be named: ${lines.join(" | ")}`);
  assert.ok(
    stuck[0]!.includes("not a flaky link"),
    "and distinguished from a transient, which is what 221 identical lines looked like",
  );
});

// ------------------------------------------------- watched prepay balances
//
// design.md §B PP2-06. Every `prepay-ask` used to be the address-filtered UTxO
// query this file was written to replace — 7.5 s idle, 8–30 s under load, on
// the connection that also submits blocks — so an edge frame was an amplifier
// aimed at the box holding the key. The tip was moved off that query and prepay
// balances were not. These are the state that finishes the job.

const PREPAY = "addr_test1wq9eqstxh4tgnzxqrphq9pj44hvzppc8vw0vnamrdyyxuzqxgnmgq";

test("an output at a watched prepay address is tracked; one at an unwatched one is not", () => {
  const watched = new Set([PREPAY]);
  const a = txid();
  const after = applyBlock(
    { funding: new Map(), prepay: new Map() },
    block(100, 1, [
      {
        id: a,
        inputs: [],
        outputs: [adaOutput(PREPAY, 20_000_000n), adaOutput(OTHER, 99_000_000n)],
      },
    ]),
    { ...config, watchedPrepays: watched },
  );

  assert.equal(after.prepay.size, 1, "only the watched address");
  assert.equal(after.prepay.get(outputRef(a, 0))?.lovelace, 20_000_000n);
});

test("a prepay output carrying tokens or a datum is still tracked", () => {
  // Unlike the wallet's set, which is strict because coin selection must not
  // reach for a WHAT-holding output and collateral must be pure ada. A prepay's
  // holdings are whatever `readPrepay` would return, and it filters nothing —
  // so filtering here would make the derived view disagree with the
  // authoritative one it has to be interchangeable with.
  const a = txid();
  const after = applyBlock(
    { funding: new Map(), prepay: new Map() },
    block(100, 1, [
      {
        id: a,
        inputs: [],
        outputs: [
          { address: PREPAY, lovelace: 5_000_000n, assets: { [WHAT_ASSET]: 3n } },
          { address: PREPAY, lovelace: 6_000_000n, assets: {}, datum: "beef" },
        ],
      },
    ]),
    { ...config, watchedPrepays: new Set([PREPAY]) },
  );

  assert.deepEqual(
    [...after.prepay.values()].map((o) => o.lovelace).sort((x, y) => (y > x ? 1 : -1)),
    [6_000_000n, 5_000_000n],
    "junk rides, and the validator allows it to",
  );
});

test("a draw spends one prepay output and the change comes back as another", () => {
  const watchedPrepays = new Set([PREPAY]);
  const funding = txid();
  let state = applyBlock(
    { funding: new Map(), prepay: new Map() },
    block(100, 1, [{ id: funding, inputs: [], outputs: [adaOutput(PREPAY, 20_000_000n)] }]),
    { ...config, watchedPrepays },
  );

  const draw = txid();
  state = applyBlock(
    state,
    block(101, 2, [
      {
        id: draw,
        inputs: [outputRef(funding, 0)],
        outputs: [adaOutput(PREPAY, 17_800_000n)],
      },
    ]),
    { ...config, watchedPrepays },
  );

  assert.equal(state.prepay.size, 1, "the spent output is gone and its successor is here");
  assert.equal(state.prepay.get(outputRef(draw, 0))?.lovelace, 17_800_000n);
});

test("prepayHoldings is the same shape and order as holdingsOf", () => {
  const f = new ChainFollower({ ...config, watchedPrepays: new Set([PREPAY]) });
  const a = txid();
  f.roll(
    block(100, 1, [
      {
        id: a,
        inputs: [],
        outputs: [
          adaOutput(PREPAY, 2_000_000n),
          adaOutput(PREPAY, 9_000_000n),
          adaOutput(OTHER, 50_000_000n),
          adaOutput(PREPAY, 4_000_000n),
        ],
      },
    ]),
  );

  assert.deepEqual(
    f.prepayHoldings(PREPAY),
    [9_000_000n, 4_000_000n, 2_000_000n],
    "largest first, and nothing from another address",
  );
  assert.deepEqual(f.prepayHoldings(OTHER), [], "an unwatched address holds nothing here");
});

test("watchPrepay reports whether the scan has been watching", () => {
  const f = new ChainFollower(config);
  assert.equal(f.watchPrepay(PREPAY), false, "first sight: state cannot be trusted yet");
  assert.equal(f.watchPrepay(PREPAY), true, "and after that it can");
  assert.equal(f.watchedCount, 1);
});

test("an address watched after construction is seen by the next block", () => {
  // The whole point of the set being mutable and shared with the config: every
  // prepay address is learned when a miner connects, which is always after the
  // follower was built. A set created inside the follower that `applyBlock`
  // could not see would make the feature silently do nothing.
  const f = new ChainFollower(config);
  f.watchPrepay(PREPAY);

  const a = txid();
  f.roll(block(100, 1, [{ id: a, inputs: [], outputs: [adaOutput(PREPAY, 7_000_000n)] }]));

  assert.deepEqual(f.prepayHoldings(PREPAY), [7_000_000n]);
});

test("setPrepay replaces one address and leaves the others alone", () => {
  const f = new ChainFollower(config);
  f.setPrepay(PREPAY, [{ ref: outputRef(txid(), 0), lovelace: 1_000_000n }]);
  f.setPrepay(OTHER, [{ ref: outputRef(txid(), 0), lovelace: 5_000_000n }]);

  f.setPrepay(PREPAY, [{ ref: outputRef(txid(), 0), lovelace: 30_000_000n }]);

  assert.deepEqual(f.prepayHoldings(PREPAY), [30_000_000n], "a replace, not a merge");
  assert.deepEqual(f.prepayHoldings(OTHER), [5_000_000n], "and scoped to the address given");
});

test("a rollback undoes a prepay balance with everything else", () => {
  const watchedPrepays = new Set([PREPAY]);
  const f = new ChainFollower({ ...config, watchedPrepays });
  const a = txid();
  f.roll(block(100, 1, [{ id: a, inputs: [], outputs: [tipOutput(1)] }]));
  const b = txid();
  f.roll(block(101, 2, [{ id: b, inputs: [], outputs: [adaOutput(PREPAY, 20_000_000n)] }]));

  assert.deepEqual(f.prepayHoldings(PREPAY), [20_000_000n], "funded at slot 101");
  f.rollBackTo({ slot: 100, id: "block100" });
  assert.deepEqual(f.prepayHoldings(PREPAY), [], "and unfunded when that block is undone");
});

test("reconcile carries prepay balances rather than emptying them", () => {
  // `reconcile` replaces the state from an authoritative read of the tip and
  // the wallet. That read says nothing about a prepay, so replacing the map
  // from it would empty every watched address — and an empty balance refuses a
  // miner who funded correctly, with a message naming the right price and
  // nothing to say why. A stale balance only costs a wasted build, because
  // `funderFor` reads authoritatively per block. So this keeps what it cannot
  // verify.
  const f = new ChainFollower({ ...config, watchedPrepays: new Set([PREPAY]) });
  const a = txid();
  f.roll(block(100, 1, [{ id: a, inputs: [], outputs: [adaOutput(PREPAY, 12_000_000n)] }]));

  f.reconcile({
    tip: {
      ref: outputRef(txid(), 0),
      lovelace: 2_000_000n,
      state: { blockNumber: 4 },
      point: { slot: 200, id: "newer" },
    },
    funding: new Map(),
    point: { slot: 200, id: "newer" },
    height: 2,
  });

  assert.deepEqual(f.prepayHoldings(PREPAY), [12_000_000n], "still known after a reconcile");
});
