import { KoiosProvider, serializeData } from "@meshsdk/core";
import { nftNameFromRef, SETTINGS_TOKEN_NAME } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { bundledBlueprint } from "../blueprint.js";
import {
  applyPayrollParams,
  cadenceSettingsWrapperToData,
  parseCadenceSettingsWrapper,
  parseStreamDatum,
  streamDatumToData,
} from "./encoders.js";
import {
  buildDemeterUrl,
  createCadenceProvider,
  resolveCadenceProviderConfig,
} from "./provider.js";
import {
  calcFee,
  computeRevokeSplit,
  sortVestedAssets,
  type StreamDatumInput,
  vestedQuantity,
} from "./types.js";

const TEST_TREASURY = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";
const TEST_POLICY = "11111111111111111111111111111111111111111111111111111111";
const TEST_USDC_POLICY = "33333333333333333333333333333333333333333333333333333333";
const TEST_USDC_NAME = "745553444378"; // "tUSDCx"
const TEST_WALLET_HASH = "66666666666666666666666666666666666666666666666666666666";
const TEST_BEN_HASH = "77777777777777777777777777777777777777777777777777777777";
const TEST_TX_HASH = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

describe("CadenceVault BigInt math", () => {
  it("calculates creation fee accurately and rejects fee_bps > 500", () => {
    expect(calcFee(100_000_000n, 0n)).toBe(0n);
    expect(calcFee(100_000_000n, 20n)).toBe(200_000n); // 0.20%
    expect(calcFee(10_000_000n, 500n)).toBe(500_000n); // 5.00%
    expect(() => calcFee(100_000_000n, 501n)).toThrow(/feeBps/);
  });

  it("computes linear vestedQuantity across start, mid, and end", () => {
    expect(vestedQuantity(100_000_000n, 1_000n, 2_000n, 999n)).toBe(0n);
    expect(vestedQuantity(100_000_000n, 1_000n, 2_000n, 1_000n)).toBe(0n);
    expect(vestedQuantity(100_000_000n, 1_000n, 2_000n, 1_500n)).toBe(50_000_000n);
    expect(vestedQuantity(100_000_000n, 1_000n, 2_000n, 2_000n)).toBe(100_000_000n);
    expect(vestedQuantity(100_000_000n, 1_000n, 2_000n, 3_000n)).toBe(100_000_000n);
  });

  it("computes computeRevokeSplit before start, after partial claim, and post end", () => {
    // Before start: 100% refunded to locker
    expect(computeRevokeSplit(100_000_000n, 100_000_000n, 1_000n, 2_000n, 900n)).toEqual({
      dueToBeneficiary: 0n,
      refundToLocker: 100_000_000n,
    });
    // Mid-vesting (60% accrued) after 30% already claimed (70% currently locked)
    expect(computeRevokeSplit(100_000_000n, 70_000_000n, 1_000n, 2_000n, 1_600n)).toEqual({
      dueToBeneficiary: 30_000_000n,
      refundToLocker: 40_000_000n,
    });
    // Post end: 100% of remaining locked balance due to beneficiary
    expect(computeRevokeSplit(100_000_000n, 40_000_000n, 1_000n, 2_000n, 2_500n)).toEqual({
      dueToBeneficiary: 40_000_000n,
      refundToLocker: 0n,
    });
  });

  it("sorts vested assets byte-wise ascending and rejects duplicates", () => {
    const sorted = sortVestedAssets([
      { policyId: TEST_USDC_POLICY, assetName: TEST_USDC_NAME, total: 10_000_000n },
      { policyId: "", assetName: "", total: 50_000_000n },
    ]);
    expect(sorted[0]?.policyId).toBe("");
    expect(sorted[1]?.policyId).toBe(TEST_USDC_POLICY);
    expect(() =>
      sortVestedAssets([
        { policyId: "", assetName: "", total: 10n },
        { policyId: "", assetName: "", total: 20n },
      ]),
    ).toThrow(/Duplicate/);
  });
});

describe("CadenceVault multi-provider adapter", () => {
  it("selects Yaci DevKit when INDEXER_URL is set", () => {
    const cfg = resolveCadenceProviderConfig({
      INDEXER_URL: "http://localhost:8080/api/v1/",
      YACI_ADMIN_URL: "http://localhost:10000",
    });
    expect(cfg.kind).toBe("yaci");
    if (cfg.kind === "yaci") {
      expect(cfg.url).toBe("http://localhost:8080/api/v1/");
      expect(cfg.adminUrl).toBe("http://localhost:10000");
    }
  });

  it("builds Demeter key-in-host Preprod URL with optional host override and redaction", () => {
    expect(buildDemeterUrl("dmtr_test123", "preprod")).toBe(
      "https://dmtr_test123.cardano-preprod.blockfrost-m1.dmtr.host/api/v0",
    );
    const cfgHost = resolveCadenceProviderConfig({
      CARDANO_NETWORK: "preprod",
      CARDANO_PROVIDER: "demeter",
      DEMETER_API_KEY: "dmtr_secret_key",
      DEMETER_HOST: "cardano-preprod.blockfrost-m1.dmtr.host",
    });
    expect(cfgHost.kind).toBe("demeter");
    if (cfgHost.kind === "demeter") {
      expect(cfgHost.url).toBe(
        "https://dmtr_secret_key.cardano-preprod.blockfrost-m1.dmtr.host/api/v0",
      );
      expect(cfgHost.redactedUrl).not.toContain("dmtr_secret_key");
    }

    const cfg = resolveCadenceProviderConfig({
      CARDANO_NETWORK: "preprod",
      CARDANO_PROVIDER: "demeter",
      DEMETER_API_KEY: "dmtr_secret_key",
      DEMETER_HOST_SUFFIX: "blockfrost-m1.demeter.run",
    });
    expect(cfg.kind).toBe("demeter");
    if (cfg.kind === "demeter") {
      expect(cfg.url).toBe(
        "https://dmtr_secret_key.cardano-preprod.blockfrost-m1.demeter.run/api/v0",
      );
      expect(cfg.redactedUrl).not.toContain("dmtr_secret_key");
    }
  });

  it("selects Koios Preprod and maps mainnet to api", () => {
    const preprod = resolveCadenceProviderConfig({
      CARDANO_NETWORK: "preprod",
      CARDANO_PROVIDER: "koios",
      KOIOS_API_KEY: "koios_key",
    });
    expect(preprod.kind).toBe("koios");
    if (preprod.kind === "koios") expect(preprod.koiosNetwork).toBe("preprod");

    const mainnet = resolveCadenceProviderConfig({
      CARDANO_NETWORK: "mainnet",
      KOIOS_API_KEY: "koios_key",
    });
    expect(mainnet.kind).toBe("koios");
    if (mainnet.kind === "koios") {
      expect(mainnet.koiosNetwork).toBe("api");
      expect(mainnet.networkId).toBe(1);
    }
  });

  it("auto-detects standard Blockfrost Preprod key and rejects mismatched network prefixes", () => {
    const cfg = resolveCadenceProviderConfig({
      CARDANO_NETWORK: "preprod",
      BLOCKFROST_API_KEY: "preprod_test_key_12345",
    });
    expect(cfg.kind).toBe("blockfrost");
    if (cfg.kind === "blockfrost") {
      expect(cfg.network).toBe("preprod");
      expect(cfg.networkId).toBe(0);
    }

    expect(() =>
      resolveCadenceProviderConfig({
        CARDANO_NETWORK: "preprod",
        BLOCKFROST_API_KEY: "preview_wrong_secret_999",
      }),
    ).toThrow(/prefix does not match CARDANO_NETWORK="preprod"/);

    try {
      resolveCadenceProviderConfig({
        CARDANO_NETWORK: "preprod",
        BLOCKFROST_API_KEY: "mainnet_secret_should_not_leak",
      });
    } catch (err) {
      expect(String(err)).not.toContain("mainnet_secret_should_not_leak");
    }
  });

  it("allows keyless public Koios Preprod when CARDANO_PROVIDER=koios", () => {
    const cfg = resolveCadenceProviderConfig({
      CARDANO_NETWORK: "preprod",
      CARDANO_PROVIDER: "koios",
    });
    expect(cfg.kind).toBe("koios");
    if (cfg.kind === "koios") {
      expect(cfg.koiosNetwork).toBe("preprod");
      expect(cfg.apiKey).toBeUndefined();
    }
    const provider = createCadenceProvider(cfg);
    expect(provider).toBeInstanceOf(KoiosProvider);
  });

  it("falls back automatically to keyless public Koios Preprod when no provider or API key is configured", () => {
    const cfg = resolveCadenceProviderConfig({});
    expect(cfg.kind).toBe("koios");
    if (cfg.kind === "koios") {
      expect(cfg.network).toBe("preprod");
      expect(cfg.koiosNetwork).toBe("preprod");
      expect(cfg.apiKey).toBeUndefined();
      expect(cfg.fallback).toBe(true);
    }
    const provider = createCadenceProvider(cfg);
    expect(provider).toBeInstanceOf(KoiosProvider);
  });

  it("fails fast without leaking secrets when explicit provider lacks its required API key", () => {
    expect(() => resolveCadenceProviderConfig({ CARDANO_PROVIDER: "demeter" })).toThrow(
      /DEMETER_API_KEY/,
    );
    expect(() => resolveCadenceProviderConfig({ CARDANO_PROVIDER: "blockfrost" })).toThrow(
      /BLOCKFROST_API_KEY/,
    );
    expect(() => resolveCadenceProviderConfig({ CARDANO_PROVIDER: "unknown" })).toThrow(
      /Invalid CARDANO_PROVIDER/,
    );
  });
});

describe("CadenceVault encoders, streamId, and blueprint parameterization", () => {
  it("derives deterministic 32-byte hex streamId via nftNameFromRef", () => {
    const id1 = nftNameFromRef({ txHash: TEST_TX_HASH, outputIndex: 0 });
    const id2 = nftNameFromRef({ txHash: TEST_TX_HASH, outputIndex: 1 });
    expect(id1).toMatch(/^[0-9a-f]{64}$/);
    expect(id1).not.toBe(id2);
  });

  it("round-trips CadenceSettingsWrapper and StreamDatum through CBOR", () => {
    const params = { paused: false, protocolFeeBps: 20n, feeTreasury: TEST_TREASURY };
    const settingsCbor = serializeData(cadenceSettingsWrapperToData(params), "Mesh");
    expect(parseCadenceSettingsWrapper(settingsCbor, 0)).toEqual(params);

    const streamId = nftNameFromRef({ txHash: TEST_TX_HASH, outputIndex: 0 });
    const datum: StreamDatumInput = {
      streamId,
      locker: { kind: "script", hash: TEST_WALLET_HASH },
      beneficiary: { kind: "key", hash: TEST_BEN_HASH },
      assets: [
        { policyId: "", assetName: "", total: 100_000_000n },
        { policyId: TEST_USDC_POLICY, assetName: TEST_USDC_NAME, total: 10_000_000n },
      ],
      startTime: 1_700_000_000_000n,
      endTime: 1_700_100_000_000n,
      recoveryTime: 1_700_200_000_000n,
      revocable: true,
      feeBps: 20n,
      feeTreasury: TEST_TREASURY,
    };
    const datumCbor = serializeData(streamDatumToData(datum), "Mesh");
    expect(parseStreamDatum(datumCbor, 0)).toEqual(datum);
  });

  it("parameterizes revocable_payroll from the bundled blueprint", () => {
    expect(bundledBlueprint).not.toBeNull();
    const deployed = applyPayrollParams(bundledBlueprint!, TEST_POLICY, SETTINGS_TOKEN_NAME, 0);
    expect(deployed.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(deployed.address.startsWith("addr_test1")).toBe(true);
  });
});
