/**
 * A CPU miner that talks Stratum, so the pool path can be exercised without
 * hardware.
 *
 *   npm run stratum-miner -- --url stratum+tcp://127.0.0.1:3333 --payout addr_test1...
 *
 * This is the only thing that tests the wire in both directions. `mine.ts`
 * builds its own work from the chain, so it cannot disagree with itself; this
 * assembles the header purely from what `mining.notify` sent — including
 * decoding the prevhash byte order — and the pool then grades the result
 * against the header *it* would have built. If the two disagree about any
 * field's byte order, the server stays healthy-looking and accepts nothing,
 * which is the failure mode the README warns about.
 *
 * Shares are what make that visible quickly: the pool sets a difficulty far
 * below the block target, so an accepted share arrives in seconds and proves
 * the wire agrees, long before a block that costs ~2^32 hashes.
 *
 * ## It checks who the work pays
 *
 * Stratum is plaintext, and a rig hashes whatever it is handed. An attacker
 * between a miner and an endpoint can rewrite the username in
 * `mining.authorize`, and the endpoint then commits *their* address: shares are
 * accepted, nothing looks wrong, and the miner finds out by noticing rewards
 * that never arrive. A dishonest operator needs no attacker at all.
 *
 * The endpoint cannot catch this — it builds the coinbase from the username it
 * received, so comparing the two confirms its own work. The **miner** can,
 * because `mining.notify` sends `coinb1` and the committed address is inside
 * it. So this refuses such a job rather than hashing it, and it is the only
 * miner here that can: firmware will not, and `OPERATING.md` says what a miner
 * with hardware that cannot check should do instead.
 */

import { connect } from "node:net";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { displayHash, equal, fromHex, toHex } from "../what/hash.js";
import { parseCoinbase } from "../what/coinbase.js";
import { addressToCommitment } from "../chain/plutus.js";
import { Core } from "@blaze-cardano/sdk";
import { decodeBits } from "../what/target.js";
import { decodePrevHash, shareDifficultyTarget, type PrevHashOrder } from "../stratum/wire.js";
import type { HashHit, HashProgress, HashWorkerInput } from "./hash-worker.js";

const WORKER = join(dirname(fileURLToPath(import.meta.url)), "hash-worker.ts");

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const url = arg("url", "stratum+tcp://127.0.0.1:3333")!;
const payout = arg("payout");
const password = arg("password", "x")!;
const workerCount = Number(arg("workers", String(Math.max(1, availableParallelism() - 2))));
const prevHashOrder = (arg("prevhash-order", "swab32") ?? "swab32") as PrevHashOrder;

/**
 * The commitment bytes this miner is owed, from the address it authorized with.
 *
 * No network argument: the address carries its own, and `addressToCommitment`
 * re-decodes from the encoded bytes rather than the in-memory props, which is
 * what makes a script stake credential survive the comparison (design.md §B
 * PP-04).
 */
function owedCommitment(): Uint8Array {
  return addressToCommitment(Core.Address.fromBech32(payout!.trim()));
}

/**
 * Does this job's coinbase commit the address this miner authorized with?
 *
 * `coinb1` runs from the `WHAT` tag to the datum commitment, with the
 * extranonce immediately after it, so it holds the committed address whole and
 * `parseCoinbase` reads it without the rest of the job.
 */
function commitsPayout(coinb1: Uint8Array): boolean {
  try {
    return equal(parseCoinbase(coinb1).address, owedCommitment());
  } catch {
    // A coinbase this miner cannot parse is one it cannot check, and an
    // unverifiable job is refused for the same reason a wrong one is.
    return false;
  }
}

if (!payout) {
  console.error(
    "usage: npm run stratum-miner -- --payout <addr_test1...> [--url stratum+tcp://host:port]\n" +
      "       [--workers N] [--prevhash-order swab32|raw|reversed]",
  );
  process.exit(1);
}

const parsed = new URL(url.replace(/^stratum\+tcp:\/\//, "tcp://"));
const host = parsed.hostname;
const port = Number(parsed.port || 3333);

const stamp = () => new Date().toISOString().slice(11, 19);
const log = (line: string) => console.log(`${stamp()} ${line}`);

interface Job {
  id: string;
  prevHash: Uint8Array;
  coinb1: Uint8Array;
  coinb2: Uint8Array;
  version: number;
  nbits: Uint8Array;
  ntime: string;
  target: bigint;
}

let extranonce1 = fromHex("");
let extranonce2Size = 4;
let shareTarget = shareDifficultyTarget(1);
let job: Job | undefined;
let workers: Worker[] = [];
let nextId = 1;
const inFlight = new Map<number, string>();
let accepted = 0;
let rejected = 0;
/** Hashes finished on jobs already abandoned, so the rate survives a new job. */
let retiredHashes = 0;
let hashes = 0;
const started = Date.now();

const socket = connect({ host, port });
socket.setNoDelay(true);

function send(method: string, params: unknown[]): number {
  const id = nextId++;
  socket.write(JSON.stringify({ id, method, params }) + "\n");
  return id;
}

function stopWorkers(): void {
  for (const w of workers) void w.terminate();
  workers = [];
  // Each worker counts from zero, so bank the total before discarding them or
  // the reported rate collapses.
  retiredHashes = hashes;
}

/** Hashes reported by each live worker, as a running total. */
const counted: number[] = [];

/**
 * Jobs a hit may still be attributed to, by id.
 *
 * Workers outlive jobs now, so a hit can arrive for the job that was current
 * when it was found rather than the one current when it lands. Submitting it
 * under the new job's id and ntime would be a guaranteed rejection.
 */
const liveJobs = new Map<string, Job>();

/**
 * Build the header template from the notify fields alone and start hashing.
 *
 * Nothing here consults the chain: that is the point. The prevhash is decoded
 * with the configured order, and if that order is wrong every hash will be
 * computed over a header the pool never meant, and no share will ever land.
 */
function startJob(j: Job): void {
  const header = new Uint8Array(80);
  const view = new DataView(header.buffer);
  view.setUint32(0, j.version, true);
  header.set(decodePrevHash(j.prevHash, prevHashOrder), 4);
  // merkle root is filled in per extranonce by the worker
  view.setUint32(68, Number.parseInt(j.ntime, 16), true);
  header.set(j.nbits, 72);

  // Keep only the jobs a hit could still be arriving for. Two is ample: the
  // one being mined and the one it just replaced.
  liveJobs.set(j.id, j);
  while (liveJobs.size > 2) liveJobs.delete(liveJobs.keys().next().value!);

  const workFor = (id: number): HashWorkerInput => ({
    jobId: j.id,
    headerTemplate: toHex(header),
    coinb1: toHex(j.coinb1),
    coinb2: toHex(j.coinb2),
    extranonce1: toHex(extranonce1),
    extranonce2Size,
    // Report at the pool's share difficulty; blocks are a subset.
    reportTarget: shareTarget.toString(),
    workerId: id,
  });

  // Hand the new work to the threads already running rather than replacing
  // them. Spawning six workers under tsx costs seconds, and the pool re-issues
  // a job on every tip move and every vardiff step — so tearing them down each
  // time left the miner hashing in bursts with dead air between them.
  if (workers.length === workerCount) {
    for (let id = 0; id < workerCount; id++) workers[id]!.postMessage(workFor(id));
    log(
      `job ${j.id} on ${displayHash(j.prevHash).slice(0, 16)}…  ` +
        `block target 2^${j.target.toString(2).length - 1}, ${workerCount} workers`,
    );
    return;
  }

  stopWorkers();
  counted.length = 0;

  for (let id = 0; id < workerCount; id++) {
    counted.push(0);
    const worker = new Worker(WORKER, {
      workerData: workFor(id) satisfies HashWorkerInput,
      execArgv: ["--import", "tsx"],
    });

    worker.on("message", (msg: HashHit | HashProgress) => {
      if (msg.kind === "progress") {
        counted[id] = msg.hashes;
        hashes = retiredHashes + counted.reduce((a, b) => a + b, 0);
        return;
      }
      // Attribute the hit to the job it was mined against, not whichever is
      // current now: the two differ for the few thousand hashes between a
      // job being posted and a worker picking it up.
      const mined = liveJobs.get(msg.jobId);
      if (mined === undefined) return;
      const isBlock = BigInt("0x" + toHex(fromHex(msg.hash).reverse())) <= mined.target;
      const submitId = send("mining.submit", [
        payout,
        mined.id,
        msg.extranonce2,
        mined.ntime,
        msg.nonce.toString(16).padStart(8, "0"),
      ]);
      inFlight.set(submitId, msg.hash);
      if (isBlock) log(`BLOCK ${displayHash(fromHex(msg.hash))}`);
    });

    worker.on("error", (err) => log(`worker ${id}: ${err.message}`));
    workers.push(worker);
  }

  log(
    `job ${j.id} on ${displayHash(j.prevHash).slice(0, 16)}…  ` +
      `block target 2^${j.target.toString(2).length - 1}, ${workerCount} workers`,
  );
}

socket.on("connect", () => {
  log(`connected to ${host}:${port}`);
  send("mining.subscribe", ["what-cpu-miner/0.1"]);
});

let buffer = "";
socket.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let at: number;
  while ((at = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (line) handle(line);
  }
});

function handle(line: string): void {
  let msg: { id?: number; result?: unknown; error?: unknown[]; method?: string; params?: unknown[] };
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === "mining.set_difficulty") {
    const difficulty = Number((msg.params ?? [])[0]);
    shareTarget = shareDifficultyTarget(difficulty);
    log(`share difficulty ${difficulty}`);
    return;
  }

  if (msg.method === "mining.notify") {
    const p = (msg.params ?? []) as string[];
    const coinb1 = fromHex(String(p[2]));
    const coinb2 = fromHex(String(p[3]));
    // **Does this job pay me?**
    //
    // Stratum is plaintext and a rig hashes whatever it is handed, so an active
    // attacker between a miner and an endpoint can rewrite the username in
    // `mining.authorize` and have the endpoint commit *their* address. Shares
    // are accepted, nothing looks wrong, and the miner finds out by noticing
    // rewards that never arrive. A pool operator can do the same with no
    // attacker involved.
    //
    // The committed address is in `coinb1`, so the check needs nothing the
    // miner does not already have — and this is the only miner in the project,
    // so it is the only one that can demonstrate it. Firmware will not.
    //
    // Fatal rather than a warning: hashing a job that pays somebody else is
    // worse than not mining, and the whole point of checking is that nothing
    // downstream will notice.
    if (!commitsPayout(coinb1)) {
      log(
        `REFUSING JOB ${String(p[0])}: its coinbase does not commit ${payout}.\n` +
          `  The endpoint is building work that pays somebody else. Either it is\n` +
          `  misconfigured, or something rewrote your username in transit —\n` +
          `  Stratum is plaintext. Stopping rather than hashing for them.`,
      );
      process.exit(1);
    }
    // notify carries nbits big-endian, like version and ntime. Reverse it once
    // here, and derive everything from that one value: parsing p[6] a second
    // time would silently hand decodeBits the unreversed bytes.
    const nbits = fromHex(String(p[6])).reverse();
    startJob({
      id: String(p[0]),
      prevHash: fromHex(String(p[1])),
      coinb1,
      coinb2,
      version: Number.parseInt(String(p[5]), 16),
      nbits,
      ntime: String(p[7]),
      target: decodeBits(nbits),
    });
    return;
  }

  if (msg.id === 1) {
    // mining.subscribe result: [[subscriptions], extranonce1, extranonce2_size]
    const result = msg.result as [unknown, string, number];
    extranonce1 = fromHex(result[1]);
    extranonce2Size = result[2];
    log(`extranonce1 ${result[1]}, extranonce2 ${extranonce2Size} bytes`);
    send("mining.authorize", [payout, password]);
    return;
  }

  if (msg.id === 2) {
    if (msg.result === true) log(`authorized as ${payout}`);
    else {
      log(`AUTHORIZATION REFUSED: ${JSON.stringify(msg.error)}`);
      process.exit(1);
    }
    return;
  }

  if (msg.id !== undefined && inFlight.has(msg.id)) {
    const hash = inFlight.get(msg.id)!;
    inFlight.delete(msg.id);
    if (msg.result === true) {
      accepted++;
      log(`share accepted (${accepted} ok / ${rejected} bad)  ${displayHash(fromHex(hash)).slice(0, 20)}…`);
    } else {
      rejected++;
      log(`share REJECTED: ${JSON.stringify(msg.error)}`);
    }
  }
}

socket.on("error", (err) => {
  log(`socket error: ${err.message}`);
  process.exit(1);
});
socket.on("close", () => {
  log("disconnected");
  stopWorkers();
  process.exit(0);
});

setInterval(() => {
  const rate = hashes / ((Date.now() - started) / 1000);
  log(`${(hashes / 1e6).toFixed(0)}M hashes, ${(rate / 1e6).toFixed(2)} MH/s, ${accepted} accepted`);
}, 30_000).unref();

process.on("SIGINT", () => {
  stopWorkers();
  socket.destroy();
  process.exit(0);
});
