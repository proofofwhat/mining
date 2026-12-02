/**
 * Reading the chain tip.
 *
 * The tip is the single UTxO at the validator's address holding the
 * state-thread token. There is exactly one, always, by construction — the
 * token was minted once and every block carries it forward — so finding it is
 * an address query and a filter, which is why this needs Ogmios and no
 * indexer.
 */

import { Core } from "@blaze-cardano/sdk";

import type { Artifacts } from "../tools/blueprint.js";
import { stateFromDatum, type State } from "./plutus.js";
import type { OgmiosProvider } from "./ogmios.js";
import { TIP_TOKEN_NAME, TOKEN_NAME } from "../what/parameters.js";
import { toHex } from "../what/hash.js";
import type { Tip } from "../stratum/job.js";

export interface ChainTip {
  /** The UTxO itself, ready to be spent by the next block. */
  utxo: Core.TransactionUnspentOutput;
  /** Its decoded datum. */
  state: State;
}

export function tipAsset(artifacts: Artifacts): Core.AssetId {
  return Core.AssetId.fromParts(
    Core.PolicyId(artifacts.scriptHash),
    Core.AssetName(toHex(new Uint8Array(Buffer.from(TIP_TOKEN_NAME, "ascii")))),
  );
}

/** The WHAT asset id: the policy is the script hash, the name is "WHAT". */
export function whatAsset(artifacts: Artifacts): Core.AssetId {
  return Core.AssetId.fromParts(
    Core.PolicyId(artifacts.scriptHash),
    Core.AssetName(toHex(new Uint8Array(Buffer.from(TOKEN_NAME, "ascii")))),
  );
}

/**
 * The WHAT held at an address, summed over its UTxOs. Rewards are paid to the
 * committed address directly, so this is a miner's whole balance — the same
 * number their wallet shows.
 */
export async function whatBalance(
  provider: OgmiosProvider,
  artifacts: Artifacts,
  address: Core.Address,
): Promise<{ what: bigint; utxos: number }> {
  const asset = whatAsset(artifacts);
  const held = await provider.getUnspentOutputsWithAsset(address, asset);
  let what = 0n;
  for (const u of held) what += u.output().amount().multiasset()?.get(asset) ?? 0n;
  return { what, utxos: held.length };
}

/** Find the tip UTxO and decode it, or explain why it isn't there. */
/**
 * Read the tip when its output reference is already known.
 *
 * Measured on Preview: the address query below costs **7.5 s idle, 8–30 s under
 * mining load**, because there is no index and the node walks the whole UTxO
 * set. By reference it is a point lookup — **~3 ms**. Same authority, same
 * ledger; the reference only narrows the question from "what is at this
 * address" to "is this particular output still there".
 *
 * A `ChainFollower` is what knows the reference, having watched the block that
 * created it. If the output is gone the follower's view is stale, so this says
 * so rather than guessing: the caller falls back to `readTip`.
 */
export async function readTipAt(
  provider: OgmiosProvider,
  ref: { txId: string; index: number },
): Promise<ChainTip | undefined> {
  const input = new Core.TransactionInput(Core.TransactionId(ref.txId), BigInt(ref.index));
  const [utxo] = await provider.resolveUnspentOutputs([input]);
  if (!utxo) return undefined;

  const datum = utxo.output().datum()?.asInlineData();
  if (!datum) throw new Error(`the tip UTxO at ${ref.txId}#${ref.index} carries no inline datum`);
  return { utxo, state: stateFromDatum(datum) };
}

export async function readTip(
  provider: OgmiosProvider,
  artifacts: Artifacts,
): Promise<ChainTip> {
  const address = Core.Address.fromBech32(artifacts.scriptAddress);
  const held = await provider.getUnspentOutputsWithAsset(address, tipAsset(artifacts));

  if (held.length === 0) {
    throw new Error(
      `no tip UTxO at ${artifacts.scriptAddress} — has genesis run? (npm run genesis)`,
    );
  }
  if (held.length > 1) {
    // Impossible if the validator holds, so say so loudly rather than guess.
    throw new Error(
      `${held.length} UTxOs hold the state-thread token; the chain is in an impossible state`,
    );
  }

  const utxo = held[0]!;
  const datum = utxo.output().datum()?.asInlineData();
  if (!datum) throw new Error("the tip UTxO carries no inline datum");

  return { utxo, state: stateFromDatum(datum) };
}

/** The shape the Stratum server wants. `clock` is the latest Cardano block's time. */
export function toStratumTip(state: State, clock: number): Tip {
  return {
    height: state.blockNumber,
    hash: state.currentHash,
    time: state.currentTime,
    baseTarget: state.baseTarget,
    clock,
  };
}
