/**
 * The hashing loop, as a worker thread.
 *
 * Shared by both miners — `mine.ts`, which builds work from the chain, and
 * `stratum-miner.ts`, which gets it from a pool — so there is exactly one copy
 * of the thing that decides what counts as a solution. Two copies would be two
 * chances to disagree with the validator about it.
 *
 * Each worker owns a distinct extranonce2 prefix (its id in the leading byte),
 * so workers search disjoint spaces and never need to coordinate. Within a
 * prefix it walks a counter, and for each counter value the whole 32-bit nonce
 * range, recomputing the merkle root when the extranonce changes.
 */

import { parentPort, receiveMessageOnPort, workerData } from "node:worker_threads";

import { merkleRoot } from "../what/coinbase.js";
import { fromHex, sha256d, toHex } from "../what/hash.js";
import { meetsTargetBytes, targetToBytes } from "../what/target.js";

export interface HashWorkerInput {
  /**
   * Which job this work belongs to, echoed back on every hit.
   *
   * Workers outlive jobs — a job change posts new work rather than replacing
   * the thread — so a hit found just before the switch must still be
   * attributed to the job it was mined against, not to whichever job happens
   * to be current when the main thread sees it.
   */
  jobId: string;
  /** 80-byte header hex. Merkle root and nonce are overwritten as it searches. */
  headerTemplate: string;
  /** Coinbase either side of the extranonce. */
  coinb1: string;
  coinb2: string;
  /** Fixed extranonce prefix from the pool. Empty when mining directly. */
  extranonce1: string;
  /** How many bytes of extranonce this miner supplies. */
  extranonce2Size: number;
  /** Report every hash at or below this. Decimal, because it exceeds 2^53. */
  reportTarget: string;
  workerId: number;
}

/** A hash worth telling the main thread about. */
export interface HashHit {
  kind: "hit";
  /** The job this was mined against, which may no longer be current. */
  jobId: string;
  header: string;
  coinbase: string;
  hash: string;
  nonce: number;
  extranonce2: string;
}

export interface HashProgress {
  kind: "progress";
  hashes: number;
}

if (parentPort && workerData) {
  const port = parentPort;

  // Hashes are counted across every job this thread ever works on, because
  // the thread is not replaced when the job changes and the main thread reads
  // these as a running total.
  let hashes = 0;
  let work = workerData as HashWorkerInput;

  /**
   * Take new work if any is waiting, without yielding.
   *
   * The search is a tight synchronous loop, so an `on("message")` handler
   * would never run — the event loop is never reached. `receiveMessageOnPort`
   * polls the port instead and returns immediately either way, which is what
   * lets one thread outlive a job.
   */
  const takeNewWork = (): boolean => {
    const next = receiveMessageOnPort(port);
    if (next === undefined) return false;
    work = next.message as HashWorkerInput;
    return true;
  };

  for (;;) {
    const target = targetToBytes(BigInt(work.reportTarget));
    const coinb1 = fromHex(work.coinb1);
    const coinb2 = fromHex(work.coinb2);
    const extranonce1 = fromHex(work.extranonce1);
    const header = fromHex(work.headerTemplate);
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);

    if (work.extranonce2Size < 1) throw new Error("extranonce2 needs at least one byte");

    const extranonce2 = new Uint8Array(work.extranonce2Size);
    const coinbase = new Uint8Array(
      coinb1.length + extranonce1.length + extranonce2.length + coinb2.length,
    );
    coinbase.set(coinb1, 0);
    coinbase.set(extranonce1, coinb1.length);
    coinbase.set(coinb2, coinb1.length + extranonce1.length + extranonce2.length);
    const extranonceAt = coinb1.length + extranonce1.length;

    const jobId = work.jobId;
    const workerId = work.workerId;
    let counter = 0n;
    let replaced = false;

    while (!replaced) {
      // One byte of worker id, the rest a counter: disjoint per worker.
      extranonce2[0] = workerId;
      for (let i = 1; i < extranonce2.length; i++) {
        extranonce2[i] = Number((counter >> BigInt((i - 1) * 8)) & 0xffn);
      }
      coinbase.set(extranonce2, extranonceAt);
      header.set(merkleRoot(coinbase), 36);

      for (let nonce = 0; nonce <= 0xffffffff; nonce++) {
        view.setUint32(76, nonce, true);
        const hash = sha256d(header);
        hashes++;

        if (meetsTargetBytes(hash, target)) {
          port.postMessage({
            kind: "hit",
            jobId,
            header: toHex(header),
            coinbase: toHex(coinbase),
            hash: toHex(hash),
            nonce,
            extranonce2: toHex(extranonce2),
          } satisfies HashHit);
        }

        if ((hashes & 0xfffff) === 0) {
          port.postMessage({ kind: "progress", hashes } satisfies HashProgress);
        }

        // Often enough that a new job is picked up in well under a second at
        // any plausible single-thread rate, rare enough not to matter against
        // two SHA-256 compressions.
        if ((hashes & 0x3fff) === 0 && takeNewWork()) {
          replaced = true;
          break;
        }
      }
      if (!replaced) counter += 1n;
    }
  }
}
