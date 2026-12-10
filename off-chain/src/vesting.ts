import {
  applyCborEncoding,
  BuiltTx,
  BuiltinByteString,
  ConStr,
  deserializeDatum,
  IFetcher,
  ISubmitter,
  Integer,
  List,
  NetworkInput,
  TxBuilder,
  TxWallet,
  UTxO,
} from "@meshsdk/core";
import {
  cancelParts,
  claimParts,
  lockParts,
  requiredRemainder,
  sortVestingBundle,
  vestedQuantity,
  vestingDatumToData,
  vestingScript,
  vestingScriptAddress,
  type Credential,
  type VestedAsset,
  type VestingDatum,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the VestLock vesting contract. This
// module has no Node-only dependencies (no `fs`), so it is safe to import in a
// browser frontend as well as a backend.
//
// Two layers compose here, exactly as ContractsLibrary intends:
//   • On-chain, our Aiken validator (`on-chain/validators/vestlock.ak`) is a
//     thin wrapper over the library's `linear` predicates — it compiles to the
//     SAME script hash as the library's reference validator (verified by
//     `bundledScriptMatchesLibrary()` below).
//   • Off-chain, the transaction builders come straight from
//     `@contracts-library/meshjs` (`lockParts` / `claimParts` / `cancelParts`).
//     VestLock adds the product surface on top: cliff schedules, datum
//     decoding, status reporting, and a CLI.

export {
  cancelParts,
  claimParts,
  lockParts,
  requiredRemainder,
  sortVestingBundle,
  vestedQuantity,
  vestingDatumToData,
  vestingScript,
  vestingScriptAddress,
  type Credential,
  type VestedAsset,
  type VestingDatum,
};

/** Plutus language version the on-chain validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

// Aiken prefixes validator titles with their module name, e.g.
// "vestlock.vestlock.spend". We match on the "<validator>.<purpose>" suffix so
// the lookup is independent of the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** Compiled code of our `vestlock` spending validator from the blueprint. */
export function getBundledValidatorCode(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return findValidator(bundledBlueprint, "vestlock.spend");
}

/**
 * Cross-check that the on-chain component we built and the off-chain builders
 * we call agree: our compiled `vestlock` script, double-CBOR-encoded the way
 * MeshJS expects, must equal the script `@contracts-library/meshjs` pins.
 * True means lock/claim/cancel transactions spend at OUR validator's address.
 */
export function bundledScriptMatchesLibrary(): boolean {
  if (bundledBlueprint === null) return false;
  try {
    return (
      applyCborEncoding(getBundledValidatorCode()) === vestingScript().code
    );
  } catch {
    return false;
  }
}

/** Bech32 address of the vesting script for the given network id (0 = test). */
export function vestLockAddress(networkId = 0): string {
  return vestingScriptAddress(networkId);
}

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

export type TeamVestingInput = {
  /** Beneficiary's payment key hash (56 hex chars). */
  beneficiaryPkh: string;
  /** Locker's payment key hash (56 hex chars). */
  lockerPkh: string;
  /** Lovelace to vest (ada only; the cliff/linear schedule is the product). */
  lovelace: bigint;
  /** Days after lock time before anything vests (the cliff). */
  cliffDays: number;
  /** Days of linear release after the cliff. */
  vestingDays: number;
  /** Days after vesting ends before the locker may recover the remainder. */
  recoveryDays: number;
  /** Lock time in POSIX ms; defaults to now. */
  nowMs?: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Build a team-vesting datum from human terms: a cliff, then a linear release,
 * then a locker-recovery window. The cliff IS `startTime` — the library's
 * linear schedule releases nothing before it, then releases linearly until
 * `endTime`, so no on-chain change is needed to offer cliffs.
 */
export function teamVestingDatum(input: TeamVestingInput): VestingDatum {
  const { cliffDays, vestingDays, recoveryDays } = input;
  for (const [name, v] of [
    ["cliffDays", cliffDays],
    ["vestingDays", vestingDays],
    ["recoveryDays", recoveryDays],
  ] as const) {
    if (!Number.isFinite(v) || v < 0) {
      throw new Error(`Invalid ${name}: must be a non-negative number of days`);
    }
  }
  if (vestingDays === 0) {
    throw new Error("Invalid vestingDays: linear release needs at least some days");
  }
  if (input.lovelace <= 0n) {
    throw new Error("Invalid lovelace: must lock a positive amount");
  }
  const now = input.nowMs ?? Date.now();
  const startTime = now + cliffDays * DAY_MS;
  const endTime = startTime + vestingDays * DAY_MS;
  const recoveryTime = endTime + recoveryDays * DAY_MS;
  return {
    beneficiary: { kind: "key", hash: input.beneficiaryPkh.toLowerCase() },
    locker: { kind: "key", hash: input.lockerPkh.toLowerCase() },
    vesting: [{ policyId: "", assetName: "", total: input.lovelace }],
    startTime,
    endTime,
    recoveryTime,
  };
}

/** Schedule phase of an instance at `now` (POSIX ms). */
export type VestingPhase = "cliff" | "vesting" | "vested" | "recoverable";

export function phaseAt(datum: VestingDatum, now: number): VestingPhase {
  if (now <= datum.startTime) return "cliff";
  if (now < datum.endTime) return "vesting";
  if (now <= datum.recoveryTime) return "vested";
  return "recoverable";
}

// ---------------------------------------------------------------------------
// Datum decoding
// ---------------------------------------------------------------------------

/**
 * MeshJS Data comes in two shapes: the builder form (`mConStr0(...)`:
 * `{ alternative, fields }`, raw arrays, raw ints) and the deserialized JSON
 * form (`deserializeDatum`: `{ constructor: "0n", fields }`, `{ list }`,
 * `{ int: "100n" }`, `{ bytes }`). The decoder below accepts both, so it
 * works on a datum built in-memory and on one read back from the chain.
 */
function constrAlt(c: { alternative?: unknown; constructor?: unknown }): number {
  if (typeof c.alternative === "number") return c.alternative;
  return Number.parseInt(String(c.constructor), 10);
}

function asList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : (v as List).list;
}

function asInt(v: unknown): bigint {
  if (typeof v === "object" && v !== null && "int" in v) {
    return BigInt(String((v as Integer).int).replace(/n$/, ""));
  }
  return BigInt(v as string | number | bigint);
}

function asBytes(v: unknown): string {
  if (typeof v === "object" && v !== null && "bytes" in v) {
    return (v as BuiltinByteString).bytes;
  }
  return String(v);
}

function decodeCredential(data: unknown): Credential {
  const c = data as ConStr & { constructor?: unknown };
  if (typeof c !== "object" || c === null || !("fields" in c)) {
    throw new Error("Invalid datum: credential is not a Constr");
  }
  const hash = asBytes(c.fields[0]);
  const alt = constrAlt(c);
  if (alt === 0) return { kind: "key", hash };
  if (alt === 1) return { kind: "script", hash };
  throw new Error(`Invalid datum: unknown credential constructor ${alt}`);
}

function decodeVestedAsset(data: unknown): VestedAsset {
  const c = data as ConStr & { constructor?: unknown };
  return {
    policyId: asBytes(c.fields[0]),
    assetName: asBytes(c.fields[1]),
    total: asInt(c.fields[2]),
  };
}

/**
 * Decode an already-deserialized datum `Data` value into a `VestingDatum`.
 * Layout (must match `vestingDatumToData`): Constr 0 [beneficiary, locker,
 * [VestedAsset], startTime, endTime, recoveryTime].
 */
export function decodeVestingDatumData(data: unknown): VestingDatum {
  const datum = data as ConStr & { constructor?: unknown };
  if (
    typeof datum !== "object" ||
    datum === null ||
    !("fields" in datum) ||
    constrAlt(datum) !== 0 ||
    datum.fields.length !== 6
  ) {
    throw new Error("UTxO datum is not a VestingDatum");
  }
  const [beneficiary, locker, vesting, startTime, endTime, recoveryTime] =
    datum.fields;
  return {
    beneficiary: decodeCredential(beneficiary),
    locker: decodeCredential(locker),
    vesting: asList(vesting).map(decodeVestedAsset),
    startTime: Number(asInt(startTime)),
    endTime: Number(asInt(endTime)),
    recoveryTime: Number(asInt(recoveryTime)),
  };
}

/**
 * Decode the inline datum of a vesting UTxO back into a `VestingDatum`.
 */
export function decodeVestingDatum(utxo: UTxO): VestingDatum {
  if (!utxo.output.plutusData) {
    throw new Error("UTxO carries no inline datum");
  }
  return decodeVestingDatumData(deserializeDatum<ConStr>(utxo.output.plutusData));
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

/**
 * Where the contract reads the chain and sends transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both.
 */
export type VestLockProvider = IFetcher & ISubmitter;

export type VestLockInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give a MeshWallet the same provider object: its UTxO reads are cached for
   * 10 s, and a submit through this provider clears that cache.
   */
  provider: VestLockProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /**
   * The wallet that pays, gets the change, and signs: a MeshWallet (backend)
   * or a CIP-30 wallet API (frontend).
   */
  wallet: TxWallet;
};

export type VestingStatus = {
  datum: VestingDatum;
  phase: VestingPhase;
  /** Per-asset vested / remaining quantities at `now`. */
  assets: {
    policyId: string;
    assetName: string;
    total: bigint;
    vested: bigint;
    remaining: bigint;
  }[];
};

export class VestLock {
  private readonly provider: VestLockProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  readonly networkId: 0 | 1;

  constructor(input: VestLockInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    // One builder builds every transaction. It reads protocol parameters and
    // cost models from the provider, and works out the scripts' execution
    // units with Mesh's local evaluator: no provider evaluation endpoint needed.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.networkId =
      typeof input.network === "string" && input.network === "mainnet" ? 1 : 0;
  }

  /** The vesting script address for this network. */
  scriptAddress(): string {
    return vestLockAddress(this.networkId);
  }

  /**
   * Build a transaction that locks `datum`'s bundle at the vesting script.
   * Returns the built, UNSIGNED transaction: `await built.sign()` then
   * `await built.submit()` (the wallet signs), or hand `built.tx` to your own
   * signer.
   */
  lock = async (datum: VestingDatum): Promise<BuiltTx> => {
    return this.builder.build(lockParts({ datum, networkId: this.networkId }), {
      payer: this.wallet,
    });
  };

  /**
   * Build a transaction that claims whatever has vested by `validFrom`
   * (POSIX ms; defaults to now). Partial before `endTime` (a continuation
   * keeps the remainder under the same datum), full at/after `endTime`.
   * The wallet must be the beneficiary.
   */
  claim = async (
    vestingUtxo: UTxO,
    datum: VestingDatum,
    validFrom: number = Date.now(),
  ): Promise<BuiltTx> => {
    return this.builder.build(
      claimParts({ vestingUtxo, datum, validFrom }),
      { payer: this.wallet },
    );
  };

  /**
   * Build a transaction that recovers the remainder after `recoveryTime`.
   * `validFrom` must be strictly after `datum.recoveryTime`. The wallet must
   * be the locker.
   */
  cancel = async (
    vestingUtxo: UTxO,
    datum: VestingDatum,
    validFrom: number = Date.now(),
  ): Promise<BuiltTx> => {
    return this.builder.build(
      cancelParts({ vestingUtxo, datum, validFrom }),
      { payer: this.wallet },
    );
  };

  /**
   * Find the vesting UTxO produced by a `lock` transaction: the output at the
   * script address carrying an inline datum.
   */
  findVestingUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find(
      (u) =>
        u.output.plutusData !== undefined &&
        u.output.address === this.scriptAddress(),
    );
  };

  /**
   * Status of a vesting instance at `now`: phase, and per-asset vested /
   * remaining amounts. Pure schedule math — no chain access beyond the datum
   * already decoded from the UTxO.
   */
  status(datum: VestingDatum, now: number = Date.now()): VestingStatus {
    return {
      datum,
      phase: phaseAt(datum, now),
      assets: datum.vesting.map((a) => {
        const vested = vestedQuantity(a.total, datum.startTime, datum.endTime, now);
        return {
          policyId: a.policyId,
          assetName: a.assetName,
          total: a.total,
          vested,
          remaining: a.total - vested,
        };
      }),
    };
  }

  /** Remainder that must stay locked in a continuation at `now`. */
  remainder(datum: VestingDatum, now: number = Date.now()): VestedAsset[] {
    return requiredRemainder(datum, now);
  }
}
