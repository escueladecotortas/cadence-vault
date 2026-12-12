import { cst, resolveTxHash } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { bundledBlueprint, findValidator } from "../blueprint.js";
import {
  assembleSignedTx,
  calcProgressPct,
  decodeCip30Address,
  formatChainError,
} from "./tx-service.js";

const TEST_ADDR = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";
const TEST_TX_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

describe("CIP-30 witness assembly and address decoding (tx-service)", () => {
  it("decodes CIP-30 hex addresses to bech32 and passes through bech32", () => {
    const hex = cst.Address.fromBech32(TEST_ADDR).toBytes();
    expect(decodeCip30Address(hex)).toBe(TEST_ADDR);
    expect(decodeCip30Address(TEST_ADDR)).toBe(TEST_ADDR);
  });

  it("assembles a CIP-30 VKey witnessSet onto a Plutus V3 tx while preserving scripts, redeemers, datums, and txHash", () => {
    // 1. Construct a realistic Plutus V3 unsigned transaction carrying a real compiled script, redeemer, and datum.
    const txInput = new cst.TransactionInput(cst.TransactionId(TEST_TX_ID), 0n);
    const txOutput = new cst.TransactionOutput(
      cst.Address.fromBech32(TEST_ADDR),
      new cst.Value(2_000_000n),
    );
    const body = new cst.TransactionBody(
      cst.CborSet.fromCore([txInput.toCore()], cst.TransactionInput.fromCore),
      [txOutput],
      200_000n,
    );

    const witnessSet = new cst.TransactionWitnessSet();
    const compiledHex = findValidator(bundledBlueprint!, "revocable_payroll.mint");
    const plutusScript = cst.PlutusV3Script.fromCbor(cst.HexBlob(compiledHex));
    witnessSet.setPlutusV3Scripts(
      cst.CborSet.fromCore([plutusScript.toCore()], cst.PlutusV3Script.fromCore),
    );
    const redeemer = new cst.Redeemer(
      cst.RedeemerTag.Spend,
      0n,
      cst.PlutusData.newInteger(0n),
      new cst.ExUnits(100_000n, 1_000_000n),
    );
    witnessSet.setRedeemers(cst.Redeemers.fromCore([redeemer.toCore()]));
    witnessSet.setPlutusData(
      cst.CborSet.fromCore(
        [cst.PlutusData.newInteger(42n).toCore()],
        cst.PlutusData.fromCore,
      ),
    );

    const unsignedTx = new cst.Transaction(body, witnessSet);
    const unsignedHex = unsignedTx.toCbor();
    const originalHash = resolveTxHash(unsignedHex);

    // 2. Sign the transaction body hash with an ephemeral Ed25519 key (simulating CIP-30 signTx(..., true)).
    const privKey = cst.Ed25519PrivateKey.fromNormalBytes(
      new Uint8Array(32).fill(7),
    );
    const pubKeyHex = privKey.toPublic().hex();
    const sigHex = privKey.sign(cst.HexBlob(originalHash)).hex();
    const cip30WitnessSet = new cst.TransactionWitnessSet();
    cip30WitnessSet.setVkeys(
      cst.CborSet.fromCore(
        [[pubKeyHex, sigHex]],
        cst.VkeyWitness.fromCore,
      ),
    );
    const witnessSetHex = cip30WitnessSet.toCbor();

    // 3. Assemble and verify CBOR integrity, identical txHash, preserved Plutus witnesses, and attached VKey.
    const signedHex = assembleSignedTx(unsignedHex, witnessSetHex);
    expect(resolveTxHash(signedHex)).toBe(originalHash);

    const parsed = cst.Transaction.fromCbor(cst.TxCBOR(signedHex));
    const parsedWit = parsed.witnessSet();
    expect(parsedWit.vkeys()?.values().length).toBe(1);
    expect(parsedWit.vkeys()?.values()[0]?.vkey()).toBe(pubKeyHex);
    expect(parsedWit.plutusV3Scripts()?.values().length).toBe(1);
    expect(parsedWit.redeemers()?.values().length).toBe(1);
    expect(parsedWit.plutusData()?.values().length).toBe(1);
  });

  it("rejects empty CIP-30 witness sets", () => {
    const emptyWit = new cst.TransactionWitnessSet().toCbor();
    expect(() => assembleSignedTx("84a0a0f5f6", emptyWit)).toThrow(/no verification key witnesses/);
  });
});

describe("formatChainError human-readable error parser", () => {
  it("maps BadInputsUTxO / TranslationLogicMissingInput to a concise syncing message without leaking JSON or keys", () => {
    const noisy = new Error(
      '{"status":400,"headers":{"cf-ray":"12345"},"data":{"message":"ApplyTxError (BadInputsUTxO) at https://dmtr_secret_999.cardano-preprod.blockfrost-m1.dmtr.host/api/v0"}}',
    );
    const out = formatChainError(noisy, ["dmtr_secret_999"]);
    expect(out).toBe(
      "Your wallet UTxOs are still syncing after the previous transaction. Wait ~20–30 seconds, refresh, and try again.",
    );
    expect(out).not.toContain("dmtr_secret_999");
    expect(out).not.toContain("cf-ray");
  });

  it("maps NoCollateralInputs and InsufficientCollateral to a concise Lace collateral message", () => {
    expect(formatChainError(new Error("ShelleyTxValidationError: NoCollateralInputs"))).toBe(
      "Collateral UTxO is missing or still syncing in your wallet. Enable collateral (5 tADA) in Lace Settings and wait ~20 seconds before retrying.",
    );
    expect(formatChainError("InsufficientCollateral")).toContain("Enable collateral (5 tADA)");
  });

  it("maps validity expiry, CIP-30 cancellation, and truncates + redacts unknown errors", () => {
    expect(formatChainError(new Error("OutsideValidityIntervalUTxO"))).toContain(
      "Transaction validity window expired",
    );
    expect(formatChainError({ code: 2, info: "User declined to sign the transaction." })).toBe(
      "Transaction signature was cancelled in wallet.",
    );
    const longErr = new Error(
      `Failed calling https://dmtr_key_abc123.cardano-preprod.blockfrost-m1.dmtr.host/api/v0: ${"x".repeat(300)}`,
    );
    const sanitized = formatChainError(longErr, ["dmtr_key_abc123"]);
    expect(sanitized.length).toBeLessThanOrEqual(240);
    expect(sanitized).not.toContain("dmtr_key_abc123");
    expect(sanitized).toContain("https://***.cardano-preprod");
  });

  it("unwraps double-escaped Blockfrost/Demeter JSON errors instead of truncating to '{\\\\'", () => {
    const doubleEscaped = new Error(
      '{"status":400,"data":{"message":"{\\"status_code\\":400,\\"error\\":\\"Bad Request\\",\\"message\\":\\"Insufficient ADA for min-UTxO output at script address\\"}"}}',
    );
    const out = formatChainError(doubleEscaped);
    expect(out).toBe("Insufficient ADA for min-UTxO output at script address");
    expect(out).not.toBe("{\\");
    expect(out.length).toBeGreaterThan(10);

    const balanceErr = new Error(
      '{"status":400,"data":{"message":"{\\"status_code\\":400,\\"error\\":\\"Bad Request\\",\\"message\\":\\"transaction submit error ShelleyTxValidationError: ValueNotConservedUTxO\\"}"}}',
    );
    expect(formatChainError(balanceErr)).toContain("inputs and outputs do not balance");
  });

  it("unwraps double-escaped stale UTxO (BadInputsUTxO) errors without leaking keys", () => {
    const staleUtxo = new Error(
      '{"status":400,"data":{"message":"{\\"status_code\\":400,\\"error\\":\\"Bad Request\\",\\"message\\":\\"ApplyTxError [UtxowFailure (UtxoFailure (BadInputsUTxO))] via https://dmtr_secret_777.cardano-preprod.blockfrost-m1.dmtr.host/api/v0\\"}"}}',
    );
    const out = formatChainError(staleUtxo, ["dmtr_secret_777"]);
    expect(out).toBe(
      "Your wallet UTxOs are still syncing after the previous transaction. Wait ~20–30 seconds, refresh, and try again.",
    );
    expect(out).not.toContain("dmtr_secret_777");
    expect(out).not.toBe("{\\");
  });

  it("computes stream progress percentage without 2-decimal BigInt truncation", () => {
    const pct = calcProgressPct(29_120n, 20_000_000n);
    expect(pct).toBeCloseTo(0.1456, 4);
    expect(pct.toFixed(3)).toBe("0.146");
    expect(calcProgressPct(0n, 20_000_000n)).toBe(0);
    expect(calcProgressPct(20_000_000n, 20_000_000n)).toBe(100);
  });
});
