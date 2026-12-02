import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ShareLedger } from "../src/pool/ledger.js";
import { PoolStratumServer } from "../src/stratum/pool.js";
import { SoloStratumServer } from "../src/stratum/solo.js";
import type { PrepayGate } from "../src/chain/prepay.js";
import { addressToCommitment } from "../src/chain/plutus.js";
import { Core } from "@blaze-cardano/sdk";
import { fromHex, toHex } from "../src/what/hash.js";
import { parseCoinbase } from "../src/what/coinbase.js";
import type { GradedShare, Job, Tip } from "../src/stratum/job.js";
import { createConnection } from "node:net";

const WHAT = 100_000_000n;
const REWARD = 50n * WHAT;

function ledgerIn(directory: string, options: Record<string, unknown> = {}): ShareLedger {
  return new ShareLedger({
    path: join(directory, "pool.json"),
    log: () => undefined,
    ...options,
  });
}

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "what-pool-"));
}

test("the PPLNS window pays in proportion to weighted difficulty", (t) => {
  const directory = scratch();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const ledger = ledgerIn(directory, { fee: 0 });
  ledger.setBlockDifficulty(1_000_000);

  // Three shares of weight 1 from alice, one of weight 3 from bob: equal work,
  // so an equal split. Counting shares rather than weighting them would have
  // paid alice three times as much for the same hashing, which is exactly what
  // vardiff would let a miner engineer.
  ledger.record("alice", 1);
  ledger.record("alice", 1);
  ledger.record("alice", 1);
  ledger.record("bob", 3);

  const credited = ledger.settle(REWARD);
  assert.equal(credited.get("alice"), REWARD / 2n);
  assert.equal(credited.get("bob"), REWARD / 2n);
  assert.equal(credited.get("alice")! + credited.get("bob")!, REWARD);
});

test("the pool's fee is the difference between what it holds and what it owes", (t) => {
  const directory = scratch();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const ledger = ledgerIn(directory, { fee: 0.02 });
  ledger.setBlockDifficulty(1_000);
  ledger.record("alice", 10);

  const credited = ledger.settle(REWARD);
  assert.equal(credited.get("alice"), (REWARD * 98n) / 100n);

  // Nothing is created or destroyed: the reward is the miners' credit plus the
  // fee, exactly, with the rounding remainder on the pool's side.
  assert.equal(ledger.summary.owed + ledger.summary.fees, REWARD);
});

test("a block with no shares behind it is kept, not conjured away", (t) => {
  const directory = scratch();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const ledger = ledgerIn(directory);
  const credited = ledger.settle(REWARD);
  assert.equal(credited.size, 0);
  assert.equal(ledger.summary.fees, REWARD);
  assert.equal(ledger.summary.owed, 0n);
});

test("the window is trimmed by weight, so vardiff cannot stretch it", (t) => {
  const directory = scratch();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const ledger = ledgerIn(directory, { fee: 0, windowMultiple: 2 });
  ledger.setBlockDifficulty(10); // capacity 20

  for (let i = 0; i < 30; i++) ledger.record("alice", 1);
  assert.ok(ledger.summary.windowWeight <= 20, `window weight ${ledger.summary.windowWeight}`);

  // Early work falls out of the window: a miner who stops stops being paid,
  // which is the whole reason the window is finite.
  ledger.record("bob", 20);
  const credited = ledger.settle(REWARD);
  assert.equal(credited.has("alice"), false, "alice's shares have aged out");
  assert.equal(credited.get("bob"), REWARD);
});

test("a capacity below one share's weight still leaves a share to pay", (t) => {
  const directory = scratch();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  // An unclamped chain can sit far below any share difficulty vardiff would
  // choose, so the window's capacity is legitimately smaller than a single
  // share. Trimming must stop at one share rather than emptying the window:
  // it did not, and every block paid nobody while the reward fell to fees.
  const ledger = ledgerIn(directory, { fee: 0, windowMultiple: 2 });
  ledger.setBlockDifficulty(1e-7); // capacity 2e-7, against shares of 0.001

  for (let i = 0; i < 5; i++) ledger.record("alice", 0.001);
  assert.ok(ledger.summary.windowWeight > 0, "window must not be emptied");

  const credited = ledger.settle(REWARD);
  assert.equal(credited.get("alice"), REWARD, "the last share carries the block");
});

test("balances survive a restart, and only confirmed payouts clear them", (t) => {
  const directory = scratch();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const first = ledgerIn(directory, { fee: 0 });
  first.setBlockDifficulty(100);
  first.record("alice", 10);
  first.settle(REWARD);
  const owed = first.owedTo("alice");
  first.close();

  // An open endpoint's miners are anonymous. There is nobody to ask to re-earn
  // credit lost to a restart, so it has to be on disk.
  const second = ledgerIn(directory, { fee: 0 });
  assert.equal(second.owedTo("alice"), owed);
  assert.equal(second.summary.blocks, 1);

  // A partial payment leaves the rest owed; only `settled` moves anything.
  second.settled([{ miner: "alice", amount: owed / 2n }]);
  assert.equal(second.owedTo("alice"), owed - owed / 2n);
  second.settled([{ miner: "alice", amount: owed - owed / 2n }]);
  assert.equal(second.owedTo("alice"), 0n);
  second.close();
});

test("the payout threshold holds small balances back", (t) => {
  const directory = scratch();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const ledger = ledgerIn(directory, { fee: 0, threshold: 10n * WHAT });
  ledger.setBlockDifficulty(1_000);
  ledger.record("alice", 999);
  ledger.record("bob", 1);
  ledger.settle(REWARD);

  const due = ledger.due();
  assert.equal(due.length, 1);
  assert.equal(due[0]!.miner, "alice");
  assert.ok(ledger.owedTo("bob") > 0n, "bob is still owed, just not yet paid");
});

test("a fee that is not a fraction is refused", (t) => {
  const directory = scratch();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  assert.throws(() => ledgerIn(directory, { fee: 1 }));
  assert.throws(() => ledgerIn(directory, { fee: -0.1 }));
});

// ## The two modes over one engine

const POOL_ADDRESS = Core.Address.fromBech32(
  new Core.Address({
    type: Core.AddressType.EnterpriseKey,
    networkId: Core.NetworkId.Testnet,
    paymentPart: {
      type: Core.CredentialType.KeyHash,
      hash: "ff".repeat(28) as Core.Hash28ByteBase16,
    },
  }).toBech32(),
);

const MINER_ADDRESS = new Core.Address({
  type: Core.AddressType.EnterpriseKey,
  networkId: Core.NetworkId.Testnet,
  paymentPart: {
    type: Core.CredentialType.KeyHash,
    hash: "11".repeat(28) as Core.Hash28ByteBase16,
  },
}).toBech32();

const TIP: Tip = {
  height: 1,
  hash: fromHex("ab".repeat(32)),
  time: 1_800_000_000_000,
  baseTarget: 1n << 224n,
  clock: 1_800_000_000_000,
};

/** Connect, authorize, and return the server's reply to the authorize alone. */
async function authorize(port: number, username: string): Promise<Record<string, any>> {
  const socket = createConnection({ host: "127.0.0.1", port });
  await new Promise((resolve) => socket.once("connect", resolve));

  let buffer = "";
  const reply = new Promise<Record<string, any>>((resolve) => {
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let at: number;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.id === 2) resolve(message);
      }
    });
  });

  socket.write(`${JSON.stringify({ id: 1, method: "mining.subscribe", params: [] })}\n`);
  socket.write(
    `${JSON.stringify({ id: 2, method: "mining.authorize", params: [username, "x"] })}\n`,
  );
  const answer = await reply;
  socket.destroy();
  return answer;
}

test("a refused miner is told the price, not just that they are refused", async (t) => {
  // The one sentence a rig displays. A prepay funded at the wrong price is not
  // rejected by anything — it is a *different address*, one this endpoint never
  // queries — so the miner's ada is sitting safely somewhere invisible while
  // they are turned away. "No funded prepay" is true and names the wrong
  // problem; the price is what lets them re-derive and fix it.
  //
  // Stubbed at the two members `solo.ts` uses, deliberately: a real gate would
  // need `artifacts/preview.json`, which is a chain's genesis preimage and
  // never in the repo.
  //
  // `refusalFor` is the sentence, and here it carries the address too — which
  // a real gate only has once a lookup has returned, so the first refusal after
  // a cold start is the price alone. `test/prepay.test.ts` pins both shapes.
  const gate = {
    admits: () => false,
    publishedPrice: "2.200000 ADA",
    refusalFor: () =>
      "no funded prepay at 2.200000 ADA a block; send ada to addr_test1wqg5rxmx4sruudwtxwtpu9z8wtzv74xzsns822ac8tpyj6cz2rm6w",
  } as unknown as PrepayGate;

  const server = new SoloStratumServer({
    port: 0,
    log: () => undefined,
    onBlock: async () => undefined,
    networkId: Core.NetworkId.Testnet,
    gate,
  });
  await server.listen();
  t.after(() => server.close());
  server.setTip(TIP);

  const refusal = await authorize(server.port, MINER_ADDRESS);
  assert.equal(refusal.result, null, "refused");
  assert.match(
    String(refusal.error?.[1]),
    /no funded prepay at 2\.200000 ADA a block/,
    "and the price reaches the rig, so the miner can derive the right address",
  );
  assert.match(
    String(refusal.error?.[1]),
    /send ada to addr_test1w/,
    "and so does where to send it, which is the whole instruction in one line",
  );
});

/** Connect, handshake, and return the first `mining.notify` the server sends. */
async function firstJob(port: number, username: string): Promise<unknown[]> {
  const socket = createConnection({ host: "127.0.0.1", port });
  await new Promise((resolve) => socket.once("connect", resolve));

  const notifies: unknown[][] = [];
  let buffer = "";
  const seen = new Promise<void>((resolve) => {
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let at: number;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.method === "mining.notify") {
          notifies.push(message.params);
          resolve();
        }
      }
    });
  });

  socket.write(`${JSON.stringify({ id: 1, method: "mining.subscribe", params: [] })}\n`);
  socket.write(
    `${JSON.stringify({ id: 2, method: "mining.authorize", params: [username, "x"] })}\n`,
  );
  await seen;
  socket.destroy();
  return notifies[0]!;
}

/** The address a job's coinbase commits, read back off the wire. */
function committedAddress(params: unknown[]): string {
  const coinb1 = fromHex(params[2] as string);
  const coinb2 = fromHex(params[3] as string);
  // Four bytes of extranonce1 and four of extranonce2 sit between them.
  const coinbase = new Uint8Array(coinb1.length + 8 + coinb2.length);
  coinbase.set(coinb1, 0);
  coinbase.set(coinb2, coinb1.length + 8);
  return toHex(parseCoinbase(coinbase).address);
}

test("solo mode commits the miner's address; pool mode commits the pool's", async (t) => {
  const directory = scratch();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const onBlock = async (_f: GradedShare, _j: Job, _m: string) => undefined;

  const solo = new SoloStratumServer({
    port: 0,
    log: () => undefined,
    onBlock,
    networkId: Core.NetworkId.Testnet,
    gate: undefined,
  });
  await solo.listen();
  t.after(() => solo.close());
  solo.setTip(TIP);

  assert.equal(
    committedAddress(await firstJob(solo.port, MINER_ADDRESS)),
    toHex(addressToCommitment(Core.Address.fromBech32(MINER_ADDRESS))),
    "solo pays its finder, so the finder's address is in the work",
  );

  const ledger = ledgerIn(directory);
  const pool = new PoolStratumServer({
    port: 0,
    log: () => undefined,
    onBlock,
    poolAddress: addressToCommitment(POOL_ADDRESS),
    ledger,
    networkId: Core.NetworkId.Testnet,
  });
  await pool.listen();
  t.after(() => {
    ledger.close();
    return pool.close();
  });
  pool.setTip(TIP);

  // The one policy difference between the two modes, and the whole reason the
  // pool's single account is the one that gets credited.
  assert.equal(
    committedAddress(await firstJob(pool.port, MINER_ADDRESS)),
    toHex(addressToCommitment(POOL_ADDRESS)),
  );
});

test("an open endpoint caps connections and drops silent ones", async (t) => {
  // Hardening is about file descriptors and CPU, not money: an operator cannot
  // be drained of ada by mass connections, because ada is only ever spent when
  // a block is found, which costs real electricity.
  const server = new SoloStratumServer({
    port: 0,
    log: () => undefined,
    onBlock: async () => undefined,
    networkId: Core.NetworkId.Testnet,
    maxConnectionsPerIp: 2,
    handshakeTimeoutMs: 60,
    gate: undefined,
  });
  await server.listen();
  t.after(() => server.close());

  const open = async () => {
    const socket = createConnection({ host: "127.0.0.1", port: server.port });
    await new Promise((resolve) => socket.once("connect", resolve));
    return socket;
  };

  const first = await open();
  const second = await open();
  t.after(() => {
    first.destroy();
    second.destroy();
  });

  // The third from this address is refused at accept time, so one host cannot
  // fill the session table.
  const third = await open();
  await new Promise((resolve) => third.once("close", resolve));
  assert.ok(third.destroyed);

  // And a socket that connects and says nothing does not hold a descriptor
  // indefinitely — nothing in Stratum obliges it to speak.
  await new Promise((resolve) => first.once("close", resolve));
  assert.ok(first.destroyed, "an unauthorized connection is dropped on timeout");
});

test("pool mode still refuses a username it could never pay", async (t) => {
  const directory = scratch();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const ledger = ledgerIn(directory);
  const pool = new PoolStratumServer({
    port: 0,
    log: () => undefined,
    onBlock: async () => undefined,
    poolAddress: addressToCommitment(POOL_ADDRESS),
    ledger,
    networkId: Core.NetworkId.Testnet,
  });
  await pool.listen();
  t.after(() => {
    ledger.close();
    return pool.close();
  });

  const socket = createConnection({ host: "127.0.0.1", port: pool.port });
  await new Promise((resolve) => socket.once("connect", resolve));

  const reply = new Promise<Record<string, unknown>>((resolve) => {
    socket.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").trim().split("\n")) {
        const message = JSON.parse(line);
        if (message.id === 2) resolve(message);
      }
    });
  });

  socket.write(`${JSON.stringify({ id: 1, method: "mining.subscribe", params: [] })}\n`);
  socket.write(
    `${JSON.stringify({ id: 2, method: "mining.authorize", params: ["not-an-address", "x"] })}\n`,
  );

  // The coinbase would commit the pool's address either way, so this is not
  // about the work — it is about not accruing a balance for someone the pool
  // has no account to credit.
  assert.equal((await reply)["result"], null);
  socket.destroy();
});

test("a second holder of the same ledger is refused, so a payout cannot double-pay", (t) => {
  const directory = scratch();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  // The server holds the ledger and keeps balances in memory between writes.
  // A payout process opening the same file would clear what is owed, then be
  // overwritten by the server's stale copy, and pay it all again next time.
  const server = ledgerIn(directory, { fee: 0 });
  server.record("alice", 1);

  assert.throws(() => ledgerIn(directory, { fee: 0 }), /held by pid/);

  // Once the holder closes, the next process may take it.
  server.close();
  const payout = ledgerIn(directory, { fee: 0 });
  assert.ok(payout.summary.windowWeight > 0, "the closed ledger's state is readable");
  payout.close();
});

test("shares weighing as little as the block difficulty still split a reward", (t) => {
  const directory = scratch();
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  // Share difficulty is capped at the chain's block difficulty, so on a young
  // unclamped chain a share's weight is ~1e-10. The old fixed 1e-6 scale
  // rounded both sides of the split to zero and threw "Division by zero",
  // which surfaced as a confirmed block the pool could not settle.
  const tiny = 4.657e-10;
  const ledger = ledgerIn(directory, { fee: 0 });
  ledger.setBlockDifficulty(tiny);

  ledger.record("alice", tiny);
  ledger.record("bob", tiny);

  const credited = ledger.settle(REWARD);
  assert.equal(credited.get("alice")! + credited.get("bob")!, REWARD);
  assert.equal(credited.get("alice"), REWARD / 2n);
  assert.equal(ledger.summary.owed + ledger.summary.fees, REWARD);
});
