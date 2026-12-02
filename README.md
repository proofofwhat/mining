# proof-of-what

The mining software for the **Proof of What? (WHAT)** chain: a Stratum v1
server that lets an unmodified SHA-256d miner point at the chain with one
config change, the Cardano transaction builder that turns a winning header into
a block, and the prepay validator that lets a miner fund their own blocks.

**The WHAT validator itself is not here.** It defines the chain rather than the
mining software, and it is published as
[proofofwhat/contracts](https://github.com/proofofwhat/contracts). This
repository pins a version of it, consumes its `lib/what/` modules as an Aiken
dependency, and carries its compiled code in `blueprint.lock.json` so a running
node needs no toolchain. One home per thing: a second copy is a copy that
drifts.

**Running one on a real network:** `design.md` §8 sets out the four
deployments that exist — private solo, a public solo endpoint funded by miner
prepay, pool mode charging its fee in WHAT, and an open public endpoint that
funds strangers' blocks for nothing — and §9 is an interview that settles which
one you want. `OPERATING.md` then covers the operational detail: how to
generate and fund the hot wallet, and the sweep a private solo miner needs so
trapped min-ada does not stall the node. `TIPLINK.md` and `deploy/README.md`
cover the hardened two-box deployment.

WHAT is a chain where proof of work is decoupled from security and runs only
as an issuance lottery. Miners hash 80-byte Bitcoin headers; each winner mints
WHAT to a Cardano address committed inside the work. Validation, ordering,
double-spend prevention and timekeeping are Cardano's. See
[the paper](https://proofofwhat.org/whitepaper/) for the argument and
the validator repository for how it differs from Fortuna's.

**`whitepaper section N` throughout this repository** — in comments and tests
— names a section of that paper, which is published at
<https://proofofwhat.org/whitepaper/> and as a PDF at
<https://proofofwhat.org/assets/proof-of-what.pdf>. It is not carried here: it
has one home, and a second copy is a copy that drifts. `design.md` is the
design of record for the software, and it is the document the code cites by
section for anything the paper does not fix.

```
prepay/             the prepay validator, an Aiken project of its own
parity/             the generated difficulty-rule parity vectors
src/what/           the protocol core: headers, targets, difficulty, coinbase
src/chain/          Ogmios provider, Plutus encodings, hot wallet, tip and balances
src/stratum/        the Stratum v1 server, and its solo and pool modes
src/pool/           a pool's off-chain share ledger
src/blocks/         the per-block history: one row per block, append-only
src/api/            a read-only HTTP view of the chain, for the site and others
src/submit/         genesis, block and pool-payout transactions
src/tiplink/        the two-box split: the collector, the receiver, the wire
src/tools/          build, genesis, parity, status, replay, payouts, a CPU miner
src/main.ts         the node: tip poller + Stratum server + submitter
tools/              mine-fixture.c, a C grinder for a test header
deploy/             systemd units, sshd and TLS config for the two-box split
```

`src/what/` has no runtime dependencies beyond `node:crypto`. Everything that
touches Cardano lives in `src/chain/` and uses
[Blaze](https://github.com/butaneprotocol/blaze-cardano).

## Quick start

```sh
npm install
npm test            # 353 tests, no network needed
npm run typecheck
npm run parity      # prove the TS difficulty rule matches the validator's
npm run contracts   # print the validator hashes in force
```

Only `npm run parity` and `npm run contracts -- --lock` need Aiken. Everything
else — the node, the miner, the tests, deriving a chain's identity — reads the
compiled validators out of `blueprint.lock.json`, which is committed.

### The two Aiken projects

```sh
cd prepay && aiken check    # 57 tests: the prepay validator
cd parity && aiken check    # 10 tests: 224 difficulty-rule vectors
```

Both declare `proofofwhat/contracts` as a dependency and Aiken fetches it, so
neither needs a checkout of it. `prepay/` is only of interest if you are
changing the prepay validator — an operator never builds it, and the
deployments that charge nothing for a block never use it. They are two projects
rather than one so that checking the difficulty rule does not mean compiling a
validator you may have no use for.

To derive a chain identity you need the UTxO that will be consumed at genesis
and the hash of the genesis header:

```sh
npm run contracts -- --network devnet \
  --genesis-utxo <txhash>#<index> \
  --genesis-hash <64 hex chars>
```

That writes `artifacts/devnet.json` with the script, its hash — which is both
the WHAT minting policy id and the address the tip UTxO lives at — and the
asset units. A different genesis UTxO is a different chain.

## The three things that must not drift

Almost all of the risk in this repo is in three agreements between the
off-chain code and the on-chain validator. Each is pinned by tests that fail
loudly, and each failure mode is silent rather than an exception: refused
transactions and discarded work. `design.md` §10 is the short version.

**The difficulty rule.** The server decides what target to put in a header and
the validator decides whether to accept it. A disagreement of one unit is a
rejected transaction and ten minutes of a miner's work thrown away.
`npm run parity` evaluates 224 vectors through `src/what/difficulty.ts`, emits
them as `parity/lib/parity.ak`, and makes `aiken check` assert the
contract agrees. The generated module is committed, so the check runs without
Node. If it ever fails, fix the disagreement — do not regenerate it.

**The payout address encoding.** The validator pays the winner by comparing the
CBOR committed in the coinbase against `builtin.serialise_data(output.address)`.
An equivalent-but-differently-encoded address — definite- instead of
indefinite-length arrays, say — is a block nobody can be paid for.
`test/plutus.test.ts` pins the encoding against the exact fixture asserted in
the validator.

**The coinbase format and its datum commitment.** The coinbase is tag, height,
address length, address, then 32 bytes hashing the payout output's datum field,
before the extranonce (`design.md` §4). The hash of `NoDatum` is pinned on both
sides; a different hash is every block refused. Changing the format means
re-mining the test fixture header, which is roughly 2^32 hashes.

## Running a chain

Two things are needed before any of this, and the node assumes both: **a
Cardano node with an Ogmios endpoint beside it**, and **a funded payment key**
for whichever network you are pointing at. There is no indexer: the only UTxO
the node looks up by asset is the tip, and that always sits at one known script
address, so `src/chain/ogmios.ts` queries the address and filters.

For a first run, a **local Cardano network** is worth the setup over a public
testnet. Configured with real Cardano timing — 1 s slots and an
`activeSlotsCoeff` of 0.05, so about 20 s between blocks — it behaves like the
real thing while letting you choose a starting difficulty a CPU can mine, hold
the only hashpower on the chain, and start over whenever you like. Any Cardano
devnet tooling that gives you a node, Ogmios and a funded key will do; the node
cares only that Ogmios answers.

The commands below take `--key <your signing key>` and `--ogmios <ws url>`
(default `ws://127.0.0.1:1337`). Everything else they need, they read from the
chain.

Create the chain. This happens once, ever — the genesis UTxO becomes a
validator parameter, so the script hash itself records which UTxO was spent to
start the chain. Genesis refuses to run while `artifacts/<network>.json`
exists, because that file is the only record of the chain it describes:

```sh
npm run genesis -- --key <your signing key> \
  --headline "..." --initial-target pow-limit
```

`--initial-target pow-limit` is what makes a local chain mineable by a CPU: T0
is a validator parameter, chosen at launch and fixed from then on, so a test
chain and a real one run the same code at different starting difficulty. A
mainnet launch would pass `2^208`, where a ~1 TH/s rig finds a block in about
ten minutes.

Publishing the validator as a reference script is optional and pays for itself.
Carrying its 6 KB inline costs the per-byte fee on every block forever;
referencing it costs only Conway's `minFeeRefScriptCostPerByte`, which is
several times cheaper. It changes nothing about the chain — same bytes, same
hash — so it can be done at any point in a chain's life:

```sh
npm run reference -- --key <your signing key>
```

Then run the node and point miners at it:

```sh
npm run stratum -- --key <your signing key>
```

## Where the reward lands

At the address committed inside the work, directly. The coinbase commits the
payout address and a hash of the datum the payout output must carry (none, for
a wallet), and the validator checks that exactly one output of the block holds
WHAT, there, under that datum (`design.md` §3 and §4, and
the validator repository). A miner's balance is what their wallet shows.

The reward is a native token, and Cardano requires every UTxO to carry ada, so
the submitter funds about 1.5 ada per block along with the fee. For a solo
miner submitting their own blocks that is their own ada moving to their own
address. For a public endpoint it is a gift to the miner, paid only when
someone has actually found a block — which costs real electricity, so it
cannot be griefed. Funding it from the miner's own prepay instead is a second,
separate validator that exists and has run on a live chain: `design.md` §7 is
how it works, and §B indexes the twenty-eight findings of the two audits
against it.

Mining accounts — one UTxO per miner that every block tops up, recycling its
deposit — are not part of the validator. They are a separate contract, deployed
after genesis and replaceable, which a miner opts into by having the endpoint
commit their account address instead of their wallet. The validator leaves room
for one and its tests carry a sketch (`account_block_path`).

## Pools

A pool is not a protocol feature; the validator has no notion of one and could
not. It pays one address per block, and the coinbase carries exactly one
address field, so one block has one payee by construction.

A pool is therefore an operator who commits **its own** address in every
coinbase, keeps an off-chain share ledger, and pays miners from its wallet in
batches of ordinary transfers:

```sh
npm run stratum -- --key <pool.skey> --mode pool --fee 0.01 --ledger pool.json
npm run distribute -- --key <pool.skey> --ledger pool.json [--dry-run]
```

Each payout is a new output carrying ~1.2 ada, which goes to the miner along
with their WHAT. That is why a pool's payout threshold should not be tiny; an
account contract that recycles deposits is the way to pay small amounts
cheaply. No script runs in a payout, so the limit per transaction is size, not
execution budget.

Shares are PPLNS, windowed on total weighted difficulty at twice the current
block difficulty. Not an arbitrary preference: WHAT's rule loosens the allowed
target with time since the last block, so a round's win probability *per share*
rises as the round ages. Under proportional payment a hopper joins late, when
expected value per share is highest, and is paid the same as someone who mined
early against a tighter target — which makes proportional more exploitable here
than on Bitcoin, where per-share win probability is flat across a round.
Windowing on weighted difficulty rather than share count keeps vardiff from
distorting it.

**The skim is arithmetic the pool chooses.** It pays miners less than its blocks
earned and the difference stays in its own wallet. There is no validator
support for that and none possible — the chain cannot verify shares, so it
cannot verify a fee taken against them. Pool trust is inherent to pooling, and
saying so is better than eliding it.

## Mining

A miner authorizes with its Cardano payout address as the username:

```
stratum+tcp://<host>:3333  user: addr_test1...  pass: x
```

The address goes into the coinbase commitment, whose SHA-256d is the header's
merkle root, so the payout target is inside the hashed data. Anyone can submit
anyone else's block and it still pays the finder, which is what makes
front-running pointless and lets the solo and pooled paths be the same
mechanism.

Supported: `mining.subscribe`, `mining.authorize`, `mining.configure`
(BIP310 version rolling, masked to BIP320's `0x1fffe000`),
`mining.submit`, `mining.suggest_difficulty`, `mining.extranonce.subscribe`,
and `set_difficulty` / `notify` / `set_version_mask` outbound. Share difficulty
is per-connection and adjusts toward one share every five seconds, so a Bitaxe
and a large rig can share a pool.

### The reference CPU miner

```sh
npm run mine -- --payout addr_test1... [--submit] [--workers 8]
```

Reads the tip, builds the coinbase committing `--payout`, and hashes with
`worker_threads` — each worker owning a distinct extranonce prefix, so they
search disjoint spaces with no coordination. Solutions are written to
`solutions/` before submission, so a transaction can be retried without
re-mining. It is not a serious miner; it exists to bring up a chain before any
hardware has shown up, and to prove the byte order a header is assembled in.

### Minimum work per block

The pow limit is Bitcoin's, `0xffff * 2^208`, so the easiest block the protocol
will ever accept still takes ~2^32 hashes. `tools/mine-fixture.c` grinds one in
about 3.5 minutes on ten cores (macOS or Linux; the build line is in its own
header). That is how a test gets a header meeting a target that is not
trivially met — the validator's `header_1` fixture was mined with it.

### Byte order

`mining.notify`'s prevhash field is the one field where miner firmwares
genuinely differ. The default is `swab32` — each 4-byte word reversed — which
is what cgminer, cpuminer and most pools use, and `src/stratum/wire.ts` has
`raw` and `reversed` alternatives behind `prevHashOrder`. Getting it wrong
gives you a server that looks healthy and accepts no shares, because every
hash is computed over a header assembled differently from the one being graded
against.

`npm run stratum-miner` exercises this, but its shares confirm nothing about
the convention: the bundled miner imports the same `decodePrevHash` the server
encodes with, so the two agree on any setting. It proves the round trip, not
the wire format.

**A Bitaxe Gamma 601 settled it on 2026-10-10: `swab32` is correct.** The same
symmetry had hidden a real bug in the neighbouring field — `nbits` was going
out in header order instead of big-endian — for 54 blocks and a green test
suite. `STRATUM-WIRE.md` records the confirmed encoding of every notify field,
why the test harness could not catch it, and how to diagnose a new case.

## Status

Verified against live chains under the current design, in which a block pays
the reward straight to the address its coinbase commits and the validator has
no account layer: a local Cardano network with 20 s blocks and a public test
network, where it has mined continuously since October 2026 past height 1300
at a ten-minute target. `design.md` is the design of record; §A records what
each choice gives up, and §B indexes every audit finding against it.

- **Genesis**, then **blocks mined and confirmed**, with the reward landing at
  the address committed inside the work — an address the node holds no signing
  key for, which is the point of putting it in the merkle root.
- **The Stratum path**: a miner authorizes with its Cardano address as the
  username, receives jobs, submits shares, and one of them becomes a block that
  the server turns into a Cardano transaction.
- The Ogmios provider: protocol parameters, address and output-reference UTxO
  queries, script evaluation, submission, confirmation, and a slot config read
  from the chain's own era history rather than a hardcoded network preset.

Verified offline:

- The protocol core — SHA-256d, nBits, the difficulty rule, the coinbase
  layout — against Bitcoin block 100,000 and the validator's own fixtures.
- 224-vector parity between the TypeScript difficulty rule and the Aiken one.
- The Stratum server end to end over a real TCP socket: handshake, version
  rolling, job issuance, a share mined from the wire fields only and accepted,
  duplicate and stale rejection, clean jobs on a new tip.
- Plutus encodings for the tip datum, the redeemers, the datum commitment and
  all four address shapes, pinned to the contract's own fixtures — each hex
  literal asserted from both sides rather than one derived from the other.
- The six payout rules, in Aiken: a copier cannot redirect the reward, attach a
  datum, split it, stuff the output or attach a reference script; a block may
  merge UTxOs already at the committed address but never take anything out of
  them; junk seeded at an address under another datum cannot be merged; and a
  test account contract's block path works on top of them.
- The pool's share ledger: proportional-to-weighted-difficulty payment, the fee
  and the credited total summing exactly to the reward, the window trimmed by
  weight so vardiff cannot stretch it, balances surviving a restart, and only
  confirmed payouts clearing them.
- That solo mode commits the miner's address and pool mode commits the pool's —
  the single policy difference between the two, read back off the wire.

Two things bit during the devnet bring-up and are worth knowing about:

- **Do not take the validity-interval lower bound from `Date.now()`.** The host
  clock ran 18 seconds ahead of the dockerised node, so every bound landed in
  the node's future and the ledger rejected the transaction as "submitted too
  early". `chooseValidityStart` reads the chain tip's slot instead, which is
  attested and therefore always in the node's past.
- **`@blaze-cardano/query` pins an older `@blaze-cardano/core` than the rest of
  the toolchain.** Importing `Provider` from there and `Core` from the sdk gives
  two unrelated copies of every class and nothing type-checks against anything.
  Import both from `@blaze-cardano/sdk`.

Not done:

- Token metadata. The reward mints as 5,000,000,000 base units — 50 WHAT at
  Bitcoin's 8 decimals — and with no CIP-26 registry entry or CIP-68 metadata
  an explorer shows the raw figure against the policy id rather than "50 WHAT".
- Blocks with a committed datum. The validator supports them; this node only
  builds payouts with no datum, and refuses a coinbase that commits one.
- The reference-script saving, as a measurement. Arithmetic says ~0.085 ada a
  block — 6197 × 44 inline against 6197 × 15 referenced — but comparing one
  block's fee before and against after is the only way to confirm it.
- Rollback handling beyond resyncing: the tip poller reads the chain rather
  than trusting its own last submission, which is enough to notice a revert but
  not to do anything clever about it.
