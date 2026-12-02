/**
 * The automatic catch-up: where it starts, what it fills, and what it refuses.
 *
 * No chain and no websocket. The stream is scripted, which is the only way to
 * exercise the cases that matter — a rollback mid-walk, a kill mid-walk, a
 * conflicting row, a chain with no recorded start — deterministically rather
 * than by waiting for one to happen on Preview.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { catchUp, planCatchUp, type StreamReader } from "../src/blocks/catchup.js";
import { BlockLog } from "../src/blocks/log.js";
import { assetKey } from "../src/blocks/derive.js";
import type { BlockRow } from "../src/blocks/row.js";
import type { FollowerConfig } from "../src/chain/follower.js";
import type { OgmiosBlock } from "../src/chain/ogmios.js";
import type { State } from "../src/chain/plutus.js";
import { blockRedeemer } from "../src/chain/plutus.js";
import { buildCoinbase, merkleRoot } from "../src/what/coinbase.js";
import { fromHex, toHex } from "../src/what/hash.js";
import { headerHash, serialiseHeader } from "../src/what/header.js";
import { TOKEN_NAME } from "../src/what/parameters.js";

const POLICY = "b8a9038d0202eb43ee69d394a0cfd9e85a7fe924ed9cd2e52aa98d5f";
const SCRIPT = "addr_test1wscript";
const WALLET = "addr_test1vwallet";
const WHAT = assetKey(POLICY, TOKEN_NAME);
const TIP_ASSET = assetKey(POLICY, "tip");
const T0 = 1n << 208n;

function dir(): string {
  return mkdtempSync(join(tmpdir(), "what-catchup-"));
}

/**
 * The follower config a WHAT chain uses, with the datum encoded as this test's
 * own JSON rather than as Plutus CBOR — the decoding is `plutus.ts`'s business
 * and is tested there. What matters here is the walking.
 */
const config: FollowerConfig<State> = {
  scriptAddress: SCRIPT,
  tipAsset: TIP_ASSET,
  walletAddress: WALLET,
  parseTipDatum: (hex) => {
    const raw = JSON.parse(Buffer.from(hex, "hex").toString("utf8")) as {
      blockNumber: number;
      currentHash: string;
      currentTime: number;
      baseTarget: string;
    };
    return {
      blockNumber: raw.blockNumber,
      currentHash: fromHex(raw.currentHash),
      currentTime: raw.currentTime,
      baseTarget: BigInt(raw.baseTarget),
    };
  },
  whatHeightOf: (s) => s.blockNumber,
};

/** A WHAT block as one Cardano block carrying one transaction. */
function cardanoBlock(
  height: number,
  options: { slot?: number; id?: string; txid?: string } = {},
): OgmiosBlock {
  const coinbase = buildCoinbase({
    height,
    address: fromHex("00".repeat(29)),
    datum: fromHex("92".repeat(32)),
    extranonce: fromHex("0badc0de"),
  });
  const header = serialiseHeader({
    version: 1,
    prevHash: fromHex("11".repeat(32)),
    merkleRoot: merkleRoot(coinbase),
    time: 1_761_000_000 + height * 600,
    target: T0,
    nonce: 1_000 + height,
  });
  const datum = Buffer.from(
    JSON.stringify({
      blockNumber: height,
      currentHash: toHex(headerHash(header)),
      currentTime: 1_761_000_000_000 + height * 600_000,
      baseTarget: T0.toString(),
    }),
    "utf8",
  ).toString("hex");

  const slot = options.slot ?? 1_000 + height * 20;
  return {
    type: "praos",
    id: options.id ?? String(height).padStart(64, "d"),
    slot,
    height: 500 + height,
    transactions: [
      {
        id: options.txid ?? String(height).padStart(64, "a"),
        inputs: [{ transaction: { id: String(height - 1).padStart(64, "a") }, index: 0 }],
        // The work, where it really lives: the spend redeemer. Shaped as
        // Ogmios v7.0.0 sends it — an array, with the purpose and index in
        // `validator` rather than in a composite key.
        redeemers: [
          {
            redeemer: String(blockRedeemer(header, coinbase).toCbor()),
            executionUnits: { memory: 1_000, cpu: 2_000 },
            validator: { purpose: "spend", index: 0 },
          },
        ],
        outputs: [
          {
            address: SCRIPT,
            value: { ada: { lovelace: 1_200_000 }, [POLICY]: { [TIP_ASSET.split(".")[1]!]: 1 } },
            datum,
          },
          {
            address: "addr_test1vminer",
            value: { ada: { lovelace: 1_300_000 }, [POLICY]: { [WHAT.split(".")[1]!]: 5_000_000_000 } },
          },
        ],
      },
    ],
  } as unknown as OgmiosBlock;
}

/** A chain-sync stream that answers from a script. */
class Stream implements StreamReader {
  intersected?: Array<{ slot: number; id: string }>;
  private at = 0;

  constructor(
    private readonly steps: Array<
      | { direction: "forward"; block: OgmiosBlock }
      | { direction: "backward"; point: { slot: number; id: string } | "origin" }
    >,
    private readonly intersection: { slot: number; id: string } | "origin" = "origin",
  ) {}

  async findIntersection(points: Array<{ slot: number; id: string }>) {
    this.intersected = points;
    return {
      intersection: points.length === 0 ? ("origin" as const) : this.intersection,
      tip: "origin" as const,
    };
  }

  async nextBlock() {
    const step = this.steps[this.at++];
    if (!step) throw new Error("the test stream ran out of steps");
    return { ...step, tip: "origin" as const } as Awaited<ReturnType<StreamReader["nextBlock"]>>;
  }
}

const forward = (heights: number[]) =>
  heights.map((h) => ({ direction: "forward" as const, block: cardanoBlock(h) }));

type Step =
  | { direction: "forward"; block: OgmiosBlock }
  | { direction: "backward"; point: { slot: number; id: string } | "origin" };

/**
 * Run a walk from a point, with the **handshake** a real node sends.
 *
 * Ogmios answers the first `nextBlock` after an intersection with a rollback
 * to that very point. Leaving it out of the double is what let a bug through
 * that stopped every catch-up on its first frame — see the test below — so it
 * is prepended here rather than left to each case to remember.
 */
async function run(target: BlockLog, steps: Step[], toSlot: number, chunk?: number) {
  const stream = new Stream(
    [{ direction: "backward" as const, point: { slot: 1, id: "x" } }, ...steps],
    { slot: 1, id: "x" },
  );
  const result = await catchUp({
    provider: stream,
    config,
    target,
    whatAsset: WHAT,
    from: { slot: 1, id: "x" },
    toSlot,
    ...(chunk === undefined ? {} : { chunk }),
  });
  return { result, stream };
}

// ------------------------------------------------------------------ planning

test("a log that is level with the chain has nothing to catch up", () => {
  const log = new BlockLog({ path: join(dir(), "b.ndjson") });
  log.record(rowFor(0));
  log.record(rowFor(1));
  assert.equal(planCatchUp({ log, tipHeight: 1 }), undefined);
});

test("a restart that spanned blocks resumes from the log's own last row", () => {
  // The case that used to need a person: the process was down for 102 and 103,
  // and the follower restarts at the chain's tip. The row at 101 carries the
  // point of the Cardano block it was in, so that is where the stream picks up.
  const log = new BlockLog({ path: join(dir(), "b.ndjson") });
  log.record(rowFor(100));
  log.record(rowFor(101));

  const plan = planCatchUp({ log, tipHeight: 104 });
  assert.ok(plan);
  assert.equal(plan.lowestMissing, 102);
  assert.deepEqual(plan.from, { slot: 1_000 + 101 * 20, id: String(101).padStart(64, "d") });
  assert.match(plan.reason, /from the log's own row/);
});

test("a hole in the middle is found and resumed from, not just the top", () => {
  const log = new BlockLog({ path: join(dir(), "b.ndjson") });
  log.record(rowFor(10));
  log.record(rowFor(11));
  log.record(rowFor(20)); // a gap: 12 to 19 are missing
  log.record(rowFor(21));

  const plan = planCatchUp({ log, tipHeight: 21 });
  assert.ok(plan, "a log level with the tip can still have a hole beneath it");
  assert.equal(plan.lowestMissing, 12);
  assert.deepEqual(plan.from, { slot: 1_000 + 11 * 20, id: String(11).padStart(64, "d") });
});

test("a first start on an existing chain uses the chain's recorded start point", () => {
  const log = new BlockLog({ path: join(dir(), "b.ndjson") });
  const plan = planCatchUp({
    log,
    tipHeight: 261,
    startPoint: { slot: 92_345_678, id: "ff".repeat(32) },
  });
  assert.ok(plan);
  assert.equal(plan.lowestMissing, 0, "an empty log is missing everything, from genesis");
  assert.deepEqual(plan.from, { slot: 92_345_678, id: "ff".repeat(32) });
  assert.match(plan.reason, /artifacts/);
});

test("history below the first row is refused rather than swept by accident", () => {
  // A log that starts mid-chain, on a chain with no recorded start point.
  // Sweeping a years-old network from origin is correct and could cost hours,
  // so it has to be asked for.
  const log = new BlockLog({ path: join(dir(), "b.ndjson") });
  log.record(rowFor(200));
  log.record(rowFor(201));

  assert.equal(planCatchUp({ log, tipHeight: 201 }), undefined);

  const asked = planCatchUp({ log, tipHeight: 201, fromOrigin: true });
  assert.ok(asked);
  assert.equal(asked.from, "origin");

  // An explicit point wins over everything, including a usable resume point.
  const explicit = planCatchUp({
    log,
    tipHeight: 300,
    explicit: { slot: 7, id: "aa".repeat(32) },
  });
  assert.deepEqual(explicit?.from, { slot: 7, id: "aa".repeat(32) });
});

test("a row written before block ids existed cannot resume, and says so", () => {
  const log = new BlockLog({ path: join(dir(), "b.ndjson") });
  log.record({ ...rowFor(50), blockId: null });
  // No resume point, no start point: nothing to go on, and it does not invent
  // a point out of the slot alone — half a point intersects nothing.
  assert.equal(planCatchUp({ log, tipHeight: 51 }), undefined);
  const withStart = planCatchUp({
    log,
    tipHeight: 51,
    startPoint: { slot: 1, id: "bb".repeat(32) },
  });
  assert.match(withStart!.reason, /artifacts/);
});

// -------------------------------------------------------------------- walking

test("the walk records every block it reads, with the work from the redeemer", async () => {
  const path = join(dir(), "b.ndjson");
  const log = new BlockLog({ path });
  const { result } = await run(log, forward([0, 1, 2, 3]), 1_060);

  assert.equal(result.found, 4);
  assert.equal(result.added, 4);
  assert.equal(log.summary().blocks, 4);
  assert.equal(log.complete, true, "from genesis, no holes");

  // The bytes came off the redeemer and were kept only because the header
  // hashed to the tip the datum claimed.
  const row = log.at(2)!;
  assert.ok(row.header, "the header was recovered from the transaction");
  assert.equal(toHex(headerHash(fromHex(row.header!))), row.hash);
  assert.equal(row.nonce, 1_002);
  assert.equal(row.winner, "addr_test1vminer");
  assert.equal(row.reward, "5000000000");
  // Intervals come from the attested times, and the first block has none.
  assert.equal(log.at(0)!.interval, null);
  assert.equal(row.interval, 600_000);
  // And the row is a point: this is what a later restart resumes from.
  assert.equal(row.blockId, String(2).padStart(64, "d"));
});

test("the intersection handshake is not mistaken for a reorg", async () => {
  // The first answer after `findIntersection` is a rollback to the point we
  // asked for: the stream agreeing, not the chain reorganising. There is
  // nothing to undo at that moment, and a fresh walk has no history — so
  // asking the follower to roll back to a point it never left reports failure.
  //
  // Treating that as "past the walk's history" stopped every catch-up dead on
  // its first frame, which is how it reached the Preview collector on
  // 2026-10-31: `added 0 row(s) from 0 cardano block(s)`. The scripted streams
  // had not sent the handshake, which is the thing a test double most easily
  // leaves out.
  const log = new BlockLog({ path: join(dir(), "b.ndjson") });
  const stream = new Stream(
    [
      { direction: "backward" as const, point: { slot: 1, id: "x" } },
      ...forward([0, 1, 2]),
    ],
    { slot: 1, id: "x" },
  );

  const result = await catchUp({
    provider: stream,
    config,
    target: log,
    whatAsset: WHAT,
    from: { slot: 1, id: "x" },
    toSlot: 1_040,
  });

  assert.equal(result.stoppedEarly, undefined, "the walk ran rather than stopping at once");
  assert.equal(result.added, 3);
  assert.equal(log.summary().height, 2);
  log.close();
});

test("a rollback mid-walk drops the staged rows it invalidated", async () => {
  const log = new BlockLog({ path: join(dir(), "b.ndjson") });
  const steps = [
    ...forward([0, 1, 2]),
    // Cardano reorganises: blocks after slot 1020 (height 1) never happened.
    { direction: "backward" as const, point: { slot: 1_020, id: String(1).padStart(64, "d") } },
    // And 2 comes back differently, in a later slot.
    {
      direction: "forward" as const,
      block: cardanoBlock(2, { slot: 1_045, id: "ee".repeat(32), txid: "f".repeat(64) }),
    },
  ];
  const { result } = await run(log, steps, 1_045, 100);

  // Two: the intersection handshake, and the reorg. They are counted the same
  // because they arrive as the same frame — what differs is whether anything
  // has been applied yet for it to undo.
  assert.equal(result.rollbacks, 2);
  assert.equal(log.summary().blocks, 3, "0, 1 and the replacement 2");
  assert.equal(log.at(2)!.slot, 1_045, "the row that survived is the one from after the rollback");
});

test("progress is persisted in chunks, so a kill costs one chunk and not the walk", async () => {
  const path = join(dir(), "b.ndjson");
  const log = new BlockLog({ path });

  // Three rows, merged two at a time, and then the stream dies.
  const steps = [...forward([0, 1, 2]), ...forward([3])];
  const stream = new Stream(
    [
      ...steps.slice(0, 3),
      // A dead link, not a quiet chain: this throws rather than timing out.
    ],
    { slot: 1, id: "x" },
  );
  await assert.rejects(
    catchUp({
      provider: stream,
      config,
      target: log,
      whatAsset: WHAT,
      from: "origin",
      toSlot: 99_999,
      chunk: 2,
    }),
    /ran out of steps/,
  );

  // The first chunk is on disk. Nothing was lost to the failure, and nothing
  // has to be remembered: the log is the memory.
  log.close();
  const reopened = new BlockLog({ path });
  assert.equal(reopened.summary().blocks, 2);
  assert.equal(reopened.summary().height, 1);

  // And the next startup picks up exactly where it stopped.
  const plan = planCatchUp({ log: reopened, tipHeight: 3 });
  assert.equal(plan?.lowestMissing, 2);
  assert.deepEqual(plan?.from, { slot: 1_000 + 20, id: String(1).padStart(64, "d") });
});

test("a catch-up fills a hole without disturbing what the live stream recorded", async () => {
  // The hazard this is built around: the live stream holds recent blocks, and
  // the catch-up produces older ones. Through `record` the first old row would
  // read as a rollback and truncate the recent ones.
  const path = join(dir(), "b.ndjson");
  const log = new BlockLog({ path });
  log.record(rowFor(3));
  log.record(rowFor(4));
  assert.equal(log.summary().blocks, 2);

  const { result } = await run(log, forward([0, 1, 2]), 1_040, 2);

  assert.equal(result.added, 3);
  assert.equal(log.summary().blocks, 5, "the live rows are still there");
  assert.deepEqual(
    log.range(0, 10).map((r) => r.height),
    [0, 1, 2, 3, 4],
  );
  assert.equal(log.complete, true, "and the hole is closed");
});

test("a height already held is not overwritten by a catch-up", async () => {
  // Both reads come from chain-sync, so a disagreement means the chain
  // reorganised between them — and the live stream is the half still running
  // and still able to correct itself.
  const path = join(dir(), "b.ndjson");
  const log = new BlockLog({ path });
  const live = { ...rowFor(2), hash: "cc".repeat(32) };
  log.record(rowFor(0));
  log.record(rowFor(1));
  log.record(live);

  const { result } = await run(log, forward([2]), 1_040);

  assert.equal(result.conflicts, 1);
  assert.equal(result.added, 0);
  assert.equal(log.at(2)!.hash, "cc".repeat(32), "the held row won");
});

test("a start point that is not on this chain is an error, not a silent sweep", async () => {
  const log = new BlockLog({ path: join(dir(), "b.ndjson") });
  // The stream reports no intersection for the point it was given.
  const stream = new Stream(forward([0]), "origin");
  await assert.rejects(
    catchUp({
      provider: stream,
      config,
      target: log,
      whatAsset: WHAT,
      from: { slot: 42, id: "no".repeat(32) },
      toSlot: 1_000,
    }),
    /not on this chain/,
  );
  assert.equal(log.summary().blocks, 0);
});

/** A row at a height, as the walk would produce it. */
function rowFor(height: number): BlockRow {
  return {
    height,
    hash: String(height % 10).repeat(64),
    time: 1_761_000_000_000 + height * 600_000,
    baseTarget: T0.toString(),
    txid: String(height).padStart(64, "a"),
    slot: 1_000 + height * 20,
    blockId: String(height).padStart(64, "d"),
    ref: `${String(height).padStart(64, "a")}#0`,
    interval: height === 0 ? null : 600_000,
    winner: "addr_test1vminer",
    reward: "5000000000",
    lovelace: "1300000",
    header: null,
    coinbase: null,
    nonce: null,
    committedTarget: null,
    extranonce: null,
  };
}
