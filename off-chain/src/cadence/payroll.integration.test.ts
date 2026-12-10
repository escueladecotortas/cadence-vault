import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  deserializeAddress,
  MeshWallet,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../blueprint.js";
import { waitForTx } from "../node.js";
import { chainTime } from "../settings.js";
import { parseStreamDatum } from "./encoders.js";
import {
  claimPayrollStream,
  createPayrollStream,
  createTreasurySmartWallet,
  launchCadenceSettings,
  launchWalletConfigSettings,
  revokeAndSettleStream,
} from "./protocol.js";
import { resolveCadenceNetwork, resolveCadenceProviderConfig } from "./provider.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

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
  throw new Error("Timed out waiting for Yaci DevKit state.");
}

async function topupWithRetry(
  provider: YaciProvider,
  address: string,
  ada: string,
  tries = 12,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      await provider.addressTopup(address, ada);
      return;
    } catch (err) {
      if (i === tries - 1) throw err;
      await wait(2500);
    }
  }
}

async function createFundedWallet(provider: YaciProvider, topups: string[]) {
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
  for (const ada of topups) {
    await topupWithRetry(provider, address, ada);
  }
  if (topups.length > 0) {
    await poll(
      () => provider.fetchAddressUTxOs(address),
      (utxos) => utxos.length >= topups.length,
    );
  }
  const { pubKeyHash } = deserializeAddress(address);
  return { wallet, address, pubKeyHash };
}

(canRun ? describe : describe.skip)("CadenceVault full lifecycle on Yaci DevKit", () => {
  it("runs Settings -> SmartWallet -> CreateStream (0.20% fee) -> ClaimPartial -> RevokeAndSettle + negative rejection", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const providerCfg = resolveCadenceProviderConfig({
      INDEXER_URL: indexerUrl,
      YACI_ADMIN_URL: adminUrl,
      CARDANO_NETWORK: "preprod",
    });
    const network = await resolveCadenceNetwork(providerCfg, provider);

    const employer = await createFundedWallet(provider, ["10", "10000", "10000"]);
    const beneficiary = await createFundedWallet(provider, ["10", "500"]);
    const treasury = await createFundedWallet(provider, []);

    const employerCtx = { provider, network, wallet: employer.wallet };
    const beneficiaryCtx = { provider, network, wallet: beneficiary.wallet };

    // 1. Launch CadenceVault Settings (0.20% fee, paused: false).
    const cadenceParams = {
      paused: false,
      protocolFeeBps: 20n,
      feeTreasury: treasury.address,
    };
    const settingsRes = await launchCadenceSettings({
      ...employerCtx,
      params: cadenceParams,
      applyDelay: 0,
    });
    await waitForTx(provider, await signAndSubmit(settingsRes.built), employer.address);

    // 2. Deploy employer SmartWallet (contracts-library composition).
    const walletCfgRes = await launchWalletConfigSettings({
      ...employerCtx,
      members: [employer.pubKeyHash],
      threshold: 1,
      applyDelay: 0,
    });
    await waitForTx(provider, await signAndSubmit(walletCfgRes.built), employer.address);

    const smartWalletRes = await createTreasurySmartWallet({
      ...employerCtx,
      configSettingsRef: walletCfgRes.settingsRef,
    });
    await waitForTx(provider, await signAndSubmit(smartWalletRes.built), employer.address);
    expect(smartWalletRes.address.startsWith("addr_test1")).toBe(true);
    const swUtxos = await provider.fetchAddressUTxOs(
      smartWalletRes.address,
      smartWalletRes.policyId + smartWalletRes.walletTokenName,
    );
    expect(swUtxos.length).toBe(1);

    // 3. Create revocable payroll stream (50 ADA, 0.20% fee = 100_000 lovelace).
    const now = await chainTime(provider);
    const startTime = BigInt(now - 60_000);
    const endTime = BigInt(now + 120_000);
    const recoveryTime = BigInt(now + 300_000);

    const createRes = await createPayrollStream({
      ...employerCtx,
      settingsRef: settingsRes.settingsRef,
      params: cadenceParams,
      locker: { kind: "key", hash: employer.pubKeyHash },
      beneficiary: { kind: "key", hash: beneficiary.pubKeyHash },
      assets: [{ policyId: "", assetName: "", total: 50_000_000n }],
      startTime,
      endTime,
      recoveryTime,
      revocable: true,
    });
    const createTxHash = await signAndSubmit(createRes.built);
    await waitForTx(provider, createTxHash, employer.address);

    // Verify 3a: Protocol treasury received the tagged 0.20% creation fee UTxO.
    const treasuryUtxos = await poll(
      () => provider.fetchAddressUTxOs(treasury.address),
      (u) => u.length >= 1,
    );
    expect(treasuryUtxos[0]?.output.plutusData).toBeDefined();

    // Verify 3b: Stream UTxO exists at revocable_payroll with Beacon NFT & valid datum.
    const beaconUnit = createRes.payroll.policyId + createRes.streamId;
    const streamUtxos = await poll(
      () => provider.fetchAddressUTxOs(createRes.payroll.address, beaconUnit),
      (u) => u.length === 1,
    );
    const initialStreamUtxo = streamUtxos[0]!;
    const decoded = parseStreamDatum(initialStreamUtxo.output.plutusData!, 0);
    expect(decoded.streamId).toBe(createRes.streamId);
    expect(decoded.feeBps).toBe(20n);

    // 4. Negative test: unauthorized wallet (employer) attempting Claim must be rejected on-chain.
    await expect(
      (async () => {
        const unauth = await claimPayrollStream({
          ...employerCtx,
          settingsRef: settingsRes.settingsRef,
          streamUtxo: initialStreamUtxo,
        });
        await signAndSubmit(unauth.built);
      })(),
    ).rejects.toThrow();

    // 5. Partial Claim by beneficiary (no Settings reference input).
    const claimRes = await claimPayrollStream({
      ...beneficiaryCtx,
      settingsRef: settingsRes.settingsRef,
      streamUtxo: initialStreamUtxo,
    });
    expect(claimRes.isFullClaim).toBe(false);
    const claimTxHash = await signAndSubmit(claimRes.built);
    await waitForTx(provider, claimTxHash, beneficiary.address);

    // Verify continuation UTxO keeps Beacon NFT and reduced ADA balance.
    const contUtxos = await poll(
      () => provider.fetchAddressUTxOs(createRes.payroll.address, beaconUnit),
      (u) => u.length === 1 && u[0]!.input.txHash === claimTxHash,
    );
    const contStreamUtxo = contUtxos[0]!;
    const contAda = BigInt(
      contStreamUtxo.output.amount.find((a) => a.unit === "lovelace")!.quantity,
    );
    expect(contAda).toBeLessThan(50_000_000n);

    // 6. Atomic RevokeAndSettle by employer within a 60s window (no Settings ref).
    const revokeRes = await revokeAndSettleStream({
      ...employerCtx,
      settingsRef: settingsRes.settingsRef,
      streamUtxo: contStreamUtxo,
      beneficiaryAddress: beneficiary.address,
      lockerReturnAddress: employer.address,
      windowMs: 60_000,
    });
    const revokeTxHash = await signAndSubmit(revokeRes.built);
    await waitForTx(provider, revokeTxHash, employer.address);

    // Verify Beacon NFT burned (0 UTxOs remain at payroll address with beaconUnit).
    const remaining = await poll(
      () => provider.fetchAddressUTxOs(createRes.payroll.address, beaconUnit),
      (u) => u.length === 0,
    );
    expect(remaining.length).toBe(0);

    // Verify beneficiary received tagged settlement output from revokeTxHash.
    const benUtxos = await poll(
      () => provider.fetchAddressUTxOs(beneficiary.address),
      (u) => u.some((x) => x.input.txHash === revokeTxHash && x.output.plutusData !== undefined),
    );
    expect(benUtxos.some((x) => x.input.txHash === revokeTxHash)).toBe(true);
  }, 600_000);
});
