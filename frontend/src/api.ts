import type { ProtocolState, RevokeBuildResponse } from "./types";

const REQUEST_TIMEOUT_MS = 30_000;
const STATE_TIMEOUT_MS = 15_000;

async function apiRequest<T>(
  path: string,
  init?: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(path, {
      ...init,
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
      signal: controller.signal,
    });
    const rawText = await res.text();
    let data: (T & { error?: string }) | undefined;
    try {
      data = rawText ? (JSON.parse(rawText) as T & { error?: string }) : undefined;
    } catch {
      throw new Error(
        `CadenceVault Preprod API is waking up or temporarily unavailable (HTTP ${res.status}). Please retry in a few seconds.`,
      );
    }
    if (!res.ok) {
      throw new Error(data?.error || `Request failed (HTTP ${res.status}).`);
    }
    if (!data) {
      throw new Error("Empty response from CadenceVault Preprod API.");
    }
    return data;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error("Request timed out contacting CadenceVault Preprod API.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function fetchProtocolState(): Promise<ProtocolState> {
  return apiRequest<ProtocolState>("/api/state", undefined, STATE_TIMEOUT_MS);
}

export function inspectWalletPayload(body: {
  walletAddress: string;
  utxos: string[];
  collateral: string[];
}) {
  return apiRequest<{
    address: string;
    pubKeyHash: string;
    totalLovelace: string;
    utxoCount: number;
    collateralCount: number;
  }>("/api/wallet/inspect", { method: "POST", body: JSON.stringify(body) });
}

export function buildCreateStreamTx(body: {
  walletAddress: string;
  utxos: string[];
  collateral: string[];
  beneficiaryAddress: string;
  totalLovelace: string;
  durationMs: number;
  revocable: boolean;
}) {
  return apiRequest<{
    unsignedTx: string;
    txHash: string;
    summary: { streamId: string; protocolFeeLovelace: string; totalLovelace: string };
  }>("/api/tx/create-stream", { method: "POST", body: JSON.stringify(body) });
}

export function buildClaimTx(body: {
  walletAddress: string;
  utxos: string[];
  collateral: string[];
  streamId: string;
}) {
  return apiRequest<{
    unsignedTx: string;
    txHash: string;
    summary: { streamId: string; isFullClaim: boolean; claimableLovelace: string };
  }>("/api/tx/claim", { method: "POST", body: JSON.stringify(body) });
}

export function buildRevokeTx(body: {
  walletAddress: string;
  utxos: string[];
  collateral: string[];
  streamId: string;
  beneficiaryAddress?: string;
}) {
  return apiRequest<RevokeBuildResponse>("/api/tx/revoke", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function submitSignedTx(body: { unsignedTx: string; witnessSet: string }) {
  return apiRequest<{ txHash: string; explorerUrl: string }>("/api/tx/submit", {
    method: "POST",
    body: JSON.stringify(body),
  });
}
