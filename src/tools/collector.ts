/**
 * The chain-facing half of a split node.
 *
 *   npm run collector -- --key <hot.skey> [--network preview]
 *
 * Runs on the private box, beside cardano-node and Ogmios. Holds the payment
 * key, reads the tip, and submits blocks. Serves no miners and needs no inbound
 * port: it listens on loopback, and ssh carries that port to the public box.
 *
 * On the collector box:
 *
 *   npm run collector -- --key hot.skey --network preview
 *   ssh -N -R 9000:127.0.0.1:9000 \
 *       -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 edge
 *
 * `ExitOnForwardFailure` is not optional. Without it ssh connects, silently
 * declines to forward, and leaves a tunnel that looks healthy and carries
 * nothing. With it, a second collector fails outright — which is how the
 * design enforces one collector per receiver, since two would both own
 * `attempted` and race to spend ada on the same height.
 */

import { Blaze, Core } from "@blaze-cardano/sdk";

import { catchUp, planCatchUp } from "../blocks/catchup.js";
import { assetKey } from "../blocks/derive.js";
import { BlockLog } from "../blocks/log.js";
import { OgmiosProvider } from "../chain/ogmios.js";
import { startFollowingWhat, whatFollowerConfig } from "../chain/follow-what.js";
import { readTip } from "../chain/tip.js";
import { PrepayEndpoint, priceFloor, readPrice, readPriceFlag } from "../chain/prepay.js";
import { TOKEN_NAME } from "../what/parameters.js";
import { walletFromSigningKey } from "../chain/wallet.js";
import { Collector } from "../tiplink/collector.js";
import { DEFAULT_TIPLINK_PORT } from "../tiplink/protocol.js";
import { loadArtifacts, networkIdOf } from "./blueprint.js";

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const keyPath = arg("key");
const network = arg("network", "devnet")!;
const ogmiosUrl = arg("ogmios", "ws://127.0.0.1:1337")!;
const port = Number(arg("port", String(DEFAULT_TIPLINK_PORT)));
const host = arg("host", "127.0.0.1")!;
/**
 * Every `--link <port>[:<lovelace>]`, in the order given.
 *
 * One miner-facing endpoint each, and the price belongs to the link. That is
 * what lets one chain-facing half serve a free endpoint and a prepaid one at
 * once — two listeners, two ssh remote binds, two edges, one key and one
 * wallet. A price of **0, or omitted, is free**: this wallet funds every block
 * that endpoint's miners find.
 *
 * `--port` and `--prepay-price` are the one-link spelling and still work, so
 * nothing already deployed has to change.
 */
const linkArgs = process.argv.flatMap((a, i) => (a === "--link" ? [process.argv[i + 1]] : []));

/**
 * Catch a whole `--link` list arriving as one argument.
 *
 * `${VAR}` in a systemd `ExecStart` is **one** argument; `$VAR` is split at
 * whitespace. Get it the wrong way round and the whole list arrives as a single
 * argv entry that matches nothing, so every link is ignored and the node comes
 * up as a healthy one-link endpoint on whatever `--port` says. `pgrep` renders
 * it identically to the correct form, so seeing it takes a reading of
 * `/proc/<pid>/cmdline`.
 *
 * Silent and plausible is the worst way for a configuration to be wrong, so it
 * is fatal here and names the fix.
 */
for (const a of process.argv) {
  if (a !== "--link" && a.includes("--link")) {
    console.error(
      `one argument holds a whole link list: ${JSON.stringify(a)}\n\n` +
        "In a systemd unit, `${VAR}` is one argument and `$VAR` is split at\n" +
        "whitespace. Use `$WHAT_LINKS`, without the braces, or the list is\n" +
        "ignored and this node serves one link on --port instead.",
    );
    process.exit(1);
  }
}
const pollMs = Number(arg("poll", "5000"));
const tickMs = Number(arg("tick", "10000"));
const mode = arg("mode", "solo")!;
// Falls back rather than trusting the flag: a systemd unit passing
// `--blocks ${WHAT_BLOCKS}` with that variable unset leaves the flag present
// and its value missing, which would otherwise be a path of `undefined`.
const blocksPath = arg("blocks")?.trim() || `blocks-${network}.ndjson`;
const noBlocks = process.argv.includes("--no-blocks");
// Unset means configuration 5 rather than a price of `NaN`; see `readPrice`,
// which both halves share so one setting cannot be read two ways.
const prepayPrice = readPriceFlag(process.argv);

if (!keyPath || (mode !== "solo" && mode !== "pool")) {
  console.error(
    "usage: npm run collector -- --key <hot.skey> [--mode solo|pool]\n" +
      "       [--network devnet] [--ogmios ws://127.0.0.1:1337]\n" +
      `       [--host 127.0.0.1] [--port ${DEFAULT_TIPLINK_PORT}]\n` +
      "       [--link <port>[:<lovelace>]] ...\n" +
      "       [--poll 5000] [--tick 10000]\n" +
      "       [--blocks blocks-<network>.ndjson] [--no-blocks]\n" +
      "       [--prepay-price <lovelace>]\n" +
      "       [--no-catch-up] [--catch-up-from <slot>.<block id>]\n" +
      "       [--catch-up-from-origin]\n\n" +
      "  --prepay-price makes this configuration 2: each miner's own block is paid\n" +
      "  for out of a prepay they funded. The edge must be given the same figure —\n" +
      "  it publishes the price and derives nothing — and a disagreement refuses\n" +
      "  the link rather than mispricing a miner. A price of 0, or none at all, is\n" +
      "  configuration 5: you fund every block anybody finds.\n\n" +
      "  --link serves more than one endpoint from this one key and wallet, with a\n" +
      "  price per endpoint. Repeat it; the port is the link's identity.\n\n" +
      "    --link <port>:0 --link <other port>:<lovelace>\n\n" +
      "  is a free endpoint and a prepaid one on the same chain. Each edge dials\n" +
      "  its own port and declares its own price, and `hello` refuses that link\n" +
      "  alone if the two disagree. Pool mode takes one link only: two edges would\n" +
      "  keep two share ledgers for blocks paid to one address.\n\n" +
      "  The block log catches itself up at startup — a first start on an existing\n" +
      "  chain, or a restart that spanned a block, both fill in by themselves. The\n" +
      "  catch-up flags are only for a chain with no startPoint in its artifacts.\n\n" +
      "  Publish the port to the box serving miners with an ssh reverse forward:\n" +
      `    ssh -N -R ${DEFAULT_TIPLINK_PORT}:127.0.0.1:${DEFAULT_TIPLINK_PORT} \\\n` +
      "        -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 edge",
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

console.log(`WHAT collector on ${network}, ${mode} mode`);
console.log(`  policy id   ${artifacts.scriptHash}`);
console.log(`  tip address ${artifacts.scriptAddress}`);
console.log(`  hot wallet  ${hotAddress.toBech32()}`);
console.log(`  tiplink     ${host}:${port}`);
console.log(`  block log   ${noBlocks ? "off (--no-blocks)" : blocksPath}`);
if (mode === "pool") {
  console.log(`  pool address for the edge: --pool-address ${hotAddress.toBech32()}`);
}

/**
 * The blocks this node sees, written down for readers.
 *
 * Nothing about mining depends on it, and a chain can be mined with
 * `--no-blocks` exactly as before. It exists because the chain itself holds
 * only the current tip: asking "who won the last ten blocks" or "how long have
 * they been taking" otherwise means walking back one transaction at a time.
 *
 * Every row can be rebuilt from Cardano with `npm run replay`, which is what
 * makes losing this file cheap.
 */
const blocks = noBlocks ? undefined : new BlockLog({ path: blocksPath, log });

/**
 * Configuration 2's chain-facing half, when a price was set.
 *
 * Pool mode has no use for it, for the reason `main.ts` gives: a pool commits
 * its own address and funds its own blocks, so there is no stranger's cost to
 * move, and setting a price there is a misunderstanding worth refusing rather
 * than ignoring.
 */
/**
 * Every link this collector will serve, with its own price.
 *
 * A price of **zero is free** and is represented by no `PrepayEndpoint` at all,
 * because that is what "the wallet pays" means to the submitter — there is no
 * prepay to derive, read or draw on. The two spellings agree deliberately:
 * `--link <port>:0` and a `--link <port>` with no price are the same endpoint.
 */
function endpointFor(price: bigint, where: string): PrepayEndpoint | null {
  if (price === 0n) {
    console.log(`  ${where}  free — this wallet funds every block those miners find`);
    return null;
  }
  if (mode === "pool") {
    console.error(
      "a price applies to solo mode. A pool commits its own address and funds its\n" +
        "own blocks, so a miner's prepay would pay for a block that pays the pool —\n" +
        "and the share ledger would then owe them WHAT they had already bought with\n" +
        "ada. See `design.md` §8.",
    );
    process.exit(1);
  }
  console.log(`  ${where}  ${(Number(price) / 1e6).toFixed(6)} ADA a block, miners must be funded`);
  console.log(`              the edge on this link needs --prepay-price ${price} to match`);
  if (price < priceFloor()) {
    console.log(
      `              WARNING: below the ~${(Number(priceFloor()) / 1e6).toFixed(2)} ADA a block costs you`,
    );
  }
  return new PrepayEndpoint(provider, artifacts, hotAddress, price);
}

/** `<port>[:<lovelace>]`. */
function parseLink(spec: string | undefined): { port: number; host: string; prepay: PrepayEndpoint | null } {
  if (!spec) throw new Error("--link wants <port>[:<lovelace>]");
  const [portText, priceText] = spec.split(":");
  const linkPort = Number(portText);
  if (!Number.isInteger(linkPort) || linkPort < 0 || linkPort > 65535) {
    throw new Error(`--link ${spec}: ${portText} is not a port`);
  }
  // The same parser both halves use, so one setting cannot be read two ways.
  const price = readPrice(priceText) ?? 0n;
  return { port: linkPort, host, prepay: endpointFor(price, `link ${linkPort}`.padEnd(11)) };
}

const links =
  linkArgs.length > 0
    ? linkArgs.map(parseLink)
    // The one-link spelling, unchanged: `--port` and `--prepay-price`.
    : [{ port, host, prepay: endpointFor(prepayPrice ?? 0n, "prepay    ") }];

const collector = new Collector({
  provider,
  blaze,
  artifacts,
  network,
  mode,
  links,
  pollMs,
  tickMs,
  ...(blocks ? { blocks } : {}),
  log,
});

/**
 * Follow the chain rather than polling it for the tip.
 *
 * `--no-follow` keeps the old behaviour. The collector's default `pollMs` is
 * 5 s against an address query that costs 8-30 s on Preview, so the old path
 * saturates its own connection; see `chain/follower.ts`.
 */
const following = process.argv.includes("--no-follow")
  ? undefined
  : await startFollowingWhat({
      ogmiosUrl,
      networkId: networkIdOf(network),
      provider,
      artifacts,
      walletAddress: hotAddress.toBech32(),
      log,
      onChange: () => void collector.tipChanged(),
    });
if (following) {
  collector.useFollower(following.follower);
  // Coin selection and collateral by reference rather than by address walk.
  wallet.useFollower(following.follower);
  // The links' prepay endpoints are attached by `collector.useFollower` itself.
}

await collector.listen();

/**
 * Catch the block log up to the chain, by itself, now.
 *
 * Two normal situations leave the log short and neither should need a person:
 * a first start on a chain that already exists, and a restart that spanned a
 * block. Both are the same problem — heights the live stream never saw — and
 * `src/blocks/catchup.ts` fills them from the chain.
 *
 * Deliberately **after** `collector.listen()` and not awaited: miners are
 * served the moment the node is up, and the history fills in behind them. A
 * sweep from genesis on a long chain takes minutes, and no miner should wait
 * for it.
 *
 * It gets its own Ogmios connection. The cursor belongs to the connection, and
 * thousands of catch-up requests queued ahead of a block build is the exact
 * failure the follower was written to remove.
 */
async function catchLogUp(blocks: BlockLog): Promise<void> {
  const explicitArg = arg("catch-up-from");
  const explicit = explicitArg ? pointFrom(explicitArg) : undefined;
  const chain = await provider.getTip();

  // The height to catch up *to*, from the follower, which already read it at
  // startup. Asking the chain again here would be a second address walk —
  // 8-30 s on Preview, on the connection a block build needs — for a number
  // already in memory.
  const tipHeight =
    following?.follower.tip?.state.blockNumber ??
    (await readTip(provider, artifacts).then(
      (t) => t.state.blockNumber,
      () => undefined,
    ));
  if (tipHeight === undefined) {
    log("catch-up: no tip on this chain yet, so there is no history to fill");
    return;
  }

  const plan = planCatchUp({
    log: blocks,
    tipHeight,
    ...(artifacts.startPoint ? { startPoint: artifacts.startPoint } : {}),
    ...(explicit ? { explicit } : {}),
    fromOrigin: process.argv.includes("--catch-up-from-origin"),
  });

  if (!plan) {
    const held = blocks.summary();
    if (held.complete) {
      log(`catch-up: nothing to do, the log holds every block to ${held.height}`);
      return;
    }
    // The one case this cannot solve on its own: history below the log's
    // first row, on a chain whose start point was never recorded. Said in
    // full, with the command that fixes it, rather than left as an
    // incomplete log nobody knows how to complete.
    log(
      `catch-up: the log starts at height ${held.firstHeight} and this chain has no ` +
        `startPoint in artifacts/${network}.json, so the history below that cannot be ` +
        `found automatically. Either add startPoint (slot and block id of a Cardano ` +
        `block at or before genesis), or pass --catch-up-from <slot>.<id>, or ` +
        `--catch-up-from-origin to sweep the whole network. Recording continues either way.`,
    );
    return;
  }

  log(
    `catch-up: height ${plan.lowestMissing} is missing; starting from ` +
      `${plan.from === "origin" ? "origin" : `slot ${plan.from.slot}`} — ${plan.reason}`,
  );

  const reader = new OgmiosProvider({
    url: ogmiosUrl,
    networkId: networkIdOf(network),
    log: (line) => log(`catch-up ogmios: ${line}`),
    // Long, for the same reason the follower's is: `nextBlock` holds at the
    // tip, and a quiet chain must not look like a dead link.
    requestTimeoutMs: 600_000,
  });
  await reader.connect();
  try {
    const result = await catchUp({
      provider: reader,
      config: whatFollowerConfig(artifacts, hotAddress.toBech32()),
      target: blocks,
      whatAsset: assetKey(artifacts.scriptHash, TOKEN_NAME),
      from: plan.from,
      toSlot: chain.slot,
      log,
      onProgress: (read, found) => log(`catch-up: ${read} cardano blocks read, ${found} found`),
    });
    const now = blocks.summary();
    log(
      `catch-up: added ${result.added} row(s) from ${result.read} cardano block(s)` +
        `${result.conflicts > 0 ? `, ${result.conflicts} conflict(s) kept as held` : ""}` +
        `${result.stoppedEarly ? ` — stopped early: ${result.stoppedEarly}` : ""}`,
    );
    log(
      `block log: ${now.blocks} row(s), heights ${now.firstHeight}–${now.height}, ` +
        `${now.complete ? "complete" : "still incomplete"}`,
    );
  } finally {
    await reader.close();
  }
}

/** `slot.id`, as `--catch-up-from` takes it. */
function pointFrom(value: string): { slot: number; id: string } | undefined {
  const [slot, id] = value.split(".");
  if (!slot || !id || !Number.isFinite(Number(slot))) {
    log(`catch-up: --catch-up-from wants <slot>.<block id>, not ${value}`);
    return undefined;
  }
  return { slot: Number(slot), id };
}

if (blocks && !process.argv.includes("--no-catch-up")) {
  // Not awaited, and its failure is a log line: the history is a convenience
  // for readers and must never be what stops a node from mining.
  void catchLogUp(blocks).catch((err) => {
    const error = err instanceof Error ? err : new Error(String(err));
    log(`catch-up failed (the node is unaffected): ${error.message}`);
    // With the stack, because this runs unattended against years of a
    // network's history and the blocks it will meet are not the ones a test
    // chose. A swallowed error with no stack is a bug that has to be
    // reproduced before it can be read.
    if (error.stack) log(`  ${error.stack.split("\n").slice(1, 5).join(" | ")}`);
  });
}

const shutdown = async () => {
  await collector.close();
  await following?.close();
  await provider.close();
  // After the collector, so nothing is still writing rows when the lock goes.
  blocks?.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
