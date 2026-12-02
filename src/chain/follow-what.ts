/**
 * Starting a follower for a WHAT chain.
 *
 * The WHAT-specific half of `follower.ts`: which address the tip sits at, which
 * token marks it, how to decode its datum, and where to begin. Shared by the
 * single-process node and the tiplink collector so the two cannot drift about
 * how the chain is read — the same reason `submit/block.ts` was lifted out of
 * `main.ts`.
 */

import { Core } from "@blaze-cardano/sdk";

import { ChainFollower, outputRef, type FollowerConfig, type Point } from "./follower.js";
import { follow } from "./follow-ogmios.js";
import { OgmiosProvider } from "./ogmios.js";
import { stateFromDatum, type State } from "./plutus.js";
import { readTip } from "./tip.js";
import type { Artifacts } from "../tools/blueprint.js";
import { toHex } from "../what/hash.js";
import { TIP_TOKEN_NAME } from "../what/parameters.js";

export interface StartFollowingOptions {
  /** Where Ogmios is. A second connection is opened for the follower. */
  ogmiosUrl: string;
  networkId: Core.NetworkId;
  /**
   * The existing provider, used only to bootstrap and to audit.
   *
   * The follower gets its **own** connection, which is not a preference: Ogmios
   * serves one request at a time per connection and the ChainSync cursor
   * belongs to the connection, so sharing would put a block build behind the
   * follower's requests — the very problem this removes, one layer down.
   */
  provider: OgmiosProvider;
  artifacts: Artifacts;
  /** The hot wallet, whose pure-ada outputs pay for blocks. */
  walletAddress: string;
  log: (line: string) => void;
  /** Called after every applied block or rollback. */
  onChange: () => void;
}

export function whatFollowerConfig(
  artifacts: Artifacts,
  walletAddress: string,
): FollowerConfig<State> {
  return {
    scriptAddress: artifacts.scriptAddress,
    tipAsset: `${artifacts.scriptHash}.${toHex(new Uint8Array(Buffer.from(TIP_TOKEN_NAME, "ascii")))}`,
    walletAddress,
    parseTipDatum: (hex) => stateFromDatum(Core.PlutusData.fromCbor(Core.HexBlob(hex))),
    whatHeightOf: (s) => s.blockNumber,
  };
}

/** The reference of the UTxO a `readTip` returned, in the follower's spelling. */
export function refOf(utxo: Core.TransactionUnspentOutput): string {
  return outputRef(utxo.input().transactionId(), Number(utxo.input().index()));
}

export async function startFollowingWhat(options: StartFollowingOptions): Promise<{
  follower: ChainFollower<State>;
  stop: () => void;
  /** The follower's own connection, so a caller can close it on shutdown. */
  close: () => Promise<void>;
}> {
  const { provider, artifacts, log } = options;

  const followProvider = new OgmiosProvider({
    url: options.ogmiosUrl,
    networkId: options.networkId,
    log: (line) => log(`follower ogmios: ${line}`),
    // `nextBlock` long-polls: at the chain tip Ogmios holds the request until a
    // block is minted, which on a quiet chain is minutes. The 30 s default
    // expired constantly, and because a timed-out request is still outstanding
    // server-side its eventual answer was dropped, desynchronising the cursor
    // until the follower stopped making progress. The link dropping is detected
    // by the socket closing, not by this, so it only has to be long enough that
    // a quiet chain never trips it.
    requestTimeoutMs: 600_000,
  });
  await followProvider.connect();

  // One address walk, paid once at startup instead of on every poll for the
  // life of the process. The stream cannot tell us about a tip created before
  // we started watching, so this is how the first one is known.
  const [{ utxo, state }, chain] = await Promise.all([
    readTip(provider, artifacts),
    provider.getTip(),
  ]);
  const start: Point = { slot: chain.slot, id: chain.id };

  const running = follow<State>({
    provider: followProvider,
    config: whatFollowerConfig(artifacts, options.walletAddress),
    startFrom: [start],
    log,
    onChange: options.onChange,
    onResyncNeeded: async () => {
      const again = await provider.getTip();
      log(`follower: resynchronising from slot ${again.slot}`);
      return [{ slot: again.slot, id: again.id }];
    },
  });

  // Seed the view. `readTip` reports the UTxO, not the Cardano block that made
  // it, so the tip's point is recorded as the chain's current point — a
  // rollback across that boundary therefore falls through to a resync rather
  // than being undone, which is the safe direction.
  running.follower.reconcile({
    tip: { ref: refOf(utxo), lovelace: utxo.output().amount().coin(), state, point: start },
    funding: new Map(),
    point: start,
    height: chain.height,
  });

  void running.started.catch((err) => log(`follower stopped: ${(err as Error).message}`));
  log(`following the chain from slot ${start.slot}; tip at ${state.blockNumber}`);

  return {
    follower: running.follower,
    stop: running.stop,
    close: async () => {
      running.stop();
      await followProvider.close();
    },
  };
}
