//// AgentVault core, composed from ContractsLibrary v0.1.0 predicates.
////
//// The owner is the immutable `admin` credential. The delegated agent is the
//// member key in the referenced Settings UTxO. Spending policies are registered
//// as withdraw-0 scripts in `WalletDatum.spenders`; the core requires every
//// registered policy to run and preserves the wallet NFT and continuation.

use aiken/collection/list
use aiken/collection/pairs
use aiken/builtin.{un_constr_data}
use aiken/crypto.{ScriptHash}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, OutputReference, Transaction, find_input}
use contracts_library/authorization
use contracts_library/smart_wallet/checks
use contracts_library/smart_wallet/mint.{validate_burn, validate_mint}
use contracts_library/smart_wallet/types.{
  Burn, Close, Deposit, Mint, MintRedeemer, Spend, SpendRedeemer,
  UpdatePermissions, WalletDatum,
}

/// The AgentVault treasury validator.
///
/// AgentVault deliberately keeps the audited Smart Wallet state machine as its
/// core. This thin protocol-specific entry point makes the provenance explicit
/// while composing the reusable authorization, continuation, NFT and
/// registration checks from `contracts-library-aiken`.
validator agent_vault(
  seed_utxo: OutputReference,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  vault_token_name: AssetName,
  owner: Credential,
) {
  spend(
    datum: Option<WalletDatum>,
    redeemer: SpendRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(vault_datum) = datum
    expect Some(own_input) = find_input(self.inputs, own_ref)
    expect Script(vault_hash) = own_input.output.address.payment_credential
    expect assets.has_nft(own_input.output.value, vault_hash, vault_token_name)
    when redeemer is {
      Spend -> and {
          // The agent's member signature is checked against Settings. Every
          // registered budget/recipient policy must also be invoked.
          checks.signed_m_of_n(self, settings_policy, settings_token_name),
          required_policies_present(vault_datum.spenders),
          checks.withdrawals_invoked(vault_datum.spenders, self.withdrawals),
          checks.validate_spend_continuation(
            vault_datum,
            own_input.output.value,
            own_input.output.address,
            vault_hash,
            vault_token_name,
            self,
          ),
        }

      UpdatePermissions { out_ix } ->
        validate_config_update(
          owner,
          out_ix,
          own_ref,
          vault_token_name,
          self,
        )
      Deposit { out_ix } -> checks.validate_deposit(out_ix, own_ref, vault_token_name, self)
      Close -> checks.validate_close(owner, own_ref, self)
    }
  }

  mint(redeemer: MintRedeemer, own_policy: PolicyId, self: Transaction) {
    when redeemer is {
      Mint { out_ix } ->
        validate_mint(
            seed_utxo,
            out_ix,
            own_policy,
            vault_token_name,
            owner,
            self,
          )
          && valid_initial_policies(self, out_ix)
      Burn -> validate_burn(own_policy, self)
    }
  }

  else(_) {
    fail
  }
}

type PerTransactionRole {
  PerTransactionRole
}

type RecipientRole {
  UnusedRecipientRole
  RecipientRole
}

/// Owner-authorized rewrite of delegated policies. The ContractsLibrary core
/// enforces same-address continuation, exact non-ADA preservation, immutable
/// policy keys during spends, and coherent registration certificates.
fn validate_config_update(
  owner: Credential,
  out_ix: Int,
  own_ref: OutputReference,
  vault_token_name: AssetName,
  self: Transaction,
) -> Bool {
  expect
    authorization.is_authorized(owner, self.extra_signatories, self.withdrawals)
  expect Some(own_input) = find_input(self.inputs, own_ref)
  expect Some(continuation) = list.at(self.outputs, out_ix)
  expect InlineDatum(raw) = continuation.datum
  expect new_datum: WalletDatum = raw
  expect InlineDatum(old_raw) = own_input.output.datum
  expect old_datum: WalletDatum = old_raw
  let vault_credential = own_input.output.address.payment_credential
  expect Script(vault_policy) = vault_credential
  let vault_outputs = list.filter(
    self.outputs,
    fn(output) { output.address.payment_credential == vault_credential },
  )
  let continuations = list.filter(
    vault_outputs,
    fn(output) {
      assets.has_nft(output.value, vault_policy, vault_token_name)
    },
  )
  and {
    continuation.address == own_input.output.address,
    continuation.reference_script == None,
    !list.is_empty(continuations) && list.length(vault_outputs) == list.length(
      continuations,
    ),
    assets.match_assets(continuation.value, own_input.output.value),
    assets.lovelace_of(continuation.value) >= assets.lovelace_of(
      own_input.output.value,
    ),
    checks.keys_unique(new_datum.spenders),
    checks.keys_unique(new_datum.depositors),
    checks.withdrawals_added_published(
      old_datum.spenders,
      new_datum.spenders,
      self,
    ),
    checks.withdrawals_kept_unchanged(old_datum.spenders, new_datum.spenders),
    checks.withdrawals_added_published(
      old_datum.depositors,
      new_datum.depositors,
      self,
    ),
    checks.withdrawals_kept_unchanged(
      old_datum.depositors,
      new_datum.depositors,
    ),
    checks.withdrawals_removed_unregistered(
      all_scripts(old_datum),
      all_scripts(new_datum),
      self,
    ),
    checks.withdrawals_stay_registered(all_scripts(new_datum), self),
    required_policies_present(new_datum.spenders),
    list.is_empty(new_datum.depositors),
  }
}

/// AgentVault never accepts an unguarded spend. Exactly three distinct delegated
/// policies must be present, and each policy is authenticated when its
/// registration certificate invokes the corresponding withdrawal validator.
fn required_policies_present(
  spenders: Pairs<ScriptHash, Data>,
) -> Bool {
  expect [
    Pair(_, per_transaction_role),
    Pair(_, cumulative_budget_state),
    Pair(_, recipient_role),
  ] = spenders
  and {
    list.length(list.unique(pairs.keys(spenders))) == 3,
    per_transaction_role == PerTransactionRole,
    data_has_shape(cumulative_budget_state, 0, 2),
    recipient_role == RecipientRole,
  }
}

/// The mandatory list is positional: role markers prevent a policy from being
/// substituted into another slot while the cumulative entry remains the
/// ContractsLibrary SpendingPeriodState shape.
fn data_has_shape(data: Data, index: Int, field_count: Int) -> Bool {
  let constr = un_constr_data(data)
  constr.1st == index && list.length(constr.2nd) == field_count
}

/// Creation must publish the same mandatory policy set that every later spend
/// requires. The individual withdrawal validators additionally validate each
/// policy's initial datum during the registration certificates.
fn valid_initial_policies(
  self: Transaction,
  out_ix: Int,
) -> Bool {
  expect Some(output) = list.at(self.outputs, out_ix)
  expect InlineDatum(raw) = output.datum
  expect WalletDatum { spenders, depositors } = raw
  required_policies_present(spenders) && list.is_empty(depositors)
}

fn all_scripts(datum: WalletDatum) -> Pairs<ScriptHash, Data> {
  list.concat(datum.spenders, datum.depositors)
}
