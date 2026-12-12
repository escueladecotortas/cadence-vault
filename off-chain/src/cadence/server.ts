import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, resolve } from "node:path";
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
const FRONTEND_DIST = resolve(REPO_ROOT, "frontend", "dist");
const EXPLORER_TX = "https://preprod.cardanoscan.io/transaction/";
const MAX_BODY_BYTES = 1_048_576;
const IS_RENDER_PROD = Boolean(process.env.RENDER);
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function tryServeStatic(
  method: string,
  reqPath: string,
  res: ServerResponse,
): boolean {
  if ((method !== "GET" && method !== "HEAD") || reqPath.startsWith("/api/")) {
    return false;
  }
  if (!existsSync(FRONTEND_DIST)) return false;

  let decodedPath = "/";
  try {
    decodedPath = decodeURIComponent(reqPath);
  } catch {
    return false;
  }

  const normalized = decodedPath.replace(/^\/+/, "");
  const candidate = resolve(FRONTEND_DIST, normalized || "index.html");
  const isInsideDist =
    candidate === FRONTEND_DIST || candidate.startsWith(`${FRONTEND_DIST}/`);
  if (!isInsideDist) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return true;
  }

  let filePath = candidate;
  let isFile = false;
  try {
    isFile = statSync(filePath).isFile();
  } catch {
    isFile = false;
  }

  if (!isFile) {
    filePath = resolve(FRONTEND_DIST, "index.html");
    if (!existsSync(filePath)) return false;
  }

  const ext = extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  const cacheControl = filePath.includes("/assets/")
    ? "public, max-age=31536000, immutable"
    : "no-cache";
  const body = readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": body.length,
    "Cache-Control": cacheControl,
  });
  if (method === "HEAD") res.end();
  else res.end(body);
  return true;
}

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
if (providerConfig.kind === "koios" && providerConfig.fallback) {
  console.log(
    "No Cardano provider API key configured; falling back to keyless public Koios Preprod.",
  );
}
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

function corsHeadersFor(req: IncomingMessage): Record<string, string> {
  if (IS_RENDER_PROD) return {};
  const origin = req.headers.origin;
  if (!origin || !LOCAL_ORIGIN_RE.test(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeadersFor(req),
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
    res.writeHead(204, corsHeadersFor(req));
    res.end();
    return;
  }

  try {
    if (method === "GET" && path === "/api/health") {
      sendJson(req, res, 200, {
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
      sendJson(req, res, 200, state);
      return;
    }

    if (method === "POST" && path === "/api/wallet/inspect") {
      const body = await readJsonBody(req);
      const info = inspectWallet(
        String(body.walletAddress ?? ""),
        Array.isArray(body.utxos) ? body.utxos : [],
        Array.isArray(body.collateral) ? body.collateral : [],
      );
      sendJson(req, res, 200, info);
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
      sendJson(req, res, 200, result);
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
      sendJson(req, res, 200, result);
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
      sendJson(req, res, 200, result);
      return;
    }

    if (method === "POST" && path === "/api/tx/submit") {
      const body = await readJsonBody(req);
      const signedTx = assembleSignedTx(
        String(body.unsignedTx ?? ""),
        String(body.witnessSet ?? ""),
      );
      const txHash = await provider.submitTx(signedTx);
      sendJson(req, res, 200, { txHash, explorerUrl: `${EXPLORER_TX}${txHash}` });
      return;
    }

    if (tryServeStatic(method, path, res)) {
      return;
    }

    sendJson(req, res, 404, { error: `Route not found: ${method} ${path}` });
  } catch (err) {
    const message = sanitizeMessage(err);
    console.error(`[api] ${method} ${path} failed: ${message}`);
    sendJson(req, res, 400, { error: message });
  }
});

const host = process.env.HOST ?? (process.env.RENDER ? "0.0.0.0" : "127.0.0.1");
const port = Number(process.env.PORT ?? 3002);

server.listen(port, host, () => {
  const label =
    providerConfig.kind === "demeter"
      ? providerConfig.redactedUrl
      : providerConfig.kind === "koios" && !providerConfig.apiKey
        ? "koios public (keyless)"
        : providerConfig.kind;
  console.log(`CadenceVault API bridge listening on http://${host}:${port} (${label})`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
