import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadDotenv } from "dotenv";

import { createCadenceProvider, resolveCadenceProviderConfig } from "./provider.js";
import {
  assembleSignedTx,
  buildUnsignedClaimStream,
  buildUnsignedCreateStream,
  buildUnsignedRevokeStream,
  formatChainError,
  getLiveProtocolState,
  inspectWallet,
  loadPreprodManifest,
} from "./tx-service.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const OFF_CHAIN_DIR = resolve(HERE, "..", "..");
const REPO_ROOT = resolve(OFF_CHAIN_DIR, "..");
const EXPLORER_TX = "https://preprod.cardanoscan.io/transaction/";
const MAX_BODY_BYTES = 1_048_576;

for (const p of [
  resolve(OFF_CHAIN_DIR, ".env.local"),
  resolve(OFF_CHAIN_DIR, ".env"),
  resolve(REPO_ROOT, ".env"),
]) {
  if (existsSync(p)) loadDotenv({ path: p, override: false });
}

const providerConfig = resolveCadenceProviderConfig({
  ...process.env,
  INDEXER_URL: process.env.USE_LOCAL_DEVNET === "1" ? process.env.INDEXER_URL : "",
  CARDANO_NETWORK: "preprod",
});
const provider = createCadenceProvider(providerConfig);
const manifest = loadPreprodManifest();

const SECRET_VALUES = [
  process.env.DEMETER_API_KEY,
  process.env.KOIOS_API_KEY,
  process.env.BLOCKFROST_API_KEY,
  process.env.DEPLOYER_MNEMONIC,
  process.env.MNEMONIC,
]
  .map((v) => (v ?? "").trim())
  .filter((v) => v.length >= 6);

function sanitizeMessage(err: unknown): string {
  return formatChainError(err, SECRET_VALUES);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error("Request payload too large.");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

const server = createServer(async (req, res) => {
  const method = req.method ?? "GET";
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

  if (method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  try {
    if (method === "GET" && path === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        network: manifest.network,
        provider: providerConfig.kind,
        payrollPolicyId: manifest.revocablePayroll.policyId,
        settingsPolicyId: manifest.settings.policyId,
      });
      return;
    }

    if (method === "GET" && path === "/api/state") {
      const state = await getLiveProtocolState(provider, manifest);
      sendJson(res, 200, state);
      return;
    }

    if (method === "POST" && path === "/api/wallet/inspect") {
      const body = await readJsonBody(req);
      const info = inspectWallet(
        String(body.walletAddress ?? ""),
        Array.isArray(body.utxos) ? body.utxos : [],
        Array.isArray(body.collateral) ? body.collateral : [],
      );
      sendJson(res, 200, info);
      return;
    }

    if (method === "POST" && path === "/api/tx/create-stream") {
      const body = await readJsonBody(req);
      const result = await buildUnsignedCreateStream({
        provider,
        manifest,
        walletAddress: String(body.walletAddress ?? ""),
        utxos: Array.isArray(body.utxos) ? body.utxos : [],
        collateral: Array.isArray(body.collateral) ? body.collateral : [],
        beneficiaryAddress: String(body.beneficiaryAddress ?? ""),
        totalLovelace: String(body.totalLovelace ?? "0"),
        durationMs: Number(body.durationMs ?? 0),
        revocable: Boolean(body.revocable ?? true),
      });
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && path === "/api/tx/claim") {
      const body = await readJsonBody(req);
      const result = await buildUnsignedClaimStream({
        provider,
        manifest,
        walletAddress: String(body.walletAddress ?? ""),
        utxos: Array.isArray(body.utxos) ? body.utxos : [],
        collateral: Array.isArray(body.collateral) ? body.collateral : [],
        streamId: String(body.streamId ?? ""),
      });
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && path === "/api/tx/revoke") {
      const body = await readJsonBody(req);
      const result = await buildUnsignedRevokeStream({
        provider,
        manifest,
        walletAddress: String(body.walletAddress ?? ""),
        utxos: Array.isArray(body.utxos) ? body.utxos : [],
        collateral: Array.isArray(body.collateral) ? body.collateral : [],
        streamId: String(body.streamId ?? ""),
        beneficiaryAddress: body.beneficiaryAddress
          ? String(body.beneficiaryAddress)
          : undefined,
      });
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && path === "/api/tx/submit") {
      const body = await readJsonBody(req);
      const signedTx = assembleSignedTx(
        String(body.unsignedTx ?? ""),
        String(body.witnessSet ?? ""),
      );
      const txHash = await provider.submitTx(signedTx);
      sendJson(res, 200, { txHash, explorerUrl: `${EXPLORER_TX}${txHash}` });
      return;
    }

    sendJson(res, 404, { error: `Route not found: ${method} ${path}` });
  } catch (err) {
    const message = sanitizeMessage(err);
    console.error(`[api] ${method} ${path} failed: ${message}`);
    sendJson(res, 400, { error: message });
  }
});

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3002);

server.listen(port, host, () => {
  const label =
    providerConfig.kind === "demeter" ? providerConfig.redactedUrl : providerConfig.kind;
  console.log(`CadenceVault API bridge listening on http://${host}:${port} (${label})`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
