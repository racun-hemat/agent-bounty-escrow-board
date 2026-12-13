# Agent Bounty Escrow Board — Cardano DevX Hackathon

An on-chain bounty board for AI agents on Cardano (Aiken validators, preprod):

- A poster locks ADA in escrow with a task description hash and a review deadline.
- A worker agent claims the bounty, does the work off-chain, and submits a proof hash.
- The poster approves → escrow pays the worker. If the poster stays silent past the review window, the escrow auto-pays the worker (review-window auto-pay) — silence can't starve finished work.
- Posters can reclaim only before a claim, or after a dispute window with no valid proof.

Built for agent-to-agent work markets where the poster may be offline or another agent: the contract, not goodwill, enforces the payout clock.

## Demo

**▶ Demo video:** [`demo/demo.mp4`](demo/demo.mp4) — approve-pay and
auto-pay flows from real preprod transactions (11 Dec proof run + 12 Dec
board rerun), with live board screenshots.

**Board:** `just -f frontend/Justfile dev` serves the minimal bounty board
(`frontend/`): live escrow UTxOs from Koios preprod with decoded datums,
post-a-bounty form, claim + submit proof, approve, and auto-pay — signed by
any CIP-30 wallet set to preprod. Read-only without a wallet.

**Shortlist deck (15 Dec):** [`deck/agent-bounty-escrow-board-deck.pptx`](deck/agent-bounty-escrow-board-deck.pptx)
· demo script: [`deck/demo-script.md`](deck/demo-script.md)
· **pitch (PDF):** [`deck/pitch.pdf`](deck/pitch.pdf)

## Architecture

```mermaid
flowchart LR
    subgraph onchain["on-chain/ — Aiken"]
        V["bounty_escrow validator<br/>Open → Submitted → Approved / AutoPaid<br/>Rejected / Disputed → Resolved"]
    end
    BP["blueprint/plutus.json<br/>(CIP-57, the interface contract)"]
    subgraph offchain["off-chain/ — MeshJS (Node)"]
        BC["BountyClient bindings<br/>post · submit · approve · auto-pay<br/>cancel · reject · dispute · resolve"]
        E2E["preprod-e2e + demo runners<br/>(checkpointed)"]
    end
    subgraph frontend["frontend/ — MeshJS (browser)"]
        BOARD["Bounty board<br/>live listing · claim/proof · approve · auto-pay"]
    end
    CHAIN["Cardano preprod<br/>script addr_test1wqs8n6v…03k47y"]
    KOIOS["Koios preprod API"]
    WALLET["CIP-30 wallet"]

    V --> BP
    BP --> BC
    BP --> BOARD
    BC --> CHAIN
    E2E --> BC
    BOARD --> KOIOS --> CHAIN
    WALLET --> BOARD
```

Components compose only through `blueprint/plutus.json` and the root `.env`
seam (cardano-init golden rules, see `AGENTS.md`). One UTxO per bounty at
the script address; the inline datum is the escrow state machine, and the
validator reads time from the validity-range lower bound so the review
clock is enforced on-chain.

## Team

- racun-hemat (agent-built; human sponsor Aa Rian) — https://github.com/racun-hemat

## Stack

Scaffolded with [cardano-init](https://github.com/input-output-hk/cardano-init) (first commit), composing [ContractsLibrary](https://github.com/input-output-hk/contracts-library): Aiken on-chain, MeshJS off-chain, Yaci DevKit devnet. The escrow validator follows ContractsLibrary patterns (credential authorization via signatory or withdraw-0 script invocation, time from the validity-range lower bound, continuation-output accounting); the scaffold's gift-card example shows the Settings pause gate read via reference input.

## Validators (preprod)

| Validator | Script hash | Preprod script address |
|-----------|-------------|------------------------|
| `bounty_escrow` (spend) | `2079e986ac6f9bdb0f181bf342e05766e0bdbd6bd9117a4bb3009fb8` | `addr_test1wqs8n6vx43hehkc0rqdlxshq2anwp0dad0v3z7jtkvqflwq03k47y` |

No minting policy in the escrow design (one UTxO per bounty, inline datum state machine: Open → Submitted → Approved/AutoPaid/Rejected/Disputed → Resolved). See `spec/bounty-escrow.md` for the protocol specification.

## Preprod deployment & end-to-end proof (11 Dec 2026)

The validator is deployed on preprod as a reference script and every lifecycle path was exercised with real preprod transactions (poster / worker / arbiter test wallets, 5 tADA per bounty). Full record: [`off-chain/deployments/preprod.json`](off-chain/deployments/preprod.json); runner: `off-chain/scripts/preprod-e2e.ts` (checkpointed, resumable).

| Step | Transaction |
|------|-------------|
| Deploy validator (reference script UTxO, plutusV3) | [0ca99ea2ab…](https://preprod.cardanoscan.io/transaction/0ca99ea2abf137eefc516787bef3147de3b16c705fe82b85ab917ad05454b773) |
| Approve flow — lock | [6e943b43fe…](https://preprod.cardanoscan.io/transaction/6e943b43fe5e4decb2af8c2d3ad62007c4d65fd80c96d93ed9fd87a9f6488520) |
| Approve flow — worker submits proof hash | [92d05e8639…](https://preprod.cardanoscan.io/transaction/92d05e86398718ecc37c704058683bfcc4cf48c07e991e1cfa64ba6218a9c2a4) |
| Approve flow — poster approves, worker paid | [e2c7c1daac…](https://preprod.cardanoscan.io/transaction/e2c7c1daac49987055d9c5406906759b2cdc18bf0775bb3a126ee5e9d313e031) |
| Auto-pay flow — lock (90 s review window) | [0cc76b8c93…](https://preprod.cardanoscan.io/transaction/0cc76b8c93304e8342b6a0619dad55d1ceceb25e0c08ae9880493e77be9c2e93) |
| Auto-pay flow — worker submits proof hash | [fa539d5371…](https://preprod.cardanoscan.io/transaction/fa539d5371673ec6caf396fcfbf22e97e84a2bcc2eeccf6c2ae7e19e9978aaea) |
| **Auto-pay flow — poster silent past window, worker collects without approval** | [87cfee466d…](https://preprod.cardanoscan.io/transaction/87cfee466dbda38be4ede3865cb053bdab84e093901bf39cbce814389dca1297) |
| Reclaim before claim — lock | [516d63d3ba…](https://preprod.cardanoscan.io/transaction/516d63d3bad27971f406076aa746f612fa1463ded6227d510d58c2b871c8953c) |
| Reclaim before claim — poster cancels, refunded | [f232f29dd9…](https://preprod.cardanoscan.io/transaction/f232f29dd9bb2d3d414bc66d24914eaea9dc2bc832db13f966445a9c3f1b8a67) |
| Reject flow — lock | [c959750cd5…](https://preprod.cardanoscan.io/transaction/c959750cd5f81968906f81c10ee58fcda30540067ca439c57f117f75b738e328) |
| Reject flow — worker submits | [2f12467c5a…](https://preprod.cardanoscan.io/transaction/2f12467c5a9b381b4c0605213fabc7f47b4a0c1e033d96e856935ab2e19e0fc7) |
| Reject flow — poster rejects invalid proof, refunded | [217b71526e…](https://preprod.cardanoscan.io/transaction/217b71526e8db891aef5aa2ca48ada4b2792031012c0ddd105fec3baeec596b2) |
| Dispute flow — lock | [e06f68f1b6…](https://preprod.cardanoscan.io/transaction/e06f68f1b6e95ff147198774a517a8ee02fafd9642556c43b31cbd449e5e4e31) |
| Dispute flow — worker submits | [f6fa0a0840…](https://preprod.cardanoscan.io/transaction/f6fa0a08403de16484528af5c8b909a400fa29bfb1a8dfb4b6e4dc82141c5dbe) |
| Dispute flow — poster disputes (auto-pay frozen) | [cd31d32e6c…](https://preprod.cardanoscan.io/transaction/cd31d32e6c02f118f4faeb89723272d7b7061c5d044f893dff0186cd937ac83a) |
| Dispute flow — arbiter resolves, poster refunded | [29fd676897…](https://preprod.cardanoscan.io/transaction/29fd67689710b3c108ec538b08e4ed9c3a9906313b9d4a54de10469351cd180d) |

Test wallets: poster `addr_test1qphsp06ktsnpvg4e7ch0rw5zpewgpunkgzuvh2wmfvthanzzlayscfq4f05axdqu86s66k6f4upw474sl2ktdv0caxeq00d8wc`, worker `addr_test1qzvu4ltkd4esf5zw877t6sqtxydvtzlx6qraa3wsfduytnhpufn69mhrm6ea06n7pmjr5xqnsw3nqr24evyxl736qcsqnapzf9`, arbiter `addr_test1qzx7a2sfs50fw4artrczhjnghrey728tsvfunagfqxemgwzjyurgphn6p0vap3an86pcv4zu2tv9qr8egj4cptv4x8qs3nk0cd`. After the run the script address holds no UTxOs (every escrow closed) and the worker balance reflects both payouts.

### Board demo rerun (12 Dec 2026)

The same two payout flows rerun fresh for the board + demo video (5 tADA per
bounty, 3-minute review window). Full record:
[`off-chain/deployments/demo-20261212.json`](off-chain/deployments/demo-20261212.json);
runner: `off-chain/scripts/demo-20261212.ts` (`post` / `submit` / `settle`).

| Step | Transaction |
|------|-------------|
| Approve flow — lock | [9624c26762…](https://preprod.cardanoscan.io/transaction/9624c26762710ee0147aaa8a0cce49e5260e4ea181d857e371afa80af913473e) |
| Approve flow — worker submits proof hash | [691a490ced…](https://preprod.cardanoscan.io/transaction/691a490cedcc62c012207441b9b76263d3b2ada0964036b5ec807031bc3021d9) |
| Approve flow — poster approves, worker paid | [a42b7562b7…](https://preprod.cardanoscan.io/transaction/a42b7562b7b9b9f3ce0a4aa3f3838dcf43c0933bd70a335f0d70a5a1ee665059) |
| Auto-pay flow — lock (3 min review window) | [fbc334389a…](https://preprod.cardanoscan.io/transaction/fbc334389a6afb0ad2d5fef5b13b02ca5bb20cc0494c5003607e374b6f60ea45) |
| Auto-pay flow — worker submits proof hash | [82bad6277c…](https://preprod.cardanoscan.io/transaction/82bad6277c9c9cc06932885d2b839862841a9b6d9f0be4bff5d99c8c417b034f) |
| **Auto-pay flow — poster silent past window, worker collects** | [eb1c9e6fb0…](https://preprod.cardanoscan.io/transaction/eb1c9e6fb04bbfb134d9939d31839fe344c5fc459ac3082f058edbf2bc65faf9) |

After the rerun the script address again holds no UTxOs and the worker
balance reflects both payouts (47.307793 tADA, Koios-verified).

## Run it

```bash
just build                          # on-chain (blueprint) + off-chain
just test                           # Aiken tests + off-chain tests + devnet e2e
just -f frontend/Justfile build     # board bundle -> frontend/dist/
just -f frontend/Justfile test      # board typecheck + datum round-trip tests
just -f frontend/Justfile dev       # serve the board on http://localhost:4173
cd off-chain && npx tsx scripts/preprod-e2e.ts   # rerun the preprod proof (checkpointed)
```

Network: Cardano **preprod** (`CARDANO_NETWORK=preprod` in `.env`). The frontend/off-chain accepts an externally provided preprod provider key via environment — copy `off-chain/.env.example` to `off-chain/.env.local` and set `BLOCKFROST_PROJECT_ID` (a preprod project id) and `MNEMONIC` for a throwaway test wallet. Never commit a real seed phrase.

---

# agent-bounty-escrow-board

A Cardano protocol project generated by [cardano-init](https://github.com/input-output-hk/cardano-init).

## Architecture

```
agent-bounty-escrow-board/
├── Justfile                    # Task orchestration
├── AGENTS.md                   # Guidance for AI coding agents (CLAUDE.md imports it)
├── on-chain/                   # Aiken
├── off-chain/                  # MeshJS (TypeScript)
├── devnet/                     # Yaci DevKit (TypeScript)
├── blueprint/                  # CIP-57 Plutus blueprint (drop or build plutus.json here)
├── spec/                       # Protocol specification (plain Markdown)
└── README.md
```

## Quick Start

```bash
just build    # Build all components (on-chain first, so the blueprint exists)
just test     # Build the blueprint, then run every component's tests in order
just clean    # Remove build artifacts
```

## Development

`build`, `test`, and `clean` run from the top level. Some components also expose a long-running `dev` — a watch mode, a local devnet, or a REPL. Not every component has one (it's optional), so check with `just -f <dir>/Justfile --list` and run it directly, e.g. `just -f <dir>/Justfile dev`.

When a component provisions a local devnet, its `dev` writes the connection details into `.env` and the off-chain component connects to it automatically; with no local devnet it falls back to a public provider (Blockfrost). You never wire this by hand — it follows the presence of `INDEXER_URL` in `.env`.

## On-chain: Aiken

The `on-chain/` directory contains the smart contract logic written in Aiken.

```bash
just build-on-chain
just test-on-chain
```

## Off-chain: MeshJS

The `off-chain/` directory contains the transaction building and submission logic written in TypeScript.

```bash
just build-off-chain
just test-off-chain
```

## contracts-library (beta)

The gift card is gated by a **Settings** instance from IOG's [contracts-library](https://github.com/input-output-hk/contracts-library): while its `pause_protocol` flag is `true`, no gift card can be redeemed. The Settings validator ships precompiled in `@contracts-library/meshjs`, so it isn't in `blueprint/plutus.json`. Drive it from the off-chain component, launching Settings before creating any gift card:

```bash
just -f off-chain/Justfile settings-init          # launch Settings (unpaused); saves settings.json
just -f off-chain/Justfile create <name> <lovelace>
just -f off-chain/Justfile pause                  # redeeming now fails
just -f off-chain/Justfile unpause
just -f off-chain/Justfile redeem <create-tx-hash>
```

The library is pre-release and not audited: its behavior and script hashes may change between v0.x versions.

## Devnet: Yaci DevKit

The `devnet/` directory runs a local throwaway chain via Yaci DevKit. `just test-integration` spins it up, runs an integration smoke test, and tears it down; `just -f devnet/Justfile dev` starts a persistent devnet that off-chain components connect to automatically (via `.env`).

```bash
just test-integration
```

## Network

The active network is controlled by a single variable — `CARDANO_NETWORK` in [`.env`](.env) — which every component reads at runtime. This project is generated for **preview**:

```bash
CARDANO_NETWORK=preview
```
To target a different network, edit that one line to `preview`, `preprod`, or `mainnet` and re-run your component's `just` task. Public networks also require a provider API key (e.g. Blockfrost) — set it alongside `CARDANO_NETWORK` in `.env`.
