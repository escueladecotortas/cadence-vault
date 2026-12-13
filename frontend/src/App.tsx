import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, ExternalLink, X, XCircle } from "lucide-react";

import { fetchProtocolState } from "./api";
import {
  connectCip30Wallet,
  detectCip30Wallets,
  formatClientError,
  type DetectedWallet,
  withTimeout,
} from "./cip30";
import { CreateStreamForm } from "./components/CreateStreamForm";
import { HeaderBar } from "./components/HeaderBar";
import { ProtocolMetrics } from "./components/ProtocolMetrics";
import { SecurityProofSection } from "./components/SecurityProofSection";
import { StreamList } from "./components/StreamList";
import type { ProtocolState, TxReceipt, WalletSession } from "./types";

export function App() {
  const [state, setState] = useState<ProtocolState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [wallets, setWallets] = useState<DetectedWallet[]>([]);
  const [session, setSession] = useState<WalletSession | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const [receipt, setReceipt] = useState<TxReceipt | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const refreshState = useCallback(async () => {
    try {
      const next = await fetchProtocolState();
      setState(next);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    setWallets(detectCip30Wallets());
    const timer = setTimeout(() => setWallets(detectCip30Wallets()), 600);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    void refreshState();
    const id = setInterval(() => void refreshState(), 20_000);
    return () => clearInterval(id);
  }, [refreshState]);

  const refreshConnectedWallet = useCallback(async (target: WalletSession | null) => {
    if (!target) return;
    try {
      const updated = await withTimeout(
        target.refreshWallet(),
        5_000,
        "Wallet balance refresh",
      );
      setSession((prev) => (prev && prev.address === target.address ? { ...prev, ...updated } : prev));
    } catch {
      // Best-effort: wallet may be locked, resyncing, or slow after a tx.
    }
  }, []);

  const handleManualRefresh = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      await Promise.allSettled([
        withTimeout(refreshState(), 15_000, "Protocol state refresh"),
        withTimeout(refreshConnectedWallet(session), 5_000, "Wallet refresh"),
      ]);
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }, [refreshState, refreshConnectedWallet, session]);

  async function handleConnect(walletId: string) {
    setConnecting(true);
    setActionError(null);
    try {
      const connected = await connectCip30Wallet(walletId);
      setSession(connected);
    } catch (err) {
      setActionError(formatClientError(err));
    } finally {
      setConnecting(false);
    }
  }

  function handleTxSuccess(next: TxReceipt) {
    setActionError(null);
    setReceipt(next);
    const active = session;
    setTimeout(() => {
      void refreshState();
      void refreshConnectedWallet(active);
    }, 4000);
    setTimeout(() => {
      void refreshState();
      void refreshConnectedWallet(active);
    }, 22000);
  }

  return (
    <div className="app-shell">
      <HeaderBar
        wallets={wallets}
        session={session}
        connecting={connecting}
        onConnect={handleConnect}
        onDisconnect={() => setSession(null)}
      />

      <main className="main-container">
        {receipt && (
          <div className="banner banner-success">
            <CheckCircle2 size={18} />
            <div className="banner-body">
              <strong>{receipt.action} submitted to Cardano Preprod.</strong>{" "}
              <a href={receipt.explorerUrl} target="_blank" rel="noreferrer" className="mono">
                View on Cardanoscan ({receipt.txHash.slice(0, 12)}…) <ExternalLink size={12} />
              </a>
              <div className="muted small" style={{ marginTop: "4px" }}>
                Wait ~20–30s for block confirmation before signing another transaction with the same wallet.
              </div>
            </div>
            <button type="button" className="btn-icon" onClick={() => setReceipt(null)}>
              <X size={15} />
            </button>
          </div>
        )}

        {(actionError || loadError) && (
          <div className="banner banner-error">
            <XCircle size={18} />
            <div className="banner-body">{actionError || loadError}</div>
            <button
              type="button"
              className="btn-icon"
              onClick={() => {
                setActionError(null);
                setLoadError(null);
              }}
            >
              <X size={15} />
            </button>
          </div>
        )}

        {state ? (
          <>
            <ProtocolMetrics state={state} />
            <div className="workspace-grid">
              <StreamList
                streams={state.streams}
                protocol={{
                  network: state.network,
                  payrollPolicyId: state.revocablePayroll.policyId,
                  payrollScriptAddress: state.revocablePayroll.scriptAddress,
                  settingsPolicyId: state.settings.policyId,
                  settingsExplorerUrl: state.settings.explorerUrl,
                  protocolFeeBps: state.settings.protocolFeeBps,
                  smartWalletAddress: state.smartWallet.scriptAddress,
                  smartWalletExplorerUrl: state.smartWallet.addressExplorerUrl,
                }}
                session={session}
                refreshing={refreshing}
                onSuccess={handleTxSuccess}
                onError={setActionError}
                onRefresh={handleManualRefresh}
              />
              <CreateStreamForm
                feeBps={state.settings.protocolFeeBps}
                paused={state.settings.paused}
                session={session}
                onSuccess={handleTxSuccess}
                onError={setActionError}
              />
            </div>
          </>
        ) : (
          <div className="loading-box">Connecting to Cardano Preprod contracts…</div>
        )}

        <SecurityProofSection />
      </main>
    </div>
  );
}
