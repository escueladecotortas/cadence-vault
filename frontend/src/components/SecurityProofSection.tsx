import {
  BookOpen,
  CheckCircle2,
  ExternalLink,
  FileCode2,
  Lock,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from "lucide-react";

const EXPLORER_TX = "https://preprod.cardanoscan.io/transaction/";
const BLUEPRINT_HASH = "635d8c9ebe46bc009e4177ee61d1e81b7673479f331d26521cb3bd5b";

interface AdversarialAttackCard {
  invariant: string;
  title: string;
  description: string;
  verdict: string;
}

const ADVERSARIAL_ATTACKS: AdversarialAttackCard[] = [
  {
    invariant: "INV-6",
    title: "Protocol Fee Underpayment (-1 Lovelace)",
    description:
      "Forged stream creation paying 1 lovelace below the 0.20% Settings protocol fee.",
    verdict: "ValidationTagMismatch → The PlutusV3 script failed",
  },
  {
    invariant: "INV-3",
    title: "Partial Claim Over-Withdrawal (+1 Lovelace)",
    description:
      "Beneficiary attempts to withdraw 1 lovelace above the linearly vested amount for the validity bound.",
    verdict: "ValidationTagMismatch → The PlutusV3 script failed",
  },
  {
    invariant: "INV-2",
    title: "Unauthorized Beneficiary Claim",
    description:
      "Employer signs a claim transaction attempting to drain vested funds without the beneficiary witness.",
    verdict: "ValidationTagMismatch → The PlutusV3 script failed",
  },
  {
    invariant: "INV-5",
    title: "Underpaid Atomic Revocation (-1 Lovelace)",
    description:
      "Employer submits RevokeAndSettle shortchanging accrued worker wages by 1 lovelace.",
    verdict: "ValidationTagMismatch → The PlutusV3 script failed",
  },
];

interface VerifiedTxRow {
  label: string;
  txHash: string;
}

const VERIFIED_PREPROD_TXS: VerifiedTxRow[] = [
  {
    label: "CreateStream (Settings 0.20% + Beacon NFT)",
    txHash: "7f5c07e242a2cf6350bcf4b901a88292a340d9a22f56dfd969766558f1af4dd9",
  },
  {
    label: "Partial Claim (O(1) Isolated UTxO)",
    txHash: "f03bce4ca53efde29e3534b4e7f94620f7cb76507682a8d77e77dce5e3386620",
  },
  {
    label: "Atomic Revoke & Settle (Pro-Rata + Burn)",
    txHash: "02e989d156c872d3f15f698946b66bd0c1c47274e9c422e5a00bb9d8e43ef342",
  },
];

const AUDIT_LINKS = [
  {
    label: "GitHub Repo",
    href: "https://github.com/escueladecotortas/cadence-vault",
  },
  {
    label: "Threat Model",
    href: "https://github.com/escueladecotortas/cadence-vault/blob/main/spec/THREAT_MODEL.md",
  },
  {
    label: "DevEx Log (12 findings)",
    href: "https://github.com/escueladecotortas/cadence-vault/blob/main/DEVEX_LOG.md",
  },
];

function shortHash(hash: string): string {
  return `${hash.slice(0, 10)}…${hash.slice(-8)}`;
}

export function SecurityProofSection() {
  return (
    <div className="proof-stack">
      <section className="panel" aria-labelledby="security-proof-heading">
        <div className="panel-head">
          <div>
            <h2 id="security-proof-heading" className="proof-heading">
              <ShieldAlert size={18} className="icon-emerald" />
              Adversarial Security Proof — Rejected by Cardano Plutus V3
            </h2>
            <p className="muted">
              Four forged transactions constructed manually with{" "}
              <code className="mono inline-code">TxBuilder(&#123; evaluator: null &#125;)</code> and
              submitted directly to a live Cardano Conway node (Yaci DevKit). The UI disables
              invalid actions; the Plutus V3 validator enforces the rules on-chain.
            </p>
          </div>
        </div>

        <div className="proof-attack-grid">
          {ADVERSARIAL_ATTACKS.map((attack) => (
            <article key={attack.invariant} className="attack-card">
              <div className="attack-badges">
                <span className="badge-rejected">REJECTED ON-CHAIN</span>
                <span className="badge-invariant mono">{attack.invariant}</span>
              </div>
              <h3 className="attack-title">{attack.title}</h3>
              <p className="attack-desc muted">{attack.description}</p>
              <div className="attack-verdict mono">{attack.verdict}</div>
              <div className="attack-foot mono">ConwayUtxowFailure · PlutusFailure</div>
            </article>
          ))}
        </div>

        <div className="proof-metrics-bar mono">
          <span className="proof-metric-item">
            <CheckCircle2 size={14} className="icon-emerald" />
            18/18 Aiken Validator Checks
          </span>
          <span className="proof-metric-sep" aria-hidden="true">
            ·
          </span>
          <span className="proof-metric-item">
            <CheckCircle2 size={14} className="icon-emerald" />
            29/29 Vitest Unit Tests
          </span>
          <span className="proof-metric-sep" aria-hidden="true">
            ·
          </span>
          <span className="proof-metric-item">
            <ShieldCheck size={14} className="icon-emerald" />
            4/4 E2E PlutusV3 Node Rejections
          </span>
          <span className="proof-metric-sep" aria-hidden="true">
            ·
          </span>
          <span className="proof-metric-cmd">
            <Terminal size={13} />
            just test
          </span>
        </div>
      </section>

      <section className="panel" aria-labelledby="preprod-evidence-heading">
        <div className="panel-head">
          <div>
            <h2 id="preprod-evidence-heading" className="proof-heading">
              <FileCode2 size={18} className="icon-emerald" />
              Verified Cardano Preprod Evidence &amp; Architecture
            </h2>
          </div>
        </div>

        <div className="evidence-grid">
          <div className="evidence-col">
            <h3 className="evidence-subhead">Verified Preprod Lifecycle Transactions</h3>
            <div className="evidence-tx-list">
              {VERIFIED_PREPROD_TXS.map((tx) => (
                <div key={tx.txHash} className="evidence-tx-row">
                  <span className="evidence-tx-label">{tx.label}</span>
                  <a
                    href={`${EXPLORER_TX}${tx.txHash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mono evidence-tx-link"
                    title={tx.txHash}
                  >
                    {shortHash(tx.txHash)}
                    <ExternalLink size={12} />
                  </a>
                </div>
              ))}
            </div>
          </div>

          <div className="evidence-col">
            <h3 className="evidence-subhead">Protocol Guarantees &amp; Open-Source Audit Trail</h3>
            <ul className="guarantees-list">
              <li>
                <Lock size={14} className="icon-emerald guarantee-icon" />
                <span>
                  <strong>Fair B2B Fee Model:</strong> 0.20% charged to employer at creation;{" "}
                  <strong>0% taken from worker wages</strong>.
                </span>
              </li>
              <li>
                <ShieldCheck size={14} className="icon-emerald guarantee-icon" />
                <span>
                  <strong>100% Anti-Honeylock:</strong>{" "}
                  <code className="mono inline-code">Settings</code> is read only on stream creation
                  and frozen in datum; claims &amp; revocations never depend on governance.
                </span>
              </li>
              <li>
                <BookOpen size={14} className="icon-emerald guarantee-icon" />
                <span>
                  <strong>Built with IOG </strong>
                  <code className="mono inline-code">contracts-library</code>
                  <strong>:</strong> Composes <code className="mono inline-code">SmartWallet</code>{" "}
                  + <code className="mono inline-code">Settings</code> + custom{" "}
                  <code className="mono inline-code">revocable_payroll.ak</code> (unparameterized
                  blueprint{" "}
                  <code className="mono inline-code" title={BLUEPRINT_HASH}>
                    635d8c9e...cb3bd5b
                  </code>
                  ).
                </span>
              </li>
            </ul>

            <div className="audit-links-row">
              {AUDIT_LINKS.map((item) => (
                <a
                  key={item.href}
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="audit-link-pill"
                >
                  {item.label}
                  <ExternalLink size={12} />
                </a>
              ))}
            </div>

            <p className="evidence-footnote muted small">
              Cardano Preprod testnet deployment · Unaudited beta (
              <code className="mono inline-code">contracts-library</code> v0.1.0).
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
