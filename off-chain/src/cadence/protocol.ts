import {
  type BuiltTx,
  collateral,
  deserializeAddress,
  mint,
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
  type Payer,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  spend,
  stringToHex,
  toMeshUtxo,
  TxBuilder,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  authorizationParts,
  type Credential,
  launchParts,
  nftNameFromRef,
  outputRefToData,
  type ScriptAuthorizer,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  settingsTypedScript,
  slotStart,
  smartWalletScript,
  smartWalletScriptAddress,
  walletConfigToData,
  walletMintParts,
} from "@contracts-library/meshjs";

import {
  type Blueprint,
  bundledBlueprint,
  type ChainTxProvider,
  findSettingsUtxo,
  type SeedUtxo,
  type SettingsRef,
} from "../blueprint.js";
import { chainTime, type SettingsDeployment } from "../settings.js";
import {
  applyPayrollParams,
  burnStreamRedeemer,
  cadenceSettingsWrapperToData,
  cancelPostRecoveryRedeemer,
  claimRedeemer,
  mintStreamRedeemer,
  parseStreamDatum,
  revokeAndSettleRedeemer,
  streamDatumToData,
} from "./encoders.js";
import {
  assetUnit,
  calcFee,
  type CadenceParams,
  computeRevokeSplit,
  DEFAULT_MIN_UTXO_LOVELACE,
  DEFAULT_PAYOUT_MIN_LOVELACE,
  type DeployedPayrollScript,
  MAX_REVOKE_WINDOW_MS,
  type RevokeSplit,
  sortVestedAssets,
  type StreamDatumInput,
  type VestedAssetInput,
  vestedQuantity,
} from "./types.js";

export interface CadenceTxContext {
  provider: ChainTxProvider;
  network: NetworkInput;
  wallet: Payer;
  collateralUtxos?: UTxO[];
}

function collateralParts(utxos?: UTxO[]): PartEntry[] {
  return (utxos ?? []).map((utxo) => collateral({ utxo }));
}

function getNetworkId(network: NetworkInput): 0 | 1 {
  return networkConfig(network).networkId === 1 ? 1 : 0;
}

function resolveBlueprint(bp?: Blueprint): Blueprint {
  const resolved = bp ?? bundledBlueprint;
  if (!resolved) {
    throw new Error("No blueprint bundled. Run `just build` to compile on-chain validators.");
  }
  return resolved;
}

function requirePaymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`Address has no payment key hash: ${address}`);
  return pubKeyHash;
}

function quantityOfUtxo(utxo: UTxO, policyId: string, assetName: string): bigint {
  const unit = assetUnit(policyId, assetName);
  const entry = utxo.output.amount.find((a) => a.unit === unit);
  return entry ? BigInt(entry.quantity) : 0n;
}

function buildValueRecord(
  entries: Array<{ policyId: string; assetName: string; qty: bigint }>,
  minLovelace: bigint,
  extraAssets: Record<string, bigint> = {},
): Record<string, bigint> {
  const value: Record<string, bigint> = { ...extraAssets };
  let ada = 0n;
  for (const e of entries) {
    if (e.qty <= 0n) continue;
    const unit = assetUnit(e.policyId, e.assetName);
    if (unit === "lovelace") ada += e.qty;
    else value[unit] = (value[unit] ?? 0n) + e.qty;
  }
  value.lovelace = ada < minLovelace ? minLovelace : ada;
  return value;
}

// --------------------------- 1. Settings -------------------------------------

/** Launch CadenceVault `settings_typed` instance with `CadenceParams`. */
export async function launchCadenceSettings(
  ctx: CadenceTxContext & { params: CadenceParams; applyDelay?: number },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment; settingsRef: SettingsRef }> {
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const { utxos, changeAddress } = await builder.readPayer(ctx.wallet);
  const seed = utxos[0];
  if (!seed) throw new Error("No UTxOs found in wallet to launch CadenceVault Settings.");

  const authKeyHash = requirePaymentKeyHash(changeAddress);
  const networkId = getNetworkId(ctx.network);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: ctx.applyDelay ?? 0,
  };
  const auth: Credential = { kind: "key", hash: authKeyHash };
  const script = settingsTypedScript({
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const settingsRef: SettingsRef = {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };

  const parts = launchParts({
    script,
    seedUtxo: toMeshUtxo(seed),
    datum: { current: cadenceSettingsWrapperToData(ctx.params), next: null, nextApply: null },
    applyAuth: auth,
    networkId,
    minUtxoLovelace: DEFAULT_MIN_UTXO_LOVELACE,
  });
  const built = await builder.build(parts, { payer: ctx.wallet });
  return { built, deployment, settingsRef };
}

// --------------------------- 2. SmartWallet ----------------------------------

/**
 * Launch the untyped `Settings` instance holding a `SmartWallet`'s M-of-N
 * `WalletConfig { members, threshold }` (2 fields, so uses `settingsScript`).
 */
export async function launchWalletConfigSettings(
  ctx: CadenceTxContext & { members: string[]; threshold: number; applyDelay?: number },
): Promise<{ built: BuiltTx; settingsRef: SettingsRef; seedUtxo: SeedUtxo }> {
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const { utxos, changeAddress } = await builder.readPayer(ctx.wallet);
  const seed = utxos[0];
  if (!seed) throw new Error("No UTxOs found in wallet to launch SmartWallet config Settings.");

  const authKeyHash = requirePaymentKeyHash(changeAddress);
  const networkId = getNetworkId(ctx.network);
  const auth: Credential = { kind: "key", hash: authKeyHash };
  const seedUtxo: SeedUtxo = { txHash: seed.txHash, outputIndex: seed.outputIndex };
  const script = settingsScript({
    seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: ctx.applyDelay ?? 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const settingsRef: SettingsRef = {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };

  const parts = launchParts({
    script,
    seedUtxo: toMeshUtxo(seed),
    datum: {
      current: walletConfigToData({ members: ctx.members, threshold: ctx.threshold }),
      next: null,
      nextApply: null,
    },
    applyAuth: auth,
    networkId,
    minUtxoLovelace: DEFAULT_MIN_UTXO_LOVELACE,
  });
  const built = await builder.build(parts, { payer: ctx.wallet });
  return { built, settingsRef, seedUtxo };
}

/** Mint an enterprise M-of-N `SmartWallet` bound to `configSettingsRef`. */
export async function createTreasurySmartWallet(
  ctx: CadenceTxContext & {
    configSettingsRef: SettingsRef;
    walletTokenName?: string;
    admin?: Credential;
  },
): Promise<{
  built: BuiltTx;
  script: PlutusScript;
  policyId: string;
  address: string;
  walletTokenName: string;
  seedUtxo: SeedUtxo;
}> {
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const { utxos, changeAddress } = await builder.readPayer(ctx.wallet);
  const seed = utxos[0];
  if (!seed) throw new Error("No UTxOs found in wallet to create SmartWallet.");

  const networkId = getNetworkId(ctx.network);
  const admin: Credential = ctx.admin ?? {
    kind: "key",
    hash: requirePaymentKeyHash(changeAddress),
  };
  const walletTokenName = ctx.walletTokenName ?? stringToHex("treasury");
  const seedUtxo: SeedUtxo = { txHash: seed.txHash, outputIndex: seed.outputIndex };
  const script = smartWalletScript({
    seedUtxo,
    settingsPolicy: ctx.configSettingsRef.policyId,
    settingsTokenName: ctx.configSettingsRef.tokenName,
    walletTokenName,
    admin,
  });
  const policyId = resolveScriptHash(script.code, script.version);
  const address = smartWalletScriptAddress(script, networkId);

  const parts = walletMintParts({
    script,
    walletTokenName,
    seedUtxo: toMeshUtxo(seed),
    datum: { spenders: [], depositors: [] },
    admin,
    networkId,
  });
  const built = await builder.build(parts, { payer: ctx.wallet });
  return { built, script, policyId, address, walletTokenName, seedUtxo };
}

// --------------------------- 3. CreateStream ---------------------------------

export async function createPayrollStream(
  ctx: CadenceTxContext & {
    blueprint?: Blueprint;
    settingsRef: SettingsRef;
    params: CadenceParams;
    locker: Credential;
    beneficiary: Credential;
    assets: VestedAssetInput[];
    startTime: bigint;
    endTime: bigint;
    recoveryTime: bigint;
    revocable: boolean;
    minUtxoLovelace?: bigint;
  },
): Promise<{
  built: BuiltTx;
  streamId: string;
  datum: StreamDatumInput;
  payroll: DeployedPayrollScript;
  seedUtxo: SeedUtxo;
}> {
  const settingsUtxo = await findSettingsUtxo(ctx.provider, ctx.settingsRef);
  if (!settingsUtxo) {
    throw new Error(`CadenceVault Settings UTxO not found at ${ctx.settingsRef.address}.`);
  }

  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const { utxos } = await builder.readPayer(ctx.wallet);
  const seed = utxos[0];
  if (!seed) throw new Error("No UTxOs found in wallet to create payroll stream.");

  const networkId = getNetworkId(ctx.network);
  const seedUtxo: SeedUtxo = { txHash: seed.txHash, outputIndex: seed.outputIndex };
  const streamId = nftNameFromRef(seedUtxo);
  const sortedAssets = sortVestedAssets(ctx.assets);
  const payroll = applyPayrollParams(
    resolveBlueprint(ctx.blueprint),
    ctx.settingsRef.policyId,
    ctx.settingsRef.tokenName,
    networkId,
  );

  const datum: StreamDatumInput = {
    streamId,
    locker: ctx.locker,
    beneficiary: ctx.beneficiary,
    assets: sortedAssets,
    startTime: ctx.startTime,
    endTime: ctx.endTime,
    recoveryTime: ctx.recoveryTime,
    revocable: ctx.revocable,
    feeBps: ctx.params.protocolFeeBps,
    feeTreasury: ctx.params.feeTreasury,
  };

  const streamValue = buildValueRecord(
    sortedAssets.map((a) => ({ policyId: a.policyId, assetName: a.assetName, qty: a.total })),
    ctx.minUtxoLovelace ?? DEFAULT_MIN_UTXO_LOVELACE,
    { [payroll.policyId + streamId]: 1n },
  );

  const feeEntries = sortedAssets.map((a) => ({
    policyId: a.policyId,
    assetName: a.assetName,
    qty: calcFee(a.total, ctx.params.protocolFeeBps),
  }));
  const needsFeeOutput = feeEntries.some((f) => f.qty > 0n);

  const parts: PartEntry[] = [
    ...collateralParts(ctx.collateralUtxos),
    spend.pubKey({ utxo: seed, label: "seed" }),
    referenceInput({ utxo: settingsUtxo, label: "settings" }),
    mint.plutus({
      script: payroll.script,
      redeemer: { data: (tx) => mintStreamRedeemer(seedUtxo, tx.output("stream")) },
      assets: { [streamId]: 1n },
    }),
    output({
      label: "stream",
      address: payroll.address,
      value: streamValue,
      datum: { type: "inline", data: streamDatumToData(datum) },
    }),
    needsFeeOutput &&
      output({
        label: "fee",
        address: ctx.params.feeTreasury,
        value: buildValueRecord(feeEntries, DEFAULT_PAYOUT_MIN_LOVELACE),
        datum: { type: "inline", data: outputRefToData(seedUtxo) },
      }),
  ];

  const built = await builder.build(parts, { payer: ctx.wallet });
  return { built, streamId, datum, payroll, seedUtxo };
}

// --------------------------- 4. ClaimStream ----------------------------------

/**
 * Claim accrued payroll (partial continuation or full claim + Beacon burn).
 * Never attaches `Settings` as a reference input (anti-honeylock).
 */
export async function claimPayrollStream(
  ctx: CadenceTxContext & {
    blueprint?: Blueprint;
    settingsRef: SettingsRef;
    streamUtxo: UTxO;
    validFrom?: number;
    authorizer?: ScriptAuthorizer;
    minUtxoLovelace?: bigint;
  },
): Promise<{ built: BuiltTx; isFullClaim: boolean; effectiveTimeMs: number }> {
  const networkId = getNetworkId(ctx.network);
  const datum = parseStreamDatum(ctx.streamUtxo.output.plutusData!, networkId);
  const payroll = applyPayrollParams(
    resolveBlueprint(ctx.blueprint),
    ctx.settingsRef.policyId,
    ctx.settingsRef.tokenName,
    networkId,
  );

  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const nowMs = ctx.validFrom ?? (await chainTime(ctx.provider));
  const effectiveTimeMs = slotStart(builder, nowMs);

  const remEntries = datum.assets.map((a) => {
    const vested = vestedQuantity(a.total, datum.startTime, datum.endTime, BigInt(effectiveTimeMs));
    return { policyId: a.policyId, assetName: a.assetName, qty: a.total - vested };
  });
  const isFullClaim = remEntries.every((r) => r.qty === 0n);

  const parts: PartEntry[] = [
    ...collateralParts(ctx.collateralUtxos),
    spend.plutus({
      utxo: ctx.streamUtxo,
      script: payroll.script,
      redeemer: { data: claimRedeemer() },
      label: "stream",
    }),
    authorizationParts(datum.beneficiary, ctx.authorizer),
    validity({ from: effectiveTimeMs }),
    isFullClaim
      ? mint.plutus({
          script: payroll.script,
          redeemer: { data: burnStreamRedeemer() },
          assets: { [datum.streamId]: -1n },
        })
      : output({
          label: "continuation",
          address: ctx.streamUtxo.output.address,
          value: buildValueRecord(
            remEntries,
            ctx.minUtxoLovelace ?? DEFAULT_MIN_UTXO_LOVELACE,
            { [payroll.policyId + datum.streamId]: 1n },
          ),
          datum: { type: "inline", data: streamDatumToData(datum) },
        }),
  ];

  const built = await builder.build(parts, { payer: ctx.wallet });
  return { built, isFullClaim, effectiveTimeMs };
}

// --------------------------- 5. RevokeAndSettle ------------------------------

/**
 * Atomically revoke a revocable stream within a bounded window (`<= 15 min`),
 * paying accrued unclaimed wages to `beneficiaryAddress` (tagged `InlineDatum(own_ref)`),
 * returning unvested funds to `lockerReturnAddress`, and burning the Beacon NFT.
 */
export async function revokeAndSettleStream(
  ctx: CadenceTxContext & {
    blueprint?: Blueprint;
    settingsRef: SettingsRef;
    streamUtxo: UTxO;
    beneficiaryAddress: string;
    lockerReturnAddress: string;
    validFrom?: number;
    windowMs?: number;
    authorizer?: ScriptAuthorizer;
  },
): Promise<{ built: BuiltTx; splits: RevokeSplit[]; fromMs: number; untilMs: number }> {
  const networkId = getNetworkId(ctx.network);
  const datum = parseStreamDatum(ctx.streamUtxo.output.plutusData!, networkId);
  const payroll = applyPayrollParams(
    resolveBlueprint(ctx.blueprint),
    ctx.settingsRef.policyId,
    ctx.settingsRef.tokenName,
    networkId,
  );

  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const rawFrom = ctx.validFrom ?? (await chainTime(ctx.provider));
  const windowMs = ctx.windowMs ?? 60_000;
  if (BigInt(windowMs) > MAX_REVOKE_WINDOW_MS || windowMs <= 0) {
    throw new Error(`Revoke windowMs must be in (0, ${MAX_REVOKE_WINDOW_MS}] (got ${windowMs}).`);
  }
  const fromMs = slotStart(builder, rawFrom);
  const untilMs = slotStart(builder, fromMs + windowMs);
  // Plutus V3 validity ranges are semi-open [from, until), so on-chain finite_upper_bound = untilMs - 1.
  const tHigh = BigInt(untilMs) - 1n;

  const splits: RevokeSplit[] = datum.assets.map((a) => {
    const locked = quantityOfUtxo(ctx.streamUtxo, a.policyId, a.assetName);
    const { dueToBeneficiary, refundToLocker } = computeRevokeSplit(
      a.total,
      locked,
      datum.startTime,
      datum.endTime,
      tHigh,
    );
    return {
      policyId: a.policyId,
      assetName: a.assetName,
      dueToBeneficiary,
      refundToLocker,
    };
  });

  const benEntries = splits.map((s) => ({
    policyId: s.policyId,
    assetName: s.assetName,
    qty: s.dueToBeneficiary,
  }));
  const lockerEntries = splits.map((s) => ({
    policyId: s.policyId,
    assetName: s.assetName,
    qty: s.refundToLocker,
  }));

  const parts: PartEntry[] = [
    ...collateralParts(ctx.collateralUtxos),
    spend.plutus({
      utxo: ctx.streamUtxo,
      script: payroll.script,
      redeemer: { data: revokeAndSettleRedeemer() },
      label: "stream",
    }),
    mint.plutus({
      script: payroll.script,
      redeemer: { data: burnStreamRedeemer() },
      assets: { [datum.streamId]: -1n },
    }),
    authorizationParts(datum.locker, ctx.authorizer),
    validity({ from: fromMs, until: untilMs }),
    benEntries.some((e) => e.qty > 0n) &&
      output({
        label: "beneficiary",
        address: ctx.beneficiaryAddress,
        value: buildValueRecord(benEntries, DEFAULT_PAYOUT_MIN_LOVELACE),
        datum: { type: "inline", data: outputRefToData(ctx.streamUtxo.input) },
      }),
    lockerEntries.some((e) => e.qty > 0n) &&
      output({
        label: "locker",
        address: ctx.lockerReturnAddress,
        value: buildValueRecord(lockerEntries, DEFAULT_PAYOUT_MIN_LOVELACE),
      }),
  ];

  const built = await builder.build(parts, { payer: ctx.wallet });
  return { built, splits, fromMs, untilMs };
}

// --------------------------- 6. CancelPostRecovery ---------------------------

/** Recover an abandoned stream strictly after `recoveryTime + 1ms` and burn its Beacon NFT. */
export async function cancelPostRecoveryStream(
  ctx: CadenceTxContext & {
    blueprint?: Blueprint;
    settingsRef: SettingsRef;
    streamUtxo: UTxO;
    validFrom?: number;
    authorizer?: ScriptAuthorizer;
  },
): Promise<{ built: BuiltTx; effectiveTimeMs: number }> {
  const networkId = getNetworkId(ctx.network);
  const datum = parseStreamDatum(ctx.streamUtxo.output.plutusData!, networkId);
  const payroll = applyPayrollParams(
    resolveBlueprint(ctx.blueprint),
    ctx.settingsRef.policyId,
    ctx.settingsRef.tokenName,
    networkId,
  );

  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const rawFrom = ctx.validFrom ?? (await chainTime(ctx.provider));
  const effectiveTimeMs = slotStart(builder, rawFrom);
  if (BigInt(effectiveTimeMs) < datum.recoveryTime + 1n) {
    throw new Error(
      `Cannot cancel before recoveryTime + 1ms (${datum.recoveryTime + 1n}, got ${effectiveTimeMs}).`,
    );
  }

  const parts: PartEntry[] = [
    ...collateralParts(ctx.collateralUtxos),
    spend.plutus({
      utxo: ctx.streamUtxo,
      script: payroll.script,
      redeemer: { data: cancelPostRecoveryRedeemer() },
      label: "stream",
    }),
    mint.plutus({
      script: payroll.script,
      redeemer: { data: burnStreamRedeemer() },
      assets: { [datum.streamId]: -1n },
    }),
    authorizationParts(datum.locker, ctx.authorizer),
    validity({ from: effectiveTimeMs }),
  ];

  const built = await builder.build(parts, { payer: ctx.wallet });
  return { built, effectiveTimeMs };
}
