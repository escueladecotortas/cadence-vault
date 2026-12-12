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

function extractRawError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null) {
    const obj = err as { info?: unknown; message?: unknown };
    if (typeof obj.info === "string" && obj.info.trim()) return obj.info;
    if (typeof obj.message === "string" && obj.message.trim()) return obj.message;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err ?? "Unexpected error");
}

function isChannelShutdownError(err: unknown): boolean {
  const msg = extractRawError(err);
  return /was shutdown|no longer be used|cardano-wallet-api|channel.*closed|extension context invalidated/i.test(
    msg,
  );
}

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label = "Operation",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${ms}ms.`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function formatClientError(err: unknown): string {
  const msg = extractRawError(err);
  if (/User declined|user rejected|refused to sign|cancell?ed/i.test(msg)) {
    return "Transaction signature was cancelled in wallet.";
  }
  if (isChannelShutdownError(err)) {
    return "Lace wallet connection timed out after inactivity. Please disconnect and reconnect Lace, then try again.";
  }
  return msg.length > 240 ? `${msg.slice(0, 237)}...` : msg;
}

const WALLET_OP_TIMEOUT_MS = 15_000;

export async function connectCip30Wallet(walletId: string): Promise<WalletSession> {
  const provider = window.cardano?.[walletId];
  if (!provider) {
    throw new Error(`CIP-30 wallet "${walletId}" is not installed in this browser.`);
  }
  const walletProvider = provider;
  const walletLabel = capitalizeWalletName(walletProvider.name || walletId);
  let activeApi = await withTimeout(
    walletProvider.enable(),
    WALLET_OP_TIMEOUT_MS,
    `${walletLabel} wallet connection`,
  );

  async function withFreshWalletApi<T>(
    op: (api: Cip30Api) => Promise<T>,
    timeoutLabel?: string,
  ): Promise<T> {
    const runOp = (api: Cip30Api) =>
      timeoutLabel ? withTimeout(op(api), WALLET_OP_TIMEOUT_MS, timeoutLabel) : op(api);

    try {
      return await runOp(activeApi);
    } catch (err) {
      if (!isChannelShutdownError(err)) throw err;
      try {
        activeApi = await withTimeout(
          walletProvider.enable(),
          WALLET_OP_TIMEOUT_MS,
          `${walletLabel} wallet reconnect`,
        );
        return await runOp(activeApi);
      } catch (retryErr) {
        if (isChannelShutdownError(retryErr)) {
          throw new Error(
            `${walletLabel} wallet channel timed out after inactivity. Please disconnect and reconnect ${walletLabel}, then try again.`,
          );
        }
        throw retryErr;
      }
    }
  }

  const networkId = await withFreshWalletApi(
    (api) => api.getNetworkId(),
    `${walletLabel} network check`,
  );

  const readRaw = () =>
    withFreshWalletApi(async (api) => {
      const [walletAddress, utxos, collateral] = await Promise.all([
        api.getChangeAddress(),
        api.getUtxos(),
        api.getCollateral
          ? api.getCollateral().catch((colErr) => {
              if (isChannelShutdownError(colErr)) throw colErr;
              return [];
            })
          : Promise.resolve([]),
      ]);
      return {
        walletAddress,
        utxos: utxos ?? [],
        collateral: collateral ?? [],
      };
    }, `${walletLabel} wallet read`);

  const initial = await readRaw();
  const info = await withTimeout(
    inspectWalletPayload(initial),
    WALLET_OP_TIMEOUT_MS,
    `${walletLabel} wallet inspect`,
  );

  const refreshWallet = async () => {
    const fresh = await withTimeout(readRaw(), 5_000, `${walletLabel} wallet read`);
    const inspected = await withTimeout(
      inspectWalletPayload(fresh),
      5_000,
      `${walletLabel} wallet inspect`,
    );
    return {
      totalLovelace: inspected.totalLovelace,
      utxoCount: inspected.utxoCount,
      collateralCount: inspected.collateralCount,
    };
  };

  return {
    id: walletId,
    name: walletLabel,
    networkId,
    address: info.address,
    pubKeyHash: info.pubKeyHash,
    totalLovelace: info.totalLovelace,
    utxoCount: info.utxoCount,
    collateralCount: info.collateralCount,
    getTxPayload: () => withTimeout(readRaw(), WALLET_OP_TIMEOUT_MS, `${walletLabel} wallet read`),
    refreshWallet,
    // Intentionally no timeout on signTx: user confirmation in the wallet popup is manual.
    signTx: (unsignedTx: string) =>
      withFreshWalletApi((api) => api.signTx(unsignedTx, true)),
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
