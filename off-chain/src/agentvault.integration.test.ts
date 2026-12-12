import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  deserializeAddress,
  MeshTxBuilder,
  MeshWallet,
  type Asset,
  type UTxO,
} from "@meshsdk/core";
import {
  SETTINGS_TOKEN_NAME,
  spendingPeriodStateToData,
  walletConfigToData,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  AGENTVAULT_TOKEN_NAME,
  assertAuthenticSettingsUtxo,
  buildAgentVaultCloseTx,
  buildAgentVaultMintTx,
  buildAgentVaultPolicies,
  buildAgentVaultSettingsTx,
  buildAgentVaultSpendTx,
  buildAgentVaultUpdatePermissionsTx,
  decodeWalletDatum,
  policiesToWalletDatum,
  settingsScriptFor,
  type AgentVaultCoreParams,
} from "./agentvault.js";
import { YaciProvider } from "./yaci-provider.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "";

const ADA = 1_000_000;
const PER_TRANSACTION_BOUND = 3 * ADA;
const PERIOD_BUDGET = 3 * ADA;
// Keep enough time for MeshJS to build, evaluate, sign and submit the tx while
// the validity range remains inside one period. Production deployments should
// use the protocol's configured interval.
const BUDGET_INTERVAL = 30_000;
const MIN_SPENDING_WINDOW_SLOTS = 20;

type TestWallet = {
  wallet: MeshWallet;
  address: string;
  keyHash: string;
};

function txBuilder(provider: YaciProvider, evaluate = true): MeshTxBuilder {
  const builder = new MeshTxBuilder({
    fetcher: provider,
    submitter: provider,
    // MeshJS 1.9.2 uses its local Scalus evaluator when this is omitted.
    // Null keeps deliberately-invalid cases buildable so Yaci performs the
    // authoritative on-chain rejection.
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

async function makeWallet(
  provider: YaciProvider,
  ada: string,
): Promise<TestWallet> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await provider.addressTopup(address, ada);
  await waitFor(async () => (await wallet.getUtxos()).length > 0);
  const pubKeyHash = deserializeAddress(address).pubKeyHash;
  if (!pubKeyHash) throw new Error("test wallet has no payment key hash");
  return { wallet, address, keyHash: pubKeyHash };
}

async function waitFor<T>(fn: () => Promise<T>, ok: (value: T) => boolean = Boolean): Promise<T> {
  for (let i = 0; i < 90; i++) {
    try {
      const value = await fn();
      if (ok(value)) return value;
    } catch {
      // Yaci returns 404 briefly while a submitted transaction is indexed.
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error("timed out waiting for Yaci state");
}

async function submit(wallet: MeshWallet, unsignedTx: string): Promise<string> {
  return wallet.submitTx(await wallet.signTx(unsignedTx));
}

type LatestBlock = { slot?: number; time?: number };

async function latestBlock(): Promise<LatestBlock> {
  const baseUrl = indexerUrl.endsWith("/") ? indexerUrl : `${indexerUrl}/`;
  const response = await fetch(`${baseUrl}blocks/latest`);
  if (!response.ok) throw new Error(`Yaci latest block failed: HTTP ${response.status}`);
  const block = (await response.json()) as LatestBlock;
  if (!Number.isSafeInteger(block.slot)) throw new Error("Yaci latest block has no slot");
  return block;
}

async function currentSlot(): Promise<number> {
  return (await latestBlock()).slot!;
}

async function spendingValidityRange(): Promise<{
  periodEnd: number;
  invalidBeforeSlot: number;
  invalidHereafterSlot: number;
}> {
  for (;;) {
    const block = await latestBlock();
    const periodEnd = (Math.floor((block.time! * 1_000) / BUDGET_INTERVAL) + 1) * BUDGET_INTERVAL;
    const slotsRemaining = Math.floor((periodEnd - block.time! * 1_000) / 1_000);
    if (slotsRemaining >= MIN_SPENDING_WINDOW_SLOTS) {
      return {
        periodEnd,
        invalidBeforeSlot: block.slot!,
        invalidHereafterSlot: block.slot! + slotsRemaining - 1,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

async function currentYaciClock(): Promise<{
  now: number;
  slotConfig: {
    zeroTime: number;
    zeroSlot: number;
    slotLength: number;
    startEpoch: number;
    epochLength: number;
  };
}> {
  const block = await latestBlock();
  if (!Number.isSafeInteger(block.time)) throw new Error("Yaci latest block has no time");
  const now = block.time! * 1_000;
  return {
    now,
    slotConfig: {
      zeroTime: now - block.slot! * 1_000,
      zeroSlot: 0,
      slotLength: 1_000,
      startEpoch: 0,
      epochLength: 600,
    },
  };
}

async function findOutput(
  provider: YaciProvider,
  txHash: string,
  predicate: (utxo: UTxO) => boolean,
): Promise<UTxO> {
  return waitFor(async () => {
    const found = (await provider.fetchUTxOs(txHash)).find(predicate);
    return found;
  }, (value): value is UTxO => value !== undefined);
}

function lovelace(amount: number): Asset {
  return { unit: "lovelace", quantity: String(amount) };
}

function subtractLovelace(amounts: Asset[], amount: number): Asset[] {
  return amounts
    .map((asset) =>
      asset.unit === "lovelace"
        ? { ...asset, quantity: String(BigInt(asset.quantity) - BigInt(amount)) }
        : asset,
    )
    .filter((asset) => BigInt(asset.quantity) > 0n);
}

function withPeriodSpend(
  datum: ReturnType<typeof policiesToWalletDatum>,
  period: number,
  accSpend: number,
) {
  return {
    ...datum,
    spenders: datum.spenders.map((script, index) =>
      index === 1
        ? {
            ...script,
            data: spendingPeriodStateToData({ period, accSpend }),
          }
        : script,
    ),
  };
}

async function expectOnChainRejection(
  provider: YaciProvider,
  wallet: MeshWallet,
  build: () => Promise<string>,
  failure: { purpose: "spend" | "withdraw" },
): Promise<void> {
  const unsignedTx = await build();
  let evaluationError: unknown;
  try {
    await provider.evaluateTx(unsignedTx);
  } catch (error) {
    evaluationError = error;
  }
  expect(evaluationError, "Yaci evaluation must expose the rejecting on-chain validator").toBeDefined();
  const evaluationMessage = String(evaluationError).replaceAll('\\\"', '"');
  expect(evaluationMessage).toMatch(
    new RegExp('"purpose"\\s*:\\s*"' + failure.purpose),
  );
  const signedTx = await wallet.signTx(unsignedTx);
  await expect(wallet.submitTx(signedTx)).rejects.toThrow();
}

async function expectStaleSettingsRejection(
  provider: YaciProvider,
  wallet: MeshWallet,
  build: () => Promise<string>,
): Promise<void> {
  const unsignedTx = await build();
  let evaluationError: unknown;
  try {
    await provider.evaluateTx(unsignedTx);
  } catch (error) {
    evaluationError = error;
  }
  expect(evaluationError, "stale Settings input must fail before script acceptance").toBeDefined();
  expect(String(evaluationError)).toMatch(/input|utxo|spent|unknown|not found/i);
  const signedTx = await wallet.signTx(unsignedTx);
  await expect(wallet.submitTx(signedTx)).rejects.toThrow();
}

(canRun ? describe : describe.skip)("AgentVault Yaci end-to-end", () => {
  it("creates, constrains, revokes and recovers a vault on-chain", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const owner = await makeWallet(provider, "1000");
    const agent = await makeWallet(provider, "100");
    await provider.addressTopup(agent.address, "100");
    await provider.addressTopup(agent.address, "100");
    await waitFor(async () => agent.wallet.getUtxos(), (utxos) => utxos.length >= 3);
    const recipient = await makeWallet(provider, "10");
    const unauthorized = await makeWallet(provider, "10");
    const ownerCredential = { kind: "key", hash: owner.keyHash } as const;

    const settingsSeed = (await owner.wallet.getUtxos())[0];
    const ownerCollateral = (await owner.wallet.getCollateral())[0];
    if (!settingsSeed || !ownerCollateral) throw new Error("owner funding unavailable");
    const settingsParams = {
      seedUtxo: settingsSeed.input,
      proposeAuth: ownerCredential,
      applyAuth: ownerCredential,
      applyDelay: 0,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    };
    const settingsScript = settingsScriptFor(settingsParams);
    const settingsPolicy = (await import("@meshsdk/core")).resolveScriptHash(
      settingsScript.code,
      settingsScript.version,
    );

    const settingsTx = await buildAgentVaultSettingsTx({
      txBuilder: txBuilder(provider),
      settingsParams,
      seedUtxo: settingsSeed,
      datum: {
        current: walletConfigToData({ members: [agent.keyHash], threshold: 1 }),
        next: null,
        nextApply: null,
      },
      outputIndex: 0,
      utxos: await owner.wallet.getUtxos(),
      changeAddress: owner.address,
      collateralUtxo: ownerCollateral,
      applyAuth: ownerCredential,
      network: "preview",
    });
    const settingsTxHash = await submit(owner.wallet, settingsTx);
    let settingsUtxo = await findOutput(
      provider,
      settingsTxHash,
      (utxo) =>
        utxo.output.amount.some(
          (asset) => asset.unit === settingsPolicy + SETTINGS_TOKEN_NAME,
        ),
    );
    assertAuthenticSettingsUtxo({ utxo: settingsUtxo, script: settingsScript, networkId: 0 });

    const vaultSeed = (await owner.wallet.getUtxos())[0];
    const vaultCollateral = (await owner.wallet.getCollateral())[0];
    if (!vaultSeed || !vaultCollateral) throw new Error("vault funding unavailable");
    const coreParams: AgentVaultCoreParams = {
      seedUtxo: vaultSeed.input,
      settingsPolicy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: AGENTVAULT_TOKEN_NAME,
      admin: ownerCredential,
    };
    const coreScript = (await import("./agentvault.js")).agentVaultScript(coreParams);
    const walletHash = (await import("@meshsdk/core")).resolveScriptHash(
      coreScript.code,
      coreScript.version,
    );
    const policies = buildAgentVaultPolicies({
      walletHash,
      walletTokenName: AGENTVAULT_TOKEN_NAME,
      perTransactionBound: PER_TRANSACTION_BOUND,
      budgetInterval: BUDGET_INTERVAL,
      budgetLimit: PERIOD_BUDGET,
      authorizedRecipients: [recipient.address],
    });
    const initialDatum = policiesToWalletDatum(policies);

    const mintTx = await buildAgentVaultMintTx({
      txBuilder: txBuilder(provider),
      coreParams,
      walletTokenName: AGENTVAULT_TOKEN_NAME,
      seedUtxo: vaultSeed,
      datum: initialDatum,
      outputIndex: 0,
      utxos: await owner.wallet.getUtxos(),
      changeAddress: owner.address,
      collateralUtxo: vaultCollateral,
      admin: ownerCredential,
      registerScripts: Object.values(policies),
      network: "preview",
    });
    const mintTxHash = await submit(owner.wallet, mintTx);
    const vaultPolicy = walletHash;
    let vaultUtxo = await findOutput(
      provider,
      mintTxHash,
      (utxo) =>
        utxo.output.amount.some(
          (asset) => asset.unit === vaultPolicy + AGENTVAULT_TOKEN_NAME,
        ),
    );
    expect(vaultUtxo.output.plutusData).toBeDefined();
    const decodedVaultDatum = decodeWalletDatum(vaultUtxo.output.plutusData!);

    const depositTx = await (await import("@contracts-library/meshjs")).buildWalletDepositTx({
      txBuilder: txBuilder(provider),
      script: coreScript,
      walletUtxo: vaultUtxo,
      datum: decodedVaultDatum,
      deposit: [lovelace(20 * ADA)],
      outputIndex: 0,
      utxos: await owner.wallet.getUtxos(),
      changeAddress: owner.address,
      collateralUtxo: (await owner.wallet.getCollateral())[0]!,
      network: "preview",
    });
    vaultUtxo = await findOutput(provider, await submit(owner.wallet, depositTx), (utxo) =>
      utxo.output.amount.some((asset) => asset.unit === vaultPolicy + AGENTVAULT_TOKEN_NAME),
    );

    const updateTx = await buildAgentVaultUpdatePermissionsTx({
      txBuilder: txBuilder(provider),
      coreParams,
      walletUtxo: vaultUtxo,
      newDatum: initialDatum,
      outputIndex: 0,
      utxos: await owner.wallet.getUtxos(),
      changeAddress: owner.address,
      collateralUtxo: (await owner.wallet.getCollateral())[0]!,
      admin: ownerCredential,
      topUpLovelace: 0n,
      network: "preview",
    });
    vaultUtxo = await findOutput(provider, await submit(owner.wallet, updateTx), (utxo) =>
      utxo.output.amount.some((asset) => asset.unit === vaultPolicy + AGENTVAULT_TOKEN_NAME),
    );
    const spendingRange = await spendingValidityRange();
    const periodEnd = spendingRange.periodEnd;
    const authorizedDatum = withPeriodSpend(initialDatum, periodEnd, ADA);
    const authorizedSpend = await buildAgentVaultSpendTx({
      txBuilder: txBuilder(provider),
      coreParams,
      walletUtxo: vaultUtxo,
      settingsUtxo,
      datum: authorizedDatum,
      payoutAddress: recipient.address,
      payoutAmount: [lovelace(ADA)],
      changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA),
      outputIndex: 0,
      utxos: await agent.wallet.getUtxos(),
      changeAddress: recipient.address,
      collateralUtxo: (await agent.wallet.getCollateral())[0]!,
      signers: [agent.keyHash],
      spenderScripts: Object.values(policies),
      invalidBeforeSlot: spendingRange.invalidBeforeSlot,
      invalidHereafterSlot: spendingRange.invalidHereafterSlot,
      network: "preview",
    });
    vaultUtxo = await findOutput(provider, await submit(agent.wallet, authorizedSpend), (utxo) =>
      utxo.output.amount.some((asset) => asset.unit === vaultPolicy + AGENTVAULT_TOKEN_NAME),
    );

    let currentDatum = authorizedDatum;
    await expectOnChainRejection(provider, agent.wallet, async () =>
      buildAgentVaultSpendTx({
        txBuilder: txBuilder(provider, false),
        coreParams,
        walletUtxo: vaultUtxo,
        settingsUtxo,
        datum: withPeriodSpend(currentDatum, periodEnd, 4 * ADA),
        payoutAddress: recipient.address,
        payoutAmount: [lovelace(4 * ADA)],
        changeAmount: subtractLovelace(vaultUtxo.output.amount, 4 * ADA),
        outputIndex: 0,
        utxos: await agent.wallet.getUtxos(),
        changeAddress: recipient.address,
        collateralUtxo: (await agent.wallet.getCollateral())[0]!,
        signers: [agent.keyHash],
        spenderScripts: Object.values(policies),
        network: "preview",
      }),
      { purpose: "withdraw" },
    );

    await expectOnChainRejection(provider, agent.wallet, async () =>
      buildAgentVaultSpendTx({
        txBuilder: txBuilder(provider, false),
        coreParams,
        walletUtxo: vaultUtxo,
        settingsUtxo,
        datum: withPeriodSpend(currentDatum, periodEnd, 4 * ADA),
        payoutAddress: recipient.address,
        payoutAmount: [lovelace(2 * ADA)],
        changeAmount: subtractLovelace(vaultUtxo.output.amount, 2 * ADA),
        outputIndex: 0,
        utxos: await agent.wallet.getUtxos(),
        changeAddress: recipient.address,
        collateralUtxo: (await agent.wallet.getCollateral())[0]!,
        signers: [agent.keyHash],
        spenderScripts: Object.values(policies),
        network: "preview",
      }),
      { purpose: "withdraw" },
    );

    await expectOnChainRejection(provider, agent.wallet, async () =>
      buildAgentVaultSpendTx({
        txBuilder: txBuilder(provider, false),
        coreParams,
        walletUtxo: vaultUtxo,
        settingsUtxo,
        datum: withPeriodSpend(currentDatum, periodEnd, 2 * ADA),
        payoutAddress: unauthorized.address,
        payoutAmount: [lovelace(ADA)],
        changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA),
        outputIndex: 0,
        utxos: await agent.wallet.getUtxos(),
        changeAddress: recipient.address,
        collateralUtxo: (await agent.wallet.getCollateral())[0]!,
        signers: [agent.keyHash],
        spenderScripts: Object.values(policies),
        network: "preview",
      }),
      { purpose: "withdraw" },
    );

    const omittedDatum = {
      ...currentDatum,
      spenders: currentDatum.spenders.slice(0, 2),
    };
    await expectOnChainRejection(provider, agent.wallet, async () =>
      buildAgentVaultSpendTx({
        txBuilder: txBuilder(provider, false),
        coreParams,
        walletUtxo: vaultUtxo,
        settingsUtxo,
        datum: omittedDatum,
        payoutAddress: recipient.address,
        payoutAmount: [lovelace(ADA)],
        changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA),
        outputIndex: 0,
        utxos: await agent.wallet.getUtxos(),
        changeAddress: recipient.address,
        collateralUtxo: (await agent.wallet.getCollateral())[0]!,
        signers: [agent.keyHash],
        spenderScripts: Object.values(policies).slice(0, 2),
        network: "preview",
      }),
      { purpose: "spend" },
    );

    await expectOnChainRejection(provider, agent.wallet, async () =>
      buildAgentVaultSpendTx({
        txBuilder: txBuilder(provider, false),
        coreParams,
        walletUtxo: vaultUtxo,
        settingsUtxo,
        datum: withPeriodSpend(currentDatum, periodEnd, ADA),
        payoutAddress: recipient.address,
        payoutAmount: [lovelace(ADA)],
        changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA),
        outputIndex: 0,
        utxos: await agent.wallet.getUtxos(),
        changeAddress: recipient.address,
        collateralUtxo: (await agent.wallet.getCollateral())[0]!,
        signers: [agent.keyHash],
        spenderScripts: Object.values(policies),
        network: "preview",
      }),
      { purpose: "withdraw" },
    );

    // The period boundary resets only the cumulative state; the same agent,
    // recipient and vault UTxO remain valid in the next period.
    await new Promise((resolve) => setTimeout(resolve, BUDGET_INTERVAL + 1_000));
    const nextSpendingRange = await spendingValidityRange();
    const nextPeriodEnd = nextSpendingRange.periodEnd;
    const resetDatum = withPeriodSpend(initialDatum, nextPeriodEnd, ADA);
    const resetSpend = await buildAgentVaultSpendTx({
      txBuilder: txBuilder(provider),
      coreParams,
      walletUtxo: vaultUtxo,
      settingsUtxo,
      datum: resetDatum,
      payoutAddress: recipient.address,
      payoutAmount: [lovelace(ADA)],
      changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA),
      outputIndex: 0,
      utxos: await agent.wallet.getUtxos(),
      changeAddress: recipient.address,
      collateralUtxo: (await agent.wallet.getCollateral())[0]!,
      signers: [agent.keyHash],
      spenderScripts: Object.values(policies),
      invalidBeforeSlot: nextSpendingRange.invalidBeforeSlot,
      invalidHereafterSlot: nextSpendingRange.invalidHereafterSlot,
      network: "preview",
    });
    vaultUtxo = await findOutput(provider, await submit(agent.wallet, resetSpend), (utxo) =>
      utxo.output.amount.some((asset) => asset.unit === vaultPolicy + AGENTVAULT_TOKEN_NAME),
    );
    currentDatum = resetDatum;

    const settingsRefForProposal = settingsUtxo;
    const proposalClock = await currentYaciClock();
    const proposalTx = await (await import("@contracts-library/meshjs")).buildProposeTx({
      txBuilder: txBuilder(provider, false),
      script: settingsScript,
      settingsUtxo: settingsRefForProposal,
      datum: {
        current: walletConfigToData({ members: [agent.keyHash], threshold: 1 }),
        next: null,
        nextApply: null,
      },
      newValue: walletConfigToData({ members: [owner.keyHash], threshold: 1 }),
      now: proposalClock.now,
      outputIndex: 0,
      utxos: await owner.wallet.getUtxos(),
      changeAddress: owner.address,
      collateralUtxo: (await owner.wallet.getCollateral())[0]!,
      proposeAuth: ownerCredential,
      applyDelay: 0,
      validityWindowSlots: 10,
      customSlotConfig: proposalClock.slotConfig,
      network: "preview",
    });
    settingsUtxo = await findOutput(provider, await submit(owner.wallet, proposalTx), (utxo) =>
      utxo.output.amount.some((asset) => asset.unit === settingsPolicy + SETTINGS_TOKEN_NAME),
    );
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    const applyClock = await currentYaciClock();
    const applyTx = await (await import("@contracts-library/meshjs")).buildApplyTx({
      txBuilder: txBuilder(provider, false),
      script: settingsScript,
      settingsUtxo,
      datum: {
        current: walletConfigToData({ members: [agent.keyHash], threshold: 1 }),
        next: walletConfigToData({ members: [owner.keyHash], threshold: 1 }),
        nextApply: 0,
      },
      now: applyClock.now,
      outputIndex: 0,
      utxos: await owner.wallet.getUtxos(),
      changeAddress: owner.address,
      collateralUtxo: (await owner.wallet.getCollateral())[0]!,
      applyAuth: ownerCredential,
      customSlotConfig: applyClock.slotConfig,
      network: "preview",
    });
    settingsUtxo = await findOutput(provider, await submit(owner.wallet, applyTx), (utxo) =>
      utxo.output.amount.some((asset) => asset.unit === settingsPolicy + SETTINGS_TOKEN_NAME),
    );

    await expectStaleSettingsRejection(provider, agent.wallet, async () =>
      buildAgentVaultSpendTx({
        txBuilder: txBuilder(provider, false),
        coreParams,
        walletUtxo: vaultUtxo,
        settingsUtxo: settingsRefForProposal,
        datum: currentDatum,
        payoutAddress: recipient.address,
        payoutAmount: [lovelace(ADA)],
        changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA),
        outputIndex: 0,
        utxos: await agent.wallet.getUtxos(),
        changeAddress: recipient.address,
        collateralUtxo: (await agent.wallet.getCollateral())[0]!,
        signers: [agent.keyHash],
        spenderScripts: Object.values(policies),
        network: "preview",
      }),
    );

    await expectOnChainRejection(provider, agent.wallet, async () =>
      buildAgentVaultSpendTx({
        txBuilder: txBuilder(provider, false),
        coreParams,
        walletUtxo: vaultUtxo,
        settingsUtxo,
        datum: currentDatum,
        payoutAddress: recipient.address,
        payoutAmount: [lovelace(ADA)],
        changeAmount: subtractLovelace(vaultUtxo.output.amount, ADA),
        outputIndex: 0,
        utxos: await agent.wallet.getUtxos(),
        changeAddress: recipient.address,
        collateralUtxo: (await agent.wallet.getCollateral())[0]!,
        signers: [agent.keyHash],
        spenderScripts: Object.values(policies),
        network: "preview",
      }),
      { purpose: "spend" },
    );

    const closeTx = await buildAgentVaultCloseTx({
      txBuilder: txBuilder(provider),
      coreParams,
      walletTokenName: AGENTVAULT_TOKEN_NAME,
      walletUtxo: vaultUtxo,
      utxos: await owner.wallet.getUtxos(),
      changeAddress: owner.address,
      collateralUtxo: (await owner.wallet.getCollateral())[0]!,
      admin: ownerCredential,
      deregisterScripts: Object.values(policies),
      network: "preview",
    });
    const closeTxHash = await submit(owner.wallet, closeTx);
    await waitFor(async () => (await provider.fetchUTxOs(closeTxHash)).length > 0);
    await expect(
      (await provider.fetchAddressUTxOs(owner.address)).length,
    ).toBeGreaterThan(0);
  }, 600_000);
});
