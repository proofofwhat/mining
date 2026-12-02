/**
 * The block log and the rows in it.
 *
 * No chain and no link: the derivation, the checks, the aggregates and the
 * file. These are the parts that can be quietly wrong — an interval measured
 * across a hole, a lifetime average over a window, a rollback that leaves rows
 * describing a chain Cardano has abandoned — so they are tested without
 * anything else in the way.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BlockLog } from "../src/blocks/log.js";
import { buildRow, isRow, summarise, type BlockRow } from "../src/blocks/row.js";
import { findBlockRedeemer, blockRedeemer } from "../src/chain/plutus.js";
import { blockFromOgmios } from "../src/chain/follow-ogmios.js";
import { Core } from "@blaze-cardano/sdk";
import { buildCoinbase, merkleRoot } from "../src/what/coinbase.js";
import { fromHex, toHex } from "../src/what/hash.js";
import { headerHash, serialiseHeader } from "../src/what/header.js";

const POLICY = "b8a9038d0202eb43ee69d394a0cfd9e85a7fe924ed9cd2e52aa98d5f";
const WHAT = `${POLICY}.57484154`;

function dir(): string {
  return mkdtempSync(join(tmpdir(), "what-blocks-"));
}

/** A block's real bytes: coinbase, header committing it, and its hash. */
function bytesAt(height: number, nonce = 7) {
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
    time: 1_761_000_000,
    target: 1n << 230n,
    nonce,
  });
  return { coinbase, header, hash: headerHash(header) };
}

function rowAt(height: number, time: number, options: { hash?: Uint8Array; previousTime?: number } = {}): BlockRow {
  const { coinbase, header, hash } = bytesAt(height);
  return buildRow({
    state: {
      blockNumber: height,
      currentHash: options.hash ?? hash,
      currentTime: time,
      baseTarget: 1n << 208n,
    },
    txid: String(height).padStart(64, "a"),
    slot: 1000 + height,
    ref: `${String(height).padStart(64, "a")}#0`,
    outputs: [
      { address: "addr_test1vwinner", lovelace: 1_300_000n, assets: { [WHAT]: 5_000_000_000n } },
    ],
    whatAsset: WHAT,
    ...(options.previousTime === undefined ? {} : { previousTime: options.previousTime }),
    block: { header, coinbase },
    parsed: { nonce: 7, target: 1n << 230n, extranonce: fromHex("0badc0de") },
  });
}

// ------------------------------------------------------------------ the row

test("the row finds the winner in the outputs, because exactly one can hold WHAT", () => {
  const row = buildRow({
    state: { blockNumber: 5, currentHash: fromHex("ab".repeat(32)), currentTime: 1_000, baseTarget: 9n },
    txid: "f".repeat(64),
    slot: 10,
    ref: `${"f".repeat(64)}#0`,
    outputs: [
      // The fee change, and the tip carrying the state thread: neither holds WHAT.
      { address: "addr_test1vchange", lovelace: 9_000_000n },
      { address: "addr_test1wscript", lovelace: 1_200_000n, assets: { [`${POLICY}.746970`]: 1n } },
      { address: "addr_test1vminer", lovelace: 1_310_000n, assets: { [WHAT]: 5_000_000_000n } },
    ],
    whatAsset: WHAT,
  });

  assert.equal(row.winner, "addr_test1vminer");
  assert.equal(row.reward, "5000000000");
  assert.equal(row.lovelace, "1310000");
  // Nothing was known about the block before it, so the interval is unknown
  // rather than zero — and the bytes are absent rather than invented.
  assert.equal(row.interval, null);
  assert.equal(row.header, null);
  assert.equal(row.nonce, null);
});

test("a block that paid nobody is recorded as paying nobody", () => {
  const row = buildRow({
    state: { blockNumber: 0, currentHash: fromHex("ab".repeat(32)), currentTime: 1_000, baseTarget: 9n },
    txid: "f".repeat(64),
    slot: 10,
    ref: `${"f".repeat(64)}#0`,
    outputs: [{ address: "addr_test1wscript", lovelace: 1_200_000n, assets: { [`${POLICY}.746970`]: 1n } }],
    whatAsset: WHAT,
  });
  assert.equal(row.winner, null);
  assert.equal(row.reward, null);
});

test("a row that arrived from anywhere is checked before it is believed", () => {
  const row = rowAt(9, 1_761_000_000_000);
  assert.ok(isRow(row));
  assert.ok(isRow(JSON.parse(JSON.stringify(row))), "a round trip through JSON is still a row");

  assert.ok(!isRow({ ...row, hash: "abc" }), "a short hash is not a hash");
  assert.ok(!isRow({ ...row, baseTarget: 123 }), "a 256-bit integer must be a decimal string");
  assert.ok(!isRow({ ...row, height: -1 }));
  assert.ok(!isRow({ ...row, header: "zz" }), "bytes must be hex");
  assert.ok(!isRow(null));
  assert.ok(isRow({ ...row, header: null, coinbase: null, nonce: null }), "nulls are allowed");

  // A row written by an older build has no `blockId` key at all. Rejecting it
  // would empty a log on the first start after an upgrade, which looks exactly
  // like a chain with no history — so absence is accepted, and it simply
  // cannot be resumed from.
  const old: Record<string, unknown> = { ...row };
  delete old.blockId;
  assert.ok(isRow(old), "a row from before block ids is still a row");
  assert.ok(!isRow({ ...row, blockId: 7 }), "but it must be a string if it is there");
});

test("a log written by an older build survives the upgrade intact", () => {
  const path = join(dir(), "blocks.ndjson");
  const legacy = [0, 1, 2].map((h) => {
    const row: Record<string, unknown> = { ...rowAt(h, 1_000 + h * 600_000) };
    delete row.blockId;
    return JSON.stringify(row);
  });
  writeFileSync(path, legacy.join("\n") + "\n");

  const log = new BlockLog({ path });
  assert.equal(log.summary().blocks, 3, "every row still loads");
  assert.equal(log.complete, true);
  // It cannot be resumed from — the point's other half was never recorded —
  // and that is a reason to fall back, never to discard history.
  assert.equal(log.resumePointBelow(3), undefined);
  log.close();
});

// ----------------------------------------------------------- the aggregates

test("the averages are refused when the log cannot support them", () => {
  const rows = [
    rowAt(100, 1_761_000_000_000),
    rowAt(101, 1_761_000_600_000),
    rowAt(102, 1_761_001_800_000),
  ];

  // A window out of the middle of a chain: the recent mean is real, the
  // lifetime one is not available and must not be guessed at.
  const window = summarise(rows);
  assert.equal(window.meanRecent, (1_761_001_800_000 - 1_761_000_000_000) / 2);
  assert.equal(window.window, 2);
  assert.equal(window.complete, false);
  assert.equal(window.meanSinceGenesis, null);

  // The same rows, declared to be the whole chain from genesis: now the
  // lifetime figure exists, and it is the span over the height difference.
  const whole = summarise(rows, { complete: true, first: { height: 0, time: 1_760_000_000_000 } });
  assert.equal(whole.meanSinceGenesis, (1_761_001_800_000 - 1_760_000_000_000) / 102);

  assert.equal(summarise([]).meanRecent, null);
  assert.equal(summarise([rowAt(1, 5)]).meanRecent, null, "one block is no intervals");
});

test("the recent mean is divided by blocks that happened, not rows that were kept", () => {
  // What a restart leaves: the collector was down for heights 101 to 103, and
  // the follower starts again from the chain's tip, so the log jumps.
  const rows = [rowAt(100, 1_761_000_000_000), rowAt(104, 1_761_002_400_000)];

  // Four blocks over forty minutes is ten minutes a block. Counting rows
  // instead would step over one row and report forty.
  const s = summarise(rows);
  assert.equal(s.window, 4, "the span is in blocks, not in rows");
  assert.equal(s.meanRecent, 600_000);
  assert.equal(s.complete, false, "and the hole is still a hole");
});

// -------------------------------------------------------------------- the log

test("the log appends, reloads and reports what it holds", () => {
  const path = join(dir(), "blocks.ndjson");
  const log = new BlockLog({ path });
  assert.equal(log.summary().blocks, 0);
  assert.equal(log.last(), undefined);

  assert.equal(log.record(rowAt(0, 1_000)), "appended");
  assert.equal(log.record(rowAt(1, 601_000, { previousTime: 1_000 })), "appended");
  assert.equal(log.last()?.height, 1);
  assert.equal(log.complete, true, "from genesis with no holes");

  // One line per row, and a reopened log sees exactly what was written.
  assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 2);
  log.close();
  const again = new BlockLog({ path });
  assert.equal(again.summary().blocks, 2);
  assert.equal(again.summary().meanRecent, 600_000);
  assert.equal(again.at(1)?.height, 1);
  assert.equal(again.complete, true);
});

test("the same block twice is ignored, which is what makes recording idempotent", () => {
  // The collector may learn of one block from the stream, from a poll, and
  // from its own submission. All three must leave one row.
  const log = new BlockLog({ path: join(dir(), "blocks.ndjson") });
  const row = rowAt(5, 1_000);
  assert.equal(log.record(row), "appended");
  assert.equal(log.record(row), "duplicate");
  assert.equal(log.record({ ...row }), "duplicate");
  assert.equal(log.summary().blocks, 1);
});

test("a hole is recorded as a hole, and stops the log claiming to be whole", () => {
  const log = new BlockLog({ path: join(dir(), "blocks.ndjson") });
  assert.equal(log.record(rowAt(0, 1_000)), "appended");
  assert.equal(log.record(rowAt(4, 3_000)), "gap");
  assert.equal(log.complete, false);
  assert.equal(log.summary().meanSinceGenesis, null, "a lifetime mean over a hole is a wrong number");

  // And the hole survives a reload: it is a property of the file, not of the
  // session that happened to notice it.
  log.close();
  assert.equal(new BlockLog({ path: log.path }).complete, false);
});

test("a rollback drops the rows that described the abandoned chain", () => {
  const path = join(dir(), "blocks.ndjson");
  const log = new BlockLog({ path });
  log.record(rowAt(0, 1_000));
  log.record(rowAt(1, 601_000, { previousTime: 1_000 }));
  log.record(rowAt(2, 1_201_000, { previousTime: 601_000 }));
  assert.equal(log.summary().blocks, 3);

  // Height 1 comes back with a different hash: Cardano reorganised under it,
  // and heights 1 and 2 as recorded never happened.
  const replacement = rowAt(1, 605_000, { hash: fromHex("cd".repeat(32)), previousTime: 1_000 });
  assert.equal(log.record(replacement), "replaced");
  assert.equal(log.summary().blocks, 2);
  assert.equal(log.last()?.hash, toHex(fromHex("cd".repeat(32))));
  assert.equal(log.at(2), undefined, "the row above the rollback is gone");

  // On disk too, or a reload would resurrect it.
  log.close();
  const reloaded = new BlockLog({ path });
  assert.equal(reloaded.summary().blocks, 2);
  assert.equal(reloaded.at(2), undefined);
  assert.equal(reloaded.complete, true, "0 and 1 with no hole");
});

test("an unreadable line costs that line and not the log", () => {
  // What an unclean shutdown leaves: a half-written last line.
  const path = join(dir(), "blocks.ndjson");
  const good = JSON.stringify(rowAt(0, 1_000));
  writeFileSync(path, `${good}\n{"height":1,"hash":`);
  const log = new BlockLog({ path });
  assert.equal(log.summary().blocks, 1);
  assert.equal(log.last()?.height, 0);
});

test("a rebuild refuses to run over a log that already holds history", () => {
  const path = join(dir(), "blocks.ndjson");
  const log = new BlockLog({ path });
  log.record(rowAt(0, 1_000));
  assert.throws(() => log.rewrite([rowAt(0, 1_000)]), /already holds 1 row/);

  // Forced, it replaces the file whole.
  log.rewrite([rowAt(0, 1_000), rowAt(1, 601_000, { previousTime: 1_000 })], true);
  assert.equal(log.summary().blocks, 2);
  log.close();
  assert.equal(new BlockLog({ path }).summary().blocks, 2);
  assert.ok(!existsSync(`${path}.rewriting`), "the temporary file is renamed, not left behind");
});

test("a read-only log refuses to write", () => {
  const log = new BlockLog({ path: join(dir(), "blocks.ndjson"), readOnly: true });
  assert.equal(log.record(rowAt(0, 1_000)), "refused");
  assert.throws(() => log.rewrite([]), /read-only/);
});

test("merging rows that are all newer appends them, and agrees with the slow path", () => {
  // The fast path exists for scale: a row is about 1.1 KB, so the general
  // merge — which reads the whole file and writes it back — would read a
  // year's 57 MB once per chunk during a rebuild. What must not differ is the
  // result, so both paths are run over the same rows and compared.
  const fast = new BlockLog({ path: join(dir(), "fast.ndjson") });
  const slow = new BlockLog({ path: join(dir(), "slow.ndjson") });

  // Ascending and above everything held: the append path.
  fast.merge([rowAt(0, 1_000), rowAt(1, 601_000)]);
  fast.merge([rowAt(2, 1_201_000), rowAt(3, 1_801_000)]);

  // The same rows, but arriving in an order that forces the rewrite.
  slow.merge([rowAt(2, 1_201_000), rowAt(3, 1_801_000)]);
  slow.merge([rowAt(0, 1_000), rowAt(1, 601_000)]);

  assert.deepEqual(
    fast.range(0, 9).map((r) => r.height),
    slow.range(0, 9).map((r) => r.height),
  );
  assert.equal(fast.summary().blocks, slow.summary().blocks);
  assert.equal(fast.complete, slow.complete);
  assert.equal(fast.complete, true);

  // A hole still counts as a hole when the rows arrive by the fast path.
  const holey = new BlockLog({ path: join(dir(), "holey.ndjson") });
  holey.merge([rowAt(0, 1_000)]);
  holey.merge([rowAt(5, 5_000)]);
  assert.equal(holey.complete, false);
  assert.deepEqual(holey.gaps(), [{ from: 1, to: 4 }]);

  fast.close();
  slow.close();
  holey.close();
});

test("a second writer is refused, and a reader is not", () => {
  // The damage two writers do is quiet: a merge reads the whole file and
  // writes it back, so the first writer's rows vanish into a file that never
  // held them, and nothing about the result looks wrong. The usual way to get
  // there is a replay against a log a collector is already extending.
  const path = join(dir(), "blocks.ndjson");
  const held = new BlockLog({ path });
  held.record(rowAt(0, 1_000));

  assert.throws(() => new BlockLog({ path }), /already open for writing in this process/);
  // Reading one while a node runs is the only time anyone wants to.
  const reader = new BlockLog({ path, readOnly: true });
  assert.equal(reader.summary().blocks, 1);

  // Released, another writer may have it. That is what a restart looks like.
  held.close();
  const next = new BlockLog({ path });
  assert.equal(next.summary().blocks, 1);
  assert.equal(next.record(rowAt(1, 601_000, { previousTime: 1_000 })), "appended");
  next.close();
});

test("a lock left by a dead process is taken over, not obeyed", () => {
  // A killed collector leaves its pid file behind. Refusing to open would mean
  // a node that will not start until someone deletes a file, which is the
  // opposite of unattended.
  const path = join(dir(), "blocks.ndjson");
  const lines: string[] = [];
  writeFileSync(`${path}.lock`, "999999\n");
  const log = new BlockLog({ path, log: (line) => lines.push(line) });
  assert.ok(
    lines.some((l) => /stale lock from pid 999999/.test(l)),
    "and it says so, because whatever that process was writing went with it",
  );
  assert.equal(log.record(rowAt(0, 1_000)), "appended");
  log.close();
  assert.ok(!existsSync(`${path}.lock`), "closing gives the lock up");
});

test("the tail is bounded, and older rows still answer from disk", () => {
  const path = join(dir(), "blocks.ndjson");
  const log = new BlockLog({ path, tail: 3 });
  for (let h = 0; h < 10; h++) log.record(rowAt(h, 1_000 + h * 600_000));

  assert.equal(log.summary().blocks, 10, "the count is the file's, not the tail's");
  assert.equal(log.range(7, 9).length, 3);
  // Outside the tail: the answer comes off disk rather than being absent.
  assert.equal(log.at(1)?.height, 1);
  assert.equal(log.range(0, 2).map((r) => r.height).join(","), "0,1,2");
});

// ------------------------------------------------- reading the work back off chain

test("a redeemer in the shape Ogmios v7 sends is found", () => {
  // Pinned against the deployed version's schema: `redeemers` is an array of
  // `{redeemer, executionUnits, validator:{purpose,index}}`, where `redeemer`
  // is `RedeemerData` — "Plutus data, CBOR-serialised", base16. Ogmios v7.0.0,
  // docs/static/cardano.json at that tag.
  //
  // This is the one assumption in the block log that could only be checked
  // against a real chain, and getting it wrong fails silently: every row would
  // record a winner and no work. So the wire shape is pinned here, where a
  // change to it fails a test rather than quietly emptying the evidence.
  const { header, coinbase, hash } = bytesAt(77, 1234);
  const block = blockFromOgmios({
    type: "praos",
    id: "ab".repeat(32),
    slot: 42,
    height: 7,
    transactions: [
      {
        id: "cd".repeat(32),
        inputs: [{ transaction: { id: "ef".repeat(32) }, index: 0 }],
        redeemers: [
          {
            redeemer: String(blockRedeemer(header, coinbase).toCbor()),
            executionUnits: { memory: 1_000, cpu: 2_000 },
            validator: { purpose: "spend", index: 0 },
          },
        ],
        outputs: [],
      },
    ],
  } as never);

  const candidates = block.transactions[0]!.redeemers;
  assert.ok(candidates, "the sweep found the redeemer inside the array");
  const found = findBlockRedeemer(candidates, hash);
  assert.ok(found, "and it is the block, because its header hashes to the tip");
  assert.equal(toHex(found.header), toHex(header));
  assert.equal(toHex(found.coinbase), toHex(coinbase));

  // Nothing else on the transaction is mistaken for a redeemer: the execution
  // units are numbers and the purpose is not hex.
  assert.equal(candidates.length, 1);
});

test("the block's bytes are found by checking, not by labelling", () => {
  // The header and coinbase live in a redeemer. Which key it arrives under is
  // a wire-format detail, so the candidates are tried and the one whose header
  // hashes to the tip is kept. Nothing else can pass that.
  const { header, coinbase, hash } = bytesAt(42, 99);
  const encoded = blockRedeemer(header, coinbase).toCbor();
  const decoy = blockRedeemer(bytesAt(41).header, bytesAt(41).coinbase).toCbor();

  const found = findBlockRedeemer([String(decoy), "not hex at all", String(encoded)], hash);
  assert.ok(found);
  assert.equal(toHex(found.header), toHex(header));
  assert.equal(toHex(found.coinbase), toHex(coinbase));

  // A transaction with nothing that hashes to this tip yields nothing, rather
  // than the first thing that happened to decode.
  assert.equal(findBlockRedeemer([String(decoy)], hash), undefined);
  assert.equal(findBlockRedeemer(undefined, hash), undefined);
  assert.equal(findBlockRedeemer(["deadbeef"], hash), undefined);
});

// ------------------------------------------------- correcting what was carried

test("a replaced cardano block is corrected, and the block itself is not", () => {
  // Preview held six rows naming a Cardano block that lost a slot battle after
  // the follower had recorded what it watched. Same transaction, same slot,
  // different block id — and since `blockId` with `slot` is a chain-sync
  // resume point, those rows named points that are not on the chain.
  const path = join(dir(), "blocks.ndjson");
  const log = new BlockLog({ path });
  const first = rowAt(100, 1_761_000_000_000);
  const second = rowAt(101, 1_761_000_600_000, { previousTime: 1_761_000_000_000 });
  first.blockId = "theblockthefollowerwatched".padEnd(64, "0");
  log.merge([first, second]);

  // The same block, carried by the Cardano block the chain kept.
  const settled = rowAt(100, 1_761_000_000_000);
  settled.blockId = "theblockthechainkept".padEnd(64, "1");

  const result = log.correct([settled]);
  assert.equal(result.corrected, 1);
  assert.equal(result.refused, 0);
  assert.equal(result.changes.length, 1);
  assert.match(result.changes[0]!, /height 100: blockId/);

  const reread = new BlockLog({ path: path, readOnly: true });
  const held = reread.all().find((r) => r.height === 100)!;
  assert.equal(held.blockId, settled.blockId, "the resume point now names the chain's block");
  assert.equal(held.hash, first.hash, "and the block itself is untouched");
  assert.equal(held.header, first.header);
  reread.close();
  log.close();
});

test("a different block at the same height is refused, not corrected", () => {
  // The guard that makes the above safe: a correction may move where a block
  // was carried, never what it is. A row whose hash disagrees is a conflict,
  // and `merge` already refuses it — so this must too, rather than becoming a
  // quiet way to restate the work.
  const path = join(dir(), "blocks.ndjson");
  const log = new BlockLog({ path });
  const held = rowAt(100, 1_761_000_000_000);
  log.merge([held]);

  const impostor = rowAt(100, 1_761_000_000_000, { hash: fromHex("ff".repeat(32)) });
  impostor.blockId = "zz".repeat(32);

  const result = log.correct([impostor]);
  assert.equal(result.corrected, 0);
  assert.equal(result.refused, 1);

  const reread = new BlockLog({ path, readOnly: true });
  const after = reread.all().find((r) => r.height === 100)!;
  assert.equal(after.hash, held.hash, "the held block stands");
  assert.equal(after.blockId, held.blockId);
  reread.close();
  log.close();
});

test("an interval the log could not know is correctable; the payout is not", () => {
  // `interval` is measured against the block below, which may not have been
  // recorded when the row was written — that is a thing a later read can know
  // and this one could not. The reward is the block itself and may not move.
  const path = join(dir(), "blocks.ndjson");
  const log = new BlockLog({ path });
  const orphaned = rowAt(101, 1_761_000_600_000);
  assert.equal(orphaned.interval, null, "written with no neighbour below it");
  log.merge([orphaned]);

  const measured = rowAt(101, 1_761_000_600_000, { previousTime: 1_761_000_000_000 });
  measured.winner = "addr_test1vsomeoneelse";
  const result = log.correct([measured]);

  const reread = new BlockLog({ path, readOnly: true });
  const after = reread.all().find((r) => r.height === 101)!;
  assert.equal(result.corrected, 1);
  assert.equal(after.interval, 600_000, "the interval is filled in");
  assert.equal(after.winner, orphaned.winner, "and the payout is left exactly alone");
  reread.close();
  log.close();
});
