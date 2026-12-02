import assert from "node:assert/strict";
import test from "node:test";

import { confirmBeforeSlot, type ConfirmProbe } from "../src/submit/confirm.js";

/**
 * A fake chain with a fake clock.
 *
 * Both advance only when the wait sleeps, so "the chain passed the bound" and
 * "the host clock ran out" can be told apart without either racing the other —
 * which is the whole point of the code under test.
 */
function chain(options: {
  /** Slot the tip starts at, advancing by `slotsPerPoll` each pass. */
  tipSlot: number;
  slotsPerPoll?: number;
  /** Pass numbers on which the transaction is on chain. */
  onChainFrom?: number;
  /** Throw from `tipSlot` on these pass numbers. */
  tipFailsOn?: number[];
}) {
  let tipSlot = options.tipSlot;
  let onChainCalls = 0;
  let tipCalls = 0;
  let clock = 0;

  const probe: ConfirmProbe = {
    async onChain() {
      onChainCalls += 1;
      return options.onChainFrom !== undefined && onChainCalls >= options.onChainFrom;
    },
    async tipSlot() {
      tipCalls += 1;
      if (options.tipFailsOn?.includes(tipCalls)) throw new Error("ogmios is unwell");
      return tipSlot;
    },
  };

  return {
    probe,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
      tipSlot += options.slotsPerPoll ?? 0;
    },
    counts: () => ({ onChainCalls, tipCalls }),
    elapsed: () => clock,
  };
}

const CAP = 180_000;

test("a transaction that lands is confirmed", async () => {
  const c = chain({ tipSlot: 1_000, onChainFrom: 3, slotsPerPoll: 1 });
  const result = await confirmBeforeSlot(c.probe, 1_110, {
    capMs: CAP,
    now: c.now,
    sleep: c.sleep,
  });
  assert.deepEqual(result, { outcome: "confirmed" });
});

/**
 * The defect this replaced, stated as a test.
 *
 * The transaction's bound is 110 slots out. The old wait was a flat 120 s and
 * so kept going for 10 s past it — and because the bound is set from a tip
 * reading that can be 20 s stale, in wall-clock terms it could overrun by 30 s.
 * The retry must fire when the chain passes the bound, not after a duration.
 */
test("expiry is called the moment the chain passes the validity bound", async () => {
  // Tip starts 10 slots short of the bound and gains 2 slots per 1 s pass, so
  // it reaches the bound on the sixth pass — 5 s in, nowhere near any fixed
  // timeout. The bound is `invalid_hereafter`, so reaching it is already fatal.
  const c = chain({ tipSlot: 1_100, slotsPerPoll: 2 });
  const result = await confirmBeforeSlot(c.probe, 1_110, {
    capMs: CAP,
    pollMs: 1_000,
    now: c.now,
    sleep: c.sleep,
  });

  assert.equal(result.outcome, "expired");
  assert.equal(result.outcome === "expired" && result.tipSlot, 1_110);
  assert.equal(c.elapsed(), 5_000, "gave up on the chain's clock, not after capMs");
  assert.ok(c.elapsed() < CAP);
});

test("expiry is not called while the chain is still inside the bound", async () => {
  // The tip never reaches the bound, so only the backstop can end this.
  const c = chain({ tipSlot: 0, slotsPerPoll: 1 });
  const result = await confirmBeforeSlot(c.probe, 10_000_000, {
    capMs: 5_000,
    pollMs: 1_000,
    now: c.now,
    sleep: c.sleep,
  });

  assert.equal(result.outcome, "unreadable", "a readable tip inside the bound is not expiry");
  assert.equal(c.elapsed(), 5_000);
});

/**
 * The race the second probe closes: the transaction is included in the very
 * block that carries the chain past the bound, landing between the two reads.
 */
test("a transaction included in the block that crosses the bound is confirmed", async () => {
  // Pass 1 reads not-on-chain, the tip then reads past the bound, and the
  // second look (call 2) finds it.
  const c = chain({ tipSlot: 2_000, onChainFrom: 2 });
  const result = await confirmBeforeSlot(c.probe, 1_110, {
    capMs: CAP,
    now: c.now,
    sleep: c.sleep,
  });
  assert.deepEqual(result, { outcome: "confirmed" });
  assert.equal(c.counts().onChainCalls, 2, "the bound was crossed, so it looked twice");
});

/** A tip we cannot read is not a tip that has moved. */
test("a failed tip read does not count as expiry", async () => {
  const c = chain({ tipSlot: 5_000, tipFailsOn: [1, 2, 3], onChainFrom: 4 });
  const result = await confirmBeforeSlot(c.probe, 1_110, {
    capMs: CAP,
    pollMs: 1_000,
    now: c.now,
    sleep: c.sleep,
  });
  assert.deepEqual(
    result,
    { outcome: "confirmed" },
    "three unreadable tips must not discard a solution that then lands",
  );
});

test("an unreadable tip ends at the backstop, reported as unreadable not expired", async () => {
  const c = chain({ tipSlot: 5_000, tipFailsOn: [1, 2, 3, 4, 5, 6] });
  const result = await confirmBeforeSlot(c.probe, 1_110, {
    capMs: 3_000,
    pollMs: 1_000,
    now: c.now,
    sleep: c.sleep,
  });
  assert.equal(result.outcome, "unreadable");
  assert.equal(result.outcome === "unreadable" && result.tipSlot, undefined);
});

/**
 * The backstop has to sit above the validity span, or it reintroduces the bug:
 * the node would stop waiting on its own clock while the ledger still held the
 * transaction as live.
 */
test("the backstop is above the validator's validity span", async () => {
  const { CONFIRM_CAP_MS } = await import("../src/submit/block.js");
  const { MAX_VALIDITY_SPAN } = await import("../src/what/parameters.js");
  assert.ok(
    CONFIRM_CAP_MS > MAX_VALIDITY_SPAN,
    `the confirmation backstop (${CONFIRM_CAP_MS}ms) must exceed the validity span ` +
      `(${MAX_VALIDITY_SPAN}ms), or the host clock decides expiry again`,
  );
});

// ## Build tracing
//
// The instrumentation added after Preview height 36 failed with Ogmios 3010
// after 73 seconds, with nothing logged between the find and the error.

test("a trace names the stages and totals them", async () => {
  const { describeTrace } = await import("../src/submit/transactions.js");
  const line = describeTrace({
    tipSlot: 126_664_600,
    validFrom: 126_664_600,
    validUntil: 126_664_710,
    timeMs: 1_793_320_600_000,
    elapsedMs: 42_000,
    headerTargetBits: 225,
    allowedTargetBits: 226,
    stages: [
      ["validity", 120],
      ["reference", 80],
      ["complete", 71_000],
      ["sign", 40],
      ["submit", 1_760],
    ],
    queries: new Map([
      ["queryLedgerState/utxo:by-address", { n: 7, ms: 91_000 }],
      ["queryLedgerState/tip", { n: 2, ms: 30 }],
    ]),
  });

  assert.match(line, /slots tip 126664600 from 126664600 until 126664710/);
  assert.match(line, /elapsed 42000ms/);
  assert.match(line, /target 2\^225 vs allowed 2\^226/);
  assert.match(line, /complete 71000ms/);
  assert.match(line, /total 73000ms/, "the stage times have to add up to the gap we saw");
  assert.doesNotMatch(line, /AHEAD/, "the bound was not past the tip here");
});

/**
 * The hypothesis this logging exists to test: a lower bound advanced past the
 * tip, which cannot be included until the chain catches up and so looks exactly
 * like a transaction that silently vanished.
 */
test("a lower bound past the tip is called out, not left to arithmetic", async () => {
  const { describeTrace } = await import("../src/submit/transactions.js");
  const line = describeTrace({
    tipSlot: 126_664_600,
    validFrom: 126_664_618,
    validUntil: 126_664_728,
    stages: [],
    queries: new Map(),
  });
  assert.match(line, /lower bound 18 slot\(s\) AHEAD of the tip/);
});

test("a trace from a build that threw early still renders", async () => {
  const { describeTrace, newBuildTrace } = await import("../src/submit/transactions.js");
  assert.equal(describeTrace(newBuildTrace()), "", "an empty trace is empty, not a crash");
});

/**
 * The count is the point. One address walk costs ~13 s on either host, so a
 * build that takes 100 s on one and 10 s on the other differs in how many it
 * makes, not in how fast any one of them is.
 */
test("a trace reports the ogmios calls, dearest shape first", async () => {
  const { describeTrace, newBuildTrace, tapInto } = await import("../src/submit/transactions.js");
  const trace = newBuildTrace();
  const tap = tapInto(trace);
  tap("queryLedgerState/tip", 12);
  for (let i = 0; i < 7; i++) tap("queryLedgerState/utxo:by-address", 13_000);
  tap("queryLedgerState/utxo:by-reference", 2);

  const line = describeTrace(trace);
  assert.match(line, /9 ogmios calls/);
  assert.match(
    line,
    /queryLedgerState\/utxo:by-address ×7 91000ms/,
    "the address walk has to be named and counted, it is the whole cost",
  );
  assert.ok(
    line.indexOf("by-address") < line.indexOf("by-reference"),
    "dearest first, so the call to stop making is read first",
  );
});
