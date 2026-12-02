/**
 * The block log: every WHAT block this node has seen, on disk.
 *
 * One JSON object per line, ascending by height, append-only. A block lands
 * every ten minutes on target, so this grows by about 144 rows a day, and a
 * row measures about 1.1 KB on Preview — call it 160 KB a day and 57 MB a
 * year. The write path is one `appendFileSync` per ten minutes. That is the
 * whole argument for a file rather than a database: the shape is
 * append-and-read-a-range, the volume is small, and a node a miner runs should
 * not come with a server to install.
 *
 * It is a **cache of the chain, not a record of record.** Every row can be
 * re-derived from Cardano, which is what `tools/replay.ts` does; nothing is
 * ever only here. That is what makes losing it cheap and makes rewriting it on
 * a rollback acceptable.
 *
 * ## Holes are tracked, not hidden
 *
 * A log started on a running chain begins at whatever height was current, and
 * a collector that was down for an hour leaves a hole. Both are normal. What
 * is not acceptable is reporting a lifetime average over a window that only
 * looks like a lifetime, so `complete` is false unless the log runs from
 * genesis with no gap, and `summarise` refuses the since-genesis figure in
 * that case.
 *
 * ## One writer, enforced
 *
 * A live collector appends to this and merges catch-up chunks into it;
 * `tools/replay.ts` rewrites it whole. Two writers at once would lose each
 * other's rows, because a merge reads the file and writes it back — so a
 * writer takes a lock holding its pid, with liveness checked rather than
 * assumed, exactly as `../pool/ledger.ts` does. A stale lock from a killed
 * process is taken over and said out loud.
 *
 * Readers do not take it (`readOnly`), because looking at a log while a node
 * runs is the only time anyone wants to.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

import { isRow, summarise, type BlockRow, type Summary } from "./row.js";

export interface BlockLogOptions {
  path: string;
  /**
   * How many of the newest rows to keep in memory.
   *
   * The log answers `/blocks` and the averages from this, so it only has to be
   * deeper than the widest window a reader asks for. Everything older is still
   * on disk and still readable; it just costs a file read.
   */
  tail?: number;
  /** Open without writing, for a reader. `record` then refuses. */
  readOnly?: boolean;
  log?: (line: string) => void;
}

const DEFAULTS = { tail: 256, readOnly: false };

/**
 * The fields `correct()` may move: where a block was carried, never what it is.
 *
 * `blockId` because a Cardano block can be replaced under a transaction that
 * stays put, and `interval` because it is measured against the block below,
 * which may not have been recorded when this row was written. Everything else
 * — the hash, the header, the coinbase, the payout — is the block itself, and
 * a second opinion about any of it is a conflict rather than a correction.
 */
const CORRECTABLE = ["blockId", "interval"] as const satisfies ReadonlyArray<keyof BlockRow>;

/**
 * Logs this process has open for writing.
 *
 * The pid file alone cannot catch one process opening the same log twice, and
 * two `BlockLog`s over one file inside a process would lose rows exactly as
 * two processes would — the merge path reads the file and writes it back.
 */
const openHere = new Set<string>();

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** What `record` did, so a caller can log it rather than guess. */
export type Recorded = "appended" | "duplicate" | "replaced" | "gap" | "refused";

export class BlockLog {
  private readonly o: typeof DEFAULTS & BlockLogOptions;
  private readonly log: (line: string) => void;

  /** The newest rows, ascending. Bounded by `tail`. */
  private rows: BlockRow[] = [];
  private count = 0;
  private first?: { height: number; time: number };
  /** Discontinuities in height across the whole file. */
  private holes = 0;

  /** The lock this process holds, while it holds it. */
  private lock?: string;

  constructor(options: BlockLogOptions) {
    this.o = { ...DEFAULTS, ...options };
    this.log = options.log ?? (() => undefined);
    if (!this.o.readOnly) this.acquire();
    this.load();
  }

  /**
   * Take the write lock, or refuse to open.
   *
   * The damage two writers do here is quiet: a merge reads the whole file and
   * writes it back, so whichever wrote first has its rows replaced by a file
   * that never contained them. Nothing in the result looks wrong. The usual
   * way to arrive at it is `npm run replay` against a log a collector is
   * already extending, which is why that is refused here rather than only
   * warned about in a README.
   */
  private acquire(): void {
    const lock = `${this.o.path}.lock`;
    if (openHere.has(lock)) {
      throw new Error(
        `${this.o.path} is already open for writing in this process (pid ${process.pid})`,
      );
    }
    if (existsSync(lock)) {
      const held = Number.parseInt(readFileSync(lock, "utf8").trim(), 10);
      if (Number.isFinite(held) && held !== process.pid && alive(held)) {
        throw new Error(
          `${this.o.path} is held by pid ${held} — stop it first, or read elsewhere. ` +
            `Two writers lose each other's rows, because a merge rewrites the file.`,
        );
      }
      // Stale: the owner is gone. Worth saying, because whatever it was part
      // way through writing went with it — which the next catch-up will find
      // as a hole and fill.
      this.log(`block log: taking over a stale lock from pid ${held}`);
    }
    mkdirSync(dirname(this.o.path), { recursive: true });
    writeFileSync(lock, `${process.pid}\n`);
    openHere.add(lock);
    this.lock = lock;
  }

  /** Give the lock up. A log that is never closed releases it on exit anyway. */
  close(): void {
    if (this.lock === undefined) return;
    rmSync(this.lock, { force: true });
    openHere.delete(this.lock);
    this.lock = undefined;
  }

  private load(): void {
    if (!existsSync(this.o.path)) return;
    const lines = readFileSync(this.o.path, "utf8").split("\n");
    let previous: BlockRow | undefined;
    let bad = 0;

    for (const line of lines) {
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        bad++;
        continue;
      }
      if (!isRow(parsed)) {
        bad++;
        continue;
      }
      const row = parsed;
      if (previous && row.height !== previous.height + 1) this.holes++;
      if (!this.first) this.first = { height: row.height, time: row.time };
      this.rows.push(row);
      if (this.rows.length > this.o.tail) this.rows.shift();
      this.count++;
      previous = row;
    }

    // Not thrown. A truncated last line is what an unclean shutdown leaves,
    // and refusing to open the log over it would cost every row behind it.
    if (bad > 0) this.log(`block log: skipped ${bad} unreadable line(s) in ${this.o.path}`);
    this.log(
      `block log: ${this.count} row(s) from ${this.o.path}` +
        (this.first ? `, heights ${this.first.height}–${this.rows.at(-1)!.height}` : "") +
        (this.holes > 0 ? `, ${this.holes} hole(s)` : ""),
    );
  }

  get path(): string {
    return this.o.path;
  }

  last(): BlockRow | undefined {
    return this.rows.at(-1);
  }

  /** Whether the log runs from genesis to the tip with nothing missing. */
  get complete(): boolean {
    return this.first?.height === 0 && this.holes === 0;
  }

  /** The lowest height held, or undefined on an empty log. */
  get firstHeight(): number | undefined {
    return this.first?.height;
  }

  /**
   * The holes **between** the rows this log holds, lowest first.
   *
   * Deliberately only the interior. Two other kinds of missing block exist and
   * neither belongs here: the history below the first row, which is a
   * different problem because no row sits under it to resume from, and the
   * blocks above the newest, which this file cannot know about because it does
   * not know where the chain's tip is. `planCatchUp` deals with all three, and
   * keeping them apart is what stops an unreachable range below the log from
   * masking the work that *is* reachable.
   *
   * Read off disk, because a hole can be anywhere and the tail only holds the
   * newest rows. Called at startup and once per catch-up chunk, never on a
   * mining path.
   */
  gaps(): Array<{ from: number; to: number }> {
    const rows = this.all();
    const out: Array<{ from: number; to: number }> = [];
    for (let i = 1; i < rows.length; i++) {
      const previous = rows[i - 1]!.height;
      const here = rows[i]!.height;
      if (here > previous + 1) out.push({ from: previous + 1, to: here - 1 });
    }
    return out;
  }

  /**
   * The row below a height, as a place to resume the stream from.
   *
   * A row carries the point of the Cardano block it was in, so the row below a
   * hole is exactly where to intersect: streaming forward from there yields
   * the blocks the hole is made of. A row written before `blockId` existed
   * cannot serve, and says so by being rejected here rather than by producing
   * a point with half of it missing.
   */
  resumePointBelow(height: number): { slot: number; id: string } | undefined {
    if (height <= 0) return undefined;
    const row = this.at(height - 1);
    if (!row || !row.blockId) return undefined;
    return { slot: row.slot, id: row.blockId };
  }

  summary(): Summary {
    return summarise(this.rows, {
      blocks: this.count,
      ...(this.first ? { first: this.first } : {}),
      complete: this.complete,
    });
  }

  /**
   * Rows by height, ascending, from memory where possible.
   *
   * `from` and `to` are inclusive heights. A range the tail does not cover
   * reads the file — tens of megabytes on a years-old chain — and happens when
   * someone asks about old history rather than on any hot path.
   */
  range(from: number, to: number, limit = 256): BlockRow[] {
    if (to < from) return [];
    const oldest = this.rows[0]?.height;
    const fromMemory = oldest !== undefined && from >= oldest;
    const source = fromMemory ? this.rows : this.all();
    const out: BlockRow[] = [];
    for (const row of source) {
      if (row.height < from) continue;
      if (row.height > to) break;
      out.push(row);
      if (out.length >= limit) break;
    }
    return out;
  }

  at(height: number): BlockRow | undefined {
    return this.range(height, height, 1)[0];
  }

  /** Every row, off disk. The only unbounded read here, and it is deliberate. */
  all(): BlockRow[] {
    if (!existsSync(this.o.path)) return [];
    const out: BlockRow[] = [];
    for (const line of readFileSync(this.o.path, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRow(parsed)) out.push(parsed);
      } catch {
        continue;
      }
    }
    return out;
  }

  /**
   * Record a block.
   *
   * Four cases, and the third is the one that matters:
   *
   * - **duplicate** — the same block at a height already held. Ignored, which
   *   is what makes recording idempotent: the collector may see the same tip
   *   from the stream, from a poll and from its own submission.
   * - **gap** — a height beyond the next one. Recorded, and the log stops
   *   claiming to be complete.
   * - **replaced** — a *different* block at a height already held. That is a
   *   rollback, and the rows above it describe a chain Cardano has abandoned,
   *   so they are dropped. Keeping them would leave a log that disagrees with
   *   the chain about who was paid.
   * - **appended** — the next height.
   */
  record(row: BlockRow): Recorded {
    if (this.o.readOnly) return "refused";
    if (!isRow(row)) {
      this.log(`block log: refusing a malformed row`);
      return "refused";
    }

    const last = this.last();
    if (last && row.height <= last.height) {
      const held = this.at(row.height);
      if (held && held.hash === row.hash && held.txid === row.txid) return "duplicate";
      this.truncateFrom(row.height);
      this.append(row);
      this.log(
        `block log: height ${row.height} replaced — a rollback dropped ` +
          `${last.height - row.height + 1} row(s)`,
      );
      return "replaced";
    }

    const gap = last !== undefined && row.height > last.height + 1;
    this.append(row);
    if (gap) {
      this.holes++;
      this.log(`block log: recorded ${row.height} after ${last!.height} — ${
        row.height - last!.height - 1
      } block(s) missing`);
      return "gap";
    }
    return "appended";
  }

  private append(row: BlockRow): void {
    mkdirSync(dirname(this.o.path), { recursive: true });
    appendFileSync(this.o.path, JSON.stringify(row) + "\n");
    if (!this.first) this.first = { height: row.height, time: row.time };
    this.rows.push(row);
    if (this.rows.length > this.o.tail) this.rows.shift();
    this.count++;
  }

  /**
   * Drop every row at `height` and above, on disk and in memory.
   *
   * Written whole through a temporary file and a rename, so an interrupted
   * rewrite leaves the old log rather than half of a new one. Rare — a reorg
   * deep enough to reach a WHAT block at all — and the file is small.
   */
  private truncateFrom(height: number): void {
    this.write(this.all().filter((r) => r.height < height));
  }

  /**
   * Write the log whole and re-derive everything held in memory from it.
   *
   * The one place a rewrite happens, so the three callers — a rollback, a
   * merge and a rebuild — cannot disagree about what the file and the memory
   * mean afterwards. Temporary file and a rename, so an interrupted write
   * leaves the previous log intact.
   *
   * Counts are recomputed rather than adjusted: the rows that carried a hole
   * may be the very ones just dropped, and an adjusted count that is wrong is
   * worse than a recount that costs a pass over a few thousand rows.
   */
  private write(rows: BlockRow[]): void {
    const tmp = `${this.o.path}.rewriting`;
    mkdirSync(dirname(this.o.path), { recursive: true });
    writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
    renameSync(tmp, this.o.path);

    this.rows = rows.slice(-this.o.tail);
    this.count = rows.length;
    this.first = rows[0] ? { height: rows[0].height, time: rows[0].time } : undefined;
    this.holes = 0;
    for (let i = 1; i < rows.length; i++) {
      if (rows[i]!.height !== rows[i - 1]!.height + 1) this.holes++;
    }
  }

  /**
   * Add rows that may belong anywhere, without losing what is already held.
   *
   * `record` is for the live stream, where a row below the newest means a
   * rollback and the rows above it are wrong. **A catch-up is the opposite
   * case**: it is filling in history on purpose, and if it went through
   * `record` the first row it recovered would be read as a reorg and would
   * truncate everything the live stream had collected. Hence a second door,
   * with the opposite rule: union by height, keep what is there, never
   * truncate.
   *
   * On a height held twice with different hashes the **existing** row wins and
   * the incoming one is dropped loudly. Both came from chain-sync, so a
   * disagreement means the chain reorganised between the two reads — and the
   * live stream is the half that is still running and will correct itself
   * through its own rollback path. A catch-up reading history must not get a
   * vote on the present.
   *
   * Written whole, through a temporary file and a rename: an interrupted merge
   * leaves the log as it was rather than half of a new one. The caller merges
   * in chunks, so a process killed mid-catch-up loses at most one chunk and
   * the next startup resumes from the hole that is left.
   */
  merge(rows: BlockRow[]): { added: number; conflicts: number } {
    if (this.o.readOnly) throw new Error("this log was opened read-only");

    const sound = rows.filter((row) => {
      if (isRow(row)) return true;
      this.log("block log: refusing a malformed row in a merge");
      return false;
    });
    if (sound.length === 0) return { added: 0, conflicts: 0 };

    /**
     * The fast path: every row is above everything held, so this is an append.
     *
     * The common case by far, because a catch-up walks *forward* — and it is
     * the difference between a rebuild that scales and one that does not.
     * Measured on Preview: a row is about 1.1 KB, so a year of blocks is some
     * 57 MB, and the general path below reads the whole file once per chunk.
     * A from-genesis rebuild on a chain with 50,000 blocks would read that
     * file a thousand times. Appending when nothing needs reordering makes a
     * chunk cost its own size and nothing more.
     */
    const highest = this.last()?.height;
    const ascending = sound.every((row, i) => i === 0 || row.height > sound[i - 1]!.height);
    if (ascending && (highest === undefined || sound[0]!.height > highest)) {
      let previous = highest;
      for (const row of sound) {
        if (previous !== undefined && row.height !== previous + 1) this.holes++;
        this.append(row);
        previous = row.height;
      }
      return { added: sound.length, conflicts: 0 };
    }

    const byHeight = new Map<number, BlockRow>();
    for (const row of this.all()) byHeight.set(row.height, row);

    let added = 0;
    let conflicts = 0;
    for (const row of sound) {
      const held = byHeight.get(row.height);
      if (held) {
        if (held.hash !== row.hash) {
          conflicts++;
          this.log(
            `block log: height ${row.height} differs from what is held ` +
              `(${held.hash.slice(0, 16)}… vs ${row.hash.slice(0, 16)}…); keeping the held row`,
          );
        }
        continue;
      }
      byHeight.set(row.height, row);
      added++;
    }

    if (added === 0) return { added, conflicts };

    const merged = [...byHeight.values()].sort((a, b) => a.height - b.height);
    this.write(merged);
    return { added, conflicts };
  }

  /**
   * Correct metadata on rows already held, where the block itself is unchanged.
   *
   * `merge` keeps the held row at a height it already has, which is right: two
   * answers about what a block *is* are a conflict, and the first one wins
   * rather than the last one. But some fields say where a block was *carried*
   * rather than what it is, and those can be wrong in a way the chain itself
   * later settles. A transaction recorded in a Cardano block that then loses a
   * slot battle keeps its slot and gets a new block id; the follower wrote down
   * the block it watched, and the chain kept the winner. Six rows on Preview
   * were in exactly that state.
   *
   * It matters beyond tidiness. `blockId` with `slot` is a chain-sync resume
   * point, and a point naming an orphaned block is not on the chain — so a
   * catch-up resuming from one of those rows asks for an intersection that
   * cannot be found.
   *
   * The rule that makes this safe is the hash. A correction is accepted only
   * where the held row and the replacement agree on `hash`, which is the block
   * itself; anything else is a different block at the same height and is
   * refused, loudly, exactly as `merge` refuses it. Only the fields listed in
   * `CORRECTABLE` can move, so nothing here can quietly restate the work.
   */
  correct(rows: BlockRow[]): { corrected: number; refused: number; changes: string[] } {
    if (this.o.readOnly) throw new Error("this log was opened read-only");

    const byHeight = new Map<number, BlockRow>();
    for (const row of this.all()) byHeight.set(row.height, row);

    const changes: string[] = [];
    let corrected = 0;
    let refused = 0;

    for (const row of rows) {
      if (!isRow(row)) continue;
      const held = byHeight.get(row.height);
      if (!held) continue;
      if (held.hash !== row.hash) {
        refused++;
        this.log(
          `block log: refusing to correct height ${row.height} — a different block ` +
            `(${held.hash.slice(0, 16)}… vs ${row.hash.slice(0, 16)}…)`,
        );
        continue;
      }
      let touched = false;
      for (const field of CORRECTABLE) {
        if (held[field] === row[field]) continue;
        changes.push(
          `height ${row.height}: ${field} ${String(held[field])} -> ${String(row[field])}`,
        );
        (held as unknown as Record<string, unknown>)[field] = row[field];
        touched = true;
      }
      if (touched) corrected++;
    }

    if (corrected > 0) {
      this.write([...byHeight.values()].sort((a, b) => a.height - b.height));
    }
    return { corrected, refused, changes };
  }

  /**
   * Replace the log with these rows, in order.
   *
   * The rebuild path (`tools/replay.ts`). Refuses a log that already has rows
   * unless `force`, because the one way to lose history here is to rebuild
   * over a good log with a short read.
   */
  rewrite(rows: BlockRow[], force = false): void {
    if (this.o.readOnly) throw new Error("this log was opened read-only");
    if (this.count > 0 && !force) {
      throw new Error(
        `${this.o.path} already holds ${this.count} row(s); pass force to rebuild over it`,
      );
    }
    for (const row of rows) {
      if (!isRow(row)) {
        throw new Error(
          `refusing to write a malformed row: ${JSON.stringify(row).slice(0, 120)}`,
        );
      }
    }
    this.write(rows);
  }
}
