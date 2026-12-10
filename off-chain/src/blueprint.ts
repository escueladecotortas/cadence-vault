import type { IFetcher, ISubmitter, UTxO } from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by `aiken build`. Index signatures
 * tolerate extra fields carried by a real `plutus.json`.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** Reference to a one-shot seed UTxO. */
export type SeedUtxo = {
  txHash: string;
  outputIndex: number;
};

/**
 * A deployed contracts-library Settings instance: its NFT policy id, hex token
 * name, and script address.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/** Provider capable of reading chain state and submitting transactions. */
export type ChainTxProvider = IFetcher & ISubmitter;

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * Look up a validator's compiled CBOR by `"<validator>.<purpose>"` suffix,
 * independent of its Aiken module prefix.
 */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** The UTxO holding the settings NFT, or undefined if not on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}
