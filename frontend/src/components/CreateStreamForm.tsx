import { type FormEvent, useState } from "react";
import { PlusCircle } from "lucide-react";

import { buildCreateStreamTx, submitSignedTx } from "../api";
import { formatAda, formatClientError } from "../cip30";
import type { TxReceipt, WalletSession } from "../types";

interface CreateStreamFormProps {
  feeBps: number;
  paused: boolean;
  session: WalletSession | null;
  onSuccess: (receipt: TxReceipt) => void;
  onError: (msg: string) => void;
}

const DURATION_PRESETS = [
  { label: "15 min (Live Demo)", ms: 15 * 60 * 1000 },
  { label: "24 hours", ms: 24 * 60 * 60 * 1000 },
  { label: "30 days", ms: 30 * 24 * 60 * 60 * 1000 },
];

export function CreateStreamForm({
  feeBps,
  paused,
  session,
  onSuccess,
  onError,
}: CreateStreamFormProps) {
  const [beneficiary, setBeneficiary] = useState("");
  const [amountAda, setAmountAda] = useState("10");
  const [durationMs, setDurationMs] = useState(DURATION_PRESETS[0]!.ms);
  const [revocable, setRevocable] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const parsedAda = Number(amountAda);
  const totalLovelace =
    Number.isFinite(parsedAda) && parsedAda > 0
      ? BigInt(Math.round(parsedAda * 1_000_000))
      : 0n;
  const protocolFee = (totalLovelace * BigInt(feeBps)) / 10_000n;
  const canSubmit =
    session !== null &&
    session.networkId === 0 &&
    !paused &&
    !submitting &&
    totalLovelace >= 2_000_000n &&
    beneficiary.trim().startsWith("addr_test1");

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!session || !canSubmit) return;
    setSubmitting(true);
    try {
      const payload = await session.getTxPayload();
      const built = await buildCreateStreamTx({
        ...payload,
        beneficiaryAddress: beneficiary.trim(),
        totalLovelace: totalLovelace.toString(),
        durationMs,
        revocable,
      });
      const witnessSet = await session.signTx(built.unsignedTx);
      const submitted = await submitSignedTx({ unsignedTx: built.unsignedTx, witnessSet });
      setBeneficiary("");
      onSuccess({
        action: "Create Payroll Stream",
        txHash: submitted.txHash,
        explorerUrl: submitted.explorerUrl,
      });
    } catch (err) {
      onError(formatClientError(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Create Payroll Stream</h2>
          <p className="muted">
            Mints a one-shot Beacon NFT and locks streaming funds in an isolated UTxO.
          </p>
        </div>
      </div>

      <form className="form-stack" onSubmit={handleSubmit}>
        <label className="field">
          <span>Beneficiary Preprod Address</span>
          <input
            type="text"
            className="mono"
            placeholder="addr_test1..."
            value={beneficiary}
            onChange={(e) => setBeneficiary(e.target.value)}
            required
          />
        </label>

        <label className="field">
          <span>Total Stream Amount (tADA)</span>
          <input
            type="number"
            min="2"
            step="0.5"
            className="mono"
            value={amountAda}
            onChange={(e) => setAmountAda(e.target.value)}
            required
          />
        </label>

        <div className="field">
          <span>Vesting Duration</span>
          <div className="preset-row">
            {DURATION_PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                className={durationMs === p.ms ? "preset active" : "preset"}
                onClick={() => setDurationMs(p.ms)}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <label className="toggle-row">
          <input
            type="checkbox"
            checked={revocable}
            onChange={(e) => setRevocable(e.target.checked)}
          />
          <span>
            <strong>Revocable stream</strong> — Employer can execute fair atomic{" "}
            <code>RevokeAndSettle</code> before end time.
          </span>
        </label>

        <div className="fee-preview mono">
          <div>
            <span>Principal Locked</span>
            <strong>{formatAda(totalLovelace, 2)} tADA</strong>
          </div>
          <div>
            <span>Protocol Fee ({(feeBps / 100).toFixed(2)}% via Settings)</span>
            <strong className="text-amber">{formatAda(protocolFee, 4)} tADA</strong>
          </div>
        </div>

        <button type="submit" className="btn-primary full-width" disabled={!canSubmit}>
          <PlusCircle size={16} />
          {!session
            ? "Connect Lace (Preprod) to Create"
            : submitting
              ? "Building & Signing…"
              : "Create Stream & Sign in Wallet"}
        </button>
      </form>
    </section>
  );
}
