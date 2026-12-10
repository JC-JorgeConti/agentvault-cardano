//// Thin AgentVault adapter for ContractsLibrary v0.1.0.
//// Stateful cumulative budget: the delegated datum records the charged
//// period and accumulator; the library validates both the transition and the
//// wallet continuation.

use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, Lovelace}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use contracts_library/smart_wallet/withdrawal_scripts/lovelace_spending_period_limit_logic.{
  initial_state_valid, params_valid, validate_withdraw,
}

validator lovelace_spending_period_limit(
  wallet: Credential,
  wallet_token_name: AssetName,
  interval: Int,
  max_spend: Lovelace,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      fn(d) { params_valid(interval, max_spend) && initial_state_valid(d) },
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    validate_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      interval,
      max_spend,
    )
  }

  else(_) {
    fail
  }
}
