//// CadenceVault on-chain data types and protocol constants.

use cardano/address.{Address, Credential}
use cardano/assets.{AssetName}
use cardano/transaction.{OutputReference}
use contracts_library/vesting/types.{VestedAsset}

/// Hard on-chain protocol fee ceiling (5.00% = 500 bps).
pub const max_fee_bps: Int = 500

/// Basis-point denominator (100% = 10_000 bps).
pub const bps_denominator: Int = 10_000

/// Maximum validity window allowed on `RevokeAndSettle` (15 minutes in ms).
pub const max_revoke_window_ms: Int = 900_000

/// Protocol-wide parameters managed via `contracts-library` `settings_typed`.
pub type CadenceParams {
  paused: Bool,
  protocol_fee_bps: Int,
  fee_treasury: Address,
}

/// Single-field wrapper encoding as `Constr(0, [CadenceParams])`, satisfying
/// `contracts_library/settings/typed.validate_datum`.
pub type CadenceSettingsWrapper {
  params: CadenceParams,
}

/// Immutable per-stream datum locked with the unique Beacon NFT.
/// `fee_bps` and `fee_treasury` are snapshotted at creation (anti-honeylock).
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

/// Actions for the `revocable_payroll` minting policy handler.
pub type StreamMintRedeemer {
  MintStream { utxo_ref: OutputReference, out_ix: Int }
  BurnStream
}

/// Actions for the `revocable_payroll` spending validator handler.
pub type StreamSpendRedeemer {
  Claim
  RevokeAndSettle
  CancelPostRecovery
}
