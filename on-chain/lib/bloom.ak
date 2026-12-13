//// Bloom circle: shared types and the accounting the validators enforce.
////
//// A circle is one NFT and one datum. Lovelace at that UTxO is fully
//// determined by the datum (the obligations below) plus any donation that
//// arrived on top. Donations are preserved and paid to member 0 when the
//// circle ends, so a gift cannot brick the UTxO and cannot be redirected.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/primitive/bytearray
use cardano/address.{
  Address, Credential, Script, VerificationKey, from_script,
  from_verification_key,
}
use cardano/assets.{
  AssetName, Assets, PolicyId, ada_policy_id, flatten, lovelace_of, tokens,
}
use cardano/transaction.{NoDatum, Output, OutputReference, Transaction}

/// Lovelace that stays with the circle NFT so the UTxO remains spendable.
pub const anchor_lovelace = 2_000_000

/// A round pot must cover a vesting output on its own.
pub const min_pot = 5_000_000

/// Widest validity interval a state-changing transaction may have, in ms.
/// Also the furthest a payout's vest may start after the interval's lower bound.
pub const max_validity_width = 600_000

pub const min_members = 2

pub const max_members = 6

pub type CircleStatus {
  Funding
  Active
}

/// Immutable terms live beside the round counters. `paid` and
/// `collateral_posted` are bit masks: bit `i` belongs to `members[i]`.
pub type CircleDatum {
  members: List<Credential>,
  contribution: Int,
  collateral: Int,
  round_length: Int,
  vest_length: Int,
  reputation_policy: PolicyId,
  round: Int,
  paid: Int,
  collateral_posted: Int,
  round_end: Int,
  status: CircleStatus,
}

pub type CircleAction {
  Deposit { member: Int }
  Contribute { member: Int }
  Payout
  Default
  Refund
}

pub type NftAction {
  Mint { seed: OutputReference }
  Burn { name: AssetName }
}

/// 32-byte asset name bound to the seed UTxO, which can be spent only once.
pub fn circle_token_name(seed: OutputReference) -> AssetName {
  blake2b_256(
    bytearray.concat(
      seed.transaction_id,
      bytearray.from_int_big_endian(seed.output_index, 2),
    ),
  )
}

/// Asset name of a member's completion receipt. A leading tag keeps a key
/// hash from colliding with a script hash.
pub fn credential_name(credential: Credential) -> AssetName {
  when credential is {
    VerificationKey(hash) -> bytearray.concat(#"00", hash)
    Script(hash) -> bytearray.concat(#"01", hash)
  }
}

pub fn member_address(credential: Credential) -> Address {
  when credential is {
    VerificationKey(hash) -> from_verification_key(hash)
    Script(hash) -> from_script(hash)
  }
}

pub fn pow2(n: Int) -> Int {
  if n <= 0 {
    1
  } else {
    2 * pow2(n - 1)
  }
}

pub fn has_bit(mask: Int, index: Int) -> Bool {
  mask / pow2(index) % 2 == 1
}

pub fn with_bit(mask: Int, index: Int) -> Int {
  if has_bit(mask, index) {
    mask
  } else {
    mask + pow2(index)
  }
}

pub fn popcount(mask: Int, index: Int) -> Int {
  if index <= 0 {
    0
  } else {
    popcount(mask, index - 1) + if has_bit(mask, index - 1) {
      1
    } else {
      0
    }
  }
}

pub fn full_mask(n: Int) -> Int {
  pow2(n) - 1
}

fn all_distinct(members: List<Credential>) -> Bool {
  when members is {
    [] -> True
    [first, ..rest] ->
      list.all(rest, fn(other) { other != first }) && all_distinct(rest)
  }
}

/// Structural rules that hold in every live state.
pub fn params_ok(datum: CircleDatum) -> Bool {
  let n = list.length(datum.members)
  let limit = pow2(n)
  expect n >= min_members
  expect n <= max_members
  expect all_distinct(datum.members)
  expect datum.contribution > 0
  expect datum.collateral > 0
  expect datum.round_length > 0
  expect datum.vest_length > 0
  expect datum.contribution * n >= min_pot
  expect datum.paid >= 0
  expect datum.paid < limit
  expect datum.collateral_posted >= 0
  expect datum.collateral_posted < limit
  expect datum.round >= 0
  expect datum.round < n
  expect bytearray.length(datum.reputation_policy) == 28
  True
}

pub fn is_genesis(datum: CircleDatum) -> Bool {
  and {
    datum.status == Funding,
    datum.round == 0,
    datum.paid == 0,
    datum.collateral_posted == 0,
    datum.round_end == 0,
    params_ok(datum),
  }
}

pub fn is_funding(datum: CircleDatum) -> Bool {
  and {
    datum.status == Funding,
    datum.round == 0,
    datum.paid == 0,
    datum.round_end == 0,
    params_ok(datum),
  }
}

pub fn is_active(datum: CircleDatum) -> Bool {
  let n = list.length(datum.members)
  and {
    datum.status == Active,
    params_ok(datum),
    datum.collateral_posted == full_mask(n),
    datum.round_end > 0,
  }
}

pub fn same_terms(a: CircleDatum, b: CircleDatum) -> Bool {
  and {
    a.members == b.members,
    a.contribution == b.contribution,
    a.collateral == b.collateral,
    a.round_length == b.round_length,
    a.vest_length == b.vest_length,
    a.reputation_policy == b.reputation_policy,
  }
}

/// Lovelace the datum itself accounts for, before donations.
pub fn obligations(datum: CircleDatum) -> Int {
  let n = list.length(datum.members)
  anchor_lovelace + datum.collateral * popcount(datum.collateral_posted, n) + datum.contribution * popcount(
    datum.paid,
    n,
  )
}

/// The one non-ada asset, which is the circle NFT.
pub fn sole_nft(value: Assets) -> (PolicyId, AssetName) {
  let nfts = list.filter(
    flatten(value),
    fn(entry) {
      let (policy, _, qty) = entry
      policy != ada_policy_id && qty != 0
    },
  )
  expect [(policy, name, qty)] = nfts
  expect qty == 1
  (policy, name)
}

pub fn only_ada(value: Assets) -> Bool {
  list.all(
    flatten(value),
    fn(entry) {
      let (policy, _, _) = entry
      policy == ada_policy_id
    },
  )
}

pub fn holds_nft(
  value: Assets,
  policy: PolicyId,
  name: AssetName,
  lovelace: Int,
) -> Bool {
  and {
    lovelace_of(value) == lovelace,
    list.any(
      flatten(value),
      fn(entry) {
        let (p, n, qty) = entry
        p == policy && n == name && qty == 1
      },
    ),
    list.length(
      list.filter(
        flatten(value),
        fn(entry) {
          let (p, _, qty) = entry
          p != ada_policy_id && qty != 0
        },
      ),
    ) == 1,
  }
}

pub type TerminalKind {
  FundingRefund
  PauseRefund
  DefaultSettle
  FinalCollateral
}

/// How much member `index` is paid when a circle ends, plus `extra` donation
/// on a single recipient so the books balance.
pub fn terminal_amount(
  datum: CircleDatum,
  index: Int,
  extra: Int,
  kind: TerminalKind,
) -> Int {
  let n = list.length(datum.members)
  let paid_count = popcount(datum.paid, n)
  let posted = has_bit(datum.collateral_posted, index)
  when kind is {
    FundingRefund -> {
      let base = if posted {
        datum.collateral
      } else {
        0
      }
      if index == 0 {
        base + anchor_lovelace + extra
      } else {
        base
      }
    }
    PauseRefund -> {
      let contrib = if has_bit(datum.paid, index) {
        datum.contribution
      } else {
        0
      }
      let anchor = if index == 0 {
        anchor_lovelace + extra
      } else {
        0
      }
      datum.collateral + contrib + anchor
    }
    DefaultSettle ->
      if paid_count == 0 {
        if index == 0 {
          datum.collateral + anchor_lovelace + extra
        } else {
          datum.collateral
        }
      } else if !has_bit(datum.paid, index) {
        0
      } else {
        let slash = datum.collateral * ( n - paid_count )
        let share = slash / paid_count
        let dust = slash - share * paid_count
        let bonus = if index == dust_recipient(datum) {
          dust + anchor_lovelace + extra
        } else {
          0
        }
        datum.contribution + datum.collateral + share + bonus
      }
    FinalCollateral -> {
      // Collateral comes home. The round's pot is a separate vesting output.
      // The anchor and any donation go to the member who is being paid.
      let bonus = if index == datum.round {
        anchor_lovelace + extra
      } else {
        0
      }
      datum.collateral + bonus
    }
  }
}

fn dust_recipient(datum: CircleDatum) -> Int {
  if has_bit(datum.paid, datum.round) {
    datum.round
  } else {
    first_set(datum.paid, list.length(datum.members), 0)
  }
}

fn first_set(mask: Int, n: Int, index: Int) -> Int {
  if index >= n {
    0
  } else if has_bit(mask, index) {
    index
  } else {
    first_set(mask, n, index + 1)
  }
}

pub fn sum_terminal(datum: CircleDatum, extra: Int, kind: TerminalKind) -> Int {
  sum_from(datum, extra, kind, list.length(datum.members))
}

fn sum_from(
  datum: CircleDatum,
  extra: Int,
  kind: TerminalKind,
  index: Int,
) -> Int {
  if index <= 0 {
    0
  } else {
    terminal_amount(datum, index - 1, extra, kind) + sum_from(
      datum,
      extra,
      kind,
      index - 1,
    )
  }
}

/// Minted quantity of one asset. Absent is zero.
pub fn minted(tx: Transaction, policy: PolicyId, name: AssetName) -> Int {
  when dict.get(tokens(tx.mint, policy), name) is {
    Some(qty) -> qty
    None -> 0
  }
}

/// The receipt mint is exactly one token per member and nothing else.
pub fn receipt_mint_ok(
  tx: Transaction,
  policy: PolicyId,
  members: List<Credential>,
) -> Bool {
  let minted_tokens = tokens(tx.mint, policy)
  and {
    list.length(dict.to_pairs(minted_tokens)) == list.length(members),
    list.all(
      members,
      fn(member) { dict.get(minted_tokens, credential_name(member)) == Some(1) },
    ),
  }
}

pub fn pays_exact(outputs: List<Output>, address: Address, amount: Int) -> Bool {
  list.any(
    outputs,
    fn(output) {
      and {
        output.address == address,
        output.datum == NoDatum,
        output.reference_script == None,
        lovelace_of(output.value) == amount,
        only_ada(output.value),
      }
    },
  )
}

pub fn members_paid(
  outputs: List<Output>,
  datum: CircleDatum,
  extra: Int,
  kind: TerminalKind,
) -> Bool {
  members_paid_from(outputs, datum, extra, kind, 0, list.length(datum.members))
}

fn members_paid_from(
  outputs: List<Output>,
  datum: CircleDatum,
  extra: Int,
  kind: TerminalKind,
  index: Int,
  n: Int,
) -> Bool {
  if index >= n {
    True
  } else {
    let amount = terminal_amount(datum, index, extra, kind)
    let ok = if amount == 0 {
      True
    } else {
      expect Some(member) = list.at(datum.members, index)
      pays_exact(outputs, member_address(member), amount)
    }
    ok && members_paid_from(outputs, datum, extra, kind, index + 1, n)
  }
}
