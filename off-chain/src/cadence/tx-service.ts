import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  cst,
  deserializeAddress,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  type UTxO,
} from "@meshsdk/core";

import { type ChainTxProvider, findSettingsUtxo, type SettingsRef } from "../blueprint.js";
import { parseCadenceSettingsWrapper, parseStreamDatum } from "./encoders.js";
import {
  claimPayrollStream,
  createPayrollStream,
  revokeAndSettleStream,
} from "./protocol.js";
import { calcFee, type CadenceParams, vestedQuantity } from "./types.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PREPROD_MANIFEST_PATH = resolve(HERE, "..", "..", "..", "deployments", "preprod.json");
const EXPLORER_TX = "https://preprod.cardanoscan.io/transaction/";
const EXPLORER_ADDR = "https://preprod.cardanoscan.io/address/";
const EXPLORER_POLICY = "https://preprod.cardanoscan.io/tokenPolicy/";

export interface PreprodManifest {
  network: "preprod";
  deployedAt: string;
  commitSha: string;
  settings: {
    policyId: string;
    tokenName: string;
    scriptAddress: string;
    txHash: string;
    feeBps: number;
    feeTreasury: string;
    explorerUrl: string;
  };
  smartWallet: {
    configPolicyId: string;
    configTxHash: string;
    policyId: string;
    scriptAddress: string;
    txHash: string;
    explorerUrl: string;
  };
  revocablePayroll: {
    policyId: string;
    scriptAddress: string;
  };
  demoStream: {
    streamId: string;
    txHash: string;
    beneficiary: string;
    locker: string;
    totalLovelace: string;
    startTime: number;
    endTime: number;
    recoveryTime: number;
    revocable: boolean;
    explorerUrl: string;
  };
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

function unwrapErrorText(input: string, depth = 0): string {
  const trimmed = input.trim();
  if (!trimmed || depth >= 6) return trimmed;

  const parsed = tryParseJson(trimmed);
  if (typeof parsed === "string" && parsed.trim()) {
    return unwrapErrorText(parsed, depth + 1);
  }
  if (typeof parsed === "object" && parsed !== null) {
    const obj = parsed as Record<string, unknown>;
    const dataObj =
      typeof obj.data === "object" && obj.data !== null
        ? (obj.data as Record<string, unknown>)
        : undefined;
    const candidates: unknown[] = [
      dataObj?.message,
      dataObj?.error,
      obj.data,
      obj.info,
      obj.message,
      obj.error,
    ];
    for (const c of candidates) {
      if (typeof c === "string" && c.trim() && c.trim() !== trimmed) {
        return unwrapErrorText(c, depth + 1);
      }
      if (typeof c === "object" && c !== null) {
        try {
          const serialized = JSON.stringify(c);
          if (serialized && serialized !== trimmed) {
            return unwrapErrorText(serialized, depth + 1);
          }
        } catch {
          // Ignore circular objects.
        }
      }
    }
  }

  // Fallback for truncated/mixed strings: escape-aware JSON string extraction.
  const escapedMatch =
    /"message"\s*:\s*"((?:\\.|[^"\\])+)"/.exec(trimmed) ??
    /"error"\s*:\s*"((?:\\.|[^"\\])+)"/.exec(trimmed);
  if (escapedMatch?.[1]) {
    try {
      const unescaped = JSON.parse(`"${escapedMatch[1]}"`) as string;
      if (unescaped.trim() && unescaped.trim() !== trimmed) {
        return unwrapErrorText(unescaped, depth + 1);
      }
    } catch {
      // Fall through to raw text.
    }
  }

  return trimmed;
}

function redactSensitive(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 6) out = out.split(secret).join("***");
  }
  return out.replace(/https:\/\/[^.\s/]+\.cardano-/gi, "https://***.cardano-");
}

/**
 * Convert raw Cardano node / Blockfrost / CIP-30 errors into concise,
 * human-readable 1-2 line messages without leaking JSON headers or secrets.
 */
export function formatChainError(err: unknown, secrets: string[] = []): string {
  let raw = "";
  if (err instanceof Error) {
    raw = err.message;
  } else if (typeof err === "object" && err !== null) {
    const obj = err as { info?: unknown; message?: unknown };
    if (typeof obj.info === "string" && obj.info.trim()) raw = obj.info;
    else if (typeof obj.message === "string" && obj.message.trim()) raw = obj.message;
    else {
      try {
        raw = JSON.stringify(err);
      } catch {
        raw = String(err);
      }
    }
  } else {
    raw = String(err ?? "Unknown error");
  }

  raw = redactSensitive(raw, secrets);
  const unwrapped = redactSensitive(unwrapErrorText(raw), secrets);
  const combined = `${unwrapped}\n${raw}`;

  if (/BadInputsUTxO|TranslationLogicMissingInput|InputSetEmptyUTxO/i.test(combined)) {
    return "Your wallet UTxOs are still syncing after the previous transaction. Wait ~20–30 seconds, refresh, and try again.";
  }
  if (/NoCollateralInputs|InsufficientCollateral/i.test(combined)) {
    return "Collateral UTxO is missing or still syncing in your wallet. Enable collateral (5 tADA) in Lace Settings and wait ~20 seconds before retrying.";
  }
  if (/OutsideValidityIntervalUTxO/i.test(combined)) {
    return "Transaction validity window expired before confirmation. Please retry to build a fresh window.";
  }
  if (/ValueNotConservedUTxO/i.test(combined)) {
    return "Transaction inputs and outputs do not balance (wallet UTxOs may be out of sync). Refresh and try again.";
  }
  if (/User declined|user rejected|refused to sign|cancell?ed/i.test(combined)) {
    return "Transaction signature was cancelled in wallet.";
  }

  let cleaned = unwrapped.replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.length < 4 || /^[\s{}[\]\\"'`:,]+$/.test(cleaned)) {
    const fallback = raw.replace(/\s+/g, " ").trim();
    cleaned =
      fallback.length >= 4 && !/^[\s{}[\]\\"'`:,]+$/.test(fallback)
        ? fallback
        : "Unexpected transaction error. Please refresh and try again.";
  }
  if (cleaned.length <= 240) return cleaned;
  return `${cleaned.slice(0, 237)}...`;
}

export function loadPreprodManifest(): PreprodManifest {
  return JSON.parse(readFileSync(PREPROD_MANIFEST_PATH, "utf-8")) as PreprodManifest;
}

/** Decode a CIP-30 hex address (or pass through a bech32 address). */
export function decodeCip30Address(addressOrHex: string): string {
  const trimmed = addressOrHex.trim();
  if (!trimmed) throw new Error("Wallet address is empty.");
  if (trimmed.startsWith("addr")) return trimmed;
  return cst.Address.fromBytes(cst.HexBlob(trimmed)).toBech32();
}

/** Decode CIP-30 UTxO CBOR hex strings (or pass through Mesh UTxOs). */
export function decodeCip30Utxos(items: Array<string | UTxO>): UTxO[] {
  return items.map((item) =>
    typeof item === "string"
      ? cst.fromTxUnspentOutput(cst.deserializeTxUnspentOutput(item))
      : item,
  );
}

/**
 * Assemble a CIP-30 partial witness set onto an unsigned Plutus transaction
 * using CBOR byte splicing, preserving the exact body bytes (`txHash`),
 * Plutus scripts, redeemers, and datums verbatim.
 */
export function assembleSignedTx(unsignedTxHex: string, witnessSetHex: string): string {
  const cleanTx = unsignedTxHex.trim();
  const cleanWit = witnessSetHex.trim();
  if (!cleanTx || !cleanWit) {
    throw new Error("Both unsignedTx and witnessSet hex strings are required.");
  }
  const witSet = cst.TransactionWitnessSet.fromCbor(cst.HexBlob(cleanWit));
  const vkeys = witSet.vkeys()?.values() ?? [];
  if (vkeys.length === 0) {
    throw new Error("CIP-30 witnessSet contains no verification key witnesses.");
  }
  return cst.addVKeyWitnessSetToTransaction(cleanTx, cleanWit);
}

function sumLovelace(utxos: UTxO[]): bigint {
  let total = 0n;
  for (const u of utxos) {
    const ada = u.output.amount.find((a) => a.unit === "lovelace");
    if (ada) total += BigInt(ada.quantity);
  }
  return total;
}

/** Inspect a CIP-30 wallet payload in Node without browser WASM. */
export function inspectWallet(
  walletAddress: string,
  utxos: Array<string | UTxO>,
  collateral: Array<string | UTxO> = [],
) {
  const address = decodeCip30Address(walletAddress);
  const decodedUtxos = decodeCip30Utxos(utxos);
  const decodedCollateral = decodeCip30Utxos(collateral);
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  return {
    address,
    pubKeyHash: pubKeyHash || "",
    scriptHash: scriptHash || "",
    totalLovelace: sumLovelace(decodedUtxos).toString(),
    utxoCount: decodedUtxos.length,
    collateralCount: decodedCollateral.length,
  };
}

function settingsRefFrom(manifest: PreprodManifest): SettingsRef {
  return {
    policyId: manifest.settings.policyId,
    tokenName: manifest.settings.tokenName,
    address: manifest.settings.scriptAddress,
  };
}

async function fetchLiveSettingsParams(
  provider: ChainTxProvider,
  manifest: PreprodManifest,
): Promise<CadenceParams> {
  const utxo = await findSettingsUtxo(provider, settingsRefFrom(manifest));
  if (!utxo?.output.plutusData) {
    throw new Error(`Settings UTxO not found at ${manifest.settings.scriptAddress}.`);
  }
  const outer = cst.PlutusData.fromCbor(cst.HexBlob(utxo.output.plutusData)).asConstrPlutusData();
  const currentCbor = outer?.getData().get(0)?.toCbor();
  if (!currentCbor) throw new Error("SettingsDatum.current missing on chain.");
  return parseCadenceSettingsWrapper(currentCbor, 0);
}

/** Compute vesting progress percentage with 4-decimal precision (0.0001% steps). */
export function calcProgressPct(vested: bigint, total: bigint): number {
  if (total <= 0n) return 100;
  return Math.min(100, Number((vested * 1_000_000n) / total) / 10_000);
}

/** Query live Cardano Preprod state for Settings, SmartWallet, and active streams. */
export async function getLiveProtocolState(
  provider: ChainTxProvider,
  manifest: PreprodManifest,
) {
  const [settingsParams, swUtxos, payrollUtxos] = await Promise.all([
    fetchLiveSettingsParams(provider, manifest),
    provider.fetchAddressUTxOs(manifest.smartWallet.scriptAddress),
    provider.fetchAddressUTxOs(manifest.revocablePayroll.scriptAddress),
  ]);

  const nowMs = Date.now();
  const nowBig = BigInt(nowMs);
  const policyPrefix = manifest.revocablePayroll.policyId;

  const streams = payrollUtxos
    .filter((u) => {
      if (!u.output.plutusData) return false;
      return u.output.amount.some(
        (a) => a.unit.startsWith(policyPrefix) && a.quantity === "1",
      );
    })
    .map((u) => {
      const datum = parseStreamDatum(u.output.plutusData!, 0);
      const adaAsset = datum.assets.find((a) => a.policyId === "");
      const total = adaAsset?.total ?? 0n;
      const lockedEntry = u.output.amount.find((a) => a.unit === "lovelace");
      const locked = lockedEntry ? BigInt(lockedEntry.quantity) : 0n;
      const vested =
        total > 0n ? vestedQuantity(total, datum.startTime, datum.endTime, nowBig) : 0n;
      const paidSoFar = total > locked ? total - locked : 0n;
      const rawClaimable = vested > paidSoFar ? vested - paidSoFar : 0n;
      const claimable = rawClaimable > locked ? locked : rawClaimable;
      const progressPct = calcProgressPct(vested, total);

      const status =
        nowBig < datum.startTime
          ? "pending"
          : nowBig >= datum.recoveryTime
            ? "recoverable"
            : nowBig >= datum.endTime
              ? "fully_vested"
              : "streaming";

      const isDemo = datum.streamId === manifest.demoStream.streamId;
      return {
        streamId: datum.streamId,
        utxoRef: u.input,
        locker: datum.locker,
        beneficiary: datum.beneficiary,
        knownBeneficiaryAddress: isDemo ? manifest.demoStream.beneficiary : undefined,
        knownLockerAddress: isDemo ? manifest.demoStream.locker : undefined,
        revocable: datum.revocable,
        feeBps: Number(datum.feeBps),
        startTime: Number(datum.startTime),
        endTime: Number(datum.endTime),
        recoveryTime: Number(datum.recoveryTime),
        totalLovelace: total.toString(),
        lockedLovelace: locked.toString(),
        vestedLovelace: vested.toString(),
        paidSoFarLovelace: paidSoFar.toString(),
        claimableLovelace: claimable.toString(),
        remainingLovelace: locked.toString(),
        progressPct,
        status,
        txExplorerUrl: `${EXPLORER_TX}${u.input.txHash}`,
      };
    });

  const tvlLovelace = streams.reduce((acc, s) => acc + BigInt(s.lockedLovelace), 0n);

  return {
    network: manifest.network,
    nowMs,
    deployedAt: manifest.deployedAt,
    settings: {
      paused: settingsParams.paused,
      protocolFeeBps: Number(settingsParams.protocolFeeBps),
      feeTreasury: settingsParams.feeTreasury,
      policyId: manifest.settings.policyId,
      scriptAddress: manifest.settings.scriptAddress,
      txHash: manifest.settings.txHash,
      explorerUrl: manifest.settings.explorerUrl,
      addressExplorerUrl: `${EXPLORER_ADDR}${manifest.settings.scriptAddress}`,
    },
    smartWallet: {
      policyId: manifest.smartWallet.policyId,
      scriptAddress: manifest.smartWallet.scriptAddress,
      balanceLovelace: sumLovelace(swUtxos).toString(),
      utxoCount: swUtxos.length,
      txHash: manifest.smartWallet.txHash,
      explorerUrl: manifest.smartWallet.explorerUrl,
      addressExplorerUrl: `${EXPLORER_ADDR}${manifest.smartWallet.scriptAddress}`,
    },
    revocablePayroll: {
      policyId: manifest.revocablePayroll.policyId,
      scriptAddress: manifest.revocablePayroll.scriptAddress,
      policyExplorerUrl: `${EXPLORER_POLICY}${manifest.revocablePayroll.policyId}`,
      addressExplorerUrl: `${EXPLORER_ADDR}${manifest.revocablePayroll.scriptAddress}`,
      activeStreamCount: streams.length,
      tvlLovelace: tvlLovelace.toString(),
    },
    streams,
  };
}

export async function buildUnsignedCreateStream(input: {
  provider: ChainTxProvider;
  manifest: PreprodManifest;
  walletAddress: string;
  utxos: Array<string | UTxO>;
  collateral?: Array<string | UTxO>;
  beneficiaryAddress: string;
  totalLovelace: string;
  durationMs: number;
  revocable: boolean;
}) {
  const params = await fetchLiveSettingsParams(input.provider, input.manifest);
  if (params.paused) throw new Error("Protocol is currently paused in Settings.");

  const changeAddress = decodeCip30Address(input.walletAddress);
  const decodedUtxos = decodeCip30Utxos(input.utxos);
  const decodedCollateral = decodeCip30Utxos(input.collateral ?? []);
  const { pubKeyHash: lockerPkh } = deserializeAddress(changeAddress);
  if (!lockerPkh) throw new Error("Connected wallet address has no payment key hash.");

  const benAddr = decodeCip30Address(input.beneficiaryAddress);
  const { pubKeyHash: benPkh, scriptHash: benSh } = deserializeAddress(benAddr);
  if (!benPkh && !benSh) throw new Error("Invalid beneficiary address.");
  const beneficiary = benSh
    ? ({ kind: "script", hash: benSh } as const)
    : ({ kind: "key", hash: benPkh } as const);

  const total = BigInt(input.totalLovelace);
  if (total < 2_000_000n) throw new Error("Stream total must be at least 2 tADA.");
  if (input.durationMs < 60_000) throw new Error("Stream duration must be at least 1 minute.");

  const startTime = BigInt(Math.floor(Date.now() / 1000) * 1000);
  const endTime = startTime + BigInt(input.durationMs);
  const recoveryTime = endTime + 7n * 86_400_000n;

  const res = await createPayrollStream({
    provider: input.provider,
    network: "preprod",
    wallet: { changeAddress, utxos: decodedUtxos },
    collateralUtxos: decodedCollateral,
    settingsRef: settingsRefFrom(input.manifest),
    params,
    locker: { kind: "key", hash: lockerPkh },
    beneficiary,
    assets: [{ policyId: "", assetName: "", total }],
    startTime,
    endTime,
    recoveryTime,
    revocable: input.revocable,
  });

  const protocolFee = calcFee(total, params.protocolFeeBps);
  return {
    unsignedTx: res.built.tx,
    txHash: res.built.txHash,
    summary: {
      streamId: res.streamId,
      totalLovelace: total.toString(),
      protocolFeeLovelace: protocolFee.toString(),
      feeBps: Number(params.protocolFeeBps),
      feeTreasury: params.feeTreasury,
      beneficiaryAddress: benAddr,
      startTime: Number(startTime),
      endTime: Number(endTime),
      recoveryTime: Number(recoveryTime),
      revocable: input.revocable,
    },
  };
}

async function findActiveStreamUtxo(
  provider: ChainTxProvider,
  manifest: PreprodManifest,
  streamId: string,
): Promise<UTxO> {
  const unit = manifest.revocablePayroll.policyId + streamId;
  const utxos = await provider.fetchAddressUTxOs(manifest.revocablePayroll.scriptAddress, unit);
  const match = utxos.find((u) => u.output.plutusData !== undefined);
  if (!match) throw new Error(`Active stream ${streamId.slice(0, 12)}... not found on Preprod.`);
  return match;
}

export async function buildUnsignedClaimStream(input: {
  provider: ChainTxProvider;
  manifest: PreprodManifest;
  walletAddress: string;
  utxos: Array<string | UTxO>;
  collateral?: Array<string | UTxO>;
  streamId: string;
}) {
  const changeAddress = decodeCip30Address(input.walletAddress);
  const decodedUtxos = decodeCip30Utxos(input.utxos);
  const decodedCollateral = decodeCip30Utxos(input.collateral ?? []);
  const streamUtxo = await findActiveStreamUtxo(input.provider, input.manifest, input.streamId);
  const datum = parseStreamDatum(streamUtxo.output.plutusData!, 0);

  const validFrom = Date.now() - 15_000;
  const res = await claimPayrollStream({
    provider: input.provider,
    network: "preprod",
    wallet: { changeAddress, utxos: decodedUtxos },
    collateralUtxos: decodedCollateral,
    settingsRef: settingsRefFrom(input.manifest),
    streamUtxo,
    validFrom,
  });

  const ada = datum.assets.find((a) => a.policyId === "")?.total ?? 0n;
  const locked = BigInt(streamUtxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
  const vested = vestedQuantity(ada, datum.startTime, datum.endTime, BigInt(res.effectiveTimeMs));
  const rem = res.isFullClaim ? 0n : ada - vested;
  const claimable = locked > rem ? locked - rem : 0n;

  return {
    unsignedTx: res.built.tx,
    txHash: res.built.txHash,
    summary: {
      streamId: input.streamId,
      isFullClaim: res.isFullClaim,
      claimableLovelace: claimable.toString(),
      remainingLovelace: rem.toString(),
      effectiveTimeMs: res.effectiveTimeMs,
    },
  };
}

export async function buildUnsignedRevokeStream(input: {
  provider: ChainTxProvider;
  manifest: PreprodManifest;
  walletAddress: string;
  utxos: Array<string | UTxO>;
  collateral?: Array<string | UTxO>;
  streamId: string;
  beneficiaryAddress?: string;
}) {
  const changeAddress = decodeCip30Address(input.walletAddress);
  const decodedUtxos = decodeCip30Utxos(input.utxos);
  const decodedCollateral = decodeCip30Utxos(input.collateral ?? []);
  const streamUtxo = await findActiveStreamUtxo(input.provider, input.manifest, input.streamId);
  const datum = parseStreamDatum(streamUtxo.output.plutusData!, 0);

  let beneficiaryAddress = input.beneficiaryAddress?.trim();
  if (!beneficiaryAddress) {
    if (input.streamId === input.manifest.demoStream.streamId) {
      beneficiaryAddress = input.manifest.demoStream.beneficiary;
    } else {
      beneficiaryAddress = serializeAddressObj(
        datum.beneficiary.kind === "script"
          ? scriptAddress(datum.beneficiary.hash)
          : pubKeyAddress(datum.beneficiary.hash),
        0,
      );
    }
  }

  const res = await revokeAndSettleStream({
    provider: input.provider,
    network: "preprod",
    wallet: { changeAddress, utxos: decodedUtxos },
    collateralUtxos: decodedCollateral,
    settingsRef: settingsRefFrom(input.manifest),
    streamUtxo,
    beneficiaryAddress,
    lockerReturnAddress: changeAddress,
    validFrom: Date.now() - 15_000,
    windowMs: 180_000,
  });

  const adaSplit = res.splits.find((s) => s.policyId === "");
  return {
    unsignedTx: res.built.tx,
    txHash: res.built.txHash,
    summary: {
      streamId: input.streamId,
      beneficiaryAddress,
      lockerReturnAddress: changeAddress,
      dueToBeneficiaryLovelace: (adaSplit?.dueToBeneficiary ?? 0n).toString(),
      refundToLockerLovelace: (adaSplit?.refundToLocker ?? 0n).toString(),
      fromMs: res.fromMs,
      untilMs: res.untilMs,
    },
  };
}
