# VestLock — linear vesting with a cliff, on Cardano

> Specification for the VestLock protocol. The on-chain validation rules are
> exactly ContractsLibrary's linear vesting spec — this document states what
> VestLock adds on top of it (the cliff model, the product surface) and points
> at the library spec for the validator's must-accept / must-reject rules.
> Source of truth for the validator: `contracts-library`
> `docs/vesting/spec.md` (linear vesting, `vesting/linear`).

## Overview

A **locker** (a project treasury, DAO, or founder) locks a bundle of assets —
typically ada and/or the project's native token — for a single **beneficiary**
(a team member, contributor, or advisor) under a fixed schedule:

1. **Cliff** — nothing vests before `start_time`.
2. **Linear release** — between `start_time` and `end_time` the vested portion
   grows linearly; the beneficiary may claim whatever has vested at any time.
3. **Full vesting** — at or after `end_time` the whole bundle may be claimed.
4. **Recovery** — strictly after `recovery_time` the locker may recover
   whatever the beneficiary left unclaimed.

The schedule is fixed at lock time and never changes. The datum is immutable:
every partial claim reproduces it byte-for-byte in a continuing output.

The cliff needs no on-chain change: the library's linear schedule already
releases nothing before `start_time`, so VestLock sets `start_time` to the
cliff date. A typical team grant is cliff 180 days, linear release 720 days,
recovery window 90 days after vesting ends.

## Actors

| Actor       | Role                                                                 |
|-------------|----------------------------------------------------------------------|
| Locker      | Creates the vesting instance; may `Cancel` after `recovery_time`.   |
| Beneficiary | The only party that may `Claim`, from `start_time` onward.          |

Both are pluggable `Credential`s (key or script), so a multisig, DAO, or
smart wallet can fill either role.

## Assets

- **Vesting bundle**: any mix of ada and native tokens; every asset follows
  the same linear schedule. Each asset's `total` is the quantity the schedule
  releases over its lifetime.
- Only the assets listed in the datum, up to each `total`, are
  schedule-protected. Surplus value (e.g. ada above the min-UTxO floor) is not
  protected and can be swept by the beneficiary on the first partial claim —
  the lock builder rejects it by default.

## Validators

### `vestlock` (spending validator)

A thin wrapper over ContractsLibrary's `contracts_library/vesting/linear`
predicates (`validate_claim` / `validate_cancel`). No parameters: the schedule
lives in the datum, so one script address serves every instance.

Redeemer: `Claim` (constructor 0) | `Cancel` (constructor 1).

Rules (full must-accept / must-reject list: library spec §8–§9):

| Redeemer | Must hold |
|----------|-----------|
| `Claim`  | Beneficiary credential satisfied; `start_time < end_time`; bundle strictly ascending with non-negative totals; validity range has a finite lower bound `now`; for each spent instance, at least `k` continuations (one per identical instance) at the spent input's full address, each reproducing the datum byte-for-byte and holding at least `total − vested(now)` of every listed asset, holding only ada + listed assets, with no reference script. At/after `end_time` no continuation is needed. |
| `Cancel` | Locker credential satisfied; `now > recovery_time` (strictly); `start_time < end_time < recovery_time`. No continuation. |

Because the wrapper is code-identical to the library's reference validator,
it compiles to the same script hash (`22de5b9b…6a8bb1`), so the
`@contracts-library/meshjs` builders spend at this validator's address. The
off-chain test `bundledScriptMatchesLibrary` pins that equality.

## Transactions

### Lock

| | |
|---|---|
| Inputs  | Any wallet UTxOs funding the bundle + fees. |
| Outputs | One output at the vesting script address with the bundle + an **inline** datum (`VestingDatum`), satisfying min-UTxO. |
| Checks (off-chain builder) | `start_time < end_time < recovery_time`; bundle strictly ascending, non-negative; output value covers every `total`; no unprotected surplus (unless explicitly opted in). |

### Claim

| | |
|---|---|
| Inputs  | The vesting UTxO (+ beneficiary's UTxOs for fees/collateral). |
| Outputs | Partial: a continuing output per spent instance (same address, same datum, remainder `total − vested(now)`). Full: none — the whole bundle goes to the beneficiary. |
| Validity | Lower bound finite, set to the desired "now" (`>= start_time` for a non-zero claim). |
| Auth | Beneficiary key in `extra_signatories`, or script invoked via withdrawal. |

### Cancel

| | |
|---|---|
| Inputs  | The vesting UTxO (+ locker's UTxOs for fees/collateral). |
| Outputs | None — the remainder goes to the locker. |
| Validity | Lower bound strictly after `recovery_time`. |
| Auth | Locker credential, as for Claim. |

## Invariants

1. **No over-release.** A claim can never release more than `vested(now)` per
   asset, even across transactions (count-preserving continuations stop
   instance merging).
2. **Schedule integrity.** A continuation reproduces the datum verbatim and
   keeps the spent input's full address (including stake credential).
3. **Authorization.** Only the beneficiary claims; only the locker cancels.
4. **No premature recovery.** `Cancel` is impossible at or before
   `recovery_time`, and `recovery_time > end_time` is enforced, so unvested
   funds can never be clawed back.
5. **Fail closed.** A malformed bundle can never be claimed (only recovered
   by the locker); a malformed schedule can be neither claimed nor cancelled
   — which is why the lock builder rejects both.

## Out of scope

- Cliff as a separate on-chain parameter (the cliff is `start_time`).
- Revocation / clawback of unvested funds before `recovery_time`.
- Partial schedules per asset (one schedule per instance; batch multiple
  instances in one transaction instead).
- Staking rewards on locked ada (the locked UTxO's stake credential is fixed
  at lock time; whoever holds it controls delegation).

## Implementation

- Validators: `on-chain/validators/vestlock.ak` (Aiken, composes
  `contracts-library-aiken` v0.2.0).
- Transactions: `off-chain/src/vesting.ts` (MeshJS, via
  `@contracts-library/meshjs` v0.2.0 `lockParts` / `claimParts` /
  `cancelParts`) + `off-chain/src/cli.ts` (`lock` / `claim` / `cancel` /
  `status`).
- Compiled validator: `blueprint/plutus.json` (CIP-57 blueprint).
- Tests: `on-chain` (`aiken check`, 15 checks) + `off-chain`
  (`vitest`, unit + devnet round-trip).
