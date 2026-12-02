/**
 * The chain-facing half of a split node.
 *
 * The collector is the only Ogmios client. It learns the tip — by following the
 * chain where it can, by polling where it cannot — decides what a receiver
 * needs to know, holds the payment key, and builds and submits the block
 * transaction. Nothing it does is reachable from the public internet: it
 * listens on loopback, and an ssh reverse forward is what carries that port to
 * the box serving miners.
 *
 * It listens rather than dials, which is the one surprising part of the design
 * and is explained in `./protocol.ts`.
 */

import { Core, type Blaze, type Wallet } from "@blaze-cardano/sdk";
import { createServer, type Server, type Socket } from "node:net";

import type { OgmiosProvider } from "../chain/ogmios.js";
import { readTip, readTipAt, type ChainTip } from "../chain/tip.js";
import type { ChainFollower, FollowedTip } from "../chain/follower.js";
import type { State } from "../chain/plutus.js";
import type { BlockLog } from "../blocks/log.js";
import { assetKey, rowForTip } from "../blocks/derive.js";
import { TOKEN_NAME } from "../what/parameters.js";
import { SubmitPipeline } from "../submit/pipeline.js";
import { submitBlock, type FoundBlock } from "../submit/block.js";
import type { PrepayFunder } from "../submit/transactions.js";
import type { Artifacts } from "../tools/blueprint.js";
import { allowedTarget } from "../what/difficulty.js";
import { fromHex, toHex } from "../what/hash.js";
import { HEADER_LENGTH, headerHash, parseHeader } from "../what/header.js";
import { meetsTarget } from "../what/target.js";
import {
  BACKFILL_CHUNK,
  DEFAULT_TIPLINK_PORT,
  FrameReader,
  PROTOCOL_VERSION,
  encodeFrame,
  encodeState,
  stateChanged,
  type DecodedState,
  type Frame,
  type Backfill,
  type Result,
  type ResultReason,
  type Solution,
  type PrepayAsk,
  HOLDINGS_CAP,
} from "./protocol.js";
import { countHoldings, type PrepayEndpoint } from "../chain/prepay.js";
import { commitmentToAddress } from "../chain/plutus.js";
import { parseCoinbase } from "../what/coinbase.js";
import { networkIdOf } from "../tools/blueprint.js";

export interface CollectorOptions {
  provider: OgmiosProvider;
  blaze: Blaze<OgmiosProvider, Wallet>;
  artifacts: Artifacts;
  network: string;
  mode: string;
  /**
   * One entry per miner-facing endpoint this collector serves.
   *
   * **A link is identified by its loopback port**, and the price belongs to the
   * link rather than to the collector. That is what lets one chain-facing half
   * serve a free endpoint and a prepaid one at once: two listeners, two ssh
   * remote binds, two edges, one key and one wallet.
   *
   * The port is the identity on purpose. The alternative — a receiver telling
   * the collector what it charges — would put the operator's economics in the
   * hands of the public box, so an edge that claimed to be free would have
   * every block funded out of this wallet. Instead the collector states the
   * price per listener, the edge states its own, and `hello` refuses *that*
   * link on a disagreement without touching the others.
   */
  links: LinkSpec[];
  /**
   * How often to read the tip from Ogmios, when there is no follower.
   *
   * The old comment here said "Loopback, so cheap". Loopback is cheap; the
   * question is not. Measured on Preview 2026-10-29, the address-filtered UTxO
   * query this makes costs **7.5 s idle and 8-30 s under mining load**, because
   * there is no index and the node walks the whole UTxO set. At this default of
   * 5 s the collector asks again four times before the first answer arrives,
   * saturating a connection that serves one request at a time — which is what
   * made block builds on a mining box take 90-145 s against a 110 s transaction
   * lifetime.
   *
   * With `follower` set this is only the audit interval. Without it, treat 5 s
   * as a devnet-only value.
   */
  pollMs?: number;
  /**
   * Follow the chain instead of searching it.
   *
   * The tip then arrives with the Cardano block that moved it — fresher than
   * any poll and costing nothing — and the caller drives `tipChanged()` from
   * the follower's own change callback. See `chain/follower.ts`.
   */
  follower?: ChainFollower<State>;
  /** Heartbeat and clock-sync interval. */
  tickMs?: number;
  /**
   * How often to re-read Cardano's clock, on its own, from the chain tip.
   *
   * Separate from `pollMs` because the two reads do not cost the same. The
   * poll's expensive half is the address-filtered UTxO query documented above
   * — seconds, and throttled to ten minutes behind a follower. `getTip()` is
   * the chain tip query and is cheap, so the clock can be kept fresh at a rate
   * the tip reading could never be asked for.
   */
  clockSyncMs?: number;
  /**
   * How stale the clock may be before the heartbeat stops.
   *
   * The heartbeat asserts a clock. Sending one that nothing is refreshing is
   * the failure this bound exists to end: see `tick()`.
   */
  clockMaxAgeMs?: number;
  /**
   * Where to record the blocks this node sees.
   *
   * Optional, and the node mines identically without it: the log is for
   * readers. Rows are derived from the **followed** block, not from a poll —
   * a poll returns the tip UTxO, and who a block paid and what work it did are
   * in the transaction that made it. So a collector with no follower records
   * nothing, and says so once rather than silently.
   */
  blocks?: BlockLog;
  log?: (line: string) => void;
}

/** One miner-facing endpoint: where its receiver dials in, and what it charges. */
export interface LinkSpec {
  /** Loopback port the ssh reverse forward publishes. The link's identity. */
  port?: number;
  /** Interface to bind. Loopback unless you know why not. */
  host?: string;
  /**
   * Charge each miner for their own block, out of a prepay they funded.
   *
   * Configuration 2. **Required and nullable**, for the reason
   * `../stratum/solo.ts` gives: the one-process form shipped with a gate built
   * and never passed, so an endpoint that meant to charge served every stranger
   * free instead, and only the submission log said so. A caller has to say
   * which configuration each link means.
   *
   * Set, and the collector derives each miner's prepay from this link's price,
   * draws the block's cost from it, and answers that edge's `prepay-ask` so the
   * gate there can refuse an unfunded rig at authorize. **Null is a price of
   * zero**: the endpoint serves for nothing and this wallet funds every block
   * anybody finds, which is configuration 5.
   */
  prepay: PrepayEndpoint | null;
}

/** A link, bound. */
interface Link {
  readonly host: string;
  readonly wanted: number;
  readonly prepay: PrepayEndpoint | null;
  server?: Server;
  /** The one receiver on this link. A second is refused; see `./protocol.ts`. */
  peer?: Socket;
  reader: FrameReader;
}

/** What this link charges, in lovelace. Zero is an endpoint serving for nothing. */
const priceOf = (link: Link): bigint => link.prepay?.price ?? 0n;

/** The port actually bound, which differs from `wanted` when that was 0. */
function boundPort(link: Link): number {
  const address = link.server?.address();
  return typeof address === "object" && address !== null ? address.port : link.wanted;
}

const DEFAULTS = {
  port: DEFAULT_TIPLINK_PORT,
  host: "127.0.0.1",
  pollMs: 5_000,
  // Ten seconds against the validator's 120 s validity window is twelve times
  // the margin the extrapolated clock needs, and it is the liveness signal, so
  // it is set by how fast a dead link should be noticed rather than by drift.
  tickMs: 10_000,
  clockSyncMs: 30_000,
  // Three clock syncs. Above the sync interval by enough that one slow answer
  // is not an outage, and far below any span in which a stale clock could
  // matter to a miner.
  clockMaxAgeMs: 90_000,
};

/**
 * How many recent solution ids to remember for idempotency.
 *
 * A receiver that loses the link mid-submission cannot know whether the block
 * landed, so the safe move is to resend — and the collector must answer from
 * memory rather than submit twice. Only one solution per height is ever
 * accepted, so this needs to span retries and reconnects, not share volume.
 */
const SOLUTION_MEMORY = 256;

export class Collector {
  private readonly o: Required<
    Omit<
      CollectorOptions,
      "provider" | "blaze" | "artifacts" | "log" | "follower" | "blocks" | "links"
    >
  > &
    Pick<CollectorOptions, "provider" | "blaze" | "artifacts" | "follower" | "blocks">;
  private readonly links: Link[];
  private readonly log: (line: string) => void;
  private readonly pipeline: SubmitPipeline;

  /**
   * Every socket the listener has accepted, including refused ones.
   *
   * `net.Server.close` waits for all of them, and a socket written to after
   * its peer hung up can sit half-dead indefinitely — so shutdown drops them
   * explicitly rather than waiting. `http.Server` has `closeAllConnections`
   * for this; `net.Server` does not.
   */
  private readonly sockets = new Set<Socket>();

  private seq = 0;
  private state?: DecodedState;
  /** Where the tip sits, `txid#index`, when the reading knew. For readers. */
  private ref?: string;
  /** Latest Cardano block time and the slot it came from. */
  private clock = 0;
  private slot = 0;
  /**
   * When `clock` was last set from a chain reading, by this host's wall clock.
   *
   * The clock is extrapolated between readings, so how old the reading was is
   * the whole of what makes the extrapolation trustworthy. Nothing but a
   * successful read may move this.
   */
  private clockAt = 0;
  /** Whether the heartbeat is currently withheld for a stale clock. */
  private clockStale = false;

  private pollTimer?: NodeJS.Timeout;
  private tickTimer?: NodeJS.Timeout;
  private clockTimer?: NodeJS.Timeout;

  /** Solution id to the outcome already reported, for idempotent resends. */
  private readonly answered = new Map<string, Result>();

  /**
   * Blocks this node submitted, by height, kept until the chain shows them.
   *
   * Only so a row can carry the work when reading it back off the transaction
   * fails. Bounded at a handful: the stream sees a submitted block within a
   * Cardano block or two, so anything older than that is never going to be
   * wanted.
   */
  private readonly submitted = new Map<number, FoundBlock>();

  /** The WHAT asset, in the follower's spelling: `policy.nameHex`. */
  private readonly whatKey: string;

  constructor(options: CollectorOptions) {
    this.o = { ...DEFAULTS, ...options } as typeof this.o;
    this.log = options.log ?? (() => undefined);
    this.pipeline = new SubmitPipeline({ log: this.log });
    this.whatKey = assetKey(options.artifacts.scriptHash, TOKEN_NAME);

    if (options.links.length === 0) {
      throw new Error("a collector with no links serves nobody; give it at least one");
    }
    this.links = options.links.map((spec) => ({
      host: spec.host ?? DEFAULTS.host,
      wanted: spec.port ?? DEFAULT_TIPLINK_PORT,
      prepay: spec.prepay,
      reader: new FrameReader(),
    }));

    // Port 0 is excluded, because it does not name an address: it asks the
    // kernel for a free one, and two such links get two different ports. Only
    // an explicit collision is a mistake.
    const named = this.links.filter((l) => l.wanted !== 0).map((l) => `${l.host}:${l.wanted}`);
    if (new Set(named).size !== named.length) {
      throw new Error("two links on one address: the port is a link's identity");
    }

    // Pool mode is one endpoint only, and the reason is the share ledger.
    //
    // It lives on the **edge** (`tools/edge.ts`), so two edges keep two
    // `pool.json` files, both crediting shares for blocks that pay this
    // wallet's single address — and `distribute` pays out of one wallet against
    // two ledgers it cannot reconcile. The "a second holder of the same ledger
    // is refused" guard does not help, because these are different files.
    // Solo commits each finder's own address, so there is nothing to divide and
    // nothing to disagree about.
    if (options.mode === "pool" && this.links.length > 1) {
      throw new Error(
        "pool mode serves one link. Two edges would keep two share ledgers for " +
          "blocks paid to one address, and `distribute` cannot reconcile them.",
      );
    }
  }

  /** Whether any link has a receiver. */
  get connected(): boolean {
    return this.links.some((l) => l.peer !== undefined && !l.peer.destroyed);
  }

  /** The first link's bound port, which matters when it was 0 in a test. */
  get port(): number {
    return boundPort(this.links[0]!);
  }

  /** Every link's bound port, in the order they were given. */
  get ports(): number[] {
    return this.links.map(boundPort);
  }

  async listen(): Promise<void> {
    for (const link of this.links) {
      const server = createServer((socket) => this.accept(link, socket));
      link.server = server;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(link.wanted, link.host, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      const price = priceOf(link);
      this.log(
        `tiplink listening on ${link.host}:${boundPort(link)}` +
          ` — ${price === 0n ? "free, this wallet funds every block" : `${(Number(price) / 1e6).toFixed(6)} ADA a block from each miner's prepay`}`,
      );
    }

    // Read once before announcing, so the first receiver gets a tip in its
    // `hello` burst rather than waiting a poll interval to start serving.
    if (this.o.follower) {
      await this.tipChanged();
      // The tip arrives with the block that moved it, so the timer is the audit
      // against the authoritative query, not the way the tip is learned.
      this.pollTimer = setInterval(() => void this.poll(), Math.max(this.o.pollMs, 600_000));
    } else {
      await this.poll();
      this.pollTimer = setInterval(() => void this.poll(), this.o.pollMs);
    }
    this.tickTimer = setInterval(() => this.tick(), this.o.tickMs);
    // In both modes, and on its own timer: behind a follower the poll above is
    // throttled to ten minutes, which is far too coarse to be the only thing
    // keeping the clock alive.
    this.clockTimer = setInterval(() => void this.syncClock(), this.o.clockSyncMs);

    // Checked here rather than in the constructor: the follower is attached
    // afterwards by whoever built both, so at construction its absence means
    // nothing. Warning there announced a problem that did not exist on every
    // startup, which is worse than silence — a log nobody believes is not a
    // log.
    if (this.o.blocks && !this.o.follower) {
      this.log(
        "a block log was given but no follower is attached: rows are derived from " +
          "followed blocks, so nothing will be recorded",
      );
    }
  }

  private accept(link: Link, socket: Socket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));

    // Per link, not per collector: a second receiver *on this link* is the
    // accident this guards — a half-dead edge reconnecting while its
    // replacement starts. A receiver on another link is a different endpoint
    // and entirely intended.
    if (link.peer !== undefined && !link.peer.destroyed) {
      // Belt and braces. ssh's remote bind already makes two collectors
      // impossible, but nothing stops two *receivers* dialling one collector,
      // and a second one would be served a chain state it could not submit
      // against without racing the first.
      this.log(
        `refusing a second receiver on ${link.host}:${boundPort(link)}` +
          ` from ${socket.remoteAddress ?? "unknown"}`,
      );
      socket.end(
        encodeFrame({
          t: "result",
          id: "connect",
          ok: false,
          reason: "duplicate",
          detail: "a receiver is already connected",
        }),
      );
      return;
    }

    link.peer = socket;
    link.reader = new FrameReader();
    socket.setNoDelay(true);
    socket.setEncoding("utf8");
    this.log(
      `receiver connected on ${link.host}:${boundPort(link)}` +
        ` from ${socket.remoteAddress ?? "loopback"}`,
    );

    socket.on("data", (chunk: string) => {
      let frames: Frame[];
      try {
        frames = link.reader.push(chunk);
      } catch (err) {
        // A malformed frame means the peer is broken or is not a tiplink.
        // Guessing at a half-understood chain state is worse than reconnecting.
        this.log(`dropping receiver: ${(err as Error).message}`);
        socket.destroy();
        return;
      }
      for (const frame of frames) void this.handle(link, frame);
    });

    socket.on("error", (err) => this.log(`receiver socket error: ${err.message}`));
    socket.on("close", () => {
      if (link.peer === socket) link.peer = undefined;
      this.log(`receiver disconnected from ${link.host}:${boundPort(link)}`);
    });

    this.send(link, {
      t: "hello",
      v: PROTOCOL_VERSION,
      network: this.o.network,
      policy: this.o.artifacts.scriptHash,
      scriptAddress: this.o.artifacts.scriptAddress,
      mode: this.o.mode,
      // This link's own price, which is why `hello` is sent per connection and
      // not broadcast. The edge applies the policy and names the figure in its
      // refusal; this is the only copy. See `Hello.prepayPrice`.
      prepayPrice: priceOf(link).toString(),
      // The other half of what a gate needs to derive an address: the endpoint
      // that draws. Sent only where there is one — a free link has no prepay
      // and nothing to derive. See `Hello.prepayEndpoint`.
      ...(link.prepay ? { prepayEndpoint: link.prepay.spenderAddress } : {}),
    });
    if (this.state) this.send(link, encodeState(++this.seq, this.state, this.ref));
    this.tick();
  }

  /** To one receiver: an answer belongs to whoever asked. */
  private send(link: Link, frame: Frame): void {
    if (!link.peer || link.peer.destroyed) return;
    link.peer.write(encodeFrame(frame));
  }

  /**
   * To every receiver: the chain is the same chain for all of them.
   *
   * `state` and `tick` only. Everything else is a reply, and a reply sent to
   * the wrong endpoint is at best noise and at worst one edge learning what
   * another's miners are doing.
   */
  private broadcast(frame: Frame): void {
    for (const link of this.links) this.send(link, frame);
  }

  /**
   * The heartbeat, which asserts a clock and must not assert a stale one.
   *
   * This used to send whenever `clock` was non-zero, and `clock` is only ever
   * written by a successful chain reading. So a provider that stopped
   * answering left the collector ticking the last clock it had, for as long as
   * the process ran: the receiver stamped every tick as liveness, its
   * staleness guard never fired, and the edge served a frozen tip and a frozen
   * clock that looked exactly like a healthy chain. On Preview, 2026-11-03,
   * that was published for 36 hours — the tip stopped at 13:10:38 UTC and the
   * clock eight minutes behind it, and because `age` is one minus the other,
   * `/status` went on reporting the last block as seven minutes old.
   *
   * The heartbeat is the liveness signal, so it has to be able to say there is
   * none. Withholding it is what the poll's own catch block already claimed
   * happened, and now does: the receiver sees no tick, its staleness guard
   * fires, and it clears the tip rather than serving one nobody is refreshing.
   * Miners stop being handed jobs, which is the right outcome — a job against
   * a 36-hour-old tip is a solution refused as stale.
   */
  private tick(): void {
    if (!this.clock) return;
    const age = Date.now() - this.clockAt;
    if (age > this.o.clockMaxAgeMs) {
      if (!this.clockStale) {
        this.clockStale = true;
        this.log(
          `clock last read ${Math.round(age / 1000)}s ago, over the ` +
            `${Math.round(this.o.clockMaxAgeMs / 1000)}s bound — heartbeat withheld ` +
            "until a chain reading succeeds",
        );
      }
      return;
    }
    if (this.clockStale) {
      this.clockStale = false;
      this.log("a chain reading succeeded; heartbeat resumed");
    }
    this.broadcast({ t: "tick", seq: ++this.seq, clock: this.clock, slot: this.slot });
  }

  /**
   * Read the tip and push it if it moved.
   *
   * The poll itself does not shrink: the collector still asks Ogmios every few
   * seconds. What changes is that the asking happens over loopback, where it is
   * free, and only a material change crosses the link.
   */
  /**
   * Attach a follower after construction.
   *
   * Constructed-then-attached because the follower's `onChange` needs the
   * collector and the collector needs the follower — and a setter is a plainer
   * way through that than a lazy getter or a two-phase constructor.
   */
  useFollower(follower: ChainFollower<State>): void {
    this.o.follower = follower;
    // The links' prepay endpoints too, so `prepay-ask` is answered from the
    // same blocks as the tip rather than by the address-filtered UTxO query
    // this follower exists to replace (design.md §B PP2-06). Here rather than
    // at the call site because every caller would otherwise have to remember,
    // and forgetting is silent: the endpoint keeps working, slowly, on the box
    // that can least afford it.
    for (const link of this.links) link.prepay?.useFollower(follower);
  }

  /**
   * A followed block moved the tip. No chain query on this path at all.
   *
   * Public because the follower's change callback belongs to whoever
   * constructed it — `ChainFollower` deliberately has no event machinery, so
   * the wiring stays visible at the call site rather than hidden in here.
   */
  async tipChanged(): Promise<void> {
    // Guarded for the same reason as `main.ts`'s: this is driven from the
    // follower's change callback, so an escaping rejection is unhandled and
    // ends the process. That killed a mining box at 03:00 on 2026-10-30.
    try {
      const follower = this.o.follower;
      const tip = follower?.tip;
      const point = follower?.state.point;
      if (!tip || !point) return;

      const snapshot = this.pipeline.snapshot();
      this.applyState(tip.state, point.slot, snapshot, tip.ref);
      // After the state, never before: a reader may be told about a block only
      // once the miners have been moved off the height it won.
      this.recordBlock(tip);
    } catch (err) {
      this.log(`followed tip handling failed: ${(err as Error).message}`);
    }
  }

  /** The tip, by reference, for the submitter. ~3 ms against the walk's 8-30 s. */
  private followedTip = async (): Promise<ChainTip | undefined> => {
    const tip = this.o.follower?.tip;
    if (!tip) return undefined;
    const [txId, index] = tip.ref.split("#");
    return readTipAt(this.o.provider, { txId: txId!, index: Number(index) });
  };

  /**
   * Everything a tip reading leads to, once the reading is done.
   *
   * Split out so a followed block and a poll lead to exactly the same thing.
   * The reading is the expensive, failure-prone half; this half must not differ
   * between the two.
   */
  private applyState(
    state: State,
    chainSlot: number,
    snapshot: ReturnType<SubmitPipeline["snapshot"]>,
    ref?: string,
  ): void {
    this.pipeline.rollback(snapshot, state.blockNumber);

    this.setClock(chainSlot);

    const next: DecodedState = {
      height: state.blockNumber,
      hash: state.currentHash,
      time: state.currentTime,
      baseTarget: state.baseTarget,
    };
    if (stateChanged(this.state, next)) {
      this.state = next;
      this.ref = ref;
      this.broadcast(encodeState(++this.seq, next, ref));
      this.log(`tip ${next.height} (${toHex(next.hash).slice(0, 16)}…) pushed`);
    }
  }

  /**
   * Write one followed block to the log, and tell the reader about it.
   *
   * Everything here is derived from the transaction that moved the tip, which
   * the follower already has in hand — so this costs no chain query and
   * nothing on the mining path. It is also entirely optional: a failure here
   * is logged and dropped, because a reader losing a row must never cost a
   * miner a block.
   *
   * The header and coinbase are recorded only when they hash to the tip the
   * datum claims. Two sources are tried, in this order:
   *
   * 1. the transaction's own redeemers, which works for any block by anyone;
   * 2. the bytes this node submitted itself, kept briefly for the case where
   *    the first fails — which is a cheap insurance against the chain-sync
   *    wire format spelling redeemers differently than expected.
   *
   * Neither is trusted: both go through the same hash check, so a wrong guess
   * produces a row with nulls rather than a row with lies in it.
   */
  private recordBlock(tip: FollowedTip<State>): void {
    const blocks = this.o.blocks;
    if (!blocks) return;

    try {
      const last = blocks.last();
      const row = rowForTip({
        tip,
        ...(last ? { previous: last } : {}),
        whatAsset: this.whatKey,
        ownBytes: (height) => this.submitted.get(height),
        log: this.log,
      });
      if (!row) return;

      const outcome = blocks.record(row);
      if (outcome === "duplicate" || outcome === "refused") return;
      this.broadcast({ t: "block", seq: ++this.seq, row, summary: blocks.summary() });
    } catch (err) {
      // Deliberately swallowed. This whole path is a convenience for readers.
      this.log(`recording block ${tip.state.blockNumber} failed: ${(err as Error).message}`);
    }
  }

  /**
   * The clock, from the chain tip and nothing else.
   *
   * The one write to `clock` that does not need the tip UTxO. A provider that
   * can answer `getTip()` can date the chain, whether or not the much more
   * expensive tip read is working — and when it cannot answer either, this
   * fails quietly and `tick()` stops the heartbeat, which is how the failure
   * reaches a reader.
   */
  private setClock(chainSlot: number): void {
    this.clock = this.o.provider.slotToUnix(Core.Slot(chainSlot));
    this.slot = chainSlot;
    this.clockAt = Date.now();
  }

  private async syncClock(): Promise<void> {
    try {
      const chain = await this.o.provider.getTip();
      this.setClock(chain.slot);
    } catch (err) {
      this.log(`clock sync failed: ${(err as Error).message}`);
    }
  }

  private async poll(): Promise<void> {
    const snapshot = this.pipeline.snapshot();
    try {
      const [{ utxo, state }, chain] = await Promise.all([
        readTip(this.o.provider, this.o.artifacts),
        this.o.provider.getTip(),
      ]);

      const ref = `${utxo.input().transactionId()}#${Number(utxo.input().index())}`;

      // Audit the followed view while we have the authoritative answer in hand.
      // Disagreement is a bug in the follower and is said loudly.
      const follower = this.o.follower;
      if (follower?.tip && follower.tip.ref !== ref) {
        this.log(
          `FOLLOWER DISAGREED WITH THE CHAIN: followed ${follower.tip.ref}, chain says ${ref}`,
        );
      }

      this.applyState(state, chain.slot, snapshot, ref);
    } catch (err) {
      // Deliberately not forwarded. The receiver's staleness guard keys off the
      // absence of ticks, and a tick is only sent from a successful read — so
      // a sick Ogmios stops the heartbeat without a message having to say so.
      this.log(`tip poll failed: ${(err as Error).message}`);
    }
  }

  private async handle(link: Link, frame: Frame): Promise<void> {
    switch (frame.t) {
      case "solution":
        await this.onSolution(link, frame);
        return;
      case "backfill":
        this.onBackfill(link, frame);
        return;
      case "prepay-ask":
        await this.onPrepayAsk(link, frame);
        return;
      case "payout":
        // Reserved. Pool payouts move here so `distribute` stops needing the
        // server down, but the ledger handoff is not built yet.
        this.send(link, {
          t: "result",
          id: frame.id,
          ok: false,
          reason: "invalid",
          detail: "payout frames are not implemented yet",
        });
        return;
      default:
        this.log(`ignoring a ${frame.t} frame from the receiver on ${boundPort(link)}`);
    }
  }

  /**
   * What is in one miner's prepay?
   *
   * The whole of what configuration 2 needs across the seam. It answers with
   * the holdings and never a verdict — see `PrepayAsk` — so the gate's policy
   * lives in one place, on the edge, and the collector is not maintaining a
   * second opinion about who may mine.
   *
   * Derives the address from **this** side's price, so an edge cannot name a
   * cheaper agreement. An empty answer is a true answer: an address with no
   * prepay holds nothing, which is what the edge needs to hear.
   *
   * **A failed read is answered with silence, not with an empty `utxos`.** This
   * comment used to claim the opposite, and the claim was an argument for a bug
   * somebody would eventually have made true (design.md §B PP2-11). An empty
   * answer means "no ada here", so sending one for a read that failed would tell
   * the edge a funded miner is unfunded, and the gate would cache that as a
   * refusal. Silence is fail-closed instead: the ask times out after
   * `PREPAY_ASK_TIMEOUT_MS`, the gate's `catch` *deletes* the verdict rather
   * than storing a failure, and the next reconnect asks again. A sick provider
   * must not blacklist a miner who has paid.
   *
   * The `!link.prepay` branch answers with silence too, for a different reason:
   * configuration 5 has no price, so there is no agreement to have holdings in.
   */
  private async onPrepayAsk(link: Link, frame: PrepayAsk): Promise<void> {
    if (!link.prepay) {
      // Configuration 5 has no price, so there is nothing an answer could
      // mean. Saying so is better than an empty balance the edge would read as
      // an unfunded miner.
      this.log(
        `a prepay-ask arrived on ${boundPort(link)}, which charges nothing; ignoring it`,
      );
      return;
    }
    try {
      const payout = Core.Address.fromBech32(frame.payout.trim());
      const { holdings, prepay } = await link.prepay.read(payout, frame.authoriser);
      const shown = holdings.slice(0, HOLDINGS_CAP);
      // Said out loud, because this box is the only one that derives it and an
      // operator asked where to tell a miner to send ada. Before this the
      // answer existed nowhere in either log: the edge logs its refusal with
      // the miner's username truncated, and the prepay address only reached
      // anybody on the rig's own screen, on a *later* connection once the gate
      // had warmed. One line per authorize attempt, and the gate's TTL bounds
      // that to one a minute per miner.
      const counted = countHoldings(holdings, link.prepay.price);
      this.log(
        `prepay for ${frame.payout}: ${prepay}` +
          ` — holds ${counted.lovelace} lovelace` +
          `, funds ${counted.blocks} block(s)` +
          (counted.stranded > 0n ? `, ${counted.stranded} stranded` : ""),
      );
      this.send(link, {
        t: "prepay-holdings",
        id: frame.id,
        payout: frame.payout,
        prepay,
        utxos: shown.map((h: bigint) => h.toString()),
        ...(shown.length < holdings.length ? { truncated: true } : {}),
      });
    } catch (err) {
      this.log(`prepay-ask for ${frame.payout.slice(0, 20)}… failed: ${(err as Error).message}`);
    }
  }

  /**
   * Answer a reader's request for history, one chunk at a time.
   *
   * Bounded by the frame cap rather than by what was asked for: `more` says
   * there is further to go and the receiver asks again. A request for a height
   * the log does not reach gets whatever the log does have, with `summary`
   * saying how far back that is — the alternative is a reader that cannot tell
   * "no blocks" from "no log".
   */
  private onBackfill(link: Link, frame: Backfill): void {
    const blocks = this.o.blocks;
    if (!blocks) {
      this.send(link, {
        t: "blocks",
        id: frame.id,
        rows: [],
        more: false,
        summary: { height: null, firstHeight: null, blocks: 0, complete: false, meanRecent: null, window: 0, meanSinceGenesis: null },
      });
      return;
    }

    const wanted = Math.min(frame.limit ?? BACKFILL_CHUNK, BACKFILL_CHUNK);
    const last = blocks.last();
    const to = last?.height ?? frame.from;
    const rows = blocks.range(Math.max(0, frame.from), to, wanted);
    const more = rows.length > 0 && rows.at(-1)!.height < to;
    this.send(link, { t: "blocks", id: frame.id, rows, more, summary: blocks.summary() });
  }

  /**
   * Re-verify a solution before spending anything on it.
   *
   * The receiver graded this share, and the receiver is the box most likely to
   * be compromised. Its arithmetic must never be what authorises a transaction
   * the collector pays for, so all of it is redone here from the bytes: the
   * header's length, that its hash is the hash claimed, that its merkle root
   * commits the coinbase sent with it, that it builds on the tip the collector
   * itself last read, and that it meets the target that tip allows.
   *
   * Returns a reason on refusal, or undefined when it holds.
   */
  private verify(solution: Solution, found: FoundBlock): ResultReason | undefined {
    if (found.header.length !== HEADER_LENGTH) return "invalid";

    const hash = headerHash(found.header);
    if (toHex(hash) !== toHex(found.hash)) return "invalid";

    const header = parseHeader(found.header);
    if (toHex(headerHash(found.coinbase)) !== toHex(header.merkleRoot)) return "invalid";

    const state = this.state;
    if (!state) return "stale";
    if (solution.height !== state.height + 1) return "stale";
    if (toHex(header.prevHash) !== toHex(state.hash)) return "stale";

    // The target the chain allows right now, which loosens while a block is in
    // flight. Measured against the collector's own clock reading, never the
    // receiver's extrapolation.
    const elapsed = Math.max(0, this.clock - state.time);
    if (!meetsTarget(hash, allowedTarget(state.baseTarget, elapsed))) return "invalid";

    return undefined;
  }

  private async onSolution(link: Link, solution: Solution): Promise<void> {
    const already = this.answered.get(solution.id);
    if (already) {
      // The link dropped before the receiver read the outcome. Answer from
      // memory: resubmitting would spend a second set of fees on a height that
      // is already decided. Keyed by solution id, which is the receiver's own
      // idempotency key, so this is right even across a reconnect.
      this.send(link, already);
      return;
    }

    const reply = (ok: boolean, extra: Partial<Result> = {}): void => {
      const result: Result = { t: "result", id: solution.id, ok, ...extra };
      this.remember(solution.id, result);
      this.send(link, result);
    };

    let found: FoundBlock;
    try {
      found = {
        header: fromHex(solution.header),
        coinbase: fromHex(solution.coinbase),
        hash: fromHex(solution.hash),
      };
    } catch (err) {
      reply(false, { reason: "invalid", detail: (err as Error).message });
      return;
    }

    const refusal = this.verify(solution, found);
    if (refusal) {
      this.log(`solution for ${solution.height} from ${solution.miner} refused: ${refusal}`);
      reply(false, { reason: refusal, detail: "re-verification failed on the collector" });
      return;
    }

    // Cheap and synchronous, so the thousandth solution at a height costs a
    // comparison rather than a place in the queue.
    if (!this.pipeline.claim(solution.height)) {
      reply(false, { reason: "duplicate", detail: `height ${solution.height} already attempted` });
      return;
    }

    // Kept before the submission, not after: a block that confirms late is
    // still a block, and the stream will want its bytes either way.
    this.submitted.set(solution.height, found);
    while (this.submitted.size > 8) {
      const oldest = this.submitted.keys().next();
      if (oldest.done) break;
      this.submitted.delete(oldest.value);
    }

    this.pipeline.run(solution.height, async () => {
      // The authoritative prepay check, read fresh. The gate on the edge is a
      // cache deciding who may connect; this decides what may be drawn, and a
      // balance emptied in between refuses here rather than building a
      // transaction `prepay.ak` would reject.
      //
      // **The payout comes from the coinbase, not from `solution.miner`.**
      //
      // This used to read the label and carry a comment claiming `verify` had
      // already re-derived the payout from the coinbase. It had not: `verify`
      // checks the header's length, its hash, that the merkle root commits this
      // coinbase, the prev hash, the height and the target, and never parses
      // the committed address. `Solution.miner`'s own docstring is the accurate
      // account — "Who found it, for the log. Carries no authority."
      //
      // So the funder and the payee came from two different places. An edge
      // needed no work of its own: relabel `miner` on a genuine solution and
      // the collector consults a different miner's balance. `prepay.ak` caught
      // it at `Submit(2)` and `assertPrepayShape` did not, so the cost was a
      // build, a submission, the collateral a failed script forfeits, and the
      // height. design.md §B PP2-09.
      //
      // The coinbase is already in hand, and `buildBlockTransaction` reads the
      // payee out of exactly these bytes, so this is now one source rather than
      // two that are never compared.
      let funder: PrepayFunder | undefined;
      // This link's price, so the free endpoint and the prepaid one can mine
      // the same chain out of one wallet. Which link a solution arrived on is
      // the operator's own configuration, never anything the edge asserted.
      if (link.prepay) {
        let payee: Core.Address;
        try {
          payee = commitmentToAddress(
            parseCoinbase(found.coinbase).address,
            networkIdOf(this.o.network),
          );
        } catch (err) {
          // A coinbase whose committed address cannot be read is a block that
          // cannot be paid either, so it is refused here rather than at build
          // time. `verify` has already proved these bytes are the ones the
          // header's merkle root commits.
          this.log(`block ${solution.height}: unreadable committed address: ${(err as Error).message}`);
          this.pipeline.reopen(solution.height);
          reply(false, { reason: "invalid", detail: "the coinbase's committed address is unreadable" });
          return;
        }
        // The authoriser comes from the frame, and `Solution.authoriser` says
        // why that is bounded: the payout is the coinbase's, so this can only
        // pick among balances the finder themselves funded.
        const resolved = await link.prepay.funderFor(
          payee,
          link.prepay.spenderKeyHash,
          solution.authoriser,
        );
        if ("refused" in resolved) {
          this.log(
            `block ${solution.height} from ${solution.miner.slice(0, 20)}… not submitted: ${resolved.refused}`,
          );
          this.pipeline.reopen(solution.height);
          // `unfunded` is what tells the edge to stop serving this miner, and
          // it is the frame that already exists — no second channel, and the
          // detail carries the price so the rig's rejection line names it.
          reply(false, { reason: "unfunded", detail: resolved.refused });
          return;
        }
        funder = resolved.funder;
      }

      const outcome = await submitBlock(
        {
          blaze: this.o.blaze,
          provider: this.o.provider,
          artifacts: this.o.artifacts,
          log: this.log,
          readChainTip: this.followedTip,
        },
        found,
        solution.height,
        solution.miner,
        funder,
      );

      if (outcome.ok && outcome.next) {
        // Push the new tip at once rather than leaving miners on a height that
        // has already been won until the poller next runs. The state was built
        // to make this very transaction, and its validity start is a slot the
        // chain has already reached, so it is a safe clock until the next poll.
        this.state = {
          height: outcome.next.blockNumber,
          hash: outcome.next.currentHash,
          time: outcome.next.currentTime,
          baseTarget: outcome.next.baseTarget,
        };
        this.clock = Math.max(this.clock, outcome.next.currentTime);
        // No `ref`: the transaction is known but which of its outputs carries
        // the tip is not, and a guessed reference is worse than none. The
        // follower sees the block within a Cardano block or two and fills it.
        this.ref = undefined;
        this.broadcast(encodeState(++this.seq, this.state));
      } else if (!outcome.ok && outcome.reason !== "stale" && outcome.reason !== "contested") {
        // Nothing was spent, so let the next solution for this height try. A
        // contested height stays claimed: a pending transaction already spends
        // the tip, and every further solution would be refused the same way.
        this.pipeline.reopen(solution.height);
      }

      reply(outcome.ok, {
        ...(outcome.txid ? { txid: outcome.txid } : {}),
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        ...(outcome.detail ? { detail: outcome.detail } : {}),
      });
    });
  }

  private remember(id: string, result: Result): void {
    this.answered.set(id, result);
    while (this.answered.size > SOLUTION_MEMORY) {
      const oldest = this.answered.keys().next();
      if (oldest.done) break;
      this.answered.delete(oldest.value);
    }
  }

  async close(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.clockTimer) clearInterval(this.clockTimer);
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    for (const link of this.links) link.peer = undefined;
    await this.pipeline.drain();
    await Promise.all(
      this.links.map(
        (link) =>
          new Promise<void>((resolve) => {
            if (!link.server) return resolve();
            link.server.close(() => resolve());
          }),
      ),
    );
  }
}
