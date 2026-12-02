# design.md — how WHAT works, and how to choose a deployment

Proof of What? is a Cardano native token whose issuance is handed out by
SHA-256d proof of work. Cardano does security, ordering, finality and
timekeeping. The work only picks who gets the coinbase.

This document is the design of record for the software in this repository. Code
comments and tests cite it by section — `design.md §3 rule 2`, `§A D14`,
`§B PP2-01` — and every such citation resolves here.

---

## §0. How to read this, and how an agent should use it

There are two audiences and they want different things.

**A person** wants §1 for the shape, §8 for the deployment that matches what
they have, and then the README for commands.

**An AI agent helping someone deploy this** should work differently, and this
document is written so that it can. The intended flow is:

1. Read §1–§7. That is the mechanism, and it is what makes the questions in §9
   answerable rather than arbitrary.
2. Run the interview in **§9**. Ask the operator the questions in that order.
   Do not present them all at once, and do not ask a question whose answer an
   earlier answer already settled — §9 says which ones those are.
3. Having settled the deployment, read the README for the commands and the
   `deploy/` directory for the unit files.

**Rules for the agent, which matter more than the questions:**

- **Never invent a figure.** Every number in this document carries the network
  it was measured on. A figure from one network is not a figure for another:
  Cardano's fees and minimum-ADA floors are protocol parameters and they
  differ. If you do not have a measured number for the operator's network, say
  so and offer to measure it.
- **Verify the chain before anything is funded.** The policy id, the tip
  address and the prepay address are all hashes of a script *with its
  parameters* (§5, §7). An address derived against the wrong parameters is a
  real address that nothing will ever read. `npm run status` and
  `npm run prepay -- derive` both check against a live chain; use them before
  the operator sends ADA, not after.
- **A prepay address moves whenever the prepay validator or its parameters
  move.** Balances do not follow. If the operator has an existing balance,
  establish which derivation it is at before deriving a new one.
- **Refuse to guess at key handling.** If a step needs a signing key, hand the
  operator the command and let them run it. Do not read, copy, generate or
  transmit key material.
- **An unset option is not a default.** The one that bites is the prepay price:
  blank means "refuse to start", not "serve for free" (§B PP2-07). Zero means
  free. Set it explicitly either way.

---

## §1. What the chain is

One Aiken validator. Its script hash is both the WHAT minting policy id and the
address the chain state lives at. A single UTxO at that address — the **tip** —
carries the chain state: height, the previous block hash, the Cardano-attested
time of the last block, and the base target. Nothing else at that address is
ever spendable (§5.2).

A block is one Cardano transaction that spends the tip and mints exactly the
reward for its height. To be accepted it must carry an 80-byte Bitcoin-style
header whose SHA-256d hash meets the allowed target, and a coinbase whose
merkle root the header commits. The coinbase names where the reward goes (§4).

What this buys, and what it costs:

- **There is no fork choice and no reorg logic**, because Cardano orders the
  transactions. Two miners who solve the same height race for one UTxO and the
  loser's work is wasted, which is the same economics as an orphan.
- **Time comes from the chain, not from a clock.** The validity interval's
  lower bound is taken from the chain tip's slot, and that attested time is what
  the difficulty rule measures intervals with. No participant's local clock can
  shade it.
- **Cardano's block rate is a ceiling.** Its average spacing is about 20
  seconds, so surplus hashpower past that converts into wasted work rather
  than faster blocks.

**Issuance.** 50 WHAT at height 0's successor, halving every 210,000 blocks,
which ends after the 32nd halving. The cap is **20,999,949.9769 WHAT** — fifty
below Bitcoin's figure, because height 0 is genesis and pays nothing (§B
V3-10). The target spacing is ten minutes, held by the difficulty rule in §5.3
rather than by any assumption about hashrate. WHAT cannot be burned: a mint
must equal the schedule exactly, so a negative quantity is refused.

---

## §2. Invariants

These are the properties the validator enforces. Everything in §3 exists to
hold them.

- **I1. One tip.** Exactly one UTxO holds the tip token, at the script address,
  with a `Tip` datum.
- **I2. Exact issuance.** WHAT is minted only by a block, in exactly the
  scheduled amount for its height.
- **I3. The reward reaches the committed destination.** A block's reward lands
  at the address, and under the datum, that its coinbase commits. Someone who
  takes a solution out of the mempool can change neither, because the proof of
  work binds the coinbase.
- **I4. A block only ever adds, while the reward is positive.** Every
  WHAT-holding UTxO at the committed address that a block spends comes back, in
  the one reward output, with all of its WHAT, all of its other assets, and at
  least its ADA.

  **The qualification is not cosmetic.** The payout rules run only when the
  reward is positive. Past the thirty-third halving the reward is zero, the
  spend requires an empty mint, none of the six rules apply, and from that
  height the validator guarantees a holding at the committed address nothing at
  all (§B V3-17). Anything built on top must hold its own value in by its own
  rules rather than leaning on I4.
- **I5. Nothing else is the validator's business.** UTxOs at the committed
  address holding no WHAT, and every UTxO at any other address, are governed
  only by whatever controls them.

---

## §3. The payout rules

These apply to a block when the reward is positive.

1. **The mint is exactly `{WHAT: reward}`** under the policy.
2. **Every spent input whose address serialises to the committed bytes and that
   holds WHAT carries a datum whose hash equals the committed hash** (§4), **and
   no reference script.** Only inputs the transaction actually spends count;
   other UTxOs at that address are invisible to the validator and unconstrained.
   The submitter may include any number of them, including none.
3. **Exactly one output in the transaction holds WHAT.** Its address serialises
   to the committed bytes and its datum hashes to the committed hash.
4. **That output's assets other than ADA and WHAT equal the sum of those of the
   rule-2 inputs.** Nothing added, nothing removed. With no such inputs this
   reads "ADA and WHAT only".
5. **That output's ADA is at least the sum of the ADA of the rule-2 inputs.**
   ADA may be added, because the submitter sometimes has to top up the minimum;
   it may not be taken.
6. **That output carries no reference script.**

"WHAT" means the asset `(own_policy, "WHAT")`. The tip token sits under the same
policy; the new tip output holds it and no WHAT.

**WHAT amounts are never checked, and do not need to be.** The ledger
guarantees that WHAT out equals WHAT in plus WHAT minted. Rule 1 fixes the mint
and rule 3 makes one output the only place WHAT can go, so that output holds
every WHAT input plus the reward — which with rules 4 and 5 is I4. A submitter
who spends WHAT from some other address makes a gift, not a theft; the node
simply never does it (§6).

**What each rule stops:**

| Rule | Without it |
|---|---|
| 1 | A block mints more, or less, than the schedule (I2). |
| 2 | Someone seeds the committed address with a third-party-spendable UTxO holding a junk datum, and a block carries the reward out under that datum. With it, seeding does nothing. Without its reference-script clause, a merge could silently destroy a stored script. |
| 3 | The reward, or a merged input's WHAT, is split off to another address. |
| 4 | The reward output is stuffed with tokens, or an owner's own NFT is stripped out of it. |
| 5 | A merged input is recreated with less ADA and the difference pocketed. |
| 6 | A reference script is attached, inflating the output's minimum ADA and making it unspendable by a Plutus V1 owner. |

**What the rules deliberately leave alone:** reference inputs, extra inputs and
outputs holding no WHAT, other scripts running in the same transaction, and who
pays the fee and the minimum ADA.

---

## §4. The coinbase, and the datum it commits

```
| offset  | bytes | field                                                    |
|---------|-------|----------------------------------------------------------|
|       0 |     4 | chain tag, "WHAT"                                        |
|       4 |     4 | block height, big-endian                                 |
|       8 |     2 | address length N, big-endian                             |
|      10 |     N | payout address, CBOR-serialised                          |
|  10 + N |    32 | blake2b_256(serialise_data(payout output's datum field)) |
|  42 + N |    .. | miner extranonce space                                   |
```

The hash covers the whole datum field as the ledger's `Datum` type — `NoDatum`,
`DatumHash(h)` or `InlineDatum(d)` — which keeps the field 32 bytes whatever the
datum is, and lets an owner choose any of the three:

- **Wallets, multisigs and plain addresses** commit `hash(NoDatum)`, a constant
  pinned by tests on both sides (§10).
- **A Plutus V3 or V2 script needing datum `d`** commits `hash(InlineDatum(d))`.
- **A Plutus V1 script**, which cannot spend inline datums, commits
  `hash(DatumHash(h))`.

The datum is committed **per coinbase, not per address**, because the endpoint
builds a coinbase for every job. An owner whose datum varies block to block
commits a new one each time. The only constraint is rule 2: inputs merged into
one block share that block's committed datum.

The minimum coinbase length is `42 + N`, and the 256-byte cap leaves room:
4 + 4 + 2 + 128 + 32 = 170 bytes before the extranonce. The coinbase is what
Stratum sends as `coinb1`, so its length is a hardware question, and was
checked against real hardware before the format was fixed (§A D17).

---

## §5. Spend and mint rules

### §5.1 Block

The one spend path. It checks linkage to the previous hash, the work against the
allowed target, the coinbase's tag, height and merkle root, the next tip datum
and value, that the new tip carries no reference script, and then §3.

### §5.2 Everything else at the script address

A UTxO at the script address that does not hold the tip token **can never be
spent**. Nothing the protocol builds is ever sent there. A miner who commits
this script's own address as their payout loses the reward, exactly as anyone
sending ADA or tokens there loses them — the validator does not check for it,
because only the committer can lose (§A D16).

### §5.3 Mint rules, and the difficulty law

| Redeemer | The policy's mint must equal |
|---|---|
| `Genesis` | `{tip: 1}` |
| `Mine{state_ref}` | `{WHAT: reward}`, or nothing when the reward is zero |

`state_ref` is the tip input, so the Block spend runs and §3 applies. There is
no burn redeemer.

**Difficulty** is one symmetric law in log space, relative to the last block,
with no epoch retarget:

- **In flight**, the allowed target loosens continuously with elapsed time past
  the ten-minute target: `T_allowed(e) = T · 2^(max(0, e − 600) / H)`.
- **On a block**, the base moves by the mirror of that:
  `T ← T · 2^((interval − 600) / H)`.

`H`, the half-life, is 600 seconds — equal to the target spacing. The shift is
clamped (§B V3-13) and the result is clamped to a valid target range, so the
integers stay small. Early blocks tighten the base by exactly the amount late
blocks loosen it, which is why the mean holds at the target without an epoch
boundary and without any memory of how far behind schedule the chain has been.
The initial target is a **validator parameter**, so one codebase serves a
CPU-mineable local network and a real one.

Two consequences worth stating because they look like flaws:

- **Sitting on a found solution gains nothing.** A miner who consistently delays
  by `d` moves the controller's resting point to "find in 600 − d, hold for
  `d`"; the chain still produces one block per 600 s and they collect the same
  blocks, while carrying the orphan risk themselves. The only effect is that a
  hashrate figure inferred from submission times reads low by `600 / (600 − d)`
  — and achieving that needs dominant hashpower, which is the phenomenon the
  measurement exists to observe.
- **Any rule inferring difficulty from attested submission times shares this**,
  because Cardano can witness when a block was *submitted* and never when its
  hash was *found*.

---

## §6. Funding a block, and what it costs

Rule 5 lets ADA into the reward output and nothing in §3 says where it comes
from, so funding is entirely off chain. Every block costs its submitter two
things:

- **The minimum ADA riding with the reward.** A WHAT output needs a
  protocol-determined minimum, which goes to the miner and stays there. The
  node reserves **1.5 ADA**; measured floors for real reward outputs have run
  **1.05–1.32 ADA** on a local devnet.
- **The Cardano transaction fee.** **0.318748 ADA** measured on the first block
  of a public test network, against **~0.316 ADA** computed at mainnet pricing.

So an open endpoint serving strangers spends about **1.82 ADA per block** it
wins, and gets none of it back — the minimum ADA lands at the miner's address
under the miner's key, and cannot be consolidated by the operator. A solo miner
submitting their own blocks pays the same but receives the minimum back into
their own output.

**The submitter must never spend its own WHAT-holding UTxOs as fee inputs**,
because rule 3 would route that WHAT to the winner. The node's coin selection
excludes them deliberately.

**A pool payout** costs about **1.2 ADA** of minimum per payee output, which
goes to the payee.

---

## §7. Prepay: making the miner fund the ADA

A second, separate validator, deployed after genesis. It cannot change the
policy id and the chain does not depend on it.

The shape: a miner sends ADA to an address derived from the prepay validator
with their payout address, the endpoint's address, an agreed price per block,
and an authoriser credential baked in as parameters. When that miner wins, the
block transaction **draws exactly the agreed price** out of that balance to
cover the endpoint's costs, and returns the change to the same address in the
same transaction. The endpoint keeps the difference between the price and what
the block actually cost.

Measured at a 2.2 ADA price: the endpoint nets **+0.272273 ADA per block** over
19 consecutive blocks on a public test network, and **+0.159719 ADA** on a local
devnet, the difference being the two networks' fees.

Four properties that follow from the parameters being in the hash:

- **The address is the agreement.** A different price is a different address.
  Topping up means sending to the same address; funding at a new price means a
  new address, and the old one keeps honouring draws until it is reclaimed.
- **Reclaim is the only exit.** The authoriser signs, the balance goes to the
  payout address, and that is the only way a miner stops an endpoint drawing.
  The authoriser may be a key separate from the payout address, so a miner can
  use a wallet they cannot export a key from.
- **A balance below one block's price buys nothing** — the gate admits only the
  whole price, never a fraction of it (§B PP-05).
- **Any parameter change moves every derived address**, and balances do not
  follow. See the agent rules in §0.

Prepay runs in the single-process endpoint only. The gate must answer at
`mining.authorize`, on the box the miner connects to; reading a balance needs
chain access; and the draw happens inside the block transaction, on the box
holding the key. The split deployment in §8 puts those at opposite ends.

---

## §8. The four deployments

| | Who the endpoint serves | Who funds the ~1.8 ADA a block | What the operator takes |
|---|---|---|---|
| **1. Private solo** | yourself only | you, and it comes back to you | the whole reward |
| **2. Public solo, prepay** | anyone who has prepaid | the miner, drawn per block (§7) | the margin on the price |
| **3. Pool, fee in WHAT** | anyone | you, recovered in WHAT | a share of the WHAT |
| **5. Public solo, open** | anyone, free | you, unrecovered | nothing |

**Solo versus pool is one difference in the coinbase**, and nothing else:
solo commits **the miner's** payout address, so the reward goes straight to
them and the operator needs no key for it; pool commits **the operator's**
address, and the operator then owes the miners their shares from an off-chain
share ledger. A solo operator cannot steal a reward because they never hold it.

**There is no configuration 4.** A pool charging its fee in ADA rather than in
WHAT is not built. It is a fee-accounting problem rather than a contract one —
an ADA fee has to clear the ~1.82 ADA floor in §6 before any margin exists.

**Pool mode's share ledger** is PPLNS, windowed at twice the block difficulty by
weighted difficulty. Shares are credited when a block is found. Payouts are a
separate, manual step.

---

## §9. The interview

Ask these in order. Each one's answer removes questions below it; where that
happens it says so. Stop as soon as the deployment in §8 is determined and the
operational answers are collected.

**Q1. Is this for your own hardware, or will other people point miners at it?**

- *Own hardware only* → **configuration 1**. Skip Q2, Q3 and Q4.
- *Other people* → continue.

**Q2. When a stranger's miner wins a block, who should pay the ~1.8 ADA it
costs to submit?** Quote §6, and quote it per block.

- *I will, and I want it back in WHAT* → **configuration 3** (pool). Go to Q4.
- *The miner should, in advance* → **configuration 2** (prepay). Go to Q3.
- *I will, and I don't want anything back* → **configuration 5** (open). Warn
  that this cost is unbounded and proportional to how successful the endpoint
  is, then skip to Q5.

**Q3. Prepay only — what price per block, and who authorises a reclaim?**

- The price must exceed one block's real cost on **their** network or every
  block loses money. Do not quote the 2.2 ADA figure as a recommendation; quote
  it as what was measured, and compute theirs.
- Ask whether the miner's payout wallet can export a signing key. If it cannot,
  they need a **nominated authoriser** — a separate credential that signs
  reclaims — and they must decide that *before* funding, because it is a
  parameter and changing it moves the address (§7).
- Tell them the address is per-price and per-authoriser, and that a reclaim is
  the only way to stop a draw.

**Q4. Pool only — one block per miner, or split among many?**

- *Split* → pool mode with the share ledger (§8). Tell them plainly that
  payouts are a manual step today and that shares are credited at zero
  confirmations.
- *One winner takes the block* → that is solo with the operator's own
  commitment; reconsider whether configuration 2 or 5 is what they meant.

**Q5. Do you want the chain reading served publicly?** The node can serve a
read-only JSON view of its own block history. It serves inputs and raw bytes
and never a derived figure. Separate decision from Stratum, separate port.

**Q6. One process, or the split?** The split runs a public-facing edge that
holds no key and a collector that holds the key and talks to Cardano, so the
box miners reach is not the box with the key. **Prepay needs one process**
(§7), so if Q2 answered prepay, this question is already decided — say why
rather than asking.

**Q7. Which network, and do you have chain access?** The node needs an Ogmios
endpoint. Ask whether they are running their own Cardano node or using
someone's. Establish it works before anything else: verify the tip reads, and
the policy id, against the chain (§0).

**Q8. What hardware?** ASICs speak Stratum v1 and point at the endpoint's
host and port. There is also a bundled CPU miner, which is useful for proving
the path end to end on a low-difficulty network and is not useful against real
hashpower.

**Q9. Where does the reward go?** In solo, the miner's payout address is their
Stratum username, and the node never holds a key for it. Make sure they
understand that the address in the username *is* the destination: a typo is a
reward paid to a typo. The node refuses an address from the wrong network, and
refuses one that does not survive a round trip through its own encoding.

**After the interview**, state back: the configuration number, the network, who
funds blocks, the ports, whether the reading is public, and what it will cost
per block in that network's own ADA. Then go to the README.

---

## §10. Three encodings that must never drift

Each of these exists in two places — this software and the validator — and a
disagreement is silent: refused transactions and discarded work, never an
exception.

1. **The difficulty rule.** The parity vectors in `parity/lib/parity.ak`
   are *generated* from `src/what/difficulty.ts` and committed. If the parity
   check fails, the two implementations disagree; fix the disagreement. **Never
   regenerate the file to make the check pass.**
2. **The payout address CBOR encoding.** Pinned to a fixture in the validator.
   An encoding that is equivalent but different — definite-length arrays where
   indefinite-length ones are expected — produces a block whose reward cannot be
   paid.
3. **The coinbase format and its datum commitment** (§4). The hash of `NoDatum`
   is pinned on both sides; a different hash is every block refused. Changing
   the format means re-mining the test fixture header, which is roughly 2^32
   hashes.

---

## §A. Decisions

The design choices behind §3–§5, with what each gives up.

- **D9. The reward is paid to the committed address, and the validator has no
  account layer.** The validator itself no longer guarantees that a reward lands
  somewhere its owner controls; that is a property of whatever address the
  endpoint commits, which anyone can check because the address is in the
  coinbase. What it buys: every parameter here is permanent, and the account
  machinery it replaced held almost every finding of two earlier audits.
- **D10. The coinbase commits a hash of the payout output's datum field.**
  Closes junk-datum seeding and lets datum-dependent scripts receive from their
  first block. Permanent encoding (§4).
- **D11. Only spent, WHAT-holding inputs at the committed address are
  constrained.** The validator cannot see anything else, and UTxOs without WHAT
  are the owner's business (I5).
- **D12. Exactly one WHAT output, and WHAT amounts are not checked.** The
  ledger's conservation plus rules 1 and 3 already force the amount.
- **D13. Other assets pass through unchanged; ADA may only rise.** Rules 4 and
  5. Passing assets through is what lets a contract carry an NFT of its own.
- **D14. No reference script on the reward output, and none on a merged
  input.** Rule 6 and rule 2's second clause. The first version had only rule 6
  and claimed a WHAT-holding UTxO storing a script could not be merged; it
  could, because nothing checked inputs, and the merge dropped the script — a
  block taking something out, against I4. Rule 2 now refuses that input.
- **D15. Accounts, prepay and pool contracts are separate, post-genesis
  contracts.** None is on the genesis critical path, and each can be versioned
  or replaced.
- **D16. The committed address is not restricted.** Committing the WHAT
  script's own address loses the reward (§5.2), but that is no different from
  any transaction paying that address, which nothing can prevent. Only the
  committer loses, so the validator does not check.
- **D17. The longer coinbase was checked on hardware before the format was
  fixed.** `coinb1` grows by 32 bytes for the datum commitment, so it was run
  against a Bitaxe Gamma 601 on two firmware versions. It committed a testnet
  base address under `NoDatum` and landed every block from 87 onward on a
  devnet, with the reward at that address: 522 shares accepted, 3 rejected, all
  three "Job not found" at a server restart. From block 98 the server also sent
  8 random bytes as `coinb2`, with no effect on acceptance. Re-checked on the
  then-current release: 0 rejected, and block 110 confirmed.

---

## §B. Findings answered

Three audits, listed so that a citation in a comment or a test resolves to a
statement of what the problem was. Severity and status are the auditors'.

**The validator design.** Findings against §2–§5.

| | |
|---|---|
| V3-01 | Medium, fixed — a merge could drop a stored reference script |
| V3-02 | Low, accepted — the work is not bound to one deployment |
| V3-03 | Low, accepted — time shading |
| V3-04 | Info — junk tokens carried forward by a merge |
| V3-05 | Info — rule 2 covers only the full committed address |
| V3-06 | Info — third-party double satisfaction |
| V3-07 | Info, handled — WHAT dust in the submitter's wallet |
| V3-08 | Info, accepted — tip lovelace |
| V3-09 | Info — merge budgets |
| V3-10 | Info — the supply cap |
| **V3-11** | **Low, open** — the off-chain datum hash is not always the validator's. **This is the one open finding.** A datum decoded and re-emitted as-is can hash differently from the way the validator hashes it. Everything mined so far commits `NoDatum`, whose hash is pinned on both sides, so it is not reachable today — but it **must be fixed before offering any datum commitment other than `NoDatum`** (§4). |
| V3-12 | Info, accepted — mining before genesis |
| V3-13 | Low, proved — the shift clamp lets a catch-up run ahead |
| V3-14 | Low, measured — merge cost is quadratic in foreign assets |
| V3-15 | Medium, docs — the specification lagged the design |
| V3-16 | Low, tests — a test that passed for the wrong reason |
| V3-17 | Info, proved — I4 lapses at reward zero (see I4) |
| V3-18 | Info, fixed — pointer addresses were committed as the enterprise address of the same key |
| V3-19 | Info, proved — the height field ends at 2^32 |
| V3-20 | Info — residuals |

**Prepay, first audit.** Twelve findings against §7.

| | |
|---|---|
| PP-01 | Medium, fixed — a reclaim can pay a stranger out of the balance |
| PP-02 | Medium, fixed off chain — nothing ties the policy parameter to a chain that exists; `derivePrepay` refuses an unknown policy id |
| PP-03 | Low, documented — a script spender consents on its own terms |
| PP-04 | High, fixed — a script stake credential kills every block, silently |
| PP-05 | Low, fixed — an admitted balance can draw less than a block costs |
| PP-06 | Info, fixed — the price guards on the funder path cannot fire |
| PP-07 | Low, mitigated — the change floor ignores tokens the change must carry; a draw prefers a pure-ada UTxO |
| PP-08 | Low, fixed — reclaim takes one UTxO and says nothing about the rest |
| PP-09 | Low, fixed — a script payout address is a prepay nobody can reclaim |
| PP-10 | Info — one redeemer case is unreachable |
| PP-11 | Info — third-party scripts can still enter the transaction |
| PP-12 | Info — a dusted prepay needs outside ADA to come home |

**Prepay, second audit**, run against the split deployment. Sixteen findings,
all addressed.

| | |
|---|---|
| PP2-01 | Medium, fixed — the endpoint only ever derived the default authoriser |
| PP2-02 | High, fixed — the reclaim tool refused the owner's own key |
| PP2-03 | Medium, fixed — `Reclaim` had no input allow-list |
| PP2-04 | Medium, fixed — an authoriser the miner does not control |
| PP2-05 | Medium, fixed — nothing pinned the parameter application order |
| PP2-06 | Medium, fixed — the collector answered the balance query at any rate |
| PP2-07 | Low, fixed — **an unset price on both halves was a silent subsidy.** Blank now refuses to start; zero means free. See §0. |
| PP2-08 | Low, fixed — a mistyped authoriser is derivable, fundable and unreclaimable |
| PP2-09 | Medium, fixed — the funder came from a field with no authority |
| PP2-10 | Low, fixed — the lock was unverified where it matters most |
| PP2-11 | Info, fixed — a failure path contradicted its docstring |
| PP2-12 | Info, accepted — a holdings frame's payout field is never checked |
| PP2-13 | Info, accepted — what authenticates the link |
| PP2-14 | Info, fixed — the refusal a rig displays, and the one the docs quoted |
| PP2-15 | High, fixed — the reclaim builder paid the authoriser, not the payout address |
| PP2-16 | Low, fixed — a nominated authoriser needs ADA after all |
