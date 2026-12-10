//// CadenceVault Revocable Payroll multi-validator (Plutus V3).
////
//// Composes `contracts-library-aiken`:
//// - `settings/utils.get_settings_datum` (read ONLY on `MintStream`, never on spend/burn)
//// - `vesting/linear.{vested_quantity, bundle_well_formed}` & `vesting/types.VestedAsset`
//// - `authorization.is_authorized` (supports both `VerificationKey` and `Script` / withdraw-0)

use aiken/collection/dict
use aiken/collection/list
use aiken/interval
use cadence_vault/helpers.{
  calc_fee, compute_revoke_split, finite_lower_bound, finite_upper_bound,
  has_payout_to_credential, has_stream_assets, has_tagged_payout_to_address,
  has_tagged_payout_to_credential, is_clean_stream_value, stream_id_from_ref,
}
use cadence_vault/types.{
  BurnStream, CadenceParams, CadenceSettingsWrapper, CancelPostRecovery, Claim,
  MintStream, RevokeAndSettle, StreamDatum, StreamMintRedeemer,
  StreamSpendRedeemer, max_fee_bps, max_revoke_window_ms,
}
use cardano/address.{Script, VerificationKey, from_script, from_verification_key}
use cardano/assets.{AssetName, PolicyId, add, from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/authorization
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/settings/utils.{get_settings_datum}
use contracts_library/smart_wallet/types.{WalletDatum} as smart_wallet_types
use contracts_library/vesting/linear.{bundle_well_formed, vested_quantity}
use contracts_library/vesting/types.{VestedAsset} as vesting_types

validator revocable_payroll(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  mint(redeemer: StreamMintRedeemer, own_policy: PolicyId, tx: Transaction) {
    when redeemer is {
      MintStream { utxo_ref, out_ix } -> {
        // 1. One-shot seed UTxO consumption and deterministic Beacon NFT name.
        expect Some(_) = transaction.find_input(tx.inputs, utxo_ref)
        let expected_name = stream_id_from_ref(utxo_ref)

        // 2. Strictly mint +1 of the expected Beacon NFT and nothing else under own_policy.
        expect [Pair(minted_name, 1)] =
          tx.mint
            |> assets.tokens(own_policy)
            |> dict.to_pairs()
        expect minted_name == expected_name

        // 3. Read timelocked Settings reference input (only consulted at creation).
        let settings_datum =
          get_settings_datum(tx, settings_policy, settings_token_name)
        expect CadenceSettingsWrapper { params } = settings_datum.current
        expect !params.paused
        expect
          params.protocol_fee_bps >= 0 && params.protocol_fee_bps <= max_fee_bps

        // 4. Validate the newly created stream UTxO at `out_ix`.
        expect Some(stream_out) = list.at(tx.outputs, out_ix)
        expect stream_out.address.payment_credential == Script(own_policy)
        expect stream_out.reference_script == None
        expect InlineDatum(raw_datum) = stream_out.datum
        expect datum: StreamDatum = raw_datum

        // 5. Validate datum integrity, schedule ordering, sorted non-empty bundle, and snapshots.
        expect datum.stream_id == expected_name
        expect datum.start_time < datum.end_time
        expect datum.end_time < datum.recovery_time
        expect !list.is_empty(datum.assets)
        expect bundle_well_formed(datum.assets)
        expect
          list.all(
            datum.assets,
            fn(a) { a.total > 0 && a.policy != own_policy },
          )
        expect datum.fee_bps == params.protocol_fee_bps
        expect datum.fee_treasury == params.fee_treasury

        // 6. Validate Beacon NFT, full initial funding, and zero foreign dust tokens.
        expect
          assets.quantity_of(stream_out.value, own_policy, expected_name) == 1
        expect
          is_clean_stream_value(
            stream_out.value,
            datum.assets,
            own_policy,
            expected_name,
          )
        expect
          list.all(
            datum.assets,
            fn(a) {
              assets.quantity_of(stream_out.value, a.policy, a.name) >= a.total
            },
          )

        // 7. If protocol fee > 0, enforce tagged fee output to treasury (anti-double-satisfaction).
        if params.protocol_fee_bps > 0 {
          let fee_reqs =
            list.map(
              datum.assets,
              fn(a) {
                (a.policy, a.name, calc_fee(a.total, params.protocol_fee_bps))
              },
            )
          let tag: Data = utxo_ref
          has_tagged_payout_to_address(
            tx.outputs,
            params.fee_treasury,
            tag,
            fee_reqs,
          )
        } else {
          True
        }
      }

      BurnStream -> {
        // Never reads Settings (anti-honeylock). Every token under own_policy must be burned.
        let policy_tokens =
          tx.mint
            |> assets.tokens(own_policy)
            |> dict.to_pairs()
        !list.is_empty(policy_tokens) && list.all(
          policy_tokens,
          fn(Pair(_, qty)) { qty < 0 },
        )
      }
    }
  }

  spend(
    datum_opt: Option<StreamDatum>,
    redeemer: StreamSpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    // Never reads Settings in any spend branch (guaranteed non-custodial liveness).
    expect Some(datum) = datum_opt
    expect Some(own_input) = transaction.find_input(tx.inputs, own_ref)
    expect InlineDatum(_) = own_input.output.datum
    expect Script(own_policy) = own_input.output.address.payment_credential

    // Strict UTxO authentication via unique Beacon NFT.
    expect
      assets.quantity_of(own_input.output.value, own_policy, datum.stream_id) == 1

    // Defensive schedule and bundle invariants.
    expect datum.start_time < datum.end_time
    expect datum.end_time < datum.recovery_time
    expect !list.is_empty(datum.assets)
    expect bundle_well_formed(datum.assets)

    when redeemer is {
      Claim -> {
        expect
          authorization.is_authorized(
            datum.beneficiary,
            tx.extra_signatories,
            tx.withdrawals,
          )
        let now = finite_lower_bound(tx.validity_range)
        let rem_reqs =
          list.map(
            datum.assets,
            fn(a) {
              let vested =
                vested_quantity(a.total, datum.start_time, datum.end_time, now)
              (a.policy, a.name, a.total - vested)
            },
          )
        let all_vested =
          list.all(
            rem_reqs,
            fn(req) {
              let (_, _, rem) = req
              rem == 0
            },
          )

        if all_vested {
          // Full claim: burn the stream's Beacon NFT.
          assets.quantity_of(tx.mint, own_policy, datum.stream_id) == -1
        } else {
          // Partial claim: preserve Beacon NFT in a unique clean 1-to-1 continuation.
          expect assets.quantity_of(tx.mint, own_policy, datum.stream_id) == 0
          expect [cont_output] =
            list.filter(
              tx.outputs,
              fn(o) {
                assets.quantity_of(o.value, own_policy, datum.stream_id) == 1
              },
            )
          and {
            cont_output.address == own_input.output.address,
            cont_output.datum == own_input.output.datum,
            cont_output.reference_script == None,
            is_clean_stream_value(
              cont_output.value,
              datum.assets,
              own_policy,
              datum.stream_id,
            ),
            has_stream_assets(cont_output.value, rem_reqs),
          }
        }
      }

      RevokeAndSettle -> {
        expect datum.revocable
        expect
          authorization.is_authorized(
            datum.locker,
            tx.extra_signatories,
            tx.withdrawals,
          )
        let t_low = finite_lower_bound(tx.validity_range)
        let t_high = finite_upper_bound(tx.validity_range)
        expect t_high >= t_low
        expect t_high - t_low <= max_revoke_window_ms
        expect t_low < datum.end_time

        let splits =
          list.map(
            datum.assets,
            fn(a) {
              let locked =
                assets.quantity_of(own_input.output.value, a.policy, a.name)
              let (due, refund) =
                compute_revoke_split(
                  a.total,
                  locked,
                  datum.start_time,
                  datum.end_time,
                  t_high,
                )
              (a.policy, a.name, due, refund)
            },
          )
        let beneficiary_reqs =
          list.map(
            splits,
            fn(s) {
              let (p, n, due, _) = s
              (p, n, due)
            },
          )
        let locker_reqs =
          list.map(
            splits,
            fn(s) {
              let (p, n, _, refund) = s
              (p, n, refund)
            },
          )
        let tag: Data = own_ref

        and {
          has_tagged_payout_to_credential(
            tx.outputs,
            datum.beneficiary,
            tag,
            beneficiary_reqs,
          ),
          has_payout_to_credential(tx.outputs, datum.locker, locker_reqs),
          assets.quantity_of(tx.mint, own_policy, datum.stream_id) == -1,
        }
      }

      CancelPostRecovery -> {
        expect
          authorization.is_authorized(
            datum.locker,
            tx.extra_signatories,
            tx.withdrawals,
          )
        let t_low = finite_lower_bound(tx.validity_range)
        expect t_low >= datum.recovery_time + 1
        assets.quantity_of(tx.mint, own_policy, datum.stream_id) == -1
      }
    }
  }

  else(_) {
    fail
  }
}

// =============================================================================
// TESTS (18 tests: 6 happy/composability paths + 12 negative security tests)
// =============================================================================

const t_settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

const t_settings_name = "settings"

const t_own_policy =
  #"22222222222222222222222222222222222222222222222222222222"

const t_usdc_policy =
  #"33333333333333333333333333333333333333333333333333333333"

const t_usdc_name = "tUSDCx"

const t_dust_policy =
  #"44444444444444444444444444444444444444444444444444444444"

const t_dust_name = "DUST"

const t_locker_key =
  #"55555555555555555555555555555555555555555555555555555555"

const t_smart_wallet_hash =
  #"66666666666666666666666666666666666666666666666666666666"

const t_beneficiary_key =
  #"77777777777777777777777777777777777777777777777777777777"

const t_treasury_key =
  #"88888888888888888888888888888888888888888888888888888888"

const t_extra_key =
  #"99999999999999999999999999999999999999999999999999999999"

const t_tx_id =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const t_start = 1_000_000

const t_end = 2_000_000

const t_recovery = 3_000_000

const t_ada_total = 100_000_000

const t_usdc_total = 10_000_000

const t_fee_bps = 20

fn t_ref(idx: Int) -> OutputReference {
  OutputReference { transaction_id: t_tx_id, output_index: idx }
}

fn t_assets() -> List<VestedAsset> {
  [
    VestedAsset { policy: "", name: "", total: t_ada_total },
    VestedAsset { policy: t_usdc_policy, name: t_usdc_name, total: t_usdc_total },
  ]
}

fn t_settings_ref(paused: Bool, fee_bps: Int) -> Input {
  let current: Data =
    CadenceSettingsWrapper {
      params: CadenceParams {
        paused,
        protocol_fee_bps: fee_bps,
        fee_treasury: from_verification_key(t_treasury_key),
      },
    }
  Input {
    output_reference: t_ref(99),
    output: Output {
      address: from_script(t_settings_policy),
      value: from_lovelace(2_000_000)
        |> add(t_settings_policy, t_settings_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

fn t_datum(
  seed_ref: OutputReference,
  revocable: Bool,
  use_script_locker: Bool,
) -> StreamDatum {
  StreamDatum {
    stream_id: stream_id_from_ref(seed_ref),
    locker: if use_script_locker {
      Script(t_smart_wallet_hash)
    } else {
      VerificationKey(t_locker_key)
    },
    beneficiary: VerificationKey(t_beneficiary_key),
    assets: t_assets(),
    start_time: t_start,
    end_time: t_end,
    recovery_time: t_recovery,
    revocable,
    fee_bps: t_fee_bps,
    fee_treasury: from_verification_key(t_treasury_key),
  }
}

fn t_stream_value(ada: Int, usdc: Int, stream_id: AssetName) -> assets.Assets {
  from_lovelace(ada)
    |> add(t_usdc_policy, t_usdc_name, usdc)
    |> add(t_own_policy, stream_id, 1)
}

fn t_stream_output(d: StreamDatum, value: assets.Assets) -> Output {
  Output {
    address: from_script(t_own_policy),
    value,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn t_seed_input(ref: OutputReference) -> Input {
  Input {
    output_reference: ref,
    output: Output {
      address: from_verification_key(t_locker_key),
      value: from_lovelace(5_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn t_fee_output(seed_ref: OutputReference, ada_fee: Int, usdc_fee: Int) -> Output {
  let tag: Data = seed_ref
  Output {
    address: from_verification_key(t_treasury_key),
    value: from_lovelace(2_000_000 + ada_fee)
      |> add(t_usdc_policy, t_usdc_name, usdc_fee),
    datum: InlineDatum(tag),
    reference_script: None,
  }
}

fn t_mint_tx(
  seed_ref: OutputReference,
  paused: Bool,
  ada_fee: Int,
  usdc_fee: Int,
  stream_val: assets.Assets,
  mint_val: assets.Assets,
) -> Transaction {
  let d = t_datum(seed_ref, True, False)
  Transaction {
    ..placeholder,
    inputs: [t_seed_input(seed_ref)],
    reference_inputs: [t_settings_ref(paused, t_fee_bps)],
    outputs: [t_stream_output(d, stream_val), t_fee_output(seed_ref, ada_fee, usdc_fee)],
    mint: mint_val,
  }
}

// --------------------------- HAPPY PATHS (6) ---------------------------------

test mint_stream_success() {
  let seed = t_ref(0)
  let sid = stream_id_from_ref(seed)
  // 0.20% of 100_000_000 = 200_000 lovelace; 0.20% of 10_000_000 = 20_000 tUSDCx
  let tx =
    t_mint_tx(
      seed,
      False,
      200_000,
      20_000,
      t_stream_value(t_ada_total, t_usdc_total, sid),
      from_asset(t_own_policy, sid, 1),
    )
  revocable_payroll.mint(
    t_settings_policy,
    t_settings_name,
    MintStream { utxo_ref: seed, out_ix: 0 },
    t_own_policy,
    tx,
  )
}

test claim_partial_success() {
  let seed = t_ref(0)
  let own_ref = t_ref(1)
  let d = t_datum(seed, True, False)
  let in_val = t_stream_value(t_ada_total, t_usdc_total, d.stream_id)
  // Mid-vesting (50%): required remainder = 50_000_000 ADA, 5_000_000 tUSDCx
  let cont_val = t_stream_value(50_000_000, 5_000_000, d.stream_id)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: t_stream_output(d, in_val) }],
      outputs: [t_stream_output(d, cont_val)],
      validity_range: interval.after(1_500_000),
      extra_signatories: [t_beneficiary_key],
    }
  revocable_payroll.spend(
    t_settings_policy,
    t_settings_name,
    Some(d),
    Claim,
    own_ref,
    tx,
  )
}

test claim_full_success() {
  let seed = t_ref(0)
  let own_ref = t_ref(1)
  let d = t_datum(seed, True, False)
  let in_val = t_stream_value(50_000_000, 5_000_000, d.stream_id)
  // Empty reference_inputs proves anti-honeylock liveness without Settings.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: t_stream_output(d, in_val) }],
      reference_inputs: [],
      outputs: [
        Output {
          address: from_verification_key(t_beneficiary_key),
          value: from_lovelace(50_000_000) |> add(t_usdc_policy, t_usdc_name, 5_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: from_asset(t_own_policy, d.stream_id, -1),
      validity_range: interval.after(t_end),
      extra_signatories: [t_beneficiary_key],
    }
  and {
    revocable_payroll.spend(
      t_settings_policy,
      t_settings_name,
      Some(d),
      Claim,
      own_ref,
      tx,
    ),
    revocable_payroll.mint(
      t_settings_policy,
      t_settings_name,
      BurnStream,
      t_own_policy,
      tx,
    ),
  }
}

test revoke_and_settle_after_partial_claim_via_script_locker() {
  let seed = t_ref(0)
  let own_ref = t_ref(2)
  let d = t_datum(seed, True, True)
  // 30% already claimed earlier -> 70% currently locked (70M ADA, 7M tUSDCx).
  let in_val = t_stream_value(70_000_000, 7_000_000, d.stream_id)
  // Revoked at t_high = 1_600_000 (60% accrued):
  // paid_so_far = 30%, due_to_beneficiary = 30% (30M ADA, 3M tUSDCx),
  // refund_to_locker = 40% (40M ADA, 4M tUSDCx).
  let tag: Data = own_ref
  let wallet_datum: Data = WalletDatum { spenders: [], depositors: [] }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: t_stream_output(d, in_val) }],
      reference_inputs: [],
      outputs: [
        Output {
          address: from_verification_key(t_beneficiary_key),
          value: from_lovelace(30_000_000) |> add(t_usdc_policy, t_usdc_name, 3_000_000),
          datum: InlineDatum(tag),
          reference_script: None,
        },
        Output {
          address: from_script(t_smart_wallet_hash),
          value: from_lovelace(40_000_000) |> add(t_usdc_policy, t_usdc_name, 4_000_000),
          datum: InlineDatum(wallet_datum),
          reference_script: None,
        },
      ],
      mint: from_asset(t_own_policy, d.stream_id, -1),
      withdrawals: [Pair(Script(t_smart_wallet_hash), 0)],
      validity_range: interval.between(1_550_000, 1_600_000),
    }
  and {
    revocable_payroll.spend(
      t_settings_policy,
      t_settings_name,
      Some(d),
      RevokeAndSettle,
      own_ref,
      tx,
    ),
    revocable_payroll.mint(
      t_settings_policy,
      t_settings_name,
      BurnStream,
      t_own_policy,
      tx,
    ),
  }
}

test cancel_post_recovery_success() {
  let seed = t_ref(0)
  let own_ref = t_ref(3)
  let d = t_datum(seed, False, False)
  let in_val = t_stream_value(t_ada_total, t_usdc_total, d.stream_id)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: t_stream_output(d, in_val) }],
      mint: from_asset(t_own_policy, d.stream_id, -1),
      validity_range: interval.after(t_recovery + 1),
      extra_signatories: [t_locker_key],
    }
  and {
    revocable_payroll.spend(
      t_settings_policy,
      t_settings_name,
      Some(d),
      CancelPostRecovery,
      own_ref,
      tx,
    ),
    revocable_payroll.mint(
      t_settings_policy,
      t_settings_name,
      BurnStream,
      t_own_policy,
      tx,
    ),
  }
}

test composability_extra_inputs_outputs_signatories_pass() {
  let seed = t_ref(0)
  let own_ref = t_ref(1)
  let d = t_datum(seed, True, False)
  let in_val = t_stream_value(t_ada_total, t_usdc_total, d.stream_id)
  let cont_val = t_stream_value(50_000_000, 5_000_000, d.stream_id)
  let extra_in = t_seed_input(t_ref(77))
  let extra_out =
    Output {
      address: from_verification_key(t_extra_key),
      value: from_lovelace(3_000_000),
      datum: NoDatum,
      reference_script: None,
    }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        extra_in,
        Input { output_reference: own_ref, output: t_stream_output(d, in_val) },
      ],
      outputs: [extra_out, t_stream_output(d, cont_val), extra_out],
      validity_range: interval.after(1_500_000),
      extra_signatories: [t_extra_key, t_beneficiary_key, t_locker_key],
    }
  revocable_payroll.spend(
    t_settings_policy,
    t_settings_name,
    Some(d),
    Claim,
    own_ref,
    tx,
  )
}

// --------------------------- NEGATIVE TESTS (12) -----------------------------

test fail_mint_when_settings_paused() fail {
  let seed = t_ref(0)
  let sid = stream_id_from_ref(seed)
  let tx =
    t_mint_tx(
      seed,
      True,
      200_000,
      20_000,
      t_stream_value(t_ada_total, t_usdc_total, sid),
      from_asset(t_own_policy, sid, 1),
    )
  revocable_payroll.mint(
    t_settings_policy,
    t_settings_name,
    MintStream { utxo_ref: seed, out_ix: 0 },
    t_own_policy,
    tx,
  )
}

test fail_mint_with_underpaid_fee() fail {
  let seed = t_ref(0)
  let sid = stream_id_from_ref(seed)
  // tUSDCx fee is 20_000, underpaid by 1 (19_999).
  let tx =
    t_mint_tx(
      seed,
      False,
      200_000,
      19_999,
      t_stream_value(t_ada_total, t_usdc_total, sid),
      from_asset(t_own_policy, sid, 1),
    )
  revocable_payroll.mint(
    t_settings_policy,
    t_settings_name,
    MintStream { utxo_ref: seed, out_ix: 0 },
    t_own_policy,
    tx,
  )
}

test fail_mint_with_extra_token_name() fail {
  let seed = t_ref(0)
  let sid = stream_id_from_ref(seed)
  let rogue_mint =
    from_asset(t_own_policy, sid, 1) |> add(t_own_policy, "ROGUE", 1)
  let tx =
    t_mint_tx(
      seed,
      False,
      200_000,
      20_000,
      t_stream_value(t_ada_total, t_usdc_total, sid),
      rogue_mint,
    )
  revocable_payroll.mint(
    t_settings_policy,
    t_settings_name,
    MintStream { utxo_ref: seed, out_ix: 0 },
    t_own_policy,
    tx,
  )
}

test fail_mint_with_foreign_dust_token() fail {
  let seed = t_ref(0)
  let sid = stream_id_from_ref(seed)
  let dirty_val =
    t_stream_value(t_ada_total, t_usdc_total, sid)
      |> add(t_dust_policy, t_dust_name, 1)
  let tx =
    t_mint_tx(
      seed,
      False,
      200_000,
      20_000,
      dirty_val,
      from_asset(t_own_policy, sid, 1),
    )
  revocable_payroll.mint(
    t_settings_policy,
    t_settings_name,
    MintStream { utxo_ref: seed, out_ix: 0 },
    t_own_policy,
    tx,
  )
}

test fail_claim_unauthorized() fail {
  let seed = t_ref(0)
  let own_ref = t_ref(1)
  let d = t_datum(seed, True, False)
  let in_val = t_stream_value(t_ada_total, t_usdc_total, d.stream_id)
  let cont_val = t_stream_value(50_000_000, 5_000_000, d.stream_id)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: t_stream_output(d, in_val) }],
      outputs: [t_stream_output(d, cont_val)],
      validity_range: interval.after(1_500_000),
      extra_signatories: [t_locker_key],
    }
  revocable_payroll.spend(
    t_settings_policy,
    t_settings_name,
    Some(d),
    Claim,
    own_ref,
    tx,
  )
}

test fail_claim_over_withdraw_by_one() fail {
  let seed = t_ref(0)
  let own_ref = t_ref(1)
  let d = t_datum(seed, True, False)
  let in_val = t_stream_value(t_ada_total, t_usdc_total, d.stream_id)
  // Required remainder at 50% is 5_000_000 tUSDCx; leaving 4_999_999 must fail.
  let cont_val = t_stream_value(50_000_000, 4_999_999, d.stream_id)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: t_stream_output(d, in_val) }],
      outputs: [t_stream_output(d, cont_val)],
      validity_range: interval.after(1_500_000),
      extra_signatories: [t_beneficiary_key],
    }
  revocable_payroll.spend(
    t_settings_policy,
    t_settings_name,
    Some(d),
    Claim,
    own_ref,
    tx,
  )
}

test fail_claim_datum_tampering() fail {
  let seed = t_ref(0)
  let own_ref = t_ref(1)
  let d = t_datum(seed, True, False)
  let tampered = StreamDatum { ..d, revocable: False }
  let in_val = t_stream_value(t_ada_total, t_usdc_total, d.stream_id)
  let cont_val = t_stream_value(50_000_000, 5_000_000, d.stream_id)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: t_stream_output(d, in_val) }],
      outputs: [t_stream_output(tampered, cont_val)],
      validity_range: interval.after(1_500_000),
      extra_signatories: [t_beneficiary_key],
    }
  revocable_payroll.spend(
    t_settings_policy,
    t_settings_name,
    Some(d),
    Claim,
    own_ref,
    tx,
  )
}

test fail_claim_continuation_with_dust_token() fail {
  let seed = t_ref(0)
  let own_ref = t_ref(1)
  let d = t_datum(seed, True, False)
  let in_val = t_stream_value(t_ada_total, t_usdc_total, d.stream_id)
  let dirty_cont =
    t_stream_value(50_000_000, 5_000_000, d.stream_id)
      |> add(t_dust_policy, t_dust_name, 1)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: t_stream_output(d, in_val) }],
      outputs: [t_stream_output(d, dirty_cont)],
      validity_range: interval.after(1_500_000),
      extra_signatories: [t_beneficiary_key],
    }
  revocable_payroll.spend(
    t_settings_policy,
    t_settings_name,
    Some(d),
    Claim,
    own_ref,
    tx,
  )
}

test fail_revoke_non_revocable_stream() fail {
  let seed = t_ref(0)
  let own_ref = t_ref(2)
  let d = t_datum(seed, False, False)
  let in_val = t_stream_value(t_ada_total, t_usdc_total, d.stream_id)
  let tag: Data = own_ref
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: t_stream_output(d, in_val) }],
      outputs: [
        Output {
          address: from_verification_key(t_beneficiary_key),
          value: from_lovelace(50_000_000) |> add(t_usdc_policy, t_usdc_name, 5_000_000),
          datum: InlineDatum(tag),
          reference_script: None,
        },
        Output {
          address: from_verification_key(t_locker_key),
          value: from_lovelace(50_000_000) |> add(t_usdc_policy, t_usdc_name, 5_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: from_asset(t_own_policy, d.stream_id, -1),
      validity_range: interval.between(1_450_000, 1_500_000),
      extra_signatories: [t_locker_key],
    }
  revocable_payroll.spend(
    t_settings_policy,
    t_settings_name,
    Some(d),
    RevokeAndSettle,
    own_ref,
    tx,
  )
}

test fail_revoke_underpay_beneficiary_by_one() fail {
  let seed = t_ref(0)
  let own_ref = t_ref(2)
  let d = t_datum(seed, True, False)
  let in_val = t_stream_value(t_ada_total, t_usdc_total, d.stream_id)
  let tag: Data = own_ref
  // At t_high = 1_500_000 (50%), due is 50M ADA & 5M tUSDCx; pay 4_999_999 tUSDCx.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: t_stream_output(d, in_val) }],
      outputs: [
        Output {
          address: from_verification_key(t_beneficiary_key),
          value: from_lovelace(50_000_000) |> add(t_usdc_policy, t_usdc_name, 4_999_999),
          datum: InlineDatum(tag),
          reference_script: None,
        },
        Output {
          address: from_verification_key(t_locker_key),
          value: from_lovelace(50_000_000) |> add(t_usdc_policy, t_usdc_name, 5_000_001),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: from_asset(t_own_policy, d.stream_id, -1),
      validity_range: interval.between(1_450_000, 1_500_000),
      extra_signatories: [t_locker_key],
    }
  revocable_payroll.spend(
    t_settings_policy,
    t_settings_name,
    Some(d),
    RevokeAndSettle,
    own_ref,
    tx,
  )
}

test fail_revoke_double_satisfaction_wrong_tag() fail {
  let seed = t_ref(0)
  let own_ref = t_ref(2)
  let wrong_tag: Data = t_ref(999)
  let d = t_datum(seed, True, False)
  let in_val = t_stream_value(t_ada_total, t_usdc_total, d.stream_id)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: t_stream_output(d, in_val) }],
      outputs: [
        Output {
          address: from_verification_key(t_beneficiary_key),
          value: from_lovelace(50_000_000) |> add(t_usdc_policy, t_usdc_name, 5_000_000),
          datum: InlineDatum(wrong_tag),
          reference_script: None,
        },
        Output {
          address: from_verification_key(t_locker_key),
          value: from_lovelace(50_000_000) |> add(t_usdc_policy, t_usdc_name, 5_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
      mint: from_asset(t_own_policy, d.stream_id, -1),
      validity_range: interval.between(1_450_000, 1_500_000),
      extra_signatories: [t_locker_key],
    }
  revocable_payroll.spend(
    t_settings_policy,
    t_settings_name,
    Some(d),
    RevokeAndSettle,
    own_ref,
    tx,
  )
}

test fail_cancel_at_exact_recovery_time() fail {
  let seed = t_ref(0)
  let own_ref = t_ref(3)
  let d = t_datum(seed, False, False)
  let in_val = t_stream_value(t_ada_total, t_usdc_total, d.stream_id)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [Input { output_reference: own_ref, output: t_stream_output(d, in_val) }],
      mint: from_asset(t_own_policy, d.stream_id, -1),
      validity_range: interval.after(t_recovery),
      extra_signatories: [t_locker_key],
    }
  revocable_payroll.spend(
    t_settings_policy,
    t_settings_name,
    Some(d),
    CancelPostRecovery,
    own_ref,
    tx,
  )
}
