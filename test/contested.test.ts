import assert from "node:assert/strict";
import { test } from "node:test";

import { inputsAlreadySpent } from "../src/submit/block.js";
import { ContestedHold } from "../src/submit/contested.js";

test("the node's spent-inputs refusal is recognised, as Ogmios words it", () => {
  // Verbatim from the Preview node's log, 2026-11-05 19:58:58.
  const err = new Error(
    "ogmios 3997: The transaction couldn't be added to the mempool. A justification is given as 'data.error'.\n" +
      '  data: {"error":"All inputs are spent. Transaction has probably already been included"}',
  );
  assert.equal(inputsAlreadySpent(err), true);
  assert.equal(inputsAlreadySpent(new Error("ogmios queryLedgerState/utxo timed out after 30000ms")), false);
  assert.equal(inputsAlreadySpent("All inputs are spent"), false, "only an Error counts");
});

test("nothing held is free", () => {
  assert.equal(new ContestedHold().observe(867, "aa", 100), "free");
});

test("a partitioned node re-reading the same tip at the same slot stays held", () => {
  const hold = new ContestedHold();
  hold.hold(868, "aa", 127165044);
  // The ten-minute reconcile, over and over: same tip, frozen slot.
  for (let i = 0; i < 96; i++) assert.equal(hold.observe(867, "aa", 127165044), "held");
  assert.equal(hold.height, 868);
});

test("the WHAT tip moving releases the hold without reopening the height", () => {
  const hold = new ContestedHold();
  hold.hold(868, "aa", 500);
  assert.deepEqual(hold.observe(868, "bb", 500), { released: 868, reopen: false });
  assert.equal(hold.observe(868, "bb", 500), "free");
});

test("Cardano moving with the WHAT tip unchanged releases and reopens the height", () => {
  // The claiming transaction expired or never relayed: only a fresh solution
  // gets the chain past this height, so it must be claimable again.
  const hold = new ContestedHold();
  hold.hold(868, "aa", 500);
  assert.deepEqual(hold.observe(867, "aa", 520), { released: 868, reopen: true });
});

test("a rollback to a different parent at the same height releases and does not reopen", () => {
  const hold = new ContestedHold();
  hold.hold(868, "aa", 500);
  assert.deepEqual(hold.observe(867, "cc", 500), { released: 868, reopen: false });
});
