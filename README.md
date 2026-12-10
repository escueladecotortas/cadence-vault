# CadenceVault

**Programmable B2B Treasury, Continuous Payroll & Fair Revocable Vesting on Cardano**

Built with **Aiken (Plutus V3)**, **MeshJS v2**, **`input-output-hk/contracts-library`**, **Yaci DevKit**, and **React + Vite (CIP-30 Lace)**.

---

## 1. Executive Overview & Ecosystem Gap

Organizations operating on Cardano face two documented DeFi infrastructure gaps:
- **Multisig & Treasury tooling:** `43.8 / 100`
- **Business Smart Accounts & Wallets:** `50.0 / 100`

**CadenceVault** closes both gaps by composing M-of-N enterprise treasury vaults with continuous, multi-asset payroll and fair revocable vesting streams on Cardano:

- **O(1) per-stream concurrency:** Every stream lives in an isolated UTxO authenticated by a one-shot Beacon NFT — zero global state contention.
- **Fair atomic revocation (`RevokeAndSettle`):** Employers can terminate a revocable stream in a single atomic Plutus V3 transaction that computes accrued wages up to a bounded validity upper bound (never shortchanging workers), pays unclaimed earnings to the beneficiary (tagged against double-satisfaction), returns the unvested remainder to the employer's treasury, and burns the Beacon NFT.
- **Anti-honeylock non-custodial liveness:** Protocol fees (`0.20%` on stream creation, capped on-chain at `5.00%`) are governed via a timelocked `Settings` reference input **read only at stream creation**. Claims, revocations, post-recovery cancellations, and Beacon burns **never read `Settings`** — even if governance pauses or destroys `Settings`, 100% of active stream funds remain claimable and settleable.
- **Multi-asset native support:** Streams support ADA and any strictly sorted bundle of Cardano native tokens (e.g., `tUSDCx`, `tUSDM`).

---

## 2. Team

- **Leonardo Laricchiuta** (`@escueladecotortas`) — Solo Builder, Systems Analyst & Protocol Architect (San Miguel de Tucumán, Argentina).

---

## 3. Architecture: `contracts-library` Reuse vs. New Hackathon Work

CadenceVault follows the `cardano-init` interface contract (`blueprint/plutus.json` and root `.env` seam) and explicitly separates reused library primitives from new protocol engineering:

| Layer | Reused & Composed from `contracts-library` (`v0.1.0` / `0.2.0`) | New Work Built for CadenceVault |
|---|---|---|
| **Governance & Parameters** | Precompiled `settings_typed` (`settingsTypedScript`) & untyped `settingsScript` + `contracts_library/settings/utils.{get_settings_datum}` | `CadenceParams` + `CadenceSettingsWrapper` (`Constr(0, [CadenceParams])`) codec in `on-chain/lib/cadence_vault/types.ak` and `off-chain/src/cadence/encoders.ts` |
| **Enterprise Treasury** | Precompiled `smart_wallet` (`smartWalletScript`, `walletMintParts`, `walletConfigToData`) for M-of-N company vaults | Composable locker refund support (`has_payout_to_credential`) and `launchWalletConfigSettings` + `createTreasurySmartWallet` orchestration |
| **Vesting & Authorization** | `contracts_library/vesting/linear.{vested_quantity, bundle_well_formed}`, `VestedAsset`, `contracts_library/authorization.{is_authorized}` (Key + Script `withdraw-0`), `nftNameFromRef` | **`on-chain/validators/revocable_payroll.ak`** Plutus V3 multi-validator + `on-chain/lib/cadence_vault/helpers.ak`: one-shot Beacon NFT policy, anti-dust `is_clean_stream_value`, anti-honeylock snapshotting, atomic `RevokeAndSettle` with post-partial-claim split math and `InlineDatum(own_ref)` anti-double-satisfaction tagging, plus **18 Aiken security & composability tests** |
| **Off-Chain & Integration** | `@contracts-library/meshjs` parts (`launchParts`, `walletMintParts`, `authorizationParts`, `slotStart`) | Multi-provider adapter (`Yaci DevKit` / `Demeter Preprod` key-in-host / `Koios` / `Blockfrost`), `deploy-preprod.ts` manifest generator, full Yaci DevKit E2E test (`payroll.integration.test.ts`), and zero-WASM CIP-30 unsigned-tx bridge (`tx-service.ts`, `server.ts`, `tx-service.test.ts`) |
| **Web Interface** | — | Institutional B2B React/Vite SPA (`frontend/`) with live 1-second vesting ticker, Read-Only Preprod explorer mode, and Lace CIP-30 signing (`just frontend`) |

---

## 4. Live Cardano Preprod Deployment

All contracts are live on **Cardano Preprod** and recorded in [`deployments/preprod.json`](deployments/preprod.json):

| Component | Policy ID / Stream ID | Script Address | Cardanoscan Preprod |
|---|---|---|---|
| **CadenceVault Settings** (`0.20%` fee, unpaused) | `433a24dbf020f03f4f65f09050aba14c78a055a1ab95d48e6b6090f6` | `addr_test1wppn5fxm7qs0q060vhcfq59t59x83gz45x4et4ywddsfpaslhycwx` | [Deploy Tx](https://preprod.cardanoscan.io/transaction/c33265554faefe33c0a3883ab78ff2096ca1cc42b62c83fa7c7204085541379e) |
| **SmartWallet Config** (`settingsScript`, 1-of-1) | `3584b2fa6f5bebdd3684d1cee316c856eec7fa04c6c9a164bb0b5c68` | — | [Config Tx](https://preprod.cardanoscan.io/transaction/8667c081b83acd06f5839e0dd151ec8f376779650924517026a31af42e18fcce) |
| **Enterprise SmartWallet** (`contracts-library`) | `17d16bc712fadfb8f1098ce20f0c8b40db8f5cfc7a1df84495be494f` | `addr_test1wqtaz678ztadlw83pxxwyrcv3dqdhr6ul3apm7zyjklyjncquhujy` | [Vault Tx](https://preprod.cardanoscan.io/transaction/68f72a5d1c47c78b5568da5887b3c7375b734dbe558686f37a0fdf70ab3deb30) |
| **`revocable_payroll` Multi-Validator** | `059a9e1cb0dd578ca2dda46902b0cd08a644ddf7f4e72d3af8a6fd5e` | `addr_test1wqze48sukrw40r9zmkjxjq4se5y2v3xa7l6wwtf6lzn06hsc8e5sq` | [Policy](https://preprod.cardanoscan.io/tokenPolicy/059a9e1cb0dd578ca2dda46902b0cd08a644ddf7f4e72d3af8a6fd5e) |
| **Live Demo Stream** (`20 tADA`, 30d, revocable) | `59e550b2413f1fdc47837def9315b37b8f4eb5bb8d411110130065135a48d161` | `addr_test1wqze48sukrw40r9zmkjxjq4se5y2v3xa7l6wwtf6lzn06hsc8e5sq` | [Stream Tx](https://preprod.cardanoscan.io/transaction/75596b1f84658d5895df8cc36f7cb58d93b0ac4eff9c15911ee7bf6a248b8d62) |
| **Verified Lace CIP-30 `CreateStream`** | Live browser-signed stream on Preprod | `addr_test1wqze48sukrw40r9zmkjxjq4se5y2v3xa7l6wwtf6lzn06hsc8e5sq` | [CIP-30 Tx](https://preprod.cardanoscan.io/transaction/7f5c07e242a2cf6350bcf4b901a88292a340d9a22f56dfd969766558f1af4dd9) |

---

## 5. Quickstart (One-Command Workflows)

### Prerequisites
- [`aiken`](https://aiken-lang.org) `v1.1.24`
- [`just`](https://just.systems)
- `node >= 22` (and `npm`)
- Optional for full local E2E (`just test`): `docker` or `@bloxbean/yaci-devkit` (`0.12.x`) on Linux / WSL2 / macOS.

### Build & Test
```bash
just build       # Compiles Aiken (blueprint/plutus.json), off-chain MeshJS SDK, and Vite frontend
just test-fast   # Runs 18 Aiken checks + 23 Vitest unit tests (~15s, no Docker needed)
just test        # Full verification: Aiken + Vitest + live Yaci DevKit E2E (~1m25s)
```

### Run Live Preprod Web UI (`just frontend`)
```bash
cp off-chain/.env.example off-chain/.env
# Add your DEMETER_API_KEY (or KOIOS_API_KEY) inside off-chain/.env (gitignored)

just frontend
# Opens API bridge at http://127.0.0.1:3002 and Web UI at http://localhost:5173
```
- **Read-Only Mode** loads immediately with live Cardano Preprod contracts and the active 20 tADA demo stream.
- Connect **Lace (Preprod Testnet)** with collateral enabled (`5 tADA`) to create streams, claim vested funds, or execute atomic `Revoke & Settle`.

### Preprod Deployment CLI
```bash
just preprod-check                # Verify Preprod connectivity & deployer tADA balance
just preprod-check --init-wallet  # Generate a disposable testnet wallet in gitignored off-chain/.env
just deploy-preprod               # Deploy Settings, SmartWallet & demo stream -> deployments/preprod.json
```

---

## 6. Security, Performance & DevEx Documentation

- **Protocol Specification:** [`spec/PROTOCOL.md`](spec/PROTOCOL.md) — complete state machine, math formulas, must-accept/must-reject rules, and invariants `INV-1`–`INV-8`.
- **Threat Model & eUTxO Mitigations:** [`spec/THREAT_MODEL.md`](spec/THREAT_MODEL.md) — Trust Model Matrix, proof of non-custodial liveness under malicious `Settings` admin, and mitigations for all 8 classic eUTxO attack vectors.
- **Developer Experience Log:** [`DEVEX_LOG.md`](DEVEX_LOG.md) — 11 factual tooling friction entries (`DX-1`–`DX-11`) with workarounds and concrete upstream improvement proposals for `cardano-init`, `contracts-library`, MeshJS v2, and Yaci DevKit.

### Plutus V3 Execution Footprint (`aiken check`)

| Action (`revocable_payroll`) | Memory (ExUnits) | CPU (ExUnits) | % of Cardano Tx Limit |
|---|---:|---:|---:|
| `MintStream` (ADA + native token + 0.20% fee) | `722.77 K` | `245.91 M` | `5.16%` mem / `2.46%` cpu |
| `RevokeAndSettle` (post-partial-claim, Script locker) | `569.61 K` | `188.92 M` | `4.07%` mem / `1.89%` cpu |
| `Claim` (partial continuation) | `447.64 K` | `151.25 M` | `3.20%` mem / `1.51%` cpu |
| `Claim` (full + Beacon burn) | `302.63 K` | `100.83 M` | `2.16%` mem / `1.01%` cpu |
| `CancelPostRecovery` | `233.57 K` | `79.66 M` | `1.67%` mem / `0.80%` cpu |

---

## 7. Repository Layout

```text
cadence-vault/
├── Justfile                    # Top-level orchestration (build, test, test-fast, frontend, deploy-preprod)
├── on-chain/                   # Aiken Plutus V3 multi-validator (revocable_payroll.ak + 18 tests)
├── off-chain/                  # MeshJS v2 SDK, multi-provider adapter, Preprod CLI & CIP-30 API bridge
├── frontend/                   # React 19 + Vite 6 institutional web UI (Lace CIP-30)
├── devnet/                     # Ephemeral Yaci DevKit local chain & smoke harness
├── blueprint/                  # Compiled CIP-57 blueprint (plutus.json)
├── deployments/preprod.json    # Public auditable Cardano Preprod deployment manifest
├── spec/                       # PROTOCOL.md & THREAT_MODEL.md
└── DEVEX_LOG.md                # Sprint DevEx findings & upstream recommendations
```
