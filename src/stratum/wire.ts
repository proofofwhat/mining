/**
 * Stratum v1 wire format: newline-delimited JSON-RPC 2.0-ish objects over TCP,
 * plus the byte-order conversions the protocol has accumulated.
 *
 * Stratum is not a specification so much as a set of behaviours that cgminer
 * and its descendants happen to agree on. The parts that bite are byte orders:
 * the same 32 bytes travel in three different arrangements depending on which
 * field of which message they are in.
 */

export interface Request {
  id: number | string | null;
  method: string;
  params: unknown[];
}

export interface Response {
  id: number | string | null;
  result: unknown;
  error: [number, string, unknown?] | null;
}

export interface Notification {
  id: null;
  method: string;
  params: unknown[];
}

/** Stratum error codes, as the reference pools use them. */
export const ERRORS = {
  unknown: [20, "Other/Unknown"] as const,
  notFound: [21, "Job not found"] as const,
  duplicate: [22, "Duplicate share"] as const,
  lowDifficulty: [23, "Low difficulty share"] as const,
  unauthorized: [24, "Unauthorized worker"] as const,
  notSubscribed: [25, "Not subscribed"] as const,
};

export function ok(id: Request["id"], result: unknown): string {
  return JSON.stringify({ id, result, error: null } satisfies Response) + "\n";
}

export function fail(id: Request["id"], err: readonly [number, string]): string {
  return JSON.stringify({ id, result: null, error: [err[0], err[1], null] }) + "\n";
}

export function notify(method: string, params: unknown[]): string {
  return JSON.stringify({ id: null, method, params } satisfies Notification) + "\n";
}

export function parseRequest(line: string): Request {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== "object" || parsed === null) throw new Error("not an object");

  const { id, method, params } = parsed as Record<string, unknown>;
  if (typeof method !== "string") throw new Error("missing method");

  return {
    id: (id as Request["id"]) ?? null,
    method,
    params: Array.isArray(params) ? params : [],
  };
}

// ## Usernames

/**
 * Longest worker label kept. Beyond this it is truncated, not refused: the
 * label is cosmetic, and a rig with a long name should still mine.
 */
export const MAX_WORKER_LABEL = 32;

/** Characters a worker label may contain, once split off. */
const WORKER_LABEL_CHAR = /[a-zA-Z0-9_-]/;

/** A Stratum username, split into the part that is money and the part that is not. */
export interface StratumUsername {
  /**
   * The Cardano address, and the only half of a username anything financial may
   * be keyed on. Everything before the first `+`, `.` or `#`.
   */
  account: string;
  /** The worker label, sanitised. Empty when the username carried none. */
  worker: string;
  /**
   * The credential allowed to reclaim this miner's prepay, as 56 hex
   * characters, when the username carried one after a `+`.
   *
   * Absent means the payout address's own credential, which is what
   * `derivePrepay` defaults to and what every miner who does not care about it
   * gets. **It carries no authority** — `Submit` never reads the authoriser, so
   * the most this can do is point a balance read at a different address, which
   * refuses the miner who sent it and nobody else.
   */
  authoriser?: string;
}

/**
 * Split `<address>[+<authoriser>]` and `.<worker>` / `#<group>` apart.
 *
 * Both forms are the convention: cgminer-era pools use `.`, and AxeOS offers
 * `#` for grouping. A username with neither delimiter is returned verbatim,
 * which is every username that worked before this existed.
 *
 * The split is unambiguous because bech32 has neither character: the charset is
 * `qpzry9x8gf2tvdw0s3jn54khce6mua7l` under an `addr1`/`addr_test1` prefix, and
 * `bech32ToCommitment` gates on exactly that. So the **first** delimiter ends
 * the address, always — which is also why a worker name with dots of its own
 * cannot push the address boundary around.
 *
 * ## The authoriser, after a `+`
 *
 * `addr_test1…+<56 hex>` names the credential allowed to reclaim this miner's
 * prepay, and it is the fifth parameter of their agreement. It is here because
 * an endpoint derives a prepay from four facts and had **no way to learn the
 * fifth**, so a miner who nominated an authoriser funded an address no endpoint
 * ever read — refused at authorize, pointed at the default-authoriser address,
 * and left with a balance only the payout key could reclaim, which is the
 * position the nomination exists to avoid (design.md §B PP2-01).
 *
 * `+` for the same reason `.` and `#` work: bech32 does not contain it, so the
 * boundary cannot move. Hex rather than an address because a nominated
 * throwaway key may have no address anybody uses.
 *
 * It is **not a secret and carries no authority**: `derive` prints it, `Submit`
 * never reads it, and the only thing it changes is which address the endpoint
 * looks at. An edge that lies about it sends a miner's own ask to the wrong
 * balance, which refuses that miner and nobody else.
 *
 * The cost is length — 57 characters on top of an address that may already be
 * 108 — and a rig's username field is the limit. A miner who cannot fit it
 * leaves it out and uses the default, which is the arrangement that needs no
 * fifth parameter at all.
 *
 * The label is then truncated at the first character outside
 * `[a-zA-Z0-9_-]`, because it is the first arbitrary string an
 * unauthenticated client hands us and it reaches logs and any dashboard.
 * Truncating rather than rejecting keeps `rig1.cpu` working (as `rig1`); a
 * label with nothing usable at the front is refused outright, so garbage is
 * still an error and not silence.
 */
export function splitUsername(username: string): StratumUsername {
  const at = username.search(/[.#]/);
  const head = at < 0 ? username : username.slice(0, at);
  const label = at < 0 ? "" : username.slice(at + 1);

  // The authoriser is parsed off the account half before the worker label, so
  // `addr…+hash.rig1` works and the three fields cannot reorder.
  const plus = head.indexOf("+");
  const account = plus < 0 ? head : head.slice(0, plus);
  const authoriser = plus < 0 ? "" : head.slice(plus + 1).toLowerCase();
  if (plus >= 0 && !/^[0-9a-f]{56}$/.test(authoriser)) {
    throw new Error(
      "the part after + must be a 28-byte credential as 56 hex characters: " +
        "it is the authoriser allowed to reclaim your prepay, which `npm run " +
        "prepay -- derive` prints",
    );
  }
  if (at < 0) return { account, worker: "", ...(authoriser ? { authoriser } : {}) };

  let worker = "";
  for (const ch of label.slice(0, MAX_WORKER_LABEL)) {
    if (!WORKER_LABEL_CHAR.test(ch)) break;
    worker += ch;
  }
  // A trailing delimiter and nothing after it is just a bare address typed
  // untidily. A label that is *all* unusable is a mistake worth naming.
  if (label.length > 0 && worker.length === 0) {
    throw new Error("worker name must start with a letter, digit, - or _");
  }
  return { account, worker, ...(authoriser ? { authoriser } : {}) };
}

/**
 * Make a client-supplied string safe to put in a log line.
 *
 * Everything a miner sends arrives before it has proven anything, so the
 * rejection path logs attacker-chosen bytes by construction. Control
 * characters would forge log lines; unbounded length would drown them.
 */
export function loggable(value: string): string {
  const printable = value.replace(/[^\x20-\x7e]/g, "?");
  return printable.length > 96 ? printable.slice(0, 96) + "…" : printable;
}

// ## Byte orders

/**
 * Reverse each 4-byte word in place, leaving word order alone.
 *
 * This is what `mining.notify`'s prevhash field conventionally carries: the
 * header's 32 bytes, word-swapped. It comes from miners reading the hex into
 * 32-bit words with one endianness and writing the header with the other.
 */
export function swab32(bytes: Uint8Array): Uint8Array {
  if (bytes.length % 4 !== 0) throw new Error("swab32 needs a multiple of 4 bytes");
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 4) {
    out[i] = bytes[i + 3]!;
    out[i + 1] = bytes[i + 2]!;
    out[i + 2] = bytes[i + 1]!;
    out[i + 3] = bytes[i]!;
  }
  return out;
}

/**
 * How to arrange the 32 prevhash bytes in `mining.notify`.
 *
 * `swab32` is the convention cgminer, cpuminer and most pools use, and a
 * Bitaxe Gamma 601 confirmed it on 2026-10-10. `raw` and `reversed` stay
 * available behind `--prevhash-order` in case a firmware disagrees, but
 * nothing known does.
 *
 * Getting it wrong produces a server that looks healthy and accepts no
 * shares, because every hash is computed over a header the miner assembled
 * differently from the one the pool grades against. Read `STRATUM-WIRE.md`
 * before reaching for these options if that is what you are seeing: the one
 * time it happened the cause was nbits, and changing this made it worse.
 */
export type PrevHashOrder = "swab32" | "raw" | "reversed";

export function encodePrevHash(hash: Uint8Array, order: PrevHashOrder): Uint8Array {
  switch (order) {
    case "swab32":
      return swab32(hash);
    case "raw":
      return new Uint8Array(hash);
    case "reversed":
      return new Uint8Array(hash).reverse();
  }
}

export function decodePrevHash(wire: Uint8Array, order: PrevHashOrder): Uint8Array {
  // Every option is its own inverse.
  return encodePrevHash(wire, order);
}

/**
 * The difficulty figure `mining.set_difficulty` carries.
 *
 * Miners use it only to decide which shares are worth reporting, so the pool
 * can set it far below the block target to get a steady share stream from
 * small hardware. It is advisory: the block check is the real target.
 */
export function shareDifficultyTarget(difficulty: number): bigint {
  const DIFF1 = 0xffffn * 2n ** 208n;
  if (difficulty <= 0) return DIFF1;
  // Scale up before dividing so fractional difficulties survive.
  return (DIFF1 * 1_000_000n) / BigInt(Math.max(1, Math.round(difficulty * 1_000_000)));
}
