import { describe, expect, it } from "vitest";

import {
  bundledScriptMatchesLibrary,
  decodeVestingDatum,
  decodeVestingDatumData,
  getBundledValidatorCode,
  hasBundledBlueprint,
  lockParts,
  phaseAt,
  requiredRemainder,
  teamVestingDatum,
  vestedQuantity,
  vestingDatumToData,
  vestingScript,
  type UTxO,
  type VestingDatum,
} from "./vesting.js";
import { applyCborEncoding, serializeData } from "@meshsdk/core";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so the blueprint tests run only once the
// on-chain component has been built. The schedule/datum tests need no wallet
// or network — they are pure.
const bundled = hasBundledBlueprint();

const BENEFICIARY = "11".repeat(28);
const LOCKER = "44".repeat(28);

function datumAt(now: number): VestingDatum {
  return teamVestingDatum({
    beneficiaryPkh: BENEFICIARY,
    lockerPkh: LOCKER,
    lovelace: 100_000_000n, // 100 ADA
    cliffDays: 180,
    vestingDays: 720,
    recoveryDays: 90,
    nowMs: now,
  });
}

describe("VestLock schedules", () => {
  it("builds a cliff schedule: start = now + cliff, end = start + vesting", () => {
    const now = 1_700_000_000_000;
    const d = datumAt(now);
    expect(d.startTime).toBe(now + 180 * 86_400_000);
    expect(d.endTime).toBe(d.startTime + 720 * 86_400_000);
    expect(d.recoveryTime).toBe(d.endTime + 90 * 86_400_000);
    expect(d.beneficiary).toEqual({ kind: "key", hash: BENEFICIARY });
    expect(d.locker).toEqual({ kind: "key", hash: LOCKER });
    expect(d.vesting).toEqual([
      { policyId: "", assetName: "", total: 100_000_000n },
    ]);
  });

  it("rejects a zero-day vesting window", () => {
    expect(() =>
      teamVestingDatum({
        beneficiaryPkh: BENEFICIARY,
        lockerPkh: LOCKER,
        lovelace: 100n,
        cliffDays: 0,
        vestingDays: 0,
        recoveryDays: 1,
      }),
    ).toThrow(/vestingDays/);
  });

  it("rejects a non-positive lock amount", () => {
    expect(() =>
      teamVestingDatum({
        beneficiaryPkh: BENEFICIARY,
        lockerPkh: LOCKER,
        lovelace: 0n,
        cliffDays: 0,
        vestingDays: 10,
        recoveryDays: 1,
      }),
    ).toThrow(/lovelace/);
  });

  it("vests nothing at the cliff, half at the midpoint, all at the end", () => {
    const d = datumAt(0);
    expect(vestedQuantity(100n, d.startTime, d.endTime, d.startTime)).toBe(0n);
    expect(
      vestedQuantity(
        100n,
        d.startTime,
        d.endTime,
        d.startTime + (d.endTime - d.startTime) / 2,
      ),
    ).toBe(50n);
    expect(vestedQuantity(100n, d.startTime, d.endTime, d.endTime)).toBe(100n);
    expect(vestedQuantity(100n, d.startTime, d.endTime, d.endTime + 1)).toBe(100n);
  });

  it("floors the vested amount (never over-releases)", () => {
    // 100 over 3 ms: at +1ms the real value is 33.33…; floored to 33.
    expect(vestedQuantity(100n, 1000, 1003, 1001)).toBe(33n);
  });

  it("phases: cliff → vesting → vested → recoverable", () => {
    const d = datumAt(0);
    expect(phaseAt(d, d.startTime)).toBe("cliff");
    expect(phaseAt(d, d.startTime + 1)).toBe("vesting");
    expect(phaseAt(d, d.endTime)).toBe("vested");
    expect(phaseAt(d, d.recoveryTime)).toBe("vested");
    expect(phaseAt(d, d.recoveryTime + 1)).toBe("recoverable");
  });

  it("requiredRemainder drops to empty once fully vested", () => {
    const d = datumAt(0);
    const mid = requiredRemainder(d, d.startTime + (d.endTime - d.startTime) / 2);
    expect(mid).toEqual([{ policyId: "", assetName: "", total: 50_000_000n }]);
    expect(requiredRemainder(d, d.endTime)).toEqual([]);
  });

  it("lockParts rejects a malformed schedule", () => {
    const d = datumAt(0);
    expect(() =>
      lockParts({ datum: { ...d, endTime: d.startTime }, networkId: 0 }),
    ).toThrow(/startTime < endTime/);
  });

  it("lockParts rejects an underfunded lock", () => {
    const d = datumAt(0);
    expect(() =>
      lockParts({
        datum: d,
        lockAssets: [{ unit: "lovelace", quantity: "1" }],
        networkId: 0,
      }),
    ).toThrow(/short of the datum totals/);
  });

  it("datum encodes and decodes round-trip (key + script credentials)", () => {
    const d: VestingDatum = {
      beneficiary: { kind: "script", hash: "22".repeat(28) },
      locker: { kind: "key", hash: LOCKER },
      vesting: [
        { policyId: "", assetName: "", total: 100n },
        { policyId: "33".repeat(28), assetName: "544f4b454e", total: 10n },
      ],
      startTime: 1000,
      endTime: 2000,
      recoveryTime: 3000,
    };
    // Encode with the library encoder, decode with our decoder — the same
    // pair `status` uses on a real chain UTxO (via deserializeDatum).
    expect(decodeVestingDatumData(vestingDatumToData(d))).toEqual(d);
  });

  it("datum survives a real CBOR round-trip through decodeVestingDatum", () => {
    const d = datumAt(1_700_000_000_000);
    // Serialize the datum to CBOR hex exactly as it would sit in a UTxO's
    // inline datum on chain, then decode it back through the production path.
    const cborHex = serializeData(vestingDatumToData(d));
    const utxo = {
      input: { txHash: "00".repeat(32), outputIndex: 0 },
      output: {
        address: "addr_test1qpzry9x8gf2k8",
        amount: [{ unit: "lovelace", quantity: "2000000" }],
        plutusData: cborHex,
      },
    } as unknown as UTxO;
    expect(decodeVestingDatum(utxo)).toEqual(d);
  });
});

describe("VestLock blueprint", () => {
  it.runIf(bundled)(
    "bundles the vestlock spending validator from the blueprint",
    () => {
      const code = getBundledValidatorCode();
      expect(code.length).toBeGreaterThan(0);
    },
  );

  it.runIf(bundled)(
    "our compiled script is byte-identical to the ContractsLibrary reference",
    () => {
      expect(bundledScriptMatchesLibrary()).toBe(true);
      expect(applyCborEncoding(getBundledValidatorCode())).toBe(
        vestingScript().code,
      );
    },
  );
});
