//// VestLock spending validator — linear vesting for team / contributor tokens.
////
//// A thin wrapper that dispatches on the redeemer and delegates to the reusable
//// validation predicates in ContractsLibrary (`contracts_library/vesting/linear`).
//// This is the library's "Compose" layer: VestLock ships the finished linear
//// vesting contract as-is, and adds its product surface (cliff via `start_time`,
//// multi-schedule batching, CLI + dashboard) off-chain. The on-chain rules are
//// exactly the library's spec (`spec/vesting.md`): linear release between
//// `start_time` and `end_time`, locker recovery strictly after `recovery_time`.
////
//// Because the wrapper is code-identical to the library's reference validator,
//// it compiles to the same script hash, so the off-chain builders in
//// `@contracts-library/meshjs` (which pin the library's compiled script) spend
//// at this validator's address. Verified in CI by `just test-on-chain` — see
//// the `script_hash_matches_library_reference` note in the README.

use aiken/interval
use cardano/address.{Script, VerificationKey, from_script}
use cardano/assets.{Assets, from_lovelace}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, Output, OutputReference, Transaction,
  find_input, placeholder,
}
use contracts_library/vesting/linear.{validate_cancel, validate_claim}
use contracts_library/vesting/types.{
  Cancel, Claim, VestingDatum, VestingRedeemer, VestedAsset,
}

validator vestlock {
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
        validate_claim(vesting_datum, own_input.output, self)
      }
      Cancel -> validate_cancel(vesting_datum, self)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------
// Wrapper-level tests: they prove THIS validator dispatches correctly and
// enforces the schedule boundaries. The predicates themselves carry the
// library's full property-test suite (fuzzed `vested_quantity`, batching,
// merge-attack regression, stake-credential pinning); these tests pin the
// behaviour VestLock users actually hit. Fixtures mirror the library's
// `linear.test.ak` so a drift in the library is visible here first.

const own_script = #"99999999999999999999999999999999999999999999999999999999"

const beneficiary_key =
  #"11111111111111111111111111111111111111111111111111111111"

const locker_key = #"44444444444444444444444444444444444444444444444444444444"

const token_policy = #"33333333333333333333333333333333333333333333333333333333"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

// Team-vesting fixture: 100 ada over [1000, 2000] ms, recovery at 3000.
// In production `start_time` is the cliff: nothing vests before it, then the
// release is linear until `end_time`.
fn datum() -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary_key),
    locker: VerificationKey(locker_key),
    vesting: [VestedAsset { policy: "", name: "", total: 100 }],
    start_time: 1000,
    end_time: 2000,
    recovery_time: 3000,
  }
}

fn input_with(d: VestingDatum, value: Assets, index: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: tx_id,
      output_index: index,
    },
    output: Output {
      address: from_script(own_script),
      value,
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn output_with(d: VestingDatum, value: Assets) -> Output {
  Output {
    address: from_script(own_script),
    value,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn tx_with(
  now: Int,
  inputs: List<Input>,
  outputs: List<Output>,
  signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: interval.after(now),
    extra_signatories: signatories,
  }
}

fn own_ref(index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: index }
}

/// Run the validator's spend handler the way the ledger would: datum +
/// redeemer + own input reference + transaction.
fn spend(
  d: VestingDatum,
  redeemer: VestingRedeemer,
  index: Int,
  tx: Transaction,
) -> Bool {
  vestlock.spend(Some(d), redeemer, own_ref(index), tx)
}

// --- happy paths ---

test partial_claim_half_vested() {
  // At now=1500 half of 100 ada has vested; keeping 50 locked is accepted.
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx =
    tx_with(
      1500,
      [input],
      [output_with(datum(), from_lovelace(50))],
      [beneficiary_key],
    )
  spend(datum(), Claim, 0, tx)
}

test full_claim_at_end_takes_everything() {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(2000, [input], [], [beneficiary_key])
  spend(datum(), Claim, 0, tx)
}

test claim_at_cliff_keeps_everything() {
  // At now == start_time nothing has vested; the full bundle must stay.
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx =
    tx_with(
      1000,
      [input],
      [output_with(datum(), from_lovelace(100))],
      [beneficiary_key],
    )
  spend(datum(), Claim, 0, tx)
}

test cancel_after_recovery_by_locker() {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(3001, [input], [], [locker_key])
  spend(datum(), Cancel, 0, tx)
}

// --- rejections ---

test rejects_overclaim() fail {
  // At now=1500 only 50 may leave; keeping 40 is an over-release.
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx =
    tx_with(
      1500,
      [input],
      [output_with(datum(), from_lovelace(40))],
      [beneficiary_key],
    )
  spend(datum(), Claim, 0, tx)
}

test rejects_claim_by_non_beneficiary() fail {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx =
    tx_with(
      1500,
      [input],
      [output_with(datum(), from_lovelace(50))],
      [locker_key],
    )
  spend(datum(), Claim, 0, tx)
}

test rejects_schedule_tampering() fail {
  // Continuation with a shortened end_time would accelerate vesting.
  let mutated = VestingDatum { ..datum(), end_time: 1100 }
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx =
    tx_with(
      1500,
      [input],
      [output_with(mutated, from_lovelace(50))],
      [beneficiary_key],
    )
  spend(datum(), Claim, 0, tx)
}

test rejects_claim_with_datum_hash() fail {
  let input = Input {
    output_reference: own_ref(0),
    output: Output {
      address: from_script(own_script),
      value: from_lovelace(100),
      datum: DatumHash(tx_id),
      reference_script: None,
    },
  }
  let tx = tx_with(2000, [input], [], [beneficiary_key])
  spend(datum(), Claim, 0, tx)
}

test rejects_cancel_before_recovery() fail {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(2999, [input], [], [locker_key])
  spend(datum(), Cancel, 0, tx)
}

test rejects_cancel_at_recovery_exactly() fail {
  // Cancel needs now STRICTLY after recovery_time.
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(3000, [input], [], [locker_key])
  spend(datum(), Cancel, 0, tx)
}

test rejects_cancel_by_beneficiary() fail {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(3001, [input], [], [beneficiary_key])
  spend(datum(), Cancel, 0, tx)
}

test rejects_malformed_bundle_claim() fail {
  // Duplicate asset in the bundle: the claim fails closed; only the locker
  // can recover via Cancel.
  let d = VestingDatum {
    ..datum(),
    vesting: [
      VestedAsset { policy: token_policy, name: "TOKEN", total: 100 },
      VestedAsset { policy: token_policy, name: "TOKEN", total: 100 },
    ],
  }
  let locked = from_lovelace(2_000_000)
  let input = input_with(d, locked, 0)
  let tx = tx_with(1000, [input], [output_with(d, locked)], [beneficiary_key])
  spend(d, Claim, 0, tx)
}

test script_beneficiary_authorizes_via_withdrawal() {
  // Pluggable credentials: a script beneficiary authorizes by being invoked
  // via a zero-ada withdrawal, not by signing.
  let auth_script =
    #"22222222222222222222222222222222222222222222222222222222"
  let d = VestingDatum { ..datum(), beneficiary: Script(auth_script) }
  let input = input_with(d, from_lovelace(100), 0)
  let tx =
    Transaction {
      ..tx_with(
        1500,
        [input],
        [output_with(d, from_lovelace(50))],
        [],
      ),
      withdrawals: [Pair(Script(auth_script), 0)],
    }
  spend(d, Claim, 0, tx)
}

test rejects_script_beneficiary_without_withdrawal() fail {
  let auth_script =
    #"22222222222222222222222222222222222222222222222222222222"
  let d = VestingDatum { ..datum(), beneficiary: Script(auth_script) }
  let input = input_with(d, from_lovelace(100), 0)
  let tx =
    tx_with(
      1500,
      [input],
      [output_with(d, from_lovelace(50))],
      [beneficiary_key],
    )
  spend(d, Claim, 0, tx)
}

test rejects_spend_with_missing_datum() fail {
  // No datum on the input: the handler cannot dispatch.
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx =
    tx_with(
      1500,
      [input],
      [output_with(datum(), from_lovelace(50))],
      [beneficiary_key],
    )
  vestlock.spend(None, Claim, own_ref(0), tx)
}
