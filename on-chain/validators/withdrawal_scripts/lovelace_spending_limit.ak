//// Thin AgentVault adapter for ContractsLibrary v0.1.0.
//// The reusable predicate and withdrawal registration rules remain in the
//// external `contracts-library-aiken` package.

use aiken/builtin.{un_constr_data}
use aiken/collection/list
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
      // The AgentVault core authenticates the complete initial datum and the
      // registered script hash during mint/update. Keep publication permissive
      // so the library's certificate path can read the freshly created wallet.
      fn(_data) { True },
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    and {
      role_marker(
        withdrawal.own_withdrawal_data_in(
          self,
          wallet,
          wallet_token_name,
          own_hash,
        ),
        0,
      ),
      role_marker(
        withdrawal.own_withdrawal_data(
          self,
          wallet,
          wallet_token_name,
          own_hash,
        ),
        0,
      ),
      within_lovelace_spending_limit(self, wallet, wallet_token_name, bound),
    }
  }

  else(_) {
    fail
  }
}

fn role_marker(data: Data, index: Int) -> Bool {
  let constr = un_constr_data(data)
  constr.1st == index && list.is_empty(constr.2nd)
}
