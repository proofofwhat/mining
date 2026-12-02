/**
 * Rebuild missing block-log rows from the ledger, without chain-sync.
 *
 *   npm run repair -- --network preview --check      # prove it against known rows
 *   npm run repair -- --network preview              # fill the holes
 *   npm run repair -- --network preview --correct    # and fix stale resume points
 *   npm run repair -- --network preview --dry-run
 *
 * ## Why this exists
 *
 * `catchup.ts` walks the chain with Ogmios chain-sync, and chain-sync can
 * stop: on Preview, 2026-11-03, Ogmios v7.0.0 met a block on a chain at
 * protocol version 11 that it could not serialise and went silent rather than
 * erroring. Every client that reached that block stalled on it for good, and
 * there is no newer Ogmios to upgrade to. The walk cannot pass it, so the log
 * cannot be completed by walking.
 *
 * But the history is on the ledger either way. Every WHAT block is one
 * transaction that moved the state-thread token to the script address, so the
 * whole history is reachable as **the transactions at one address** — no
 * streaming, no cursor, and nothing that has to be read in order. Three bulk
 * queries fetch it however many blocks are missing:
 *
 *   1. `address_txs`  — every transaction at the script address.
 *   2. `tx_info`      — in chunks: the `Block` redeemer (header and coinbase),
 *                       the outputs, the slot and the Cardano block id.
 *   3. `utxo_info`    — in chunks: the tip output's inline datum as **CBOR**.
 *
 * The third is not redundant. `tx_info` renders a datum as JSON, and the base
 * target is a 256-bit integer that does not survive JSON; the redeemer is
 * nothing but byte strings, which do.
 *
 * ## One builder, two sources
 *
 * The rule this repo holds to is that a rebuilt log cannot disagree with a
 * live one, and the way it is held is that there is one walker. This is a
 * second *source*, so it must not become a second *builder*: the rows here
 * come out of `buildRow`, the same function the follower's own `rowForTip`
 * calls, from inputs shaped the same way. Nothing in this file decides what a
 * row means.
 *
 * And it is checkable, so it is checked. `--check` rebuilds rows the log
 * already holds and compares them field by field against what is on disk.
 * Anything but an exact match is a bug in this file, and it is a failure, not
 * a note.
 *
 * ## What is verified before anything is written
 *
 * Koios is one witness and is not trusted about the work. For every row:
 * the header must hash to the tip hash in the datum, the coinbase must hash
 * to the header's merkle root, and the coinbase must name the datum's height.
 * These are the validator's own checks, run with the node's own protocol code
 * on the bytes the ledger carries. A row that fails any of them is reported
 * and not written.
 *
 * ## Correcting, which is not the same as filling
 *
 * `--correct` also rewrites `blockId` and `interval` on rows the log already
 * holds, which `merge` deliberately will not: a held row wins a disagreement
 * about what a block *is*. These two fields say where a block was *carried*,
 * and the chain can settle them later — a transaction whose Cardano block
 * loses a slot battle keeps its slot and gets a new block id, leaving the
 * logged resume point naming a block that is not on the chain. `BlockLog.correct`
 * accepts the change only where the hashes agree.
 *
 * ## One writer
 *
 * Stop the collector first. This takes the log's write lock, exactly as the
 * collector does, and will refuse to open if the collector holds it.
 */

import { BlockLog } from "../blocks/log.js";
import { assetKey } from "../blocks/derive.js";
import { buildRow, type BlockRow, type RowOutput } from "../blocks/row.js";
import { stateFromDatum, type State } from "../chain/plutus.js";
import { equal, fromHex, sha256d, toHex } from "../what/hash.js";
import { merkleRoot, parseCoinbase } from "../what/coinbase.js";
import { parseHeader } from "../what/header.js";
import { TIP_TOKEN_NAME, TOKEN_NAME } from "../what/parameters.js";
import { loadArtifacts } from "./blueprint.js";
import { Core } from "@blaze-cardano/sdk";

function arg(name: string, fallback?: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const network = arg("network", "preview")!;
const check = flag("check");
const dryRun = flag("dry-run");
const correct = flag("correct");
const logPath = arg("out", `blocks-${network}.ndjson`)!;
const from = Number(arg("from", "0"));
const to = Number(arg("to", String(Number.MAX_SAFE_INTEGER)));

const KOIOS: Record<string, string> = {
  mainnet: "https://api.koios.rest/api/v1",
  preview: "https://preview.koios.rest/api/v1",
  preprod: "https://preprod.koios.rest/api/v1",
};

const stamp = () => new Date().toISOString().slice(11, 19);
const say = (line: string) => console.log(`${stamp()} ${line}`);

/**
 * Koios, with retries.
 *
 * It answers an empty array rather than an error when it is throttling, which
 * is indistinguishable from "no rows" at the call site and would silently
 * repair nothing. So a caller says how many rows it expected at minimum, and
 * an empty answer to a question that had subjects is retried rather than
 * believed.
 */
async function koios<T>(path: string, body: unknown, expectRows: boolean): Promise<T[]> {
  const host = KOIOS[network];
  if (!host) throw new Error(`no Koios host for network ${network}`);
  let delay = 1_000;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      const res = await fetch(`${host}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const rows = (await res.json()) as T[];
        if (Array.isArray(rows) && (rows.length > 0 || !expectRows)) return rows;
        say(`koios ${path}: empty answer, attempt ${attempt}`);
      } else {
        say(`koios ${path}: HTTP ${res.status}, attempt ${attempt}`);
      }
    } catch (err) {
      say(`koios ${path}: ${(err as Error).message}, attempt ${attempt}`);
    }
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 20_000);
  }
  throw new Error(`koios ${path} did not answer after 6 attempts`);
}

/**
 * A bulk endpoint, asked until every subject has been answered for.
 *
 * Chunking is the easy half. The half that matters is that a bulk answer can
 * be *short* — Koios under load returns rows for some of the hashes in a
 * request and says nothing about the rest — and a caller that keeps whatever
 * came back repairs some of a hole and reports success. That happened twice
 * here: once in the paging above, once at this layer, and the second time it
 * left 24 blocks missing from a run whose last line read `0 row(s) to add`.
 *
 * So every item is tracked to an answer. What is unanswered is asked again,
 * and if a whole round makes no progress the run fails loudly rather than
 * returning a partial set that looks whole.
 */
async function bulk<O>(
  items: string[],
  size: number,
  label: string,
  run: (chunk: string[]) => Promise<O[]>,
  keyOf: (row: O) => string,
): Promise<O[]> {
  const answered = new Map<string, O>();
  let pending = [...items];

  for (let round = 1; round <= 5 && pending.length > 0; round += 1) {
    const before = answered.size;
    for (let i = 0; i < pending.length; i += size) {
      const chunk = pending.slice(i, i + size);
      for (const row of await run(chunk)) answered.set(keyOf(row), row);
      say(`${label}: ${answered.size}/${items.length}`);
    }
    pending = items.filter((i) => !answered.has(i));
    if (pending.length === 0) break;
    if (answered.size === before) {
      throw new Error(
        `${label}: ${pending.length} item(s) unanswered and a whole round added nothing — ` +
          `first: ${pending.slice(0, 3).join(", ")}`,
      );
    }
    say(`${label}: ${pending.length} unanswered, asking again`);
  }

  if (pending.length > 0) {
    throw new Error(`${label}: ${pending.length} item(s) never answered after 5 rounds`);
  }
  return items.map((i) => answered.get(i)!);
}

interface KoiosAsset { policy_id: string; asset_name: string; quantity: string }
interface KoiosOutput {
  tx_index: number;
  value: string;
  payment_addr: { bech32: string };
  asset_list: KoiosAsset[] | null;
  inline_datum: { bytes: string | null } | null;
}
interface KoiosTx {
  tx_hash: string;
  block_hash: string;
  block_height: number;
  absolute_slot: number;
  outputs: KoiosOutput[];
  plutus_contracts:
    | Array<{
        script_hash: string;
        input: { redeemer: { purpose: string; datum: { value: unknown } } };
      }>
    | null;
}
interface KoiosUtxo {
  tx_hash: string;
  tx_index: number;
  inline_datum: { bytes: string | null } | null;
}

/** Koios's Plutus JSON for the `Block` redeemer: constr 0 of two byte strings. */
function redeemerBytes(value: unknown): { header: Uint8Array; coinbase: Uint8Array } | undefined {
  const v = value as { constructor?: unknown; fields?: Array<{ bytes?: string }> };
  if (!v || typeof v !== "object" || !Array.isArray(v.fields) || v.fields.length !== 2) {
    return undefined;
  }
  const header = v.fields[0]?.bytes;
  const coinbase = v.fields[1]?.bytes;
  if (typeof header !== "string" || typeof coinbase !== "string") return undefined;
  return { header: fromHex(header), coinbase: fromHex(coinbase) };
}

async function main(): Promise<void> {
  const artifacts = await loadArtifacts(network);
  const tipAsset = assetKey(artifacts.scriptHash, TIP_TOKEN_NAME);
  const whatAsset = assetKey(artifacts.scriptHash, TOKEN_NAME);
  const tipUnit = {
    policy: artifacts.scriptHash,
    name: toHex(new Uint8Array(Buffer.from(TIP_TOKEN_NAME, "ascii"))),
  };

  // The constructor takes the write lock, so a running collector makes this
  // refuse rather than quietly rewriting the file underneath it.
  const log = new BlockLog({ path: logPath, tail: 100_000, log: say });
  const before = log.summary();
  const have = new Map(log.all().map((r) => [r.height, r]));
  say(
    `log: ${before.blocks} row(s), heights ${before.firstHeight}–${before.height}, ` +
      `${before.complete ? "complete" : "INCOMPLETE"}`,
  );

  // 1. Every transaction at the script address. One query, however long the
  //    chain is: the address is the chain, and the token never leaves it.
  say(`reading every transaction at ${artifacts.scriptAddress}`);
  const txs: Array<{ tx_hash: string; block_height: number }> = [];
  // Page until a page comes back empty, and never on how full a page looks.
  // A short page is not a last page: Koios under load answered 889 rows to a
  // question whose answer was 914, and a run that stopped there repaired 197
  // blocks of a 221-block hole and called itself done. The only honest end of
  // the list is nothing left after the highest height already seen.
  for (let afterHeight = 0; ; ) {
    const page = await koios<{ tx_hash: string; block_height: number }>(
      "address_txs",
      { _addresses: [artifacts.scriptAddress], _after_block_height: afterHeight },
      false,
    );
    if (page.length === 0) break;
    txs.push(...page);
    const highest = Math.max(...page.map((t) => t.block_height));
    if (highest <= afterHeight) break;
    afterHeight = highest;
    say(`  ${txs.length} transaction(s) so far, to cardano block ${afterHeight}`);
  }
  const unique = [...new Map(txs.map((t) => [t.tx_hash, t])).values()];
  say(`${unique.length} transaction(s) at the script address`);

  // 2. Their detail, in bulk.
  const detail = await bulk<KoiosTx>(
    unique.map((t) => t.tx_hash),
    40,
    "tx_info",
    (hashes) =>
      koios<KoiosTx>(
        "tx_info",
        { _tx_hashes: hashes, _inputs: true, _scripts: true, _assets: true },
        true,
      ),
    (row) => row.tx_hash,
  );

  // The tip output of each: the one at the script address holding the tip
  // token. That reference is also the row's `ref`.
  const tipRefs: string[] = [];
  const tipIndex = new Map<string, number>();
  for (const tx of detail) {
    const out = tx.outputs.find(
      (o) =>
        o.payment_addr.bech32 === artifacts.scriptAddress &&
        (o.asset_list ?? []).some(
          (a) => a.policy_id === tipUnit.policy && a.asset_name === tipUnit.name,
        ),
    );
    if (!out) continue;
    tipIndex.set(tx.tx_hash, out.tx_index);
    tipRefs.push(`${tx.tx_hash}#${out.tx_index}`);
  }
  say(`${tipRefs.length} of them wrote a tip output`);

  // 3. Those outputs' datums, as CBOR. The base target is a 256-bit integer
  //    and does not survive the JSON rendering `tx_info` gives.
  const utxos = await bulk<KoiosUtxo>(
    tipRefs,
    40,
    "utxo_info",
    (refs) => koios<KoiosUtxo>("utxo_info", { _utxo_refs: refs, _extended: true }, true),
    (row) => `${row.tx_hash}#${row.tx_index}`,
  );
  const datumOf = new Map<string, string>();
  for (const u of utxos) {
    const bytes = u.inline_datum?.bytes;
    if (bytes) datumOf.set(`${u.tx_hash}#${u.tx_index}`, bytes);
  }
  say(`${datumOf.size} datum(s) read as cbor`);

  // Build every row this source can produce, then decide what to do with it.
  const built: BlockRow[] = [];
  const refused: string[] = [];

  for (const tx of detail) {
    const index = tipIndex.get(tx.tx_hash);
    if (index === undefined) continue;
    const ref = `${tx.tx_hash}#${index}`;
    const datumHex = datumOf.get(ref);
    if (!datumHex) { refused.push(`${ref}: no inline datum`); continue; }

    let state: State;
    try {
      state = stateFromDatum(Core.PlutusData.fromCbor(Core.HexBlob(datumHex)));
    } catch (err) {
      refused.push(`${ref}: datum did not decode — ${(err as Error).message}`);
      continue;
    }

    const spend = (tx.plutus_contracts ?? []).find(
      (c) => c.script_hash === artifacts.scriptHash && c.input.redeemer.purpose === "spend",
    );
    const block = spend ? redeemerBytes(spend.input.redeemer.datum.value) : undefined;

    // The validator's own checks, on the bytes the ledger carries, with the
    // node's own code. Koios is a witness, not an authority.
    if (block) {
      if (!equal(sha256d(block.header), state.currentHash)) {
        refused.push(`block ${state.blockNumber}: header does not hash to the tip`);
        continue;
      }
      const header = parseHeader(block.header);
      if (!equal(merkleRoot(block.coinbase), header.merkleRoot)) {
        refused.push(`block ${state.blockNumber}: coinbase is not the merkle root`);
        continue;
      }
      if (parseCoinbase(block.coinbase).height !== state.blockNumber) {
        refused.push(`block ${state.blockNumber}: coinbase names another height`);
        continue;
      }
    } else if (state.blockNumber > 0) {
      // Genesis is a mint and carries no Block redeemer; anything else should.
      refused.push(`block ${state.blockNumber}: no Block redeemer in ${tx.tx_hash.slice(0, 16)}…`);
      continue;
    }

    const parsed = block
      ? (() => {
          const h = parseHeader(block.header);
          return {
            nonce: h.nonce,
            target: h.target,
            extranonce: parseCoinbase(block.coinbase).extranonce,
          };
        })()
      : undefined;

    const outputs: RowOutput[] = tx.outputs.map((o) => ({
      address: o.payment_addr.bech32,
      lovelace: BigInt(o.value),
      assets: Object.fromEntries(
        (o.asset_list ?? []).map((a) => [`${a.policy_id}.${a.asset_name}`, BigInt(a.quantity)]),
      ),
    }));

    built.push(
      buildRow({
        state,
        txid: tx.tx_hash,
        slot: tx.absolute_slot,
        blockId: tx.block_hash,
        ref,
        outputs,
        whatAsset,
        ...(block ? { block } : {}),
        ...(parsed ? { parsed } : {}),
      }),
    );
  }

  built.sort((a, b) => a.height - b.height);
  say(`${built.length} row(s) rebuilt, ${refused.length} refused`);
  for (const r of refused.slice(0, 20)) say(`  refused: ${r}`);

  // The interval needs the block before, which `buildRow` takes as an input
  // rather than deriving. Filled in from whichever neighbour is known — the
  // log's own row, or the one rebuilt beside it — and only when it really is
  // the block before.
  const timeOf = new Map<number, number>();
  for (const r of have.values()) timeOf.set(r.height, r.time);
  for (const r of built) timeOf.set(r.height, r.time);
  for (const r of built) {
    const previous = timeOf.get(r.height - 1);
    r.interval = previous === undefined ? null : r.time - previous;
  }

  if (check) {
    /**
     * The proof that this source and the live walker agree.
     *
     * Every row the log already holds is rebuilt here and compared field by
     * field. Two kinds of difference are understood, named, and counted apart
     * from the rest; everything else is a failure, because the whole value of
     * this tool is that a rebuilt row is the same row.
     *
     * Neither exception is a loosening to make the check pass. Each is a case
     * where the two sources saw different things *and the reason is known*,
     * and in both the ledger's answer is the better one.
     */
    let compared = 0;
    const reorged: string[] = [];
    const learned: string[] = [];
    const differing: string[] = [];

    for (const row of built) {
      const mine = have.get(row.height);
      if (!mine) continue;
      compared += 1;
      for (const key of Object.keys(row) as Array<keyof BlockRow>) {
        if (row[key] === mine[key]) continue;

        // Written before the field existed. A gap, not a disagreement.
        if (key === "blockId" && mine.blockId === null) continue;

        // The Cardano block that carried the transaction was replaced after
        // the follower saw it — a slot battle, same slot, different block.
        // The log kept the block it watched; the ledger kept the winner. This
        // matters beyond bookkeeping: `blockId` with `slot` is a chain-sync
        // resume point, and a point naming an orphaned block is not on the
        // chain at all.
        if (key === "blockId" && row.slot === mine.slot) {
          reorged.push(
            `block ${row.height} at slot ${row.slot}: log kept ${String(mine.blockId).slice(0, 16)}…, ` +
              `the chain has ${String(row.blockId).slice(0, 16)}…`,
          );
          continue;
        }

        // The log could not know the block before — it was not recorded when
        // this row was written — so it left the interval null rather than
        // inventing one. This source has the neighbour, so it can measure it.
        if (key === "interval" && mine.interval === null && typeof row.interval === "number") {
          learned.push(`block ${row.height}: interval ${row.interval} ms, unknown when it was logged`);
          continue;
        }

        differing.push(`block ${row.height}: ${key} — log ${mine[key]}, rebuilt ${row[key]}`);
      }
    }

    say(`checked ${compared} row(s) the log already holds`);
    if (reorged.length > 0) {
      say(`${reorged.length} row(s) name a Cardano block the chain replaced:`);
      for (const r of reorged) say(`  ${r}`);
      say("  these are stale resume points; `merge` keeps a held row, so repairing them needs its own pass");
    }
    if (learned.length > 0) {
      say(`${learned.length} interval(s) this source can measure and the log could not:`);
      for (const l of learned) say(`  ${l}`);
    }
    if (differing.length > 0) {
      for (const d of differing.slice(0, 40)) say(`  DIFFERS ${d}`);
      log.close();
      throw new Error(
        `${differing.length} field(s) differ for no understood reason — ` +
          "do not repair from this source until that is explained",
      );
    }
    say(
      `every rebuilt row matches the log, apart from ${reorged.length} replaced ` +
        `cardano block(s) and ${learned.length} interval(s) the log could not know`,
    );
    log.close();
    return;
  }

  /* What is still missing after this read, which is how a truncated answer
     from upstream becomes visible instead of becoming a log that looks done. */
  const known = new Set([...have.keys(), ...built.map((r) => r.height)]);
  const top = Math.max(...known);
  const stillMissing: number[] = [];
  for (let h = 0; h <= top; h += 1) if (!known.has(h)) stillMissing.push(h);
  if (stillMissing.length > 0) {
    say(
      `${stillMissing.length} height(s) below ${top} are in neither the log nor this ` +
        `read: ${stillMissing.slice(0, 12).join(", ")}${stillMissing.length > 12 ? " …" : ""}`,
    );
    say("  run again — upstream answered short, which is not the same as there being no more");
  }

  /* Corrections to rows already held: where a block was carried, never what
     it is. `BlockLog.correct` enforces that — a row whose hash disagrees is a
     conflict and is refused there, not here. */
  if (correct) {
    if (dryRun) {
      // A dry run that writes is not a dry run. Compare in memory and report.
      let would = 0;
      for (const row of built) {
        const held = have.get(row.height);
        if (!held || held.hash !== row.hash) continue;
        for (const field of ["blockId", "interval"] as const) {
          if (held[field] === row[field]) continue;
          say(
            `  would correct height ${row.height}: ${field} ` +
              `${String(held[field])} -> ${String(row[field])}`,
          );
          would += 1;
        }
      }
      say(`dry run: ${would} field(s) would be corrected`);
    } else {
      const result = log.correct(built);
      for (const change of result.changes) say(`  corrected ${change}`);
      say(
        `corrected ${result.corrected} row(s)` +
          `${result.refused > 0 ? `, refused ${result.refused}` : ""}`,
      );
    }
  }

  const missing = built.filter(
    (r) => !have.has(r.height) && r.height >= from && r.height <= to,
  );
  say(`${missing.length} row(s) to add`);
  if (missing.length === 0) { log.close(); return; }
  say(`  heights ${missing[0]!.height}–${missing[missing.length - 1]!.height}`);

  if (dryRun) {
    say("dry run: nothing written");
    log.close();
    return;
  }

  const { added, conflicts } = log.merge(missing);
  const after = log.summary();
  say(`added ${added} row(s)${conflicts > 0 ? `, ${conflicts} conflict(s)` : ""}`);
  say(
    `log: ${after.blocks} row(s), heights ${after.firstHeight}–${after.height}, ` +
      `${after.complete ? "complete" : "still incomplete"}`,
  );
  log.close();
}

await main();
