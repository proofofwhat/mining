/**
 * The committed blueprint, checked against the sources it came from.
 *
 * `blueprint.lock.json` holds the compiled validators so a running node needs
 * no Aiken — a collector derives every miner's prepay address from the prepay
 * script, and shelling out to a toolchain on the box that holds the key failed
 * outright the first time a miner connected to the Preview endpoint. It is also
 * the only copy of the WHAT validator here: that one is published separately
 * and its sources are not in this tree, so the lock is what `deriveArtifacts`
 * applies a chain's parameters to.
 *
 * A lock is only worth having if something notices when it drifts. The same
 * arrangement as `parity/lib/parity.ak`: generated from the source of truth,
 * committed, and compared rather than trusted. The pins below run everywhere;
 * the fresh build runs where aiken is installed, and only for the validators
 * built here; and the sources digest runs everywhere too, which is what closed
 * the hole the skip left (design.md §B PP2-10).
 *
 * What drift would cost is not an abstraction. Change `prepay.ak`, forget
 * `npm run contracts -- --lock`, and every address this code derives is one
 * nobody else computes — so a miner funds an address the endpoint never reads,
 * is refused with a message naming the right price, and has no way to tell why.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { Core, cborToScript } from "@blaze-cardano/sdk";

import {
  LOCKED_TITLES,
  buildValidator,
  dependencyPin,
  lockedParameters,
  lockedValidator,
  sourcesDigest,
} from "../src/tools/blueprint.js";

const here = dirname(fileURLToPath(import.meta.url));
const lockPath = join(here, "..", "blueprint.lock.json");

/**
 * The hashes in force.
 *
 * `what.what.spend` is **the chain's identity**: applying the genesis UTxO to
 * this script is what produces the policy id, so a change here is a different
 * WHAT. It is pinned in `README.md` and `design.md` too, and
 * prepay's presence in the project has been verified not to move it.
 *
 * `prepay.prepay.spend` has moved three times, and **every prepay address derived
 * before a move is a different address** — a funded balance cannot follow and
 * has to be reclaimed from the old one and sent to the new. The WHAT hash above
 * not moving in the same breath is what says the chain did not.
 *
 * - `4a4c0fdf…` → `9850b3f6…` on 2026-11-10, when `authoriser` split from
 *   `payout`. A fifth parameter.
 * - `9850b3f6…` → `8736b4ce…` on 2026-11-12, when `Reclaim(1a)` added an input
 *   allow-list (design.md §B PP2-03). New bytes, same five parameters. Nothing
 *   was funded at `9850b3f6…` when it moved: the Preview balance had been
 *   reclaimed the day before, which is what made the fix cheap enough to take.
 * - `8736b4ce…` → `aa88a9de…` the same day, when `Reclaim(4)` capped the fee a
 *   reclaim may spend out of the balance (PP2-04). Taken in the same window and
 *   for the same reason: with nothing funded, a validator change costs a
 *   derivation nobody is using. Two moves in one day is cheaper than one move
 *   after a miner funds an address.
 *
 * The `owner` → `authoriser` rename in between moved nothing, because Aiken
 * parameter names are not in the compiled code.
 */
const PINNED: Record<string, string> = {
  "what.what.spend": "b67d2ad5a617642ad586fc1738e2ec947c7d2336ba7c1a36f23ac505",
  "prepay.prepay.spend": "aa88a9dec23f44890369453d8bb7c98be904e3d47c5840b6ce91f59f",
};

function aikenAvailable(): boolean {
  if (existsSync(join(homedir(), ".aiken", "bin", "aiken"))) return true;
  try {
    execFileSync("aiken", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("every validator the runtime derives from is in the lock", () => {
  for (const title of LOCKED_TITLES) {
    const { compiledCode, hash } = lockedValidator(title);
    assert.ok(compiledCode.length > 0, `${title} has no compiled code`);
    assert.match(hash, /^[0-9a-f]{56}$/, `${title} has no script hash`);
  }
});

test("the lock's hashes are the ones in force", () => {
  // Not a tautology: the pins are written down in the paper, the README and
  // design.md, and a lock refreshed from edited sources changes these. The
  // test failing is the question "did you mean to move the policy id?" being
  // asked before a deploy rather than after one.
  for (const [title, hash] of Object.entries(PINNED)) {
    assert.equal(lockedValidator(title).hash, hash, `${title} moved`);
  }
});

test("the lock's hash is the hash of the lock's own code", () => {
  // The two fields could disagree — a hand-edited file, a bad merge — and the
  // hash is what the pins check while the *code* is what gets applied. So the
  // code is what has to be right, and this is the only test that looks at it.
  for (const title of LOCKED_TITLES) {
    const { compiledCode, hash } = lockedValidator(title);
    // Through the same wrapper the deriving code uses, so this agrees with
    // reality rather than with a library's idea of it.
    assert.equal(cborToScript(Core.HexBlob(compiledCode), "PlutusV3").hash(), hash, title);
  }
});

test("the lock's sources digest matches the .ak files on disk", () => {
  // **No skip, which is the point.** The test below is the real staleness
  // check and it needs Aiken, so on a serving box — the box this lock exists
  // for — the suite used to be green with nothing having compared the lock
  // against the validator sources at all (design.md §B PP2-10). The
  // pinned hashes do run, but `PINNED` lives in this repository beside the
  // lock, so a lock refreshed from edited sources and a `PINNED` updated to
  // match pass together.
  //
  // What this proves is narrower than the compile: not that the compiler
  // produced these bytes, but that they were produced from these sources. That
  // is the half checkable anywhere, and it is the half that catches the mistake
  // that actually happens — editing a validator and forgetting
  // `npm run contracts -- --lock`.
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { sources?: string };
  assert.ok(lock.sources, "the lock records no sources digest");
  assert.equal(
    lock.sources,
    sourcesDigest(),
    "the lock was built from different .ak sources than the ones here — " +
      "run `npm run contracts -- --lock`",
  );
});

test("the sources digest notices an edit to a validator", () => {
  // A digest nobody has watched move is a digest that might be over nothing.
  const local = join(here, "..", "prepay", "validators", "prepay.ak");
  const before = readFileSync(local);
  const unedited = sourcesDigest();
  try {
    writeFileSync(local, Buffer.concat([before, Buffer.from("\n// edited\n")]));
    assert.notEqual(sourcesDigest(), unedited, "an edit to a validator moves the digest");
  } finally {
    writeFileSync(local, before);
  }
  assert.equal(sourcesDigest(), unedited, "and restoring the file restores it");
});

test("the sources digest notices the shared library being re-pinned", () => {
  // `lib/what/` is shared with the WHAT validator and arrives as a fetched
  // dependency, so an edit there is not an edit here — but **bumping the pin
  // can change what `prepay.ak` compiles to with nothing in this repository
  // touched.** That is the case a digest over local files alone would miss, and
  // `coinbase.ak`'s format is one of the three things `CLAUDE.md` says must not
  // drift. So the pin is part of the digest, and this is what proves it.
  const manifest = join(here, "..", "prepay", "aiken.toml");
  const before = readFileSync(manifest);
  const unedited = sourcesDigest();
  try {
    writeFileSync(
      manifest,
      Buffer.from(before.toString().replace(/version = "v1\.0\.1"/, 'version = "v1.0.2"')),
    );
    assert.notEqual(dependencyPin(), "v1.0.1", "the pin was re-read");
    assert.notEqual(sourcesDigest(), unedited, "re-pinning the dependency moves the digest");
  } finally {
    writeFileSync(manifest, before);
  }
  assert.equal(sourcesDigest(), unedited, "and restoring the pin restores it");
});

test("the lock is not stale against the sources", { skip: !aikenAvailable() }, () => {
  // Where aiken is installed, this is the strongest check there is: it compiles
  // the `.ak` files and compares the bytes. Still skipped on a box that only
  // runs the node — but the sources digest above is not, so that box no longer
  // passes with nothing compared.
  //
  // **Only what is built here.** The WHAT validator is carried from
  // `proofofwhat/contracts` and is not buildable in this tree, so the pinned
  // hash above is the whole of its check on this side; its sources are that
  // repository's business and it has its own tests. `builtFrom` is what says
  // which half an entry is, and this asserts that every entry claims one.
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
    validators: Array<{
      title: string;
      compiledCode: string;
      hash: string;
      builtFrom?: string;
    }>;
  };
  let compiled = 0;
  for (const locked of lock.validators) {
    assert.ok(locked.builtFrom, `${locked.title} does not say where it came from`);
    if (!locked.title.startsWith("prepay.")) continue;
    const fresh = buildValidator(locked.title);
    assert.equal(
      locked.hash,
      fresh.hash,
      `${locked.title} drifted from prepay/ — run \`npm run contracts -- --lock\``,
    );
    assert.equal(locked.compiledCode, fresh.compiledCode, `${locked.title} code drifted`);
    compiled++;
  }
  assert.ok(compiled > 0, "nothing was compared against a build");
});

/**
 * The order `derivePrepay` applies parameters in.
 *
 * Written out rather than read from the code, so the test compares two
 * independent statements of the same fact: what the validator declares, and
 * what the deriving code does. Keep it in step with the `applyParams` call in
 * `src/chain/prepay.ts` by hand — that is the point.
 */
const PREPAY_APPLIES = ["what_policy", "payout", "authoriser", "spender", "block_fee"];

test("the prepay parameters are applied in the order the validator declares", () => {
  // `applyParams` is positional and a wrong order does not fail. It builds a
  // valid script with the meanings swapped: put `authoriser` where `spender` goes
  // and the endpoint may reclaim a miner's balance while the miner may draw on
  // it, from an address that looks perfectly ordinary. Nothing on the Aiken
  // side computes an applied address, so this is the only thing that catches
  // it — and what it would cost is a miner's ada.
  assert.deepEqual(lockedParameters("prepay.prepay.spend"), PREPAY_APPLIES);
});

test("the WHAT parameters are the three that make a chain", () => {
  // From the lock rather than a build, so it runs everywhere — and it has to,
  // because `deriveArtifacts` now applies these three to the locked script and
  // a wrong order would derive a policy id nobody else computes. `applyParams`
  // is positional and would not complain.
  assert.deepEqual(lockedParameters("what.what.spend"), [
    "genesis_utxo",
    "genesis_hash",
    "initial_target",
  ]);
});
