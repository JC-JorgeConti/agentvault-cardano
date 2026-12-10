//// Thin AgentVault adapter for ContractsLibrary v0.1.0.
//// The reusable predicate and withdrawal registration rules remain in the
//// external `contracts-library-aiken` package.

use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, Lovelace}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use contracts_library/smart_wallet/withdrawal_scripts/lovelace_spending_limit_logic.{
  within_lovelace_spending_limit,
}

validator lovelace_spending_limit(
  wallet: Credential,
  wallet_token_name: AssetName,
  bound: Lovelace,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      withdrawal.stateless_data_valid,
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    withdrawal.reference_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      withdrawal.Spender,
      fn(t) {
        within_lovelace_spending_limit(t, wallet, wallet_token_name, bound)
      },
    )
  }

  else(_) {
    fail
  }
}
