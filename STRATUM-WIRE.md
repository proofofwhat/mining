# Stratum wire format: what hardware actually expects

Settled against a **Bitaxe Gamma 601** (ESP-Miner `v2.10.0`) on 2026-10-10,
mining the devnet in pool mode: 210 shares accepted, 0 rejected, blocks 57–80.
Before that date every convention here was a guess validated only against our
own CPU miner, which is worth exactly nothing — see "Why nothing caught it".

## The conventions, confirmed

`mining.notify` carries three numeric header fields, and **all three go out as
big-endian ("human order") hex**. The miner byte-reverses each one into the
little-endian header:

| notify field | on the wire | in the header |
|---|---|---|
| `version` | `00000004` | `04000000` |
| `nbits` | `1d128aee` | `ee8a121d` |
| `ntime` | `6ac97fa9` | `a97fc96a` |

**prevhash is `swab32`** — each 4-byte word reversed, the cgminer convention.
`swab32` is its own inverse, so the wire carries `swab32(internal)` and the
miner recovers `internal` by applying it again.

Everything else is unremarkable and was never wrong: coinbase is
`coinb1 + extranonce1 + extranonce2 + coinb2`, merkle root is `sha256d` of
that (the branch is always empty — a WHAT block has one transaction), and the
submitted nonce and ntime go in as-is.

### Version rolling

ESP-Miner asks for mask `ffffffff` and we answer `1fffe000` (BIP320). It then
submits **only the rolled bits**, not the full version — e.g. it hashes
`0x02AB8004` and submits `02ab8000` when the job version is `4`. So
`job.version | share.versionBits` in `gradeShare` is correct. Don't "fix" it
to use the submitted value directly.

## The bug this cost us

`notifyParams` sent `nbits` as **raw header bytes** (little-endian) while
`version` and `ntime` beside it were already big-endian hex. The Bitaxe
reversed all three, so its header's nbits was four bytes different from the
server's and the hash was unrelated. Every share came back
`[23, "Low difficulty share"]` while the chip reported difficulties in the
hundreds or thousands on its own header.

Two bugs were live at once and **masked each other**: while chasing the nbits
problem the prevhash order was moved off `swab32`, which had been right all
along. Testing one field at a time therefore proved nothing — six server
restarts produced six dead ends.

## Why nothing caught it

The error was **symmetric**. The server encoded nbits one way; the CPU miner
(`src/tools/stratum-miner.ts`) decoded it the same way; `mine()` in
`test/stratum.test.ts` built its header the same way again. All three agreed
with each other and disagreed only with the rest of the world. 54 blocks were
mined and the suite stayed green over an encoding no real miner accepts.

**A test harness that constructs its input with the code under test cannot
find a wire-format error.** It can only prove the round trip. The harness now
byte-reverses nbits the way hardware does, so it would fail if the wire
encoding regressed — but the general point stands for every other field, and
only real hardware or an independent implementation closes it properly.

## Diagnosing a new case

If a miner connects, authorizes, hashes, and lands nothing:

1. **Check the counters, not the log.** Every rejection path in `submit()`
   does `session.rejected++` and sends a `fail()` with no `this.log`, so a
   miner rejecting 100% looks identical to a quiet one. The
   `disconnected (N accepted, M rejected)` line and the miner's own screen are
   the instruments.
2. **Capture one rejected share whole** — the `mining.notify` the server sent
   (including `extranonce1`) and the `mining.submit` that came back.
3. **Reconstruct offline and brute-force the encoding space.** Permute
   `{as-is, reversed, word-swapped}` across version, prevhash, merkle root,
   nbits and ntime, plus coinbase-assembly variants, and hash each. The
   correct combination is unmistakable: it produces the hash the miner
   claimed, with many leading zero bytes, while everything else looks random.
   That is how this was found — the winner had five leading zero bytes, a
   1-in-10¹² event, and it simultaneously exonerated every field it left
   alone.

Do **not** flip one option and restart. With two interacting bugs that search
never converges, and each cycle costs a mining restart.

## The username grammar

```
username := account [ ("." | "#") label ]
account  := the bech32 payment address, /^addr(_test)?1[0-9a-z]+$/
label    := anything; kept up to the first 32 chars of [a-zA-Z0-9_-]
```

The password is never read. Neither is `mining.submit`'s first parameter, which
is conventionally the username again: `submit()` works from the session's own
authorized state, so whatever a rig repeats there has no effect.

**A bare address is the whole of a miner's configuration, and the only form
that existed before 2026-11-02.** It reaches `resolveAddress` byte for byte,
whitespace included — `splitUsername` returns it untouched when no delimiter is
present, so no username that worked before means anything different now.

**Both delimiters are the field's conventions.** cgminer-era pools use
`addr.worker`; AxeOS also offers `addr#group`. A rig that sends either now
authorizes instead of failing with an opaque rejection.

The split is **unambiguous**, which is why it is safe to do at all: bech32's
charset is `qpzry9x8gf2tvdw0s3jn54khce6mua7l` under an `addr1`/`addr_test1`
prefix, and `bech32ToCommitment` gates on exactly that. Neither `.` nor `#` can
occur in a valid address, so the **first** delimiter ends the account, always.
Splitting on the last would let a worker name containing a dot move the address
boundary.

**The label is cosmetic and must stay that way.** It is carried on
`Session.worker`, read only by the `label` getter for log lines. Everything
financial reads `Session.miner`, which holds the account alone: `onShare` is the
pool ledger's key, `onBlock`'s third argument is the solo payout address. A
suffix reaching either splits one miner's balance across `addr1…`,
`addr1….rig1` and `addr1….rig2`, and the payout threshold then holds every
fragment back. `test/stratum.test.ts` pins this by mining a real share as
`addr1….rig1` and asserting the ledger key carries no suffix.

**The label is also the first arbitrary string an unauthenticated client gets
to hand us**, and it reaches logs and any dashboard. So it is truncated at the
first character outside `[a-zA-Z0-9_-]` and capped at 32: `addr1….rig1.cpu0`
authorizes as account `addr1…`, worker `rig1`. A trailing delimiter with
nothing after it is a bare address typed untidily. A label with nothing usable
at its front is refused outright, so garbage is named rather than silently
dropped. Rejected usernames go through `loggable()` before they are logged —
control characters would forge a log line and length would drown one.

`mining.authorize` failures keep code 24 but now carry a specific message,
`bad address: …` or `bad worker name: …`, because most firmware surfaces the
rejection string and "Unauthorized worker" tells a miner nothing about which
half they got wrong.

**Not confirmed against hardware.** Nothing on the wire changed — this is all
server-side parsing of a field the rig already sends — but no Bitaxe has yet
authorized here with a suffix. Treat the delimiter set as the part most likely
to be incomplete if a rig shows up using something else.

## Other hardware notes

- **ESP-Miner truncates fractional difficulty to 0.** At our default
  `initialDifficulty` of 0.001 it prints `Set pool difficulty: 0`, believes
  every hash is a block, and submits all of them. Harmless — the server grades
  them properly and `maxSharesPerMinute` is deliberately disabled while
  vardiff is capped at block difficulty — but on an easy chain the socket
  carries far more traffic than vardiff intends. It resolves itself once
  difficulty rises above 1.
- **`notFound` right after a restart is expected.** A reconnect gives the
  session a fresh job table, so shares in flight for the old jobs have nowhere
  to land. A count climbing during steady mining is a real problem; one at a
  restart boundary is not.
