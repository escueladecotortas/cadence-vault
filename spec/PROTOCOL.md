# CadenceVault Protocol Specification

## 1. Overview

**CadenceVault** is a B2B programmable treasury, continuous payroll, and fair revocable vesting protocol on Cardano. It enables organizations to manage corporate treasuries under M-of-N governance and programmable spending policies, stream ADA and Cardano native stablecoins (such as `tUSDCx` and `tUSDM`) continuously to employees or contractors, and fairly revoke active streams atomically without locking earned wages or introducing global UTxO contention.

### Core Architectural Properties

- **O(1) per-stream isolation:** Every payroll or vesting stream lives in its own independent UTxO authenticated by a one-shot Beacon NFT. Multiple employees can claim concurrently, and employers can create or revoke streams in parallel with zero shared-state contention.
- **Anti-honeylock design:** Protocol parameters (`paused`, `protocol_fee_bps`, `fee_treasury`) are read from a timelocked `Settings` reference input **only** at stream creation (`MintStream`), where the creation fee is settled once and `fee_bps` / `fee_treasury` are snapshotted immutably into each stream's inline datum. Existing streams never read `Settings` during `Claim`, `RevokeAndSettle`, `CancelPostRecovery`, or `BurnStream`. Even if protocol governance pauses or closes `Settings`, 100% of funds in active streams remain claimable and settleable.
- **Fair atomic revocation (`RevokeAndSettle`):** An employer (`locker`) can revoke a revocable stream in a single atomic transaction within a bounded 15-minute validity window (`t_high - t_low <= 900_000` ms). Accrued wages are calculated conservatively in the worker's favor at `t_high` (accounting for any prior partial claims), paid atomically to `beneficiary` (tagged with `InlineDatum(own_ref)`), and the unvested remainder is returned to `locker` (composable with `smart_wallet` `Deposit`).
- **Multi-asset native support:** Streams carry ADA and/or any sorted bundle of Cardano native tokens (e.g., stablecoins, governance tokens) using exact integer linear vesting math.

---

## 2. Composition with `contracts-library` vs. New Protocol Code

CadenceVault directly composes primitives from [`input-output-hk/contracts-library`](https://github.com/input-output-hk/contracts-library) (`contracts-library-aiken` `v0.1.0` and `@contracts-library/meshjs` `v0.2.0`) rather than reimplementing governance, multisig, or linear vesting math from scratch.

| Component | Source | Exact Module / Artifact | Role in CadenceVault |
|---|---|---|---|
| **Protocol Settings** | `contracts-library` (reused) | Precompiled `settings_typed` in `@contracts-library/meshjs` (`b3df3770...`); on-chain reader `contracts_library/settings/utils.{get_settings_datum}` | Timelocked reference UTxO storing `CadenceSettingsWrapper { params: CadenceParams }` inside `SettingsDatum.current` (`Constr(0, [_])`). |
| **Enterprise Treasury** | `contracts-library` (reused) | Precompiled `smart_wallet` (`mint`/`spend`) + delegated withdraw-0 scripts (`lovelace_spending_limit`, `lovelace_spending_period_limit`, `spending_window`, `asset_allow_list`, `fee_cap`, `recipient_datum_check`); on-chain `contracts_library/smart_wallet/{checks,types,utils,withdrawal}` | M-of-N corporate treasury with pluggable spending/deposit policies; receives unvested refunds via `Deposit`, while delegated withdrawal/multisig scripts can authorize `Script` locker credentials via withdraw-0. |
| **Linear Vesting Math & Types** | `contracts-library` (reused) | `contracts_library/vesting/linear.{vested_quantity, bundle_well_formed}`, `contracts_library/vesting/types.{VestedAsset}` | Exact floored integer linear schedule calculation and strict byte-wise sorted multi-asset bundle validation. |
| **Polymorphic Authorization & Withdraw-0** | `contracts-library` (reused) | `contracts_library/authorization.{is_authorized}`, `contracts_library/withdraw_zero.{accept_registration}` | Credential-agnostic authorization (`VerificationKey` signature or `Script` withdraw-0) and Conway-safe stake registration protection. |
| **CadenceVault Types & Helpers** | **New (CadenceVault)** | `on-chain/lib/cadence_vault/{types.ak, helpers.ak}` | Protocol types (`CadenceParams`, `CadenceSettingsWrapper`, `StreamDatum`, redeemers), deterministic Beacon NFT derivation matching `nftNameFromRef`, fee math, dust filtering, bounded interval extraction, and post-partial-claim revocation split math. |
| **Revocable Payroll Multi-Validator** | **New (CadenceVault)** | `on-chain/validators/revocable_payroll.ak` | Single-hash Plutus V3 multi-validator (`mint` + `spend`) enforcing `MintStream`, `BurnStream`, `Claim` (partial & full), atomic `RevokeAndSettle`, and `CancelPostRecovery`. |
| **Off-Chain SDK & CLI** | **New (CadenceVault)** | `off-chain/src/` | MeshJS v2 transaction builders composing `@contracts-library/meshjs` (`settings`, `smart_wallet`, `authorization`, `nftNameFromRef`) with `revocable_payroll` from `blueprint/plutus.json`. |

---

## 3. Actors

| Actor | Credential Type | Responsibilities |
|---|---|---|
| **Protocol Admin** | `Credential` (key or multisig/DAO script) | Launches the `settings_typed` instance and submits timelocked `Propose` / `Apply` updates to `paused`, `protocol_fee_bps`, and `fee_treasury`. Cannot touch, freeze, or redirect funds in existing streams. |
| **Employer / Locker** | `Credential` (`VerificationKey` or delegated `Script` via withdraw-0) | Funds and creates streams (`MintStream`), revokes active revocable streams via atomic settlement (`RevokeAndSettle`), and recovers abandoned funds strictly after `recovery_time` (`CancelPostRecovery`). Unvested refunds compose directly with `smart_wallet` `Deposit` outputs. |
| **Beneficiary (Employee / Contractor)** | `Credential` (`VerificationKey` or `Script`) | Claims accrued ADA and/or native tokens at any time via `Claim` (partial before `end_time`, full + Beacon burn at or after `end_time`). |
| **Protocol Treasury (`fee_treasury`)** | `Address` | Receives optional creation-time protocol fees (`protocol_fee_bps` of initial locked totals, capped on-chain at `500` bps = 5.00%). |

---

## 4. Assets & Data Types

### 4.1 Protocol Settings Payload (`settings_typed`)

`settings_typed` enforces `Constr(0, [_field])` on `SettingsDatum.current`. CadenceVault encodes its parameters in a single-field wrapper (`on-chain/lib/cadence_vault/types.ak`):

```aiken
pub const max_fee_bps: Int = 500
pub const bps_denominator: Int = 10_000
pub const max_revoke_window_ms: Int = 900_000

pub type CadenceParams {
  paused: Bool,
  protocol_fee_bps: Int,
  fee_treasury: Address,
}

/// Encodes as Constr(0, [CadenceParams]), matching settings_typed.validate_datum.
pub type CadenceSettingsWrapper {
  params: CadenceParams,
}
```

### 4.2 Stream Beacon NFT

- **Policy ID:** `own_policy` (hash of `revocable_payroll(settings_policy, settings_token_name)`).
- **Asset Name (`stream_id`):** `blake2b_256(builtin.serialise_data(utxo_ref))`, where `utxo_ref: OutputReference` is consumed in the `MintStream` transaction. This matches `contracts_library/dao/utils.token_name_from_ref` and `@contracts-library/meshjs` `nftNameFromRef` byte-for-byte in Plutus V3.
- **Supply:** Strictly `1` for the lifetime of the stream; burned (`-1`) atomically upon full `Claim`, `RevokeAndSettle`, or `CancelPostRecovery`.

### 4.3 `StreamDatum` (Inline Datum on Every Stream UTxO)

Immutable for the entire lifetime of the stream. Written once at `MintStream` and reproduced verbatim on every partial `Claim` continuation.

```aiken
pub type StreamDatum {
  stream_id: AssetName,
  locker: Credential,
  beneficiary: Credential,
  assets: List<VestedAsset>,
  start_time: Int,
  end_time: Int,
  recovery_time: Int,
  revocable: Bool,
  fee_bps: Int,
  fee_treasury: Address,
}
```

### 4.4 Redeemers

```aiken
pub type StreamMintRedeemer {
  MintStream { utxo_ref: OutputReference, out_ix: Int }
  BurnStream
}

pub type StreamSpendRedeemer {
  Claim
  RevokeAndSettle
  CancelPostRecovery
}
```

### 4.5 Anti-Double-Satisfaction Output Tags

- On `MintStream` (when `protocol_fee_bps > 0`): the `fee_treasury` output MUST carry `InlineDatum(utxo_ref)`.
- On `RevokeAndSettle` (when any asset has `due_to_beneficiary > 0`): the beneficiary payout output MUST carry `InlineDatum(own_ref)`.

Because both `utxo_ref` and `own_ref` are globally unique `OutputReference`s consumed in the transaction, no single output can satisfy fee or settlement assertions for two distinct streams in the same transaction.

---

## 5. Validator & State Machine (`revocable_payroll`)

Multi-validator parameters: `revocable_payroll(settings_policy: PolicyId, settings_token_name: AssetName)` with `mint`, `spend`, and `else(_) { fail }`. Because `mint` and `spend` share a single Plutus V3 script hash, `own_policy == own_payment_script_hash` with zero circular dependency.

### 5.1 State Transitions

```
                   [MintStream] (mint +1 Beacon NFT, reads Settings, pays creation fee)
                                         │
                                         ▼
                              ┌─────────────────────┐
              ┌──────────────►│    Active Stream    │◄──────────────┐
              │               │  (1 UTxO + Beacon)  │               │
              │               └───────┬──────┬──────┘               │
              │                       │      │                      │
      [Claim (partial)]               │      │                      │
    (some required_rem > 0,           │      │                      │
      keep Beacon NFT)                │      │                      │
              └───────────────────────┘      │                      │
                                             │                      │
                 ┌───────────────────────────┼───────────────────────────┐
                 │                           │                           │
                 ▼                           ▼                           ▼
         [Claim (full)]              [RevokeAndSettle]         [CancelPostRecovery]
    (all required_rem == 0,        (revocable == True,       (t_low >= recovery_time + 1,
      burn -1 Beacon)               t_low < end_time,         burn -1 Beacon)
                                    t_high - t_low <= 15m,
                                    burn -1 Beacon)
                 │                           │                           │
                 ▼                           ▼                           ▼
         ┌──────────────┐            ┌──────────────┐            ┌──────────────┐
         │    Closed    │            │   Settled    │            │  Recovered   │
         │ (UTxO spent) │            │ (UTxO spent) │            │ (UTxO spent) │
         └──────────────┘            └──────────────┘            └──────────────┘
```

### 5.2 Linear Vesting, Creation Fee & Revocation Split Math

For each `VestedAsset { policy, name, total }` in `datum.assets`, reusing `contracts_library/vesting/linear.vested_quantity`:

$$\text{vested}(t) = \begin{cases} 0 & t \le \text{start\_time} \\ \text{total} & t \ge \text{end\_time} \\ \left\lfloor \dfrac{\text{total} \cdot (t - \text{start\_time})}{\text{end\_time} - \text{start\_time}} \right\rfloor & \text{start\_time} < t < \text{end\_time} \end{cases}$$

- **Creation fee (`MintStream`):** $\text{fee} = \left\lfloor \dfrac{\text{total} \cdot \text{protocol\_fee\_bps}}{10{,}000} \right\rfloor$ with $0 \le \text{protocol\_fee\_bps} \le 500$.
- **Partial claim required remainder (`Claim`):** $\text{required\_rem}(t_{\text{low}}) = \text{total} - \text{vested}(t_{\text{low}})$.
- **Fair revocation split (`RevokeAndSettle` at $t_{\text{high}}$):**
  - $\text{accrued} = \text{vested}(t_{\text{high}})$
  - $\text{paid\_so\_far} = \max(0, \text{total} - \text{current\_locked})$
  - $\text{due\_to\_beneficiary} = \min(\text{current\_locked}, \max(0, \text{accrued} - \text{paid\_so\_far}))$
  - $\text{refund\_to\_locker} = \text{current\_locked} - \text{due\_to\_beneficiary}$

### 5.3 Transition Rules (Must-Accept / Must-Reject)

#### 1. `MintStream { utxo_ref, out_ix }` (`mint`)
- **Must-accept:** `utxo_ref` is in `tx.inputs`; `tx.mint` under `own_policy` is strictly `[(stream_id_from_ref(utxo_ref), 1)]`; `Settings` reference input decodes to `CadenceSettingsWrapper { params }` with `params.paused == False` and `0 <= params.protocol_fee_bps <= 500`; `tx.outputs[out_ix]` sits at `Script(own_policy)` with `reference_script == None`, `InlineDatum(StreamDatum)`, valid schedule (`start_time < end_time < recovery_time`), non-empty `bundle_well_formed(datum.assets)` with `total > 0` and `policy != own_policy`, matching snapshots (`fee_bps`, `fee_treasury`), `1` Beacon NFT, full initial funding, and zero foreign dust tokens; if `protocol_fee_bps > 0`, an output to `params.fee_treasury` with `InlineDatum(utxo_ref)` and `reference_script == None` pays `calc_fee(a.total, protocol_fee_bps)` for all assets with fee `> 0`.
- **Must-reject:** missing `utxo_ref`, extra token names or quantity `!= 1`, `paused == True`, `protocol_fee_bps > 500`, mismatched snapshots, malformed schedule/bundle, underfunded stream, foreign dust tokens, attached `reference_script`, or underpaid/untagged creation fee.

#### 2. `BurnStream` (`mint`)
- **Must-accept:** never reads `Settings`; `tx.mint` under `own_policy` is non-empty and every entry has quantity `< 0`.
- **Must-reject:** empty burn or any positive mint quantity under `own_policy`.

#### 3. `Claim` (`spend`)
- **Must-accept:** never reads `Settings`; `own_input` carries `InlineDatum` and `1` Beacon NFT `(own_policy, datum.stream_id)`; `authorization.is_authorized(datum.beneficiary, tx.extra_signatories, tx.withdrawals)` is `True`; `now = finite_lower_bound(tx.validity_range)`.
  - If all `required_rem == 0` (full claim): `tx.mint` burns `(own_policy, datum.stream_id) == -1`.
  - Otherwise (partial claim): Beacon is not burned (`0` in `tx.mint`), and there is strictly **1** output in `tx.outputs` carrying `(own_policy, datum.stream_id) == 1`, reproducing `own_input.address`, `own_input.datum`, `reference_script == None`, zero foreign dust tokens, and `>= required_rem` for every asset.
- **Must-reject:** unauthorized caller, missing Beacon NFT, non-inline datum, infinite `lower_bound`, over-withdrawing by even 1 unit, datum/address/stake tampering, foreign dust token or `reference_script` on continuation, or failing to burn Beacon on full claim.

#### 4. `RevokeAndSettle` (`spend`)
- **Must-accept:** never reads `Settings`; `datum.revocable == True`; `authorization.is_authorized(datum.locker, tx.extra_signatories, tx.withdrawals)` is `True`; finite `t_low` and `t_high` satisfy `t_high >= t_low`, `t_high - t_low <= 900_000` ms, and `t_low < datum.end_time`; beneficiary output at `payment_credential == datum.beneficiary` with `InlineDatum(own_ref)` and `reference_script == None` pays `>= due_to_beneficiary` (when any `> 0`); locker output at `payment_credential == datum.locker` with `reference_script == None` receives `>= refund_to_locker` (when any `> 0`, compatible with `smart_wallet` `Deposit` carrying `WalletDatum`); Beacon NFT is burned (`-1`).
- **Must-reject:** `revocable == False`, unauthorized locker, missing/infinite bounds, validity window `> 900_000` ms, `t_low >= end_time`, underpaying beneficiary by even 1 unit, missing/wrong `InlineDatum(own_ref)` tag on beneficiary output, missing locker refund, or failing to burn Beacon NFT.

#### 5. `CancelPostRecovery` (`spend`)
- **Must-accept:** never reads `Settings`; `authorization.is_authorized(datum.locker, tx.extra_signatories, tx.withdrawals)` is `True`; `finite_lower_bound(tx.validity_range) >= datum.recovery_time + 1`; Beacon NFT is burned (`-1`).
- **Must-reject:** unauthorized locker, `t_low <= recovery_time`, or failing to burn Beacon NFT.

---

## 6. Protocol Invariants (`INV-1` – `INV-8`)

| ID | Invariant | Enforced By |
|---|---|---|
| **INV-1** | **One-shot Beacon Uniqueness.** Every stream has a globally unique Beacon NFT `(own_policy, blake2b_256(serialise_data(utxo_ref)))` minted once (`+1`) and burned once (`-1`). | `revocable_payroll.mint` + ledger UTxO uniqueness. |
| **INV-2** | **No Unauthenticated Stream Spends.** `revocable_payroll.spend` rejects any input lacking `(own_policy, datum.stream_id) == 1` or an inline `StreamDatum`. | `revocable_payroll.spend` guard. |
| **INV-3** | **Conservation of Unvested Value.** Before `end_time`, no partial `Claim` can reduce any vested asset below `total - vested_quantity(total, start_time, end_time, t_low)`. | `revocable_payroll.spend` (`Claim`). |
| **INV-4** | **Immutable Stream Identity & Anti-Honeylock.** `StreamDatum`, payment credential, and stake credential are immutable across partial claims. Spend and burn handlers never consult `Settings`, so pausing or closing `Settings` can never freeze active streams. | `revocable_payroll` (`Claim` verbatim check; zero `Settings` reads on spend/burn). |
| **INV-5** | **Fair Atomic Revocation.** `RevokeAndSettle` pays 100% of accrued unclaimed wages up to `t_high` (within a bounded 15-minute window, accounting for prior partial claims) and burns the Beacon NFT atomically. Non-revocable streams cannot be revoked prior to `recovery_time`. | `revocable_payroll.spend` (`RevokeAndSettle`). |
| **INV-6** | **Bounded Protocol Fee.** `0 <= protocol_fee_bps <= 500` (5.00%) is enforced on-chain at `MintStream`; claims and settlements incur zero additional protocol fees. | `revocable_payroll.mint` (`MintStream`) + `calc_fee`. |
| **INV-7** | **Zero Double-Satisfaction Across Streams.** Creation fees are tagged `InlineDatum(utxo_ref)`, revocation beneficiary payouts are tagged `InlineDatum(own_ref)`, and partial claim continuations are uniquely bound 1-to-1 by the stream's Beacon NFT. | `revocable_payroll` + `helpers`. |
| **INV-8** | **Clean UTxO Hygiene, Composability & Staking Safety.** Stream UTxOs forbid foreign dust tokens and `reference_script`. Validators never constrain total tx input/output/signatory counts, enabling full composition with `smart_wallet` and withdraw-0 scripts protected by `withdraw_zero.accept_registration` / `smart_wallet/withdrawal.reference_publish`. | `revocable_payroll` + `is_clean_stream_value` + `contracts-library`. |

---

## 7. Out of Scope (v1)

- On-chain cliff periods separate from `start_time`.
- Mutable beneficiary transfer / stream NFT portability.
- Cross-chain bridging or fiat on/off-ramps.
