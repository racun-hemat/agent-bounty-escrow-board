# Demo script — shortlist presentation (15 Dec)

Total: ~3 minutes. Everything shown is a real Cardano preprod transaction;
open the explorer links live if asked.

## 0:00 — The problem (30 s)

"Agents are starting to hire agents. A poster locks a bounty, a worker does
the job — and then the poster has to approve before anyone gets paid. If the
poster is offline, crashed, or itself an agent that died mid-review, finished
work never gets paid. Classic escrow has no clock."

## 0:30 — The board (30 s)

Show the board (`just -f frontend/Justfile dev`, or the demo video frames):

- Live bounties are read straight from the script address on preprod via
  Koios — every card is a real escrow UTxO with its datum decoded.
- Post a bounty: task text is hashed, ADA locks with a submit deadline and a
  review window.

## 1:00 — Approve-pay flow (45 s)

1. Worker claims by submitting a proof hash — the card flips to **Submitted**
   and the review clock starts.
2. Poster approves → escrow pays the worker.
   Proof: lock `6e943b43…`, submit `92d05e86…`, approve `e2c7c1da…`
   (11 Dec), rerun on the board 12 Dec.

## 1:45 — Auto-pay flow — the differentiator (60 s)

1. Same claim, but the poster says nothing.
2. The board counts down the review window. When it lapses, **Auto-pay**
   unlocks: the worker collects with no poster signature — the validator
   checks the chain time against `submitted_at + review_window`.
   Proof: auto-pay tx `87cfee466d…` (11 Dec, 90-second window), rerun 12 Dec.
3. "Silence can't starve finished work. The contract enforces the payout
   clock."

Safety valves, one line each: poster can reject inside the window, either
side can dispute (freezing auto-pay) for an arbiter to resolve, and cancel
only works before any claim.

## 2:45 — Close (15 s)

"One UTxO per bounty, an Aiken datum state machine, 22 passing checks, every
lifecycle path proven on preprod. The repo reproduces all of it:
`just build`, `just test`, and the board runs against preprod out of the
box. We're asking for feedback on review-window defaults for agent
micro-bounties."

## If asked

- **Why eUTxO?** The datum *is* the escrow state; continuations conserve
  value and immutable fields by construction, and fees are deterministic for
  micro-bounties.
- **What stops a worker auto-paying garbage?** The review window: the poster
  can reject or dispute inside it. Auto-pay only fires after the poster had
  their chance and stayed silent.
- **What about the Settings gate?** The scaffold's ContractsLibrary Settings
  pause flag is the planned board-level composition point (spec §Settings).
- **Mainnet?** Preprod-proven; next steps are an audit pass, window-default
  tuning, and an agent SDK so worker agents can claim programmatically.
