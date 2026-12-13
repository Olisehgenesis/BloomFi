# Bloom circle

A Bloom circle is a rotating savings agreement. A fixed list of members
posts collateral, contributes a set amount each round, and receives the pot
once, in the order they were listed. The pot is locked in the ContractsLibrary
linear vesting script for a period the circle chose, so a payout cannot be
spent the moment it arrives.

## State

One NFT identifies the circle. It is minted by spending a seed UTxO, and the
minting policy places it only at the circle script, with this datum:

| Field | Rule |
| --- | --- |
| `members` | 2 to 6 distinct credentials, in payout order. A key signs; a script credential must withdraw from its own stake address in the same transaction (the ContractsLibrary authorisation check). |
| `contribution`, `collateral` | Positive lovelace amounts. `contribution × members` is at least 5 ADA, so the vesting output can stand on its own. |
| `round_length`, `vest_length` | Positive durations in POSIX milliseconds. |
| `reputation_policy` | The receipt policy named by the minting policy. Preserved forever. |
| `round`, `paid`, `collateral_posted` | Round index and two bit masks. Bit `i` belongs to `members[i]`. |
| `round_end` | Zero while members are still posting collateral. |
| `status` | `Funding` or `Active`. |

Lovelace held with the NFT equals the obligations of that datum, plus any
extra that was donated on top. Obligations are 2 ADA of anchor, plus
`collateral` for every posted member, plus `contribution` for every member
who has paid the current round. The extra is preserved. It is paid to member
0 when the circle ends.

## Actions

**Deposit.** A member who has not posted collateral signs and adds exactly
`collateral`. When the last member posts, the circle becomes `Active` and
`round_end` is at least the transaction's validity upper bound plus
`round_length`, and at most ten minutes later than that. The extra room
exists because a wallet names a POSIX `until`, and the script sees the slot
bound at or before it.
The validity interval must be finite, inclusive at the start, and at most 10
minutes wide.

**Contribute.** An active member who has not paid this round signs and adds
exactly `contribution`. The whole validity interval must fall before
`round_end`, so the transaction cannot be included late.

**Payout.** Anyone may submit this once every member has paid. The pot
(`contribution × members`) is locked at the vesting script. The beneficiary
and the locker are the member whose turn it is. The vest starts inside the
transaction's validity window and lasts exactly `vest_length`; recovery is 1
millisecond later, so the locker cannot take the funds early. On a middle
round the NFT stays, the paid mask clears, and the next deadline is this
transaction's upper bound plus `round_length`. On the last round the NFT is
burned, every member is paid their collateral back, and one receipt token is
minted per member under `reputation_policy`.

**Default.** Anyone may submit this once the validity interval is entirely
after `round_end` and someone has not paid. Members who paid receive their
contribution, their collateral, and an equal share of the collateral posted
by members who did not pay. The remainder of that division, the anchor, and
any donation go to the member who was due the pot if they paid, otherwise to
the lowest-index member who paid. If nobody paid, collateral is returned
without a penalty. The NFT is burned.

**Refund.** During funding, anyone may burn the NFT and return posted
collateral. The anchor goes to member 0, who put it up. While the circle is
active, the same full refund (collateral, plus any contribution already in
the pot) is allowed only when the ContractsLibrary Settings flag
`pause_protocol` is set. A pause cannot pay a different address.

## What is checked on every spend

- The spent input holds exactly one non-ada token, and that token is the one
  the continuation keeps, or the one that is burned when the circle ends.
- Exactly one output holds it during a continuation, at the same address,
  with an inline datum and no reference script.
- No output holds it when it is burned.
- The Settings NFT is read as a reference input. Deposit and Contribute
  refuse a paused protocol. Missing settings means the spend fails.
- A member action requires that member's credential, via
  `contracts_library/authorization.is_authorized`.

## Receipts

`bloom_receipt` mints one token per member, named with a tag byte plus the
credential hash. It runs only when the single input at the circle script is
the last round, fully paid, and that input's NFT is burned in the same
transaction. Receipts can be transferred. They are evidence a wallet can
show, not a soulbound score. That limitation is stated in the README.
