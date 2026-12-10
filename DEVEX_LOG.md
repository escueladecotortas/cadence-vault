# CadenceVault Developer Experience (DevEx) Log

This log records factual tooling observations, setup friction, workarounds, and actionable upstream improvement proposals encountered while building CadenceVault with `cardano-init`, Aiken, `contracts-library`, MeshJS v2, and Yaci DevKit.

---

## 1. Environment Baseline

| Tool / Package | Version | Notes |
|---|---|---|
| OS / Shell | Ubuntu on WSL2 (Windows x64 host) | Required for Yaci DevKit and `devnet/scripts/devnet-test.sh` |
| `cardano-init` | `v0.6.1` | Scaffolded with `--contracts-library` |
| Aiken compiler | `v1.1.24` (Plutus V3) | Configured in `on-chain/aiken.toml` |
| `aiken-lang/stdlib` | `v4.0.0` | On-chain dependency |
| `input-output-hk/contracts-library-aiken` | `v0.1.0` | Pinned in `on-chain/aiken.toml` |
| `@contracts-library/meshjs` | `0.2.0` | Pinned in `off-chain/package.json` |
| `@meshsdk/core` / `@meshsdk/core-cst` | `2.0.1` | Pinned in `off-chain/package.json` |
| `@bloxbean/yaci-devkit` | `0.12.x` | Installed manually post-scaffold |

---

## 2. Recorded Frictions & Concrete Improvements

| # | Phase / Date | Component | Friction / Observation | Time Impact | Workaround Applied | Concrete Upstream Improvement |
|---|---|---|---|---|---|---|
| **DX-1** | Phase 1 (Bootstrap) | `cardano-init` + `devnet/` | On Windows x64, `cardano-init` `v0.6.1` installs and runs natively, but `devnet/scripts/devnet-test.sh` requires a POSIX shell (`sh` / `setsid` / `ps`) and Yaci DevKit only supports Linux x64 and macOS arm64. Additionally, `yaci-devkit@0.12` is not auto-installed during scaffolding and causes `just test` to silently skip integration tests unless manually installed or `CARDANO_INIT_REQUIRE_DEVNET=1` is set. | ~20–30 min | Moved development workspace into Ubuntu WSL2 (Bash) and manually installed `yaci-devkit` (`0.12`) globally before running `just test`. | Add a platform preflight warning in `cardano-init` on native Windows when the `devnet` component is selected (recommending WSL2), and offer an optional post-scaffold prompt or doctor command (`just doctor`) that checks `aiken`, `node`, and `yaci-devkit` availability explicitly. |
| **DX-2** | Phase 1 (Bootstrap) | `cardano-init` (`--contracts-library`) | The `--contracts-library` template generates `CARDANO_NETWORK=preview` by default in root `.env`, whereas CadenceVault's target public testnet deployment (and common testnet stablecoin faucets) targets `preprod`. | ~5 min | Documented the network target early; will switch `CARDANO_NETWORK=preprod` with a matching Preprod provider key before public testnet deployment. | Support a `--network <preview\|preprod\|mainnet>` flag in `cardano-init` (defaulting to `preprod` or prompting interactively) so generated `.env` and docs align with the user's target testnet from day one. |
| **DX-3** | Phase 1 (Git Hygiene) | `cardano-init` `.gitignore` | Running `just test` generates `devnet/.yaci-devnet.log`, `devnet/logs/`, and `devnet/yaci-cli.history`, none of which were ignored in the generated `.gitignore`. The default `.gitignore` also lacked glob patterns for Cardano key material (`*.skey`, `*.vkey`, `*.seed`, `*.pem`, `*.key`). | ~5 min | Hardened root `.gitignore` to ignore `.env`, `.env.local` (preserving `!.env.example`), `.yaci-devnet.log`, and key/seed file extensions before creating any test keys. | Include `.yaci-devnet.log`, `devnet/logs/`, `devnet/yaci-cli.history`, and standard Cardano key patterns (`*.skey`, `*.vkey`, `*.seed`) in the `cardano-init` default `.gitignore` template. |
| **DX-4** | Phase 1 (Architecture) | `contracts-library` (`settings_typed`) | `contracts_library/settings/typed.ak` enforces `Constr(0, [_field])` (strictly a single-field constructor) on `SettingsDatum.current`. Multi-field protocol settings cannot be stored flat in `current` without failing `settings_typed`'s `validate_datum`. | ~10 min (prevented rework via early source audit) | Wrapped multi-field `CadenceParams { paused, protocol_fee_bps, fee_treasury }` inside a single-field `CadenceSettingsWrapper { params: CadenceParams }` record. | Document the `Constr(0, [_])` single-field wrapper pattern prominently in `@contracts-library/meshjs` README and `settingsTypedScript` JSDoc with a multi-field TypeScript + Aiken example. |
| **DX-5** | Phase 2 (On-Chain) | `contracts-library-aiken` (`v0.1.0`) | Multiple sub-packages in `contracts-library-aiken` expose a module named `types.ak` (`vesting/types`, `settings/types`, `smart_wallet/types`). Importing more than one (or alongside a local `cadence_vault/types`) triggers Aiken's `aiken::check::duplicate::import` error unless explicitly aliased (`as vesting_types`, etc.). | ~2 min | Aliased each `contracts_library/*/types` import (`as vesting_types`, `as settings_types`, `as smart_wallet_types`). | Document the `as <module>_types` convention in `contracts-library-aiken` composition examples when combining `settings`, `vesting`, and `smart_wallet` in a single validator. |
| **DX-6** | Phase 3 (Off-Chain E2E) | `@contracts-library/meshjs` (`launchParts`) | `launchParts` defaults `minUtxoLovelace` to `1_500_000n`, which fails with `TxBuildError: output "settings": the output holds 1500000 lovelace, less than the 1512810 it needs` when `SettingsDatum.current` holds a multi-field record containing a 29-byte `Address` (`CadenceSettingsWrapper`). | ~8 min | Passed `minUtxoLovelace: 2_000_000n` explicitly to `launchParts` in `launchCadenceSettings` and `launchWalletConfigSettings`, and raised `DEFAULT_PAYOUT_MIN_LOVELACE` to `2_000_000n` for datum-tagged outputs. | Raise `DEFAULT_MIN_UTXO_LOVELACE` in `@contracts-library/meshjs` `launchParts` (or compute dynamically via `getOutputMinLovelace` from `@meshsdk/core`) so larger typed settings datums succeed out of the box. |
| **DX-7** | Phase 3 (Off-Chain) | `@contracts-library/meshjs` (`smart_wallet` + `settings`) | `SmartWallet` reads `WalletConfig { members, threshold }` (2 fields) from a `Settings` reference input, which is incompatible with `settingsTypedScript` (strictly 1-field `Constr(0, [_])`) and requires untyped `settingsScript`. | ~5 min (caught via source audit) | Added dedicated `launchWalletConfigSettings` using `settingsScript` while keeping `launchCadenceSettings` on `settingsTypedScript`. | Clarify in `smart_wallet` docs that `WalletConfig` requires `settingsScript` rather than `settingsTypedScript`. |
| **DX-8** | Phase 3 (Devnet E2E) | Yaci DevKit faucet + Vitest | Vitest runs multiple `*.integration.test.ts` files in parallel by default (`fileParallelism: true`), causing simultaneous `provider.addressTopup` calls to collide on Yaci DevKit's single-UTxO faucet with HTTP 500 `All inputs are spent`. | ~8 min | Added `topupWithRetry` with 2.5s backoff in `payroll.integration.test.ts` so parallel devnet suites self-recover cleanly. | Serialize or queue faucet top-up requests inside Yaci DevKit's admin API (or ship `fileParallelism: false` for integration suites in `cardano-init`). |
| **DX-9** | Phase 4 (Cleanup) | `cardano-init` GiftCard boilerplate | The scaffolded `contract.integration.test.ts` waits 2 × `PROPOSE_TTL_MS` (6 minutes) on pause/unpause, dominating `just test` runtime (`7m37s`). Removing the GiftCard boilerplate and extracting shared blueprint helpers into `blueprint.ts` dropped full E2E `just test` (Aiken + Vitest + Yaci DevKit) to **`1m25.7s`** (-81%). | Saved ~6m11s per run | Removed `giftcard.ak` and `contract*.ts`, added `just test-fast` for sub-15s local iterations while keeping full Yaci DevKit E2E in `just test`. | Provide a `cardano-init` `--minimal` or shorter devnet `PROPOSE_TTL_MS` option so scaffolded integration tests finish in under 2 minutes. |

---

## 3. Sprint Log Template (Ongoing)

Use the table below to append real-time DevEx observations, build/test timings, and workarounds during Phases 2–5.

| # | Phase / Date | Component | Friction / Observation | Time Impact | Workaround Applied | Concrete Upstream Improvement |
|---|---|---|---|---|---|---|
| DX-5 | _TBD_ | _on-chain / off-chain / devnet / ui_ | _Describe exact error, CLI behavior, or doc gap_ | _e.g., 15 min_ | _Exact command or code workaround_ | _Actionable fix for upstream tool/lib_ |

### Build & Test Timing Tracker

| Milestone | Command | Wall Time | Result | Notes |
|---|---|---|---|---|
| Phase 1 Baseline | `just build` | 13s | PASS (0 errors, 0 warnings) | Pre-validator baseline after spec & `.gitignore` hardening; 4 validators bundled |
| Phase 2 On-Chain | `cd on-chain && aiken check` | 13s | PASS (25/25 tests, 0 errors, 0 warnings) | 7 `giftcard` + 18 `revocable_payroll` tests (6 happy/composability + 12 negative `fail`) |
| Phase 3 Off-Chain | `just -f off-chain/Justfile test` | 2.0s | PASS (20/20 unit tests, 2 integration skipped) | `payroll.test.ts` (11), `settings.test.ts` (6), `contract.test.ts` (3) |
| Phase 4 Integration (pre-cleanup) | `just build && just test` | 7m37s | PASS (Aiken 25/25, Vitest 22/22 on Yaci DevKit) | `payroll.integration.test.ts` in 22.9s; `contract.integration.test.ts` in 375.5s |
| Phase 4 Integration (post-cleanup) | `time just test` | 1m25.7s | PASS (Aiken 18/18, Vitest 18/18 on Yaci DevKit) | **-81% wall time** after removing GiftCard boilerplate (`payroll.integration.test.ts` in 20.4s) |
