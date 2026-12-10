import { inspectWalletPayload } from "./api";
import type { WalletSession } from "./types";

interface Cip30Api {
  getNetworkId: () => Promise<number>;
  getChangeAddress: () => Promise<string>;
  getUtxos: () => Promise<string[] | undefined>;
  getCollateral?: () => Promise<string[] | undefined>;
  signTx: (tx: string, partialSign?: boolean) => Promise<string>;
}

interface Cip30Provider {
  name?: string;
  icon?: string;
  enable: () => Promise<Cip30Api>;
}

declare global {
  interface Window {
    cardano?: Record<string, Cip30Provider | undefined>;
  }
}

export interface DetectedWallet {
  id: string;
  name: string;
}

const KNOWN_WALLETS: Array<{ id: string; label: string }> = [
  { id: "lace", label: "Lace" },
  { id: "eternl", label: "Eternl" },
  { id: "vespr", label: "Vespr" },
  { id: "nami", label: "Nami" },
];

function capitalizeWalletName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "Wallet";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function detectCip30Wallets(): DetectedWallet[] {
  const cardano = window.cardano;
  if (!cardano) return [];
  return KNOWN_WALLETS.filter((w) => typeof cardano[w.id]?.enable === "function").map(
    (w) => ({ id: w.id, name: capitalizeWalletName(cardano[w.id]?.name || w.label) }),
  );
}

export function formatClientError(err: unknown): string {
  let msg = "";
  if (err instanceof Error) {
    msg = err.message;
  } else if (typeof err === "object" && err !== null) {
    const obj = err as { info?: unknown; message?: unknown };
    msg =
      typeof obj.info === "string"
        ? obj.info
        : typeof obj.message === "string"
          ? obj.message
          : String(err);
  } else {
    msg = String(err ?? "Unexpected error");
  }
  if (/User declined|user rejected|refused to sign|cancell?ed/i.test(msg)) {
    return "Transaction signature was cancelled in wallet.";
  }
  return msg.length > 240 ? `${msg.slice(0, 237)}...` : msg;
}

export async function connectCip30Wallet(walletId: string): Promise<WalletSession> {
  const provider = window.cardano?.[walletId];
  if (!provider) {
    throw new Error(`CIP-30 wallet "${walletId}" is not installed in this browser.`);
  }
  const api = await provider.enable();
  const networkId = await api.getNetworkId();

  const readRaw = async () => {
    const [walletAddress, utxos, collateral] = await Promise.all([
      api.getChangeAddress(),
      api.getUtxos(),
      api.getCollateral ? api.getCollateral().catch(() => []) : Promise.resolve([]),
    ]);
    return {
      walletAddress,
      utxos: utxos ?? [],
      collateral: collateral ?? [],
    };
  };

  const initial = await readRaw();
  const info = await inspectWalletPayload(initial);

  const refreshWallet = async () => {
    const fresh = await readRaw();
    const inspected = await inspectWalletPayload(fresh);
    return {
      totalLovelace: inspected.totalLovelace,
      utxoCount: inspected.utxoCount,
      collateralCount: inspected.collateralCount,
    };
  };

  return {
    id: walletId,
    name: capitalizeWalletName(provider.name || walletId),
    networkId,
    address: info.address,
    pubKeyHash: info.pubKeyHash,
    totalLovelace: info.totalLovelace,
    utxoCount: info.utxoCount,
    collateralCount: info.collateralCount,
    getTxPayload: readRaw,
    refreshWallet,
    signTx: (unsignedTx: string) => api.signTx(unsignedTx, true),
  };
}

export function formatAda(lovelace: string | bigint, decimals = 4): string {
  const n = typeof lovelace === "bigint" ? lovelace : BigInt(lovelace || "0");
  const whole = n / 1_000_000n;
  const frac = (n % 1_000_000n).toString().padStart(6, "0").slice(0, decimals);
  return `${whole.toLocaleString("en-US")}.${frac}`;
}

export function truncateMid(value: string, head = 12, tail = 8): string {
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}
