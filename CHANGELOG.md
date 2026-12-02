# Changelog

Notable changes to the WHAT mining software, newest first.

Versions here are **this repository's**. The WHAT validator is published
separately and carries its own, so a version of this software and a version of
the validator are not the same number and do not move together; which validator
a release is built against is recorded in `blueprint.lock.json` and in
`prepay/aiken.lock`.

## v1.0.1 — 2026-12-02

### An Ogmios drop no longer strands the block log

A collector whose Ogmios connection dropped could stop writing block rows **for
the life of the process** while its tip poll carried on reporting the current
height. The two share nothing, so the chain looked healthy from outside and the
log silently stopped advancing; a reader asking for the next row got an empty
answer and latched on it, so even restarting the collector did not clear the
state.

Three things were wrong and all three are fixed. The resync after a dropped
connection is retried rather than fatal — it used to throw inside the handler
meant to recover from it, which escaped the follower's loop and killed it, and a
drop is the *normal* case for that path rather than bad luck. The reader's latch
now remembers the height it was refused at, so the collector's own summary
clears it instead of only a new connection. And a backfill asks for the oldest
**hole** in its cache rather than the end of it, because a live block frame puts
the tip in the cache whatever came before it — reaching the tip is not the same
as holding the history.

If you run the two-box split, this is the reason to upgrade.

### A reader may be priced at zero

`--no-stratum` refused any `--prepay-price`, including `0`. A reader has no
miners to charge, so a real price is a misconfiguration worth refusing — but
zero is not a price, and an unset variable is deliberately fatal elsewhere, so
`0` was the only spelling of "free" a unit could carry and the guard left none.
A reader configured the way `deploy/tiplink-edge.default.example` shows now
starts, and says `prepay free` rather than `0.000000 ADA a block, miners must be
funded`.

### A refused miner is told where to send ada

The rejection string a rig displays now names the prepay address the endpoint
derived, and names it on the first refusal.

It previously carried the agreed price alone until a balance read had returned
an address, which made the address conditional on a chain read succeeding: a
miner connecting to a cold endpoint saw the price and nothing else, and if the
read kept failing — an unreachable provider, a link not yet up — no refusal ever
named an address. The reason went to the endpoint's log, which is not somewhere
the person holding the rig can look. Stock firmware surfaces the rejection
string and nothing else, so that sentence is the whole channel.

A prepay address is the hash of five facts: the chain, the miner's payout
address, the authoriser, the endpoint, and the price. Deriving it needs no chain
read, so there was never a reason for the refusal to wait on one. It is now
derived where the miner is refused.

Nothing to configure, and no change to what a miner funds: the address is the
same one `npm run prepay -- derive` has always printed for the same five facts.
A miner is still better off deriving it themselves, since an address handed to
you encodes somebody else's choice of all five — which is why the refusal names
the price alongside it.

### The link handshake carries the endpoint address

In a two-box deployment the collector now publishes the address that draws, so
the receiver can derive a miner's prepay address itself rather than asking. The
figure travels for the same reason the price does: it is the collector's
setting, the key that signs a draw is the collector's, and a flag on the public
box would be a second copy that could disagree with the only one that matters.

**Upgrade both halves to get the new behaviour.** The field is optional, so a
receiver on this version works unchanged behind a collector that predates it —
it falls back to naming an address only once a read has returned one, which is
the previous behaviour. A single-process endpoint has both halves by definition
and needs nothing.

## v1.0.0 — 2026-12-02

First public release: the mining software for the Proof of What? chain.

- **A Stratum v1 server** that an unmodified SHA-256d miner can point at with
  one configuration change, in solo and pool modes.
- **The Cardano side**: an Ogmios provider, Plutus encodings, the hot wallet,
  the tip, and the transaction builders for genesis, a block, and a pool's
  payout.
- **The prepay validator**, an Aiken project of its own, letting a miner fund
  their own blocks at an endpoint that charges in ada rather than in WHAT.
- **The two-box split**, where the key and the open port are on different
  machines, with the wire protocol between them and systemd, sshd and TLS
  configuration for it.
- **The block log and a read-only HTTP view** of the chain, one append-only row
  per block.
- **A CPU miner**, enough to drive the whole path with no hardware.
- **The difficulty rule and its parity vectors**, generated from the TypeScript
  implementation and checked against the validator's own.
- **`design.md`**, the design of record: §8 sets out the four deployments that
  exist and §9 is an interview that settles which one you want.

The WHAT validator itself is not in this repository. It defines the chain
rather than the mining software; this repository pins a version of it, consumes
its library modules as an Aiken dependency, and carries its compiled code so a
running node needs no toolchain.
