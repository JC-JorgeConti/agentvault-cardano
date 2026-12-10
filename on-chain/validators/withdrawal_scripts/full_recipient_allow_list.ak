//// Thin AgentVault adapter for ContractsLibrary v0.1.0.
//// The library predicate checks every output paid to the wallet's authorized
//// recipient set, including outputs funded by unrelated inputs.

use aiken/builtin.{un_constr_data}
use aiken/collection/list
use cardano/address.{Address, Credential, Script}
use cardano/assets.{AssetName}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use contracts_library/smart_wallet/withdrawal_scripts/full_recipient_list_logic.{
  only_allowed_recipients,
}

validator full_recipient_allow_list(
  wallet: Credential,
  wallet_token_name: AssetName,
  allowed: List<Address>,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      // The AgentVault core authenticates the complete initial datum and the
      // registered script hash during mint/update.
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
        1,
      ),
      role_marker(
        withdrawal.own_withdrawal_data(
          self,
          wallet,
          wallet_token_name,
          own_hash,
        ),
        1,
      ),
      only_allowed_recipients(self, wallet, allowed),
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
