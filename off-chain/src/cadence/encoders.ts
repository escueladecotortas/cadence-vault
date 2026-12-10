import {
  applyParamsToScript,
  type Data,
  deserializeDatum,
  mConStr0,
  mConStr1,
  mConStr2,
  resolveScriptHash,
  serializeAddressObj,
  serializePlutusScript,
} from "@meshsdk/core";
import {
  addressToData,
  type Credential,
  credentialToData,
  outputRefToData,
} from "@contracts-library/meshjs";

import { type Blueprint, findValidator, LANGUAGE_VERSION } from "../blueprint.js";
import type {
  CadenceParams,
  DeployedPayrollScript,
  StreamDatumInput,
  VestedAssetInput,
} from "./types.js";

/** Plutus `Bool`: `False` = Constr 0 [], `True` = Constr 1 []. */
export function boolToData(value: boolean): Data {
  return value ? mConStr1([]) : mConStr0([]);
}

/** Encode `CadenceParams { paused, protocol_fee_bps, fee_treasury }`. */
export function cadenceParamsToData(params: CadenceParams): Data {
  return mConStr0([
    boolToData(params.paused),
    params.protocolFeeBps,
    addressToData(params.feeTreasury),
  ]);
}

/**
 * Encode `CadenceSettingsWrapper { params }` as `Constr(0, [CadenceParams])`,
 * satisfying `contracts_library/settings/typed.validate_datum`.
 */
export function cadenceSettingsWrapperToData(params: CadenceParams): Data {
  return mConStr0([cadenceParamsToData(params)]);
}

/** Encode `contracts_library/vesting/types.VestedAsset`. */
export function vestedAssetToData(asset: VestedAssetInput): Data {
  return mConStr0([asset.policyId, asset.assetName, asset.total]);
}

/** Encode `cadence_vault/types.StreamDatum` (10 fields in exact Aiken order). */
export function streamDatumToData(datum: StreamDatumInput): Data {
  return mConStr0([
    datum.streamId,
    credentialToData(datum.locker),
    credentialToData(datum.beneficiary),
    datum.assets.map(vestedAssetToData),
    datum.startTime,
    datum.endTime,
    datum.recoveryTime,
    boolToData(datum.revocable),
    datum.feeBps,
    addressToData(datum.feeTreasury),
  ]);
}

// --------------------------- Redeemers ---------------------------------------

export function mintStreamRedeemer(
  utxoRef: { txHash: string; outputIndex: number },
  outIx: number,
): Data {
  return mConStr0([outputRefToData(utxoRef), outIx]);
}

export function burnStreamRedeemer(): Data {
  return mConStr1([]);
}

export function claimRedeemer(): Data {
  return mConStr0([]);
}

export function revokeAndSettleRedeemer(): Data {
  return mConStr1([]);
}

export function cancelPostRecoveryRedeemer(): Data {
  return mConStr2([]);
}

// --------------------------- Decoders ----------------------------------------

type PlutusJsonNode = {
  constructor?: number | bigint;
  fields?: PlutusJsonNode[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJsonNode[];
};

function readConstrIndex(node: PlutusJsonNode | undefined, label: string): number {
  const idx = node?.constructor;
  if (typeof idx !== "number" && typeof idx !== "bigint") {
    throw new Error(`Expected Plutus constructor for ${label}`);
  }
  return Number(idx);
}

function readBytes(node: PlutusJsonNode | undefined, label: string): string {
  if (typeof node?.bytes !== "string") {
    throw new Error(`Expected Plutus bytes for ${label}`);
  }
  return node.bytes;
}

function readBigInt(node: PlutusJsonNode | undefined, label: string): bigint {
  if (typeof node?.int !== "number" && typeof node?.int !== "bigint") {
    throw new Error(`Expected Plutus int for ${label}`);
  }
  return BigInt(node.int);
}

function decodeBool(node: PlutusJsonNode | undefined, label: string): boolean {
  const idx = readConstrIndex(node, label);
  if (idx !== 0 && idx !== 1) throw new Error(`Invalid Bool constructor ${idx} for ${label}`);
  return idx === 1;
}

function decodeCredential(node: PlutusJsonNode | undefined, label: string): Credential {
  const idx = readConstrIndex(node, label);
  const hash = readBytes(node?.fields?.[0], `${label}.hash`);
  if (idx === 0) return { kind: "key", hash };
  if (idx === 1) return { kind: "script", hash };
  throw new Error(`Invalid Credential constructor ${idx} for ${label}`);
}

/** Decode a CBOR-encoded `CadenceSettingsWrapper` back into `CadenceParams`. */
export function parseCadenceSettingsWrapper(
  datumCbor: string,
  networkId: 0 | 1 = 0,
): CadenceParams {
  const wrapper = deserializeDatum<PlutusJsonNode>(datumCbor);
  if (readConstrIndex(wrapper, "CadenceSettingsWrapper") !== 0 || !wrapper.fields?.[0]) {
    throw new Error("Invalid CadenceSettingsWrapper datum");
  }
  const paramsNode = wrapper.fields[0];
  if (readConstrIndex(paramsNode, "CadenceParams") !== 0 || (paramsNode.fields?.length ?? 0) !== 3) {
    throw new Error("Invalid CadenceParams datum");
  }
  const [pausedNode, feeBpsNode, treasuryNode] = paramsNode.fields!;
  return {
    paused: decodeBool(pausedNode, "paused"),
    protocolFeeBps: readBigInt(feeBpsNode, "protocol_fee_bps"),
    feeTreasury: serializeAddressObj(treasuryNode as never, networkId),
  };
}

/** Decode a CBOR-encoded inline `StreamDatum` back into `StreamDatumInput`. */
export function parseStreamDatum(
  datumCbor: string,
  networkId: 0 | 1 = 0,
): StreamDatumInput {
  const root = deserializeDatum<PlutusJsonNode>(datumCbor);
  if (readConstrIndex(root, "StreamDatum") !== 0 || (root.fields?.length ?? 0) !== 10) {
    throw new Error("Invalid StreamDatum CBOR");
  }
  const f = root.fields!;
  const assetsList = f[3]?.list;
  if (!Array.isArray(assetsList)) throw new Error("Expected list for StreamDatum.assets");
  const assets: VestedAssetInput[] = assetsList.map((item, i) => {
    if (readConstrIndex(item, `assets[${i}]`) !== 0 || (item.fields?.length ?? 0) !== 3) {
      throw new Error(`Invalid VestedAsset at index ${i}`);
    }
    return {
      policyId: readBytes(item.fields![0], `assets[${i}].policy`),
      assetName: readBytes(item.fields![1], `assets[${i}].name`),
      total: readBigInt(item.fields![2], `assets[${i}].total`),
    };
  });

  return {
    streamId: readBytes(f[0], "stream_id"),
    locker: decodeCredential(f[1], "locker"),
    beneficiary: decodeCredential(f[2], "beneficiary"),
    assets,
    startTime: readBigInt(f[4], "start_time"),
    endTime: readBigInt(f[5], "end_time"),
    recoveryTime: readBigInt(f[6], "recovery_time"),
    revocable: decodeBool(f[7], "revocable"),
    feeBps: readBigInt(f[8], "fee_bps"),
    feeTreasury: serializeAddressObj(f[9] as never, networkId),
  };
}

// --------------------------- Script Parameterization -------------------------

/**
 * Parameterize `revocable_payroll(settings_policy, settings_token_name)` from
 * the CIP-57 blueprint and derive its `policyId` and script bech32 `address`.
 */
export function applyPayrollParams(
  blueprint: Blueprint,
  settingsPolicy: string,
  settingsTokenName: string,
  networkId: 0 | 1 = 0,
): DeployedPayrollScript {
  const compiledCode = findValidator(blueprint, "revocable_payroll.mint");
  const code = applyParamsToScript(compiledCode, [settingsPolicy, settingsTokenName]);
  const script = { code, version: LANGUAGE_VERSION };
  const policyId = resolveScriptHash(code, LANGUAGE_VERSION);
  const address = serializePlutusScript(script, undefined, networkId).address;
  return { script, policyId, address };
}
