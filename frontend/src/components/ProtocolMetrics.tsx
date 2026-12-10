import { Activity, ExternalLink, Landmark, Lock, Percent } from "lucide-react";

import { formatAda, truncateMid } from "../cip30";
import type { ProtocolState } from "../types";

interface ProtocolMetricsProps {
  state: ProtocolState;
}

export function ProtocolMetrics({ state }: ProtocolMetricsProps) {
  const feePct = (state.settings.protocolFeeBps / 100).toFixed(2);

  return (
    <section className="metrics-section">
      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-head">
            <span>Protocol Fee (Settings)</span>
            <Percent size={16} className="icon-amber" />
          </div>
          <div className="kpi-val mono">{feePct}%</div>
          <div className="kpi-foot">
            <span>{state.settings.paused ? "Paused for new streams" : "Active · Timelocked"}</span>
            <a href={state.settings.explorerUrl} target="_blank" rel="noreferrer">
              Settings Tx <ExternalLink size={12} />
            </a>
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-head">
            <span>SmartWallet Treasury</span>
            <Landmark size={16} className="icon-emerald" />
          </div>
          <div className="kpi-val mono">{formatAda(state.smartWallet.balanceLovelace, 2)} tADA</div>
          <div className="kpi-foot">
            <span>{state.smartWallet.utxoCount} UTxO(s) · contracts-library</span>
            <a href={state.smartWallet.addressExplorerUrl} target="_blank" rel="noreferrer">
              Vault <ExternalLink size={12} />
            </a>
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-head">
            <span>Active Streams / TVL</span>
            <Activity size={16} className="icon-emerald" />
          </div>
          <div className="kpi-val mono">
            {state.revocablePayroll.activeStreamCount} ·{" "}
            {formatAda(state.revocablePayroll.tvlLovelace, 2)} tADA
          </div>
          <div className="kpi-foot">
            <span>O(1) isolated UTxO per stream</span>
            <a href={state.revocablePayroll.policyExplorerUrl} target="_blank" rel="noreferrer">
              Policy <ExternalLink size={12} />
            </a>
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-head">
            <span>Non-Custodial Liveness</span>
            <Lock size={16} className="icon-emerald" />
          </div>
          <div className="kpi-val">100% Anti-Honeylock</div>
          <div className="kpi-foot">
            <span>Claims &amp; revocations never read Settings</span>
            <a href={state.revocablePayroll.addressExplorerUrl} target="_blank" rel="noreferrer">
              Script <ExternalLink size={12} />
            </a>
          </div>
        </div>
      </div>

      <div className="contract-strip mono">
        <span>
          <strong>revocable_payroll</strong> {truncateMid(state.revocablePayroll.policyId, 14, 10)}
        </span>
        <span>
          <strong>Settings</strong> {truncateMid(state.settings.policyId, 12, 8)}
        </span>
        <span>
          <strong>SmartWallet</strong> {truncateMid(state.smartWallet.policyId, 12, 8)}
        </span>
      </div>
    </section>
  );
}
