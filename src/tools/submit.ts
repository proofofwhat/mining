/**
 * Submit a header that was already mined.
 *
 *   npm run submit -- --solution solutions/devnet-1.json [--key <hot.skey>]
 *
 * Mining and submitting are separate steps because the work is expensive and
 * the transaction is not. A submission can fail for reasons that have nothing
 * to do with the header — a rollback, a stale tip, a node that was briefly
 * unreachable — and re-mining a block that was already found would be absurd.
 * `npm run mine` therefore writes the solution to disk before it submits, and
 * this resubmits from that file.
 *
 * A found header stays valid for as long as its parent is the tip: the
 * in-flight difficulty rule only ever loosens, so a target that was allowed
 * when the search started is still allowed later.
 */

import { readFileSync } from "node:fs";

import { Blaze, Core } from "@blaze-cardano/sdk";

import { OgmiosProvider } from "../chain/ogmios.js";
import { readTip } from "../chain/tip.js";
import { walletFromSigningKey } from "../chain/wallet.js";
import { blockTransaction } from "../submit/transactions.js";
import { loadArtifacts, networkIdOf } from "./blueprint.js";
import { displayHash, fromHex } from "../what/hash.js";
import { difficultyOf } from "../what/target.js";

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const solutionPath = arg("solution");
const network = arg("network", "devnet")!;
const ogmiosUrl = arg("ogmios", "ws://127.0.0.1:1337")!;
const keyPath = arg("key", "operator.skey")!;

if (!solutionPath) {
  console.error("usage: npm run submit -- --solution solutions/<network>-<height>.json [--key <hot.skey>]");
  process.exit(1);
}

const solution = JSON.parse(readFileSync(solutionPath, "utf8")) as {
  height: number;
  header: string;
  coinbase: string;
  hash: string;
  payout?: string;
};

const artifacts = loadArtifacts(network);
const provider = new OgmiosProvider({ url: ogmiosUrl, networkId: networkIdOf(network) });
await provider.connect();

const { utxo, state } = await readTip(provider, artifacts);

console.log(`chain at height ${state.blockNumber}, submitting block ${solution.height}`);
console.log(`  hash    ${displayHash(fromHex(solution.hash))}`);
if (solution.payout) console.log(`  payout  ${solution.payout}`);

if (state.blockNumber + 1 !== solution.height) {
  console.error(
    `\nthis solution builds on height ${solution.height - 1}, but the chain is at ` +
      `${state.blockNumber} — it is stale and the work is lost`,
  );
  await provider.close();
  process.exit(1);
}

const wallet = await walletFromSigningKey(keyPath, provider, networkIdOf(network));
const blaze = await Blaze.from(provider, wallet);

const { txId, next } = await blockTransaction(
  blaze,
  provider,
  artifacts,
  utxo,
  {
    header: fromHex(solution.header),
    coinbase: fromHex(solution.coinbase),
    hash: fromHex(solution.hash),
  },
);

console.log(`\n  tx      ${txId}`);
process.stdout.write("  waiting for confirmation... ");
const confirmed = await provider.awaitTransactionConfirmation(Core.TransactionId(txId), 180_000);
console.log(confirmed ? "on chain" : "TIMED OUT");

console.log(`\nheight      ${next.blockNumber}`);
console.log(`tip hash    ${displayHash(next.currentHash)}`);
console.log(`next T      2^${next.baseTarget.toString(2).length - 1} (difficulty ${difficultyOf(next.baseTarget).toPrecision(4)})`);
await provider.close();
process.exit(confirmed ? 0 : 1);
