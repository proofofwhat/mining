/**
 * Plutus data encodings shared with the validator.
 *
 * Every shape here has a counterpart in `lib/what/types.ak` of proofofwhat/contracts, and the
 * bytes have to agree exactly. The address encoding is the sharpest case: the
 * validator pays the winner by comparing the CBOR committed in the coinbase
 * against `builtin.serialise_data(output.address)`, so a different-but-
 * equivalent encoding means a block nobody can be paid for.
 *
 * `test/plutus.test.ts` pins the encodings against fixtures taken from the
 * Aiken tests.
 */

import { Core } from "@blaze-cardano/sdk";

import { equal } from "../what/hash.js";
import { headerHash } from "../what/header.js";

const { PlutusData, PlutusList, ConstrPlutusData } = Core;
type PlutusDataT = Core.PlutusData;

export type { PlutusDataT as PlutusData };

function list(items: PlutusDataT[]): PlutusDataT {
  const l = new PlutusList();
  for (const item of items) l.add(item);
  return PlutusData.newList(l);
}

function constr(tag: number, fields: PlutusDataT[]): PlutusDataT {
  const list = new PlutusList();
  for (const f of fields) list.add(f);
  return PlutusData.newConstrPlutusData(new ConstrPlutusData(BigInt(tag), list));
}

function bytes(b: Uint8Array): PlutusDataT {
  return PlutusData.newBytes(b);
}

function int(n: bigint | number): PlutusDataT {
  return PlutusData.newInteger(BigInt(n));
}

/** Pull the fields out of a `Constr`, failing loudly on anything else. */
function fields(data: PlutusDataT): { tag: number; items: PlutusDataT[] } {
  const c = data.asConstrPlutusData();
  if (!c) throw new Error("expected a constructor");
  const list = c.getData();
  const items: PlutusDataT[] = [];
  for (let i = 0; i < list.getLength(); i++) items.push(list.get(i));
  return { tag: Number(c.getAlternative()), items };
}

function asBytes(data: PlutusDataT): Uint8Array {
  const b = data.asBoundedBytes();
  if (!b) throw new Error("expected bytes");
  return new Uint8Array(b);
}

function asInt(data: PlutusDataT): bigint {
  const n = data.asInteger();
  if (n === undefined) throw new Error("expected an integer");
  return n;
}

/** `Option<a>`: `Some` is constructor 0, `None` is constructor 1. */
function some(value: PlutusDataT): PlutusDataT {
  return constr(0, [value]);
}

function none(): PlutusDataT {
  return constr(1, []);
}

function option(value: PlutusDataT | undefined): PlutusDataT {
  return value === undefined ? none() : some(value);
}

/** Read an `Option<a>` back, mapping the payload with `read`. */
function asOption<T>(data: PlutusDataT, read: (inner: PlutusDataT) => T): T | undefined {
  const { tag, items } = fields(data);
  if (tag === 1 && items.length === 0) return undefined;
  if (tag === 0 && items.length === 1) return read(items[0]!);
  throw new Error("not an Option");
}

// ## Credentials

/** `cardano/address.Credential`: a key hash or a script hash. */
export type Credential =
  | { kind: "key"; hash: string }
  | { kind: "script"; hash: string };

export function credentialToPlutusData(
  c: Credential | { type: Core.CredentialType; hash: string },
): PlutusDataT {
  const isKey =
    "kind" in c ? c.kind === "key" : c.type === Core.CredentialType.KeyHash;
  return constr(isKey ? 0 : 1, [bytes(Core.fromHex(c.hash as Core.HexBlob))]);
}

export function credentialFromPlutusData(data: PlutusDataT): Credential {
  const { tag, items } = fields(data);
  if (items.length !== 1) throw new Error("malformed credential");
  if (tag !== 0 && tag !== 1) throw new Error("unknown credential constructor");
  return { kind: tag === 0 ? "key" : "script", hash: Core.toHex(asBytes(items[0]!)) };
}

// ## Addresses

/**
 * The CBOR of a Cardano address as Plutus sees it — what goes in the coinbase.
 *
 * Mirrors Aiken's `Address { payment_credential, stake_credential }`:
 * `VerificationKey`/`Script` are constructors 0 and 1 of `Credential`,
 * the stake part is `Option<Referenced<Credential>>`, and `Inline` is
 * constructor 0 of `Referenced`.
 */
export function addressToPlutusData(address: Core.Address): PlutusDataT {
  const props = address.getProps();
  const payment = props.paymentPart;
  if (!payment) throw new Error(`address ${address.toBech32()} has no payment credential`);

  const stake = props.delegationPart;
  const stakePart = stake
    ? some(constr(0, [credentialToPlutusData(stake)])) // Some(Inline(credential))
    : none();

  return constr(0, [credentialToPlutusData(payment), stakePart]);
}

/** The payment credential of an address. */
export function credentialOf(address: Core.Address): Credential {
  const payment = address.getProps().paymentPart;
  if (!payment) throw new Error(`address ${address.toBech32()} has no payment credential`);
  return payment.type === Core.CredentialType.KeyHash
    ? { kind: "key", hash: payment.hash }
    : { kind: "script", hash: payment.hash };
}

/**
 * The commitment bytes for an address, read **through** its encoding.
 *
 * `Core.Address` can be constructed with a `type` that disagrees with its own
 * credentials — `BasePaymentKeyStakeKey` holding a `ScriptHash` delegation,
 * say — and `getProps()` reports the credentials rather than the header byte
 * the ledger will read. Re-decoding from the bytes makes this see exactly what
 * goes on chain, so a guard built on it round-trips through the encoding
 * instead of around it (design.md §B PP-04).
 */
export function addressToCommitment(address: Core.Address): Uint8Array {
  const onChain = Core.Address.fromBytes(address.toBytes());
  return Core.fromHex(addressToPlutusData(onChain).toCbor());
}

/**
 * Parse a bech32 address into the bytes the coinbase commits to.
 *
 * Pass the chain's `networkId` wherever the address will be paid. The
 * commitment itself carries no network, so a mainnet address on a testnet
 * chain commits fine and mines fine, and every block it finds is then refused
 * by the ledger for paying an output on the wrong network.
 */
export function bech32ToCommitment(bech32: string, networkId?: Core.NetworkId): Uint8Array {
  const trimmed = bech32.trim();
  if (!/^addr(_test)?1[0-9a-z]+$/.test(trimmed)) {
    throw new Error("not a bech32 payment address (expected addr1… or addr_test1…)");
  }
  const address = Core.Address.fromBech32(trimmed);
  if (networkId !== undefined && address.getProps().networkId !== networkId) {
    const name = (id: Core.NetworkId | undefined) =>
      id === Core.NetworkId.Mainnet ? "mainnet" : "testnet";
    throw new Error(
      `a ${name(address.getProps().networkId)} address on a ${name(networkId)} chain cannot be paid`,
    );
  }
  const commitment = addressToCommitment(address);
  // Round-trip and **compare**, so a shape we cannot pay to is rejected at
  // authorize time rather than discovered when a block is found. Calling
  // `commitmentToAddress` without comparing its answer only catches the shapes
  // that fail to decode at all; it is the comparison that catches the ones
  // that decode to a different address than the miner asked for — a stake
  // credential whose type is dropped, or a pointer rebuilt as an enterprise
  // address (design.md §B PP-04, design.md §B V3-18).
  const rebuilt = commitmentToAddress(
    commitment,
    address.getProps().networkId ?? Core.NetworkId.Testnet,
  );
  if (rebuilt.toBech32() !== trimmed) {
    throw new Error(
      `this address cannot be committed to: it comes back as ${rebuilt.toBech32()}, ` +
        "so a block paying it would be refused on chain",
    );
  }
  return commitment;
}

/** Rebuild an address from the CBOR a coinbase committed to. */
export function commitmentToAddress(commitment: Uint8Array, networkId: Core.NetworkId): Core.Address {
  const { tag, items } = fields(PlutusData.fromCbor(Core.toHex(commitment) as Core.HexBlob));
  if (tag !== 0 || items.length !== 2) throw new Error("not a Plutus Address");

  const readCredential = (data: PlutusDataT) => {
    const c = credentialFromPlutusData(data);
    return {
      type: c.kind === "key" ? Core.CredentialType.KeyHash : Core.CredentialType.ScriptHash,
      hash: c.hash as Core.Hash28ByteBase16,
    };
  };

  const paymentPart = readCredential(items[0]!);

  const stakeField = fields(items[1]!);
  let delegationPart: ReturnType<typeof readCredential> | undefined;
  if (stakeField.tag === 0) {
    const referenced = fields(stakeField.items[0]!);
    if (referenced.tag !== 0) throw new Error("pointer stake credentials are not supported");
    delegationPart = readCredential(referenced.items[0]!);
  } else if (stakeField.tag !== 1) {
    throw new Error("malformed stake credential");
  }

  // Both parts choose the type, independently. Picking it from the payment
  // part alone rebuilt a script stake credential under the stake-*key* header,
  // which carries the same 28 bytes under the wrong tag: `pays_the_winner`
  // rule 3 then refuses every block for that miner (design.md §B PP-04).
  const isScript = paymentPart.type === Core.CredentialType.ScriptHash;
  const stakeIsScript = delegationPart?.type === Core.CredentialType.ScriptHash;
  const type = delegationPart
    ? isScript
      ? stakeIsScript
        ? Core.AddressType.BasePaymentScriptStakeScript
        : Core.AddressType.BasePaymentScriptStakeKey
      : stakeIsScript
        ? Core.AddressType.BasePaymentKeyStakeScript
        : Core.AddressType.BasePaymentKeyStakeKey
    : isScript
      ? Core.AddressType.EnterpriseScript
      : Core.AddressType.EnterpriseKey;

  return new Core.Address({
    type,
    networkId,
    paymentPart,
    ...(delegationPart ? { delegationPart } : {}),
  });
}

// ## Datums

/** `State` from `lib/what/types.ak` in proofofwhat/contracts: the chain's difficulty state. */
export interface State {
  blockNumber: number;
  currentHash: Uint8Array;
  currentTime: number;
  baseTarget: bigint;
}

export function stateToPlutusData(s: State): PlutusDataT {
  return constr(0, [
    int(s.blockNumber),
    bytes(s.currentHash),
    int(s.currentTime),
    int(s.baseTarget),
  ]);
}

export function stateFromPlutusData(data: PlutusDataT): State {
  const { tag, items } = fields(data);
  if (tag !== 0 || items.length !== 4) throw new Error("not a WHAT State datum");
  return {
    blockNumber: Number(asInt(items[0]!)),
    currentHash: asBytes(items[1]!),
    currentTime: Number(asInt(items[2]!)),
    baseTarget: asInt(items[3]!),
  };
}

/**
 * `WhatDatum`: only the tip. Rewards are paid to the committed address, never
 * to the script, so there is nothing else to dispatch on.
 */
export function tipDatum(state: State): PlutusDataT {
  return constr(0, [stateToPlutusData(state)]);
}

/** The tip's `State`, insisting the datum really is a tip. */
export function stateFromDatum(data: PlutusDataT): State {
  const { tag, items } = fields(data);
  if (tag !== 0 || items.length !== 1) throw new Error("not a WHAT tip datum");
  return stateFromPlutusData(items[0]!);
}

// ## The datum commitment

/**
 * The Plutus data of an output's datum *field*, as the ledger hands it to a
 * script: `NoDatum`, `DatumHash(h)` or `InlineDatum(d)` are constructors 0, 1
 * and 2 of Aiken's `Datum`.
 */
export type DatumField =
  | { kind: "none" }
  | { kind: "hash"; hash: Uint8Array }
  | { kind: "inline"; datum: PlutusDataT };

export function datumFieldToPlutusData(d: DatumField): PlutusDataT {
  switch (d.kind) {
    case "none":
      return constr(0, []);
    case "hash":
      return constr(1, [bytes(d.hash)]);
    case "inline":
      return constr(2, [d.datum]);
  }
}

/**
 * What the coinbase commits for a payout datum: `blake2b_256` of the field's
 * `serialise_data` bytes. Mirrors `coinbase.datum_hash` and is pinned against
 * it in `test/plutus.test.ts`.
 *
 * The hash is of the canonical encoding the validator re-serialises, which is
 * what blaze's own encoder produces too. An inline datum written to the chain
 * in some other encoding still hashes the canonical way on chain.
 */
export function datumHash(d: DatumField): Uint8Array {
  return Core.fromHex(Core.blake2b_256(datumFieldToPlutusData(d).toCbor() as Core.HexBlob));
}

// ## Redeemers

/**
 * `WhatRedeemer::Block`: the header and the coinbase. Nothing names where the
 * reward lands: the validator finds the one output holding WHAT itself, and
 * checks it against the address and datum the coinbase commits.
 */
export function blockRedeemer(header: Uint8Array, coinbase: Uint8Array): PlutusDataT {
  return constr(0, [bytes(header), bytes(coinbase)]);
}

/** `MintRedeemer::Genesis`. */
export function genesisRedeemer(): PlutusDataT {
  return constr(0, []);
}

/** `MintRedeemer::Mine { state_ref }`. */
export function mineRedeemer(txHash: Uint8Array, outputIndex: number): PlutusDataT {
  return constr(1, [outputReference(txHash, outputIndex)]);
}

/**
 * Read a `BlockRedeemer` back. Used by the tests and when diagnosing a
 * rejected submission from the chain's own record of it.
 *
 * Note that an 80-byte header does not appear contiguously in the CBOR:
 * Plutus data chunks byte strings at 64 bytes, so the header arrives as an
 * indefinite-length string of two chunks and is reassembled on decode.
 */
export function decodeBlockRedeemer(data: PlutusDataT): {
  header: Uint8Array;
  coinbase: Uint8Array;
} {
  const { tag, items } = fields(data);
  if (tag !== 0 || items.length !== 2) throw new Error("not a Block redeemer");
  return { header: asBytes(items[0]!), coinbase: asBytes(items[1]!) };
}

/**
 * Pick the block out of a transaction's redeemers, by checking rather than
 * labelling.
 *
 * A WHAT block's header and coinbase live on chain in exactly one place: the
 * spend redeemer of the transaction that moved the tip. Reading them back is
 * how anyone — this node included — redoes the work the validator already did.
 *
 * The candidates arrive unlabelled (`SeenTransaction.redeemers`), because which
 * key a redeemer comes under is a detail of the chain-sync wire format, and
 * getting that key wrong fails *silently*: the bytes are simply never found.
 * There is a better discriminator available, so this uses it — the header must
 * hash to the tip hash the datum claims. Nothing else can pass that, so trying
 * every candidate is safe, and it stays correct if the wire format is spelled
 * differently than expected.
 *
 * Returns undefined when no candidate holds, which is a reader losing two rows
 * on a page and never a mining or submission concern.
 */
export function findBlockRedeemer(
  candidates: string[] | undefined,
  expectHash: Uint8Array,
): { header: Uint8Array; coinbase: Uint8Array } | undefined {
  for (const hex of candidates ?? []) {
    try {
      const decoded = decodeBlockRedeemer(PlutusData.fromCbor(Core.HexBlob(hex)));
      if (equal(headerHash(decoded.header), expectHash)) return decoded;
    } catch {
      // Not a Block redeemer, or not Plutus data at all. A transaction can
      // carry several redeemers and only one of them is this.
      continue;
    }
  }
  return undefined;
}

/**
 * `OutputReference`. Plutus V3 flattened the V2 `TxId` wrapper, so the
 * transaction id is a plain byte string rather than a nested constructor.
 */
export function outputReference(txHash: Uint8Array, outputIndex: number): PlutusDataT {
  return constr(0, [bytes(txHash), int(outputIndex)]);
}
