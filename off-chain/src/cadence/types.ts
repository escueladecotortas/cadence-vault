import type { PlutusScript } from "@meshsdk/core";
import type { Credential } from "@contracts-library/meshjs";

import type { SettingsRef } from "../blueprint.js";
import type { SettingsDeployment } from "../settings.js";

/** Hard on-chain protocol fee ceiling (5.00% = 500 bps). */
export const MAX_FEE_BPS = 500n;

/** Basis-point denominator (100% = 10_000 bps). */
export const BPS_DENOMINATOR = 10_000n;

/** Maximum validity window allowed on `RevokeAndSettle` (15 minutes in ms). */
export const MAX_REVOKE_WINDOW_MS = 900_000n;

/** Safe min-ADA floor for stream UTxOs (inline datum + Beacon NFT + native tokens). */
export const DEFAULT_MIN_UTXO_LOVELACE = 2_000_000n;

/** Safe min-ADA floor for fee / settlement payout UTxOs (with inline datum tag). */
export const DEFAULT_PAYOUT_MIN_LOVELACE = 2_000_000n;

export interface CadenceParams {
  paused: boolean;
  protocolFeeBps: bigint;
  feeTreasury: string;
}

export interface VestedAssetInput {
  /** Empty string "" for ADA; 56-hex policy ID for native tokens. */
  policyId: string;
  /** Empty string "" for ADA; hex-encoded asset name for native tokens. */
  assetName: string;
  total: bigint;
}

export interface StreamDatumInput {
  streamId: string;
  locker: Credential;
  beneficiary: Credential;
  assets: VestedAssetInput[];
  startTime: bigint;
  endTime: bigint;
  recoveryTime: bigint;
  revocable: boolean;
  feeBps: bigint;
  feeTreasury: string;
}

export interface RevokeSplit {
  policyId: string;
  assetName: string;
  dueToBeneficiary: bigint;
  refundToLocker: bigint;
}

export interface DeployedPayrollScript {
  script: PlutusScript;
  policyId: string;
  address: string;
}

export interface DeployedSmartWallet {
  script: PlutusScript;
  policyId: string;
  address: string;
  walletTokenName: string;
  configSettingsRef: SettingsRef;
}

export interface DeployedCadence {
  settingsRef: SettingsRef;
  settingsDeployment: SettingsDeployment;
  payroll: DeployedPayrollScript;
  smartWallet?: DeployedSmartWallet;
}

/** Mesh asset unit: "lovelace" for ADA, or policyId + assetNameHex. */
export function assetUnit(policyId: string, assetName: string): string {
  return policyId === "" ? "lovelace" : policyId + assetName;
}

function compareHexBytes(a: string, b: string): number {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  return Buffer.compare(bufA, bufB);
}

/**
 * Sort assets in strict byte-wise ascending `(policyId, assetName)` order,
 * mirroring `contracts_library/vesting/linear.bundle_well_formed`.
 */
export function sortVestedAssets(assets: VestedAssetInput[]): VestedAssetInput[] {
  if (assets.length === 0) {
    throw new Error("Stream must contain at least one vested asset.");
  }
  const sorted = [...assets].sort((a, b) => {
    const pCmp = compareHexBytes(a.policyId, b.policyId);
    return pCmp !== 0 ? pCmp : compareHexBytes(a.assetName, b.assetName);
  });
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i]!;
    if (cur.total <= 0n) {
      throw new Error(`Asset total must be strictly positive (got ${cur.total}).`);
    }
    if (i > 0) {
      const prev = sorted[i - 1]!;
      if (
        prev.policyId.toLowerCase() === cur.policyId.toLowerCase() &&
        prev.assetName.toLowerCase() === cur.assetName.toLowerCase()
      ) {
        throw new Error(`Duplicate vested asset: ${assetUnit(cur.policyId, cur.assetName)}`);
      }
    }
  }
  return sorted;
}

/** Exact mirror of `on-chain/lib/cadence_vault/helpers.ak` `calc_fee`. */
export function calcFee(total: bigint, feeBps: bigint): bigint {
  if (feeBps < 0n || feeBps > MAX_FEE_BPS) {
    throw new Error(`feeBps must be between 0 and ${MAX_FEE_BPS} (got ${feeBps}).`);
  }
  if (total < 0n) {
    throw new Error(`total must be non-negative (got ${total}).`);
  }
  return (total * feeBps) / BPS_DENOMINATOR;
}

/** Exact mirror of `contracts_library/vesting/linear.ak` `vested_quantity`. */
export function vestedQuantity(
  total: bigint,
  startTime: bigint,
  endTime: bigint,
  now: bigint,
): bigint {
  if (startTime >= endTime) {
    throw new Error("Invalid schedule: startTime must be strictly less than endTime.");
  }
  if (now <= startTime) return 0n;
  if (now >= endTime) return total;
  return (total * (now - startTime)) / (endTime - startTime);
}

/** Exact mirror of `on-chain/lib/cadence_vault/helpers.ak` `compute_revoke_split`. */
export function computeRevokeSplit(
  total: bigint,
  currentLocked: bigint,
  startTime: bigint,
  endTime: bigint,
  tHigh: bigint,
): { dueToBeneficiary: bigint; refundToLocker: bigint } {
  const accrued = vestedQuantity(total, startTime, endTime, tHigh);
  const paidSoFar = total > currentLocked ? total - currentLocked : 0n;
  const rawDue = accrued > paidSoFar ? accrued - paidSoFar : 0n;
  const dueToBeneficiary = rawDue > currentLocked ? currentLocked : rawDue;
  const refundToLocker = currentLocked - dueToBeneficiary;
  return { dueToBeneficiary, refundToLocker };
}
