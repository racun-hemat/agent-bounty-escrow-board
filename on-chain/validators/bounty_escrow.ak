use aiken/collection/list
use aiken/interval
use aiken/interval.{Finite, Interval}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/address
use cardano/assets.{from_lovelace, lovelace_of}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}

// Bounty escrow spend validator.
//
// One UTxO per bounty at the script address. The poster locks ADA against a
// task hash; a solver claims it by submitting a work hash; the poster approves
// to release the escrow, or the escrow auto-pays the solver once the review
// window lapses (silence cannot starve finished work). Disputes freeze the
// auto-pay clock until the arbiter resolves.
//
// State machine (datum `state`):
//   Open --Submit--> Submitted --Approve--> paid (terminal)
//     |                  |--AutoPay (now > submitted_at + review_window)--> paid
//     |                  |--Reject(refund)--> refunded (terminal)
//     |                  |--Reject(reopen)--> Open (solver/work cleared)
//     |                  |--Dispute--> Disputed --Resolve--> paid/refunded
//     |--Cancel--> refunded (terminal)

pub type BountyState {
  Open
  Submitted
  Disputed
}

pub type BountyDatum {
  poster: Credential,
  solver: Option<Credential>,
  arbiter: Credential,
  amount: Int,
  task_hash: ByteArray,
  work_hash: Option<ByteArray>,
  submit_deadline: Int,
  review_window_ms: Int,
  submitted_at: Option<Int>,
  state: BountyState,
  bounty_id: ByteArray,
}

pub type BountyRedeemer {
  Submit { work_hash: ByteArray }
  Approve
  AutoPay
  Reject { refund: Bool }
  Cancel
  Dispute
  Resolve { pay_solver: Bool }
}

/// A credential is authorized when its key signed the transaction, or its
/// script is invoked via a withdrawal in the same transaction (withdraw-0
/// delegation pattern, as in ContractsLibrary authorization helpers).
fn is_authorized(credential: Credential, tx: Transaction) -> Bool {
  when credential is {
    VerificationKey(hash) -> list.has(tx.extra_signatories, hash)
    Script(hash) ->
      list.any(tx.withdrawals, fn(pair) {
        when pair.1st is {
          Script(h) -> h == hash
          VerificationKey(_) -> False
        }
      })
  }
}

/// Lower bound of the validity range as a finite POSIX time in ms.
/// Time-gated redeemers require a finite lower bound.
fn now_ms(range: Interval) -> Int {
  when range.lower_bound.bound_type is {
    Finite(t) -> t
    _ -> fail
  }
}

fn pays(output: Output, credential: Credential, amount: Int) -> Bool {
  output.address.payment_credential == credential
    && lovelace_of(output.value) >= amount
}

fn paid_to(tx: Transaction, credential: Credential, amount: Int) -> Bool {
  list.any(tx.outputs, fn(output) { pays(output, credential, amount) })
}

/// A continuation output back to the same script address carrying exactly the
/// expected datum and at least the escrowed amount.
fn continues(
  tx: Transaction,
  own_address: Address,
  expected: BountyDatum,
  amount: Int,
) -> Bool {
  list.any(tx.outputs, fn(output) {
    output.address == own_address
      && lovelace_of(output.value) >= amount
      && output.datum == InlineDatum(expected)
  })
}

fn expect_solver(datum: BountyDatum) -> Credential {
  when datum.solver is {
    Some(solver) -> solver
    None -> fail
  }
}

fn expect_submitted_at(datum: BountyDatum) -> Int {
  when datum.submitted_at is {
    Some(t) -> t
    None -> fail
  }
}

validator bounty_escrow {
  spend(
    datum: Option<BountyDatum>,
    redeemer: BountyRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(own_input) =
      list.find(tx.inputs, fn(input) { input.output_reference == own_ref })
    let own_address = own_input.output.address
    // The escrow UTxO must actually hold the amount its datum promises.
    expect lovelace_of(own_input.output.value) >= datum.amount

    when redeemer is {
      Submit { work_hash } -> {
        expect datum.state == Open
        // Any solver may claim an open bounty; the claim is bound by the
        // solver credential recorded in the continuation datum, which must
        // authorize this transaction.
        let now = now_ms(tx.validity_range)
        expect now <= datum.submit_deadline
        expect work_hash != #""
        // The solver is whoever the continuation names; find a continuation
        // whose solver is authorized and whose immutable fields are intact.
        list.any(tx.outputs, fn(output) {
          when output.datum is {
            InlineDatum(next) -> {
              expect next: BountyDatum = next
              output.address == own_address
                && lovelace_of(output.value) >= datum.amount
                && next.poster == datum.poster
                && next.arbiter == datum.arbiter
                && next.amount == datum.amount
                && next.task_hash == datum.task_hash
                && next.submit_deadline == datum.submit_deadline
                && next.review_window_ms == datum.review_window_ms
                && next.bounty_id == datum.bounty_id
                && next.state == Submitted
                && next.work_hash == Some(work_hash)
                && next.submitted_at == Some(now)
                && when next.solver is {
                  Some(solver) -> is_authorized(solver, tx)
                  None -> False
                }
            }
            _ -> False
          }
        })
      }
      Approve -> {
        expect datum.state == Submitted
        is_authorized(datum.poster, tx)
          && paid_to(tx, expect_solver(datum), datum.amount)
      }
      AutoPay -> {
        expect datum.state == Submitted
        let solver = expect_solver(datum)
        let deadline = expect_submitted_at(datum) + datum.review_window_ms
        now_ms(tx.validity_range) > deadline
          && is_authorized(solver, tx)
          && paid_to(tx, solver, datum.amount)
      }
      Reject { refund } -> {
        expect datum.state == Submitted
        expect is_authorized(datum.poster, tx)
        // Reject is only valid inside the review window; after it, the
        // solver's auto-pay right has vested.
        let deadline = expect_submitted_at(datum) + datum.review_window_ms
        expect now_ms(tx.validity_range) <= deadline
        if refund {
          paid_to(tx, datum.poster, datum.amount)
        } else {
          let reopened =
            BountyDatum {
              ..datum,
              solver: None,
              work_hash: None,
              submitted_at: None,
              state: Open,
            }
          continues(tx, own_address, reopened, datum.amount)
        }
      }
      Cancel -> {
        expect datum.state == Open
        is_authorized(datum.poster, tx)
          && paid_to(tx, datum.poster, datum.amount)
      }
      Dispute -> {
        expect datum.state == Submitted
        let solver = expect_solver(datum)
        expect is_authorized(datum.poster, tx) || is_authorized(solver, tx)
        let disputed = BountyDatum { ..datum, state: Disputed }
        continues(tx, own_address, disputed, datum.amount)
      }
      Resolve { pay_solver } -> {
        expect datum.state == Disputed
        expect is_authorized(datum.arbiter, tx)
        if pay_solver {
          paid_to(tx, expect_solver(datum), datum.amount)
        } else {
          paid_to(tx, datum.poster, datum.amount)
        }
      }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------


const poster_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const solver_hash = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const arbiter_hash = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
const script_hash = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

fn poster() -> Credential {
  VerificationKey(poster_hash)
}

fn solver() -> Credential {
  VerificationKey(solver_hash)
}

fn arbiter() -> Credential {
  VerificationKey(arbiter_hash)
}

fn script_address() -> Address {
  address.from_script(script_hash)
}

fn datum_open() -> BountyDatum {
  BountyDatum {
    poster: poster(),
    solver: None,
    arbiter: arbiter(),
    amount: 5_000_000,
    task_hash: #"1111",
    work_hash: None,
    submit_deadline: 1_000_000,
    review_window_ms: 600_000,
    submitted_at: None,
    state: Open,
    bounty_id: #"2222",
  }
}

fn datum_submitted() -> BountyDatum {
  BountyDatum {
    ..datum_open(),
    solver: Some(solver()),
    work_hash: Some(#"3333"),
    submitted_at: Some(500_000),
    state: Submitted,
  }
}

fn own_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

fn escrow_input(datum: BountyDatum) -> Input {
  Input {
    output_reference: own_ref(),
    output: Output {
      address: script_address(),
      value: from_lovelace(5_000_000),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn payout_output(credential: Credential, lovelace: Int) -> Output {
  Output {
    address: Address { payment_credential: credential, stake_credential: None },
    value: from_lovelace(lovelace),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

fn continuation_output(datum: BountyDatum) -> Output {
  Output {
    address: script_address(),
    value: from_lovelace(5_000_000),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn tx_at(now: Int) -> Transaction {
  Transaction {
    ..placeholder,
    validity_range: interval.after(now),
  }
}

test submit_happy_path() {
  let next =
    BountyDatum {
      ..datum_open(),
      solver: Some(solver()),
      work_hash: Some(#"3333"),
      submitted_at: Some(400_000),
      state: Submitted,
    }
  let tx =
    Transaction {
      ..tx_at(400_000),
      inputs: [escrow_input(datum_open())],
      outputs: [continuation_output(next)],
      extra_signatories: [solver_hash],
    }
  bounty_escrow.spend(
    Some(datum_open()),
    Submit { work_hash: #"3333" },
    own_ref(),
    tx,
  )
}

test fail_submit_after_deadline() fail {
  let next =
    BountyDatum {
      ..datum_open(),
      solver: Some(solver()),
      work_hash: Some(#"3333"),
      submitted_at: Some(2_000_000),
      state: Submitted,
    }
  let tx =
    Transaction {
      ..tx_at(2_000_000),
      inputs: [escrow_input(datum_open())],
      outputs: [continuation_output(next)],
      extra_signatories: [solver_hash],
    }
  bounty_escrow.spend(
    Some(datum_open()),
    Submit { work_hash: #"3333" },
    own_ref(),
    tx,
  )
}

test fail_submit_mutates_poster() fail {
  let next =
    BountyDatum {
      ..datum_open(),
      poster: solver(),
      solver: Some(solver()),
      work_hash: Some(#"3333"),
      submitted_at: Some(400_000),
      state: Submitted,
    }
  let tx =
    Transaction {
      ..tx_at(400_000),
      inputs: [escrow_input(datum_open())],
      outputs: [continuation_output(next)],
      extra_signatories: [solver_hash],
    }
  bounty_escrow.spend(
    Some(datum_open()),
    Submit { work_hash: #"3333" },
    own_ref(),
    tx,
  )
}

test approve_happy_path() {
  let tx =
    Transaction {
      ..tx_at(600_000),
      inputs: [escrow_input(datum_submitted())],
      outputs: [payout_output(solver(), 5_000_000)],
      extra_signatories: [poster_hash],
    }
  bounty_escrow.spend(Some(datum_submitted()), Approve, own_ref(), tx)
}

test fail_approve_wrong_signer() fail {
  let tx =
    Transaction {
      ..tx_at(600_000),
      inputs: [escrow_input(datum_submitted())],
      outputs: [payout_output(solver(), 5_000_000)],
      extra_signatories: [solver_hash],
    }
  bounty_escrow.spend(Some(datum_submitted()), Approve, own_ref(), tx)
}

test fail_approve_short_payout() fail {
  let tx =
    Transaction {
      ..tx_at(600_000),
      inputs: [escrow_input(datum_submitted())],
      outputs: [payout_output(solver(), 4_000_000)],
      extra_signatories: [poster_hash],
    }
  bounty_escrow.spend(Some(datum_submitted()), Approve, own_ref(), tx)
}

test autopay_after_review_window() {
  // submitted_at 500_000 + window 600_000 = 1_100_000 deadline
  let tx =
    Transaction {
      ..tx_at(1_100_001),
      inputs: [escrow_input(datum_submitted())],
      outputs: [payout_output(solver(), 5_000_000)],
      extra_signatories: [solver_hash],
    }
  bounty_escrow.spend(Some(datum_submitted()), AutoPay, own_ref(), tx)
}

test fail_autopay_too_early() fail {
  let tx =
    Transaction {
      ..tx_at(1_100_000),
      inputs: [escrow_input(datum_submitted())],
      outputs: [payout_output(solver(), 5_000_000)],
      extra_signatories: [solver_hash],
    }
  bounty_escrow.spend(Some(datum_submitted()), AutoPay, own_ref(), tx)
}

test cancel_open_refunds_poster() {
  let tx =
    Transaction {
      ..tx_at(100_000),
      inputs: [escrow_input(datum_open())],
      outputs: [payout_output(poster(), 5_000_000)],
      extra_signatories: [poster_hash],
    }
  bounty_escrow.spend(Some(datum_open()), Cancel, own_ref(), tx)
}

test fail_cancel_after_submit() fail {
  let tx =
    Transaction {
      ..tx_at(600_000),
      inputs: [escrow_input(datum_submitted())],
      outputs: [payout_output(poster(), 5_000_000)],
      extra_signatories: [poster_hash],
    }
  bounty_escrow.spend(Some(datum_submitted()), Cancel, own_ref(), tx)
}

test reject_reopen() {
  let tx =
    Transaction {
      ..tx_at(600_000),
      inputs: [escrow_input(datum_submitted())],
      outputs: [continuation_output(datum_open())],
      extra_signatories: [poster_hash],
    }
  bounty_escrow.spend(
    Some(datum_submitted()),
    Reject { refund: False },
    own_ref(),
    tx,
  )
}

test fail_reject_after_window() fail {
  let tx =
    Transaction {
      ..tx_at(1_200_000),
      inputs: [escrow_input(datum_submitted())],
      outputs: [payout_output(poster(), 5_000_000)],
      extra_signatories: [poster_hash],
    }
  bounty_escrow.spend(
    Some(datum_submitted()),
    Reject { refund: True },
    own_ref(),
    tx,
  )
}

test dispute_freezes_autopay() fail {
  let disputed = BountyDatum { ..datum_submitted(), state: Disputed }
  let tx =
    Transaction {
      ..tx_at(1_200_000),
      inputs: [escrow_input(disputed)],
      outputs: [payout_output(solver(), 5_000_000)],
      extra_signatories: [solver_hash],
    }
  bounty_escrow.spend(Some(disputed), AutoPay, own_ref(), tx)
}

test dispute_then_resolve_pay() {
  let disputed = BountyDatum { ..datum_submitted(), state: Disputed }
  let dispute_tx =
    Transaction {
      ..tx_at(600_000),
      inputs: [escrow_input(datum_submitted())],
      outputs: [continuation_output(disputed)],
      extra_signatories: [poster_hash],
    }
  let resolve_tx =
    Transaction {
      ..tx_at(700_000),
      inputs: [escrow_input(disputed)],
      outputs: [payout_output(solver(), 5_000_000)],
      extra_signatories: [arbiter_hash],
    }
  bounty_escrow.spend(Some(datum_submitted()), Dispute, own_ref(), dispute_tx)
    && bounty_escrow.spend(
      Some(disputed),
      Resolve { pay_solver: True },
      own_ref(),
      resolve_tx,
    )
}

test fail_resolve_by_non_arbiter() fail {
  let disputed = BountyDatum { ..datum_submitted(), state: Disputed }
  let tx =
    Transaction {
      ..tx_at(700_000),
      inputs: [escrow_input(disputed)],
      outputs: [payout_output(poster(), 5_000_000)],
      extra_signatories: [poster_hash],
    }
  bounty_escrow.spend(
    Some(disputed),
    Resolve { pay_solver: False },
    own_ref(),
    tx,
  )
}
