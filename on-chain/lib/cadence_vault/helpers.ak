//// Pure, auditable helpers for the CadenceVault `revocable_payroll` validator.

use aiken/builtin
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{InlineDatum, Output, OutputReference}
use cadence_vault/types.{bps_denominator, max_fee_bps}
use contracts_library/vesting/linear.{vested_quantity}
use contracts_library/vesting/types.{VestedAsset} as vesting_types

/// Derive a unique 32-byte Beacon NFT `AssetName` from a consumed UTxO ref.
/// Matches `contracts_library/dao/utils.token_name_from_ref` and
/// `@contracts-library/meshjs` `nftNameFromRef` byte-for-byte in Plutus V3.
pub fn stream_id_from_ref(utxo_ref: OutputReference) -> AssetName {
  blake2b_256(builtin.serialise_data(utxo_ref))
}

/// Calculate creation fee in floor integer arithmetic, guarding `0 <= fee_bps <= max_fee_bps`.
pub fn calc_fee(total: Int, fee_bps: Int) -> Int {
  expect fee_bps >= 0 && fee_bps <= max_fee_bps
  expect total >= 0
  total * fee_bps / bps_denominator
}

/// Verify a stream UTxO carries ONLY ADA, declared `VestedAsset`s, and the single
/// authentic Beacon NFT `(beacon_policy, beacon_name)`. Blocks foreign dust tokens.
pub fn is_clean_stream_value(
  value: Assets,
  declared_assets: List<VestedAsset>,
  beacon_policy: PolicyId,
  beacon_name: AssetName,
) -> Bool {
  list.all(
    assets.flatten(value),
    fn(entry) {
      let (policy, name, qty) = entry
      policy == assets.ada_policy_id || (
        policy == beacon_policy && name == beacon_name && qty == 1
      ) || list.any(
        declared_assets,
        fn(asset) { asset.policy == policy && asset.name == name },
      )
    },
  )
}

/// Verify `value` holds at least `min_qty` for every `(policy, name, min_qty)` entry.
pub fn has_stream_assets(
  value: Assets,
  required: List<(PolicyId, AssetName, Int)>,
) -> Bool {
  list.all(
    required,
    fn(req) {
      let (policy, name, min_qty) = req
      min_qty <= 0 || assets.quantity_of(value, policy, name) >= min_qty
    },
  )
}

/// True when any required entry demands a strictly positive quantity.
fn has_positive_requirement(
  required: List<(PolicyId, AssetName, Int)>,
) -> Bool {
  list.any(
    required,
    fn(req) {
      let (_, _, min_qty) = req
      min_qty > 0
    },
  )
}

/// Verify at least one output pays `required` assets to `target` address, tagged
/// with `InlineDatum(tag)` (anti-double-satisfaction) and no reference script.
pub fn has_tagged_payout_to_address(
  outputs: List<Output>,
  target: Address,
  tag: Data,
  required: List<(PolicyId, AssetName, Int)>,
) -> Bool {
  if !has_positive_requirement(required) {
    True
  } else {
    list.any(
      outputs,
      fn(output) {
        output.address == target && output.datum == InlineDatum(tag) && output.reference_script == None && has_stream_assets(
          output.value,
          required,
        )
      },
    )
  }
}

/// Verify at least one output pays `required` assets to `target` payment credential,
/// tagged with `InlineDatum(tag)` (anti-double-satisfaction) and no reference script.
pub fn has_tagged_payout_to_credential(
  outputs: List<Output>,
  target: Credential,
  tag: Data,
  required: List<(PolicyId, AssetName, Int)>,
) -> Bool {
  if !has_positive_requirement(required) {
    True
  } else {
    list.any(
      outputs,
      fn(output) {
        output.address.payment_credential == target && output.datum == InlineDatum(
          tag,
        ) && output.reference_script == None && has_stream_assets(
          output.value,
          required,
        )
      },
    )
  }
}

/// Verify at least one output pays `required` assets to `target` payment credential
/// without constraining its datum (composable with `smart_wallet` `Deposit` outputs).
pub fn has_payout_to_credential(
  outputs: List<Output>,
  target: Credential,
  required: List<(PolicyId, AssetName, Int)>,
) -> Bool {
  if !has_positive_requirement(required) {
    True
  } else {
    list.any(
      outputs,
      fn(output) {
        output.address.payment_credential == target && output.reference_script == None && has_stream_assets(
          output.value,
          required,
        )
      },
    )
  }
}

/// Extract the smallest integer timestamp included in `range` (respecting inclusivity).
pub fn finite_lower_bound(range: Interval) -> Int {
  expect IntervalBound { bound_type: Finite(low), is_inclusive } =
    range.lower_bound
  if is_inclusive {
    low
  } else {
    low + 1
  }
}

/// Extract the largest integer timestamp included in `range` (respecting inclusivity).
pub fn finite_upper_bound(range: Interval) -> Int {
  expect IntervalBound { bound_type: Finite(hi), is_inclusive } =
    range.upper_bound
  if is_inclusive {
    hi
  } else {
    hi - 1
  }
}

/// Compute `(due_to_beneficiary, refund_to_locker)` for a single asset during
/// `RevokeAndSettle`, accounting for any prior partial claims.
pub fn compute_revoke_split(
  total: Int,
  current_locked: Int,
  start_time: Int,
  end_time: Int,
  t_high: Int,
) -> (Int, Int) {
  let accrued = vested_quantity(total, start_time, end_time, t_high)
  let paid_so_far = if total > current_locked {
    total - current_locked
  } else {
    0
  }
  let raw_due = if accrued > paid_so_far {
    accrued - paid_so_far
  } else {
    0
  }
  let due_to_beneficiary = if raw_due > current_locked {
    current_locked
  } else {
    raw_due
  }
  let refund_to_locker = current_locked - due_to_beneficiary
  (due_to_beneficiary, refund_to_locker)
}
