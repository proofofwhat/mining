import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Core } from "@blaze-cardano/sdk";
import sodium from "libsodium-wrappers-sumo";

import { ExtendedHotWallet, loadSigningKey, loadStakePublicKey } from "../src/chain/wallet.js";
import type { OgmiosProvider } from "../src/chain/ogmios.js";

/**
 * The wallet a recovery phrase gives you.
 *
 * Every wallet a miner already owns — Lace, a hardware wallet, anything
 * following CIP-1852 — holds BIP32-Ed25519 keys, and the hazard they carry is
 * that the ordinary ed25519 routine accepts one without complaint and answers
 * with a different key. These tests are against that: the address has to be
 * the one the derivation says, and the signature has to verify under the
 * public key the address was built from.
 *
 * The entropy here is a constant, not a wallet. It derives a real key, which
 * is the point — nothing in this file should ever hold a key that is also
 * somewhere else.
 */
const ENTROPY = Buffer.alloc(32, 7);

const HARDENED = 0x80000000;
const hard = (n: number) => (n + HARDENED) >>> 0;

/**
 * The same wait `src/chain/wallet.ts` makes, for the same reason: BIP32
 * derivation here reaches libsodium directly, and the sumo wrappers have to be
 * attached before it does. Only these tests derive; nothing in `src/` does.
 */
async function account(index: number) {
  await sodium.ready;
  const root = await Core.Bip32PrivateKey.fromBip39Entropy(ENTROPY, "");
  const payment = await root.derive([hard(1852), hard(1815), hard(index), 0, 0]);
  const stake = await root.derive([hard(1852), hard(1815), hard(index), 2, 0]);
  return { payment, stake };
}

/**
 * The envelope `cardano-cli key convert-cardano-address-key` writes: the
 * 128-byte `XPrv`, which is the extended secret, then the public key, then the
 * chain code. `Bip32PrivateKey.hex()` is the first 96 of those bytes — secret
 * and chain code — so the public key is spliced into the middle to reach the
 * layout the loader has to cope with.
 */
async function paymentEnvelope(key: Core.Bip32PrivateKey): Promise<string> {
  const bytes = key.hex();
  const publicKey = (await key.toPublic()).toRawKey().hex();
  const payload = bytes.slice(0, 128) + publicKey + bytes.slice(128);
  return JSON.stringify({
    type: "PaymentExtendedSigningKeyShelley_ed25519_bip32",
    description: "Payment Signing Key",
    cborHex: `5880${payload}`,
  });
}

function stakeEnvelope(key: Core.Bip32PrivateKey): string {
  return JSON.stringify({
    type: "StakeExtendedSigningKeyShelley_ed25519_bip32",
    description: "Stake Signing Key",
    cborHex: `5860${key.hex()}`,
  });
}

function written(name: string, contents: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "what-wallet-")), name);
  writeFileSync(path, contents);
  return path;
}

/** Nothing here reaches the chain; the wallet only has to be constructible. */
const provider = {} as OgmiosProvider;

test("an extended key loads as extended, and a plain one does not", async () => {
  const { payment } = await account(0);
  const extended = await loadSigningKey(written("p.skey", await paymentEnvelope(payment)));
  assert.equal(extended.extended, true);
  assert.equal(extended.hex.length, 128);

  const plain = await loadSigningKey(
    written("n.skey", JSON.stringify({
      type: "PaymentSigningKeyShelley_ed25519",
      cborHex: `5820${"11".repeat(32)}`,
    })),
  );
  assert.equal(plain.extended, false);
  assert.equal(plain.hex, "11".repeat(32));
});

test("an envelope whose public key is not its secret's is refused", async () => {
  const { payment } = await account(0);
  const good = JSON.parse(await paymentEnvelope(payment)) as { cborHex: string };
  // One byte of the stated public key, which sits at offset 64.
  const cborHex =
    good.cborHex.slice(0, 4 + 128) +
    (good.cborHex[4 + 128] === "a" ? "b" : "a") +
    good.cborHex.slice(4 + 129);

  await assert.rejects(
    loadSigningKey(written("bad.skey", JSON.stringify({ ...good, cborHex }))),
    /is not the/,
  );
});

test("the address is the one the derivation gives, payment and stake both", async () => {
  const { payment, stake } = await account(2);
  const key = await loadSigningKey(written("p.skey", await paymentEnvelope(payment)));
  const stakeKey = await loadStakePublicKey(written("s.skey", stakeEnvelope(stake)));

  const wallet = await ExtendedHotWallet.create(key, stakeKey, Core.NetworkId.Testnet, provider);
  const address = await wallet.getChangeAddress();
  const props = address.getProps();

  const hashOf = async (k: Core.Bip32PrivateKey) =>
    Core.blake2b_224(Core.HexBlob((await k.toPublic()).toRawKey().hex()));

  assert.equal(props.paymentPart?.hash, await hashOf(payment));
  assert.equal(props.delegationPart?.hash, await hashOf(stake));
  assert.equal(address.toBech32().startsWith("addr_test1q"), true);
});

test("without a stake key the address is enterprise, same payment credential", async () => {
  const { payment } = await account(2);
  const key = await loadSigningKey(written("p.skey", await paymentEnvelope(payment)));

  const base = await ExtendedHotWallet.create(
    key,
    (await (await account(2)).stake.toPublic()).toRawKey().hex(),
    Core.NetworkId.Testnet,
    provider,
  );
  const enterprise = await ExtendedHotWallet.create(
    key,
    undefined,
    Core.NetworkId.Testnet,
    provider,
  );

  const address = await enterprise.getChangeAddress();
  assert.equal(address.toBech32().startsWith("addr_test1v"), true);
  assert.equal(
    address.getProps().paymentPart?.hash,
    (await base.getChangeAddress()).getProps().paymentPart?.hash,
  );
  assert.equal(address.getProps().delegationPart, undefined);
});

/**
 * The one that matters. A signature made the normal way would be a valid
 * ed25519 signature of *some* key, so verifying it is only meaningful against
 * the public key the address was built from.
 */
test("the witness verifies under the address's own public key", async () => {
  const { payment, stake } = await account(1);
  const key = await loadSigningKey(written("p.skey", await paymentEnvelope(payment)));
  const stakeKey = await loadStakePublicKey(written("s.skey", stakeEnvelope(stake)));
  const wallet = await ExtendedHotWallet.create(key, stakeKey, Core.NetworkId.Testnet, provider);

  const body = new Core.TransactionBody(
    Core.CborSet.fromCore([], Core.TransactionInput.fromCore),
    [],
    0n,
    undefined,
  );
  const tx = new Core.Transaction(body, new Core.TransactionWitnessSet());

  const witnesses = await wallet.signTransaction(tx, true);
  const vkeys = [...(witnesses.vkeys()?.toCore() ?? [])];
  assert.equal(vkeys.length, 1);
  const [vkey, signature] = vkeys[0]!;

  const expected = (await payment.toPublic()).toRawKey();
  assert.equal(vkey, expected.hex());
  assert.equal(
    await expected.verify(Core.Ed25519Signature.fromHex(signature), Core.HexBlob(tx.getId())),
    true,
  );
  assert.equal(
    (await wallet.getChangeAddress()).getProps().paymentPart?.hash,
    Core.blake2b_224(Core.HexBlob(vkey)),
  );
});
