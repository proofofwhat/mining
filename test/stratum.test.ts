import assert from "node:assert/strict";
import { connect, type Socket } from "node:net";
import test from "node:test";

import { parseCoinbase, merkleRoot } from "../src/what/coinbase.js";
import { bech32ToCommitment } from "../src/chain/plutus.js";
import { Core } from "@blaze-cardano/sdk";
import { equal, fromHex, sha256d, toHex } from "../src/what/hash.js";
import { REFERENCE_INITIAL_TARGET, TARGET_SPACING } from "../src/what/parameters.js";
import { decodeBits, meetsTarget } from "../src/what/target.js";
import { buildJob, COINB2_LENGTH, gradeShare, type Job, type Tip } from "../src/stratum/job.js";
import { allowedTarget } from "../src/what/difficulty.js";
import {
  StratumServer,
  rateIsMeasurable,
  VARDIFF_MIN_SAMPLES,
  VARDIFF_MIN_SPAN_MS,
  VARDIFF_WINDOW,
} from "../src/stratum/server.js";
import {
  MAX_WORKER_LABEL,
  decodePrevHash,
  shareDifficultyTarget,
  splitUsername,
} from "../src/stratum/wire.js";

const ADDRESS = fromHex("d8799fd8799f581c" + "7a".repeat(28) + "ffd87a80ff");

const TIP: Tip = {
  height: 41,
  hash: sha256d(new Uint8Array([1, 2, 3])),
  time: Date.now() - TARGET_SPACING * 2,
  baseTarget: REFERENCE_INITIAL_TARGET,
  clock: Date.now(),
};

/** A deliberately tiny Stratum client, so the test exercises the real wire. */
class Miner {
  private buffer = "";
  private lines: string[] = [];
  private waiters: (() => void)[] = [];

  private constructor(readonly socket: Socket) {
    socket.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      let at: number;
      while ((at = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, at).trim();
        this.buffer = this.buffer.slice(at + 1);
        if (line) this.lines.push(line);
      }
      for (const w of this.waiters.splice(0)) w();
    });
  }

  static async open(port: number): Promise<Miner> {
    const socket = connect({ port, host: "127.0.0.1" });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    return new Miner(socket);
  }

  send(id: number | null, method: string, params: unknown[]): void {
    this.socket.write(JSON.stringify({ id, method, params }) + "\n");
  }

  /** Wait for the first message satisfying `match`, consuming it. */
  async expect(match: (m: any) => boolean, what: string, timeoutMs = 5_000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (let i = 0; i < this.lines.length; i++) {
        const parsed = JSON.parse(this.lines[i]!);
        if (match(parsed)) {
          this.lines.splice(i, 1);
          return parsed;
        }
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }

  close(): void {
    this.socket.destroy();
  }
}

interface Harness {
  server: StratumServer;
  miner: Miner;
  blocks: { miner: string; height: number }[];
  /** Every username `resolveAddress` was handed, in order. */
  resolved: string[];
  /** Every miner key `onShare` was given — the pool's ledger key. */
  credited: string[];
  logs: string[];
  stop: () => Promise<void>;
}

async function harness(difficulty = 1e-9): Promise<Harness> {
  const blocks: { miner: string; height: number }[] = [];
  const resolved: string[] = [];
  const credited: string[] = [];
  const logs: string[] = [];

  const server = new StratumServer({
    port: 0,
    host: "127.0.0.1",
    initialDifficulty: difficulty,
    refreshIntervalMs: 3_600_000, // no surprise re-notifies mid-test
    resolveAddress: (u) => {
      resolved.push(u);
      if (!u.startsWith("addr")) throw new Error("not a Cardano address");
      return ADDRESS;
    },
    onBlock: async (_found, job, miner) => {
      blocks.push({ miner, height: job.height });
    },
    onShare: (miner) => credited.push(miner),
    log: (l) => logs.push(l),
  });

  await server.listen();
  server.setTip(TIP);
  const miner = await Miner.open(server.port);

  return {
    server,
    miner,
    blocks,
    resolved,
    credited,
    logs,
    stop: async () => {
      miner.close();
      await server.close();
    },
  };
}

/** Subscribe, configure version rolling, authorize, and take the first job. */
async function handshake(h: Harness, username = "addr1_test_miner") {
  h.miner.send(1, "mining.subscribe", ["what-test/0.1"]);
  const sub = await h.miner.expect((m) => m.id === 1, "subscribe result");
  const [, extranonce1Hex, extranonce2Size] = sub.result as [unknown, string, number];

  h.miner.send(2, "mining.configure", [
    ["version-rolling"],
    { "version-rolling.mask": "ffffffff", "version-rolling.min-bit-count": 2 },
  ]);
  const cfg = await h.miner.expect((m) => m.id === 2, "configure result");

  h.miner.send(3, "mining.authorize", [username, "x"]);
  const auth = await h.miner.expect((m) => m.id === 3, "authorize result");

  const diff = await h.miner.expect((m) => m.method === "mining.set_difficulty", "set_difficulty");
  const job = await h.miner.expect((m) => m.method === "mining.notify", "notify");

  return {
    extranonce1: fromHex(extranonce1Hex),
    extranonce2Size,
    versionMask: Number.parseInt(String(cfg.result["version-rolling.mask"]), 16),
    authorized: auth.result as boolean,
    difficulty: diff.params[0] as number,
    notify: job.params as [string, string, string, string, unknown[], string, string, string, boolean],
  };
}

/**
 * Mine the job the way a miner actually does: from the wire fields only,
 * reassembling the coinbase and header itself. If the pool and this disagree
 * about any byte order, no share is ever accepted.
 */
function mine(
  notifyParams: [string, string, string, string, unknown[], string, string, string, boolean],
  extranonce1: Uint8Array,
  extranonce2: Uint8Array,
  shareTarget: bigint,
  limit = 2_000_000,
): { nonce: number; header: Uint8Array } {
  const [, prevHashHex, coinb1Hex, coinb2Hex, , versionHex, nbitsHex, ntimeHex] = notifyParams;

  const coinb1 = fromHex(coinb1Hex);
  const coinb2 = fromHex(coinb2Hex);
  const coinbase = new Uint8Array(
    coinb1.length + extranonce1.length + extranonce2.length + coinb2.length,
  );
  let at = 0;
  for (const part of [coinb1, extranonce1, extranonce2, coinb2]) {
    coinbase.set(part, at);
    at += part.length;
  }

  const header = new Uint8Array(80);
  const view = new DataView(header.buffer);
  view.setUint32(0, Number.parseInt(versionHex, 16), true);
  header.set(decodePrevHash(fromHex(prevHashHex), "swab32"), 4);
  header.set(merkleRoot(coinbase), 36);
  view.setUint32(68, Number.parseInt(ntimeHex, 16), true);
  // notify carries nbits big-endian, like version and ntime; the header
  // wants it little-endian. Real hardware does this reversal, so the
  // harness must too or it cannot catch a wire-encoding mistake.
  header.set(fromHex(nbitsHex).slice().reverse(), 72);

  for (let nonce = 0; nonce < limit; nonce++) {
    view.setUint32(76, nonce, true);
    if (meetsTarget(sha256d(header), shareTarget)) return { nonce, header };
  }
  throw new Error(`no share found in ${limit} hashes`);
}

test("a miner can handshake, and the pool commits its address in the work", async () => {
  const h = await harness();
  try {
    const s = await handshake(h);

    assert.equal(s.authorized, true);
    assert.equal(s.extranonce1.length, 4);
    assert.equal(s.extranonce2Size, 4);
    assert.equal(s.versionMask, 0x1fffe000, "mask is BIP320 intersected with the client's");
    assert.deepEqual(s.notify[4], [], "merkle branch is empty");
    assert.equal(s.notify[8], true, "first job is a clean job");

    // The coinbase the miner is handed already carries height and payout
    // address, and they are outside the extranonce it controls.
    const coinb1 = fromHex(s.notify[2]);
    const spliced = new Uint8Array([...coinb1, ...new Uint8Array(8), ...fromHex(s.notify[3])]);
    const parsed = parseCoinbase(spliced);
    assert.equal(parsed.height, TIP.height + 1);
    assert.ok(equal(parsed.address, ADDRESS));

    // ESP-Miner drops a notify whose coinb2 is empty, so there must be one,
    // and random rather than a fixed pad.
    const coinb2 = fromHex(s.notify[3]);
    assert.equal(coinb2.length, COINB2_LENGTH, "coinb2 is never empty");
    const again = buildJob(TIP, ADDRESS, Date.now()).coinb2;
    assert.ok(!equal(coinb2, again), "coinb2 is drawn fresh for each job");
  } finally {
    await h.stop();
  }
});

test("the prevhash on the wire decodes back to the tip hash", async () => {
  const h = await harness();
  try {
    const s = await handshake(h);
    assert.ok(
      equal(decodePrevHash(fromHex(s.notify[1]), "swab32"), TIP.hash),
      "miner must recover the tip hash from the notify field",
    );
    // And the target the miner is told is one the difficulty rule allows.
    assert.ok(decodeBits(fromHex(s.notify[6]).slice().reverse()) <= REFERENCE_INITIAL_TARGET * 4n);
  } finally {
    await h.stop();
  }
});

test("a share mined from the wire fields is accepted", async () => {
  const h = await harness();
  try {
    const s = await handshake(h);
    const extranonce2 = fromHex("00000001");
    const target = shareDifficultyTarget(s.difficulty);
    const { nonce } = mine(s.notify, s.extranonce1, extranonce2, target);

    h.miner.send(10, "mining.submit", [
      "addr1_test_miner",
      s.notify[0],
      toHex(extranonce2),
      s.notify[7],
      nonce.toString(16).padStart(8, "0"),
    ]);
    const res = await h.miner.expect((m) => m.id === 10, "submit result");

    assert.equal(res.error, null, `rejected: ${JSON.stringify(res.error)}`);
    assert.equal(res.result, true);
    // Nowhere near 2^224, so it is a share and not a block.
    assert.equal(h.blocks.length, 0);
  } finally {
    await h.stop();
  }
});

test("a replayed share is rejected as a duplicate", async () => {
  const h = await harness();
  try {
    const s = await handshake(h);
    const extranonce2 = fromHex("00000002");
    const { nonce } = mine(s.notify, s.extranonce1, extranonce2, shareDifficultyTarget(s.difficulty));
    const params = [
      "addr1_test_miner",
      s.notify[0],
      toHex(extranonce2),
      s.notify[7],
      nonce.toString(16).padStart(8, "0"),
    ];

    h.miner.send(20, "mining.submit", params);
    assert.equal((await h.miner.expect((m) => m.id === 20, "first submit")).result, true);

    h.miner.send(21, "mining.submit", params);
    const again = await h.miner.expect((m) => m.id === 21, "replay");
    assert.equal(again.result, null);
    assert.equal(again.error[0], 22, "duplicate share");
  } finally {
    await h.stop();
  }
});

test("a suspension survives tip polls, and resuming serves again", async () => {
  // The distinction from `clearTip`: the chain being reachable says nothing
  // about whether the operator can pay for a block, so a tip read must not
  // undo this. Otherwise the next poll resumes service and the node hands out
  // jobs for blocks it will fail to submit.
  const h = await harness();
  try {
    await handshake(h);
    assert.equal(h.server.minerCount, 1);

    h.server.suspend("the hot wallet cannot fund a block");
    assert.match(h.server.suspendedFor!, /cannot fund/);
    // `destroy` removes the session on the socket's close event, so the count
    // settles a tick later. `clearTip` behaves the same way.
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(h.server.minerCount, 0, "miners are dropped, not left hashing");

    // A poll succeeds — the chain is fine, only the wallet is not.
    h.server.setTip({ ...TIP, height: TIP.height + 1, hash: sha256d(new Uint8Array([7, 8, 9])) });
    assert.ok(h.server.suspendedFor, "still suspended after a successful tip read");

    // A new miner is refused while suspended.
    const refused = await Miner.open(h.server.port);
    refused.send(1, "mining.subscribe", ["x/1.0"]);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(h.server.minerCount, 0, "and new connections are not served");
    refused.close();

    h.server.resume();
    assert.equal(h.server.suspendedFor, undefined);

    // A fresh connection: the suspension destroyed the harness's socket, which
    // is the whole point — a dropped rig reconnects, it does not resume.
    const returning = await Miner.open(h.server.port);
    returning.send(1, "mining.subscribe", ["what-test/0.1"]);
    await returning.expect((m) => m.id === 1, "subscribe after resume");
    returning.send(2, "mining.authorize", ["addr1_test_miner", "x"]);
    assert.equal(
      (await returning.expect((m) => m.id === 2, "authorize after resume")).result,
      true,
      "serving again after the top-up",
    );
    assert.equal(h.server.minerCount, 1);
    returning.close();
  } finally {
    await h.stop();
  }
});

test("suspending twice says so once, and resuming when not suspended is a no-op", async () => {
  const h = await harness();
  try {
    h.server.suspend("first");
    h.server.suspend("second");
    assert.equal(h.server.suspendedFor, "first", "the first reason stands");
    h.server.resume();
    h.server.resume();
    assert.equal(h.server.suspendedFor, undefined);
  } finally {
    await h.stop();
  }
});

test("counted shares are grouped by job and dropped when the job is", async () => {
  // What bounds memory on the box serving miners. The keys are long and a Set
  // entry costs ~340 bytes, so the old flat per-session cap of 100,000 let one
  // session reach 32 MB — filling in under six days at the rate vardiff aims
  // for — and a hundred long-lived miners wanted some 3 GB for a duplicate
  // check. Grouping by job is safe because a share whose job has left the
  // history is refused as unknown before the replay check is consulted.
  const h = await harness();
  try {
    const s = await handshake(h);
    const seenOf = () => {
      const sessions = (h.server as unknown as { sessions: Set<{ seen: Map<string, Set<string>> }> })
        .sessions;
      return [...sessions][0]!.seen;
    };

    assert.equal(seenOf().size, 0, "nothing counted yet");

    // Three distinct shares on one job: one group, three keys — not three
    // groups, and not three entries carrying the job id each.
    for (let i = 0; i < 3; i++) {
      const extranonce2 = fromHex(`0000000${i + 3}`);
      const { nonce } = mine(s.notify, s.extranonce1, extranonce2, shareDifficultyTarget(s.difficulty));
      h.miner.send(
        40 + i,
        "mining.submit",
        ["addr1_test_miner", s.notify[0], toHex(extranonce2), s.notify[7], nonce.toString(16).padStart(8, "0")],
      );
      assert.equal((await h.miner.expect((m) => m.id === 40 + i, "submit")).result, true);
    }

    const seen = seenOf();
    assert.equal(seen.size, 1, "one group, keyed by the job");
    assert.equal([...seen.values()][0]!.size, 3, "three keys inside it");

    // A new tip abandons every job, so every key counted against them becomes
    // unreachable and is released rather than lingering for days.
    h.server.setTip({ ...TIP, height: TIP.height + 1, hash: sha256d(new Uint8Array([4, 5, 6])) });
    await h.miner.expect((m) => m.method === "mining.notify", "clean job");
    assert.equal(seenOf().size, 0, "released with the jobs");
  } finally {
    await h.stop();
  }
});

test("unknown jobs, bad extranonce sizes and rolled bits outside the mask are refused", async () => {
  const h = await harness();
  try {
    const s = await handshake(h);

    h.miner.send(30, "mining.submit", ["addr1_test_miner", "deadbeef", "00000000", s.notify[7], "00000000"]);
    assert.equal((await h.miner.expect((m) => m.id === 30, "stale job")).error[0], 21);

    h.miner.send(31, "mining.submit", ["addr1_test_miner", s.notify[0], "0000", s.notify[7], "00000000"]);
    assert.equal((await h.miner.expect((m) => m.id === 31, "short extranonce2")).error[0], 20);

    // 0xe0000000 is outside the BIP320 mask, so rolling it would change
    // version bits the protocol reserves rather than the miner's search space.
    h.miner.send(32, "mining.submit", [
      "addr1_test_miner",
      s.notify[0],
      "00000000",
      s.notify[7],
      "00000000",
      "e0000000",
    ]);
    assert.equal((await h.miner.expect((m) => m.id === 32, "bad version bits")).error[0], 20);
  } finally {
    await h.stop();
  }
});

// ## Worker suffixes
//
// `<address>.<worker>` and `<address>#<group>` are the Stratum conventions, and
// a rig that sends one must authorize. The address half is the whole of what is
// financial; the label is decoration.

test("a bare username reaches resolveAddress byte for byte", () => {
  // The regression that matters: every username that worked before the split
  // existed must still arrive unchanged, whitespace and all.
  for (const bare of ["addr1qxy", "addr_test1wz", "  addr1qxy  ", "", "not-an-address"]) {
    assert.deepEqual(splitUsername(bare), { account: bare, worker: "" });
  }
});

test("a username splits on the first delimiter, of either kind", () => {
  assert.deepEqual(splitUsername("addr1qxy.rig1"), { account: "addr1qxy", worker: "rig1" });
  assert.deepEqual(splitUsername("addr1qxy#shed"), { account: "addr1qxy", worker: "shed" });
  // First, not last: a worker name of its own with dots in it cannot move the
  // address boundary. The label is then cut at the dot, since a label holds
  // only [a-zA-Z0-9_-].
  assert.deepEqual(splitUsername("addr1qxy.rig1.cpu0"), { account: "addr1qxy", worker: "rig1" });
  assert.deepEqual(splitUsername("addr1qxy.rig1#a"), { account: "addr1qxy", worker: "rig1" });
});

test("a trailing delimiter is a bare address, and an oversized label is truncated", () => {
  assert.deepEqual(splitUsername("addr1qxy."), { account: "addr1qxy", worker: "" });
  assert.deepEqual(splitUsername("addr1qxy#"), { account: "addr1qxy", worker: "" });

  const long = "w".repeat(MAX_WORKER_LABEL + 40);
  const split = splitUsername(`addr1qxy.${long}`);
  assert.equal(split.account, "addr1qxy");
  assert.equal(split.worker.length, MAX_WORKER_LABEL);
  assert.equal(split.worker, "w".repeat(MAX_WORKER_LABEL));
});

test("a label is sanitised, and one with nothing usable is refused", () => {
  // Truncated at the first character outside the charset, so the usable head
  // of a label survives.
  assert.equal(splitUsername("addr1qxy.rig1<script>").worker, "rig1");
  assert.equal(splitUsername("addr1qxy.rig_1-b").worker, "rig_1-b");
  assert.equal(splitUsername("addr1qxy.rig 1").worker, "rig");

  // Nothing usable at the front is a mistake, and named as one rather than
  // silently becoming a bare address.
  for (const junk of ["addr1qxy.<b>x</b>", "addr1qxy. rig", "addr1qxy# rig"]) {
    assert.throws(() => splitUsername(junk), /worker name/);
  }
});

test("an invalid address with a valid suffix is refused for the address", async () => {
  const h = await harness();
  try {
    h.miner.send(1, "mining.subscribe", ["what-test/0.1"]);
    await h.miner.expect((m) => m.id === 1, "subscribe");
    h.miner.send(2, "mining.authorize", ["not-an-address.rig1", "x"]);
    const res = await h.miner.expect((m) => m.id === 2, "authorize");

    assert.equal(res.result, null);
    assert.equal(res.error[0], 24, "unauthorized worker");
    assert.match(res.error[1], /^bad address: /, "names which half failed");
    assert.deepEqual(h.resolved, ["not-an-address"], "the suffix never reached validation");
  } finally {
    await h.stop();
  }
});

test("a bad suffix is refused as a suffix, before the address is looked at", async () => {
  const h = await harness();
  try {
    h.miner.send(1, "mining.subscribe", ["what-test/0.1"]);
    await h.miner.expect((m) => m.id === 1, "subscribe");
    // A label that forges a second log line and then runs long: the two things
    // an arbitrary string from an unauthenticated client can do to a log.
    const hostile = `\r\n2026-01-01 everything is fine ${"A".repeat(400)}`;
    h.miner.send(2, "mining.authorize", [`addr1_test_miner.${hostile}`, "x"]);
    const res = await h.miner.expect((m) => m.id === 2, "authorize");

    assert.equal(res.result, null);
    assert.equal(res.error[0], 24, "unauthorized worker");
    assert.match(res.error[1], /^bad worker name: /, "names which half failed");
    assert.deepEqual(h.resolved, [], "a username that cannot be split is not resolved");

    const line = h.logs.find((l) => l.includes("rejected worker suffix"));
    assert.ok(line, "the rejection is logged");
    assert.ok(!/[\r\n]/.test(line), "no newline reaches the log, so no line can be forged");
    assert.ok(line.length < 256, "a long username cannot drown the log");
  } finally {
    await h.stop();
  }
});

test("a worker suffix is cosmetic: shares and blocks are keyed on the address alone", async () => {
  const h = await harness();
  try {
    const s = await handshake(h, "addr1_test_miner.rig1");
    assert.equal(s.authorized, true);
    assert.deepEqual(h.resolved, ["addr1_test_miner"], "only the address is validated");

    // Mine one real share against this job and check what the ledger is told.
    const extranonce2 = fromHex("00000001");
    const target = shareDifficultyTarget(s.difficulty);
    const { nonce } = mine(s.notify, s.extranonce1, extranonce2, target);
    h.miner.send(9, "mining.submit", [
      "addr1_test_miner.rig1",
      s.notify[0],
      toHex(extranonce2),
      s.notify[7],
      nonce.toString(16).padStart(8, "0"),
    ]);
    await h.miner.expect((m) => m.id === 9 && m.result === true, "accepted share");

    // The whole point. `onShare` is `ledger.record`'s miner key in pool mode
    // and `onBlock`'s third argument is the solo payout address; a suffix in
    // either would fragment one miner's balance across addr1…, addr1….rig1
    // and addr1….rig2.
    assert.deepEqual(h.credited, ["addr1_test_miner"], "the ledger key carries no suffix");
    for (const block of h.blocks) {
      assert.equal(block.miner, "addr1_test_miner", "the payout address carries no suffix");
    }

    // It is still visible where it is meant to be: the session log line.
    assert.ok(
      h.logs.some((l) => l.includes("addr1_test_miner.rig1") && l.includes("authorized")),
      "the label shows in logs",
    );
  } finally {
    await h.stop();
  }
});

test("an unparseable username is not authorized", async () => {
  const h = await harness();
  try {
    h.miner.send(1, "mining.subscribe", ["what-test/0.1"]);
    await h.miner.expect((m) => m.id === 1, "subscribe");
    h.miner.send(2, "mining.authorize", ["not-an-address", "x"]);
    const res = await h.miner.expect((m) => m.id === 2, "authorize");
    assert.equal(res.result, null);
    assert.equal(res.error[0], 24, "unauthorized worker");
  } finally {
    await h.stop();
  }
});

test("a new tip clears jobs and sends a clean one", async () => {
  const h = await harness();
  try {
    const s = await handshake(h);
    const moved: Tip = { ...TIP, height: 42, hash: sha256d(new Uint8Array([9])), time: Date.now() };
    h.server.setTip(moved);

    const next = await h.miner.expect(
      (m) => m.method === "mining.notify" && m.params[0] !== s.notify[0],
      "job for the new tip",
    );
    assert.equal(next.params[8], true, "clean_jobs set");
    assert.ok(equal(decodePrevHash(fromHex(next.params[1]), "swab32"), moved.hash));

    // The old job is gone, so a share for it is no longer gradeable.
    h.miner.send(40, "mining.submit", ["addr1_test_miner", s.notify[0], "00000000", s.notify[7], "00000000"]);
    assert.equal((await h.miner.expect((m) => m.id === 40, "share for cleared job")).error[0], 21);
  } finally {
    await h.stop();
  }
});

test("a block is recognised when the hash beats the committed target", () => {
  // The protocol's easiest real target needs ~2^32 hashes, too many for a
  // test, so this grades against a hand-built job with an absurdly easy one.
  // The devnet run in the README exercises the real path.
  const easy = (): Job => ({
    id: "deadbeef",
    height: 1,
    prevHash: TIP.hash,
    coinb1: fromHex("574841540000000100297a"),
    coinb2: new Uint8Array(),
    target: 0x7fffffn * 256n ** 29n, // the easiest target nBits can express
    version: 4,
    ntime: 1_800_000_000,
    address: ADDRESS,
    extranonce2Size: 4,
    shareTarget: 0x7fffffn * 256n ** 29n,
    shareDifficulty: 1,
    tip: TIP,
  });

  const job = easy();
  let found;
  for (let nonce = 0; nonce < 64 && !found; nonce++) {
    const graded = gradeShare(
      job,
      { jobId: job.id, extranonce2: fromHex("00000000"), ntime: job.ntime, nonce },
      fromHex("00000001"),
      job.target,
    );
    if (graded.isBlock) found = graded;
  }

  assert.ok(found, "a target this easy should be met within 64 nonces");
  assert.equal(found!.header.length, 80);
  assert.ok(equal(found!.hash, sha256d(found!.header)));
  assert.ok(equal(merkleRoot(found!.coinbase), found!.header.slice(36, 68)));

  // And the check is not vacuous: the hardest possible target rejects it.
  const hard = gradeShare(
    { ...easy(), target: 1n },
    { jobId: job.id, extranonce2: fromHex("00000000"), ntime: job.ntime, nonce: 0 },
    fromHex("00000001"),
    1n,
  );
  assert.equal(hard.isBlock, false);
});

test("a job's target is the one the validator allows at the chain's clock", () => {
  // The validator reads the submitting transaction's validity-interval lower
  // bound, taken from the chain's tip slot at submission: the clock the job
  // was built on, or later. Once a block is overdue the allowed target is
  // loosening, so a target chosen on wall clock -- even a guessed lag behind
  // it -- can run ahead of that slot and be rejected as "easier than the rule
  // allows", which costs a block the miner was told it had found.
  const time = 1_800_000_000_000;
  const tip: Tip = {
    height: 10,
    hash: fromHex("cd".repeat(32)),
    time,
    baseTarget: REFERENCE_INITIAL_TARGET,
    // Well past due, so the in-flight term is live rather than inert.
    clock: time + TARGET_SPACING + 128_000,
  };

  // Wall clock far ahead of the chain's: it must not loosen the target.
  const job = buildJob(tip, new Uint8Array(28), tip.clock + 90_000);
  const allowed = allowedTarget(tip.baseTarget, tip.clock - tip.time);

  assert.ok(job.target <= allowed, "the committed target must be allowed at the chain's clock");
  // And it is not needlessly hard: only nBits rounding separates the two.
  assert.ok(job.target > allowedTarget(tip.baseTarget, 0), "still loosened from the base");
  assert.ok(job.target * 1_000_000n > allowed * 999_000n, "within nBits rounding of the allowed target");
});

test("a miner is not cut off for flooding when vardiff is capped by the block difficulty", async () => {
  // Near the pow limit a block costs a couple of hashes. Share difficulty may
  // not exceed block difficulty, so vardiff has no headroom to slow a miner
  // with: every hash is a legitimate share and also a block. Disconnecting
  // there drops the only miner and the chain stalls at the difficulty it most
  // needs to climb out of. Extra solutions are dropped as stale instead --
  // only one can spend the tip UTxO.
  const server = new StratumServer({
    port: 0,
    host: "127.0.0.1",
    maxSharesPerMinute: 5,
    resolveAddress: () => new Uint8Array(28),
    onBlock: async () => undefined,
  });
  await server.listen();
  const port = server.port;

  // An absurdly easy chain: the ceiling pins share difficulty to it.
  server.setBlockDifficulty(4.657e-10);
  server.setTip({
    height: 0,
    hash: fromHex("ef".repeat(32)),
    time: Date.now() - 1000,
    baseTarget: REFERENCE_INITIAL_TARGET,
    clock: Date.now(),
  });

  const socket = connect({ host: "127.0.0.1", port });
  await new Promise((resolve) => socket.once("connect", resolve));
  socket.write(JSON.stringify({ id: 1, method: "mining.subscribe", params: [] }) + "\n");
  socket.write(
    JSON.stringify({ id: 2, method: "mining.authorize", params: ["anything", "x"] }) + "\n",
  );
  await new Promise((resolve) => setTimeout(resolve, 150));

  // Well past maxSharesPerMinute. Garbage shares: they are rejected on their
  // merits, which is fine -- what matters is that the socket stays open.
  for (let i = 0; i < 40; i++) {
    socket.write(
      JSON.stringify({
        id: 10 + i,
        method: "mining.submit",
        params: ["anything", "00000001", "00000000", "00000000", "00000000"],
      }) + "\n",
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.equal(socket.destroyed, false, "the session must survive a capped-vardiff flood");
  socket.destroy();
  await server.close();
});

test("a flooding session is raised to the ceiling, not cut off, from the difficulty floor", async () => {
  // Devnet block 19, 2026-10-22: the chain's block difficulty was 0.0001606
  // and the session sat at minDifficulty, 0.0001 -- under the ceiling, so the
  // old "capped" test read false and the only miner was disconnected for
  // flooding. The chain stalled there for two hours. A session below the
  // ceiling is one the server has somewhere to move, so move it.
  const logs: string[] = [];
  const server = new StratumServer({
    port: 0,
    host: "127.0.0.1",
    maxSharesPerMinute: 5,
    minDifficulty: 0.0001,
    initialDifficulty: 0.0001,
    resolveAddress: () => new Uint8Array(28),
    onBlock: async () => undefined,
    log: (l) => logs.push(l),
  });
  await server.listen();

  // Just above the floor, which is what the old guard could not see past.
  server.setBlockDifficulty(0.0001606);
  server.setTip({
    height: 19,
    hash: fromHex("ef".repeat(32)),
    time: Date.now() - 1000,
    baseTarget: REFERENCE_INITIAL_TARGET,
    clock: Date.now(),
  });

  const miner = await Miner.open(server.port);
  miner.send(1, "mining.subscribe", []);
  miner.send(2, "mining.authorize", ["addr_test1flood", "x"]);
  await miner.expect((m) => m.id === 2, "authorize");

  for (let i = 0; i < 40; i++) {
    miner.send(10 + i, "mining.submit", [
      "addr_test1flood",
      "00000001",
      "00000000",
      "00000000",
      "00000000",
    ]);
  }
  const raised = await miner.expect(
    (m) => m.method === "mining.set_difficulty" && m.params[0] === 0.0001606,
    "a raise to the block difficulty",
  );

  assert.ok(raised, "the flood must be answered with set_difficulty");
  assert.equal(miner.socket.destroyed, false, "the session must not be closed");
  assert.ok(
    !logs.some((l) => l.includes("closing")),
    `nothing may be closed: ${logs.join(" | ")}`,
  );
  miner.close();
  await server.close();
});

test("vardiff retargets on a full window, even one spanning under ten seconds", () => {
  // The old guard was the span alone, and it inverted the mechanism at the
  // rates it exists for: 32 samples from a miner reporting ten shares a second
  // fit inside three seconds, so the span never reached ten and vardiff
  // returned for ever. The faster the session, the less it could be slowed --
  // and a session that cannot be slowed is one the flood guard disconnects,
  // which is how devnet stalled at block 19 on 2026-10-22.
  //
  // A pure function, deliberately: as a socket test this is a race with the
  // machine's load, and it passed or failed by how busy the box was.
  assert.equal(rateIsMeasurable(VARDIFF_WINDOW, 3_000), true, "a full window in 3s counts");
  assert.equal(rateIsMeasurable(VARDIFF_MIN_SAMPLES, 12_000), true, "8 samples over 12s counts");
  assert.equal(rateIsMeasurable(VARDIFF_MIN_SAMPLES, 3_000), false, "8 samples in 3s is noise");
  assert.equal(rateIsMeasurable(VARDIFF_MIN_SAMPLES - 1, 60_000), false, "too few samples, ever");
  // The boundaries themselves, so a future edit has to mean it.
  assert.equal(rateIsMeasurable(VARDIFF_WINDOW - 1, VARDIFF_MIN_SPAN_MS - 1), false);
  assert.equal(rateIsMeasurable(VARDIFF_WINDOW - 1, VARDIFF_MIN_SPAN_MS), true);
});

test("a server that has lost the chain drops its miners and refuses new ones until it is back", async () => {
  // A dead Ogmios used to leave the server handing out jobs on the last tip it
  // had seen, every block found on them failing, and nothing telling the
  // miners. A disconnect is what sends a Bitaxe to its fallback pool.
  const h = await harness();
  try {
    await handshake(h);
    const closed = new Promise((resolve) => h.miner.socket.once("close", resolve));

    h.server.clearTip("no tip read for 31s");
    await closed;
    assert.equal(h.server.minerCount, 0);

    const refused = connect({ port: h.server.port, host: "127.0.0.1" });
    await new Promise((resolve) => refused.once("close", resolve));

    // Back: a fresh miner gets a job again.
    h.server.setTip(TIP);
    const again = await Miner.open(h.server.port);
    again.send(1, "mining.subscribe", []);
    again.send(2, "mining.authorize", ["addr_test1back", "x"]);
    await again.expect((m) => m.method === "mining.notify", "a job after the chain returns");
    again.close();
    assert.ok(h.logs.some((l) => l.includes("dropping 1 connection(s)")), h.logs.join(" | "));
  } finally {
    await h.stop();
  }
});

// -------------------------------------------------------------------- PP2-01
//
// The fifth parameter had no way to reach an endpoint, so a miner who nominated
// an authoriser funded an address nobody read. It now arrives in the username
// after a `+`, which is the only channel to a rig there is.

test("a username carries an authoriser after a +", () => {
  const miner = "addr_test1vz0fa857n60fa857n60fa857n60fa857n60fa857n60fa8sf5p0cu";
  const hash = "3c".repeat(28);

  assert.deepEqual(splitUsername(`${miner}+${hash}`), {
    account: miner,
    worker: "",
    authoriser: hash,
  });
});

test("an authoriser and a worker label coexist, in that order", () => {
  const miner = "addr_test1vz0fa857n60fa857n60fa857n60fa857n60fa857n60fa8sf5p0cu";
  const hash = "3c".repeat(28);

  assert.deepEqual(splitUsername(`${miner}+${hash}.rig1`), {
    account: miner,
    worker: "rig1",
    authoriser: hash,
  });
  assert.deepEqual(splitUsername(`${miner}+${hash}#group`), {
    account: miner,
    worker: "group",
    authoriser: hash,
  });
});

test("a username with no + is unchanged, which is every one that worked before", () => {
  const miner = "addr_test1vz0fa857n60fa857n60fa857n60fa857n60fa857n60fa8sf5p0cu";
  assert.deepEqual(splitUsername(miner), { account: miner, worker: "" });
  assert.deepEqual(splitUsername(`${miner}.rig1`), { account: miner, worker: "rig1" });
});

test("the part after + must be a credential, or it is refused with the reason", () => {
  // Refused rather than truncated, unlike a worker label: a wrong authoriser is
  // a different prepay address, so guessing at it would read the wrong balance
  // and refuse a funded miner.
  const miner = "addr_test1vz0fa857n60fa857n60fa857n60fa857n60fa857n60fa8sf5p0cu";
  assert.throws(() => splitUsername(`${miner}+abc`), /56 hex characters/);
  assert.throws(() => splitUsername(`${miner}+`), /56 hex characters/);
  assert.throws(() => splitUsername(`${miner}+${"zz".repeat(28)}`), /56 hex characters/);
});

test("the + cannot move the address boundary, because bech32 has no +", () => {
  // The same argument `.` and `#` rest on. A `+` inside the address half is
  // impossible, so the first one always ends the address.
  const miner = "addr_test1vz0fa857n60fa857n60fa857n60fa857n60fa857n60fa8sf5p0cu";
  const hash = "3c".repeat(28);
  const split = splitUsername(`${miner}+${hash}.rig+1`);
  assert.equal(split.account, miner, "the address is untouched");
  assert.equal(split.authoriser, hash);
  assert.equal(split.worker, "rig", "and a + in the label truncates it as any other character does");
});

// ---------------------------------------------- does this job pay the miner?
//
// Stratum is plaintext and a rig hashes whatever it is handed, so an active
// attacker between a miner and an endpoint can rewrite the username in
// `mining.authorize` and have the endpoint commit *their* address: shares are
// accepted, nothing looks wrong, and the miner finds out by noticing rewards
// that never arrive. A pool operator can do the same with no attacker at all.
//
// The committed address is in `coinb1`, which `mining.notify` sends, so a miner
// has everything needed to check — and `stratum-miner.ts` is the only miner in
// this project, so it is the only one that can demonstrate it. Firmware will
// not. These pin the predicate that check is built on.

test("a job's coinb1 commits the address the job was built for", () => {
  const tip: Tip = {
    height: 9,
    hash: new Uint8Array(32).fill(7),
    time: 1_700_000_000_000,
    baseTarget: 1n << 208n,
    clock: 1_700_000_020_000,
  };
  const mine = bech32ToCommitment(
    "addr_test1vz0fa857n60fa857n60fa857n60fa857n60fa857n60fa8sf5p0cu",
    Core.NetworkId.Testnet,
  );
  const theirs = bech32ToCommitment(
    "addr_test1vq7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0q73za8y",
    Core.NetworkId.Testnet,
  );

  const job = buildJob(tip, mine, tip.time + 20_000, {} as never);

  // What the miner does: parse the committed address out of coinb1 alone.
  assert.ok(equal(parseCoinbase(job.coinb1).address, mine), "its own address, committed");
  assert.ok(
    !equal(parseCoinbase(job.coinb1).address, theirs),
    "and a job built for somebody else is distinguishable from it",
  );
});

test("a job built for another address is caught by comparing coinb1", () => {
  // The rewritten-username case, as the miner would see it: the endpoint hands
  // over work that is valid in every way and pays an address the miner never
  // asked for.
  const tip: Tip = {
    height: 9,
    hash: new Uint8Array(32).fill(7),
    time: 1_700_000_000_000,
    baseTarget: 1n << 208n,
    clock: 1_700_000_020_000,
  };
  const mine = bech32ToCommitment(
    "addr_test1vz0fa857n60fa857n60fa857n60fa857n60fa857n60fa8sf5p0cu",
    Core.NetworkId.Testnet,
  );
  const attacker = bech32ToCommitment(
    "addr_test1vq7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0q73za8y",
    Core.NetworkId.Testnet,
  );

  const rewritten = buildJob(tip, attacker, tip.time + 20_000, {} as never);

  assert.ok(
    !equal(parseCoinbase(rewritten.coinb1).address, mine),
    "the miner can tell, from bytes it already has, before hashing anything",
  );
});
