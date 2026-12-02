/**
 * Turning a found share into a confirmed WHAT block.
 *
 * Lifted out of `main.ts` so the collector and the single-process node run the
 * same code rather than two copies that drift. Everything Cardano-shaped lives
 * here; the state machine that decides *whether* to call it is
 * `./pipeline.js`.
 */

import { Core, type Blaze, type Wallet } from "@blaze-cardano/sdk";

import type { OgmiosProvider } from "../chain/ogmios.js";
import type { State } from "../chain/plutus.js";
import { readTip, type ChainTip } from "../chain/tip.js";
import type { Artifacts } from "../tools/blueprint.js";
import { toHex } from "../what/hash.js";
import type { ResultReason } from "../tiplink/protocol.js";
import { confirmBeforeSlot } from "./confirm.js";
import {
  InsufficientFunds,
  blockTransaction,
  describeTrace,
  newBuildTrace,
  type PrepayFunder,
} from "./transactions.js";

/**
 * How many times one solution is built and sent before it is given up.
 *
 * A found block stays good for as long as the tip it extends is still the tip,
 * and a block spends nothing but the tip and this node's own ada, so nobody
 * else can invalidate it short of winning the height. A failure that leaves the
 * tip where it was is therefore transient — a transaction that expired
 * unconfirmed, a wallet UTxO spent by the previous block — and one rebuild is
 * worth it, since throwing the solution away hands the height back to work that
 * may take minutes to find again.
 *
 * The retry is also strictly better placed than it was. It now fires when the
 * chain passes the transaction's validity bound rather than up to 30 s later, so
 * the rebuilt transaction gets its full span against a tip that has moved less.
 */
export const SUBMIT_ATTEMPTS = 2;

/**
 * Backstop for a confirmation wait, in milliseconds.
 *
 * **Not** the normal way a wait ends. A block transaction dies at its own
 * validity bound and the chain says when that is, so `confirmBeforeSlot` waits
 * on the chain's slot and this only fires when the tip cannot be read at all.
 * It sits above `MAX_VALIDITY_SPAN` on purpose: a cap below the span would
 * reintroduce the bug this replaced, where the node stopped waiting on its own
 * clock and disagreed with the ledger about whether the transaction was still
 * alive.
 */
export const CONFIRM_CAP_MS = 180_000;

/** The 80-byte header, its hash, and the coinbase its merkle root commits. */
export interface FoundBlock {
  header: Uint8Array;
  hash: Uint8Array;
  coinbase: Uint8Array;
}

export interface BlockOutcome {
  ok: boolean;
  txid?: string;
  reason?: ResultReason;
  /** For the log. Never parsed by a peer. */
  detail?: string;
  /** The chain state this block created. Present exactly when `ok`. */
  next?: State;
}

export interface SubmitDeps {
  blaze: Blaze<OgmiosProvider, Wallet>;
  provider: OgmiosProvider;
  artifacts: Artifacts;
  log: (line: string) => void;
  /**
   * How to read the tip, when something cheaper than an address walk is known.
   *
   * Defaults to `readTip`, which filters the script address — 8–30 s on Preview
   * under mining load, because there is no index. A `ChainFollower` knows the
   * tip's output reference and can answer in ~3 ms. Returning `undefined` means
   * "I thought I knew and I was wrong", and this falls back to the walk rather
   * than refusing to submit a block it has already won.
   */
  readChainTip?: () => Promise<ChainTip | undefined>;
}

/**
 * Build, send and confirm the block transaction for one solution.
 *
 * Returns rather than throws, because every caller needs to tell a stale
 * solution (drop it, reopen nothing) from a failed one (reopen the height) from
 * a confirmed one (tell the miners, credit the shares), and an exception
 * flattens all three.
 */
export async function submitBlock(
  deps: SubmitDeps,
  found: FoundBlock,
  height: number,
  miner: string,
  /** Draw this block's cost from the miner's prepay instead of the wallet. */
  funder?: PrepayFunder,
): Promise<BlockOutcome> {
  const { blaze, provider, artifacts, log } = deps;
  const ours = toHex(found.hash);

  // Cheap read first, the address walk as the fallback. The fallback matters:
  // a followed view that has gone stale must not cost a block that was won.
  const currentTip = async (): Promise<ChainTip> =>
    (await deps.readChainTip?.()) ?? (await readTip(provider, artifacts));

  for (let attempt = 1; attempt <= SUBMIT_ATTEMPTS; attempt++) {
    // Re-read the tip rather than trusting the job: between the job being
    // issued and the share arriving, the chain may have moved, and spending a
    // stale tip is a guaranteed rejection. On a retry this is also the test of
    // whether retrying still makes sense.
    const { utxo, state } = await currentTip();

    if (state.blockNumber + 1 !== height) {
      // An earlier attempt can still turn out to have landed. If it was ours,
      // it paid, so it is settled like any other confirmation.
      //
      // Two ways to arrive here, and the new wait does not close either. The
      // confirmation probe reads the tip output by reference, so a block that
      // landed and was then extended by the *next* WHAT block reads as absent;
      // and an `unreadable` outcome says nothing about where the chain got to.
      // Only `expired` is provably terminal — the ledger will not take that
      // transaction again — and even then the chain state is what decides,
      // which is what this reads.
      if (state.blockNumber === height && toHex(state.currentHash) === ours) {
        log(`block ${height} CONFIRMED late, from an earlier attempt`);
        return { ok: true, next: state, detail: "confirmed late" };
      }
      const detail =
        attempt === 1
          ? `stale: chain at ${state.blockNumber}, solution for ${height} from ${miner}`
          : `the chain moved to ${state.blockNumber} while retrying ${height}`;
      log(`block ${height}: ${detail}, dropping`);
      return { ok: false, reason: "stale", detail };
    }

    // Outside the `try`, so the catch can still say what the build was doing.
    // Height 36 on Preview failed after 73 unexplained seconds with nothing
    // logged between the find and the error; this is that gap closed.
    const trace = newBuildTrace();

    try {
      const { txId, next, validUntil } = await blockTransaction(
        blaze,
        provider,
        artifacts,
        utxo,
        { header: found.header, coinbase: found.coinbase, hash: found.hash },
        funder,
        trace,
      );
      log(`block ${height} submitted${attempt > 1 ? ` (attempt ${attempt})` : ""}: ${txId}`);
      log(`  build: ${describeTrace(trace)}`);

      const id = Core.TransactionId(txId);
      const result = await confirmBeforeSlot(
        {
          onChain: () => provider.isOnChain(id),
          tipSlot: () => provider.getTipSlot(),
        },
        validUntil,
        { capMs: CONFIRM_CAP_MS },
      );
      if (result.outcome === "confirmed") return { ok: true, txid: txId, next };

      // Two different events, said differently on purpose. `expired` means the
      // transaction was accepted for submission and the chain then moved past
      // its deadline without including it — which is a propagation or inclusion
      // problem, not a problem with this node's clock or its wallet, and it is
      // the one worth waking up for. `unreadable` means we lost sight of the
      // chain and cannot say which happened.
      if (result.outcome === "expired") {
        log(
          `block ${height} expired unconfirmed: submitted but not included by slot ` +
            `${validUntil}, chain now at ${result.tipSlot}`,
        );
      } else {
        log(
          `block ${height} confirmation unreadable: no tip slot within ${CONFIRM_CAP_MS}ms` +
            (result.tipSlot === undefined ? "" : `, last seen at ${result.tipSlot}`),
        );
      }
    } catch (err) {
      if (err instanceof InsufficientFunds) {
        // Not worth a second attempt: the wallet will not gain ada in the
        // milliseconds a retry takes, and every further solution at this height
        // would fail the same way. The caller stops serving instead.
        //
        // Said over three lines on purpose. This is the message an operator
        // reads at three in the morning, and the useful part is not what went
        // wrong but which of the two fixes applies.
        log(`block ${height} NOT SUBMITTED — this wallet cannot pay for it.`);
        log(
          `  spendable ${(Number(err.spendable) / 1e6).toFixed(2)} ADA, ` +
            `needed ${(Number(err.needed) / 1e6).toFixed(2)} ADA` +
            (err.trapped > 0n
              ? `, plus ${(Number(err.trapped) / 1e6).toFixed(2)} ADA trapped on ` +
                `${err.trappedOutputs} WHAT output(s)`
              : ""),
        );
        log(`  to fix: ${err.remedy}`);
        return { ok: false, reason: "unfunded", detail: err.message };
      }
      log(`block ${height} attempt ${attempt} failed: ${(err as Error).message}`);
      const partial = describeTrace(trace);
      // Empty when the throw landed before the validity bound was chosen, which
      // is itself worth knowing — it rules out everything after that point.
      log(`  build: ${partial === "" ? "nothing recorded before the failure" : partial}`);

      if (inputsAlreadySpent(err)) {
        // The node says the tip is spent; our view says it is not. If the chain
        // has moved, the loop's own check says stale or confirmed-late. If it
        // has not, a pending transaction — ours from an earlier attempt, or
        // someone else's — already claims this height, and no rebuild can get
        // past it. Retrying, or reopening the height, is how the Preview run
        // re-mined block 868 for sixteen hours on 2026-11-05 while its node was
        // cut off from the network: every solution was refused this way, and nothing
        // keyed on time could see it, because the node's tip slot froze too.
        const { state } = await currentTip();
        if (state.blockNumber + 1 === height) {
          const detail = `height ${height} already claimed by a pending transaction`;
          log(`block ${height}: ${detail}`);
          return { ok: false, reason: "contested", detail };
        }
        if (attempt === SUBMIT_ATTEMPTS) {
          if (state.blockNumber === height && toHex(state.currentHash) === ours) {
            log(`block ${height} CONFIRMED late, from an earlier attempt`);
            return { ok: true, next: state, detail: "confirmed late" };
          }
          const detail = `the chain moved to ${state.blockNumber} while retrying ${height}`;
          log(`block ${height}: ${detail}, dropping`);
          return { ok: false, reason: "stale", detail };
        }
      }
    }
  }

  const detail = `given up after ${SUBMIT_ATTEMPTS} attempts`;
  log(`block ${height} ${detail}`);
  return { ok: false, reason: "failed", detail };
}

/**
 * The node refused a transaction because its inputs are already spent.
 *
 * The text is cardano-node's own mempool rejection, passed through by Ogmios
 * under the catch-all code 3997: `{"error":"All inputs are spent. Transaction
 * has probably already been included"}`. Matching on the text is the only
 * handle there is.
 */
export function inputsAlreadySpent(err: unknown): boolean {
  return err instanceof Error && /All inputs are spent/i.test(err.message);
}
