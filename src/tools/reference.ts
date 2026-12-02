/**
 * Publish the validator as a reference script.
 *
 *   npm run reference -- --key <payment.skey> [--to script|wallet] [--network devnet]
 *
 * Every block transaction has to make the validator available to the ledger.
 * Carrying it inline costs its full size at the per-byte fee, on every block,
 * forever. Publishing it once into a UTxO's `scriptRef` field and referencing
 * that instead costs only Conway's `minFeeRefScriptCostPerByte`, which is
 * several times cheaper per byte, and it gives the transaction's size budget
 * back to the redeemer.
 *
 * This changes nothing about the chain. The script bytes and therefore the
 * script hash are identical either way, so publishing is purely a
 * transaction-construction optimisation and can be done at any point in a
 * chain's life. A chain with no published reference simply pays more.
 *
 * `--to` chooses who, if anyone, can take the reference away again:
 *
 *   script  (default) The script's own address, where nothing can spend it:
 *           the spend handler begins `expect Some(state) = datum` and this
 *           output has no datum at all, so every redeemer fails against it.
 *           The reference is permanent and any submitter can rely on it, at
 *           the cost of locking its min-ada deposit for good.
 *
 *   wallet  The hot wallet's own address, so the deposit stays recoverable by
 *           spending the output. Every other node's submissions then depend on
 *           this operator choosing not to — fine for a devnet or a chain with
 *           a single submitter, wrong for one where anyone can submit blocks.
 */

import { writeFileSync } from "node:fs";

import { Blaze, Core, cborToScript } from "@blaze-cardano/sdk";

import { OgmiosProvider } from "../chain/ogmios.js";
import { walletFromSigningKey } from "../chain/wallet.js";
import { artifactsPath, loadArtifacts, networkIdOf, type Artifacts } from "./blueprint.js";

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const keyPath = arg("key");
const network = (arg("network", "devnet") ?? "devnet") as Artifacts["network"];
const ogmiosUrl = arg("ogmios", "ws://127.0.0.1:1337")!;
const to = arg("to", "script")!;

if (!keyPath || (to !== "script" && to !== "wallet")) {
  console.error(
    "usage: npm run reference -- --key <payment.skey> [--to script|wallet]\n" +
      "       [--network devnet] [--ogmios ws://127.0.0.1:1337]\n\n" +
      "  --to script  (default) permanent, anyone can reference it, deposit locked\n" +
      "  --to wallet  deposit recoverable, but only while you choose not to spend it",
  );
  process.exit(1);
}

const artifacts = loadArtifacts(network);

const provider = new OgmiosProvider({ url: ogmiosUrl, networkId: networkIdOf(network) });
await provider.connect();

// Already published and still there? Then there is nothing to do, and
// re-publishing would lock a second deposit for no benefit.
if (artifacts.referenceScript) {
  const { txHash, index } = artifacts.referenceScript;
  const [existing] = await provider.resolveUnspentOutputs([
    new Core.TransactionInput(Core.TransactionId(txHash), BigInt(index)),
  ]);

  if (existing) {
    console.log(`already published at ${txHash}#${index}`);
    await provider.close();
    process.exit(0);
  }

  console.log(`recorded reference ${txHash}#${index} is gone from the chain; re-publishing`);
}

const wallet = await walletFromSigningKey(keyPath, provider, networkIdOf(network));
const address = await wallet.getChangeAddress();
console.log(`hot wallet   ${address.toBech32()}`);
console.log(`network      ${network}`);
console.log(`policy id    ${artifacts.scriptHash}`);

const script = cborToScript(artifacts.script, "PlutusV3");

// Sanity check before spending anything: the script in the artifacts must be
// the one the chain's identity was derived from.
if (script.hash() !== artifacts.scriptHash) {
  throw new Error(
    `the script in the artifacts hashes to ${script.hash()}, not ${artifacts.scriptHash}`,
  );
}

const size = Core.HexBlob(artifacts.script).toString().length / 2;
console.log(`script size  ${size} bytes`);

const target =
  to === "script" ? Core.Address.fromBech32(artifacts.scriptAddress) : address;

console.log(`publish to   ${target.toBech32()} (--to ${to})`);
if (to === "wallet") {
  console.log(
    "             the deposit stays recoverable, but every submitter's blocks\n" +
      "             depend on this UTxO surviving",
  );
}

const blaze = await Blaze.from(provider, wallet);

// `deployScript` builds the reference output: no datum, and the min-ada the
// output needs worked out from its own size. For a script this size that
// deposit is the bulk of the cost.
const tx = await blaze.newTransaction().deployScript(script, target).complete();

const signed = await blaze.signTransaction(tx);
const txId = (await provider.postTransactionToChain(signed)).toString();

console.log(`\nreference tx ${txId}`);
process.stdout.write("waiting for confirmation... ");
const confirmed = await provider.awaitTransactionConfirmation(
  Core.TransactionId(txId),
  180_000,
);
console.log(confirmed ? "on chain" : "TIMED OUT");

if (!confirmed) {
  console.error("\nthe reference transaction did not confirm; artifacts not changed");
  await provider.close();
  process.exit(1);
}

// Find which output carries the script. Coin selection adds a change output
// and nothing guarantees the ordering, so this is read back rather than
// assumed — the same reason `assertOutputLayout` exists in `../submit`.
const outputs = tx.body().outputs();
const index = outputs.findIndex((o) => o.scriptRef() !== undefined);
if (index < 0) throw new Error("no output in the reference transaction carries a script");

const deposit = outputs[index]!.amount().coin();

writeFileSync(
  artifactsPath(network),
  JSON.stringify({ ...artifacts, referenceScript: { txHash: txId, index } }, null, 2) + "\n",
);

console.log(`\nreference    ${txId}#${index}`);
console.log(
  `deposit      ${Number(deposit) / 1_000_000} ada, ` +
    (to === "script" ? "locked permanently" : "recoverable by spending this output"),
);
console.log(`wrote ${artifactsPath(network)}`);
await provider.close();
process.exit(0);
