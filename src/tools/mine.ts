/**
 * A reference CPU miner.
 *
 * Not a serious miner — the point of WHAT is that Bitcoin ASICs can mine it
 * over Stratum — but a real one, useful for a devnet, for proving the byte
 * order a header is assembled in, and for mining a chain's first block before
 * any hardware has shown up.
 *
 *   npm run mine -- --payout <addr_test1...> [--submit] [--workers 8]
 *
 * It reads the tip from the chain, builds the coinbase committing `--payout`,
 * and hashes with `worker_threads`. Each worker owns a distinct extranonce
 * prefix, so they search disjoint spaces with no coordination. The solution is
 * written to `solutions/<height>.json`; `--submit` also sends it.
 *
 * At the pow limit a block is ~2^32 hashes, which is a few minutes of a laptop
 * and a few milliseconds of a Bitaxe.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { buildCoinbase } from "../what/coinbase.js";
import { displayHash, fromHex, toHex } from "../what/hash.js";
import { serialiseHeader } from "../what/header.js";
import { encodeBits, expectedHashes, roundToBits } from "../what/target.js";
import type { HashHit, HashProgress, HashWorkerInput } from "./hash-worker.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

interface Solution {
  header: string;
  coinbase: string;
  hash: string;
}

// ## Main side

{
  const arg = (name: string, fallback?: string): string | undefined => {
    const at = process.argv.indexOf(`--${name}`);
    return at >= 0 ? process.argv[at + 1] : fallback;
  };

  const payout = arg("payout");
  const network = arg("network", "devnet")!;
  const ogmiosUrl = arg("ogmios", "ws://127.0.0.1:1337")!;
  const workerCount = Number(arg("workers", String(Math.max(1, availableParallelism() - 2))));
  const shouldSubmit = process.argv.includes("--submit");
  const keyPath = arg("key", "operator.skey")!;

  if (!payout) {
    console.error(
      "usage: npm run mine -- --payout <addr_test1...> [--submit] [--workers N]\n" +
        "       [--network devnet] [--key <hot.skey>]",
    );
    process.exit(1);
  }

  // Imported lazily so the worker branch above never pulls in Cardano code.
  const { OgmiosProvider } = await import("../chain/ogmios.js");
  const { loadArtifacts, networkIdOf } = await import("./blueprint.js");
  const { readTip } = await import("../chain/tip.js");
  const { bech32ToCommitment } = await import("../chain/plutus.js");
  const { allowedTarget } = await import("../what/difficulty.js");

  const artifacts = loadArtifacts(network);
  const provider = new OgmiosProvider({ url: ogmiosUrl, networkId: networkIdOf(network) });
  await provider.connect();

  const { state } = await readTip(provider, artifacts);
  const height = state.blockNumber + 1;

  // Target at the tip's own attested time. The in-flight rule only loosens, so
  // a target chosen now stays valid however long the search takes.
  const target = roundToBits(allowedTarget(state.baseTarget, 0));

  const commitment = bech32ToCommitment(payout, networkIdOf(network));
  const coinb1 = buildCoinbase({ height, address: commitment, extranonce: new Uint8Array() });
  const headerTemplate = serialiseHeader({
    version: 4,
    prevHash: state.currentHash,
    merkleRoot: new Uint8Array(32), // replaced per extranonce by the worker
    time: Math.floor(Date.now() / 1000),
    target,
    nonce: 0,
  });

  console.log(`mining WHAT block ${height} on ${network}`);
  console.log(`  parent    ${displayHash(state.currentHash)}`);
  console.log(`  payout    ${payout}`);
  const expected = expectedHashes(target);
  console.log(
    `  target    ${toHex(encodeBits(target))} (~${(Number(expected) / 1e9).toFixed(2)}B hashes expected)`,
  );
  console.log(`  workers   ${workerCount}`);

  const started = Date.now();
  const counted = new Array<number>(workerCount).fill(0);

  const solution = await new Promise<Solution>((resolve, reject) => {
    const workers: Worker[] = [];
    const worker_path = join(dirname(fileURLToPath(import.meta.url)), "hash-worker.ts");

    for (let id = 0; id < workerCount; id++) {
      const worker = new Worker(worker_path, {
        workerData: {
          // Mining directly from the chain, so there is one job per height
          // and no pool to agree a job id with.
          jobId: `height-${height}`,
          headerTemplate: toHex(headerTemplate),
          coinb1: toHex(coinb1),
          coinb2: "",
          extranonce1: "",
          extranonce2Size: 8,
          // Mining directly, so the only thing worth reporting is a block.
          reportTarget: target.toString(),
          workerId: id,
        } satisfies HashWorkerInput,
        // tsx needs to transpile the worker entry too.
        execArgv: ["--import", "tsx"],
      });

      worker.on("message", (msg: HashHit | HashProgress) => {
        if (msg.kind === "progress") {
          counted[id] = msg.hashes;
          const total = counted.reduce((a, b) => a + b, 0);
          const seconds = (Date.now() - started) / 1000;
          process.stdout.write(
            `\r  ${(total / 1e6).toFixed(0)}M hashes, ${(total / seconds / 1e6).toFixed(2)} MH/s, ${seconds.toFixed(0)}s   `,
          );
        } else {
          for (const w of workers) void w.terminate();
          resolve(msg);
        }
      });
      worker.on("error", reject);
      workers.push(worker);
    }
  });

  const elapsed = (Date.now() - started) / 1000;
  console.log(`\n\nBLOCK FOUND in ${elapsed.toFixed(0)}s`);
  console.log(`  hash      ${displayHash(fromHex(solution.hash))}`);
  console.log(`  header    ${solution.header}`);

  mkdirSync(join(root, "solutions"), { recursive: true });
  const path = join(root, "solutions", `${network}-${height}.json`);
  writeFileSync(
    path,
    JSON.stringify({ height, ...solution, payout, foundAt: new Date().toISOString() }, null, 2) +
      "\n",
  );
  console.log(`  saved     ${path}`);

  if (shouldSubmit) {
    const { Blaze } = await import("@blaze-cardano/sdk");
    const { walletFromSigningKey } = await import("../chain/wallet.js");
    const { blockTransaction } = await import("../submit/transactions.js");

    const wallet = await walletFromSigningKey(keyPath, provider, networkIdOf(network));
    const blaze = await Blaze.from(provider, wallet);
    const { utxo } = await readTip(provider, artifacts);

    console.log("\nsubmitting...");
    const { txId, next } = await blockTransaction(
      blaze,
      provider,
      artifacts,
      utxo,
      {
        header: fromHex(solution.header),
        coinbase: fromHex(solution.coinbase),
        hash: fromHex(solution.hash),
      },
    );
    console.log(`  tx        ${txId}`);
    console.log(`  height    ${next.blockNumber}`);
    console.log(`  next T    ${next.baseTarget}`);
  }

  await provider.close();
  process.exit(0);
}
