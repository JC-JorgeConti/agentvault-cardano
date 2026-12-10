// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { GiftCardContract, getGiftCardValidators } from "agentvault-cardano-off-chain";
//
// Node-only helpers (reading the blueprint from disk, building a wallet from
// environment variables) live behind the "agentvault-cardano-off-chain/node"
// subpath so they never reach a browser bundle.
export * from "./agentvault.js";
// Retain the generated scaffold bindings while AgentVault transitions away
// from the example gift-card flow.
export * from "./contract.js";
