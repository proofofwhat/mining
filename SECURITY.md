# Security

This software signs Cardano transactions with a funded key and, in some
configurations, listens on a port for strangers. Both are worth reporting bugs
against.

## Reporting a vulnerability

Use GitHub's **private vulnerability reporting** on this repository
(the *Security* tab → *Report a vulnerability*). Please do not open a public
issue for anything affecting key handling, the validator, or the Stratum
server's handling of untrusted input.

There is no bounty. You will get an acknowledgement; this is a small project and
not a staffed one.

## In scope

- **`prepay/validators/prepay.ak`** — the prepay validator, which this
  repository owns. It holds miners' ada, it has had two internal audits and none
  from outside this project, and a flaw in it is somebody else's money. Treat
  findings here as the most serious kind.

  **The WHAT validator is not in scope here.** It defines the chain rather than
  the mining software and is published separately as
  [proofofwhat/contracts](https://github.com/proofofwhat/contracts) — report
  against that repository, which has its own `SECURITY.md`. This one pins a
  version of it and carries its compiled code in `blueprint.lock.json`.
- **`src/chain/wallet.ts` and `src/submit/`** — key handling and transaction
  construction. Anything that could sign something the operator did not intend,
  or spend more than they intended.
- **`src/stratum/`** — the only component that parses input from strangers.
  Crashes, resource exhaustion, and anything that lets one miner affect another
  miner's shares or payout.

## Out of scope

These are known and documented, not bugs:

- **Stratum v1 is plaintext and unauthenticated**, and the username is the
  payout address. Anyone who can modify traffic between a miner and a server
  can redirect that miner's reward. `OPERATING.md`, under "Stratum is plaintext,
  and what that costs", sets out what can and cannot be done about it.
- **A pool's share accounting is off chain and unverifiable.** The chain cannot
  see shares, so it cannot verify a fee taken against them or that a pool pays
  what it owes. See `design.md` §8 and `src/pool/ledger.ts`.
- **Ogmios has no authentication.** It is upstream software, and every document
  here says to bind it to loopback.
- **Committing the validator's own address as a payout address loses the
  reward.** The validator does not try to prevent this; nothing but the tip is
  ever spendable at that address.

## Supported versions

The tip of `main`. There are no releases and nothing is backported.
