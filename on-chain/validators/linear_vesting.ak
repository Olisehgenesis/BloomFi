//// Reference wrapper for ContractsLibrary linear vesting.
////
//// The schedule math, remainder checks and authorisation live in
//// `contracts_library/vesting/linear` (input-output-hk/contracts-library-aiken,
//// Apache-2.0). This module only dispatches the redeemer. It is the script a
//// Bloom payout is locked at: the circle validator checks the datum, and this
//// one enforces the schedule when the beneficiary later withdraws.
////
//// Adapted from the reference validator shipped with ContractsLibrary
//// (`onchain/validators/linear_vesting.ak`).

use cardano/transaction.{OutputReference, Transaction, find_input}
use contracts_library/vesting/linear
use contracts_library/vesting/types.{
  Cancel, Claim, VestingDatum, VestingRedeemer,
}

validator linear_vesting {
  spend(
    datum: Option<VestingDatum>,
    redeemer: VestingRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(vesting_datum) = datum
    when redeemer is {
      Claim -> {
        expect Some(own_input) = find_input(self.inputs, own_ref)
        linear.validate_claim(vesting_datum, own_input.output, self)
      }
      Cancel -> linear.validate_cancel(vesting_datum, self)
    }
  }

  else(_) {
    fail
  }
}
