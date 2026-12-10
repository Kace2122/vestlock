import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  decodeVestingDatum,
  hasBundledBlueprint,
  VestLock,
  type VestingDatum,
} from "./vesting.js";
import { resolveNetwork } from "./node.js";

// End-to-end integration test: a full lock → partial claim → full claim →
// cancel lifecycle against a real local devnet (Yaci DevKit). It is gated so
// it runs ONLY when a devnet is available and the on-chain blueprint has been
// built:
//
//   • INDEXER_URL — written to ../.env by `just -f devnet/Justfile dev`, or
//     exported by the testing component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file
// ends in `.test.ts`, so it is excluded from the library build (tsconfig) and
// never reaches the importable package — only the unit-tested `vesting.ts`
// does.
//
// Schedules are deliberately short (seconds, not days) so the whole lifecycle
// runs in ~1 minute on the devnet's 1-second slots: chain time tracks wall
// time, so waiting in real time advances the schedule.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set). The top-level `just test`
// also runs this suite standalone with no devnet (blank INDEXER_URL) before the
// devnet phase; that skip is expected and must stay green. So strict mode fails
// only when the devnet is up yet the round-trip still can't run (e.g. the
// on-chain blueprint wasn't bundled) — a real, actionable breakage.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("VestLock round-trip on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/**
 * Wait until a submitted tx is on-chain (its outputs are queryable). The
 * indexer returns 404 for a not-yet-included tx, so tolerate errors and retry.
 */
async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet — keep waiting
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed on the devnet in time`);
}

/**
 * Submit a built transaction, retrying once after a short wait if the ledger
 * rejects it as outside its validity interval. MeshJS sets a script spend's
 * invalid-before to the chain tip slot + 1, and the devnet produces one block
 * per second — so a submit that lands inside the same slot is one slot too
 * early (`OutsideValidityInterval`). Waiting for the next slot makes the
 * identical transaction valid; the retry re-submits the same signed bytes
 * (the first attempt never entered the mempool, so there is no double-spend
 * risk). This is a devnet timing race, not a contract failure.
 */
async function submitTx(built: { submit: () => Promise<unknown> }): Promise<void> {
  try {
    await built.submit();
  } catch (e) {
    const msg = String((e as Error)?.message ?? e) + String((e as { cause?: unknown })?.cause ?? "");
    if (!/OutsideValidityInterval|outside the validity interval/i.test(msg)) throw e;
    await wait(2500);
    await built.submit();
  }
}

async function brewedWallet(provider: YaciProvider): Promise<MeshWallet> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await provider.addressTopup(address, "10"); // 10 ADA (collateral)
  await provider.addressTopup(address, "10000"); // 10,000 ADA (funds)
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 2,
  );
  return wallet;
}

async function pkhOf(wallet: MeshWallet): Promise<string> {
  const address = await wallet.getChangeAddress();
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("wallet address has no payment key hash");
  return pubKeyHash;
}

function datumFor(
  beneficiaryPkh: string,
  lockerPkh: string,
  total: bigint,
  startMs: number,
  endMs: number,
  recoveryMs: number,
): VestingDatum {
  return {
    beneficiary: { kind: "key", hash: beneficiaryPkh },
    locker: { kind: "key", hash: lockerPkh },
    vesting: [{ policyId: "", assetName: "", total }],
    startTime: startMs,
    endTime: endMs,
    recoveryTime: recoveryMs,
  };
}

(canRun ? describe : describe.skip)("VestLock round-trip on a Yaci devnet", () => {
  it("locks, partially claims mid-schedule, then fully claims after end", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const locker = await brewedWallet(provider);
    const beneficiary = await brewedWallet(provider);

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );
    const lockerContract = new VestLock({ provider, network, wallet: locker });
    const beneficiaryContract = new VestLock({ provider, network, wallet: beneficiary });

    const scriptAddr = lockerContract.scriptAddress();
    const now = Date.now();
    const datum = datumFor(
      await pkhOf(beneficiary),
      await pkhOf(locker),
      60_000_000n, // 60 ADA
      now - 60_000, // cliff already passed
      now + 60_000, // fully vested in 60 s
      now + 600_000,
    );

    // Lock.
    const lock = await lockerContract.lock(datum);
    await lock.sign();
    await submitTx(lock);
    await confirmed(provider, lock.txHash);

    const vestingUtxo = await lockerContract.findVestingUtxo(lock.txHash);
    expect(vestingUtxo, "the lock tx should produce a vesting UTxO").toBeDefined();
    expect(decodeVestingDatum(vestingUtxo!)).toEqual(datum);

    // Partial claim mid-schedule: a continuation must remain at the script.
    const claim = await beneficiaryContract.claim(vestingUtxo!, datum);
    await claim.sign();
    await submitTx(claim);
    await confirmed(provider, claim.txHash);

    const continuation = await beneficiaryContract.findVestingUtxo(claim.txHash);
    expect(continuation, "partial claim must leave a continuation").toBeDefined();
    const contDatum = decodeVestingDatum(continuation!);
    expect(contDatum).toEqual(datum);
    const contLovelace = BigInt(
      continuation!.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    expect(contLovelace).toBeGreaterThan(0n);
    expect(contLovelace).toBeLessThan(60_000_000n);

    // Wait past end_time, then claim the rest: no continuation remains.
    await wait(65_000);
    const current = await beneficiaryContract.findVestingUtxo(claim.txHash);
    expect(current, "continuation must still be spendable").toBeDefined();
    const full = await beneficiaryContract.claim(current!, datum);
    await full.sign();
    await submitTx(full);
    await confirmed(provider, full.txHash);

    const outs = await provider.fetchUTxOs(full.txHash);
    expect(outs.some((u) => u.output.address === scriptAddr)).toBe(false);
    expect(full.txHash).toMatch(/^[0-9a-f]{64}$/);
  }, 240_000);

  it("locker recovers the remainder after recovery_time", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const locker = await brewedWallet(provider);
    const beneficiary = await brewedWallet(provider);

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );
    const lockerContract = new VestLock({ provider, network, wallet: locker });
    const scriptAddr = lockerContract.scriptAddress();

    const now = Date.now();
    const endMs = now + 6_000;
    const recoveryMs = now + 10_000;
    const datum = datumFor(
      await pkhOf(beneficiary),
      await pkhOf(locker),
      30_000_000n, // 30 ADA
      now - 2_000,
      endMs,
      recoveryMs,
    );

    const lock = await lockerContract.lock(datum);
    await lock.sign();
    await submitTx(lock);
    await confirmed(provider, lock.txHash);

    const vestingUtxo = await lockerContract.findVestingUtxo(lock.txHash);
    expect(vestingUtxo).toBeDefined();

    await wait(14_000); // past recovery_time
    const cancel = await lockerContract.cancel(vestingUtxo!, datum);
    await cancel.sign();
    await submitTx(cancel);
    await confirmed(provider, cancel.txHash);

    const outs = await provider.fetchUTxOs(cancel.txHash);
    expect(outs.some((u) => u.output.address === scriptAddr)).toBe(false);
    expect(cancel.txHash).toMatch(/^[0-9a-f]{64}$/);
  }, 240_000);
});
