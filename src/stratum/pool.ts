/**
 * Pool mode: every block pays the pool, and the pool pays its miners.
 *
 * The one thing that differs from solo mode is the coinbase: it commits the
 * **pool's own** address, always, whoever is connected. So a found block pays
 * the pool's wallet, and the ada that rides along with the reward is the
 * pool's own, coming straight back to it.
 *
 * Everything else a pool is happens off chain and is in `../pool/ledger.ts`:
 * difficulty-weighted shares, a PPLNS window, a fee, a payout threshold. A
 * validator could not help with any of it — the chain cannot verify shares, so
 * it cannot verify a fee taken against them.
 *
 * The username is still a Cardano address, and still validated, because it is
 * what the share ledger credits and ultimately the address the pool pays. A miner's configuration is unchanged: one URL, one address.
 *
 * A `.worker` or `#group` suffix is stripped before the username gets here, so
 * `resolveAddress` and `ledger.record` only ever see the address. That is the
 * whole of the separation: were a suffix to reach this, one miner's balance
 * would split across `addr1…`, `addr1….rig1` and `addr1….rig2`, and the
 * threshold would hold each fragment back from payout.
 */

import type { Core } from "@blaze-cardano/sdk";

import { bech32ToCommitment } from "../chain/plutus.js";
import type { ShareLedger } from "../pool/ledger.js";
import { StratumServer, type ServerOptions } from "./server.js";

export interface PoolOptions extends Omit<ServerOptions, "resolveAddress" | "onShare"> {
  /** CBOR of the pool's own payout address — what every coinbase commits. */
  poolAddress: Uint8Array;
  /** Where shares are counted and balances kept. */
  ledger: ShareLedger;
  /** The chain's network. The pool pays miners there, so it refuses the other. */
  networkId: Core.NetworkId;
}

export class PoolStratumServer extends StratumServer {
  readonly ledger: ShareLedger;

  constructor(options: PoolOptions) {
    const { poolAddress, ledger, networkId, ...rest } = options;
    super({
      ...rest,
      // Validate the username as an address — it is what the ledger credits,
      // and an address the pool cannot later pay into is worth rejecting at
      // authorize time rather than discovering at distribution time — then
      // commit the pool's address regardless.
      resolveAddress: (username) => {
        bech32ToCommitment(username, networkId);
        return poolAddress;
      },
      onShare: (miner, difficulty) => ledger.record(miner, difficulty),
    });
    this.ledger = ledger;
  }
}
