//// Bloom circle validators.
////
//// `circle_nft` mints one token per seed UTxO and will only place it at this
//// project's circle script, in the genesis datum. `circle` is the only way
//// that UTxO then moves. `bloom_receipt` mints one completion receipt per
//// member, and only in the transaction that pays the last round.

use aiken/collection/dict
use aiken/collection/list
use aiken/interval.{Finite, between, is_entirely_after, is_entirely_before}
use bloom.{
  Active, Burn, CircleAction, CircleDatum, Contribute, Default, DefaultSettle,
  Deposit, FinalCollateral, Funding, FundingRefund, Mint, NftAction, PauseRefund,
  Payout, Refund, anchor_lovelace, circle_token_name, credential_name, full_mask,
  has_bit, holds_nft, is_active, is_funding, is_genesis, max_validity_width,
  member_address, members_paid, minted, obligations, only_ada, params_ok,
  receipt_mint_ok, same_terms, sole_nft, sum_terminal, terminal_amount, with_bit,
}
use cardano/address.{Address, Credential, Script, VerificationKey, from_script}
use cardano/assets.{
  Assets, PolicyId, ada_asset_name, ada_policy_id, add, flatten, from_asset,
  from_lovelace, lovelace_of, quantity_of, tokens,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/authorization
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use helpers.{
  mock_input, mock_output_reference, test_settings_policy,
  test_settings_token_name, with_settings,
}
use protocol_settings

/// Mint and burn the circle NFT. Parameterised by the circle script hash and
/// the receipt policy that genesis datums must name, so a circle cannot point
/// its completion receipts at an attacker-chosen policy.
validator circle_nft(
  circle_script_hash: ByteArray,
  reputation_policy: PolicyId,
) {
  mint(redeemer: NftAction, policy_id: PolicyId, tx: Transaction) {
    when redeemer is {
      Mint { seed } -> {
        expect Some(_) = find_input(tx.inputs, seed)
        let name = circle_token_name(seed)
        expect minted(tx, policy_id, name) == 1
        // No other asset of this policy moves in the same transaction.
        expect only_this_asset(tx, policy_id, name)
        let output = expect_single_holder(tx.outputs, policy_id, name)
        and {
          output.address == from_script(circle_script_hash),
          output.reference_script == None,
          only_ada_besides(output, policy_id, name),
          lovelace_of(output.value) == anchor_lovelace,
          genesis_datum(output, reputation_policy),
        }
      }
      Burn { name } ->
        minted(tx, policy_id, name) == -1 && only_this_asset(
          tx,
          policy_id,
          name,
        )
    }
  }

  else(_) {
    fail
  }
}

/// The circle state machine. Parameters are the Settings NFT it reads and the
/// vesting script a round pot must be locked at.
validator circle(
  settings_policy: PolicyId,
  settings_token_name: ByteArray,
  vesting_hash: ByteArray,
) {
  spend(
    datum_opt: Option<CircleDatum>,
    redeemer: CircleAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum_opt
    expect params_ok(datum)
    expect Some(own) = find_input(tx.inputs, own_ref)
    let (nft_policy, nft_name) = sole_nft(own.output.value)
    let extra = lovelace_of(own.output.value) - obligations(datum)
    expect extra >= 0
    expect
      holds_nft(
        own.output.value,
        nft_policy,
        nft_name,
        obligations(datum) + extra,
      )
    expect own.output.reference_script == None

    let settings = protocol_settings.read(
      tx,
      settings_policy,
      settings_token_name,
    )
    let paused = settings.pause_protocol

    when redeemer is {
      Deposit { member } ->
        !paused && deposit(
          datum,
          member,
          extra,
          nft_policy,
          nft_name,
          own.output,
          tx,
        )
      Contribute { member } ->
        !paused && contribute(
          datum,
          member,
          extra,
          nft_policy,
          nft_name,
          own.output,
          tx,
        )
      Payout ->
        payout(datum, extra, vesting_hash, nft_policy, nft_name, own.output, tx)
      Default -> settle_default(datum, extra, nft_policy, nft_name, tx)
      Refund -> refund(datum, extra, paused, nft_policy, nft_name, tx)
    }
  }

  else(_) {
    fail
  }
}

pub type ReceiptMint {
  Issue
}

/// One receipt per member, minted only while the final-round circle input is
/// spent and its NFT is burned. Parameterised by the circle script hash.
validator bloom_receipt(circle_script_hash: ByteArray) {
  mint(_redeemer: ReceiptMint, policy_id: PolicyId, tx: Transaction) {
    let at_circle = list.filter(
      tx.inputs,
      fn(input) {
        input.output.address.payment_credential == Script(circle_script_hash)
      },
    )
    expect [input] = at_circle
    expect InlineDatum(raw) = input.output.datum
    expect datum: CircleDatum = raw
    let n = list.length(datum.members)
    expect is_active(datum)
    expect datum.round == n - 1
    expect datum.paid == full_mask(n)
    let (nft_policy, nft_name) = sole_nft(input.output.value)
    expect minted(tx, nft_policy, nft_name) == -1
    receipt_mint_ok(tx, policy_id, datum.members)
  }

  else(_) {
    fail
  }
}

fn only_this_asset(tx: Transaction, policy: PolicyId, name: ByteArray) -> Bool {
  // `minted` already checked the quantity. Here, no sibling asset names.
  let pairs = tokens(tx.mint, policy) |> dict.to_pairs()
  expect [Pair(asset_name, _)] = pairs
  asset_name == name
}

fn only_ada_besides(output: Output, policy: PolicyId, name: ByteArray) -> Bool {
  quantity_of(output.value, policy, name) == 1 && list.all(
    flatten(output.value),
    fn(entry) {
      let (p, n, _) = entry
      p == ada_policy_id || p == policy && n == name
    },
  )
}

fn expect_single_holder(
  outputs: List<Output>,
  policy: PolicyId,
  name: ByteArray,
) -> Output {
  let holders = list.filter(
    outputs,
    fn(output) { quantity_of(output.value, policy, name) > 0 },
  )
  expect [output] = holders
  expect quantity_of(output.value, policy, name) == 1
  output
}

fn no_holder(outputs: List<Output>, policy: PolicyId, name: ByteArray) -> Bool {
  list.all(outputs, fn(output) { quantity_of(output.value, policy, name) == 0 })
}

fn genesis_datum(output: Output, reputation_policy: PolicyId) -> Bool {
  expect InlineDatum(raw) = output.datum
  expect datum: CircleDatum = raw
  is_genesis(datum) && datum.reputation_policy == reputation_policy
}

fn bounds(tx: Transaction) -> (Int, Int) {
  expect Finite(lo) = tx.validity_range.lower_bound.bound_type
  expect Finite(hi) = tx.validity_range.upper_bound.bound_type
  expect tx.validity_range.lower_bound.is_inclusive
  expect hi > lo && hi - lo <= max_validity_width
  (lo, hi)
}

fn authorized(tx: Transaction, member: Credential) -> Bool {
  authorization.is_authorized(member, tx.extra_signatories, tx.withdrawals)
}

fn member_of(datum: CircleDatum, index: Int) -> Credential {
  expect index >= 0 && index < list.length(datum.members)
  expect Some(member) = list.at(datum.members, index)
  member
}

fn deposit(
  datum: CircleDatum,
  index: Int,
  extra: Int,
  nft_policy: PolicyId,
  nft_name: ByteArray,
  own: Output,
  tx: Transaction,
) -> Bool {
  expect is_funding(datum)
  expect !has_bit(datum.collateral_posted, index)
  expect minted(tx, nft_policy, nft_name) == 0
  let member = member_of(datum, index)
  expect authorized(tx, member)
  let posted = with_bit(datum.collateral_posted, index)
  let n = list.length(datum.members)
  let opens = posted == full_mask(n)
  let (_lo, hi) = if opens {
    bounds(tx)
  } else {
    (0, 0)
  }
  let next = CircleDatum {
    ..datum,
    collateral_posted: posted,
    status: if opens {
      Active
    } else {
      Funding
    },
    round_end: if opens {
      hi + datum.round_length
    } else {
      0
    },
  }
  // The opening transaction's upper bound is a slot boundary at or before the
  // time the builder asked for, so the stored deadline may sit up to one
  // validity window later than `hi + round_length`.
  continuing(
    tx,
    own,
    next,
    obligations(next) + extra,
    nft_policy,
    nft_name,
    opens,
  )
}

fn contribute(
  datum: CircleDatum,
  index: Int,
  extra: Int,
  nft_policy: PolicyId,
  nft_name: ByteArray,
  own: Output,
  tx: Transaction,
) -> Bool {
  expect is_active(datum)
  expect is_entirely_before(tx.validity_range, datum.round_end)
  expect !has_bit(datum.paid, index)
  expect minted(tx, nft_policy, nft_name) == 0
  let member = member_of(datum, index)
  expect authorized(tx, member)
  let next = CircleDatum { ..datum, paid: with_bit(datum.paid, index) }
  continuing(
    tx,
    own,
    next,
    obligations(next) + extra,
    nft_policy,
    nft_name,
    False,
  )
}

fn payout(
  datum: CircleDatum,
  extra: Int,
  vesting_hash: ByteArray,
  nft_policy: PolicyId,
  nft_name: ByteArray,
  own: Output,
  tx: Transaction,
) -> Bool {
  expect is_active(datum)
  let n = list.length(datum.members)
  expect datum.paid == full_mask(n)
  let (lo, hi) = bounds(tx)
  let pot = datum.contribution * n
  let recipient = member_of(datum, datum.round)
  expect
    vesting_output(
      tx.outputs,
      vesting_hash,
      pot,
      recipient,
      datum.vest_length,
      lo,
    )
  if datum.round + 1 == n {
    expect minted(tx, nft_policy, nft_name) == -1
    expect no_holder(tx.outputs, nft_policy, nft_name)
    expect receipt_mint_ok(tx, datum.reputation_policy, datum.members)
    // Collateral (and the anchor) goes to members. The pot is the vesting output.
    expect
      sum_terminal(datum, extra, FinalCollateral) + pot == lovelace_of(
        own.value,
      )
    members_paid(tx.outputs, datum, extra, FinalCollateral)
  } else {
    expect minted(tx, nft_policy, nft_name) == 0
    let next = CircleDatum {
      ..datum,
      round: datum.round + 1,
      paid: 0,
      round_end: hi + datum.round_length,
    }
    expect same_terms(datum, next)
    continuing(
      tx,
      own,
      next,
      obligations(next) + extra,
      nft_policy,
      nft_name,
      True,
    )
  }
}

fn settle_default(
  datum: CircleDatum,
  extra: Int,
  nft_policy: PolicyId,
  nft_name: ByteArray,
  tx: Transaction,
) -> Bool {
  expect is_active(datum)
  expect is_entirely_after(tx.validity_range, datum.round_end)
  let n = list.length(datum.members)
  expect datum.paid != full_mask(n)
  expect minted(tx, nft_policy, nft_name) == -1
  expect no_holder(tx.outputs, nft_policy, nft_name)
  expect sum_terminal(datum, extra, DefaultSettle) == obligations(datum) + extra
  members_paid(tx.outputs, datum, extra, DefaultSettle)
}

fn refund(
  datum: CircleDatum,
  extra: Int,
  paused: Bool,
  nft_policy: PolicyId,
  nft_name: ByteArray,
  tx: Transaction,
) -> Bool {
  expect minted(tx, nft_policy, nft_name) == -1
  expect no_holder(tx.outputs, nft_policy, nft_name)
  if is_funding(datum) {
    expect
      sum_terminal(datum, extra, FundingRefund) == obligations(datum) + extra
    members_paid(tx.outputs, datum, extra, FundingRefund)
  } else {
    expect paused && is_active(datum)
    expect sum_terminal(datum, extra, PauseRefund) == obligations(datum) + extra
    members_paid(tx.outputs, datum, extra, PauseRefund)
  }
}

fn continuing(
  tx: Transaction,
  own: Output,
  next: CircleDatum,
  lovelace: Int,
  nft_policy: PolicyId,
  nft_name: ByteArray,
  flexible_deadline: Bool,
) -> Bool {
  let output = expect_single_holder(tx.outputs, nft_policy, nft_name)
  expect output.address == own.address
  expect output.reference_script == None
  expect InlineDatum(raw) = output.datum
  expect decoded: CircleDatum = raw
  let deadline_ok = if flexible_deadline {
    decoded.round_end >= next.round_end && decoded.round_end <= next.round_end + max_validity_width
  } else {
    decoded.round_end == next.round_end
  }
  let normalized = CircleDatum { ..decoded, round_end: next.round_end }
  expect normalized == next && deadline_ok
  holds_nft(output.value, nft_policy, nft_name, lovelace)
}

fn vesting_output(
  outputs: List<Output>,
  vesting_hash: ByteArray,
  pot: Int,
  beneficiary: Credential,
  vest_length: Int,
  earliest: Int,
) -> Bool {
  let address = from_script(vesting_hash)
  expect Some(output) = list.find(
    outputs,
    fn(output) { output.address == address && lovelace_of(output.value) == pot },
  )
  expect output.reference_script == None
  expect only_ada(output.value)
  expect InlineDatum(raw) = output.datum
  expect vesting: VestingDatum = raw
  and {
    vesting.beneficiary == beneficiary,
    vesting.locker == beneficiary,
    vesting.start_time >= earliest,
    vesting.start_time <= earliest + max_validity_width,
    vesting.end_time == vesting.start_time + vest_length,
    vesting.recovery_time == vesting.end_time + 1,
    vesting.vesting == [
      VestedAsset { policy: ada_policy_id, name: ada_asset_name, total: pot },
    ],
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const vesting_hash = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const circle_hash = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const receipt_policy =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const alice = #"11111111111111111111111111111111111111111111111111111111"

const bob = #"22222222222222222222222222222222222222222222222222222222"

const nft_policy = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const nft_name = #"abcd"

fn key(hash: ByteArray) -> Credential {
  VerificationKey(hash)
}

fn sample_members() -> List<Credential> {
  [key(alice), key(bob)]
}

fn genesis() -> CircleDatum {
  CircleDatum {
    members: sample_members(),
    contribution: 3_000_000,
    collateral: 5_000_000,
    round_length: 600_000,
    vest_length: 86_400_000,
    reputation_policy: receipt_policy,
    round: 0,
    paid: 0,
    collateral_posted: 0,
    round_end: 0,
    status: Funding,
  }
}

fn circle_address() -> Address {
  from_script(circle_hash)
}

fn own_ref() -> OutputReference {
  mock_output_reference(0)
}

fn value_of(lovelace: Int) -> Assets {
  from_lovelace(lovelace) |> add(nft_policy, nft_name, 1)
}

fn script_output(datum: CircleDatum, lovelace: Int) -> Output {
  Output {
    address: circle_address(),
    value: value_of(lovelace),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn ada_output(address: Address, lovelace: Int) -> Output {
  Output {
    address,
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn spend_tx(
  input_datum: CircleDatum,
  outputs: List<Output>,
  signers: List<ByteArray>,
  lower: Int,
  upper: Int,
  pause: Bool,
) -> Transaction {
  let own = own_ref()
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: own,
        output: script_output(input_datum, obligations(input_datum)),
      },
    ],
    outputs,
    extra_signatories: signers,
    validity_range: between(lower, upper),
  }
    |> with_settings(pause)
}

fn run(datum: CircleDatum, action: CircleAction, tx: Transaction) -> Bool {
  circle.spend(
    test_settings_policy,
    test_settings_token_name,
    vesting_hash,
    Some(datum),
    action,
    own_ref(),
    tx,
  )
}

test genesis_is_well_formed() {
  is_genesis(genesis())
}

test deposit_posts_collateral() {
  let datum = genesis()
  let next = CircleDatum { ..datum, collateral_posted: with_bit(0, 0) }
  let tx = spend_tx(
    datum,
    [script_output(next, obligations(next))],
    [alice],
    1_000_000,
    1_120_000,
    False,
  )
  run(datum, Deposit { member: 0 }, tx)
}

test deposit_by_stranger_fails() fail {
  let datum = genesis()
  let next = CircleDatum { ..datum, collateral_posted: with_bit(0, 0) }
  let tx = spend_tx(
    datum,
    [script_output(next, obligations(next))],
    [bob],
    1_000_000,
    1_120_000,
    False,
  )
  run(datum, Deposit { member: 0 }, tx)
}

test deposit_while_paused_fails() fail {
  let datum = genesis()
  let next = CircleDatum { ..datum, collateral_posted: with_bit(0, 0) }
  let tx = spend_tx(
    datum,
    [script_output(next, obligations(next))],
    [alice],
    1_000_000,
    1_120_000,
    True,
  )
  run(datum, Deposit { member: 0 }, tx)
}

test second_deposit_opens_the_round() {
  let started = CircleDatum { ..genesis(), collateral_posted: with_bit(0, 0) }
  let hi = 5_120_000
  let next = CircleDatum {
    ..started,
    collateral_posted: full_mask(2),
    status: Active,
    round_end: hi + started.round_length,
  }
  let tx = spend_tx(
    started,
    [script_output(next, obligations(next))],
    [bob],
    5_000_000,
    hi,
    False,
  )
  run(started, Deposit { member: 1 }, tx)
}

fn active_open() -> CircleDatum {
  CircleDatum {
    ..genesis(),
    collateral_posted: full_mask(2),
    status: Active,
    round_end: 9_000_000,
  }
}

test contribute_adds_to_the_pot() {
  let datum = active_open()
  let next = CircleDatum { ..datum, paid: with_bit(0, 0) }
  let tx = spend_tx(
    datum,
    [script_output(next, obligations(next))],
    [alice],
    1_000_000,
    1_120_000,
    False,
  )
  run(datum, Contribute { member: 0 }, tx)
}

test contribute_after_the_deadline_fails() fail {
  let datum = active_open()
  let next = CircleDatum { ..datum, paid: with_bit(0, 0) }
  // Upper bound is past round_end, so the transaction could land late.
  let tx = spend_tx(
    datum,
    [script_output(next, obligations(next))],
    [alice],
    8_000_000,
    datum.round_end + 10_000,
    False,
  )
  run(datum, Contribute { member: 0 }, tx)
}

test contribute_twice_fails() fail {
  let datum = CircleDatum { ..active_open(), paid: with_bit(0, 0) }
  let next = CircleDatum { ..datum, paid: with_bit(datum.paid, 0) }
  let tx = spend_tx(
    datum,
    [script_output(next, obligations(datum) + datum.contribution)],
    [alice],
    1_000_000,
    1_120_000,
    False,
  )
  run(datum, Contribute { member: 0 }, tx)
}

fn both_paid(round: Int) -> CircleDatum {
  CircleDatum { ..active_open(), round, paid: full_mask(2) }
}

fn vest_for(
  pot: Int,
  start: Int,
  beneficiary: Credential,
  vest_length: Int,
) -> Output {
  Output {
    address: from_script(vesting_hash),
    value: from_lovelace(pot),
    datum: InlineDatum(
      VestingDatum {
        beneficiary,
        locker: beneficiary,
        vesting: [
          VestedAsset {
            policy: ada_policy_id,
            name: ada_asset_name,
            total: pot,
          },
        ],
        start_time: start,
        end_time: start + vest_length,
        recovery_time: start + vest_length + 1,
      },
    ),
    reference_script: None,
  }
}

test payout_advances_to_the_next_round() {
  // Round 0 of a 2-member circle is not the last round.
  let datum = both_paid(0)
  let hi = 2_120_000
  let next = CircleDatum {
    ..datum,
    round: 1,
    paid: 0,
    round_end: hi + datum.round_length,
  }
  let pot = datum.contribution * 2
  let tx = spend_tx(
    datum,
    [
      script_output(next, obligations(next)),
      vest_for(pot, 2_000_000, key(alice), datum.vest_length),
    ],
    [],
    2_000_000,
    hi,
    False,
  )
  run(datum, Payout, tx)
}

test final_payout_returns_collateral_and_mints_receipts() {
  // Bob is last in the payout order, so round 1 closes the circle.
  let datum = both_paid(1)
  let pot = datum.contribution * 2
  let tx = spend_tx(
    datum,
    [
      vest_for(pot, 2_000_000, key(bob), datum.vest_length),
      ada_output(member_address(key(alice)), datum.collateral),
      ada_output(member_address(key(bob)), datum.collateral + anchor_lovelace),
    ],
    [],
    2_000_000,
    2_120_000,
    False,
  )
    |> with_receipt_mint()
  run(datum, Payout, tx)
}

fn with_receipt_mint(tx: Transaction) -> Transaction {
  let name_a = credential_name(key(alice))
  let name_b = credential_name(key(bob))
  Transaction {
    ..tx,
    mint: from_asset(nft_policy, nft_name, -1)
      |> add(receipt_policy, name_a, 1)
      |> add(receipt_policy, name_b, 1),
  }
}

test payout_to_the_wrong_person_fails() fail {
  let datum = both_paid(1)
  let pot = datum.contribution * 2
  let wrong = Output {
    ..vest_for(pot, 2_000_000, key(bob), datum.vest_length),
    datum: InlineDatum(
      VestingDatum {
        beneficiary: key(alice),
        locker: key(alice),
        vesting: [
          VestedAsset {
            policy: ada_policy_id,
            name: ada_asset_name,
            total: pot,
          },
        ],
        start_time: 2_000_000,
        end_time: 2_000_000 + datum.vest_length,
        recovery_time: 2_000_000 + datum.vest_length + 1,
      },
    ),
  }
  let tx = spend_tx(
    datum,
    [
      wrong,
      ada_output(member_address(key(alice)), datum.collateral),
      ada_output(member_address(key(bob)), datum.collateral + anchor_lovelace),
    ],
    [],
    2_000_000,
    2_120_000,
    False,
  )
    |> with_receipt_mint()
  run(datum, Payout, tx)
}

test payout_before_everyone_pays_fails() fail {
  let datum = CircleDatum { ..active_open(), paid: with_bit(0, 0) }
  let next = CircleDatum { ..datum, round: 1, paid: 0 }
  let tx = spend_tx(
    datum,
    [script_output(next, obligations(datum))],
    [],
    1_000_000,
    1_120_000,
    False,
  )
  run(datum, Payout, tx)
}

test default_slashes_the_member_who_missed() {
  // Alice paid, Bob did not. Bob's collateral is added to Alice's refund.
  let datum = CircleDatum { ..active_open(), paid: with_bit(0, 0) }
  let alice_due = terminal_amount(datum, 0, 0, DefaultSettle)
  let tx = spend_tx(
    datum,
    [ada_output(member_address(key(alice)), alice_due)],
    [],
    datum.round_end + 1,
    datum.round_end + 120_000,
    False,
  )
    |> burn_nft()
  expect
    alice_due == datum.contribution + datum.collateral * 2 + anchor_lovelace
  expect terminal_amount(datum, 1, 0, DefaultSettle) == 0
  run(datum, Default, tx)
}

test default_before_the_deadline_fails() fail {
  let datum = CircleDatum { ..active_open(), paid: with_bit(0, 0) }
  let alice_due = terminal_amount(datum, 0, 0, DefaultSettle)
  let tx = spend_tx(
    datum,
    [ada_output(member_address(key(alice)), alice_due)],
    [],
    1_000_000,
    1_120_000,
    False,
  )
    |> burn_nft()
  run(datum, Default, tx)
}

fn burn_nft(tx: Transaction) -> Transaction {
  Transaction { ..tx, mint: from_asset(nft_policy, nft_name, -1) }
}

test refund_during_funding_returns_collateral() {
  let datum = CircleDatum { ..genesis(), collateral_posted: with_bit(0, 0) }
  let due = terminal_amount(datum, 0, 0, FundingRefund)
  let tx = spend_tx(
    datum,
    [ada_output(member_address(key(alice)), due)],
    [],
    1_000_000,
    1_120_000,
    False,
  )
    |> burn_nft()
  expect due == datum.collateral + anchor_lovelace
  run(datum, Refund, tx)
}

test refund_of_a_live_round_fails_until_pause() fail {
  let datum = active_open()
  let tx = spend_tx(datum, [], [], 1_000_000, 1_120_000, False) |> burn_nft()
  run(datum, Refund, tx)
}

test paused_round_refunds_everyone() {
  let datum = CircleDatum { ..active_open(), paid: with_bit(0, 0) }
  let tx = spend_tx(
    datum,
    [
      ada_output(
        member_address(key(alice)),
        terminal_amount(datum, 0, 0, PauseRefund),
      ),
      ada_output(
        member_address(key(bob)),
        terminal_amount(datum, 1, 0, PauseRefund),
      ),
    ],
    [],
    1_000_000,
    1_120_000,
    True,
  )
    |> burn_nft()
  run(datum, Refund, tx)
}

test short_continuation_fails() fail {
  let datum = genesis()
  let next = CircleDatum { ..datum, collateral_posted: with_bit(0, 0) }
  let tx = spend_tx(
    datum,
    [script_output(next, obligations(next) - 1)],
    [alice],
    1_000_000,
    1_120_000,
    False,
  )
  run(datum, Deposit { member: 0 }, tx)
}

test books_balance_on_default() {
  let datum = CircleDatum { ..active_open(), paid: with_bit(0, 0) }
  sum_terminal(datum, 7, DefaultSettle) == obligations(datum) + 7
}

test mint_locks_genesis_at_the_circle_script() {
  let seed = mock_output_reference(3)
  let name = circle_token_name(seed)
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_input(seed)],
    mint: from_asset(nft_policy, name, 1),
    outputs: [
      Output {
        address: circle_address(),
        value: from_lovelace(anchor_lovelace) |> add(nft_policy, name, 1),
        datum: InlineDatum(genesis()),
        reference_script: None,
      },
    ],
  }
  circle_nft.mint(circle_hash, receipt_policy, Mint { seed }, nft_policy, tx)
}

test mint_without_the_seed_fails() fail {
  let seed = mock_output_reference(3)
  let name = circle_token_name(seed)
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_input(mock_output_reference(4))],
    mint: from_asset(nft_policy, name, 1),
    outputs: [
      Output {
        address: circle_address(),
        value: from_lovelace(anchor_lovelace) |> add(nft_policy, name, 1),
        datum: InlineDatum(genesis()),
        reference_script: None,
      },
    ],
  }
  circle_nft.mint(circle_hash, receipt_policy, Mint { seed }, nft_policy, tx)
}

test receipt_requires_the_final_circle() {
  let datum = both_paid(1)
  let name_a = credential_name(key(alice))
  let name_b = credential_name(key(bob))
  let tx = Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: own_ref(),
        output: script_output(datum, obligations(datum)),
      },
    ],
    mint: from_asset(nft_policy, nft_name, -1)
      |> add(receipt_policy, name_a, 1)
      |> add(receipt_policy, name_b, 1),
  }
  bloom_receipt.mint(circle_hash, Issue, receipt_policy, tx)
}

test receipt_rejects_a_partial_round() fail {
  let datum = CircleDatum { ..active_open(), paid: with_bit(0, 0) }
  let tx = Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: own_ref(),
        output: script_output(datum, obligations(datum)),
      },
    ],
    mint: from_asset(nft_policy, nft_name, -1)
      |> add(receipt_policy, credential_name(key(alice)), 1),
  }
  bloom_receipt.mint(circle_hash, Issue, receipt_policy, tx)
}
