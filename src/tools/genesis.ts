/**
 * Create a WHAT chain.
 *
 *   npm run genesis -- --key <payment.skey> --headline "..." [--network devnet]
 *
 * This runs once per chain, ever. In order:
 *
 *  1. Pick a UTxO from the hot wallet. That output reference becomes a
 *     validator parameter, which is what makes genesis unrepeatable: it is
 *     baked into the script hash and a UTxO can be spent only once.
 *  2. Build the genesis header. Its coinbase commitment carries the launch-day
 *     headline, in the spirit of Bitcoin's "Chancellor on brink" message
 *     (whitepaper section 4). Nothing on chain checks the headline; it is
 *     public and verifiable off chain, and the header carries no proof of work
 *     because there is no previous block to extend.
 *  3. Derive the script from (genesis UTxO, genesis header hash, T0). Its hash
 *     is the WHAT policy id and the address the tip will live at.
 *  4. Spend that UTxO, mint the state-thread token, write the first tip datum.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Blaze, Core } from "@blaze-cardano/sdk";

import { OgmiosProvider } from "../chain/ogmios.js";
import { walletFromSigningKey } from "../chain/wallet.js";
import { addressToCommitment } from "../chain/plutus.js";
import { buildCoinbase, merkleRoot } from "../what/coinbase.js";
import { displayHash, toHex } from "../what/hash.js";
import { headerHash, serialiseHeader } from "../what/header.js";
import { POW_LIMIT, TARGET_SPACING } from "../what/parameters.js";
import { encodeBits, targetForHashrate } from "../what/target.js";
import {
  artifactsPath,
  deriveArtifacts,
  networkIdOf,
  refuseToOverwrite,
  type Artifacts,
} from "./blueprint.js";
import { genesisTransaction } from "../submit/transactions.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const keyPath = arg("key");
const network = (arg("network", "devnet") ?? "devnet") as Artifacts["network"];
const ogmiosUrl = arg("ogmios", "ws://127.0.0.1:1337")!;
const headline = arg(
  "headline",
  "Proof of What? asks where the work goes when a second buyer appears",
)!;
const targetArg = arg("initial-target", "pow-limit")!;
const hashrateArg = arg("initial-hashrate");

if (!keyPath) {
  console.error(
    "usage: npm run genesis -- --key <payment.skey> [--headline '...'] [--network devnet]\n" +
      "       [--ogmios ws://127.0.0.1:1337]\n" +
      "       [--initial-hashrate <H/s> | --initial-target pow-limit|2^208|<integer>]",
  );
  process.exit(1);
}

// Before anything is spent: a genesis whose record cannot be written is a
// chain nobody can find the preimage of.
refuseToOverwrite(network);

/**
 * `--initial-hashrate` is the one to reach for on a devnet: it sets T0 where
 * the hashpower you actually have finds a block every ten minutes, so the
 * chain adjusts in both directions from block one.
 *
 * `--initial-target pow-limit` starts at the easiest target the protocol
 * allows, which sounds convenient and is not. A block there costs about two
 * hashes, so every hash a miner computes is also a block; share difficulty is
 * capped at block difficulty (a share may not be harder than a block), the
 * miner floods the server with hundreds of shares a second, and the server
 * closes the connection as abusive. The chain then stalls with nobody mining.
 * It also takes ~47 blocks of pure burst to climb back to any real rate.
 */
const initialTarget =
  hashrateArg !== undefined
    ? targetForHashrate(Number(hashrateArg), TARGET_SPACING / 1000)
    : targetArg === "pow-limit"
      ? POW_LIMIT
      : targetArg.startsWith("2^")
        ? 1n << BigInt(targetArg.slice(2))
        : BigInt(targetArg);

if (hashrateArg === undefined && initialTarget === POW_LIMIT) {
  console.warn(
    "warning: starting at the pow limit. A block costs ~2 hashes there, so the\n" +
      "         miner will be disconnected for flooding before the chain can adjust.\n" +
      "         Prefer --initial-hashrate <H/s> matching the hashpower you have.",
  );
}

const provider = new OgmiosProvider({ url: ogmiosUrl, networkId: networkIdOf(network) });
await provider.connect();

const wallet = await walletFromSigningKey(keyPath, provider, networkIdOf(network));
const address = await wallet.getChangeAddress();
console.log(`hot wallet   ${address.toBech32()}`);

const utxos = await provider.getUnspentOutputs(address);
if (utxos.length === 0) throw new Error(`${address.toBech32()} has no UTxOs — fund it first`);

// Largest first, so the chosen one comfortably covers fees and the tip's ada.
const seed = utxos.sort((a, b) =>
  Number(b.output().amount().coin() - a.output().amount().coin()),
)[0]!;

const genesisUtxo = {
  txHash: seed.input().transactionId().toString(),
  index: Number(seed.input().index()),
};
console.log(`genesis UTxO ${genesisUtxo.txHash}#${genesisUtxo.index}`);

// The genesis header. prev_hash is 32 zero bytes: there is nothing before it.
const genesisCoinbase = buildCoinbase({
  height: 0,
  address: addressToCommitment(address),
  extranonce: new Uint8Array(Buffer.from(headline, "utf8")),
});

const genesisHeader = serialiseHeader({
  version: 1,
  prevHash: new Uint8Array(32),
  merkleRoot: merkleRoot(genesisCoinbase),
  time: Math.floor(Date.now() / 1000),
  target: initialTarget,
  nonce: 0,
});
const genesisHashBytes = headerHash(genesisHeader);

console.log(`headline     "${headline}"`);
console.log(`genesis hash ${displayHash(genesisHashBytes)}`);

const artifacts = deriveArtifacts(
  network,
  genesisUtxo,
  toHex(genesisHashBytes),
  initialTarget,
);

console.log(`policy id    ${artifacts.scriptHash}`);
console.log(`tip address  ${artifacts.scriptAddress}`);
console.log(
  `T0           ${artifacts.initialTarget} (nBits ${toHex(encodeBits(initialTarget))})`,
);

const blaze = await Blaze.from(provider, wallet);

/**
 * Where the chain's history begins, read **before** the genesis transaction
 * is submitted.
 *
 * Chain-sync seeks by point and hands back the blocks that follow it, so a
 * point taken after genesis confirms would skip genesis itself. Taken here, it
 * is at or before the block genesis lands in, and a node can therefore sync
 * this chain's whole history from it with nothing supplied by hand —
 * `src/blocks/catchup.ts` is what uses it.
 */
const startTip = await provider.getTip();
const startPoint = { slot: startTip.slot, id: startTip.id };
console.log(`start point  slot ${startPoint.slot} (${startPoint.id.slice(0, 16)}…)`);

const { txId, state } = await genesisTransaction(blaze, provider, artifacts);

console.log(`\ngenesis tx   ${txId}`);
process.stdout.write("waiting for confirmation... ");
const confirmed = await provider.awaitTransactionConfirmation(
  Core.TransactionId(txId),
  180_000,
);
console.log(confirmed ? "on chain" : "TIMED OUT");

if (!confirmed) {
  console.error("\nthe genesis transaction did not confirm; artifacts not written");
  await provider.close();
  process.exit(1);
}

// Only record the chain once it exists, so a failed genesis leaves no
// artifacts file claiming a chain that was never created. The chain now exists
// whatever happens, so if a file appeared while this one confirmed, keep both
// rather than refusing and losing this chain's record instead.
mkdirSync(join(root, "artifacts"), { recursive: true });
const recordPath = existsSync(artifactsPath(network))
  ? artifactsPath(`${network}-${txId.slice(0, 8)}`)
  : artifactsPath(network);
writeFileSync(
  recordPath,
  JSON.stringify(
    {
      ...artifacts,
      startPoint,
      genesisTx: txId,
      headline,
      // The preimage of genesisHash, so anyone can check it commits the
      // headline: sha256d(genesisHeader) == genesisHash, and the header's
      // merkle root is sha256d(genesisCoinbase).
      genesisHeader: toHex(genesisHeader),
      genesisCoinbase: toHex(genesisCoinbase),
    },
    null,
    2,
  ) + "\n",
);

console.log(`\nchain is live at height ${state.blockNumber}`);
console.log(`wrote ${recordPath}`);
await provider.close();
process.exit(0);
