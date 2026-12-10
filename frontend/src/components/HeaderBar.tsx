import { AlertTriangle, LogOut, ShieldCheck, Wallet } from "lucide-react";

import { type DetectedWallet, formatAda, truncateMid } from "../cip30";
import type { WalletSession } from "../types";

interface HeaderBarProps {
  wallets: DetectedWallet[];
  session: WalletSession | null;
  connecting: boolean;
  onConnect: (walletId: string) => void;
  onDisconnect: () => void;
}

export function HeaderBar({
  wallets,
  session,
  connecting,
  onConnect,
  onDisconnect,
}: HeaderBarProps) {
  return (
    <header className="header-wrap">
      <div className="header-inner">
        <div className="brand-group">
          <div className="brand-mark">
            <ShieldCheck size={20} />
          </div>
          <div>
            <div className="brand-title">CadenceVault</div>
            <div className="brand-sub">Programmable Treasury &amp; Revocable Payroll</div>
          </div>
          <span className="net-badge">
            <span className="pulse-dot" />
            Cardano Preprod Live
          </span>
        </div>

        <div className="wallet-group">
          {session ? (
            <div className="wallet-pill">
              <div className="wallet-meta">
                <span className="wallet-name">{session.name}</span>
                <span className="wallet-addr mono">{truncateMid(session.address, 11, 6)}</span>
              </div>
              <div className="wallet-bal mono">{formatAda(session.totalLovelace, 2)} tADA</div>
              <button
                type="button"
                className="btn-icon"
                onClick={onDisconnect}
                title="Disconnect wallet"
              >
                <LogOut size={15} />
              </button>
            </div>
          ) : wallets.length > 0 ? (
            <div className="wallet-picker">
              {wallets.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  className="btn-primary"
                  disabled={connecting}
                  onClick={() => onConnect(w.id)}
                >
                  <Wallet size={15} />
                  {connecting ? "Connecting…" : `Connect ${w.name}`}
                </button>
              ))}
            </div>
          ) : (
            <span className="read-only-pill">Read-Only Mode · Install Lace (Preprod)</span>
          )}
        </div>
      </div>

      {session && session.networkId !== 0 && (
        <div className="mainnet-banner">
          <AlertTriangle size={16} />
          <span>
            Wrong network detected (Mainnet). Switch your CIP-30 wallet to{" "}
            <strong>Cardano Preprod Testnet</strong> to sign CadenceVault transactions.
          </span>
        </div>
      )}
    </header>
  );
}
