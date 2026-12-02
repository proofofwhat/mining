/**
 * The read-only HTTP API: what it says, and what it refuses to say.
 *
 * No chain, no key, no tiplink socket — the server formats an `ApiSource`, so
 * the source here is a plain object and every case is reachable, including the
 * ones a live box reaches only during an outage.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { API_VERSION, ApiServer } from "../src/api/server.js";
import { buildRow, summarise, type BlockRow } from "../src/blocks/row.js";
import type { BlockCache, LinkFacts } from "../src/tiplink/receiver.js";
import { buildCoinbase, merkleRoot } from "../src/what/coinbase.js";
import { fromHex, sha256d, toHex } from "../src/what/hash.js";
import { headerHash, serialiseHeader } from "../src/what/header.js";

const POLICY = "b8a9038d0202eb43ee69d394a0cfd9e85a7fe924ed9cd2e52aa98d5f";
const HASH = "ab".repeat(32);

const hello = {
  t: "hello" as const,
  v: 1,
  network: "preview",
  policy: POLICY,
  scriptAddress: "addr_test1wzhhs67lh09pj08tsdftgptkguwqmh9x6cnpwcjy3tgrjlcxuypv6",
  mode: "solo",
};

const running: LinkFacts = {
  hello,
  state: { height: 110, hash: fromHex(HASH), time: 1_761_570_000_000, baseTarget: 1n << 208n },
  ref: "27fb74d0".padEnd(64, "0") + "#0",
  chainTime: 1_761_570_123_000,
  lastTickAt: Date.now(),
  connected: true,
  stale: false,
};

const EMPTY_CACHE: BlockCache = {
  rows: [],
  summary: {
    height: null,
    firstHeight: null,
    blocks: 0,
    complete: false,
    meanRecent: null,
    window: 0,
    meanSinceGenesis: null,
  },
  filling: false,
};

/** A server over a mutable source, so a test can change the facts under it. */
async function serving(facts: LinkFacts, blockCache: BlockCache = EMPTY_CACHE) {
  const source = { facts, blockCache };
  const api = new ApiServer({ source, port: 0, host: "127.0.0.1" });
  await api.listen();
  const get = async (path: string, init?: RequestInit) => {
    const res = await fetch(`http://127.0.0.1:${api.port}${path}`, init);
    return { res, body: (await res.json()) as Record<string, any> };
  };
  return { api, get, set: (next: LinkFacts) => void (source.facts = next) };
}

test("/chain names the chain and the constants its figures mean nothing without", async () => {
  const { api, get } = await serving(running);
  try {
    const { res, body } = await get("/chain");
    assert.equal(res.status, 200);
    assert.equal(body.api, API_VERSION);
    assert.equal(body.network, "preview");
    assert.equal(body.policyId, POLICY);
    assert.equal(body.tipAddress, hello.scriptAddress);
    assert.equal(body.mode, "solo");

    // A base target is uninterpretable without these two.
    assert.equal(body.rules.targetSpacing, 600_000);
    assert.equal(body.rules.halfLife, 600_000);
    // Eight decimals, derived from the payout rather than asserted.
    assert.equal(body.rules.token.decimals, 8);
    assert.equal(body.rules.token.unit, "100000000");
    assert.equal(body.rules.token.name, "WHAT");
    // 256-bit integers travel as decimal strings or they do not survive JSON.
    assert.equal(typeof body.rules.powLimit, "string");
    assert.equal(BigInt(body.rules.powLimit) > 0n, true);
  } finally {
    await api.close();
  }
});

test("/tip serves the tip and Cardano's clock, and nothing derived from them", async () => {
  const { api, get } = await serving(running);
  try {
    const { res, body } = await get("/tip");
    assert.equal(res.status, 200);
    assert.equal(body.state, "running");
    assert.equal(body.tip.height, 110);
    // Internal byte order, the order the header commits. The reversal an
    // explorer shows is the reader's to do.
    assert.equal(body.tip.hash, HASH);
    assert.equal(body.tip.time, 1_761_570_000_000);
    assert.equal(BigInt(body.tip.baseTarget), 1n << 208n);
    assert.equal(body.tip.ref, running.ref);
    assert.equal(body.chainTime, 1_761_570_123_000);
    assert.equal(typeof body.hostTime, "number");
    assert.ok(Date.parse(body.readAt) > 0);
    assert.equal(body.link.connected, true);
    assert.equal(body.link.stale, false);

    // The ruling this API exists to keep: the difficulty rule lives in
    // src/what/ and in the validator, and npm run parity holds those two
    // together. A snapshot of it in a response would be a third copy that
    // nothing checks, stale the moment it is cached.
    const wire = JSON.stringify(body);
    for (const derived of ["difficulty", "allowed", "hashrate", "overdue", "nbits"]) {
      assert.ok(!wire.includes(derived), `/tip must not serve ${derived}`);
    }
  } finally {
    await api.close();
  }
});

test("a box that has been told nothing says so, rather than guessing", async () => {
  const { api, get, set } = await serving({
    lastTickAt: 0,
    connected: false,
    stale: true,
  });
  try {
    // No hello: this box does not even know which chain it serves, so it
    // cannot tell a chain without blocks from a link that has said nothing.
    const chain = await get("/chain");
    assert.equal(chain.res.status, 503);
    assert.equal(chain.body.state, "waiting");
    assert.equal(chain.body.link.connected, false);

    const tip = await get("/tip");
    assert.equal(tip.res.status, 503);
    assert.equal(tip.body.state, "waiting");
    assert.equal(tip.body.tip, null);
    assert.match(tip.body.detail, /stale/);

    // Agreed on a chain, but no tip yet: the chain is named, the tip is not.
    set({ hello, lastTickAt: Date.now(), connected: true, stale: false });
    const waiting = await get("/tip");
    assert.equal(waiting.res.status, 503);
    assert.equal(waiting.body.network, "preview");
    assert.equal(waiting.body.tip, null);
    assert.match(waiting.body.detail, /no tip/);
    assert.equal((await get("/chain")).res.status, 200);
  } finally {
    await api.close();
  }
});

test("a stale link is not served as a current tip", async () => {
  // The dangerous shape: a tip is still in hand, but the ticks stopped, so
  // nothing can say how old it is. A figure computed against a dead clock
  // looks exactly like a live one.
  const { api, get } = await serving({ ...running, chainTime: undefined, stale: true });
  try {
    const { res, body } = await get("/tip");
    assert.equal(res.status, 503);
    assert.equal(body.tip, null);
  } finally {
    await api.close();
  }
});

test("it is read-only, and says what it has", async () => {
  const { api, get } = await serving(running);
  try {
    const post = await get("/tip", { method: "POST" });
    assert.equal(post.res.status, 405);
    assert.equal(post.res.headers.get("allow"), "GET, HEAD");

    const missing = await get("/miners");
    assert.equal(missing.res.status, 404);

    const root = await get("/");
    assert.equal(root.res.status, 200);
    assert.deepEqual(Object.keys(root.body.endpoints), [
      "/chain",
      "/tip",
      "/blocks",
      "/blocks/<height>",
      "/summary",
    ]);

    // Trailing slashes and query strings are the same endpoint.
    assert.equal((await get("/tip/?t=1")).res.status, 200);
  } finally {
    await api.close();
  }
});

test("a browser may read it, and a refresh loop cannot hammer it", async () => {
  const { api, get } = await serving(running);
  try {
    const { res } = await get("/tip");
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    assert.match(res.headers.get("cache-control") ?? "", /max-age=5/);

  } finally {
    await api.close();
  }
});

/**
 * A real block, bytes and all: a coinbase, a header whose merkle root commits
 * it, and a row carrying both with the hash the datum would claim.
 */
function blockAt(height: number, time: number): BlockRow {
  const coinbase = buildCoinbase({
    height,
    address: fromHex("00".repeat(29)),
    datum: fromHex("92".repeat(32)),
    extranonce: fromHex("0badc0de"),
  });
  const header = {
    version: 1,
    prevHash: fromHex("11".repeat(32)),
    merkleRoot: merkleRoot(coinbase),
    time: Math.floor(time / 1000),
    target: 1n << 230n,
    nonce: 42 + height,
  };
  const bytes = serialiseHeader(header);
  return buildRow({
    state: {
      blockNumber: height,
      currentHash: headerHash(bytes),
      currentTime: time,
      baseTarget: 1n << 208n,
    },
    txid: String(height).padStart(64, "a"),
    slot: 100 + height,
    ref: `${String(height).padStart(64, "a")}#0`,
    outputs: [
      { address: "addr_test1vwinner", lovelace: 1_300_000n, assets: { [`${POLICY}.57484154`]: 5_000_000_000n } },
    ],
    whatAsset: `${POLICY}.57484154`,
    previousTime: time - 600_000,
    block: { header: bytes, coinbase },
    parsed: { nonce: header.nonce, target: header.target, extranonce: fromHex("0badc0de") },
  });
}

function cacheOf(rows: BlockRow[], complete = false): BlockCache {
  return {
    rows,
    summary: summarise(rows, { blocks: rows.length, complete }),
    filling: false,
  };
}

test("/blocks hands over the bytes, so a reader can redo the validator's check", async () => {
  const rows = [blockAt(108, 1_761_000_000_000), blockAt(109, 1_761_000_600_000)];
  const { api, get } = await serving(running, cacheOf(rows));
  try {
    const { res, body } = await get("/blocks");
    assert.equal(res.status, 200);
    // Newest first: a reader asking for "the last block" takes the first row.
    assert.deepEqual(
      body.blocks.map((b: BlockRow) => b.height),
      [109, 108],
    );

    const latest = body.blocks[0];
    assert.equal(latest.winner, "addr_test1vwinner");
    assert.equal(latest.reward, "5000000000");
    assert.equal(latest.interval, 600_000);
    assert.equal(latest.nonce, 151);

    // The check the page makes, made here: the header these bytes are must
    // hash to the hash the row claims the tip carries. If this holds, the row
    // is evidence rather than an assertion.
    assert.equal(toHex(sha256d(fromHex(latest.header))), latest.hash);
    // And the coinbase must be what the header's merkle root commits.
    assert.equal(
      toHex(sha256d(fromHex(latest.coinbase))),
      toHex(fromHex(latest.header).slice(36, 68)),
    );

    // The window is stated, because the cache is bounded and the log behind it
    // may not reach genesis.
    assert.deepEqual(body.window, { from: 108, to: 109, held: 2, filling: false });
    assert.equal(body.log.complete, false);
    assert.equal(body.log.meanRecent, 600_000);
  } finally {
    await api.close();
  }
});

test("/blocks/<height> answers for one block, and says when it is outside the window", async () => {
  const { api, get } = await serving(running, cacheOf([blockAt(109, 1_761_000_600_000)]));
  try {
    const one = await get("/blocks/109");
    assert.equal(one.res.status, 200);
    assert.equal(one.body.block.height, 109);

    const old = await get("/blocks/7");
    assert.equal(old.res.status, 404);
    assert.match(old.body.error, /not in this window/);
    assert.deepEqual(old.body.window, { from: 109, to: 109 });

    assert.equal((await get("/blocks/nope")).res.status, 404);
  } finally {
    await api.close();
  }
});

test("/summary passes the collector's account through rather than recomputing it", async () => {
  // The window holds two blocks; the log behind it holds a thousand. A box
  // that recomputed from its window would report a lifetime average over
  // twenty minutes.
  const rows = [blockAt(998, 1_761_000_000_000), blockAt(999, 1_761_000_600_000)];
  const cache = cacheOf(rows);
  cache.summary = {
    height: 999,
    firstHeight: 0,
    blocks: 1000,
    complete: true,
    meanRecent: 611_400,
    window: 10,
    meanSinceGenesis: 640_521,
  };
  const { api, get } = await serving(running, cache);
  try {
    const { body } = await get("/summary");
    assert.equal(body.log.blocks, 1000);
    assert.equal(body.log.meanSinceGenesis, 640_521);
    assert.equal(body.log.complete, true);
    assert.deepEqual(body.window, { from: 998, to: 999 });
  } finally {
    await api.close();
  }
});

test("a box with no blocks says so without pretending the chain has none", async () => {
  const { api, get } = await serving(running);
  try {
    const { res, body } = await get("/blocks");
    assert.equal(res.status, 200);
    assert.deepEqual(body.blocks, []);
    assert.deepEqual(body.window, { from: null, to: null, held: 0, filling: false });
    // `complete: false` is the load-bearing part: no rows is not evidence that
    // the chain is empty, and a lifetime average must not be offered.
    assert.equal(body.log.complete, false);
    assert.equal(body.log.meanSinceGenesis, null);
  } finally {
    await api.close();
  }
});

test("an outage is cached like any other reading", async () => {
  // Otherwise a blind box is the one state that reaches the socket on every
  // single refresh, which is when it can least afford the traffic.
  const blind = await serving({ lastTickAt: 0, connected: false, stale: true });
  try {
    const { res } = await blind.get("/tip");
    assert.equal(res.status, 503);
    assert.match(res.headers.get("cache-control") ?? "", /max-age=5/);
  } finally {
    await blind.api.close();
  }
});
