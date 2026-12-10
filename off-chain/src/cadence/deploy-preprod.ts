import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  deserializeAddress,
  MeshWallet,
  type UTxO,
} from "@meshsdk/core";

import { type ChainTxProvider, hasBundledBlueprint } from "../blueprint.js";
import {
  createPayrollStream,
  createTreasurySmartWallet,
  launchCadenceSettings,
  launchWalletConfigSettings,
} from "./protocol.js";
import { createCadenceProvider, resolveCadenceProviderConfig } from "./provider.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const OFF_CHAIN_DIR = resolve(HERE, "..", "..");
const REPO_ROOT = resolve(OFF_CHAIN_DIR, "..");
const ENV_LOCAL_TARGET = resolve(OFF_CHAIN_DIR, ".env");
const DEPLOYMENT_OUT = resolve(REPO_ROOT, "deployments", "preprod.json");

const MIN_DEPLOY_LOVELACE = 30_000_000n;
const DEMO_STREAM_LOVELACE = 20_000_000n;
const THIRTY_DAYS_MS = 30n * 86_400_000n;
const SEVEN_DAYS_MS = 7n * 86_400_000n;
const EXPLORER_TX = "https://preprod.cardanoscan.io/transaction/";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function loadPreprodEnv(): void {
  for (const p of [
    resolve(OFF_CHAIN_DIR, ".env.local"),
    ENV_LOCAL_TARGET,
    resolve(REPO_ROOT, ".env"),
  ]) {
    if (existsSync(p)) loadDotenv({ path: p, override: false });
  }
}

function assertGitignored(filePath: string): void {
  try {
    execFileSync("git", ["check-ignore", "-q", filePath], { cwd: REPO_ROOT });
  } catch {
    throw new Error(`Refusing to write mnemonic: ${filePath} is NOT gitignored.`);
  }
}

function getCommitSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
}

function sumLovelace(utxos: UTxO[]): bigint {
  let total = 0n;
  for (const u of utxos) {
    const ada = u.output.amount.find((a) => a.unit === "lovelace");
    if (ada) total += BigInt(ada.quantity);
  }
  return total;
}

function formatAda(lovelace: bigint): string {
  const whole = lovelace / 1_000_000n;
  const frac = (lovelace % 1_000_000n).toString().padStart(6, "0").slice(0, 2);
  return `${whole}.${frac} tADA`;
}

async function waitForPreprodTx(
  provider: ChainTxProvider,
  txHash: string,
  address: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const [txUtxos, addrUtxos] = await Promise.all([
        provider.fetchUTxOs(txHash),
        provider.fetchAddressUTxOs(address),
      ]);
      if (txUtxos.length > 0 && addrUtxos.some((u) => u.input.txHash === txHash)) return;
    } catch {
      // Not indexed yet.
    }
    await wait(4000);
  }
  throw new Error(`Transaction ${txHash} did not confirm within ${timeoutMs / 1000}s.`);
}

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has("--check");
  const initWallet = args.has("--init-wallet");

  loadPreprodEnv();

  const config = resolveCadenceProviderConfig({
    ...process.env,
    INDEXER_URL: "",
    CARDANO_NETWORK: (process.env.CARDANO_NETWORK ?? "").trim() || "preprod",
  });
  if (config.network !== "preprod") {
    throw new Error(`deploy-preprod targets preprod only (got CARDANO_NETWORK=${config.network}).`);
  }

  const provider = createCadenceProvider(config);
  const proto = await provider.fetchProtocolParameters();
  const endpointLabel = config.kind === "demeter" ? config.redactedUrl : config.kind;
  console.log(`✓ Connected to Cardano Preprod (${endpointLabel}, minFeeA=${proto.minFeeA}).`);

  let rawMnemonic = (process.env.DEPLOYER_MNEMONIC ?? process.env.MNEMONIC ?? "").trim();
  if (!rawMnemonic) {
    if (checkOnly && initWallet) {
      assertGitignored(ENV_LOCAL_TARGET);
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(/\s+/);
      rawMnemonic = words.join(" ");
      appendFileSync(ENV_LOCAL_TARGET, `\nDEPLOYER_MNEMONIC="${rawMnemonic}"\n`, { mode: 0o600 });
      console.log("✓ Generated disposable testnet wallet and saved DEPLOYER_MNEMONIC to off-chain/.env (gitignored).");
    } else {
      console.log("• DEPLOYER_MNEMONIC is not set in off-chain/.env.");
      console.log("  Generate a disposable Preprod wallet with:  just preprod-check --init-wallet");
      return;
    }
  }

  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: rawMnemonic.split(/\s+/) },
  });
  await wallet.init();
  const deployerAddress = await wallet.getChangeAddress();
  const { pubKeyHash: deployerPkh } = deserializeAddress(deployerAddress);
  const utxos = await provider.fetchAddressUTxOs(deployerAddress);
  const balance = sumLovelace(utxos);

  console.log(`  Deployer address: ${deployerAddress}`);
  console.log(`  Balance:          ${formatAda(balance)} (${utxos.length} UTxO(s))`);

  if (checkOnly) {
    if (balance < MIN_DEPLOY_LOVELACE) {
      console.log(`• Fund at least ${formatAda(MIN_DEPLOY_LOVELACE)} before running: just deploy-preprod`);
    } else {
      console.log("✓ Deployer balance is ready. Run `just deploy-preprod` to deploy.");
    }
    return;
  }

  if (!hasBundledBlueprint()) {
    throw new Error("No bundled blueprint found. Run `just build` first.");
  }
  if (balance < MIN_DEPLOY_LOVELACE) {
    throw new Error(
      `Insufficient balance (${formatAda(balance)}). Fund ${deployerAddress} with >= ${formatAda(MIN_DEPLOY_LOVELACE)}.`,
    );
  }

  const ctx = { provider, network: "preprod" as const, wallet };
  const params = { paused: false, protocolFeeBps: 20n, feeTreasury: deployerAddress };

  console.log("1/4 Launching CadenceVault Settings (0.20% fee)...");
  const settingsRes = await launchCadenceSettings({ ...ctx, params, applyDelay: 0 });
  const settingsTx = await signAndSubmit(settingsRes.built);
  await waitForPreprodTx(provider, settingsTx, deployerAddress);
  console.log(`  ✓ Settings tx: ${settingsTx}`);

  console.log("2/4 Launching SmartWallet config Settings (1-of-1)...");
  const walletCfgRes = await launchWalletConfigSettings({
    ...ctx,
    members: [deployerPkh],
    threshold: 1,
    applyDelay: 0,
  });
  const walletCfgTx = await signAndSubmit(walletCfgRes.built);
  await waitForPreprodTx(provider, walletCfgTx, deployerAddress);
  console.log(`  ✓ Wallet config tx: ${walletCfgTx}`);

  console.log("3/4 Minting enterprise SmartWallet...");
  const swRes = await createTreasurySmartWallet({
    ...ctx,
    configSettingsRef: walletCfgRes.settingsRef,
  });
  const swTx = await signAndSubmit(swRes.built);
  await waitForPreprodTx(provider, swTx, deployerAddress);
  console.log(`  ✓ SmartWallet tx: ${swTx}`);

  const benAddr = (process.env.BENEFICIARY_ADDRESS ?? "").trim() || deployerAddress;
  const { pubKeyHash: benPkh, scriptHash: benSh } = deserializeAddress(benAddr);
  const beneficiary = benSh
    ? ({ kind: "script", hash: benSh } as const)
    : ({ kind: "key", hash: benPkh } as const);
  const startTime = BigInt(Math.floor(Date.now() / 1000) * 1000);
  const endTime = startTime + THIRTY_DAYS_MS;
  const recoveryTime = endTime + SEVEN_DAYS_MS;

  console.log("4/4 Creating demo revocable payroll stream (20 tADA, 30 days, 0.20% fee)...");
  const streamRes = await createPayrollStream({
    ...ctx,
    settingsRef: settingsRes.settingsRef,
    params,
    locker: { kind: "key", hash: deployerPkh },
    beneficiary,
    assets: [{ policyId: "", assetName: "", total: DEMO_STREAM_LOVELACE }],
    startTime,
    endTime,
    recoveryTime,
    revocable: true,
  });
  const streamTx = await signAndSubmit(streamRes.built);
  await waitForPreprodTx(provider, streamTx, deployerAddress);
  console.log(`  ✓ Demo stream tx: ${streamTx}`);

  const manifest = {
    network: "preprod",
    deployedAt: new Date().toISOString(),
    commitSha: getCommitSha(),
    settings: {
      policyId: settingsRes.settingsRef.policyId,
      tokenName: settingsRes.settingsRef.tokenName,
      scriptAddress: settingsRes.settingsRef.address,
      txHash: settingsTx,
      feeBps: Number(params.protocolFeeBps),
      feeTreasury: params.feeTreasury,
      explorerUrl: `${EXPLORER_TX}${settingsTx}`,
    },
    smartWallet: {
      configPolicyId: walletCfgRes.settingsRef.policyId,
      configTxHash: walletCfgTx,
      policyId: swRes.policyId,
      scriptAddress: swRes.address,
      txHash: swTx,
      explorerUrl: `${EXPLORER_TX}${swTx}`,
    },
    revocablePayroll: {
      policyId: streamRes.payroll.policyId,
      scriptAddress: streamRes.payroll.address,
    },
    demoStream: {
      streamId: streamRes.streamId,
      txHash: streamTx,
      beneficiary: benAddr,
      locker: deployerAddress,
      totalLovelace: DEMO_STREAM_LOVELACE.toString(),
      startTime: Number(startTime),
      endTime: Number(endTime),
      recoveryTime: Number(recoveryTime),
      revocable: true,
      explorerUrl: `${EXPLORER_TX}${streamTx}`,
    },
  };

  mkdirSync(dirname(DEPLOYMENT_OUT), { recursive: true });
  writeFileSync(DEPLOYMENT_OUT, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`✓ Deployment manifest written to deployments/preprod.json`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
