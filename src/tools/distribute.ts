/**
 * Pay a pool's miners.
 *
 *   npm run distribute -- --key <pool.skey> --ledger pool.json [--dry-run]
 *
 * Every block the pool finds pays its own wallet, so the WHAT to hand out is
 * already there. This sends each miner who is over the payout threshold an
 * ordinary transfer, in batches, and marks them paid once it is on chain.
 *
 * Each payout is a new output, and Cardano wants ~1.2 ada in it. That ada
 * goes to the miner along with their WHAT, so it is a cost of paying them, not
 * a loss — but it is why the threshold should not be tiny. An account
 * contract that recycles deposits is the way to pay small amounts cheaply, and
 * it is a separate contract (design.md §A D15).
 *
 * The fee the pool keeps is arithmetic the pool chose when it set `--fee` on
 * the server. There is no validator support for it and none possible: the chain
 * cannot verify shares, so it cannot verify a fee taken against them. Pool
 * trust is inherent to pooling.
 */

import { Blaze, Core } from "@blaze-cardano/sdk";

import { OgmiosProvider } from "../chain/ogmios.js";
import { bech32ToCommitment } from "../chain/plutus.js";
import { whatBalance } from "../chain/tip.js";
import { walletFromSigningKey } from "../chain/wallet.js";
import { ShareLedger } from "../pool/ledger.js";
import { REWARD_LOVELACE, payoutTransaction } from "../submit/transactions.js";
import { INITIAL_PAYOUT } from "../what/parameters.js";
import { loadArtifacts, networkIdOf, type Artifacts } from "./blueprint.js";

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const flag = (name: string) => process.argv.includes(`--${name}`);

const network = (arg("network", "devnet") ?? "devnet") as Artifacts["network"];
const ogmiosUrl = arg("ogmios", "ws://127.0.0.1:1337")!;
const keyPath = arg("key");
const ledgerPath = arg("ledger", "pool.json")!;
/** Outputs per transaction. Size, not execution budget, is the limit now. */
const MAX_BATCH = 100;
const batchSize = Math.min(Number(arg("batch", "50")), MAX_BATCH);
const dryRun = flag("dry-run");

if (!keyPath) {
  console.error(
    "usage: npm run distribute -- --key <pool.skey> [--ledger pool.json]\n" +
      "       [--batch 50] [--dry-run] [--network devnet]\n\n" +
      "  --dry-run      show what would be paid and change nothing\n" +
      `  --batch N      miners per transaction (at most ${MAX_BATCH})`,
  );
  process.exit(1);
}

const unit = INITIAL_PAYOUT / 50n;
const what = (n: bigint) => `${(Number(n) / Number(unit)).toFixed(4)} WHAT`;

const artifacts = loadArtifacts(network);
const provider = new OgmiosProvider({ url: ogmiosUrl, networkId: networkIdOf(network) });
await provider.connect();

const wallet = await walletFromSigningKey(keyPath, provider, networkIdOf(network));
const poolAddress = await wallet.getChangeAddress();
const blaze = await Blaze.from(provider, wallet);

// A dry run only reads, so it takes no lock and can preview a payout while
// the Stratum server is still holding the ledger -- which is the only time
// the preview is worth anything.
const ledger = new ShareLedger({ path: ledgerPath, readOnly: dryRun });
const summary = ledger.summary;

console.log(`network    ${network}`);
console.log(`pool       ${poolAddress.toBech32()}`);
console.log(`ledger     ${ledgerPath}`);
console.log(`blocks     ${summary.blocks}`);
console.log(`owed       ${what(summary.owed)} across ${summary.miners} miners`);
console.log(`kept       ${what(summary.fees)} in fees`);
console.log(`threshold  ${what(ledger.threshold)}`);

const due = ledger.due();
if (due.length === 0) {
  console.log("\nnobody is over the payout threshold");
  ledger.close();
  await provider.close();
  process.exit(0);
}

console.log(`\n${due.length} miner(s) due:`);
for (const { miner, amount } of due) console.log(`  ${what(amount)}  ${miner}`);

if (dryRun) {
  console.log("\n--dry-run: nothing submitted");
  ledger.close();
  await provider.close();
  process.exit(0);
}

const confirm = async (txId: string, what: string): Promise<void> => {
  process.stdout.write(`${what} ${txId}\n  waiting for confirmation... `);
  const ok = await provider.awaitTransactionConfirmation(Core.TransactionId(txId), 180_000);
  console.log(ok ? "on chain" : "TIMED OUT");
  if (!ok) throw new Error(`${what} did not confirm; stopping before anything is marked paid`);
};

const held = await whatBalance(provider, artifacts, poolAddress);
console.log(
  `\nthe pool holds ${what(held.what)} in ${held.utxos} UTxO(s); each payout also carries ` +
    `${Number(REWARD_LOVELACE) / 1e6} ada to the miner`,
);

const payable: { miner: string; amount: bigint; address: Core.Address }[] = [];
for (const { miner, amount } of due) {
  try {
    bech32ToCommitment(miner, networkIdOf(network));
    payable.push({ miner, amount, address: Core.Address.fromBech32(miner.trim()) });
  } catch (err) {
    // A username that no longer parses cannot be paid. Leave the balance owed
    // rather than silently reassigning it.
    console.log(`skipping ${miner}: ${(err as Error).message}`);
  }
}

if (payable.length === 0) {
  console.log("\nnothing payable this round");
  ledger.close();
  await provider.close();
  process.exit(0);
}

let paid = 0n;
for (let at = 0; at < payable.length; at += batchSize) {
  const batch = payable.slice(at, at + batchSize);
  const { txId, paid: sent } = await payoutTransaction(
    blaze,
    artifacts,
    batch.map(({ address, amount }) => ({ address, amount })),
  );
  await confirm(txId, `\nbatch of ${batch.length} paying ${what(sent)}:`);

  // Only now. A payout that failed has to stay owed, or the pool quietly keeps
  // it — which is exactly the thing a miner cannot check.
  ledger.settled(batch.map(({ miner, amount }) => ({ miner, amount })));
  paid += sent;
}

console.log(`\npaid ${what(paid)} to ${payable.length} miner(s)`);
console.log(`still owed ${what(ledger.summary.owed)}`);
ledger.close();
await provider.close();
process.exit(0);
