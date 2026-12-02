/**
 * Solo mode: every block pays its own finder.
 *
 * The coinbase commits the miner's address, so a found block pays that
 * miner's wallet and nobody else's. There is no share accounting, no fee and
 * nothing to distribute — a share is a liveness signal and not a claim on
 * anything.
 *
 * The operator funds each block it submits: the fee, and the ~1.5 ada that
 * rides with the reward to the miner. It cannot be griefed, because the
 * operator only spends when someone actually finds a block, which costs real
 * electricity. Making the miner fund it instead is a separate contract —
 * the `gate` option below is this mode's half of it (design.md §7).
 */

import { Core } from "@blaze-cardano/sdk";

import { bech32ToCommitment } from "../chain/plutus.js";
import { RefusedByPolicy, type PrepayGate } from "../chain/prepay.js";
import { StratumServer, type ServerOptions } from "./server.js";

export interface SoloOptions extends Omit<ServerOptions, "resolveAddress" | "onShare"> {
  /** The chain's network. An address on the other one is refused at authorize. */
  networkId: Core.NetworkId;
  /**
   * When set, serve only miners with a funded prepay — configuration 2 in
   * `OPERATING.md`.
   *
   * `undefined`, this endpoint funds every block it submits for anybody who
   * connects, which is configuration 5: supported, and a subsidy rather than a
   * business. Which of the two an endpoint is running should be a decision and
   * not a default it drifted into, so there is no inferred middle.
   *
   * **Required, and nullable, rather than optional.** `main.ts` built a gate,
   * printed its price and never passed it here, so configuration 2 silently
   * ran as 5 for every miner: unfunded rigs authorized, hashed, and had every
   * block refused at submission instead of at authorize — the one thing the
   * gate exists to prevent. A caller now has to say which it means, and
   * forgetting is a type error rather than a subsidy.
   */
  gate: PrepayGate | undefined;
}

export class SoloStratumServer extends StratumServer {
  constructor(options: SoloOptions) {
    const { networkId, gate, ...rest } = options;
    super({
      ...rest,
      // The payout address *is* the Stratum username — the whole of a miner's
      // configuration, and the same thing you would put in a Bitaxe. It ends
      // up inside the coinbase commitment, whose SHA-256d is the header's
      // merkle root, so a solution copied out of the Cardano mempool still
      // pays its original finder.
      resolveAddress: (account, authoriser) => {
        // The authoriser is already parsed off, so what reaches the commitment
        // is the address alone — the coinbase commits who is paid and nothing
        // about who may reclaim.
        const commitment = bech32ToCommitment(account, networkId);
        if (gate) {
          // Throwing is how an operator declines, and the message reaches the
          // rig: most firmware surfaces the rejection string. An address the
          // gate has not seen is refused here and looked up behind the
          // refusal, so the miner's next reconnect succeeds — a reconnect
          // rather than hours of hashing for a block nobody will submit.
          //
          // The refusal carries the **price**, because a prepay funded at the
          // wrong one is a different address and therefore invisible rather
          // than rejected: the miner's ada is sitting safely somewhere this
          // endpoint never looks. "No funded prepay" alone is true and useless
          // — it names the wrong problem — and the one sentence firmware
          // displays is the difference between a miner fixing it in a minute
          // and concluding the endpoint is broken.
          //
          // Once a lookup has returned it carries the prepay **address** too,
          // so the sentence is the whole instruction rather than a hint: send
          // ada here. See `refusalFor`, and the note on `PrepayReading.prepay`
          // about why deriving it yourself is still the better habit.
          //
          // `RefusedByPolicy` rather than a bare `Error`, so the server can say
          // `refused:` instead of `bad address:` — the address is not bad, and
          // telling a miner it is sends them to fix the one thing that is
          // right (PP2-14).
          const address = Core.Address.fromBech32(account.trim());
          if (!gate.admits(address, authoriser)) {
            throw new RefusedByPolicy(gate.refusalFor(address, authoriser));
          }
        }
        return commitment;
      },
    });
  }
}
