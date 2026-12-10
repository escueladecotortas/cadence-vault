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
| Phase 3 Off-Chain | `just -f off-chain/Justfile test` | _TBD_ | _TBD_ | MeshJS v2 tx builders + `smart_wallet` / `settings` composition |
| Phase 4 Integration | `just test` | _TBD_ | _TBD_ | Full Yaci DevKit end-to-end lifecycle |
