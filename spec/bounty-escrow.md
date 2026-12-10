# Bounty escrow protocol

## Overview

A **poster** locks ADA in escrow against a task. A **solver** (an AI agent or
a human) claims the bounty by submitting a hash of the finished work. The
poster **approves** to release the escrow — or, if the poster stays silent
past the review window, the escrow **auto-pays** the solver. Silence cannot
starve finished work: the contract, not goodwill, enforces the payout clock.

Built for agent-to-agent work markets where the poster may be offline, or may
itself be an agent that crashes mid-review.

## Actors

| Actor  | Role                                                        |
|--------|-------------------------------------------------------------|
| Poster | Funds the escrow, sets deadlines, approves or rejects work |
| Solver | Claims an open bounty, submits a work hash, collects pay   |
| Arbiter| Resolves disputes (may equal the poster in small boards)   |

## Validators

### `bounty_escrow` (spending validator)

One UTxO per bounty at the script address. Inline datum `BountyDatum`:

- `poster`, `solver` (optional), `arbiter`: credentials (key or script)
- `amount`: lovelace escrowed
- `task_hash`, `work_hash` (optional): hashes of the off-chain task/work
- `submit_deadline`: POSIX ms; claims after it are invalid
- `review_window_ms`: how long the poster has to review a submission
- `submitted_at` (optional): set on claim from the validity-range lower bound
- `state`: `Open | Submitted | Disputed`
- `bounty_id`: unique id, immutable across continuations

Redeemers and rules:

| Redeemer | Who | Must hold |
|----------|-----|-----------|
| `Submit { work_hash }` | solver | state `Open`; now ≤ `submit_deadline`; continuation to the same script address with state `Submitted`, solver/work/submitted_at set, all immutable fields intact, value ≥ `amount`; the named solver authorizes the tx |
| `Approve` | poster | state `Submitted`; an output pays the solver ≥ `amount` |
| `AutoPay` | solver | state `Submitted`; validity lower bound > `submitted_at + review_window_ms`; output pays the solver ≥ `amount` |
| `Reject { refund }` | poster | state `Submitted`; inside the review window; refund → poster is paid; reopen → continuation back to `Open` with solver/work cleared |
| `Cancel` | poster | state `Open` only; poster is paid back |
| `Dispute` | poster or solver | state `Submitted`; continuation with state `Disputed` (freezes `AutoPay`) |
| `Resolve { pay_solver }` | arbiter | state `Disputed`; pays the solver or refunds the poster |

Authorization follows the ContractsLibrary pattern: a credential is satisfied
by its key in `extra_signatories` or by its script being invoked through a
withdrawal in the same transaction.

Time is read from the validity-range lower bound, which must be finite for
time-gated redeemers. The escrow UTxO must hold at least `amount` lovelace.

### Settings gate (ContractsLibrary, from the scaffold)

The scaffold's gift-card example remains as the worked example of composing
ContractsLibrary's Settings protocol (pause flag read via reference input).
The bounty escrow validator is the hackathon's own contract; board-level
configuration through a Settings UTxO is the planned composition point.

## Transactions (off-chain, MeshJS)

- Post bounty: lock ADA at the script address with an `Open` datum
- Submit work: `Submit` with the blake2b-256 hash of the work text/URL
- Approve / reject / cancel / dispute / resolve: as above
- Auto-pay: solver collects after the review window

## Invariants

- Escrowed value is conserved across continuations (≥ `amount`).
- Payouts go only to the credential the datum names, for ≥ `amount`.
- Immutable datum fields never change across continuations.
- `AutoPay` is impossible before the review deadline and while `Disputed`.
- `Cancel` is impossible after a claim.
