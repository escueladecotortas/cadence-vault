export type CredentialInfo = {
  kind: "key" | "script";
  hash: string;
};

export type StreamStatus = "pending" | "streaming" | "fully_vested" | "recoverable";

export interface StreamItem {
  streamId: string;
  utxoRef: { txHash: string; outputIndex: number };
  locker: CredentialInfo;
  beneficiary: CredentialInfo;
  knownBeneficiaryAddress?: string;
  knownLockerAddress?: string;
  revocable: boolean;
  feeBps: number;
  startTime: number;
  endTime: number;
  recoveryTime: number;
  totalLovelace: string;
  lockedLovelace: string;
  vestedLovelace: string;
  paidSoFarLovelace: string;
  claimableLovelace: string;
  remainingLovelace: string;
  progressPct: number;
  status: StreamStatus;
  txExplorerUrl: string;
}

export interface ProtocolState {
  network: "preprod";
  nowMs: number;
  deployedAt: string;
  settings: {
    paused: boolean;
    protocolFeeBps: number;
    feeTreasury: string;
    policyId: string;
    scriptAddress: string;
    txHash: string;
    explorerUrl: string;
    addressExplorerUrl: string;
  };
  smartWallet: {
    policyId: string;
    scriptAddress: string;
    balanceLovelace: string;
    utxoCount: number;
    txHash: string;
    explorerUrl: string;
    addressExplorerUrl: string;
  };
  revocablePayroll: {
    policyId: string;
    scriptAddress: string;
    policyExplorerUrl: string;
    addressExplorerUrl: string;
    activeStreamCount: number;
    tvlLovelace: string;
  };
  streams: StreamItem[];
}

export interface WalletSession {
  id: string;
  name: string;
  networkId: number;
  address: string;
  pubKeyHash: string;
  totalLovelace: string;
  utxoCount: number;
  collateralCount: number;
  getTxPayload: () => Promise<{
    walletAddress: string;
    utxos: string[];
    collateral: string[];
  }>;
  refreshWallet: () => Promise<{
    totalLovelace: string;
    utxoCount: number;
    collateralCount: number;
  }>;
  signTx: (unsignedTx: string) => Promise<string>;
}

export interface TxReceipt {
  action: string;
  txHash: string;
  explorerUrl: string;
}

export interface RevokeBuildResponse {
  unsignedTx: string;
  txHash: string;
  summary: {
    streamId: string;
    beneficiaryAddress: string;
    lockerReturnAddress: string;
    dueToBeneficiaryLovelace: string;
    refundToLockerLovelace: string;
    fromMs: number;
    untilMs: number;
  };
}
