import { deserializeAddress } from "@meshsdk/core";

import {
  bundledScriptMatchesLibrary,
  decodeVestingDatum,
  hasBundledBlueprint,
  teamVestingDatum,
  vestLockAddress,
  vestingScriptAddress,
} from "./vesting.js";
import { createVestLockFromEnv, loadEnv, topupOnDevnet } from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the lock / claim /
// cancel / status commands. It submits real transactions when the blueprint
// is bundled and the required environment variables are present, and degrades
// to guidance otherwise. The blueprint is bundled from ../blueprint/plutus.json
// before this runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                              # status
//   npx tsx src/cli.ts address
//   npx tsx src/cli.ts lock <beneficiary> <lovelace> [--cliff-days N] [--vesting-days N] [--recovery-days N]
//   npx tsx src/cli.ts claim <lockTxHash>
//   npx tsx src/cli.ts cancel <lockTxHash>
//   npx tsx src/cli.ts status <lockTxHash>
//
// <beneficiary> is a 56-hex payment key hash or a bech32 address.
// The locker's key is the wallet's own (MNEMONIC in the environment).

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  console.log("Bundled on-chain blueprint:");
  console.log(
    `  vestlock (spend) matches ContractsLibrary reference script: ${bundledScriptMatchesLibrary() ? "yes" : "NO — rebuild on-chain"}`,
  );
  console.log(`  vesting script address (testnet): ${vestLockAddress(0)}`);
  console.log(`  vesting script address (mainnet): ${vestLockAddress(1)}`);
  console.log("");

  const env = loadEnv();
  if (env.ok) {
    console.log("Environment ready.");
    console.log("Run a transaction:");
    console.log("  npx tsx src/cli.ts lock <beneficiary> <lovelace> [--cliff-days 180] [--vesting-days 720] [--recovery-days 90]");
    console.log("  npx tsx src/cli.ts claim <lockTxHash>");
    console.log("  npx tsx src/cli.ts cancel <lockTxHash>");
    console.log("  npx tsx src/cli.ts status <lockTxHash>");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv() {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

/** Accept a 56-hex payment key hash or a bech32 address; return the pkh. */
function toPkh(input: string): string {
  if (/^[0-9a-fA-F]{56}$/.test(input)) return input.toLowerCase();
  const { pubKeyHash } = deserializeAddress(input);
  if (!pubKeyHash) {
    throw new Error(
      `Cannot derive a payment key hash from "${input}": pass a 56-hex pkh or a bech32 address.`,
    );
  }
  return pubKeyHash;
}

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

async function lock(
  beneficiary: string,
  lovelace: string,
  args: string[],
): Promise<void> {
  const env = requireEnv();
  const { contract, wallet, provider } = await createVestLockFromEnv({ env });

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);

  const lockerPkh = toPkh(address);
  const datum = teamVestingDatum({
    beneficiaryPkh: toPkh(beneficiary),
    lockerPkh,
    lovelace: BigInt(lovelace),
    cliffDays: Number(flagValue(args, "cliff-days") ?? 180),
    vestingDays: Number(flagValue(args, "vesting-days") ?? 720),
    recoveryDays: Number(flagValue(args, "recovery-days") ?? 90),
  });

  const built = await contract.lock(datum);
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;

  console.log(`Vesting locked: ${Number(lovelace) / 1_000_000} ADA`);
  console.log(`  beneficiary: ${beneficiary}`);
  console.log(`  cliff ends:  ${new Date(datum.startTime).toISOString()}`);
  console.log(`  fully vested: ${new Date(datum.endTime).toISOString()}`);
  console.log(`  recoverable:  ${new Date(datum.recoveryTime).toISOString()}`);
  console.log(`  script: ${vestingScriptAddress(contract.networkId)}`);
  console.log(`  tx: ${txHash}`);
  console.log("Claim it (as the beneficiary) with:");
  console.log(`  npx tsx src/cli.ts claim ${txHash}`);
}

async function loadVesting(lockTxHash: string) {
  const env = requireEnv();
  const { contract } = await createVestLockFromEnv({ env });
  const utxo = await contract.findVestingUtxo(lockTxHash);
  if (utxo === undefined) {
    throw new Error(
      `No vesting UTxO (output with an inline datum at the script address) found in tx ${lockTxHash}.`,
    );
  }
  return { contract, utxo, datum: decodeVestingDatum(utxo) };
}

async function claim(lockTxHash: string): Promise<void> {
  const { contract, utxo, datum } = await loadVesting(lockTxHash);
  const st = contract.status(datum);
  const claimable = st.assets.reduce((s, a) => s + a.vested, 0n);
  if (claimable === 0n) {
    console.log(`Nothing vested yet (phase: ${st.phase}).`);
    console.log(`  cliff ends: ${new Date(datum.startTime).toISOString()}`);
    return;
  }
  const built = await contract.claim(utxo, datum);
  await built.sign();
  await built.submit();
  console.log(`Claimed ${claimable} lovelace of vested funds (phase: ${st.phase}).`);
  console.log(`  tx: ${built.txHash}`);
}

async function cancel(lockTxHash: string): Promise<void> {
  const { contract, utxo, datum } = await loadVesting(lockTxHash);
  const st = contract.status(datum);
  if (st.phase !== "recoverable") {
    console.log(`Not recoverable yet (phase: ${st.phase}).`);
    console.log(`  recoverable after: ${new Date(datum.recoveryTime).toISOString()}`);
    return;
  }
  const built = await contract.cancel(utxo, datum);
  await built.sign();
  await built.submit();
  console.log("Remainder recovered to the locker.");
  console.log(`  tx: ${built.txHash}`);
}

async function showStatus(lockTxHash: string): Promise<void> {
  const { contract, datum } = await loadVesting(lockTxHash);
  const st = contract.status(datum);
  const fmt = (ms: number) => new Date(ms).toISOString();
  console.log(`Vesting instance ${lockTxHash.slice(0, 16)}… — phase: ${st.phase}`);
  console.log(`  beneficiary: ${datum.beneficiary.kind}:${datum.beneficiary.hash}`);
  console.log(`  locker:      ${datum.locker.kind}:${datum.locker.hash}`);
  console.log(`  cliff ends:  ${fmt(datum.startTime)}`);
  console.log(`  fully vested: ${fmt(datum.endTime)}`);
  console.log(`  recoverable:  ${fmt(datum.recoveryTime)}`);
  for (const a of st.assets) {
    const unit = a.policyId === "" ? "lovelace" : a.policyId + a.assetName;
    console.log(
      `  ${unit}: total ${a.total}, vested ${a.vested}, remaining ${a.remaining}`,
    );
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      if (args.length === 0) {
        printStatus();
      } else {
        await showStatus(args[0]!);
      }
      break;
    case "address":
      console.log(`testnet: ${vestLockAddress(0)}`);
      console.log(`mainnet: ${vestLockAddress(1)}`);
      break;
    case "lock":
      if (args.length < 2) {
        throw new Error(
          "usage: lock <beneficiary-pkh-or-address> <lovelace> [--cliff-days N] [--vesting-days N] [--recovery-days N]",
        );
      }
      await lock(args[0]!, args[1]!, args.slice(2));
      break;
    case "claim":
      if (args.length < 1) throw new Error("usage: claim <lockTxHash>");
      await claim(args[0]!);
      break;
    case "cancel":
      if (args.length < 1) throw new Error("usage: cancel <lockTxHash>");
      await cancel(args[0]!);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | address | lock | claim | cancel`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
