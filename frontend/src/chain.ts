import {
  BlockfrostProvider,
  BrowserWallet,
  MeshTxBuilder,
  deserializeAddress,
  resolveScriptHash,
  type Asset,
  type Data,
  type MeshWallet,
  type PlutusScript,
  type UTxO,
} from "@meshsdk/core";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";
import {
  buildApplyTx,
  buildProposeTx,
  buildWalletDepositTx,
  SETTINGS_TOKEN_NAME,
  settingsScriptAddress,
  spendingPeriodStateToData,
  smartWalletScriptAddress,
  walletConfigToData,
  type WalletDatum,
} from "@contracts-library/meshjs";
import {
  AGENTVAULT_TOKEN_NAME,
  agentVaultScript,
  assertAuthenticSettingsUtxo,
  buildAgentVaultCloseTx,
  buildAgentVaultMintTx,
  buildAgentVaultPolicies,
  buildAgentVaultSettingsTx,
  buildAgentVaultSpendTx,
  buildAgentVaultUpdatePermissionsTx,
  decodeWalletDatum as decodeWalletDatumCbor,
  decodeSettingsAuthorizationState,
  isUtxoSetConverged,
  nextSpendValidityWindow,
  policiesToWalletDatum,
  selectCollateralUtxo,
  selectAuthenticatedSettingsUtxo,
  selectNonCollateralUtxos,
  selectFeeUtxos,
  settingsScriptFor,
  utxoReference,
} from "@agentvault/agentvault.js";

export const ADA = 1_000_000;
export const NETWORK = "preprod" as const;
// CIP-30 approval is a manual step. Keep the Settings proposal valid long
// enough for the wallet extension to open, be reviewed, and be approved.
const OWNER_PROPOSAL_TTL_MS = 5 * 60 * 1_000;
const UTXO_SYNC_POLL_MS = 3_000;
const UTXO_SYNC_TIMEOUT_MS = 90_000;

type AxiosLike = { defaults: { headers: { common: Record<string, string> } } };

export class DemeterProvider extends BlockfrostProvider {
  constructor(endpoint: string, apiKey: string) {
    super(endpoint);
    const client = (this as unknown as { _axiosInstance: AxiosLike })._axiosInstance;
    client.defaults.headers.common.project_id = apiKey;
  }

  // MeshJS 1.9.2 uses a leading slash for the second fetchTxInfo request.
  // That drops the /api/v0/ prefix from a custom Demeter base URL and returns 404.
  // Keep both requests relative to the configured provider endpoint.
  override async fetchTxInfo(hash: string) {
    const txData = await this.get(`txs/${hash}`);
    const utxoData = await this.get(`txs/${txData.hash}/utxos`);
    return {
      block: txData.block,
      deposit: txData.deposit,
      fees: txData.fees,
      hash: txData.hash,
      index: txData.index,
      invalidAfter: txData.invalid_hereafter ?? "",
      invalidBefore: txData.invalid_before ?? "",
      slot: txData.slot.toString(),
      size: txData.size,
      inputs: utxoData.inputs,
      outputs: utxoData.outputs,
    };
  }
}

export type ProviderMode = "demeter" | "blockfrost";

export type ProviderConfig = {
  mode: ProviderMode;
  endpoint: string;
  projectId: string;
};

export type VaultDefinition = {
  ownerAddress: string;
  settingsSeedTx: string;
  settingsSeedIndex: number;
  vaultSeedTx: string;
  vaultSeedIndex: number;
  settingsTx?: string;
  mintTx?: string;
  fundingTx?: string;
  agentKeyHash: string;
  perTransactionAda: number;
  periodBudgetAda: number;
  budgetIntervalMinutes: number;
  recipients: string[];
};

export type VaultRuntime = {
  definition: VaultDefinition;
  ownerAddress: string;
  ownerCredential: { kind: "key"; hash: string };
  settingsScript: PlutusScript;
  settingsPolicy: string;
  settingsAddress: string;
  settingsUtxo: UTxO;
  settingsCurrentKeyHash: string;
  settingsNextApply: number | null;
  coreParams: {
    seedUtxo: UTxO["input"];
    settingsPolicy: string;
    settingsTokenName: string;
    walletTokenName: string;
    admin: { kind: "key"; hash: string };
  };
  coreScript: PlutusScript;
  walletHash: string;
  vaultAddress: string;
  vaultUtxo: UTxO;
  policies: ReturnType<typeof buildAgentVaultPolicies>;
  datum: WalletDatum;
  period: number;
  accumulatedSpend: number;
};

export type WalletIdentity = {
  address: string;
  paymentKeyHash: string;
};

export type TransactionPhase =
  | "preparing"
  | "waiting-signature"
  | "signature-received"
  | "waiting-validity-window"
  | "submitted"
  | "waiting-confirmation"
  | "confirmed"
  | "confirmation-delayed"
  | "cancelled"
  | "failed"
  | "evaluated";

export type TransactionFailureKind =
  | "plutus-rejected"
  | "provider"
  | "timeout"
  | "signature"
  | "unknown";

export type TransactionProgress = {
  label: string;
  phase: TransactionPhase;
  hash?: string;
  message?: string;
  userMessage?: string;
  failureKind?: TransactionFailureKind;
};

export type TransactionProgressCallback = (progress: Omit<TransactionProgress, "label">) => void;

export type PolicyEvaluation = {
  amountAda: number;
  limitAda: number;
  outcome: "rejected";
  submitted: false;
  fundsMoved: false;
  cause: "policy" | "provider";
  technicalDetail?: string;
};

export type PublicTx = {
  hash: string;
  label: string;
  status: "confirmed" | "rejected" | "failed";
  reason?: string;
  verified?: boolean;
  failureKind?: TransactionFailureKind;
  evaluation?: PolicyEvaluation;
};

export function createProvider(config: ProviderConfig): BlockfrostProvider {
  if (config.mode === "demeter") {
    const endpoint = new URL(config.endpoint);
    if (!endpoint.hostname.endsWith(".dmtr.host")) {
      throw new Error("Demeter endpoint must use a *.dmtr.host hostname");
    }
    if (!config.projectId.trim()) throw new Error("Demeter API key is required");
    return new DemeterProvider(endpoint.toString(), config.projectId.trim());
  }
  if (!config.projectId.trim()) throw new Error("Blockfrost project ID is required");
  return new BlockfrostProvider(config.projectId.trim());
}

export async function getWallets(): Promise<Array<{ name: string; version: string; icon: string }>> {
  return BrowserWallet.getAvailableWallets();
}

export async function enableWallet(name: string): Promise<BrowserWallet> {
  const wallet = await BrowserWallet.enable(name, [{ cip: 30 }]);
  if (await wallet.getNetworkId() !== 0) {
    throw new Error("This dashboard is restricted to Cardano Preprod/testnet wallets");
  }
  return wallet;
}

export async function walletBalanceAda(wallet: BrowserWallet): Promise<number> {
  const lovelace = Number(await wallet.getLovelace());
  if (!Number.isSafeInteger(lovelace) || lovelace < 0) {
    throw new Error("CIP-30 wallet returned an invalid lovelace balance");
  }
  return lovelace / ADA;
}

export async function walletIdentity(wallet: BrowserWallet): Promise<WalletIdentity> {
  const address = await wallet.getChangeAddress();
  const paymentKeyHash = deserializeAddress(address).pubKeyHash;
  if (!paymentKeyHash) throw new Error("CIP-30 wallet returned an address without a payment key hash");
  return { address, paymentKeyHash: paymentKeyHash.toLowerCase() };
}

/** Derive an Agent payment key hash from a Cardano Preprod key address. */
export function paymentKeyHashFromPreprodAddress(address: string): string {
  const normalized = address.trim();
  if (!/^addr_test1[0-9a-z]+$/.test(normalized)) {
    throw new Error("Agent address must be a Cardano Preprod address beginning with addr_test1");
  }
  let parsed: ReturnType<typeof deserializeAddress>;
  try {
    parsed = deserializeAddress(normalized);
  } catch {
    throw new Error("Agent address is not a valid Cardano address");
  }
  if (!parsed.pubKeyHash || parsed.scriptHash) {
    throw new Error("Agent address must use a payment key credential, not a script credential");
  }
  return parsed.pubKeyHash.toLowerCase();
}

export function authorizedKeyHashForRole(
  definition: VaultDefinition | null,
  role: "owner" | "agent",
): string | null {
  if (!definition) return null;
  return (role === "owner" ? credentialFor(definition.ownerAddress).hash : definition.agentKeyHash).toLowerCase();
}

export async function newTxBuilder(provider: BlockfrostProvider): Promise<MeshTxBuilder> {
  // Demeter's Blockfrost-compatible evaluator reports a false `extraRedeemers`
  // failure for this valid Preprod V3 spend. Evaluate locally with the actual
  // UTxOs fetched from Demeter, while retaining Demeter for reads and submitTx.
  const evaluator = new OfflineEvaluatorScalus(provider, NETWORK);
  const builder = new MeshTxBuilder({ fetcher: provider, submitter: provider, evaluator });
  builder.setCostModels(await provider.fetchCostModels());
  return builder;
}

type PreprodTip = {
  slot: number;
  timeMs: number;
};

function readPreprodTip(block: unknown): PreprodTip {
  if (block === null || typeof block !== "object") {
    throw new Error("Preprod provider returned an invalid chain tip");
  }
  const candidate = block as { slot?: unknown; time?: unknown };
  const slot = Number(candidate.slot);
  const timeSeconds = Number(candidate.time);
  if (!Number.isSafeInteger(slot) || slot < 0 || !Number.isSafeInteger(timeSeconds) || timeSeconds <= 0) {
    throw new Error("Preprod provider returned an invalid slot or timestamp");
  }
  return { slot, timeMs: timeSeconds * 1_000 };
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
}

/** Classify failures without presenting provider errors as on-chain policy decisions. */
export function classifyTransactionError(error: unknown): {
  kind: TransactionFailureKind;
  userMessage: string;
  technicalDetail: string;
} {
  const technicalDetail = errorText(error);
  if (/user\s+declin|declin|cancel(?:led|ed)?|denied|wallet.*sign|signature.*(?:fail|reject)/i.test(technicalDetail)) {
    return {
      kind: "signature",
      userMessage: "Wallet signature was cancelled or declined. No transaction was submitted.",
      technicalDetail,
    };
  }
  if (/validity window|did not reach|before timeout|timed? out|timeout/i.test(technicalDetail)) {
    return {
      kind: "timeout",
      userMessage: /no transaction was submitted/i.test(technicalDetail)
        ? "Preprod validity timed out. No transaction was submitted; verify the Vault state before retrying."
        : "Preprod confirmation or indexing timed out. Verify the public hash before retrying.",
      technicalDetail,
    };
  }
  if (rejectionCause(error) === "policy") {
    return {
      kind: "plutus-rejected",
      userMessage: "Plutus validation rejected the transaction before submission.",
      technicalDetail,
    };
  }
  if (/extraRedeemers|blockfrost|demeter|ogmios|provider|fetch|network|http|status.?\d{3}|index/i.test(technicalDetail)) {
    return {
      kind: "provider",
      userMessage: "The Preprod provider or evaluator failed. The policy result is unknown.",
      technicalDetail,
    };
  }
  return {
    kind: "unknown",
    userMessage: "The transaction failed. Verify the Preprod state before retrying.",
    technicalDetail,
  };
}

async function sign(
  wallet: BrowserWallet,
  unsignedTx: string,
  onProgress?: TransactionProgressCallback,
): Promise<string> {
  onProgress?.({ phase: "waiting-signature" });
  try {
    const signed = await wallet.signTx(unsignedTx);
    onProgress?.({ phase: "signature-received" });
    return signed;
  } catch (error) {
    const failure = classifyTransactionError(error);
    onProgress?.({
      phase: failure.kind === "signature" ? "cancelled" : "failed",
      message: failure.technicalDetail,
      userMessage: failure.userMessage,
      failureKind: failure.kind,
    });
    throw error;
  }
}

async function submitSigned(
  provider: BlockfrostProvider,
  signedTx: string,
  onProgress?: TransactionProgressCallback,
): Promise<string> {
  // CIP-30 is used for user approval and signing. Submit the signed CBOR
  // through the configured Preprod provider so Demeter remains the explicit
  // read/write transport and the wallet's unrelated submitter is not used.
  try {
    const hash = await provider.submitTx(signedTx);
    onProgress?.({ phase: "submitted", hash });
    return hash;
  } catch (error) {
    const failure = classifyTransactionError(error);
    onProgress?.({
      phase: "failed",
      message: failure.technicalDetail,
      userMessage: failure.userMessage,
      failureKind: failure.kind,
    });
    throw error;
  }
}

async function submit(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  unsignedTx: string,
  onProgress?: TransactionProgressCallback,
): Promise<string> {
  return submitSigned(provider, await sign(wallet, unsignedTx, onProgress), onProgress);
}

async function findOutput(
  provider: BlockfrostProvider,
  txHash: string,
  predicate: (utxo: UTxO) => boolean,
  onProgress?: TransactionProgressCallback,
): Promise<UTxO> {
  onProgress?.({ phase: "waiting-confirmation", hash: txHash });
  const deadline = Date.now() + 90_000;
  let lastNotFound: unknown;
  while (Date.now() < deadline) {
    try {
      const output = (await provider.fetchUTxOs(txHash)).find(predicate);
      if (output) {
        onProgress?.({ phase: "confirmed", hash: txHash });
        return output;
      }
    } catch (error) {
      // Demeter's Dolos-compatible endpoint can answer 404 for a just-submitted
      // transaction until its index catches up. Keep polling that known
      // transient; surface all other provider failures immediately.
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('"status":404') && !message.includes('"status_code":404')) throw error;
      lastNotFound = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  onProgress?.({
    phase: "confirmation-delayed",
    hash: txHash,
    message: "Transaction submitted; provider indexing is delayed",
    userMessage: "Transaction submitted, but Preprod indexing is delayed. Verify the public hash before retrying.",
    failureKind: "timeout",
  });
  throw new Error(
    lastNotFound
      ? "Transaction submitted, but Demeter did not index its output before timeout"
      : "Transaction submitted, but its output is not indexed yet",
  );
}

/**
 * Wait until the provider's address index has converged after a confirmed
 * transaction. A transaction output being visible is not sufficient: the
 * provider must also stop returning every consumed input before the next
 * transaction selects UTxOs.
 */
async function waitForAddressUtxoConvergence(
  provider: BlockfrostProvider,
  address: string,
  txHash: string,
  onProgress?: TransactionProgressCallback,
): Promise<UTxO[]> {
  const transaction = await provider.fetchTxInfo(txHash);
  const consumedReferences = (transaction.inputs ?? [])
    .map((candidate) => providerInputReference(candidate))
    .filter((reference): reference is { txHash: string; outputIndex: number } => reference !== undefined)
    .map((reference) => `${reference.txHash}#${reference.outputIndex}`);
  const transactionOutputs = await provider.fetchUTxOs(txHash);
  const ownerOutputReferences = transactionOutputs
    .filter((utxo) => utxo.output.address === address)
    .map(utxoReference);
  const deadline = Date.now() + UTXO_SYNC_TIMEOUT_MS;
  let lastStaleReferences = consumedReferences;
  let lastOwnerOutputVisible = ownerOutputReferences.length === 0;

  onProgress?.({
    phase: "waiting-confirmation",
    hash: txHash,
    message: "Waiting for the Preprod provider UTxO set to converge before selecting inputs",
  });

  while (Date.now() < deadline) {
    const currentUtxos = await walletUtxos(provider, address);
    const currentReferences = new Set(currentUtxos.map(utxoReference));
    lastStaleReferences = consumedReferences.filter((reference) => currentReferences.has(reference));
    lastOwnerOutputVisible = ownerOutputReferences.length === 0
      || ownerOutputReferences.some((reference) => currentReferences.has(reference));
    if (isUtxoSetConverged(currentUtxos, consumedReferences, ownerOutputReferences)) return currentUtxos;
    await new Promise((resolve) => setTimeout(resolve, UTXO_SYNC_POLL_MS));
  }

  const staleDetail = lastStaleReferences.length > 0
    ? ` consumed input(s) still indexed: ${lastStaleReferences.join(", ")}`
    : "";
  const outputDetail = lastOwnerOutputVisible ? "" : " Owner change output is not indexed yet.";
  throw new Error(
    `Provider UTxO set did not converge after ${txHash}.${staleDetail}${outputDetail} No subsequent transaction was built.`,
  );
}

async function confirmTransaction(
  provider: BlockfrostProvider,
  txHash: string,
  onProgress?: TransactionProgressCallback,
): Promise<string> {
  await findOutput(provider, txHash, () => true, onProgress);
  return txHash;
}

async function waitForSpendValidityWindow(
  provider: BlockfrostProvider,
  invalidBeforeSlot: number,
  invalidHereafterSlot: number,
  onProgress?: TransactionProgressCallback,
): Promise<void> {
  const initialTip = readPreprodTip(await provider.fetchLatestBlock());
  const clockSkewMs = Date.now() - initialTip.timeMs;
  if (Math.abs(clockSkewMs) > 120_000) {
    throw new Error(
      `No transaction was submitted: local clock differs from the Preprod tip by ${Math.round(clockSkewMs / 1_000)} seconds`,
    );
  }
  if (invalidHereafterSlot <= invalidBeforeSlot) {
    throw new Error("No transaction was submitted: invalid Preprod validity window");
  }
  if (initialTip.slot >= invalidHereafterSlot) {
    throw new Error(
      `No transaction was submitted: validity window expired at slot ${invalidHereafterSlot}; Preprod tip is ${initialTip.slot}`,
    );
  }
  const slotsUntilStart = Math.max(0, invalidBeforeSlot - initialTip.slot);
  const deadline = Date.now() + Math.max(180_000, (slotsUntilStart + 30) * 1_000);
  let lastTip = initialTip;
  onProgress?.({
    phase: "waiting-validity-window",
    userMessage: "Waiting for the next valid Preprod slot before submission.",
    message: `Preprod tip slot=${initialTip.slot}, tipTime=${new Date(initialTip.timeMs).toISOString()}, validity=[${invalidBeforeSlot}, ${invalidHereafterSlot}), clockSkewMs=${clockSkewMs}`,
  });
  while (Date.now() < deadline) {
    const tip = readPreprodTip(await provider.fetchLatestBlock());
    lastTip = tip;
    if (tip.slot >= invalidHereafterSlot) {
      throw new Error(
        `No transaction was submitted: payment validity window expired at slot ${invalidHereafterSlot}; Preprod tip is ${tip.slot}`,
      );
    }
    if (tip.slot >= invalidBeforeSlot) return;
    const slotsRemaining = invalidBeforeSlot - tip.slot;
    await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, Math.max(250, slotsRemaining * 1_000))));
  }
  throw new Error(
    `No transaction was submitted: Preprod did not reach slot ${invalidBeforeSlot} before timeout; last observed slot was ${lastTip.slot}`,
  );
}

function rejectionReason(error: unknown): string {
  const normalized = errorText(error);
  if (/per[- _]?transaction|transaction cap|transaction bound|per_transaction_bound/i.test(normalized)) {
    return "Plutus validation rejected the transaction because the transaction cap was exceeded";
  }
  if (/period budget|cumulative budget|cumulative_budget/i.test(normalized)) {
    return "Plutus validation rejected the transaction because the period budget was exceeded";
  }
  if (/unauthorized recipient|recipient allow[- ]list|recipient.*not authorized/i.test(normalized)) {
    return "Plutus validation rejected the transaction because the recipient is not authorized";
  }
  return "Plutus validation rejected the transaction; see evaluation details for technical evidence";
}

function rejectionCause(error: unknown): "policy" | "provider" {
  const normalized = errorText(error);
  if (/extraRedeemers|blockfrost|demeter|ogmios|timeout|network|fetch|http|status.?\d{3}|index/i.test(normalized)) {
    return "provider";
  }
  return /plutus|phase[- ]?2|validator|script.*(?:fail|reject)|redeemer|datum.*(?:fail|invalid)|evaluation.*(?:fail|reject)/i.test(normalized)
    ? "policy"
    : "provider";
}

function lovelace(quantity: number): Asset {
  return { unit: "lovelace", quantity: String(quantity) };
}

function subtractLovelace(amounts: Asset[], amount: number): Asset[] {
  return amounts
    .map((asset) => asset.unit === "lovelace"
      ? { ...asset, quantity: String(BigInt(asset.quantity) - BigInt(amount)) }
      : asset)
    .filter((asset) => BigInt(asset.quantity) > 0n);
}

function lovelaceOf(utxo: UTxO): number {
  return Number(utxo.output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? 0);
}

function assetUnit(policy: string): string {
  return policy + AGENTVAULT_TOKEN_NAME;
}

function inputAt(outputs: UTxO[], txHash: string, outputIndex: number): UTxO {
  const output = outputs.find((entry) => entry.input.txHash === txHash && entry.input.outputIndex === outputIndex);
  if (!output) throw new Error(`UTxO ${txHash}#${outputIndex} is not available from the provider`);
  return output;
}

function decodeWalletDatum(utxo: UTxO): WalletDatum {
  if (!utxo.output.plutusData) throw new Error("Vault UTxO has no inline datum");
  return decodeWalletDatumCbor(utxo.output.plutusData);
}

function datumWithState(datum: WalletDatum, cumulativeHash: string, period: number, accSpend: number): WalletDatum {
  return {
    ...datum,
    spenders: datum.spenders.map((entry) => entry.scriptHash === cumulativeHash
      ? { ...entry, data: spendingPeriodStateToData({ period, accSpend }) }
      : entry),
  };
}

function stateFromDatum(datum: WalletDatum, cumulativeHash: string): { period: number; accumulatedSpend: number } {
  const entry = datum.spenders.find((item) => item.scriptHash === cumulativeHash) as any;
  const state = entry?.data;
  if (state === null || typeof state !== "object" || Array.isArray(state) || state instanceof Map) {
    throw new Error("Vault datum has no cumulative budget state");
  }
  const fields = (state as { alternative?: unknown; fields?: unknown }).fields;
  const alternative = (state as { alternative?: unknown }).alternative;
  if (alternative !== 0 || !Array.isArray(fields) || fields.length !== 2) {
    throw new Error("Vault datum has an invalid cumulative budget state");
  }
  const asSafeNumber = (value: unknown, label: string): number => {
    if (typeof value !== "number" && typeof value !== "bigint" && typeof value !== "string") {
      throw new Error(`Vault datum has an invalid ${label}`);
    }
    const result = Number(value);
    if (!Number.isSafeInteger(result) || result < 0) throw new Error(`Vault datum has an invalid ${label}`);
    return result;
  };
  return { period: asSafeNumber(fields[0], "period"), accumulatedSpend: asSafeNumber(fields[1], "accumulated spend") };
}

function credentialFor(address: string): { kind: "key"; hash: string } {
  const hash = deserializeAddress(address).pubKeyHash;
  if (!hash) throw new Error("Connected wallet did not expose a payment key hash");
  return { kind: "key", hash };
}

async function walletUtxos(provider: BlockfrostProvider, address: string): Promise<UTxO[]> {
  return provider.fetchAddressUTxOs(address);
}

type OwnerWalletResources = {
  collateral: UTxO;
  utxos: UTxO[];
};

async function ownerWalletResources(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  address: string,
  excludedReferences: ReadonlySet<string> = new Set<string>(),
): Promise<OwnerWalletResources> {
  const currentUtxos = await walletUtxos(provider, address);
  const collateral = selectCollateralUtxo(
    currentUtxos,
    (await wallet.getCollateral()) ?? [],
    excludedReferences,
  );
  return {
    collateral,
    utxos: selectNonCollateralUtxos(currentUtxos, collateral, excludedReferences),
  };
}

async function agentWalletResources(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  address: string,
): Promise<{ collateral: UTxO; feeUtxos: UTxO[] }> {
  const currentUtxos = await walletUtxos(provider, address);
  const collateral = selectCollateralUtxo(
    currentUtxos,
    (await wallet.getCollateral()) ?? [],
  );
  const feeUtxos = selectFeeUtxos(currentUtxos, collateral);
  return { collateral, feeUtxos };
}

async function seedAndCollateral(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
): Promise<{ seed: UTxO; collateral: UTxO; utxos: UTxO[] }> {
  const address = await wallet.getChangeAddress();
  const utxos = await walletUtxos(provider, address);
  const seed = utxos[0];
  if (!seed) throw new Error("Wallet needs a funded ADA UTxO on Preprod");
  const collateral = selectCollateralUtxo(
    utxos,
    (await wallet.getCollateral()) ?? [],
    new Set([utxoReference(seed)]),
  );
  return { seed, collateral, utxos: selectNonCollateralUtxos(utxos, collateral) };
}

type ProviderInputLike = {
  input?: { txHash?: unknown; outputIndex?: unknown };
  txHash?: unknown;
  outputIndex?: unknown;
  tx_hash?: unknown;
  output_index?: unknown;
};

function providerInputReference(candidate: unknown): { txHash: string; outputIndex: number } | undefined {
  const rawCandidate = candidate as ProviderInputLike;
  const rawInput = rawCandidate.input;
  const txHash = rawInput?.txHash ?? rawCandidate.txHash ?? rawCandidate.tx_hash;
  const rawOutputIndex = rawInput?.outputIndex ?? rawCandidate.outputIndex ?? rawCandidate.output_index;
  const outputIndex = typeof rawOutputIndex === "number" ? rawOutputIndex : Number(rawOutputIndex);
  if (typeof txHash !== "string" || !Number.isInteger(outputIndex)) return undefined;
  return { txHash, outputIndex };
}

function definitionFrom(runtime: VaultRuntime): VaultDefinition {
  return runtime.definition;
}

async function fetchAuthenticatedSettingsUtxo(
  provider: BlockfrostProvider,
  settingsScript: PlutusScript,
): Promise<UTxO> {
  const settingsAddress = settingsScriptAddress(settingsScript, 0);
  const utxos = await provider.fetchAddressUTxOs(settingsAddress);
  return selectAuthenticatedSettingsUtxo({ utxos, script: settingsScript, networkId: 0 });
}

export async function createVault(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  input: {
    agentKeyHash: string;
    perTransactionAda: number;
    periodBudgetAda: number;
    budgetIntervalMinutes: number;
    recipients: string[];
    fundingAda: number;
  },
  onProgress?: TransactionProgressCallback,
): Promise<{ definition: VaultDefinition; transactions: PublicTx[] }> {
  const ownerAddress = await wallet.getChangeAddress();
  const owner = credentialFor(ownerAddress);
  if (!/^[0-9a-f]{56}$/i.test(input.agentKeyHash)) throw new Error("Agent key hash must be 56 hexadecimal characters");
  if (input.recipients.length === 0) throw new Error("Add at least one authorized recipient");
  const first = await seedAndCollateral(wallet, provider);
  const settingsParams = {
    seedUtxo: first.seed.input,
    proposeAuth: owner,
    applyAuth: owner,
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const settingsScript = settingsScriptFor(settingsParams);
  const settingsPolicy = resolveScriptHash(settingsScript.code, settingsScript.version);
  const settingsDatum = {
    current: walletConfigToData({ members: [input.agentKeyHash], threshold: 1 }),
    next: null,
    nextApply: null,
  };
  const settingsTx = await buildAgentVaultSettingsTx({
    txBuilder: await newTxBuilder(provider), settingsParams, seedUtxo: first.seed, datum: settingsDatum,
    outputIndex: 0, utxos: first.utxos, changeAddress: ownerAddress,
    collateralUtxo: first.collateral, applyAuth: owner, network: NETWORK,
  });
  const settingsTxHash = await submit(wallet, provider, settingsTx, onProgress);
  const settingsUtxo = await findOutput(provider, settingsTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === settingsPolicy + SETTINGS_TOKEN_NAME), onProgress);
  assertAuthenticSettingsUtxo({ utxo: settingsUtxo, script: settingsScript, networkId: 0 });

  const postSettingsUtxos = await waitForAddressUtxoConvergence(provider, ownerAddress, settingsTxHash, onProgress);
  const vaultSeed = postSettingsUtxos.find((utxo) => utxo.input.txHash !== settingsTxHash);
  if (!vaultSeed) throw new Error("No fresh Owner UTxO is available for Vault minting");
  const coreParams = {
    seedUtxo: vaultSeed.input,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: AGENTVAULT_TOKEN_NAME,
    admin: owner,
  };
  const coreScript = agentVaultScript(coreParams);
  const walletHash = resolveScriptHash(coreScript.code, coreScript.version);
  const policies = buildAgentVaultPolicies({
    walletHash,
    walletTokenName: AGENTVAULT_TOKEN_NAME,
    perTransactionBound: Math.round(input.perTransactionAda * ADA),
    budgetInterval: Math.round(input.budgetIntervalMinutes * 60_000),
    budgetLimit: Math.round(input.periodBudgetAda * ADA),
    authorizedRecipients: input.recipients,
  });
  const datum = policiesToWalletDatum(policies);
  const mintResources = await ownerWalletResources(
    wallet,
    provider,
    ownerAddress,
    new Set([utxoReference(vaultSeed)]),
  );
  const mintTx = await buildAgentVaultMintTx({
    txBuilder: await newTxBuilder(provider), coreParams, walletTokenName: AGENTVAULT_TOKEN_NAME,
    seedUtxo: vaultSeed, datum, outputIndex: 0, utxos: mintResources.utxos,
    changeAddress: ownerAddress, collateralUtxo: mintResources.collateral, admin: owner,
    registerScripts: Object.values(policies), network: NETWORK,
  });
  const mintTxHash = await submit(wallet, provider, mintTx, onProgress);
  const vaultPolicy = walletHash;
  let vaultUtxo = await findOutput(provider, mintTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === assetUnit(vaultPolicy)), onProgress);

  await waitForAddressUtxoConvergence(provider, ownerAddress, mintTxHash, onProgress);
  const fundingAda = Math.max(2, input.fundingAda);
  const fundingResources = await ownerWalletResources(wallet, provider, ownerAddress);
  const fundingTx = await buildWalletDepositTx({
    txBuilder: await newTxBuilder(provider), script: coreScript, walletUtxo: vaultUtxo,
    datum, deposit: [lovelace(Math.round(fundingAda * ADA))], outputIndex: 0,
    utxos: fundingResources.utxos, changeAddress: ownerAddress,
    collateralUtxo: fundingResources.collateral, network: NETWORK,
  });
  const fundingTxHash = await submit(wallet, provider, fundingTx, onProgress);
  vaultUtxo = await findOutput(provider, fundingTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === assetUnit(vaultPolicy)), onProgress);

  const definition: VaultDefinition = {
    ownerAddress,
    settingsSeedTx: first.seed.input.txHash,
    settingsSeedIndex: first.seed.input.outputIndex,
    vaultSeedTx: vaultSeed.input.txHash,
    vaultSeedIndex: vaultSeed.input.outputIndex,
    settingsTx: settingsTxHash,
    mintTx: mintTxHash,
    fundingTx: fundingTxHash,
    agentKeyHash: input.agentKeyHash,
    perTransactionAda: input.perTransactionAda,
    periodBudgetAda: input.periodBudgetAda,
    budgetIntervalMinutes: input.budgetIntervalMinutes,
    recipients: input.recipients,
  };
  return {
    definition,
    transactions: [
      { hash: settingsTxHash, label: "Settings UTxO created", status: "confirmed", verified: true },
      { hash: mintTxHash, label: "Vault minted", status: "confirmed", verified: true },
      { hash: fundingTxHash, label: `Vault funded with ${fundingAda} tADA`, status: "confirmed", verified: true },
    ],
  };
}

async function resolveConfirmedSettings(
  provider: BlockfrostProvider,
  settingsTxHash: string,
  ownerAddress: string,
): Promise<{ seed: UTxO; settingsPolicy: string; settingsUtxo: UTxO }> {
  const tx = await provider.fetchTxInfo(settingsTxHash);
  const owner = credentialFor(ownerAddress);
  for (const candidate of tx.inputs) {
    const inputReference = providerInputReference(candidate);
    if (!inputReference) continue;
    const inputUtxo = (await provider.fetchUTxOs(inputReference.txHash))
      .find((utxo) => utxo.input.outputIndex === inputReference.outputIndex);
    if (!inputUtxo || inputUtxo.output.address !== ownerAddress) continue;
    const settingsScript = settingsScriptFor({
      seedUtxo: inputReference,
      proposeAuth: owner,
      applyAuth: owner,
      applyDelay: 0,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const settingsPolicy = resolveScriptHash(settingsScript.code, settingsScript.version);
    const settingsUtxo = (await provider.fetchUTxOs(settingsTxHash)).find((utxo) =>
      utxo.output.amount.some((asset) => asset.unit === settingsPolicy + SETTINGS_TOKEN_NAME));
    if (settingsUtxo) {
      assertAuthenticSettingsUtxo({ utxo: settingsUtxo, script: settingsScript, networkId: 0 });
      return { seed: inputUtxo, settingsPolicy, settingsUtxo };
    }
  }
  throw new Error("Confirmed Settings transaction does not belong to the connected Owner wallet");
}

async function resolveConfirmedVault(
  provider: BlockfrostProvider,
  settingsTxHash: string,
  mintTxHash: string,
  ownerAddress: string,
): Promise<{
  settings: { seed: UTxO; settingsPolicy: string; settingsUtxo: UTxO };
  vaultSeed: UTxO;
  coreScript: PlutusScript;
  walletHash: string;
  vaultUtxo: UTxO;
}> {
  const settings = await resolveConfirmedSettings(provider, settingsTxHash, ownerAddress);
  const mintTx = await provider.fetchTxInfo(mintTxHash);
  const mintOutputs = await provider.fetchUTxOs(mintTxHash);
  for (const candidate of mintTx.inputs) {
    const inputReference = providerInputReference(candidate);
    if (!inputReference) continue;
    const vaultSeed = (await provider.fetchUTxOs(inputReference.txHash))
      .find((utxo) => utxo.input.outputIndex === inputReference.outputIndex);
    if (!vaultSeed || vaultSeed.output.address !== ownerAddress) continue;
    const coreParams = {
      seedUtxo: inputReference,
      settingsPolicy: settings.settingsPolicy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: AGENTVAULT_TOKEN_NAME,
      admin: credentialFor(ownerAddress),
    };
    const coreScript = agentVaultScript(coreParams);
    const walletHash = resolveScriptHash(coreScript.code, coreScript.version);
    const mintedVaultUtxo = mintOutputs.find((utxo) =>
      utxo.output.address === smartWalletScriptAddress(coreScript, 0)
      && utxo.output.amount.some((asset) => asset.unit === assetUnit(walletHash)));
    if (!mintedVaultUtxo) continue;
    const vaultAddress = smartWalletScriptAddress(coreScript, 0);
    const liveVaultUtxo = (await provider.fetchAddressUTxOs(vaultAddress)).find((utxo) =>
      utxo.output.amount.some((asset) => asset.unit === assetUnit(walletHash)));
    if (liveVaultUtxo) return { settings, vaultSeed, coreScript, walletHash, vaultUtxo: liveVaultUtxo };
  }
  throw new Error("Confirmed Vault mint does not belong to the connected Owner wallet");
}

export async function resumeVaultFunding(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  input: {
    settingsTxHash: string;
    mintTxHash: string;
    agentKeyHash: string;
    perTransactionAda: number;
    periodBudgetAda: number;
    budgetIntervalMinutes: number;
    recipients: string[];
    fundingAda: number;
  },
  onProgress?: TransactionProgressCallback,
): Promise<{ definition: VaultDefinition; transactions: PublicTx[] }> {
  const ownerAddress = await wallet.getChangeAddress();
  if (!/^[0-9a-f]{56}$/i.test(input.agentKeyHash)) throw new Error("Agent key hash must be 56 hexadecimal characters");
  if (input.recipients.length === 0) throw new Error("Add at least one authorized recipient");
  if (!/^[0-9a-f]{64}$/i.test(input.settingsTxHash) || !/^[0-9a-f]{64}$/i.test(input.mintTxHash)) {
    throw new Error("Settings and Vault mint transaction hashes must be 64 hexadecimal characters");
  }
  await waitForAddressUtxoConvergence(provider, ownerAddress, input.mintTxHash, onProgress);
  const confirmed = await resolveConfirmedVault(provider, input.settingsTxHash, input.mintTxHash, ownerAddress);
  const datum = decodeWalletDatum(confirmed.vaultUtxo);
  const expectedPolicies = buildAgentVaultPolicies({
    walletHash: confirmed.walletHash,
    walletTokenName: AGENTVAULT_TOKEN_NAME,
    perTransactionBound: Math.round(input.perTransactionAda * ADA),
    budgetInterval: Math.round(input.budgetIntervalMinutes * 60_000),
    budgetLimit: Math.round(input.periodBudgetAda * ADA),
    authorizedRecipients: input.recipients,
  });
  const expectedDatum = policiesToWalletDatum(expectedPolicies);
  const actualHashes = datum.spenders.map((entry) => entry.scriptHash).join(",");
  const expectedHashes = expectedDatum.spenders.map((entry) => entry.scriptHash).join(",");
  if (actualHashes !== expectedHashes) throw new Error("Confirmed Vault datum does not match the requested policy configuration");
  // The funding transaction may already be confirmed when the browser session
  // is interrupted after signing. Hydrate that authenticated state instead of
  // building a second deposit transaction. resolveConfirmedVault has already
  // checked the script address and Vault NFT, while the datum hash list above
  // checks the requested policy configuration.
  if (lovelaceOf(confirmed.vaultUtxo) > 2 * ADA) {
    const fundingTxHash = confirmed.vaultUtxo.input.txHash;
    const definition: VaultDefinition = {
      ownerAddress,
      settingsSeedTx: confirmed.settings.seed.input.txHash,
      settingsSeedIndex: confirmed.settings.seed.input.outputIndex,
      vaultSeedTx: confirmed.vaultSeed.input.txHash,
      vaultSeedIndex: confirmed.vaultSeed.input.outputIndex,
      settingsTx: input.settingsTxHash,
      mintTx: input.mintTxHash,
      fundingTx: fundingTxHash,
      agentKeyHash: input.agentKeyHash,
      perTransactionAda: input.perTransactionAda,
      periodBudgetAda: input.periodBudgetAda,
      budgetIntervalMinutes: input.budgetIntervalMinutes,
      recipients: input.recipients,
    };
    return {
      definition,
      transactions: [
        { hash: input.settingsTxHash, label: "Settings UTxO reused", status: "confirmed", verified: true },
        { hash: input.mintTxHash, label: "Vault mint reused", status: "confirmed", verified: true },
        { hash: fundingTxHash, label: "Vault funding already confirmed; duplicate deposit skipped", status: "confirmed", verified: true },
      ],
    };
  }
  const fundingAda = Math.max(2, input.fundingAda);
  const fundingResources = await ownerWalletResources(wallet, provider, ownerAddress);
  const fundingTx = await buildWalletDepositTx({
    txBuilder: await newTxBuilder(provider), script: confirmed.coreScript, walletUtxo: confirmed.vaultUtxo,
    datum, deposit: [lovelace(Math.round(fundingAda * ADA))], outputIndex: 0,
    utxos: fundingResources.utxos, changeAddress: ownerAddress,
    collateralUtxo: fundingResources.collateral, network: NETWORK,
  });
  const fundingTxHash = await submit(wallet, provider, fundingTx, onProgress);
  await findOutput(provider, fundingTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === assetUnit(confirmed.walletHash)), onProgress);
  const definition: VaultDefinition = {
    ownerAddress,
    settingsSeedTx: confirmed.settings.seed.input.txHash,
    settingsSeedIndex: confirmed.settings.seed.input.outputIndex,
    vaultSeedTx: confirmed.vaultSeed.input.txHash,
    vaultSeedIndex: confirmed.vaultSeed.input.outputIndex,
    settingsTx: input.settingsTxHash,
    mintTx: input.mintTxHash,
    fundingTx: fundingTxHash,
    agentKeyHash: input.agentKeyHash,
    perTransactionAda: input.perTransactionAda,
    periodBudgetAda: input.periodBudgetAda,
    budgetIntervalMinutes: input.budgetIntervalMinutes,
    recipients: input.recipients,
  };
  return {
    definition,
    transactions: [
      { hash: input.settingsTxHash, label: "Settings UTxO reused", status: "confirmed", verified: true },
      { hash: input.mintTxHash, label: "Vault mint reused", status: "confirmed", verified: true },
      { hash: fundingTxHash, label: `Vault funded with ${fundingAda} tADA`, status: "confirmed", verified: true },
    ],
  };
}

export async function resumeVault(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  input: {
    settingsTxHash: string;
    agentKeyHash: string;
    perTransactionAda: number;
    periodBudgetAda: number;
    budgetIntervalMinutes: number;
    recipients: string[];
    fundingAda: number;
  },
  onProgress?: TransactionProgressCallback,
): Promise<{ definition: VaultDefinition; transactions: PublicTx[] }> {
  const ownerAddress = await wallet.getChangeAddress();
  const owner = credentialFor(ownerAddress);
  if (!/^[0-9a-f]{56}$/i.test(input.agentKeyHash)) throw new Error("Agent key hash must be 56 hexadecimal characters");
  if (input.recipients.length === 0) throw new Error("Add at least one authorized recipient");
  if (!/^[0-9a-f]{64}$/i.test(input.settingsTxHash)) throw new Error("Settings transaction hash must be 64 hexadecimal characters");
  const confirmedSettings = await resolveConfirmedSettings(provider, input.settingsTxHash, ownerAddress);
  const postSettingsUtxos = await waitForAddressUtxoConvergence(provider, ownerAddress, input.settingsTxHash, onProgress);
  const vaultSeed = postSettingsUtxos
    .filter((utxo) => utxo.input.txHash !== input.settingsTxHash)
    .find((utxo) => lovelaceOf(utxo) >= 2 * ADA);
  if (!vaultSeed) throw new Error("No fresh Owner UTxO is available to resume Vault minting");
  const coreParams = {
    seedUtxo: vaultSeed.input,
    settingsPolicy: confirmedSettings.settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: AGENTVAULT_TOKEN_NAME,
    admin: owner,
  };
  const coreScript = agentVaultScript(coreParams);
  const walletHash = resolveScriptHash(coreScript.code, coreScript.version);
  const policies = buildAgentVaultPolicies({
    walletHash,
    walletTokenName: AGENTVAULT_TOKEN_NAME,
    perTransactionBound: Math.round(input.perTransactionAda * ADA),
    budgetInterval: Math.round(input.budgetIntervalMinutes * 60_000),
    budgetLimit: Math.round(input.periodBudgetAda * ADA),
    authorizedRecipients: input.recipients,
  });
  const datum = policiesToWalletDatum(policies);
  const mintResources = await ownerWalletResources(
    wallet,
    provider,
    ownerAddress,
    new Set([utxoReference(vaultSeed)]),
  );
  const mintTx = await buildAgentVaultMintTx({
    txBuilder: await newTxBuilder(provider), coreParams, walletTokenName: AGENTVAULT_TOKEN_NAME,
    seedUtxo: vaultSeed, datum, outputIndex: 0, utxos: mintResources.utxos,
    changeAddress: ownerAddress, collateralUtxo: mintResources.collateral, admin: owner,
    registerScripts: Object.values(policies), network: NETWORK,
  });
  const mintTxHash = await submit(wallet, provider, mintTx, onProgress);
  let vaultUtxo = await findOutput(provider, mintTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === assetUnit(walletHash)), onProgress);
  const fundingAda = Math.max(2, input.fundingAda);
  await waitForAddressUtxoConvergence(provider, ownerAddress, mintTxHash, onProgress);
  const fundingResources = await ownerWalletResources(wallet, provider, ownerAddress);
  const fundingTx = await buildWalletDepositTx({
    txBuilder: await newTxBuilder(provider), script: coreScript, walletUtxo: vaultUtxo,
    datum, deposit: [lovelace(Math.round(fundingAda * ADA))], outputIndex: 0,
    utxos: fundingResources.utxos, changeAddress: ownerAddress,
    collateralUtxo: fundingResources.collateral, network: NETWORK,
  });
  const fundingTxHash = await submit(wallet, provider, fundingTx, onProgress);
  vaultUtxo = await findOutput(provider, fundingTxHash, (utxo) =>
    utxo.output.amount.some((asset) => asset.unit === assetUnit(walletHash)), onProgress);
  const definition: VaultDefinition = {
    ownerAddress,
    settingsSeedTx: confirmedSettings.seed.input.txHash,
    settingsSeedIndex: confirmedSettings.seed.input.outputIndex,
    vaultSeedTx: vaultSeed.input.txHash,
    vaultSeedIndex: vaultSeed.input.outputIndex,
    settingsTx: input.settingsTxHash,
    mintTx: mintTxHash,
    fundingTx: fundingTxHash,
    agentKeyHash: input.agentKeyHash,
    perTransactionAda: input.perTransactionAda,
    periodBudgetAda: input.periodBudgetAda,
    budgetIntervalMinutes: input.budgetIntervalMinutes,
    recipients: input.recipients,
  };
  return {
    definition,
    transactions: [
      { hash: input.settingsTxHash, label: "Settings UTxO resumed", status: "confirmed", verified: true },
      { hash: mintTxHash, label: "Vault minted", status: "confirmed", verified: true },
      { hash: fundingTxHash, label: `Vault funded with ${fundingAda} tADA`, status: "confirmed", verified: true },
    ],
  };
}

export async function hydrateVault(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  definition: VaultDefinition,
): Promise<VaultRuntime> {
  const ownerAddress = definition.ownerAddress;
  const owner = credentialFor(ownerAddress);
  const settingsSeed = inputAt(await provider.fetchUTxOs(definition.settingsSeedTx), definition.settingsSeedTx, definition.settingsSeedIndex);
  const vaultSeed = inputAt(await provider.fetchUTxOs(definition.vaultSeedTx), definition.vaultSeedTx, definition.vaultSeedIndex);
  const settingsParams = {
    seedUtxo: settingsSeed.input,
    proposeAuth: owner,
    applyAuth: owner,
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const settingsScript = settingsScriptFor(settingsParams);
  const settingsPolicy = resolveScriptHash(settingsScript.code, settingsScript.version);
  const settingsAddress = settingsScriptAddress(settingsScript, 0);
  const settingsUtxo = await fetchAuthenticatedSettingsUtxo(provider, settingsScript);
  const settingsState = decodeSettingsAuthorizationState(settingsUtxo.output.plutusData ?? "");
  const settingsCurrentKeyHash = settingsState.currentKeyHash;
  const coreParams = {
    seedUtxo: vaultSeed.input,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: AGENTVAULT_TOKEN_NAME,
    admin: owner,
  };
  const coreScript = agentVaultScript(coreParams);
  const walletHash = resolveScriptHash(coreScript.code, coreScript.version);
  const policies = buildAgentVaultPolicies({
    walletHash,
    walletTokenName: AGENTVAULT_TOKEN_NAME,
    perTransactionBound: Math.round(definition.perTransactionAda * ADA),
    budgetInterval: Math.round(definition.budgetIntervalMinutes * 60_000),
    budgetLimit: Math.round(definition.periodBudgetAda * ADA),
    authorizedRecipients: definition.recipients,
  });
  const vaultAddress = smartWalletScriptAddress(coreScript, 0);
  const vaultUtxo = (await provider.fetchAddressUTxOs(vaultAddress)).find((utxo) =>
    utxo.output.amount.some((asset) => asset.unit === assetUnit(walletHash)));
  if (!vaultUtxo) throw new Error("No live Vault UTxO found at the derived script address");
  const datum = decodeWalletDatum(vaultUtxo);
  const state = stateFromDatum(datum, resolveScriptHash(policies.cumulativeBudget.code, policies.cumulativeBudget.version));
  return {
    definition,
    ownerAddress,
    ownerCredential: owner,
    settingsScript,
    settingsPolicy,
    settingsAddress,
    settingsUtxo,
    settingsCurrentKeyHash,
    settingsNextApply: settingsState.nextApply,
    coreParams,
    coreScript,
    walletHash,
    vaultAddress,
    vaultUtxo,
    policies,
    datum,
    period: state.period,
    accumulatedSpend: state.accumulatedSpend,
  };
}

export async function payFromVault(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  runtime: VaultRuntime,
  amountAda: number,
  recipient: string,
  onProgress?: TransactionProgressCallback,
): Promise<PublicTx> {
  const amount = Math.round(amountAda * ADA);
  if (!runtime.definition.recipients.includes(recipient)) throw new Error("Recipient is not in the authorized allow-list");
  if (amount <= 0 || amount > lovelaceOf(runtime.vaultUtxo)) throw new Error("Payment amount is outside the available Vault balance");
  const tip = readPreprodTip(await provider.fetchLatestBlock());
  const now = tip.timeMs;
  const budgetIntervalMs = Math.round(runtime.definition.budgetIntervalMinutes * 60_000);
  const spendWindow = nextSpendValidityWindow(now, tip.slot, budgetIntervalMs);
  const nextSpend = runtime.period === spendWindow.periodEndMs ? runtime.accumulatedSpend + amount : amount;
  const cumulativeHash = resolveScriptHash(runtime.policies.cumulativeBudget.code, runtime.policies.cumulativeBudget.version);
  const nextDatum = datumWithState(runtime.datum, cumulativeHash, spendWindow.periodEndMs, nextSpend);
  const remaining = subtractLovelace(runtime.vaultUtxo.output.amount, amount);
  const agentAddress = await wallet.getChangeAddress();
  const agentResources = await agentWalletResources(wallet, provider, agentAddress);
  const unsigned = await buildAgentVaultSpendTx({
    txBuilder: await newTxBuilder(provider), coreParams: runtime.coreParams,
    walletUtxo: runtime.vaultUtxo, settingsUtxo: runtime.settingsUtxo, datum: nextDatum,
    payoutAddress: recipient, payoutAmount: [lovelace(amount)], changeAmount: remaining, outputIndex: 0,
    utxos: agentResources.feeUtxos, changeAddress: agentAddress,
    collateralUtxo: agentResources.collateral, signers: [runtime.definition.agentKeyHash],
    spenderScripts: Object.values(runtime.policies), invalidBeforeSlot: spendWindow.invalidBeforeSlot,
    invalidHereafterSlot: spendWindow.invalidHereafterSlot, network: NETWORK,
  });
  // Request CIP-30 approval immediately. The signed transaction is held
  // locally while the next budget period opens, then submitted within the
  // validity interval. Waiting before signTx would prevent Eternl from ever
  // receiving the request.
  const signed = await sign(wallet, unsigned, onProgress);
  onProgress?.({ phase: "waiting-validity-window" });
  await waitForSpendValidityWindow(provider, spendWindow.invalidBeforeSlot, spendWindow.invalidHereafterSlot, onProgress);
  const hash = await submitSigned(provider, signed, onProgress);
  await confirmTransaction(provider, hash, onProgress);
  return { hash, label: `Authorized payment to ${recipient.slice(0, 14)}…`, status: "confirmed", verified: true };
}

export async function probeRejectedPayment(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  runtime: VaultRuntime,
  amountAda = runtime.definition.perTransactionAda + 1,
  onProgress?: TransactionProgressCallback,
): Promise<PublicTx> {
  if (!Number.isFinite(amountAda) || amountAda <= runtime.definition.perTransactionAda) {
    throw new Error("Rejection probe amount must exceed the configured per-transaction limit");
  }
  const amount = Math.round(amountAda * ADA);
  const tip = readPreprodTip(await provider.fetchLatestBlock());
  const agentAddress = await wallet.getChangeAddress();
  const agentResources = await agentWalletResources(wallet, provider, agentAddress);
  const unsigned = await buildAgentVaultSpendTx({
    txBuilder: await newTxBuilder(provider), coreParams: runtime.coreParams,
    walletUtxo: runtime.vaultUtxo, settingsUtxo: runtime.settingsUtxo,
    datum: runtime.datum, payoutAddress: runtime.definition.recipients[0],
    payoutAmount: [lovelace(amount)], changeAmount: subtractLovelace(runtime.vaultUtxo.output.amount, amount), outputIndex: 0,
    utxos: agentResources.feeUtxos, changeAddress: agentAddress,
    collateralUtxo: agentResources.collateral, signers: [runtime.definition.agentKeyHash],
    spenderScripts: Object.values(runtime.policies), invalidBeforeSlot: tip.slot, network: NETWORK,
  });
  onProgress?.({ phase: "preparing", message: `Evaluating ${amountAda} tADA without submission` });
  try {
    await provider.evaluateTx(unsigned);
  } catch (error) {
    const displayAmount = Number.isInteger(amountAda) ? String(amountAda) : amountAda.toFixed(2);
    const cause = rejectionCause(error);
    const technicalDetail = errorText(error);
    const evaluation: PolicyEvaluation = {
      amountAda,
      limitAda: runtime.definition.perTransactionAda,
      outcome: "rejected",
      submitted: false,
      fundsMoved: false,
      cause,
      technicalDetail,
    };
    onProgress?.({
      phase: "evaluated",
      message: technicalDetail,
      userMessage: cause === "policy"
        ? "Plutus validation rejected the transaction before submission."
        : "The Preprod provider or evaluator could not establish a Plutus rejection. No transaction was submitted.",
      failureKind: cause === "policy" ? "plutus-rejected" : "provider",
    });
    return {
      hash: "not-submitted",
      label: cause === "policy" ? `${displayAmount} tADA Plutus rejection` : `${displayAmount} tADA policy evaluation unavailable`,
      status: cause === "policy" ? "rejected" : "failed",
      reason: cause === "policy" ? rejectionReason(error) : "Provider/evaluator error; no transaction was submitted",
      verified: false,
      failureKind: cause === "policy" ? "plutus-rejected" : "provider",
      evaluation,
    };
  }
  throw new Error("The provider evaluator accepted the rejection probe; nothing was submitted");
}

export async function proposeRevoke(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  runtime: VaultRuntime,
  onProgress?: TransactionProgressCallback,
): Promise<PublicTx> {
  const clock = await provider.fetchLatestBlock();
  const ownerValue = walletConfigToData({ members: [runtime.ownerCredential.hash], threshold: 1 });
  const agentValue = walletConfigToData({ members: [runtime.definition.agentKeyHash], threshold: 1 });
  const ownerResources = await ownerWalletResources(wallet, provider, runtime.ownerAddress);
  const unsigned = await buildProposeTx({
    txBuilder: await newTxBuilder(provider), script: runtime.settingsScript, settingsUtxo: runtime.settingsUtxo,
    datum: { current: agentValue, next: null, nextApply: null }, newValue: ownerValue,
    now: Number(clock.time) * 1_000, outputIndex: 0, utxos: ownerResources.utxos,
    changeAddress: runtime.ownerAddress, collateralUtxo: ownerResources.collateral, proposeAuth: runtime.ownerCredential,
    applyDelay: 0, ttlMs: OWNER_PROPOSAL_TTL_MS, network: NETWORK,
  });
  const hash = await submit(wallet, provider, unsigned, onProgress);
  await confirmTransaction(provider, hash, onProgress);
  return { hash, label: "Agent revocation proposed", status: "confirmed", verified: true };
}

export async function applyRevoke(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  runtime: VaultRuntime,
  onProgress?: TransactionProgressCallback,
): Promise<PublicTx> {
  // The proposal consumes the previous Settings output. Rehydrate from the
  // selected Vault definition immediately before building so Apply can never
  // reuse a Settings UTxO belonging to an earlier proposal or another Vault.
  const currentRuntime = await hydrateVault(wallet, provider, runtime.definition);
  const settingsUtxo = currentRuntime.settingsUtxo;
  const settingsDatum = settingsUtxo.output.plutusData ?? "";
  assertAuthenticSettingsUtxo({ utxo: settingsUtxo, script: currentRuntime.settingsScript, networkId: 0 });
  if (!settingsDatum) throw new Error("Authenticated Settings UTxO has no inline datum");
  const settingsState = decodeSettingsAuthorizationState(settingsDatum);
  const nextApply = settingsState.nextApply;
  if (nextApply === null) {
      const status = settingsState.currentKeyHash === currentRuntime.ownerCredential.hash.toLowerCase()
        ? "Agent authorization is already revoked; Settings currently authorizes Owner"
        : "No pending revocation exists in the current Settings UTxO";
      throw new Error(status);
  }
  if (settingsState.currentKeyHash !== currentRuntime.definition.agentKeyHash.toLowerCase()) {
    throw new Error("Current Settings datum does not authorize the selected Agent for this Vault");
  }
  const clock = await provider.fetchLatestBlock();
  const chainTime = Number(clock.time) * 1_000;
  if (!Number.isSafeInteger(chainTime)) throw new Error("Preprod provider returned an invalid chain timestamp");
  if (chainTime < nextApply) throw new Error(`Revocation timelock active for ${Math.ceil((nextApply - chainTime) / 1000)} seconds`);
  const ownerResources = await ownerWalletResources(wallet, provider, currentRuntime.ownerAddress);
  const unsigned = await buildApplyTx({
    txBuilder: await newTxBuilder(provider), script: currentRuntime.settingsScript, settingsUtxo,
    datum: {
      current: walletConfigToData({ members: [currentRuntime.definition.agentKeyHash], threshold: 1 }),
      next: walletConfigToData({ members: [currentRuntime.ownerCredential.hash], threshold: 1 }), nextApply,
    }, now: chainTime, outputIndex: 0, utxos: ownerResources.utxos,
    changeAddress: currentRuntime.ownerAddress, collateralUtxo: ownerResources.collateral, applyAuth: currentRuntime.ownerCredential,
    network: NETWORK,
  });
  const hash = await submit(wallet, provider, unsigned, onProgress);
  await confirmTransaction(provider, hash, onProgress);
  return { hash, label: "Agent revocation applied", status: "confirmed", verified: true };
}

export async function updateRecipients(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  runtime: VaultRuntime,
  recipients: string[],
  onProgress?: TransactionProgressCallback,
): Promise<PublicTx> {
  if (!recipients.length) throw new Error("At least one authorized recipient is required");
  const nextPolicies = buildAgentVaultPolicies({
    walletHash: runtime.walletHash, walletTokenName: AGENTVAULT_TOKEN_NAME,
    perTransactionBound: Math.round(runtime.definition.perTransactionAda * ADA),
    budgetInterval: Math.round(runtime.definition.budgetIntervalMinutes * 60_000),
    budgetLimit: Math.round(runtime.definition.periodBudgetAda * ADA), authorizedRecipients: recipients,
  });
  const nextDatum = policiesToWalletDatum(nextPolicies);
  const currentState = stateFromDatum(runtime.datum, resolveScriptHash(runtime.policies.cumulativeBudget.code, runtime.policies.cumulativeBudget.version));
  const nextCumulativeHash = resolveScriptHash(nextPolicies.cumulativeBudget.code, nextPolicies.cumulativeBudget.version);
  const preservedDatum = datumWithState(nextDatum, nextCumulativeHash, currentState.period, currentState.accumulatedSpend);
  const ownerResources = await ownerWalletResources(wallet, provider, runtime.ownerAddress);
  const unsigned = await buildAgentVaultUpdatePermissionsTx({
    txBuilder: await newTxBuilder(provider), coreParams: runtime.coreParams, walletUtxo: runtime.vaultUtxo,
    newDatum: preservedDatum, outputIndex: 0, utxos: ownerResources.utxos, changeAddress: runtime.ownerAddress,
    collateralUtxo: ownerResources.collateral, admin: runtime.ownerCredential, topUpLovelace: 0n,
    registerScripts: [nextPolicies.recipients],
    deregisterScripts: [runtime.policies.recipients],
    network: NETWORK,
  });
  const hash = await submit(wallet, provider, unsigned, onProgress);
  await confirmTransaction(provider, hash, onProgress);
  return { hash, label: "Recipient allow-list updated", status: "confirmed", verified: true };
}

export async function closeVault(
  wallet: BrowserWallet,
  provider: BlockfrostProvider,
  runtime: VaultRuntime,
  onProgress?: TransactionProgressCallback,
): Promise<PublicTx> {
  const ownerResources = await ownerWalletResources(wallet, provider, runtime.ownerAddress);
  const unsigned = await buildAgentVaultCloseTx({
    txBuilder: await newTxBuilder(provider), coreParams: runtime.coreParams, walletTokenName: AGENTVAULT_TOKEN_NAME,
    walletUtxo: runtime.vaultUtxo, utxos: ownerResources.utxos, changeAddress: runtime.ownerAddress,
    collateralUtxo: ownerResources.collateral, admin: runtime.ownerCredential,
    deregisterScripts: Object.values(runtime.policies), network: NETWORK,
  });
  const hash = await submit(wallet, provider, unsigned, onProgress);
  await confirmTransaction(provider, hash, onProgress);
  return { hash, label: "Vault closed; funds recovered by Owner", status: "confirmed", verified: true };
}

export function publicVaultSnapshot(runtime: VaultRuntime) {
  const vaultBalance = lovelaceOf(runtime.vaultUtxo) / ADA;
  return {
    vaultBalance,
    perTransactionAda: runtime.definition.perTransactionAda,
    periodBudgetAda: runtime.definition.periodBudgetAda,
    accumulatedSpendAda: runtime.accumulatedSpend / ADA,
    availableBudgetAda: Math.max(0, runtime.definition.periodBudgetAda - runtime.accumulatedSpend / ADA),
    period: runtime.period,
    settingsAddress: runtime.settingsAddress,
    vaultAddress: runtime.vaultAddress,
    walletHash: runtime.walletHash,
    settingsPolicy: runtime.settingsPolicy,
  };
}

export function txExplorerUrl(hash: string): string {
  return `https://preprod.cardanoscan.io/transaction/${hash}`;
}

/** Verify a persisted public transaction against the configured Preprod provider. */
export async function verifyPublicTransaction(provider: BlockfrostProvider, hash: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/i.test(hash)) return false;
  try {
    await provider.fetchTxInfo(hash);
    return true;
  } catch {
    return false;
  }
}

export function toData(value: unknown): Data {
  return value as Data;
}
