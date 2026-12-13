/**
 * AgentVault's MeshJS transaction boundary.
 *
 * ContractsLibrary supplies the transaction builders and delegated policies;
 * this module supplies AgentVault's locally built core script, its mandatory
 * policy set, and authenticity checks for Settings reference inputs.
 */

import {
  applyAuthorization,
  addressToData,
  buildLaunchTx,
  buildWalletCloseTx,
  buildWalletSpendTx,
  buildWalletUpdatePermissionsTx,
  finalizeTx,
  networkIdOf,
  registerWithdrawalScript,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  spendingPeriodStateToData,
  smartWalletScriptAddress,
  walletParamsToData,
  walletDatumToData,
  walletMintRedeemer,
  type Credential,
  type DelegatedScript,
  type MintParams as SettingsMintParams,
  type SettingsParams,
  type SpendingPeriodState,
  type WalletCloseParams,
  type WalletDatum,
  type WalletMintParams,
  type WalletParams,
  type WalletSpendParams,
  type WalletUpdatePermissionsParams,
} from "@contracts-library/meshjs";
import {
  deserializeDatum,
  mConStr0,
  mConStr1,
  resolveScriptHash,
  type Data,
  type PlutusScript,
  type UTxO,
} from "@meshsdk/core";
import { applyParamsToScript } from "@meshsdk/core-cst";

import { bundledBlueprint, findValidator } from "./contract.js";

/** The exact ContractsLibrary release selected for MeshJS 1.9.2. */
export const CONTRACTS_LIBRARY_VERSION = "0.1.0" as const;
export const AGENTVAULT_TOKEN_NAME = "6167656e747661756c74";

const LOCAL_COMPONENT_HASHES = {
  perTransaction:
    "a9a8e53cb135b9c701f2c91dd8c54fb35b7aa5ed8c30a212be5b57fb",
  cumulativeBudget:
    "3d93a0a3850d90b6f55ad7c5f61f5653704d1a760081baf763e47ba9",
  recipients: "b532fe948b8be724941103383aed15de9ab8cacabe6c5f66012c9bc1",
} as const;

export type AgentVaultPolicyConfig = {
  walletHash: string;
  walletTokenName: string;
  perTransactionBound: number;
  budgetInterval: number;
  budgetLimit: number;
  authorizedRecipients: string[];
};

export type AgentVaultPolicies = {
  perTransaction: PlutusScript;
  cumulativeBudget: PlutusScript;
  recipients: PlutusScript;
};

/**
 * Return the stable reference used to compare provider and CIP-30 UTxOs.
 *
 * A wallet may report collateral as a different object instance than the
 * provider. The transaction input reference, not object identity, is the
 * authoritative join key.
 */
export function utxoReference(utxo: UTxO): string {
  return `${utxo.input.txHash}#${utxo.input.outputIndex}`;
}

function isPureAdaUtxo(utxo: UTxO): boolean {
  return utxo.output.amount.length === 1 && utxo.output.amount[0]?.unit === "lovelace";
}

/**
 * Select a current, provider-backed pure-ADA collateral UTxO.
 *
 * CIP-30 permits wallets to return an empty collateral list even while the
 * account has spendable UTxOs. In that case the current provider set is a safe
 * fallback, provided the output is pure ADA and meets the conservative
 * collateral floor. Stale wallet objects are never passed to MeshJS.
 */
export function selectCollateralUtxo(
  currentUtxos: readonly UTxO[],
  reportedCollateral: readonly UTxO[] | null | undefined,
  excludedReferences: ReadonlySet<string> = new Set<string>(),
  minimumLovelace = 5_000_000n,
): UTxO {
  const currentByReference = new Map(
    currentUtxos.map((utxo) => [utxoReference(utxo), utxo] as const),
  );
  const preferred = (reportedCollateral ?? [])
    .map((utxo) => currentByReference.get(utxoReference(utxo)))
    .filter((utxo): utxo is UTxO => utxo !== undefined);
  const preferredReferences = new Set(preferred.map(utxoReference));
  const ordered = [
    ...preferred,
    ...currentUtxos.filter((utxo) => !preferredReferences.has(utxoReference(utxo))),
  ];
  const collateral = ordered.find((utxo) => {
    if (excludedReferences.has(utxoReference(utxo)) || !isPureAdaUtxo(utxo)) return false;
    return BigInt(utxo.output.amount[0]!.quantity) >= minimumLovelace;
  });
  if (!collateral) {
    throw new Error(
      "No current pure-ADA UTxO of at least 5 tADA is available for collateral",
    );
  }
  return collateral;
}

/**
 * Return wallet inputs that are disjoint from the explicit collateral input.
 *
 * A Plutus transaction cannot spend the same UTxO as both a normal input and
 * collateral. Failing here gives a useful pre-signing error instead of the
 * ContractsLibrary `undefined.input` exception or an invalid transaction.
 */
export function selectFeeUtxos(
  currentUtxos: readonly UTxO[],
  collateral: UTxO,
  excludedReferences: ReadonlySet<string> = new Set<string>(),
): UTxO[] {
  const feeUtxos = selectNonCollateralUtxos(currentUtxos, collateral, excludedReferences);
  if (feeUtxos.length === 0) {
    throw new Error(
      "Agent wallet needs a separate current UTxO for fees in addition to collateral; configure collateral in Eternl or provide another Agent UTxO",
    );
  }
  return feeUtxos;
}

/**
 * Remove explicit collateral and any caller-owned references from a provider
 * snapshot before passing it to MeshJS `selectUtxosFrom`.
 *
 * This intentionally does not require a non-empty result: owner transactions
 * may already have an explicit seed input that pays their fee. Agent spends
 * use `selectFeeUtxos`, which adds the separate-fee-UTxO requirement.
 */
export function selectNonCollateralUtxos(
  currentUtxos: readonly UTxO[],
  collateral: UTxO,
  excludedReferences: ReadonlySet<string> = new Set<string>(),
): UTxO[] {
  const collateralReference = utxoReference(collateral);
  return currentUtxos.filter((utxo) => {
    const reference = utxoReference(utxo);
    return reference !== collateralReference && !excludedReferences.has(reference);
  });
}

/**
 * Return whether an indexed address snapshot is safe to use after a confirmed
 * transaction. Consumed references must be absent, and at least one expected
 * output must be visible when the transaction is expected to return funds to
 * that address.
 */
export function isUtxoSetConverged(
  currentUtxos: readonly UTxO[],
  consumedReferences: readonly string[],
  expectedReferences: readonly string[] = [],
): boolean {
  const currentReferences = new Set(currentUtxos.map(utxoReference));
  const consumedInputsGone = consumedReferences.every((reference) => !currentReferences.has(reference));
  const expectedOutputVisible = expectedReferences.length === 0
    || expectedReferences.some((reference) => currentReferences.has(reference));
  return consumedInputsGone && expectedOutputVisible;
}

export type SpendValidityWindow = {
  periodEndMs: number;
  invalidBeforeSlot: number;
  invalidHereafterSlot: number;
};

/**
 * Build a complete validity window for the next spending period.
 *
 * The cumulative budget validator requires both transaction bounds to remain
 * inside the same fixed period. A manually approved CIP-30 transaction can
 * outlive the remainder of the current period, so the frontend signs a
 * transaction for the next complete period and waits for its lower bound
 * before submitting it.
 */
export function nextSpendValidityWindow(
  blockTimeMs: number,
  blockSlot: number,
  intervalMs: number,
): SpendValidityWindow {
  if (!Number.isSafeInteger(blockTimeMs) || blockTimeMs < 0) {
    throw new Error("Block time must be a non-negative safe integer in milliseconds");
  }
  if (!Number.isSafeInteger(blockSlot) || blockSlot < 0) {
    throw new Error("Block slot must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
    throw new Error("Budget interval must be a positive safe integer in milliseconds");
  }

  const currentPeriodEndMs = (Math.floor(blockTimeMs / intervalMs) + 1) * intervalMs;
  const periodEndMs = currentPeriodEndMs + intervalMs;
  const startOffsetSlots = Math.max(0, Math.ceil((currentPeriodEndMs - blockTimeMs) / 1_000));
  const endOffsetSlots = Math.max(startOffsetSlots + 1, Math.floor((periodEndMs - blockTimeMs) / 1_000));

  return {
    periodEndMs,
    invalidBeforeSlot: blockSlot + startOffsetSlots,
    invalidHereafterSlot: blockSlot + endOffsetSlots - 1,
  };
}

type DecodedDatumNode =
  | { constructor: number | bigint | string; fields: unknown[] }
  | { map: Array<{ k: unknown; v: unknown }> }
  | { list: unknown[] }
  | { int: number | bigint | string }
  | { bytes: string };

function recordAt(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid Plutus datum node at ${path}`);
  }
  return value as Record<string, unknown>;
}

function keysAre(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys.slice().sort()[index]);
}

function safeConstructor(value: unknown, path: string): number {
  if (typeof value !== "number" && typeof value !== "bigint" && typeof value !== "string") {
    throw new Error(`Invalid constructor index at ${path}`);
  }
  const alternative = Number(value);
  if (!Number.isSafeInteger(alternative) || alternative < 0) {
    throw new Error(`Invalid constructor index at ${path}`);
  }
  return alternative;
}

function safeInteger(value: unknown, path: string): bigint {
  if (typeof value !== "number" && typeof value !== "bigint" && typeof value !== "string") {
    throw new Error(`Invalid integer at ${path}`);
  }
  try {
    return BigInt(value);
  } catch {
    throw new Error(`Invalid integer at ${path}`);
  }
}

/**
 * Decode the optional `nextApply` field from the authenticated Settings datum.
 *
 * The Settings schema stores the pending timestamp as Plutus `Some(Int)`, so
 * MeshJS returns a constructor node rather than an `{ int }` node at the
 * datum's third field. A missing or malformed option is rejected explicitly;
 * it must never be coerced to zero or another invented timestamp.
 */
export function decodeSettingsNextApply(plutusData: string): number {
  if (typeof plutusData !== "string" || plutusData.length === 0) {
    throw new Error("Settings UTxO has no inline datum");
  }

  const root = recordAt(deserializeDatum(plutusData), "$settingsDatum");
  if (!keysAre(root, ["constructor", "fields"]) || !Array.isArray(root.fields) || root.fields.length !== 3) {
    throw new Error("Settings datum has an invalid shape");
  }

  const option = recordAt(root.fields[2], "$settingsDatum.fields[2]");
  if (!keysAre(option, ["constructor", "fields"]) || !Array.isArray(option.fields)) {
    throw new Error("Settings UTxO has no pending revocation");
  }

  const alternative = safeConstructor(option.constructor, "$settingsDatum.fields[2].constructor");
  if (alternative !== 0 || option.fields.length !== 1) {
    throw new Error("Settings UTxO has no pending revocation");
  }

  const timestamp = recordAt(option.fields[0], "$settingsDatum.fields[2].fields[0]");
  if (!keysAre(timestamp, ["int"])) {
    throw new Error("Settings UTxO has an invalid pending revocation timestamp");
  }
  const value = safeInteger(timestamp.int, "$settingsDatum.fields[2].fields[0].int");
  const numericValue = Number(value);
  if (!Number.isSafeInteger(numericValue) || numericValue < 0) {
    throw new Error("Settings UTxO has an invalid pending revocation timestamp");
  }
  return numericValue;
}

/**
 * Decode the currently authorized Settings key from the authenticated datum.
 *
 * A CIP-30 wallet can still match the key originally configured as the Agent
 * after revocation. This field is the on-chain authorization state; it must be
 * checked separately from the wallet's cryptographic identity.
 */
export function decodeSettingsCurrentKeyHash(plutusData: string): string {
  if (typeof plutusData !== "string" || plutusData.length === 0) {
    throw new Error("Settings UTxO has no inline datum");
  }

  const root = recordAt(deserializeDatum(plutusData), "$settingsDatum");
  if (!keysAre(root, ["constructor", "fields"]) || !Array.isArray(root.fields) || root.fields.length !== 3) {
    throw new Error("Settings datum has an invalid shape");
  }

  const current = recordAt(root.fields[0], "$settingsDatum.fields[0]");
  if (!keysAre(current, ["constructor", "fields"]) || !Array.isArray(current.fields)) {
    throw new Error("Settings datum has an invalid current configuration");
  }
  if (safeConstructor(current.constructor, "$settingsDatum.fields[0].constructor") !== 0 || current.fields.length !== 2) {
    throw new Error("Settings datum has an invalid current configuration");
  }

  const members = recordAt(current.fields[0], "$settingsDatum.fields[0].fields[0]");
  if (!keysAre(members, ["list"]) || !Array.isArray(members.list) || members.list.length !== 1) {
    throw new Error("Settings datum has an invalid current member set");
  }
  const member = recordAt(members.list[0], "$settingsDatum.fields[0].fields[0].list[0]");
  if (!keysAre(member, ["bytes"]) || typeof member.bytes !== "string" || !/^[0-9a-f]{56}$/i.test(member.bytes)) {
    throw new Error("Settings datum has an invalid current member hash");
  }

  const threshold = recordAt(current.fields[1], "$settingsDatum.fields[0].fields[1]");
  if (!keysAre(threshold, ["int"]) || safeInteger(threshold.int, "$settingsDatum.fields[0].fields[1].int") !== 1n) {
    throw new Error("Settings datum has an unsupported current threshold");
  }
  return member.bytes.toLowerCase();
}

export type SettingsAuthorizationState = {
  currentKeyHash: string;
  nextApply: number | null;
};

/**
 * Decode the authorization state from one authenticated Settings datum.
 *
 * `nextApply: null` is a valid state (either an active Agent authorization or
 * an already-applied Owner authorization). It is deliberately represented as
 * `null`, never as a fabricated timestamp.
 */
export function decodeSettingsAuthorizationState(plutusData: string): SettingsAuthorizationState {
  const currentKeyHash = decodeSettingsCurrentKeyHash(plutusData);
  let nextApply: number | null = null;
  try {
    nextApply = decodeSettingsNextApply(plutusData);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "Settings UTxO has no pending revocation") {
      throw error;
    }
  }
  return { currentKeyHash, nextApply };
}

/**
 * Convert MeshJS's JSON PlutusData representation into Mesh's builder Data.
 *
 * `deserializeDatum` returns `{ constructor, fields }` / `{ int }` / `{ map }`,
 * while Mesh transaction builders consume `{ alternative, fields }`, primitive
 * integers, arrays and Maps. No node is defaulted or coerced to zero here: a
 * malformed datum must stop transaction construction before signing.
 */
function decodedDatumToMeshData(value: unknown, path = "$datum"): Data {
  const node = recordAt(value, path) as DecodedDatumNode & Record<string, unknown>;

  if (keysAre(node, ["constructor", "fields"])) {
    if (!Array.isArray(node.fields)) throw new Error(`Invalid constructor fields at ${path}`);
    return {
      alternative: safeConstructor(node.constructor, `${path}.constructor`),
      fields: node.fields.map((field, index) => decodedDatumToMeshData(field, `${path}.fields[${index}]`)),
    };
  }

  if (keysAre(node, ["map"])) {
    if (!Array.isArray(node.map)) throw new Error(`Invalid map at ${path}`);
    const entries: Array<[Data, Data]> = node.map.map((pair, index) => {
      const pairRecord = recordAt(pair, `${path}.map[${index}]`);
      if (!keysAre(pairRecord, ["k", "v"])) throw new Error(`Invalid map pair at ${path}.map[${index}]`);
      return [
        decodedDatumToMeshData(pairRecord.k, `${path}.map[${index}].k`),
        decodedDatumToMeshData(pairRecord.v, `${path}.map[${index}].v`),
      ];
    });
    return new Map(entries);
  }

  if (keysAre(node, ["list"])) {
    if (!Array.isArray(node.list)) throw new Error(`Invalid list at ${path}`);
    return node.list.map((item, index) => decodedDatumToMeshData(item, `${path}.list[${index}]`));
  }

  if (keysAre(node, ["int"])) return safeInteger(node.int, `${path}.int`);

  if (keysAre(node, ["bytes"])) {
    if (typeof node.bytes !== "string" || !/^(?:[0-9a-f]{2})*$/i.test(node.bytes)) {
      throw new Error(`Invalid byte string at ${path}.bytes`);
    }
    return node.bytes;
  }

  throw new Error(`Unsupported Plutus datum node at ${path}`);
}

function constructorData(value: Data, path: string): { alternative: number; fields: Data[] } {
  if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof Map) {
    throw new Error(`Expected constructor at ${path}`);
  }
  const candidate = value as { alternative?: unknown; fields?: unknown };
  if (typeof candidate.alternative !== "number" || !Array.isArray(candidate.fields)) {
    throw new Error(`Expected constructor at ${path}`);
  }
  return { alternative: candidate.alternative, fields: candidate.fields as Data[] };
}

function delegatedScriptsFromMap(value: Data, path: string): DelegatedScript[] {
  if (!(value instanceof Map)) throw new Error(`Expected policy map at ${path}`);
  return Array.from(value.entries()).map(([key, data], index) => {
    if (typeof key !== "string" || !/^[0-9a-f]{56}$/i.test(key)) {
      throw new Error(`Invalid policy hash at ${path}.map[${index}]`);
    }
    return { scriptHash: key.toLowerCase(), data };
  });
}

/** Decode an inline Vault datum fetched from a MeshJS-compatible provider. */
export function decodeWalletDatum(plutusData: string): WalletDatum {
  if (typeof plutusData !== "string" || plutusData.length === 0) {
    throw new Error("Vault UTxO has no inline datum CBOR");
  }
  const decoded = decodedDatumToMeshData(deserializeDatum(plutusData));
  const root = constructorData(decoded, "$datum");
  if (root.alternative !== 0 || root.fields.length !== 2) {
    throw new Error("Vault datum must be Constr 0 [spenders, depositors]");
  }
  return {
    spenders: delegatedScriptsFromMap(root.fields[0]!, "$datum.fields[0]"),
    depositors: delegatedScriptsFromMap(root.fields[1]!, "$datum.fields[1]"),
  };
}

export type AgentVaultActorConfig = {
  owner: Credential;
  agentKeyHash: string;
};

function localPolicyScript(
  validator: string,
  params: Data[],
): PlutusScript {
  if (bundledBlueprint === null) {
    throw new Error("Build on-chain first: AgentVault blueprint is unavailable");
  }
  return {
    code: applyParamsToScript(findValidator(bundledBlueprint, validator), params, "Mesh"),
    version: "V3",
  };
}

/** Parameters of the locally built AgentVault validator. */
export type AgentVaultCoreParams = WalletParams;

/** Build the three mandatory delegated policies used by the vault datum. */
export function buildAgentVaultPolicies(
  config: AgentVaultPolicyConfig,
): AgentVaultPolicies {
  assertLocalValidatorCompatibility();
  if (config.perTransactionBound <= 0) {
    throw new Error("perTransactionBound must be positive");
  }
  if (config.budgetInterval <= 0 || config.budgetLimit <= 0) {
    throw new Error("budgetInterval and budgetLimit must be positive");
  }
  if (config.authorizedRecipients.length === 0) {
    throw new Error("AgentVault requires at least one authorized recipient");
  }

  const scriptCredential = mConStr1([config.walletHash]);
  return {
    perTransaction: localPolicyScript(
      "withdrawal_scripts/lovelace_spending_limit.lovelace_spending_limit.withdraw",
      [scriptCredential, config.walletTokenName, config.perTransactionBound],
    ),
    cumulativeBudget: localPolicyScript(
      "withdrawal_scripts/lovelace_spending_period_limit.lovelace_spending_period_limit.withdraw",
      [scriptCredential, config.walletTokenName, config.budgetInterval, config.budgetLimit],
    ),
    recipients: localPolicyScript(
      "withdrawal_scripts/full_recipient_allow_list.full_recipient_allow_list.withdraw",
      [
        scriptCredential,
        config.walletTokenName,
        config.authorizedRecipients.map(addressToData),
      ],
    ),
  };
}

/** Convert policy scripts into the datum entries required by the on-chain core. */
export function policiesToWalletDatum(
  policies: AgentVaultPolicies,
): WalletDatum {
  const initialBudgetState: SpendingPeriodState = { period: 0, accSpend: 0 };
  const scriptEntry = (script: PlutusScript, data: unknown): DelegatedScript => ({
    scriptHash: resolveScriptHash(script.code, script.version),
    data: data as DelegatedScript["data"],
  });
  return {
    spenders: [
      // Role markers bind the datum layout to the three AgentVault policies.
      // The cumulative policy keeps its ContractsLibrary state unchanged.
      scriptEntry(policies.perTransaction, mConStr0([])),
      scriptEntry(
        policies.cumulativeBudget,
        spendingPeriodStateToData(initialBudgetState),
      ),
      scriptEntry(policies.recipients, mConStr1([])),
    ],
    depositors: [],
  };
}

/** Build the locally compiled, parameterized AgentVault core script. */
export function agentVaultScript(params: AgentVaultCoreParams): PlutusScript {
  if (bundledBlueprint === null) {
    throw new Error("Build on-chain first: AgentVault blueprint is unavailable");
  }
  const code = findValidator(bundledBlueprint, "agent_vault.spend");
  const paramsData = walletParamsToData(params);
  return {
    code: applyParamsToScript(code, paramsData, "Mesh"),
    version: "V3",
  };
}

/** Verify that local delegated adapters retain their audited hashes. */
export function assertLocalValidatorCompatibility(): void {
  if (bundledBlueprint === null) {
    throw new Error("Build on-chain first: AgentVault blueprint is unavailable");
  }
  const local = {
    perTransaction: resolveScriptHash(
      findValidator(
        bundledBlueprint,
        "withdrawal_scripts/lovelace_spending_limit.lovelace_spending_limit.withdraw",
      ),
      "V3",
    ),
    cumulativeBudget: resolveScriptHash(
      findValidator(
        bundledBlueprint,
        "withdrawal_scripts/lovelace_spending_period_limit.lovelace_spending_period_limit.withdraw",
      ),
      "V3",
    ),
    recipients: resolveScriptHash(
      findValidator(
        bundledBlueprint,
        "withdrawal_scripts/full_recipient_allow_list.full_recipient_allow_list.withdraw",
      ),
      "V3",
    ),
  };
  for (const [name, expected] of Object.entries(LOCAL_COMPONENT_HASHES)) {
    if (local[name as keyof typeof local] !== expected) {
      throw new Error(
        `AgentVault adapter hash mismatch for ${name}: ${local[name as keyof typeof local]} != ${expected}`,
      );
    }
  }
}

/** Reject an invalid owner/agent configuration before transaction building. */
export function assertDistinctActors(config: AgentVaultActorConfig): void {
  if (config.owner.kind === "key" && config.owner.hash === config.agentKeyHash) {
    throw new Error("AgentVault owner and delegated agent must be distinct");
  }
}

/** Verify that a Settings UTxO is the expected authenticated reference state. */
export function assertAuthenticSettingsUtxo(input: {
  utxo: UTxO;
  script: PlutusScript;
  networkId: 0 | 1;
}): void {
  const expectedAddress = settingsScriptAddress(input.script, input.networkId);
  if (input.utxo.output.address !== expectedAddress) {
    throw new Error("Settings UTxO address does not match the parameterized script");
  }
  const policyId = resolveScriptHash(input.script.code, input.script.version);
  const unit = policyId + SETTINGS_TOKEN_NAME;
  const nft = input.utxo.output.amount.find((asset) => asset.unit === unit);
  if (nft?.quantity !== "1") {
    throw new Error("Settings UTxO is missing its authentic Settings NFT");
  }
  if (input.utxo.output.plutusData === undefined) {
    throw new Error("Settings UTxO must carry an inline datum");
  }
}

/**
 * Select the live Settings output for one parameterized Vault instance.
 *
 * Providers can return outputs for several Vaults owned by the same wallet.
 * The script address and the singleton Settings NFT are therefore part of the
 * selection key; transaction history or array position is not authoritative.
 * The selected output is authenticated before it is returned.
 */
export function selectAuthenticatedSettingsUtxo(input: {
  utxos: UTxO[];
  script: PlutusScript;
  networkId: 0 | 1;
}): UTxO {
  const expectedAddress = settingsScriptAddress(input.script, input.networkId);
  const policyId = resolveScriptHash(input.script.code, input.script.version);
  const unit = policyId + SETTINGS_TOKEN_NAME;
  const candidates = input.utxos.filter((utxo) =>
    utxo.output.address === expectedAddress
      && utxo.output.amount.some((asset) => asset.unit === unit && asset.quantity === "1"),
  );
  if (candidates.length === 0) {
    throw new Error("No live authenticated Settings UTxO found for this vault");
  }
  if (candidates.length > 1) {
    throw new Error("Multiple live authenticated Settings UTxOs found for this vault");
  }
  const [selected] = candidates;
  if (!selected) throw new Error("No live authenticated Settings UTxO found for this vault");
  assertAuthenticSettingsUtxo({ utxo: selected, script: input.script, networkId: input.networkId });
  return selected;
}

export function settingsScriptFor(params: SettingsParams): PlutusScript {
  return settingsScript(params);
}

export type AgentVaultSettingsTxParams = Omit<SettingsMintParams, "script"> & {
  settingsParams: SettingsParams;
};

export async function buildAgentVaultSettingsTx(
  params: AgentVaultSettingsTxParams,
): Promise<string> {
  const { settingsParams, ...rest } = params;
  return buildLaunchTx({ ...rest, script: settingsScript(settingsParams) });
}

export type AgentVaultMintTxParams = Omit<WalletMintParams, "script"> & {
  coreParams: AgentVaultCoreParams;
};

export async function buildAgentVaultMintTx(
  params: AgentVaultMintTxParams,
): Promise<string> {
  const { coreParams, ...rest } = params;
  const script = agentVaultScript(coreParams);
  const networkId = networkIdOf(rest.network ?? "preprod");
  const policyId = resolveScriptHash(script.code, script.version);
  const scriptAddress = smartWalletScriptAddress(script, networkId);
  const required = [...rest.datum.spenders, ...rest.datum.depositors];
  const provided = new Set(
    (rest.registerScripts ?? []).map((entry) =>
      resolveScriptHash(entry.code, entry.version),
    ),
  );
  for (const entry of required) {
    if (!provided.has(entry.scriptHash)) {
      throw new Error(
        `Missing registration script for ${entry.scriptHash}: every datum ` +
          "entry must be published in the mint transaction.",
      );
    }
  }

  // ContractsLibrary 0.1.0 hard-codes 1.5 ADA for this output. AgentVault's
  // three-script inline datum needs the current protocol minimum (1.53005 ADA)
  // on Yaci DevKit, so retain the library's builder sequence while setting a
  // safe explicit value here.
  applyAuthorization(rest.txBuilder, rest.admin, rest.authorizer, networkId);
  for (const entry of rest.registerScripts ?? []) {
    registerWithdrawalScript(rest.txBuilder, entry, networkId);
  }
  rest.txBuilder
    .mintPlutusScriptV3()
    .mint("1", policyId, rest.walletTokenName)
    .mintRedeemerValue(walletMintRedeemer(rest.outputIndex))
    .mintingScript(script.code)
    .txIn(
      rest.seedUtxo.input.txHash,
      rest.seedUtxo.input.outputIndex,
      rest.seedUtxo.output.amount,
      rest.seedUtxo.output.address,
    )
    .txOut(scriptAddress, [
      { unit: "lovelace", quantity: "2000000" },
      { unit: policyId + rest.walletTokenName, quantity: "1" },
    ])
    .txOutInlineDatumValue(walletDatumToData(rest.datum));
  return finalizeTx(rest.txBuilder, {
    collateral: rest.collateralUtxo,
    changeAddress: rest.changeAddress,
    utxos: rest.utxos,
  });
}

export type AgentVaultSpendTxParams = Omit<WalletSpendParams, "script"> & {
  coreParams: AgentVaultCoreParams;
};

export async function buildAgentVaultSpendTx(
  params: AgentVaultSpendTxParams,
): Promise<string> {
  const { coreParams, ...rest } = params;
  if (!rest.collateralUtxo?.input || !rest.collateralUtxo.output) {
    throw new Error(
      "AgentVault spend requires a current collateral UTxO before transaction construction",
    );
  }
  return buildWalletSpendTx({ ...rest, script: agentVaultScript(coreParams) });
}

export type AgentVaultUpdatePermissionsTxParams = Omit<
  WalletUpdatePermissionsParams,
  "script"
> & { coreParams: AgentVaultCoreParams };

export async function buildAgentVaultUpdatePermissionsTx(
  params: AgentVaultUpdatePermissionsTxParams,
): Promise<string> {
  const { coreParams, ...rest } = params;
  return buildWalletUpdatePermissionsTx({
    ...rest,
    script: agentVaultScript(coreParams),
  });
}

export type AgentVaultCloseTxParams = Omit<WalletCloseParams, "script"> & {
  coreParams: AgentVaultCoreParams;
};

export async function buildAgentVaultCloseTx(
  params: AgentVaultCloseTxParams,
): Promise<string> {
  const { coreParams, ...rest } = params;
  return buildWalletCloseTx({ ...rest, script: agentVaultScript(coreParams) });
}
