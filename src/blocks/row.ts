/**
 * One WHAT block, as a record a reader can check.
 *
 * The chain state thread carries only the current tip, so a chain's history is
 * not something the chain hands you: it is one transaction per block, each
 * spending the last. This is that history written down — one row per block,
 * derived from the block transaction as it was seen, append-only, and never
 * the source of truth about anything. Everything in a row is on chain; a row
 * is a copy, recorded because walking back a thousand transactions to answer
 * "how long have blocks been taking" is not something a page can do.
 *
 * Pure, and free of Cardano types on purpose: the derivation and its checks
 * are the parts that can be wrong, so they are the parts that must be testable
 * without a chain. `../chain/follower.ts` is free of them for the same reason.
 *
 * ## What is recorded, and what is refused
 *
 * The work — the header, the coinbase, the nonce, the target committed to —
 * lives in the transaction's spend redeemer. It is recorded **only when it
 * hashes to the tip the datum claims**: `../chain/plutus.ts`'s
 * `findBlockRedeemer` does that check, and a row whose bytes did not hold
 * carries nulls rather than bytes nobody verified. A reader is then free to
 * redo the same check on the bytes it was given, which is the point — this
 * file hands over evidence, not conclusions.
 *
 * The payment — who was paid and what — is in the transaction's outputs, where
 * no decoding is needed at all: the validator allows exactly one output
 * holding WHAT, so finding it is finding the winner.
 */

/** A policy id and asset name, as the follower spells assets: `policy.nameHex`. */
export type AssetKey = string;

/** One WHAT block. Integers that can exceed 2^53 are decimal strings. */
export interface BlockRow {
  /** WHAT height. */
  height: number;
  /** SHA-256d of this block's header, internal byte order, hex. */
  hash: string;
  /** The Cardano-attested time this block's datum carries, POSIX ms. */
  time: number;
  /** The base target this block's datum carries. */
  baseTarget: string;
  /** The Cardano transaction that carried the block. */
  txid: string;
  /** The Cardano slot it was in — where an explorer finds it. */
  slot: number;
  /**
   * The id of the Cardano block it was in.
   *
   * With `slot`, this is a chain-sync **point**, and a point is the only thing
   * that can seek the stream. That is what makes a row a place to resume from:
   * a node starting up finds the lowest block it is missing, takes the point
   * of the row below it, and streams forward from there. Without the id, a
   * restart that spanned a block would leave a hole nothing could fill
   * automatically.
   *
   * Null on rows written before this field existed, and on nothing else.
   */
  blockId: string | null;
  /** The tip output this block created, `txid#index`. */
  ref: string;

  /** ms from the previous block's attested time. Null at genesis, or unknown. */
  interval: number | null;
  /** The address the coinbase paid. Null when the block paid nobody (genesis). */
  winner: string | null;
  /** WHAT paid, in indivisible units. */
  reward: string | null;
  /** Lovelace that rode with the reward. */
  lovelace: string | null;

  /** The 80-byte header, hex — present only when it hashed to `hash`. */
  header: string | null;
  /** The coinbase the header's merkle root commits, hex. */
  coinbase: string | null;
  /** From the header, when it is known. */
  nonce: number | null;
  /** The target the header committed to: what the work was actually done against. */
  committedTarget: string | null;
  /** From the coinbase, hex. */
  extranonce: string | null;
}

/** What a log can say about itself. The aggregates a page shows. */
export interface Summary {
  /** The highest block recorded. */
  height: number | null;
  /** The lowest. 0 means the log reaches genesis. */
  firstHeight: number | null;
  /** Rows held. */
  blocks: number;
  /**
   * Whether the log is every block from genesis to `height`, with no holes.
   *
   * False is the normal state of a log started on a running chain, and the
   * reason `meanSinceGenesis` can be null while `meanRecent` is not. A page
   * that treats an incomplete log as complete reports a lifetime average over
   * a window, which is the kind of wrong figure that looks right.
   */
  complete: boolean;
  /** Mean interval over the last `window` intervals, ms. */
  meanRecent: number | null;
  /**
   * Intervals the recent mean covers — block heights spanned, not rows read.
   *
   * The two differ when the log has a hole, and the height difference is the
   * honest one: a mean has to be divided by the number of blocks that actually
   * happened, whether or not this log saw them all.
   */
  window: number;
  /** Mean interval over every block since genesis, ms. Only when `complete`. */
  meanSinceGenesis: number | null;
}

/** How many intervals the recent mean is taken over. */
export const RECENT_WINDOW = 10;

/** The tip datum's fields a row needs. Mirrors `chain/plutus.ts`'s `State`. */
export interface RowState {
  blockNumber: number;
  currentHash: Uint8Array;
  currentTime: number;
  baseTarget: bigint;
}

/** An output, as the follower saw it. */
export interface RowOutput {
  address: string;
  lovelace: bigint;
  assets?: Record<AssetKey, bigint>;
}

export interface RowInput {
  /** The tip datum this block wrote. */
  state: RowState;
  txid: string;
  slot: number;
  /** The id of the Cardano block it was in, so the row is a resume point. */
  blockId?: string;
  ref: string;
  /** Every output of the block transaction. */
  outputs: RowOutput[];
  /** `policy.nameHex` of the WHAT token, to find the one output holding it. */
  whatAsset: AssetKey;
  /** The previous block's attested time, for the interval. */
  previousTime?: number;
  /** The verified header and coinbase, when they were found. */
  block?: { header: Uint8Array; coinbase: Uint8Array };
  /** Parsed from `block.header`, injected so this file needs no header code. */
  parsed?: { nonce: number; target: bigint; extranonce: Uint8Array };
}

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The output that was paid, and what it got.
 *
 * The validator allows **exactly one** output holding WHAT per block, so there
 * is no choosing to do here and no ambiguity to resolve: the one that holds it
 * is the winner. A block with none is genesis, which mints the state thread
 * and pays nobody.
 */
function paymentIn(outputs: RowOutput[], whatAsset: AssetKey) {
  for (const output of outputs) {
    const quantity = output.assets?.[whatAsset];
    if (quantity !== undefined && quantity > 0n) {
      return { winner: output.address, reward: quantity, lovelace: output.lovelace };
    }
  }
  return undefined;
}

/** Derive the row. Everything optional is recorded as null, never guessed. */
export function buildRow(input: RowInput): BlockRow {
  const paid = paymentIn(input.outputs, input.whatAsset);
  const interval =
    input.previousTime === undefined ? null : input.state.currentTime - input.previousTime;

  return {
    height: input.state.blockNumber,
    hash: toHex(input.state.currentHash),
    time: input.state.currentTime,
    baseTarget: input.state.baseTarget.toString(),
    txid: input.txid,
    slot: input.slot,
    blockId: input.blockId ?? null,
    ref: input.ref,
    interval,
    winner: paid?.winner ?? null,
    reward: paid === undefined ? null : paid.reward.toString(),
    lovelace: paid === undefined ? null : paid.lovelace.toString(),
    header: input.block ? toHex(input.block.header) : null,
    coinbase: input.block ? toHex(input.block.coinbase) : null,
    nonce: input.parsed?.nonce ?? null,
    committedTarget: input.parsed ? input.parsed.target.toString() : null,
    extranonce: input.parsed ? toHex(input.parsed.extranonce) : null,
  };
}

/**
 * Is this a row, and is it internally consistent?
 *
 * Applied to every line read back off disk and to every row that arrives over
 * a link. A log is a file on a box, and a row that arrived over the network is
 * a copy of a copy; neither is a reason to trust the shape. Cheap, and it runs
 * where a bad row would otherwise become a bad figure on a page.
 */
export function isRow(value: unknown): value is BlockRow {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  const hex = (v: unknown) => typeof v === "string" && /^[0-9a-f]*$/.test(v);
  const dec = (v: unknown) => typeof v === "string" && /^[0-9]+$/.test(v);
  const nullOr = (v: unknown, ok: (x: unknown) => boolean) => v === null || ok(v);

  return (
    num(r.height) &&
    (r.height as number) >= 0 &&
    hex(r.hash) &&
    (r.hash as string).length === 64 &&
    num(r.time) &&
    dec(r.baseTarget) &&
    hex(r.txid) &&
    (r.txid as string).length === 64 &&
    num(r.slot) &&
    // Absent as well as null: rows written before this field existed have no
    // such key at all, and rejecting them would silently empty a log on the
    // first start after an upgrade — the one failure mode a cache of the chain
    // must not have, because it looks exactly like a chain with no history.
    (r.blockId === undefined || nullOr(r.blockId, (v) => typeof v === "string")) &&
    typeof r.ref === "string" &&
    nullOr(r.interval, num) &&
    nullOr(r.winner, (v) => typeof v === "string") &&
    nullOr(r.reward, dec) &&
    nullOr(r.lovelace, dec) &&
    nullOr(r.header, hex) &&
    nullOr(r.coinbase, hex) &&
    nullOr(r.nonce, num) &&
    nullOr(r.committedTarget, dec) &&
    nullOr(r.extranonce, hex)
  );
}

/**
 * The aggregates, over rows in ascending height.
 *
 * Measured from the **attested** times in the datums, not from the Cardano
 * blocks that carried each transaction. Those differ by however long a block
 * transaction waited to confirm, and the attested time is the one the
 * difficulty rule itself uses — so this is both the cheaper reading and the
 * more honest one.
 *
 * `rows` need not be the whole log: pass the tail and the first row's time,
 * which is all a lifetime mean needs.
 */
export function summarise(
  rows: BlockRow[],
  options: {
    /** Rows held in total, when `rows` is only the tail. */
    blocks?: number;
    /** The lowest height held, and the time attested at it. */
    first?: { height: number; time: number };
    complete?: boolean;
    window?: number;
  } = {},
): Summary {
  const window = options.window ?? RECENT_WINDOW;
  const blocks = options.blocks ?? rows.length;
  const last = rows.at(-1);
  const first = options.first ?? (rows[0] ? { height: rows[0].height, time: rows[0].time } : undefined);
  const complete = options.complete ?? (first?.height === 0);

  // Divided by the **height** difference, not by how many rows were stepped
  // over. They are the same number only when the window is unbroken, and a
  // log with a hole in it is normal — a collector restarted while the chain
  // moved leaves one. Counting rows there divides a five-block span by one
  // interval and reports a mean five times too long, which is exactly the kind
  // of wrong figure that reads as a right one.
  let meanRecent: number | null = null;
  let counted = 0;
  if (rows.length >= 2) {
    const stepped = Math.min(window, rows.length - 1);
    const from = rows[rows.length - 1 - stepped]!;
    counted = last!.height - from.height;
    meanRecent = counted > 0 ? (last!.time - from.time) / counted : null;
  }

  const span = last && first ? last.height - first.height : 0;
  const meanSinceGenesis =
    complete && last && first && span > 0 ? (last.time - first.time) / span : null;

  return {
    height: last?.height ?? null,
    firstHeight: first?.height ?? null,
    blocks,
    complete,
    meanRecent,
    window: counted,
    meanSinceGenesis,
  };
}
