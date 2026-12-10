/**
 * AgentVault's framework-agnostic policy registry.
 *
 * The on-chain core composes the ContractsLibrary Smart Wallet predicates.
 * These helpers parameterize the compatible v0.1.0 delegated scripts; they do
 * not submit transactions and are safe to use from a backend or a future UI.
 */

import {
  fullRecipientAllowListScript,
  lovelaceSpendingLimitScript,
  lovelaceSpendingPeriodLimitScript,
  type Credential,
  type DelegatedScript,
  type WalletDatum,
} from "@contracts-library/meshjs";
import { resolveScriptHash, type PlutusScript } from "@meshsdk/core";

/** The exact ContractsLibrary release selected for MeshJS 1.9.2. */
export const CONTRACTS_LIBRARY_VERSION = "0.1.0" as const;

export type AgentVaultPolicyConfig = {
  /** Payment credential of the AgentVault Smart Wallet. */
  walletHash: string;
  /** Wallet NFT asset name, in hex. */
  walletTokenName: string;
  /** Maximum net lovelace outflow for one transaction. */
  perTransactionBound: number;
  /** Fixed period length in milliseconds. */
  budgetInterval: number;
  /** Maximum cumulative lovelace outflow in one period. */
  budgetLimit: number;
  /** Full addresses that may receive treasury payouts. */
  authorizedRecipients: string[];
};

export type AgentVaultPolicies = {
  perTransaction: PlutusScript;
  cumulativeBudget: PlutusScript;
  recipients: PlutusScript;
};

export type AgentVaultActorConfig = {
  owner: Credential;
  agentKeyHash: string;
};

/** Build the three delegated policies used by the AgentVault datum. */
export function buildAgentVaultPolicies(
  config: AgentVaultPolicyConfig,
): AgentVaultPolicies {
  const wallet: Credential = { kind: "script", hash: config.walletHash };
  const walletParams = {
    wallet,
    walletTokenName: config.walletTokenName,
  } as const;

  return {
    perTransaction: lovelaceSpendingLimitScript({
      ...walletParams,
      bound: config.perTransactionBound,
    }),
    cumulativeBudget: lovelaceSpendingPeriodLimitScript({
      ...walletParams,
      interval: config.budgetInterval,
      maxSpend: config.budgetLimit,
    }),
    recipients: fullRecipientAllowListScript({
      ...walletParams,
      allowed: config.authorizedRecipients,
    }),
  };
}

/** Convert policy scripts into the datum entries required by the on-chain core. */
export function policiesToWalletDatum(
  policies: AgentVaultPolicies,
): WalletDatum {
  const spenders: DelegatedScript[] = Object.values(policies).map((script) => ({
    scriptHash: resolveScriptHash(script.code, script.version),
    data: 0,
  }));
  return { spenders, depositors: [] };
}

/** Reject an invalid owner/agent configuration before transaction building. */
export function assertDistinctActors(config: AgentVaultActorConfig): void {
  if (config.owner.kind === "key" && config.owner.hash === config.agentKeyHash) {
    throw new Error("AgentVault owner and delegated agent must be distinct");
  }
}
