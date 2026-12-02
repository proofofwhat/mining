/**
 * Prepaid mining fees, off chain.
 *
 * `prepay/validators/prepay.ak` is the whole of the rule. This derives the
 * address a miner funds, reads what is in it, and builds the one transaction
 * the miner ever needs — the reclaim. Drawing on a balance happens inside the
 * block transaction, in `../submit/transactions.ts`.
 *
 * ## The agreement is the address
 *
 * There is no registry, no datum and no on-chain record of who agreed to what.
 * All five parameters are baked into the script hash, so **every (chain, payout
 * address, authoriser, endpoint, price) has its own address**. Funding one is an
 * ordinary transfer from any wallet, which is the point: a miner needs no
 * tooling, no signing key beside a CLI, and nothing to get wrong beyond the
 * derivation itself.
 *
 * That is also the one thing they must get right. An address handed to you
 * encodes somebody else's choice of all five; one you derived yourself encodes
 * yours. `npm run prepay -- derive` exists so a miner can check an endpoint's
 * published figures against the address they are about to send ada to.
 *
 * ## The price has a floor
 *
 * A block costs its submitter `REWARD_LOVELACE` — 1.5 ada riding with the
 * reward — plus the Cardano fee, about 0.316 at mainnet pricing. An agreed
 * price below that loses the endpoint money on every block, so it would simply
 * stop submitting; `priceFloor` is what the tooling warns against rather than a
 * rule the validator enforces. The validator does not care, and deliberately:
 * a price of zero is a legitimate agreement where the endpoint serves for
 * nothing and takes its return in WHAT's value.
 */

import { Core, applyParams, cborToScript, type Blaze, type Wallet } from "@blaze-cardano/sdk";

import type { OgmiosProvider } from "./ogmios.js";
// The reference format, not a second spelling of it: the follower keys its maps
// on these strings, so a copy here that drifted would silently stop matching.
import { outputRef } from "./follower.js";
import {
  addressToPlutusData,
  credentialOf,
  credentialToPlutusData,
  type Credential,
} from "./plutus.js";
import { REWARD_LOVELACE } from "../submit/transactions.js";
import { fromHex } from "../what/hash.js";
import { lockedParameters, lockedValidator, networkIdOf } from "../tools/blueprint.js";
import type { Artifacts } from "../tools/blueprint.js";

/** The blueprint title of the prepay spend handler. */
export const PREPAY_VALIDATOR = "prepay.prepay.spend";

/**
 * What one block costs its submitter, and therefore the least an agreed price
 * can be without the endpoint losing money on every block.
 *
 * The fee half is a measurement, not a protocol constant — 0.316 ada at
 * mainnet pricing in October 2026 — so this is advice to an operator setting a
 * price, not a rule. Script execution dominates it, which is why publishing
 * the validator as a reference script is what moves the number.
 */
export const MEASURED_BLOCK_FEE = 320_000n;
export const priceFloor = (): bigint => REWARD_LOVELACE + MEASURED_BLOCK_FEE;

/**
 * Read an agreed price off the command line, or decide there is none.
 *
 * Shared by `tools/collector.ts` and `tools/edge.ts` because both halves have
 * to reach the same answer from the same string — a price they disagree on is
 * refused at `hello`, and the two parsers disagreeing would be a way to cause
 * that with one setting.
 *
 * Three outcomes, and the third is why this is a function. **Absent or empty is
 * no price**, which is configuration 5: a systemd unit passing
 * `--prepay-price ${WHAT_PREPAY_PRICE}` with the variable unset expands to the
 * flag and nothing, and that has to mean "serves for nothing" rather than
 * crash. **All digits is the price.** **Anything else is fatal**, including the
 * case this is really guarding: an empty expansion mid-command leaves the next
 * flag sitting where the value should be, so `--prepay-price` would read
 * `--max-connections` as its figure. Accepting that quietly would charge
 * nothing while the operator believed otherwise, which is the shape of the
 * omission that turned configuration 2 into 5 for every miner once already.
 */
export function readPrice(raw: string | undefined): bigint | undefined {
  const value = raw?.trim();
  if (value === undefined || value === "") return undefined;
  if (!/^\d+$/.test(value)) {
    throw new Error(
      `--prepay-price wants lovelace as digits, not ${JSON.stringify(value)}. ` +
        "Leave it out altogether to fund every block yourself.",
    );
  }
  return BigInt(value);
}

/**
 * `--prepay-price` as it actually arrives, including the way it goes wrong.
 *
 * `readPrice` is right that absent and empty both mean "no price": a systemd
 * unit passing `--prepay-price ${WHAT_PREPAY_PRICE}` with the variable unset
 * expands to the flag and nothing, and a free endpoint saying `0` and a free
 * edge saying nothing have to agree rather than refuse each other.
 *
 * The cost is on the other side of that coin. The `hello` check exists to catch
 * a price the two halves **disagree** on, and the commonest misconfiguration is
 * not a disagreement: it is the variable unset on *both* units, read as zero by
 * both, agreed at `hello`, and printed as "free, this wallet funds every block"
 * in a log nobody is reading. That is configuration 5 for every miner, and it
 * is the shape of the omission `readPrice`'s own docstring says turned
 * configuration 2 into 5 once already (design.md §B PP2-07).
 *
 * So the two spellings of "no price" are separated here, because one of them is
 * a choice and the other is an accident:
 *
 * - **flag absent** — configuration 5, deliberately. Serve for nothing.
 * - **flag present with nothing after it** — an expansion that vanished. Fatal,
 *   for the same reason a non-digit value is: accepting it quietly charges
 *   nothing while the operator believes otherwise.
 *
 * A value that is present but not digits still goes to `readPrice` and still
 * throws, which already covers the case where the next flag lands where the
 * figure should be.
 *
 * `LinkSpec.prepay` solved this inside the code — "**Required and nullable** …
 * A caller has to say which configuration each link means" — and this is the
 * command line carrying the same requirement.
 */
export function readPriceFlag(argv: readonly string[]): bigint | undefined {
  const at = argv.indexOf("--prepay-price");
  if (at < 0) return undefined;
  const raw = argv[at + 1];
  if (raw === undefined || raw.trim() === "") {
    throw new Error(
      "--prepay-price was given with no figure after it. If the value came from a\n" +
        "variable, it is unset: the flag expanded to nothing and this node would have\n" +
        "served every miner for free while you believed it was charging them.\n" +
        "Pass a figure in lovelace, or leave the flag out altogether to mean free.",
    );
  }
  return readPrice(raw);
}

export interface PrepayTerms {
  /** The miner's payout address, exactly as their coinbase commits it. */
  payout: Core.Address;
  /**
   * The credential allowed to reclaim the balance. Defaults to the payout
   * address's own, which is the arrangement that existed before this was a
   * parameter.
   *
   * Split from `payout` on 2026-11-10, because one parameter doing both jobs
   * forced a miner whose rewards go to a wallet they cannot export a key from
   * — Lace, Eternl, a hardware device — to choose between receiving where they
   * want and being able to get their ada back. Nominate a throwaway key here
   * and both work: a reclaim still **pays the payout address**, so the
   * nominated key authorises without ever receiving anything, and the fee comes
   * out of the balance rather than out of it. It does need enough ada to post
   * collateral, which a prepay cannot do for itself — see design.md §B PP2-16.
   *
   * The cost of nominating one is that the payout credential stops being able
   * to authorise alone, so losing the nominated key loses the balance. That is
   * why this defaults rather than being required.
   */
  authoriser?: Credential;
  /**
   * The endpoint allowed to draw up to the agreed block price. Its payment
   * credential.
   */
  spender: Core.Address;
  /** The agreed price of one block, in lovelace. */
  blockFee: bigint;
}

/** The credential that may reclaim: the one given, or the payout's own. */
export const authoriserOf = (terms: PrepayTerms): Credential =>
  terms.authoriser ?? credentialOf(terms.payout);

/**
 * What a derivation needs out of `artifacts/<network>.json`: the policy id and
 * the network, and nothing else.
 *
 * Narrowed on purpose. A miner has to derive the address they are about to send
 * ada to, and that file is the only record of a chain's genesis preimage — it
 * lives on the box that ran genesis and travels by hand. Requiring it would
 * make the check an endpoint's miners cannot perform. The policy id is public:
 * it is the chain's identity, printed by every tool and on chain in every
 * block.
 */
export type PrepayChain = Pick<Artifacts, "network" | "scriptHash">;

/**
 * The policy id each chain is known to have, so a wrong one cannot be derived
 * against.
 *
 * **This is the parameter whose being wrong is unbounded** (design.md §B PP-02).
 * The other four make a bad agreement; `what_policy` makes a balance with no
 * rule on it at all. `Submit(1)` infers "this is a block" from a positive mint
 * under this policy, and the inference is sound for a real chain's id — against
 * anything else the named spender mints one token of their own policy called
 * `WHAT`, sends it to the miner, and draws the price. Repeatably, with no
 * header, no work and no chain involved.
 *
 * Nothing in the validator can check it: the parameter *is* the claim. So it is
 * checked here, where a typo still costs nothing.
 *
 * A network absent from this table derives freely — that is a devnet, whose
 * genesis is run per machine and whose id is different every time. A network
 * present must match. **`mainnet` is present and empty on purpose**: there is no
 * mainnet chain yet, so every mainnet derivation is against an id nobody can
 * have published, and refusing is the only honest answer until genesis fills
 * it in.
 */
export const KNOWN_POLICIES: Record<string, string | null> = {
  preview: "af786bdfbbca193ceb8352b40576471c0ddca6d6261762448ad0397f",
  // Filled by whoever runs mainnet genesis, in the same commit that publishes
  // it in the paper and on the site. Until then a mainnet derivation is a
  // mistake by definition.
  mainnet: null,
};

/** The policy id this network is pinned to, if it is pinned at all. */
export function knownPolicy(network: string): string | null | undefined {
  return Object.prototype.hasOwnProperty.call(KNOWN_POLICIES, network)
    ? KNOWN_POLICIES[network]
    : undefined;
}

/**
 * Refuse a derivation against a policy id the named chain does not have.
 *
 * Separate and exported so `derive` can say which case it hit, and so the rule
 * is testable without a chain.
 */
export function assertKnownPolicy(network: string, scriptHash: string): void {
  const pinned = knownPolicy(network);
  if (pinned === undefined) return;
  if (pinned === null) {
    throw new Error(
      `there is no published ${network} policy id yet, so this derivation is against\n` +
        `an id nobody can have given you. A prepay whose what_policy is not a real\n` +
        `chain's is drainable by its named endpoint with no block at all — see PP-02.\n` +
        `Wait for ${network} genesis, and take the policy id from where it is published.`,
    );
  }
  if (scriptHash !== pinned) {
    throw new Error(
      `that is not the ${network} policy id.\n` +
        `  given  ${scriptHash}\n` +
        `  ${network}  ${pinned}\n` +
        `A prepay derived against the wrong chain has no rule on it: the endpoint can\n` +
        `mint its own token called WHAT and draw the price with no block (PP-02). Check\n` +
        `the id against where the chain publishes it, not against what you were handed.`,
    );
  }
}

export interface PrepayInstance extends PrepayTerms {
  /** The credential that may reclaim, resolved. Never undefined here. */
  authoriser: Credential;
  /** The applied script, CBOR hex. */
  script: string;
  scriptHash: string;
  /** Where the miner sends ada. */
  address: Core.Address;
}

/**
 * Derive the address for one agreement.
 *
 * The parameter encodings are the ones in `./plutus.ts`, not ones inferred
 * from the blueprint's type annotations — the same reason `deriveArtifacts`
 * takes that path. `payout` in particular must serialise to exactly the bytes
 * a coinbase commits, because `prepay.ak` compares
 * `builtin.serialise_data(payout)` against the payout output's address and
 * `what.ak` compares the same serialisation against the coinbase. One
 * encoding, pinned by `test/plutus.test.ts` against the Aiken fixture, is what
 * makes the two validators agree on who the miner is.
 */
/**
 * The blueprint's parameter names and this file's values have to be the same
 * set, or the derivation stops.
 *
 * A parameter renamed, added or removed in `prepay.ak` would otherwise apply
 * values to the wrong slots or leave a slot unapplied, and neither fails: both
 * produce a valid script at an address nobody else computes, which is a miner's
 * ada somewhere nothing reads. So it is a loud error at derivation.
 *
 * Separate from `derivePrepay` because the lock is read through a module
 * binding, and the only honest way to test a disagreement is to hand one over.
 */
export function assertParameterNames(declared: string[], known: string[]): void {
  const missing = declared.filter((name) => !known.includes(name));
  const unused = known.filter((name) => !declared.includes(name));
  if (declared.length === 0 || missing.length > 0 || unused.length > 0) {
    throw new Error(
      `the prepay validator's parameters and this derivation disagree: the blueprint ` +
        `declares [${declared.join(", ")}] and this knows how to build [${known.join(", ")}]` +
        (missing.length > 0 ? `; no value for ${missing.join(", ")}` : "") +
        (unused.length > 0 ? `; nothing wants ${unused.join(", ")}` : "") +
        ". Deriving anyway would put a miner's ada at an address nobody computes.",
    );
  }
}

export function derivePrepay(artifacts: PrepayChain, terms: PrepayTerms): PrepayInstance {
  if (terms.blockFee < 0n) throw new Error("a block price cannot be negative");
  // Before anything else, because the policy id is the one parameter a miner
  // cannot check for themselves and the one whose being wrong is unbounded.
  assertKnownPolicy(artifacts.network, artifacts.scriptHash);

  // The committed lock, never `aiken build`: this runs on a serving path —
  // once per miner at authorize, once per block at submission — and a collector
  // shelling out to a toolchain it may not have is how the Preview endpoint
  // refused its first prepaid miner with `spawnSync aiken ENOENT`.
  const { compiledCode } = lockedValidator(PREPAY_VALIDATOR);
  const authoriser = authoriserOf(terms);

  // **Applied by name, in the order the blueprint declares.**
  //
  // `applyParams` is positional and a wrong order does not fail. It builds a
  // valid script with the meanings swapped — put `authoriser` where `spender`
  // goes and the endpoint may reclaim a miner's balance while the miner may
  // draw on it, from an address that looks perfectly ordinary. Worse, both
  // sides derive through this function, so the miner and the endpoint would
  // agree on the address and nothing would look wrong until a reclaim.
  //
  // This used to be a positional call with the order in a comment, guarded by a
  // test that compared the lock's recorded names against a list written out by
  // hand — two statements about the Aiken source, and nothing at all about this
  // call (design.md §B PP2-05). Reordering two arguments here kept the suite
  // green.
  //
  // So the order is not stated here twice. It is read from the lock, which is
  // generated from the validator, and the names are checked to match exactly:
  // a parameter renamed, added or removed in `prepay.ak` is a loud error at
  // derivation rather than a quietly different address. One source, compared
  // rather than trusted — `parity.ak` and the pinned payout encoding are the
  // same arrangement.
  const byName: Record<string, Core.PlutusData> = {
    what_policy: Core.PlutusData.newBytes(fromHex(artifacts.scriptHash)),
    payout: addressToPlutusData(terms.payout),
    authoriser: credentialToPlutusData(authoriser),
    spender: credentialToPlutusData(credentialOf(terms.spender)),
    block_fee: Core.PlutusData.newInteger(terms.blockFee),
  };
  const declared = lockedParameters(PREPAY_VALIDATOR);
  assertParameterNames(declared, Object.keys(byName));
  const applied = applyParams(
    Core.HexBlob(compiledCode),
    ...declared.map((name) => byName[name]!),
  );

  const script = cborToScript(applied, "PlutusV3");
  const scriptHash = script.hash();

  return {
    ...terms,
    authoriser,
    script: applied.toString(),
    scriptHash,
    address: new Core.Address({
      type: Core.AddressType.EnterpriseScript,
      networkId: networkIdOf(artifacts.network),
      paymentPart: { type: Core.CredentialType.ScriptHash, hash: scriptHash },
    }),
  };
}

export interface PrepayBalance {
  /** Every UTxO at the prepay address. */
  utxos: Core.TransactionUnspentOutput[];
  lovelace: bigint;
  /**
   * The UTxO a block should draw on: the largest, so a given balance funds as
   * many blocks as possible before it needs consolidating.
   *
   * One per block, because `prepay.ak` refuses a transaction carrying two
   * prepay inputs — two would each authorise their own draw and the agreement
   * is per block.
   */
  draw?: Core.TransactionUnspentOutput;
  /**
   * Blocks this balance can still fund at the agreed price, counted per UTxO
   * because only one may be drawn on per block.
   */
  blocks: number;
  /**
   * Ada the balance holds that cannot buy a block — a tail below the price, or
   * one that would leave a change output below min-UTxO. Reclaimable at any
   * time, so it is stranded rather than lost.
   */
  stranded: bigint;
}

/**
 * Read a prepay balance.
 *
 * A prepay carries no datum, so there is nothing to decode and nothing to get
 * wrong — every UTxO at the address is part of the balance, including ones
 * holding junk tokens somebody sent. Those raise the floor that cannot be
 * spent and come back on reclaim; see `prepay.ak`'s Submit(4).
 */
export async function readPrepay(
  provider: OgmiosProvider,
  instance: PrepayInstance,
): Promise<PrepayBalance> {
  const utxos = await provider.getUnspentOutputs(instance.address);
  const lovelace = utxos.reduce((sum, u) => sum + u.output().amount().coin(), 0n);

  // Largest first, but **pure ada before anything carrying tokens**.
  //
  // `Submit(4)` lets junk ride in the change, so a stranger can send a token to
  // a prepay and the draw's change output then has to carry it — at a min-ada
  // that `MIN_CHANGE_LOVELACE`'s flat 1 ada does not model, which is
  // design.md §B PP-07. Preferring a clean UTxO removes the case for the price
  // of a sort key, and only reaches a dirty one when there is nothing else.
  const draw = [...utxos].sort((a, b) => {
    const dirty = (u: Core.TransactionUnspentOutput) =>
      (u.output().amount().multiasset()?.size ?? 0) > 0 ? 1 : 0;
    const byCleanliness = dirty(a) - dirty(b);
    if (byCleanliness !== 0) return byCleanliness;
    const d = b.output().amount().coin() - a.output().amount().coin();
    return d > 0n ? 1 : d < 0n ? -1 : 0;
  })[0];

  // Per UTxO, not over the total: `prepay.ak` refuses two prepay inputs in one
  // transaction, so a balance spread across small UTxOs funds fewer blocks than
  // its total suggests, and the total was the figure that overstated it.
  const counted = utxos.map((u) => blocksFunded(u.output().amount().coin(), instance.blockFee));

  return {
    utxos,
    lovelace,
    ...(draw ? { draw } : {}),
    // A price of zero funds unlimited blocks: the endpoint is paying.
    blocks:
      instance.blockFee === 0n
        ? Number.POSITIVE_INFINITY
        : counted.reduce((sum, c) => sum + c.blocks, 0),
    stranded: counted.reduce((sum, c) => sum + c.stranded, 0n),
  };
}

/**
 * Can this balance fund a block?
 *
 * The question an endpoint asks before building, and the one the authorize
 * gate asks before accepting a miner at all. It is deliberately about the
 * single UTxO a block would draw on rather than the total: a balance spread
 * across many small UTxOs can hold plenty of ada and still not fund one block,
 * because only one prepay input may appear in a transaction.
 *
 * It asks `planDraw` what the draw would actually be rather than what the UTxO
 * holds, which is the difference between admitting a miner and admitting one
 * the endpoint will serve at a discount (PP-05). A balance just above the price
 * cannot pay the price: the remainder would be below min-UTxO, so `planDraw`
 * correctly reduces the draw, and at a 2 ada price a balance of 2.000001 ada
 * yields 1.000001 — about half. Nothing reconciled the two, so the gate said
 * yes and the endpoint paid the difference on every block, indefinitely, by
 * arithmetic rather than by attack.
 *
 * So the rule is that the achievable draw must be the **whole** agreed price.
 * Whether that price clears what a block costs is a separate question and the
 * operator's own: `priceFloor` warns about it at derive time, and a price
 * deliberately set below cost is a legitimate agreement this predicate must not
 * second-guess.
 */
export function canFundABlock(balance: PrepayBalance, blockFee: bigint): boolean {
  return canFundFromHoldings(holdingsOf(balance), blockFee);
}

/**
 * Lovelace per UTxO at a prepay, largest first.
 *
 * **The whole of what deciding admission needs**, and the reason the decision
 * can be made somewhere that cannot read the chain. Every question a gate asks
 * — may this miner connect, how many blocks is their balance good for, what is
 * stranded — is arithmetic over this list and the agreed price. Nothing else
 * about a UTxO matters, because a prepay carries no datum: there is nothing to
 * decode and no state to be wrong about.
 *
 * Descending, which makes truncating the list safe. A long tail of small UTxOs
 * can only *reduce* a count, never change whether one block can be funded —
 * that is decided by the largest alone, since `prepay.ak` refuses two prepay
 * inputs in one transaction.
 */
export type Holdings = bigint[];

/** The holdings of a balance already read. */
/**
 * The references and amounts of a balance, for seeding a followed view.
 *
 * `holdingsOf` throws the references away because a gate has no use for them;
 * the follower keys on them, because that is how it knows which output a later
 * block spent.
 */
export function refsOf(balance: PrepayBalance): Array<{ ref: string; lovelace: bigint }> {
  return balance.utxos.map((u) => ({
    ref: outputRef(u.input().transactionId(), Number(u.input().index())),
    lovelace: u.output().amount().coin(),
  }));
}

export function holdingsOf(balance: PrepayBalance): Holdings {
  return balance.utxos
    .map((u) => u.output().amount().coin())
    .sort((a, b) => (b > a ? 1 : b < a ? -1 : 0));
}

/**
 * Can these holdings fund a block?
 *
 * The predicate `canFundABlock` is, over the facts rather than over UTxOs. See
 * that function for why it asks `planDraw` rather than comparing to the price.
 */
export function canFundFromHoldings(holdings: Holdings, blockFee: bigint): boolean {
  if (blockFee === 0n) return true;
  const held = holdings.reduce((most, h) => (h > most ? h : most), 0n);
  if (held === 0n || held < blockFee) return false;
  try {
    return planDraw(held, blockFee).draw >= blockFee;
  } catch {
    // `planDraw` throws where no draw leaves a usable output. That is a refusal
    // here, not an error: the miner tops up or reclaims.
    return false;
  }
}

/** Blocks these holdings fund, and what they hold that cannot buy one. */
export function countHoldings(
  holdings: Holdings,
  blockFee: bigint,
): { lovelace: bigint; blocks: number; stranded: bigint } {
  const counted = holdings.map((h) => blocksFunded(h, blockFee));
  return {
    lovelace: holdings.reduce((sum, h) => sum + h, 0n),
    blocks:
      blockFee === 0n
        ? Number.POSITIVE_INFINITY
        : counted.reduce((sum, c) => sum + c.blocks, 0),
    stranded: counted.reduce((sum, c) => sum + c.stranded, 0n),
  };
}

/**
 * Blocks one UTxO can fund at the agreed price, and what is left over.
 *
 * Not `held / blockFee`. Every draw but the last has to leave a change output
 * that clears min-UTxO, so a remainder between zero and `MIN_CHANGE_LOVELACE`
 * costs a block: the balance can either pay the full price and leave an output
 * too small to exist, or pay less than the price, and `canFundABlock` refuses
 * the second. What is stranded is reclaimable at any time, without the
 * endpoint's cooperation — it is not lost, it just cannot buy a block.
 */
export function blocksFunded(
  held: bigint,
  blockFee: bigint,
): { blocks: number; stranded: bigint } {
  if (blockFee === 0n) return { blocks: Number.POSITIVE_INFINITY, stranded: 0n };
  if (held < blockFee) return { blocks: 0, stranded: held };

  const whole = held / blockFee;
  const remainder = held - whole * blockFee;
  // A remainder of exactly zero is the last block taking everything, which
  // needs no change output at all.
  const blocks = remainder === 0n || remainder >= MIN_CHANGE_LOVELACE ? whole : whole - 1n;

  return { blocks: Number(blocks), stranded: held - blocks * blockFee };
}

/**
 * `PrepayRedeemer`, in declaration order.
 *
 * `Submit` draws the agreed price inside a block transaction. `Reclaim` takes
 * the balance home and is the only way a miner stops an endpoint submitting
 * for them — a prepay with nothing in it leaves no block the endpoint can
 * build.
 */
export const SUBMIT_REDEEMER = (): Core.PlutusData =>
  Core.PlutusData.newConstrPlutusData(
    new Core.ConstrPlutusData(0n, new Core.PlutusList()),
  );

export const RECLAIM_REDEEMER = (): Core.PlutusData =>
  Core.PlutusData.newConstrPlutusData(
    new Core.ConstrPlutusData(1n, new Core.PlutusList()),
  );

/**
 * Why this key cannot authorise a reclaim, or `null` if it can.
 *
 * `Reclaim(0)` checks `consented(authoriser)`, and since 2026-11-10 the authoriser is its
 * own parameter rather than the payout address's credential. A guard built on
 * the old meaning refuses precisely the key that can authorise and accepts only
 * the one the validator no longer asks for (design.md §B PP2-02), so the
 * comparison lives here, beside the `addRequiredSigner` it has to agree with,
 * rather than in the tool where nobody updated it.
 *
 * A script authoriser is refused outright. It consents by spending one of its own
 * UTxOs, which this tool has no way to arrange, and `reclaimTransaction` would
 * otherwise put a script hash in a key-hash field (design.md §B PP-09).
 */
export function reclaimSignerProblem(
  instance: PrepayInstance,
  signer: Core.Address,
): string | null {
  if (instance.authoriser.kind === "script") {
    return (
      `this prepay's authoriser is the script ${instance.authoriser.hash},\n` +
      `which consents by spending one of its own UTxOs — not by signing. No key\n` +
      `can authorise this reclaim; it needs a transaction built around that script.`
    );
  }
  const credential = credentialOf(signer);
  if (credential.hash !== instance.authoriser.hash) {
    return (
      `--key is for ${credential.hash},\n` +
      `but this prepay is owned by ${instance.authoriser.hash}` +
      (instance.authoriser.hash === credentialOf(instance.payout).hash
        ? `,\nwhich is the payout address's own credential — the default when no\n` +
          `--authoriser was set, so the key you need is the payout wallet's.`
        : `,\nwhich was nominated as --authoriser. A reclaim still pays the payout address;\n` +
          `the nominated key only signs.`)
    );
  }
  return null;
}

/**
 * Where a reclaim's balance goes, and therefore where the fee comes out of.
 *
 * This is the decision that used to be implicit, and the bug it hid is
 * design.md §B PP2-15. `reclaimTransaction` names no payee: the balance leaves
 * as the transaction's **change**, which is what makes `Reclaim(3)`'s fee
 * allowance work without a second balancing pass, because Blaze computes
 * `held - keep - fee` itself. Leaving the change address to default makes it the
 * *wallet's* — and the wallet is the authoriser's — so every nominated-
 * authoriser reclaim built a transaction paying the authoriser, which
 * `Reclaim(2)` correctly refuses. It worked only while the two were the same
 * address.
 *
 * So it is named here, and it is never the wallet's:
 *
 * - normally **`payout`**, which is where `Reclaim(2)` requires it to arrive.
 * - when proving, **the prepay itself**, so everything but the fee returns to
 *   the balance. `own_value - change - fee` is then 0, the bound `0 <= 0` holds
 *   with nothing reaching `payout`, and the only ada spent is the fee. What
 *   that proves is `Reclaim(0)` — that this key can authorise — and nothing
 *   about `payout`, which only a reclaim that arrives can show.
 */
export function reclaimChangeAddress(instance: PrepayInstance, prove = false): Core.Address {
  return prove ? instance.address : instance.payout;
}

/**
 * Take a prepaid balance home.
 *
 * Spends one prepay UTxO and pays **the payout address** — never the
 * authoriser, who authorises the reclaim and receives nothing by it. Partial by
 * passing `keep`: the balance survives with that much, which lets a miner
 * reduce an agreement without closing it.
 *
 * `prove` builds the one reclaim that takes nothing: everything but the fee
 * goes back to the prepay, which costs a fee to find out whether the
 * authoriser's key can sign at all. The cheap half of the advice every wallet
 * gives about a new address — send a little first — split into the half that
 * tests the key and the half only an arriving payment can test.
 *
 * The transaction fee comes out of what is reclaimed, which `prepay.ak`'s
 * Reclaim(3) allows deliberately — otherwise a miner would need separately
 * funded ada merely to recover their own, and the case where they have none is
 * exactly the case where they most want to.
 *
 * Junk tokens on the spent UTxO are **not** required to reach the payout
 * address — the validator does not insist, because insisting would let anybody
 * strand a balance by sending a token whose min-ada nobody will fund. What
 * happens to them in practice is that Blaze balances them into the change, so
 * they go wherever the change goes. An earlier version of this docstring said
 * they "stay where they are", which described neither the rule nor the builder
 * (design.md §B PP-08): the UTxO is spent, so nothing stays anywhere.
 */
export async function reclaimTransaction(
  blaze: Blaze<OgmiosProvider, Wallet>,
  instance: PrepayInstance,
  utxo: Core.TransactionUnspentOutput,
  { keep = 0n, prove = false }: { keep?: bigint; prove?: boolean } = {},
): Promise<{ txId: string; reclaimed: bigint }> {
  const held = utxo.output().amount().coin();
  if (keep < 0n) throw new Error("cannot keep a negative balance");
  if (prove && keep > 0n) {
    throw new Error("a proving reclaim leaves the whole balance behind; --keep is for a partial one");
  }
  if (!prove && keep >= held) {
    throw new Error(`keeping ${keep} of ${held} lovelace reclaims nothing`);
  }

  const script = cborToScript(instance.script, "PlutusV3");

  let builder = blaze
    .newTransaction()
    .addInput(utxo, RECLAIM_REDEEMER())
    .provideScript(script)
    // Named rather than defaulted, because the default is the wallet's address
    // and `Reclaim(2)` requires the payout address. See `reclaimChangeAddress`.
    .setChangeAddress(reclaimChangeAddress(instance, prove))
    // The **authoriser's** credential, which since 2026-11-10 need not be the payout
    // address's. Blaze adds the wallet's own signature, so declaring this
    // matters precisely when the two differ — and a missing one is an opaque
    // script failure rather than a message, which is why it is declared rather
    // than assumed.
    .addRequiredSigner(Core.Ed25519KeyHashHex(instance.authoriser.hash));

  if (keep > 0n) {
    // `payLovelace`, not `lockLovelace`: the change must carry **no datum**.
    // `sole_change` in prepay.ak refuses one outright, because a datum raises
    // the min-ada that output has to clear and an output that cannot clear it
    // is a balance frozen for the price of a transaction.
    builder = builder.payLovelace(instance.address, keep);
  }

  const tx = await builder.complete();
  const signed = await blaze.signTransaction(tx);
  const txId = await blaze.provider.postTransactionToChain(signed);
  // Proving takes nothing home: the change went back to the prepay, so what the
  // balance gave up is the fee and nothing else.
  return { txId: txId.toString(), reclaimed: prove ? 0n : held - keep };
}

/**
 * Least ada a bare change output can hold.
 *
 * Min-UTxO is `coinsPerUtxoByte` times the serialised size, about 0.86 ada for
 * an output carrying nothing but ada at a script address. Rounded up, because
 * being wrong here means a transaction that will not balance rather than one
 * that costs slightly too much.
 */
export const MIN_CHANGE_LOVELACE = 1_000_000n;

export interface DrawPlan {
  /** Lovelace the block takes from the prepay. Never above the agreed price. */
  draw: bigint;
  /** Lovelace going back to the prepay address, or zero for no change output. */
  change: bigint;
}

/**
 * How much of a prepay UTxO one block may take.
 *
 * The price is a ceiling, so drawing less is always allowed — which is what
 * makes the awkward case tractable. A balance just above the price cannot
 * simply pay the price, because the remainder would be a change output too
 * small to exist; so the draw is reduced until the change clears min-UTxO.
 * The endpoint loses a little margin on that block and the balance stays
 * spendable, which is the right way round.
 */
export function planDraw(held: bigint, blockFee: bigint): DrawPlan {
  if (held <= blockFee) {
    // The last block this UTxO can fund. Everything goes, no change output.
    return { draw: held, change: 0n };
  }

  const change = held - blockFee;
  if (change >= MIN_CHANGE_LOVELACE) return { draw: blockFee, change };

  // Too much left to abandon, too little to stand as an output. Draw less.
  const reduced = held - MIN_CHANGE_LOVELACE;
  if (reduced <= 0n) {
    throw new Error(
      `a prepay of ${held} lovelace cannot fund a block and leave a usable change output`,
    );
  }
  return { draw: reduced, change: MIN_CHANGE_LOVELACE };
}

/**
 * How long a refusal stands before the gate looks again.
 *
 * Two jobs in one number. It bounds how stale a "no" can be — how long a miner
 * who has just funded their prepay keeps being turned away — and it is the rate
 * limit on reads, since an address refused inside the window is refused without
 * asking anything. A minute is short enough that a miner topping up and
 * reconnecting gets in on their own patience, and long enough that a rig
 * reconnecting in a tight loop cannot turn a Stratum port into a chain-read
 * amplifier aimed at the box holding the key.
 */
export const NEGATIVE_TTL_MS = 60_000;

/**
 * Balance reads a gate will have outstanding at once.
 *
 * The TTL stops one address being read repeatedly; this stops *many* addresses
 * being read at once, which is the same attack with a fresh bech32 string every
 * time. Refusing at the cap costs an honest miner one reconnect.
 */
export const MAX_CONCURRENT_LOOKUPS = 32;

/**
 * Where a gate gets the facts it decides on.
 *
 * The seam the split is cut along. `PrepayEndpoint` implements it by reading
 * Ogmios; the edge implements it by asking the collector over the tiplink. The
 * gate cannot tell the difference and has no business knowing — it is holding a
 * policy, and the policy is arithmetic over holdings and a price.
 *
 * Deliberately returns the holdings rather than a verdict. A boolean on the
 * wire would be a second copy of a rule that already exists in
 * `canFundFromHoldings`, decided somewhere nothing checks it — the same reason
 * `../api/server.ts` serves inputs and raw bytes and never a derived figure.
 */
/**
 * A refusal that is a **policy**, not a parse failure.
 *
 * `resolveAddress` throws for both, and the caller could not tell them apart,
 * so every refusal reached a rig prefixed `bad address:` — in front of a
 * sentence saying the address is fine and the prepay is empty. The first three
 * words of a miner's diagnosis pointed at the wrong thing (design.md §B
 * PP2-14), and `STRATUM-WIRE.md`'s argument for a specific message applies to
 * the prefix as much as to the sentence.
 *
 * A distinct type rather than a flag on the message, because the prefix is
 * chosen where the refusal is *displayed* and the reason is known where it is
 * *raised*, and those are different files.
 */
export class RefusedByPolicy extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefusedByPolicy";
  }
}

export interface PrepaySource {
  read(payout: Core.Address, authoriser?: string): Promise<PrepayReading>;
}

/**
 * The key a gate remembers a verdict under.
 *
 * The payout alone is not the agreement: a miner with a nominated authoriser
 * holds a different address from the same miner without one, and both may be
 * funded. Keying on the payout would let one verdict answer for both.
 */
export function minerKey(payout: Core.Address, authoriser?: string): string {
  return authoriser ? `${payout.toBech32()}+${authoriser}` : payout.toBech32();
}

/** What one lookup learns about a miner's prepay. Facts only; see above. */
export interface PrepayReading {
  /** Lovelace per UTxO, largest first. */
  holdings: Holdings;
  /**
   * The prepay address itself, bech32, so a refusal can name it.
   *
   * Carried rather than re-derived, because the side that read the balance had
   * to derive it to do so and the side that refuses the miner cannot — the edge
   * holds no endpoint address and no validator. One derivation, one answer.
   *
   * **A miner is still better off deriving it themselves.** An address handed
   * to you encodes somebody else's choice of all five parameters, and an
   * endpoint that named one derived at a higher price than it published would
   * draw more per block than agreed. The refusal names the price in the same
   * breath precisely so the two can be checked against each other with one
   * `npm run prepay -- derive`. This is a shortcut past the tedium, not past
   * the check.
   */
  prepay: string;
}

/**
 * Who this endpoint will serve: miners with a funded prepay, and nobody else.
 *
 * Configuration 2 in `OPERATING.md`. Without a gate an endpoint funds every
 * block a stranger finds and takes nothing, which is configuration 5 —
 * supported, but a subsidy rather than a business.
 *
 * ## Why it answers from a cache
 *
 * `resolveAddress` is synchronous: it returns the coinbase commitment or
 * throws, and throwing is how an operator declines. There is no awaiting a
 * chain read inside it, so an address this gate has not seen is **refused and
 * looked up behind the refusal**. Most firmware surfaces the rejection string
 * and reconnects, so the second attempt succeeds and the miner has lost a
 * reconnect rather than hours of hashing.
 *
 * Refusing up front is the feature, not a limitation. An endpoint that would
 * rather turn a miner away than pay 1.82 ada for a block that pays somebody
 * else should say so before the electricity is spent.
 *
 * ## The cache is not authority
 *
 * It decides who may connect. What may be *drawn* is decided at block time by
 * a fresh read, and ultimately by `prepay.ak` — a balance emptied between
 * authorize and submission refuses there, with a reason. Admission is a
 * courtesy; the validator is the rule.
 *
 * ## A refusal has to expire
 *
 * The first edition cached the verdict either way and never looked again, so a
 * miner refused once was refused **for the life of the process**: they topped
 * up, reconnected, and were turned away by a `false` written before their money
 * arrived. `forget` was written for exactly that and never called from
 * anywhere. The devnet run missed it because the funded miner was funded before
 * its first connect, so the refused-then-funded path never ran.
 *
 * So a refusal now carries the time it was made and expires. The thing that
 * cannot simply be dropped is what caching negatives was *also* doing: without
 * it, a rig reconnecting every two seconds turns into one chain read every two
 * seconds, pointed at the collector by whoever is holding the reconnect. The
 * TTL is that rate limit as much as it is a staleness bound, which is why
 * `NEGATIVE_TTL_MS` is a minute rather than a second, and why an unknown
 * address is also remembered the moment a read starts.
 */
export class PrepayGate {
  /**
   * `at` is when the read that produced this landed; `prepay` is the address
   * it was read at, kept so a refusal can name where to send ada.
   */
  private readonly verdicts = new Map<
    string,
    { funded: boolean; at: number; prepay?: string }
  >();
  private readonly warming = new Set<string>();
  private readonly log: (line: string) => void;
  private readonly ttl: number;
  /**
   * Every prepay address this gate has ever named, by miner key.
   *
   * Separate from `verdicts` because the two have opposite lifetimes. A verdict
   * is a fact about a balance and has to expire; an address is a fact about an
   * agreement and never changes while the five parameters hold. Keeping it here
   * means a lookup that fails — which deletes the verdict on purpose, so the
   * next reconnect retries — does not also forget where the miner should send
   * ada.
   */
  private readonly addresses = new Map<string, string>();
  /**
   * What this gate needs to derive an address without asking anyone.
   *
   * Attached rather than constructed, for the same reason `PrepayEndpoint`
   * takes its follower that way: the edge builds the gate while it parses its
   * flags, and the endpoint address arrives later, in `hello`. Undefined means
   * either a collector older than `Hello.prepayEndpoint` or a one-process node
   * that never needed it.
   */
  private terms?: { chain: PrepayChain; spender: Core.Address };

  constructor(
    private readonly source: PrepaySource,
    private readonly blockFee: bigint,
    log?: (line: string) => void,
    ttlMs = NEGATIVE_TTL_MS,
  ) {
    this.log = log ?? (() => undefined);
    this.ttl = ttlMs;
  }

  /**
   * Teach this gate the two facts it cannot learn from a miner.
   *
   * With them, `refusalFor` names the address on the **first** refusal and on
   * every refusal after a failed lookup, because the derivation is pure. The
   * price is already held; the chain and the endpoint come off `hello`.
   */
  useTerms(chain: PrepayChain, spender: Core.Address): void {
    this.terms = { chain, spender };
  }

  /**
   * One miner's prepay address, derived here, or undefined if it cannot be.
   *
   * Pure: no chain read, no await, nothing that can fail on a sick provider.
   * The validator comes out of the committed blueprint lock, which is why a
   * box that builds its own copy is refused elsewhere — a derivation that
   * disagreed with everybody else's would be worse than none.
   */
  private derivedAddress(payout: Core.Address, authoriser?: string): string | undefined {
    if (!this.terms) return undefined;
    try {
      return derivePrepay(this.terms.chain, {
        payout,
        ...(authoriser ? { authoriser: { kind: "key" as const, hash: authoriser } } : {}),
        spender: this.terms.spender,
        blockFee: this.blockFee,
      }).address.toBech32();
    } catch (err) {
      // A derivation that throws is a misconfigured endpoint, not a miner's
      // problem, and it must not cost them the rest of the refusal.
      this.log(`prepay derivation failed: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * May this address mine here?
   *
   * Synchronous by necessity. Unknown means no, and starts the lookup.
   *
   * A `true` is kept until something contradicts it — `refuse`, when a draw
   * finds the balance gone. A `false` is kept only for the TTL, because the
   * fact it records is one the miner can change at any moment by sending ada.
   */
  admits(payout: Core.Address, authoriser?: string): boolean {
    // A price of zero is an endpoint serving for nothing: there is nothing to
    // check and no reason to refuse anyone.
    if (this.blockFee === 0n) return true;

    const key = minerKey(payout, authoriser);
    const known = this.verdicts.get(key);
    if (known?.funded === true) return true;
    if (known && Date.now() - known.at < this.ttl) return false;

    void this.warm(payout, authoriser);
    return false;
  }

  /** Read one balance and remember the answer. */
  private async warm(payout: Core.Address, authoriser?: string): Promise<void> {
    const key = minerKey(payout, authoriser);
    if (this.warming.has(key)) return;
    // A read in flight for every address a reconnect names would be the
    // amplifier the TTL exists to prevent, so the in-flight set is capped and
    // a miner arriving at the cap is simply refused until a slot frees. They
    // reconnect; firmware always does.
    if (this.warming.size >= MAX_CONCURRENT_LOOKUPS) {
      this.log(`prepay lookups at capacity; ${key.slice(0, 20)}… refused without reading`);
      return;
    }
    this.warming.add(key);
    // Remembered before the read, not after, so a flood of reconnects for one
    // address cannot start a second read while the first is still out.
    this.verdicts.set(key, { funded: false, at: Date.now() });
    try {
      const { holdings, prepay } = await this.source.read(payout, authoriser);
      const funded = canFundFromHoldings(holdings, this.blockFee);
      this.verdicts.set(key, { funded, at: Date.now(), prepay });
      // Kept past the verdict's life. See `addresses`.
      if (prepay) this.addresses.set(key, prepay);
      if (funded) {
        this.log(`prepay found for ${key.slice(0, 20)}…; it will authorize on reconnect`);
      }
    } catch (err) {
      // Forget it rather than caching a failure: a sick provider or a dropped
      // link should not blacklist a miner who has paid. The TTL would get
      // there eventually; this gets there on the next reconnect.
      this.verdicts.delete(key);
      this.log(`prepay lookup failed for ${key.slice(0, 20)}…: ${(err as Error).message}`);
    } finally {
      this.warming.delete(key);
    }
  }

  /**
   * Stop serving this address: a block found for it could not be paid for.
   *
   * Called with what a draw actually discovered, so it overrides a stale
   * `true` rather than waiting for one to expire. It is a refusal like any
   * other and expires like one — the miner's fix is to send ada, and nothing
   * here would hear about it.
   */
  refuse(payout: Core.Address, authoriser?: string): void {
    const key = minerKey(payout, authoriser);
    // Keep any address already learned. A draw finding the balance gone is the
    // moment the miner most needs to be told where to top up, so dropping it
    // here would throw away the useful half of the refusal.
    const prepay = this.verdicts.get(key)?.prepay;
    this.verdicts.set(key, { funded: false, at: Date.now(), ...(prepay ? { prepay } : {}) });
  }

  /** Forget a verdict, so the next connection re-reads immediately. */
  forget(payout: Core.Address, authoriser?: string): void {
    this.verdicts.delete(minerKey(payout, authoriser));
  }

  get admitted(): number {
    return [...this.verdicts.values()].filter((v) => v.funded).length;
  }

  /**
   * The price this endpoint serves at, in ada, for a refusal to carry.
   *
   * A prepay funded at the wrong price is not refused by anything — it is a
   * *different address*, one this endpoint never queries, and the miner's ada
   * sits there untouched while they are turned away. So "no funded prepay"
   * names the wrong problem, and publishing the price is a requirement rather
   * than a courtesy: the address cannot be derived without it.
   */
  get publishedPrice(): string {
    return `${(Number(this.blockFee) / 1e6).toFixed(6)} ADA`;
  }

  /**
   * The whole of what a refused miner is told, in one sentence.
   *
   * Most firmware surfaces the rejection string, so this is the only channel
   * that reaches a rig's screen — and `STRATUM-WIRE.md` is explicit that a
   * specific message is the point, because "Unauthorized worker" tells a miner
   * nothing about which half they got wrong.
   *
   * The price is always there: a prepay funded at the wrong one is a *different
   * address*, invisible rather than rejected, so naming the price is what makes
   * the refusal actionable at all.
   *
   * **So is the address, whenever this gate knows its terms.** It used to come
   * only out of a verdict, which made it conditional on a chain read having
   * returned: the first refusal carried the price alone, and a lookup that kept
   * failing meant a refusal that never named an address at all — while the
   * reason went to a log on a box the miner has no account on. A refusal that
   * never names an address is what that looks like from the rig, and the
   * rejection string is the only channel a rig has. The derivation is pure,
   * so there is no reason for it to wait on anything; `useTerms` is what
   * supplies it.
   *
   * Three sources, in order: derived here, then the address a past read
   * returned, then the current verdict's. The derivation is first because it is
   * the only one that cannot be missing, and the fallbacks are what serve a
   * collector too old to send `prepayEndpoint`.
   */
  refusalFor(payout: Core.Address, authoriser?: string): string {
    const key = minerKey(payout, authoriser);
    const prepay =
      this.derivedAddress(payout, authoriser) ??
      this.addresses.get(key) ??
      this.verdicts.get(key)?.prepay;
    return (
      `no funded prepay at ${this.publishedPrice} a block` +
      (prepay ? `; send ada to ${prepay}` : "")
    );
  }
}

/**
 * The chain-facing half of a prepaid endpoint: derive, read, and fund.
 *
 * Everything here needs Ogmios, which is what separates it from the gate. In
 * one process they sit beside each other; across a tiplink this is the
 * collector's and the gate is the edge's, and the seam between them is one
 * question — the holdings at one miner's prepay.
 *
 * It *is* a `PrepaySource`, so the one-process case wires the gate straight to
 * it and no frame is involved.
 */
/**
 * What this needs out of `chain/follower.ts` to answer from state.
 *
 * A narrow interface rather than the class, so neither the gate's reasoning nor
 * its tests need a chain follower, and `ChainFollower` satisfies it by having
 * the methods.
 */
export interface PrepayWatcher {
  /** Start tracking an address. `true` if it was already tracked. */
  watchPrepay(address: string): boolean;
  /** Lovelace per UTxO at one prepay, largest first. */
  prepayHoldings(address: string): Holdings;
  /** Seed or correct one prepay from an authoritative read. */
  setPrepay(address: string, outputs: Array<{ ref: string; lovelace: bigint }>): void;
  /** How many addresses are tracked, so a caller can bound it. */
  readonly watchedCount: number;
}

/**
 * The most prepay addresses one endpoint will track.
 *
 * Watching an address costs no chain read — the scan is already walking every
 * output of every block — but it does cost a map entry that never expires, and
 * what asks for one is a frame from the box the collector distrusts. So the set
 * is bounded, and over the bound a read falls back to the query rather than
 * being refused: correctness does not depend on the cache, which is the same
 * property the gate on the edge has.
 *
 * Twenty thousand is far beyond any real endpoint's miner count and small
 * enough that the memory is not worth measuring.
 */
export const MAX_WATCHED_PREPAYS = 20_000;

export class PrepayEndpoint implements PrepaySource {
  constructor(
    private readonly provider: OgmiosProvider,
    private readonly artifacts: PrepayChain,
    private readonly spender: Core.Address,
    private readonly blockFee: bigint,
    /**
     * Where prepay balances are kept between questions.
     *
     * Optional, and `read` falls back to the authoritative query without it, so
     * a one-process node or a test needs nothing. With it, `prepay-ask` stops
     * being a chain walk — see `read`.
     */
    private watcher?: PrepayWatcher,
  ) {}

  /**
   * Attach a follower after construction.
   *
   * Constructed-then-attached for the same reason `Collector` and the wallet
   * are: the endpoint is built while the links are parsed, which is before
   * anything has connected to Ogmios, and the follower cannot exist until
   * something has. Without this the endpoint would be the one part of a
   * following node still walking the UTxO set.
   */
  useFollower(watcher: PrepayWatcher): void {
    this.watcher = watcher;
  }

  /** The agreed price, in lovelace. The only copy; see `Hello.prepayPrice`. */
  get price(): bigint {
    return this.blockFee;
  }

  /**
   * This endpoint's payment key hash, which `prepay.ak` reads out of
   * `extra_signatories` to know the draw was consented to.
   *
   * Taken from the same address the derivation uses, so the key the validator
   * expects and the credential baked into the miner's address cannot disagree.
   */
  get spenderKeyHash(): string {
    return credentialOf(this.spender).hash;
  }

  /**
   * This endpoint's address, bech32: the `spender` parameter of the agreement.
   *
   * Published over the link so the gate on the other side can derive a miner's
   * prepay address itself. It is the one of the five facts the edge never had,
   * and without it a refusal could only name an address a chain read had
   * already returned — which is no address at all on the first refusal, and
   * none ever if the read keeps failing. See `Hello.prepayEndpoint`.
   *
   * Not a secret: it is the address every draw is signed by and is visible on
   * every block this endpoint carries.
   */
  get spenderAddress(): string {
    return this.spender.toBech32();
  }

  /**
   * The agreement this endpoint offers, for one miner's payout address.
   *
   * `authoriser` is the fifth parameter and it arrives from the miner, in their
   * Stratum username after a `+`. Before 2026-11-12 this derived only the
   * default and a miner who nominated one funded an address no endpoint ever
   * read (design.md §B PP2-01).
   *
   * It is not a secret and it grants nothing: `Submit` never reads the
   * authoriser, so the only thing it decides is which address this endpoint
   * looks at.
   */
  instanceFor(payout: Core.Address, authoriser?: string): PrepayInstance {
    return derivePrepay(this.artifacts, {
      payout,
      ...(authoriser ? { authoriser: { kind: "key" as const, hash: authoriser } } : {}),
      spender: this.spender,
      blockFee: this.blockFee,
    });
  }

  /**
   * One miner's holdings, from followed blocks where possible.
   *
   * **This is the call `prepay-ask` makes, and it used to be a chain walk every
   * time.** `queryLedgerState/utxo` by address has no index behind it: 7.5 s
   * idle and 8-30 s under mining load, on the one connection that also submits
   * blocks, serving one request at a time. `chain/follower.ts` exists because
   * of that measurement — the tip was moved off this query for it — and prepay
   * balances were left on it, which made an edge frame into an amplifier
   * pointed at the box holding the key (design.md §B PP2-06).
   *
   * So: watch the address, and answer from the blocks as they arrive.
   *
   * The first question about an address still costs one read, because a
   * forward-only scan cannot know about ada that arrived before it was
   * watching. That is once per address, it is what the gate's warm-behind-the-
   * refusal shape already expects, and after it the stream is free.
   */
  async read(payout: Core.Address, authoriser?: string): Promise<PrepayReading> {
    const instance = this.instanceFor(payout, authoriser);
    const address = instance.address.toBech32();

    if (this.watcher && this.watcher.watchedCount < MAX_WATCHED_PREPAYS) {
      // `watchPrepay` says whether the scan has been watching, which is the
      // only thing that decides whether state can be trusted for this address.
      if (this.watcher.watchPrepay(address)) {
        return { holdings: this.watcher.prepayHoldings(address), prepay: address };
      }
      // Cold start: seed it from one authoritative read, then it is free.
      const balance = await readPrepay(this.provider, instance);
      this.watcher.setPrepay(address, refsOf(balance));
      return { holdings: holdingsOf(balance), prepay: address };
    }

    return {
      holdings: holdingsOf(await readPrepay(this.provider, instance)),
      prepay: address,
    };
  }

  /**
   * The balance a block may actually draw on, read fresh.
   *
   * Called when a block is found, not when a miner connects — which is the
   * whole reason the gate can be a cache. The endpoint has to read this anyway
   * to build the transaction, so the authoritative check costs nothing extra.
   *
   * It does not touch the gate's cache. A refusal here is reported to the
   * caller, which is the half that knows whether there is a gate to tell —
   * on the collector there is not, and the `unfunded` result carries the news
   * to the edge over a frame that already exists.
   */
  async funderFor(
    payout: Core.Address,
    spenderKeyHash: string,
    authoriser?: string,
  ): Promise<
    | {
        /** Absent at a price of zero: there is nothing to draw, so the wallet pays. */
        funder?: { instance: PrepayInstance; utxo: Core.TransactionUnspentOutput; spenderKeyHash: string };
      }
    | { refused: string }
  > {
    // A price of zero is an endpoint serving for nothing, so there is nothing
    // to draw and the wallet pays — which is what returning no funder means to
    // `submitBlock`.
    //
    // Not a shortcut: without it this reads an empty prepay, `canFundABlock`
    // returns true at a price of zero before it ever looks at a UTxO, and the
    // funder goes back carrying `balance.draw` of `undefined`. The builder then
    // dies on `funder.utxo.output()` and the block is lost. Reachable with
    // `--prepay-price 0`, so every free block would have failed.
    if (this.blockFee === 0n) return { funder: undefined };

    const instance = this.instanceFor(payout, authoriser);
    const balance = await readPrepay(this.provider, instance);

    // Per block, and authoritative because building needs the real UTxO rather
    // than a figure. So the busiest prepays are corrected by the path that was
    // already paying for the query, and the derived view needs no slow audit
    // cycle of its own. See `ChainFollower.setPrepay`.
    this.watcher?.setPrepay(instance.address.toBech32(), refsOf(balance));

    if (!canFundABlock(balance, this.blockFee)) {
      return {
        refused:
          balance.lovelace === 0n
            ? "the prepay is empty"
            : `the prepay holds ${balance.lovelace} lovelace but no single UTxO covers ${this.blockFee}`,
      };
    }

    return { funder: { instance, utxo: balance.draw!, spenderKeyHash } };
  }
}
