# Tiplink

Running a WHAT node as two processes on two machines: the chain-facing
**collector** on a private box, the miner-facing **edge** on a public one, and
a quiet link between them.

`npm run stratum` still runs both halves in one process and is unchanged. Use
it on a devnet and anywhere one box is fine. Use the tiplink when the box
serving miners should not hold a key.

## Why

| | one process (`stratum`) | two (`collector` + `edge`) |
| -- | -- | -- |
| Payment key | on the box miners connect to | private box only |
| Ogmios | same box | private box, loopback, never exposed |
| Public box holds | key, chain state, UTxO set | the share ledger, and the last tip it was told |
| Losing the public box | re-provision everything | redeploy, repoint, done |
| Inbound ports on the chain box | Ogmios, Stratum | **none** |

The link carries about **2 MB a day**: one `state` per WHAT block, which at a
ten-minute target spacing is 144 a day, plus a heartbeat every ten seconds.
Running `main.ts` against a remote Ogmios would cost roughly 39 MB a day for
the same information, because the tip is found by filtering a script address
and that reply is the biggest thing on the wire. It stays on loopback here.

Bandwidth was never the binding constraint — 39 MB a day is nothing against any
host's allowance. What the split actually buys is the key placement, the
redeploy story, and a rollback the edge can see.

## Topology

```
 private box                                     public box
┌─────────────────────────────┐                 ┌──────────────────────────┐
│ cardano-node                │                 │ edge                     │
│   └─ ogmios 127.0.0.1:1337  │                 │   ├─ receiver            │
│ collector                   │                 │   ├─ stratum 0.0.0.0:3333│◄── miners
│   ├─ payment key            │                 │   │    share ledger      │
│   ├─ builds + submits blocks│                 │   └─ api 0.0.0.0:8080    │◄── readers
│   └─ listens 127.0.0.1:9000 │◄── ssh -R ──┐   └──────────────────────────┘
└─────────────────────────────┘             └───────── receiver dials it
```

The collector **listens** and the receiver **dials**, which looks backwards
until you see the transport: the ssh session runs *outbound from the private
box*, publishing its loopback port onto the public one. So the private box
needs no inbound rule and need not be reachable from anywhere.

That also means ssh gives you two things free:

- **Authentication.** Only a key holder can reach the port. Nothing in the
  protocol re-does this, and the receiver binds loopback so only the tunnel
  can reach it.
- **Exclusivity.** ssh's remote bind is single-occupancy, so a second collector
  fails outright. Two collectors would both own `attempted` and race to spend
  ada on the same height.

## Deploying it

`deploy/` carries the systemd units, the sshd hardening, the collector's ssh
config and the install procedure — see `deploy/README.md`. It exists because
the first deployment left ~160 lines of configuration living only on two
machines, which a rebuilt box would have cost a reconstruction from memory.

Secrets are not there and never will be: the tunnel keypair, the real
`authorized_keys`, and `artifacts/<network>.json`.

## Running it

### On the private box

```sh
npm run collector -- --key hot.skey --network preview
```

It prints the policy id you will need on the other box. Then publish the port:

```sh
ssh -N -R 9000:127.0.0.1:9000 \
    -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=30 \
    edge
```

**`ExitOnForwardFailure=yes` is not optional.** Without it ssh connects,
silently declines to forward, and leaves a tunnel that looks healthy and
carries nothing. With it you also get the exclusivity above, because a second
collector's forward fails instead of quietly sharing.

Set `ClientAliveInterval` on the edge's sshd so a collector that dies uncleanly
has its bind reaped rather than holding the port against its own replacement.

Run both under systemd with `Restart=always`, or the tunnel under `autossh`. A
WAN link reconnects more often than a loopback call.

### On the public box

```sh
npm run edge -- --network preview --policy <script hash from the collector>
```

Pool mode needs the collector's hot wallet address, also printed at its startup:

```sh
npm run edge -- --network preview --policy <hash> \
    --mode pool --pool-address addr_test1... --fee 0.01
```

The edge takes the policy as a flag rather than reading `artifacts/`, because
two scalars are all it needs and that file is the only record of a chain's
genesis preimage. Keep it on the collector box.

**`--policy` must match.** A collector on one chain feeding an edge configured
for another would hand every miner well-formed jobs for a chain that cannot pay
them, and nothing downstream would notice — the shares would grade and every
block would be refused. The receiver compares network and policy on `hello` and
hangs up on a mismatch, loudly.

### Serving the chain's own data

```sh
npm run edge -- --network preview --policy <hash> --api-port 8081
```

The edge then serves a **read-only JSON API** of what it has been told:

| | |
| -- | -- |
| `/chain` | the chain's identity, and the constants its figures mean nothing without |
| `/tip` | the tip, and Cardano's clock to date it against |
| `/blocks` | the blocks in this box's window, newest first, with their bytes |
| `/blocks/<height>` | one block |
| `/summary` | how long blocks have been taking |

GET only, no key, no chain access, and nothing it can do to the chain — the
same footing as the jobs it hands miners. `src/api/server.ts` has the detail.

It is **off unless `--api-port` is given**, and opening the port is a separate
act from opening the Stratum one: one invites hashpower, the other publishes a
reading.

Two things it deliberately does not do:

- **It serves no derived figure.** Allowed difficulty, implied hashrate and the
  decay curve are `src/what/difficulty.ts` evaluated at a clock reading, and
  that law exists twice already — here and in the validator, held together by
  `npm run parity`. A third copy snapshotted into a JSON response would be a
  copy nothing checks, stale the moment it is cached. The response carries
  `baseTarget`, the tip's time and `chainTime`; the consumer derives the rest
  with the node's own code.
- **It cannot tell a chain with no blocks from a link that has said nothing.**
  The collector pushes state only once a tip exists, so this box's silence is
  ambiguous in a way the chain's is not. It answers `waiting` with the link's
  health beside it, rather than guessing, and a stale link is never served as a
  current tip.

The single-process node can host the same server by satisfying `ApiSource`;
that is not wired up yet.

### The block log

The chain state thread carries only the current tip, so a chain's history is
not something the chain hands you — it is one transaction per block, each
spending the last. The collector writes that history down as it goes:

```sh
npm run collector -- --key hot.skey --network preview   # blocks-preview.ndjson
npm run collector -- --key hot.skey --no-blocks         # off
```

One JSON object per line, ascending by height, append-only; about 144 rows a
day at roughly 1.1 KB each — 160 KB a day, 57 MB a year, measured on Preview —
which is the whole argument for a file rather than a database. Each row holds the tip's own fields, the transaction that
carried the block, **who the coinbase paid and what**, and the 80-byte header
and coinbase — the bytes a reader needs to redo the validator's check for
themselves. `src/blocks/row.ts` is the shape.

Four things about it are deliberate:

- **Rows come from followed blocks, never from a poll.** A poll returns the
  tip UTxO; who a block paid and what work it did are in the transaction that
  made it. So `--no-follow` means no rows, and the collector says so at
  startup rather than leaving an empty file to be discovered later.
- **Every row is a resume point.** It carries the slot *and* the id of the
  Cardano block it was in, which together are what chain-sync can seek to.
  That is what makes the catch-up below need no configuration.
- **The work is recorded only when it hashes to the tip.** The header and
  coinbase arrive as the transaction's redeemer, and which key a redeemer
  comes under is a chain-sync detail that fails *silently* if assumed wrongly.
  So every candidate is tried and the one whose header hashes to the tip the
  datum claims is kept — a check, not a label. A block whose bytes could not
  be read back gets a row with nulls, and the log says which.
- **Holes are tracked, not hidden.** A log started on a running chain begins
  mid-chain, and a collector that was down leaves a gap. Both are normal; what
  is not is a lifetime average computed over a window, so `complete` is false
  unless the log runs from genesis unbroken and the since-genesis figure is
  refused rather than guessed.
- **A rollback rewrites it.** A different block at a height already held means
  Cardano reorganised, and the rows above it describe a chain that no longer
  exists. They are dropped.

### It catches itself up

**Nothing has to be run by hand.** The log is written by the live stream, so it
only holds what the collector was up for, and two normal situations leave it
short: a **first start on a chain that already exists**, and a **restart that
spanned a block**. Both are the same problem — heights the stream never saw —
and the collector fills them itself, at startup, in the same process, over its
own Ogmios connection. There is no second daemon and nothing to remember.

What makes it possible is that every row carries the **point** of the Cardano
block it was in. Chain-sync seeks by point, so the row below a hole is exactly
where to resume: intersect there, stream forward, and the hole is what comes
out. A restart therefore needs no configuration at all — the log is its own
memory of where it got to.

For the history *below* the log's first row there is no row underneath, so
that point comes from `startPoint` in `artifacts/<network>.json`, which
`npm run genesis` records **before** it submits — a point taken afterwards
would skip genesis itself, because the stream returns the blocks that follow a
point. One pass from there fills the whole chain, and it converges: once the
log reaches genesis, later restarts take the cheap resume instead.

A chain with no `startPoint` — genesised before it was recorded — can still be
caught up, but it has to be told where to start. It is never guessed and never
quietly skipped: the collector says so, with the three ways to fix it, and
keeps recording either way.

```sh
--no-catch-up                     # don't
--catch-up-from <slot>.<block id> # a Cardano block at or before genesis
--catch-up-from-origin            # sweep the network (slow on a long one)
```

Three things make it safe to leave running unattended:

- **It cannot be what stops a node mining.** It starts after the Stratum port
  is up, is not awaited, and a failure in it is a log line. It also gets its
  own connection, because the cursor belongs to the connection and thousands
  of catch-up requests queued ahead of a block build is the exact failure the
  follower was written to remove.
- **It cannot damage the log.** It merges rather than appends — union by
  height, never truncating — because through the live stream's door a
  recovered older row would read as a rollback and would delete the recent
  history it was recovering. A height already held with a different hash keeps
  the held row: both reads come from chain-sync, so a disagreement means a
  reorg between them, and the live stream is the half still running and still
  able to correct itself.
- **A kill costs one chunk.** Rows are merged every 50, so a process killed
  half way through has persisted everything up to that point, and the next
  startup recomputes the holes and continues from the lowest one.

### Rebuilding by hand

The log remains a **cache of the chain, not a record of record** — every row is
re-derivable, which is what makes losing it cheap:

```sh
npm run replay -- --network preview               # from the chain's start point
npm run replay -- --network devnet --from-origin
npm run replay -- --network preview --out copy.ndjson --force   # to compare
```

Same walk as the automatic catch-up, same code, with the start given by hand.
Worth running for a log that was deleted outright, or to build a second copy
and diff it against the live one — which is how you check the log against the
chain rather than trusting it. It refuses a log that already holds rows unless
forced, because extending one of those is the collector's own job.

Replay and a live collector must not write the same file at once; stop the
collector, or use `--out`.

### When the walk cannot reach the history

Replay and catch-up are the same walk, and that walk is chain-sync — so both
of them stop where chain-sync stops. On Preview, 2026-11-03, Ogmios v7.0.0 met
a block on a chain at **protocol version 11** that it could not serialise and
went **silent** rather than erroring: no log line, no error frame, `nextBlock`
simply never answered. Every client that reached that block stalled on it for
good, v7.0.0 is the newest release, and 221 blocks of history ended up behind
it. Cursoring either side proves it is the block and not the link — from the
block before, one handshake reply and then nothing; from the block itself, so
that it is never delivered, hundreds of replies and on to the next one.

`npm run repair` fetches that history a different way, and needs no stream:

```sh
npm run repair -- --network preview --check     # prove it against known rows
npm run repair -- --network preview             # fill the holes
npm run repair -- --network preview --correct   # and fix stale resume points
```

Every WHAT block is one transaction that moved the state-thread token to the
script address, so the whole history is reachable as **the transactions at one
address** — nothing to read in order, and no cursor to lose. Three bulk
queries fetch it whatever the size of the hole: the address's transactions,
their detail in chunks, and the tip outputs' datums as CBOR. The third is not
redundant, because a datum rendered as JSON loses the base target and the
redeemer is byte strings and survives.

Two things keep it honest:

- **One builder, two sources.** The rows come out of `buildRow`, the same
  function the follower's `rowForTip` calls, so a repaired row cannot mean
  something different from a live one. `--check` rebuilds the rows the log
  already holds and compares every field of every one; on Preview that was 914
  rows matching exactly.
- **The witness is not trusted about the work.** Every header must hash to the
  tip in its datum, every coinbase to the header's merkle root, and the
  coinbase must name the datum's height — the validator's own checks, run here
  with the node's own protocol code before anything is written.

`--correct` also moves `blockId` and `interval` on rows already held, which
`merge` will not. Those two say where a block was *carried* rather than what it
is, and the chain can settle them later: a transaction whose Cardano block
loses a slot battle keeps its slot and gets a new block id, so the logged
resume point names a block that is not on the chain. Six Preview rows were in
that state. `BlockLog.correct` accepts the change only where the hashes agree,
so it can never become a quiet way to restate the work.

The edge keeps a **window** of this in memory — the newest 256 rows by default
(`--cache-blocks` on the edge, 0 to turn it off) — refilled from the collector
on every connection by the `backfill` frame. It dies with the process on
purpose: a redeployed edge is meant to be cheap, and the history is safe on
the other side of the link. The aggregates it serves are the **collector's**,
passed through unchanged, because figures that need every block can only be
right where every block is.

### Flags worth knowing

| Flag | Where | Default | Why |
| -- | -- | -- | -- |
| `--tick` | collector | `10000` | Heartbeat and clock sync |
| `--poll` | collector | `5000` | Ogmios read, on loopback |
| `--stale-after` | edge | `60000` | Longer than the single-process 30 s: a network hop can blip where a loopback call cannot |
| `--link-port` | edge | `9000` | Must match the collector's `--port` |

## How it stays quiet

The Stratum server consumes five scalars. Four of them — height, hash, time,
base target — change only when a WHAT block lands. The fifth, `clock`, is the
latest Cardano block's time and advances every twenty seconds or so.

Pushing `clock` that often would cost a message every Cardano block forever, so
it is **not pushed**. Each `tick` carries it, the receiver keeps
`clock − receivedAt` as an offset, and reads `Date.now() + offset` in between.
Every tick re-derives the offset, so nothing accumulates.

This is safe because of where the two clocks are used. The extrapolated one
only picks share targets, and the validator's validity interval carries a 120 s
window (`MAX_VALIDITY_SPAN`, and `Finite(time + 120_000)` in `what.ak`), so a
ten-second tick leaves twelve times the margin needed. Anything that reaches
the chain is built on the collector side from the real tip slot, where this
host's clock never enters.

Re-pushing the tip on every tick costs no miner traffic: `setTip` broadcasts
only when the height or hash moved, and the server's own refresh timer is what
re-issues jobs for the loosening target.

## Things the protocol insists on

- **The collector re-verifies every solution before spending a lovelace** — the
  header's length, that its hash is the hash claimed, that its merkle root
  commits the coinbase sent with it, that it builds on the tip the collector
  itself last read, and that it meets the target that tip allows. The public
  box is the one most likely to be compromised, and its grading must never be
  what authorises a transaction the private box pays for.
- **Solutions carry an idempotency key.** A link that drops mid-submission
  leaves the edge unsure whether the block landed, so it resends on reconnect;
  the collector answers a repeated id from memory rather than submitting twice.
- **State is ordered by `seq`, never by height.** A rollback moves height
  backwards, and treating that as stale would pin the server to a tip the chain
  has abandoned.
- **A refusal ends the batch.** `hello` and the first `state` usually arrive in
  one segment, so refusing a mismatched collector has to stop the rest of that
  batch too — otherwise the state that followed a bad `hello` would seat a tip
  anyway.
- **The staleness guard keys off ticks, not tip reads.** One mechanism now
  covers a sick Ogmios and a dead link alike. On trip, the behaviour is
  unchanged: drop miners, refuse new ones until state is fresh.

## Redeployment

Losing the **edge** is cheap: stand up a new one and point the collector's ssh
at it. Two things make that real, and both are worth doing before you need
them:

- **A short DNS TTL on the published Stratum hostname.** Miners retry a
  configured hostname indefinitely, so a DNS move does reach them — but only at
  TTL speed.
- **Know that the share ledger does not failover.** In pool mode it lives on
  the edge and dies with it. In solo mode nothing is lost: the validator pays
  each miner's own committed address and the edge holds no custodial state.
  That is a real argument for staying solo through launch.

Losing the **collector** is the expensive direction — it carries the chain data,
so a replacement syncs from scratch. The payment key restores from backup; the
sync does not.

One collector may serve several receivers, which is the multi-region gateway
pattern; a race between two edges on the same height is resolved by `attempted`
and the idempotency key. The reverse does not hold: a receiver accepts one
collector at a time.

## What is not built

- **`payout` frames.** Reserved, and the reason pool mode needs no second
  channel: `distribute` holds the ledger lock today, so paying out means
  stopping the server. As a frame it becomes a handoff instead.
- **Application-level authentication.** TLS plus a pre-shared key and an HMAC
  per frame. Only worth adding if the tiplink ever has to run outside a tunnel,
  and nothing here requires that.
## Prepay crosses it, in one frame

Prepay runs on the split. Only one thing had to cross the seam: a balance read,
as `prepay-ask` up and `prepay-holdings` down. The draw was already on the
right side — the `solution` frame carries the coinbase, so the collector
re-derives the finder's payout address from it whatever the edge claims, and
the price and the policy are its own configuration. The gate on the edge is a
synchronous cache lookup and **advisory**: what may be drawn is settled by a
fresh read at block time and ultimately by `prepay.ak`, so a compromised edge
can only admit a miner whose block is then refused at submission.

The answer carries holdings rather than a verdict, which keeps the rule in one
place. **Both halves must be given the same `--prepay-price`**, and `hello`
refuses the link if they disagree. `OPERATING.md` has the operator's side of
it.

## Tests

`test/tiplink.test.ts`, 51 tests, no chain and no key: the codec and its
framing, the materiality rule, the submit state machine including a rollback of
a confirmed block, the prepay ask and its rate limit, the endpoint address
arriving in `hello` so a refusal can name an address with nothing read, several
links on one collector each with its own price, and the link itself against a
fake collector — `hello` agreement, clock extrapolation, seq ordering,
staleness, and the solution round trip.
