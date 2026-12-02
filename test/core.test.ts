import assert from "node:assert/strict";
import test from "node:test";

import { buildCoinbase, merkleRoot, parseCoinbase, splitForStratum } from "../src/what/coinbase.js";
import { allowedTarget, earliestTimeFor, nextBaseTarget } from "../src/what/difficulty.js";
import { displayHash, equal, fromHex, sha256d, toHex } from "../src/what/hash.js";
import { headerHash, parseHeader, serialiseHeader } from "../src/what/header.js";
import {
  HALF_LIFE,
  HASHRATE_WINDOW_FAST,
  HASHRATE_WINDOW_QUOTED,
  REFERENCE_INITIAL_TARGET,
  POW_LIMIT,
  TARGET_SPACING,
  blockReward,
} from "../src/what/parameters.js";
import {
  decodeBits,
  encodeBits,
  expectedHashes,
  hashToNumber,
  meetsTarget,
  meetsTargetBytes,
  roundToBits,
  targetToBytes,
  windowedHashrate,
} from "../src/what/target.js";

/** Bitcoin block 100,000, the fixture the Aiken tests use too. */
const BLOCK_100K = fromHex(
  "0100000050120119172a610421a6c3011dd330d9df07b63616c2cc1f1cd00200000000006657a9252aacd5c0b2940996ecff952228c3067cc38d4885efb5a4ac4247e9f337221b4d4c86041b0f2b5710",
);

test("sha256d matches Bitcoin block 100,000", () => {
  assert.equal(
    displayHash(sha256d(BLOCK_100K)),
    "000000000003ba27aa200b1cecaad478d2b00432346c3f1f3986da1afd33e506",
  );
});

test("header parses to the same fields the validator slices out", () => {
  const h = parseHeader(BLOCK_100K);
  assert.equal(h.version, 1);
  assert.equal(toHex(h.prevHash), "50120119172a610421a6c3011dd330d9df07b63616c2cc1f1cd0020000000000");
  assert.equal(
    toHex(h.merkleRoot),
    "6657a9252aacd5c0b2940996ecff952228c3067cc38d4885efb5a4ac4247e9f3",
  );
  assert.equal(h.target, 0x04864cn * 256n ** 24n);
  assert.ok(meetsTarget(headerHash(BLOCK_100K), h.target));
});

test("header serialisation round-trips", () => {
  const h = parseHeader(BLOCK_100K);
  assert.ok(equal(serialiseHeader(h), BLOCK_100K));
});

test("nBits decodes Bitcoin's pow limit", () => {
  assert.equal(decodeBits(fromHex("ffff001d")), 0xffffn * 2n ** 208n);
});

test("nBits rejects what the validator rejects", () => {
  assert.throws(() => decodeBits(fromHex("ffffff1d")), /sign bit/); // negative
  assert.throws(() => decodeBits(fromHex("00000003")), /zero/); // every hash wins
  assert.throws(() => decodeBits(fromHex("ffff0021")), /256 bits/); // exponent 33
  assert.throws(() => decodeBits(fromHex("ffff0002")), /below 3/);
});

test("nBits encoding round-trips the targets the protocol actually uses", () => {
  for (const t of [REFERENCE_INITIAL_TARGET, POW_LIMIT, 0xffffn * 2n ** 208n, 0x04864cn * 256n ** 24n]) {
    assert.equal(decodeBits(encodeBits(t)), t, `round trip of ${t.toString(16)}`);
  }
});

test("nBits encoding rounds down, never up", () => {
  // Rounding up would hand miners a target the validator rejects as too easy.
  let checked = 0;
  for (let bit = 30n; bit < 224n; bit += 7n) {
    for (const delta of [0n, 1n, 12345n, (1n << bit) / 3n]) {
      const t = (1n << bit) + delta;
      const rounded = roundToBits(t);
      assert.ok(rounded <= t, `${rounded.toString(16)} > ${t.toString(16)}`);
      // The mantissa is always at least 2^15, so at most one part in 32,768
      // is discarded. In practice it is usually one in 8 million.
      assert.ok(rounded > t - t / 0x8000n - 1n, `lost too much at ${t.toString(16)}`);
      checked++;
    }
  }
  assert.ok(checked > 50);
});

test("coinbase round-trips, extranonce and all", () => {
  const address = fromHex("d8799fd8799f581c" + "11".repeat(28) + "ffd87a80ff");
  const built = buildCoinbase({ height: 42, address, extranonce: fromHex("0011223344556677") });
  const parsed = parseCoinbase(built);

  assert.equal(parsed.height, 42);
  assert.ok(equal(parsed.address, address));
  assert.equal(toHex(parsed.extranonce), "0011223344556677");
  assert.ok(equal(merkleRoot(built), sha256d(built)));
});

test("coinbase rejects what the validator rejects", () => {
  assert.throws(() => parseCoinbase(fromHex("deadbeef00000000000400112233")), /not tagged/);
  assert.throws(() => parseCoinbase(fromHex("574841540000000000000000")), /empty/);
  assert.throws(() => parseCoinbase(fromHex("5748415400000000002011223344")), /truncated/);
});

test("the Stratum split reassembles into the same commitment", () => {
  const address = fromHex("d8799fd8799f581c" + "ab".repeat(28) + "ffd87a80ff");
  const { coinb1, coinb2 } = splitForStratum({ height: 7, address });
  const extranonce = fromHex("cafebabe");

  const spliced = new Uint8Array(coinb1.length + extranonce.length + coinb2.length);
  spliced.set(coinb1, 0);
  spliced.set(extranonce, coinb1.length);
  spliced.set(coinb2, coinb1.length + extranonce.length);

  const parsed = parseCoinbase(spliced);
  assert.equal(parsed.height, 7);
  assert.ok(equal(parsed.address, address));
  assert.equal(toHex(parsed.extranonce), "cafebabe");
});

// ## The difficulty rule — the same assertions as the Aiken tests

const BASE = 0x04864cn * 256n ** 24n;

test("allowed target is flat until the block is overdue", () => {
  assert.equal(allowedTarget(BASE, 0), BASE);
  assert.equal(allowedTarget(BASE, TARGET_SPACING / 2), BASE);
  assert.equal(allowedTarget(BASE, TARGET_SPACING), BASE);
});

test("allowed target doubles per half-life once overdue", () => {
  const got = allowedTarget(BASE, TARGET_SPACING + HALF_LIFE);
  assert.ok(got > (BASE * 2n * 99_999n) / 100_000n);
  assert.ok(got < (BASE * 2n * 100_001n) / 100_000n);
});

test("allowed target never decreases with elapsed time", () => {
  let previous = 0n;
  for (let e = 0; e <= TARGET_SPACING + 8 * HALF_LIFE; e += 4_000) {
    const got = allowedTarget(BASE, e);
    assert.ok(got >= previous, `dropped at e=${e}`);
    previous = got;
  }
});

test("a late block's new base is the target it was mined against", () => {
  for (const extra of [1, 1_000, HALF_LIFE / 3, HALF_LIFE, 5 * HALF_LIFE]) {
    const interval = TARGET_SPACING + Math.floor(extra);
    assert.equal(nextBaseTarget(BASE, interval), allowedTarget(BASE, interval));
  }
});

test("the law is symmetric about the target interval", () => {
  const early = nextBaseTarget(BASE, TARGET_SPACING - HALF_LIFE);
  const late = nextBaseTarget(BASE, TARGET_SPACING + HALF_LIFE);
  assert.ok(early * 2n > (BASE * 99_999n) / 100_000n);
  assert.ok(early * 2n < (BASE * 100_001n) / 100_000n);
  assert.ok(early * late > (BASE * BASE * 99_999n) / 100_000n);
  assert.ok(early * late < (BASE * BASE * 100_001n) / 100_000n);
});

test("the rule clamps at both ends", () => {
  assert.equal(allowedTarget(BASE, HALF_LIFE * 1_000_000), POW_LIMIT);
  assert.equal(allowedTarget(POW_LIMIT, TARGET_SPACING + HALF_LIFE), POW_LIMIT);
  assert.equal(nextBaseTarget(1n, 0), 1n);
});

test("earliestTimeFor inverts the in-flight law", () => {
  // Reaching the pow limit from the reference target takes one half-life per
  // doubling between them. Derived rather than written down: the pow limit is
  // the largest target nBits can encode, so this moves if the encoding does.
  const doublings = Math.log2(Number(POW_LIMIT) / Number(REFERENCE_INITIAL_TARGET));
  const at = earliestTimeFor(REFERENCE_INITIAL_TARGET, POW_LIMIT);
  assert.ok(Math.abs(at - (TARGET_SPACING + doublings * HALF_LIFE)) < 2_000, `got ${at}`);
  assert.ok(allowedTarget(REFERENCE_INITIAL_TARGET, at) >= POW_LIMIT);
  assert.ok(allowedTarget(REFERENCE_INITIAL_TARGET, at - 1) < POW_LIMIT);

  assert.equal(earliestTimeFor(REFERENCE_INITIAL_TARGET, REFERENCE_INITIAL_TARGET), 0);
  assert.equal(earliestTimeFor(REFERENCE_INITIAL_TARGET, REFERENCE_INITIAL_TARGET / 2n), 0);
});

test("the reward schedule is Bitcoin's", () => {
  assert.equal(blockReward(1), 5_000_000_000n);
  assert.equal(blockReward(209_999), 5_000_000_000n);
  assert.equal(blockReward(210_000), 2_500_000_000n);
  assert.equal(blockReward(420_000), 1_250_000_000n);
  assert.equal(blockReward(210_000 * 32), 1n);
  assert.equal(blockReward(210_000 * 33), 0n);
});

test("a committed target is always one the validator will accept", () => {
  // The operational guarantee: whatever the rule allows, the nBits a miner is
  // handed decodes to something at or below it.
  for (let e = 0; e < TARGET_SPACING + 20 * HALF_LIFE; e += 37_337) {
    const allowed = allowedTarget(REFERENCE_INITIAL_TARGET, e);
    assert.ok(roundToBits(allowed) <= allowed, `rounded up at e=${e}`);
  }
})

test("the miner's byte comparator agrees with the BigInt one", () => {
  // The inner loop uses meetsTargetBytes and everything else uses meetsTarget.
  // If they ever disagree the miner either submits invalid blocks or throws
  // away valid ones, so this walks the boundary cases explicitly.
  const targets = [
    POW_LIMIT,
    REFERENCE_INITIAL_TARGET,
    0xffffn * 2n ** 208n,
    0x04864cn * 256n ** 24n,
    1n,
    (1n << 256n) - 1n,
  ];

  for (const target of targets) {
    const bytes = targetToBytes(target);

    // Random hashes, plus hashes built to sit exactly on the boundary.
    const probes: Uint8Array[] = [];
    for (let i = 0; i < 64; i++) probes.push(sha256d(fromHex(i.toString(16).padStart(2, "0"))));
    probes.push(new Uint8Array(targetToBytes(target)).reverse()); // == target
    if (target > 0n) probes.push(new Uint8Array(targetToBytes(target - 1n)).reverse());
    if (target < (1n << 256n) - 1n) {
      probes.push(new Uint8Array(targetToBytes(target + 1n)).reverse());
    }

    for (const hash of probes) {
      assert.equal(
        meetsTargetBytes(hash, bytes),
        meetsTarget(hash, target),
        `disagreement at target ${target.toString(16)} hash ${toHex(hash)}`,
      );
    }
  }
})

test("targetToBytes round-trips through hashToNumber", () => {
  for (const t of [0n, 1n, POW_LIMIT, REFERENCE_INITIAL_TARGET, (1n << 256n) - 1n]) {
    assert.equal(hashToNumber(new Uint8Array(targetToBytes(t)).reverse()), t);
  }
})

// ## The hashrate estimator — whitepaper section 9

test("the windowed estimator is the paper's: work summed, span divided, bias corrected", () => {
  // A chain mining at a steady rate, one block every ten minutes at a fixed
  // target. The truth is recoverable exactly, which is the point of the
  // correction: the naive ratio would read n/(n-1) above it.
  const target = REFERENCE_INITIAL_TARGET;
  const work = Number(expectedHashes(target));
  const truth = work / (TARGET_SPACING / 1000);

  for (const n of [2, 3, 6, 20, 144]) {
    const samples = Array.from({ length: n }, (_, i) => ({
      target,
      time: 1_700_000_000_000 + i * TARGET_SPACING,
    }));
    const est = windowedHashrate(samples);
    assert.equal(est.blocks, n);
    assert.equal(est.seconds, ((n - 1) * TARGET_SPACING) / 1000);
    // Σ work over n blocks / span, times (n-1)/n, is exactly n-1 blocks of
    // work over n-1 intervals — the steady rate, with no bias left in it.
    assert.ok(Math.abs(est.hashrate! / truth - 1) < 1e-12,
      `n=${n} read ${est.hashrate} against ${truth}`);
    // And the naive figure, which the correction exists to remove.
    assert.ok(Math.abs((est.hashrate! * n) / (n - 1) / truth - n / (n - 1)) < 1e-12);
  }
})

test("the spread is 1/sqrt(n-2), and absent where it is undefined", () => {
  const target = REFERENCE_INITIAL_TARGET;
  const at = (n: number) => windowedHashrate(Array.from({ length: n }, (_, i) => ({
    target, time: i * TARGET_SPACING,
  })));

  assert.equal(at(0).spread, null);
  assert.equal(at(1).spread, null);
  assert.equal(at(2).spread, null);
  // The two windows section 9 fixes, and the spreads it quotes for them: near
  // fifty per cent at six blocks, near eight per cent at 144.
  assert.ok(Math.abs(at(HASHRATE_WINDOW_FAST).spread! - 0.5) < 0.01);
  assert.ok(Math.abs(at(HASHRATE_WINDOW_QUOTED).spread! - 0.08) < 0.005);
})

test("a window too short to span any time is a null reading, never a number", () => {
  const target = REFERENCE_INITIAL_TARGET;

  // Nothing, one block, and two blocks sharing a Cardano block — section 9
  // says the second case is possible, so a zero span is a real reading and not
  // a malformed one. None of the three may produce a figure.
  assert.equal(windowedHashrate([]).hashrate, null);
  assert.equal(windowedHashrate([]).endedAt, null);
  assert.equal(windowedHashrate([{ target, time: 10 }]).hashrate, null);
  assert.equal(windowedHashrate([{ target, time: 10 }]).endedAt, 10);
  assert.equal(
    windowedHashrate([{ target, time: 10 }, { target, time: 10 }]).hashrate, null);
})

test("the estimate is of the work that landed, not of the time since", () => {
  // A chain nobody is mining any more. The window still ends at its last
  // block, so the figure is whatever was true then — it does not decay toward
  // zero, and endedAt is the only thing that tells a reader so.
  const target = REFERENCE_INITIAL_TARGET;
  const last = 1_700_000_000_000;
  const samples = Array.from({ length: 6 }, (_, i) => ({
    target, time: last - (5 - i) * TARGET_SPACING,
  }));

  const est = windowedHashrate(samples);
  assert.equal(est.endedAt, last);
  assert.ok(est.hashrate! > 0);
  // Reading the same window a week later changes nothing about it.
  assert.deepEqual(windowedHashrate(samples), est);
})

test("a loosened target is counted as the lesser work it was", () => {
  // Two blocks of equal difficulty, and the same pair with the second won
  // against a target twice as easy. The second estimate must be lower: the
  // committed target is what the block proves, not the base in force.
  const hard = { target: REFERENCE_INITIAL_TARGET, time: 0 };
  const same = { target: REFERENCE_INITIAL_TARGET, time: TARGET_SPACING };
  const easy = { target: REFERENCE_INITIAL_TARGET * 2n, time: TARGET_SPACING };

  assert.ok(windowedHashrate([hard, easy]).hashrate! < windowedHashrate([hard, same]).hashrate!);
})
