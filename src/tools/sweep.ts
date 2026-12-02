/**
 * Consolidate this wallet's WHAT, and reclaim the ada riding with it.
 *
 *   npm run sweep -- --key <hot.skey> [--network preview] [--dry-run]
 *
 * A solo miner needs this periodically. Every block moves 1.5 ada out of the
 * spendable part of the wallet and onto a UTxO holding WHAT, which block coin
 * selection then refuses to touch — so the node eventually stops with "short of
 * N lovelace" while the wallet is visibly full. See `../submit/sweep.ts` for
 * why that happens; this returns the ada.
 *
 * An endpoint operator in solo mode never needs it: the ada leaves with the
 * reward to each miner's own address and never comes back. In pool mode the
 * pool's WHAT accumulates at its own address and `npm run distribute` spends
 * it, which consolidates as a side effect.
 *
 * `--change` is for the layout where the payout address and the node's funder
 * are different keys. There the reclaimed ada has no reason to stay at the
 * payout address — nothing running can spend it — so it can go straight back
 * to the funder in the same transaction instead of a second transfer. Do not
 * reach for it when the payout address *is* the funder: that is the case the
 * sweep exists for, and sending the change away starves the next block.
 */

import { Blaze, Core } from "@blaze-cardano/sdk";

import { OgmiosProvider } from "../chain/ogmios.js";
import { whatAsset } from "../chain/tip.js";
import { walletFromSigningKey } from "../chain/wallet.js";
import { REWARD_LOVELACE } from "../submit/transactions.js";
import { SWEEP_MAX_INPUTS, planSweep } from "../submit/sweep.js";
import { INITIAL_PAYOUT } from "../what/parameters.js";
import { loadArtifacts, networkIdOf } from "./blueprint.js";

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const keyPath = arg("key");
const network = arg("network", "devnet")!;
const ogmiosUrl = arg("ogmios", "ws://127.0.0.1:1337")!;
const toArg = arg("to");
const changeArg = arg("change");
const maxInputs = Number(arg("max-inputs", String(SWEEP_MAX_INPUTS)));
const dryRun = flag("dry-run");

if (!keyPath) {
  console.error(
    "usage: npm run sweep -- --key <hot.skey> [--network devnet]\n" +
      "       [--ogmios ws://127.0.0.1:1337] [--to <bech32>] [--change <bech32>]\n" +
      `       [--max-inputs ${SWEEP_MAX_INPUTS}] [--dry-run]\n\n` +
      "  Spends this wallet's WHAT-holding UTxOs and pays the whole balance\n" +
      "  back as one output, so min-ada is needed once instead of once per\n" +
      "  block. The difference returns to the spendable side of the wallet,\n" +
      "  which is what block coin selection can actually use.\n\n" +
      "  --to sends the consolidated WHAT elsewhere — cold storage, say.\n" +
      "  The reclaimed ada stays here by default, as change.\n\n" +
      "  --change sends the reclaimed ada elsewhere instead — the funding\n" +
      "  wallet, where the payout address is not the node's funder. Leave it\n" +
      "  unset when they are the same key, or the node loses the ada this\n" +
      "  just freed.",
  );
  process.exit(1);
}

const unit = INITIAL_PAYOUT / 50n;
const whatOf = (n: bigint) => `${(Number(n) / Number(unit)).toFixed(4)} WHAT`;
const adaOf = (n: bigint) => `${(Number(n) / 1e6).toFixed(6)} ADA`;

const artifacts = loadArtifacts(network);
const provider = new OgmiosProvider({ url: ogmiosUrl, networkId: networkIdOf(network) });
await provider.connect();

const wallet = await walletFromSigningKey(keyPath, provider, networkIdOf(network));
const address = await wallet.getChangeAddress();
const blaze = await Blaze.from(provider, wallet);
const what = whatAsset(artifacts);

const utxos = await provider.getUnspentOutputs(address);
const plan = planSweep(utxos, what, maxInputs);

const spendable = utxos
  .filter((u) => (u.output().amount().multiasset()?.get(what) ?? 0n) === 0n)
  .reduce((sum, u) => sum + u.output().amount().coin(), 0n);

console.log(`wallet      ${address.toBech32()}`);
console.log(`network     ${network}`);
console.log(`UTxOs       ${utxos.length} total, ${plan.inputs.length + plan.remaining} holding WHAT`);
console.log(`spendable   ${adaOf(spendable)}  <- what the block builder can use`);
console.log(`trapped     ${adaOf(plan.lovelaceIn)} across ${plan.inputs.length} UTxO(s) in this pass`);
console.log(`WHAT        ${whatOf(plan.what)}`);
console.log(`reclaims    ${adaOf(plan.reclaimed)} before fee`);
if (toArg) console.log(`WHAT to     ${toArg.trim()}`);
if (changeArg) console.log(`ada to      ${changeArg.trim()}  <- --change, not this wallet`);
if (plan.remaining > 0) {
  console.log(`remaining   ${plan.remaining} WHAT UTxO(s) left for the next pass (--max-inputs ${maxInputs})`);
}

if (plan.inputs.length < 2) {
  console.log(
    `\nnothing to do: ${plan.inputs.length} WHAT UTxO(s). A sweep of one would pay a fee to` +
      ` rebuild the UTxO it started from.`,
  );
  await provider.close();
  process.exit(0);
}
if (plan.reclaimed <= 0n) {
  console.log("\nnothing to do: these UTxOs carry no more ada than one output needs.");
  await provider.close();
  process.exit(0);
}

const destination = toArg ? Core.Address.fromBech32(toArg.trim()) : address;
const changeTo = changeArg ? Core.Address.fromBech32(changeArg.trim()) : undefined;

// Refused rather than submitted: an address on the wrong network parses, and
// the ledger rejects the whole transaction for paying it. Saying which one is
// wrong is cheaper than reading a `BadInputsUTxO` back out of Ogmios.
for (const [label, candidate] of [["--to", destination], ["--change", changeTo]] as const) {
  if (candidate && candidate.getProps().networkId !== networkIdOf(network)) {
    console.error(`the ${label} address is not on ${network}`);
    await provider.close();
    process.exit(1);
  }
}

// Inputs are added explicitly. The wallet's own selector would skip every one
// of them — refusing WHAT-holding UTxOs is exactly its job — so a sweep has to
// name them.
let builder = blaze.newTransaction();
// Overrides the change address `newTransaction` took from the wallet. One
// explicit output carries the WHAT and its min-ada; everything else is change,
// so this is the whole of what `--change` has to move.
if (changeTo) builder = builder.setChangeAddress(changeTo);
for (const utxo of plan.inputs) builder = builder.addInput(utxo);
builder = builder.payAssets(destination, new Core.Value(REWARD_LOVELACE, new Map([[what, plan.what]])));

if (dryRun) {
  console.log("\n--dry-run: nothing submitted");
  await provider.close();
  process.exit(0);
}

const tx = await builder.complete();
const signed = await blaze.signTransaction(tx);
const txId = await provider.postTransactionToChain(signed);
console.log(`\nsubmitted   ${txId.toString()}`);

const confirmed = await provider.awaitTransactionConfirmation(txId, 120_000);
console.log(confirmed ? "confirmed" : "not confirmed in time — it may still land");

if (confirmed) {
  const after = await provider.getUnspentOutputs(address);
  const spendableAfter = after
    .filter((u) => (u.output().amount().multiasset()?.get(what) ?? 0n) === 0n)
    .reduce((sum, u) => sum + u.output().amount().coin(), 0n);
  console.log(`spendable   ${adaOf(spendable)} -> ${adaOf(spendableAfter)}`);
  if (changeTo) {
    // Without this line the figure above reads as a loss: the ada this freed
    // left the wallet on purpose, and it is the only sweep that does.
    const arrived = await provider.getUnspentOutputs(changeTo);
    const total = arrived.reduce((sum, u) => sum + u.output().amount().coin(), 0n);
    console.log(`            the reclaimed ada went to --change, now holding ${adaOf(total)}`);
  }
}

await provider.close();
