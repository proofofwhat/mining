/**
 * The miner-facing half of a split node.
 *
 * The receiver holds no key, reads no chain and makes no transaction. It dials
 * the collector over a loopback port an ssh reverse forward carries, keeps the
 * last chain state it was told, and feeds the Stratum server the five-field
 * `Tip` it already wants. Found blocks go back up the same socket.
 *
 * Everything the public box would otherwise need — Ogmios, the payment key,
 * the UTxO set — stays on the other side of it.
 */

import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";

import { Core } from "@blaze-cardano/sdk";

import { isRow, type BlockRow, type Summary } from "../blocks/row.js";
import type { PrepayGate, PrepayReading, PrepaySource } from "../chain/prepay.js";
import type { ShareLedger } from "../pool/ledger.js";
import type { GradedShare, Job, Tip } from "../stratum/job.js";
import { toHex } from "../what/hash.js";
import { blockReward } from "../what/parameters.js";
import { difficultyOf } from "../what/target.js";
import {
  DEFAULT_TIPLINK_PORT,
  FrameReader,
  PROTOCOL_VERSION,
  decodeState,
  encodeFrame,
  type Blocks,
  type DecodedState,
  type Frame,
  type Hello,
  type Result,
  type Solution,
} from "./protocol.js";

/**
 * How long to wait for the collector to answer a `prepay-ask`.
 *
 * It is one address-filtered UTxO query on the other side, and those have been
 * measured at 7.5 s idle and up to 30 s under mining load on Preview — see
 * `CollectorOptions.pollMs`. So this is generous on purpose: timing out early
 * would make the gate forget the lookup and ask again on the next reconnect,
 * turning a slow chain into a reconnect loop the miner cannot get out of.
 *
 * Nobody waits on it. The gate refused this attempt before the ask was sent;
 * the answer is for the reconnect after.
 */
export const PREPAY_ASK_TIMEOUT_MS = 45_000;

/**
 * The three things the receiver asks of a Stratum server.
 *
 * Narrower than `StratumServer` on purpose: this is the whole of the downward
 * seam, and naming it makes that visible — and testable without a listening
 * socket. `StratumServer` satisfies it structurally.
 */
export interface TipConsumer {
  setTip(tip: Tip): void;
  clearTip(reason: string): void;
  setBlockDifficulty(difficulty: number): void;
}

export interface ReceiverOptions {
  server: TipConsumer;
  /** What this box believes it is serving. A mismatched `hello` is refused. */
  network: string;
  policy: string;
  /**
   * The ada fee per block this box publishes, in lovelace, or undefined for
   * none.
   *
   * **Checked against the collector's, not taken from it.** The price is a
   * parameter of the prepay validator, so a miner's address is its hash and
   * the collector must hold the figure to derive or draw on anything. This copy
   * exists because the edge is the half that publishes a price and names it in
   * a refusal, and a gate cannot be built out of a number that has not arrived
   * yet — `hello` lands after this box is already serving.
   *
   * Two copies would be a trap if nothing compared them: a typo here would
   * publish a price the collector will not honour, every miner deriving from it
   * would fund an address nobody reads, and the refusal would quote the wrong
   * figure. So `onHello` compares them and refuses the link on a disagreement,
   * exactly as it does for the network and the policy — the failure is loud
   * and immediate instead of silent and per-miner.
   */
  prepayPrice?: bigint;
  /** Pool mode only: credited when a block of ours confirms. */
  ledger?: ShareLedger;
  /**
   * The prepay gate this box admits miners with, when it charges in ada.
   *
   * Held rather than consulted: the gate is the Stratum server's, and the
   * receiver has it only so an `unfunded` result can refuse the address it
   * came from. Undefined when the endpoint charges nothing, which is what a
   * `hello` with no `prepayPrice` means.
   */
  gate?: PrepayGate;
  port?: number;
  host?: string;
  /**
   * How long the link may go quiet before miners are dropped.
   *
   * Keyed off ticks, not tip reads, so one mechanism now covers a sick Ogmios
   * and a dead link alike. Longer than the single-process default, because a
   * network hop can blip where a loopback call could not.
   */
  staleAfterMs?: number;
  /** Reconnect backoff bounds. */
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /**
   * How many of the newest blocks to keep for readers, and how far back to
   * refill on connect.
   *
   * 0 turns the whole thing off: no backfill is asked for and arriving rows
   * are dropped. The cache is the only thing on this box that grows with the
   * chain, so it is bounded here rather than left to the chain's length.
   */
  cacheBlocks?: number;
  log?: (line: string) => void;
}

const DEFAULTS = {
  port: DEFAULT_TIPLINK_PORT,
  host: "127.0.0.1",
  staleAfterMs: 60_000,
  minBackoffMs: 500,
  maxBackoffMs: 15_000,
  // A day and a half of blocks at the target spacing, which covers every
  // window a reader asks for with room to spare, at about 200 KB.
  cacheBlocks: 256,
};

/** An empty account of a log, for before a collector has described its own. */
const NO_SUMMARY: Summary = {
  height: null,
  firstHeight: null,
  blocks: 0,
  complete: false,
  meanRecent: null,
  window: 0,
  meanSinceGenesis: null,
};

/**
 * The blocks this box has been told about.
 *
 * A window, not a history: the cache is in memory and dies with the process,
 * and it refills from the collector's log on every connection. `summary` is
 * the collector's, because the figures that need every block since genesis
 * have to be computed where every block is.
 */
export interface BlockCache {
  /** Ascending by height. Bounded by `cacheBlocks`. */
  rows: BlockRow[];
  /** The collector's own account of its log, including what this box lacks. */
  summary: Summary;
  /** Whether a backfill is still running. */
  filling: boolean;
}

/**
 * What this box has been told about the chain, as a reader sees it.
 *
 * Deliberately raw: the collector's own words, plus how healthy the link that
 * carried them is. Nothing derived.
 */
export interface LinkFacts {
  /** Absent until a collector has agreed on network and policy. */
  hello?: Hello;
  /** Absent until a tip has arrived, and cleared when the link goes stale. */
  state?: DecodedState;
  /** The tip's output reference, when the collector knew it. */
  ref?: string;
  /** Cardano's clock, extrapolated from the last tick. Absent before one. */
  chainTime?: number;
  /** When the last tick arrived, host clock. 0 before any, or after a trip. */
  lastTickAt: number;
  connected: boolean;
  /** The receiver's own staleness verdict: no tick for `staleAfterMs`. */
  stale: boolean;
}

/** A solution sent up and not yet answered. */
interface Pending {
  frame: Solution;
  height: number;
  miner: string;
  authoriser?: string;
}

export class Receiver implements PrepaySource {
  private readonly o: typeof DEFAULTS & ReceiverOptions;
  private readonly log: (line: string) => void;

  private socket?: Socket;
  private reader = new FrameReader();
  private backoff: number;
  private closing = false;
  /**
   * Set when a collector's `hello` did not agree, and never cleared.
   *
   * Refusing has to be the *last* thing this receiver does with that peer.
   * `hello` and the first `state` are written back to back, so they usually
   * arrive in one segment and come out of the reader as one batch — and
   * handling the rest of that batch after the refusal would let a collector on
   * the wrong chain seat a tip anyway, which is the exact thing the check
   * exists to prevent.
   *
   * **Nothing requires `hello` to arrive at all**, so a peer that sends only
   * `state` is never checked against this box's chain or price. Accepted
   * (design.md §B PP2-13): the link's authentication is ssh's, the collector
   * listens on loopback behind a reverse forward, and anything that can open
   * this socket can already send a well-formed `hello` first. A handshake
   * requirement would be a guard against a peer that is already inside, which
   * is where the real control is and where it should stay.
   */
  private refused = false;
  private retry?: NodeJS.Timeout;
  private staleTimer?: NodeJS.Timeout;

  private state?: DecodedState;
  /** The agreed `hello`, kept because it is the chain's whole identity. */
  private hello?: Hello;
  /** Where the tip sits on Cardano, when the collector said. */
  private tipRef?: string;
  private lastSeq = -1;
  private lastTickAt = 0;

  /**
   * Offset from this host's clock to the chain's.
   *
   * The chain's clock advances every Cardano block, roughly every twenty
   * seconds, and pushing it that often would dominate a link whose whole point
   * is to stay quiet. Each tick re-derives this, so there is no accumulating
   * drift, and the validator's 120 s validity window is twelve times the
   * margin a ten-second tick needs.
   */
  private clockOffset = 0;

  private readonly pending = new Map<string, Pending>();

  /**
   * Prepay asks waiting on an answer, by frame id.
   *
   * Separate from `pending`, which is solutions: a solution is a block and is
   * remembered by the collector for idempotency, while an ask is a question
   * worth nothing once it is stale. So these are simply dropped when the link
   * goes — the gate treats a failed lookup as unknown and asks again on the
   * miner's next reconnect, which is the behaviour that already existed for a
   * sick Ogmios.
   */
  private readonly asking = new Map<
    string,
    {
      resolve: (reading: PrepayReading) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  /** Blocks for readers. Ascending by height, bounded by `cacheBlocks`. */
  private blocks: BlockRow[] = [];
  private blockSummary: Summary = NO_SUMMARY;
  /** The backfill request outstanding, if any. */
  private backfill?: string;
  /**
   * Set when the collector's log could not reach back as far as was asked.
   *
   * Which is a normal state — a log started on a running chain does not have
   * the chain's early history — and the reason this is remembered rather than
   * retried: without it, every block would provoke a request for rows that
   * will never exist. Cleared on a new connection, because a collector that
   * restarted may have been replayed since.
   */
  private starved = false;

  constructor(options: ReceiverOptions) {
    this.o = { ...DEFAULTS, ...options };
    this.log = options.log ?? (() => undefined);
    this.backoff = this.o.minBackoffMs;
  }

  get connected(): boolean {
    return this.socket !== undefined && !this.socket.destroyed;
  }

  /**
   * Everything this box has been told, for a reader rather than a miner.
   *
   * The receiver is the only thing on the public box that knows any of it, and
   * `../api/server.ts` serves it over HTTP. Read-only by construction: this is
   * a copy of what the collector said, and it carries no authority — the same
   * footing as the jobs handed to miners.
   *
   * `stale` is the receiver's own staleness guard, so a reader sees the link's
   * health rather than a tip with no date on it. Nothing here is computed from
   * the chain's rules; the difficulty a figure implies is the consumer's to
   * derive, from `node/src/what/`, which is the only copy of that law.
   */
  get facts(): LinkFacts {
    const quiet = this.lastTickAt === 0 ? Infinity : Date.now() - this.lastTickAt;
    return {
      ...(this.hello ? { hello: this.hello } : {}),
      ...(this.state ? { state: this.state } : {}),
      ...(this.tipRef ? { ref: this.tipRef } : {}),
      ...(this.lastTickAt === 0 ? {} : { chainTime: this.chainClock() }),
      lastTickAt: this.lastTickAt,
      connected: this.connected,
      stale: quiet > this.o.staleAfterMs,
    };
  }

  /** The chain's clock as this box best understands it. */
  private chainClock(): number {
    return Date.now() + this.clockOffset;
  }

  /**
   * What the Stratum server calls when a share meets the block target.
   *
   * Not awaited, matching the single-process node: the share path must not
   * block on a network round trip, and the outcome arrives as a `result`.
   */
  onBlock = async (
    found: GradedShare,
    job: Job,
    miner: string,
    authoriser?: string,
  ): Promise<void> => {
    const frame: Solution = {
      t: "solution",
      id: randomUUID(),
      height: job.height,
      header: toHex(found.header),
      coinbase: toHex(found.coinbase),
      hash: toHex(found.hash),
      miner,
      ...(authoriser ? { authoriser } : {}),
    };
    this.pending.set(frame.id, {
      frame,
      height: job.height,
      miner,
      ...(authoriser ? { authoriser } : {}),
    });
    if (!this.send(frame)) {
      this.log(`block ${job.height} found while the link was down; queued for reconnect`);
    }
  };

  connect(): void {
    this.closing = false;
    this.openSocket();
    // Scaled to the threshold rather than fixed, so a short `staleAfterMs` is
    // actually honoured. A fixed five-second sweep would let a one-second
    // threshold overrun by five, which is the opposite of what setting it low
    // was for. Capped at five seconds so the default 60 s costs twelve wakeups
    // a minute and no more.
    const every = Math.max(250, Math.min(5_000, Math.floor(this.o.staleAfterMs / 2)));
    this.staleTimer ??= setInterval(() => this.checkStale(), every);
  }

  private openSocket(): void {
    const socket = createConnection({ port: this.o.port, host: this.o.host });
    this.socket = socket;
    this.reader = new FrameReader();
    // `seq` orders frames within one link and nothing wider: a collector that
    // restarts counts again from one. Carrying a high-water mark across a
    // reconnect makes every frame from the new collector look stale, and the
    // staleness guard cannot rescue it — `tick` refreshes `lastTickAt`
    // whatever its seq, so the quiet spell that resets this never comes. The
    // symptom is an edge pinned to one height for as long as the process
    // lives, serving jobs the collector refuses as stale, with nothing in
    // either log to say so. Reset it with the reader, which is the same
    // per-connection state for the same reason.
    this.lastSeq = -1;
    // Per-connection, like the reader and the seq: a request sent to the old
    // collector will never be answered, and a log that fell short before may
    // have been rebuilt since.
    this.backfill = undefined;
    this.starved = false;
    // Same reasoning, and the gate depends on it: an ask sent to the old
    // collector will never be answered, and leaving the promise hanging until
    // its timeout would hold a lookup slot against the cap for 45 s. Rejecting
    // makes the gate forget the address, so the miner's next reconnect asks
    // the new collector instead of waiting out the old one.
    this.failAsks("the link to the collector was replaced");
    socket.setNoDelay(true);
    socket.setEncoding("utf8");

    socket.on("connect", () => {
      this.backoff = this.o.minBackoffMs;
      this.log(`tiplink connected to ${this.o.host}:${this.o.port}`);
      // Anything found while the link was down is resent. The collector
      // answers a repeated id from memory rather than submitting twice, so a
      // resend is safe and losing the block is not.
      for (const { frame, height } of this.pending.values()) {
        this.log(`resending solution for height ${height}`);
        this.send(frame);
      }
    });

    socket.on("data", (chunk: string) => {
      let frames: Frame[];
      try {
        frames = this.reader.push(chunk);
      } catch (err) {
        this.log(`dropping the link: ${(err as Error).message}`);
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        // A refusal ends the batch, not just the frame that caused it.
        if (this.refused || this.closing) break;
        this.handle(frame);
      }
    });

    socket.on("error", (err) => this.log(`tiplink error: ${err.message}`));
    socket.on("close", () => {
      if (this.socket === socket) this.socket = undefined;
      // Here rather than only on the next `openSocket`, because the gap
      // between them is the reconnect backoff and nothing is coming over a
      // closed socket. Waiting out `PREPAY_ASK_TIMEOUT_MS` instead would hold
      // a lookup slot against the cap for 45 s and leave the miner it belongs
      // to refused for all of it, when the honest answer — ask again — is
      // available immediately.
      this.failAsks("the link to the collector closed");
      if (this.closing) return;
      // Miners are not dropped here. The staleness guard decides that, which
      // gives a blip the chance to reconnect before every Bitaxe is sent to
      // its fallback pool.
      this.retry = setTimeout(() => this.openSocket(), this.backoff);
      this.log(`tiplink closed; retrying in ${this.backoff}ms`);
      this.backoff = Math.min(this.backoff * 2, this.o.maxBackoffMs);
    });
  }

  private send(frame: Frame): boolean {
    if (!this.socket || this.socket.destroyed || this.socket.connecting) return false;
    this.socket.write(encodeFrame(frame));
    return true;
  }

  private handle(frame: Frame): void {
    // Belt and braces for any path that reaches here outside the read loop.
    if (this.refused) return;
    switch (frame.t) {
      case "hello":
        this.onHello(frame);
        return;
      case "state": {
        // Ordered by seq, never by height: a rollback moves height backwards,
        // and treating that as stale would pin the server to a tip the chain
        // has abandoned.
        if (frame.seq <= this.lastSeq) {
          // Never silently. Discarding state is how an edge goes blind, and
          // the once it happened for real neither side's log said a word.
          this.log(`ignoring state seq ${frame.seq}, already at ${this.lastSeq}`);
          return;
        }
        this.lastSeq = frame.seq;
        try {
          this.state = decodeState(frame);
          this.tipRef = frame.ref;
        } catch (err) {
          this.log(`bad state frame: ${(err as Error).message}`);
          return;
        }
        this.log(`tip ${this.state.height} (${frame.hash.slice(0, 16)}…)`);
        this.applyState();
        // After the miners are served, never before: filling a reader's cache
        // must not come between a new tip and the jobs built on it.
        this.askForBlocks();
        return;
      }
      case "tick": {
        if (frame.seq > this.lastSeq) this.lastSeq = frame.seq;
        this.lastTickAt = Date.now();
        this.clockOffset = frame.clock - Date.now();
        // Re-push with the freshened clock. Free: `setTip` only broadcasts to
        // miners when the height or hash moved, and the server's own refresh
        // timer is what re-issues jobs for the loosening target.
        this.applyState();
        return;
      }
      case "result":
        this.onResult(frame);
        return;
      case "block":
        this.keep([frame.row], frame.summary);
        return;
      case "blocks":
        this.onBlocks(frame);
        return;
      case "prepay-holdings": {
        // The frame's `payout` is **not** compared with the one this `id` was
        // asked about, and that is accepted (design.md §B PP2-12). The `id`
        // is this side's own, generated per ask and deleted on arrival, so a
        // collector answering the wrong payout under the right id is a
        // collector that has gone wrong — and it is the box holding the key,
        // which the edge trusts by construction. What the mismatch could cost
        // is one miner admitted or refused on another's balance, decided again
        // authoritatively per block. Checking it would be two lines and is
        // worth doing if the protocol ever grows a second asker.
        const waiting = this.asking.get(frame.id);
        if (!waiting) return;
        this.asking.delete(frame.id);
        clearTimeout(waiting.timer);
        try {
          waiting.resolve({
            holdings: frame.utxos.map((u) => BigInt(u)),
            prepay: frame.prepay,
          });
        } catch (err) {
          waiting.reject(new Error(`bad prepay-holdings frame: ${(err as Error).message}`));
        }
        return;
      }
      default:
        this.log(`ignoring a ${frame.t} frame from the collector`);
    }
  }

  /**
   * Keep rows a reader might want, reconciling them with what is held.
   *
   * The rules are the block log's, one layer out and in memory: the same block
   * twice is ignored, a *different* block at a height already held is a
   * rollback and drops everything above it, and a gap is kept rather than
   * papered over — the collector's `summary` is what says whether the history
   * is whole, and this box must not improve on that answer.
   *
   * Every row is checked on arrival. These came over a network from a box this
   * one cannot audit, and a malformed row would become a wrong figure on a
   * page rather than a visible error.
   */
  private keep(rows: BlockRow[], summary?: Summary): void {
    if (this.o.cacheBlocks <= 0) return;
    if (summary) this.blockSummary = summary;

    for (const row of rows) {
      if (!isRow(row)) {
        this.log("dropping a malformed block row from the collector");
        continue;
      }
      const newest = this.blocks.at(-1);
      if (newest && row.height <= newest.height) {
        const held = this.blocks.find((r) => r.height === row.height);
        if (held && held.hash === row.hash) continue;
        this.blocks = this.blocks.filter((r) => r.height < row.height);
        this.log(`block ${row.height} replaced an earlier one: a rollback`);
      }
      this.blocks.push(row);
    }

    if (this.blocks.length > this.o.cacheBlocks) {
      this.blocks = this.blocks.slice(-this.o.cacheBlocks);
    }
  }

  private onBlocks(frame: Blocks): void {
    // An answer to a request this box has forgotten — a reconnect happened
    // between the two — is not evidence about anything current.
    if (frame.id !== this.backfill) return;
    this.backfill = undefined;
    this.keep(frame.rows, frame.summary);

    if (frame.rows.length === 0) {
      // The collector's log does not reach what was asked for. Asking again
      // would be a loop, so stop until the next connection.
      this.starved = true;
      return;
    }
    if (frame.more) this.askForBlocks();
  }

  /**
   * Ask for the blocks this box is missing, if it is missing any.
   *
   * Driven by `state`, so at most one request per block rather than per tick.
   * From where the cache ends when it has something, from a window behind the
   * tip when it is empty — a fresh edge wants recent history, not the whole
   * chain.
   */
  private askForBlocks(): void {
    if (this.o.cacheBlocks <= 0 || this.starved) return;
    if (this.backfill !== undefined) return;
    const height = this.state?.height;
    if (height === undefined) return;

    const newest = this.blocks.at(-1)?.height;
    if (newest !== undefined && newest >= height) return;

    const from = newest === undefined ? Math.max(0, height - this.o.cacheBlocks + 1) : newest + 1;
    const id = randomUUID();
    this.backfill = id;
    if (!this.send({ t: "backfill", id, from })) this.backfill = undefined;
  }

  /** Blocks for a reader, and the collector's account of its own log. */
  get blockCache(): BlockCache {
    return {
      rows: [...this.blocks],
      summary: this.blockSummary,
      filling: this.backfill !== undefined,
    };
  }

  /**
   * Refuse a collector serving a different chain.
   *
   * A Preview collector feeding a box configured for mainnet would hand every
   * miner well-formed jobs for a chain that cannot pay them, and nothing
   * downstream would notice: the shares would grade and every block would be
   * refused. So this is fatal and loud rather than a warning.
   */
  private onHello(hello: Hello): void {
    const problems: string[] = [];
    if (hello.v !== PROTOCOL_VERSION) {
      problems.push(`protocol v${hello.v}, expected v${PROTOCOL_VERSION}`);
    }
    if (hello.network !== this.o.network) {
      problems.push(`network ${hello.network}, expected ${this.o.network}`);
    }
    if (hello.policy !== this.o.policy) {
      problems.push(`policy ${hello.policy.slice(0, 16)}…, expected ${this.o.policy.slice(0, 16)}…`);
    }
    // A price the two halves do not agree on is worse than either value: this
    // box would publish one address and the collector would draw on another,
    // so the miner's ada sits somewhere nobody reads and the refusal they see
    // names a figure that is not the one in force.
    //
    // **Absent and zero are the same price**, and normalising here is what makes
    // that true on the wire. A free endpoint says so by omitting the flag, while
    // a collector names every link's price explicitly and a free one is `0`, so
    // without this the two correct spellings of "free" refuse each other — which
    // is exactly what the Preview free edge did on 2026-11-10. An absent field
    // also means a collector older than `prepayPrice`, and free is the only
    // thing such a collector can have been doing.
    const theirs = hello.prepayPrice === undefined ? 0n : BigInt(hello.prepayPrice);
    const ours = this.o.prepayPrice ?? 0n;
    if (theirs !== ours) {
      const said = (price: bigint) => (price === 0n ? "free" : `${price} lovelace a block`);
      problems.push(
        `prepay price ${said(theirs)}, expected ${said(ours)}` +
          ` — the two halves must publish the same figure or miners fund the wrong address`,
      );
    }
    if (problems.length > 0) {
      this.refused = true;
      this.log(`REFUSING collector: ${problems.join("; ")}`);
      this.o.server.clearTip("the collector serves a different chain");
      this.closing = true;
      this.socket?.destroy();
      return;
    }
    this.hello = hello;
    this.log(`collector agrees: ${hello.network}, ${hello.mode} mode`);
    if (this.o.prepayPrice !== undefined) {
      this.log(
        `  prepay ${(Number(this.o.prepayPrice) / 1e6).toFixed(6)} ADA a block,` +
          ` agreed by both halves, miners must be funded`,
      );
    }
  }

  /**
   * Ask the collector what is in one miner's prepay.
   *
   * This is the receiver's half of `PrepaySource`: the gate on this box holds
   * the policy and does the arithmetic, and the only thing it cannot do is
   * read a chain. Rejects rather than answering zero when the link is down or
   * slow — an empty balance and an unanswerable question are different facts,
   * and the gate caches the first while forgetting the second.
   */
  /** Reject every outstanding ask, so no gate waits on a dead link. */
  private failAsks(why: string): void {
    for (const [id, waiting] of this.asking) {
      clearTimeout(waiting.timer);
      this.asking.delete(id);
      waiting.reject(new Error(why));
    }
  }

  async read(payout: Core.Address, authoriser?: string): Promise<PrepayReading> {
    const id = randomUUID();
    return await new Promise<PrepayReading>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.asking.delete(id);
        reject(new Error("the collector did not answer a prepay-ask in time"));
      }, PREPAY_ASK_TIMEOUT_MS);
      this.asking.set(id, { resolve, reject, timer });
      if (
        !this.send({
          t: "prepay-ask",
          id,
          payout: payout.toBech32(),
          ...(authoriser ? { authoriser } : {}),
        })
      ) {
        this.asking.delete(id);
        clearTimeout(timer);
        reject(new Error("no link to the collector"));
      }
    });
  }

  private onResult(result: Result): void {
    const pending = this.pending.get(result.id);
    this.pending.delete(result.id);

    if (!pending) {
      // `connect` uses a fixed id to refuse a second receiver.
      if (result.id === "connect") this.log(`collector refused the link: ${result.detail ?? ""}`);
      return;
    }

    if (result.ok) {
      this.log(`block ${pending.height} CONFIRMED${result.txid ? `: ${result.txid}` : ""}`);
      // Shares are credited only once the reward is on chain. A block that
      // never confirmed paid nobody, and crediting it anyway would leave the
      // pool owing WHAT it does not hold.
      this.o.ledger?.settle(blockReward(pending.height));
      return;
    }
    this.log(
      `block ${pending.height} not accepted (${result.reason ?? "unknown"})` +
        `${result.detail ? `: ${result.detail}` : ""}`,
    );

    // A prepaid endpoint learns an address has run dry from the draw that
    // failed, which is the most authoritative source there is and arrives on a
    // frame that already existed. Refusing here rather than waiting for the
    // gate's own TTL means the miner's next reconnect is turned away with the
    // price named, instead of their hashing more blocks nobody will submit.
    //
    // It is a refusal and expires like one: the fix is for them to send ada,
    // and nothing on this box would hear about that.
    if (result.reason === "unfunded" && this.o.gate) {
      try {
        this.o.gate.refuse(Core.Address.fromBech32(pending.miner.trim()), pending.authoriser);
        this.log(`  ${pending.miner.slice(0, 20)}… refused until their prepay is topped up`);
      } catch {
        // `pending.miner` came off this box's own Stratum username and was
        // parsed once already. If it will not parse now there is nothing to
        // refuse and nothing to say.
      }
    }
  }

  /** Hand the server the current state against the current clock. */
  private applyState(): void {
    if (!this.state) return;
    const difficulty = difficultyOf(this.state.baseTarget);
    // The PPLNS window is sized against the chain's own difficulty, so it has
    // to follow it: WHAT's rule moves the base target every block.
    this.o.ledger?.setBlockDifficulty(difficulty);
    this.o.server.setBlockDifficulty(difficulty);

    const tip: Tip = {
      height: this.state.height,
      hash: this.state.hash,
      time: this.state.time,
      baseTarget: this.state.baseTarget,
      clock: this.chainClock(),
    };
    this.o.server.setTip(tip);
  }

  private checkStale(): void {
    if (this.lastTickAt === 0) return;
    const quiet = Date.now() - this.lastTickAt;
    if (quiet > this.o.staleAfterMs) {
      this.o.server.clearTip(`no tiplink tick for ${Math.round(quiet / 1000)}s`);
      // Reset so the guard fires once per outage rather than every check.
      this.lastTickAt = 0;
      this.state = undefined;
      this.tipRef = undefined;
      this.lastSeq = -1;
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.retry) clearTimeout(this.retry);
    if (this.staleTimer) clearInterval(this.staleTimer);
    // Every outstanding ask carries a 45 s timer, and a timer is a reason the
    // event loop stays alive: a shutdown that left them running would hang for
    // as long as the longest one, which in a test run is the whole file.
    this.failAsks("the receiver is shutting down");
    this.socket?.destroy();
  }
}
