/**
 * The WHAT node: a Stratum server with a Cardano chain behind it.
 *
 *   npm run stratum -- --key <hot.skey> [--mode solo|pool] [--network devnet]
 *
 * Three loops, and nothing else:
 *
 *  - poll the chain for the tip, and hand it to the Stratum server, which
 *    re-issues jobs when it moves;
 *  - serve miners, who authorize with their Cardano payout address as the
 *    username and get work built against that tip;
 *  - when a share meets the block target, build the block transaction and
 *    submit it.
 *
 * Two modes over one protocol engine, differing in a single policy decision:
 *
 *  - **solo** commits the miner's own address, so a block pays that miner's
 *    wallet directly and there is nothing to account for.
 *  - **pool** commits the pool's own address (this node's hot wallet), so
 *    blocks pay the pool; who did the work is recorded off chain in the share
 *    ledger and paid out by `npm run distribute`.
 *
 * Either way this node funds each block: the fee, and the ~1.5 ada that rides
 * with the reward to the winner's address (design.md §6).
 *
 * Whitepaper section 5 warns about the one operational wrinkle: "WHAT inherits
 * Cardano's short rollbacks: a block is final when its transaction is, and
 * miner software must expect the tip to revert for a few Cardano blocks and
 * resubmit." The tip poller is what notices, since it reads the chain rather
 * than trusting its own last submission.
 */

import { Blaze, Core } from "@blaze-cardano/sdk";

import { OgmiosProvider } from "./chain/ogmios.js";
import { addressToCommitment, credentialOf, stateFromDatum, type State } from "./chain/plutus.js";
import { readTip, readTipAt, toStratumTip, whatAsset } from "./chain/tip.js";
import type { ChainFollower, Point } from "./chain/follower.js";
import { refOf, startFollowingWhat } from "./chain/follow-what.js";
import { fundingFrom, walletFromSigningKey } from "./chain/wallet.js";
import { ShareLedger } from "./pool/ledger.js";
import { PoolStratumServer } from "./stratum/pool.js";
import { SoloStratumServer } from "./stratum/solo.js";
import type { ServerOptions, StratumServer } from "./stratum/server.js";
import type { PrevHashOrder } from "./stratum/wire.js";
import { submitBlock } from "./submit/block.js";
import { SubmitPipeline } from "./submit/pipeline.js";
import { SWEEP_FLOOR_LOVELACE, sweepAdvice, sweepTransaction } from "./submit/sweep.js";
import { ContestedHold } from "./submit/contested.js";
import { PrepayEndpoint, PrepayGate, priceFloor, readPrice } from "./chain/prepay.js";
import type { PrepayFunder } from "./submit/transactions.js";
import { loadArtifacts, networkIdOf } from "./tools/blueprint.js";
import { displayHash, toHex } from "./what/hash.js";
import { INITIAL_PAYOUT, TIP_TOKEN_NAME, blockReward } from "./what/parameters.js";
import { difficultyOf } from "./what/target.js";

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const keyPath = arg("key");
const network = arg("network", "devnet")!;
const ogmiosUrl = arg("ogmios", "ws://127.0.0.1:1337")!;
const port = Number(arg("port", "3333"));
const pollMs = Number(arg("poll", "5000"));
/**
 * Follow the chain instead of searching it for the tip.
 *
 * `--no-follow` keeps the old behaviour, because this is the first run of a new
 * way of reading the chain and an operator needs a way back that does not
 * involve a different build. See `chain/follower.ts` for why: the address query
 * the poller used costs 8-30 s on Preview under mining load and is what made
 * block builds take longer than the transactions they were building.
 */
const useFollower = !process.argv.includes("--no-follow");
// How long the tip may go unread before the server stops serving it. Long
// enough to ride out an Ogmios restart, short enough that miners are not
// hashing a dead tip for minutes.
const staleAfterMs = Number(arg("stale-after", String(Math.max(30_000, 3 * pollMs))));
/**
 * How long a shutdown waits for a block already in flight. A little above the
 * 120 s confirmation timeout a submission uses, so the common case finishes
 * rather than being cut off one second short of crediting a miner.
 */
const SHUTDOWN_DRAIN_MS = 130_000;
const mode = arg("mode", "solo")!;
const ledgerPath = arg("ledger", "pool.json")!;
const feeArg = arg("fee", "0.01")!;
const thresholdArg = arg("threshold");
// Solo mining to your own address moves 1.5 ada a block out of reach of block
// coin selection — see `submit/sweep.ts`. The node always says so; whether it
// fixes it is the operator's call, because a sweep spends with their key.
const autoSweep = process.argv.includes("--auto-sweep");
// Configuration 2 in OPERATING.md: serve only miners with a funded prepay, and
// draw each block's cost from theirs. Absent, this endpoint funds every block
// it submits for anybody who connects — configuration 5, a subsidy rather than
// a business. There is no inferred middle on purpose.
const prepayPrice = readPrice(arg("prepay-price"));
const sweepFloor = BigInt(arg("sweep-floor", String(SWEEP_FLOOR_LOVELACE))!);
// Both defaults were settled by a Bitaxe Gamma 601 on 2026-10-10 and are
// correct. They stay as flags only so a firmware that disagrees needs a
// config change rather than a patch. See STRATUM-WIRE.md.
const prevHashOrder = arg("prevhash-order", "swab32") as PrevHashOrder;
const initialDifficulty = arg("initial-difficulty");
// Only override the defaults when actually asked to, so an unflagged run is
// byte-for-byte the run the CPU miner was verified against.
const tuning: Pick<ServerOptions, "prevHashOrder" | "initialDifficulty"> = {
  prevHashOrder,
  ...(initialDifficulty ? { initialDifficulty: Number(initialDifficulty) } : {}),
};

if (prepayPrice !== undefined && mode === "pool") {
  // Checked here rather than beside the gate, so an argument mistake is
  // reported without needing a reachable Ogmios first.
  console.error(
    "--prepay-price applies to solo mode. A pool commits its own address and\n" +
      "funds its own blocks, so there is no stranger's cost to move — charge a\n" +
      "fee in WHAT with --fee instead.",
  );
  process.exit(1);
}

if (!keyPath || (mode !== "solo" && mode !== "pool")) {
  console.error(
    "usage: npm run stratum -- --key <hot.skey> [--mode solo|pool]\n" +
      "       [--network devnet] [--port 3333] [--ogmios ws://127.0.0.1:1337] [--poll 5000]\n" +
      "       [--stale-after <ms>] [--auto-sweep] [--sweep-floor <lovelace>]\n" +
      "       [--prevhash-order swab32|raw|reversed] [--initial-difficulty N]\n\n" +
      "  pool mode:\n" +
      "    --ledger <file>         share ledger and balances (default pool.json)\n" +
      "    --fee <0..1>            fraction of each block the pool keeps (default 0.01)\n" +
      "    --threshold <WHAT>      smallest balance worth paying out (default 1)\n\n" +
      "  solo mode:\n" +
      "    --auto-sweep            consolidate your own WHAT when reachable ada runs\n" +
      "                            low, so the node does not stall holding a full wallet\n" +
      "    --sweep-floor <lovelace>  when to do it (default 10000000 = 10 ADA)\n" +
      "    --prepay-price <lovelace>  serve only miners with a funded prepay, and\n" +
      "                            draw each block from theirs. Omit and this\n" +
      "                            endpoint funds every block for anybody.",
  );
  process.exit(1);
}

const stamp = () => new Date().toISOString().slice(11, 19);
const log = (line: string) => console.log(`${stamp()} ${line}`);

/**
 * Last resort: never exit on an unhandled rejection.
 *
 * Node's default is to kill the process, and on 2026-10-30 at 03:00 that took a
 * mining box's node and its miner down over a wallet query that timed out —
 * into a log file nobody was reading. A long-running node that complains loudly is
 * strictly better than one that dies quietly. The specific bug is fixed; this
 * is so the next one costs a log line instead of a night's mining.
 *
 * Deliberately does not clear the tip: the watchdog already decides whether
 * this node should still be serving work, and it decides on evidence rather
 * than on the fact that something threw.
 */
process.on("unhandledRejection", (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  log(`UNHANDLED REJECTION (node stays up): ${err.message}`);
  if (err.stack) log(`  ${err.stack.split("\n").slice(1, 4).join(" | ")}`);
});

const artifacts = loadArtifacts(network);
const provider = new OgmiosProvider({ url: ogmiosUrl, networkId: networkIdOf(network), log });
await provider.connect();
provider.watchAddress(Core.Address.fromBech32(artifacts.scriptAddress));

const wallet = await walletFromSigningKey(keyPath, provider, networkIdOf(network));
const hotAddress = await wallet.getChangeAddress();
const blaze = await Blaze.from(provider, wallet);

const unit = INITIAL_PAYOUT / 50n;
const whatOf = (n: bigint) => `${(Number(n) / Number(unit)).toFixed(4)} WHAT`;

console.log(`WHAT node on ${network}, ${mode} mode`);
console.log(`  policy id   ${artifacts.scriptHash}`);
console.log(`  tip address ${artifacts.scriptAddress}`);
console.log(`  hot wallet  ${hotAddress.toBech32()}`);

/**
 * The submit state machine: one submission at a time, one attempt per height,
 * and a height reopened whenever it stops being won.
 *
 * Lives in `submit/pipeline.ts` so the rule about rollbacks reopening a height
 * can be tested without a chain, and so the collector runs the same code.
 */
const pipeline = new SubmitPipeline({ log });
/** A height a pending transaction already claims. See `submit/contested.ts`. */
const contested = new ContestedHold();

/**
 * The chain follower's handle. See `chain/follow-what.ts` for the bootstrap and
 * `chain/follower.ts` for why the tip is followed rather than searched for.
 */
const followState: {
  follower?: ChainFollower<State>;
  close?: () => Promise<void>;
} = {};

async function startFollower(): Promise<void> {
  const running = await startFollowingWhat({
    ogmiosUrl,
    networkId: networkIdOf(network),
    provider,
    artifacts,
    walletAddress: hotAddress.toBech32(),
    log,
    onChange: () => void onFollowedTip(),
  });
  followState.follower = running.follower;
  followState.close = running.close;
  // Coin selection and collateral then come from the followed view, by
  // reference, instead of an address walk per build.
  wallet.useFollower(running.follower);
  // And so do prepay balances, which were the last caller of the
  // address-filtered UTxO query this follower exists to replace
  // (design.md §B PP2-06).
  prepay?.useFollower(running.follower);
}

/** A block of ours is on chain: tell the miners, and pay the pool's shares. */
function landed(
  next: State,
  height: number,
  settle?: (reward: bigint, height: number) => void,
): void {
  // Tell the miners at once, rather than leaving them on a height that has
  // already been won until the poller next runs. The state is already in hand
  // — it was built to make this very transaction — and waiting up to a poll
  // interval for news of our own block had the miner spending whole seconds on
  // a dead height: 390 solutions for height 13 arrived after height 13 had
  // confirmed. Its own validity start is a slot the chain has already reached,
  // so it is a safe clock until the next poll reads a later one.
  server.setTip(toStratumTip(next, next.currentTime));

  // Shares are only credited once the reward is actually on chain. A block
  // that never confirmed paid nobody, and crediting it anyway would have the
  // pool owing WHAT it does not hold.
  settle?.(blockReward(height), height);
}

/**
 * Build and submit the block transaction.
 *
 * Shared by both modes: what differs is the address the coinbase already
 * committed, which came from `resolveAddress` long before the share arrived.
 * Everything from here down is identical, which is the point of the seam.
 */
function submitter(
  settle?: (reward: bigint, height: number) => void,
): ServerOptions["onBlock"] {
  return async (found, job, miner, authoriser) => {
    // Cheap and synchronous, so the thousandth solution at a height costs
    // nothing rather than a place in the queue.
    if (!pipeline.claim(job.height)) return;

    // Deliberately not awaited: the pipeline serialises submissions, and the
    // server calls this from the share path.
    pipeline.run(job.height, async () => {
      // The authoritative prepay check, read fresh. The authorize gate is a
      // cache deciding who may connect; this decides what may be drawn, and a
      // balance emptied in between refuses here rather than building a
      // transaction `prepay.ak` would reject.
      let funder: PrepayFunder | undefined;
      if (prepay) {
        const payout = Core.Address.fromBech32(miner.trim());
        // The authoriser comes from this session's own username, so in the
        // one-process node there is nothing between the miner and the draw
        // that could misstate it.
        const resolved = await prepay.funderFor(payout, prepay.spenderKeyHash, authoriser);
        if ("refused" in resolved) {
          log(`block ${job.height} from ${miner.slice(0, 20)}… not submitted: ${resolved.refused}`);
          // Stop serving them: what a draw found is more authoritative than
          // anything the gate's cache holds, so it overrides rather than
          // waiting for the entry to age out. It is still a refusal and still
          // expires — the fix is for the miner to send ada, which nothing here
          // would learn about.
          gate?.refuse(payout, authoriser);
          pipeline.reopen(job.height);
          return;
        }
        funder = resolved.funder;
      }

      const outcome = await submitBlock(
        { blaze, provider, artifacts, log, readChainTip: followedTip },
        found,
        job.height,
        miner,
        funder,
      );

      if (outcome.ok && outcome.next) {
        log(
          `block ${outcome.next.blockNumber} CONFIRMED, next difficulty ${difficultyOf(outcome.next.baseTarget).toPrecision(4)}`,
        );
        landed(outcome.next, job.height, settle);
        return;
      }
      if (outcome.reason === "unfunded") {
        // Every job handed out now is work toward a block this node will fail
        // to submit, and a miner has no way to tell. Same reasoning as the
        // staleness guard: a disconnect is what sends a rig to its fallback
        // pool, so stopping is kinder than taking electricity for nothing.
        //
        // The height is reopened too, so whoever can pay for it still may.
        // Deliberately does not name a fix. The three lines above carry that,
        // and which fix applies depends on whether the ada is missing or
        // merely trapped — so a suspension line claiming "top up the wallet"
        // would be wrong half the time. This one says only what a miner needs
        // to know: not us, not now, not your fault.
        server.suspend("this endpoint cannot pay for blocks right now");
        pipeline.reopen(job.height);
        return;
      }
      if (outcome.reason === "contested") {
        // The height stays claimed and the miners are dropped: every solution
        // found from here would be refused the same way, and the chain moving
        // is the only thing that changes that. `applyTip` releases the hold.
        const slot = await provider
          .getTipSlot()
          .catch(() => followState.follower?.state.point?.slot ?? 0);
        contested.hold(job.height, lastHash, slot);
        server.clearTip(`block ${job.height} contested at slot ${slot}; waiting for the chain to move`);
        return;
      }
      // A stale solution leaves the height to whoever won it. Anything else
      // spent nothing, so the next solution should be allowed to try.
      if (outcome.reason !== "stale") pipeline.reopen(job.height);
    });
  };
}

let server: StratumServer;
let ledger: ShareLedger | undefined;

/**
 * Configuration 2's gate, when a price was set.
 *
 * Pool mode has no use for it: a pool commits its own address and funds its own
 * blocks, so there is no stranger's cost to move. Setting a price there is a
 * misunderstanding worth refusing rather than ignoring.
 */
let gate: PrepayGate | undefined;
/**
 * The chain-facing half, which in one process is simply beside the gate.
 *
 * Both are built from the same price and the same address, so the figure the
 * gate publishes in a refusal and the figure a draw is measured against cannot
 * disagree. Across the tiplink these sit on different boxes and `hello`
 * compares them instead.
 */
let prepay: PrepayEndpoint | undefined;
if (prepayPrice !== undefined) {
  const price = prepayPrice;
  prepay = new PrepayEndpoint(provider, artifacts, hotAddress, price);
  gate = new PrepayGate(prepay, price, log);
  // Here the terms are simply to hand, so a refusal names the address from the
  // first one. Across the tiplink they arrive in `hello`.
  gate.useTerms(artifacts, hotAddress);
  console.log(`  prepay      ${(Number(price) / 1e6).toFixed(6)} ADA a block, miners must be funded`);
  if (price > 0n && price < priceFloor()) {
    console.log(
      `              WARNING: below the ~${(Number(priceFloor()) / 1e6).toFixed(2)} ADA a block costs you`,
    );
  }
}

if (mode === "pool") {
  ledger = new ShareLedger({
    path: ledgerPath,
    fee: Number(feeArg),
    ...(thresholdArg ? { threshold: BigInt(thresholdArg) * unit } : {}),
    log,
  });

  console.log(`  pool fee    ${(ledger.fee * 100).toFixed(2)}%`);
  console.log(`  threshold   ${whatOf(ledger.threshold)}`);
  console.log(`  ledger      ${ledgerPath}`);

  const settle = (reward: bigint, height: number) => {
    const credited = ledger!.settle(reward);
    log(
      `block ${height}: ${whatOf(reward)} split across ${credited.size} miner(s); ` +
        `${whatOf(ledger!.summary.owed)} now owed. Pay with \`npm run distribute\``,
    );
  };

  server = new PoolStratumServer({
    port,
    poolAddress: addressToCommitment(hotAddress),
    ledger,
    networkId: networkIdOf(network),
    log,
    ...tuning,
    // Every block pays this node's own wallet, which then pays miners with
    // `npm run distribute`.
    onBlock: submitter(settle),
  });
} else {
  server = new SoloStratumServer({
    port,
    log,
    ...tuning,
    networkId: networkIdOf(network),
    onBlock: submitter(),
    // Configuration 2's whole promise. Without it the gate was built, printed
    // its price and decided nothing: an unfunded miner authorized, mined, and
    // had every block refused at submission instead — which costs them
    // electricity for blocks that can never land and costs the operator the
    // one thing refusing at authorize is supposed to save.
    gate,
  });
}

await server.listen();

let lastHeight = -1;
let lastHash = "";
/** When the tip was last read successfully. */
let lastGoodPoll = Date.now();

/** So the warning is said once per episode, not once per poll. */
let warnedLow = false;
/**
 * How often the wallet is checked, and therefore how often the **last**
 * address walk on this node happens.
 *
 * It was 60 s, chosen when a wallet query was assumed cheap. Measured on
 * Preview it costs 8-30 s, so at 60 s a mining box made ~60 such walks an hour
 * and one in twenty exceeded the 30 s timeout — the `followed tip handling failed`
 * lines at 03:22 on 2026-10-30, and before the guard existed, the crash at
 * 03:00.
 *
 * Ten minutes instead. Nothing depends on it being fast: the followed view
 * maintains the funding set incrementally from the block stream between
 * refreshes, so this walk only re-establishes the authoritative baseline and
 * catches outputs that arrived while the follower was restarting. The
 * low-balance warning arriving up to ten minutes later is not a cost worth 54
 * extra full-UTxO-set scans an hour.
 */
const WALLET_CHECK_MS = 600_000;
let walletCheckedAt = 0;

/**
 * Notice when this wallet is running out of *reachable* ada, and optionally fix
 * it.
 *
 * Only in solo mode, and only because of who owns the WHAT. Solo on a public
 * endpoint accumulates none — every reward goes to the miner's own address — so
 * WHAT sitting here means the operator mined to themselves, and consolidating
 * it moves nothing but their own tokens back to their own address. In pool mode
 * the balance is the pool's liability and `npm run distribute` is what spends
 * it, consolidating as a side effect; sweeping underneath that would shuffle
 * UTxOs it is about to select.
 *
 * The warning is unconditional. The failure it precedes — "short of N
 * lovelace" on a wallet that looks full — is the kind that gets read as the
 * software being broken, so it should never arrive unannounced.
 */
async function checkWallet(): Promise<void> {
  if (Date.now() - walletCheckedAt < WALLET_CHECK_MS) return;
  walletCheckedAt = Date.now();

  const utxos = await provider.getUnspentOutputs(hotAddress);
  // This walk is the only one left on any path, it already happens, and it is
  // off the critical path — so it is also what keeps the followed funding set
  // honest. Between refreshes the block scan maintains it.
  followState.follower?.setFunding(fundingFrom(utxos));
  const advice = sweepAdvice(utxos, whatAsset(artifacts), sweepFloor);
  const ada = (n: bigint) => `${(Number(n) / 1e6).toFixed(2)} ADA`;

  // Resuming is checked in **every** mode, because every mode that funds its
  // own blocks can run out: pool mode pays ~1.82 ada a block and recovers it
  // in WHAT. Gating this on solo would leave a suspended pool suspended for
  // ever, since nothing else calls `resume`.
  if (server.suspendedFor && advice.spendable >= sweepFloor) {
    log(`hot wallet back to ${ada(advice.spendable)} spendable`);
    server.resume();
  }

  // The sweep itself is solo-only. In pool mode the WHAT accumulating here is
  // the pool's liability and `npm run distribute` is what spends it.
  if (mode !== "solo") return;

  if (!advice.needed && !advice.starved) {
    warnedLow = false;
    return;
  }

  if (advice.starved) {
    // Nothing to consolidate, so this one needs the operator.
    if (!warnedLow) {
      warnedLow = true;
      log(
        `hot wallet low: ${ada(advice.spendable)} spendable and nothing to sweep — send it more ada`,
      );
    }
    return;
  }

  if (!autoSweep) {
    if (!warnedLow) {
      warnedLow = true;
      log(
        `hot wallet low: ${ada(advice.spendable)} spendable, ${ada(advice.plan.lovelaceIn)} ` +
          `trapped on ${advice.plan.inputs.length} WHAT UTxO(s). ` +
          `Run \`npm run sweep -- --key <key> --network ${network}\` to free ` +
          `${ada(advice.plan.reclaimed)}, or pass --auto-sweep.`,
      );
    }
    return;
  }

  // Queued on the pipeline, not run here: one wallet means a sweep and a block
  // submission building at the same moment can select the same UTxO.
  pipeline.exclusive("auto-sweep", async () => {
    log(
      `auto-sweep: consolidating ${advice.plan.inputs.length} WHAT UTxO(s) to free ` +
        `${ada(advice.plan.reclaimed)}`,
    );
    const { txId } = await sweepTransaction(blaze, artifacts, advice.plan, hotAddress);
    const ok = await provider.awaitTransactionConfirmation(Core.TransactionId(txId), 120_000);
    log(`auto-sweep ${ok ? "confirmed" : "did not confirm in time"}: ${txId}`);
    if (ok) warnedLow = false;
  });
}

/**
 * Everything a tip reading leads to, once the reading itself is done.
 *
 * Split out so it can be driven by a followed block as well as by a poll. The
 * reading is the expensive, failure-prone part; this is the part that must
 * happen identically either way.
 */
function applyTip(state: State, chainSlot: number, snapshot: ReturnType<typeof pipeline.snapshot>): void {
  lastGoodPoll = Date.now();

  pipeline.rollback(snapshot, state.blockNumber);

    const hash = displayHash(state.currentHash);
    const difficulty = difficultyOf(state.baseTarget);
    if (state.blockNumber !== lastHeight || hash !== lastHash) {
      if (lastHeight >= 0) {
        log(`tip moved to ${state.blockNumber} (${hash.slice(0, 16)}…)`);
      } else {
        log(
          `tip at ${state.blockNumber}, difficulty ${difficulty.toPrecision(4)}, ${server.minerCount} miners`,
        );
      }
      lastHeight = state.blockNumber;
      lastHash = hash;
    }
    // The PPLNS window is sized against the chain's own difficulty, so it has
    // to follow it: WHAT's rule moves the base target every block.
    ledger?.setBlockDifficulty(difficulty);
    // And the server, which must not hand out a share harder than a block.
    server.setBlockDifficulty(difficulty);
    // A contested height holds service until the chain moves. Re-applying the
    // same tip, which the reconcile does every ten minutes, is not movement.
    const hold = contested.observe(state.blockNumber, hash, chainSlot);
    if (hold === "held") return;
    if (hold !== "free") {
      log(`chain moved past contested block ${hold.released}${hold.reopen ? ", reopening it" : ""}`);
      if (hold.reopen) pipeline.reopen(hold.released);
    }
    // Job targets are chosen on the chain's clock, never wall clock: the
    // validator reads the same tip slot, or a later one, when the block lands.
  server.setTip(toStratumTip(state, provider.slotToUnix(Core.Slot(chainSlot))));
}

/**
 * The tip, by reference, from the followed view.
 *
 * ~3 ms against the address walk's 8-30 s. `undefined` when there is no
 * followed view or the output it names has gone — `submitBlock` then falls back
 * to the walk, because a stale view must not cost a block that was won.
 */
async function followedTip() {
  const tip = followState.follower?.tip;
  if (!tip) return undefined;
  const [txId, index] = tip.ref.split("#");
  return readTipAt(provider, { txId: txId!, index: Number(index) });
}

/**
 * A followed block moved the tip. No chain query on the tip itself.
 *
 * **Everything here is inside the catch.** This is driven from the follower's
 * change callback as `() => void onFollowedTip()`, so an escaping rejection is
 * unhandled and Node exits the process — which is exactly what killed a mining
 * box at 03:00 when `checkWallet`'s address walk exceeded its 30 s timeout. The
 * poll path had this protection; moving `checkWallet` onto the followed path left it
 * behind. A failed wallet check must cost a log line, never the node.
 */
async function onFollowedTip(): Promise<void> {
  try {
    const follower = followState.follower;
    const tip = follower?.tip;
    const point = follower?.state.point;
    if (!tip || !point) return;

    const snapshot = pipeline.snapshot();
    applyTip(tip.state, point.slot, snapshot);
    await checkWallet();
  } catch (err) {
    // The tip itself is already applied, or was never read; either way the
    // watchdog is what decides whether this node should still serve work.
    log(`followed tip handling failed: ${(err as Error).message}`);
  }
}

async function poll(): Promise<void> {
  // Taken before the read: a submission that finishes while it is in flight
  // would otherwise make the pre-block tip look like a rollback.
  const snapshot = pipeline.snapshot();
  try {
    const [{ state }, chain] = await Promise.all([readTip(provider, artifacts), provider.getTip()]);
    applyTip(state, chain.slot, snapshot);
    await checkWallet();
  } catch (err) {
    log(`tip poll failed: ${(err as Error).message}`);
    const unread = Date.now() - lastGoodPoll;
    if (unread > staleAfterMs) {
      server.clearTip(`no tip read for ${Math.round(unread / 1000)}s`);
    }
  }
}

/**
 * How often the followed view is audited against the chain.
 *
 * A derived view can drift where a direct query cannot, so the expensive query
 * stays — off the critical path, as the thing that checks the cheap one.
 * Disagreement is a bug in the follower and is said loudly rather than quietly
 * corrected.
 */
const RECONCILE_MS = 600_000;

async function reconcileFollower(): Promise<void> {
  const follower = followState.follower;
  if (!follower) return;
  try {
    const [{ utxo, state }, chain] = await Promise.all([
      readTip(provider, artifacts),
      provider.getTip(),
    ]);
    const point: Point = { slot: chain.slot, id: chain.id };
    const result = follower.reconcile({
      tip: {
        ref: refOf(utxo),
        lovelace: utxo.output().amount().coin(),
        state,
        point,
      },
      funding: new Map(follower.state.funding),
      point,
      height: chain.height,
    });
    if (!result.agreed) log(`FOLLOWER DISAGREED WITH THE CHAIN: ${result.detail}`);
    // The tip may have moved while this ran; applying it costs nothing.
    await onFollowedTip();
  } catch (err) {
    log(`follower reconcile failed: ${(err as Error).message}`);
  }
}

/**
 * How far the followed view may fall behind Cardano's tip, in slots.
 *
 * Measured against the chain, not against the clock. The first version of this
 * keyed on "no block applied for `staleAfterMs`" and dropped miners every few
 * minutes, because Cardano block arrival is a Poisson process with a ~20 s mean
 * — a gap over 60 s happens about 5% of the time, and a quiet chain is not a
 * broken follower. Comparing slots tells the two apart: if the chain has not
 * moved either, the follower is exactly where it should be.
 */
const MAX_FOLLOW_LAG_SLOTS = 180;

/**
 * Stop serving work when the followed view falls behind the chain.
 *
 * The poll path got this for free: a failed read logged and, past
 * `staleAfterMs`, cleared the tip. A follower has no failing read to hang it
 * on, and without something here a wedged follower leaves the server handing
 * out jobs for a height won minutes ago — a mining box did exactly that at
 * 02:06:26, which is worse than the latency the follower removes. Silence is
 * not evidence that the chain has not moved.
 *
 * The check costs one `queryLedgerState/tip`, ~3 ms. It is deliberately not the
 * address walk: asking "where is the chain" must never be as expensive as the
 * thing it is guarding.
 */
async function watchdog(): Promise<void> {
  const point = followState.follower?.state.point;
  if (!point) return;
  try {
    const chainSlot = await provider.getTipSlot();
    const behind = chainSlot - point.slot;
    if (behind > MAX_FOLLOW_LAG_SLOTS) {
      server.clearTip(`follower ${behind} slots behind the chain`);
    }
  } catch (err) {
    // A tip we cannot read says nothing about the follower. The chain being
    // unreachable is its own problem and the reconcile timer reports it.
    log(`watchdog could not read the chain: ${(err as Error).message}`);
  }
}

let timer: NodeJS.Timeout;
let guard: NodeJS.Timeout | undefined;
if (useFollower) {
  await startFollower();
  await onFollowedTip();
  // No tip poll: the tip arrives with the block that moved it. The timer is the
  // audit, and `checkWallet`'s own 60 s throttle still governs that.
  timer = setInterval(() => void reconcileFollower(), RECONCILE_MS);
  guard = setInterval(() => void watchdog(), Math.max(15_000, Math.floor(staleAfterMs / 4)));
} else {
  await poll();
  timer = setInterval(() => void poll(), pollMs);
}

const shutdown = async () => {
  clearInterval(timer);
  if (guard) clearInterval(guard);
  await followState.close?.();
  await server.close();

  // Let a submitted block finish confirming before anything is written. The
  // transaction is already on the wire, so it lands whatever we do here —
  // but the credit happens after confirmation, so exiting first flushed a
  // ledger that would never record it, and the miner's share was gone for
  // good. Bounded, because a chain that has stopped answering must not hold
  // the process open: a credit lost to a timeout is no worse than the credit
  // lost to exiting, and waiting forever is worse than both.
  if (pipeline.inFlight > 0) {
    log(`waiting for ${pipeline.inFlight} submission(s) in flight before shutting down…`);
    await Promise.race([
      pipeline.drain(),
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_DRAIN_MS).unref?.()),
    ]);
  }

  // Flush before the socket goes: an open endpoint's miners are anonymous and
  // cannot be asked to re-earn credit lost to a restart.
  ledger?.close();
  await provider.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
