# VestLock — linear token vesting with a cliff, on Cardano

**Cardano DevX Hackathon entry** (10–13 Dec 2026) · Team: **kace21 (solo)** ·
Repository: https://github.com/Kace2122/vestlock

VestLock locks ada / native tokens for a beneficiary under a fixed schedule —
a **cliff** with nothing vested, then a **linear release**, with **locker
recovery** after a grace window. The use case is team / contributor / advisor
token grants: the schedule is fixed at lock time, the datum is immutable, and
the beneficiary can claim whatever has vested at any time without the locker
being able to claw back unvested funds.

Built with [cardano-init](https://github.com/input-output-hk/cardano-init)
(Aiken on-chain, MeshJS off-chain, Yaci DevKit devnet) and
[ContractsLibrary](https://github.com/input-output-hk/contracts-library)
(linear vesting) — using them correctly is a judging criterion, so the wiring
is deliberate:

- **On-chain** (`on-chain/validators/vestlock.ak`): a thin Aiken wrapper that
  dispatches `Claim`/`Cancel` to ContractsLibrary's `linear` predicates
  (`contracts-library-aiken` v0.2.0). It compiles to the **same script hash**
  as the library's reference validator
  (`22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1`) — verified by the
  off-chain test `bundledScriptMatchesLibrary`.
- **Off-chain** (`off-chain/src/vesting.ts`): transaction builders straight
  from `@contracts-library/meshjs` v0.2.0 (`lockParts` / `claimParts` /
  `cancelParts`), plus VestLock's product surface: cliff schedules
  (`teamVestingDatum`), datum decoding, status reporting, and a CLI.
- **Spec**: [`spec/vesting.md`](spec/vesting.md) (the library's vesting spec
  is the source of truth for the validator rules).

## How it works

```
locker ──lock──▶ vesting script UTxO (bundle + inline datum, cliff → end → recovery)
                    │  Claim (beneficiary, any time ≥ cliff):
                    │    partial → continuation keeps total − vested(now)
                    │    full (now ≥ end) → whole bundle released
                    └──▶ Cancel (locker, only after recovery_time):
                           remainder recovered, no continuation
```

Typical grant: 180-day cliff, 720-day linear release, 90-day recovery window.
The cliff is `start_time` — the linear schedule already releases nothing
before it, so no on-chain change is needed to offer cliffs.

## Quick Start

```bash
just build    # Build all components (on-chain first, so the blueprint exists)
just test     # Build the blueprint, then run every component's tests in order
just clean    # Remove build artifacts
```

## Using it

```bash
# Lock 100 ADA for a beneficiary (pkh or bech32 address), defaults:
# 180-day cliff, 720-day linear, 90-day recovery window.
just -f off-chain/Justfile lock <beneficiary> 100000000

# Override the schedule (days):
just -f off-chain/Justfile lock <beneficiary> 100000000 --cliff-days 0 --vesting-days 30 --recovery-days 7

# Check what has vested (read-only):
just -f off-chain/Justfile status <lockTxHash>

# Claim vested funds (wallet must be the beneficiary):
just -f off-chain/Justfile claim <lockTxHash>

# Recover the remainder after recovery_time (wallet must be the locker):
just -f off-chain/Justfile cancel <lockTxHash>
```

The wallet is a mnemonic in the environment (`MNEMONIC`, see
`off-chain/.env.example`). Against a local devnet the wallet is funded from
the faucet automatically; against preview/preprod/mainnet it needs
`DEMETER_API_KEY` and a funded wallet.

## Architecture

```
vestlock/
├── Justfile                    # Task orchestration
├── AGENTS.md                   # Guidance for AI coding agents (CLAUDE.md imports it)
├── on-chain/                   # Aiken — vestlock spending validator
├── off-chain/                  # MeshJS (TypeScript) — builders, CLI, status
├── devnet/                     # Yaci DevKit (TypeScript) — local devnet + e2e
├── blueprint/                  # CIP-57 Plutus blueprint (plutus.json after build)
├── spec/                       # Protocol specification (plain Markdown)
└── README.md
```

## Development

`build`, `test`, and `clean` run from the top level. Some components also expose a long-running `dev` — a watch mode, a local devnet, or a REPL. Not every component has one (it's optional), so check with `just -f <dir>/Justfile --list` and run it directly, e.g. `just -f <dir>/Justfile dev`.

When a component provisions a local devnet, its `dev` writes the connection details into `.env` and the off-chain component connects to it automatically; with no local devnet it falls back to Demeter's Blockfrost-compatible API (needs `DEMETER_API_KEY`). You never wire this by hand — it follows the presence of `INDEXER_URL` in `.env`.

## On-chain: Aiken

The `on-chain/` directory contains the smart contract logic written in Aiken.

```bash
just build-on-chain
just test-on-chain   # 15 checks: claims, cancels, boundaries, auth, tampering
```

## Off-chain: MeshJS

The `off-chain/` directory contains the transaction building and submission logic written in TypeScript.

```bash
just build-off-chain
just test-off-chain  # unit tests + devnet round-trip (gated on a live devnet)
```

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
To target a different network, edit that one line to `preview`, `preprod`, or `mainnet` and re-run your component's `just` task. Public networks also require a [Demeter](https://demeter.run) API key for that network (`DEMETER_API_KEY`) — set it alongside `CARDANO_NETWORK` in `.env`.
