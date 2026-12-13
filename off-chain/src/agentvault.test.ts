import { describe, expect, it } from "vitest";
import { resolveScriptHash, serializeData } from "@meshsdk/core";
import { SETTINGS_TOKEN_NAME, settingsScriptAddress, walletDatumToData } from "@contracts-library/meshjs";

import {
  assertDistinctActors,
  assertLocalValidatorCompatibility,
  buildAgentVaultPolicies,
  CONTRACTS_LIBRARY_VERSION,
  decodeWalletDatum,
  decodeSettingsAuthorizationState,
  decodeSettingsCurrentKeyHash,
  decodeSettingsNextApply,
  buildAgentVaultSpendTx,
  isUtxoSetConverged,
  nextSpendValidityWindow,
  policiesToWalletDatum,
  selectCollateralUtxo,
  selectAuthenticatedSettingsUtxo,
  selectNonCollateralUtxos,
  selectFeeUtxos,
  settingsScriptFor,
  utxoReference,
} from "./agentvault.js";

const config = {
  walletHash: "b1".repeat(28),
  walletTokenName: "6167656e747661756c74",
  perTransactionBound: 5_000_000,
  budgetInterval: 86_400_000,
  budgetLimit: 20_000_000,
  authorizedRecipients: [
    "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgs68faae",
  ],
};

function adaUtxo(txHash: string, lovelace: string, extraAssets: Array<{ unit: string; quantity: string }> = []) {
  return {
    input: { txHash, outputIndex: 0 },
    output: {
      address: config.authorizedRecipients[0],
      amount: [{ unit: "lovelace", quantity: lovelace }, ...extraAssets],
    },
  };
}

describe("AgentVault ContractsLibrary integration", () => {
  it("decodes the real pending Settings revocation option as Some(Int)", () => {
    const datumCbor =
      "d8799fd8799f9f581c4de213a6d27a51fbcc4018a3ca1f2dba30aa9ae4fd3091957bf81f13ff01ffd8799fd8799f9f581cca22fbf444dd1241367111ccce63d79489e643d885f3c5576b4310b3ff01ffffd8799f1b000001a26d3a4100ffff";

    expect(decodeSettingsNextApply(datumCbor)).toBe(1_797_128_864_000);
  });

  it("does not coerce a Settings None option into an apply timestamp", () => {
    const pendingDatum =
      "d8799fd8799f9f581c4de213a6d27a51fbcc4018a3ca1f2dba30aa9ae4fd3091957bf81f13ff01ffd8799fd8799f9f581cca22fbf444dd1241367111ccce63d79489e643d885f3c5576b4310b3ff01ffffd8799f1b000001a26d3a4100ffff";
    const noPendingDatum = pendingDatum.replace("d8799f1b000001a26d3a4100ffff", "d87a80ff");

    expect(() => decodeSettingsNextApply(noPendingDatum)).toThrow("no pending revocation");
  });

  it("recognizes the confirmed Preprod Settings datum as Owner-authorized with no pending revocation", () => {
    const confirmedDatum =
      "d8799fd8799f9f581cca22fbf444dd1241367111ccce63d79489e643d885f3c5576b4310b3ff01ffd87a80d87a80ff";

    expect(decodeSettingsCurrentKeyHash(confirmedDatum)).toBe(
      "ca22fbf444dd1241367111ccce63d79489e643d885f3c5576b4310b3",
    );
    expect(() => decodeSettingsNextApply(confirmedDatum)).toThrow("no pending revocation");
  });

  it("recognizes Jorge's second manual proposal as Agent-authorized and still pending", () => {
    const proposalDatum =
      "d8799fd8799f9f581c4de213a6d27a51fbcc4018a3ca1f2dba30aa9ae4fd3091957bf81f13ff01ffd8799fd8799f9f581cca22fbf444dd1241367111ccce63d79489e643d885f3c5576b4310b3ff01ffffd8799f1b000001a26e19a480ffff";

    expect(decodeSettingsCurrentKeyHash(proposalDatum)).toBe(
      "4de213a6d27a51fbcc4018a3ca1f2dba30aa9ae4fd3091957bf81f13",
    );
    expect(decodeSettingsNextApply(proposalDatum)).toBe(1_797_143_504_000);
    expect(decodeSettingsAuthorizationState(proposalDatum)).toEqual({
      currentKeyHash: "4de213a6d27a51fbcc4018a3ca1f2dba30aa9ae4fd3091957bf81f13",
      nextApply: 1_797_143_504_000,
    });
  });

  it("selects the authenticated Settings UTxO for the selected Vault instance", () => {
    const owner = { kind: "key" as const, hash: "ca22fbf444dd1241367111ccce63d79489e643d885f3c5576b4310b3" };
    const scriptA = settingsScriptFor({
      seedUtxo: { txHash: "aa".repeat(32), outputIndex: 0 },
      proposeAuth: owner,
      applyAuth: owner,
      applyDelay: 0,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const scriptB = settingsScriptFor({
      seedUtxo: { txHash: "bb".repeat(32), outputIndex: 1 },
      proposeAuth: owner,
      applyAuth: owner,
      applyDelay: 0,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const datum =
      "d8799fd8799f9f581cca22fbf444dd1241367111ccce63d79489e643d885f3c5576b4310b3ff01ffd87a80d87a80ff";
    const makeSettingsUtxo = (txHash: string, address: string, script: typeof scriptA) => ({
      input: { txHash, outputIndex: 0 },
      output: {
        address,
        amount: [
          { unit: "lovelace", quantity: "1500000" },
          { unit: `${resolveScriptHash(script.code, script.version)}${SETTINGS_TOKEN_NAME}`, quantity: "1" },
        ],
        plutusData: datum,
      },
    });
    const vaultA = makeSettingsUtxo("11".repeat(32), settingsScriptAddress(scriptA, 0), scriptA);
    const vaultB = makeSettingsUtxo("22".repeat(32), settingsScriptAddress(scriptB, 0), scriptB);

    const selected = selectAuthenticatedSettingsUtxo({ utxos: [vaultB, vaultA], script: scriptA, networkId: 0 });
    expect(utxoReference(selected)).toBe(`${"11".repeat(32)}#0`);
    expect(() => selectAuthenticatedSettingsUtxo({ utxos: [vaultB], script: scriptA, networkId: 0 }))
      .toThrow("No live authenticated Settings UTxO");
  });

  it("decodes the confirmed Preprod Vault datum without losing its fields", () => {
    const datumCbor =
      "d8799fa3581c02b7e2cc48fa7607f84e3a215616cdb1c922ec3f07a3374dfbe2bb48d87980581c843e3ac7e565203e914bd693d42740a9ab81aab98a2cdf803720f384d8799f0000ff581c2231cb332477d59306bf6056ec6a14b9362b4e82c7b077a8588e835ed87a80a0ff";
    const datum = decodeWalletDatum(datumCbor);

    expect(datum.depositors).toEqual([]);
    expect(datum.spenders.map((entry) => entry.scriptHash)).toEqual([
      "02b7e2cc48fa7607f84e3a215616cdb1c922ec3f07a3374dfbe2bb48",
      "843e3ac7e565203e914bd693d42740a9ab81aab98a2cdf803720f384",
      "2231cb332477d59306bf6056ec6a14b9362b4e82c7b077a8588e835e",
    ]);
    expect(datum.spenders[0]?.data).toEqual({ alternative: 0, fields: [] });
    expect(datum.spenders[1]?.data).toEqual({ alternative: 0, fields: [0n, 0n] });
    expect(datum.spenders[2]?.data).toEqual({ alternative: 1, fields: [] });
    expect(serializeData(walletDatumToData(datum))).toBe(datumCbor);
  });

  it("uses the MeshJS-compatible ContractsLibrary release", () => {
    expect(CONTRACTS_LIBRARY_VERSION).toBe("0.1.0");
    assertLocalValidatorCompatibility();
    const policies = buildAgentVaultPolicies(config);
    const datum = policiesToWalletDatum(policies);
    expect(datum.depositors).toHaveLength(0);
    expect(datum.spenders).toHaveLength(3);
    expect(datum.spenders[0]?.data).toEqual({
      alternative: 0,
      fields: [],
    });
    expect(datum.spenders[1]?.data).toEqual({
      alternative: 0,
      fields: [0, 0],
    });
    expect(datum.spenders[2]?.data).toEqual({
      alternative: 1,
      fields: [],
    });
    for (const script of Object.values(policies)) {
      expect(script.code.length).toBeGreaterThan(0);
      expect(script.version).toBe("V3");
    }
  });

  it("rejects owner/agent key reuse", () => {
    expect(() =>
      assertDistinctActors({
        owner: { kind: "key", hash: "aa".repeat(28) },
        agentKeyHash: "aa".repeat(28),
      }),
    ).toThrow("owner and delegated agent must be distinct");
  });

  it("falls back to a current pure-ADA UTxO when CIP-30 reports no collateral", () => {
    const collateral = selectCollateralUtxo(
      [
        adaUtxo("fee-input", "30000000"),
        adaUtxo("token-input", "30000000", [{ unit: "deadbeef", quantity: "1" }]),
      ],
      [],
    );

    expect(utxoReference(collateral)).toBe("fee-input#0");
  });

  it("ignores a stale CIP-30 collateral reference absent from the provider snapshot", () => {
    const currentUtxos = [adaUtxo("current", "30000000")];
    const staleReported = [adaUtxo("consumed", "30000000")];

    expect(utxoReference(selectCollateralUtxo(currentUtxos, staleReported))).toBe("current#0");
  });

  it("never passes explicit collateral to the normal MeshJS input set", () => {
    const currentUtxos = [adaUtxo("collateral", "30000000"), adaUtxo("fees", "5000000")];
    const collateral = currentUtxos[0]!;

    expect(selectNonCollateralUtxos(currentUtxos, collateral).map(utxoReference)).toEqual(["fees#0"]);
    expect(selectNonCollateralUtxos(currentUtxos, collateral, new Set(["fees#0"]))).toEqual([]);
  });

  it("blocks a stale provider snapshot until consumed inputs disappear", () => {
    const staleSnapshot = [adaUtxo("18f5d521", "30000000"), adaUtxo("mint-change", "9000000000")];
    const convergedSnapshot = [adaUtxo("mint-change", "9000000000")];

    expect(isUtxoSetConverged(staleSnapshot, ["18f5d521#0"], ["mint-change#0"])).toBe(false);
    expect(isUtxoSetConverged(convergedSnapshot, ["18f5d521#0"], ["mint-change#0"])).toBe(true);
  });

  it("keeps Agent collateral disjoint from the fee inputs", () => {
    const currentUtxos = [adaUtxo("collateral", "30000000"), adaUtxo("fees", "5000000")];
    const collateral = selectCollateralUtxo(currentUtxos, []);
    const feeUtxos = selectFeeUtxos(currentUtxos, collateral);

    expect(utxoReference(collateral)).toBe("collateral#0");
    expect(feeUtxos.map(utxoReference)).toEqual(["fees#0"]);
  });

  it("fails before transaction construction when Agent has no separate fee UTxO", () => {
    const currentUtxos = [adaUtxo("only-agent-utxo", "30000000")];
    const collateral = selectCollateralUtxo(currentUtxos, []);

    expect(() => selectFeeUtxos(currentUtxos, collateral)).toThrow(
      "separate current UTxO for fees",
    );
  });

  it("guards the ContractsLibrary spend builder from an undefined collateral", async () => {
    await expect(
      buildAgentVaultSpendTx({ collateralUtxo: undefined } as never),
    ).rejects.toThrow("requires a current collateral UTxO");
  });

  it("opens the next complete budget period for manual CIP-30 signing", () => {
    const window = nextSpendValidityWindow(123_000, 1_000, 60_000);

    expect(window).toEqual({
      periodEndMs: 240_000,
      invalidBeforeSlot: 1_057,
      invalidHereafterSlot: 1_116,
    });
    expect(window.invalidHereafterSlot).toBeGreaterThan(window.invalidBeforeSlot);
  });

  it("rejects invalid timing inputs before transaction construction", () => {
    expect(() => nextSpendValidityWindow(-1, 1, 60_000)).toThrow(/Block time/);
    expect(() => nextSpendValidityWindow(1, 1, 0)).toThrow(/Budget interval/);
  });
});
