/**
 * The hot wallet.
 *
 * Whitepaper section 8: the miner software "signs it with a hot wallet it
 * manages for fees and collateral". This wallet never holds a block reward —
 * rewards go to the address committed inside the work, which can be a cold
 * wallet the node never sees a key for. The only thing at risk here is the
 * ada kept for fees.
 */

import { readFileSync } from "node:fs";

import { Core, HotSingleWallet } from "@blaze-cardano/sdk";
import sodium from "libsodium-wrappers-sumo";

import { outputRef, type FundingOutput } from "./follower.js";

/**
 * What the wallet needs from a follower, and nothing more.
 *
 * A `ChainFollower<State>` satisfies this, but naming only `funding()` keeps
 * the wallet out of the business of what a tip datum looks like — and avoids
 * making the wallet generic over a state type it never touches.
 */
export interface FundingSource {
  funding(): FundingOutput[];
}

import type { OgmiosProvider } from "./ogmios.js";

/**
 * A key as it came out of a file: the raw material, and how to use it.
 *
 * `extended` is BIP32-Ed25519, which is what every wallet derived from a
 * recovery phrase holds — Lace, a hardware wallet, anything following
 * CIP-1852. It is not an ed25519 seed with more bytes: the first 32 bytes are
 * the scalar itself rather than something to hash into one, so signing with it
 * goes through a different routine. Treating one as the other silently yields
 * a key hash that belongs to nobody, which is why this is carried as a flag
 * and never inferred downstream.
 */
export interface LoadedKey {
  /** Hex. 32 bytes for a normal key, 64 for an extended one's scalar and IV. */
  readonly hex: string;
  readonly extended: boolean;
}

/** The text envelope `cardano-cli` writes, as little of it as is needed. */
function readEnvelope(path: string): { type: string; payload: string } {
  const envelope = JSON.parse(readFileSync(path, "utf8")) as {
    type?: string;
    cborHex?: string;
  };
  if (typeof envelope.cborHex !== "string") {
    throw new Error(`${path} is not a cardano-cli key envelope (no cborHex)`);
  }
  // The `cborHex` is one CBOR byte string wrapping the key: a one-byte header
  // for the short lengths these keys use, then a length byte. No key here
  // reaches the 256-byte form, so stripping the header is the whole decoding
  // and this needs no CBOR library.
  const cbor = envelope.cborHex;
  const header = cbor.slice(0, 2);
  if (header !== "58") {
    throw new Error(`${path}: expected a CBOR byte string, got 0x${header}`);
  }
  const length = Number.parseInt(cbor.slice(2, 4), 16);
  const payload = cbor.slice(4);
  if (payload.length !== length * 2) {
    throw new Error(
      `${path}: envelope says ${length} bytes but carries ${payload.length / 2}`,
    );
  }
  return { type: envelope.type ?? "", payload };
}

/**
 * Load a payment signing key, normal or BIP32-extended.
 *
 * Both of `cardano-cli`'s payment envelopes are accepted:
 * `PaymentSigningKeyShelley_ed25519` is 32 raw bytes, and
 * `PaymentExtendedSigningKeyShelley_ed25519_bip32` — what
 * `cardano-cli key convert-cardano-address-key --shelley-payment-key` writes,
 * so what a miner recovering a Lace account has — is the 128-byte `XPrv`:
 * 64 bytes of extended secret, then the public key, then the chain code.
 *
 * Only the first 64 bytes sign. The public key that follows them is **checked**
 * rather than ignored: it is the file's own statement of which key this is, so
 * deriving it and comparing turns a wrong byte layout into an error here
 * instead of a signature the chain rejects for reasons that read as unrelated.
 */
export async function loadSigningKey(path: string): Promise<LoadedKey> {
  const { type, payload } = readEnvelope(path);
  if (type && !/Payment(Extended)?SigningKey/.test(type)) {
    throw new Error(`${path} is a ${type}, not a payment signing key`);
  }

  const bytes = payload.length / 2;
  if (bytes === 32) return { hex: payload, extended: false };
  if (bytes !== 96 && bytes !== 128) {
    throw new Error(
      `${path}: expected a 32-byte key or a 96/128-byte extended one, got ${bytes} bytes`,
    );
  }

  const key = { hex: payload.slice(0, 128), extended: true };
  if (bytes === 128) {
    const stated = payload.slice(128, 192);
    const derived = await publicKeyOf(key);
    if (stated !== derived) {
      throw new Error(
        `${path}: the public key in the envelope (${stated.slice(0, 16)}…) is not the\n` +
          `one its secret derives (${derived.slice(0, 16)}…). The file is not an XPrv in the\n` +
          `layout this expects, so no signature from it would be the key it names.`,
      );
    }
  }
  return key;
}

/**
 * Load the public half of a stake key, from either half's envelope.
 *
 * The stake part of an address is a key hash, so a verification key is all
 * this ever needs — and taking one means a miner can leave the stake signing
 * key where it is. A signing key is accepted too, because the obvious thing to
 * have beside a payment key is the stake key from the same derivation, and
 * refusing it would only make the miner convert it by hand.
 *
 * Nothing here ever signs with it. The wallet wants the stake part solely
 * because the ada that pays the fee sits at a base address; a reclaim builds
 * no certificate and touches no reward account.
 */
export async function loadStakePublicKey(path: string): Promise<Core.Ed25519PublicKeyHex> {
  const { type, payload } = readEnvelope(path);
  if (type && !/Stake(Extended)?(Signing|Verification)Key/.test(type)) {
    throw new Error(`${path} is a ${type}, not a stake key`);
  }

  const bytes = payload.length / 2;
  const verification = /VerificationKey/.test(type);
  if (verification) {
    // 32 raw bytes, or an extended verification key: the public key then the
    // chain code, and the chain code is nothing an address is built from.
    if (bytes !== 32 && bytes !== 64) {
      throw new Error(`${path}: expected a 32- or 64-byte verification key, got ${bytes}`);
    }
    return Core.Ed25519PublicKeyHex(payload.slice(0, 64));
  }
  if (bytes === 32) return await publicKeyOf({ hex: payload, extended: false });
  if (bytes === 96 || bytes === 128) {
    return await publicKeyOf({ hex: payload.slice(0, 128), extended: true });
  }
  throw new Error(`${path}: ${bytes} bytes is not a stake key this understands`);
}

/**
 * Wait for libsodium, from this package's own import of it.
 *
 * Extended-key signing is a scalar multiplication that only the *sumo* build of
 * libsodium carries, and `@cardano-sdk/crypto` reaches it through an instance
 * whose `ready` can resolve before the wrappers are attached — a sumo function
 * is then `undefined` and the call throws. Awaiting it here, through the same
 * module specifier, settles the initialisation before any of that runs. It is
 * idempotent and costs nothing after the first await.
 *
 * Nothing warns when this is missing. The failure is a `TypeError` naming a
 * libsodium internal, from inside a dependency, so the only sign it is about
 * key handling at all is which call was on the stack.
 */
async function ready(): Promise<void> {
  await sodium.ready;
}

/**
 * The payment credential a signing key on disk would sign as.
 *
 * No provider, no chain, no wallet: the key hash is a fact about the file. That
 * is what makes it the right check to offer *before* a miner funds anything —
 * `prepay -- derive --authoriser <hash> --key throwaway.skey` answers "can this
 * key authorise a reclaim from the address I am about to send ada to" for
 * nothing, which is the one defence the tooling can give against a mistyped
 * credential (design.md §B PP2-08).
 */
export async function keyHashOf(path: string): Promise<string> {
  const key = await loadSigningKey(path);
  const publicKey = await publicKeyOf(key);
  return Core.Ed25519PublicKey.fromHex(publicKey).hash().hex();
}

/** The public key a loaded key derives, by the routine its kind calls for. */
async function publicKeyOf(key: LoadedKey): Promise<Core.Ed25519PublicKeyHex> {
  await ready();
  const secret = key.extended
    ? Core.Ed25519PrivateKey.fromExtendedBytes(Buffer.from(key.hex, "hex"))
    : Core.Ed25519PrivateKey.fromNormalBytes(Buffer.from(key.hex, "hex"));
  return (await secret.toPublic()).hex();
}


/**
 * The hot wallet, funded from a followed view instead of an address query.
 *
 * Blaze asks the wallet for its UTxOs during coin selection and again for
 * collateral, and `HotSingleWallet` answers each by querying the provider for
 * everything at its address. On Preview that query costs **8–30 s**, because
 * there is no index and the node walks the whole UTxO set — measured as 16,750
 * ms of an 18-second block build, 96% of the total.
 *
 * A `ChainFollower` already knows which outputs are there, having watched the
 * blocks that created and spent them. Resolving them **by reference** is one
 * point lookup for the whole set: ~3 ms.
 *
 * The followed set never substitutes for the chain's answer — it only narrows
 * the question from "what is at this address" to "are these outputs still
 * there". So a stale view cannot produce a wrong answer, only a miss, and a
 * miss falls back to the walk rather than costing a block that was won.
 */
export class FollowedHotWallet extends HotSingleWallet {
  private follower?: FundingSource;

  constructor(
    key: string,
    networkId: Core.NetworkId,
    private readonly ogmios: OgmiosProvider,
  ) {
    super(key, networkId, ogmios);
  }

  /** Attach once the follower exists. Until then this behaves as before. */
  useFollower(follower: FundingSource): void {
    this.follower = follower;
  }

  override async getUnspentOutputs(): Promise<Core.TransactionUnspentOutput[]> {
    const known = this.follower?.funding() ?? [];
    if (known.length === 0) return super.getUnspentOutputs();

    const inputs = known.map((o) => {
      const [txId, index] = o.ref.split("#");
      return new Core.TransactionInput(Core.TransactionId(txId!), BigInt(index!));
    });

    const resolved = await this.ogmios.resolveUnspentOutputs(inputs);

    // Any output the chain no longer has means this view is behind. Walking is
    // then both correct and cheap relative to losing the block — and the walk's
    // result refreshes the view through `checkWallet`.
    if (resolved.length !== known.length) return super.getUnspentOutputs();
    return resolved;
  }
}

/**
 * The outputs at a wallet that may fund a block, from an authoritative read.
 *
 * Pure ada and no datum, deliberately strict. Two unrelated rules need it: the
 * validator permits exactly one WHAT output per block, so selection must never
 * reach for a WHAT-holding output (what `noWhatSelector` protects), and Cardano
 * requires collateral to be pure ada. One filter satisfies both.
 */
export function fundingFrom(utxos: Core.TransactionUnspentOutput[]): FundingOutput[] {
  const usable: FundingOutput[] = [];
  for (const utxo of utxos) {
    const output = utxo.output();
    const value = output.amount();
    if ((value.multiasset()?.size ?? 0) > 0) continue;
    if (output.datum() !== undefined) continue;
    usable.push({
      ref: outputRef(utxo.input().transactionId(), Number(utxo.input().index())),
      lovelace: value.coin(),
    });
  }
  return usable;
}

/**
 * The same wallet, signing with a BIP32-Ed25519 key.
 *
 * `HotSingleWallet` derives its public key and its signatures by treating the
 * key as an ed25519 seed: hash it, clamp it, and the result is the scalar.
 * A key derived from a recovery phrase already *is* the scalar, so that
 * routine answers with a different key entirely — not an error, just the wrong
 * wallet, which is the failure this class exists to prevent. Both are
 * overridden here; everything else about the wallet is unchanged, so the
 * followed-funding optimisation above applies to either kind of key.
 *
 * The address is a base address whenever a stake key is given, because that is
 * where a recovered wallet's ada actually sits. Without one it is an
 * enterprise address with the same payment credential: the right owner for the
 * validator to check, and empty.
 */
export class ExtendedHotWallet extends FollowedHotWallet {
  private constructor(
    private readonly secret: Core.Ed25519PrivateKey,
    private readonly publicKey: Core.Ed25519PublicKeyHex,
    networkId: Core.NetworkId,
    provider: OgmiosProvider,
  ) {
    // The base class stores a normal key, derives a public key from it the
    // normal way and builds an address out of that — none of which is right
    // here, and the first of which will not even hold an extended key. So it
    // is handed a constant that cannot be a key, and the three things it
    // computes from it are replaced in `create`.
    //
    // Nothing reaches that constant: the two methods that would use it, both
    // of which sign, are overridden below. A signature made with it would be
    // one Cardano rejects as a witness nobody asked for, not a spend of
    // anything — there is no address whose key this is.
    super(Core.Ed25519PrivateNormalKeyHex("00".repeat(32)), networkId, provider);
  }

  /**
   * Async because deriving a public key from an extended one is a scalar
   * multiplication through libsodium, which initialises on a promise.
   */
  static async create(
    key: LoadedKey,
    stake: Core.Ed25519PublicKeyHex | undefined,
    networkId: Core.NetworkId,
    provider: OgmiosProvider,
  ): Promise<ExtendedHotWallet> {
    await ready();
    const secret = Core.Ed25519PrivateKey.fromExtendedBytes(Buffer.from(key.hex, "hex"));
    const publicKey = (await secret.toPublic()).hex();
    const wallet = new ExtendedHotWallet(secret, publicKey, networkId, provider);

    const address = new Core.Address({
      type: stake ? Core.AddressType.BasePaymentKeyStakeKey : Core.AddressType.EnterpriseKey,
      networkId,
      paymentPart: {
        type: Core.CredentialType.KeyHash,
        hash: Core.blake2b_224(Core.HexBlob(publicKey)),
      },
      ...(stake
        ? {
            delegationPart: {
              type: Core.CredentialType.KeyHash,
              hash: Core.blake2b_224(Core.HexBlob(stake)),
            },
          }
        : {}),
    });
    // `address` is readonly on the base class and set from the key it was
    // handed. Replacing it is the point of this subclass, and one cast is a
    // smaller thing than a reimplementation of every method that reads it.
    (wallet as { address: Core.Address }).address = address;
    return wallet;
  }

  override async signTransaction(
    tx: Core.Transaction,
    partialSign = true,
  ): Promise<Core.TransactionWitnessSet> {
    if (!partialSign) throw new Error("signTx: this wallet only supports partial signing");
    const signature = await this.secret.sign(Core.HexBlob(tx.getId()));
    const witnesses = new Core.TransactionWitnessSet();
    const witness = new Core.VkeyWitness(this.publicKey, signature.hex());
    witnesses.setVkeys(Core.CborSet.fromCore([witness.toCore()], Core.VkeyWitness.fromCore));
    return witnesses;
  }

  /**
   * Refused rather than inherited: the base implementation reads the key as a
   * normal one, and nothing in this repo signs data.
   */
  override async signData(): Promise<never> {
    throw new Error("signData: not supported for an extended key");
  }
}

/**
 * No default network: a testnet default would give a mainnet node a testnet
 * change address. Callers take it from the chain's artifacts.
 *
 * `stakeKeyPath` only ever changes which address the wallet spends from, and
 * only matters for a key recovered from a recovery phrase — a wallet like that
 * holds its ada at a base address, and without the stake part this would look
 * at an empty enterprise one. A key this node generated has no stake part to
 * give and needs none.
 */
export async function walletFromSigningKey(
  path: string,
  provider: OgmiosProvider,
  networkId: Core.NetworkId,
  stakeKeyPath?: string,
): Promise<FollowedHotWallet> {
  const key = await loadSigningKey(path);
  const stake = stakeKeyPath ? await loadStakePublicKey(stakeKeyPath) : undefined;

  if (!key.extended) {
    if (stake) {
      throw new Error(
        `${path} is a plain signing key, which this node generates and keeps at an\n` +
          `enterprise address. A stake key would name an address it never funds.`,
      );
    }
    return new FollowedHotWallet(Core.Ed25519PrivateNormalKeyHex(key.hex), networkId, provider);
  }
  return await ExtendedHotWallet.create(key, stake, networkId, provider);
}
