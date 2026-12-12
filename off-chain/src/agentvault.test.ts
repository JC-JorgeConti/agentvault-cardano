import { describe, expect, it } from "vitest";
import { serializeData } from "@meshsdk/core";
import { walletDatumToData } from "@contracts-library/meshjs";

import {
  assertDistinctActors,
  assertLocalValidatorCompatibility,
  buildAgentVaultPolicies,
  CONTRACTS_LIBRARY_VERSION,
  decodeWalletDatum,
  policiesToWalletDatum,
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

describe("AgentVault ContractsLibrary integration", () => {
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
});
