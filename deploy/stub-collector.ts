/**
 * A collector that speaks the tiplink and reads no chain.
 *
 * Stands in for `npm run collector` until Preview genesis exists: the real one
 * needs artifacts/preview.json, which needs a genesis UTxO, which needs faucet
 * tADA. Everything on the wire is identical, so this exercises the tunnel, the
 * protocol, hello agreement, state push, the clock offset and the job path.
 *
 * It listens, and the edge's receiver dials — which is the real direction. The
 * ssh reverse forward carries edge:9000 to this box's 127.0.0.1:9000.
 */
import { createServer } from "node:net";

import { buildCoinbase, merkleRoot } from "../src/what/coinbase.js";
import { fromHex, toHex } from "../src/what/hash.js";
import { headerHash, serialiseHeader } from "../src/what/header.js";
import { DIFFICULTY_ONE_TARGET } from "../src/what/parameters.js";

const POLICY = process.env.TIPLINK_POLICY ?? "b8a9038d0202eb43ee69d394a0cfd9e85a7fe924ed9cd2e52aa98d5f";
const PORT = Number(process.env.TIPLINK_PORT ?? 9000);
const f = (o: unknown) => JSON.stringify(o) + "\n";
let seq = 1;
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);

/**
 * A few blocks, so the edge's read-only API has history to serve.
 *
 * Ten minutes apart, as a chain on target would be, and **with real bytes**: a
 * coinbase, a header whose merkle root commits it, and a tip hash that is
 * genuinely that header's. No work was done — the header does not meet its
 * target — but every relationship a reader checks does hold, so this exercises
 * the whole path rather than the easy half of it. T0 and a 600 s interval also
 * satisfy the difficulty rule exactly, which is what makes the two rule checks
 * answer rather than stay blank.
 *
 * The last row carries no header, deliberately: a block whose redeemer could
 * not be read back is a case the page has to handle, and it should be visible
 * locally rather than first met on a live chain.
 */
const T0 = DIFFICULTY_ONE_TARGET.toString();

function blockRows(tipTime: number, height: number) {
  return Array.from({ length: 5 }, (_, i) => {
    const h = height - 4 + i;
    const coinbase = buildCoinbase({
      height: h,
      address: fromHex("00".repeat(29)),
      datum: fromHex("92".repeat(32)),
      extranonce: fromHex("0badc0de"),
    });
    const header = serialiseHeader({
      version: 1,
      prevHash: fromHex("11".repeat(32)),
      merkleRoot: merkleRoot(coinbase),
      time: Math.floor((tipTime - (4 - i) * 600_000) / 1000),
      target: DIFFICULTY_ONE_TARGET,
      nonce: 1_000 + h,
    });
    const bare = h === height - 4;
    return {
      height: h, hash: toHex(headerHash(header)), time: tipTime - (4 - i) * 600_000,
      baseTarget: T0,
      txid: String(h).padStart(64, "a"), slot: 126470000 + h * 20,
      blockId: String(h).padStart(64, "d"),
      ref: `${String(h).padStart(64, "a")}#0`,
      interval: bare ? null : 600_000,
      winner: "addr_test1vp477wf3stub", reward: "5000000000", lovelace: "1300000",
      header: bare ? null : toHex(header),
      coinbase: bare ? null : toHex(coinbase),
      nonce: bare ? null : 1_000 + h,
      committedTarget: bare ? null : T0,
      extranonce: bare ? null : "0badc0de",
    };
  });
}

const summaryOf = (rows: ReturnType<typeof blockRows>) => ({
  height: rows.at(-1)!.height, firstHeight: rows[0]!.height, blocks: rows.length,
  complete: false, meanRecent: 600_000, window: rows.length - 1, meanSinceGenesis: null,
});

createServer((s) => {
  log(`receiver connected from ${s.remoteAddress}`);
  s.write(f({ t: "hello", v: 1, network: "preview", policy: POLICY,
              scriptAddress: "addr_test1wstub", mode: "solo" }));
  // Tip 60 s old so the allowed target has decayed a little, as a real one would.
  const tipTime = Date.now() - 60_000;
  const rows = blockRows(tipTime, 5);
  const tip = rows.at(-1)!;
  s.write(f({ t: "tick", seq: seq++, clock: Date.now(), slot: 126470000 }));
  // The tip's hash is the last row's header hash, so a reader checking one
  // against the other finds them agreeing — as they do on a real chain.
  s.write(f({ t: "state", seq: seq++, height: tip.height, hash: tip.hash, time: tip.time,
              baseTarget: tip.baseTarget, ref: tip.ref }));
  const ticker = setInterval(
    () => s.write(f({ t: "tick", seq: seq++, clock: Date.now(), slot: 126470000 })), 10_000);
  let buf = "";
  s.on("data", (d) => {
    buf += String(d);
    for (;;) {
      const at = buf.indexOf("\n");
      if (at < 0) break;
      const line = buf.slice(0, at); buf = buf.slice(at + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      if (m.t === "backfill") {
        const from = rows.findIndex((r) => r.height >= m.from);
        const chunk = from < 0 ? [] : rows.slice(from);
        log(`backfill from ${m.from}: sending ${chunk.length} row(s)`);
        s.write(f({ t: "blocks", id: m.id, rows: chunk, more: false, summary: summaryOf(rows) }));
      } else if (m.t === "solution") {
        log(`SOLUTION height ${m.height} from ${m.miner.slice(0, 20)}… hash ${m.hash.slice(0, 16)}…`);
        // A real collector would re-verify and submit. Report stale so the edge
        // keeps serving rather than treating the height as won.
        s.write(f({ t: "result", id: m.id, ok: false, reason: "stale",
                    detail: "stub collector: no chain behind it" }));
      } else log(`up: ${m.t}`);
    }
  });
  s.on("close", () => { clearInterval(ticker); log("receiver disconnected"); });
  s.on("error", (e) => log(`socket error: ${e.message}`));
}).listen(PORT, "127.0.0.1", () => log(`stub collector listening on 127.0.0.1:${PORT} (policy ${POLICY.slice(0, 16)}…)`));
