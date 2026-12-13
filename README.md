# CadenceVault

**Programmable B2B Treasury, Continuous Payroll & Fair Revocable Vesting on Cardano**

Built with **Aiken (Plutus V3)**, **MeshJS v2**, **`input-output-hk/contracts-library`**, **Yaci DevKit**, and **React + Vite (CIP-30 Lace)**.

- **Live Hosted Preprod App:** [https://cadence-vault.onrender.com/](https://cadence-vault.onrender.com/) *(hosted on Render Free tier — first load after inactivity may take ~50s to wake up; `just frontend` is also available for instant local execution with Blockfrost, Koios, or Demeter).*
- **Video Demo (Cardano Preprod + Adversarial Proofs):** https://youtu.be/Si2J8WzkIqU

---

## 1. Three Core Technical Differentiators

1. **One-Shot Beacon NFT Authentication:** Every payroll or vesting stream is bound to a globally unique Beacon NFT (`blake2b_256(serialise_data(utxo_ref))`), minted strictly `+1` at `MintStream` and burned `-1` atomically on full `Claim`, `RevokeAndSettle`, or `CancelPostRecovery`. Fake/forged UTxOs at the script address can never be spent.
2. **O(1) Per-Stream UTxO Isolation:** Each stream lives in its own isolated UTxO carrying an immutable `StreamDatum` and zero foreign dust tokens (`is_clean_stream_value`). Multiple employees claim concurrently and employers revoke in parallel with zero global state contention (`1.67%–5.16%` of Cardano tx memory budget).
3. **100% Anti-Honeylock Non-Custodial Liveness:** Protocol fees (`0.20%` at stream creation, capped on-chain at `5.00%`) are read from a timelocked `Settings` reference input **only at `MintStream`** and snapshotted immutably into `StreamDatum`. **`Claim`, `RevokeAndSettle`, `CancelPostRecovery`, and `BurnStream` never read `Settings`** — even if protocol governance pauses or closes `Settings`, 100% of active stream funds remain claimable and settleable.

---

## 2. Verified Live Cardano Preprod Evidence (3/3 CIP-30 Flows on Cardanoscan)

- **Live Hosted Preprod App:** [https://cadence-vault.onrender.com/](https://cadence-vault.onrender.com/) (Render Free tier; ~50s cold-start after inactivity — or run locally in 3 steps with `just frontend` using Blockfrost, Koios, or Demeter).

All contracts and all three end-to-end browser-signed Lace CIP-30 transactions are live and verified on **Cardano Preprod** (recorded in [`deployments/preprod.json`](deployments/preprod.json)):

### Verified Lace CIP-30 User Flows

| Flow | Network / Block | Full 64-Character Preprod Tx Hash | Cardanoscan Preprod |
|---|---|---|---|
| **1. `CreateStream`** (Mint Beacon NFT + 0.20% Settings Fee) | Preprod · Block `5513593` | `7f5c07e242a2cf6350bcf4b901a88292a340d9a22f56dfd969766558f1af4dd9` | [View Tx](https://preprod.cardanoscan.io/transaction/7f5c07e242a2cf6350bcf4b901a88292a340d9a22f56dfd969766558f1af4dd9) |
| **2. `Partial Claim`** (Anti-Honeylock Continuation, 0 Settings Reads) | Preprod · Block `5513646` | `f03bce4ca53efde29e3534b4e7f94620f7cb76507682a8d77e77dce5e3386620` | [View Tx](https://preprod.cardanoscan.io/transaction/f03bce4ca53efde29e3534b4e7f94620f7cb76507682a8d77e77dce5e3386620) |
| **3. `Atomic Revoke & Settle`** (Worker Split + Refund + Beacon Burn) | Preprod · Block `5513624` | `02e989d156c872d3f15f698946b66bd0c1c47274e9c422e5a00bb9d8e43ef342` | [View Tx](https://preprod.cardanoscan.io/transaction/02e989d156c872d3f15f698946b66bd0c1c47274e9c422e5a00bb9d8e43ef342) |

### Deployed Preprod Contracts & Demo Stream

| Component | Policy ID / Stream ID | Script Address | Cardanoscan Preprod |
|---|---|---|---|
| **`revocable_payroll` Multi-Validator** | `059a9e1cb0dd578ca2dda46902b0cd08a644ddf7f4e72d3af8a6fd5e` | `addr_test1wqze48sukrw40r9zmkjxjq4se5y2v3xa7l6wwtf6lzn06hsc8e5sq` | [Policy](https://preprod.cardanoscan.io/tokenPolicy/059a9e1cb0dd578ca2dda46902b0cd08a644ddf7f4e72d3af8a6fd5e) |
| **CadenceVault Settings** (`0.20%` fee, unpaused) | `433a24dbf020f03f4f65f09050aba14c78a055a1ab95d48e6b6090f6` | `addr_test1wppn5fxm7qs0q060vhcfq59t59x83gz45x4et4ywddsfpaslhycwx` | [Deploy Tx](https://preprod.cardanoscan.io/transaction/c33265554faefe33c0a3883ab78ff2096ca1cc42b62c83fa7c7204085541379e) |
| **SmartWallet Config** (`settingsScript`, 1-of-1) | `3584b2fa6f5bebdd3684d1cee316c856eec7fa04c6c9a164bb0b5c68` | — | [Config Tx](https://preprod.cardanoscan.io/transaction/8667c081b83acd06f5839e0dd151ec8f376779650924517026a31af42e18fcce) |
| **Enterprise SmartWallet** (`contracts-library`) | `17d16bc712fadfb8f1098ce20f0c8b40db8f5cfc7a1df84495be494f` | `addr_test1wqtaz678ztadlw83pxxwyrcv3dqdhr6ul3apm7zyjklyjncquhujy` | [Vault Tx](https://preprod.cardanoscan.io/transaction/68f72a5d1c47c78b5568da5887b3c7375b734dbe558686f37a0fdf70ab3deb30) |
| **Live Demo Stream** (`20 tADA`, 30d, revocable) | `59e550b2413f1fdc47837def9315b37b8f4eb5bb8d411110130065135a48d161` | `addr_test1wqze48sukrw40r9zmkjxjq4se5y2v3xa7l6wwtf6lzn06hsc8e5sq` | [Stream Tx](https://preprod.cardanoscan.io/transaction/75596b1f84658d5895df8cc36f7cb58d93b0ac4eff9c15911ee7bf6a248b8d62) |

> **Verifiable Blueprint Derivation:** Blueprint hash (unparameterized): `635d8c9ebe46bc009e4177ee61d1e81b7673479f331d26521cb3bd5b` + parameters `(Settings Policy 433a24dbf020f03f4f65f09050aba14c78a055a1ab95d48e6b6090f6, "settings")` → Preprod Policy ID `059a9e1cb0dd578ca2dda46902b0cd08a644ddf7f4e72d3af8a6fd5e`.

---

## 3. 3-Step Quickstart (`just frontend`)

Works out of the box from a clean `git clone` with **standard Blockfrost (`preprod...`)**, **Koios (authenticated or keyless public tier)**, or **Demeter**.

### Prerequisites
- [`just`](https://just.systems) and `node >= 22` (`npm`)
- [`aiken`](https://aiken-lang.org) `v1.1.24` (required for `just build` / `just test-fast`; `blueprint/plutus.json` is pre-bundled for running `just frontend`)
- Optional for full local E2E (`just test`): `docker` or `@bloxbean/yaci-devkit` (`0.12.x`) on Linux / WSL2 / macOS.

### Run the Live Preprod Web UI in 3 Steps

```bash
# 1. Copy the off-chain environment template (gitignored)
cp off-chain/.env.example off-chain/.env

# 2. Configure ANY ONE Preprod provider inside off-chain/.env:
#    - Standard Blockfrost:  BLOCKFROST_API_KEY=preprod...
#    - Koios (API key):      KOIOS_API_KEY=...
#    - Koios (public, free): CARDANO_PROVIDER=koios   (no API key required)
#    - Demeter:              DEMETER_API_KEY=dmtr_...

# 3. Launch the Preprod API bridge (127.0.0.1:3002) + Web UI (http://localhost:5173)
just frontend
```

- **Read-Only Mode** loads live Cardano Preprod contracts, the active 20 tADA demo stream, and **Verifiable On-Chain Receipts** (`Copy Audit JSON`) immediately without a wallet.
- Connect **Lace (Cardano Preprod)** with `5 tADA` collateral enabled to create streams, execute partial/full claims, or run atomic `Revoke & Settle`.

### Unified Cloud Deployment (Single Render Service)
`off-chain/src/cadence/server.ts` serves both `/api/*` and the compiled `frontend/dist` SPA on a single port, keeping provider API keys strictly server-side. See [`render.yaml`](render.yaml) for one-click Render deployment.

### Build, Test & Deployment Commands

```bash
just build       # Compiles Aiken (blueprint/plutus.json), off-chain MeshJS SDK, and Vite frontend
just test-fast   # Runs 18 Aiken checks + 29 Vitest unit tests (~15s, no Docker needed)
just test        # Full verification: 18 Aiken + 29 Vitest unit + live Yaci DevKit E2E w/ 4 adversarial attacks
just preprod-check                # Verify Preprod connectivity & deployer tADA balance
just preprod-check --init-wallet  # Generate a disposable testnet wallet in gitignored off-chain/.env
just deploy-preprod               # Deploy Settings, SmartWallet & demo stream -> deployments/preprod.json
```

---

## 4. Adversarial On-Chain Verification (Yaci DevKit E2E)

In addition to **18 Aiken validator tests** (6 happy/composability + 12 negative `fail` tests), [`off-chain/src/cadence/payroll.integration.test.ts`](off-chain/src/cadence/payroll.integration.test.ts) constructs **4 forged transactions manually** with `TxBuilder({ evaluator: null })` and explicit `exUnits` (bypassing all SDK guards and client-side evaluators) so each attack reaches the **live Cardano node in Yaci DevKit** and is proven rejected on-chain by Plutus V3:

1. **Attack 1 (`INV-6` — Creation Fee Underpayment):** `MintStream` with `1,500 ADA` principal (`3.000000 ADA` required fee at `0.20%`) paying `2.999999 ADA` (1 lovelace short, above min-ADA) → **rejected on-chain by `revocable_payroll.mint`**.
2. **Attack 2 (`INV-3` — Partial Claim Over-Withdrawal):** Legitimate beneficiary signing a partial `Claim` that leaves `requiredRem - 1` lovelace in the continuation UTxO → **rejected on-chain by `revocable_payroll.spend`**.
3. **Attack 3 (`INV-2` — Unauthorized Claim):** Structurally valid `Claim` signed by the employer wallet instead of the beneficiary → **rejected on-chain by `authorization.is_authorized`**.
4. **Attack 4 (`INV-5` — Underpaid Atomic Revocation):** Legitimate employer signing `RevokeAndSettle` with Beacon burn and `InlineDatum(own_ref)` tag, but paying `dueToBeneficiary - 1` lovelace to the worker → **rejected on-chain by `has_tagged_payout_to_credential`**.

---

## 5. Executive Overview, Ecosystem Gap & Team

Organizations operating on Cardano face two documented DeFi infrastructure gaps:
- **Multisig & Treasury tooling:** `43.8 / 100`
- **Business Smart Accounts & Wallets:** `50.0 / 100`

**CadenceVault** closes both gaps by composing M-of-N enterprise treasury vaults with continuous, multi-asset payroll and fair revocable vesting streams on Cardano.

- **Team:** **Leonardo Laricchiuta** (`@escueladecotortas`) — Solo Builder, Systems Analyst & Protocol Architect (San Miguel de Tucumán, Argentina).

---

## 6. Architecture: `contracts-library` Reuse vs. New Hackathon Work

CadenceVault follows the `cardano-init` interface contract (`blueprint/plutus.json` and root `.env` seam) and separates reused library primitives from new protocol engineering:

| Layer | Reused & Composed from `contracts-library` (`v0.1.0` / `0.2.0`) | New Work Built for CadenceVault |
|---|---|---|
| **Governance & Parameters** | Precompiled `settings_typed` (`settingsTypedScript`) & untyped `settingsScript` + `contracts_library/settings/utils.{get_settings_datum}` | `CadenceParams` + `CadenceSettingsWrapper` (`Constr(0, [CadenceParams])`) codec in `on-chain/lib/cadence_vault/types.ak` and `off-chain/src/cadence/encoders.ts` |
| **Enterprise Treasury** | Precompiled `smart_wallet` (`smartWalletScript`, `walletMintParts`, `walletConfigToData`) for M-of-N company vaults | Composable locker refund support (`has_payout_to_credential`) and `launchWalletConfigSettings` + `createTreasurySmartWallet` orchestration |
| **Vesting & Authorization** | `contracts_library/vesting/linear.{vested_quantity, bundle_well_formed}`, `VestedAsset`, `contracts_library/authorization.{is_authorized}` (Key + Script `withdraw-0`), `nftNameFromRef` | **`on-chain/validators/revocable_payroll.ak`** Plutus V3 multi-validator + `on-chain/lib/cadence_vault/helpers.ak`: one-shot Beacon NFT policy, anti-dust `is_clean_stream_value`, anti-honeylock snapshotting, atomic `RevokeAndSettle` with post-partial-claim split math and `InlineDatum(own_ref)` anti-double-satisfaction tagging, plus **18 Aiken security & composability tests** |
| **Off-Chain & Integration** | `@contracts-library/meshjs` parts (`launchParts`, `walletMintParts`, `authorizationParts`, `slotStart`) | Multi-provider adapter (`Yaci DevKit` / standard `Blockfrost` / `Koios` key & public / `Demeter`), `deploy-preprod.ts` manifest generator, full Yaci DevKit E2E + 4 adversarial node-rejection attacks (`payroll.integration.test.ts`), and zero-WASM CIP-30 API + static SPA server (`tx-service.ts`, `server.ts`, `render.yaml`) |
| **Web Interface** | — | Institutional B2B React/Vite SPA (`frontend/`) with live 1-second vesting ticker, role-aware actions, Verifiable On-Chain Receipt modal (`Copy Audit JSON`), Read-Only Preprod explorer mode, and Lace CIP-30 signing (`just frontend`) |

---

## 7. Security, Performance & DevEx Documentation

- **Protocol Specification:** [`spec/PROTOCOL.md`](spec/PROTOCOL.md) — state machine, exact integer math formulas, must-accept/must-reject rules, and invariants `INV-1`–`INV-8`.
- **Threat Model & eUTxO Mitigations:** [`spec/THREAT_MODEL.md`](spec/THREAT_MODEL.md) — Trust Model Matrix, proof of non-custodial liveness under malicious `Settings` admin, mitigations for all 8 classic eUTxO attack vectors, and residual risks.
- **Developer Experience Log:** [`DEVEX_LOG.md`](DEVEX_LOG.md) — 12 factual tooling friction entries (`DX-1`–`DX-12`) with workarounds and concrete upstream improvement proposals.

### Plutus V3 Execution Footprint (`aiken check`)

| Action (`revocable_payroll`) | Memory (ExUnits) | CPU (ExUnits) | % of Cardano Tx Limit |
|---|---:|---:|---:|
| `MintStream` (ADA + native token + 0.20% fee) | `722.77 K` | `245.91 M` | `5.16%` mem / `2.46%` cpu |
| `RevokeAndSettle` (post-partial-claim, Script locker) | `569.61 K` | `188.92 M` | `4.07%` mem / `1.89%` cpu |
| `Claim` (partial continuation) | `447.64 K` | `151.25 M` | `3.20%` mem / `1.51%` cpu |
| `Claim` (full + Beacon burn) | `302.63 K` | `100.83 M` | `2.16%` mem / `1.01%` cpu |
| `CancelPostRecovery` | `233.57 K` | `79.66 M` | `1.67%` mem / `0.80%` cpu |

---

## 8. Repository Layout

```text
cadence-vault/
├── Justfile                    # Top-level orchestration (build, test, test-fast, frontend, deploy-preprod)
├── render.yaml                 # Unified single-service Render deployment blueprint
├── on-chain/                   # Aiken Plutus V3 multi-validator (revocable_payroll.ak + 18 tests)
├── off-chain/                  # MeshJS v2 SDK, multi-provider adapter, Preprod CLI & CIP-30 + SPA server
├── frontend/                   # React 19 + Vite 6 institutional web UI (Lace CIP-30 + Verifiable Receipt)
├── devnet/                     # Ephemeral Yaci DevKit local chain & smoke harness
├── blueprint/                  # Compiled CIP-57 blueprint (plutus.json)
├── deployments/preprod.json    # Public auditable Cardano Preprod deployment & verified CIP-30 manifest
├── spec/                       # PROTOCOL.md & THREAT_MODEL.md
└── DEVEX_LOG.md                # Sprint DevEx findings & upstream recommendations
```
