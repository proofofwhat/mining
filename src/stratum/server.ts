/**
 * The WHAT Stratum v1 server: one protocol engine, two modes.
 *
 * A miner points at it with a new URL and a Cardano address as the username —
 * whitepaper section 8's "one config change". It speaks the subset of Stratum
 * that real hardware uses: subscribe, authorize, configure (version rolling),
 * submit, plus set_difficulty and notify going the other way.
 *
 * Solo and pool differ in exactly one policy decision — whose address goes in
 * the coinbase, and what happens when a block is found — and that decision is
 * `resolveAddress` and `onBlock`. Everything else, which is all of the wire
 * protocol and all of vardiff, is here and shared; see `./solo.ts` and
 * `./pool.ts`. Forking this file would mean making every protocol fix twice.
 *
 * The server grades shares and hands blocks to a callback. It knows nothing
 * about Cardano; `../submit/` does that.
 */

import { createServer, type Server, type Socket } from "node:net";

import { equal, fromHex, toHex } from "../what/hash.js";
import { RefusedByPolicy } from "../chain/prepay.js";
import {
  shareDifficultyTarget,
  ERRORS,
  fail,
  loggable,
  notify,
  ok,
  parseRequest,
  splitUsername,
} from "./wire.js";
import {
  DEFAULTS,
  buildJob,
  gradeShare,
  notifyParams,
  type GradedShare,
  type Job,
  type JobOptions,
  type Share,
  type Tip,
  isStale,
} from "./job.js";

export interface ServerOptions extends JobOptions {
  port?: number;
  host?: string;
  /** Share difficulty handed to a new connection before vardiff settles. */
  initialDifficulty?: number;
  /** Vardiff aims for one share per this many ms. */
  targetShareIntervalMs?: number;
  minDifficulty?: number;
  maxDifficulty?: number;
  /** Re-issue jobs at least this often, so the loosening target is current. */
  refreshIntervalMs?: number;
  /**
   * Which address goes in the coinbase for this username. Rejects on bad
   * input, which is also how an operator declines to serve an address.
   *
   * Solo mode returns the miner's own. Pool mode returns the pool's, always,
   * which is what makes the pool's single account the one that gets credited.
   *
   * Receives the **account half** of the username: any `.worker` or `#group`
   * suffix has already been stripped by `splitUsername`, so an implementation
   * sees exactly the string a miner with no suffix would have sent.
   */
  /**
   * The commitment bytes for a miner's account half, and the decision to serve
   * them at all.
   *
   * Takes the authoriser as well since 2026-11-12: it is the fifth parameter of
   * a prepay agreement and arrives in the username after a `+`, so a gate that
   * never saw it read the wrong address (design.md §B PP2-01). It takes no
   * part in the commitment — the coinbase commits who is paid, never who may
   * reclaim.
   */
  resolveAddress: (account: string, authoriser?: string) => Uint8Array;
  /** Called once per accepted block. Resolve when it is on chain or rejected. */
  onBlock: (
    found: GradedShare,
    job: Job,
    miner: string,
    /** The authoriser from this session's username, if it named one. */
    authoriser?: string,
  ) => Promise<void>;
  /**
   * Called once per accepted share, with the difficulty it was graded at.
   *
   * Solo mode ignores it: a block pays its finder and nothing else is counted.
   * Pool mode is the reason it exists — this weight is what the share ledger
   * records, and dropping it would leave nothing to pay anyone against.
   */
  onShare?: (miner: string, difficulty: number, graded: GradedShare) => void;
  /** Most sockets served at once. The rest are refused at accept time. */
  maxConnections?: number;
  /** Most sockets from one address, so one host cannot fill the table. */
  maxConnectionsPerIp?: number;
  /** Drop a connection that has not authorized within this long. */
  handshakeTimeoutMs?: number;
  /** Shares one session may submit per minute before it is disconnected. */
  maxSharesPerMinute?: number;
  log?: (line: string) => void;
}

const SERVER_DEFAULTS = {
  port: 3333,
  host: "0.0.0.0",
  initialDifficulty: 0.001,
  targetShareIntervalMs: 5_000,
  minDifficulty: 0.0001,
  maxDifficulty: 1e9,
  refreshIntervalMs: 30_000,
  // The second half of "anyone can connect by entering a URL" is surviving
  // whoever else enters it. Note what needs no mechanism: an operator cannot be
  // drained of ada by mass connections, because ada is only ever spent when a
  // block is found, which costs real electricity. This is about file
  // descriptors and CPU, not money.
  maxConnections: 4_096,
  maxConnectionsPerIp: 64,
  handshakeTimeoutMs: 60_000,
  // Vardiff aims at one share every five seconds. Twelve a minute is the
  // target; a hundred and twenty is a miner ignoring set_difficulty, or a
  // flood.
  maxSharesPerMinute: 600,
};

/**
 * Share keys kept per job before the oldest are forgotten.
 *
 * A backstop on `Session.seen`, not what bounds it — eviction with the job
 * history does that. Vardiff aims at six shares per job and the flood guard
 * disconnects a session at 600 a minute, so a legitimate job cannot approach
 * this. Eight jobs at this cap is about 1 MB a session, against the 32 MB a
 * single session reached under the old flat 100,000 cap.
 */
export const SEEN_PER_JOB = 4_096;

/** Share timestamps vardiff keeps per session, newest last. */
export const VARDIFF_WINDOW = 32;
/** Fewer samples than this and the rate is noise. */
export const VARDIFF_MIN_SAMPLES = 8;
/** Enough elapsed time to judge a rate from a partial window. */
export const VARDIFF_MIN_SPAN_MS = 10_000;

/**
 * Is there enough evidence in the window to retarget on?
 *
 * Ten seconds of it, **or** a full window of it. The span alone used to be the
 * test, and that inverted the mechanism at exactly the rates it exists for: a
 * miner reporting ten shares a second fills all 32 samples in three seconds,
 * so the span never reached ten and vardiff returned for ever. The faster a
 * session went, the less able vardiff was to slow it down — and a session that
 * cannot be slowed down is one the flood guard eventually disconnects, which
 * is how devnet stalled at block 19 on 2026-10-22. A full window is a better
 * rate estimate than a sparse one, not a worse one.
 */
export function rateIsMeasurable(samples: number, spanMs: number): boolean {
  if (samples < VARDIFF_MIN_SAMPLES) return false;
  return spanMs >= VARDIFF_MIN_SPAN_MS || samples >= VARDIFF_WINDOW;
}

class Session {
  readonly id: string;
  subscribed = false;
  authorized = false;
  /**
   * The authorized address, and nothing else. Every financial path reads this:
   * `onShare` keys the pool's ledger on it and `onBlock` pays it. A worker
   * suffix must never reach it, or one miner's balance splits across
   * `addr1…`, `addr1….rig1` and `addr1….rig2`.
   */
  miner = "";
  /** The worker label from the username, sanitised. Stats and logs only. */
  worker = "";
  /**
   * The authoriser this miner named after a `+`, if any.
   *
   * Not financial in the way `miner` is — `Submit` never reads the authoriser,
   * so it decides which of this miner's prepay addresses is read and drawn on,
   * and nothing about who is paid. Kept because the draw happens on the
   * collector, which derives the payout from the coinbase and has no other way
   * to learn the fifth parameter (design.md §B PP2-01).
   */
  authoriser?: string;
  address?: Uint8Array;
  extranonce1: Uint8Array;
  difficulty: number;
  versionRolling = false;
  versionMask = 0;
  /** Jobs this session has been sent, newest last. */
  jobs = new Map<string, Job>();
  /**
   * Shares already counted, so a replay cannot be paid twice — grouped by the
   * job they were found on, and dropped when that job is.
   *
   * Grouping is what bounds it. A share whose job has left `jobs` is already
   * refused as unknown before this is consulted, so an entry for a dead job can
   * never be hit again: it was pure residue. Holding it was expensive, because
   * these keys are long and a `Set` entry costs about 340 bytes — a single
   * session reached 32 MB at the old flat cap of 100,000, filling in under six
   * days at the vardiff-paced rate of one share every five seconds. A hundred
   * long-lived miners wanted some 3 GB for a duplicate check.
   *
   * Bounded now by `jobs` (eight) times the shares submitted against each,
   * which vardiff aims at six per job and the flood guard caps far below the
   * per-job limit.
   */
  seen = new Map<string, Set<string>>();
  shareTimes: number[] = [];
  accepted = 0;
  rejected = 0;
  /** Submissions in the last minute, for the flood check. */
  submissions: number[] = [];
  /** Fires if the connection never authorizes. */
  handshake?: NodeJS.Timeout;
  private buffer = "";

  constructor(
    readonly socket: Socket,
    id: number,
    difficulty: number,
  ) {
    this.id = id.toString(16).padStart(8, "0");
    // Four bytes, unique per connection, so two miners never search the same
    // coinbase space.
    this.extranonce1 = fromHex(this.id);
    this.difficulty = difficulty;
  }

  send(line: string): void {
    if (!this.socket.destroyed) this.socket.write(line);
  }

  /** Feed raw socket data, yielding complete lines. */
  *lines(chunk: string): Generator<string> {
    this.buffer += chunk;
    // A miner that never sends a newline must not grow this without bound.
    if (this.buffer.length > 65536) {
      this.buffer = "";
      throw new Error("oversized line");
    }
    let at: number;
    while ((at = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at + 1);
      if (line) yield line;
    }
  }

  get label(): string {
    const who = this.worker ? `${this.miner}.${this.worker}` : this.miner;
    return `${who || "?"}@${this.socket.remoteAddress ?? "?"}`;
  }
}

export class StratumServer {
  private readonly o: ServerOptions & typeof SERVER_DEFAULTS & typeof DEFAULTS;
  private readonly sessions = new Set<Session>();
  private server?: Server;
  private tip?: Tip;
  private refresh?: NodeJS.Timeout;
  private nextSessionId = 1;
  /** Chain block difficulty, once known: the ceiling on share difficulty. */
  private blockDifficulty?: number;
  /** Set by `clearTip`: the chain is out of reach, so refuse miners. */
  private offline = false;
  /**
   * Set while the operator cannot fund a block, and **not** cleared by
   * `setTip`.
   *
   * Distinct from `offline` because the two conditions recover differently.
   * `offline` means the chain is out of reach, and the next successful tip read
   * is proof it is back — so `setTip` clearing it is right. An unfunded wallet
   * has nothing to do with the tip: polling will keep succeeding, and letting
   * that resume service would hand miners jobs for blocks the node still
   * cannot submit.
   */
  private suspended?: string;

  constructor(options: ServerOptions) {
    this.o = { ...SERVER_DEFAULTS, ...DEFAULTS, ...options };
  }

  private log(line: string): void {
    (this.o.log ?? console.log)(line);
  }

  listen(): Promise<void> {
    this.server = createServer((socket) => this.accept(socket));
    this.refresh = setInterval(() => this.broadcast(false), this.o.refreshIntervalMs);

    return new Promise((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.o.port, this.o.host, () => {
        this.log(`stratum listening on ${this.o.host}:${this.o.port}`);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    if (this.refresh) clearInterval(this.refresh);
    for (const s of this.sessions) {
      if (s.handshake) clearTimeout(s.handshake);
      s.socket.destroy();
    }
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  get port(): number {
    const a = this.server?.address();
    return typeof a === "object" && a ? a.port : this.o.port;
  }

  get minerCount(): number {
    return [...this.sessions].filter((s) => s.authorized).length;
  }

  /**
   * Tell the server the chain moved. Every miner gets a fresh job with
   * `clean_jobs`, which tells them to abandon work on the old parent — the
   * equivalent of a new block arriving on Bitcoin.
   */
  setTip(tip: Tip): void {
    const moved = !this.tip || this.tip.height !== tip.height || !equal(this.tip.hash, tip.hash);
    this.tip = tip;
    if (this.offline) {
      this.offline = false;
      this.log("chain reachable again, accepting miners");
    }
    // A suspension is deliberately not cleared here. See `suspended`.
    if (this.suspended) return;

    // Only re-issue when the chain actually moved. A node polls the tip every
    // few seconds, and broadcasting on every poll would hand each miner a new
    // job that often — every one of which abandons the work in progress and
    // pays the cost of restarting a worker pool. The refresh timer covers the
    // other reason to re-issue, which is the in-flight target loosening.
    if (moved) this.broadcast(true);
  }

  /**
   * The chain has been out of reach for too long to trust the last tip: drop
   * every miner and refuse new ones until `setTip` is called again.
   *
   * Carrying on is worse than stopping. Every job would build on a tip that
   * may have moved, every block found on it would fail, and the miners would
   * have no way to tell -- while a disconnect is what sends a Bitaxe to its
   * fallback pool.
   */
  clearTip(reason: string): void {
    if (this.offline) return;
    this.offline = true;
    this.tip = undefined;
    this.log(`${reason}; dropping ${this.sessions.size} connection(s) until the chain is back`);
    for (const session of this.sessions) session.socket.destroy();
  }

  /**
   * Stop serving because the operator cannot pay for a block.
   *
   * The same reasoning as `clearTip`, for a different cause: every job handed
   * out now is work toward a block this node will fail to submit, and a miner
   * has no way to tell. A disconnect is what sends a rig to its fallback pool,
   * so stopping is kinder than taking electricity for nothing.
   *
   * Unlike `clearTip` the tip is kept, because it is still good — only the
   * wallet is the problem, and `resume` is what the operator's top-up triggers.
   */
  suspend(reason: string): void {
    if (this.suspended) return;
    this.suspended = reason;
    this.log(
      `${reason} — dropping ${this.sessions.size} connection(s); ` +
        "they will reconnect when it can",
    );
    for (const session of this.sessions) session.socket.destroy();
  }

  /** The condition cleared: serve again. */
  resume(): void {
    if (!this.suspended) return;
    this.log("serving again, accepting miners");
    this.suspended = undefined;
    if (this.tip) this.broadcast(true);
  }

  /** Why the server is refusing miners, if it is. */
  get suspendedFor(): string | undefined {
    return this.suspended;
  }

  private broadcast(cleanJobs: boolean): void {
    if (!this.tip || this.suspended) return;
    const now = Date.now();
    for (const session of this.sessions) {
      if (!session.authorized || !session.address) continue;
      if (cleanJobs) {
        session.jobs.clear();
        // The jobs are gone, so every share counted against them is
        // unreachable: a replay now fails the job lookup first.
        session.seen.clear();
      }
      this.sendJob(session, now, cleanJobs);
    }
  }

  private sendJob(session: Session, now: number, cleanJobs: boolean): void {
    if (!this.tip || !session.address) return;

    const job = buildJob(this.tip, session.address, now, this.o);
    job.shareTarget = shareDifficultyTarget(session.difficulty);
    job.shareDifficulty = session.difficulty;
    session.jobs.set(job.id, job);
    // Keep a short history so shares for the previous job still grade.
    while (session.jobs.size > 8) {
      const oldest = session.jobs.keys().next().value;
      if (oldest === undefined) break;
      session.jobs.delete(oldest);
      // Evict its share keys with it. See `Session.seen`.
      session.seen.delete(oldest);
    }
    session.send(notify("mining.notify", notifyParams(job, this.o.prevHashOrder, cleanJobs)));
  }

  private accept(socket: Socket): void {
    const from = socket.remoteAddress ?? "?";

    if (this.offline || this.suspended) {
      socket.destroy();
      return;
    }

    if (this.sessions.size >= this.o.maxConnections) {
      this.log(`refusing ${from}: at the connection limit of ${this.o.maxConnections}`);
      socket.destroy();
      return;
    }
    const fromSameHost = [...this.sessions].filter(
      (s) => s.socket.remoteAddress === from,
    ).length;
    if (fromSameHost >= this.o.maxConnectionsPerIp) {
      this.log(`refusing ${from}: ${fromSameHost} connections already from there`);
      socket.destroy();
      return;
    }

    const session = new Session(socket, this.nextSessionId++, this.o.initialDifficulty);
    this.sessions.add(session);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 60_000);

    // A socket that connects and says nothing costs a descriptor for as long as
    // it likes, and nothing in Stratum obliges it to speak. Give it a minute.
    session.handshake = setTimeout(() => {
      if (!session.authorized) {
        this.log(`${from}: no authorize within ${this.o.handshakeTimeoutMs}ms, closing`);
        socket.destroy();
      }
    }, this.o.handshakeTimeoutMs);

    socket.on("data", (chunk) => {
      try {
        for (const line of session.lines(chunk.toString("utf8"))) {
          this.handle(session, line);
        }
      } catch (err) {
        this.log(`${session.label}: ${(err as Error).message}, closing`);
        socket.destroy();
      }
    });

    socket.on("error", (err) => this.log(`${session.label}: socket error ${err.message}`));
    socket.on("close", () => {
      if (session.handshake) clearTimeout(session.handshake);
      this.sessions.delete(session);
      if (session.authorized) {
        this.log(`${session.label} disconnected (${session.accepted} accepted, ${session.rejected} rejected)`);
      }
    });
  }

  private handle(session: Session, line: string): void {
    let request;
    try {
      request = parseRequest(line);
    } catch {
      this.log(`${session.label}: unparseable line, ignoring`);
      return;
    }

    switch (request.method) {
      case "mining.subscribe":
        session.subscribed = true;
        session.send(
          ok(request.id, [
            [
              ["mining.set_difficulty", session.id],
              ["mining.notify", session.id],
            ],
            toHex(session.extranonce1),
            this.o.extranonce2Size,
          ]),
        );
        return;

      case "mining.configure": {
        // BIP310 version rolling, which is how a Bitaxe gets its extra nonce
        // space. We offer the mask we can tolerate; the miner intersects it.
        const requested = request.params[1] as Record<string, unknown> | undefined;
        const theirMask = Number.parseInt(String(requested?.["version-rolling.mask"] ?? "ffffffff"), 16);
        const mask = (Number.isNaN(theirMask) ? 0 : theirMask) & this.o.versionMask;
        session.versionRolling = mask !== 0;
        session.versionMask = mask;
        session.send(
          ok(request.id, {
            "version-rolling": session.versionRolling,
            "version-rolling.mask": mask.toString(16).padStart(8, "0"),
          }),
        );
        return;
      }

      case "mining.authorize": {
        const username = String(request.params[0] ?? "");
        const from = session.socket.remoteAddress ?? "?";

        // `<address>.<worker>`, the Stratum convention. Only the address half
        // is resolved, and only the address half is remembered as `miner`, so
        // a suffix cannot reach the ledger or a payout. A username with no
        // delimiter comes back out of `splitUsername` untouched.
        let split;
        try {
          split = splitUsername(username);
        } catch (err) {
          const why = (err as Error).message;
          this.log(`${from}: rejected worker suffix in ${loggable(username)}: ${why}`);
          session.send(fail(request.id, [ERRORS.unauthorized[0], `bad worker name: ${why}`] as const));
          return;
        }

        let address: Uint8Array;
        try {
          address = this.o.resolveAddress(split.account, split.authoriser);
        } catch (err) {
          const why = (err as Error).message;
          // Two different refusals, and a rig shows the first words of this.
          // An address that will not parse is the miner's to fix; a funded
          // prepay they have not sent ada to is not a *bad address* at all, and
          // saying so sent them to check the one thing that was right
          // (design.md §B PP2-14). `RefusedByPolicy` is how the gate says
          // which this is.
          const policy = err instanceof RefusedByPolicy;
          this.log(
            `${from}: ${policy ? "refused" : "rejected"} address ` +
              `${loggable(split.account)}: ${why}`,
          );
          session.send(
            fail(request.id, [
              ERRORS.unauthorized[0],
              `${policy ? "refused" : "bad address"}: ${why}`,
            ] as const),
          );
          return;
        }

        session.authorized = true;
        session.miner = split.account;
        session.worker = split.worker;
        if (split.authoriser) session.authoriser = split.authoriser;
        session.address = address;
        if (session.handshake) clearTimeout(session.handshake);
        session.send(ok(request.id, true));
        this.log(`${session.label} authorized`);

        session.send(notify("mining.set_difficulty", [session.difficulty]));
        if (session.versionRolling) {
          session.send(
            notify("mining.set_version_mask", [session.versionMask.toString(16).padStart(8, "0")]),
          );
        }
        if (this.tip) this.sendJob(session, Date.now(), true);
        return;
      }

      case "mining.submit":
        this.submit(session, request.id, request.params);
        return;

      case "mining.extranonce.subscribe":
        session.send(ok(request.id, true));
        return;

      case "mining.suggest_difficulty": {
        const suggested = Number(request.params[0]);
        if (Number.isFinite(suggested) && suggested > 0) {
          session.difficulty = this.clampDifficulty(suggested);
          session.send(notify("mining.set_difficulty", [session.difficulty]));
        }
        return;
      }

      default:
        this.log(`${session.label}: unsupported method ${request.method}`);
        session.send(fail(request.id, ERRORS.unknown));
    }
  }

  /**
   * Tell the server the chain's current block difficulty, so share difficulty
   * can be held at or below it.
   *
   * A share harder than a block is a contradiction: the miner would have to
   * do more work to report progress than to win. Since the target stopped
   * being clamped at Bitcoin's difficulty 1, a young chain sits far below
   * `minDifficulty`, and vardiff's floor was handing out shares a thousand
   * times harder than a block — so every share was also a block, and each one
   * outweighed the pool's whole PPLNS window.
   */
  setBlockDifficulty(difficulty: number): void {
    if (!Number.isFinite(difficulty) || difficulty <= 0) return;
    this.blockDifficulty = difficulty;
    const now = Date.now();
    for (const session of this.sessions) {
      this.setDifficulty(session, this.clampDifficulty(session.difficulty), now, "block difficulty");
    }
  }

  /** The hardest share this server will ask for: the chain is a ceiling. */
  private difficultyCeiling(): number {
    return Math.min(this.o.maxDifficulty, this.blockDifficulty ?? Infinity);
  }

  private clampDifficulty(d: number): number {
    // The block difficulty is a ceiling that outranks minDifficulty: when the
    // chain is easier than the configured floor, the floor has to yield.
    return Math.min(this.difficultyCeiling(), Math.max(this.o.minDifficulty, d));
  }

  /** Move a session's share difficulty and tell it, with a job to bind it. */
  private setDifficulty(session: Session, next: number, now: number, note?: string): boolean {
    if (next === session.difficulty) return false;
    session.difficulty = next;
    session.shareTimes = [now];
    session.send(notify("mining.set_difficulty", [next]));
    // The new difficulty only binds from the next job, so send one.
    this.sendJob(session, now, false);
    const why = note ? ` (${note})` : "";
    this.log(`${session.label}: share difficulty -> ${next.toPrecision(4)}${why}`);
    return true;
  }

  private submit(session: Session, id: unknown, params: unknown[]): void {
    const rid = id as number | string | null;

    if (!session.authorized) return session.send(fail(rid, ERRORS.notSubscribed));

    // Grading a share is a pair of SHA-256s and a comparison. Cheap, but not
    // free, and nothing in the protocol stops a miner submitting as fast as the
    // socket allows. Vardiff aims at one every five seconds; this cuts off a
    // session two orders of magnitude past that.
    //
    // Except that a flood is first an instruction to raise the difficulty and
    // only then grounds for a disconnect. A share may not be harder than a
    // block, so on a chain near the pow limit — where a block costs a couple
    // of hashes — the ceiling can leave no headroom at all: every hash the
    // miner computes is a legitimate share and also a legitimate block, and
    // the flood is the chain being easy rather than a miner misbehaving.
    // Disconnecting there stalls the chain at exactly the difficulty it most
    // needs to climb out of: the only miner is dropped, nothing is mined, and
    // the target never tightens.
    //
    // Extra solutions are already handled where they should be — only one can
    // spend the tip UTxO, so the rest are dropped as stale on submission.
    const now = Date.now();
    session.submissions.push(now);
    while (session.submissions.length > 0 && now - session.submissions[0]! > 60_000) {
      session.submissions.shift();
    }
    if (session.submissions.length > this.o.maxSharesPerMinute) {
      // Raise it before closing it. A session can be flooding while sitting
      // below the ceiling -- pinned at `minDifficulty` on a chain whose block
      // difficulty is only a little above that floor -- and the fix there is
      // the set_difficulty vardiff would have sent, not a disconnect. This is
      // what stalled devnet block 19: the floor bound, the session never
      // reached the ceiling, and the guard read it as abuse.
      const ceiling = this.difficultyCeiling();
      if (session.difficulty < ceiling) {
        this.setDifficulty(session, ceiling, now, "flooding");
        session.submissions = [now];
      } else if (ceiling < this.o.maxDifficulty) {
        // Already at the ceiling, and the ceiling is the chain rather than the
        // operator's cap: there is nothing left to slow it with, so this is the
        // chain being easy and not a miner misbehaving.
        session.submissions = [now];
      } else {
        this.log(
          `${session.label}: ${session.submissions.length} submissions in a minute, closing`,
        );
        session.socket.destroy();
        return;
      }
    }

    const [, jobId, extranonce2Hex, ntimeHex, nonceHex, versionHex] = params as string[];
    const job = session.jobs.get(String(jobId));
    if (!job) {
      session.rejected++;
      return session.send(fail(rid, ERRORS.notFound));
    }

    let share: Share;
    try {
      share = {
        jobId: String(jobId),
        extranonce2: fromHex(String(extranonce2Hex)),
        ntime: Number.parseInt(String(ntimeHex), 16),
        nonce: Number.parseInt(String(nonceHex), 16),
        ...(versionHex === undefined ? {} : { versionBits: Number.parseInt(String(versionHex), 16) }),
      };
    } catch {
      session.rejected++;
      return session.send(fail(rid, ERRORS.unknown));
    }

    if (share.extranonce2.length !== this.o.extranonce2Size) {
      session.rejected++;
      return session.send(fail(rid, ERRORS.unknown));
    }
    if (share.versionBits !== undefined && (share.versionBits & ~session.versionMask) !== 0) {
      // Rolling bits outside the agreed mask would change consensus-relevant
      // version bits, not just the miner's search space.
      session.rejected++;
      return session.send(fail(rid, ERRORS.unknown));
    }

    // The job is the group, so it is not repeated in the key.
    const key = `${toHex(share.extranonce2)}:${share.ntime}:${share.nonce}:${share.versionBits ?? 0}`;
    let seen = session.seen.get(share.jobId);
    if (!seen) {
      seen = new Set();
      session.seen.set(share.jobId, seen);
    }
    if (seen.has(key)) {
      session.rejected++;
      return session.send(fail(rid, ERRORS.duplicate));
    }
    seen.add(key);
    // A backstop, not the bound: eviction with the job history is what keeps
    // this small. One job's worth of shares cannot plausibly reach this —
    // vardiff aims at six per job and the flood guard disconnects at 600 a
    // minute — so hitting it means something is wrong, and forgetting the
    // oldest keys of a live job costs at worst a duplicate paid twice.
    if (seen.size > SEEN_PER_JOB) seen.clear();

    const graded = gradeShare(job, share, session.extranonce1, job.shareTarget);

    if (!graded.isShare && !graded.isBlock) {
      session.rejected++;
      return session.send(fail(rid, ERRORS.lowDifficulty));
    }

    session.accepted++;
    session.send(ok(rid, true));

    // The weight comes from the job, not the session: `mining.set_difficulty`
    // applies from the next job by convention, so a share found at the old
    // difficulty is worth the old difficulty.
    this.o.onShare?.(session.miner, job.shareDifficulty, graded);

    this.vardiff(session);

    if (graded.isBlock) {
      // Only one block can spend the tip UTxO, so a solution for a height the
      // chain has already moved past is worth nothing. Dropping it here, from
      // the tip the server already holds, keeps it out of the submitter
      // entirely — each one that got through cost a chain round-trip to
      // rediscover the same thing, and on an easy chain there are thousands.
      if (this.tip !== undefined && isStale(job, this.tip)) return;

      this.log(
        `BLOCK at height ${job.height} by ${session.miner}: ${toHex(graded.hash.slice().reverse())}`,
      );
      void this.o
        .onBlock(graded, job, session.miner, session.authoriser)
        .catch((err) => this.log(`block submission failed: ${(err as Error).message}`));
    }
  }

  /**
   * Keep each miner reporting at roughly one share per `targetShareInterval`.
   *
   * Without this a Bitaxe at the pool's default would report nothing for
   * minutes while a large rig floods the socket. The figure is advisory — it
   * only sets which shares are worth sending — so adjusting it costs nothing
   * but a notification.
   */
  private vardiff(session: Session): void {
    const now = Date.now();
    session.shareTimes.push(now);
    if (session.shareTimes.length > VARDIFF_WINDOW) session.shareTimes.shift();

    const first = session.shareTimes[0]!;
    const span = now - first;
    if (!rateIsMeasurable(session.shareTimes.length, span)) return;
    if (span <= 0) return;

    const observed = span / (session.shareTimes.length - 1);
    const ratio = observed / this.o.targetShareIntervalMs;
    if (ratio > 0.5 && ratio < 2) return;

    this.setDifficulty(session, this.clampDifficulty(session.difficulty / ratio), now);
  }
}
