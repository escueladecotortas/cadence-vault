import {
  bundledBlueprint,
  findValidator,
  hasBundledBlueprint,
} from "./blueprint.js";
import {
  type CadenceEnv,
  createSettingsFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { launchSettings } from "./settings.js";

// Runnable entry point for `just dev` / `npm start` and Settings commands.
// For full Preprod deployment, run `just preprod-check` / `just deploy-preprod`.

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint() || bundledBlueprint === null) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const payrollCode = findValidator(bundledBlueprint, "revocable_payroll.mint");
  console.log("Bundled CadenceVault on-chain blueprint:");
  console.log(`  revocable_payroll (mint/spend): ${payrollCode.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    console.log("For Preprod deployment, run: just preprod-check");
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. Launch Settings or deploy to Preprod with:");
    console.log("  just preprod-check");
    console.log("  just deploy-preprod");
    return;
  }
  const { settings } = await createSettingsFromEnv({ env: env.env, deployment });
  try {
    const state = await settings.read();
    console.log(`Settings: paused = ${state.paused}`);
    if (state.pending) {
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(`  pending: paused = ${state.pending.paused} (apply after ${at})`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): CadenceEnv {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. See .env.example.`,
    );
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: npx tsx src/cli.ts settings-init`,
    );
  }
  return createSettingsFromEnv({ env, deployment });
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  saveDeployment(deployment);

  console.log("Settings launched with paused = false.");
  console.log(`  tx: ${built.txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already paused = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    console.log(`Proposed paused = ${paused} (tx: ${proposal.built.txHash}).`);
    await waitForTx(provider, proposal.built.txHash, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply…`);
  await waitUntil(provider, applyAfter);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  await waitForTx(provider, apply.txHash, address);
  console.log(`Applied: paused = ${paused} (tx: ${apply.txHash}).`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init [applyDelayMs]");
      }
      await settingsInit(delay);
      break;
    }
    case "pause":
      await setPaused(true);
      break;
    case "unpause":
      await setPaused(false);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | settings-init | pause | unpause (or \`just preprod-check\` / \`just deploy-preprod\`)`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
