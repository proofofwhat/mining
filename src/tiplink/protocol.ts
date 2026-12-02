/**
 * Tiplink: the wire between a collector and a receiver.
 *
 * The node that mines WHAT is two halves joined by a narrow seam. One half
 * talks to Cardano — Ogmios, the wallet, the tip, the block transaction. The
 * other serves miners. `main.ts` runs both in one process; the tiplink is the
 * same seam cut open so the halves can sit on different machines, with the
 * chain-facing half private and the miner-facing half public.
 *
 * What crosses it is small. The Stratum server consumes exactly five scalars
 * (`Tip` in `../stratum/job.ts`) and returns found blocks. Everything else —
 * the UTxO queries, the datum decoding, the coin selection — stays on the
 * collector's side of the seam, which is the point: the public box never reads
 * the chain and never holds a key.
 *
 * ## Direction
 *
 * The **collector listens** and the **receiver dials**. That looks backwards —
 * the private box accepting a connection from the public one — and it is not,
 * because the transport is an ssh reverse forward:
 *
 *     collector box:  ssh -R 9000:127.0.0.1:9000 edge   # outbound only
 *     edge box:       receiver connects to 127.0.0.1:9000
 *
 * The ssh session runs *outbound from the collector*, so the chain-facing box
 * needs no inbound rule and need not be reachable at all. ssh's remote bind is
 * single-occupancy, so a second collector fails with "remote port forwarding
 * failed" — which is how exclusivity is enforced. Two collectors against one
 * receiver would both own `attempted` and both spend ada racing for the same
 * height.
 *
 * Authentication is the ssh key's. Nothing here re-does it, and the receiver
 * should bind `127.0.0.1` so only the tunnel can reach it.
 *
 * ## Framing
 *
 * Newline-delimited JSON. `node:net` on both sides and no dependency, which is
 * the same reason `../chain/ogmios.ts` uses the global `WebSocket`. One object
 * per line, UTF-8, discriminated on `t`.
 *
 * Two types do not survive JSON: `bigint` (the base target) travels as a
 * decimal string, and `Uint8Array` (hashes, headers, coinbases) as hex.
 */

import type { BlockRow, Summary } from "../blocks/row.js";
import { fromHex, toHex } from "../what/hash.js";

/**
 * Bumped when a change would make an old peer **misread** a frame.
 *
 * Not for additions. The receiver refuses a `hello` whose version is not
 * exactly this, so bumping it on a new frame type or a new optional field
 * would break every pair that is not upgraded in the same breath — the flag
 * day that `decodeFrame` ignoring unknown types exists to avoid. `block`,
 * `blocks` and `backfill` were added under v1 for exactly that reason: an old
 * peer drops them and keeps mining.
 */
export const PROTOCOL_VERSION = 1;

/** Default port for the tunnelled link. Loopback on both ends. */
export const DEFAULT_TIPLINK_PORT = 9000;

/**
 * Longest line either side will buffer before hanging up.
 *
 * A peer that never sends a newline would otherwise grow the buffer without
 * limit. The largest legitimate frame is a `solution`, which is bounded by the
 * coinbase: a 128-byte address gives roughly 600 bytes of hex. 64 KiB is three
 * orders of magnitude of headroom and still refuses a runaway.
 */
export const MAX_FRAME_BYTES = 64 * 1024;

/** Why a solution was not turned into a confirmed block. */
export type ResultReason =
  /** The chain moved under it; the height is no longer open. */
  | "stale"
  /** A solution for this height was already accepted from someone. */
  | "duplicate"
  /** Re-verification failed: the hash, the header or the target did not hold. */
  | "invalid"
  /** The coinbase commits an address with nothing to fund the block. */
  | "unfunded"
  /** Built and sent, but never confirmed. */
  | "failed"
  /**
   * The node refused it because a pending transaction already spends the tip,
   * while the chain has not moved. The height is not reopened: no solution can
   * land until that transaction does, expires, or loses to another.
   */
  | "contested";

/**
 * First frame on every connection, sent by the collector.
 *
 * The receiver must compare `network` and `policy` with its own configuration
 * and hang up on a mismatch. A collector on Preview feeding a box configured
 * for mainnet would have every miner working a chain that cannot pay them, and
 * nothing downstream would notice: the jobs would be well-formed, the shares
 * would grade, and every block would be refused. Fail closed and say why.
 */
export interface Hello {
  t: "hello";
  v: number;
  network: string;
  /** Validator script hash: the minting policy id and the tip's address. */
  policy: string;
  scriptAddress: string;
  /** `solo` or `pool`, so the receiver can refuse to serve the wrong one. */
  mode: string;
  /**
   * The agreed ada fee per block, in lovelace, as a decimal string. Absent
   * when this endpoint charges none, which is configuration 5.
   *
   * Propagated rather than configured twice. The price has to be the
   * collector's setting — it is a parameter of the prepay validator, so the
   * address is its hash and nothing else can derive or draw on it — but the
   * edge needs the number to apply the policy and to name it in a refusal. Two
   * flags would let a typo on the public box publish a price the private one
   * will not honour, and every miner who derived from it would fund an address
   * nobody reads, then be turned away by a message quoting the wrong figure.
   * Silent on both sides, which is the worst way for it to be wrong.
   *
   * Optional, so a `hello` from a collector that predates this still decodes.
   */
  prepayPrice?: string;
  /**
   * The endpoint address that draws, bech32: the prepay agreement's `spender`.
   *
   * Propagated for the same reason as the price, and it completes the set. A
   * prepay address is the hash of five facts — chain, payout, authoriser,
   * endpoint, price — and the edge held four of them: the chain from
   * `--policy`, the payout and authoriser from the miner's own username, the
   * price from the field above. Without the endpoint it could not derive the
   * address at all, so a refusal could only quote one the collector had
   * already read back. That made the address conditional on a chain read
   * succeeding: absent on the first refusal, and absent forever if the read
   * kept failing, because a failed lookup is deliberately forgotten rather
   * than cached.
   *
   * **The rejection string is the only channel that reaches a rig.** A miner
   * running stock firmware sees that line and nothing else — not the edge's
   * log, not the collector's — so an address that is merely usually there is a
   * miner who cannot pay. Deriving it at the gate makes it unconditional:
   * `derivePrepay` is pure, the validator is in the committed blueprint lock,
   * and nothing about naming where to send ada needs the chain.
   *
   * Like the price, it is the collector's to state. The endpoint address is
   * the one the key signs with, so a flag on the edge would be a second copy
   * that could disagree with the only one that matters.
   *
   * Optional, so a `hello` from a collector that predates this still decodes;
   * a gate that never receives it falls back to naming an address only once a
   * read has returned one.
   */
  prepayEndpoint?: string;
}

/**
 * Chain state. Sent only when it changes — which is when a WHAT block lands.
 *
 * Four of the Stratum server's five `Tip` fields are here. The fifth, `clock`,
 * is deliberately absent: see `Tick`.
 */
export interface State {
  t: "state";
  seq: number;
  height: number;
  /** SHA-256d of the tip header, internal order, hex. */
  hash: string;
  /** Cardano-attested time of the tip block, POSIX ms. */
  time: number;
  /** Base target from the tip datum, decimal string. */
  baseTarget: string;
  /**
   * Where the tip sits on Cardano, as `txid#index`. Optional and ignored by
   * the Stratum path.
   *
   * Nothing in mining needs it: the five scalars above are the whole of what a
   * job is built from. It is here for readers — the transaction that carried
   * this block is what an explorer link points at, and what anyone checking
   * the chain for themselves starts from. A collector that does not send it
   * costs the reader a link and costs a miner nothing.
   */
  ref?: string;
}

/**
 * Heartbeat, and the clock.
 *
 * `clock` is the validator's clock — the time of the latest Cardano block the
 * collector has seen — and it advances every ~20 s whether or not a WHAT block
 * lands. Pushing a `state` that often would cost a message every Cardano block
 * forever and dominate the link, so the receiver extrapolates instead: it keeps
 * `clock - receivedAt` as an offset and reads `Date.now() + offset` in between.
 *
 * That is safe because of where the two clocks are used. The extrapolated one
 * only picks share targets, and the validator's validity interval carries a
 * 120 s window (`MAX_VALIDITY_SPAN`), so a tick every 10 s leaves twelve times
 * the margin needed. Anything that reaches the chain is built on the collector
 * side from the real tip slot, where the host clock never enters.
 *
 * It is also the liveness signal. Silence is otherwise ambiguous — nothing
 * changed, or the link died — and the receiver's staleness guard keys off the
 * last tick rather than the last state.
 */
export interface Tick {
  t: "tick";
  seq: number;
  /** Latest Cardano block time the collector has seen, POSIX ms. */
  clock: number;
  /** The slot that time came from, for logging and diagnosis. */
  slot: number;
}

/** The outcome of a `Solution`, matched by `id`. */
export interface Result {
  t: "result";
  id: string;
  ok: boolean;
  /** Set when `ok`: the Cardano transaction that carried the block. */
  txid?: string;
  reason?: ResultReason;
  /** Human-readable detail for the log. Never parsed. */
  detail?: string;
}

/**
 * A share that met the block target, sent up for submission.
 *
 * `id` is an idempotency key. A link that drops between sending this and
 * reading the `Result` leaves the receiver unsure whether the block landed, and
 * the safe move is to resend — so the collector remembers recent ids and
 * replies with the original outcome instead of submitting twice.
 *
 * The collector re-verifies all of it before spending a lovelace. The public
 * box is the one most likely to be compromised, and its grading must never be
 * what authorises a transaction the private box pays for.
 */
export interface Solution {
  t: "solution";
  id: string;
  height: number;
  /** The 80-byte block header, hex. */
  header: string;
  /** The coinbase the header's merkle root commits, hex. */
  coinbase: string;
  /** SHA-256d of the header, hex. Re-derived by the collector regardless. */
  hash: string;
  /** Who found it, for the log. Carries no authority. */
  miner: string;
  /**
   * The authoriser the finder named in their username, if any.
   *
   * **This one does have an effect**, unlike `miner`, and the bound is worth
   * stating. The collector takes the payout from the **coinbase** (PP2-09), so
   * every instance it can derive belongs to the address the block pays. This
   * field only chooses *which of that miner's own* prepay addresses is drawn
   * on. An edge that misstates it therefore moves the price between agreements
   * belonging to one miner — who is paid their reward either way, because
   * `Submit(2)` requires the reward to reach the payout the instance names.
   *
   * It cannot reach a stranger's balance: a prepay at (this payout, some other
   * authoriser) is an address only this payout's miner would ever fund.
   *
   * Absent means the default authoriser, which is the arrangement that needs no
   * fifth parameter at all.
   */
  authoriser?: string;
}

/**
 * One WHAT block, recorded.
 *
 * Separate from `State` and not part of it, for the reason the materiality
 * rule exists: `state` is the five scalars a job is built from, it is compared
 * field by field, and anything added to it would be compared too. This is for
 * readers — who the block paid, and the header and coinbase a reader needs to
 * redo the validator's own check — and it arrives when a block lands rather
 * than when mining needs something.
 *
 * `summary` rides along because the edge holds no history: it keeps a window
 * of rows, so the figures that need every block since genesis have to be
 * computed where every block is, which is the collector. One frame per ten
 * minutes, so carrying it costs nothing.
 */
export interface Block {
  t: "block";
  seq: number;
  row: BlockRow;
  summary: Summary;
}

/**
 * Ask for the blocks a reader is missing.
 *
 * Sent by the receiver on every connection. The edge's cache is in memory and
 * dies with the process, which is deliberate — a redeployed edge is supposed
 * to be cheap — so it refills from the collector, which keeps the log on disk.
 * `from` is the lowest height wanted; the answer may be short of it, because
 * the collector's own log may not reach that far.
 */
export interface Backfill {
  t: "backfill";
  id: string;
  from: number;
  limit?: number;
}

/**
 * An answer to `backfill`, in ascending height.
 *
 * Chunked: `MAX_FRAME_BYTES` is 64 KiB and a row with a header and coinbase in
 * it runs to roughly 800 bytes, so a whole chain's history cannot be one
 * frame. `more` says there is further to go, and the receiver asks again from
 * where this left off.
 */
export interface Blocks {
  t: "blocks";
  id: string;
  rows: BlockRow[];
  more: boolean;
  summary: Summary;
}

/** Rows per `blocks` frame. Keeps a frame to about a quarter of the cap. */
export const BACKFILL_CHUNK = 20;

/**
 * What is in one miner's prepay? Asked by the gate, which cannot read a chain.
 *
 * The only question configuration 2 needs to cross the seam. Everything else
 * prepay does is already on the right side of it: the collector derives the
 * address and builds the draw from the coinbase the `solution` frame carries,
 * and needs nothing from the edge to do either.
 *
 * Carries no price. The collector derives the address from its own setting, so
 * an edge cannot name a cheaper agreement and have the collector honour it —
 * and could not anyway, since each price is a different address and the only
 * funded one is the agreed one.
 */
export interface PrepayAsk {
  t: "prepay-ask";
  id: string;
  /** The miner's payout address, bech32, exactly as their username gave it. */
  payout: string;
  /**
   * The credential allowed to reclaim, as 56 hex characters, when the miner
   * named one after a `+` in their username.
   *
   * The fifth parameter of their agreement, and the reason this field exists:
   * an endpoint derived a prepay from four facts and had no way to learn this
   * one, so a miner who nominated an authoriser funded an address no endpoint
   * ever read (design.md §B PP2-01).
   *
   * Absent means the payout address's own credential, which is the default and
   * what every miner who does not care about it gets. **It grants nothing** —
   * `Submit` never reads the authoriser, so the most a wrong value can do is
   * point this miner's own balance read at a different address, which refuses
   * them and nobody else.
   */
  authoriser?: string;
}

/**
 * The answer: lovelace per UTxO at that prepay, largest first.
 *
 * Facts, not a verdict. Whether this funds a block, how many blocks it funds
 * and what is stranded are arithmetic over this list and the price, and they
 * are done on the edge — a `funded: true` on the wire would be a copy of
 * `canFundFromHoldings` that nothing checks, which is the same reason the read
 * API serves inputs and never a derived figure.
 *
 * `bigint` does not survive JSON, so each is a decimal string.
 *
 * Truncated at `HOLDINGS_CAP`, and that is safe because the list descends: a
 * tail of small UTxOs can only reduce a count of blocks funded, never change
 * whether one block can be funded at all, since `prepay.ak` refuses two prepay
 * inputs in one transaction and so the largest alone decides admission.
 */
export interface PrepayHoldings {
  t: "prepay-holdings";
  id: string;
  payout: string;
  /**
   * The prepay address the holdings were read at, bech32.
   *
   * Free: the collector had to derive it to do the read. It is here because the
   * edge cannot derive it — no endpoint address, no validator — and it is the
   * edge that has to tell a refused miner where to send ada. One derivation,
   * one answer, and no second place for an address to come from.
   */
  prepay: string;
  utxos: string[];
  /** Set when the list was cut, so a count can say it is a floor. */
  truncated?: boolean;
}

/** UTxO amounts per `prepay-holdings` frame. */
export const HOLDINGS_CAP = 200;

/**
 * Pay the pool's share ledger out.
 *
 * Reserved, and the reason pool mode needs no second channel: `distribute`
 * holds the ledger lock today, so paying out means stopping the server. As a
 * frame it becomes a handoff instead — the ledger assembles a batch and the
 * collector, which has the wallet, signs it.
 */
export interface Payout {
  t: "payout";
  id: string;
  /** Address to amount in indivisible units, as a decimal string. */
  entries: Array<{ address: string; amount: string }>;
}

/** Collector to receiver. */
export type DownFrame = Hello | State | Tick | Result | Block | Blocks | PrepayHoldings;

/** Receiver to collector. */
export type UpFrame = Solution | Payout | Backfill | PrepayAsk;

export type Frame = DownFrame | UpFrame;

/** Serialise one frame, newline included. */
export function encodeFrame(frame: Frame): string {
  return JSON.stringify(frame) + "\n";
}

/**
 * Parse one line into a frame.
 *
 * Throws on anything **malformed** — not JSON, not an object, no `t` at all.
 * Both ends treat that as a reason to hang up: the peer is either broken or
 * not a tiplink, and guessing at a half-understood chain state is worse than
 * reconnecting.
 *
 * A frame whose `t` is well-formed but unknown returns `undefined` instead,
 * and the reader drops it. That is the difference between a broken peer and a
 * *newer* one, and conflating them is a flag-day: adding any frame type would
 * otherwise mean a new collector killing an old receiver's link, with both
 * halves having to be upgraded in the same breath. An unknown frame carries
 * nothing this build acts on, so ignoring it is safe — and the handlers log
 * what they ignored, so it is not silent either.
 */
export function decodeFrame(line: string): Frame | undefined {
  const value: unknown = JSON.parse(line);
  // An array passes `typeof === "object"`, so it is excluded by name. A JSON
  // array here means the peer is framing something else entirely.
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("frame is not an object");
  }
  const frame = value as { t?: unknown };
  switch (frame.t) {
    case "hello":
    case "state":
    case "tick":
    case "result":
    case "solution":
    case "payout":
    case "block":
    case "blocks":
    case "backfill":
    case "prepay-ask":
    case "prepay-holdings":
      return value as Frame;
    default:
      // A missing or non-string `t` is malformed, not merely unfamiliar: the
      // peer is not framing a tiplink at all.
      if (typeof frame.t !== "string" || frame.t === "") {
        throw new Error(`frame has no type: ${JSON.stringify(frame.t)}`);
      }
      return undefined;
  }
}

/**
 * Reassembles frames from a TCP byte stream.
 *
 * TCP delivers whatever it likes — half a line, three lines, a line split
 * across two reads — so the newline is found here rather than assumed to
 * arrive on a chunk boundary.
 */
export class FrameReader {
  private buffer = "";

  constructor(private readonly max = MAX_FRAME_BYTES) {}

  /**
   * Feed a chunk and take whatever complete frames it finished.
   *
   * Frames of an unknown type are dropped here rather than returned — see
   * `decodeFrame`. Throws if a single line exceeds the cap, which is a
   * protocol violation and not something to recover from in place.
   */
  push(chunk: string): Frame[] {
    this.buffer += chunk;
    const frames: Frame[] = [];
    for (;;) {
      const at = this.buffer.indexOf("\n");
      if (at < 0) break;
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      if (line.trim() === "") continue;
      const frame = decodeFrame(line);
      if (frame) frames.push(frame);
    }
    if (this.buffer.length > this.max) {
      throw new Error(`frame exceeds ${this.max} bytes with no newline`);
    }
    return frames;
  }
}

/** The `Tip` fields a `State` carries, decoded. */
export interface DecodedState {
  height: number;
  hash: Uint8Array;
  time: number;
  baseTarget: bigint;
}

export function decodeState(state: State): DecodedState {
  const hash = fromHex(state.hash);
  if (hash.length !== 32) throw new Error(`tip hash is ${hash.length} bytes, want 32`);
  return {
    height: state.height,
    hash,
    time: state.time,
    baseTarget: BigInt(state.baseTarget),
  };
}

/**
 * `ref` is a parameter rather than a field of `DecodedState` on purpose:
 * `DecodedState` is the Stratum server's five scalars and nothing else, and
 * the tip's output reference is for readers, not for mining. Keeping it out
 * there also keeps it out of the materiality rule below, where it would be
 * redundant — a new reference always arrives with a new height.
 */
export function encodeState(seq: number, decoded: DecodedState, ref?: string): State {
  return {
    t: "state",
    seq,
    height: decoded.height,
    hash: toHex(decoded.hash),
    time: decoded.time,
    baseTarget: decoded.baseTarget.toString(),
    ...(ref ? { ref } : {}),
  };
}

/**
 * Whether two states differ in anything the Stratum server would act on.
 *
 * This is the materiality rule, and the whole traffic saving rests on it: these
 * four fields move when a WHAT block lands, roughly every ten minutes, while
 * the clock they are read against moves every twenty seconds.
 */
export function stateChanged(a: DecodedState | undefined, b: DecodedState): boolean {
  if (!a) return true;
  if (a.height !== b.height || a.time !== b.time || a.baseTarget !== b.baseTarget) return true;
  if (a.hash.length !== b.hash.length) return true;
  return a.hash.some((byte, at) => byte !== b.hash[at]);
}
