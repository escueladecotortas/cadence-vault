import {
  BlockfrostProvider,
  customNetwork,
  KoiosProvider,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

export type CadenceNetwork = "preview" | "preprod" | "mainnet";
export type CadenceProviderKind = "yaci" | "demeter" | "koios" | "blockfrost";
export type CadenceProvider = YaciProvider | BlockfrostProvider | KoiosProvider;

const NETWORK_IDS: Record<CadenceNetwork, 0 | 1> = {
  preview: 0,
  preprod: 0,
  mainnet: 1,
};

const DEFAULT_DEMETER_HOST_SUFFIX = "blockfrost-m1.dmtr.host";
const DEFAULT_TIMEOUT_MS = 30_000;

export type CadenceProviderConfig =
  | {
      kind: "yaci";
      network: CadenceNetwork;
      networkId: 0 | 1;
      url: string;
      adminUrl?: string;
      timeoutMs: number;
    }
  | {
      kind: "demeter";
      network: CadenceNetwork;
      networkId: 0 | 1;
      url: string;
      redactedUrl: string;
      timeoutMs: number;
    }
  | {
      kind: "koios";
      network: CadenceNetwork;
      networkId: 0 | 1;
      koiosNetwork: "api" | "preview" | "preprod";
      apiKey?: string;
      fallback?: boolean;
      timeoutMs: number;
    }
  | {
      kind: "blockfrost";
      network: CadenceNetwork;
      networkId: 0 | 1;
      apiKey: string;
      timeoutMs: number;
    };

/**
 * Build Demeter's Blockfrost-compatible URL with the API key injected in the
 * hostname (required by MeshJS `BlockfrostProvider` custom-URL mode).
 */
export function buildDemeterUrl(
  apiKey: string,
  network: CadenceNetwork = "preprod",
  hostSuffix = DEFAULT_DEMETER_HOST_SUFFIX,
  fullHost?: string,
): string {
  const cleanKey = apiKey.trim();
  if (!cleanKey) throw new Error("DEMETER_API_KEY must be non-empty");
  if (fullHost && fullHost.trim()) {
    const cleanFullHost = fullHost.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
    return `https://${cleanKey}.${cleanFullHost}/api/v0`;
  }
  const cleanHost = hostSuffix.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return `https://${cleanKey}.cardano-${network}.${cleanHost}/api/v0`;
}

function parseTimeoutMs(raw: string | undefined): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

function parseNetwork(raw: string | undefined): CadenceNetwork {
  const value = (raw ?? "").trim() || "preprod";
  if (value in NETWORK_IDS) return value as CadenceNetwork;
  throw new Error(
    `Invalid CARDANO_NETWORK "${value}". Expected one of: preview, preprod, mainnet.`,
  );
}

/**
 * Resolve the active chain provider from environment variables without ever
 * leaking secret API keys into error messages.
 *
 * Priority:
 *   1. `INDEXER_URL` (local Yaci DevKit seam)
 *   2. `CARDANO_PROVIDER=demeter` or `DEMETER_API_KEY`
 *   3. `CARDANO_PROVIDER=blockfrost` or `BLOCKFROST_API_KEY`
 *   4. `CARDANO_PROVIDER=koios` (with optional `KOIOS_API_KEY`; empty uses public tier) or `KOIOS_API_KEY`
 *   5. Zero-config fallback: keyless public Koios for the selected `CARDANO_NETWORK` (default `preprod`)
 */
export function resolveCadenceProviderConfig(
  env: Record<string, string | undefined> = process.env,
): CadenceProviderConfig {
  const network = parseNetwork(env.CARDANO_NETWORK);
  const networkId = NETWORK_IDS[network];
  const timeoutMs = parseTimeoutMs(env.CARDANO_PROVIDER_TIMEOUT_MS);

  const indexerUrl = (env.INDEXER_URL ?? "").trim();
  if (indexerUrl) {
    const adminUrl = (env.YACI_ADMIN_URL ?? "").trim() || undefined;
    return { kind: "yaci", network, networkId, url: indexerUrl, adminUrl, timeoutMs };
  }

  const explicit = (env.CARDANO_PROVIDER ?? "").trim().toLowerCase();
  const demeterKey = (env.DEMETER_API_KEY ?? "").trim();
  const koiosKey = (env.KOIOS_API_KEY ?? "").trim();
  const blockfrostKey = (env.BLOCKFROST_API_KEY ?? "").trim();
  const hostSuffix = (env.DEMETER_HOST_SUFFIX ?? "").trim() || DEFAULT_DEMETER_HOST_SUFFIX;
  const fullHost = (env.DEMETER_HOST ?? "").trim() || undefined;

  if (explicit === "demeter" || (!explicit && demeterKey)) {
    if (!demeterKey) {
      throw new Error("CARDANO_PROVIDER=demeter requires DEMETER_API_KEY to be set.");
    }
    return {
      kind: "demeter",
      network,
      networkId,
      url: buildDemeterUrl(demeterKey, network, hostSuffix, fullHost),
      redactedUrl: buildDemeterUrl("***", network, hostSuffix, fullHost),
      timeoutMs,
    };
  }

  if (explicit === "blockfrost" || (!explicit && blockfrostKey)) {
    if (!blockfrostKey) {
      throw new Error("CARDANO_PROVIDER=blockfrost requires BLOCKFROST_API_KEY to be set.");
    }
    if (!blockfrostKey.toLowerCase().startsWith(network)) {
      throw new Error(
        `BLOCKFROST_API_KEY prefix does not match CARDANO_NETWORK="${network}". Use a "${network}..." Blockfrost project ID.`,
      );
    }
    return { kind: "blockfrost", network, networkId, apiKey: blockfrostKey, timeoutMs };
  }

  if (explicit === "koios" || (!explicit && koiosKey)) {
    const koiosNetwork = network === "mainnet" ? "api" : network;
    return {
      kind: "koios",
      network,
      networkId,
      koiosNetwork,
      apiKey: koiosKey || undefined,
      timeoutMs,
    };
  }

  if (!explicit) {
    const koiosNetwork = network === "mainnet" ? "api" : network;
    return {
      kind: "koios",
      network,
      networkId,
      koiosNetwork,
      apiKey: undefined,
      fallback: true,
      timeoutMs,
    };
  }

  throw new Error(
    `Invalid CARDANO_PROVIDER "${explicit}". Expected one of: demeter, blockfrost, koios.`,
  );
}

/** Instantiate the MeshJS v2 provider matching `config`. */
export function createCadenceProvider(config: CadenceProviderConfig): CadenceProvider {
  switch (config.kind) {
    case "yaci":
      return config.adminUrl
        ? new YaciProvider(config.url, config.adminUrl)
        : new YaciProvider(config.url);
    case "demeter":
      return new BlockfrostProvider(config.url);
    case "koios":
      return config.apiKey
        ? new KoiosProvider(config.koiosNetwork, config.apiKey)
        : new KoiosProvider(config.koiosNetwork);
    case "blockfrost":
      return new BlockfrostProvider(config.apiKey);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Provider timeout after ${timeoutMs}ms while calling ${label}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Resolve Mesh `NetworkInput` for `TxBuilder`: public network name for
 * Demeter/Koios/Blockfrost, or live devnet `customNetwork` derived from Yaci.
 */
export async function resolveCadenceNetwork(
  config: CadenceProviderConfig,
  provider: CadenceProvider,
): Promise<NetworkInput> {
  if (config.kind !== "yaci") return config.network;
  const yaci = provider as YaciProvider;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await withTimeout(yaci.get("genesis"), config.timeoutMs, "genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // Yaci Store may omit /genesis; keep standard 1s devnet slots.
  }

  const block = await withTimeout(yaci.get("blocks/latest"), config.timeoutMs, "blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("Local devnet returned no latest block to derive slot timing.");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}
