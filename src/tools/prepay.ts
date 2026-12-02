/**
 * Prepaid mining fees: derive an address, see what is in it, take it back.
 *
 *   npm run prepay -- derive  --payout <addr> --endpoint <addr> --price 2000000
 *   npm run prepay -- status  --payout <addr> --endpoint <addr> --price 2000000
 *   npm run prepay -- reclaim --payout <addr> --endpoint <addr> --price 2000000 \
 *                             --key miner.skey [--keep <lovelace>]
 *
 * **Funding needs none of this.** A prepay carries no datum, so topping one up
 * is an ordinary transfer from any wallet to the address `derive` prints — a
 * phone, an exchange withdrawal, a hardware wallet. That is the point of the
 * design: the only thing a miner has to get right is the derivation, and
 * `derive` is here so they can check an endpoint's published figures
 * themselves rather than trusting an address they were handed.
 *
 * An address handed to you encodes somebody else's choice of all four
 * parameters. One you derived encodes yours.
 */

import { Blaze, Core } from "@blaze-cardano/sdk";

import { OgmiosProvider } from "../chain/ogmios.js";
import {
  canFundABlock,
  derivePrepay,
  MIN_CHANGE_LOVELACE,
  priceFloor,
  knownPolicy,
  readPrepay,
  reclaimSignerProblem,
  reclaimTransaction,
  type PrepayChain,
} from "../chain/prepay.js";
import { credentialOf } from "../chain/plutus.js";
import { keyHashOf, walletFromSigningKey } from "../chain/wallet.js";
import { loadArtifacts, networkIdOf } from "./blueprint.js";

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const command = process.argv[2];
const network = arg("network", "devnet")!;
const ogmiosUrl = arg("ogmios", "ws://127.0.0.1:1337")!;
const payoutArg = arg("payout");
const endpointArg = arg("endpoint");
const priceArg = arg("price");
const keyPath = arg("key");
/**
 * The stake half of `--key`'s address, when `--key` came from a recovery phrase.
 *
 * A wallet like that keeps its ada at a base address, and the payment key alone
 * names an enterprise one that has never held anything. The key never signs
 * here; it only says which address to spend from.
 */
const stakeKeyPath = arg("stake-key");
const keepArg = arg("keep", "0")!;
/**
 * Build the reclaim that takes nothing, to find out whether the key can sign.
 *
 * Everything but the fee goes back to the prepay, so `Reclaim(3)`'s bound is
 * `0 <= 0` with nothing reaching the payout address. What it settles is the one
 * question that otherwise costs a whole balance to ask — whether this key
 * satisfies `Reclaim(0)` — for the price of a fee. What it cannot settle is
 * whether `payout` is an address the miner controls; only a reclaim that
 * arrives there shows that, which is the ordinary advice about a new address
 * and the ordinary way to take it.
 */
const prove = process.argv.includes("--prove");
/**
 * Who may reclaim, if not the payout address itself.
 *
 * A bech32 address — its payment credential is taken — or a bare 28-byte key
 * hash in hex. Omit it and the payout address's own credential is the authoriser,
 * which is the arrangement that existed before this was a parameter.
 */
const authoriserArg = arg("authoriser");

const usage =
  "usage: npm run prepay -- <derive|status|reclaim> --payout <addr> --endpoint <addr> --price <lovelace>\n" +
  "       [--network devnet] [--ogmios ws://127.0.0.1:1337] [--policy <id>]\n\n" +
  "  derive    print the address to fund, and the terms it encodes\n" +
  "            --key <file> checks that key can authorise a reclaim, offline,\n" +
  "            before you send anything. Costs nothing; do it once.\n" +
  "  status    what is in it, and how many blocks that funds\n" +
  "  reclaim   take it back — needs --key (the AUTHORISER's key)\n" +
  "            --keep <lovelace> leaves that much behind\n" +
  "            --prove takes nothing: spends only a fee to show the key signs\n" +
  "            --stake-key <file> if --key is a wallet's, not this node's: see below\n\n" +
  "  --payout      the address your coinbase commits: the one in your rig\n" +
  "  --authoriser  who may reclaim, if not --payout itself. An address or a key\n" +
  "                hash. A reclaim still pays --payout, so this key only ever\n" +
  "                signs and never receives. Losing it loses the balance, since\n" +
  "                --payout cannot authorise alone once you set this, and it\n" +
  "                needs a little ada of its own for collateral.\n" +
  "                To mine against a nominated authoriser, put it in your Stratum\n" +
  "                username after a +:  <payout>+<this hash>  (and .rig1 still\n" +
  "                works). An endpoint derives your prepay from four facts and\n" +
  "                cannot guess the fifth, so without the + it reads a different\n" +
  "                address and refuses you. If you only set this because you\n" +
  "                cannot export your wallet's payment key, deriving it from the\n" +
  "                recovery phrase is simpler: 1852H/1815H/0H/0/0, --stake-key\n" +
  "                from /2/0, and leave this unset.\n" +
  "  --endpoint    the endpoint allowed to draw up to the agreed block price, as\n" +
  "                published by its operator\n" +
  "  --price       the agreed price of one block, in lovelace\n" +
  "  --policy      the chain's policy id, if you have no artifacts/<network>.json\n" +
  "  --prove       build the reclaim that takes nothing home: the balance goes\n" +
  "                back to the prepay and only the fee is spent. Run it before a\n" +
  "                real reclaim to find out whether --key can authorise one. It\n" +
  "                proves nothing about --payout; for that, reclaim a little and\n" +
  "                watch it arrive, as you would with any new address.\n" +
  "  --stake-key   the stake key of --key's wallet. A key recovered from a wallet's\n" +
  "                recovery phrase holds its ada at a base address, and --key alone\n" +
  "                names an enterprise one that has never held anything. Derive\n" +
  "                both at 1852H/1815H/<account>H/0/0 and /2/0, convert with\n" +
  "                `cardano-cli key convert-cardano-address-key`. It never signs.\n\n" +
  "  All five are baked into the address, so every (chain, payout, authoriser,\n" +
  "  endpoint, price) has its own. Deriving it yourself is how you check the\n" +
  "  terms — an address handed to you encodes somebody else's choice of them.";

if (
  !command ||
  !["derive", "status", "reclaim"].includes(command) ||
  !payoutArg ||
  !endpointArg ||
  priceArg === undefined
) {
  console.error(usage);
  process.exit(1);
}
if (command === "reclaim" && !keyPath) {
  console.error(
    "reclaim needs --key: the signing key for the AUTHORISER, which is --authoriser when\n" +
      "you set one and the payout address otherwise\n\n" + usage,
  );
  process.exit(1);
}

const ada = (n: bigint) => `${(Number(n) / 1e6).toFixed(6)} ADA`;

// The policy id, from `artifacts/<network>.json` or stated outright.
//
// `--policy` is here for the same reason `edge.ts` takes one: a derivation
// needs the chain's identity and nothing else, while that file is the only
// record of a genesis preimage and stays on the box that ran genesis. An
// endpoint's miners have to be able to check the terms, and they will never
// have the artifact. Publishing the policy id costs nothing — it is on chain
// in every block — and stating it explicitly is also what pins the derivation
// against the right chain (PP-02): a prepay derived against a policy no chain
// uses is drainable by its named spender with no block at all.
const policyArg = arg("policy");
const chain: PrepayChain = policyArg
  ? { network: network as PrepayChain["network"], scriptHash: policyArg.trim() }
  : loadArtifacts(network);
const networkId = networkIdOf(network);

if (policyArg && !/^[0-9a-f]{56}$/.test(chain.scriptHash)) {
  console.error("--policy must be a 28-byte script hash, 56 hex characters");
  process.exit(1);
}

const payout = Core.Address.fromBech32(payoutArg!.trim());
const endpoint = Core.Address.fromBech32(endpointArg!.trim());
for (const [label, address] of [["payout", payout], ["endpoint", endpoint]] as const) {
  if (address.getProps().networkId !== networkId) {
    // Worth refusing rather than deriving: the address would be valid, fund
    // fine, and every block it paid would be rejected by the ledger.
    console.error(`the ${label} address is not on ${network}`);
    process.exit(1);
  }
}

const blockFee = BigInt(priceArg!);
/**
 * The authoriser, from `--authoriser` or defaulting to the payout address.
 *
 * Accepts an address because that is what a miner has to hand, and a bare key
 * hash because a nominated authoriser may be a key with no address anybody uses.
 */
const authoriser =
  authoriserArg === undefined
    ? undefined
    : /^[0-9a-f]{56}$/i.test(authoriserArg.trim())
      ? ({ kind: "key", hash: authoriserArg.trim().toLowerCase() } as const)
      : credentialOf(Core.Address.fromBech32(authoriserArg.trim()));

const instance = derivePrepay(chain, {
  payout,
  ...(authoriser ? { authoriser } : {}),
  spender: endpoint,
  blockFee,
});

console.log(`network     ${network}`);
// The one line a miner cannot check against anything, and the one whose being
// wrong is unbounded: a prepay derived against a policy id that is not a real
// chain's is drainable by its named endpoint with no block at all (PP-02). So
// say whether this id is the one the network is known to have, rather than
// printing it and leaving the reader to wonder.
const pinnedPolicy = knownPolicy(network);
console.log(
  `policy id   ${chain.scriptHash}` +
    (pinnedPolicy && pinnedPolicy === chain.scriptHash
      ? `  <- ${network}'s, pinned in this tooling`
      : policyArg
        ? "  <- as given, and nothing here knows it"
        : "  <- from artifacts/, and nothing here knows it"),
);
if (!pinnedPolicy) {
  console.log(
    `            Check it against where ${network} publishes its policy id. An\n` +
      `            address derived against the wrong chain has no rule on it: the\n` +
      `            endpoint can mint its own token called WHAT and draw the price\n` +
      `            with no block. This is the one parameter you cannot verify by\n` +
      `            reading the address.`,
  );
}
console.log(`payout      ${payout.toBech32()}`);
// Always printed, even when it is the default, because it is a parameter of the
// address and a miner checking terms has to see every one of them.
const nominated = instance.authoriser.hash !== credentialOf(payout).hash;
console.log(
  `authoriser  ${instance.authoriser.hash}` +
    (nominated
      ? "  <- nominated: this key reclaims, and the balance still goes to payout"
      : "  <- the payout address's own: it reclaims"),
);
if (nominated) {
  // Everything below is said here because this is the last moment the choice is
  // free. After the transfer it is an address with ada in it that no endpoint
  // reads (PP2-01) and that possibly nobody can sign for (PP2-08), and the
  // refusal a rig then shows names a *different* address — the trap rather than
  // the way out.
  if (instance.authoriser.kind === "key") {
    // The hash as an address, because a key hash is 56 characters nobody reads
    // and an address is a thing a miner either recognises or does not. A
    // transposed character is a credential nobody can sign for, and `Reclaim(0)`
    // is `consented(authoriser)` with no other path: the balance would be
    // unreclaimable for good (design.md §B PP2-08).
    const asAddress = new Core.Address({
      type: Core.AddressType.EnterpriseKey,
      networkId,
      paymentPart: {
        type: Core.CredentialType.KeyHash,
        hash: instance.authoriser.hash as Core.Hash28ByteBase16,
      },
    });
    console.log(`            that key is ${asAddress.toBech32()}`);
    console.log(
      `            CHECK IT. If you do not recognise that address you cannot sign\n` +
        `            for it, and a balance here would be unreclaimable: the validator\n` +
        `            asks this credential and nothing else.`,
    );
  }
  console.log(
    `            It also needs a little ada of its own, for the collateral any\n` +
      `            Plutus spend posts — a prepay cannot back its own script.`,
  );
  // The one instruction a nominated authoriser makes necessary. An endpoint
  // derives from four facts and cannot guess the fifth, so a username without
  // the `+` points it at the default address and the miner is refused while
  // their ada sits safely somewhere nobody looks (PP2-01).
  console.log(
    `\nmine as     ${payout.toBech32()}+${instance.authoriser.hash}`,
  );
  console.log(
    `            That is your Stratum username. Without the + an endpoint reads\n` +
      `            the default-authoriser address instead and will refuse you, with\n` +
      `            your ada sitting safely somewhere it never looks. A worker label\n` +
      `            still works: add .rig1 or #group on the end.`,
  );
}
console.log(`endpoint    ${endpoint.toBech32()}`);
console.log(`price       ${ada(blockFee)} a block`);
if (blockFee === 0n) {
  console.log(`            a price of zero: the endpoint funds blocks and takes nothing`);
} else if (blockFee < priceFloor()) {
  console.log(
    `            BELOW the ~${ada(priceFloor())} a block costs its submitter — an endpoint` +
      `\n            would lose money on every block and will probably refuse to serve`,
  );
}
console.log(`\nprepay      ${instance.address.toBech32()}`);
console.log(`script hash ${instance.scriptHash}`);

// A script payout with the default authoriser is a prepay nobody can reclaim
// with this tool: the authoriser is then the script's own credential, and a
// script consents by spending one of its own UTxOs rather than by signing
// (design.md §B PP-09). The validator is fine with it — `consented` handles a
// `Script` credential correctly — so this is a warning and not a refusal, and
// it belongs here, before the transfer, rather than at reclaim time.
if (!nominated && credentialOf(payout).kind === "script") {
  console.log(
    `\nNOTE        your payout address is a script, so the default authoriser is\n` +
      `            that script's credential. \`npm run prepay -- reclaim\` signs with\n` +
      `            a key and cannot authorise for a script: a reclaim here needs a\n` +
      `            transaction built around the script itself. Nominate --authoriser\n` +
      `            with a key you hold if you want the tool to be able to do it.`,
  );
}

if (command === "derive") {
  // `--key` on `derive` is the check that costs nothing: no chain, no fee, no
  // transaction. The key hash is a fact about the file, so a miner can settle
  // "can this key authorise a reclaim from the address I am about to fund"
  // *before* sending ada, which is the only real defence against a credential
  // typed by hand (design.md §B PP2-08).
  if (keyPath) {
    const signs = await keyHashOf(keyPath);
    if (signs === instance.authoriser.hash) {
      console.log(`\nkey         ${keyPath} signs as ${signs}`);
      console.log(`            which is this prepay's authoriser: it can reclaim.`);
    } else {
      console.error(`\nkey         ${keyPath} signs as ${signs}`);
      console.error(
        `            but this prepay's authoriser is ${instance.authoriser.hash}.\n` +
          `            That key cannot reclaim from this address. Do not fund it.\n` +
          `            Either you meant --authoriser ${signs}, or the key is not the\n` +
          `            one you think it is.`,
      );
      // No provider to close: `derive` runs before Ogmios is opened at all,
      // which is also why this check works with no chain in reach.
      process.exit(1);
    }
  }
  console.log(
    `\nSend ada to the address above from any wallet — it takes no datum, so an\n` +
      `ordinary transfer is all it is. Check the lines above against what your\n` +
      `endpoint published before you do` +
      (keyPath ? `.` : `, and pass --key <file> to prove you\ncan reclaim it.`),
  );
  process.exit(0);
}

const provider = new OgmiosProvider({ url: ogmiosUrl, networkId });
await provider.connect();
const balance = await readPrepay(provider, instance);

console.log(`\nbalance     ${ada(balance.lovelace)} across ${balance.utxos.length} UTxO(s)`);
if (balance.draw) {
  console.log(`largest     ${ada(balance.draw.output().amount().coin())}  <- what a block draws on`);
}
console.log(
  `funds       ${balance.blocks === Number.POSITIVE_INFINITY ? "unlimited" : balance.blocks} more block(s)`,
);
if (balance.stranded > 0n) {
  // A balance is cleanly spendable when it is a whole number of blocks, or
  // leaves a remainder large enough to stand as an output on its own. Between
  // those, the tail cannot buy a block — so report it rather than letting it
  // show up as a balance that mysteriously funds one block fewer than it looks
  // like it should.
  console.log(`stranded    ${ada(balance.stranded)}  <- cannot buy a block; reclaimable any time`);
}
if (!canFundABlock(balance, blockFee)) {
  console.log(
    `\nThis cannot fund a block at ${ada(blockFee)}. A block draws on one UTxO —\n` +
      `only one prepay input may appear in a transaction — and the draw has to\n` +
      `leave either nothing or an output above ~${ada(MIN_CHANGE_LOVELACE)}. So a balance spread\n` +
      `thin, or sitting just above the price, holds ada it cannot spend. Top up\n` +
      `in one transfer rather than several small ones, or reclaim it.`,
  );
}

if (command === "status") {
  await provider.close();
  process.exit(0);
}

// reclaim
const keep = BigInt(keepArg);
if (!balance.draw) {
  console.log("\nnothing to reclaim");
  await provider.close();
  process.exit(0);
}

const wallet = await walletFromSigningKey(keyPath!, provider, networkId, stakeKeyPath);
const signer = await wallet.getChangeAddress();
// The validator checks `authoriser`, which since 2026-11-10 need not be the payout
// address's credential — so this asks `reclaimSignerProblem` rather than
// comparing against `--payout`, which refused the one key that can authorise.
// A key the validator will not accept is an opaque script failure with nothing
// to read, which is why it is caught before anything is built.
const problem = reclaimSignerProblem(instance, signer);
if (problem) {
  console.error(`\n${problem}`);
  await provider.close();
  process.exit(1);
}

// The signature authorises, and the fee comes out of the balance — but this
// wallet still has to hold ada, for **collateral**: a Plutus spend needs it,
// and it must sit at a key address, which a prepay is not. So the balance pays
// the fee and the authoriser's wallet backs the script, and only the second of
// those is what an empty wallet fails on. It fails deep inside coin selection,
// where the error names a shortfall and not the reason for it — and the common
// reason is a payment key recovered without its stake key, which points at an
// address the wallet has never used.
//
// This is why `prepay.ak` and `OPERATING.md` saying a nominated authoriser
// "needs no ada of its own" is not quite true; see design.md §B PP2-16.
console.log(`\nsigner      ${signer.toBech32()}`);
if ((await wallet.getUnspentOutputs()).length === 0) {
  console.error(
    `\nthat address holds nothing, so there is no ada to post as collateral.` +
      `\nA Plutus spend needs it, and it has to sit at a key address — the prepay\n` +
      `cannot back its own script. The fee itself comes out of the balance.` +
      (stakeKeyPath
        ? `\nCheck it against the wallet you expect to be spending from.`
        : `\nIf --key came from a recovery phrase, this is its enterprise address and\n` +
          `not the one the wallet shows. Pass --stake-key to spend from the base one.`),
  );
  await provider.close();
  process.exit(1);
}

const blaze = await Blaze.from(provider, wallet);
const { txId, reclaimed } = await reclaimTransaction(blaze, instance, balance.draw, { keep, prove });
if (prove) {
  console.log(
    `\nproving     the balance goes back to the prepay; only the fee is spent.` +
      `\n            A success says this key satisfies Reclaim(0). It says nothing` +
      `\n            about ${payout.toBech32().slice(0, 24)}… — only a reclaim that arrives` +
      `\n            there can tell you that address is yours.`,
  );
} else {
  console.log(`\nreclaiming  ${ada(reclaimed)} to ${payout.toBech32()}`);
  if (keep > 0n) console.log(`            leaving ${ada(keep)} at the prepay`);
}
console.log(`submitted   ${txId}`);

const confirmed = await provider.awaitTransactionConfirmation(Core.TransactionId(txId), 120_000);
console.log(confirmed ? "confirmed" : "not confirmed in time — it may still land");

// What is left, read rather than inferred.
//
// A reclaim spends **one** UTxO, and the tool printed "reclaiming <amount>"
// against the largest without saying anything about the rest — so a miner whose
// balance was spread across several read a line that looked like the whole of
// it and walked away from the remainder (design.md §B PP-08). One read says the
// true thing.
if (confirmed) {
  const left = await readPrepay(provider, instance);
  if (left.lovelace === 0n) {
    console.log(`remaining   nothing: the prepay is empty`);
  } else {
    console.log(
      `remaining   ${ada(left.lovelace)} across ${left.utxos.length} UTxO(s)` +
        `\n            Run reclaim again to take the next one. A reclaim spends one` +
        `\n            UTxO, because the validator allows one prepay input per` +
        `\n            transaction.`,
    );
  }
}
await provider.close();
