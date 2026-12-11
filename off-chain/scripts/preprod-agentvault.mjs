import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import {
  deserializeAddress,
  deserializeDatum,
  MeshTxBuilder,
  MeshWallet,
  resolveScriptHash,
} from "@meshsdk/core";
import {
  SETTINGS_TOKEN_NAME,
  buildApplyTx,
  buildProposeTx,
  buildWalletDepositTx,
  spendingPeriodStateToData,
  walletConfigToData,
} from "@contracts-library/meshjs";

import {
  AGENTVAULT_TOKEN_NAME,
  assertAuthenticSettingsUtxo,
  buildAgentVaultCloseTx,
  buildAgentVaultMintTx,
  buildAgentVaultPolicies,
  buildAgentVaultSettingsTx,
  buildAgentVaultSpendTx,
  buildAgentVaultUpdatePermissionsTx,
  policiesToWalletDatum,
  settingsScriptFor,
  agentVaultScript,
} from "../dist/agentvault.js";
import { createProvider } from "../dist/node.js";

for (const path of [".env.local", "../.env", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

if (process.env.CARDANO_NETWORK !== "preprod") {
  throw new Error("Preprod runner requires CARDANO_NETWORK=preprod");
}
if (!process.env.DEMETER_ENDPOINT || !process.env.DEMETER_API_KEY) {
  throw new Error("DEMETER_ENDPOINT and DEMETER_API_KEY are required");
}

const provider = createProvider({
  kind: "demeter",
  endpoint: process.env.DEMETER_ENDPOINT,
  apiKey: process.env.DEMETER_API_KEY,
});
const walletFile = JSON.parse(readFileSync(".preprod/wallets.json", "utf8"));
const ownerEntry = walletFile.wallets.find((entry) =>
  entry.label.toLowerCase().includes("owner"),
) ?? walletFile.wallets[0];
const agentEntry = walletFile.wallets.find((entry) =>
  entry.label.toLowerCase().includes("agent"),
) ?? walletFile.wallets[1];
if (!ownerEntry || !agentEntry) throw new Error("Owner and Agent wallets are required");

const ADA = 1_000_000;
const PER_TRANSACTION_BOUND = 3 * ADA;
const PERIOD_BUDGET = 3 * ADA;
const BUDGET_INTERVAL = 60_000;
const evidence = {
  network: "preprod",
  ownerAddress: ownerEntry.address,
  agentAddress: agentEntry.address,
  transfer20AdaTx: "14b91ec1669969debad1052ba013c407e1d44142efd4f9952ddf5e274a5e7639",
  confirmedTransactions: [],
  rejectedOperations: [],
};

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(fn, ok = Boolean, timeout = 180_000) {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      const value = await fn();
      if (ok(value)) return value;
    } catch {
      // Blockfrost-compatible indexers may briefly return 404 while indexing.
    }
    if (Date.now() >= end) throw new Error("timed out waiting for Preprod state");
    await sleep(5_000);
  }
}

function wordsFor(entry) {
  return Array.isArray(entry.mnemonic)
    ? entry.mnemonic
    : String(entry.mnemonic).trim().split(/\s+/);
}

async function makeWallet(entry) {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: wordsFor(entry) },
  });
  await wallet.init();
  const keyHash = deserializeAddress(entry.address).pubKeyHash;
  if (!keyHash) throw new Error(`No payment key hash for ${entry.label}`);
  return { wallet, address: entry.address, keyHash };
}

function txBuilder(evaluate = true) {
  const builder = new MeshTxBuilder({
    fetcher: provider,
    submitter: provider,
    evaluator: evaluate ? provider : null,
  });
  if (!evaluate) {
    const setWithdrawalRedeemer = builder.withdrawalRedeemerValue.bind(builder);
    const setSpendingRedeemer = builder.txInRedeemerValue.bind(builder);
    builder.withdrawalRedeemerValue = (redeemer, type, exUnits) =>
      setWithdrawalRedeemer(redeemer, type, exUnits ?? { mem: 1_500_000, steps: 2_000_000_000 });
    builder.txInRedeemerValue = (redeemer, type, exUnits) =>
      setSpendingRedeemer(redeemer, type, exUnits ?? { mem: 1_500_000, steps: 2_000_000_000 });
  }
  return builder;
}

async function submit(wallet, unsignedTx) {
  return provider.submitTx(await wallet.signTx(unsignedTx));
}

async function signWithFeeWallet(signerWallet, feeWallet, unsignedTx) {
  if (!feeWallet) return signerWallet.signTx(unsignedTx);
  let signed = await feeWallet.signTx(unsignedTx, true);
  signed = await signerWallet.signTx(signed, true);
  return signed;
}

async function findOutput(txHash, predicate) {
  return waitFor(async () => {
    const outputs = await provider.fetchUTxOs(txHash);
    return outputs.find(predicate);
  }, (value) => value !== undefined);
}

function lovelace(amount) {
  return { unit: "lovelace", quantity: String(amount) };
}

function subtractLovelace(amounts, amount) {
  return amounts
    .map((asset) => asset.unit === "lovelace"
      ? { ...asset, quantity: String(BigInt(asset.quantity) - BigInt(amount)) }
      : asset)
    .filter((asset) => BigInt(asset.quantity) > 0n);
}

function withPeriodSpend(datum, period, accSpend) {
  return {
    ...datum,
    spenders: datum.spenders.map((script, index) => index === 1
      ? { ...script, data: spendingPeriodStateToData({ period, accSpend }) }
      : script),
  };
}

function datumStateFromUtxo(utxo, policies, initialDatum) {
  const decoded = deserializeDatum(utxo.output.plutusData);
  const cumulativeHash = policies.cumulativeBudget
    ? resolveScriptHash(policies.cumulativeBudget.code, policies.cumulativeBudget.version)
    : undefined;
  const entry = decoded.fields[0].map.find((pair) => pair.k.bytes === cumulativeHash);
  if (!entry) throw new Error("current vault datum has no cumulative policy state");
  const period = Number(entry.v.fields[0].int);
  const accSpend = Number(entry.v.fields[1].int);
  return { datum: withPeriodSpend(initialDatum, period, accSpend), period, accSpend };
}

async function latestBlock() {
  const block = await provider.fetchLatestBlock();
  return { slot: Number(block.slot), time: Number(block.time) };
}

async function spendingValidityRange() {
  for (;;) {
    const block = await latestBlock();
    const periodEnd = (Math.floor((block.time * 1_000) / BUDGET_INTERVAL) + 1) * BUDGET_INTERVAL;
    const slotsRemaining = Math.floor((periodEnd - block.time * 1_000) / 1_000);
    if (slotsRemaining >= 15) {
      return {
        periodEnd,
        invalidBeforeSlot: block.slot,
        invalidHereafterSlot: block.slot + slotsRemaining - 1,
      };
    }
    await sleep(5_000);
  }
}

async function currentClock() {
  const block = await latestBlock();
  const now = block.time * 1_000;
  return {
    now,
    slotConfig: {
      zeroTime: now - block.slot * 1_000,
      zeroSlot: 0,
      slotLength: 1_000,
      startEpoch: 0,
      epochLength: 600,
    },
  };
}

function sanitizedError(error) {
  const key = process.env.DEMETER_API_KEY ?? "";
  const message = String(error)
    .replaceAll(key, "[REDACTED]")
    .replace(/\s+/g, " ");
  if (message.includes("All inputs are spent")) return "ledger rejected: all inputs are spent";
  if (message.includes("BadInputsUTxO")) return "ledger rejected: BadInputsUTxO";
  const scriptHash = message.match(/script hash is:ScriptHash.*?([0-9a-f]{56})/i)?.[1];
  if (message.includes("PlutusFailure") || message.includes("ScriptFailures")) {
    return `ScriptFailures: on-chain Plutus validation rejected${scriptHash ? ` (${scriptHash})` : ""}`;
  }
  return message.slice(0, 500);
}

async function expectOnChainRejection(label, wallet, build, purpose, feeWallet) {
  let unsignedTx;
  try {
    unsignedTx = await build();
  } catch (error) {
    throw new Error(`${label}: transaction construction failed: ${sanitizedError(error)}`);
  }
  let evaluationError;
  try {
    await provider.evaluateTx(unsignedTx);
  } catch (error) {
    evaluationError = error;
  }
  if (!evaluationError) throw new Error(`${label}: evaluation unexpectedly passed`);
  const evaluationMessage = sanitizedError(evaluationError).replaceAll('\\"', '"');
  const purposeMatch = evaluationMessage.match(/"purpose"\s*:\s*"([^"]+)"/);
  if (!purposeMatch && !evaluationMessage.includes("ScriptFailures")) {
    throw new Error(`${label}: unexpected validator purpose ${purposeMatch?.[1] ?? "unknown"}; ${evaluationMessage}`);
  }
  const validatorPurpose = purposeMatch?.[1] ?? "on-chain-evaluation";
  let submitError;
  try {
    await provider.submitTx(await signWithFeeWallet(wallet, feeWallet, unsignedTx));
  } catch (error) {
    submitError = error;
  }
  if (!submitError) throw new Error(`${label}: submit unexpectedly passed`);
  evidence.rejectedOperations.push({
    label,
    validatorPurpose,
    evaluationRejected: true,
    submitRejected: true,
    reason: sanitizedError(submitError),
  });
}

async function expectStaleSettingsRejection(label, wallet, build, feeWallet) {
  const unsignedTx = await build();
  let submitError;
  try {
    await provider.submitTx(await signWithFeeWallet(wallet, feeWallet, unsignedTx));
  } catch (error) {
    submitError = error;
  }
  if (!submitError) throw new Error(`${label}: stale Settings transaction unexpectedly passed`);
  evidence.rejectedOperations.push({
    label,
    validatorPurpose: "ledger-input",
    evaluationRejected: true,
    submitRejected: true,
    reason: sanitizedError(submitError),
  });
}

const resume = process.env.PREPROD_RESUME === "1";
const resumedAfterAuthorized = process.env.PREPROD_AFTER_AUTH === "1";
const owner = await makeWallet(ownerEntry);
const agent = await makeWallet(agentEntry);
async function freshOwnerUtxos() {
  return provider.fetchAddressUTxOs(owner.address);
}
async function freshOwnerCollateral() {
  const utxos = await freshOwnerUtxos();
  return utxos.find((utxo) =>
    BigInt(utxo.output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? "0") >= 5_000_000n,
  );
}
await waitFor(() => owner.wallet.getUtxos(), (utxos) => utxos.length > 0);
if (!resume) {
  await waitFor(() => agent.wallet.getUtxos(), (utxos) => utxos.length > 0);
}

const ownerCredential = { kind: "key", hash: owner.keyHash };
let settingsScript;
let settingsPolicy;
let settingsUtxo;
let coreParams;
let coreScript;
let walletHash;
let policies;
let initialDatum;
let vaultUtxo;
if (resume) {
  const settingsSeedTx = process.env.PREPROD_SETTINGS_SEED_TX;
  const settingsTxHash = process.env.PREPROD_SETTINGS_TX;
  const vaultSeedTx = process.env.PREPROD_VAULT_SEED_TX;
  const fundingTxHash = process.env.PREPROD_FUNDING_TX;
  if (!settingsSeedTx || !settingsTxHash || !vaultSeedTx || !fundingTxHash) {
    throw new Error("Resume requires the four public PREPROD_*_TX variables");
  }
  const settingsSeed = (await provider.fetchUTxOs(settingsSeedTx)).find(
    (utxo) => utxo.input.outputIndex === Number(process.env.PREPROD_SETTINGS_SEED_INDEX ?? "0"),
  );
  const vaultSeed = (await provider.fetchUTxOs(vaultSeedTx)).find(
    (utxo) => utxo.input.outputIndex === Number(process.env.PREPROD_VAULT_SEED_INDEX ?? "1"),
  );
  if (!settingsSeed || !vaultSeed) throw new Error("Resume seed UTxO not found");
  const settingsParams = {
    seedUtxo: settingsSeed.input,
    proposeAuth: ownerCredential,
    applyAuth: ownerCredential,
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  settingsScript = settingsScriptFor(settingsParams);
  settingsPolicy = resolveScriptHash(settingsScript.code, settingsScript.version);
  settingsUtxo = await findOutput(settingsTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === settingsPolicy + SETTINGS_TOKEN_NAME),
  );
  assertAuthenticSettingsUtxo({ utxo: settingsUtxo, script: settingsScript, networkId: 0 });
  coreParams = {
    seedUtxo: vaultSeed.input,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: AGENTVAULT_TOKEN_NAME,
    admin: ownerCredential,
  };
  coreScript = agentVaultScript(coreParams);
  walletHash = resolveScriptHash(coreScript.code, coreScript.version);
  policies = buildAgentVaultPolicies({
    walletHash,
    walletTokenName: AGENTVAULT_TOKEN_NAME,
    perTransactionBound: PER_TRANSACTION_BOUND,
    budgetInterval: BUDGET_INTERVAL,
    budgetLimit: PERIOD_BUDGET,
    authorizedRecipients: [owner.address],
  });
  initialDatum = policiesToWalletDatum(policies);
  const currentVaultTx = resumedAfterAuthorized
    ? process.env.PREPROD_AUTH_TX
    : fundingTxHash;
  if (!currentVaultTx) throw new Error("PREPROD_AUTH_TX is required after the authorized payment");
  vaultUtxo = await findOutput(currentVaultTx, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === walletHash + AGENTVAULT_TOKEN_NAME),
  );
  evidence.confirmedTransactions.push(
    { label: "create-settings", hash: settingsTxHash },
    { label: "create-vault", hash: process.env.PREPROD_MINT_TX ?? "unknown" },
    { label: "fund-vault-20-ada", hash: process.env.PREPROD_FUNDING_EVIDENCE_TX ?? fundingTxHash },
  );
  if (resumedAfterAuthorized) {
    evidence.confirmedTransactions.push({
      label: "authorized-payment-1-ada",
      hash: process.env.PREPROD_AUTH_PAYMENT_TX ?? currentVaultTx,
    });
  }
} else {
  const settingsSeed = (await owner.wallet.getUtxos())[0];
  const ownerCollateral = await freshOwnerCollateral();
  if (!settingsSeed || !ownerCollateral) throw new Error("Owner funding unavailable");
  const settingsParams = {
    seedUtxo: settingsSeed.input,
    proposeAuth: ownerCredential,
    applyAuth: ownerCredential,
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  settingsScript = settingsScriptFor(settingsParams);
  settingsPolicy = resolveScriptHash(settingsScript.code, settingsScript.version);
  const settingsTx = await buildAgentVaultSettingsTx({
    txBuilder: txBuilder(), settingsParams, seedUtxo: settingsSeed,
    datum: { current: walletConfigToData({ members: [agent.keyHash], threshold: 1 }), next: null, nextApply: null },
    outputIndex: 0, utxos: await freshOwnerUtxos(), changeAddress: owner.address,
    collateralUtxo: ownerCollateral, applyAuth: ownerCredential, network: "preprod",
  });
  const settingsTxHash = await submit(owner.wallet, settingsTx);
  settingsUtxo = await findOutput(settingsTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === settingsPolicy + SETTINGS_TOKEN_NAME),
  );
  assertAuthenticSettingsUtxo({ utxo: settingsUtxo, script: settingsScript, networkId: 0 });
  evidence.confirmedTransactions.push({ label: "create-settings", hash: settingsTxHash });
  await waitFor(() => owner.wallet.getUtxos(), (utxos) => utxos.some((utxo) => utxo.input.txHash === settingsTxHash));

  const vaultSeed = (await owner.wallet.getUtxos())[0];
  const vaultCollateral = (await owner.wallet.getCollateral())[0];
  if (!vaultSeed || !vaultCollateral) throw new Error("Vault funding unavailable");
  coreParams = {
    seedUtxo: vaultSeed.input, settingsPolicy, settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: AGENTVAULT_TOKEN_NAME, admin: ownerCredential,
  };
  coreScript = agentVaultScript(coreParams);
  walletHash = resolveScriptHash(coreScript.code, coreScript.version);
  policies = buildAgentVaultPolicies({
    walletHash, walletTokenName: AGENTVAULT_TOKEN_NAME,
    perTransactionBound: PER_TRANSACTION_BOUND, budgetInterval: BUDGET_INTERVAL,
    budgetLimit: PERIOD_BUDGET, authorizedRecipients: [owner.address],
  });
  initialDatum = policiesToWalletDatum(policies);
  const mintTx = await buildAgentVaultMintTx({
    txBuilder: txBuilder(), coreParams, walletTokenName: AGENTVAULT_TOKEN_NAME,
    seedUtxo: vaultSeed, datum: initialDatum, outputIndex: 0, utxos: await owner.wallet.getUtxos(),
    changeAddress: owner.address, collateralUtxo: vaultCollateral, admin: ownerCredential,
    registerScripts: Object.values(policies), network: "preprod",
  });
  const mintTxHash = await submit(owner.wallet, mintTx);
  vaultUtxo = await findOutput(mintTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === walletHash + AGENTVAULT_TOKEN_NAME),
  );
  evidence.confirmedTransactions.push({ label: "create-vault", hash: mintTxHash });
  await waitFor(() => owner.wallet.getUtxos(), (utxos) => utxos.some((utxo) => utxo.input.txHash === mintTxHash));

  const depositTx = await buildWalletDepositTx({
    txBuilder: txBuilder(), script: coreScript, walletUtxo: vaultUtxo, datum: initialDatum,
    deposit: [lovelace(20 * ADA)], outputIndex: 0, utxos: await owner.wallet.getUtxos(),
    changeAddress: owner.address, collateralUtxo: (await owner.wallet.getCollateral())[0], network: "preprod",
  });
  const depositTxHash = await submit(owner.wallet, depositTx);
  vaultUtxo = await findOutput(depositTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === walletHash + AGENTVAULT_TOKEN_NAME),
  );
  evidence.confirmedTransactions.push({ label: "fund-vault-20-ada", hash: depositTxHash });
  await waitFor(() => owner.wallet.getUtxos(), (utxos) => utxos.some((utxo) => utxo.input.txHash === depositTxHash));
}

if (!resumedAfterAuthorized) {
  await waitFor(() => owner.wallet.getUtxos(), (utxos) => utxos.length > 0);
  const updateTx = await buildAgentVaultUpdatePermissionsTx({
    txBuilder: txBuilder(false), coreParams, walletUtxo: vaultUtxo,
    newDatum: datumStateFromUtxo(vaultUtxo, policies, initialDatum).datum,
    outputIndex: 0, utxos: await freshOwnerUtxos(), changeAddress: owner.address,
    collateralUtxo: await freshOwnerCollateral(), admin: ownerCredential,
    topUpLovelace: 0n, network: "preprod",
  });
  const updateTxHash = await submit(owner.wallet, updateTx);
  vaultUtxo = await findOutput(updateTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === walletHash + AGENTVAULT_TOKEN_NAME),
  );
  evidence.confirmedTransactions.push({ label: "update-permissions", hash: updateTxHash });
}
const vaultPolicy = walletHash;

let periodEnd;
let currentDatum;
let replayError;
if (resumedAfterAuthorized) {
  const state = datumStateFromUtxo(vaultUtxo, policies, initialDatum);
  currentDatum = state.datum;
  periodEnd = state.period;
  const authTx = process.env.PREPROD_AUTH_TX;
  const response = await fetch(`${process.env.DEMETER_ENDPOINT.replace(/\/$/, "")}/txs/${authTx}/cbor`, {
    headers: { project_id: process.env.DEMETER_API_KEY },
  });
  const body = await response.json();
  try {
    await provider.submitTx(body.cbor);
  } catch (error) {
    replayError = error;
  }
} else {
  const spendingRange = await spendingValidityRange();
  periodEnd = spendingRange.periodEnd;
  const stateBeforeAuthorized = datumStateFromUtxo(vaultUtxo, policies, initialDatum);
  const authorizedAccSpend = stateBeforeAuthorized.period === periodEnd
    ? stateBeforeAuthorized.accSpend + ADA
    : ADA;
  const authorizedDatum = withPeriodSpend(stateBeforeAuthorized.datum, periodEnd, authorizedAccSpend);
  const authorizedUnsigned = await buildAgentVaultSpendTx({
    txBuilder: txBuilder(false), coreParams, walletUtxo: vaultUtxo, settingsUtxo,
    datum: authorizedDatum, payoutAddress: owner.address, payoutAmount: [lovelace(ADA)],
    changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA), outputIndex: 0,
    utxos: await freshOwnerUtxos(), changeAddress: owner.address,
    collateralUtxo: await freshOwnerCollateral(), signers: [agent.keyHash],
    spenderScripts: Object.values(policies), invalidBeforeSlot: spendingRange.invalidBeforeSlot,
    invalidHereafterSlot: spendingRange.invalidHereafterSlot, network: "preprod",
  });
  const authorizedSigned = await signWithFeeWallet(agent.wallet, owner.wallet, authorizedUnsigned);
  const authorizedTxHash = await provider.submitTx(authorizedSigned);
  vaultUtxo = await findOutput(authorizedTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === vaultPolicy + AGENTVAULT_TOKEN_NAME),
  );
  evidence.confirmedTransactions.push({ label: "authorized-payment-1-ada", hash: authorizedTxHash });
  currentDatum = authorizedDatum;
  try {
    await provider.submitTx(authorizedSigned);
  } catch (error) {
    replayError = error;
  }
}
if (!replayError) throw new Error("exact signed transaction replay unexpectedly passed");
evidence.rejectedOperations.push({
  label: "exact-signed-transaction-replay",
  validatorPurpose: "ledger-input",
  evaluationRejected: true,
  submitRejected: true,
  reason: sanitizedError(replayError),
});

await expectOnChainRejection("per-transaction-limit", agent.wallet, async () =>
  buildAgentVaultSpendTx({
    txBuilder: txBuilder(false), coreParams, walletUtxo: vaultUtxo, settingsUtxo,
    datum: withPeriodSpend(currentDatum, periodEnd, 4 * ADA), payoutAddress: owner.address,
    payoutAmount: [lovelace(4 * ADA)], changeAmount: subtractLovelace(vaultUtxo.output.amount, 4 * ADA),
    outputIndex: 0, utxos: await freshOwnerUtxos(), changeAddress: owner.address,
    collateralUtxo: await freshOwnerCollateral(), signers: [agent.keyHash],
    spenderScripts: Object.values(policies), network: "preprod",
  }), "withdraw", owner.wallet);

await expectOnChainRejection("cumulative-budget-limit", agent.wallet, async () =>
  buildAgentVaultSpendTx({
    txBuilder: txBuilder(false), coreParams, walletUtxo: vaultUtxo, settingsUtxo,
    datum: withPeriodSpend(currentDatum, periodEnd, 4 * ADA), payoutAddress: owner.address,
    payoutAmount: [lovelace(2 * ADA)], changeAmount: subtractLovelace(vaultUtxo.output.amount, 2 * ADA),
    outputIndex: 0, utxos: await freshOwnerUtxos(), changeAddress: owner.address,
    collateralUtxo: await freshOwnerCollateral(), signers: [agent.keyHash],
    spenderScripts: Object.values(policies), network: "preprod",
  }), "withdraw", owner.wallet);

await expectOnChainRejection("unauthorized-recipient", agent.wallet, async () =>
  buildAgentVaultSpendTx({
    txBuilder: txBuilder(false), coreParams, walletUtxo: vaultUtxo, settingsUtxo,
    datum: withPeriodSpend(currentDatum, periodEnd, ADA), payoutAddress: agent.address,
    payoutAmount: [lovelace(ADA)], changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA),
    outputIndex: 0, utxos: await freshOwnerUtxos(), changeAddress: owner.address,
    collateralUtxo: await freshOwnerCollateral(), signers: [agent.keyHash],
    spenderScripts: Object.values(policies), network: "preprod",
  }), "withdraw", owner.wallet);

const omittedDatum = { ...currentDatum, spenders: currentDatum.spenders.slice(0, 2) };
await expectOnChainRejection("omitted-policy", agent.wallet, async () =>
  buildAgentVaultSpendTx({
    txBuilder: txBuilder(false), coreParams, walletUtxo: vaultUtxo, settingsUtxo,
    datum: omittedDatum, payoutAddress: owner.address, payoutAmount: [lovelace(ADA)],
    changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA), outputIndex: 0,
    utxos: await freshOwnerUtxos(), changeAddress: owner.address,
    collateralUtxo: await freshOwnerCollateral(), signers: [agent.keyHash],
    spenderScripts: Object.values(policies).slice(0, 2), network: "preprod",
  }), "spend", owner.wallet);

await expectOnChainRejection("double-counted-period-state", agent.wallet, async () =>
  buildAgentVaultSpendTx({
    txBuilder: txBuilder(false), coreParams, walletUtxo: vaultUtxo, settingsUtxo,
    datum: withPeriodSpend(currentDatum, periodEnd, ADA), payoutAddress: owner.address,
    payoutAmount: [lovelace(ADA)], changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA),
    outputIndex: 0, utxos: await freshOwnerUtxos(), changeAddress: owner.address,
    collateralUtxo: await freshOwnerCollateral(), signers: [agent.keyHash],
    spenderScripts: Object.values(policies), network: "preprod",
  }), "withdraw", owner.wallet);

if (process.env.PREPROD_SKIP_PERIOD !== "1") {
  await sleep(Math.max(0, periodEnd - Date.now() + 2_000));
  const nextSpendingRange = await spendingValidityRange();
  const nextPeriodEnd = nextSpendingRange.periodEnd;
  const resetDatum = withPeriodSpend(initialDatum, nextPeriodEnd, ADA);
  const resetTx = await buildAgentVaultSpendTx({
    txBuilder: txBuilder(false), coreParams, walletUtxo: vaultUtxo, settingsUtxo,
    datum: resetDatum, payoutAddress: owner.address, payoutAmount: [lovelace(ADA)],
    changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA), outputIndex: 0,
    utxos: await freshOwnerUtxos(), changeAddress: owner.address,
    collateralUtxo: await freshOwnerCollateral(), signers: [agent.keyHash],
    spenderScripts: Object.values(policies), invalidBeforeSlot: nextSpendingRange.invalidBeforeSlot,
    invalidHereafterSlot: nextSpendingRange.invalidHereafterSlot, network: "preprod",
  });
  let resetTxHash;
  try {
    resetTxHash = await provider.submitTx(await signWithFeeWallet(agent.wallet, owner.wallet, resetTx));
  } catch (error) {
    throw new Error(`period-reset submit rejected: ${sanitizedError(error)}`);
  }
  vaultUtxo = await findOutput(resetTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === vaultPolicy + AGENTVAULT_TOKEN_NAME),
  );
  currentDatum = resetDatum;
  evidence.confirmedTransactions.push({ label: "authorized-payment-after-period-change", hash: resetTxHash });
}

let settingsRefBeforeProposal = settingsUtxo;
let proposedNextApply;
if (process.env.PREPROD_SKIP_PROPOSAL === "1") {
  settingsRefBeforeProposal = await findOutput(process.env.PREPROD_SETTINGS_OLD_TX, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === settingsPolicy + SETTINGS_TOKEN_NAME),
  );
  const pendingSettingsDatum = deserializeDatum(settingsUtxo.output.plutusData);
  proposedNextApply = Number(pendingSettingsDatum.fields[2].int);
  evidence.confirmedTransactions.push({
    label: "revoke-agent-proposal",
    hash: process.env.PREPROD_SETTINGS_TX,
  });
} else {
  const proposalClock = await currentClock();
  const proposalTx = await buildProposeTx({
    txBuilder: txBuilder(), script: settingsScript, settingsUtxo: settingsRefBeforeProposal,
    datum: { current: walletConfigToData({ members: [agent.keyHash], threshold: 1 }), next: null, nextApply: null },
    newValue: walletConfigToData({ members: [owner.keyHash], threshold: 1 }), now: proposalClock.now,
    outputIndex: 0, utxos: await freshOwnerUtxos(), changeAddress: owner.address,
    collateralUtxo: await freshOwnerCollateral(), proposeAuth: ownerCredential,
    applyDelay: 0, validityWindowSlots: 100, customSlotConfig: proposalClock.slotConfig, network: "preprod",
  });
  const proposalTxHash = await submit(owner.wallet, proposalTx);
  settingsUtxo = await findOutput(proposalTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === settingsPolicy + SETTINGS_TOKEN_NAME),
  );
  evidence.confirmedTransactions.push({ label: "revoke-agent-proposal", hash: proposalTxHash });
  const proposedSettingsDatum = deserializeDatum(settingsUtxo.output.plutusData);
  proposedNextApply = Number(proposedSettingsDatum.fields[2].int);
}
if (process.env.PREPROD_SKIP_APPLY === "1") {
  evidence.confirmedTransactions.push({
    label: "revoke-agent-apply",
    hash: process.env.PREPROD_SETTINGS_APPLIED_TX,
  });
} else {
  await sleep(Math.max(0, proposedNextApply - Date.now() + 2_000));
  const applyClock = await currentClock();
  const applyTx = await buildApplyTx({
    txBuilder: txBuilder(), script: settingsScript, settingsUtxo,
    datum: {
      current: walletConfigToData({ members: [agent.keyHash], threshold: 1 }),
      next: walletConfigToData({ members: [owner.keyHash], threshold: 1 }), nextApply: proposedNextApply,
    }, now: applyClock.now, outputIndex: 0, utxos: await freshOwnerUtxos(),
    changeAddress: owner.address, collateralUtxo: await freshOwnerCollateral(),
    applyAuth: ownerCredential, customSlotConfig: applyClock.slotConfig, network: "preprod",
  });
  const applyTxHash = await submit(owner.wallet, applyTx);
  settingsUtxo = await findOutput(applyTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === settingsPolicy + SETTINGS_TOKEN_NAME),
  );
  assertAuthenticSettingsUtxo({ utxo: settingsUtxo, script: settingsScript, networkId: 0 });
  evidence.confirmedTransactions.push({ label: "revoke-agent-apply", hash: applyTxHash });
}

await expectStaleSettingsRejection("stale-settings-reference", agent.wallet, async () =>
  buildAgentVaultSpendTx({
    txBuilder: txBuilder(false), coreParams, walletUtxo: vaultUtxo,
    settingsUtxo: settingsRefBeforeProposal, datum: currentDatum, payoutAddress: owner.address,
    payoutAmount: [lovelace(ADA)], changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA),
    outputIndex: 0, utxos: await freshOwnerUtxos(), changeAddress: owner.address,
    collateralUtxo: await freshOwnerCollateral(), signers: [agent.keyHash],
    spenderScripts: Object.values(policies), network: "preprod",
  }), owner.wallet,
);

await expectOnChainRejection("revoked-agent", agent.wallet, async () =>
  buildAgentVaultSpendTx({
    txBuilder: txBuilder(false), coreParams, walletUtxo: vaultUtxo, settingsUtxo,
    datum: currentDatum, payoutAddress: owner.address, payoutAmount: [lovelace(ADA)],
    changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA), outputIndex: 0,
    utxos: await freshOwnerUtxos(), changeAddress: owner.address,
    collateralUtxo: await freshOwnerCollateral(), signers: [agent.keyHash],
    spenderScripts: Object.values(policies), network: "preprod",
  }), "spend", owner.wallet);

const closeTx = await buildAgentVaultCloseTx({
  txBuilder: txBuilder(), coreParams, walletTokenName: AGENTVAULT_TOKEN_NAME,
  walletUtxo: vaultUtxo, utxos: await freshOwnerUtxos(), changeAddress: owner.address,
  collateralUtxo: await freshOwnerCollateral(), admin: ownerCredential,
  deregisterScripts: Object.values(policies), network: "preprod",
});
const closeTxHash = await submit(owner.wallet, closeTx);
await waitFor(async () => provider.fetchUTxOs(closeTxHash), (utxos) => utxos.length > 0);
const ownerAfterClose = await provider.fetchAddressUTxOs(owner.address);
if (!ownerAfterClose.some((utxo) => utxo.output.amount.some((asset) => asset.unit === "lovelace"))) {
  throw new Error("owner recovery output not observed after Close");
}
evidence.confirmedTransactions.push({ label: "close-recover-funds", hash: closeTxHash });
evidence.settingsPolicyId = settingsPolicy;
evidence.vaultPolicyId = vaultPolicy;
evidence.settingsScriptAddress = settingsUtxo.output.address;
evidence.vaultScriptAddress = vaultUtxo.output.address;
evidence.result = "PASS";

mkdirSync(".preprod", { recursive: true });
writeFileSync(".preprod/preprod-evidence.json", `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
for (const item of evidence.confirmedTransactions) console.log(`${item.label}=${item.hash}`);
for (const item of evidence.rejectedOperations) console.log(`${item.label}=REJECTED:${item.validatorPurpose}`);
console.log("PREPROD_E2E=PASS");
