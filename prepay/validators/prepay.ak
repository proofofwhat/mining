//// Prepaid mining fees: the miner's own ada, spendable only by a block that
//// pays the miner.
////
//// A companion to `what.ak`, not part of it. The WHAT validator never sees
//// this script and does not know it exists; this one reads the block
//// transaction and takes nothing on trust from the submitter.
////
//// **What it is for.** A block pays the reward straight to the address its
//// coinbase commits, and the submitter funds both the min-ada riding with it
//// and the Cardano fee -- about 1.82 ada a block. For an endpoint submitting
//// blocks that commit *strangers'* addresses that ada leaves for good. This
//// moves it to the miner: send ada to an address derived from your payout
//// address, and the endpoint you point your rig at submits blocks for you
//// without funding them.
////
//// **The cost this script moves is per block, not per miner.** The reward
//// output lands at the miner's address under the miner's key, so the endpoint
//// cannot consolidate it and every block needs fresh min-ada. An account
//// contract would amortise that -- one UTxO per miner, topped up by each later
//// block -- and it is a separate, post-genesis contract that does not exist
//// yet (`../../design.md` §A D15).
////
//// **It is a price, not a reimbursement.** One block draws at most
//// `block_fee`, the figure the miner and the endpoint agreed on and derived
//// the address from -- a ceiling on what the endpoint may take, not a promise
//// that it will submit. What Cardano actually charged that day does not enter
//// the rule. The endpoint pays the real cost out of what it draws and keeps
//// the difference, so it is paid for the service and has a reason to keep
//// transactions tight -- publishing the validator as a reference script, not
//// padding what it builds. A miner's cost per block is a number they agreed
//// to in advance rather than whatever the ledger charged.
////
//// That is also the pool fee problem solved rather than conceded. A
//// percentage of WHAT cannot be verified on chain, because the chain never
//// sees shares; a fixed price in ada has nothing to verify. You funded the
//// address, the draws are public, and the arithmetic is one subtraction.
////
//// **Nothing can be taken by anyone else.** The balance is drawable only by
//// the named spender, and only in a transaction that pays this miner a block
//// reward. A stranger who mines a block for this miner cannot touch it, and
//// the spender cannot take more than the agreed price -- whatever else the
//// transaction happens to carry, because the price is fixed and not a share
//// of what the transaction cost.
////
//// **The endpoint may pay as well.** Inputs from the spender's own address
//// are allowed, so a block can be co-funded: topped up when the real cost has
//// drifted above the agreed price, or carried entirely at a price of zero,
//// which is an endpoint serving for nothing and taking its return in WHAT's
//// value instead. Third parties stay out, because a stranger's script in the
//// same transaction could fail and cost the miner the block.
////
//// **Two rules.** `Submit` draws up to the agreed price in a transaction that
//// pays this miner a block reward. `Reclaim` returns the balance to the
//// authoriser, at any time and with no ceiling, which is also the only way to stop
//// submissions: a miner with no prepaid balance has no block transaction the
//// endpoint can build.
////
//// Reclaiming mid-flight invalidates a transaction already built against the
//// UTxO, which is the contended-tip failure the node already rebuilds from.
////
//// **A prepay has no datum.** It arrives as an ordinary transfer from any
//// wallet, so the UTxO carries none and this script ignores the datum of what
//// it spends -- unlike `what.ak`, which requires one, and where a bare output
//// can therefore never be spent. That is the point of the design: no tooling,
//// no signing key on disk next to a CLI, nothing to get wrong. Everything the
//// rules need is either a parameter or visible in the transaction.
////
//// What it does not ignore is the datum of what it *creates*: change comes
//// back with none, because a datum's size raises the min-ada that output has
//// to clear.
////
//// **One instance per agreement, so there is no reference script.** All five
//// parameters are baked into the hash, so every (chain, payout address,
//// authoriser, endpoint, price) has its own address, and the script bytes ride
//// in the witness set
//// of every block transaction that draws on one. That is a standing reason to
//// keep this file small: its size is paid for out of the balance it guards,
//// and out of the endpoint's margin.

use aiken/builtin
use aiken/collection/dict
use aiken/collection/list
use cardano/address.{
  Address, Credential, Script, VerificationKey, from_script,
  from_verification_key,
}
use cardano/assets.{Assets, PolicyId, lovelace_of, quantity_of}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, find_input,
}
use what/parameters.{token_name}

/// Which of the two rules applies.
///
/// `Submit` needs no fields. Every output it has to find is identified by what
/// it is rather than by where the builder put it: the payout is the only
/// output holding WHAT, and the change is the only output back at this
/// address. Searching rather than indexing costs two passes over a short list
/// and removes two things a submitter could misstate.
pub type PrepayRedeemer {
  /// Draw the agreed price and submit a block.
  Submit
  /// Return the balance to the payout address. Partial: the prepay may survive with
  /// the rest.
  Reclaim
}

/// `payout` is the miner's payout address, exactly as their coinbase commits
/// it -- the one address a miner configures in their rig. `what.ak` compares
/// `builtin.serialise_data(address)` against the coinbase's committed bytes,
/// and this script serialises the same parameter the same way, so the two
/// agree on who the miner is by construction rather than by convention.
///
/// It is also **where a reclaim sends the balance**, which is not the same
/// thing as who may authorise one. See `authoriser`. Stake credentials play no part
/// in either.
///
/// `authoriser` is the credential that may reclaim the balance.
///
/// It was the payout address's own payment credential until 2026-11-10, on the
/// reasoning that whoever receives the rewards should take the balance back and
/// a miner then needs no second concept and no second key. That is simpler and
/// it is wrong for the commonest case there is: a miner whose rewards go to a
/// wallet they cannot export a payment key from — Lace, Eternl, a hardware
/// device. One parameter doing both jobs forced them to choose between
/// receiving where they want and being able to get their ada back.
///
/// Split, the useful arrangement is expressible: rewards to the wallet, and a
/// throwaway key as `authoriser` that only ever signs. It never receives
/// anything — a reclaim still pays the **payout** address, so nothing valuable
/// passes through it — and it funds no part of the reclaim either, because the
/// fee may come out of the balance.
///
/// It is not quite free of ada, though, and these docs used to say it was: a
/// Plutus spend needs **collateral**, collateral must sit at a key address, and
/// a prepay is not one. So the nominated key has to hold enough to be
/// forfeitable. See `design.md §B` PP2-16.
///
/// Setting it to the payout address's payment credential gives the old
/// behaviour exactly, and that is what the tooling does when nobody asks for
/// anything else.
///
/// It is a `Credential` rather than a key hash for the same reason `spender`
/// is: an authoriser may be a contract, which consents by spending one of its own
/// inputs rather than by signing.
///
/// `spender` is the endpoint that may draw up to the agreed block price, and
/// the other party to the agreement. A `Credential` rather than a key hash
/// because an endpoint run by a contract has no privileged key to nominate: a
/// key signs, and a script shows up by spending one of its own inputs, which an
/// endpoint has by definition since it pays fees and posts collateral. The same
/// credential is what marks the inputs a block may be co-funded from, so
/// consent and co-funding are one fact rather than two.
///
/// **A script spender consents on its own terms, and this script cannot see
/// them.** `consented` is satisfied by that script's input appearing, and
/// whatever rules let it appear are the spender's own -- so a miner agreeing to
/// a script endpoint is agreeing to a contract this one cannot inspect, where a
/// key endpoint is one key. No validator-side fix is available: prepay cannot
/// read another script's rules. A miner should know whose script it is before
/// funding, the same way they would check any other party to the agreement.
/// design.md §B PP-03.
///
/// `block_fee` is the price of one block, in lovelace, and the only number in
/// this design that anybody has to agree on.
///
/// It is a parameter rather than a constant because what it should be is not
/// something this file can know: it depends on what Cardano charges, on
/// whether the validator is published as a reference script, and on what an
/// endpoint will do the work for. A figure chosen here would be a guess that
/// goes stale for every miner at once, and it is baked into the hash, so there
/// would be no changing it without moving everybody's address. As a parameter
/// it is an agreement -- the endpoint publishes its price, the miner derives
/// the address from it, and it cannot be moved afterwards. When costs or
/// prices change, new prepays are funded at a new price.
///
/// What it fixes is what may be *taken*, not that the endpoint must serve. A
/// miner can keep topping up an old-price address indefinitely and the script
/// will keep honouring draws at that price; the endpoint can equally stop
/// building blocks for it. So a price rise is opt-in for the miner and refusal
/// is the endpoint's only answer -- which is quiet, because blocks that stop
/// landing look like bad luck for a while. An endpoint that changes its price
/// owes its miners a louder notice than the ledger can give them.
///
/// What the miner must get right is therefore the derivation. An address
/// handed to you encodes somebody else's choice of all five of these; one you
/// derived yourself encodes yours.
///
/// The five parameters are the whole of the address: which chain, whose
/// rewards, who may take them back, whose endpoint, at what price.
validator prepay(
  what_policy: PolicyId,
  payout: Address,
  authoriser: Credential,
  spender: Credential,
  block_fee: Int,
) {
  spend(
    _datum: Option<Data>,
    redeemer: PrepayRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(Input { output: own_input, .. }) = find_input(self.inputs, own_ref)
    let Output { address: own_address, value: own_value, .. } = own_input

    when redeemer is {
      Submit ->
        submit(what_policy, payout, spender, block_fee, own_address, own_value, self)

      Reclaim -> reclaimed(payout, authoriser, own_address, own_value, self)
    }
  }

  else(_) {
    fail
  }
}

/// Does a credential consent to this transaction?
///
/// A key signs. A script shows up: one of its own inputs in the transaction
/// means it ran and approved, because otherwise the transaction would not be
/// valid.
///
/// The *payment* credential, note. Stake credentials play no part in this, and
/// a wallet that merely shares a stake credential with the script authorises
/// nothing.
fn consented(who: Credential, self: Transaction) -> Bool {
  when who is {
    VerificationKey(hash) -> list.has(self.extra_signatories, hash)
    Script(_) ->
      list.any(
        self.inputs,
        fn(input) { input.output.address.payment_credential == who },
      )
  }
}

/// A block paid for out of the miner's balance.
///
/// The numbering follows the order the checks have to happen in: who is
/// drawing, that this is a WHAT block, that the block pays *this* miner, and
/// only then how much the balance may give up.
fn submit(
  what_policy: PolicyId,
  payout: Address,
  spender: Credential,
  block_fee: Int,
  own_address: Address,
  own_value: Assets,
  self: Transaction,
) -> Bool {
  let Transaction { inputs, outputs, mint, .. } = self

  // Submit(0): the endpoint the miner funded is the one drawing.
  //
  // Load-bearing, because the draw is a price rather than a reimbursement: the
  // difference between it and the real cost is the spender's to keep, so an
  // unnamed spender would make the balance a standing offer to anybody who
  // could mine this miner a block. Which, at a difficulty that decays when
  // little hashpower is present, is nearly anybody: whitepaper section 6 is
  // explicit that the loosening has no floor, so a lone CPU mints at roughly
  // ten-minute spacing whatever the target.
  expect consented(spender, self)

  // Submit(0a): one invocation, one price. Two prepay inputs would each
  // authorise their own draw, and the agreement is per block.
  expect list.count(inputs, fn(input) { input.output.address == own_address }) == 1

  // Submit(1): this is a block transaction. The only thing a block mints is
  // one reward, and only the WHAT validator can mint it -- so the header, the
  // work, the target, the schedule and the height are all already checked by
  // the time this script runs. None of it is re-examined here.
  expect [Pair(name, minted)] = mint |> assets.tokens(what_policy) |> dict.to_pairs
  expect name == token_name
  expect minted > 0

  // Submit(1a): nothing mints alongside the reward, and every input belongs to
  // the chain, this balance, or the spender.
  //
  // The spender's own inputs are what let a block be co-funded: an endpoint
  // can top up when the real cost has drifted above the agreed price, or serve
  // for nothing at all at a price of zero, paying the cost itself and taking
  // its return in WHAT's value rather than in ada. Without that, a price that
  // stopped covering the cost would be a price at which no block got
  // submitted.
  //
  // It is safe because the draw is a price and not a reimbursement. Whatever
  // else the transaction carries, the miner gives up at most `block_fee` --
  // nothing attached to the block can enlarge the allowance, which is exactly
  // what an allowance of "whatever this transaction cost" would have let it
  // do.
  //
  // Third parties stay out, because the one thing the miner has at stake here
  // is the block landing. A stranger's script in the same transaction can fail
  // and take the block down with it, which costs the miner fifty WHAT rather
  // than a fee. The spender's own business is their risk to take -- they are
  // paid per block that lands, so the incentives point the same way -- but
  // nobody else gets to put the reward on the line.
  //
  // This also excludes inputs at the *payout* address, which is what makes
  // Submit(4) a bare comparison against `minted` rather than a carry-forward
  // sum: a prepay-funded block cannot consume what the miner already holds. It
  // could not anyway -- those outputs sit under the miner's own key, and the
  // endpoint has no signature for them.
  //
  // Collateral is a separate field, so the submitter provides that from a key
  // address as every script transaction requires, whether or not it co-funds.
  expect assets.policies(mint) == [what_policy]

  let chain_address = address.from_script(what_policy)
  expect
    list.all(
      inputs,
      fn(input) {
        or {
          input.output.address == chain_address,
          input.output.address == own_address,
          input.output.address.payment_credential == spender,
        }
      },
    )

  // Submit(2): exactly one output holds WHAT, and it pays this miner.
  //
  // `what.ak` allows exactly one WHAT output and requires its serialised
  // address to equal the bytes the coinbase committed. Comparing the same
  // serialisation of the same parameter here is what ties the two together:
  // there is no room for a second payee to be the real one while this miner's
  // output is merely handed back.
  //
  // What it forbids is a prepay-funded block that also carries a pool's payout
  // batch, since those outputs hold WHAT too -- a combination nothing does. A
  // pool commits its own address, funds its own cost from its own wallet and
  // distributes in its own transaction; prepaying is for the miner whose block
  // somebody else submits, and that block has one payee by construction.
  let committed = builtin.serialise_data(payout)
  expect
    [paid] =
      list.filter(
        outputs,
        fn(output) { quantity_of(output.value, what_policy, token_name) > 0 },
      )
  expect builtin.serialise_data(paid.address) == committed

  // Submit(3): the reward reached the miner, rather than the output merely
  // existing.
  //
  // Submit(2) and `what.ak`'s own rules already imply this. It is kept because
  // the alternative is depending on another validator's internal reasoning for
  // the one fact this script is paying for.
  expect quantity_of(paid.value, what_policy, token_name) >= minted

  // Submit(4): whatever is not drawn comes straight back here, under no datum.
  //
  // A datum is refused because its size raises the min-ada the output has to
  // clear, and an output that cannot clear it is a balance frozen for the
  // price of a transaction. Tokens are *not* refused, for the same reason in
  // reverse: carrying junk away from here would need min-ada that nobody is
  // allowed to fund, so refusing it in the change is what would strand the
  // balance. Junk sent to a prepay address therefore rides along in the
  // change, raises the floor that cannot be spent, and comes back on reclaim.
  let change = sole_change(outputs, own_address)

  // Submit(5): the price.
  //
  // One subtraction, and the whole of what a miner is agreeing to. The
  // transaction's own fee is not consulted: it is the endpoint's business how
  // much of its draw Cardano takes and how much it keeps, and the saving is
  // what pays it for running the endpoint.
  lovelace_of(own_value) - change <= block_fee
}

/// The balance going back to the payout address.
///
/// Written out here rather than borrowed, now that there is no account
/// contract to borrow a conservation predicate from. Three facts, and no
/// ceiling: the authoriser may send all of it home whenever they like, which is
/// also how a miner stops an endpoint submitting for them.
///
/// Junk tokens are not required to reach the payout address. Insisting would let
/// anybody strand a balance by sending a token whose min-ada nobody will fund;
/// as written, junk may be abandoned and the ada still comes home.
fn reclaimed(
  payout: Address,
  authoriser: Credential,
  own_address: Address,
  own_value: Assets,
  self: Transaction,
) -> Bool {
  let Transaction { inputs, outputs, mint, fee, .. } = self

  // Reclaim(0): the authoriser consents.
  //
  // `authoriser` and not `payout.payment_credential`, so a miner whose rewards go to
  // a wallet they cannot export a key from can still nominate something that
  // signs. What the authoriser may do is **authorise**; where the money goes is
  // Reclaim(2)'s business and it is still the payout address, so an authoriser is a
  // key that consents rather than a key that holds anything.
  expect consented(authoriser, self)

  // Reclaim(0a): one invocation, one balance, for the same reason Submit has
  // it: two inputs here would each authorise their own accounting.
  expect list.count(inputs, fn(input) { input.output.address == own_address }) == 1

  // Reclaim(1): a reclaim is not a block. Nothing mints, so this rule can
  // never be the one that lets a reward through unpaid.
  expect mint == assets.zero

  // The bytes that say "this miner", serialised the way `what.ak` serialises
  // the coinbase's address and the way Submit identifies the payee, so one
  // notion of it runs through the whole file.
  let committed = builtin.serialise_data(payout)

  // Reclaim(1a): every input belongs to this balance, the payout address, or
  // the authoriser.
  //
  // Reclaim(2a) nets out what inputs *at the payout address* contributed, which
  // is what stops a co-spent wallet UTxO inflating `to_payout`. It cannot net
  // out what it cannot recognise, and **another prepay instance is at neither
  // this address nor the payout address** -- its own script hash is a third
  // one. So without this rule, one output at the payout address satisfied the
  // conservation bound of every instance spent beside it, and a reclaim of two
  // balances needed to bring only one home. The other went to a stranger.
  //
  // That is not an exotic arrangement. `block_fee`'s own docstring invites a
  // miner to hold two instances -- when a price changes, the old address keeps
  // honouring draws at the old price -- so a miner who has seen one price
  // change has two prepays with the same payout and the same authoriser, and
  // the natural thing to do with both is reclaim them together. design.md §B
  // PP2-03.
  //
  // It is narrower than Submit(1a) by one clause and wider by another. No chain
  // address, because a reclaim carries no block and so has no tip to spend. But
  // the payout address and the authoriser's own credential are both allowed,
  // and deliberately: that is the escape hatch a dusted prepay needs, where
  // outside ada is the only way to pay the fee at all. Netting out inputs at
  // *any* foreign address instead would be cheaper in bytes and wrong -- it
  // would count the authoriser's fee-funding ada as a contribution and refuse
  // the honest reclaim the fee allowance exists for.
  expect
    list.all(
      inputs,
      fn(input) {
        or {
          input.output.address == own_address,
          builtin.serialise_data(input.output.address) == committed,
          input.output.address.payment_credential == authoriser,
        }
      },
    )

  // Reclaim(2): everything that leaves reaches the payout address.
  let to_payout =
    list.foldr(
      outputs,
      0,
      fn(output, total) {
        if builtin.serialise_data(output.address) == committed {
          total + lovelace_of(output.value)
        } else {
          total
        }
      },
    )

  let change = sole_change(outputs, own_address)

  // Reclaim(2a): what inputs at the payout address put in does not count as arriving.
  //
  // Without this, `to_payout` is inflated by the change of any ordinary UTxO the
  // authoriser co-spends -- which is what every wallet does to fund a fee, and what
  // the reclaim tool's own wallet does by construction, since that wallet *is*
  // the payout address. A 20 ada balance co-spent with a 100 ada UTxO at the
  // payout address could then pay a stranger the 20 and still satisfy
  // Reclaim(3) on the 99.8 that merely came home. Netting the contribution out
  // is what makes the rule measure the balance rather than the wallet.
  //
  // The fold mirrors the one over outputs, on the same serialised address, so
  // "this miner" is still one notion. Forbidding inputs at the payout address
  // outright -- the way Submit(1a) does -- would be cheaper and would close the
  // escape hatch a dusted prepay needs, where outside ada is the only way to
  // pay the fee at all.
  //
  // What this fold cannot see is an address it does not recognise, which is why
  // Reclaim(1a) exists: netting out contributions is only sound once every
  // input is one of the three addresses this rule knows how to account for.
  // The two have to be read together.
  let contributed =
    list.foldr(
      inputs,
      0,
      fn(input, total) {
        if builtin.serialise_data(input.output.address) == committed {
          total + lovelace_of(input.output.value)
        } else {
          total
        }
      },
    )

  // Reclaim(3): the arithmetic. What the balance gives up has to arrive, less
  // what Cardano took for the transaction.
  //
  // The fee is allowed out of the balance on purpose. Without it a miner would
  // need separately funded ada merely to take their own money back, and the
  // case where they have none is exactly the case where they most want to --
  // which would make the one escape hatch in this design conditional on
  // already having the thing you are trying to recover.
  //
  // The trade it used to accept: an authoriser who signs a transaction blind
  // could be induced to burn the balance as fee rather than receive it. That
  // was argued as narrow -- the fee cannot be redirected to an attacker, only
  // wasted, and inducing the authoriser to sign an arbitrary transaction is
  // already a worse problem than this balance. **Both halves of that assumed
  // the authoriser was the miner**, which stopped being true when `authoriser`
  // split from `payout`, and Reclaim(4) is what replaces the assumption.
  //
  // Conservation is kept for what it buys on its own: the endpoint cannot use
  // Reclaim to move the money anywhere, whatever else it puts in the
  // transaction.
  expect lovelace_of(own_value) - change - fee <= to_payout - contributed

  // Reclaim(4): the fee allowed out of the balance has a ceiling.
  //
  // Reclaim(3) lets the fee come out of the balance and says nothing about its
  // size, and a transaction may declare a fee far above what Cardano would
  // charge -- the surplus is simply destroyed. With `to_payout` and `change`
  // both zero and `fee` equal to the balance, Reclaim(3) reads `0 <= 0` and
  // passes, so an authoriser could burn a balance instead of sending it home.
  // Before the split that was the miner wasting their own money. After it, a
  // nominated key held by somebody else can do it, which is a different
  // proposition and design.md §B PP2-04.
  //
  // Why a flat constant and not the obvious alternatives:
  //
  // - `fee <= block_fee` ties the ceiling to the agreed price, and a price of
  //   zero is a legitimate agreement -- configuration 5, where the endpoint
  //   serves for nothing. It would read `fee <= 0` and make those balances
  //   unreclaimable, turning a protection into a trap.
  // - Requiring something to reach the payout address refuses the **proving
  //   reclaim**, which deliberately sends nothing: everything but the fee goes
  //   back to the balance so a miner can test the key for the price of a fee
  //   rather than the price of a balance. A burn and a proof have the same
  //   conservation arithmetic -- in both, nothing leaves beyond the fee -- and
  //   differ only in the fee's size. So the fee is the thing to bound.
  //
  // The figure is loose on purpose. A real reclaim is one script spend with one
  // or two outputs; the measured cost of a *block*, which carries more, is
  // about 0.32 ada at mainnet pricing. Two ada is far above anything honest and
  // far below any balance worth protecting, and it leaves the dusted case --
  // where the fee out of the balance is the whole point -- untouched.
  //
  // What it does not protect is a balance already smaller than the ceiling.
  // That is unavoidable with a flat bound and it is dust: below min-UTxO
  // territory, where a balance cannot buy a block in the first place.
  fee <= max_reclaim_fee
}

/// The most of a balance a reclaim may spend as fee. See Reclaim(4).
///
/// Not a parameter: it is a safety bound rather than a term anybody agrees to,
/// and a fifth thing in the hash would mean two miners who agreed the same
/// price could still hold different addresses.
const max_reclaim_fee = 2_000_000

/// Lovelace coming back to this address, and nothing else may.
///
/// At most one output returns here, and it carries no datum. Shared by both
/// rules so "what stayed behind" means one thing in this file.
fn sole_change(outputs: List<Output>, own_address: Address) -> Int {
  when list.filter(outputs, fn(output) { output.address == own_address }) is {
    [] -> 0
    [out] -> {
      expect out.datum == NoDatum
      lovelace_of(out.value)
    }
    _ -> fail
  }
}

// ## Tests
//
// The prepay script never looks at a header, so none of this needs proof of
// work: a transaction that mints under the WHAT policy *is* a block as far as
// these rules are concerned, and `what.ak`'s own tests are what establish that
// nothing can mint without one.

const what_policy = #"5c5f5dcf5ca11c5bb1c1e73c85df0e9d4f0f2b9f6c0d1e2f3a4b5c6d"

/// The prepay instance for `miner_vkh` below. Only its being a distinct
/// address matters; the real one is the applied script's hash.
const prepay_hash = #"77777777777777777777777777777777777777777777777777777777"

const miner_vkh = #"00112233445566778899aabbccddeeff00112233445566778899aabb"

const thief_vkh = #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

/// The endpoint this prepay was funded for.
const endpoint_vkh = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const junk_policy = #"1111111111111111111111111111111111111111111111111111111f"

const reward = 5_000_000_000

/// The min-ada riding with the reward. `REWARD_LOVELACE` off chain, and the
/// endpoint funds a fresh one of these every block.
const reward_lovelace = 1_500_000

/// What Cardano actually charges for a block: ~0.32 ada at mainnet pricing.
const real_fee = 320_000

/// The agreed price of a block. It has to clear `reward_lovelace + real_fee`,
/// about 1.82 ada, or the endpoint loses money per block. The difference is
/// the endpoint's margin.
const price = 2_000_000

/// What a miner sends to the prepay address: ten blocks' worth.
const prepaid = 20_000_000

const prepay_ref =
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000011",
    output_index: 0,
  }

const second_prepay_ref =
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000012",
    output_index: 0,
  }

const tip_ref =
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000013",
    output_index: 0,
  }

fn chain_address() -> Address {
  from_script(what_policy)
}

fn prepay_address() -> Address {
  from_script(prepay_hash)
}

fn spender() -> Credential {
  VerificationKey(endpoint_vkh)
}

/// The miner's payout address — the one thing they configure in a rig, and the
/// whole of what a coinbase commits about who gets paid.
fn miner() -> Address {
  from_verification_key(miner_vkh)
}

/// The authoriser, where it is the payout address's own credential — which is the
/// default the tooling applies and the behaviour that existed before `authoriser`
/// was a parameter of its own.
fn miner_credential() -> Credential {
  VerificationKey(miner_vkh)
}

/// A reclaim where the authoriser is somebody other than the payout credential:
/// the arrangement a miner uses when their rewards go to a wallet they cannot
/// export a key from.
fn reclaiming_as(authoriser: Credential, tx: Transaction) -> Bool {
  prepay.spend(
    what_policy,
    miner(),
    authoriser,
    spender(),
    price,
    None,
    Reclaim,
    prepay_ref,
    tx,
  )
}

fn thief() -> Address {
  from_verification_key(thief_vkh)
}

/// A prepaid balance of `lovelace`, as an ordinary transfer: no datum.
fn prepay_input(reference: OutputReference, lovelace: Int) -> Input {
  Input {
    output_reference: reference,
    output: Output {
      address: prepay_address(),
      value: assets.from_lovelace(lovelace),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn prepay_change(lovelace: Int) -> Output {
  Output {
    address: prepay_address(),
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

/// The tip the block spends. Present for realism: Submit(1a) permits an input
/// at the chain's address but does not require one.
fn tip_input() -> Input {
  Input {
    output_reference: tip_ref,
    output: Output {
      address: chain_address(),
      value: assets.from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// The reward landing at an address, the way a block pays it: straight there,
/// with min-ada riding along.
fn pays(who: Address, what: Int, lovelace: Int) -> Output {
  Output {
    address: who,
    value: assets.from_lovelace(lovelace) |> assets.add(what_policy, token_name, what),
    datum: NoDatum,
    reference_script: None,
  }
}

fn keeping(vkh: ByteArray, value: Assets) -> Output {
  Output {
    address: from_verification_key(vkh),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

/// A block paying this miner: the endpoint draws the price, funds the min-ada
/// and the real fee out of it, and keeps the difference.
fn a_block() -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [prepay_input(prepay_ref, prepaid), tip_input()],
    outputs: [
      pays(miner(), reward, reward_lovelace),
      prepay_change(prepaid - price),
      keeping(endpoint_vkh, assets.from_lovelace(price - real_fee - reward_lovelace)),
    ],
    mint: assets.from_asset(what_policy, token_name, reward),
    fee: real_fee,
    extra_signatories: [endpoint_vkh],
  }
}

fn submitting_at(agreed: Int, tx: Transaction) -> Bool {
  prepay.spend(
    what_policy,
    miner(),
    miner_credential(),
    spender(),
    agreed,
    None,
    Submit,
    prepay_ref,
    tx,
  )
}

fn submitting(tx: Transaction) -> Bool {
  submitting_at(price, tx)
}

fn reclaiming(tx: Transaction) -> Bool {
  prepay.spend(
    what_policy,
    miner(),
    miner_credential(),
    spender(),
    price,
    None,
    Reclaim,
    prepay_ref,
    tx,
  )
}

// ### Submitting

test accepts_a_block() {
  submitting(a_block())
}

test accepts_a_block_at_a_discount() {
  // Drawing less than agreed is always fine: the price is a ceiling.
  submitting(
    Transaction {
      ..a_block(),
      outputs: [
        pays(miner(), reward, reward_lovelace),
        prepay_change(prepaid - price + 400_000),
        keeping(endpoint_vkh, assets.from_lovelace(price - 400_000 - real_fee - reward_lovelace)),
      ],
    },
  )
}

test accepts_a_block_that_empties_the_balance() {
  // The last block a prepay can fund leaves no change output at all.
  submitting_at(
    prepaid,
    Transaction {
      ..a_block(),
      outputs: [
        pays(miner(), reward, reward_lovelace),
        keeping(endpoint_vkh, assets.from_lovelace(prepaid - real_fee - reward_lovelace)),
      ],
    },
  )
}

test accepts_a_block_that_carries_dust_along() {
  // Junk sent to a prepay address rides home in the change rather than
  // stranding the balance. Refusing it on the change is what would need
  // min-ada nobody is allowed to fund.
  submitting(
    Transaction {
      ..a_block(),
      inputs: [
        Input {
          output_reference: prepay_ref,
          output: Output {
            address: prepay_address(),
            value: assets.from_lovelace(prepaid)
              |> assets.add(junk_policy, "dust", 1),
            datum: NoDatum,
            reference_script: None,
          },
        },
        tip_input(),
      ],
      outputs: [
        pays(miner(), reward, reward_lovelace),
        Output {
          address: prepay_address(),
          value: assets.from_lovelace(prepaid - price)
            |> assets.add(junk_policy, "dust", 1),
          datum: NoDatum,
          reference_script: None,
        },
        keeping(endpoint_vkh, assets.from_lovelace(price - real_fee - reward_lovelace)),
      ],
    },
  )
}

test rejects_drawing_more_than_the_price() fail {
  submitting(
    Transaction {
      ..a_block(),
      outputs: [
        pays(miner(), reward, reward_lovelace),
        prepay_change(prepaid - price - 1),
        keeping(endpoint_vkh, assets.from_lovelace(price + 1 - real_fee - reward_lovelace)),
      ],
    },
  )
}

test rejects_a_submission_by_anybody_else() fail {
  // The thief mines this miner a block and tries to take the price for it.
  submitting(
    Transaction { ..a_block(), extra_signatories: [thief_vkh] },
  )
}

test accepts_a_block_the_endpoint_topped_up() {
  // The real cost has drifted above the agreed price, so the endpoint adds its
  // own input rather than refusing to submit.
  submitting(
    Transaction {
      ..a_block(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        tip_input(),
        Input {
          output_reference: second_prepay_ref,
          output: keeping(endpoint_vkh, assets.from_lovelace(3_000_000)),
        },
      ],
      fee: 2_800_000,
    },
  )
}

test accepts_a_free_block() {
  // A price of zero: the endpoint funds everything and takes its return in
  // WHAT's value instead. Configuration 5 in OPERATING.md.
  submitting_at(
    0,
    Transaction {
      ..a_block(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        tip_input(),
        Input {
          output_reference: second_prepay_ref,
          output: keeping(endpoint_vkh, assets.from_lovelace(5_000_000)),
        },
      ],
      outputs: [pays(miner(), reward, reward_lovelace), prepay_change(prepaid)],
    },
  )
}

test rejects_a_free_block_that_draws() fail {
  submitting_at(
    0,
    Transaction {
      ..a_block(),
      outputs: [
        pays(miner(), reward, reward_lovelace),
        prepay_change(prepaid - 1),
        keeping(endpoint_vkh, assets.from_lovelace(1)),
      ],
    },
  )
}

test rejects_a_block_carrying_somebody_elses_business() fail {
  // A stranger's script in the same transaction can fail and cost the miner
  // the block, which is fifty WHAT rather than a fee.
  submitting(
    Transaction {
      ..a_block(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        tip_input(),
        Input {
          output_reference: second_prepay_ref,
          output: keeping(thief_vkh, assets.from_lovelace(3_000_000)),
        },
      ],
    },
  )
}

test rejects_a_block_that_mints_anything_else() fail {
  submitting(
    Transaction {
      ..a_block(),
      mint: assets.from_asset(what_policy, token_name, reward)
        |> assets.add(junk_policy, "nft", 1),
    },
  )
}

test rejects_a_transaction_that_is_not_a_block() fail {
  // Nothing minted, so nothing authorises a draw. A reclaim is the only way
  // ada leaves here without a block.
  submitting(Transaction { ..a_block(), mint: assets.zero })
}

test rejects_a_block_paying_another_miner() fail {
  submitting(
    Transaction {
      ..a_block(),
      outputs: [
        pays(thief(), reward, reward_lovelace),
        prepay_change(prepaid - price),
        keeping(endpoint_vkh, assets.from_lovelace(price - real_fee - reward_lovelace)),
      ],
    },
  )
}

test rejects_two_prepay_inputs() fail {
  // One invocation, one price. Two would each authorise their own draw.
  submitting(
    Transaction {
      ..a_block(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        prepay_input(second_prepay_ref, prepaid),
        tip_input(),
      ],
    },
  )
}

test rejects_change_with_a_datum() fail {
  // A datum raises the min-ada the change has to clear, which is a balance
  // frozen for the price of a transaction.
  submitting(
    Transaction {
      ..a_block(),
      outputs: [
        pays(miner(), reward, reward_lovelace),
        Output {
          address: prepay_address(),
          value: assets.from_lovelace(prepaid - price),
          datum: InlineDatum(0),
          reference_script: None,
        },
        keeping(endpoint_vkh, assets.from_lovelace(price - real_fee - reward_lovelace)),
      ],
    },
  )
}

test rejects_a_second_what_output() fail {
  // `what.ak` allows exactly one. Uniqueness here is what forces that one to
  // be this miner's rather than merely present among several.
  submitting(
    Transaction {
      ..a_block(),
      outputs: [
        pays(miner(), reward, reward_lovelace),
        pays(thief(), 1, reward_lovelace),
        prepay_change(prepaid - price),
      ],
    },
  )
}

// ### Reclaiming

fn a_reclaim() -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [prepay_input(prepay_ref, prepaid)],
    outputs: [keeping(miner_vkh, assets.from_lovelace(prepaid - 200_000))],
    fee: 200_000,
    extra_signatories: [miner_vkh],
  }
}

test accepts_a_full_reclaim() {
  reclaiming(a_reclaim())
}

test accepts_a_partial_reclaim() {
  // The balance may survive with the rest, so a miner can take some back
  // without closing the agreement.
  reclaiming(
    Transaction {
      ..a_reclaim(),
      outputs: [
        keeping(miner_vkh, assets.from_lovelace(8_000_000)),
        prepay_change(prepaid - 8_000_000 - 200_000),
      ],
    },
  )
}

test rejects_a_reclaim_by_anybody_else() fail {
  // Whoever receives the rewards takes the balance back, and nobody else —
  // including the endpoint, which may draw but never reclaim.
  reclaiming(
    Transaction {
      ..a_reclaim(),
      outputs: [keeping(thief_vkh, assets.from_lovelace(prepaid - 200_000))],
      extra_signatories: [thief_vkh],
    },
  )
}

test rejects_a_reclaim_the_endpoint_signs() fail {
  reclaiming(
    Transaction {
      ..a_reclaim(),
      outputs: [keeping(endpoint_vkh, assets.from_lovelace(prepaid - 200_000))],
      extra_signatories: [endpoint_vkh],
    },
  )
}

test rejects_a_reclaim_that_underpays_the_payout() fail {
  // What the balance gives up has to arrive. The fee comes out of what goes
  // home, but the rest cannot go anywhere else.
  reclaiming(
    Transaction {
      ..a_reclaim(),
      outputs: [
        keeping(miner_vkh, assets.from_lovelace(1_000_000)),
        keeping(thief_vkh, assets.from_lovelace(prepaid - 1_200_000)),
      ],
    },
  )
}

// ### A nominated authoriser
//
// `authoriser` split from `payout` on 2026-11-10. These are the three facts the
// split has to be worth: a nominated key can authorise, the payout credential
// alone no longer can, and what the authoriser may do is authorise rather than take.

test accepts_a_reclaim_the_nominated_authoriser_signs() {
  // The whole point of the split. Rewards go to an address whose key the miner
  // cannot export; a throwaway credential signs; the balance still goes to the
  // payout address. The fee comes out of what is being reclaimed, so that key
  // funds nothing here -- beyond the collateral any Plutus spend needs (PP2-16).
  reclaiming_as(
    VerificationKey(endpoint_vkh),
    Transaction {
      ..a_reclaim(),
      extra_signatories: [endpoint_vkh],
    },
  )
}

test rejects_a_reclaim_the_payout_credential_signs_when_an_authoriser_is_set() fail {
  // The other half of nominating somebody: the payout credential stops being
  // able to authorise on its own. A miner who nominates an authoriser and then
  // loses it has lost the balance, which is worth saying out loud — it is the
  // cost of the flexibility and the reason the tooling defaults `authoriser` to the
  // payout credential rather than making everyone choose.
  reclaiming_as(
    VerificationKey(endpoint_vkh),
    Transaction {
      ..a_reclaim(),
      extra_signatories: [miner_vkh],
    },
  )
}

test rejects_an_authoriser_taking_the_balance_for_themselves() fail {
  // The security property that makes a nominated authoriser safe to use at all:
  // consent and custody are different things. The authoriser authorises, and
  // Reclaim(2) still sends the balance to the payout address, so a key that
  // signs is never a key that holds anything.
  reclaiming_as(
    VerificationKey(endpoint_vkh),
    Transaction {
      ..a_reclaim(),
      outputs: [keeping(endpoint_vkh, assets.from_lovelace(prepaid - 200_000))],
      extra_signatories: [endpoint_vkh],
    },
  )
}

test rejects_a_reclaim_that_mints() fail {
  // A reclaim is not a block, so this rule can never be the one that lets a
  // reward through unpaid.
  reclaiming(
    Transaction {
      ..a_reclaim(),
      mint: assets.from_asset(what_policy, token_name, reward),
    },
  )
}

test rejects_two_prepay_inputs_on_reclaim() fail {
  reclaiming(
    Transaction {
      ..a_reclaim(),
      inputs: [prepay_input(prepay_ref, prepaid), prepay_input(second_prepay_ref, prepaid)],
    },
  )
}

// ## Audit: proofs and confirmations
//
// Everything below was written during the audit indexed in `design.md` §B, and
// each block is headed by the finding id it answers.
//
// **Read the names, because three of them mean the opposite of the rest.** A
// `demonstrates_` test **passes**, and what it proves is that the validator
// accepts a transaction somebody might expect it to refuse — each one is
// explained above it, and each is either fixed somewhere other than here or
// accepted by design. `rejects_` is the ordinary kind: it passes by failing.
// `accepts_` passes by succeeding, and `confirms_` establishes that an attack
// considered during the audit does not work.
//
// So `aiken check` reporting no errors does not mean no finding is live. It
// means every test agreed with what this file says about it.

/// A second prepay instance of the same agreement at a different price --
/// a different script hash, so a different address. The scenario the validator
/// itself invites: "when costs or prices change, new prepays are funded at a
/// new price", and the old address keeps honouring draws.
const second_prepay_hash = #"66666666666666666666666666666666666666666666666666666666"

/// An endpoint that is a contract rather than a key: `consented`'s `Script`
/// branch, which had no test before the audit.
const endpoint_script = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const payout_ref =
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000014",
    output_index: 0,
  }

const third_ref =
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000015",
    output_index: 0,
  }

fn script_spender() -> Credential {
  Script(endpoint_script)
}

fn endpoint_script_address() -> Address {
  from_script(endpoint_script)
}

/// A bare output at an address, no datum, ada only.
fn holding(who: Address, lovelace: Int) -> Output {
  Output {
    address: who,
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn input_at(reference: OutputReference, who: Address, lovelace: Int) -> Input {
  Input { output_reference: reference, output: holding(who, lovelace) }
}

/// A reward landing at an address under an arbitrary policy -- the same shape
/// as `pays`, but not necessarily WHAT's.
fn pays_under(
  policy: PolicyId,
  who: Address,
  amount: Int,
  lovelace: Int,
) -> Output {
  Output {
    address: who,
    value: assets.from_lovelace(lovelace)
      |> assets.add(policy, token_name, amount),
    datum: NoDatum,
    reference_script: None,
  }
}

// ### PP-01: Reclaim's conservation counts the authoriser's own money
//
// `Reclaim(2)` totals the lovelace of every output at the payout address and
// `Reclaim(3)` requires that total to cover what the balance gave up. Neither
// subtracts what the authoriser's *own* inputs put in. A reclaim that co-spends an
// ordinary UTxO at the payout address -- which is what any wallet does when it
// funds a fee, and what the reclaim tool's wallet is -- inflates the total, and
// the whole prepaid balance can then go to a third party.
//
// **Fixed by `Reclaim(2a)`**, which nets the authoriser's own inputs out of the
// total. The two tests below are the same transaction twice, differing only in
// where the balance goes, and the pair is the whole proof: the first must fail
// and the second must pass. A fix that broke the second would be refusing an
// ordinary wallet-funded reclaim.

test rejects_a_reclaim_that_pays_a_stranger_out_of_the_balance() fail {
  reclaiming(
    Transaction {
      ..a_reclaim(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        // The authoriser's own 100 ada, at the payout address.
        input_at(payout_ref, miner(), 100_000_000),
      ],
      outputs: [
        // Their own money coming back, which `to_payout` counts in full...
        keeping(miner_vkh, assets.from_lovelace(99_800_000)),
        // ...while the entire prepaid balance goes to somebody else.
        keeping(thief_vkh, assets.from_lovelace(prepaid)),
      ],
      fee: 200_000,
    },
  )
}

/// The honest twin of the test above, and the reason the fix is a fold rather
/// than a ban on inputs at the payout address: the same co-spent wallet UTxO,
/// with the balance actually reaching the payout address, still passes.
test accepts_a_wallet_funded_reclaim_that_pays_the_payout() {
  reclaiming(
    Transaction {
      ..a_reclaim(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        input_at(payout_ref, miner(), 100_000_000),
      ],
      outputs: [keeping(miner_vkh, assets.from_lovelace(119_800_000))],
      fee: 200_000,
    },
  )
}

// ### PP-02: nothing ties `what_policy` to a chain that exists
//
// `Submit(1)` infers "this is a block" from a positive mint under
// `what_policy`, and that inference is sound only for the real chain's policy
// id. An instance derived against any other policy -- a mistyped artifact, or
// an address an endpoint published -- is drainable by the named spender at
// `block_fee` a go, with no header, no work and no chain involved at all.
//
// This passes, and the transaction it accepts is not a block.

test demonstrates_a_wrong_chain_policy_drains_without_a_block() {
  let tx =
    Transaction {
      ..transaction.placeholder,
      inputs: [
        prepay_input(prepay_ref, prepaid),
        input_at(second_prepay_ref, from_verification_key(endpoint_vkh), 5_000_000),
      ],
      outputs: [
        // One token of the spender's own making, "paid" to the miner.
        pays_under(junk_policy, miner(), 1, 1_500_000),
        prepay_change(prepaid - price),
        keeping(endpoint_vkh, assets.from_lovelace(5_180_000)),
      ],
      mint: assets.from_asset(junk_policy, token_name, 1),
      fee: real_fee,
      extra_signatories: [endpoint_vkh],
    }
  prepay.spend(
    junk_policy,
    miner(),
    miner_credential(),
    spender(),
    price,
    None,
    Submit,
    prepay_ref,
    tx,
  )
}

// ### PP-03: a script spender's consent is its script's business
//
// `consented` treats a `Script` credential as having agreed if one of its own
// inputs is in the transaction. That is the script *running*, which is not the
// same as its operator choosing to submit this block: if the spender script
// can be spent by anybody, anybody can draw this miner's price and keep the
// margin. Nothing in the file says a script spender must be one whose spending
// is restricted to the endpoint.
//
// This passes, and the surplus goes to a stranger.

test demonstrates_a_permissive_script_endpoint_lets_anybody_keep_the_margin() {
  prepay.spend(
    what_policy,
    miner(),
    miner_credential(),
    script_spender(),
    price,
    None,
    Submit,
    prepay_ref,
    Transaction {
      ..a_block(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        tip_input(),
        // The spender script shows up, which is all `consented` asks.
        input_at(second_prepay_ref, endpoint_script_address(), 5_000_000),
      ],
      outputs: [
        pays(miner(), reward, reward_lovelace),
        prepay_change(prepaid - price),
        holding(endpoint_script_address(), 5_000_000),
        // The price, less the real cost, to somebody who is not the endpoint.
        keeping(thief_vkh, assets.from_lovelace(price - real_fee - reward_lovelace)),
      ],
      extra_signatories: [],
    },
  )
}

// ### Confirmations
//
// Attacks the audit considered and could not make work.

test confirms_a_second_instance_cannot_ride_the_same_block() fail {
  // One block, two prepay instances of the same miner at different prices --
  // the double-draw. Each instance's `Submit(0a)` counts one input at *its*
  // address, and `Submit(2)` is satisfied for both because the one WHAT output
  // pays the same miner. What refuses it is `Submit(1a)`: the other instance's
  // input is at neither the chain address, this address, nor the spender's
  // credential. The protection is the input allow-list, not the payee check.
  submitting(
    Transaction {
      ..a_block(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        input_at(second_prepay_ref, from_script(second_prepay_hash), prepaid),
        tip_input(),
      ],
      outputs: [
        pays(miner(), reward, reward_lovelace),
        prepay_change(prepaid - price),
        holding(from_script(second_prepay_hash), prepaid - price),
        keeping(endpoint_vkh, assets.from_lovelace(2 * price - real_fee - reward_lovelace)),
      ],
    },
  )
}

test confirms_two_miners_cannot_share_one_block() fail {
  // The V3-06 class: two prepay inputs at different addresses, one count of
  // one each. Refused for the same reason as above, before `Submit(2)`'s
  // uniqueness is reached.
  submitting(
    Transaction {
      ..a_block(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        input_at(second_prepay_ref, from_script(second_prepay_hash), prepaid),
        tip_input(),
      ],
      outputs: [
        pays(miner(), reward, reward_lovelace),
        prepay_change(prepaid - price),
        holding(from_script(second_prepay_hash), prepaid - price),
        keeping(endpoint_vkh, assets.from_lovelace(2 * price - real_fee - reward_lovelace)),
      ],
    },
  )
}

test confirms_a_huge_co_funding_input_does_not_enlarge_the_draw() fail {
  // The price is not a share of what the transaction carries. A hundred ada of
  // the endpoint's own money alongside buys no more of the balance.
  submitting(
    Transaction {
      ..a_block(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        tip_input(),
        input_at(second_prepay_ref, from_verification_key(endpoint_vkh), 100_000_000),
      ],
      outputs: [
        pays(miner(), reward, reward_lovelace),
        prepay_change(prepaid - price - 1),
        keeping(endpoint_vkh, assets.from_lovelace(100_000_000 + price + 1 - real_fee - reward_lovelace)),
      ],
    },
  )
}

test confirms_a_block_cannot_consume_what_the_miner_already_holds() fail {
  // `what.ak` lets a payout output absorb UTxOs already at the committed
  // address. `Submit(1a)` keeps that out of a prepay-funded block, which is
  // what makes `Submit(3)` a bare comparison against `minted`.
  submitting(
    Transaction {
      ..a_block(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        tip_input(),
        Input {
          output_reference: third_ref,
          output: pays(miner(), 1_000, reward_lovelace),
        },
      ],
      outputs: [
        pays(miner(), reward + 1_000, reward_lovelace * 2),
        prepay_change(prepaid - price),
        keeping(endpoint_vkh, assets.from_lovelace(price - real_fee - reward_lovelace)),
      ],
    },
  )
}

test confirms_a_burn_does_not_authorise_a_draw() fail {
  submitting(
    Transaction { ..a_block(), mint: assets.from_asset(what_policy, token_name, -1) },
  )
}

test confirms_minting_the_tip_token_does_not_authorise_a_draw() fail {
  // The one other thing this policy ever mints. `Submit(1)` pins the name, so
  // a genesis-shaped mint is not a block.
  submitting(
    Transaction { ..a_block(), mint: assets.from_asset(what_policy, "tip", 1) },
  )
}

test confirms_a_balance_is_reclaimable_past_the_final_halving() {
  // `what.ak` requires an empty mint once the reward is zero, so `Submit(1)`'s
  // `minted > 0` can never hold again and no prepay-funded block is possible.
  // Nothing closes on `Reclaim`: it never reads the mint except to require it
  // empty, which is exactly the post-halving condition.
  reclaiming(a_reclaim())
}

test confirms_a_zero_price_is_drawable_by_nobody() fail {
  // Not drawable by anybody: `Submit(5)` becomes `own_value - change <= 0`, so
  // the change has to carry the whole balance. One lovelace is already too
  // much, which `rejects_a_free_block_that_draws` shows; this shows the whole
  // balance is too.
  submitting_at(
    0,
    Transaction {
      ..a_block(),
      outputs: [
        pays(miner(), reward, reward_lovelace),
        keeping(endpoint_vkh, assets.from_lovelace(prepaid - real_fee - reward_lovelace)),
      ],
    },
  )
}

// ### Coverage the audit added
//
// Branches that had no test before it: `consented`'s `Script` arm in both
// directions, `sole_change`'s `_ -> fail` arm under both redeemers, and
// `Reclaim`'s own change rules.

test accepts_a_block_from_a_script_endpoint() {
  // A contract endpoint consents by spending one of its own inputs. No
  // signature anywhere in this transaction.
  prepay.spend(
    what_policy,
    miner(),
    miner_credential(),
    script_spender(),
    price,
    None,
    Submit,
    prepay_ref,
    Transaction {
      ..a_block(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        tip_input(),
        input_at(second_prepay_ref, endpoint_script_address(), 5_000_000),
      ],
      outputs: [
        pays(miner(), reward, reward_lovelace),
        prepay_change(prepaid - price),
        holding(endpoint_script_address(), 5_000_000 + price - real_fee - reward_lovelace),
      ],
      extra_signatories: [],
    },
  )
}

test rejects_a_block_a_script_endpoint_did_not_join() fail {
  // The same instance, and a block with no input at the spender's address. A
  // key signature is not consent for a script credential.
  prepay.spend(
    what_policy,
    miner(),
    miner_credential(),
    script_spender(),
    price,
    None,
    Submit,
    prepay_ref,
    a_block(),
  )
}

test rejects_a_script_endpoint_shown_only_as_a_payee() fail {
  // Paying the spender script is not the spender script showing up.
  prepay.spend(
    what_policy,
    miner(),
    miner_credential(),
    script_spender(),
    price,
    None,
    Submit,
    prepay_ref,
    Transaction {
      ..a_block(),
      outputs: [
        pays(miner(), reward, reward_lovelace),
        prepay_change(prepaid - price),
        holding(endpoint_script_address(), price - real_fee - reward_lovelace),
      ],
      extra_signatories: [],
    },
  )
}

test rejects_two_change_outputs() fail {
  // `sole_change` aborts rather than taking the first, so a builder's mistake
  // is a failed transaction and not a partial one.
  submitting(
    Transaction {
      ..a_block(),
      outputs: [
        pays(miner(), reward, reward_lovelace),
        prepay_change(prepaid - price - 1_000_000),
        prepay_change(1_000_000),
        keeping(endpoint_vkh, assets.from_lovelace(price - real_fee - reward_lovelace)),
      ],
    },
  )
}

test rejects_two_change_outputs_on_reclaim() fail {
  reclaiming(
    Transaction {
      ..a_reclaim(),
      outputs: [
        keeping(miner_vkh, assets.from_lovelace(8_000_000)),
        prepay_change(6_000_000),
        prepay_change(5_800_000),
      ],
    },
  )
}

test rejects_reclaim_change_with_a_datum() fail {
  // Same reason as on `Submit`: a datum raises the min-ada the remaining
  // balance has to clear.
  reclaiming(
    Transaction {
      ..a_reclaim(),
      outputs: [
        keeping(miner_vkh, assets.from_lovelace(8_000_000)),
        Output {
          address: prepay_address(),
          value: assets.from_lovelace(prepaid - 8_000_000 - 200_000),
          datum: InlineDatum(0),
          reference_script: None,
        },
      ],
    },
  )
}

test accepts_a_reclaim_that_abandons_junk() {
  // Junk is not required to reach the payout address. Insisting would let anybody
  // strand a balance with a token whose min-ada nobody will fund.
  reclaiming(
    Transaction {
      ..a_reclaim(),
      inputs: [
        Input {
          output_reference: prepay_ref,
          output: Output {
            address: prepay_address(),
            value: assets.from_lovelace(prepaid)
              |> assets.add(junk_policy, "dust", 1),
            datum: NoDatum,
            reference_script: None,
          },
        },
      ],
      outputs: [
        Output {
          address: miner(),
          value: assets.from_lovelace(prepaid - 200_000)
            |> assets.add(junk_policy, "dust", 1),
          datum: NoDatum,
          reference_script: None,
        },
      ],
    },
  )
}

test rejects_a_reclaim_that_only_pays_the_fee() fail {
  // The bound `own_value - change - fee <= to_payout` with nothing reaching the
  // authoriser at all: a fee allowance is not a licence to spend the balance on
  // one.
  reclaiming(
    Transaction {
      ..a_reclaim(),
      outputs: [keeping(thief_vkh, assets.from_lovelace(prepaid - 200_000))],
      fee: 200_000,
    },
  )
}

// ## Audit round two: `design.md` §B
//
// Run after `authoriser` split from `payout` and after the tiplink carried
// prepay across a process boundary, so the split deployment is what it was
// looking at. Same naming as the round-one block above: `demonstrates_` passes
// and accepts something you might expect refused, `rejects_` passes by
// failing, and `confirms_` establishes that an attack does not work.

// ### PP2-03: `Reclaim` has no input allow-list, so two instances double-count
//
// `Reclaim(2a)` nets out what the *payout address's* own inputs contributed,
// which is what closed PP-01. It does not net out another prepay instance's
// input, because that sits at neither the payout address nor this one — and
// `Reclaim`, unlike `Submit`, has no allow-list to keep it out of the
// transaction at all. So one output at the payout address satisfies the
// conservation bound of every instance spent alongside it, and a reclaim of
// two balances only has to bring one of them home.
//
// `block_fee`'s own docstring invites the situation: "when costs or prices
// change, new prepays are funded at a new price", and the old address keeps
// honouring draws. A miner with two prices has two instances with the same
// payout and the same authoriser.
//
// **Fixed 2026-11-12 by `Reclaim(1a)`**, an allow-list of this balance, the
// payout address and the authoriser's credential. A sibling instance matches
// none of the three, so the transaction below is refused before the arithmetic
// is reached, and this test is now a `fail` twin of itself.
//
// The fix has a price, and the audit did not notice it: two instances can no
// longer be reclaimed in **one** transaction at all, honestly or otherwise. See
// the test below, which used to pass and is now expected to fail. There is no
// way to allow the honest case and refuse this one, because the validator
// cannot recognise a sibling: an instance's address is its script hash, and
// this instance cannot compute a sibling's without knowing that sibling's
// `block_fee`. One reclaim per instance, one fee each, is the accepted cost.

test rejects_two_prepays_double_counting_one_output_to_the_payout() fail {
  reclaiming(
    Transaction {
      ..a_reclaim(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        // A second instance of the same agreement at another price: a different
        // script hash, so a different address, and nothing nets it out.
        input_at(second_prepay_ref, from_script(second_prepay_hash), prepaid),
      ],
      outputs: [
        // One balance comes home, and `to_payout` is counted in full by both...
        keeping(miner_vkh, assets.from_lovelace(prepaid)),
        // ...while the other goes to somebody else.
        keeping(thief_vkh, assets.from_lovelace(prepaid - 200_000)),
      ],
      fee: 200_000,
    },
  )
}

/// The cost of `Reclaim(1a)`, stated as a test rather than left as a surprise.
///
/// The same two instances with **both** balances arriving — nothing is stolen,
/// nothing is stranded, and it is still refused, because the allow-list cannot
/// tell a sibling prepay from a stranger's script. A miner holding two prices
/// reclaims them one transaction at a time.
///
/// This test passed before the fix. It is kept, inverted, because the audit's
/// suggested regression list said to keep it passing — which was not possible
/// alongside the allow-list it proposed in the same breath.
test rejects_two_prepays_reclaimed_in_one_transaction() fail {
  reclaiming(
    Transaction {
      ..a_reclaim(),
      inputs: [
        prepay_input(prepay_ref, prepaid),
        input_at(second_prepay_ref, from_script(second_prepay_hash), prepaid),
      ],
      outputs: [keeping(miner_vkh, assets.from_lovelace(2 * prepaid - 200_000))],
      fee: 200_000,
    },
  )
}

// ### PP2-04: an authoriser the miner does not control
//
// Before the split, `authoriser` *was* the payout address's payment credential, so
// "only the authoriser can reclaim — in particular the endpoint cannot" was
// structural: the endpoint holds no key for the address the rewards go to. Now
// `authoriser` is a free fifth parameter, and an address a miner was handed rather
// than derived encodes somebody else's choice of it.
//
// What such an authoriser can do is bounded — `Reclaim(2)` still pays the **payout**
// address, so they cannot take the balance. They can do two things:
//
//   1. force it home, ending the agreement whenever they like;
//   2. destroy it, by declaring the whole balance as the transaction fee.
//
// (2) is the trade `Reclaim(3)`'s comment accepts — "the fee cannot be
// redirected to an attacker, only wasted" — reached by a party other than the
// miner, which is not the case the comment was weighing.

test demonstrates_an_authoriser_that_is_the_spender_can_recall_the_balance() {
  // `authoriser` and `spender` are the same credential: the endpoint can both draw
  // on the balance and end the agreement.
  prepay.spend(
    what_policy,
    miner(),
    spender(),
    spender(),
    price,
    None,
    Reclaim,
    prepay_ref,
    Transaction { ..a_reclaim(), extra_signatories: [endpoint_vkh] },
  )
}

test rejects_an_authoriser_burning_the_whole_balance_as_fee() fail {
  // Nothing reaches the payout address and Reclaim(3) still holds, because the
  // fee is allowed out of the balance. A fee far above what Cardano would
  // charge is a legal transaction; the surplus is simply destroyed.
  //
  // **Refused since 2026-11-12** by Reclaim(4)'s ceiling. This test passed
  // before it, and is kept as its own `fail` twin.
  reclaiming_as(
    VerificationKey(endpoint_vkh),
    Transaction {
      ..a_reclaim(),
      outputs: [],
      fee: prepaid,
      extra_signatories: [endpoint_vkh],
    },
  )
}

/// The ceiling's own boundary, so the figure is pinned rather than assumed.
test accepts_a_fee_at_the_ceiling() {
  reclaiming(
    Transaction {
      ..a_reclaim(),
      outputs: [keeping(miner_vkh, assets.from_lovelace(prepaid - max_reclaim_fee))],
      fee: max_reclaim_fee,
    },
  )
}

test rejects_a_fee_one_lovelace_over_the_ceiling() fail {
  reclaiming(
    Transaction {
      ..a_reclaim(),
      outputs: [keeping(miner_vkh, assets.from_lovelace(prepaid - max_reclaim_fee - 1))],
      fee: max_reclaim_fee + 1,
    },
  )
}

/// The dusted case the fee allowance exists for, which the ceiling must not
/// close: a balance too small to stand as an output pays its own fee and
/// nothing comes home.
test accepts_a_dusted_prepay_paying_its_own_fee() {
  reclaiming(
    Transaction {
      ..a_reclaim(),
      inputs: [prepay_input(prepay_ref, 900_000)],
      outputs: [],
      fee: 900_000,
    },
  )
}

/// And the proving reclaim, which a "something must reach payout" rule would
/// have refused: everything but the fee goes back to the balance, so nothing
/// arrives and nothing is destroyed.
test accepts_a_proving_reclaim_that_takes_nothing() {
  reclaiming(
    Transaction {
      ..a_reclaim(),
      outputs: [prepay_change(prepaid - 300_000)],
      fee: 300_000,
    },
  )
}

// ### Confirmations
//
// The split's effect on claims 1, 2 and 3, and on the double-satisfaction
// argument that round one settled.

test confirms_the_authoriser_is_not_consulted_by_a_draw() {
  // `submit` never receives `authoriser`, so every Submit-side claim is exactly what
  // round one established. The authoriser here is a complete stranger and the block
  // is accepted unchanged, which is what says the split moved nothing on the
  // drawing side.
  prepay.spend(
    what_policy,
    miner(),
    VerificationKey(thief_vkh),
    spender(),
    price,
    None,
    Submit,
    prepay_ref,
    a_block(),
  )
}

test confirms_the_payout_still_decides_who_a_draw_may_pay() fail {
  // The double-satisfaction argument turned on `Submit(2)` comparing the
  // serialised *`payout` parameter* against the one WHAT output's address.
  // `payout` is untouched by the split, so a nominated authoriser does not loosen
  // it: a block paying somebody else is refused whatever the authoriser is.
  prepay.spend(
    what_policy,
    miner(),
    VerificationKey(endpoint_vkh),
    spender(),
    price,
    None,
    Submit,
    prepay_ref,
    Transaction {
      ..a_block(),
      outputs: [
        pays(thief(), reward, reward_lovelace),
        prepay_change(prepaid - price),
        keeping(endpoint_vkh, assets.from_lovelace(price - real_fee - reward_lovelace)),
      ],
    },
  )
}

test confirms_a_nominated_authoriser_cannot_draw_on_the_balance() fail {
  // The other direction of the split: being the authoriser is not being the
  // spender. An authoriser who signs a block transaction has consented to nothing
  // `Submit` asks about.
  prepay.spend(
    what_policy,
    miner(),
    VerificationKey(thief_vkh),
    spender(),
    price,
    None,
    Submit,
    prepay_ref,
    Transaction { ..a_block(), extra_signatories: [thief_vkh] },
  )
}
