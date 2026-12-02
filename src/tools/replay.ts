/**
 * Rebuild the block log from Cardano, by hand.
 *
 *   npm run replay -- --network preview                      # from the chain's start point
 *   npm run replay -- --network devnet --from-origin
 *   npm run replay -- --network preview --from 92345678.<block id>
 *
 * **You should rarely need this.** The collector catches its own log up at
 * startup — a first start on an existing chain and a restart that spanned a
 * block both fill in by themselves, in process, from the log's own rows. See
 * `src/blocks/catchup.ts`.
 *
 * What is left for this command is the deliberate stuff:
 *
 * - rebuilding a log that was lost or deleted outright, when the collector is
 *   not the thing you want to start;
 * - writing a second copy with `--out` and comparing it against the live log,
 *   which is how you check the log against the chain rather than trusting it;
 * - catching up a chain whose artifacts carry no `startPoint`, where the
 *   history below the log's first row cannot be found without being told
 *   where to begin.
 *
 * Read-only with respect to the chain: no key, no transaction, no submission.
 *
 * ## One writer
 *
 * Stop the collector first, or write elsewhere with `--out`. Nothing here
 * takes a lock: a live collector appending while this rewrites the file would
 * leave the collector's in-memory view disagreeing with the file, and the
 * answer to that is to not do it rather than to coordinate it. By default this
 * refuses to touch a log that already holds rows — the collector's own
 * catch-up is the thing that is meant to extend one of those.
 */

import { catchUp, planCatchUp } from "../blocks/catchup.js";
import { assetKey } from "../blocks/derive.js";
import { BlockLog } from "../blocks/log.js";
import { whatFollowerConfig } from "../chain/follow-what.js";
import { OgmiosProvider } from "../chain/ogmios.js";
import { readTip } from "../chain/tip.js";
import { TOKEN_NAME } from "../what/parameters.js";
import { loadArtifacts, networkIdOf } from "./blueprint.js";

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const network = arg("network", "devnet")!;
const ogmiosUrl = arg("ogmios", "ws://127.0.0.1:1337")!;
const from = arg("from");
const fromOrigin = process.argv.includes("--from-origin");
const out = arg("out", `blocks-${network}.ndjson`)!;
const force = process.argv.includes("--force");

const stamp = () => new Date().toISOString().slice(11, 19);
const log = (line: string) => console.log(`${stamp()} ${line}`);

const artifacts = loadArtifacts(network);

const provider = new OgmiosProvider({
  url: ogmiosUrl,
  networkId: networkIdOf(network),
  log,
  requestTimeoutMs: 600_000,
});
await provider.connect();

const chain = await provider.getTip();
const tip = await readTip(provider, artifacts);

let target: BlockLog;
try {
  target = new BlockLog({ path: out, log });
} catch (err) {
  // Almost always the lock: a collector is running and extending this very
  // log. Said as a sentence rather than as a stack trace, because it is an
  // operational answer and not a bug.
  console.error(`\n${(err as Error).message}`);
  await provider.close();
  process.exit(1);
}
if (target.summary().blocks > 0 && !force) {
  console.error(
    `${out} already holds ${target.summary().blocks} row(s).\n\n` +
      `A log that exists is the collector's to extend — it catches itself up at startup.\n` +
      `Pass --force to add to this one anyway (rows already held are never overwritten),\n` +
      `or --out <file> to build a second copy and compare.`,
  );
  await provider.close();
  process.exit(1);
}

let explicit: { slot: number; id: string } | undefined;
if (from) {
  const [slot, id] = from.split(".");
  if (!slot || !id || !Number.isFinite(Number(slot))) {
    console.error(`--from wants <slot>.<block id>, not ${from}`);
    await provider.close();
    process.exit(1);
  }
  explicit = { slot: Number(slot), id };
}

const plan = planCatchUp({
  log: target,
  tipHeight: tip.state.blockNumber,
  ...(artifacts.startPoint ? { startPoint: artifacts.startPoint } : {}),
  ...(explicit ? { explicit } : {}),
  fromOrigin,
});

if (!plan) {
  console.error(
    `Nothing to replay, or nowhere to start.\n\n` +
      `The log holds ${target.summary().blocks} row(s) up to ${target.summary().height}, ` +
      `and the chain is at ${tip.state.blockNumber}.\n` +
      `If history is missing below the log's first row, this chain needs a starting ` +
      `point: add startPoint to artifacts/${network}.json, or pass\n` +
      `  --from <slot>.<block id>   a Cardano block at or before genesis\n` +
      `  --from-origin              sweep the whole network (slow on a long one)`,
  );
  await provider.close();
  process.exit(1);
}

console.log(`Replaying ${network} into ${out}`);
console.log(`  policy id   ${artifacts.scriptHash}`);
console.log(`  tip address ${artifacts.scriptAddress}`);
console.log(`  chain at    WHAT ${tip.state.blockNumber}, cardano slot ${chain.slot}`);
console.log(
  `  from        ${plan.from === "origin" ? "origin" : `slot ${plan.from.slot}`} — ${plan.reason}`,
);
console.log("");

const result = await catchUp({
  provider,
  config: whatFollowerConfig(artifacts, "unused: no wallet is being tracked"),
  target,
  whatAsset: assetKey(artifacts.scriptHash, TOKEN_NAME),
  from: plan.from,
  toSlot: chain.slot,
  log,
  onProgress: (read, found) => log(`${read} cardano blocks read, ${found} WHAT block(s) found`),
});

await provider.close();

const summary = target.summary();
console.log("");
console.log(`Read ${result.read} cardano block(s), found ${result.found} WHAT block(s)`);
console.log(`  added          ${result.added} row(s) the log did not have`);
if (result.conflicts > 0) {
  console.log(`  conflicts      ${result.conflicts} height(s) already held with another hash, kept`);
}
if (result.rollbacks > 0) console.log(`  rollbacks      ${result.rollbacks}`);
if (result.stoppedEarly) console.log(`  stopped early  ${result.stoppedEarly}`);
console.log(`  log            ${summary.blocks} row(s), heights ${summary.firstHeight}–${summary.height}`);
console.log(
  `  complete       ${summary.complete ? "yes, from genesis with no holes" : "no — starts after genesis or has holes"}`,
);
console.log(
  `  mean interval  ${
    summary.meanRecent === null
      ? "—"
      : `${Math.round(summary.meanRecent / 1000)}s over the last ${summary.window}`
  }` +
    (summary.meanSinceGenesis === null
      ? ""
      : `, ${Math.round(summary.meanSinceGenesis / 1000)}s since genesis`),
);

const missing = target.all().filter((r) => r.header === null).length;
if (missing > 0) {
  console.log(
    `  ${missing} row(s) carry no header: the block's redeemer could not be read back, ` +
      `so those blocks have a winner but no work recorded.`,
  );
}

target.close();

if (result.found === 0) {
  console.error(
    `\nNo WHAT blocks were found. Either the starting point is after the chain's last ` +
      `block, or this is the wrong network.`,
  );
  process.exit(1);
}
