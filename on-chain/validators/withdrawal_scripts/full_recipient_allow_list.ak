//// Thin AgentVault adapter for ContractsLibrary v0.1.0.
//// The library predicate checks every output paid to the wallet's authorized
//// recipient set, including outputs funded by unrelated inputs.

use cardano/address.{Address, Credential, Script}
use cardano/assets.{AssetName}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use contracts_library/smart_wallet/withdrawal_scripts/full_recipient_list_logic.{
  only_allowed_recipients,
}

type RecipientRole {
  UnusedRecipientRole
  RecipientRole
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
      fn(data) { data == RecipientRole },
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    and {
      withdrawal.own_withdrawal_data_in(
        self,
        wallet,
        wallet_token_name,
        own_hash,
      ) == RecipientRole,
      withdrawal.own_withdrawal_data(
        self,
        wallet,
        wallet_token_name,
        own_hash,
      ) == RecipientRole,
      only_allowed_recipients(self, wallet, allowed),
    }
  }

  else(_) {
    fail
  }
}
