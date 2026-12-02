/**
 * The miner-facing half of a split node.
 *
 *   npm run edge -- --network preview --policy <script hash>
 *
 * Runs on the public box. Serves Stratum, grades shares, and sends found
 * blocks up the tiplink. It holds no key, speaks to no Cardano node, and never
 * reads the chain — so losing this box costs a redeploy and nothing else.
 *
 * It takes the policy id as a flag rather than reading `artifacts/`, because
 * two scalars are all it needs and the artifacts file is the only record of a
 * chain's genesis preimage. Keep that on the collector box.
 *
 * The tiplink is expected on loopback, published there by the collector's ssh
 * reverse forward. Two things listen on a public interface: Stratum, and —
 * when `--api-port` is given — the read-only JSON API of `../api/server.ts`,
 * which serves what this box has been told about the chain. Both are
 * read-only with respect to the chain; neither can move it.
 *
 * `--no-stratum` makes this a **reader**: the receiver and the API, on their
 * own link, with no Stratum port and therefore no miners. It exists because the
 * reading used to be an extra on whichever mining endpoint carried it, so
 * stopping a Stratum server took the site's status page down with it. A reader
 * is up whenever the collector is, whatever the endpoints are doing.
 */

import { ApiServer } from "../api/server.js";
import { ShareLedger } from "../pool/ledger.js";
import { PoolStratumServer } from "../stratum/pool.js";
import { SoloStratumServer } from "../stratum/solo.js";
import type { ServerOptions, StratumServer } from "../stratum/server.js";
import type { PrevHashOrder } from "../stratum/wire.js";
import { Receiver, type TipConsumer } from "../tiplink/receiver.js";
import { DEFAULT_TIPLINK_PORT } from "../tiplink/protocol.js";
import { addressToCommitment } from "../chain/plutus.js";
import { PrepayGate, readPriceFlag, type PrepaySource } from "../chain/prepay.js";
import { Core } from "@blaze-cardano/sdk";
import { networkIdOf } from "./blueprint.js";
import { INITIAL_PAYOUT } from "../what/parameters.js";

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const network = arg("network", "devnet")!;
const policy = arg("policy");
const port = Number(arg("port", "3333"));
const linkPort = Number(arg("link-port", String(DEFAULT_TIPLINK_PORT)));
const linkHost = arg("link-host", "127.0.0.1")!;
const mode = arg("mode", "solo")!;
// Off unless asked for, and off rather than NaN when a systemd unit passes the
// flag with an empty environment variable behind it.
const apiPortArg = Number(arg("api-port", "0"));
const apiPort = Number.isFinite(apiPortArg) ? apiPortArg : 0;
// How many blocks to keep for readers, and how far back to refill on connect.
// 0 asks for nothing and keeps nothing.
const cacheBlocks = Number(arg("cache-blocks", "256"));
/**
 * Which interface the API binds.
 *
 * Every interface by default, so `--api-port` alone is enough to try it. Set
 * it to `127.0.0.1` when something terminates TLS in front: the only path in
 * is then through that, and a firewall change cannot accidentally expose the
 * plaintext port. That is how the Preview edge runs.
 */
const apiHost = arg("api-host", "0.0.0.0")!.trim() || "0.0.0.0";
const poolAddress = arg("pool-address");
const ledgerPath = arg("ledger", "pool.json")!;
const feeArg = arg("fee", "0.01")!;
const thresholdArg = arg("threshold");
// A network hop can blip where a loopback call could not, so this is longer
// than the single-process node's 30 s.
const staleAfterMs = Number(arg("stale-after", "60000"));
const prevHashOrder = arg("prevhash-order", "swab32") as PrevHashOrder;
/**
 * The ada fee per block this endpoint publishes, in lovelace.
 *
 * Configuration 2. The collector must be given the same figure — it is the one
 * that derives each miner's address and draws on it — and a disagreement
 * refuses the link rather than quietly mispricing every miner. Omitted on both
 * halves is configuration 5: every block anybody finds is funded by the
 * operator.
 *
 * Trimmed to `undefined` rather than parsed loosely, so a unit passing
 * `${WHAT_PREPAY_PRICE}` with the variable unset serves for nothing instead of
 * charging `NaN`.
 */
const prepayPrice = readPriceFlag(process.argv);
const initialDifficulty = arg("initial-difficulty");
/**
 * How many miners this edge will hold at once.
 *
 * The server's own default is 4,096, which suits a box that has the memory for
 * it. An edge published to the open internet may not: the Preview one is a
 * single core with about 500 MB free, and every session carries a read buffer,
 * a job table and a seen-share set. A cap below what the box can hold turns an
 * overload into refused connections with a log line, which is recoverable,
 * instead of an OOM kill, which is not.
 */
const maxConnections = arg("max-connections");
/**
 * Serve the reading and no miners.
 *
 * The read-only API used to be an extra on whichever mining endpoint happened
 * to carry it, which tied the site's status page to that endpoint's uptime —
 * so stopping a Stratum server took the public reading down with it, and the
 * fix was remembering to move an env var first. A reading that is a passenger
 * on a mining endpoint is a reading that goes dark whenever an operator
 * restarts something unrelated.
 *
 * With this, the reading is its own process on its own link: up whenever the
 * collector is, regardless of which endpoints are serving. It holds a receiver
 * and the API and nothing else — no Stratum port, so no miners, no shares and
 * no blocks to submit.
 *
 * Named like `--no-blocks`, `--no-follow` and `--no-catch-up`: a thing this
 * build does by default, turned off.
 */
const noStratum = process.argv.includes("--no-stratum");
const tuning: Pick<
  ServerOptions,
  "prevHashOrder" | "initialDifficulty" | "maxConnections"
> = {
  prevHashOrder,
  ...(initialDifficulty ? { initialDifficulty: Number(initialDifficulty) } : {}),
  ...(maxConnections ? { maxConnections: Number(maxConnections) } : {}),
};

if (!noStratum && !Number.isInteger(port)) {
  // An empty `WHAT_STRATUM_PORT` expands to nothing, so `--port` takes whatever
  // follows it or undefined, and `Number` makes that NaN. A reader never reads
  // it, which is exactly why this is worth catching: drop `--no-stratum` from a
  // reader's env and you would otherwise be asking the kernel to bind NaN.
  console.error(
    `--port is ${JSON.stringify(arg("port"))}, which is not a port. Set` +
      " WHAT_STRATUM_PORT, or pass --no-stratum to serve the reading alone.",
  );
  process.exit(1);
}

if (noStratum && apiPort <= 0) {
  console.error(
    "--no-stratum serves no miners, so without --api-port this process would do\n" +
      "nothing at all. It exists to serve the reading; give it a port.",
  );
  process.exit(1);
}

if (noStratum && prepayPrice !== undefined && prepayPrice > 0n) {
  // A price is a policy for admitting miners, and there are none. Refusing is
  // better than ignoring it: an operator who set one believes this endpoint is
  // charging somebody, and the collector's link for a reader must be free.
  //
  // **Zero is not a price**, and refusing it here refused the reader this
  // repository's own example file configures — `WHAT_PREPAY_PRICE=0`, under
  // "A READER: the reading and no miners". A blank variable is fatal by
  // design (`readPriceFlag`, design.md §B PP2-07), so `0` is the only
  // spelling of free a unit can carry, and the guard has to let it through or
  // there is no spelling left. Found on 2026-11-28, deploying a reader.
  console.error(
    `--no-stratum takes no --prepay-price, and this one is ${prepayPrice}: there are\n` +
      "no miners to charge, and the collector's link for a reader is a free one.\n" +
      "Pass 0, or leave the variable out.",
  );
  process.exit(1);
}

if (!policy || (mode !== "solo" && mode !== "pool") || (mode === "pool" && !poolAddress)) {
  console.error(
    "usage: npm run edge -- --policy <script hash> [--mode solo|pool]\n" +
      "       [--network devnet] [--port 3333] [--api-port 8080]\n" +
      `       [--link-host 127.0.0.1] [--link-port ${DEFAULT_TIPLINK_PORT}] [--stale-after 60000]\n` +
      "       [--prevhash-order swab32|raw|reversed] [--initial-difficulty N]\n" +
      "       [--cache-blocks 256]   blocks kept for readers; 0 keeps none\n" +
      "       [--no-stratum]         serve the reading and no miners\n" +
      "       [--max-connections N]  miners held at once; set it below what the box can hold\n" +
      "       [--api-host 0.0.0.0]   127.0.0.1 when TLS terminates in front\n\n" +
      "  pool mode also needs:\n" +
      "    --pool-address <bech32>  the collector's hot wallet, printed at its startup\n" +
      "    --ledger <file>          share ledger and balances (default pool.json)\n" +
      "    --fee <0..1>             fraction of each block the pool keeps (default 0.01)\n" +
      "    --threshold <WHAT>       smallest balance worth paying out (default 1)\n\n" +
      "  --no-stratum makes this a reader: a receiver and the API, on its own link,\n" +
      "  with no Stratum port. Use it so the reading does not go down when you stop\n" +
      "  a mining endpoint. It needs --api-port and takes no --prepay-price.\n\n" +
      "  --policy must match the collector's, or every miner works a chain that\n" +
      "  cannot pay them. The receiver refuses a mismatched `hello`.",
  );
  process.exit(1);
}

const stamp = () => new Date().toISOString().slice(11, 19);
const log = (line: string) => console.log(`${stamp()} ${line}`);

const unit = INITIAL_PAYOUT / 50n;
const whatOf = (n: bigint) => `${(Number(n) / Number(unit)).toFixed(4)} WHAT`;

console.log(
  noStratum ? `WHAT reader on ${network}` : `WHAT edge on ${network}, ${mode} mode`,
);
console.log(`  policy id   ${policy}`);
console.log(`  stratum     ${noStratum ? "off (--no-stratum)" : `0.0.0.0:${port}`}`);
console.log(`  tiplink     ${linkHost}:${linkPort}`);
console.log(
  `  api         ${apiPort > 0 ? `${apiHost}:${apiPort}` : "off (--api-port)"}` +
    (apiPort > 0 ? `, ${cacheBlocks} block(s) kept for readers` : ""),
);

let ledger: ShareLedger | undefined;
/**
 * Undefined for a reader, which has no miners to serve.
 *
 * The receiver asks only for `TipConsumer` — three methods — so a reader hands
 * it one that discards. That interface existing is what makes this three lines
 * rather than a second program: everything else on this box is the same.
 */
let server: StratumServer | undefined;

// Built first so the server can be handed its `onBlock`, then pointed at the
// server once both exist.
const receiverRef: { current?: Receiver } = {};
const onBlock: ServerOptions["onBlock"] = (found, job, miner) =>
  receiverRef.current
    ? receiverRef.current.onBlock(found, job, miner)
    : Promise.resolve(log(`block ${job.height} found before the tiplink was up; dropped`));

/**
 * Configuration 2's gate, on the box that has to answer at authorize time.
 *
 * It holds the policy — may this miner connect, at what price — and gets the
 * one fact it cannot work out for itself by asking the collector over the
 * link. Through the same `receiverRef` indirection as `onBlock`, and for the
 * same reason: the server is built before the receiver, because the receiver
 * needs the server.
 *
 * A lookup before the link is up throws rather than answering zero. The gate
 * forgets a failed lookup instead of caching it, so the miner's reconnect asks
 * again — which is exactly the startup refusal that already happens on a cold
 * cache, and not a miner locked out for the life of the process.
 */
const prepaySource: PrepaySource = {
  read: async (payout) => {
    const receiver = receiverRef.current;
    if (!receiver) throw new Error("the tiplink is not up yet");
    return await receiver.read(payout);
  },
};
const gate =
  prepayPrice === undefined ? undefined : new PrepayGate(prepaySource, prepayPrice, log);
if (prepayPrice !== undefined && prepayPrice > 0n) {
  console.log(
    `  prepay      ${(Number(prepayPrice) / 1e6).toFixed(6)} ADA a block, miners must be funded`,
  );
  console.log(`              the collector must pass --prepay-price ${prepayPrice} to match`);
} else if (prepayPrice === 0n) {
  // Said, because zero is a real setting a unit carries deliberately, and
  // the line above would otherwise print "0.000000 ADA a block, miners must be
  // funded" — which is the opposite of what a free endpoint does.
  console.log("  prepay      free (--prepay-price 0), this wallet funds every block");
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

  server = new PoolStratumServer({
    port,
    poolAddress: addressToCommitment(Core.Address.fromBech32(poolAddress!)),
    ledger,
    networkId: networkIdOf(network),
    log,
    ...tuning,
    onBlock,
  });
} else if (!noStratum) {
  server = new SoloStratumServer({
    port,
    log,
    networkId: networkIdOf(network),
    ...tuning,
    onBlock,
    gate: gate ?? undefined,
  });
}

if (server) await server.listen();

/**
 * What a reader gives the receiver instead of a Stratum server.
 *
 * Deliberately silent rather than logging: the tip moving is the normal case
 * and a reader sees every one of them, so narrating it would be a line per
 * block for nothing. `clearTip` is the one worth knowing about — it is the
 * staleness guard firing — and the receiver already logs that itself.
 */
const noMiners: TipConsumer = {
  setTip: () => undefined,
  clearTip: () => undefined,
  setBlockDifficulty: () => undefined,
};

const receiver = new Receiver({
  server: server ?? noMiners,
  network,
  policy: policy!,
  ...(ledger ? { ledger } : {}),
  // Declared, so `hello` can refuse a collector charging something else. The
  // receiver never reads a price off the link; see `ReceiverOptions`.
  ...(prepayPrice !== undefined ? { prepayPrice } : {}),
  // Held only so an `unfunded` result can refuse the address it came from.
  ...(gate ? { gate } : {}),
  host: linkHost,
  port: linkPort,
  staleAfterMs,
  cacheBlocks: Number.isFinite(cacheBlocks) ? cacheBlocks : 256,
  log,
});
receiverRef.current = receiver;
receiver.connect();

// The receiver is the only thing on this box that knows anything about the
// chain, so it is what the read-only API serves. Started after it, because an
// endpoint answering before there is anything to answer with is worse than one
// that is not up yet.
let api: ApiServer | undefined;
if (apiPort > 0) {
  api = new ApiServer({ source: receiver, port: apiPort, host: apiHost, log });
  await api.listen();
}

const shutdown = async () => {
  await api?.close();
  await receiver.close();
  await server?.close();
  // Flush before the socket goes: an open endpoint's miners are anonymous and
  // cannot be asked to re-earn credit lost to a restart.
  ledger?.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
