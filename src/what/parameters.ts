/**
 * Protocol constants. These must match `lib/what/parameters.ak` in proofofwhat/contracts
 * exactly — they are baked into the validator's script hash, and the off-chain
 * side has to compute the same allowed target the validator will check against
 * or every block it builds is rejected.
 *
 * `npm run parity` cross-checks the arithmetic against the validator's own
 * evaluation of it, through the generated `parity/lib/parity.ak`.
 */

/** Token name of the WHAT native asset, minted one block reward at a time. */
export const TOKEN_NAME = "WHAT";

/** Token name of the state-thread NFT identifying the tip UTxO. */
export const TIP_TOKEN_NAME = "tip";

/** Magic prefix of the coinbase commitment, and the chain tag. */
export const CHAIN_TAG = "WHAT";

/** Bitcoin's issuance schedule, unchanged. */
export const HALVING_NUMBER = 210_000;
export const INITIAL_PAYOUT = 5_000_000_000n;

/** Target block interval, in milliseconds. Cardano's POSIX times are in ms. */
export const TARGET_SPACING = 600_000;

/** Half-life of the difficulty rule, in milliseconds. */
export const HALF_LIFE = 600_000;

/**
 * Easiest target the protocol will ever allow: `0x7fffff * 256^29`, about two
 * hashes a block. That is a full-width nBits mantissa at the loosest exponent
 * that still fits a 256-bit target — nBits can encode a shade more with a
 * narrower mantissa (`0xffff * 256^30`, one hash a block), which is not worth
 * the special case.
 *
 * Deliberately not Bitcoin's 2^224. Bitcoin stops loosening at difficulty 1
 * because it has to — a chain with no other clock cannot let blocks become
 * free. WHAT takes its time from Cardano and pays per block from a
 * height-indexed schedule, so the rate is governed by the decay law and the
 * per-block tightening, not by the cost of a hash: a lone CPU mints at ~600 s
 * whatever the target, and the moment it stops being lone the target tightens
 * under it. Clamping at 2^224 does not prevent cheap blocks, it only makes
 * issuance fall behind 600 s whenever the hashpower present is below Bitcoin's
 * floor — which is the one case this chain exists to serve.
 *
 * So the only ceiling left is the header format's. If nobody is hashing, the
 * first hash that shows up should win.
 */
export const POW_LIMIT = ((1n << 23n) - 1n) * (1n << 232n);

/** Hardest target the protocol will accept. */
export const MIN_TARGET = 1n;

/**
 * Reference value for the validator's `initial_target` parameter: the base
 * target at which a single ~1 TH/s rig finds a block in roughly ten minutes.
 *
 * T0 is a per-chain validator parameter, not a constant — a devnet runs the
 * same code at `POW_LIMIT`, which a CPU can mine. This is the number a mainnet
 * launch would start from, and the tests use it as a realistic base.
 */
export const REFERENCE_INITIAL_TARGET = 1n << 208n;

/**
 * Beyond this many half-lives either side, the exponential is clamped. At 256
 * the cutoff never changes a result (every target is below 2^255); at 64 it
 * jumped a tight base straight to the pow limit (design.md §B V3-13).
 */
export const MAX_SHIFT = 256;

/** Longest coinbase commitment the validator will parse, in bytes. */
export const MAX_COINBASE_LENGTH = 256;

/** Longest serialised Cardano address the coinbase may commit to. */
export const MAX_ADDRESS_LENGTH = 128;

/** Widest transaction validity interval accepted, in milliseconds. */
export const MAX_VALIDITY_SPAN = 120_000;

/** Hashes expected per difficulty unit — Bitcoin's 2^32. */
export const HASHES_PER_DIFFICULTY = 2n ** 32n;

/** Bitcoin's difficulty-1 target, the denominator of the difficulty figure. */
export const DIFFICULTY_ONE_TARGET = 0xffffn * 2n ** 208n;

/**
 * The two hashrate windows whitepaper section 9 fixes, in blocks.
 *
 * One window cannot do both jobs, so the paper names two and neither is a free
 * choice: six blocks is about an hour and its spread is near fifty per cent,
 * whose purpose is to show an arrival while it is happening; 144 blocks is
 * about a day, its spread is near eight per cent, and it is the figure to
 * quote. A Bitcoin hashrate set beside the second comes from a 24-hour window
 * of Bitcoin's own — a different estimator, which a comparison has to say.
 */
export const HASHRATE_WINDOW_FAST = 6;
export const HASHRATE_WINDOW_QUOTED = 144;

/** Bitcoin's schedule: 50 WHAT, halved every 210,000 blocks, to zero. */
export function blockReward(height: number): bigint {
  const halvings = Math.floor(height / HALVING_NUMBER);
  if (halvings > 32) return 0n;
  return INITIAL_PAYOUT / 2n ** BigInt(halvings);
}
