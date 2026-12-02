# Operating a WHAT node

Five configurations. What distinguishes them is **where the ada comes from**,
since every block costs its submitter about 1.82 ada and somebody has to pay it.

| | coinbase commits | who funds the ada | operator takes | status |
| -- | -- | -- | -- | -- |
| **1. private solo** | your own address | you, and it returns to you | n/a | **now** |
| **2. public solo, prepay only** | each finder's address | the finder, from their prepay | an ada margin | **now**, run on Preview, two audits |
| **3. pool, fee in WHAT** | your own address | you, recovered in WHAT | a share of each block | built, **never run on a chain** |
| **4. pool, fee in ada** | your own address | the miner, from their prepay | an ada margin | not built |
| **5. public solo, open** | each finder's address | **you, for strangers** | nothing | **now**, unprioritised |

**1, 2 and 5 have run on a chain. 3 is built and unrehearsed. 4 is not built.**
The distinction matters most for 3, because it is the one configuration that
holds other people's earnings — see the warning on it below before you serve
anybody with it.

Configuration 2 is **run on Preview, on the split, as of 2026-11-10** — a Bitaxe
Gamma against a public prepaid endpoint on the live chain, with the key on a
different box from the open Stratum port. Nineteen blocks, and every figure the
design promises, read off the chain rather than a test:

| | |
| -- | -- |
| the draw | **exactly 2.200000 ada** a block, nineteen times. 500.000000 → 458.200000 |
| the change | back at the prepay as **one UTxO** every time, so the balance never fragments |
| the reward | 50 WHAT + 1.5 ada at **the miner's own wallet**, heights 1741–1759 |
| the endpoint | **+0.272273 ada a block**, measured as two consecutive single-block deltas identical to the lovelace. Implies a Cardano fee of 0.427727 |
| the gate | refused with the price, then with the address, then admitted on the reconnect after funding — `prepay found …; it will authorize on reconnect` |
| the accounting | 226 blocks funded at the start, counted down one per block to 207 |

**The miner used an ordinary wallet, and that is the part worth knowing.** The
payout address was a Lace receive address — a 108-character base address as the
Stratum username, which the rig accepted and the coinbase committed at 80 bytes
against a 128-byte limit. Lace sent ada to the prepay's `addr_test1w…` script
address without complaint, which is the one step in that story nothing but doing
it could settle. No tooling, no key near the endpoint: a prepay carries no datum,
so funding one is an ordinary transfer.

Before that it was **run end to end on a devnet on 2026-11-07** in one process —
five blocks, and it took three fixes to get there, none of which an audit had
seen, because all three were in the wiring between parts that were individually
correct: the gate was never passed to the server, a draw that left change could
not be built at all, and the guard meant to catch a missing endpoint signature
refused every block instead. All three are fixed, and the lesson is the one
worth carrying: an audit reads a part, and the wiring between two correct parts
is what a run on a chain finds.

What it has not had is an audit **by anyone outside this project**, and it is a
contract holding miners' ada. See the end of this document before putting real
money behind it.

**Configuration 2 runs on the collector/edge split, and should.** An earlier
edition of this document said it could not — that the gate answering at
authorize time, the balance read needing Ogmios and the draw happening where the
key is put the three on opposite ends of the tiplink, structurally. That was
wrong, and reading the code is what says so:

- **The draw was already on the right side.** The `solution` frame carries the
  coinbase, and the collector re-derives the payout address from it whatever the
  edge claims. The price and the policy are its own configuration. It needs
  nothing from the edge to build a draw.
- **Deriving a prepay address needs no chain read.** `derivePrepay` takes five
  public facts, narrowed on purpose so a *miner* can derive their own address
  without `artifacts/`.
- **The gate was already a cache, and advisory.** `admits` is a synchronous map
  lookup; what may be drawn is decided by a fresh read at block time and
  ultimately by `prepay.ak`.

So the only thing that had to cross the seam was one balance read. It crosses as
`prepay-ask` up and `prepay-holdings` down, the answer carries holdings rather
than a verdict so the rule stays in one place, and because the gate is advisory
a compromised edge can only admit a miner whose block is then refused at
submission — exactly what happens today. **Both halves must be given the same
`--prepay-price`**, and `hello` refuses the link if they disagree.

`npm run stratum --prepay-price` still runs the same configuration in one
process, which is right for a devnet or a home endpoint. For a public one, use
the split: the box with the open Stratum port then holds no key, which is what
`TIPLINK.md` exists for.

**5 is supported but not a goal.** It is configuration 2 with the gate removed:
you fund every block a stranger finds and take nothing. Not a business, and not
what this software is being built for — but it is one optional flag rather than
a feature, another operator may well want it, and removing the ability would be
more work than keeping it. Run it only deliberately.

Worth knowing why an endpoint's ada cost is **per block and not per miner**: a
block pays the committed address directly, so every block needs fresh min-ada,
and the operator cannot consolidate it — the UTxO lands at the miner's address
under the miner's key. An account contract would amortise it, spending the
min-ada once per distinct winning address and topping up the same UTxO on every
later block, and that is one of the things a separate account contract would be
for (`design.md` §A D15). None is deployed, so the cost is per block.

The cost any ada fee has to clear is **~1.82 ada a block**: `REWARD_LOVELACE`
of 1.5 riding with the reward, plus about 0.316 in transaction fee at mainnet
pricing. A fee below that loses money per block; the margin is whatever you set
above it.

### What a share entitles you to

The difference between 2 and the pool modes, and it is not "how many miners".

In **pool** mode a share is a claim: a miner is paid in proportion to the
hashrate they contributed, whether or not they personally find anything. The
operator holds the WHAT and owes it onward.

In **solo** mode a share is only a liveness signal — nothing until you find a
block, then the whole reward, paid by the validator straight to the address you
authorised with. Variance is identical to mining alone. The operator holds no
balances and owes nobody anything.

So configuration 2 serves many miners without being a pool: it shares the
plumbing and nothing else. What makes it viable rather than charity is that
**every miner must have a funded prepay to authorize at all.** An endpoint that
would rather refuse than subsidise says so at authorize time, which costs the
miner nothing but a reconnect and costs the operator nothing at all.

The README walks a chain up from nothing on a local Cardano network, which is
where to start. The figures above are the same software on a public test
network, which is what a mainnet launch is rehearsing.

### Stratum is plaintext, and what that costs

Nothing in this project encrypts a Stratum connection, and nothing in it used to
say so. Worth stating plainly, because configuration 2's whole proposition is
strangers pointing rigs at a public port.

**The exposure is the payout address, not the price or the authoriser.** An
active attacker between a miner and an endpoint can rewrite the username in
`mining.authorize`; the endpoint then commits *their* address in the coinbase,
the rig hashes it without complaint, shares are accepted, nothing looks wrong,
and the miner finds out by noticing rewards that never arrive. A dishonest
operator can do the same with no attacker involved. This is a property of
plaintext Stratum everywhere and not of anything here — but "every pool has it"
is a weaker answer when the pitch is that strangers may connect.

**It cannot be fixed at the endpoint.** The server builds the coinbase from the
username it received, so a server comparing the two confirms its own work and
catches nothing: it has no way to know what the miner typed.

**It can be checked by the miner**, and `mining.notify` already carries
everything needed — the committed address is inside `coinb1`. So
`npm run stratum-miner` now parses it and **refuses a job whose coinbase does
not commit the address it authorized with**, fatally rather than with a warning,
because hashing for somebody else is worse than not mining. That is the only
miner in this project; firmware will not do it, and a Bitaxe has no way to be
told to. Verified against a hostile endpoint that authorizes anybody and hands
out work paying a third party: the miner stops at the first `mining.notify`.

For a public endpoint the transport answer is a terminating proxy, the way the
read-only API already sits behind Caddy — but whether a given firmware will
speak `stratum+ssl` is **unverified here**, so treat it as a question rather
than a plan.

A miner with hardware that cannot check has one defence that always works:
watch the chain for their own rewards. The block log and `/status` make that a
read rather than a favour.

## What every configuration needs

- **Node 24+.** On 22 the miner's worker threads die on `.ts` imports while the
  miner still looks healthy.
- **A Cardano node and Ogmios for the network**, on loopback. Ogmios has no
  authentication; it must never be bound to a public interface. Check that its
  release matches your node — it links `cardano-ledger` to decode blocks, so a
  mismatch crash-loops while `/health` still reports synchronised.
- **`artifacts/<network>.json`** for the chain you are joining. It is derived
  from the genesis UTxO, the genesis header hash and T0, and it is what fixes
  the policy id. Whoever ran genesis has it; a joiner cannot invent it.
- **A payment signing key with ada**, below.

## The hot wallet

An ordinary `cardano-cli` payment key. Nothing about it is WHAT-specific:

```sh
cardano-cli address key-gen \
  --verification-key-file hot.vkey \
  --signing-key-file hot.skey
cardano-cli address build \
  --payment-verification-key-file hot.vkey \
  --mainnet > hot.addr          # or --testnet-magic 2 for Preview
chmod 600 hot.skey
```

The tools read the standard envelope — `{"type": "PaymentSigningKey…",
"cborHex": "5820…"}`, a CBOR-wrapped 32-byte key — and refuse anything else by
name, including a stake key handed over by mistake.

**Fund it according to the configuration.** Mainnet pricing, measured:

| | leaves the wallet per block | |
| -- | -- | -- |
| **1** private solo | **~0.32 ada** | the 1.5 rides to your own address and returns, trapped |
| **2** public solo, prepay | **gains ~0.16–0.38** | the finder's prepay funds it, you keep the rest |
| **3** pool, fee in WHAT | **~1.82 ada** | recovered in WHAT, not ada |
| **4** pool, fee in ada | **~0** net | the miner's prepay funds it, you keep the margin |

A private solo miner's float only has to cover fees and leave a few pure-ada
UTxOs for coin selection to work with; 50 ada is a comfortable start.
Configuration 3's outlay scales with blocks found and comes back **in the wrong
denomination**, which is exactly what 2 and 4 fix.

Configuration 2's figure is a **measurement, not an estimate**, taken over two
blocks on a devnet at a 2.2 ada price: the block drew 2.200000, paid the miner
1.500000, Cardano took 0.540281, and the endpoint kept **+0.159719**. The
devnet's `minFeeRefScriptCostPerByte` is higher than mainnet's, so mainnet
keeps more of the same spread — the number to watch is not the margin but which
side of zero it falls on, and it follows the price you publish minus whatever
Cardano charges that day. **You still need a float**, because the draw arrives
in the same transaction it pays for: the wallet funds collateral and is
reimbursed, rather than never being touched.

On Preview, use the faucet.

**Keep the key on the machine that submits and nowhere else.** If you run the
split node, that is the collector; the box serving miners holds no key at all.

## 1. Private solo — works today

### Run it

One process, both halves:

```sh
npm run stratum -- --key hot.skey --mode solo --network mainnet
```

It prints the policy id, the tip address and your hot wallet, then serves
Stratum on 3333. Point hardware at it:

```
stratum+tcp://<host>:3333
username: <the Cardano address you want paid>
password: anything
```

The username **is** the payout address — there are no accounts to create. A
block pays the address committed in the work, so a miner needs nothing on chain
before their first block. Use the bundled CPU miner to prove the round trip
first:

```sh
npm run stratum-miner -- --payout $(cat hot.addr) --url stratum+tcp://127.0.0.1:3333
```

For a single machine with no hardware, `npm run mine` skips Stratum entirely.

### Sweep, or the node will stop

**This is the part that surprises people.** Every block pays 1.5 ada alongside
the WHAT. Committing your own address means that ada is not spent — it *moves*,
out of the spendable part of your wallet and onto a new UTxO holding 50 WHAT.

Block coin selection then refuses to touch it. `noWhatSelector` filters out
every WHAT-holding UTxO, because the validator allows exactly one WHAT output
and a wallet input carrying WHAT would make a second. So each block converts
1.5 ada of working capital into 1.5 ada the block builder cannot see.

You do not run out of ada. You run out of *reachable* ada, and the node stops
with:

```
the wallet has 412000 lovelace outside WHAT-holding UTxOs, short of 1823000
```

while the wallet is visibly full. At ten-minute spacing that is roughly **216
ada a day migrating out of reach**.

**And when it does run out, it stops serving rather than failing quietly.** An
unfunded wallet is recognised as its own condition, not a transient error: no
retry, because the wallet will not gain ada in the milliseconds a rebuild
takes, and the server **suspends** — drops its miners and refuses new ones:

```
19:04:12 block 412 NOT SUBMITTED — this wallet cannot pay for it.
19:04:12   spendable 0.41 ADA, needed 1.82 ADA, plus 18.00 ADA trapped on 12 WHAT output(s)
19:04:12   to fix: run `npm run sweep` to free 18.00 ADA
19:04:12 this endpoint cannot pay for blocks right now — dropping 7 connection(s); they will reconnect when it can
19:05:12 hot wallet back to 24.50 ADA spendable
19:05:12 serving again, accepting miners
```

The third line is the one that matters, and it changes with the cause: ada
**trapped** on WHAT outputs is freed by a sweep and costs nothing, while a
wallet that is simply empty needs a transfer. Those are opposite actions, so
the node works out which applies rather than reporting a shortfall and leaving
you to diagnose it.

Same reasoning as the staleness guard. Every job handed out now is work toward
a block that will fail, a miner has no way to tell, and a disconnect is what
sends a rig to its fallback pool — so stopping is kinder than taking
electricity for nothing. Send ada and it resumes within the minute, with no
restart; the suspension deliberately survives tip polls, because the chain
being reachable says nothing about whether you can pay.

This applies in **every** mode that funds its own blocks, pool included.

**The node tells you before it stops.** In solo mode it checks its own wallet
once a minute and says so once per episode:

```
hot wallet low: 4.12 ADA spendable, 18.00 ADA trapped on 12 WHAT UTxO(s).
Run `npm run sweep -- --key <key> --network mainnet` to free 16.50 ADA, or pass --auto-sweep.
```

It distinguishes that from the case it cannot fix — below the floor with
nothing to consolidate means the wallet simply wants more ada, and it says
that instead.

### Letting it fix itself

You already hold the key the sweep needs, so the node can do it:

```sh
npm run stratum -- --key hot.skey --mode solo --auto-sweep
```

It consolidates when reachable ada drops below `--sweep-floor` (10 ada by
default, about five blocks of headroom). Three things make this safe rather
than merely convenient:

- **Solo mode only, and that is enough.** Solo commits each finder's own
  address, so a public endpoint accumulates no WHAT in this wallet at all —
  there is simply nothing for the check to find. WHAT here means *you* mined to
  yourself, which is the only case a sweep applies to. In pool mode the balance
  is the pool's liability and `npm run distribute` is what spends it; sweeping
  underneath would shuffle UTxOs it is about to select.
- **It moves nothing but your own tokens back to your own address.** The only
  value that leaves is the fee.
- **It queues behind block submission.** One wallet means a sweep and a block
  building at the same moment can select the same UTxO, and one then fails for
  no reason you could see. Both go through the same serialisation.

It is opt-in because it spends with your key, and a node that signs
transactions you did not ask for is a worse default than one that tells you to.

### Doing it by hand

```sh
npm run sweep -- --key hot.skey --network mainnet --dry-run   # look first
npm run sweep -- --key hot.skey --network mainnet
```

It reports what is trapped, what it frees, and your spendable balance before
and after. `--to <bech32>` sends the consolidated WHAT elsewhere — cold
storage, say — while the reclaimed ada stays behind as change. Sweeping a
wallet with one WHAT UTxO is refused rather than paying a fee to rebuild the
UTxO it started from.

`--change <bech32>` sends the reclaimed ada somewhere else instead. That is for
the layout where the payout address and the node's funder are different keys:
the ada has no reason to stay where nothing holds a key for it, so it can go
straight back to the funder in the same transaction. Leave it unset when the
payout address *is* the funder — that is the case this whole section is about,
and sending the change away starves the next block.

Run it when the node warns, when `npm run status` shows the spendable side
thinning, or on a timer.
Two hundred inputs a pass by default, which stays well under the 16 KB
transaction limit; `--max-inputs` raises it and the tool says how many are
left over. Prefer one large pass to several small ones: each pass leaves its
own change UTxO, so sweeping in small batches fragments the wallet it is
tidying.

### Watching it

```sh
npm run status -- --network mainnet --address $(cat hot.addr)
```

## A public endpoint — configurations 2, 3, 4 and 5

Serving other people's miners. The operational difference from solo is small —
one flag — and the economic difference is the whole story.

### 2. Public solo, prepay accounts only

```sh
npm run stratum -- --key hot.skey --mode solo --prepay-price 2000000
```

Each finder is paid directly by the validator, at the address they authorised
with. You hold no balances and owe nobody anything — and **you fund nobody's
block either**, because a miner without a funded prepay is refused at authorize
time:

```
mining.authorize  addr_test1... ->  refused: no funded prepay at 2.200000 ADA a block
mining.authorize  addr_test1... ->  refused: no funded prepay at 2.200000 ADA a block; send ada to addr_test1w...
```

The second line is the same refusal once the lookup behind it has returned, so
the sentence is the whole instruction rather than a hint. Both reach the rig:
most firmware displays the rejection string, which is the entire argument for
`refusalFor` being specific. The prefix is `refused:` and not `bad address:` —
the address is fine, and saying otherwise sent a miner to check the one thing
that was right (`design.md §B` PP2-14). A genuinely unparseable username still
reads `bad address:`.

That refusal is the point, not a failure. An operator who would rather turn a
miner away than pay 1.82 ada for a block that pays someone else says so up
front, which costs the miner a reconnect and costs the operator nothing. The
check is served from a cache that warms asynchronously, so an unknown address is
refused immediately and authorizes on its next attempt rather than holding the
connection while the chain is read.

The authoritative check is still at block-found, on the side that spends: a
prepay emptied between authorize and submission refuses there, with a reason.

Your miners derive their own address and fund it, with no tooling and no key
beside a CLI — a prepay takes no datum, so topping one up is an ordinary
transfer from any wallet:

```sh
npm run prepay -- derive --payout <their addr> --endpoint <your addr> --price 2000000
npm run prepay -- status --payout <their addr> --endpoint <your addr> --price 2000000
```

Publish your address and your price. All five parameters are baked into the
script hash, so every (chain, payout, authoriser, endpoint, price) has its own
address and a miner who derives it themselves is checking your terms rather than
trusting an address you handed them.

**Publish the policy id too, and tell them the lines `derive` prints are the
agreement.** Four of the five a miner can check by reading: their own payout
address, the authoriser, your published address, your published price. The
**policy id** they cannot, and it is the one whose being wrong is unbounded — a
prepay derived against an id that is not a real chain's has no rule on it at
all, because `Submit(1)` infers "this is a block" from a mint under that policy,
and an endpoint can mint its own token called WHAT and draw the price with no
block and no work (`design.md` §B PP-02). A wrong price is a bad
agreement; a wrong policy id is not an agreement.

`derivePrepay` now refuses a derivation whose policy id is not the one the named
network is known to have, and refuses **mainnet outright** until genesis has run
and filled it in — so a typo fails at `derive` rather than at the first draw.
Whoever runs mainnet genesis adds it to `KNOWN_POLICIES` in the same commit that
publishes it in the paper and on the site. A devnet derives freely, because its
genesis runs per machine and its id is different every time.

**`--authoriser` is the fifth, and it is the miner's business rather than
yours.** It is the credential allowed to reclaim, and it defaults to the payout
address's own — which is what every miner who does not care about it gets. A
reclaim pays the **payout** address whoever authorised it, so a nominated key
only ever signs and never receives. The cost of nominating one is that the
payout credential can no longer authorise alone, so losing a nominated
authoriser loses the balance; and it needs a little ada of its own, to post the
collateral any Plutus spend requires, because collateral has to sit at a key
address and a prepay cannot back its own script.

> **An endpoint can serve a nominated authoriser, since 2026-11-12.** It used
> not to: an endpoint derived a prepay from four facts and had no way to learn
> the fifth, so a miner who set `--authoriser` funded an address nobody read,
> was refused at authorize, and was pointed at the *default-authoriser* address
> they could not reclaim from — the position the nomination exists to avoid
> (`design.md §B` PP2-01).
>
> It now arrives in the **Stratum username**, after a `+`:
>
> ```
> addr_test1…+<56 hex of the authoriser>          # and .rig1 or #group still work
> ```
>
> `+` for the same reason `.` and `#` work: bech32 does not contain it, so the
> address boundary cannot move. Hex rather than an address because a nominated
> throwaway key may have no address anybody uses. It is not a secret and grants
> nothing — `Submit` never reads the authoriser — so the only thing it decides
> is which of that miner's prepay addresses you read and draw on.
>
> **The cost is length.** 57 characters on top of an address that may already be
> 108, and a rig's username field is the limit. A miner who cannot fit it leaves
> it out and uses the default, which needs no fifth parameter at all — and a
> miner who *can* export a key from their wallet's recovery phrase
> (`1852H/1815H/0H/0/0`, stake at `/2/0`) does not need to nominate anything.
> That is how 412 ada came back from Preview on 2026-11-11, and it is still the
> simpler answer. Nomination is for a hardware device, where recovering the seed
> onto a host defeats the point of owning one.

**Tell a miner to prove the key before trusting it with a balance.** `npm run
prepay -- reclaim --prove` builds the reclaim that takes nothing: the balance
goes back to the prepay and only a fee is spent, so a key that cannot authorise
costs a fee to discover rather than a balance. It says nothing about whether
`--payout` is theirs — for that, reclaim a little and watch it arrive, which is
the ordinary advice about any new address.

**If your endpoint is a contract, say so.** `spender` is a credential, so a
script may be the endpoint — and a script consents to a draw by spending one of
its own inputs, under whatever rules that script has. `prepay.ak` cannot read
them: it sees the input appear and that is the whole of consent. A miner
agreeing to a key endpoint is agreeing to one key; a miner agreeing to a script
endpoint is agreeing to a contract, and they should know whose it is before they
fund anything (`design.md` §B PP-03). Nothing on chain can check this
for them.

**The price has a floor.** A block costs its submitter ~1.82 ada, so anything
below that loses you money per block. `derive` warns about it; the validator
does not care, deliberately — a price of zero is the legitimate agreement where
you serve for nothing.

Omitting `--prepay-price` gives configuration 5 — the same thing, with the operator
funding every stranger's block. Supported, unprioritised, and an explicit
choice rather than a default worth drifting into.

**On the split, pass the same price to both halves.** The collector derives each
miner's address from it and draws on it; the edge publishes it and names it in
the refusal, which is what lets a miner fix a wrong price in a minute instead of
concluding the endpoint is broken. They are compared at `hello` and a
disagreement refuses the link, because two copies with nothing checking them
would have every miner funding an address nobody reads:

```sh
# the private box, beside Ogmios and the key
npm run collector -- --key hot.skey --network preview --prepay-price 2200000
# the public box
npm run edge -- --network preview --policy <hash> --prepay-price 2200000
```

A miner derives against the **collector's** hot address, which it prints at
startup — that is the endpoint allowed to draw, and the edge never holds a key
at all.

### 3. Pool, fee in WHAT — built, and never run on a chain

Commits your own address, records who did the work in an off-chain PPLNS
ledger, and pays out with `npm run distribute`. You keep `--fee` of each block
**in WHAT**:

```sh
npm run stratum -- --key hot.skey --mode pool --fee 0.01 --network mainnet
```

You still fund the ada — about 1.82 a block — and recover it in WHAT rather
than ada, which is the denomination mismatch that configuration 4 exists to
fix. Whether that is a good trade is a question about the WHAT price and
nobody can answer it for you.

**Nobody has run this against a chain.** The ledger has tests and the payout
builder has tests, but no pool has ever credited a miner who was not its
operator, and `npm run distribute` has never paid anyone on a real network — so
the per-block ada cost that configuration 4's whole case rests on is unmeasured
too. If you stand one of these up and take strangers' hashpower, you are the
first person to run that path, and what is at stake is WHAT those miners earned
rather than ada you funded. Rehearse it on a test network first; it is the
second item under *the rehearsals worth running* below.

Three open problems to weigh, and the first is the reason for the warning
above:

- Shares are credited at **zero confirmations**, so a rollback leaves the pool
  owing WHAT it never received.
- `distribute` holds the ledger lock, so every payout means stopping the
  server.
- The share ledger lives on the miner-facing box and **dies with it**. In solo
  mode nothing is lost when that box goes, because the validator pays each
  miner's own committed address; in pool mode it is the only record of what is
  owed.

None of the three is fixed. This is the only revenue-taking configuration
available at genesis, which is a reason to rehearse it rather than a reason to
trust it.

### 4. Pool, fee in ada — not built

As above, but the miner funds the block from their prepay and the operator
takes an **ada** fee set above the ~1.82 ada the block costs. Revenue and cost
in the same denomination, which is the whole point.

The pieces exist — prepay draws, and pool mode accounts — but nothing joins
them: pool mode commits the pool's own address, so the prepay a miner funded
pays for a block that pays *the pool*, and the share ledger would then owe them
WHAT they already paid ada for. Getting that right is a fee-accounting
question rather than a contract one, and it is the remaining gap in the
matrix.

### Protecting it

The defaults assume strangers: 4096 connections, 64 per address, a 60-second
handshake timeout, and a flood guard that raises difficulty before it
disconnects. Two things worth knowing:

- **An operator cannot be drained by mass connections.** Ada is only ever spent
  when a block is found, which costs real electricity. Connecting with a
  million addresses achieves nothing.
- **`maxConnectionsPerIp` is 64.** A farm NATing more miners than that behind
  one address will see the rest refused, and the log says so plainly.

Opening the Stratum port is the act that publishes the endpoint. Nothing else
about the deployment makes it reachable.

### Prepay — built, audited twice, not audited independently

The validator and its off-chain half are both built. It has had two audits,
indexed in `design.md` §B: twelve findings against the validator and the
derivation, one High, and sixteen more against the split deployment, two High.
Everything that needed code is fixed — PP-04 (a script stake credential killing
every block), PP2-15 and PP2-02 (the reclaim builder paying the authoriser
rather than the payout address, and the reclaim tool refusing the owner's own
key), PP-01 (a reclaim paying a stranger out of the balance), PP-05 (the gate
admitting a balance that could only pay half the price) and PP2-07 (an unset
price reading as free). What
it has not had is a pass by anyone outside this project, and it is a contract
holding miners' ada — the category that got `what.ak` three. **Do not put real
money behind it on that basis alone.**

A thing to know before you fund anything: an address is the hash of the
validator **with its five parameters**, so any change to the validator moves
every address derived from it, and a funded balance cannot follow — it has to be
reclaimed from the old address and sent to the new one. One such change is
already foreseen, for settlement accounts: the payout address and the
credential allowed to reclaim become two parameters instead of one.

What is there:

| | |
| -- | -- |
| `prepay/validators/prepay.ak` | the rule itself, and **57 tests** |
| `src/chain/prepay.ts` | derivation, balance reads, the gate, reclaim |
| `src/tools/prepay.ts` | `npm run prepay -- derive\|status\|reclaim` |
| `src/submit/transactions.ts` | drawing a block from a balance |

Two rules, and the second is the escape hatch. **Submit** draws at most the
agreed price, in a transaction that pays this miner a block reward, by the named
endpoint and nobody else. **Reclaim** returns the balance to the payout
address's own credential, at any time and with no ceiling — which is how a
miner stops an endpoint submitting for them, since a prepay with nothing in it
leaves no block the endpoint can build.

**It cannot change the chain's identity**, and that is verified rather than
argued: `what.what.spend` hashes to the same
`b67d2ad5a617642ad586fc1738e2ec947c7d2336ba7c1a36f23ac505` with prepay present
or absent. So it can ship whenever the audit says it may, with no re-genesis.

Three things worth knowing before an audit reads it:

- **The fee may come out of a reclaimed balance, up to 2 ada.** Without the
  allowance a miner would need separately funded ada merely to recover their
  own, and the case where they have none is exactly the case where they most
  want to. Uncapped, it let an authoriser who signs blind burn the whole balance
  as fee instead of sending it home — the surplus over what Cardano charges is
  simply destroyed. That was accepted while the authoriser *was* the miner, and
  stopped being acceptable when the two split, so `Reclaim(4)` caps it (PP2-04).
  A real reclaim costs a fraction of a single ada, so the ceiling is far above
  anything honest and far below any balance worth protecting. A balance already
  under 2 ada is not protected, which is unavoidable with a flat bound and is
  dust: it cannot buy a block either.

  Two things the ceiling deliberately does not close: a **dusted** prepay still
  pays its own fee and brings nothing home, which is what the allowance exists
  for; and a **proving** reclaim still takes nothing. That is why the bound is on
  the fee rather than on "something must reach the payout address", which would
  have refused both.

  And what an authoriser's signature can never be induced to do is pay the
  balance to a stranger: `Reclaim(2a)` nets out what inputs at the payout
  address contributed, and `Reclaim(1a)` refuses an input it could not account
  for, so the bound measures the balance and not the wallet that funded the fee.
- **`extra_signatories` is the transaction's required-signers field**, not the
  witness set. An endpoint whose signature is merely present fails the consent
  check with nothing to read, so the builder declares it and
  `assertPrepayShape` checks it before a block is spent on the attempt.
- **One prepay input per transaction.** Two would each authorise their own
  draw, so a balance spread across small UTxOs holds ada it cannot spend. The
  tooling says so; a miner should top up in one transfer rather than several.

## The two rehearsals worth running before mainnet

1. **Private solo (configuration 1).** Generate a key, fund it, mine to your
   own address, let the wallet trap up, and sweep it. The sweep is the step with
   no second chance on mainnet: a solo miner who does not know about it
   concludes the software is broken when it stalls.
2. **A public endpoint charging in WHAT (configuration 3).** Stand up the split
   deployment, serve a miner that is not you, confirm the share ledger credits
   them and `distribute` pays them, and measure what the ada actually costs per
   block. That number is the floor any ada fee has to clear, so it is the input
   to every decision about configuration 4.

3. **A prepaid endpoint on the split (configuration 2).** **Done, on Preview,
   2026-11-10** — the figures are in the table at the top of this document. Pass
   the same `--prepay-price` to both halves of a running pair and mine it from a
   payout address whose prepay you funded by ordinary transfer. What it proved is
   the part no test can: that a block transaction draws on the balance, pays the
   finder, and returns the change — and that a miner who has not funded one is
   refused with a message naming the price. Watch three figures: the draw
   against the agreed price, the change against what went in, and the endpoint's
   own wallet, which should be down only the network fee.

   Two things to watch that are specific to the split. The **first connection
   after a restart is refused** while the ask crosses the link and the answer
   comes back — firmware reconnects, the bundled CPU miner exits, so start it
   twice. And **a refusal expires after a minute**: a miner who tops up and
   reconnects gets in on the next attempt after that, rather than needing the
   endpoint restarted. That expiry is the whole reason a refusal is cached at
   all rather than remembered: a cache that never forgets is an endpoint a
   miner cannot get into once they have fixed the thing it refused them for.

Configuration 4 is the one that cannot be rehearsed, and it is a fee-accounting
problem rather than a contract one: pool mode commits the pool's address, so a
prepay the miner funded would pay for a block that pays the pool, and the share
ledger would then owe them WHAT they had already paid ada for.
