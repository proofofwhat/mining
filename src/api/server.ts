/**
 * A read-only HTTP view of what this node knows about its chain.
 *
 * The site's status page, and anything else that wants WHAT data, reads this
 * rather than a third-party indexer. GET only, no key, no chain access, no
 * state of its own: it formats what the host process already holds.
 *
 * ## What it serves, and what it refuses to
 *
 * **Inputs and identity, never derived figures.** The allowed target, the
 * difficulty a reader sees moving, the implied hashrate and the decay curve
 * are all `../what/difficulty.ts` evaluated at a clock reading. That law
 * already exists twice — in TypeScript and in the validator — and
 * `npm run parity` is what holds the two together. A third copy, snapshotted
 * into a JSON response, would be a copy nothing checks, and it would be stale
 * by the time it rendered: the figure moves continuously while a block is in
 * flight, and a response sits in a CDN for as long as it sits there.
 *
 * So this serves `baseTarget`, `time` and `chainTime`, and the consumer
 * derives the rest by calling `allowedTarget` in `../what/difficulty.ts` with
 * them — the same function the server itself picks share targets with.
 *
 * ## Who answers
 *
 * On a split node this runs inside the **edge**, whose receiver is the only
 * thing on that box that knows any of this — see `../tiplink/receiver.ts`.
 * The single-process node holds the same facts directly and can host the same
 * server by satisfying `ApiSource`.
 *
 * Everything here is therefore a copy of what the collector said, and carries
 * exactly the authority the jobs handed to miners do: none. The bytes it
 * reports are checkable against the chain by anyone who cares to.
 *
 * ## What it cannot say
 *
 * The difference between a chain with no blocks yet and a link that has told
 * us nothing. The collector pushes state only once a tip exists, so silence is
 * ambiguous here in a way it is not on the chain-facing box. This answers
 * `waiting` and says the link's health alongside it, rather than guessing.
 */

import { createServer, type Server } from "node:http";

import type { BlockCache, LinkFacts } from "../tiplink/receiver.js";
import { toHex } from "../what/hash.js";
import {
  DIFFICULTY_ONE_TARGET,
  HALF_LIFE,
  HALVING_NUMBER,
  INITIAL_PAYOUT,
  MAX_SHIFT,
  MAX_VALIDITY_SPAN,
  POW_LIMIT,
  TARGET_SPACING,
  TIP_TOKEN_NAME,
  TOKEN_NAME,
} from "../what/parameters.js";

/** Bumped when a response shape changes in a way a reader could misread. */
export const API_VERSION = 1;

/**
 * The host process, as this server needs it.
 *
 * One property, so the single-process node can satisfy it as easily as the
 * receiver does. Read per request and expected to be cheap: it is a formatting
 * of state already in memory, never a query.
 */
export interface ApiSource {
  readonly facts: LinkFacts;
  /** The blocks this host can tell a reader about. */
  readonly blockCache: BlockCache;
}

export interface ApiOptions {
  source: ApiSource;
  port: number;
  /**
   * Interface to bind.
   *
   * All of it, by default: this is the one thing on the public box that is
   * meant to be read from outside. Nothing it serves is a secret — the same
   * figures are on the chain — so the exposure is the endpoint's availability,
   * not its contents.
   */
  host?: string;
  /**
   * How long a response may be reused, in seconds.
   *
   * The tip moves every ten minutes and the clock every twenty seconds, so a
   * few seconds of cache costs a reader nothing and protects the box from a
   * page that refreshes in a loop. Readers that need the clock exact derive it
   * from `chainTime` and their own, which is what the status page does.
   */
  maxAgeSeconds?: number;
  log?: (line: string) => void;
}

const DEFAULTS = { host: "0.0.0.0", maxAgeSeconds: 5 };

/**
 * The parameters that fix what a block is worth and when it is due.
 *
 * Constants, not readings — they are compiled into every build of the node and
 * into the validator. They are here so a reader can interpret the numbers in
 * `/tip` without having the repo: a base target means nothing without the
 * target spacing and the half-life it decays against.
 */
function rules() {
  // The indivisible unit, as everywhere else in the tree: the initial payout
  // is 50 WHAT, so this is 1e8 and the token carries eight decimals.
  const unit = INITIAL_PAYOUT / 50n;
  return {
    targetSpacing: TARGET_SPACING,
    halfLife: HALF_LIFE,
    powLimit: POW_LIMIT.toString(),
    difficultyOneTarget: DIFFICULTY_ONE_TARGET.toString(),
    halvingNumber: HALVING_NUMBER,
    initialPayout: INITIAL_PAYOUT.toString(),
    maxShift: MAX_SHIFT,
    maxValiditySpan: MAX_VALIDITY_SPAN,
    token: {
      name: TOKEN_NAME,
      tipTokenName: TIP_TOKEN_NAME,
      unit: unit.toString(),
      decimals: unit.toString().length - 1,
    },
  };
}

/** Tier one: which chain this is. Nothing here moves. */
function chain(facts: LinkFacts) {
  const hello = facts.hello;
  if (!hello) {
    return {
      status: 503,
      body: {
        api: API_VERSION,
        state: "waiting",
        detail: "no collector has agreed on a chain yet",
        link: link(facts),
      },
    };
  }
  return {
    status: 200,
    body: {
      api: API_VERSION,
      state: "known",
      network: hello.network,
      policyId: hello.policy,
      tipAddress: hello.scriptAddress,
      mode: hello.mode,
      rules: rules(),
    },
  };
}

function link(facts: LinkFacts) {
  return {
    connected: facts.connected,
    stale: facts.stale,
    lastTickAt: facts.lastTickAt === 0 ? null : new Date(facts.lastTickAt).toISOString(),
  };
}

/**
 * Tiers two and three: the tip, and Cardano's clock.
 *
 * `hash` is internal byte order, the order the header commits and the order
 * the tiplink carries. An explorer prints it reversed; that reversal is the
 * reader's, by `displayHash`, so this file never holds two spellings of the
 * same hash.
 *
 * `chainTime` is the validator's clock as this box best understands it — the
 * last Cardano block time the collector reported, carried forward by the
 * host's own clock between ticks. It is the reading every time-dependent
 * figure must be computed against, and the reason a reader should not use its
 * own `Date.now()`: it is the chain's time, not this machine's.
 */
function tip(facts: LinkFacts) {
  const hello = facts.hello;
  const state = facts.state;
  const readAt = new Date().toISOString();

  if (!hello || !state || facts.chainTime === undefined) {
    return {
      status: 503,
      body: {
        api: API_VERSION,
        state: "waiting",
        detail: facts.stale
          ? "the link to the chain is stale; this box has no current tip"
          : "no tip has arrived yet",
        readAt,
        ...(hello ? { network: hello.network, policyId: hello.policy } : {}),
        tip: null,
        link: link(facts),
      },
    };
  }

  return {
    status: 200,
    body: {
      api: API_VERSION,
      state: "running",
      network: hello.network,
      policyId: hello.policy,
      tipAddress: hello.scriptAddress,
      readAt,
      hostTime: Date.now(),
      chainTime: facts.chainTime,
      tip: {
        height: state.height,
        hash: toHex(state.hash),
        time: state.time,
        baseTarget: state.baseTarget.toString(),
        ...(facts.ref ? { ref: facts.ref } : {}),
      },
      link: link(facts),
    },
  };
}

/**
 * The blocks, newest first, and how far back the window reaches.
 *
 * Every row is a copy of what is on chain, and it is served with the bytes it
 * was derived from — the header and the coinbase — so a reader can redo the
 * validator's own check rather than take this box's word for any of it. That
 * is the whole reason the bytes are in a row: conclusions are cheap to send
 * and impossible to audit.
 *
 * `window` is the honest part. The cache is bounded and the collector's log
 * may not reach genesis, so a reader is told what range it is looking at and
 * whether the history behind it is whole. A page that assumes otherwise
 * reports a lifetime average over a window.
 */
function blocks(cache: BlockCache, from?: number, to?: number, limit = 50) {
  const rows = cache.rows.filter(
    (r) => (from === undefined || r.height >= from) && (to === undefined || r.height <= to),
  );
  const newestFirst = rows.slice(-Math.max(1, Math.min(limit, 500))).reverse();

  return {
    status: 200,
    body: {
      api: API_VERSION,
      blocks: newestFirst,
      window: {
        from: cache.rows[0]?.height ?? null,
        to: cache.rows.at(-1)?.height ?? null,
        held: cache.rows.length,
        filling: cache.filling,
      },
      log: cache.summary,
    },
  };
}

function oneBlock(cache: BlockCache, height: number) {
  const row = cache.rows.find((r) => r.height === height);
  if (!row) {
    return {
      status: 404,
      body: {
        api: API_VERSION,
        error: `block ${height} is not in this window`,
        window: {
          from: cache.rows[0]?.height ?? null,
          to: cache.rows.at(-1)?.height ?? null,
        },
      },
    };
  }
  return { status: 200, body: { api: API_VERSION, block: row } };
}

/**
 * The aggregates, as the collector computed them.
 *
 * Not recomputed here. The figures that need every block since genesis can
 * only be right where every block is, which is the collector's log — this box
 * holds a window. Passing the collector's own answer through unchanged is the
 * difference between a reading and a guess dressed as one.
 */
function summary(cache: BlockCache) {
  return {
    status: 200,
    body: {
      api: API_VERSION,
      log: cache.summary,
      window: { from: cache.rows[0]?.height ?? null, to: cache.rows.at(-1)?.height ?? null },
    },
  };
}

function index() {
  return {
    status: 200,
    body: {
      api: API_VERSION,
      endpoints: {
        "/chain": "which chain this is, and the constants its figures mean nothing without",
        "/tip": "the tip, and Cardano's clock to read it against",
        "/blocks": "the blocks in this box's window, newest first, with their bytes",
        "/blocks/<height>": "one block",
        "/summary": "how long blocks have been taking, over the log and the window",
      },
      note:
        "Time-dependent figures — allowed difficulty, implied hashrate — are not served. " +
        "Derive them from baseTarget, tip.time and chainTime with the node's own rule.",
    },
  };
}

/**
 * The HTTP server.
 *
 * Deliberately `node:http` and no framework, for the same reason
 * `../chain/ogmios.ts` uses the global `WebSocket` and the Stratum server uses
 * `node:net`: a node a miner runs should not carry a dependency tree to serve
 * two documents.
 */
export class ApiServer {
  private readonly o: typeof DEFAULTS & ApiOptions;
  private readonly log: (line: string) => void;
  private server?: Server;

  constructor(options: ApiOptions) {
    this.o = { ...DEFAULTS, ...options };
    this.log = options.log ?? (() => undefined);
  }

  /** The port actually bound, which matters when `port` was 0 in a test. */
  get port(): number {
    const address = this.server?.address();
    return typeof address === "object" && address !== null ? address.port : this.o.port;
  }

  /** One path to one answer. Split out so the routing is readable as a list. */
  private route(
    path: string,
    number: (name: string) => number | undefined,
  ): { status: number; body: unknown } {
    const source = this.o.source;
    if (path === "/") return index();
    if (path === "/chain") return chain(source.facts);
    if (path === "/tip") return tip(source.facts);
    if (path === "/summary") return summary(source.blockCache);
    if (path === "/blocks") {
      return blocks(source.blockCache, number("from"), number("to"), number("limit") ?? 50);
    }
    const one = /^\/blocks\/(\d+)$/.exec(path);
    if (one) return oneBlock(source.blockCache, Number(one[1]));
    return { status: 404, body: { api: API_VERSION, error: `no such endpoint: ${path}` } };
  }

  async listen(): Promise<void> {
    this.server = createServer((req, res) => {
      // Reading is the whole of it. A write path would be a second way to move
      // the chain state, and there is only meant to be one.
      const allowed = req.method === "GET" || req.method === "HEAD";
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const number = (name: string): number | undefined => {
        const raw = url.searchParams.get(name);
        if (raw === null) return undefined;
        const value = Number(raw);
        return Number.isFinite(value) ? value : undefined;
      };

      const answer = !allowed
        ? { status: 405, body: { api: API_VERSION, error: "read-only: GET or HEAD" } }
        : this.route(path, number);

      const payload = Buffer.from(JSON.stringify(answer.body, null, 2) + "\n", "utf8");
      res.writeHead(answer.status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(payload.length),
        // Anyone may read it from a browser. It is public chain data served
        // from a box whose job is to be reachable by strangers.
        "access-control-allow-origin": "*",
        // A refusal is a reading too — "this box is blind right now" is news,
        // and caching it for a few seconds is the same protection as caching
        // the good case. `no-store` here would make an outage the one thing
        // that hits the socket on every refresh.
        "cache-control": `public, max-age=${this.o.maxAgeSeconds}`,
        allow: "GET, HEAD",
      });
      if (req.method === "HEAD") res.end();
      else res.end(payload);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.o.port, this.o.host, () => {
        this.server!.removeListener("error", reject);
        resolve();
      });
    });
    this.log(`api listening on ${this.o.host}:${this.port}`);
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    // A keep-alive connection would otherwise hold the close open until it
    // times out, which on a shutdown path reads as a hang.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
