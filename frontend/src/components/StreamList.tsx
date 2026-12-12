import { useEffect, useState } from "react";
import {
  ArrowDownToLine,
  Check,
  Copy,
  ExternalLink,
  FileCheck2,
  RefreshCw,
  Scissors,
  ShieldAlert,
  X,
} from "lucide-react";

import { buildClaimTx, buildRevokeTx, submitSignedTx } from "../api";
import { formatAda, formatClientError, truncateMid } from "../cip30";
import type {
  RevokeBuildResponse,
  StreamItem,
  StreamStatus,
  TxReceipt,
  WalletSession,
} from "../types";

export interface StreamProtocolMeta {
  network: "preprod";
  payrollPolicyId: string;
  payrollScriptAddress: string;
  settingsPolicyId: string;
  settingsExplorerUrl: string;
  protocolFeeBps: number;
  smartWalletAddress: string;
  smartWalletExplorerUrl: string;
}

interface StreamListProps {
  streams: StreamItem[];
  protocol: StreamProtocolMeta;
  session: WalletSession | null;
  refreshing: boolean;
  onSuccess: (receipt: TxReceipt) => void;
  onError: (msg: string) => void;
  onRefresh: () => void | Promise<void>;
}

function interpolateStream(stream: StreamItem, nowMs: number) {
  const total = BigInt(stream.totalLovelace);
  const locked = BigInt(stream.lockedLovelace);
  const start = BigInt(stream.startTime);
  const end = BigInt(stream.endTime);
  const recovery = BigInt(stream.recoveryTime);
  const now = BigInt(nowMs);

  let vested = 0n;
  if (now >= end) vested = total;
  else if (now > start && end > start) vested = (total * (now - start)) / (end - start);

  const paidSoFar = total > locked ? total - locked : 0n;
  const rawClaimable = vested > paidSoFar ? vested - paidSoFar : 0n;
  const claimable = rawClaimable > locked ? locked : rawClaimable;
  const pct = total > 0n ? Math.min(100, Number((vested * 1_000_000n) / total) / 10_000) : 100;
  const status: StreamStatus =
    now < start
      ? "pending"
      : now >= recovery
        ? "recoverable"
        : now >= end
          ? "fully_vested"
          : "streaming";

  return { total, locked, vested, paidSoFar, claimable, pct, status };
}

export function StreamList({
  streams,
  protocol,
  session,
  refreshing,
  onSuccess,
  onError,
  onRefresh,
}: StreamListProps) {
  const [tickMs, setTickMs] = useState(() => Date.now());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [pendingRevoke, setPendingRevoke] = useState<{
    stream: StreamItem;
    built: RevokeBuildResponse;
  } | null>(null);
  const [receiptStream, setReceiptStream] = useState<StreamItem | null>(null);
  const [copiedReceipt, setCopiedReceipt] = useState(false);

  useEffect(() => {
    const id = setInterval(() => setTickMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const canSign = session !== null && session.networkId === 0;
  const walletPkh = session?.pubKeyHash || "";

  async function handleClaim(stream: StreamItem) {
    if (!session || !canSign) return;
    setBusyId(stream.streamId);
    try {
      const payload = await session.getTxPayload();
      const built = await buildClaimTx({ ...payload, streamId: stream.streamId });
      const witnessSet = await session.signTx(built.unsignedTx);
      const submitted = await submitSignedTx({ unsignedTx: built.unsignedTx, witnessSet });
      onSuccess({
        action: built.summary.isFullClaim ? "Full Claim" : "Partial Claim",
        txHash: submitted.txHash,
        explorerUrl: submitted.explorerUrl,
      });
    } catch (err) {
      onError(formatClientError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handlePrepareRevoke(stream: StreamItem) {
    if (!session || !canSign) return;
    setBusyId(stream.streamId);
    try {
      const payload = await session.getTxPayload();
      const isSelfBeneficiary =
        Boolean(walletPkh) &&
        stream.beneficiary.kind === "key" &&
        walletPkh === stream.beneficiary.hash;
      const built = await buildRevokeTx({
        ...payload,
        streamId: stream.streamId,
        beneficiaryAddress:
          stream.knownBeneficiaryAddress ??
          (isSelfBeneficiary ? session.address : undefined),
      });
      setPendingRevoke({ stream, built });
    } catch (err) {
      onError(formatClientError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmRevoke() {
    if (!session || !pendingRevoke || revoking) return;
    setRevoking(true);
    setBusyId(pendingRevoke.stream.streamId);
    try {
      const witnessSet = await session.signTx(pendingRevoke.built.unsignedTx);
      const submitted = await submitSignedTx({
        unsignedTx: pendingRevoke.built.unsignedTx,
        witnessSet,
      });
      onSuccess({
        action: "Atomic Revoke & Settle",
        txHash: submitted.txHash,
        explorerUrl: submitted.explorerUrl,
      });
    } catch (err) {
      onError(formatClientError(err));
    } finally {
      setRevoking(false);
      setBusyId(null);
      setPendingRevoke(null);
    }
  }

  async function handleCopyAuditJson(stream: StreamItem) {
    const live = interpolateStream(stream, tickMs);
    const payload = {
      protocol: "CadenceVault",
      network: protocol.network,
      beaconAsset: `${protocol.payrollPolicyId}.${stream.streamId}`,
      payrollScriptAddress: protocol.payrollScriptAddress,
      utxoRef: `${stream.utxoRef.txHash}#${stream.utxoRef.outputIndex}`,
      explorerUrl: stream.txExplorerUrl,
      protocolFeeBps: stream.feeBps,
      settingsPolicyId: protocol.settingsPolicyId,
      smartWalletAddress: protocol.smartWalletAddress,
      roles: {
        employer: {
          ...stream.locker,
          knownAddress: stream.knownLockerAddress ?? null,
        },
        beneficiary: {
          ...stream.beneficiary,
          knownAddress: stream.knownBeneficiaryAddress ?? null,
        },
      },
      schedule: {
        startTimeIso: new Date(stream.startTime).toISOString(),
        endTimeIso: new Date(stream.endTime).toISOString(),
        recoveryTimeIso: new Date(stream.recoveryTime).toISOString(),
        revocable: stream.revocable,
        status: live.status,
      },
      balancesLovelace: {
        total: live.total.toString(),
        locked: live.locked.toString(),
        vested: live.vested.toString(),
        paidSoFar: live.paidSoFar.toString(),
        claimableNow: live.claimable.toString(),
        progressPct: Number(live.pct.toFixed(3)),
      },
      antiHoneylock: "100% Non-Custodial Liveness: Claims & Revocations never read Settings",
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      setCopiedReceipt(true);
      setTimeout(() => setCopiedReceipt(false), 2000);
    } catch {
      onError("Clipboard write was blocked by the browser.");
    }
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Active Payroll &amp; Vesting Streams</h2>
          <p className="muted">
            Live UTxOs authenticated by one-shot Beacon NFTs on Cardano Preprod.
          </p>
        </div>
        <button
          type="button"
          className="btn-ghost"
          disabled={refreshing}
          onClick={() => void onRefresh()}
        >
          <RefreshCw size={14} className={refreshing ? "spin" : undefined} />
          {refreshing ? "Refreshing..." : "Refresh"}
        </button>
      </div>

      {streams.length === 0 ? (
        <div className="empty-box">
          No active stream UTxOs currently locked at the Preprod validator. Create one on the right.
        </div>
      ) : (
        <div className="stream-stack">
          {streams.map((s) => {
            const live = interpolateStream(s, tickMs);
            const isBen =
              Boolean(walletPkh) &&
              s.beneficiary.kind === "key" &&
              walletPkh === s.beneficiary.hash;
            const isLocker =
              Boolean(walletPkh) && s.locker.kind === "key" && walletPkh === s.locker.hash;
            const isSelfStream = isBen && isLocker;
            const role = isSelfStream
              ? "Employer & Beneficiary"
              : isBen
                ? "Beneficiary"
                : isLocker
                  ? "Employer"
                  : "Observer";
            const busy = busyId === s.streamId;
            const revokeBlocked = live.status === "fully_vested" || live.status === "recoverable";

            return (
              <article key={s.streamId} className="stream-card">
                <div className="stream-top">
                  <div className="stream-id-row">
                    <span className={`status-pill status-${live.status}`}>
                      {live.status.replace("_", " ")}
                    </span>
                    <span className="role-pill">{role}</span>
                    {s.revocable && <span className="rev-pill">Revocable</span>}
                    <span className="mono muted small">ID {truncateMid(s.streamId, 10, 8)}</span>
                  </div>
                  <a
                    className="tx-link mono"
                    href={s.txExplorerUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    UTxO <ExternalLink size={12} />
                  </a>
                </div>

                <div className="progress-head">
                  <span className="mono strong">{formatAda(live.vested, 6)} tADA vested</span>
                  <span className="mono muted">
                    {live.pct.toFixed(3)}% of {formatAda(live.total, 2)} tADA
                  </span>
                </div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${live.pct}%` }} />
                </div>

                <div className="stream-grid mono">
                  <div>
                    <span className="label">Claimable Now</span>
                    <strong className="text-emerald">{formatAda(live.claimable, 6)} tADA</strong>
                  </div>
                  <div>
                    <span className="label">Already Claimed</span>
                    <strong>{formatAda(live.paidSoFar, 4)} tADA</strong>
                  </div>
                  <div>
                    <span className="label">Locked in UTxO</span>
                    <strong>{formatAda(live.locked, 4)} tADA</strong>
                  </div>
                  <div>
                    <span className="label">Ends (UTC)</span>
                    <strong>
                      {new Date(s.endTime).toLocaleDateString("en-US", {
                        month: "short",
                        day: "numeric",
                        year: "numeric",
                      })}
                    </strong>
                  </div>
                </div>

                <div className="stream-actions">
                  {!session || (!isBen && !isLocker) ? (
                    <span className="action-readonly-pill">
                      Read-Only · Connect Employer or Beneficiary wallet
                    </span>
                  ) : (
                    <>
                      {isBen && (
                        <button
                          type="button"
                          className="btn-primary"
                          disabled={!canSign || live.claimable <= 0n || busy}
                          onClick={() => handleClaim(s)}
                          title="Claim accrued vested funds"
                        >
                          <ArrowDownToLine size={14} />
                          {busy ? "Processing…" : "Claim Vested"}
                        </button>
                      )}

                      {isLocker && s.revocable && (
                        <button
                          type="button"
                          className="btn-amber"
                          disabled={!canSign || revokeBlocked || busy}
                          onClick={() => handlePrepareRevoke(s)}
                          title="Atomically pay accrued wages and refund unvested remainder"
                        >
                          <Scissors size={14} />
                          Revoke &amp; Settle
                        </button>
                      )}

                      {isSelfStream && (
                        <span className="role-note">Self-stream demo (same wallet)</span>
                      )}
                    </>
                  )}

                  <button
                    type="button"
                    className="btn-ghost btn-compact"
                    onClick={() => {
                      setCopiedReceipt(false);
                      setReceiptStream(s);
                    }}
                    title="Inspect verifiable on-chain parameters and copy audit JSON"
                  >
                    <FileCheck2 size={14} />
                    Receipt
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {pendingRevoke && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <div className="modal-head">
              <ShieldAlert size={20} className="icon-amber" />
              <h3>Confirm Atomic Revoke &amp; Settle</h3>
            </div>
            <p className="muted">
              This single Plutus V3 transaction pays all accrued wages up to the upper validity
              bound to the worker, returns the unvested remainder to your treasury, and burns the
              stream Beacon NFT.
            </p>
            <div className="split-box mono">
              <div>
                <span className="label">Worker Receives (Tagged Output)</span>
                <strong className="text-emerald">
                  {formatAda(pendingRevoke.built.summary.dueToBeneficiaryLovelace, 4)} tADA
                </strong>
              </div>
              <div>
                <span className="label">Employer Treasury Refund</span>
                <strong className="text-amber">
                  {formatAda(pendingRevoke.built.summary.refundToLockerLovelace, 4)} tADA
                </strong>
              </div>
            </div>
            <div className="receipt-row mono">
              <span className="label">Beneficiary Payout Address</span>
              <span className="receipt-val">
                {pendingRevoke.built.summary.beneficiaryAddress}
              </span>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="btn-ghost"
                disabled={revoking || busyId !== null}
                onClick={() => setPendingRevoke(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-amber"
                disabled={revoking || busyId !== null}
                onClick={handleConfirmRevoke}
              >
                {revoking ? "Signing & Submitting..." : "Sign & Submit Revocation"}
              </button>
            </div>
          </div>
        </div>
      )}

      {receiptStream && (
        <div className="modal-backdrop">
          <div className="modal-card modal-card-wide">
            <div className="modal-head modal-head-between">
              <div className="modal-head">
                <FileCheck2 size={20} className="icon-emerald" />
                <h3>Verifiable On-Chain Receipt</h3>
              </div>
              <button
                type="button"
                className="btn-icon"
                onClick={() => setReceiptStream(null)}
                title="Close receipt"
              >
                <X size={16} />
              </button>
            </div>

            <div className="receipt-grid mono">
              <div className="receipt-row">
                <span className="label">Stream Beacon Asset (policyId.assetName)</span>
                <span className="receipt-val">
                  {protocol.payrollPolicyId}.{receiptStream.streamId}
                </span>
              </div>
              <div className="receipt-row">
                <span className="label">Current On-Chain UTxO</span>
                <a
                  href={receiptStream.txExplorerUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="receipt-val"
                >
                  {receiptStream.utxoRef.txHash}#{receiptStream.utxoRef.outputIndex}{" "}
                  <ExternalLink size={12} />
                </a>
              </div>
              <div className="receipt-row">
                <span className="label">Protocol Fee Applied (Settings Snapshot)</span>
                <span className="receipt-val">
                  {(receiptStream.feeBps / 100).toFixed(2)}% · Settings Policy{" "}
                  {truncateMid(protocol.settingsPolicyId, 12, 8)}
                </span>
              </div>
              <div className="receipt-row">
                <span className="label">Treasury SmartWallet Address</span>
                <a
                  href={protocol.smartWalletExplorerUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="receipt-val"
                >
                  {protocol.smartWalletAddress} <ExternalLink size={12} />
                </a>
              </div>
              <div className="receipt-row">
                <span className="label">Employer Credential ({receiptStream.locker.kind})</span>
                <span className="receipt-val">{receiptStream.locker.hash}</span>
              </div>
              <div className="receipt-row">
                <span className="label">
                  Beneficiary Credential ({receiptStream.beneficiary.kind})
                </span>
                <span className="receipt-val">{receiptStream.beneficiary.hash}</span>
              </div>
              <div className="receipt-row">
                <span className="label">Anti-Honeylock Liveness</span>
                <span className="receipt-val text-emerald">
                  100% Non-Custodial · Claims &amp; Revocations never read Settings
                </span>
              </div>
            </div>

            <div className="modal-actions">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setReceiptStream(null)}
              >
                Close
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => void handleCopyAuditJson(receiptStream)}
              >
                {copiedReceipt ? <Check size={14} /> : <Copy size={14} />}
                {copiedReceipt ? "Copied!" : "Copy Audit JSON"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
