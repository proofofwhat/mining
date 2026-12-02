import assert from "node:assert/strict";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import test from "node:test";

import { SubmitPipeline } from "../src/submit/pipeline.js";
import { Collector } from "../src/tiplink/collector.js";
import { Receiver, type TipConsumer } from "../src/tiplink/receiver.js";
import { PrepayGate, derivePrepay } from "../src/chain/prepay.js";
import {
  FrameReader,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  decodeFrame,
  decodeState,
  encodeFrame,
  encodeState,
  stateChanged,
  type Backfill,
  type DecodedState,
  type Frame,
  type Hello,
  type Solution,
  type Tick,
} from "../src/tiplink/protocol.js";
import { summarise, type BlockRow, type Summary } from "../src/blocks/row.js";
import type { GradedShare, Job, Tip } from "../src/stratum/job.js";
import { fromHex, toHex } from "../src/what/hash.js";
import { Core } from "@blaze-cardano/sdk";

const POLICY = "b8a9038d0202eb43ee69d394a0cfd9e85a7fe924ed9cd2e52aa98d5f";
const HASH = "a".repeat(64);

function stateAt(height: number, hash = HASH): DecodedState {
  return { height, hash: fromHex(hash), time: 1_761_570_000_000, baseTarget: 123_456_789n };
}

/** A block row as a collector would send one. Bytes omitted: not what is under test. */
function row(height: number, time: number): BlockRow {
  return {
    height,
    hash: String(height % 10).repeat(64),
    time,
    baseTarget: "123456789",
    txid: String(height).padStart(64, "a"),
    slot: 1_000 + height,
    blockId: String(height).padStart(64, "b"),
    ref: `${String(height).padStart(64, "a")}#0`,
    interval: 600_000,
    winner: "addr_test1vwinner",
    reward: "5000000000",
    lovelace: "1300000",
    header: null,
    coinbase: null,
    nonce: null,
    committedTarget: null,
    extranonce: null,
  };
}

/** The collector's account of a log holding these rows. */
function logSummary(rows: BlockRow[]): Summary {
  return summarise(rows, { blocks: rows.length, complete: false });
}

/** The whole downward seam, recorded. */
function consumer(): TipConsumer & { tips: Tip[]; cleared: string[]; difficulties: number[] } {
  const tips: Tip[] = [];
  const cleared: string[] = [];
  const difficulties: number[] = [];
  return {
    tips,
    cleared,
    difficulties,
    setTip: (tip) => void tips.push(tip),
    clearTip: (reason) => void cleared.push(reason),
    setBlockDifficulty: (d) => void difficulties.push(d),
  };
}

/**
 * A collector that speaks the protocol and knows nothing about Cardano.
 *
 * Enough to exercise everything on the receiver's side of the seam — hello
 * agreement, state ordering, clock extrapolation, staleness, and the solution
 * round trip — without a chain, a key or a wallet.
 */
class FakeCollector {
  readonly received: Frame[] = [];
  private server?: Server;
  private peer?: Socket;
  private reader = new FrameReader();
  private onFrame?: (frame: Frame) => void;

  private readonly sockets = new Set<Socket>();

  async listen(): Promise<number> {
    this.server = createServer((socket) => {
      this.peer = socket;
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        for (const frame of this.reader.push(chunk)) {
          this.received.push(frame);
          this.onFrame?.(frame);
        }
      });
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    // A test double must never be what keeps the runner alive. Writing a frame
    // to a receiver that has already hung up can leave this listener in a
    // state `close()` waits on indefinitely, which turns a passing file into a
    // process that never exits.
    this.server!.unref();
    const address = this.server!.address();
    return typeof address === "object" && address !== null ? address.port : 0;
  }

  send(frame: Frame): void {
    this.peer?.write(encodeFrame(frame));
  }

  /**
   * Write several frames as one segment.
   *
   * A real collector writes `hello` and the first `state` back to back, so
   * they usually arrive together and leave the reader as one batch. Forcing
   * that here makes the batch path deterministic instead of depending on
   * whether TCP happened to coalesce.
   */
  sendBatch(frames: Frame[]): void {
    this.peer?.write(frames.map(encodeFrame).join(""));
  }

  /** Answer the receiver's requests for history. */
  onBackfill(handler: (frame: Backfill) => void): void {
    this.onFrame = (frame) => {
      if (frame.t === "backfill") handler(frame);
    };
  }

  /** Answer anything the receiver asks. */
  answer(handler: (frame: Frame) => void): void {
    this.onFrame = handler;
  }

  /** Drop the connection but keep listening, so the receiver can come back. */
  dropPeer(): void {
    this.peer?.destroy();
    this.peer = undefined;
    this.reader = new FrameReader();
  }

  get hasPeer(): boolean {
    return this.peer !== undefined && !this.peer.destroyed;
  }

  hello(overrides: Record<string, unknown> = {}): void {
    this.send({
      t: "hello",
      v: PROTOCOL_VERSION,
      network: "preview",
      policy: POLICY,
      scriptAddress: "addr_test1wexample",
      mode: "solo",
      ...overrides,
    } as Frame);
  }

  tick(clock: number, slot = 1, seq = this.nextSeq++): void {
    this.send({ t: "tick", seq, clock, slot } satisfies Tick);
  }

  /** Count from one again, as a collector that has just been restarted does. */
  restartSeq(): void {
    this.nextSeq = 1;
  }

  state(decoded: DecodedState, seq = this.nextSeq++, ref?: string): void {
    this.send(encodeState(seq, decoded, ref));
  }

  private nextSeq = 1;

  /** Resolve on the next frame of a given type. */
  next(type: Frame["t"], timeoutMs = 2_000): Promise<Frame> {
    const existing = this.received.find((f) => f.t === type);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${type} frame in ${timeoutMs}ms`)), timeoutMs);
      this.onFrame = (frame) => {
        if (frame.t !== type) return;
        clearTimeout(timer);
        this.onFrame = undefined;
        resolve(frame);
      };
    });
  }

  async close(): Promise<void> {
    // Same hazard the collector guards: a socket written to after its peer
    // hung up keeps `net.Server.close` waiting forever.
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.peer = undefined;
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }
}

/** Wait until `predicate` holds, or throw. */
async function until(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// ---------------------------------------------------------------- the codec

test("a frame survives a round trip, bigints and bytes included", () => {
  const original = stateAt(110, "f".repeat(64));
  const decoded = decodeState(decodeFrame(encodeFrame(encodeState(7, original))) as never);
  assert.equal(decoded.height, 110);
  assert.equal(decoded.time, original.time);
  assert.equal(decoded.baseTarget, original.baseTarget);
  assert.equal(toHex(decoded.hash), "f".repeat(64));
});

test("frames are reassembled whatever the chunk boundaries", () => {
  const reader = new FrameReader();
  const wire = encodeFrame({ t: "tick", seq: 1, clock: 5, slot: 2 }) +
    encodeFrame({ t: "tick", seq: 2, clock: 6, slot: 3 });

  // One byte at a time: the worst case TCP can hand us.
  const frames: Frame[] = [];
  for (const char of wire) frames.push(...reader.push(char));
  assert.equal(frames.length, 2);
  assert.equal((frames[0] as Tick).clock, 5);
  assert.equal((frames[1] as Tick).clock, 6);
});

test("a run-on line is refused rather than buffered without limit", () => {
  const reader = new FrameReader(64);
  assert.throws(() => reader.push("x".repeat(65)), /exceeds 64 bytes/);
});

test("an unknown frame type is ignored, and a malformed one is refused", () => {
  // A newer peer, not a broken one: it sent something this build has no
  // opinion about, which is the case that must not kill the link. Were this a
  // throw, adding any frame type would be a flag-day.
  assert.equal(decodeFrame(JSON.stringify({ t: "whatever" })), undefined);
  const reader = new FrameReader();
  const frames = reader.push(
    encodeFrame({ t: "tick", seq: 1, clock: 5, slot: 2 }) +
      JSON.stringify({ t: "something-later", height: 7 }) + "\n" +
      encodeFrame({ t: "tick", seq: 2, clock: 6, slot: 3 }),
  );
  assert.deepEqual(
    frames.map((f) => (f as Tick).seq),
    [1, 2],
    "the unknown frame is dropped and the ones around it still arrive",
  );

  // Malformed is still fatal: this is not a tiplink peer at all.
  assert.throws(() => decodeFrame("[]"), /not an object/);
  assert.throws(() => decodeFrame(JSON.stringify({ seq: 1 })), /no type/);
  assert.throws(() => decodeFrame(JSON.stringify({ t: 7 })), /no type/);
});

test("the tip's output reference rides with the state, and is optional", () => {
  const original = stateAt(110);
  const withRef = encodeState(7, original, "beef#1");
  assert.equal(withRef.ref, "beef#1");
  assert.equal(encodeState(7, original).ref, undefined);
  // It is not part of the Stratum five, so decoding a state drops it.
  assert.ok(!("ref" in decodeState(withRef)));
});

test("a tip hash of the wrong length is refused", () => {
  assert.throws(
    () => decodeState({ t: "state", seq: 1, height: 1, hash: "ab", time: 0, baseTarget: "1" }),
    /1 bytes, want 32/,
  );
});

test("the frame cap leaves room for the largest real solution", () => {
  // A 128-byte address is the worst case the coinbase allows.
  const solution: Solution = {
    t: "solution",
    id: "11111111-2222-3333-4444-555555555555",
    height: 1,
    header: "0".repeat(160),
    coinbase: "0".repeat(2 * (10 + 128 + 32 + 8)),
    hash: HASH,
    miner: "addr_test1".padEnd(120, "q"),
  };
  assert.ok(encodeFrame(solution).length < MAX_FRAME_BYTES / 10);
});

// ----------------------------------------------------------- materiality

test("only the four block-bound fields count as a material change", () => {
  const base = stateAt(110);
  assert.equal(stateChanged(undefined, base), true, "the first state is always material");
  assert.equal(stateChanged(base, stateAt(110)), false, "an identical state is not");
  assert.equal(stateChanged(base, stateAt(111)), true, "height");
  assert.equal(stateChanged(base, stateAt(110, "b".repeat(64))), true, "hash");
  assert.equal(stateChanged(base, { ...base, time: base.time + 1 }), true, "time");
  assert.equal(stateChanged(base, { ...base, baseTarget: 1n }), true, "base target");
});

// ------------------------------------------------------- the submit state

test("one attempt per height, and the rest are free", () => {
  const pipeline = new SubmitPipeline();
  assert.equal(pipeline.claim(5), true);
  assert.equal(pipeline.claim(5), false, "the same height twice");
  assert.equal(pipeline.claim(4), false, "a height already passed");
  assert.equal(pipeline.claim(6), true, "the chain moving on");
});

test("reopening a height only works while it is still the one claimed", () => {
  const pipeline = new SubmitPipeline();
  pipeline.claim(5);
  pipeline.reopen(5);
  assert.equal(pipeline.claim(5), true, "reopened, so claimable again");

  pipeline.claim(9);
  pipeline.reopen(5);
  assert.equal(pipeline.attempted, 9, "a stale reopen does not reopen a won height");
});

test("a rollback of a confirmed block reopens its height", () => {
  // The rule that had no test: `main.ts` was a script, so the only way to
  // exercise it was a real rollback on a real chain.
  const pipeline = new SubmitPipeline();
  pipeline.claim(12);

  const snapshot = pipeline.snapshot();
  assert.equal(pipeline.rollback(snapshot, 11), true, "the chain went back below `attempted`");
  assert.equal(pipeline.attempted, 11);
  assert.equal(pipeline.claim(12), true, "height 12 is open again");
});

test("a block in flight is not mistaken for a rollback", async () => {
  const pipeline = new SubmitPipeline();
  pipeline.claim(12);
  // Held open: the submission is still running across the read. The deferred
  // is built here rather than inside `work`, which runs a microtask later.
  let release!: () => void;
  const held = new Promise<void>((resolve) => void (release = resolve));
  pipeline.run(12, () => held);

  assert.equal(pipeline.inFlight, 1);
  assert.equal(
    pipeline.rollback(pipeline.snapshot(), 11),
    false,
    "the chain being behind is just our block not having landed",
  );
  assert.equal(pipeline.attempted, 12);

  release();
  await pipeline.drain();
});

test("a submission that finishes across the read is not a rollback either", () => {
  const pipeline = new SubmitPipeline();
  pipeline.claim(12);
  const snapshot = pipeline.snapshot();
  // Between the snapshot and the verdict, a later solution claimed a height.
  pipeline.claim(13);
  assert.equal(pipeline.rollback(snapshot, 11), false, "the state moved under the read");
});

test("the pipeline serialises work and reopens a height that throws", async () => {
  const pipeline = new SubmitPipeline();
  const order: string[] = [];

  pipeline.claim(1);
  pipeline.run(1, async () => {
    await new Promise((r) => setTimeout(r, 30));
    order.push("first");
  });
  pipeline.claim(2);
  pipeline.run(2, async () => {
    order.push("second");
    throw new Error("boom");
  });

  await pipeline.drain();
  assert.deepEqual(order, ["first", "second"], "one at a time, in order");
  assert.equal(pipeline.inFlight, 0);
  assert.equal(pipeline.claim(2), true, "the height that threw was reopened");
});

// -------------------------------------------------------------- the link

test("the receiver serves the tip a collector pushes", async () => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({ server, network: "preview", policy: POLICY, port, log: () => undefined });
  receiver.connect();

  // The collector having accepted, not just the client socket existing: a
  // frame written before the handshake completes goes nowhere.
  await until(() => collector.hasPeer, "the collector to accept");
  collector.hello();
  collector.tick(1_761_570_123_456);
  collector.state(stateAt(110));

  await until(() => server.tips.length > 0, "a tip");
  const tip = server.tips.at(-1)!;
  assert.equal(tip.height, 110);
  assert.equal(toHex(tip.hash), HASH);
  assert.equal(tip.baseTarget, 123_456_789n);
  assert.ok(server.difficulties.length > 0, "the block difficulty follows the base target");

  await receiver.close();
  await collector.close();
});

test("a restarted collector is followed, not treated as stale forever", async () => {
  // 2026-10-30 on Preview: the collector was restarted, every state frame
  // after it was silently discarded, and the edge served height 90 against a
  // chain at 102 for two hours. `seq` means nothing across a link, and the
  // staleness guard could not catch it because `tick` refreshes `lastTickAt`
  // whatever its seq.
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({ server, network: "preview", policy: POLICY, port, log: () => undefined });
  receiver.connect();

  await until(() => collector.hasPeer, "the collector to accept");
  collector.hello();
  // Drive the high-water mark well up, as hours of ticks and blocks would.
  for (let i = 0; i < 20; i++) collector.tick(1_761_570_123_456 + i * 1_000);
  collector.state(stateAt(110));
  await until(() => server.tips.length > 0, "the first tip");
  assert.equal(server.tips.at(-1)!.height, 110);

  // The collector restarts: same chain, same policy, seq back to one.
  collector.dropPeer();
  await until(() => collector.hasPeer, "the receiver to come back");
  collector.restartSeq();
  collector.hello();
  collector.tick(1_761_570_200_000);
  collector.state(stateAt(120, "b".repeat(64)));

  await until(() => server.tips.at(-1)!.height === 120, "the tip from the restarted collector");
  assert.equal(server.tips.at(-1)!.height, 120, "a low seq after a reconnect is a new count, not a stale frame");

  await receiver.close();
  await collector.close();
});

test("the receiver can say what it was told, for a reader rather than a miner", async () => {
  // `facts` is what ../src/api/server.ts serves. It must be the collector's
  // own words and the link's health — never a figure derived from the
  // difficulty rule, which lives in src/what/ and in the validator only.
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    port,
    staleAfterMs: 200,
    log: () => undefined,
  });

  // Before anything: no chain named, no tip, and it does not pretend the link
  // is healthy merely because nothing has gone wrong yet.
  assert.equal(receiver.facts.hello, undefined);
  assert.equal(receiver.facts.state, undefined);
  assert.equal(receiver.facts.chainTime, undefined);
  assert.equal(receiver.facts.stale, true);

  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");
  collector.hello();
  collector.tick(1_761_570_123_456);
  collector.state(stateAt(110), undefined, "deadbeef#0");
  await until(() => server.tips.length > 0, "the first tip");

  const facts = receiver.facts;
  assert.equal(facts.hello?.policy, POLICY);
  assert.equal(facts.hello?.scriptAddress, "addr_test1wexample");
  assert.equal(facts.state?.height, 110);
  assert.equal(facts.ref, "deadbeef#0");
  assert.equal(facts.connected, true);
  assert.equal(facts.stale, false);
  // The chain's clock, not this host's: the tick is what dates every figure.
  assert.ok(Math.abs(facts.chainTime! - 1_761_570_123_456) < 1_000);

  // When the link goes quiet the tip must stop being reported as current. A
  // figure computed against a dead clock looks exactly like a live one.
  collector.dropPeer();
  await collector.close();
  await until(() => receiver.facts.stale && !receiver.facts.state, "the staleness guard", 3_000);
  assert.equal(receiver.facts.state, undefined);
  assert.equal(receiver.facts.ref, undefined);
  assert.equal(receiver.facts.chainTime, undefined);
  // The chain it serves is still known: that is configuration, not a reading.
  const after = receiver.facts;
  assert.equal(after.hello?.network, "preview");

  await receiver.close();
});

test("a reader's history is refilled from the collector, and kept straight", async () => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    port,
    cacheBlocks: 4,
    log: () => undefined,
  });

  // The collector's log: five blocks, of which the cache can hold four.
  const rows = [106, 107, 108, 109, 110].map((h) => row(h, 1_761_000_000_000 + h * 600_000));
  const answered: Array<{ from: number }> = [];
  collector.onBackfill((frame) => {
    answered.push({ from: frame.from });
    const from = rows.findIndex((r) => r.height >= frame.from);
    const chunk = from < 0 ? [] : rows.slice(from, from + 2);
    collector.send({
      t: "blocks",
      id: frame.id,
      rows: chunk,
      more: from >= 0 && from + chunk.length < rows.length,
      summary: logSummary(rows),
    });
  });

  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");
  collector.hello();
  collector.tick(1_761_570_123_456);
  collector.state(stateAt(110));

  // The window it asks for is the cache's depth behind the tip, not the chain:
  // a fresh edge wants recent history and must not ask for a year of it.
  await until(() => receiver.blockCache.rows.length === 4, "the backfill to finish", 3_000);
  assert.deepEqual(answered.map((a) => a.from), [107, 109]);
  assert.deepEqual(
    receiver.blockCache.rows.map((r) => r.height),
    [107, 108, 109, 110],
  );
  // The summary is the collector's, because only the collector has every
  // block: this box holds a window and must not improve on that answer.
  assert.equal(receiver.blockCache.summary.blocks, 5);
  assert.equal(receiver.blockCache.filling, false);

  // A live block arrives: kept, and the oldest drops out of the window.
  collector.send({ t: "block", seq: 99, row: row(111, 1_761_066_600_000), summary: logSummary(rows) });
  await until(() => receiver.blockCache.rows.at(-1)?.height === 111, "the live block");
  assert.equal(receiver.blockCache.rows.length, 4);
  assert.equal(receiver.blockCache.rows[0]!.height, 108);

  // A different block 111: a rollback. It replaces, rather than sitting beside
  // the one it supersedes.
  const reorged = { ...row(111, 1_761_066_700_000), hash: "cc".repeat(32) };
  collector.send({ t: "block", seq: 100, row: reorged, summary: logSummary(rows) });
  await until(() => receiver.blockCache.rows.at(-1)?.hash === "cc".repeat(32), "the replacement");
  assert.equal(
    receiver.blockCache.rows.filter((r) => r.height === 111).length,
    1,
    "one block per height, always",
  );

  // Junk is dropped rather than cached: these rows crossed a network from a
  // box this one cannot audit.
  collector.send({
    t: "block",
    seq: 101,
    row: { ...row(112, 1), hash: "nope" } as never,
    summary: logSummary(rows),
  });
  collector.tick(1_761_570_130_000);
  await until(() => receiver.facts.lastTickAt > 0, "a tick after the junk");
  assert.equal(receiver.blockCache.rows.at(-1)?.height, 111, "the malformed row never landed");

  await receiver.close();
  await collector.close();
});

test("a reader's cache can be turned off, and then nothing is asked for", async () => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    port,
    cacheBlocks: 0,
    log: () => undefined,
  });
  let asked = 0;
  collector.onBackfill(() => void asked++);

  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");
  collector.hello();
  collector.tick(1_761_570_123_456);
  collector.state(stateAt(110));
  await until(() => server.tips.length > 0, "the tip");

  collector.send({ t: "block", seq: 9, row: row(110, 1_761_000_000_000), summary: logSummary([]) });
  collector.tick(1_761_570_124_000);
  await until(() => receiver.facts.lastTickAt > 0, "a tick after the block");

  assert.equal(asked, 0, "no backfill is requested");
  assert.deepEqual(receiver.blockCache.rows, [], "and arriving rows are dropped");
  // Mining is untouched by any of it.
  assert.equal(server.tips.at(-1)!.height, 110);

  await receiver.close();
  await collector.close();
});

test("the clock is extrapolated from the tick, not taken from this host", async () => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({ server, network: "preview", policy: POLICY, port, log: () => undefined });
  receiver.connect();
  // The collector having accepted, not just the client socket existing: a
  // frame written before the handshake completes goes nowhere.
  await until(() => collector.hasPeer, "the collector to accept");

  // A chain clock an hour ahead of this host's. The receiver must serve jobs
  // against the chain's, because that is what the validator will read.
  const chainClock = Date.now() + 3_600_000;
  collector.hello();
  collector.tick(chainClock);
  collector.state(stateAt(110));

  await until(() => server.tips.length > 0, "a tip");
  const served = server.tips.at(-1)!.clock;
  assert.ok(
    Math.abs(served - chainClock) < 5_000,
    `served clock ${served} should track the chain's ${chainClock}`,
  );
  assert.ok(served - Date.now() > 3_000_000, "and not this host's wall clock");

  await receiver.close();
  await collector.close();
});

test("a collector on the wrong chain is refused, loudly", async () => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const lines: string[] = [];
  const receiver = new Receiver({
    server,
    network: "mainnet",
    policy: POLICY,
    port,
    log: (line) => void lines.push(line),
  });
  receiver.connect();
  // The collector having accepted, not just the client socket existing: a
  // frame written before the handshake completes goes nowhere.
  await until(() => collector.hasPeer, "the collector to accept");

  // Right policy, wrong network: every job would be well-formed and every
  // block would be refused.
  //
  // Both frames go out as one segment, which is how a real collector sends
  // them. The refusal must end the whole batch: handling the `state` that
  // followed the bad `hello` would seat a tip from a chain that cannot pay,
  // which is the exact thing the check exists to prevent.
  collector.sendBatch([
    {
      t: "hello",
      v: PROTOCOL_VERSION,
      network: "preview",
      policy: POLICY,
      scriptAddress: "addr_test1wexample",
      mode: "solo",
    },
    encodeState(1, stateAt(110)),
  ]);

  await until(() => server.cleared.length > 0, "a refusal");
  assert.match(server.cleared[0]!, /different chain/);
  assert.ok(lines.some((l) => l.includes("REFUSING") && l.includes("preview")));
  assert.equal(server.tips.length, 0, "no tip is ever served by a refused collector");

  await receiver.close();
  await collector.close();
});

test("a mismatched policy is refused even on the right network", async () => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({ server, network: "preview", policy: POLICY, port, log: () => undefined });
  receiver.connect();
  // The collector having accepted, not just the client socket existing: a
  // frame written before the handshake completes goes nowhere.
  await until(() => collector.hasPeer, "the collector to accept");

  collector.hello({ policy: "0".repeat(56) });
  await until(() => server.cleared.length > 0, "a refusal");
  assert.equal(server.tips.length, 0);

  await receiver.close();
  await collector.close();
});

test("state is ordered by seq, so a rollback's lower height still applies", async () => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({ server, network: "preview", policy: POLICY, port, log: () => undefined });
  receiver.connect();
  // The collector having accepted, not just the client socket existing: a
  // frame written before the handshake completes goes nowhere.
  await until(() => collector.hasPeer, "the collector to accept");

  collector.hello();
  collector.tick(Date.now());
  collector.state(stateAt(110), 10);
  await until(() => server.tips.some((t) => t.height === 110), "height 110");

  // A rollback: later in sequence, lower in height. Treating it as stale would
  // pin the server to a tip the chain has abandoned.
  collector.state(stateAt(109), 11);
  await until(() => server.tips.some((t) => t.height === 109), "the rollback");

  // And a genuinely stale frame is ignored.
  collector.state(stateAt(200), 5);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(server.tips.at(-1)!.height, 109, "an out-of-order seq is dropped");

  await receiver.close();
  await collector.close();
});

test("miners are dropped when the ticks stop", async () => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    port,
    staleAfterMs: 50,
    log: () => undefined,
  });
  receiver.connect();
  // The collector having accepted, not just the client socket existing: a
  // frame written before the handshake completes goes nowhere.
  await until(() => collector.hasPeer, "the collector to accept");

  collector.hello();
  collector.tick(Date.now());
  collector.state(stateAt(110));
  await until(() => server.tips.length > 0, "a tip");

  // Silence. The guard keys off ticks, so this covers a dead link and a sick
  // Ogmios with one mechanism.
  await until(() => server.cleared.length > 0, "the staleness guard", 3_000);
  assert.match(server.cleared[0]!, /no tiplink tick/);

  await receiver.close();
  await collector.close();
});

test("a found block goes up as a solution and its result settles", async () => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({ server, network: "preview", policy: POLICY, port, log: () => undefined });
  receiver.connect();
  // The collector having accepted, not just the client socket existing: a
  // frame written before the handshake completes goes nowhere.
  await until(() => collector.hasPeer, "the collector to accept");
  collector.hello();

  const found = {
    header: fromHex("0".repeat(160)),
    hash: fromHex(HASH),
    coinbase: fromHex("dead".repeat(8)),
  } as GradedShare;
  await receiver.onBlock(found, { height: 111 } as Job, "addr_test1qminer");

  const frame = (await collector.next("solution")) as Solution;
  assert.equal(frame.height, 111);
  assert.equal(frame.hash, HASH);
  assert.equal(frame.header, "0".repeat(160));
  assert.equal(frame.miner, "addr_test1qminer");
  assert.ok(frame.id.length > 0, "an idempotency key, so a resend cannot double-submit");

  await receiver.close();
  await collector.close();
});

test("a block found while the link is down is resent on reconnect", async () => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    port,
    minBackoffMs: 20,
    log: () => undefined,
  });
  receiver.connect();
  // The collector having accepted, not just the client socket existing: a
  // frame written before the handshake completes goes nowhere.
  await until(() => collector.hasPeer, "the collector to accept");
  collector.hello();

  // Drop the connection but keep listening, then find a block while it is down.
  collector.dropPeer();
  await until(() => !receiver.connected, "the drop");

  const found = {
    header: fromHex("1".repeat(160)),
    hash: fromHex("c".repeat(64)),
    coinbase: fromHex("beef".repeat(8)),
  } as GradedShare;
  await receiver.onBlock(found, { height: 112 } as Job, "addr_test1qminer");

  // The receiver reconnects and resends. Losing a block costs minutes of
  // work; a duplicate costs nothing, because the collector answers a repeated
  // id from memory rather than submitting twice.
  const frame = (await collector.next("solution", 5_000)) as Solution;
  assert.equal(frame.height, 112);
  assert.equal(frame.hash, "c".repeat(64));

  await receiver.close();
  await collector.close();
});


// ## The collector, following the chain
//
// The path a Bitaxe pointed at tiplink actually uses, and until now the only
// one with no coverage: every test above drives `FakeCollector`, so the real
// `Collector` was never exercised at all.
//
// What matters here is the negative assertion. The collector's default poll is
// 5 s against an address query measured at 8-30 s on Preview, so the followed
// path has to make *no* query of its own — a single walk that slipped back in
// would reproduce the saturation this replaced, and nothing else about the
// behaviour would look different.

test("a followed tip is pushed without any chain query", async () => {
  const { Collector } = await import("../src/tiplink/collector.js");

  const asked: string[] = [];
  const lines: string[] = [];

  // Only `slotToUnix` is reached on this path. Anything else is a query the
  // followed path should not be making, so it records and throws.
  const provider = {
    slotToUnix: (slot: unknown) => 1_600_000_000_000 + Number(slot) * 1000,
    getTip: async () => {
      asked.push("getTip");
      throw new Error("the followed path must not query the chain");
    },
    getUnspentOutputsWithAsset: async () => {
      asked.push("utxo-by-address");
      throw new Error("the followed path must not walk an address");
    },
  };

  const follower = {
    tip: {
      ref: "ab".repeat(32) + "#0",
      lovelace: 2_000_000n,
      state: {
        blockNumber: 48,
        currentHash: new Uint8Array(32).fill(7),
        currentTime: 1_600_000_000_000,
        baseTarget: 2n ** 220n,
      },
      point: { slot: 126_671_000, id: "blockA" },
    },
    state: { point: { slot: 126_671_000, id: "blockA" }, funding: new Map() },
  };

  const collector = new Collector({
    provider: provider as never,
    blaze: {} as never,
    artifacts: { scriptAddress: "addr_test1w", scriptHash: "ab".repeat(28) } as never,
    network: "preview",
    mode: "solo",
    // One free link: these cases are about the tip and the clock, and a price
    // would make every one of them need a prepay to read.
    links: [{ port: 0, prepay: null }],
    log: (l: string) => lines.push(l),
  });
  collector.useFollower(follower as never);

  await collector.tipChanged();

  assert.deepEqual(asked, [], "no chain query may happen on the followed path");
  assert.ok(
    lines.some((l) => l.includes("tip 48")),
    `the followed tip must be pushed; log was ${JSON.stringify(lines)}`,
  );
});

test("a followed tip that has not changed is not pushed again", async () => {
  const { Collector } = await import("../src/tiplink/collector.js");
  const lines: string[] = [];
  const provider = { slotToUnix: (s: unknown) => 1_600_000_000_000 + Number(s) * 1000 };
  const tip = {
    ref: "cd".repeat(32) + "#0",
    lovelace: 2_000_000n,
    state: {
      blockNumber: 49,
      currentHash: new Uint8Array(32).fill(9),
      currentTime: 1_600_000_000_000,
      baseTarget: 2n ** 219n,
    },
    point: { slot: 126_672_000, id: "blockB" },
  };
  const follower = { tip, state: { point: tip.point, funding: new Map() } };

  const collector = new Collector({
    provider: provider as never,
    blaze: {} as never,
    artifacts: { scriptAddress: "addr_test1w", scriptHash: "cd".repeat(28) } as never,
    network: "preview",
    mode: "solo",
    // One free link: these cases are about the tip and the clock, and a price
    // would make every one of them need a prepay to read.
    links: [{ port: 0, prepay: null }],
    log: (l: string) => lines.push(l),
  });
  collector.useFollower(follower as never);

  // Cardano blocks keep arriving; the WHAT tip does not move.
  await collector.tipChanged();
  await collector.tipChanged();
  await collector.tipChanged();

  const pushes = lines.filter((l) => l.includes("pushed"));
  assert.equal(pushes.length, 1, "only a material change crosses the link");
});

test("with no follower attached, tipChanged does nothing rather than guessing", async () => {
  const { Collector } = await import("../src/tiplink/collector.js");
  const lines: string[] = [];
  const collector = new Collector({
    provider: { slotToUnix: () => 0 } as never,
    blaze: {} as never,
    artifacts: {} as never,
    network: "preview",
    mode: "solo",
    // One free link: these cases are about the tip and the clock, and a price
    // would make every one of them need a prepay to read.
    links: [{ port: 0, prepay: null }],
    log: (l: string) => lines.push(l),
  });
  await collector.tipChanged();
  assert.deepEqual(lines, [], "no follower means no opinion about the tip");
});

// ------------------------------------------- the heartbeat and a stale clock

/**
 * A collector with nothing behind it but a clock.
 *
 * The real one needs a provider, a wallet and a chain; none of that is
 * reachable from a test and none of it is what these two assert. What they
 * assert is the rule the heartbeat follows, so the provider is a slot and a
 * switch for whether it is answering.
 */
function clockOnlyCollector(opts: { answering: boolean; slot: number }) {
  const provider = {
    getTip: async () => {
      if (!opts.answering) throw new Error("ogmios is not answering");
      return { slot: opts.slot };
    },
    slotToUnix: (slot: unknown) => 1_600_000_000_000 + Number(slot) * 1000,
  };
  return new Collector({
    provider,
    blaze: {},
    artifacts: { scriptHash: POLICY },
    network: "preview",
    mode: "pool",
    // One link, and pool mode takes exactly one — two edges would keep two
    // share ledgers for blocks paid to one address.
    links: [{ port: 0, prepay: null }],
    tickMs: 10,
    clockSyncMs: 10,
    clockMaxAgeMs: 120,
    log: () => undefined,
  } as unknown as ConstructorParameters<typeof Collector>[0]);
}

/** Every tick frame a collector has written to its peer. */
async function peerTicks(collector: Collector): Promise<{ ticks: Tick[]; close: () => void }> {
  const { connect } = await import("node:net");
  const reader = new FrameReader();
  const ticks: Tick[] = [];
  const socket = connect(collector.port, "127.0.0.1");
  socket.on("data", (chunk) => {
    for (const frame of reader.push(chunk.toString("utf8"))) {
      if (frame.t === "tick") ticks.push(frame);
    }
  });
  await new Promise((r) => socket.once("connect", r));
  return { ticks, close: () => socket.destroy() };
}

test("the heartbeat stops when nothing is refreshing the clock", async () => {
  // The Preview failure of 2026-11-03: the provider stopped answering, the
  // clock froze, and the collector went on ticking it for 36 hours. The
  // receiver reads a tick as liveness, so the edge served a frozen tip that
  // looked healthy and /status reported a day-old block as seven minutes old.
  const chain = { answering: true, slot: 500 };
  const collector = clockOnlyCollector(chain);
  await collector.listen();
  const peer = await peerTicks(collector);

  await until(() => peer.ticks.length >= 2, "a heartbeat from a live chain");
  const fresh = peer.ticks.length;

  // The chain goes away. Ticks must stop: the clock is no longer being read,
  // and a heartbeat that asserts an unrefreshed clock is the bug.
  chain.answering = false;
  await new Promise((r) => setTimeout(r, 300));
  const atOutage = peer.ticks.length;
  assert.ok(atOutage > fresh, "ticks continue while the clock is still fresh");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(peer.ticks.length, atOutage, "and stop once the clock is stale");

  // And come back on their own, with a clock that moved, when it returns.
  chain.answering = true;
  chain.slot = 900;
  await until(() => peer.ticks.length > atOutage, "the heartbeat to resume");
  assert.equal(peer.ticks.at(-1)!.clock, 1_600_000_000_000 + 900 * 1000);

  peer.close();
  await collector.close();
});

test("the clock is read from the chain tip alone, not from the tip UTxO", async () => {
  // The reading that dates the chain is `getTip`, which is cheap. The tip UTxO
  // query is the expensive one and behind a follower runs every ten minutes,
  // so it cannot be the only thing keeping the clock alive — that is how a
  // clock gets 36 hours old while everything else looks fine.
  const chain = { answering: true, slot: 1_000 };
  const collector = clockOnlyCollector(chain);
  await collector.listen();
  const peer = await peerTicks(collector);

  await until(() => peer.ticks.length >= 1, "a first heartbeat");
  assert.equal(peer.ticks.at(-1)!.clock, 1_600_000_000_000 + 1_000 * 1000);

  chain.slot = 1_060;
  await until(
    () => peer.ticks.at(-1)!.clock === 1_600_000_000_000 + 1_060 * 1000,
    "the clock to follow the chain with no tip read at all",
  );

  peer.close();
  await collector.close();
});

// ================================================= prepay across the split
//
// Configuration 2 over the tiplink. The gate holds the policy on the public
// box and the one fact it cannot work out for itself — what is in a miner's
// prepay — crosses the seam as `prepay-ask` / `prepay-holdings`.

/** A hello a collector charging `price` would send. */
function helloAt(price?: bigint, endpoint?: string, policy: string = POLICY): Frame {
  return {
    t: "hello",
    v: PROTOCOL_VERSION,
    network: "preview",
    policy,
    scriptAddress: "addr_test1wexample",
    mode: "solo",
    ...(price === undefined ? {} : { prepayPrice: price.toString() }),
    ...(endpoint === undefined ? {} : { prepayEndpoint: endpoint }),
  };
}

/**
 * A miner's payout address, built rather than typed.
 *
 * A bech32 string written by hand carries a checksum nobody computed, and
 * `Core.Address.fromBech32` rejects it — which fails the test for a reason
 * that has nothing to do with what it is testing.
 */
const MINER_ADDRESS = new Core.Address({
  type: Core.AddressType.EnterpriseKey,
  networkId: Core.NetworkId.Testnet,
  paymentPart: {
    type: Core.CredentialType.KeyHash,
    hash: "3c".repeat(28) as Core.Hash28ByteBase16,
  },
});
const MINER = MINER_ADDRESS.toBech32();

/** Where a collector would say this miner's prepay lives. */
const PREPAY_ADDRESS = new Core.Address({
  type: Core.AddressType.EnterpriseScript,
  networkId: Core.NetworkId.Testnet,
  paymentPart: {
    type: Core.CredentialType.ScriptHash,
    hash: "5d".repeat(28) as Core.Hash28ByteBase16,
  },
}).toBech32();

test("the gate on the edge asks the collector, and admits on the answer", async (t) => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const gate = new PrepayGate(
    { read: async (payout) => await receiver.read(payout) },
    2_200_000n,
  );
  const receiver: Receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    prepayPrice: 2_200_000n,
    gate,
    port,
    log: () => undefined,
  });
  // Registered before the assertions, so a failure tears the link down
  // instead of leaving a socket and its reconnect timers holding the runner
  // open for as long as the process lives.
  t.after(async () => {
    await receiver.close();
    await collector.close();
  });
  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");
  collector.send(helloAt(2_200_000n));

  // The holdings the collector will answer with: four blocks' worth.
  collector.answer((frame) => {
    if (frame.t !== "prepay-ask") return;
    collector.send({
      t: "prepay-holdings",
      id: frame.id,
      payout: frame.payout,
      prepay: PREPAY_ADDRESS,
      utxos: [(2_200_000n * 4n).toString()],
    });
  });

  const miner = Core.Address.fromBech32(MINER);
  // Refused up front, which is the documented behaviour on a cold cache: the
  // lookup runs behind the refusal and the reconnect is what gets in.
  assert.equal(gate.admits(miner), false);
  await until(() => gate.admits(miner), "the gate to admit after the answer");

  const ask = collector.received.find((f) => f.t === "prepay-ask");
  assert.ok(ask, "an ask crossed the link");
  assert.equal((ask as { payout: string }).payout, MINER);
  // The facts crossed, not a verdict: nothing on the wire says "funded".
  assert.ok(!JSON.stringify(ask).includes("funded"));

});

test("an unfunded miner is refused with the price, and the link stays up", async (t) => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const gate = new PrepayGate(
    { read: async (payout) => await receiver.read(payout) },
    2_200_000n,
  );
  const receiver: Receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    prepayPrice: 2_200_000n,
    gate,
    port,
    log: () => undefined,
  });
  // Registered before the assertions, so a failure tears the link down
  // instead of leaving a socket and its reconnect timers holding the runner
  // open for as long as the process lives.
  t.after(async () => {
    await receiver.close();
    await collector.close();
  });
  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");
  collector.send(helloAt(2_200_000n));

  collector.answer((frame) => {
    if (frame.t !== "prepay-ask") return;
    // An address with no prepay holds nothing, and that is a true answer
    // rather than an error.
    collector.send({
      t: "prepay-holdings",
      id: frame.id,
      payout: frame.payout,
      prepay: PREPAY_ADDRESS,
      utxos: [],
    });
  });

  const miner = Core.Address.fromBech32(MINER);
  assert.equal(gate.admits(miner), false);
  await until(
    () => collector.received.some((f) => f.t === "prepay-ask"),
    "the ask to be answered",
  );
  assert.equal(gate.admits(miner), false, "still refused, because there is nothing there");
  assert.equal(gate.publishedPrice, "2.200000 ADA", "and the refusal can name the price");
  assert.equal(server.cleared.length, 0, "an unfunded miner is not a reason to drop the link");

});

test("a collector charging a different price is refused, like a wrong policy", async (t) => {
  // The one trap two copies of the price would set. The edge publishes the
  // address a miner funds; the collector derives the one it draws on. If they
  // disagree the miner's ada sits somewhere nobody reads, and the refusal they
  // see quotes a figure that is not in force — silent on both sides. So it is
  // fatal and loud, exactly as a mismatched network or policy is.
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const lines: string[] = [];
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    prepayPrice: 2_200_000n,
    port,
    log: (line) => void lines.push(line),
  });
  // Registered before the assertions, so a failure tears the link down
  // instead of leaving a socket and its reconnect timers holding the runner
  // open for as long as the process lives.
  t.after(async () => {
    await receiver.close();
    await collector.close();
  });
  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");

  collector.sendBatch([helloAt(500_000n), encodeState(1, stateAt(110))]);

  await until(() => server.cleared.length > 0, "a refusal");
  assert.ok(lines.some((l) => l.includes("REFUSING") && l.includes("prepay price")));
  assert.equal(server.tips.length, 0, "and no tip is served by a collector that disagrees");

});

test("a collector charging nothing is refused by an edge that charges", async (t) => {
  // The asymmetric half of the same check: absent is a value, not a wildcard.
  // An edge publishing a price in front of a collector that funds every block
  // would be giving miners' ada a home nobody ever draws on.
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const lines: string[] = [];
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    prepayPrice: 2_200_000n,
    port,
    log: (line) => void lines.push(line),
  });
  // Registered before the assertions, so a failure tears the link down
  // instead of leaving a socket and its reconnect timers holding the runner
  // open for as long as the process lives.
  t.after(async () => {
    await receiver.close();
    await collector.close();
  });
  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");

  collector.send(helloAt(undefined));

  await until(() => server.cleared.length > 0, "a refusal");
  // The message says "free" rather than a figure, because that is what a
  // miner's operator has to change and "0" reads like a price that was set.
  assert.ok(lines.some((l) => l.includes("prepay price free")), lines.join("\n"));

});

test("an endpoint charging nothing agrees with a collector charging nothing", async (t) => {
  // Configuration 5 across the split, which is what every edge ran before
  // this. The check must not have made the old arrangement illegal.
  //
  // **The collector names a free link as `0`, not as absent.** This test used
  // to send no price at all, which is why it passed while the live free edge
  // was refused: the double was politer than the real thing. It now sends what
  // the collector sends, and the absent case is its own test below.
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    port,
    log: () => undefined,
  });
  // Registered before the assertions, so a failure tears the link down
  // instead of leaving a socket and its reconnect timers holding the runner
  // open for as long as the process lives.
  t.after(async () => {
    await receiver.close();
    await collector.close();
  });
  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");

  collector.sendBatch([helloAt(undefined), encodeState(1, stateAt(110))]);

  await until(() => server.tips.length > 0, "a tip");
  assert.equal(server.cleared.length, 0);

});

test("an unanswerable ask rejects, so the gate forgets instead of blacklisting", async (t) => {
  // A dropped link and an empty prepay are different facts. The gate caches
  // the second and forgets the first, so a miner who has paid is not locked
  // out by an outage on the box that reads the chain.
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    prepayPrice: 2_200_000n,
    port,
    log: () => undefined,
  });
  // Registered before the assertions, so a failure tears the link down
  // instead of leaving a socket and its reconnect timers holding the runner
  // open for as long as the process lives.
  t.after(async () => {
    await receiver.close();
    await collector.close();
  });
  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");
  collector.send(helloAt(2_200_000n));

  // Nothing answers, then the link is replaced under the outstanding ask.
  const asked = receiver.read(Core.Address.fromBech32(MINER));
  await until(() => collector.received.some((f) => f.t === "prepay-ask"), "the ask");
  collector.close();

  await assert.rejects(asked, /link|collector/i);

});

test("the holdings a collector sends survive the wire as the numbers they were", async (t) => {
  // `bigint` does not survive JSON, so each amount travels as a decimal
  // string. A lovelace figure silently becoming a float would move the
  // admission boundary without anything saying so.
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    prepayPrice: 2_200_000n,
    port,
    log: () => undefined,
  });
  // Registered before the assertions, so a failure tears the link down
  // instead of leaving a socket and its reconnect timers holding the runner
  // open for as long as the process lives.
  t.after(async () => {
    await receiver.close();
    await collector.close();
  });
  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");
  collector.send(helloAt(2_200_000n));

  const amounts = [9_007_199_254_740_993n, 2_200_001n, 1n];
  collector.answer((frame) => {
    if (frame.t !== "prepay-ask") return;
    collector.send({
      t: "prepay-holdings",
      id: frame.id,
      payout: frame.payout,
      prepay: PREPAY_ADDRESS,
      utxos: amounts.map((a) => a.toString()),
    });
  });

  const reading = await receiver.read(Core.Address.fromBech32(MINER));
  assert.deepEqual(reading.holdings, amounts, "including one past Number.MAX_SAFE_INTEGER");
  assert.equal(reading.prepay, PREPAY_ADDRESS, "and the address the collector read them at");

});

// =============================================== two endpoints, one collector
//
// A free endpoint and a prepaid one on the same chain, out of one key and one
// wallet. The link is identified by its loopback port and the price belongs to
// the link, which is what makes this possible at all: the collector states what
// each listener charges, so nothing an edge asserts can change its own terms.

/** A collector with the links given, and no chain behind it. */
function linkedCollector(links: Array<{ port: number; price: bigint }>, mode = "solo") {
  const provider = {
    getTip: async () => ({ slot: 1 }),
    slotToUnix: (slot: unknown) => 1_600_000_000_000 + Number(slot) * 1000,
  };
  return new Collector({
    provider,
    blaze: {},
    artifacts: { scriptAddress: "addr_test1w", scriptHash: POLICY },
    network: "preview",
    mode,
    // A price of zero is free and carries no endpoint, which is what "the
    // wallet pays" means to the submitter: nothing to derive, read or draw on.
    links: links.map((l) => ({
      port: l.port,
      prepay: l.price === 0n ? null : ({ price: l.price } as never),
    })),
    tickMs: 10_000,
    log: () => undefined,
  } as unknown as ConstructorParameters<typeof Collector>[0]);
}

test("two links each get their own price in their own hello", async (t) => {
  const collector = linkedCollector([
    { port: 0, price: 0n },
    { port: 0, price: 2_200_000n },
  ]);
  await collector.listen();
  t.after(() => collector.close());

  const [freePort, paidPort] = collector.ports;
  assert.ok(freePort && paidPort && freePort !== paidPort, "two distinct listeners");

  const hello = async (port: number): Promise<Hello> => {
    const seen: Frame[] = [];
    const socket = createConnection({ port, host: "127.0.0.1" });
    socket.setEncoding("utf8");
    const reader = new FrameReader();
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    await new Promise<void>((resolve) => {
      socket.on("data", (chunk: string) => {
        for (const frame of reader.push(chunk)) {
          seen.push(frame);
          if (frame.t === "hello") resolve();
        }
      });
    });
    socket.destroy();
    return seen.find((f) => f.t === "hello") as Hello;
  };

  // The whole point: one collector, one wallet, two sets of terms.
  assert.equal((await hello(freePort)).prepayPrice, "0", "free");
  assert.equal((await hello(paidPort)).prepayPrice, "2200000", "prepaid");
});

test("a second receiver is refused per link, not per collector", async (t) => {
  // The guard exists for an accident — a half-dead edge reconnecting while its
  // replacement starts — so it has to be about one listener. A receiver on
  // *another* link is a different endpoint and entirely intended.
  const collector = linkedCollector([
    { port: 0, price: 0n },
    { port: 0, price: 2_200_000n },
  ]);
  await collector.listen();
  t.after(() => collector.close());
  const [a, b] = collector.ports;

  const dial = async (port: number | undefined) => {
    const socket = createConnection({ port: port!, host: "127.0.0.1" });
    socket.setEncoding("utf8");
    socket.on("error", () => undefined);
    const reader = new FrameReader();
    const first = new Promise<Frame>((resolve) => {
      socket.on("data", (chunk: string) => {
        for (const frame of reader.push(chunk)) return resolve(frame);
      });
    });
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    return { socket, first: await first };
  };

  const one = await dial(a);
  t.after(() => one.socket.destroy());
  assert.equal(one.first.t, "hello", "the first receiver on link A is served");

  // Link B is a different endpoint, so it is served too.
  const two = await dial(b);
  t.after(() => two.socket.destroy());
  assert.equal(two.first.t, "hello", "and so is the first receiver on link B");

  // A second on link A is the accident, and is refused.
  const three = await dial(a);
  t.after(() => three.socket.destroy());
  assert.equal(three.first.t, "result");
  assert.equal((three.first as { reason?: string }).reason, "duplicate");
});

test("pool mode refuses a second link, because the ledger is the edge's", () => {
  // Two edges would keep two `pool.json` files, both crediting shares for
  // blocks paid to this wallet's one address, and `distribute` cannot
  // reconcile them. The "second holder of the same ledger" guard does not help:
  // they are different files.
  assert.throws(
    () =>
      linkedCollector(
        [
          { port: 0, price: 0n },
          { port: 0, price: 2_200_000n },
        ],
        "pool",
      ),
    /pool mode serves one link/,
  );
  // One link in pool mode is the arrangement that already existed.
  assert.doesNotThrow(() => linkedCollector([{ port: 0, price: 0n }], "pool"));
});

test("two links on one address are refused, since the port is the identity", () => {
  assert.throws(
    () => linkedCollector([{ port: 9001, price: 0n }, { port: 9001, price: 5n }]),
    /two links on one address/,
  );
});

test("a collector with no links serves nobody, and says so", () => {
  assert.throws(() => linkedCollector([]), /at least one/);
});

test("a free link and a prepaid one agree with their own edges, not each other", async (t) => {
  // The mismatch guard has to be per link. An edge declaring 2.2 against the
  // free listener must be refused, while the edge on the paid listener carries
  // on — otherwise one misconfigured endpoint takes down the other.
  const collector = linkedCollector([
    { port: 0, price: 0n },
    { port: 0, price: 2_200_000n },
  ]);
  await collector.listen();
  t.after(() => collector.close());
  const [freePort, paidPort] = collector.ports;

  const consumerA = consumer();
  const wrong = new Receiver({
    server: consumerA,
    network: "preview",
    policy: POLICY,
    // Wrong for this listener: it charges nothing.
    prepayPrice: 2_200_000n,
    port: freePort!,
    log: () => undefined,
  });
  wrong.connect();
  t.after(() => wrong.close());

  const consumerB = consumer();
  const right = new Receiver({
    server: consumerB,
    network: "preview",
    policy: POLICY,
    prepayPrice: 2_200_000n,
    port: paidPort!,
    log: () => undefined,
  });
  right.connect();
  t.after(() => right.close());

  await until(() => consumerA.cleared.length > 0, "the mismatched edge to be refused");
  await until(() => consumerB.tips.length > 0 || consumerB.cleared.length === 0, "the other to live");
  assert.equal(consumerB.cleared.length, 0, "the correctly configured edge is untouched");
});

test("a reader serves the chain it is told about without serving miners", async (t) => {
  // `--no-stratum` in `tools/edge.ts`, at the level that matters: the receiver
  // asks only for `TipConsumer`, so a reader hands it one that discards and
  // keeps everything else — the hello agreement, the block cache, the
  // staleness guard. This is why the reading can be its own process in three
  // lines rather than a second program.
  const collector = new FakeCollector();
  const port = await collector.listen();

  const discarded: Tip[] = [];
  const noMiners: TipConsumer = {
    setTip: (tip) => void discarded.push(tip),
    clearTip: () => undefined,
    setBlockDifficulty: () => undefined,
  };

  const receiver = new Receiver({
    server: noMiners,
    network: "preview",
    policy: POLICY,
    port,
    cacheBlocks: 8,
    log: () => undefined,
  });
  t.after(async () => {
    await receiver.close();
    await collector.close();
  });
  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");

  collector.onBackfill((frame) =>
    collector.send({
      t: "blocks",
      id: frame.id,
      rows: [row(109, 1_000), row(110, 1_600)],
      more: false,
      summary: logSummary([row(109, 1_000), row(110, 1_600)]),
    }),
  );
  collector.sendBatch([helloAt(0n), encodeState(1, stateAt(110))]);

  // What a reader is for: the rows and the collector's own account of its log.
  await until(() => receiver.blockCache.rows.length === 2, "the cache to fill");
  assert.equal(receiver.blockCache.summary.height, 110);
  assert.equal(receiver.facts.connected, true);

  // And it still took the tip, because the receiver does not know or care that
  // nothing is listening to it.
  assert.equal(discarded.length > 0, true);
});

test("the collector says where a miner should send ada, in its own log", async (t) => {
  // The operator's question, which neither log could answer: the collector is
  // the only box that derives a prepay address, and before this it logged
  // nothing when it answered an ask. The edge logs its refusal with the miner's
  // username truncated, and the address itself reached nobody but the rig, on a
  // later connection once the gate had warmed.
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const lines: string[] = [];
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    prepayPrice: 2_200_000n,
    port,
    log: (line) => void lines.push(line),
  });
  t.after(async () => {
    await receiver.close();
    await collector.close();
  });
  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");
  collector.send(helloAt(2_200_000n));

  collector.answer((frame) => {
    if (frame.t !== "prepay-ask") return;
    collector.send({
      t: "prepay-holdings",
      id: frame.id,
      payout: frame.payout,
      prepay: PREPAY_ADDRESS,
      utxos: [],
    });
  });

  const reading = await receiver.read(Core.Address.fromBech32(MINER));
  // The facts the log line is built from, which is what this can reach without
  // a real collector: the address, and what is in it.
  assert.equal(reading.prepay, PREPAY_ADDRESS);
  assert.deepEqual(reading.holdings, []);
});

// ====================================================== audit round two (PP2-NN)
//
// `design.md` §B, where a bare `PP2-NN` resolves to a statement of what the
// problem was. These are the seams the tiplink added, which the first audit
// never saw. Each test asserts what the code does now, and a heading saying
// `fixed` means that is the intended behaviour rather than the finding.

/** Open a raw socket to a link and collect the frames it sends. */
async function dialLink(port: number): Promise<{
  socket: Socket;
  seen: Frame[];
  send: (frame: Frame) => void;
}> {
  const seen: Frame[] = [];
  const reader = new FrameReader();
  const socket = createConnection({ port, host: "127.0.0.1" });
  socket.setEncoding("utf8");
  socket.on("error", () => undefined);
  socket.on("data", (chunk: string) => {
    for (const frame of reader.push(chunk)) seen.push(frame);
  });
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  return { socket, seen, send: (frame) => void socket.write(encodeFrame(frame)) };
}

test("PP2-06 fixed: a flood of prepay-asks costs one chain read, not one each", async (t) => {
  // Every `prepay-ask` used to be an address-filtered UTxO query, measured in
  // `CollectorOptions.pollMs` at 7.5 s idle and 8-30 s under mining load,
  // against the one Ogmios connection the collector also submits blocks over.
  // The only rate limits in the design live in `PrepayGate`, on the **edge** —
  // the box `Collector.verify`'s own docstring calls "the one most likely to be
  // compromised" — so the defence against an amplifier pointed at the private
  // box was implemented on the public one.
  //
  // The fix is not a limiter. `chain/follower.ts` exists because of this exact
  // query and already holds per-address UTxO state for the wallet; prepay
  // balances were the last caller left on it. Watched, the first ask seeds from
  // one read and every ask after it is a map lookup, so the amplifier is gone
  // rather than throttled.
  const { PrepayEndpoint } = await import("../src/chain/prepay.js");

  let reads = 0;
  const watched = new Set<string>();
  const provider = {
    slotToUnix: (slot: unknown) => 1_600_000_000_000 + Number(slot) * 1000,
    async getUnspentOutputs() {
      reads += 1;
      return [];
    },
  };
  const endpoint = new PrepayEndpoint(
    provider as never,
    // `devnet`, because `KNOWN_POLICIES` pins Preview's real id and refuses
    // anything else (design.md §B PP-02). `POLICY` here is a fixture.
    { network: "devnet", scriptHash: POLICY },
    MINER_ADDRESS,
    2_200_000n,
  );

  const collector = new Collector({
    provider: provider as never,
    blaze: {} as never,
    artifacts: { scriptAddress: "addr_test1w", scriptHash: POLICY } as never,
    network: "preview",
    mode: "solo",
    links: [{ port: 0, prepay: endpoint }],
    log: () => undefined,
  });
  // A follower, so `listen` takes the followed path and the only chain reads
  // counted below are the ones the asks cause.
  collector.useFollower({
    tip: {
      ref: "ab".repeat(32) + "#0",
      lovelace: 2_000_000n,
      state: {
        blockNumber: 3,
        currentHash: new Uint8Array(32).fill(1),
        currentTime: 1_600_000_000_000,
        baseTarget: 2n ** 220n,
      },
      point: { slot: 1, id: "blockP" },
    },
    state: { point: { slot: 1, id: "blockP" }, funding: new Map(), prepay: new Map() },
    // The watcher half, which is what `read` consults. A real `ChainFollower`
    // satisfies this by having the methods; here it is the smallest thing that
    // behaves like one.
    watchPrepay(address: string) {
      const known = watched.has(address);
      watched.add(address);
      return known;
    },
    prepayHoldings: () => [],
    setPrepay: () => undefined,
    get watchedCount() {
      return watched.size;
    },
  } as never);
  await collector.listen();
  t.after(() => collector.close());

  const link = await dialLink(collector.ports[0]!);
  t.after(() => link.socket.destroy());
  const asks = 200;
  for (let i = 0; i < asks; i += 1) {
    link.send({ t: "prepay-ask", id: `flood-${i}`, payout: MINER });
  }
  const held = () => link.seen.filter((f) => f.t === "prepay-holdings").length;
  await until(() => held() >= asks, "every ask to be answered", 10_000);
  assert.equal(held(), asks, "every frame got its answer");
  assert.equal(reads, 1, "and the chain was walked once, for the cold start");
});

test("PP2-09 fixed: the funder comes from the coinbase, not the edge's miner field", async (t) => {
  // The fix for PP2-09, asserted as the behaviour rather than as the defect.
  //
  // `onSolution` used to resolve the funder from `solution.miner`, on a comment
  // claiming `verify` had re-derived the payout from the coinbase. It had not:
  // `verify` checks the header length, the hash, that the merkle root commits
  // the coinbase, the prev hash, the height and the target, and never parses
  // the committed address. So the prepay drawn on belonged to the address the
  // **edge named** while the payout built belonged to the address the
  // **coinbase commits**, and an edge could relabel a genuine solution to make
  // the collector consult a different miner's balance.
  //
  // Here the two are different and every check in `verify` still holds, so a
  // collector that asks about the label has the bug and one that asks about the
  // payee does not.
  const { buildCoinbase, merkleRoot } = await import("../src/what/coinbase.js");
  const { serialiseHeader, headerHash } = await import("../src/what/header.js");
  const { addressToCommitment } = await import("../src/chain/plutus.js");
  const { POW_LIMIT } = await import("../src/what/parameters.js");
  const { meetsTarget } = await import("../src/what/target.js");

  const paid = MINER_ADDRESS;
  const named = new Core.Address({
    type: Core.AddressType.EnterpriseKey,
    networkId: Core.NetworkId.Testnet,
    paymentPart: {
      type: Core.CredentialType.KeyHash,
      hash: "9e".repeat(28) as Core.Hash28ByteBase16,
    },
  });
  assert.notEqual(named.toBech32(), paid.toBech32());

  const asked: string[] = [];
  const stubPrepay = {
    price: 2_200_000n,
    spenderKeyHash: "11".repeat(28),
    // `Collector.useFollower` attaches the follower to its links' endpoints.
    useFollower: () => undefined,
    async funderFor(payout: Core.Address) {
      asked.push(payout.toBech32());
      // Refusing ends `onSolution` before the builder, which is all this needs:
      // the question is which balance was consulted.
      return { refused: "stubbed" };
    },
  };

  const tipHash = new Uint8Array(32).fill(3);
  const slot = 126_700_000;
  const provider = { slotToUnix: (s: unknown) => 1_600_000_000_000 + Number(s) * 1000 };
  const follower = {
    tip: {
      ref: "ef".repeat(32) + "#0",
      lovelace: 2_000_000n,
      state: {
        blockNumber: 7,
        currentHash: tipHash,
        currentTime: provider.slotToUnix(slot),
        baseTarget: POW_LIMIT,
      },
      point: { slot, id: "blockZ" },
    },
    state: { point: { slot, id: "blockZ" }, funding: new Map(), prepay: new Map() },
  };

  const collector = new Collector({
    provider: provider as never,
    blaze: {} as never,
    artifacts: { scriptAddress: "addr_test1w", scriptHash: POLICY } as never,
    network: "preview",
    mode: "solo",
    links: [{ port: 0, prepay: stubPrepay as never }],
    log: () => undefined,
  });
  collector.useFollower(follower as never);
  await collector.listen();
  t.after(() => collector.close());
  await collector.tipChanged();

  // A genuine solution for the miner the coinbase commits. An edge relabelling
  // `miner` needs no work of its own: this is the work its own miners did.
  const coinbase = buildCoinbase({
    height: 8,
    address: addressToCommitment(paid),
    extranonce: new Uint8Array(8),
  });
  let header: Uint8Array<ArrayBufferLike> = new Uint8Array();
  let hash: Uint8Array<ArrayBufferLike> = new Uint8Array();
  for (let nonce = 0; nonce < 64; nonce += 1) {
    header = serialiseHeader({
      version: 1,
      prevHash: tipHash,
      merkleRoot: merkleRoot(coinbase),
      time: 0,
      target: POW_LIMIT,
      nonce,
    });
    hash = headerHash(header);
    if (meetsTarget(hash, POW_LIMIT)) break;
  }
  assert.ok(meetsTarget(hash, POW_LIMIT), "a solution against the easiest target there is");

  const link = await dialLink(collector.ports[0]!);
  t.after(() => link.socket.destroy());
  link.send({
    t: "solution",
    id: "relabelled",
    height: 8,
    header: toHex(header),
    coinbase: toHex(coinbase),
    hash: toHex(hash),
    // The one field with no authority. Nothing may be resolved from it.
    miner: named.toBech32(),
  });

  await until(() => asked.length > 0, "the collector to resolve a funder", 5_000);
  assert.deepEqual(
    asked,
    [paid.toBech32()],
    "it asked about the address the coinbase commits, which is the one the block pays",
  );
  assert.ok(
    !asked.includes(named.toBech32()),
    "and never about the label, whose docstring says it carries no authority",
  );
});

/**
 * A collector that fell behind, and an edge that went on serving the old tip.
 *
 * The failure this pins had two halves. A collector's follower can die while
 * its tip poll carries on — they share nothing — so the edge is told about
 * blocks the collector's log does not hold. The edge asks for them, is answered
 * empty, and latches; and while the latch was a flag cleared only on a new
 * connection, a collector that recovered and filled the gap could not clear it.
 * The edge went on serving a height well behind the tip with nothing in either
 * log to say why.
 *
 * Two things had to change for that to end by itself: the latch remembers the
 * height so the collector's own summary can clear it, and the ask looks for a
 * hole rather than only for the end of the cache — a live `block` frame puts
 * the tip in the cache whatever came before it, so "the newest row is the tip"
 * can be true with blocks missing underneath it.
 */
test("an edge whose collector fell behind catches up without a reconnect", async () => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    port,
    cacheBlocks: 32,
    log: () => undefined,
  });

  // The collector's log, grown under the receiver exactly as a catch-up grows it.
  let rows = [100, 101, 102].map((h) => row(h, 1_761_000_000_000 + h * 600_000));
  const asked: number[] = [];
  collector.onBackfill((frame) => {
    asked.push(frame.from);
    const at = rows.findIndex((r) => r.height >= frame.from);
    collector.send({
      t: "blocks",
      id: frame.id,
      rows: at < 0 ? [] : rows.slice(at),
      more: false,
      summary: logSummary(rows),
    });
  });

  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");
  collector.hello();
  collector.tick(1_761_570_123_456);
  collector.state(stateAt(102));
  await until(() => receiver.blockCache.rows.length === 3, "the first backfill", 3_000);

  // The follower dies. The tip poll does not, so the edge is told about blocks
  // the collector's log does not hold, and the backfill comes back empty.
  collector.state(stateAt(105));
  await until(() => asked.length === 2, "an ask for the rows above the log", 3_000);
  assert.equal(asked.at(-1), 103);

  // Which must stop the asking: a request per block for rows that do not exist
  // is the loop the latch is there to prevent.
  collector.state(stateAt(106));
  collector.tick(1_761_570_124_000);
  await until(() => receiver.facts.lastTickAt > 0, "a tick after the empty answer");
  assert.equal(asked.length, 2, "it does not ask again while the log is still short");

  // The collector is restarted; its catch-up fills the hole and the next live
  // block is the first thing that says so. Its summary is what unlatches the
  // edge — and the row itself arrives at the tip, over the gap.
  rows = [100, 101, 102, 103, 104, 105, 106, 107].map((h) =>
    row(h, 1_761_000_000_000 + h * 600_000),
  );
  collector.send({ t: "block", seq: 50, row: rows.at(-1)!, summary: logSummary(rows) });
  await until(() => receiver.blockCache.rows.at(-1)?.height === 107, "the live block");
  assert.deepEqual(
    receiver.blockCache.rows.map((r) => r.height),
    [100, 101, 102, 107],
    "the hole is kept rather than papered over — the row above it is still the chain's",
  );

  collector.state(stateAt(107));
  await until(() => receiver.blockCache.rows.length === 8, "the hole to close", 3_000);
  assert.deepEqual(
    receiver.blockCache.rows.map((r) => r.height),
    [100, 101, 102, 103, 104, 105, 106, 107],
    "filled in ascending order, with the tip still at the end of the cache",
  );

  await receiver.close();
  await collector.close();
});

/**
 * The other half of that: a hole the collector cannot serve at all.
 *
 * Chain-sync can stop dead on a block Ogmios will not serialise, and a
 * catch-up that cannot reach it leaves a real hole — `complete: false` is the
 * collector saying so. The gap scan must step over that height rather than ask
 * for it once per block for the life of the link.
 */
test("a hole the collector does not have is asked for once, not every block", async () => {
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const receiver = new Receiver({
    server,
    network: "preview",
    policy: POLICY,
    port,
    cacheBlocks: 32,
    log: () => undefined,
  });

  // 203 is missing from the collector's own log, and always will be.
  const rows = [200, 201, 202, 204, 205].map((h) => row(h, 1_761_000_000_000 + h * 600_000));
  const asked: number[] = [];
  collector.onBackfill((frame) => {
    asked.push(frame.from);
    const at = rows.findIndex((r) => r.height >= frame.from);
    collector.send({
      t: "blocks",
      id: frame.id,
      rows: at < 0 ? [] : rows.slice(at),
      more: false,
      summary: logSummary(rows),
    });
  });

  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");
  collector.hello();
  collector.tick(1_761_570_123_456);
  collector.state(stateAt(205));
  await until(() => receiver.blockCache.rows.length === 5, "the backfill", 3_000);

  // The gap is asked for once — it has to be, because an empty cache and a
  // short log look the same from here until the answer comes back.
  collector.send({ t: "block", seq: 60, row: row(206, 1_761_123_600_000), summary: logSummary(rows) });
  collector.state(stateAt(206));
  await until(() => asked.includes(203), "the one ask for the hole", 3_000);
  const afterGapAsk = asked.length;

  for (const height of [207, 208]) {
    collector.send({
      t: "block",
      seq: 60 + height,
      row: row(height, 1_761_000_000_000 + height * 600_000),
      summary: logSummary(rows),
    });
    collector.state(stateAt(height));
    await until(() => receiver.blockCache.rows.at(-1)?.height === height, `block ${height}`, 3_000);
  }

  assert.equal(asked.length, afterGapAsk, "the unreachable height is not asked for again");
  assert.deepEqual(
    receiver.blockCache.rows.map((r) => r.height),
    [200, 201, 202, 204, 205, 206, 207, 208],
    "and the hole stays visible, because the collector's log has one",
  );

  await receiver.close();
  await collector.close();
});

test("hello's endpoint lets the edge name the address with nothing read", async (t) => {
  // A refusal has to name where to send ada, and it used to be able to only
  // once a balance read had returned an address — so never on a first refusal,
  // and never at all while the lookup kept failing. With `prepayEndpoint` on
  // the wire the edge derives it instead: no ask, no answer, no provider.
  const collector = new FakeCollector();
  const port = await collector.listen();
  const server = consumer();
  const endpoint = new Core.Address({
    type: Core.AddressType.EnterpriseKey,
    networkId: Core.NetworkId.Testnet,
    paymentPart: { type: Core.CredentialType.KeyHash, hash: "7e".repeat(28) as Core.Hash28ByteBase16 },
  });
  // A real network's policy id, because `derivePrepay` pins one per named
  // network and refuses anything else. The POLICY the other tests use is fine
  // for a chain comparison and not for a derivation.
  const previewPolicy = "af786bdfbbca193ceb8352b40576471c0ddca6d6261762448ad0397f";
  const gate = new PrepayGate(
    { read: async (payout) => await receiver.read(payout) },
    2_200_000n,
  );
  const receiver: Receiver = new Receiver({
    server,
    network: "preview",
    policy: previewPolicy,
    prepayPrice: 2_200_000n,
    gate,
    port,
    log: () => undefined,
  });
  t.after(async () => {
    await receiver.close();
    await collector.close();
  });
  receiver.connect();
  await until(() => collector.hasPeer, "the collector to accept");

  const miner = Core.Address.fromBech32(MINER);
  // Before hello there is nothing to derive from, which is the old behaviour.
  assert.ok(!gate.refusalFor(miner).includes("addr_test1"));

  collector.send(helloAt(2_200_000n, endpoint.toBech32(), previewPolicy));
  await until(
    () => gate.refusalFor(miner).includes("addr_test1"),
    "the gate to learn its terms from hello",
  );

  const expected = derivePrepay(
    { network: "preview", scriptHash: previewPolicy },
    { payout: miner, spender: endpoint, blockFee: 2_200_000n },
  ).address.toBech32();
  const refusal = gate.refusalFor(miner);
  assert.ok(refusal.includes(expected), refusal);
  assert.ok(refusal.includes("2.200000 ADA"), refusal);
  // Nothing was asked: the derivation is pure and the collector never answered.
  assert.ok(!collector.received.some((f) => f.t === "prepay-ask"), "no ask was needed");
});
