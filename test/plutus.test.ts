import assert from "node:assert/strict";
import test from "node:test";

import { Core } from "@blaze-cardano/sdk";

import { reviveLargeIntegers } from "../src/chain/ogmios.js";

import {
  addressToCommitment,
  addressToPlutusData,
  bech32ToCommitment,
  blockRedeemer,
  commitmentToAddress,
  credentialOf,
  datumFieldToPlutusData,
  datumHash,
  decodeBlockRedeemer,
  genesisRedeemer,
  mineRedeemer,
  stateFromDatum,
  stateFromPlutusData,
  stateToPlutusData,
  tipDatum,
} from "../src/chain/plutus.js";
import { NO_DATUM_HASH, buildCoinbase, parseCoinbase } from "../src/what/coinbase.js";
import { equal, fromHex, toHex } from "../src/what/hash.js";
import { REFERENCE_INITIAL_TARGET } from "../src/what/parameters.js";

/**
 * The fixture from `validators/what.ak` in proofofwhat/contracts: this exact key hash and
 * this exact CBOR, asserted there as
 * `builtin.serialise_data(address.from_verification_key(miner_vkh))`.
 *
 * If this test fails, the off-chain and on-chain sides disagree about what a
 * payout address looks like, and the validator will refuse to pay any block
 * the server builds. It is not a formatting preference.
 */
const MINER_VKH = "00112233445566778899aabbccddeeff00112233445566778899aabb";
const MINER_COMMITMENT =
  "d8799fd8799f581c00112233445566778899aabbccddeeff00112233445566778899aabbffd87a80ff";

function enterpriseKey(hash: string, networkId = Core.NetworkId.Testnet): Core.Address {
  return new Core.Address({
    type: Core.AddressType.EnterpriseKey,
    networkId,
    paymentPart: { type: Core.CredentialType.KeyHash, hash: hash as Core.Hash28ByteBase16 },
  });
}

test("a key address encodes to the CBOR the validator compares against", () => {
  assert.equal(toHex(addressToCommitment(enterpriseKey(MINER_VKH))), MINER_COMMITMENT);
});

test("a script address uses the Script credential constructor", () => {
  const script = new Core.Address({
    type: Core.AddressType.EnterpriseScript,
    networkId: Core.NetworkId.Testnet,
    paymentPart: { type: Core.CredentialType.ScriptHash, hash: MINER_VKH as Core.Hash28ByteBase16 },
  });
  // Constructor 1 of Credential: d87a9f… rather than d8799f…
  assert.equal(
    toHex(addressToCommitment(script)),
    "d8799fd87a9f581c" + MINER_VKH + "ffd87a80ff",
  );
});

test("a base address carries the stake part as Some(Inline(credential))", () => {
  const base = new Core.Address({
    type: Core.AddressType.BasePaymentKeyStakeKey,
    networkId: Core.NetworkId.Testnet,
    paymentPart: { type: Core.CredentialType.KeyHash, hash: MINER_VKH as Core.Hash28ByteBase16 },
    delegationPart: { type: Core.CredentialType.KeyHash, hash: ("ab".repeat(28)) as Core.Hash28ByteBase16 },
  });
  // Some(x) = d8799f x ff ; Inline(c) = d8799f c ff
  assert.equal(
    toHex(addressToCommitment(base)),
    "d8799fd8799f581c" + MINER_VKH + "ffd8799fd8799fd8799f581c" + "ab".repeat(28) + "ffffffff",
  );
});

test("every address shape round-trips through the commitment", () => {
  const shapes: Core.Address[] = [
    enterpriseKey(MINER_VKH),
    enterpriseKey(MINER_VKH, Core.NetworkId.Mainnet),
    new Core.Address({
      type: Core.AddressType.EnterpriseScript,
      networkId: Core.NetworkId.Testnet,
      paymentPart: { type: Core.CredentialType.ScriptHash, hash: MINER_VKH as Core.Hash28ByteBase16 },
    }),
    new Core.Address({
      type: Core.AddressType.BasePaymentKeyStakeKey,
      networkId: Core.NetworkId.Testnet,
      paymentPart: { type: Core.CredentialType.KeyHash, hash: MINER_VKH as Core.Hash28ByteBase16 },
      delegationPart: {
        type: Core.CredentialType.KeyHash,
        hash: ("cd".repeat(28)) as Core.Hash28ByteBase16,
      },
    }),
    // The two shapes PP-04 found missing: a script stake credential under
    // either kind of payment part.
    new Core.Address({
      type: Core.AddressType.BasePaymentKeyStakeScript,
      networkId: Core.NetworkId.Testnet,
      paymentPart: { type: Core.CredentialType.KeyHash, hash: MINER_VKH as Core.Hash28ByteBase16 },
      delegationPart: {
        type: Core.CredentialType.ScriptHash,
        hash: ("cd".repeat(28)) as Core.Hash28ByteBase16,
      },
    }),
    new Core.Address({
      type: Core.AddressType.BasePaymentScriptStakeScript,
      networkId: Core.NetworkId.Testnet,
      paymentPart: { type: Core.CredentialType.ScriptHash, hash: MINER_VKH as Core.Hash28ByteBase16 },
      delegationPart: {
        type: Core.CredentialType.ScriptHash,
        hash: ("cd".repeat(28)) as Core.Hash28ByteBase16,
      },
    }),
  ];

  for (const address of shapes) {
    const commitment = addressToCommitment(address);
    const back = commitmentToAddress(commitment, address.getProps().networkId!);
    assert.equal(back.toBech32(), address.toBech32(), `round trip of ${address.toBech32()}`);
  }
});

test("bech32 usernames are accepted, nonsense is not", () => {
  const bech32 = enterpriseKey(MINER_VKH).toBech32();
  assert.equal(toHex(bech32ToCommitment(bech32)), MINER_COMMITMENT);
  assert.equal(toHex(bech32ToCommitment(` ${bech32}\n`)), MINER_COMMITMENT, "whitespace tolerated");

  assert.throws(() => bech32ToCommitment("worker1"), /bech32/);
  assert.throws(() => bech32ToCommitment(""), /bech32/);
  // A stake address is not somewhere a reward can be paid.
  assert.throws(() => bech32ToCommitment("stake_test1uqqpzg3ng32kvaugnx4thnxaamlsqyfzxdz92enh3zv64wcnsrn6h"), /bech32/);
});

test("an address on the other network is refused when the chain's is given", () => {
  // The commitment carries no network, so without this check a mainnet address
  // mines on a testnet chain and every block it finds is refused by the ledger.
  const testnet = enterpriseKey(MINER_VKH).toBech32();
  const mainnet = enterpriseKey(MINER_VKH, Core.NetworkId.Mainnet).toBech32();

  assert.equal(toHex(bech32ToCommitment(testnet, Core.NetworkId.Testnet)), MINER_COMMITMENT);
  assert.equal(toHex(bech32ToCommitment(mainnet, Core.NetworkId.Mainnet)), MINER_COMMITMENT);
  assert.throws(() => bech32ToCommitment(mainnet, Core.NetworkId.Testnet), /mainnet address on a testnet chain/);
  assert.throws(() => bech32ToCommitment(testnet, Core.NetworkId.Mainnet), /testnet address on a mainnet chain/);
});

test("the committed address survives a trip through a coinbase", () => {
  const commitment = bech32ToCommitment(enterpriseKey(MINER_VKH).toBech32());
  const coinbase = buildCoinbase({ height: 1, address: commitment, extranonce: fromHex("00") });
  const parsed = parseCoinbase(coinbase);

  assert.ok(equal(parsed.address, commitment));
  assert.equal(
    commitmentToAddress(parsed.address, Core.NetworkId.Testnet).toBech32(),
    enterpriseKey(MINER_VKH).toBech32(),
  );
});

test("the State datum round-trips", () => {
  const state = {
    blockNumber: 41,
    currentHash: fromHex("ab".repeat(32)),
    currentTime: 1_800_000_000_000,
    baseTarget: REFERENCE_INITIAL_TARGET,
  };
  const back = stateFromPlutusData(stateToPlutusData(state));

  assert.equal(back.blockNumber, state.blockNumber);
  assert.ok(equal(back.currentHash, state.currentHash));
  assert.equal(back.currentTime, state.currentTime);
  assert.equal(back.baseTarget, state.baseTarget);
});

test("the State datum matches the genesis datum the validator builds", () => {
  // Four fields, constructor 0: height, tip hash, time, base target.
  const cbor = stateToPlutusData({
    blockNumber: 0,
    currentHash: fromHex("8e1e13415cdd624c6309015b1aa5e0b3d64b776c2c69bce53e52ed848772bcfd"),
    currentTime: 1_800_000_000_000,
    baseTarget: REFERENCE_INITIAL_TARGET,
  }).toCbor();

  assert.ok(cbor.startsWith("d8799f00"), `unexpected datum shape: ${cbor}`);
  assert.ok(cbor.includes("8e1e13415cdd624c6309015b1aa5e0b3d64b776c2c69bce53e52ed848772bcfd"));
  assert.ok(cbor.endsWith("ff"), "indefinite-length encoding, as Aiken emits");
});

// ## The tip, the datum commitment and the redeemers
//
// Same discipline as the address commitment above: each hex literal is
// asserted on the Aiken side too, in `what.ak`'s and `coinbase.ak`'s pinned
// encoding tests.

const POOL_SCRIPT = "aabbccddeeff00112233445566778899aabbccddeeff001122334455";

test("the tip datum is the Tip constructor, not a bare State", () => {
  const state = {
    blockNumber: 0,
    currentHash: fromHex("8e1e13415cdd624c6309015b1aa5e0b3d64b776c2c69bce53e52ed848772bcfd"),
    currentTime: 1_800_000_000_000,
    baseTarget: REFERENCE_INITIAL_TARGET,
  };

  assert.equal(
    tipDatum(state).toCbor(),
    "d8799fd8799f0058208e1e13415cdd624c6309015b1aa5e0b3d64b776c2c69bce53e52ed848772bcfd1b000001a3185c5000c2581b010000000000000000000000000000000000000000000000000000ffff",
  );
  assert.equal(stateFromDatum(tipDatum(state)).blockNumber, 0);
  // A bare State is not a tip datum.
  assert.throws(() => stateFromDatum(stateToPlutusData(state)));
});

test("the no-datum commitment is the one the validator pins", () => {
  // `coinbase.datum_hash(NoDatum)`, from `the_no_datum_commitment_is_pinned`.
  // The Stratum server commits this for every wallet address, so a mismatch is
  // every block refused.
  assert.equal(datumFieldToPlutusData({ kind: "none" }).toCbor(), "d87980");
  assert.equal(
    toHex(datumHash({ kind: "none" })),
    "923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec",
  );
  assert.ok(equal(datumHash({ kind: "none" }), NO_DATUM_HASH));
});

test("datum commitments use the ledger's Datum constructors", () => {
  // `an_inline_datum_commitment_is_pinned` and
  // `a_datum_hash_commitment_is_pinned` in `coinbase.ak`.
  assert.equal(
    datumFieldToPlutusData({ kind: "inline", datum: Core.PlutusData.newInteger(42n) }).toCbor(),
    "d87b9f182aff",
  );
  assert.equal(
    datumFieldToPlutusData({ kind: "hash", hash: fromHex("aa".repeat(32)) }).toCbor(),
    `d87a9f5820${"aa".repeat(32)}ff`,
  );
  assert.equal(
    toHex(datumHash({ kind: "inline", datum: Core.PlutusData.newInteger(42n) })),
    Core.blake2b_256("d87b9f182aff" as Core.HexBlob),
  );
});

test("a coinbase carries the datum commitment after the address", () => {
  const commitment = fromHex(MINER_COMMITMENT);
  const coinbase = buildCoinbase({ height: 1, address: commitment, extranonce: fromHex("00".repeat(8)) });

  // `coinbase_1` in `what.ak`, which `header_1` was mined against.
  assert.equal(
    toHex(coinbase),
    `57484154000000010029${MINER_COMMITMENT}923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec0000000000000000`,
  );
  assert.ok(equal(parseCoinbase(coinbase).datum!, NO_DATUM_HASH));

  const custom = datumHash({ kind: "inline", datum: Core.PlutusData.newInteger(7n) });
  const withDatum = buildCoinbase({ height: 2, address: commitment, datum: custom, extranonce: new Uint8Array() });
  assert.ok(equal(parseCoinbase(withDatum).datum!, custom));

  // The old format, an address with nothing after it, is refused.
  assert.throws(() => parseCoinbase(fromHex(`57484154000000010029${MINER_COMMITMENT}`)));
});

test("a payout credential comes from an address", () => {
  assert.deepEqual(credentialOf(enterpriseKey(MINER_VKH)), { kind: "key", hash: MINER_VKH });

  const scriptAddress = new Core.Address({
    type: Core.AddressType.EnterpriseScript,
    networkId: Core.NetworkId.Testnet,
    paymentPart: {
      type: Core.CredentialType.ScriptHash,
      hash: POOL_SCRIPT as Core.Hash28ByteBase16,
    },
  });
  assert.deepEqual(credentialOf(scriptAddress), { kind: "script", hash: POOL_SCRIPT });
  assert.equal(
    addressToPlutusData(scriptAddress).toCbor(),
    "d8799fd87a9f581caabbccddeeff00112233445566778899aabbccddeeff001122334455ffd87a80ff",
  );
});

test("redeemers use the constructors the validator expects", () => {
  assert.equal(genesisRedeemer().toCbor(), "d87980", "Genesis is constructor 0, no fields");

  const mine = mineRedeemer(fromHex("11".repeat(32)), 3);
  assert.ok(mine.toCbor().startsWith("d87a9f"), "Mine is constructor 1");
  assert.ok(mine.toCbor().includes("11".repeat(32)));

  // An 80-byte header is chunked by CBOR at 64 bytes, so assert on the
  // decoded value rather than the hex: what matters is that the validator
  // reassembles exactly 80 bytes.
  const header = fromHex("22".repeat(80));
  const coinbase = fromHex("33".repeat(40));
  const block = blockRedeemer(header, coinbase);
  assert.ok(block.toCbor().startsWith("d8799f"), "Block is constructor 0");

  const decoded = decodeBlockRedeemer(block);
  assert.equal(decoded.header.length, 80);
  assert.ok(equal(decoded.header, header));
  assert.ok(equal(decoded.coinbase, coinbase));
});

test("the pinned redeemer bytes match the Aiken fixtures", () => {
  // `the_block_redeemer_is_pinned` and `the_mint_redeemers_are_pinned`.
  assert.equal(
    blockRedeemer(fromHex("22".repeat(8)), fromHex("33".repeat(4))).toCbor(),
    "d8799f4822222222222222224433333333ff",
  );
  assert.equal(
    mineRedeemer(fromHex("00".repeat(31) + "01"), 0).toCbor(),
    "d87a9fd8799f5820000000000000000000000000000000000000000000000000000000000000000100ffff",
  );
});

test("Ogmios quantities above 2^53 survive parsing", () => {
  // Ogmios sends quantities as JSON numbers. Without the reviver, anything
  // past 2^53 is silently rounded, and a wrong lovelace figure shows up much
  // later as a transaction that will not balance.
  const parse = (text: string) => JSON.parse(text, reviveLargeIntegers as never);

  // WHAT's entire supply: safe either way, but it must stay exact.
  const supply = parse('{"q":2099999997690000}');
  assert.equal(BigInt(supply.q), 2_099_999_997_690_000n);

  // Lovelace amounts that a naive parse corrupts.
  for (const literal of ["12345678901234567", "9007199254740993", "45000000000000001"]) {
    const revived = parse(`{"q":${literal}}`).q;
    assert.equal(typeof revived, "bigint", `${literal} should be promoted`);
    assert.equal(revived, BigInt(literal));
    // And confirm the naive path really would have been wrong.
    assert.notEqual(String(JSON.parse(`{"q":${literal}}`).q), literal);
  }

  // Everything small stays an ordinary number, so slots and indices are
  // unaffected.
  for (const literal of ["0", "-1", "3422", "9007199254740991", "1.5", "1e3"]) {
    assert.equal(typeof parse(`{"q":${literal}}`).q, "number", `${literal} should stay a number`);
  }
})

/**
 * PP-04. A payout address delegating to a script stake credential used to pass
 * every off-chain guard and then kill every block the miner found: the type was
 * chosen from the payment part alone, so the address came back under the
 * stake-*key* header (0x00) carrying the same 28 bytes the miner had put under
 * the stake-*script* header (0x20). `pays_the_winner` rule 3 refuses that, and
 * the endpoint forfeits its collateral once per block while the miner sees only
 * blocks that never land.
 */
test("a script stake credential keeps its header through the commitment (PP-04)", () => {
  const stakeScript = new Core.Address({
    type: Core.AddressType.BasePaymentKeyStakeScript,
    networkId: Core.NetworkId.Testnet,
    paymentPart: { type: Core.CredentialType.KeyHash, hash: MINER_VKH as Core.Hash28ByteBase16 },
    delegationPart: {
      type: Core.CredentialType.ScriptHash,
      hash: ("cd".repeat(28)) as Core.Hash28ByteBase16,
    },
  });

  const commitment = addressToCommitment(stakeScript);
  const back = commitmentToAddress(commitment, Core.NetworkId.Testnet);

  assert.equal(back.toBech32(), stakeScript.toBech32(), "rebuilds as the same address");
  assert.equal(
    back.getProps().type,
    Core.AddressType.BasePaymentKeyStakeScript,
    "and under the stake-script header, not the stake-key one",
  );
  assert.equal(
    back.toBytes().slice(0, 2),
    stakeScript.toBytes().slice(0, 2),
    "same header byte on chain — 0x20, not 0x00",
  );
  // The guard the block builder runs, and the one authorize runs.
  assert.equal(toHex(addressToCommitment(back)), toHex(commitment));
  assert.equal(toHex(bech32ToCommitment(stakeScript.toBech32())), toHex(commitment));
});

/**
 * The structural half of the PP-04 fix: `bech32ToCommitment` compares its
 * round-trip instead of only performing it. A pointer address commits as the
 * enterprise address of the same key (design.md §B V3-18), which is a different
 * address from the one the miner asked to be paid — so it is now a refusal at
 * authorize rather than a surprise when a block is found.
 */
test("an address that comes back as a different address is refused (V3-18)", () => {
  const pointer = new Core.Address({
    type: Core.AddressType.PointerKey,
    networkId: Core.NetworkId.Testnet,
    paymentPart: { type: Core.CredentialType.KeyHash, hash: MINER_VKH as Core.Hash28ByteBase16 },
    pointer: { slot: 1n, txIndex: 2n, certIndex: 3n },
  });

  assert.throws(
    () => bech32ToCommitment(pointer.toBech32()),
    /cannot be committed to|comes back as/,
    "a pointer address does not survive the round trip, so it is refused up front",
  );
});
