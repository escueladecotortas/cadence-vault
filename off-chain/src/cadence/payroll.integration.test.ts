import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  deserializeAddress,
  MeshWallet,
  mint,
  output,
  type PartEntry,
  referenceInput,
  spend,
  TxBuilder,
  validity,
  YaciProvider,
} from "@meshsdk/core";
import {
  authorizationParts,
  nftNameFromRef,
  outputRefToData,
  slotStart,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { findSettingsUtxo, hasBundledBlueprint } from "../blueprint.js";
import { waitForTx } from "../node.js";
import { chainTime } from "../settings.js";
import {
  burnStreamRedeemer,
  claimRedeemer,
  mintStreamRedeemer,
  parseStreamDatum,
  revokeAndSettleRedeemer,
  streamDatumToData,
} from "./encoders.js";
import {
  claimPayrollStream,
  createPayrollStream,
  createTreasurySmartWallet,
  launchCadenceSettings,
  launchWalletConfigSettings,
  revokeAndSettleStream,
} from "./protocol.js";
import { resolveCadenceNetwork, resolveCadenceProviderConfig } from "./provider.js";
import { computeRevokeSplit, vestedQuantity } from "./types.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ADVERSARIAL_EX_UNITS = { mem: 1_500_000, steps: 500_000_000 };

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
  it("runs Settings -> SmartWallet -> CreateStream -> 4 adversarial node rejections -> ClaimPartial -> RevokeAndSettle", async () => {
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

    async function assertNodeRejectsForgedTx(
      label: string,
      parts: PartEntry[],
      payer: MeshWallet,
    ) {
      // Bypass client-side OfflineEvaluatorScalus so the forged transaction reaches
      // the live Cardano node in Yaci DevKit and is rejected on-chain by Plutus V3.
      const rawBuilder = new TxBuilder({ network, provider, evaluator: null });
      const built = await rawBuilder.build(parts, { payer });
      expect(built.txHash).toMatch(/^[0-9a-f]{64}$/);
      await built.sign();

      let rejection: unknown;
      try {
        await built.submit();
      } catch (err) {
        rejection = err;
      }
      expect(rejection, `${label}: expected Cardano node to reject forged tx`).toBeDefined();

      // Traverse Error.cause chain to inspect the raw Cardano node ledger error.
      const errorChain: string[] = [];
      let cur: unknown = rejection;
      for (let i = 0; i < 6 && cur !== undefined && cur !== null; i++) {
        if (cur instanceof Error) {
          const code = (cur as { code?: unknown }).code;
          errorChain.push(code ? `[${String(code)}] ${cur.message}` : cur.message);
          cur = (cur as { cause?: unknown }).cause;
        } else if (typeof cur === "string") {
          errorChain.push(cur);
          break;
        } else {
          errorChain.push(JSON.stringify(cur));
          cur = (cur as { cause?: unknown }).cause;
        }
      }
      const combined = errorChain.join(" | ");

      // Strictly assert an on-chain Plutus script failure (not transport, collateral, or CBOR error).
      expect(
        combined,
        `${label}: expected on-chain Plutus V3 script failure, got: ${combined.slice(0, 300)}`,
      ).toMatch(/ValidationTagMismatch.*PlutusFailure|The PlutusV3 script failed/i);
      expect(
        combined,
        `${label}: rejected for non-Plutus reason: ${combined.slice(0, 300)}`,
      ).not.toMatch(
        /ECONNREFUSED|ETIMEDOUT|NoCollateralInputs|InsufficientCollateral|BadInputsUTxO|ValueNotConservedUTxO|FeeTooSmallUTxO|OutsideValidityIntervalUTxO/i,
      );

      const normalized = combined
        .replace(/\\+n/g, " ")
        .replace(/\\+"/g, '"')
        .replace(/Base64-encoded script bytes:.*?:\|\s*\[\]/g, "<script-bytes-omitted>");
      const conciseReason =
        normalized.match(/ConwayUtxowFailure\s*\(.*?PlutusFailure.*?\)\)\)\)\)/)?.[0] ??
        normalized.slice(0, 200);
      console.log(`  ✓ [E2E Node Rejection] ${label}: ${conciseReason}`);
    }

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

    // --- ADVERSARIAL ATTACK 1 (INV-6): MintStream underpaying 0.20% Settings fee by 1 lovelace ---
    {
      const settingsUtxo = await findSettingsUtxo(provider, settingsRes.settingsRef);
      expect(settingsUtxo).not.toBeNull();
      const rawBuilder = new TxBuilder({ network, provider, evaluator: null });
      const { utxos } = await rawBuilder.readPayer(employer.wallet);
      const seed = utxos[0]!;
      const seedUtxo = { txHash: seed.txHash, outputIndex: seed.outputIndex };
      const forgedStreamId = nftNameFromRef(seedUtxo);
      // 1,500 ADA principal -> required 0.20% fee is 3,000,000 lovelace (> min-ADA).
      // Paying 2,999,999 lovelace satisfies ledger min-ADA but violates on-chain INV-6.
      const principal = 1_500_000_000n;
      const forgedDatum = {
        streamId: forgedStreamId,
        locker: { kind: "key" as const, hash: employer.pubKeyHash },
        beneficiary: { kind: "key" as const, hash: beneficiary.pubKeyHash },
        assets: [{ policyId: "", assetName: "", total: principal }],
        startTime,
        endTime,
        recoveryTime,
        revocable: true,
        feeBps: cadenceParams.protocolFeeBps,
        feeTreasury: cadenceParams.feeTreasury,
      };
      await assertNodeRejectsForgedTx(
        "Attack 1 (INV-6 fee underpayment)",
        [
          spend.pubKey({ utxo: seed, label: "seed" }),
          referenceInput({ utxo: settingsUtxo!, label: "settings" }),
          mint.plutus({
            script: createRes.payroll.script,
            redeemer: {
              data: (tx) => mintStreamRedeemer(seedUtxo, tx.output("stream")),
              exUnits: ADVERSARIAL_EX_UNITS,
            },
            assets: { [forgedStreamId]: 1n },
          }),
          output({
            label: "stream",
            address: createRes.payroll.address,
            value: {
              lovelace: principal,
              [createRes.payroll.policyId + forgedStreamId]: 1n,
            },
            datum: { type: "inline", data: streamDatumToData(forgedDatum) },
          }),
          output({
            label: "fee",
            address: cadenceParams.feeTreasury,
            value: { lovelace: 2_999_999n },
            datum: { type: "inline", data: outputRefToData(seedUtxo) },
          }),
        ],
        employer.wallet,
      );
    }

    // --- ADVERSARIAL ATTACK 2 (INV-3): Partial Claim over-withdrawing by 1 lovelace ---
    {
      const slotBuilder = new TxBuilder({ network, provider, evaluator: null });
      const effectiveTimeMs = slotStart(slotBuilder, await chainTime(provider));
      const vested = vestedQuantity(50_000_000n, startTime, endTime, BigInt(effectiveTimeMs));
      const requiredRem = 50_000_000n - vested;
      expect(requiredRem).toBeGreaterThan(3_000_000n);

      await assertNodeRejectsForgedTx(
        "Attack 2 (INV-3 partial claim over-withdrawal)",
        [
          spend.plutus({
            utxo: initialStreamUtxo,
            script: createRes.payroll.script,
            redeemer: { data: claimRedeemer(), exUnits: ADVERSARIAL_EX_UNITS },
            label: "stream",
          }),
          authorizationParts(decoded.beneficiary),
          validity({ from: effectiveTimeMs }),
          output({
            label: "continuation",
            address: initialStreamUtxo.output.address,
            value: {
              lovelace: requiredRem - 1n,
              [beaconUnit]: 1n,
            },
            datum: { type: "inline", data: streamDatumToData(decoded) },
          }),
        ],
        beneficiary.wallet,
      );
    }

    // --- ADVERSARIAL ATTACK 3 (INV-2): Unauthorized Claim signed by employer instead of beneficiary ---
    {
      const slotBuilder = new TxBuilder({ network, provider, evaluator: null });
      const effectiveTimeMs = slotStart(slotBuilder, await chainTime(provider));
      const vested = vestedQuantity(50_000_000n, startTime, endTime, BigInt(effectiveTimeMs));
      const requiredRem = 50_000_000n - vested;

      await assertNodeRejectsForgedTx(
        "Attack 3 (INV-2 unauthorized claim)",
        [
          spend.plutus({
            utxo: initialStreamUtxo,
            script: createRes.payroll.script,
            redeemer: { data: claimRedeemer(), exUnits: ADVERSARIAL_EX_UNITS },
            label: "stream",
          }),
          authorizationParts({ kind: "key", hash: employer.pubKeyHash }),
          validity({ from: effectiveTimeMs }),
          output({
            label: "continuation",
            address: initialStreamUtxo.output.address,
            value: {
              lovelace: requiredRem,
              [beaconUnit]: 1n,
            },
            datum: { type: "inline", data: streamDatumToData(decoded) },
          }),
        ],
        employer.wallet,
      );
    }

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

    // --- ADVERSARIAL ATTACK 4 (INV-5): RevokeAndSettle underpaying beneficiary by 1 lovelace ---
    {
      const slotBuilder = new TxBuilder({ network, provider, evaluator: null });
      const fromMs = slotStart(slotBuilder, await chainTime(provider));
      const untilMs = slotStart(slotBuilder, fromMs + 60_000);
      const tHigh = BigInt(untilMs) - 1n;
      const { dueToBeneficiary, refundToLocker } = computeRevokeSplit(
        50_000_000n,
        contAda,
        startTime,
        endTime,
        tHigh,
      );
      expect(dueToBeneficiary).toBeGreaterThanOrEqual(3_000_000n);

      await assertNodeRejectsForgedTx(
        "Attack 4 (INV-5 underpaid atomic revocation)",
        [
          spend.plutus({
            utxo: contStreamUtxo,
            script: createRes.payroll.script,
            redeemer: { data: revokeAndSettleRedeemer(), exUnits: ADVERSARIAL_EX_UNITS },
            label: "stream",
          }),
          mint.plutus({
            script: createRes.payroll.script,
            redeemer: { data: burnStreamRedeemer(), exUnits: ADVERSARIAL_EX_UNITS },
            assets: { [decoded.streamId]: -1n },
          }),
          authorizationParts(decoded.locker),
          validity({ from: fromMs, until: untilMs }),
          output({
            label: "beneficiary",
            address: beneficiary.address,
            value: { lovelace: dueToBeneficiary - 1n },
            datum: { type: "inline", data: outputRefToData(contStreamUtxo.input) },
          }),
          output({
            label: "locker",
            address: employer.address,
            value: { lovelace: refundToLocker + 1n },
          }),
        ],
        employer.wallet,
      );
    }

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
