# AgentVault protocol specification

## Scope

AgentVault is a programmable ADA treasury. An owner creates a vault and
delegates spending to an agent key under explicit on-chain policies. This phase
implements the custody core and policy composition only; there is no frontend,
AI-provider integration, or Mainnet deployment.

## Actors and cryptographic identity

- **Owner**: the immutable `admin` credential parameter of the AgentVault
  validator. It can update permissions and recover the vault through `Close`.
- **Agent**: the verification-key hash in the referenced ContractsLibrary
  Settings UTxO. A `Spend` requires the configured M-of-N signature; the phase
  configuration uses one agent key.
- **Recipients**: full Cardano addresses in the delegated recipient allow-list.

The off-chain adapter rejects a configuration that reuses the same key for the
owner and agent. The ledger remains the final authority for all signatures.

## State and invariants

The vault UTxO carries a ContractsLibrary `WalletDatum` containing delegated
spender scripts. Its identifying NFT is minted from a seed UTxO and remains in
the vault continuation.

1. Every registered spender policy must be invoked in a spend.
2. The continuation remains at the vault address, keeps the NFT, preserves all
   non-ADA assets, and cannot add value during a spend.
3. The per-transaction policy bounds net ADA outflow.
4. The period policy stores the charged period and accumulated spend in its
   delegated state; an invalid transition or second charge is rejected.
5. The recipient policy rejects payouts to addresses outside the allow-list.
6. Owner permission changes must preserve the wallet state machine and keep
   credential registration coherent. Removing a policy is therefore an
   explicit revocation, not a backend convention.
7. Owner recovery uses the library's owner-authorized `Close` action.

## Reusable component provenance

This repository uses the following official ContractsLibrary release:

- Aiken: `input-output-hk/contracts-library-aiken` `v0.1.0`.
- MeshJS: `@contracts-library/meshjs` `0.1.0`.
- Reused components: Smart Wallet core predicates, authorization and
  continuation checks, `lovelace_spending_limit`,
  `lovelace_spending_period_limit`, and `full_recipient_allow_list`.

Version `0.1.0` is intentional: its peer dependencies are
`@meshsdk/core@^1.9.1` and `@meshsdk/core-cst@^1.9.1`, compatible with the
project's MeshJS 1.9.2. ContractsLibrary `0.2.0` requires MeshJS 2.x and is not
used in this phase.

The local Aiken files under `on-chain/validators/withdrawal_scripts/` are thin
parameterized adapters that delegate validation to the external library. The
repository does not copy the library's implementation.

## Out of scope

- React frontend and wallet connection.
- AI-provider or agent orchestration integrations.
- Mainnet, real funds, or production deployment.
- Multi-agent policy UX and audited production parameters.
