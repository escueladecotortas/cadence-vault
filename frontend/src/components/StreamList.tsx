import { useEffect, useState } from "react";
import { ArrowDownToLine, ExternalLink, RefreshCw, Scissors, ShieldAlert } from "lucide-react";

import { buildClaimTx, buildRevokeTx, submitSignedTx } from "../api";
import { formatAda, formatClientError, truncateMid } from "../cip30";
import type { RevokeBuildResponse, StreamItem, TxReceipt, WalletSession } from "../types";

interface StreamListProps {
  streams: StreamItem[];
  session: WalletSession | null;
  onSuccess: (receipt: TxReceipt) => void;
  onError: (msg: string) => void;
  onRefresh: () => void;
}

function interpolateStream(stream: StreamItem, nowMs: number) {
  const total = BigInt(stream.totalLovelace);
  const locked = BigInt(stream.lockedLovelace);
  const start = BigInt(stream.startTime);
  const end = BigInt(stream.endTime);
  const now = BigInt(nowMs);

  let vested = 0n;
  if (now >= end) vested = total;
  else if (now > start && end > start) vested = (total * (now - start)) / (end - start);

  const paidSoFar = total > locked ? total - locked : 0n;
  const rawClaimable = vested > paidSoFar ? vested - paidSoFar : 0n;
  const claimable = rawClaimable > locked ? locked : rawClaimable;
  const pct = total > 0n ? Math.min(100, Number((vested * 10_000n) / total) / 100) : 100;
  return { total, locked, vested, paidSoFar, claimable, pct };
}

export function StreamList({
  streams,
  session,
  onSuccess,
  onError,
  onRefresh,
}: StreamListProps) {
  const [tickMs, setTickMs] = useState(() => Date.now());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<{
    stream: StreamItem;
    built: RevokeBuildResponse;
  } | null>(null);

  useEffect(() => {
    const id = setInterval(() => setTickMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const canSign = session !== null && session.networkId === 0;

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
      const built = await buildRevokeTx({
        ...payload,
        streamId: stream.streamId,
        beneficiaryAddress: stream.knownBeneficiaryAddress,
      });
      setPendingRevoke({ stream, built });
    } catch (err) {
      onError(formatClientError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmRevoke() {
    if (!session || !pendingRevoke) return;
    setBusyId(pendingRevoke.stream.streamId);
    try {
      const witnessSet = await session.signTx(pendingRevoke.built.unsignedTx);
      const submitted = await submitSignedTx({
        unsignedTx: pendingRevoke.built.unsignedTx,
        witnessSet,
      });
      setPendingRevoke(null);
      onSuccess({
        action: "Atomic Revoke & Settle",
        txHash: submitted.txHash,
        explorerUrl: submitted.explorerUrl,
      });
    } catch (err) {
      onError(formatClientError(err));
    } finally {
      setBusyId(null);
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
        <button type="button" className="btn-ghost" onClick={onRefresh}>
          <RefreshCw size={14} /> Refresh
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
            const isBen = session?.pubKeyHash === s.beneficiary.hash;
            const isLocker = session?.pubKeyHash === s.locker.hash;
            const role =
              isBen && isLocker
                ? "Employer & Beneficiary"
                : isBen
                  ? "Beneficiary"
                  : isLocker
                    ? "Employer"
                    : "Observer";
            const busy = busyId === s.streamId;

            return (
              <article key={s.streamId} className="stream-card">
                <div className="stream-top">
                  <div className="stream-id-row">
                    <span className={`status-pill status-${s.status}`}>
                      {s.status.replace("_", " ")}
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
                    <strong>{new Date(s.endTime).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}</strong>
                  </div>
                </div>

                <div className="stream-actions">
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!canSign || !isBen || live.claimable <= 0n || busy}
                    onClick={() => handleClaim(s)}
                    title={
                      !isBen
                        ? "Connect the Beneficiary wallet to claim"
                        : "Claim accrued vested funds"
                    }
                  >
                    <ArrowDownToLine size={14} />
                    {busy ? "Processing…" : "Claim Vested"}
                  </button>

                  {s.revocable && (
                    <button
                      type="button"
                      className="btn-amber"
                      disabled={!canSign || !isLocker || s.status === "fully_vested" || busy}
                      onClick={() => handlePrepareRevoke(s)}
                      title={
                        !isLocker
                          ? "Connect the Employer wallet to revoke"
                          : "Atomically pay accrued wages and refund unvested remainder"
                      }
                    >
                      <Scissors size={14} />
                      Revoke &amp; Settle
                    </button>
                  )}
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
            <div className="modal-actions">
              <button
                type="button"
                className="btn-ghost"
                disabled={busyId !== null}
                onClick={() => setPendingRevoke(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-amber"
                disabled={busyId !== null}
                onClick={handleConfirmRevoke}
              >
                {busyId !== null ? "Awaiting Lace Signature…" : "Sign & Submit Revocation"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
