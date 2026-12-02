/**
 * Read the live chain and print what a miner is actually up against.
 *
 *   npm run status
 *   npm run status -- --watch 5
 *   npm run status -- --address addr_test1…   also show that address's WHAT
 *
 * The Stratum server prints the base difficulty once per confirmed block,
 * which leaves the interesting half invisible: between blocks the base does
 * not move, and what a miner works against is the *allowed* target, a
 * closed-form function of Cardano's clock that only starts easing once a
 * block is overdue. This reads the tip UTxO and evaluates both.
 *
 * Read-only: it holds no key, signs nothing, and submits nothing.
 */

import { OgmiosProvider } from "../chain/ogmios.js";
import { Core } from "@blaze-cardano/sdk";

import { readTip, whatBalance } from "../chain/tip.js";
import { allowedTarget, earliestTimeFor, nextBaseTarget } from "../what/difficulty.js";
import { displayHash } from "../what/hash.js";
import {
  blockReward,
  HALF_LIFE,
  POW_LIMIT,
  TARGET_SPACING,
} from "../what/parameters.js";
import { difficultyOf, expectedHashes, roundToBits } from "../what/target.js";
import { loadArtifacts, networkIdOf } from "./blueprint.js";

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const network = arg("network", "devnet")!;
const ogmiosUrl = arg("ogmios", "ws://127.0.0.1:1337")!;
const watch = arg("watch");
const address = arg("address");

const artifacts = loadArtifacts(network);
const provider = new OgmiosProvider({ url: ogmiosUrl, networkId: networkIdOf(network) });

/** Leading zero bits implied by a target: 256 - log2(target). */
const zeroBits = (target: bigint) => 256 - Math.log2(Number(target));

const duration = (ms: number): string => {
  if (!Number.isFinite(ms)) return "never";
  const s = Math.round(Math.abs(ms) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${s}s`;
};

/** A target, three ways, since each is the readable one in some regime. */
function describe(label: string, target: bigint): void {
  const d = difficultyOf(target);
  console.log(
    `  ${label.padEnd(18)}2^${zeroBits(target) === 0 ? 256 : (256 - zeroBits(target)).toFixed(2)}` +
      `   difficulty ${d.toPrecision(4).padStart(10)}` +
      `   ${zeroBits(target).toFixed(2)} zero bits` +
      `   ${expectedHashes(target).toString()} hashes`,
  );
}

async function once(): Promise<void> {
  const { state } = await readTip(provider, artifacts);
  const now = Date.now();
  const elapsed = now - state.currentTime;
  const overdue = elapsed - TARGET_SPACING;

  // What the validator would allow a block committed to right now, and what
  // the miner is handed, which is that rounded down to something nBits can say.
  const allowed = allowedTarget(state.baseTarget, elapsed);
  const handed = roundToBits(allowed);

  console.log(`WHAT on ${network}, height ${state.blockNumber}`);
  console.log(`  tip hash        ${displayHash(state.currentHash).slice(0, 32)}…`);
  console.log(`  tip time        ${new Date(state.currentTime).toISOString()} (${duration(elapsed)} ago)`);
  console.log(`  reward          ${Number(blockReward(state.blockNumber + 1)) / 1e8} WHAT at height ${state.blockNumber + 1}`);
  console.log();

  describe("base", state.baseTarget);
  describe("allowed now", allowed);
  describe("handed to miners", handed);
  console.log();

  if (overdue <= 0) {
    console.log(`  decay           not started — begins in ${duration(-overdue)}`);
    console.log(`                  (the allowed target equals the base until a block is overdue)`);
  } else {
    const doublings = overdue / HALF_LIFE;
    const nextIn = HALF_LIFE - (overdue % HALF_LIFE);
    console.log(`  decay           running: ${doublings.toFixed(2)} half-lives, ${(2 ** doublings).toFixed(2)}x easier`);
    console.log(`                  next doubling in ${duration(nextIn)}`);
  }

  const toFloor = earliestTimeFor(state.baseTarget, POW_LIMIT);
  console.log(
    `  pow limit       reachable ${duration(toFloor)} after the tip` +
      (elapsed > 0 ? ` — ${duration(toFloor - elapsed)} from now` : ""),
  );
  if (toFloor > 0) {
    console.log(`                  (${((toFloor - TARGET_SPACING) / HALF_LIFE).toFixed(2)} half-lives past due, set by the base alone)`);
  }

  // The hashrate this difficulty is asking for, and what the base becomes if
  // the next block lands right now or exactly on time.
  const wanted = Number(expectedHashes(allowed)) / (TARGET_SPACING / 1000);
  console.log();
  console.log(`  implies         ${(wanted / 1e6).toPrecision(4)} MH/s to average ${TARGET_SPACING / 1000}s blocks`);
  console.log(
    `  next base       ${difficultyOf(nextBaseTarget(state.baseTarget, elapsed)).toPrecision(4)} if a block lands now, ` +
      `${difficultyOf(nextBaseTarget(state.baseTarget, TARGET_SPACING)).toPrecision(4)} if one lands on time`,
  );

  // Rewards are paid straight to the committed address, so a miner's balance
  // is just the WHAT sitting there -- the same number a wallet shows.
  if (address) {
    const { what, utxos } = await whatBalance(
      provider,
      artifacts,
      Core.Address.fromBech32(address.trim()),
    );
    const unit = blockReward(1) / 50n;
    console.log();
    console.log(`  ${address.slice(0, 24)}…  ${(Number(what) / Number(unit)).toFixed(8)} WHAT in ${utxos} UTxO(s)`);
  }
}

await provider.connect();

if (watch === undefined) {
  await once();
  await provider.close();
  process.exit(0);
}

const every = Math.max(1, Number(watch)) * 1000;
for (;;) {
  // Clear and redraw, so a watched run reads as a dashboard rather than a log.
  process.stdout.write("[2J[H");
  try {
    await once();
  } catch (err) {
    console.error(`status: ${(err as Error).message}`);
  }
  await new Promise((resolve) => setTimeout(resolve, every));
}
