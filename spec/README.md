# Protocol Specification

This folder holds the human-readable **specification** and **threat model** of **CadenceVault**: what the protocol does, the exact on-chain transition rules, and the eUTxO security invariants verified by the test suite.

## Documents

- [`PROTOCOL.md`](PROTOCOL.md): actors, assets, `StreamDatum` / redeemer schemas, linear vesting and revocation split math, state machine, must-accept/must-reject rules, and invariants `INV-1`–`INV-8`.
- [`THREAT_MODEL.md`](THREAT_MODEL.md): trust model matrix, proof of non-custodial liveness under malicious `Settings` admin (anti-honeylock), mitigation matrix for all 8 classic eUTxO attack vectors, and residual risks.
